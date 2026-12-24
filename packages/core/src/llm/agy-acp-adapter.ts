/**
 * Antigravity CLI ACP (`agy acp`) auxiliary LLM adapter.
 *
 * Uses the official unmodified `agy acp` stdio JSON-RPC 2.0 server (never `agy --print`).
 * Enforces recursion guards (`AGY_INTERNAL_INVOCATION=1`, `MAGIC_MEMORY_INTERNAL=1`),
 * isolated `--app-data-dir magic-memory-acp`, zero client capabilities (`fs: false`,
 * `terminal: false`), fail-closed permission denial, 2 MiB streaming cap, bounded mutex
 * waits, and immediate teardown + SIGTERM->SIGKILL escalation on any RPC timeout.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type { AvailableModelInfo, AuxiliaryRoute, ReasoningEffort, SharedLlmConfig } from '../shared/types.js'
import {
  TtlCache,
  createModeRoutedLlmAdapter,
  withTimeoutSignal,
  type AuxiliaryCompletionRequest,
  type AuxiliaryLlmAdapter,
  type AuxiliaryLlmOutcome,
  type AuxiliaryLlmPriority,
} from './adapter.js'
import {
  HttpOpenAiLlmAdapter,
  MAX_HTTP_LLM_RESPONSE_BYTES,
  type HttpFetchLike,
  type HttpModelsFetchResult,
} from './http-adapter.js'

export const AGY_ACP_PROVIDER_ID = 'agy-acp'
export const AGY_ACP_PROVIDER_NAME = 'Antigravity ACP'
export const DEFAULT_AGY_ACP_MODEL = 'gemini-helium-low'
export const AGY_ACP_APP_DATA_DIR_NAME = 'magic-memory-acp'

const ACP_MODELS_OK_TTL_MS = 5 * 60_000
const ACP_MODELS_ERR_TTL_MS = 30_000
const DEFAULT_ACP_IDLE_TIMEOUT_MS = 120_000
const DEFAULT_KILL_GRACE_MS = 2_000
const ACP_INIT_TIMEOUT_MS = 20_000
const ACP_CONTROL_TIMEOUT_MS = 15_000

const EFFORT_FALLBACK_ORDER: Readonly<Record<ReasoningEffort, readonly ReasoningEffort[]>> = {
  low: ['low'],
  medium: ['medium', 'high', 'low'],
  high: ['high', 'medium', 'low'],
  xhigh: ['xhigh', 'high', 'medium', 'low'],
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/i

/**
 * Resolve a dedicated audit route, honoring explicit `auditProvider`/`auditModel` overrides
 * and automatically upgrading effort-suffixed `agy-acp` models (e.g. `-low` -> `-high`)
 * when the higher-effort variant is present in the live ACP catalog.
 */
export async function resolveAuditLlmRoute(
  adapter: AuxiliaryLlmAdapter,
  dreamer: {
    readonly provider: string
    readonly model: string
    readonly auditProvider?: string
    readonly auditModel?: string
    readonly auditEffort?: ReasoningEffort
  },
  context?: { readonly projectId?: string; readonly sessionId?: string },
): Promise<AuxiliaryRoute | null> {
  const explicitModel = dreamer.auditModel?.trim() ?? ''
  const explicitProvider = dreamer.auditProvider?.trim() ?? ''
  if (explicitModel || explicitProvider) {
    const direct = await adapter.resolveRoute(
      {
        provider: explicitProvider || dreamer.provider,
        model: explicitModel || dreamer.model,
      },
      context,
    )
    if (direct) return direct
  }

  const base = await adapter.resolveRoute({ provider: dreamer.provider, model: dreamer.model }, context)
  if (!base) return null

  const effort: ReasoningEffort = dreamer.auditEffort ?? 'high'
  if (base.provider !== AGY_ACP_PROVIDER_ID || effort === 'low') return base

  const suffixMatch = EFFORT_SUFFIX_RE.exec(base.model)
  if (!suffixMatch) return base
  const currentTier = suffixMatch[1]!.toLowerCase() as ReasoningEffort
  if (currentTier === effort) return base

  const family = base.model.slice(0, suffixMatch.index)
  if (!adapter.listAvailableModels) return base
  try {
    const models = await adapter.listAvailableModels()
    const acpIds = new Set(models.filter(m => m.provider === AGY_ACP_PROVIDER_ID).map(m => m.id))
    for (const tier of EFFORT_FALLBACK_ORDER[effort]) {
      const candidate = `${family}-${tier}`
      if (acpIds.has(candidate)) {
        return { provider: AGY_ACP_PROVIDER_ID, model: candidate }
      }
    }
  } catch {
    // Keep base route on catalog lookup failure
  }
  return base
}

