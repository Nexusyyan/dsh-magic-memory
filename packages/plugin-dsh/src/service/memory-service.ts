/**
 * Thin Cordis Service (`ctx.magicMemory`) wrapping `@magic-memory/core`'s `MemoryEngine`.
 * Converges default DSH storage onto shared `~/.magic-memory/memory.db` (warning cleanly
 * when legacy `$DSH_HOME/magic-memory/memory.db` exists), delegates all `MemoryEngine`
 * methods/sub-services via prototype forwarding + TS interface merging, and provides
 * Route-A local Daemon single-writer proxying when a live daemon manages the same DB.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  MemoryEngine,
  backupCorruptFile,
  normalizeCanonicalPath,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  type DreamCallback,
  type DreamRunRecord,
  type DreamTaskName,
  type ExtractCallback,
  type FetchLike,
  type HttpFetchLike,
  type MagicMemorySettingsPatch,
  type ProcessQueueCallback,
  type QueueProcessResult,
  type RpcResponseEnvelope,
  type SettingsGetResponse,
  type SettingsReindexEmbeddingsResponse,
  type ToolExecutionResult,
} from '@magic-memory/core'
import { createDshCompositeLlmAdapter } from '../background/llm-helper.js'
import { createLiveConfigView, unwrapVolatile, type MagicMemoryConfig } from '../config.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    magicMemory: MagicMemoryService
  }
}

export interface DshDaemonProbeResult {
  readonly online: boolean
  readonly sameDb: boolean
  readonly workerHealthy: boolean
  readonly workerWarnings: readonly string[]
  readonly baseUrl: string | null
  readonly token: string | null
  readonly dbPath: string | null
  readonly version: string | null
  readonly coreVersion: string | null
  readonly schemaVersion: number | null
  readonly pid: number | null
  readonly daemonStatePresent: boolean
  readonly reason: string
}

export interface MagicMemoryServiceDeps {
  readonly fetchImpl?: FetchLike
  readonly env?: NodeJS.ProcessEnv
  readonly enableDaemonProxy?: boolean
  readonly daemonStatePath?: string
  readonly daemonTokenPath?: string
  readonly daemonProbeTimeoutMs?: number
  readonly daemonProbeCacheTtlMs?: number
  readonly daemonFetchImpl?: typeof fetch
}

export type { DreamCallback, ExtractCallback, ProcessQueueCallback }

const DEFAULT_DAEMON_PROBE_TIMEOUT_MS = 300
const DEFAULT_DAEMON_PROBE_CACHE_TTL_MS = 15_000
const DAEMON_RPC_TIMEOUT_MS = 30_000
const DAEMON_LONG_RPC_TIMEOUT_MS = 180_000

interface DaemonStateSnapshot {
  readonly pid?: number
  readonly host?: string
  readonly port?: number
  readonly url?: string
  readonly dbPath?: string
  readonly tokenPath?: string
  readonly version?: string
  readonly coreVersion?: string
}

function resolveDefaultDshDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const dshHome = env['DSH_HOME']?.trim() ? resolve(env['DSH_HOME'].trim()) : join(homedir(), '.dsh')
  return join(dshHome, 'magic-memory', 'memory.db')
}

function canonicalizeDbPath(rawPath: string | undefined | null): string {
  const trimmed = (rawPath ?? '').trim()
  if (!trimmed || trimmed === ':memory:') return ''
  if (existsSync(trimmed)) {
    const norm = normalizeCanonicalPath(trimmed)
    return process.platform === 'win32' ? norm.toLowerCase() : norm
  }
  const abs = resolve(trimmed)
  const parent = dirname(abs)
  let resolvedPath = abs
  if (existsSync(parent)) {
    try {
      resolvedPath = join(realpathSync(parent), basename(abs))
    } catch {
      resolvedPath = abs
    }
  }
  const norm = normalizeCanonicalPath(resolvedPath)
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function dbPathsMatch(a: string | undefined | null, b: string | undefined | null): boolean {
  const ca = canonicalizeDbPath(a)
  const cb = canonicalizeDbPath(b)
  return ca.length > 0 && ca === cb
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

function resolveLoopbackBaseUrl(state: DaemonStateSnapshot): string | null {
  if (typeof state.url === 'string' && state.url.trim().length > 0) {
    try {
      const parsed = new URL(state.url.trim())
      if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) return null
      return `${parsed.protocol}//${parsed.host}`
    } catch {
      return null
    }
  }
  if (typeof state.port !== 'number' || !Number.isInteger(state.port) || state.port <= 0 || state.port > 65535) {
    return null
  }
  const rawHost = typeof state.host === 'string' && state.host.trim().length > 0 ? state.host.trim() : '127.0.0.1'
  if (!isLoopbackHost(rawHost)) return null
  const hostPart = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost
  return `http://${hostPart}:${state.port}`
}

function readDaemonToken(statePath: string, state: DaemonStateSnapshot, explicitTokenPath?: string): string | null {
  const candidates = [
    explicitTokenPath,
    join(dirname(statePath), 'daemon.token'),
    typeof state.tokenPath === 'string' ? state.tokenPath.trim() : undefined,
  ]
  for (const cand of candidates) {
    if (!cand) continue
    try {
      if (!existsSync(cand)) continue
      const token = readFileSync(cand, 'utf8').trim()
      if (token.length >= 16) return token
    } catch {
      // Try next candidate
    }
  }
  return null
}

function readStateFileFingerprint(statePath: string): string {
  try {
    const st = statSync(statePath)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

function makeOfflineProbe(reason: string, daemonStatePresent: boolean, sameDb = false): DshDaemonProbeResult {
  return {
    online: false,
    sameDb,
    workerHealthy: false,
    workerWarnings: [],
    baseUrl: null,
    token: null,
    dbPath: null,
    version: null,
    coreVersion: null,
    schemaVersion: null,
    pid: null,
    daemonStatePresent,
    reason,
  }
}

function combineAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeoutSignal
  return AbortSignal.any([signal, timeoutSignal])
}

/**
 * Unified single-DB path resolver for DSH and cross-agent setups:
 * 1. Explicit `':memory:'` stays `':memory:'`.
 * 2. `MAGIC_MEMORY_DB` env var always overrides disk path.
 * 3. Explicit custom disk paths (other than default `$DSH_HOME/magic-memory/memory.db`) are respected verbatim.
 * 4. Empty path or default `$DSH_HOME/magic-memory/memory.db` always converges to shared
 *    `~/.magic-memory/memory.db` (or `~/.magic-memory/config.json#dbPath`) to eliminate dual-DB splits.
 */
