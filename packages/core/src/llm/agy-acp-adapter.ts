/**
 * Antigravity CLI ACP (`agy acp`) auxiliary LLM adapter.
 *
 * Uses the official unmodified `agy acp` stdio JSON-RPC 2.0 server (permitted by
 * Antigravity Terms for direct local CLI/ACP usage; never exposes a raw model proxy).
 *
 * Safety & reliability invariants:
 * - Launches `agy acp --include-default-customizations=false --disable-telemetry` inside
 *   an isolated empty temp directory with `AGY_INTERNAL_INVOCATION=1` and
 *   `MAGIC_MEMORY_INTERNAL=1` so Magic Memory hooks can never recurse.
 * - Advertises zero client capabilities (`fs: false`, `terminal: false`) and
 *   fail-closes every server-initiated tool/permission request (`outcome: 'cancelled'`).
 * - Reuses one long-lived stdio subprocess with serialized turns, automatic crash
 *   recovery, bounded 2 MiB output cap, explicit `session/close`, and idle auto-reap.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type {
  AvailableModelInfo,
  AuxiliaryRoute,
  SharedLlmConfig,
} from '../shared/types.js'
import {
  CompositeLlmAdapter,
  type AuxiliaryCompletionRequest,
  type AuxiliaryLlmAdapter,
  type AuxiliaryLlmContext,
  type AuxiliaryLlmOutcome,
} from './adapter.js'
import {
  HttpOpenAiLlmAdapter,
  MAX_HTTP_LLM_RESPONSE_BYTES,
  type HttpFetchLike,
  type HttpModelsFetchResult,
} from './http-adapter.js'

export const AGY_ACP_PROVIDER_ID = 'agy-acp'
export const AGY_ACP_PROVIDER_NAME = 'Antigravity ACP'
export const DEFAULT_AGY_ACP_MODEL = 'gemini-4-hydrogen-low'
export const AGY_ACP_APP_DATA_DIR_NAME = 'magic-memory-acp'

const ACP_MODELS_CACHE_SUCCESS_TTL_MS = 5 * 60_000
const ACP_MODELS_CACHE_ERROR_TTL_MS = 30_000
const DEFAULT_ACP_IDLE_TIMEOUT_MS = 120_000
const ACP_INIT_TIMEOUT_MS = 20_000
const ACP_SESSION_CONTROL_TIMEOUT_MS = 15_000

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

class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = 'AcpRpcError'
  }
}

function isRunnableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!existsSync(filePath)) return false
    if (platform === 'win32') return true
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate the official Antigravity CLI (`agy`) binary across macOS, Linux, and Windows,
 * including standard installer locations that may not be present in launchd/GUI PATH.
 */
export function resolveAgyBinary(
  customPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const explicit = customPath?.trim()
  if (explicit && isRunnableFile(explicit, platform)) {
    return explicit
  }

  const fromEnv = env['AGY_BIN']?.trim()
  if (fromEnv && isRunnableFile(fromEnv, platform)) {
    return fromEnv
  }

  const home = homedir()
  const candidates: string[] = []

  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim() || join(home, 'AppData', 'Local')
    candidates.push(
      join(localAppData, 'agy', 'bin', 'agy.exe'),
      join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      join(home, '.local', 'bin', 'agy.exe'),
    )
  } else {
    candidates.push(
      join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    )
  }

  const rawPath = env['PATH'] ?? env['Path'] ?? ''
  const pathDirs = rawPath.split(delimiter).map(s => s.trim()).filter(Boolean)
  const exeNames = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']
  for (const dir of pathDirs) {
    for (const name of exeNames) {
      candidates.push(join(dir, name))
    }
  }

  const seen = new Set<string>()
  for (const cand of candidates) {
    const key = platform === 'win32' ? cand.toLowerCase() : cand
    if (seen.has(key)) continue
    seen.add(key)
    if (isRunnableFile(cand, platform)) {
      return cand
    }
  }
  return null
}

function buildSandboxDir(customDir?: string): string {
  const dir = customDir?.trim() || join(tmpdir(), 'magic-memory-acp-sandbox')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // Fallback to OS tmpdir if subdirectory creation fails
    return tmpdir()
  }
  return dir
}