export type AcpSpawnLike = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly stdio: ['pipe', 'pipe', 'pipe']
    readonly windowsHide: boolean
    readonly shell: false
  },
) => ChildProcessWithoutNullStreams

export interface AgyAcpAdapterOptions {
  readonly spawnImpl?: AcpSpawnLike
  readonly resolveBinaryImpl?: (customPath?: string) => string | null
  readonly env?: NodeJS.ProcessEnv
  readonly idleTimeoutMs?: number
  readonly killGraceMs?: number
  readonly sandboxDir?: string
  readonly appDataDirName?: string
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface AcpSessionNewResult {
  readonly sessionId?: string
  readonly models?: {
    readonly availableModels?: readonly { readonly modelId?: string; readonly name?: string }[]
    readonly currentModelId?: string
  }
  readonly configOptions?: readonly {
    readonly id?: string
    readonly options?: readonly { readonly value?: string; readonly name?: string }[]
  }[]
}

interface ActiveSessionCollector {
  chunks: string[]
  bytes: number
  overflowed: boolean
}

interface MutexWaiter {
  readonly priority: AuxiliaryLlmPriority
  readonly grant: () => void
  cancelled: boolean
}

function resolveAcpPriority(params: Pick<AuxiliaryCompletionRequest, 'priority' | 'purpose'>): AuxiliaryLlmPriority {
  if (params.priority === 'high' || params.priority === 'low') return params.priority
  return /^magic-memory-dream/i.test(params.purpose) ? 'low' : 'high'
}

class AcpRpcError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}
class AcpTimeoutError extends Error {}
class AcpAbortedError extends Error {}

function isRunnableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!existsSync(filePath)) return false
    if (platform !== 'win32') accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Locate the official `agy` CLI binary across standard install locations and PATH. */
