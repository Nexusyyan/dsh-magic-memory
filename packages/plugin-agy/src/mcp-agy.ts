/**
 * Native Antigravity (AGY) MCP Server & MCP App host (`@magic-memory/plugin-agy`).
 *
 * - Reuses the single canonical `registerMemoryMcpTools` registrar from `@magic-memory/daemon`.
 * - Adds AGY MCP App registrations (`open_magic_memory`, `magic_memory_rpc`, `ui://magic-memory/app.html`).
 * - Route-A single-writer convergence: proxies write/maintenance tool calls and write/admin RPC
 *   actions to an online local `magic-memoryd` managing the same DB (`POST /api/magic-memory/tool`
 *   and `POST /api/magic-memory`), smoothly falling back to the in-process WAL `MemoryEngine`
 *   with a clear warning when the daemon is offline or unreachable.
 * - Health-aware background boundary: probes `GET /health` (`ok === true && workerHealthy === true`)
 *   with a short cache before backing off local `QueueWorker` polling so an unhealthy daemon never
 *   silently stalls extraction.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  DEFAULT_SEARCH_MIN_SCORE,
  GLOBAL_PROJECT_ID,
  MemoryEngine,
  QueueWorker,
  backupCorruptFile,
  dispatchMagicMemoryAction,
  normalizeCanonicalPath,
  resolveMcpMinScore,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  resolveToolProjectContext,
  type AuxiliaryLlmAdapter,
  type HarnessId,
  type RpcDispatchResolvers,
  type RpcResponseEnvelope,
  type ToolExecutionResult,
} from '@magic-memory/core'
import { MAGIC_MEMORY_MCP_INSTRUCTIONS, registerMemoryMcpTools } from '@magic-memory/daemon'
import { isEphemeralWorkspaceDir, isPluginInstallRoot } from './project-context.js'

export const DEFAULT_MCP_SEARCH_MIN_SCORE = DEFAULT_SEARCH_MIN_SCORE
export { resolveMcpMinScore }

export const MAGIC_MEMORY_APP_URI = 'ui://magic-memory/app.html'
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'
export const MAGIC_MEMORY_SERVER_NAME = 'magic-memory'
export const MAGIC_MEMORY_SERVER_VERSION = '0.3.0'
const DEFAULT_BG_TICK_INTERVAL_MS = 60_000
const DEFAULT_DAEMON_PROBE_TIMEOUT_MS = 300
const DEFAULT_DAEMON_PROBE_CACHE_TTL_MS = 15_000
const DAEMON_TOOL_TIMEOUT_MS = 30_000
const DAEMON_LONG_TOOL_TIMEOUT_MS = 180_000

const CTX_MEMORY_WRITE_ACTIONS: ReadonlySet<string> = new Set<string>([
  'write',
  'update',
  'archive',
  'restore',
  'merge',
  'revert',
])

const DAEMON_PROXIED_RPC_OPS: ReadonlySet<string> = new Set<string>([
  'memories.create',
  'memories.update',
  'memories.archive',
  'memories.restore',
  'memories.revert',
  'memories.unmerge',
  'memories.resolveConflict',
  'extract.now',
  'dreamer.run',
  'snapshots.create',
  'snapshots.restore',
  'queue.process',
  'queue.requeue',
  'settings.update',
  'settings.testLlm',
  'settings.listHttpModels',
  'settings.testEmbedding',
  'settings.testDecision',
  'settings.reindexEmbeddings',
])
const MCP_ADMIN_RPC_OPS: ReadonlySet<string> = new Set<string>([
  'settings.update',
  'settings.testLlm',
  'settings.listHttpModels',
  'settings.testEmbedding',
  'settings.testDecision',
  'snapshots.restore',
])
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/
const ALLOWED_ENV_NAMES: ReadonlySet<string> = new Set<string>([
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'COHERE_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'PERPLEXITY_API_KEY',
  'SILICONFLOW_API_KEY',
  'DASHSCOPE_API_KEY',
  'ZHIPU_API_KEY',
  'MOONSHOT_API_KEY',
  'VOLCENGINE_API_KEY',
  'ARK_API_KEY',
  'CEREBRAS_API_KEY',
  'NVIDIA_API_KEY',
  'VOYAGE_API_KEY',
  'JINA_API_KEY',
  'OLLAMA_API_KEY',
  'HUGGINGFACE_API_KEY',
  'HF_API_KEY',
  'BAILIAN_API_KEY',
  'MINIMAX_API_KEY',
  'STEPFUN_API_KEY',
  'YI_API_KEY',
  'QWEN_API_KEY',
])
const DISALLOWED_MM_ENV_NAMES: ReadonlySet<string> = new Set<string>([
  'MAGIC_MEMORY_HOME',
  'MAGIC_MEMORY_DB',
  'MAGIC_MEMORY_APP_HTML',
  'MAGIC_MEMORY_INTERNAL',
  'MAGIC_MEMORY_HEADLESS_DAEMON',
  'MAGIC_MEMORY_MCP_ALLOW_ADMIN_RPC',
])
const SAFE_ENV_SUFFIXES = [
  '_LLM_API_KEY',
  '_EMBEDDING_API_KEY',
  '_DECISION_API_KEY',
  '_OPENAI_API_KEY',
  '_GEMINI_API_KEY',
] as const

function asPlainObj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isAllowedEnvNameLocal(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed.length === 0) return true
  if (!ENV_VAR_NAME_RE.test(trimmed)) return false
  if (ALLOWED_ENV_NAMES.has(trimmed)) return true
  if (trimmed.startsWith('MAGIC_MEMORY_') && trimmed.length > 'MAGIC_MEMORY_'.length) {
    return !DISALLOWED_MM_ENV_NAMES.has(trimmed)
  }
  return SAFE_ENV_SUFFIXES.some(suffix => trimmed.endsWith(suffix) && trimmed.length > suffix.length)
}

function normalizeEndpointLocal(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const protocol = parsed.protocol.toLowerCase()
    const hostname = parsed.hostname.toLowerCase()
    const port = parsed.port ? `:${parsed.port}` : ''
    const userinfo = parsed.username || parsed.password ? `${parsed.username}:${parsed.password}@` : ''
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${protocol}//${userinfo}${hostname}${port}${pathname}${parsed.search}${parsed.hash}`
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

function forbiddenRpc(message: string): RpcResponseEnvelope {
  return { ok: false, error: { code: 'magic-memory/forbidden', message, details: {} } }
}

function checkSectionSecretGuard(
  section: 'llm' | 'embedding' | 'decision',
  current: { readonly endpoint: string; readonly apiKey?: string; readonly apiKeyEnv: string },
  draft: Record<string, unknown>,
): RpcResponseEnvelope | null {
  if (draft['apiKeyEnv'] !== undefined) {
    if (typeof draft['apiKeyEnv'] !== 'string') {
      return forbiddenRpc(`Invalid ${section} apiKeyEnv: expected a string.`)
    }
    if (!isAllowedEnvNameLocal(draft['apiKeyEnv'])) {
      return forbiddenRpc(
        `Disallowed ${section} apiKeyEnv "${draft['apiKeyEnv'].trim()}". Only approved AI provider API key environment variables (or empty string) are permitted.`,
      )
    }
  }
  const hasStoredKey = Boolean(current.apiKey?.trim())
  const hasExplicitNewKey = typeof draft['apiKey'] === 'string' && draft['apiKey'].trim().length > 0
  const clearsKey = draft['clearApiKey'] === true
  const endpointChanged =
    typeof draft['endpoint'] === 'string'
    && normalizeEndpointLocal(draft['endpoint']) !== normalizeEndpointLocal(current.endpoint)
  const apiKeyEnvChanged =
    typeof draft['apiKeyEnv'] === 'string'
    && draft['apiKeyEnv'].trim() !== current.apiKeyEnv.trim()
  if (hasStoredKey && (endpointChanged || apiKeyEnvChanged) && !hasExplicitNewKey && !clearsKey) {
    return forbiddenRpc(
      `Cannot reuse stored ${section} API key when changing endpoint or apiKeyEnv. Re-enter apiKey or set clearApiKey: true.`,
    )
  }
  return null
}

function checkAcpBinaryPathGuard(
  currentAcpBinaryPath: string | undefined,
  llmDraft: Record<string, unknown>,
): RpcResponseEnvelope | null {
  if (llmDraft['acpBinaryPath'] === undefined) return null
  if (typeof llmDraft['acpBinaryPath'] !== 'string') {
    return forbiddenRpc('Modifying acpBinaryPath via magic_memory_rpc is forbidden. Configure acpBinaryPath in local startup config or AGY_BIN instead.')
  }
  const requested = llmDraft['acpBinaryPath'].trim()
  const current = (currentAcpBinaryPath ?? '').trim()
  if (requested.length > 0 && requested !== current) {
    return forbiddenRpc('Modifying acpBinaryPath via magic_memory_rpc is forbidden. Configure acpBinaryPath in local startup config or AGY_BIN instead.')
  }
  return null
}

function checkDecisionInheritedGuard(
  cur: ReturnType<MemoryEngine['getConfig']>,
  decDraft: Record<string, unknown> | undefined,
  embDraft: Record<string, unknown> | undefined,
): RpcResponseEnvelope | null {
  if (!cur.decision.apiKey?.trim()) return null
  const nextDecEndpoint = typeof decDraft?.['endpoint'] === 'string' ? decDraft['endpoint'].trim() : cur.decision.endpoint.trim()
  if (nextDecEndpoint.length > 0) return null
  const nextEmbProvider = typeof embDraft?.['provider'] === 'string' ? embDraft['provider'] : cur.embedding.provider
  const nextEmbEndpoint = typeof embDraft?.['endpoint'] === 'string' ? embDraft['endpoint'].trim() : cur.embedding.endpoint.trim()
  if (nextEmbProvider !== 'gemini' || nextEmbEndpoint.length === 0) return null
  const hasNewKey = typeof decDraft?.['apiKey'] === 'string' && decDraft['apiKey'].trim().length > 0
  const clearsKey = decDraft?.['clearApiKey'] === true
  if (hasNewKey || clearsKey) return null
  const prevInherited =
    cur.decision.endpoint.trim().length === 0 && cur.embedding.provider === 'gemini'
      ? normalizeEndpointLocal(cur.embedding.endpoint)
      : ''
  if (normalizeEndpointLocal(nextEmbEndpoint) !== prevInherited) {
    return forbiddenRpc(
      'Cannot reuse stored decision API key after changing inherited embedding endpoint. Re-enter decision apiKey or set clearApiKey: true.',
    )
  }
  return null
}

function stripAcpBinaryPathFromSection(section: unknown): Record<string, unknown> {
  const copy = { ...asPlainObj(section) }
  delete copy['acpBinaryPath']
  return copy
}

function guardAndSanitizeMcpRpc(
  engine: MemoryEngine,
  rawOp: string,
  rawPayload: Record<string, unknown>,
  allowAdminRpc: boolean,
): { readonly denied: RpcResponseEnvelope } | { readonly denied: null; readonly payload: Record<string, unknown> } {
  const op = rawOp.startsWith('magic-memory/') ? rawOp.slice('magic-memory/'.length) : rawOp
  if (!allowAdminRpc && MCP_ADMIN_RPC_OPS.has(op)) {
    return { denied: forbiddenRpc(`Administrative RPC action "${op}" is not permitted on magic_memory_rpc`) }
  }

  const cur = engine.getConfig()
  if (op === 'settings.update') {
    const hasNestedPatch = rawPayload['patch'] !== undefined && typeof rawPayload['patch'] === 'object' && rawPayload['patch'] !== null && !Array.isArray(rawPayload['patch'])
    const patch = { ...asPlainObj(hasNestedPatch ? rawPayload['patch'] : rawPayload) }
    if (patch['llm'] !== undefined) {
      const llmDraft = asPlainObj(patch['llm'])
      const acpDenied = checkAcpBinaryPathGuard(cur.llm.acpBinaryPath, llmDraft)
      if (acpDenied) return { denied: acpDenied }
      const llmDenied = checkSectionSecretGuard('llm', cur.llm, llmDraft)
      if (llmDenied) return { denied: llmDenied }
      patch['llm'] = stripAcpBinaryPathFromSection(llmDraft)
    }
    if (patch['embedding'] !== undefined) {
      const embDenied = checkSectionSecretGuard('embedding', cur.embedding, asPlainObj(patch['embedding']))
      if (embDenied) return { denied: embDenied }
    }
    if (patch['decision'] !== undefined) {
      const decDenied = checkSectionSecretGuard('decision', cur.decision, asPlainObj(patch['decision']))
      if (decDenied) return { denied: decDenied }
    }
    if (patch['embedding'] !== undefined || patch['decision'] !== undefined) {
      const inheritedDenied = checkDecisionInheritedGuard(
        cur,
        patch['decision'] !== undefined ? asPlainObj(patch['decision']) : undefined,
        patch['embedding'] !== undefined ? asPlainObj(patch['embedding']) : undefined,
      )
      if (inheritedDenied) return { denied: inheritedDenied }
    }
    return { denied: null, payload: hasNestedPatch ? { ...rawPayload, patch } : patch }
  }

  if (op === 'settings.testLlm' || op === 'settings.listHttpModels') {
    if (rawPayload['llm'] !== undefined) {
      const llmDraft = asPlainObj(rawPayload['llm'])
      const acpDenied = checkAcpBinaryPathGuard(cur.llm.acpBinaryPath, llmDraft)
      if (acpDenied) return { denied: acpDenied }
      const llmDenied = checkSectionSecretGuard('llm', cur.llm, llmDraft)
      if (llmDenied) return { denied: llmDenied }
      return { denied: null, payload: { ...rawPayload, llm: stripAcpBinaryPathFromSection(llmDraft) } }
    }
    return { denied: null, payload: rawPayload }
  }

  if (op === 'settings.testEmbedding') {
    const embDraft = asPlainObj(rawPayload['embedding'] ?? rawPayload)
    const embDenied = checkSectionSecretGuard('embedding', cur.embedding, embDraft)
    if (embDenied) return { denied: embDenied }
    return { denied: null, payload: rawPayload }
  }

  if (op === 'settings.testDecision') {
    const decDraft = asPlainObj(rawPayload['decision'] ?? rawPayload)
    const decDenied = checkSectionSecretGuard('decision', cur.decision, decDraft)
    if (decDenied) return { denied: decDenied }
    if (rawPayload['embedding'] !== undefined) {
      const embDraft = asPlainObj(rawPayload['embedding'])
      const embDenied = checkSectionSecretGuard('embedding', cur.embedding, embDraft)
      if (embDenied) return { denied: embDenied }
    }
    const inheritedDenied = checkDecisionInheritedGuard(
      cur,
      decDraft,
      rawPayload['embedding'] !== undefined ? asPlainObj(rawPayload['embedding']) : undefined,
    )
    if (inheritedDenied) return { denied: inheritedDenied }
    return { denied: null, payload: rawPayload }
  }

  return { denied: null, payload: rawPayload }
}

export interface LocalDaemonProbeResult {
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

export interface LocalDaemonProbeOptions {
  readonly targetDbPath: string
  readonly env?: NodeJS.ProcessEnv
  readonly daemonStatePath?: string
  readonly daemonTokenPath?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface CreateMcpServerOptions {
  readonly dbPath?: string
  readonly engine?: MemoryEngine
  readonly llmAdapter?: AuxiliaryLlmAdapter
  readonly appHtmlPath?: string
  readonly appHtmlContent?: string
  readonly enableBackgroundLoop?: boolean
  readonly bgTickIntervalMs?: number
  readonly daemonStatePath?: string
  readonly daemonTokenPath?: string
  readonly daemonProbeTimeoutMs?: number
  readonly daemonProbeCacheTtlMs?: number
  readonly enableDaemonProxy?: boolean
  readonly fetchImpl?: typeof fetch
  readonly isDaemonRunning?: () => boolean | Promise<boolean>
  readonly defaultCwd?: string
  readonly env?: NodeJS.ProcessEnv
  /** Allow administrative RPC actions through `magic_memory_rpc` (`settings.update`, `settings.test*`, `settings.listHttpModels`, `snapshots.restore`). Defaults to `true` unless `MAGIC_MEMORY_MCP_ALLOW_ADMIN_RPC=0|false`. */
  readonly allowAdminRpc?: boolean
}