function formatAcpPrompt(systemPrompt: string, userPrompt: string): string {
  const sys = systemPrompt.trim()
  const usr = userPrompt.trim()
  const guard =
    'STRICT AUXILIARY MODE: Do NOT call any tools, read files, search the web, or run shell commands. ' +
    'Follow the instructions below and output ONLY the direct response text/JSON.'
  if (sys.length === 0) {
    return `${guard}\n\n${usr}`
  }
  return `<instructions>\n${sys}\n\n${guard}\n</instructions>\n\n${usr}`
}

function parseAvailableAcpModels(sessionRes: AcpSessionNewResult): AvailableModelInfo[] {
  const rawModels = sessionRes.models?.availableModels
  if (!Array.isArray(rawModels)) return []
  const seen = new Set<string>()
  const list: AvailableModelInfo[] = []
  for (const item of rawModels) {
    const id = typeof item?.modelId === 'string' ? item.modelId.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof item?.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : id
    list.push({
      provider: AGY_ACP_PROVIDER_ID,
      providerName: AGY_ACP_PROVIDER_NAME,
      id,
      name,
      description: 'Antigravity CLI ACP (stdio)',
    })
  }
  return list
}

function normalizeAcpErrorMessage(err: unknown): string {
  if (err instanceof AcpRpcError) {
    if (err.code === -32000 || /authentication required/i.test(err.message)) {
      return 'Antigravity CLI is not authenticated. Run "agy acp --login" or "agy" to sign in.'
    }
    return `ACP error (${err.code}): ${err.message}`
  }
  if (err instanceof Error) {
    if (/authentication required/i.test(err.message)) {
      return 'Antigravity CLI is not authenticated. Run "agy acp --login" or "agy" to sign in.'
    }
    return err.message
  }
  return String(err)
}

interface ModelsCacheEntry {
  readonly expiresAt: number
  readonly models: readonly AvailableModelInfo[]
}