export function resolveAgyBinary(
  customPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const home = homedir()
  const exeNames = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']
  const pathDirs = (env['PATH'] ?? env['Path'] ?? '').split(delimiter).map(s => s.trim()).filter(Boolean)
  const defaults = platform === 'win32'
    ? [
        join(env['LOCALAPPDATA']?.trim() || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
        join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
        join(home, '.local', 'bin', 'agy.exe'),
      ]
    : [join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy']

  const seen = new Set<string>()
  for (const cand of [customPath?.trim() ?? '', env['AGY_BIN']?.trim() ?? '', ...defaults, ...pathDirs.flatMap(d => exeNames.map(n => join(d, n)))]) {
    if (!cand) continue
    const key = platform === 'win32' ? cand.toLowerCase() : cand
    if (seen.has(key)) continue
    seen.add(key)
    if (isRunnableFile(cand, platform)) return cand
  }
  return null
}

function buildSandboxDir(customDir?: string): string {
  const dir = customDir?.trim() || join(tmpdir(), 'magic-memory-acp-sandbox')
  try { mkdirSync(dir, { recursive: true }); return dir } catch { return tmpdir() }
}

function formatAcpPrompt(systemPrompt: string, userPrompt: string): string {
  const guard =
    'STRICT AUXILIARY MODE: Do NOT call any tools, read files, search the web, or run shell commands. '
    + 'Follow the instructions below and output ONLY the direct response text/JSON.'
  const sys = systemPrompt.trim()
  const usr = userPrompt.trim()
  return sys ? `<instructions>\n${sys}\n\n${guard}\n</instructions>\n\n${usr}` : `${guard}\n\n${usr}`
}

function parseAvailableAcpModels(sessionRes: AcpSessionNewResult): AvailableModelInfo[] {
  const seen = new Set<string>()
  const list: AvailableModelInfo[] = []
  for (const item of sessionRes.models?.availableModels ?? []) {
    const id = typeof item?.modelId === 'string' ? item.modelId.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id
    list.push({ provider: AGY_ACP_PROVIDER_ID, providerName: AGY_ACP_PROVIDER_NAME, id, name, description: 'Antigravity CLI ACP (stdio)' })
  }
  return list
}

function normalizeAcpErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if ((err instanceof AcpRpcError && err.code === -32000) || /authentication required/i.test(msg)) {
    return 'Antigravity CLI is not authenticated. Run "agy acp --login" or "agy" to sign in.'
  }
  return err instanceof AcpRpcError ? `ACP error (${err.code}): ${msg}` : msg
}

export class AgyAcpLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = AGY_ACP_PROVIDER_ID
  private readonly spawnImpl: AcpSpawnLike
  private readonly isCustomSpawner: boolean
  private readonly resolveBinaryImpl: (customPath?: string) => string | null
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly idleTimeoutMs: number
  private readonly killGraceMs: number
  private readonly customSandboxDir?: string
  private readonly appDataDirName: string

  private child: ChildProcessWithoutNullStreams | null = null
  private childBinaryPath: string | null = null
  private rl: ReadlineInterface | null = null
  private initialized = false
  private nextRpcId = 1
  private readonly pendingRpc = new Map<number, PendingRpc>()
  private readonly collectors = new Map<string, ActiveSessionCollector>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private mutexHeld = false
  private readonly highWaiters: MutexWaiter[] = []
  private readonly lowWaiters: MutexWaiter[] = []
  private disposed = false
  private readonly modelsCache = new TtlCache<string, readonly AvailableModelInfo[]>()

  constructor(private readonly getConfig: () => Readonly<SharedLlmConfig>, options: AgyAcpAdapterOptions = {}) {
    this.isCustomSpawner = typeof options.spawnImpl === 'function'
    this.spawnImpl = options.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, [...args], opts))
    this.baseEnv = options.env ?? process.env
    this.resolveBinaryImpl = options.resolveBinaryImpl ?? (p => resolveAgyBinary(p, this.baseEnv))
    this.idleTimeoutMs = Math.max(5_000, options.idleTimeoutMs ?? DEFAULT_ACP_IDLE_TIMEOUT_MS)
    this.killGraceMs = Math.max(20, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
    this.customSandboxDir = options.sandboxDir
    this.appDataDirName = options.appDataDirName?.trim() || AGY_ACP_APP_DATA_DIR_NAME
  }

  dispose(): void {
    this.disposed = true
    this.teardownProcess('AgyAcpLlmAdapter disposed')
  }

  async listAvailableModels(): Promise<AvailableModelInfo[]> {
    const cfg = this.getConfig()
    if (cfg.mode !== 'agy-acp') return []
    const binPath = this.resolveBinaryImpl(cfg.acpBinaryPath)
    if (!binPath) return []
    const models = await this.modelsCache.getOrLoad(binPath, async () => {
      try {
        const discovered = await this.withSession(binPath, ACP_CONTROL_TIMEOUT_MS, undefined, 'high', async ({ sessionRes }) =>
          parseAvailableAcpModels(sessionRes),
        )
        return { value: discovered, ttlMs: discovered.length > 0 ? ACP_MODELS_OK_TTL_MS : ACP_MODELS_ERR_TTL_MS }
      } catch {
        return { value: [] as readonly AvailableModelInfo[], ttlMs: ACP_MODELS_ERR_TTL_MS }
      }
    })
    return [...models]
  }

  async resolveRoute(override?: { readonly provider?: string; readonly model?: string }): Promise<AuxiliaryRoute | null> {
    const cfg = this.getConfig()
    const p = override?.provider?.trim() ?? ''
    if ((p && p !== AGY_ACP_PROVIDER_ID) || (cfg.mode !== 'agy-acp' && p !== AGY_ACP_PROVIDER_ID)) return null
    if (!this.resolveBinaryImpl(cfg.acpBinaryPath)) return null
    return { provider: AGY_ACP_PROVIDER_ID, model: override?.model?.trim() || cfg.acpModel?.trim() || DEFAULT_AGY_ACP_MODEL }
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    const cfg = this.getConfig()
    if (params.route && params.route.provider !== AGY_ACP_PROVIDER_ID) {
      return { ok: false, failureClass: 'no_models', message: `AGY ACP adapter cannot serve provider "${params.route.provider}"`, route: params.route }
    }
    if (!params.route && cfg.mode !== 'agy-acp') {
      return { ok: false, failureClass: 'no_models', message: 'AGY ACP adapter is inactive outside agy-acp mode', route: null }
    }
    const binPath = this.resolveBinaryImpl(cfg.acpBinaryPath)
    if (!binPath) {
      return { ok: false, failureClass: 'no_models', message: 'Antigravity CLI ("agy") binary not found on PATH or standard install locations', route: params.route }
    }

    const targetModel = params.route?.model?.trim() || cfg.acpModel?.trim() || DEFAULT_AGY_ACP_MODEL
    const route: AuxiliaryRoute = { provider: AGY_ACP_PROVIDER_ID, model: targetModel }
    const timeoutMs = Math.max(50, params.timeoutMs || cfg.timeoutMs || 90_000)
    if (params.signal?.aborted) {
      return { ok: false, failureClass: 'aborted', message: 'Auxiliary ACP completion cancelled by caller', route }
    }

    const priority = resolveAcpPriority(params)

    try {
      return await this.withSession(binPath, timeoutMs, params.signal, priority, async ({ sessionId, sessionRes, signal, remainingMs }) => {
        await this.selectSessionModel(
          sessionId,
          targetModel,
          sessionRes,
          Math.min(ACP_CONTROL_TIMEOUT_MS, remainingMs),
          signal,
          params.reasoningEffort,
        )
        const collector: ActiveSessionCollector = { chunks: [], bytes: 0, overflowed: false }
        this.collectors.set(sessionId, collector)
        const onAbort = () => this.sendNotification('session/cancel', { sessionId })
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          await this.sendRpc(
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: formatAcpPrompt(params.systemPrompt, params.userPrompt) }] },
            remainingMs,
            signal,
          )
        } finally {
          signal.removeEventListener('abort', onAbort)
          this.collectors.delete(sessionId)
        }
        if (collector.overflowed) {
          return { ok: false, failureClass: 'provider_error', message: `AGY ACP response exceeded ${MAX_HTTP_LLM_RESPONSE_BYTES}-byte cap`, route }
        }
        const text = collector.chunks.join('').trim()
        return text
          ? { ok: true, text, route }
          : { ok: false, failureClass: 'empty_completion', message: 'AGY ACP returned an empty completion', route }
      })
    } catch (err: unknown) {
      if (err instanceof AcpTimeoutError) return { ok: false, failureClass: 'provider_timeout', message: err.message, route }
      if (err instanceof AcpAbortedError || params.signal?.aborted) {
        return { ok: false, failureClass: 'aborted', message: 'Auxiliary ACP completion cancelled by caller', route }
      }
      return { ok: false, failureClass: 'provider_error', message: normalizeAcpErrorMessage(err), route }
    }
  }

  private withSession<T>(
    binPath: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    priority: AuxiliaryLlmPriority,
    fn: (ctx: { readonly sessionId: string; readonly sessionRes: AcpSessionNewResult; readonly signal: AbortSignal; readonly remainingMs: number }) => Promise<T>,
  ): Promise<T> {
    return this.withMutex(timeoutMs, signal, priority, async remainingMs => {
      if (this.disposed || signal?.aborted) throw new AcpAbortedError('Auxiliary ACP completion cancelled before start')
      let sessionId: string | null = null
      const turnTimeout = withTimeoutSignal(remainingMs, signal, `AGY ACP call timed out after ${timeoutMs}ms`)
      try {
        await this.ensureConnected(binPath, Math.min(ACP_INIT_TIMEOUT_MS, remainingMs), turnTimeout.signal)
        const sessionRes = (await this.sendRpc(
          'session/new',
          { cwd: buildSandboxDir(this.customSandboxDir), mcpServers: [] },
          Math.min(ACP_CONTROL_TIMEOUT_MS, remainingMs),
          turnTimeout.signal,
        )) as AcpSessionNewResult
        sessionId = typeof sessionRes?.sessionId === 'string' && sessionRes.sessionId.trim() ? sessionRes.sessionId.trim() : null
        if (!sessionId) throw new Error('AGY ACP session/new did not return a sessionId')
        const discovered = parseAvailableAcpModels(sessionRes)
        if (discovered.length > 0) this.modelsCache.set(binPath, discovered, ACP_MODELS_OK_TTL_MS)
        return await fn({ sessionId, sessionRes, signal: turnTimeout.signal, remainingMs })
      } catch (err: unknown) {
        if (turnTimeout.isTimedOut()) {
          this.teardownProcess(`Timed out after ${timeoutMs}ms`)
          throw new AcpTimeoutError(`Timed out after ${timeoutMs}ms`)
        }
        if (signal?.aborted) throw new AcpAbortedError()
        throw err
      } finally {
        turnTimeout.cleanup()
        if (sessionId && this.child && this.initialized) {
          await this.sendRpc('session/close', { sessionId }, Math.min(5_000, remainingMs)).catch(() => undefined)
        }
        if (sessionId) this.cleanupSessionArtifacts(sessionId)
        this.armIdleTimer()
      }
    })
  }

  private async selectSessionModel(
    sessionId: string,
    targetModel: string,
    sessRes: AcpSessionNewResult,
    timeoutMs: number,
    signal?: AbortSignal,
    reasoningEffort?: ReasoningEffort,
  ): Promise<void> {
    const trimmed = targetModel.trim()
    if (!trimmed) return
    const availableIds = new Set((sessRes.models?.availableModels ?? []).map(m => m?.modelId?.trim()).filter(Boolean))
    if (availableIds.has(trimmed)) {
      if (sessRes.models?.currentModelId !== trimmed) {
        await this.sendRpc('session/set_model', { sessionId, modelId: trimmed }, timeoutMs, signal)
      }
      return
    }
    const modelOpts = sessRes.configOptions?.find(c => c.id === 'model')?.options ?? []
    if (modelOpts.some(o => o?.value?.trim() === trimmed)) {
      await this.sendRpc('session/set_config_option', { sessionId, configId: 'model', value: trimmed }, timeoutMs, signal)
      const thoughtOpts = new Set(
        (sessRes.configOptions?.find(c => c.id === 'thought_level')?.options ?? [])
          .map(o => o?.value?.trim())
          .filter((v): v is string => Boolean(v)),
      )
      const desiredEffort = reasoningEffort ?? 'low'
      const chosenThought = EFFORT_FALLBACK_ORDER[desiredEffort].find(tier => thoughtOpts.has(tier))
      if (chosenThought) {
        await this.sendRpc('session/set_config_option', { sessionId, configId: 'thought_level', value: chosenThought }, timeoutMs, signal).catch(() => undefined)
      }
      return
    }
    await this.sendRpc('session/set_model', { sessionId, modelId: trimmed }, timeoutMs, signal)
  }

  private async withMutex<T>(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    priority: AuxiliaryLlmPriority,
    fn: (remainingMs: number) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new AcpAbortedError()
    const startedAt = Date.now()

    if (!this.mutexHeld) {
      this.mutexHeld = true
    } else {
      const queue = priority === 'high' ? this.highWaiters : this.lowWaiters
      const waitHandle = withTimeoutSignal(timeoutMs, signal, `AGY ACP mutex wait timed out after ${timeoutMs}ms`)
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false
          const waiter: MutexWaiter = {
            priority,
            cancelled: false,
            grant: () => {
              if (settled) return
              settled = true
              waitHandle.signal.removeEventListener('abort', onAbort)
              resolve()
            },
          }
          const onAbort = () => {
            if (settled) return
            settled = true
            waiter.cancelled = true
            const idx = queue.indexOf(waiter)
            if (idx >= 0) queue.splice(idx, 1)
            reject(
              waitHandle.isTimedOut()
                ? new AcpTimeoutError(`Timed out waiting for ACP mutex after ${timeoutMs}ms`)
                : new AcpAbortedError(),
            )
          }
          if (waitHandle.signal.aborted) {
            onAbort()
            return
          }
          queue.push(waiter)
          waitHandle.signal.addEventListener('abort', onAbort, { once: true })
        })
      } finally {
        waitHandle.cleanup()
      }
    }

    this.clearIdleTimer()
    try {
      return await fn(Math.max(50, timeoutMs - (Date.now() - startedAt)))
    } finally {
      this.releaseMutex()
    }
  }

  private releaseMutex(): void {
    while (this.highWaiters.length > 0) {
      const next = this.highWaiters.shift()!
      if (!next.cancelled) {
        next.grant()
        return
      }
    }
    while (this.lowWaiters.length > 0) {
      const next = this.lowWaiters.shift()!
      if (!next.cancelled) {
        next.grant()
        return
      }
    }
    this.mutexHeld = false
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.child || this.disposed) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pendingRpc.size === 0 && this.collectors.size === 0) this.teardownProcess('AGY ACP idle timeout')
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  private async ensureConnected(binPath: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.child && this.initialized && this.childBinaryPath === binPath && this.child.exitCode === null) return
    this.teardownProcess('Reconnecting AGY ACP subprocess')

    const child = this.spawnImpl(
      binPath,
      ['acp', '--app-data-dir', this.appDataDirName, '--include-default-customizations=false', '--disable-telemetry'],
      {
        cwd: buildSandboxDir(this.customSandboxDir),
        env: { ...this.baseEnv, AGY_INTERNAL_INVOCATION: '1', MAGIC_MEMORY_INTERNAL: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      },
    )
    this.child = child
    this.childBinaryPath = binPath
    this.initialized = false
    this.rl = createInterface({ input: child.stdout })
    this.rl.on('line', line => this.handleStdoutLine(line))
    child.stderr.on('data', () => undefined)
    child.once('error', err => { if (this.child === child) this.teardownProcess(`AGY ACP process error: ${err.message}`) })
    child.once('exit', (code, sig) => {
      if (this.child === child) this.teardownProcess(`AGY ACP process exited unexpectedly (code=${String(code)}, signal=${String(sig)})`)
    })

    await this.sendRpc(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'magic-memory', version: '0.3.0' },
      },
      timeoutMs,
      signal,
    )
    this.initialized = true
  }

  private handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }
    const hasId = typeof msg['id'] === 'number'
    const hasMethod = typeof msg['method'] === 'string'

    if (hasId && !hasMethod) {
      const waiter = this.pendingRpc.get(msg['id'] as number)
      if (!waiter) return
      this.pendingRpc.delete(msg['id'] as number)
      clearTimeout(waiter.timer)
      const errObj = msg['error'] as { code?: unknown; message?: unknown } | undefined
      if (errObj && typeof errObj === 'object') {
        waiter.reject(new AcpRpcError(typeof errObj.code === 'number' ? errObj.code : -32000, typeof errObj.message === 'string' ? errObj.message : 'Unknown ACP error'))
      } else {
        waiter.resolve(msg['result'])
      }
      return
    }

    if (hasId && hasMethod) {
      const id = msg['id'] as number
      const method = msg['method'] as string
      this.writeJsonLine(
        method === 'session/request_permission'
          ? { jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } }
          : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method "${method}" is disabled in Magic Memory auxiliary ACP client` } },
      )
      return
    }

    if (!hasId && msg['method'] === 'session/update') {
      const p = msg['params'] as Record<string, unknown> | undefined
      const sid = typeof p?.['sessionId'] === 'string' ? p['sessionId'] : ''
      const update = p?.['update'] as Record<string, unknown> | undefined
      const collector = sid ? this.collectors.get(sid) : undefined
      if (!collector || collector.overflowed || update?.['sessionUpdate'] !== 'agent_message_chunk') return
      const content = update['content'] as Record<string, unknown> | undefined
      if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
        const chunkBytes = Buffer.byteLength(content['text'], 'utf8')
        if (collector.bytes + chunkBytes > MAX_HTTP_LLM_RESPONSE_BYTES) {
          collector.overflowed = true
          return
        }
        collector.bytes += chunkBytes
        collector.chunks.push(content['text'])
      }
    }
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) return
    try { this.child.stdin.write(`${JSON.stringify(payload)}\n`) } catch { /* exit handler cleans up */ }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeJsonLine({ jsonrpc: '2.0', method, params })
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`AGY ACP process is not running (method=${method})`))
    }
    if (signal?.aborted) return Promise.reject(new AcpAbortedError(`AGY ACP call "${method}" aborted`))

    const id = this.nextRpcId++
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id)
        cleanup()
        const err = new AcpTimeoutError(`AGY ACP RPC "${method}" timed out after ${timeoutMs}ms`)
        // Immediately tear down wedged subprocess so subsequent turns are never blocked
        this.teardownProcess(err.message)
        reject(err)
      }, timeoutMs)
      const onAbort = () => {
        this.pendingRpc.delete(id)
        cleanup()
        reject(new AcpAbortedError(`AGY ACP RPC "${method}" aborted`))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pendingRpc.set(id, {
        resolve: val => { cleanup(); resolve(val) },
        reject: err => { cleanup(); reject(err) },
        timer,
      })
      try {
        this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (err) {
        this.pendingRpc.delete(id)
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private teardownProcess(reason: string): void {
    this.clearIdleTimer()
    const err = new Error(reason)
    for (const [, waiter] of this.pendingRpc) { clearTimeout(waiter.timer); waiter.reject(err) }
    this.pendingRpc.clear()
    this.collectors.clear()
    if (this.rl) { try { this.rl.close() } catch { /* ignore */ }; this.rl = null }

    const child = this.child
    this.child = null
    this.childBinaryPath = null
    this.initialized = false
    if (!child) return

    let killTimer: ReturnType<typeof setTimeout> | null = null
    const cleanupOnExit = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      if (!this.child) this.pruneIsolatedAppDataHistory()
    }
    child.once('exit', cleanupOnExit)
    try { child.stdin.end() } catch { /* ignore */ }
    if (child.exitCode === null && !child.killed) {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      if (child.exitCode === null) {
        killTimer = setTimeout(() => {
          killTimer = null
          if (child.exitCode === null) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
        }, this.killGraceMs)
        killTimer.unref?.()
      }
    } else {
      cleanupOnExit()
    }
  }

  private resolveIsolatedAppDataPath(): string | null {
    // Hard safety denylist: NEVER touch the user's primary Antigravity app-data directories
    if (this.isCustomSpawner) return null
    if (!this.appDataDirName || this.appDataDirName === 'antigravity' || this.appDataDirName === 'antigravity-cli') return null
    return join(homedir(), '.gemini', this.appDataDirName)
  }

  private cleanupSessionArtifacts(sessionId: string): void {
    const appDir = this.resolveIsolatedAppDataPath()
    if (!appDir || !sessionId || /[/\\]/.test(sessionId)) return
    for (const rel of [
      ['conversations', `${sessionId}.db`], ['conversations', `${sessionId}.db-wal`],
      ['conversations', `${sessionId}.db-shm`], ['brain', sessionId],
      ['annotations', `${sessionId}.pbtxt`], ['implicit', `${sessionId}.pb`],
    ]) {
      try { rmSync(join(appDir, ...rel), { recursive: true, force: true }) } catch { /* best-effort */ }
    }
  }

  private pruneIsolatedAppDataHistory(): void {
    const appDir = this.resolveIsolatedAppDataPath()
    if (!appDir || !existsSync(appDir)) return
    for (const sub of ['conversations', 'brain', 'annotations', 'implicit', 'log']) {
      const p = join(appDir, sub)
      if (!existsSync(p)) continue
      try { for (const entry of readdirSync(p)) { try { rmSync(join(p, entry), { recursive: true, force: true }) } catch { /* locked */ } } } catch { /* ignore */ }
    }
    for (const f of ['conversation_summaries.db', 'conversation_summaries.db-wal', 'conversation_summaries.db-shm', 'jetbox_summaries_proto.pb']) {
      try { rmSync(join(appDir, f), { force: true }) } catch { /* ignore */ }
    }
  }
}

/** Live-probe available models from local `agy acp` (thin helper returning `HttpModelsFetchResult`). */
export async function fetchAgyAcpModels(
  config: Readonly<SharedLlmConfig>,
  options: AgyAcpAdapterOptions = {},
): Promise<HttpModelsFetchResult> {
  const startedAt = Date.now()
  const binPath = (options.resolveBinaryImpl ?? (p => resolveAgyBinary(p, options.env)))(config.acpBinaryPath)
  if (!binPath) {
    return { ok: false, latencyMs: Date.now() - startedAt, endpoint: config.acpBinaryPath?.trim() || 'agy', models: [], message: 'Antigravity CLI ("agy") not found. Install it first or set the binary path.' }
  }
  const probe = new AgyAcpLlmAdapter(() => ({ ...config, mode: 'agy-acp' }), { ...options, idleTimeoutMs: 5_000 })
  try {
    const models = await probe.listAvailableModels()
    const latencyMs = Date.now() - startedAt
    return models.length > 0
      ? { ok: true, latencyMs, endpoint: binPath, models, message: `Fetched ${models.length} model(s) from Antigravity ACP (${latencyMs}ms)` }
      : { ok: false, latencyMs, endpoint: binPath, models: [], message: 'Connected to agy acp, but no models were returned (verify "agy" login status).' }
  } catch (err: unknown) {
    return { ok: false, latencyMs: Date.now() - startedAt, endpoint: binPath, models: [], message: normalizeAcpErrorMessage(err) }
  } finally {
    probe.dispose()
  }
}

/** Create the default mode-aware auxiliary LLM adapter combining Antigravity ACP and HTTP. */
export function createDefaultLlmAdapter(
  getConfig: () => Readonly<SharedLlmConfig>,
  deps: { readonly fetchImpl?: HttpFetchLike; readonly acpOptions?: AgyAcpAdapterOptions } = {},
): AuxiliaryLlmAdapter {
  return createModeRoutedLlmAdapter(getConfig, {
    acp: new AgyAcpLlmAdapter(getConfig, deps.acpOptions),
    http: new HttpOpenAiLlmAdapter(getConfig, deps.fetchImpl),
  })
}