export interface MagicMemoryMcpHandle {
  readonly server: McpServer
  readonly engine: MemoryEngine
  readonly worker: QueueWorker
  readonly isDaemonBackedOff: () => boolean
  readonly probeDaemon: (forceRefresh?: boolean) => Promise<LocalDaemonProbeResult>
  readonly dispose: () => Promise<void>
}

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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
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

function makeOfflineProbe(reason: string, daemonStatePresent: boolean, sameDb = false): LocalDaemonProbeResult {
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

/** Check whether a live local `magic-memory` daemon owns `~/.magic-memory/daemon.json`. */
export function isLocalDaemonRunning(
  env: NodeJS.ProcessEnv = process.env,
  statePath: string = join(resolveSharedHomeDir(env), 'daemon.json'),
): boolean {
  if (!existsSync(statePath)) return false
  let rawText: string
  try {
    rawText = readFileSync(statePath, 'utf8')
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory:mcp-agy] warning: failed to read daemon.json at "${statePath}": ${msg}\n`)
    return false
  }
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      backupCorruptFile(statePath, 'expected a JSON object', 'daemon.json')
      return false
    }
    const pid = (parsed as { pid?: unknown }).pid
    if (typeof pid !== 'number') return false
    return isPidAlive(pid)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    backupCorruptFile(statePath, `invalid JSON: ${msg}`, 'daemon.json')
    return false
  }
}

/**
 * Probe a local `magic-memoryd` instance via `daemon.json` + `daemon.token` + authenticated `GET /health`.
 * Enforces strict DB path identity matching so isolated/test DBs never proxy to a different daemon.
 */
export async function probeLocalDaemon(options: LocalDaemonProbeOptions): Promise<LocalDaemonProbeResult> {
  const env = options.env ?? process.env
  const statePath = options.daemonStatePath ?? join(resolveSharedHomeDir(env), 'daemon.json')
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_DAEMON_PROBE_TIMEOUT_MS)
  const fetchFn = options.fetchImpl ?? globalThis.fetch

  if (!options.targetDbPath || options.targetDbPath === ':memory:') {
    return makeOfflineProbe('in_memory_db', false)
  }
  if (!existsSync(statePath)) {
    return makeOfflineProbe('no_daemon_state', false)
  }

  let rawStateText: string
  try {
    rawStateText = readFileSync(statePath, 'utf8')
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory:mcp-agy] warning: failed to read daemon.json at "${statePath}": ${msg}\n`)
    return makeOfflineProbe('unreadable_daemon_state', true)
  }

  let state: DaemonStateSnapshot
  try {
    const parsed = JSON.parse(rawStateText) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      backupCorruptFile(statePath, 'expected a JSON object', 'daemon.json')
      return makeOfflineProbe('invalid_daemon_state', true)
    }
    state = parsed as DaemonStateSnapshot
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    backupCorruptFile(statePath, `invalid JSON: ${msg}`, 'daemon.json')
    return makeOfflineProbe('unreadable_daemon_state', true)
  }

  if (typeof state.dbPath === 'string' && state.dbPath.trim().length > 0) {
    if (!dbPathsMatch(options.targetDbPath, state.dbPath)) {
      return makeOfflineProbe('db_mismatch', false, false)
    }
  }

  if (typeof state.pid === 'number') {
    if (state.pid === process.pid) {
      return makeOfflineProbe('self_pid', false, false)
    }
    if (!isPidAlive(state.pid)) {
      return makeOfflineProbe('dead_pid', true, true)
    }
  }

  const baseUrl = resolveLoopbackBaseUrl(state)
  if (!baseUrl) {
    return makeOfflineProbe('invalid_daemon_address', true, true)
  }

  const token = readDaemonToken(statePath, state, options.daemonTokenPath)
  if (!token) {
    return makeOfflineProbe('missing_daemon_token', true, true)
  }

  try {
    const resp = await fetchFn(`${baseUrl}/health`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!resp.ok) {
      return makeOfflineProbe(`health_http_${resp.status}`, true, true)
    }
    const body = (await resp.json()) as Record<string, unknown>
    if (body['ok'] !== true) {
      return makeOfflineProbe('health_not_ok', true, true)
    }
    const healthPid = typeof body['pid'] === 'number' ? body['pid'] : null
    if (healthPid !== null && healthPid === process.pid) {
      return makeOfflineProbe('self_pid', false, false)
    }
    const healthDbPath = typeof body['dbPath'] === 'string' ? body['dbPath'].trim() : ''
    if (!healthDbPath) {
      return makeOfflineProbe('health_unauthenticated', true, true)
    }
    if (!dbPathsMatch(options.targetDbPath, healthDbPath)) {
      return makeOfflineProbe('db_mismatch', false, false)
    }

    const workerHealthy = body['ok'] === true && body['workerHealthy'] === true
    const workerWarnings = Array.isArray(body['workerWarnings'])
      ? body['workerWarnings'].filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      : []
    const version = typeof body['version'] === 'string'
      ? body['version']
      : typeof state.version === 'string'
        ? state.version
        : null
    const coreVersion = typeof body['coreVersion'] === 'string'
      ? body['coreVersion']
      : typeof state.coreVersion === 'string'
        ? state.coreVersion
        : null
    const schemaVersion = typeof body['schemaVersion'] === 'number' ? body['schemaVersion'] : null

    return {
      online: true,
      sameDb: true,
      workerHealthy,
      workerWarnings,
      baseUrl,
      token,
      dbPath: healthDbPath,
      version,
      coreVersion,
      schemaVersion,
      pid: healthPid ?? (typeof state.pid === 'number' ? state.pid : null),
      daemonStatePresent: true,
      reason: 'ok',
    }
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err)
    return makeOfflineProbe(`health_unreachable:${detail}`, true, true)
  }
}