export function resolveDshDbPath(configuredDbPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = configuredDbPath?.trim() ?? ''
  if (trimmed === ':memory:') return ':memory:'

  const fromEnv = env['MAGIC_MEMORY_DB']?.trim()
  if (fromEnv) return fromEnv === ':memory:' ? ':memory:' : resolve(fromEnv)

  const defaultDshPath = resolveDefaultDshDbPath(env)
  const sharedDbPath = resolveSharedDbPath(env)

  if (trimmed) {
    const resolvedConfigured = resolve(trimmed)
    if (resolvedConfigured === defaultDshPath) {
      return sharedDbPath
    }
    return resolvedConfigured
  }

  return sharedDbPath
}

/**
 * Detect whether a legacy `$DSH_HOME/magic-memory/memory.db` coexists alongside the active shared DB
 * and return an actionable warning guiding the user to run `pnpm migrate:dsh-db`.
 */
export function detectLegacyDshDbWarning(
  configuredDbPath: string | undefined,
  effectiveDbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!effectiveDbPath || effectiveDbPath === ':memory:') return null
  const defaultDshPath = resolveDefaultDshDbPath(env)
  const trimmed = configuredDbPath?.trim() ?? ''
  const convergedFromDefault = trimmed.length === 0 || resolve(trimmed) === defaultDshPath
  if (!convergedFromDefault) return null
  if (!existsSync(defaultDshPath)) return null
  if (dbPathsMatch(defaultDshPath, effectiveDbPath)) return null

  return (
    `[dsh-magic-memory] Legacy DSH memory database detected at "${defaultDshPath}", `
    + `while Magic Memory is using the shared database at "${effectiveDbPath}". `
    + 'Run "pnpm migrate:dsh-db" to safely merge legacy DSH memories without data loss.'
  )
}