export class AgyAcpLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = AGY_ACP_PROVIDER_ID

  private readonly spawnImpl: AcpSpawnLike
  private readonly isCustomSpawner: boolean
  private readonly resolveBinaryImpl: (customPath?: string) => string | null
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly idleTimeoutMs: number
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
  private mutexTail: Promise<void> = Promise.resolve()
  private disposed = false

  private modelsCache: ModelsCacheEntry | null = null
  private modelsInFlight: Promise<readonly AvailableModelInfo[]> | null = null

  constructor(
    private readonly getConfig: () => Readonly<SharedLlmConfig>,
    options: AgyAcpAdapterOptions = {},
  ) {
    this.isCustomSpawner = typeof options.spawnImpl === 'function'
    this.spawnImpl = options.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, [...args], opts))
    this.baseEnv = options.env ?? process.env
    this.resolveBinaryImpl =
      options.resolveBinaryImpl ?? (customPath => resolveAgyBinary(customPath, this.baseEnv))
    this.idleTimeoutMs = Math.max(5_000, options.idleTimeoutMs ?? DEFAULT_ACP_IDLE_TIMEOUT_MS)
    this.customSandboxDir = options.sandboxDir
    this.appDataDirName = options.appDataDirName?.trim() || AGY_ACP_APP_DATA_DIR_NAME
  }

  isAvailable(): boolean {
    return this.resolveBinaryImpl(this.getConfig().acpBinaryPath) !== null
  }

  clearModelsCache(): void {
    this.modelsCache = null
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

    const now = Date.now()
    if (this.modelsCache && this.modelsCache.expiresAt > now) {
      return [...this.modelsCache.models]
    }

    if (!this.modelsInFlight) {
      this.modelsInFlight = this.probeModelsInternal(binPath)
        .then(models => {
          this.modelsCache = {
            expiresAt: Date.now() + (models.length > 0 ? ACP_MODELS_CACHE_SUCCESS_TTL_MS : ACP_MODELS_CACHE_ERROR_TTL_MS),
            models,
          }
          return models
        })
        .catch(() => {
          this.modelsCache = {
            expiresAt: Date.now() + ACP_MODELS_CACHE_ERROR_TTL_MS,
            models: [],
          }
          return [] as readonly AvailableModelInfo[]
        })
        .finally(() => {
          this.modelsInFlight = null
        })
    }

    const discovered = await this.modelsInFlight
    return [...discovered]
  }

  async resolveRoute(
    override?: { readonly provider?: string; readonly model?: string },
  ): Promise<AuxiliaryRoute | null> {
    const cfg = this.getConfig()
    const overrideProvider = override?.provider?.trim() ?? ''
    const overrideModel = override?.model?.trim() ?? ''

    if (overrideProvider.length > 0 && overrideProvider !== AGY_ACP_PROVIDER_ID) {
      return null
    }
    if (cfg.mode === 'http-only' && overrideProvider !== AGY_ACP_PROVIDER_ID) {
      return null
    }
    if (cfg.mode !== 'agy-acp' && overrideProvider !== AGY_ACP_PROVIDER_ID) {
      return null
    }

    const binPath = this.resolveBinaryImpl(cfg.acpBinaryPath)
    if (!binPath) return null

    const model = overrideModel || cfg.acpModel?.trim() || DEFAULT_AGY_ACP_MODEL
    return { provider: AGY_ACP_PROVIDER_ID, model }
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    const cfg = this.getConfig()

    if (params.route && params.route.provider !== AGY_ACP_PROVIDER_ID) {
      return {
        ok: false,
        failureClass: 'no_models',
        message: `AGY ACP adapter cannot serve provider "${params.route.provider}"`,
        route: params.route,
      }
    }
    if (!params.route && cfg.mode !== 'agy-acp') {
      return {
        ok: false,
        failureClass: 'no_models',
        message: 'AGY ACP adapter is inactive outside agy-acp mode',
        route: null,
      }
    }

    const binPath = this.resolveBinaryImpl(cfg.acpBinaryPath)
    if (!binPath) {
      return {
        ok: false,
        failureClass: 'no_models',
        message: 'Antigravity CLI ("agy") binary not found on PATH or standard install locations',
        route: params.route,
      }
    }

    const targetModel = params.route?.model?.trim() || cfg.acpModel?.trim() || DEFAULT_AGY_ACP_MODEL
    const route: AuxiliaryRoute = { provider: AGY_ACP_PROVIDER_ID, model: targetModel }
    const timeoutMs = Math.max(5_000, params.timeoutMs || cfg.timeoutMs || 90_000)

    if (params.signal?.aborted) {
      return {
        ok: false,
        failureClass: 'aborted',
        message: 'Auxiliary ACP completion cancelled by caller',
        route,
      }
    }

    return this.withMutex(async () => {
      if (this.disposed || params.signal?.aborted) {
        return {
          ok: false,
          failureClass: 'aborted',
          message: 'Auxiliary ACP completion cancelled before start',
          route,
        }
      }

      let sessionId: string | null = null
      let timedOut = false
      let cancelledByCaller = false

      const timeoutController = new AbortController()
      const timer = setTimeout(() => {
        timedOut = true
        timeoutController.abort(new Error(`AGY ACP call timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const onCallerAbort = () => {
        cancelledByCaller = true
        timeoutController.abort(new Error('Auxiliary ACP completion cancelled by caller'))
      }
      params.signal?.addEventListener('abort', onCallerAbort, { once: true })

      try {
        await this.ensureConnected(binPath, timeoutController.signal)
        const sandboxDir = buildSandboxDir(this.customSandboxDir)

        const sessRes = (await this.sendRpc(
          'session/new',
          { cwd: sandboxDir, mcpServers: [] },
          Math.min(ACP_SESSION_CONTROL_TIMEOUT_MS, timeoutMs),
          timeoutController.signal,
        )) as AcpSessionNewResult

        sessionId = typeof sessRes?.sessionId === 'string' && sessRes.sessionId.trim().length > 0
          ? sessRes.sessionId.trim()
          : null
        if (!sessionId) {
          return {
            ok: false,
            failureClass: 'provider_error',
            message: 'AGY ACP session/new did not return a sessionId',
            route,
          }
        }

        // Refresh models cache opportunistically from session/new response
        const discovered = parseAvailableAcpModels(sessRes)
        if (discovered.length > 0) {
          this.modelsCache = {
            expiresAt: Date.now() + ACP_MODELS_CACHE_SUCCESS_TTL_MS,
            models: discovered,
          }
        }

        await this.selectSessionModel(sessionId, targetModel, sessRes, timeoutController.signal)

        const collector: ActiveSessionCollector = { chunks: [], bytes: 0, overflowed: false }
        this.collectors.set(sessionId, collector)

        const promptText = formatAcpPrompt(params.systemPrompt, params.userPrompt)
        const onAbortDuringPrompt = () => {
          if (sessionId) {
            this.sendNotification('session/cancel', { sessionId })
          }
        }
        timeoutController.signal.addEventListener('abort', onAbortDuringPrompt, { once: true })

        try {
          await this.sendRpc(
            'session/prompt',
            {
              sessionId,
              prompt: [{ type: 'text', text: promptText }],
            },
            timeoutMs,
            timeoutController.signal,
          )
        } finally {
          timeoutController.signal.removeEventListener('abort', onAbortDuringPrompt)
          this.collectors.delete(sessionId)
        }

        if (collector.overflowed) {
          return {
            ok: false,
            failureClass: 'provider_error',
            message: `AGY ACP response exceeded ${MAX_HTTP_LLM_RESPONSE_BYTES}-byte cap`,
            route,
          }
        }

        const text = collector.chunks.join('').trim()
        if (text.length === 0) {
          return {
            ok: false,
            failureClass: 'empty_completion',
            message: 'AGY ACP returned an empty completion',
            route,
          }
        }

        return { ok: true, text, route }
      } catch (err: unknown) {
        if (timedOut) {
          this.teardownProcess('AGY ACP request timed out')
          return {
            ok: false,
            failureClass: 'provider_timeout',
            message: `Timed out after ${timeoutMs}ms`,
            route,
          }
        }
        if (cancelledByCaller || params.signal?.aborted) {
          return {
            ok: false,
            failureClass: 'aborted',
            message: 'Auxiliary ACP completion cancelled by caller',
            route,
          }
        }
        return {
          ok: false,
          failureClass: 'provider_error',
          message: normalizeAcpErrorMessage(err),
          route,
        }
      } finally {
        clearTimeout(timer)
        params.signal?.removeEventListener('abort', onCallerAbort)
        if (sessionId && this.child && this.initialized) {
          await this.sendRpc('session/close', { sessionId }, 5_000).catch(() => undefined)
        }
        if (sessionId) {
          this.cleanupSessionArtifacts(sessionId)
        }
        this.armIdleTimer()
      }
    })
  }

  private async selectSessionModel(
    sessionId: string,
    targetModel: string,
    sessRes: AcpSessionNewResult,
    signal?: AbortSignal,
  ): Promise<void> {
    const trimmed = targetModel.trim()
    if (!trimmed) return

    const availableIds = new Set(
      (sessRes.models?.availableModels ?? [])
        .map(m => m?.modelId?.trim() ?? '')
        .filter(Boolean),
    )

    // 1. Exact match in availableModels (e.g. `gemini-4-hydrogen-low`)
    if (availableIds.has(trimmed)) {
      if (sessRes.models?.currentModelId === trimmed) return
      await this.sendRpc(
        'session/set_model',
        { sessionId, modelId: trimmed },
        ACP_SESSION_CONTROL_TIMEOUT_MS,
        signal,
      )
      return
    }

    // 2. Family match in configOptions (e.g. `gemini-4-hydrogen` -> set model + low thought level)
    const modelOpt = sessRes.configOptions?.find(c => c.id === 'model')
    const familyValues = new Set(
      (modelOpt?.options ?? [])
        .map(o => o?.value?.trim() ?? '')
        .filter(Boolean),
    )
    if (familyValues.has(trimmed)) {
      await this.sendRpc(
        'session/set_config_option',
        { sessionId, configId: 'model', value: trimmed },
        ACP_SESSION_CONTROL_TIMEOUT_MS,
        signal,
      )
      const thoughtOpt = sessRes.configOptions?.find(c => c.id === 'thought_level')
      const hasLow = (thoughtOpt?.options ?? []).some(o => o?.value === 'low')
      if (hasLow) {
        await this.sendRpc(
          'session/set_config_option',
          { sessionId, configId: 'thought_level', value: 'low' },
          ACP_SESSION_CONTROL_TIMEOUT_MS,
          signal,
        ).catch(() => undefined)
      }
      return
    }

    // 3. Fallback: try session/set_model directly for forward compatibility
    await this.sendRpc(
      'session/set_model',
      { sessionId, modelId: trimmed },
      ACP_SESSION_CONTROL_TIMEOUT_MS,
      signal,
    )
  }

  private async probeModelsInternal(binPath: string): Promise<AvailableModelInfo[]> {
    return this.withMutex(async () => {
      if (this.disposed) return []
      let sessionId: string | null = null
      try {
        await this.ensureConnected(binPath)
        const sandboxDir = buildSandboxDir(this.customSandboxDir)
        const sessRes = (await this.sendRpc(
          'session/new',
          { cwd: sandboxDir, mcpServers: [] },
          ACP_SESSION_CONTROL_TIMEOUT_MS,
        )) as AcpSessionNewResult
        sessionId = typeof sessRes?.sessionId === 'string' ? sessRes.sessionId : null
        return parseAvailableAcpModels(sessRes)
      } finally {
        if (sessionId && this.child && this.initialized) {
          await this.sendRpc('session/close', { sessionId }, 5_000).catch(() => undefined)
        }
        if (sessionId) {
          this.cleanupSessionArtifacts(sessionId)
        }
        this.armIdleTimer()
      }
    })
  }

  private async withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexTail
    let release!: () => void
    this.mutexTail = new Promise<void>(resolve => {
      release = resolve
    })
    await prev
    this.clearIdleTimer()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.child || this.disposed) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pendingRpc.size === 0 && this.collectors.size === 0) {
        this.teardownProcess('AGY ACP idle timeout')
      }
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  private async ensureConnected(binPath: string, signal?: AbortSignal): Promise<void> {
    if (this.child && this.initialized && this.childBinaryPath === binPath && this.child.exitCode === null) {
      return
    }
    this.teardownProcess('Reconnecting AGY ACP subprocess')

    const sandboxDir = buildSandboxDir(this.customSandboxDir)
    const childEnv: NodeJS.ProcessEnv = {
      ...this.baseEnv,
      AGY_INTERNAL_INVOCATION: '1',
      MAGIC_MEMORY_INTERNAL: '1',
    }

    const child = this.spawnImpl(
      binPath,
      [
        'acp',
        '--app-data-dir',
        this.appDataDirName,
        '--include-default-customizations=false',
        '--disable-telemetry',
      ],
      {
        cwd: sandboxDir,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      },
    )

    this.child = child
    this.childBinaryPath = binPath
    this.initialized = false

    const rl = createInterface({ input: child.stdout })
    this.rl = rl

    rl.on('line', line => {
      this.handleStdoutLine(line)
    })

    // Drain stderr silently so pipe buffers never stall the child process
    child.stderr.on('data', () => {
      // Intentionally drained
    })

    child.once('error', err => {
      if (this.child === child) {
        this.teardownProcess(`AGY ACP process error: ${err.message}`)
      }
    })

    child.once('exit', (code, sig) => {
      if (this.child === child) {
        this.teardownProcess(
          `AGY ACP process exited unexpectedly (code=${String(code)}, signal=${String(sig)})`,
        )
      }
    })

    await this.sendRpc(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: 'magic-memory',
          version: '0.2.0',
        },
      },
      ACP_INIT_TIMEOUT_MS,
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

    // 1. Response to one of our RPC requests
    if (hasId && !hasMethod) {
      const id = msg['id'] as number
      const waiter = this.pendingRpc.get(id)
      if (!waiter) return
      this.pendingRpc.delete(id)
      clearTimeout(waiter.timer)

      const errObj = msg['error'] as { code?: unknown; message?: unknown } | undefined
      if (errObj && typeof errObj === 'object') {
        const code = typeof errObj.code === 'number' ? errObj.code : -32000
        const message = typeof errObj.message === 'string' ? errObj.message : 'Unknown ACP error'
        waiter.reject(new AcpRpcError(code, message))
      } else {
        waiter.resolve(msg['result'])
      }
      return
    }

    // 2. Server-initiated request -> fail-closed (never approve tools/fs/terminal)
    if (hasId && hasMethod) {
      const id = msg['id'] as number
      const method = msg['method'] as string
      if (method === 'session/request_permission') {
        this.writeJsonLine({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'cancelled' } },
        })
      } else {
        this.writeJsonLine({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method "${method}" is disabled in Magic Memory auxiliary ACP client`,
          },
        })
      }
      return
    }

    // 3. Server notification (streaming message chunks)
    if (!hasId && msg['method'] === 'session/update') {
      const params = msg['params'] as Record<string, unknown> | undefined
      const sid = typeof params?.['sessionId'] === 'string' ? params['sessionId'] : ''
      const update = params?.['update'] as Record<string, unknown> | undefined
      if (!sid || !update) return
      const collector = this.collectors.get(sid)
      if (!collector || collector.overflowed) return

      if (update['sessionUpdate'] === 'agent_message_chunk') {
        const content = update['content'] as Record<string, unknown> | undefined
        if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
          const chunk = content['text']
          const chunkBytes = Buffer.byteLength(chunk, 'utf8')
          if (collector.bytes + chunkBytes > MAX_HTTP_LLM_RESPONSE_BYTES) {
            collector.overflowed = true
            return
          }
          collector.bytes += chunkBytes
          collector.chunks.push(chunk)
        }
      }
    }
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return
    }
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch {
      // Process exit handler will clean up pending RPCs
    }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeJsonLine({ jsonrpc: '2.0', method, params })
  }

  private sendRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`AGY ACP process is not running (method=${method})`))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`AGY ACP call "${method}" aborted`))
    }

    const id = this.nextRpcId++
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }

      const timer = setTimeout(() => {
        this.pendingRpc.delete(id)
        cleanup()
        reject(new Error(`AGY ACP RPC "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const onAbort = () => {
        this.pendingRpc.delete(id)
        cleanup()
        reject(new Error(`AGY ACP RPC "${method}" aborted`))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pendingRpc.set(id, {
        resolve: val => {
          cleanup()
          resolve(val)
        },
        reject: err => {
          cleanup()
          reject(err)
        },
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
    for (const [, waiter] of this.pendingRpc) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    this.pendingRpc.clear()
    this.collectors.clear()

    if (this.rl) {
      try {
        this.rl.close()
      } catch {
        // Ignore
      }
      this.rl = null
    }

    const child = this.child
    this.child = null
    this.childBinaryPath = null
    this.initialized = false

    if (child) {
      const cleanupOnExit = () => {
        if (!this.child) {
          this.pruneIsolatedAppDataHistory()
        }
      }
      child.once('exit', cleanupOnExit)
      try {
        child.stdin.end()
      } catch {
        // Ignore
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore
        }
      } else {
        cleanupOnExit()
      }
    }
  }

  private resolveIsolatedAppDataPath(): string | null {
    if (this.isCustomSpawner) return null
    if (!this.appDataDirName || this.appDataDirName === 'antigravity' || this.appDataDirName === 'antigravity-cli') {
      return null
    }
    return join(homedir(), '.gemini', this.appDataDirName)
  }

  private cleanupSessionArtifacts(sessionId: string): void {
    const appDir = this.resolveIsolatedAppDataPath()
    if (!appDir || !sessionId || /[/\\]/.test(sessionId)) return
    const targets = [
      join(appDir, 'conversations', `${sessionId}.db`),
      join(appDir, 'conversations', `${sessionId}.db-wal`),
      join(appDir, 'conversations', `${sessionId}.db-shm`),
      join(appDir, 'brain', sessionId),
      join(appDir, 'annotations', `${sessionId}.pbtxt`),
      join(appDir, 'implicit', `${sessionId}.pb`),
    ]
    for (const target of targets) {
      try {
        rmSync(target, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup; Windows handles may clear on idle exit
      }
    }
  }

  private pruneIsolatedAppDataHistory(): void {
    const appDir = this.resolveIsolatedAppDataPath()
    if (!appDir || !existsSync(appDir)) return
    const dirsToEmpty = ['conversations', 'brain', 'annotations', 'implicit', 'log']
    for (const sub of dirsToEmpty) {
      const subPath = join(appDir, sub)
      if (!existsSync(subPath)) continue
      try {
        for (const entry of readdirSync(subPath)) {
          try {
            rmSync(join(subPath, entry), { recursive: true, force: true })
          } catch {
            // Ignore locked entry
          }
        }
      } catch {
        // Ignore unreadable dir
      }
    }
    for (const summaryFile of [
      'conversation_summaries.db',
      'conversation_summaries.db-wal',
      'conversation_summaries.db-shm',
      'jetbox_summaries_proto.pb',
    ]) {
      try {
        rmSync(join(appDir, summaryFile), { force: true })
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Live-probe available models from the local Antigravity CLI (`agy acp`).
 * Never throws; returns structured diagnostics matching `HttpModelsFetchResult`.
 */
export async function fetchAgyAcpModels(
  config: Readonly<SharedLlmConfig>,
  options: AgyAcpAdapterOptions = {},
): Promise<HttpModelsFetchResult> {
  const startedAt = Date.now()
  const resolveBin = options.resolveBinaryImpl ?? (p => resolveAgyBinary(p, options.env))
  const binPath = resolveBin(config.acpBinaryPath)
  if (!binPath) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      endpoint: config.acpBinaryPath?.trim() || 'agy',
      models: [],
      message: 'Antigravity CLI ("agy") not found. Install it first or set the binary path.',
    }
  }

  const probeAdapter = new AgyAcpLlmAdapter(() => ({ ...config, mode: 'agy-acp' }), {
    ...options,
    idleTimeoutMs: 5_000,
  })
  try {
    const models = await probeAdapter.listAvailableModels()
    const latencyMs = Date.now() - startedAt
    if (models.length === 0) {
      return {
        ok: false,
        latencyMs,
        endpoint: binPath,
        models: [],
        message: 'Connected to agy acp, but no models were returned (verify "agy" login status).',
      }
    }
    return {
      ok: true,
      latencyMs,
      endpoint: binPath,
      models,
      message: `Fetched ${models.length} model(s) from Antigravity ACP (${latencyMs}ms)`,
    }
  } catch (err: unknown) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      endpoint: binPath,
      models: [],
      message: normalizeAcpErrorMessage(err),
    }
  } finally {
    probeAdapter.dispose()
  }
}

/**
 * Create the default mode-aware auxiliary LLM adapter combining Antigravity ACP
 * (`agy acp`) and OpenAI-compatible HTTP endpoints (`HttpOpenAiLlmAdapter`).
 *
 * - `mode === 'agy-acp'`: routes to `AgyAcpLlmAdapter` first (explicit `provider='http'` still uses HTTP).
 * - `mode === 'http-only'`: strictly uses `HttpOpenAiLlmAdapter`.
 * - `mode === 'host-or-http'`: prefers HTTP, while honoring explicit `provider='agy-acp'` routes.
 */
export function createDefaultLlmAdapter(
  getConfig: () => Readonly<SharedLlmConfig>,
  deps: {
    readonly fetchImpl?: HttpFetchLike
    readonly acpOptions?: AgyAcpAdapterOptions
  } = {},
): AuxiliaryLlmAdapter {
  const acpAdapter = new AgyAcpLlmAdapter(getConfig, deps.acpOptions)
  const httpAdapter = new HttpOpenAiLlmAdapter(getConfig, deps.fetchImpl)

  const orderedForMode = (): readonly AuxiliaryLlmAdapter[] => {
    const mode = getConfig().mode
    if (mode === 'http-only') return [httpAdapter]
    if (mode === 'agy-acp') return [acpAdapter, httpAdapter]
    return [httpAdapter, acpAdapter]
  }

  return {
    name: 'default-composite',
    async listAvailableModels(): Promise<AvailableModelInfo[]> {
      return new CompositeLlmAdapter(orderedForMode()).listAvailableModels()
    },
    async resolveRoute(
      override?: { readonly provider?: string; readonly model?: string },
      context?: AuxiliaryLlmContext,
    ): Promise<AuxiliaryRoute | null> {
      return new CompositeLlmAdapter(orderedForMode()).resolveRoute(override, context)
    },
    async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
      return new CompositeLlmAdapter(orderedForMode()).complete(params)
    },
    dispose(): void {
      acpAdapter.dispose()
    },
  }
}