class LocalDaemonProxyClient {
  private readonly statePath: string
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly enabled: boolean
  private cached: { readonly result: LocalDaemonProbeResult; readonly expiresAt: number; readonly fingerprint: string } | null = null
  private inflightProbe: Promise<LocalDaemonProbeResult> | null = null
  private warnedVersionKey: string | null = null
  private warnedUnhealthyKey: string | null = null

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

  async probe(forceRefresh = false): Promise<LocalDaemonProbeResult> {
    if (!this.enabled) {
      return makeOfflineProbe('proxy_disabled', false)
    }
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

    const run = probeLocalDaemon({
      targetDbPath: this.opts.targetDbPath,
      env: this.opts.env,
      daemonStatePath: this.statePath,
      daemonTokenPath: this.opts.daemonTokenPath,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
    }).then(result => {
      const ttl = result.online ? this.cacheTtlMs : Math.min(this.cacheTtlMs, 5_000)
      this.cached = {
        result,
        expiresAt: Date.now() + ttl,
        fingerprint: readStateFileFingerprint(this.statePath),
      }
      if (result.online && result.version && result.version !== MAGIC_MEMORY_SERVER_VERSION) {
        const key = `${result.version}|${result.coreVersion ?? ''}`
        if (this.warnedVersionKey !== key) {
          this.warnedVersionKey = key
          process.stderr.write(
            `[magic-memory:mcp-agy] warning: daemon version (${result.version}) differs from plugin version (${MAGIC_MEMORY_SERVER_VERSION})\n`,
          )
        }
      }
      return result
    }).finally(() => {
      this.inflightProbe = null
    })

    this.inflightProbe = run
    return run
  }