class DshDaemonProxyClient {
  private readonly statePath: string
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly enabled: boolean
  private cached: { readonly result: DshDaemonProbeResult; readonly expiresAt: number; readonly fingerprint: string } | null = null
  private inflightProbe: Promise<DshDaemonProbeResult> | null = null

  constructor(private readonly opts: {
    readonly targetDbPath: string
    readonly env: NodeJS.ProcessEnv
    readonly daemonStatePath?: string
    readonly daemonTokenPath?: string
    readonly probeTimeoutMs?: number
    readonly probeCacheTtlMs?: number
    readonly enableDaemonProxy?: boolean
    readonly fetchImpl?: typeof fetch
  }) {
    this.statePath = opts.daemonStatePath ?? join(resolveSharedHomeDir(opts.env), 'daemon.json')
    this.cacheTtlMs = Math.max(0, opts.probeCacheTtlMs ?? DEFAULT_DAEMON_PROBE_CACHE_TTL_MS)
    this.timeoutMs = Math.max(50, opts.probeTimeoutMs ?? DEFAULT_DAEMON_PROBE_TIMEOUT_MS)
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    const envDisabled = opts.env['MAGIC_MEMORY_DISABLE_DAEMON_PROXY']?.trim() === '1'
    this.enabled =
      opts.enableDaemonProxy !== false
      && !envDisabled
      && Boolean(opts.targetDbPath)
      && opts.targetDbPath !== ':memory:'
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  invalidate(): void {
    this.cached = null
  }

  async probe(forceRefresh = false): Promise<DshDaemonProbeResult> {
    if (!this.enabled) return makeOfflineProbe('proxy_disabled', false)
    const fingerprint = readStateFileFingerprint(this.statePath)
    const now = Date.now()
    if (
      !forceRefresh
      && this.cacheTtlMs > 0
      && this.cached
      && this.cached.fingerprint === fingerprint
      && now < this.cached.expiresAt
    ) {
      return this.cached.result
    }
    if (this.inflightProbe) return this.inflightProbe

    const run = this.probeUncached().then(result => {
      const ttl = result.online ? this.cacheTtlMs : Math.min(this.cacheTtlMs, 5_000)
      this.cached = {
        result,
        expiresAt: Date.now() + ttl,
        fingerprint: readStateFileFingerprint(this.statePath),
      }
      return result
    }).finally(() => {
      this.inflightProbe = null
    })

    this.inflightProbe = run
    return run
  }

  private async probeUncached(): Promise<DshDaemonProbeResult> {
    if (!existsSync(this.statePath)) return makeOfflineProbe('no_daemon_state', false)

    let rawStateText: string
    try {
      rawStateText = readFileSync(this.statePath, 'utf8')
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[magic-memory:plugin-dsh] warning: failed to read daemon.json at "${this.statePath}": ${msg}\n`)
      return makeOfflineProbe('unreadable_daemon_state', true)
    }

    let state: DaemonStateSnapshot
    try {
      const parsed = JSON.parse(rawStateText) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        backupCorruptFile(this.statePath, 'expected a JSON object', 'daemon.json')
        return makeOfflineProbe('invalid_daemon_state', true)
      }
      state = parsed as DaemonStateSnapshot
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      backupCorruptFile(this.statePath, `invalid JSON: ${msg}`, 'daemon.json')
      return makeOfflineProbe('unreadable_daemon_state', true)
    }

    if (typeof state.dbPath === 'string' && state.dbPath.trim().length > 0) {
      if (!dbPathsMatch(this.opts.targetDbPath, state.dbPath)) {
        return makeOfflineProbe('db_mismatch', false, false)
      }
    }

    if (typeof state.pid === 'number') {
      if (state.pid === process.pid) return makeOfflineProbe('self_pid', false, false)
      if (!isPidAlive(state.pid)) return makeOfflineProbe('dead_pid', true, true)
    }

    const baseUrl = resolveLoopbackBaseUrl(state)
    if (!baseUrl) return makeOfflineProbe('invalid_daemon_address', true, true)

    const token = readDaemonToken(this.statePath, state, this.opts.daemonTokenPath)
    if (!token) return makeOfflineProbe('missing_daemon_token', true, true)

    try {
      const resp = await this.fetchImpl(`${baseUrl}/health`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!resp.ok) return makeOfflineProbe(`health_http_${resp.status}`, true, true)
      const body = (await resp.json()) as Record<string, unknown>
      if (body['ok'] !== true) return makeOfflineProbe('health_not_ok', true, true)

      const healthPid = typeof body['pid'] === 'number' ? body['pid'] : null
      if (healthPid !== null && healthPid === process.pid) return makeOfflineProbe('self_pid', false, false)

      const healthDbPath = typeof body['dbPath'] === 'string' ? body['dbPath'].trim() : ''
      if (!healthDbPath) return makeOfflineProbe('health_unauthenticated', true, true)
      if (!dbPathsMatch(this.opts.targetDbPath, healthDbPath)) {
        return makeOfflineProbe('db_mismatch', false, false)
      }

      const workerHealthy = body['ok'] === true && body['workerHealthy'] === true
      const workerWarnings = Array.isArray(body['workerWarnings'])
        ? body['workerWarnings'].filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
        : []

      return {
        online: true,
        sameDb: true,
        workerHealthy,
        workerWarnings,
        baseUrl,
        token,
        dbPath: healthDbPath,
        version: typeof body['version'] === 'string' ? body['version'] : typeof state.version === 'string' ? state.version : null,
        coreVersion: typeof body['coreVersion'] === 'string' ? body['coreVersion'] : typeof state.coreVersion === 'string' ? state.coreVersion : null,
        schemaVersion: typeof body['schemaVersion'] === 'number' ? body['schemaVersion'] : null,
        pid: healthPid ?? (typeof state.pid === 'number' ? state.pid : null),
        daemonStatePresent: true,
        reason: 'ok',
      }
    } catch (err: unknown) {
      return makeOfflineProbe(`health_unreachable:${err instanceof Error ? err.message : String(err)}`, true, true)
    }
  }

  async callRpc(
    op: string,
    payload: Record<string, unknown>,
    opts: { readonly allowAdminRpc?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<
    | { readonly proxied: true; readonly envelope: RpcResponseEnvelope }
    | { readonly proxied: false; readonly shouldWarn: boolean; readonly reason: string }
  > {
    const probe = await this.probe()
    if (!probe.online || !probe.sameDb || !probe.baseUrl || !probe.token) {
      return { proxied: false, shouldWarn: probe.daemonStatePresent && probe.sameDb, reason: probe.reason }
    }

    const normalizedOp = op.startsWith('magic-memory/') ? op.slice('magic-memory/'.length) : op
    const timeoutMs =
      normalizedOp === 'dreamer.run' || normalizedOp === 'settings.reindexEmbeddings' || normalizedOp === 'queue.process'
        ? DAEMON_LONG_RPC_TIMEOUT_MS
        : DAEMON_RPC_TIMEOUT_MS
    try {
      const resp = await this.fetchImpl(`${probe.baseUrl}/api/magic-memory`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${probe.token}`,
        },
        body: JSON.stringify({
          op,
          payload,
          defaultHarness: 'dsh',
          ...(opts.allowAdminRpc !== undefined ? { allowAdminRpc: opts.allowAdminRpc } : {}),
        }),
        signal: combineAbortSignals(timeoutMs, signal),
      })
      if (!resp.ok) {
        this.invalidate()
        return { proxied: false, shouldWarn: true, reason: `HTTP ${resp.status}` }
      }
      const parsed = (await resp.json()) as Partial<RpcResponseEnvelope>
      if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
        return { proxied: true, envelope: parsed as RpcResponseEnvelope }
      }
      this.invalidate()
      return { proxied: false, shouldWarn: true, reason: 'invalid_rpc_response' }
    } catch (err: unknown) {
      if (signal?.aborted) throw err
      this.invalidate()
      return { proxied: false, shouldWarn: true, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  async callTool(
    tool: string,
    args: Record<string, unknown>,
    opts: { readonly isSubagent?: boolean; readonly defaultCwd?: string } = {},
    signal?: AbortSignal,
  ): Promise<
    | { readonly proxied: true; readonly result: ToolExecutionResult }
    | { readonly proxied: false; readonly shouldWarn: boolean; readonly reason: string }
  > {
    const probe = await this.probe()
    if (!probe.online || !probe.sameDb || !probe.baseUrl || !probe.token) {
      return { proxied: false, shouldWarn: probe.daemonStatePresent && probe.sameDb, reason: probe.reason }
    }

    const timeoutMs = tool === 'ctx_extract' || tool === 'ctx_dream' ? DAEMON_LONG_RPC_TIMEOUT_MS : DAEMON_RPC_TIMEOUT_MS
    try {
      const resp = await this.fetchImpl(`${probe.baseUrl}/api/magic-memory/tool`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${probe.token}`,
        },
        body: JSON.stringify({
          tool,
          args,
          sourceHarness: 'dsh',
          isSubagent: opts.isSubagent ?? false,
          ...(opts.defaultCwd ? { defaultCwd: opts.defaultCwd } : {}),
        }),
        signal: combineAbortSignals(timeoutMs, signal),
      })
      if (!resp.ok) {
        this.invalidate()
        return { proxied: false, shouldWarn: true, reason: `HTTP ${resp.status}` }
      }
      const parsed = (await resp.json()) as { ok?: unknown; result?: unknown }
      const resObj = parsed?.result as Partial<ToolExecutionResult> | undefined
      if (
        parsed?.ok === true
        && resObj
        && typeof resObj === 'object'
        && typeof resObj.text === 'string'
        && typeof resObj.data === 'object'
        && resObj.data !== null
      ) {
        return { proxied: true, result: resObj as ToolExecutionResult }
      }
      this.invalidate()
      return { proxied: false, shouldWarn: true, reason: 'invalid_tool_response' }
    } catch (err: unknown) {
      if (signal?.aborted) throw err
      this.invalidate()
      return { proxied: false, shouldWarn: true, reason: err instanceof Error ? err.message : String(err) }
    }
  }
}

const ENGINE_SUBSERVICES = [
  'storage', 'leases', 'embeddings', 'decisions', 'searchEngine', 'projectResolver',
  'turnQueue', 'snapshots', 'store', 'settings', 'maintenance', 'defaultHarness',
] as const

export interface MagicMemoryService extends MemoryEngine {}

export class MagicMemoryService extends Service {
  readonly engine: MemoryEngine
  readonly legacyDbWarning: string | null
  private readonly daemonProxy: DshDaemonProxyClient

  constructor(ctx: Context, config: Partial<MagicMemoryConfig> = {}, deps: MagicMemoryServiceDeps = {}) {
    super(ctx, 'magicMemory')

    const env = deps.env ?? process.env
    const configuredDbPath = unwrapVolatile(config.dbPath)
    const effectiveDbPath = resolveDshDbPath(configuredDbPath, env)
    if (effectiveDbPath !== ':memory:') {
      mkdirSync(dirname(effectiveDbPath), { recursive: true })
    }

    this.legacyDbWarning = detectLegacyDshDbWarning(configuredDbPath, effectiveDbPath, env)
    if (this.legacyDbWarning) {
      if (ctx.logger?.warn) {
        ctx.logger.warn(this.legacyDbWarning)
      } else {
        console.warn(this.legacyDbWarning)
      }
    }

    this.engine = new MemoryEngine(createLiveConfigView(config, effectiveDbPath), {
      fetchImpl: deps.fetchImpl,
      defaultHarness: 'dsh',
    })

    this.daemonProxy = new DshDaemonProxyClient({
      targetDbPath: this.engine.storage.path,
      env,
      daemonStatePath: deps.daemonStatePath,
      daemonTokenPath: deps.daemonTokenPath,
      probeTimeoutMs: deps.daemonProbeTimeoutMs,
      probeCacheTtlMs: deps.daemonProbeCacheTtlMs,
      enableDaemonProxy: deps.enableDaemonProxy,
      fetchImpl: deps.daemonFetchImpl,
    })

    this.engine.setLlmAdapter(
      createDshCompositeLlmAdapter(
        ctx,
        () => this.engine.getConfig().llm,
        deps.fetchImpl as unknown as HttpFetchLike | undefined,
      ),
    )

    for (const key of ENGINE_SUBSERVICES) {
      Object.defineProperty(this, key, { value: this.engine[key], enumerable: true, configurable: true })
    }

    ctx.effect(() => () => {
      this.engine.dispose()
    })
  }

  isDaemonProxyEnabled(): boolean {
    return this.daemonProxy.isEnabled
  }

  probeLocalDaemon(forceRefresh = false): Promise<DshDaemonProbeResult> {
    return this.daemonProxy.probe(forceRefresh)
  }

  proxyDaemonRpc(
    op: string,
    payload: Record<string, unknown>,
    opts?: { readonly allowAdminRpc?: boolean },
    signal?: AbortSignal,
  ) {
    return this.daemonProxy.callRpc(op, payload, opts, signal)
  }

  proxyDaemonTool(
    tool: string,
    args: Record<string, unknown>,
    opts?: { readonly isSubagent?: boolean; readonly defaultCwd?: string },
    signal?: AbortSignal,
  ) {
    return this.daemonProxy.callTool(tool, args, opts, signal)
  }

  async updateSettings(patch: MagicMemorySettingsPatch): Promise<SettingsGetResponse> {
    if (this.daemonProxy.isEnabled) {
      const res = await this.daemonProxy.callRpc('settings.update', { patch }, { allowAdminRpc: true })
      if (res.proxied) {
        if (res.envelope.ok) return res.envelope.value as SettingsGetResponse
        throw new Error(res.envelope.error.message)
      }
      if (res.shouldWarn) {
        this.ctx.logger?.warn?.('[dsh-magic-memory] daemon proxy unavailable for settings.update (%s); falling back locally', res.reason)
      }
    }
    return this.engine.updateSettings(patch)
  }

  async reindexProjectEmbeddings(projectId: string, signal?: AbortSignal): Promise<SettingsReindexEmbeddingsResponse> {
    if (this.daemonProxy.isEnabled) {
      const res = await this.daemonProxy.callRpc('settings.reindexEmbeddings', { projectId }, { allowAdminRpc: true }, signal)
      if (res.proxied) {
        if (res.envelope.ok) return res.envelope.value as SettingsReindexEmbeddingsResponse
        throw new Error(res.envelope.error.message)
      }
      if (res.shouldWarn) {
        this.ctx.logger?.warn?.('[dsh-magic-memory] daemon proxy unavailable for settings.reindexEmbeddings (%s); falling back locally', res.reason)
      }
    }
    return this.engine.reindexProjectEmbeddings(projectId, signal)
  }

  async triggerDream(projectId: string, taskName?: DreamTaskName, signal?: AbortSignal): Promise<DreamRunRecord[]> {
    if (this.daemonProxy.isEnabled) {
      const res = await this.daemonProxy.callRpc(
        'dreamer.run',
        { projectId, ...(taskName ? { taskName } : {}) },
        { allowAdminRpc: true },
        signal,
      )
      if (res.proxied) {
        if (res.envelope.ok) return ((res.envelope.value as { runs?: DreamRunRecord[] })?.runs ?? [])
        throw new Error(res.envelope.error.message)
      }
      if (res.shouldWarn) {
        this.ctx.logger?.warn?.('[dsh-magic-memory] daemon proxy unavailable for dreamer.run (%s); falling back locally', res.reason)
      }
    }
    return this.engine.triggerDream(projectId, taskName, signal)
  }

  async triggerProcessQueue(force = false, signal?: AbortSignal): Promise<QueueProcessResult> {
    if (this.daemonProxy.isEnabled) {
      const res = await this.daemonProxy.callRpc('queue.process', { force }, { allowAdminRpc: true }, signal)
      if (res.proxied) {
        if (res.envelope.ok) return res.envelope.value as QueueProcessResult
        throw new Error(res.envelope.error.message)
      }
      if (res.shouldWarn) {
        this.ctx.logger?.warn?.('[dsh-magic-memory] daemon proxy unavailable for queue.process (%s); falling back locally', res.reason)
      }
    }
    return this.engine.triggerProcessQueue(force, signal)
  }
}

for (const key of Object.getOwnPropertyNames(MemoryEngine.prototype)) {
  if (key === 'constructor' || key in MagicMemoryService.prototype) continue
  const fn = Object.getOwnPropertyDescriptor(MemoryEngine.prototype, key)?.value
  if (typeof fn !== 'function') continue
  Object.defineProperty(MagicMemoryService.prototype, key, {
    configurable: true,
    writable: true,
    value(this: MagicMemoryService, ...args: unknown[]) {
      return (fn as (this: MemoryEngine, ...a: unknown[]) => unknown).apply(this.engine, args)
    },
  })
}