  warnUnhealthyWorkerOnce(warnings: readonly string[]): void {
    const summary = warnings.length > 0 ? warnings.join('; ') : 'workerHealthy=false'
    if (this.warnedUnhealthyKey === summary) return
    this.warnedUnhealthyKey = summary
    process.stderr.write(
      `[magic-memory:mcp-agy] warning: local daemon worker is unhealthy (${summary}); keeping local background worker active\n`,
    )
  }

  clearUnhealthyWorkerWarning(): void {
    this.warnedUnhealthyKey = null
  }

  async callTool(
    tool: string,
    args: Record<string, unknown>,
    execOpts: {
      readonly sourceHarness: HarnessId
      readonly isSubagent: boolean
      readonly defaultCwd?: string
      readonly fallbackHarnessSession?: HarnessId
      readonly preferLatestProject?: boolean
    },
    signal?: AbortSignal,
  ): Promise<
    | { readonly proxied: true; readonly result: ToolExecutionResult }
    | { readonly proxied: false; readonly shouldWarn: boolean; readonly reason: string }
  > {
    const probe = await this.probe()
    if (!probe.online || !probe.sameDb || !probe.baseUrl || !probe.token) {
      return {
        proxied: false,
        shouldWarn: probe.daemonStatePresent && probe.sameDb,
        reason: probe.reason,
      }
    }

    const timeoutMs = tool === 'ctx_extract' || tool === 'ctx_dream'
      ? DAEMON_LONG_TOOL_TIMEOUT_MS
      : DAEMON_TOOL_TIMEOUT_MS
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
          sourceHarness: execOpts.sourceHarness,
          isSubagent: execOpts.isSubagent,
          ...(execOpts.defaultCwd ? { defaultCwd: execOpts.defaultCwd } : {}),
          ...(execOpts.fallbackHarnessSession ? { fallbackHarnessSession: execOpts.fallbackHarnessSession } : {}),
          ...(execOpts.preferLatestProject !== undefined ? { preferLatestProject: execOpts.preferLatestProject } : {}),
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
      return {
        proxied: false,
        shouldWarn: true,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async callRpc(
    op: string,
    payload: Record<string, unknown>,
    opts: { readonly defaultHarness: HarnessId; readonly allowAdminRpc: boolean },
    signal?: AbortSignal,
  ): Promise<
    | { readonly proxied: true; readonly envelope: RpcResponseEnvelope }
    | { readonly proxied: false; readonly shouldWarn: boolean; readonly reason: string }
  > {
    const probe = await this.probe()
    if (!probe.online || !probe.sameDb || !probe.baseUrl || !probe.token) {
      return {
        proxied: false,
        shouldWarn: probe.daemonStatePresent && probe.sameDb,
        reason: probe.reason,
      }
    }

    const timeoutMs = op === 'dreamer.run' || op === 'settings.reindexEmbeddings' || op === 'queue.process'
      ? DAEMON_LONG_TOOL_TIMEOUT_MS
      : DAEMON_TOOL_TIMEOUT_MS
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
          defaultHarness: opts.defaultHarness,
          allowAdminRpc: opts.allowAdminRpc,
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
      return {
        proxied: false,
        shouldWarn: true,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

function loadAppHtml(options: CreateMcpServerOptions): string {
  if (typeof options.appHtmlContent === 'string' && options.appHtmlContent.length > 0) {
    return options.appHtmlContent
  }
  const envOverride = (options.env ?? process.env)['MAGIC_MEMORY_APP_HTML']?.trim()
  if (envOverride && existsSync(envOverride)) return readFileSync(envOverride, 'utf8')

  const here = dirname(fileURLToPath(import.meta.url))
  const defaultPath = options.appHtmlPath ?? resolve(here, 'mcp-app.html')
  if (existsSync(defaultPath)) return readFileSync(defaultPath, 'utf8')

  const siblingDistPath = resolve(here, '..', 'dist', 'mcp-app.html')
  if (existsSync(siblingDistPath)) return readFileSync(siblingDistPath, 'utf8')

  throw new Error(
    `Magic Memory MCP App HTML bundle not found at ${defaultPath}. Run "pnpm --filter @magic-memory/plugin-agy build" first.`,
  )
}

export function createMagicMemoryMcpServer(options: CreateMcpServerOptions = {}): MagicMemoryMcpHandle {
  const env = options.env ?? process.env
  const defaultCwd = options.defaultCwd ?? process.cwd()
  const ownsEngine = !options.engine
  const isIgnoredDir = (dir: string) => isPluginInstallRoot(dir, env, import.meta.url) || isEphemeralWorkspaceDir(dir)

  const engine = options.engine ?? new MemoryEngine(
    { dbPath: options.dbPath ?? resolveSharedDbPath(env) },
    { defaultHarness: 'agy', llmAdapter: options.llmAdapter },
  )

  const worker = new QueueWorker(engine, {
    llmAdapter: options.llmAdapter,
    attachToEngine: true,
    tickIntervalMs: options.bgTickIntervalMs,
    logger: {
      warn: (msg, ...args) => {
        process.stderr.write(`${msg} ${args.map(String).join(' ')}\n`)
      },
    },
  })

  const daemonProxy = new LocalDaemonProxyClient({
    targetDbPath: engine.storage.path,
    env,
    daemonStatePath: options.daemonStatePath,
    daemonTokenPath: options.daemonTokenPath,
    probeTimeoutMs: options.daemonProbeTimeoutMs,
    probeCacheTtlMs: options.daemonProbeCacheTtlMs,
    enableDaemonProxy: options.enableDaemonProxy,
    fetchImpl: options.fetchImpl,
  })

  const customDaemonCheck = options.isDaemonRunning
  const evaluateDaemonBackoff = async (): Promise<boolean> => {
    if (customDaemonCheck) {
      return Boolean(await customDaemonCheck())
    }
    const probe = await daemonProxy.probe()
    if (probe.online && probe.sameDb) {
      if (probe.workerHealthy) {
        daemonProxy.clearUnhealthyWorkerWarning()
        return true
      }
      daemonProxy.warnUnhealthyWorkerOnce(probe.workerWarnings)
      return false
    }
    return false
  }

  let disposed = false
  let daemonBackedOff = false
  let bgTimer: ReturnType<typeof setInterval> | null = null
  let tickInFlight = false

  if (options.enableBackgroundLoop) {
    if (customDaemonCheck) {
      const initial = customDaemonCheck()
      if (typeof initial === 'boolean') {
        daemonBackedOff = initial
      } else {
        void initial.then(val => {
          if (!disposed) daemonBackedOff = Boolean(val)
        }).catch(() => { /* ignore */ })
      }
    } else {
      void evaluateDaemonBackoff().then(val => {
        if (!disposed) daemonBackedOff = val
      }).catch(() => { /* ignore */ })
    }

    const intervalMs = Math.max(50, options.bgTickIntervalMs ?? DEFAULT_BG_TICK_INTERVAL_MS)
    bgTimer = setInterval(() => {
      if (disposed || tickInFlight) return
      tickInFlight = true
      void (async () => {
        try {
          const backedOff = await evaluateDaemonBackoff()
          if (disposed) return
          daemonBackedOff = backedOff
          if (backedOff) return
          await worker.tick()
        } catch (err: unknown) {
          process.stderr.write(`[magic-memory:mcp-agy] background tick failed: ${String(err)}\n`)
        } finally {
          tickInFlight = false
        }
      })()
    }, intervalMs)
    bgTimer.unref?.()
  }

  const server = new McpServer(
    { name: MAGIC_MEMORY_SERVER_NAME, version: MAGIC_MEMORY_SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} }, instructions: MAGIC_MEMORY_MCP_INSTRUCTIONS },
  )

  const toolProjectOpts = {
    defaultCwd,
    isIgnoredDir,
    fallbackHarnessSession: 'agy' as const,
    preferLatestProject: !options.defaultCwd,
  }

  const formatSummaryToolResponse = (res: ToolExecutionResult) => ({
    content: [{ type: 'text' as const, text: res.text }],
    structuredContent: res.data,
    ...(res.isError ? { isError: true } : {}),
  })

  const prepareArgsForDaemon = async (rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const cwd = typeof rawArgs['cwd'] === 'string' ? rawArgs['cwd'].trim() : ''
    if (cwd && isIgnoredDir(cwd)) {
      const copy = { ...rawArgs }
      delete copy['cwd']
      if (!copy['project_id']) copy['project_id'] = GLOBAL_PROJECT_ID
      return copy
    }
    const existingPid = typeof rawArgs['project_id'] === 'string' ? rawArgs['project_id'].trim() : ''
    const effectiveCwd = cwd || daemonDefaultCwd || ''
    if (!existingPid && effectiveCwd) {
      try {
        const localResolved = await engine.projectResolver.resolve(effectiveCwd)
        if (localResolved.isGitRepo && localResolved.projectId.startsWith('git:')) {
          const registered = engine.getProject(localResolved.projectId)
          if (registered) {
            return { ...rawArgs, project_id: registered.projectId }
          }
        }
      } catch {
        // Non-fatal: let Daemon resolve using cwd/canonicalRoot fallback
      }
    }
    return rawArgs
  }

  const shouldProxyToolCall = (toolName: string, rawArgs: Record<string, unknown>): boolean => {
    if (!daemonProxy.isEnabled) return false
    if (toolName === 'ctx_extract' || toolName === 'ctx_dream') return true
    if (toolName === 'ctx_memory') {
      const action = typeof rawArgs['action'] === 'string' ? rawArgs['action'] : ''
      return CTX_MEMORY_WRITE_ACTIONS.has(action)
    }
    return false
  }

  const daemonDefaultCwd = isIgnoredDir(defaultCwd) ? undefined : defaultCwd
  const proxiedServer = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === 'registerTool') {
        return (
          name: string,
          config: Record<string, unknown>,
          localCallback: (args: Record<string, unknown>, extra: { signal?: AbortSignal }) => Promise<unknown>,
        ) => {
          return (target.registerTool as unknown as (
            n: string,
            c: Record<string, unknown>,
            cb: (args: Record<string, unknown>, extra: { signal?: AbortSignal }) => Promise<unknown>,
          ) => unknown)(name, config, async (args, extra) => {
            const argObj = asPlainObj(args)
            if (shouldProxyToolCall(name, argObj)) {
              const res = await daemonProxy.callTool(
                name,
                await prepareArgsForDaemon(argObj),
                {
                  sourceHarness: 'agy',
                  isSubagent: false,
                  defaultCwd: daemonDefaultCwd,
                  fallbackHarnessSession: 'agy',
                  preferLatestProject: !options.defaultCwd,
                },
                extra?.signal,
              )
              if (res.proxied) {
                return formatSummaryToolResponse(res.result)
              }
              if (res.shouldWarn) {
                const actionLabel = name === 'ctx_memory' && typeof argObj['action'] === 'string'
                  ? `${name}(${argObj['action']})`
                  : name
                process.stderr.write(
                  `[magic-memory:mcp-agy] warning: daemon proxy unavailable for ${actionLabel} (${res.reason}); falling back to local engine\n`,
                )
              }
            }
            return localCallback(args, extra)
          })
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  // Register unified model tools (`ctx_memory`, `ctx_search`, `ctx_status`, `ctx_extract`, `ctx_dream`, `tail_logs`)
  registerMemoryMcpTools(proxiedServer, engine, {
    ...toolProjectOpts,
    sourceHarness: 'agy',
    includeBootstrap: false,
    formatMode: 'summary',
    env,
  })

  // -- AGY MCP App Entrypoint Tool: open_magic_memory --------------------------
  server.registerTool(
    'open_magic_memory',
    {
      title: 'Magic Memory',
      description:
        'Open the interactive Magic Memory MCP App dashboard in the side pane or global sidebar to inspect and manage memories, episodes, Dreamer tasks, turn queue, WAL snapshots, and settings.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        project_id: z.string().optional(),
        cwd: z.string().optional(),
        session_id: z.string().optional(),
        tab: z.enum(['memories', 'episodes', 'ops', 'dreamer', 'telemetry', 'settings']).optional(),
        view: z.enum(['sidebar', 'page']).optional(),
      },
      _meta: {
        ui: { resourceUri: MAGIC_MEMORY_APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Magic Memory' },
            { type: 'global', title: 'Magic Memory' },
          ],
        },
      },
    },
    async args => {
      try {
        const { projectId, displayName, sessionId } = await resolveToolProjectContext(engine, args ?? {}, {
          ...toolProjectOpts,
          createIfMissing: false,
        })
        const overview = engine.getOverview(projectId, sessionId)
        const summary = `Opened Magic Memory for ${displayName} (${overview.activeMemoryCount} project memories, ${overview.globalProfileCount} global profile items, ${overview.episodeCount} episodes).`
        const data = {
          projectId,
          projectName: displayName,
          ...(sessionId ? { sessionId } : {}),
          ...(args?.tab ? { initialTab: args.tab } : {}),
          ...(args?.view ? { view: args.view } : {}),
          activeMemoryCount: overview.activeMemoryCount,
          globalProfileCount: overview.globalProfileCount,
          episodeCount: overview.episodeCount,
          pendingQueueCount: overview.queueStats?.pending ?? 0,
        }
        return { content: [{ type: 'text' as const, text: summary }], structuredContent: data }
      } catch (err: unknown) {
        return {
          content: [{ type: 'text' as const, text: `open_magic_memory error: ${err instanceof Error ? err.message : String(err)}` }],
          structuredContent: { ok: false },
          isError: true,
        }
      }
    },
  )

  // -- AGY App-Only RPC Tool: magic_memory_rpc ---------------------------------
  const envAdminFlag = env['MAGIC_MEMORY_MCP_ALLOW_ADMIN_RPC']?.trim().toLowerCase()
  const allowAdminRpc =
    typeof options.allowAdminRpc === 'boolean'
      ? options.allowAdminRpc
      : envAdminFlag !== '0' && envAdminFlag !== 'false'

  server.registerTool(
    'magic_memory_rpc',
    {
      title: 'Magic Memory UI RPC',
      description: 'Internal app-only JSON RPC endpoint used by the Magic Memory MCP App UI.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        op: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra) => {
      const guard = guardAndSanitizeMcpRpc(engine, args.op, args.payload ?? {}, allowAdminRpc)
      if (guard.denied) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(guard.denied) }],
          structuredContent: guard.denied as unknown as Record<string, unknown>,
        }
      }
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      extra.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const normalizedOp = args.op.startsWith('magic-memory/') ? args.op.slice('magic-memory/'.length) : args.op
        if (daemonProxy.isEnabled && DAEMON_PROXIED_RPC_OPS.has(normalizedOp)) {
          const forwardedPayload = { ...guard.payload }
          const rawCwd = typeof forwardedPayload['cwd'] === 'string' ? forwardedPayload['cwd'].trim() : ''
          if (rawCwd && isIgnoredDir(rawCwd)) {
            delete forwardedPayload['cwd']
            if (!forwardedPayload['projectId']) forwardedPayload['projectId'] = GLOBAL_PROJECT_ID
          }
          const proxied = await daemonProxy.callRpc(
            args.op,
            forwardedPayload,
            { defaultHarness: 'agy', allowAdminRpc },
            controller.signal,
          )
          if (proxied.proxied) {
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(proxied.envelope) }],
              structuredContent: proxied.envelope as unknown as Record<string, unknown>,
            }
          }
          if (proxied.shouldWarn) {
            process.stderr.write(
              `[magic-memory:mcp-agy] warning: daemon proxy unavailable for RPC "${normalizedOp}" (${proxied.reason}); falling back to local engine\n`,
            )
          }
        }

        const resolvers: RpcDispatchResolvers & { readonly allowAdminRpc?: boolean } = {
          defaultHarness: 'agy',
          fallbackProjectId: isIgnoredDir(defaultCwd) ? GLOBAL_PROJECT_ID : undefined,
          isIgnoredProjectDir: isIgnoredDir,
          allowAdminRpc,
          env,
        }
        const envelope = await dispatchMagicMemoryAction(engine, args.op, guard.payload, controller.signal, resolvers)
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(envelope) }],
          structuredContent: envelope as unknown as Record<string, unknown>,
        }
      } finally {
        extra.signal?.removeEventListener('abort', onAbort)
      }
    },
  )

  // -- AGY UI Resource: ui://magic-memory/app.html -----------------------------
  server.registerResource(
    'magic-memory-app',
    MAGIC_MEMORY_APP_URI,
    {
      title: 'Magic Memory Dashboard',
      description: 'Single-file self-contained MCP App HTML console for Magic Memory (Memories, Episodes, Ops, Settings).',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async uri => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: MCP_APP_MIME_TYPE,
          _meta: { ui: { prefersBorder: false } },
          text: loadAppHtml(options),
        },
      ],
    }),
  )

  const dispose = async () => {
    if (disposed) return
    disposed = true
    if (bgTimer) {
      clearInterval(bgTimer)
      bgTimer = null
    }
    worker.stop()
    try { await server.close() } catch { /* ignore */ }
    if (ownsEngine) engine.dispose()
  }

  return {
    server,
    engine,
    worker,
    isDaemonBackedOff: () => daemonBackedOff,
    probeDaemon: (forceRefresh = false) => daemonProxy.probe(forceRefresh),
    dispose,
  }
}

async function runStdioServer(): Promise<void> {
  const handle = createMagicMemoryMcpServer({ enableBackgroundLoop: true })
  await handle.server.connect(new StdioServerTransport())
  const shutdown = () => { void handle.dispose().finally(() => process.exit(0)) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.stdin.on('close', shutdown)
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isExecutedDirectly()) {
  void runStdioServer().catch(err => {
    process.stderr.write(`[magic-memory:mcp-agy] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
    process.exit(1)
  })
}
