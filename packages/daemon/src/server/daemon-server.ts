/**
 * Unified Magic Memory local HTTP + Streamable HTTP MCP daemon server (Route A single-writer).
 *
 * Security & reliability invariants:
 * - Binds strictly to loopback (`127.0.0.1` by default).
 * - Enforces Host and Origin loopback validation (blocks DNS rebinding & cross-site CSRF).
 * - Auto-generates a 256-bit hex Bearer token in `~/.magic-memory/daemon.token` (`0600`).
 * - Returns HTTP 401 WITHOUT leaking or echoing the token on unauthenticated requests.
 * - Exposes single-writer tool proxy (`POST /api/magic-memory/tool`), RPC (`POST /api/magic-memory`),
 *   lightweight SSE data-revision stream (`GET /api/magic-memory/events`), and authenticated
 *   worker health diagnostics (`GET /health`).
 * - Bounds concurrent MCP sessions (`MAX_MCP_SESSIONS = 64`), refreshes active sessions during
 *   in-flight calls, and evicts idle sessions after TTL.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  dispatchMagicMemoryAction,
  executeCtxBootstrap,
  executeCtxDream,
  executeCtxExtract,
  executeCtxMemory,
  executeCtxSearch,
  executeCtxStatus,
  isPluginInstallRoot,
  providerModelKey,
  resolveAgyBinary,
  resolveChatCompletionsEndpoint,
  resolveEngineLogsDir,
  resolveSharedHomeDir,
  writeStructuredLog,
  type CtxDreamInput,
  type CtxExtractInput,
  type CtxMemoryInput,
  type CtxStatusInput,
  type CtxSearchInput,
  type HarnessId,
  type MemoryEngine,
  type QueueWorker,
  type RpcDispatchResolvers,
  type ToolExecutionOptions,
  type ToolExecutionResult,
  type ToolProjectParams,
} from '@magic-memory/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { MAGIC_MEMORY_MCP_INSTRUCTIONS, registerMemoryMcpTools } from '../mcp/tools.js'
import {
  HOOK_SOCKET_CORE_VERSION,
  HookSocketServer,
  type HookEventHandler,
  type HookSocketLogger,
} from './hook-socket-server.js'

export const DEFAULT_DAEMON_HOST = '127.0.0.1'
export const DEFAULT_DAEMON_PORT = 19456
export const DAEMON_VERSION = '0.3.0'
export const CORE_VERSION = HOOK_SOCKET_CORE_VERSION
export const UI_SESSION_COOKIE_NAME = 'mm_ui_session'
export const DEFAULT_MCP_SESSION_IDLE_TTL_MS = 30 * 60_000
export const MAX_MCP_SESSIONS = 64
export const MAX_SSE_CONNECTIONS = 16
export const DEFAULT_SSE_POLL_INTERVAL_MS = 2_000
export const DEFAULT_SSE_HEARTBEAT_INTERVAL_MS = 25_000

export const WEB_UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ')

const UI_SESSION_HMAC_CONTEXT = 'magic-memory-ui-session'
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024 // 4 MiB
const DEFAULT_BUILT_IN_ADAPTER_NAMES = new Set<string>(['default-composite', 'http-openai', 'agy-acp', 'composite'])
const VALID_HARNESS_IDS = new Set<string>(['dsh', 'agy', 'pi', 'mcp', 'cli', 'unknown'])
const VALID_PROXY_TOOL_NAMES = new Set<string>([
  'ctx_memory',
  'ctx_search',
  'ctx_bootstrap',
  'ctx_status',
  'ctx_extract',
  'ctx_dream',
])
const VALID_CTX_MEMORY_ACTIONS = new Set<string>([
  'write',
  'update',
  'archive',
  'restore',
  'merge',
  'get',
  'list',
  'history',
  'revert',
])

export type DaemonProxyToolName =
  | 'ctx_memory'
  | 'ctx_search'
  | 'ctx_bootstrap'
  | 'ctx_status'
  | 'ctx_extract'
  | 'ctx_dream'

export interface WorkerHealthDiagnostics {
  readonly workerHealthy: boolean
  readonly workerWarnings: readonly string[]
}

export interface DaemonServerOptions {
  readonly engine: MemoryEngine
  readonly worker?: QueueWorker
  readonly host?: string
  readonly port?: number
  readonly token?: string
  readonly tokenPath?: string
  readonly webUiHtmlPath?: string
  readonly defaultCwd?: string
  readonly mcpSessionIdleTtlMs?: number
  readonly maxMcpSessions?: number
  readonly maxSseConnections?: number
  readonly ssePollIntervalMs?: number
  readonly sseHeartbeatIntervalMs?: number
  readonly enableHookSocket?: boolean
  readonly hookSocketPath?: string
  readonly hookTelemetryFlushIntervalMs?: number
  readonly hookRequestTimeoutMs?: number
  readonly hookHandler?: HookEventHandler
  readonly env?: NodeJS.ProcessEnv
  readonly logger?: HookSocketLogger
  readonly onShutdownRequested?: () => void
}

export interface DaemonAddress {
  readonly host: string
  readonly port: number
  readonly url: string
}

interface ActiveMcpSession {
  readonly id: string
  readonly server: McpServer
  readonly transport: StreamableHTTPServerTransport
  lastActivityAt: number
  inFlightCount: number
}

interface ActiveSseClient {
  readonly close: () => void
}

export function resolveDaemonTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'daemon.token')
}

export function resolveDaemonStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'daemon.json')
}

function tryChmod(path: string, mode: number): void {
  if (process.platform === 'win32') return
  try { chmodSync(path, mode) } catch { /* non-fatal */ }
}

/** Load an existing 256-bit hex daemon token or atomically generate one (`0600`). */
export function loadOrCreateDaemonToken(tokenPath: string = resolveDaemonTokenPath()): string {
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 16) {
      tryChmod(tokenPath, 0o600)
      return existing
    }
  }

  const parent = dirname(tokenPath)
  mkdirSync(parent, { recursive: true })
  tryChmod(parent, 0o700)

  const generated = randomBytes(32).toString('hex')
  const tmpPath = `${tokenPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, tokenPath)
  tryChmod(tokenPath, 0o600)
  return generated
}

const sha256Buffer = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

export function constantTimeTokenEqual(expected: string, candidate: string): boolean {
  if (!expected || !candidate) return false
  return timingSafeEqual(sha256Buffer(expected), sha256Buffer(candidate))
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true
  const raw = hostHeader.trim()
  if (!raw) return false
  if (raw.startsWith('[')) {
    const endBracket = raw.indexOf(']')
    if (endBracket < 0) return false
    const rest = raw.slice(endBracket + 1)
    if (rest.length > 0 && !/^:\d{1,5}$/.test(rest)) return false
    return isLoopbackHostname(raw.slice(0, endBracket + 1))
  }
  const colonIdx = raw.lastIndexOf(':')
  const hostPart = colonIdx >= 0 ? raw.slice(0, colonIdx) : raw
  const portPart = colonIdx >= 0 ? raw.slice(colonIdx + 1) : ''
  if (portPart.length > 0 && !/^\d{1,5}$/.test(portPart)) return false
  return isLoopbackHostname(hostPart)
}

export function isLoopbackOriginHeader(originHeader: string | undefined): boolean {
  if (!originHeader) return true
  const trimmed = originHeader.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHostname(parsed.hostname)
  } catch {
    return false
  }
}

function isLocalNoAuthHttpEndpoint(rawEndpoint: string, apiKeyEnv: string): boolean {
  try {
    const parsed = new URL(rawEndpoint.trim())
    if (!isLoopbackHostname(parsed.hostname)) return false
    if (parsed.port === '11434') return true
    return apiKeyEnv.trim().length === 0
  } catch {
    return false
  }
}

/**
 * Evaluate whether the daemon background worker (extractor / dreamer) can resolve
 * a usable LLM route and credentials in the daemon's own process environment.
 */
export function evaluateDaemonWorkerHealth(
  engine: MemoryEngine,
  worker?: QueueWorker,
  env: NodeJS.ProcessEnv = process.env,
): WorkerHealthDiagnostics {
  if (engine.storage.isClosed()) {
    return { workerHealthy: false, workerWarnings: ['Memory database handle is closed.'] }
  }

  const cfg = engine.getConfig()
  if (!cfg.enabled) {
    return { workerHealthy: true, workerWarnings: [] }
  }

  const warnings: string[] = []
  let workerHealthy = true
  const needsBackgroundLlm = cfg.extractor.enabled || cfg.dreamer.enabled

  if (needsBackgroundLlm) {
    const hasCustomAdapter = Boolean(
      worker && !DEFAULT_BUILT_IN_ADAPTER_NAMES.has(worker.llmAdapter.name),
    )

    if (!hasCustomAdapter) {
      const llm = cfg.llm
      const checkHttp = (): { readonly configured: boolean; readonly usable: boolean; readonly warning?: string } => {
        const endpoint = resolveChatCompletionsEndpoint(llm.endpoint)
        const model = llm.model.trim()
        if (!endpoint || !model) {
          return {
            configured: false,
            usable: false,
            warning: `HTTP LLM endpoint or model is not configured (mode=${llm.mode}).`,
          }
        }
        const storedKey = llm.apiKey?.trim() ?? ''
        const envName = llm.apiKeyEnv?.trim() ?? ''
        const envKey = envName ? (env[envName] ?? '').trim() : ''
        if (storedKey.length > 0 || envKey.length > 0 || isLocalNoAuthHttpEndpoint(llm.endpoint, envName)) {
          return { configured: true, usable: true }
        }
        const detail = envName
          ? `stored apiKey is empty and env var "${envName}" is unset/empty in the daemon process`
          : 'both apiKey and apiKeyEnv are empty'
        return {
          configured: true,
          usable: false,
          warning: `HTTP LLM endpoint (${llm.endpoint}) cannot authenticate: ${detail}. Set an explicit apiKey or export ${envName || 'the API key'} in the daemon environment.`,
        }
      }

      const checkAcp = (): { readonly usable: boolean; readonly warning?: string } => {
        const bin = resolveAgyBinary(llm.acpBinaryPath, env)
        if (bin) return { usable: true }
        return {
          usable: false,
          warning: 'Antigravity CLI ("agy") binary not found for agy-acp mode in daemon PATH or llm.acpBinaryPath.',
        }
      }

      if (llm.mode === 'agy-acp') {
        const acp = checkAcp()
        if (!acp.usable) {
          workerHealthy = false
          if (acp.warning) warnings.push(acp.warning)
        }
      } else if (llm.mode === 'http-only') {
        const http = checkHttp()
        if (!http.usable) {
          workerHealthy = false
          if (http.warning) warnings.push(http.warning)
        }
      } else {
        const http = checkHttp()
        if (http.configured) {
          if (!http.usable) {
            workerHealthy = false
            if (http.warning) warnings.push(http.warning)
          }
        } else {
          const explicitAcp = cfg.extractor.provider === 'agy-acp' || cfg.dreamer.provider === 'agy-acp'
          if (explicitAcp) {
            const acp = checkAcp()
            if (!acp.usable) {
              workerHealthy = false
              if (acp.warning) warnings.push(acp.warning)
            }
          } else {
            workerHealthy = false
            warnings.push(
              'Background extractor/dreamer is enabled, but no auxiliary LLM route is configured for the headless daemon (llm.mode="host-or-http" with empty HTTP endpoint/model). Configure llm.mode="agy-acp" or set an HTTP endpoint, model, and API key.',
            )
          }
        }
      }
    }
  }

  return { workerHealthy, workerWarnings: warnings }
}

function readCurrentDataRevision(engine: MemoryEngine): number {
  if (engine.storage.isClosed()) return 0
  const storageLike = engine.storage as unknown as {
    getDataRevision?: () => number
    getMutationEpoch?: () => number
    getDataVersion?: () => number
  }
  if (typeof storageLike.getDataRevision === 'function') {
    try {
      return storageLike.getDataRevision()
    } catch {
      // Fall through to legacy revision calculation
    }
  }
  const epoch = typeof storageLike.getMutationEpoch === 'function' ? storageLike.getMutationEpoch() : 0
  const dataVer = typeof storageLike.getDataVersion === 'function' ? storageLike.getDataVersion() : 0
  return epoch + dataVer
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers['authorization']
  if (typeof raw !== 'string') return null
  return /^Bearer\s+(.+)$/i.exec(raw.trim())?.[1]?.trim() || null
}

export function deriveUiSessionCookieValue(token: string): string {
  return createHmac('sha256', token).update(UI_SESSION_HMAC_CONTEXT, 'utf8').digest('hex')
}

function extractCookieValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers['cookie']
  if (typeof raw !== 'string' || !raw.trim()) return null
  const prefix = `${name}=`
  for (const part of raw.split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length).trim()
      return value.length > 0 ? value : null
    }
  }
  return null
}

function headerAsString(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : Array.isArray(value) && value.length > 0 ? value[0] : undefined
}

function parseHarnessId(value: unknown): HarnessId | undefined {
  return typeof value === 'string' && VALID_HARNESS_IDS.has(value) ? (value as HarnessId) : undefined
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(JSON.stringify(body))
}

function sendApiError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
  hint?: string,
): void {
  const resolvedHint = hint
    ?? (statusCode === 401
      ? 'Provide a valid Bearer token from daemon.token in the Authorization header.'
      : statusCode === 403
        ? 'Connect via a loopback Host/Origin (127.0.0.1 or localhost).'
        : 'Run `magic-memory status --json` or `magic-memory doctor --json` to inspect daemon health.')
  sendJson(res, statusCode, { ok: false, error: { code, message, hint: resolvedHint } }, extraHeaders)
}

function sendRpcError(res: ServerResponse, statusCode: number, code: number, message: string): void {
  sendJson(res, statusCode, { jsonrpc: '2.0', error: { code, message }, id: null })
}

function sendUnauthorized(res: ServerResponse): void {
  sendApiError(res, 401, 'auth/unauthorized', 'Unauthorized: valid Bearer token required', {
    'www-authenticate': 'Bearer realm="magic-memory"',
  })
}

async function readJsonBodyBounded(
  req: IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly status: number; readonly message: string }> {
  return new Promise(resolvePromise => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (result: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly status: number; readonly message: string }) => {
      if (settled) return
      settled = true
      resolvePromise(result)
    }

    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.byteLength
      if (total > maxBytes) {
        req.destroy()
        finish({ ok: false, status: 413, message: `Request body exceeds ${maxBytes}-byte limit` })
        return
      }
      chunks.push(buf)
    })
    req.on('error', err => finish({ ok: false, status: 400, message: err.message }))
    req.on('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        finish({ ok: true, value: {} })
        return
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) as unknown })
      } catch {
        finish({ ok: false, status: 400, message: 'Invalid JSON request body' })
      }
    })
  })
}

function isInitializeJsonRpc(body: unknown): boolean {
  if (Array.isArray(body)) return body.some(isInitializeJsonRpc)
  return typeof body === 'object' && body !== null && (body as { method?: unknown }).method === 'initialize'
}

function resolveDefaultWebUiPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(here, 'web-ui.html'), resolve(here, '../web-ui.html'), resolve(here, '../../dist/web-ui.html')]
  return candidates.find(existsSync) ?? null
}

async function closeMcpSession(session: ActiveMcpSession): Promise<void> {
  try { await session.transport.close() } catch { /* ignore close error */ }
  try { await session.server.close() } catch { /* ignore close error */ }
}

const FALLBACK_WEB_UI_HTML = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />',
  '<title>Magic Memory Daemon Console</title></head>',
  '<body><div id="root">Magic Memory Web UI bundle not built yet. Run <code>pnpm --filter @magic-memory/daemon build</code>.</div></body></html>',
  '',
].join('\n')

export class DaemonServer {
  readonly host: string
  readonly requestedPort: number
  readonly token: string
  readonly tokenPath: string | null

  private readonly engine: MemoryEngine
  private readonly worker?: QueueWorker
  private readonly webUiHtmlPath?: string
  private readonly defaultCwd?: string
  private readonly mcpSessionIdleTtlMs: number
  private readonly maxMcpSessions: number
  private readonly maxSseConnections: number
  private readonly ssePollIntervalMs: number
  private readonly sseHeartbeatIntervalMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly logger?: HookSocketLogger
  private readonly onShutdownRequested?: () => void
  private readonly startedAt = Date.now()
  private readonly mcpSessions = new Map<string, ActiveMcpSession>()
  private readonly sseClients = new Set<ActiveSseClient>()
  private readonly hookSocketServer: HookSocketServer | null
  private httpServer: Server | null = null
  private listeningAddress: DaemonAddress | null = null
  private activeHookSocketPath: string | null = null
  private lastHookSocketError: string | null = null
  private sessionReaperTimer: ReturnType<typeof setInterval> | null = null
  private warmupTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: DaemonServerOptions) {
    this.engine = options.engine
    this.worker = options.worker
    this.host = options.host?.trim() || DEFAULT_DAEMON_HOST
    this.requestedPort = options.port ?? DEFAULT_DAEMON_PORT
    this.webUiHtmlPath = options.webUiHtmlPath
    this.defaultCwd = options.defaultCwd
    this.mcpSessionIdleTtlMs = Math.max(50, options.mcpSessionIdleTtlMs ?? DEFAULT_MCP_SESSION_IDLE_TTL_MS)
    this.maxMcpSessions = Math.max(1, options.maxMcpSessions ?? MAX_MCP_SESSIONS)
    this.maxSseConnections = Math.max(1, options.maxSseConnections ?? MAX_SSE_CONNECTIONS)
    this.ssePollIntervalMs = Math.max(50, options.ssePollIntervalMs ?? DEFAULT_SSE_POLL_INTERVAL_MS)
    this.sseHeartbeatIntervalMs = Math.max(100, options.sseHeartbeatIntervalMs ?? DEFAULT_SSE_HEARTBEAT_INTERVAL_MS)
    this.env = options.env ?? process.env
    this.logger = options.logger
    this.onShutdownRequested = options.onShutdownRequested
    this.hookSocketServer =
      options.enableHookSocket === true || Boolean(options.hookSocketPath?.trim())
        ? new HookSocketServer({
            engine: options.engine,
            socketPath: options.hookSocketPath,
            env: this.env,
            telemetryFlushIntervalMs: options.hookTelemetryFlushIntervalMs,
            requestTimeoutMs: options.hookRequestTimeoutMs,
            coreVersion: CORE_VERSION,
            logger: options.logger,
            hookHandler: options.hookHandler,
          })
        : null

    if (options.token?.trim()) {
      this.token = options.token.trim()
      this.tokenPath = options.tokenPath ?? null
    } else {
      const targetTokenPath = options.tokenPath ?? resolveDaemonTokenPath(this.env)
      this.token = loadOrCreateDaemonToken(targetTokenPath)
      this.tokenPath = targetTokenPath
    }
  }

  get address(): DaemonAddress | null {
    return this.listeningAddress
  }

  get activeMcpSessionCount(): number {
    return this.mcpSessions.size
  }

  get activeSseClientCount(): number {
    return this.sseClients.size
  }

  get hookSocketPath(): string | null {
    return this.activeHookSocketPath
  }

  get hookSocketError(): string | null {
    return this.lastHookSocketError
  }

  getWorkerHealth(): WorkerHealthDiagnostics {
    return evaluateDaemonWorkerHealth(this.engine, this.worker, this.env)
  }

  flushHookTelemetry(): void {
    this.hookSocketServer?.flushTelemetry()
  }

  private logWarn(message: string): void {
    const logsDir = resolveEngineLogsDir(this.engine.storage.path, this.env)
    if (logsDir) {
      writeStructuredLog(
        { level: 'warn', component: 'daemon', target: 'daemon', message },
        { env: this.env, logsDir, emitStderr: false },
      )
    }
    if (this.logger?.warn) {
      this.logger.warn(message)
    } else {
      process.stderr.write(`${message}\n`)
    }
  }

  /** Close and evict idle MCP sessions that have no active in-flight requests. */
  async evictIdleMcpSessions(now: number = Date.now()): Promise<number> {
    const expired: ActiveMcpSession[] = []
    for (const [sid, session] of this.mcpSessions.entries()) {
      if (session.inFlightCount > 0) {
        session.lastActivityAt = now
        continue
      }
      if (now - session.lastActivityAt >= this.mcpSessionIdleTtlMs) {
        this.mcpSessions.delete(sid)
        expired.push(session)
      }
    }
    if (expired.length > 0) {
      await Promise.allSettled(expired.map(closeMcpSession))
    }
    return expired.length
  }

  private async enforceMcpSessionCapacity(): Promise<void> {
    if (this.mcpSessions.size < this.maxMcpSessions) return
    await this.evictIdleMcpSessions()
    while (this.mcpSessions.size >= this.maxMcpSessions) {
      let victim: ActiveMcpSession | null = null
      for (const session of this.mcpSessions.values()) {
        if (session.inFlightCount > 0) continue
        if (!victim || session.lastActivityAt < victim.lastActivityAt) {
          victim = session
        }
      }
      if (!victim) {
        for (const session of this.mcpSessions.values()) {
          if (!victim || session.lastActivityAt < victim.lastActivityAt) {
            victim = session
          }
        }
      }
      if (!victim) break
      this.mcpSessions.delete(victim.id)
      await closeMcpSession(victim)
    }
  }

  async start(): Promise<DaemonAddress> {
    if (this.httpServer && this.listeningAddress) return this.listeningAddress

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(err => {
        if (!res.headersSent) {
          sendApiError(res, 500, 'http/internal-error', err instanceof Error ? err.message : String(err))
        } else {
          res.end()
        }
      })
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })

    const boundPort = (server.address() as AddressInfo | null)?.port ?? this.requestedPort
    this.httpServer = server
    this.listeningAddress = { host: this.host, port: boundPort, url: `http://${this.host}:${boundPort}` }

    const reapIntervalMs = Math.min(60_000, Math.max(50, Math.floor(this.mcpSessionIdleTtlMs / 2)))
    this.sessionReaperTimer = setInterval(() => {
      void this.evictIdleMcpSessions()
    }, reapIntervalMs)
    this.sessionReaperTimer.unref?.()

    if (this.hookSocketServer) {
      this.activeHookSocketPath = await this.hookSocketServer.start()
      this.lastHookSocketError = this.activeHookSocketPath
        ? null
        : (this.hookSocketServer.lastError ?? `Hook socket server failed to bind ${this.hookSocketServer.socketPath}`)
      if (this.lastHookSocketError) {
        this.logWarn(`[magic-memory] hook socket startup error: ${this.lastHookSocketError}`)
      }
      // Schedule non-blocking pre-warmup of in-memory vector slabs after startup.
      this.warmupTimer = setTimeout(() => {
        this.warmupTimer = null
        if (this.engine.storage.isClosed()) return
        try {
          const cfg = this.engine.getConfig()
          if (this.engine.embeddings.isConfigured(cfg.embedding)) {
            const key = providerModelKey(cfg.embedding)
            this.engine.embeddings.vectorIndex.getSlab('memory', key)
            this.engine.embeddings.vectorIndex.getSlab('episode', key)
          }
        } catch {
          // Non-fatal warmup error
        }
      }, 50)
      this.warmupTimer.unref?.()
    }

    return this.listeningAddress
  }

  async stop(): Promise<void> {
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer)
      this.warmupTimer = null
    }
    if (this.sessionReaperTimer) {
      clearInterval(this.sessionReaperTimer)
      this.sessionReaperTimer = null
    }

    for (const client of Array.from(this.sseClients)) {
      try { client.close() } catch { /* ignore */ }
    }
    this.sseClients.clear()

    if (this.hookSocketServer) {
      await this.hookSocketServer.stop()
      this.activeHookSocketPath = null
    }

    const sessions = Array.from(this.mcpSessions.values())
    this.mcpSessions.clear()
    await Promise.allSettled(sessions.map(closeMcpSession))

    const srv = this.httpServer
    this.httpServer = null
    this.listeningAddress = null
    if (!srv) return

    await new Promise<void>(resolveClose => {
      srv.close(() => resolveClose())
      srv.closeIdleConnections?.()
      srv.closeAllConnections?.()
    })
  }

  private isAuthorized(req: IncomingMessage, allowQueryToken: boolean, url: URL): boolean {
    const bearer = extractBearerToken(req)
    if (bearer && constantTimeTokenEqual(this.token, bearer)) return true
    if (allowQueryToken) {
      const qToken = url.searchParams.get('token')?.trim()
      if (qToken && constantTimeTokenEqual(this.token, qToken)) return true
    }
    return false
  }

  private hasValidUiSessionCookie(req: IncomingMessage): boolean {
    const cookieVal = extractCookieValue(req, UI_SESSION_COOKIE_NAME)
    return Boolean(cookieVal && constantTimeTokenEqual(deriveUiSessionCookieValue(this.token), cookieVal))
  }

  private loadWebUiHtml(): string {
    const htmlPath = this.webUiHtmlPath ?? resolveDefaultWebUiPath()
    return htmlPath && existsSync(htmlPath) ? readFileSync(htmlPath, 'utf8') : FALLBACK_WEB_UI_HTML
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackHostHeader(headerAsString(req.headers['host']))) {
      sendApiError(res, 403, 'auth/forbidden-host', 'Forbidden: non-loopback Host header')
      return
    }
    if (!isLoopbackOriginHeader(headerAsString(req.headers['origin']))) {
      sendApiError(res, 403, 'auth/forbidden-origin', 'Forbidden: non-loopback Origin header')
      return
    }

    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.listeningAddress?.port ?? this.requestedPort}`)
    const pathname = url.pathname

    if (pathname === '/health' && method === 'GET') {
      if (this.isAuthorized(req, false, url)) {
        const stats = this.engine.turnQueue.getQueueStats()
        const workerHealth = this.getWorkerHealth()
        sendJson(res, 200, {
          ok: true,
          status: 'ok',
          schemaVersion: this.engine.storage.schemaVersion,
          version: DAEMON_VERSION,
          coreVersion: CORE_VERSION,
          pid: process.pid,
          dbPath: this.engine.storage.path,
          hookSocketPath: this.activeHookSocketPath,
          hookSocketError: this.lastHookSocketError,
          workerHealthy: workerHealth.workerHealthy,
          workerWarnings: workerHealth.workerWarnings,
          queuePending: stats.pending,
          queueStats: stats,
          uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
        })
        return
      }
      sendJson(res, 200, {
        ok: true,
        status: 'ok',
        schemaVersion: this.engine.storage.schemaVersion,
        version: DAEMON_VERSION,
      })
      return
    }

    if (pathname === '/favicon.ico' && method === 'GET') {
      res.writeHead(204, { 'cache-control': 'public, max-age=86400' })
      res.end()
      return
    }

    if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
      const authedByToken = this.isAuthorized(req, true, url)
      if (!authedByToken && !this.hasValidUiSessionCookie(req)) {
        sendUnauthorized(res)
        return
      }
      const headers: Record<string, string> = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': WEB_UI_CONTENT_SECURITY_POLICY,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
      }
      if (authedByToken) {
        headers['set-cookie'] = `${UI_SESSION_COOKIE_NAME}=${deriveUiSessionCookieValue(this.token)}; HttpOnly; SameSite=Strict; Path=/`
      }
      res.writeHead(200, headers)
      res.end(this.loadWebUiHtml())
      return
    }

    if (pathname === '/api/magic-memory/events') {
      if (method !== 'GET') return sendApiError(res, 405, 'http/method-not-allowed', 'Method not allowed')
      if (!this.isAuthorized(req, false, url) && !this.hasValidUiSessionCookie(req)) return sendUnauthorized(res)
      this.handleSseEventsRequest(req, res)
      return
    }

    if (pathname === '/api/magic-memory/tool') {
      if (method !== 'POST') return sendApiError(res, 405, 'http/method-not-allowed', 'Method not allowed')
      if (!this.isAuthorized(req, false, url)) return sendUnauthorized(res)
      await this.handleToolProxyRequest(req, res)
      return
    }

    if (pathname === '/api/magic-memory') {
      if (method !== 'POST') return sendApiError(res, 405, 'http/method-not-allowed', 'Method not allowed')
      if (!this.isAuthorized(req, false, url)) return sendUnauthorized(res)

      const parsed = await readJsonBodyBounded(req)
      if (!parsed.ok) return sendApiError(res, parsed.status, 'http/bad-request', parsed.message)

      const bodyObj = typeof parsed.value === 'object' && parsed.value !== null && !Array.isArray(parsed.value)
        ? (parsed.value as Record<string, unknown>)
        : {}
      const op = typeof bodyObj['op'] === 'string'
        ? bodyObj['op'].trim()
        : typeof bodyObj['action'] === 'string'
          ? bodyObj['action'].trim()
          : ''
      if (!op) return sendApiError(res, 400, 'magic-memory/missing-op', 'Missing required RPC "op" string')

      const reqAbort = new AbortController()
      const onClose = () => {
        if (!res.writableEnded) reqAbort.abort(new Error('HTTP client disconnected'))
      }
      res.once('close', onClose)
      try {
        const fallbackProjectId =
          typeof bodyObj['fallbackProjectId'] === 'string' && bodyObj['fallbackProjectId'].trim().length > 0
            ? bodyObj['fallbackProjectId'].trim()
            : undefined
        const resolvers: RpcDispatchResolvers = {
          defaultHarness: parseHarnessId(bodyObj['defaultHarness']) ?? 'cli',
          allowAdminRpc: bodyObj['allowAdminRpc'] === false ? false : true,
          isIgnoredProjectDir: dirPath => isPluginInstallRoot(dirPath, this.env),
          env: this.env,
          ...(fallbackProjectId ? { fallbackProjectId } : {}),
        }
        const envelope = await dispatchMagicMemoryAction(
          this.engine, op, bodyObj['payload'] ?? {}, reqAbort.signal, resolvers,
        )
        sendJson(res, 200, envelope)
      } finally {
        res.off('close', onClose)
      }
      return
    }

    if (pathname === '/mcp') {
      if (!this.isAuthorized(req, false, url)) return sendUnauthorized(res)
      await this.handleMcpRequest(req, res, method)
      return
    }

    if (pathname === '/admin/shutdown' && method === 'POST') {
      if (!this.isAuthorized(req, false, url)) return sendUnauthorized(res)
      sendJson(res, 200, { ok: true, stopping: true })
      setImmediate(() => {
        if (this.onShutdownRequested) this.onShutdownRequested()
        else void this.stop()
      })
      return
    }

    sendApiError(res, 404, 'http/not-found', `Route not found: ${method} ${pathname}`)
  }

  private async handleToolProxyRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await readJsonBodyBounded(req)
    if (!parsed.ok) return sendApiError(res, parsed.status, 'http/bad-request', parsed.message)

    if (typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) {
      return sendApiError(res, 400, 'magic-memory/invalid-body', 'Request body must be a JSON object')
    }
    const bodyObj = parsed.value as Record<string, unknown>
    const tool = typeof bodyObj['tool'] === 'string' ? bodyObj['tool'].trim() : ''
    if (!VALID_PROXY_TOOL_NAMES.has(tool)) {
      return sendApiError(
        res,
        400,
        'magic-memory/invalid-tool',
        `Unknown or missing tool "${tool}". Expected one of: ${Array.from(VALID_PROXY_TOOL_NAMES).join(', ')}`,
      )
    }

    const rawArgs = bodyObj['args']
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return sendApiError(res, 400, 'magic-memory/invalid-args', 'Tool "args" must be a JSON object')
    }
    const args = (rawArgs as Record<string, unknown> | undefined) ?? {}

    if (tool === 'ctx_memory') {
      const action = typeof args['action'] === 'string' ? args['action'].trim() : ''
      if (!VALID_CTX_MEMORY_ACTIONS.has(action)) {
        return sendApiError(
          res,
          400,
          'magic-memory/invalid-action',
          `Invalid ctx_memory action "${action}". Expected one of: ${Array.from(VALID_CTX_MEMORY_ACTIONS).join(', ')}`,
        )
      }
    } else if (tool === 'ctx_search' && typeof args['query'] !== 'string') {
      return sendApiError(res, 400, 'magic-memory/invalid-args', 'ctx_search requires a string "query" in args')
    }

    const fallbackHarnessSession = parseHarnessId(bodyObj['fallbackHarnessSession'])
    const hasDefaultCwdField = Object.prototype.hasOwnProperty.call(bodyObj, 'defaultCwd')
    const resolvedDefaultCwd = hasDefaultCwdField
      ? (typeof bodyObj['defaultCwd'] === 'string' && bodyObj['defaultCwd'].trim().length > 0
          ? bodyObj['defaultCwd'].trim()
          : undefined)
      : (fallbackHarnessSession ? undefined : this.defaultCwd)

    const execOpts: ToolExecutionOptions = {
      sourceHarness: parseHarnessId(bodyObj['sourceHarness']) ?? 'mcp',
      isSubagent: bodyObj['isSubagent'] === true,
      defaultCwd: resolvedDefaultCwd,
      isIgnoredDir: dirPath => isPluginInstallRoot(dirPath, this.env),
      fallbackHarnessSession,
      preferLatestProject: bodyObj['preferLatestProject'] === true,
      env: this.env,
      auditSource: 'mcp',
    }

    const reqAbort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) reqAbort.abort(new Error('HTTP client disconnected'))
    }
    res.once('close', onClose)
    try {
      let result: ToolExecutionResult
      switch (tool as DaemonProxyToolName) {
        case 'ctx_memory':
          result = await executeCtxMemory(this.engine, args as unknown as CtxMemoryInput, execOpts, reqAbort.signal)
          break
        case 'ctx_search':
          result = await executeCtxSearch(this.engine, args as unknown as CtxSearchInput, execOpts, reqAbort.signal)
          break
        case 'ctx_bootstrap':
          result = await executeCtxBootstrap(this.engine, args as ToolProjectParams, execOpts)
          break
        case 'ctx_status':
          result = await executeCtxStatus(this.engine, args as CtxStatusInput, execOpts)
          break
        case 'ctx_extract':
          result = await executeCtxExtract(this.engine, args as CtxExtractInput, execOpts, reqAbort.signal)
          break
        case 'ctx_dream':
          result = await executeCtxDream(this.engine, args as CtxDreamInput, execOpts, reqAbort.signal)
          break
      }
      sendJson(res, 200, { ok: true, result })
    } finally {
      res.off('close', onClose)
    }
  }

  private handleSseEventsRequest(req: IncomingMessage, res: ServerResponse): void {
    if (this.sseClients.size >= this.maxSseConnections) {
      sendApiError(
        res,
        503,
        'sse/too-many-connections',
        `Maximum concurrent SSE connections (${this.maxSseConnections}) reached`,
      )
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    })
    res.flushHeaders?.()

    let closed = false
    let lastRevision = readCurrentDataRevision(this.engine)
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null

    const safeWrite = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) return false
      try {
        res.write(chunk)
        return true
      } catch {
        cleanup()
        return false
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
      req.off('close', cleanup)
      res.off('close', cleanup)
      res.off('error', cleanup)
      this.sseClients.delete(client)
      if (!res.writableEnded && !res.destroyed) {
        try { res.end() } catch { /* ignore */ }
      }
    }

    const client: ActiveSseClient = { close: cleanup }
    this.sseClients.add(client)

    req.once('close', cleanup)
    res.once('close', cleanup)
    res.once('error', cleanup)

    if (!safeWrite(`data: ${JSON.stringify({ type: 'connected', revision: lastRevision, ts: Date.now() })}\n\n`)) {
      return
    }

    pollTimer = setInterval(() => {
      if (closed) return
      if (this.engine.storage.isClosed()) {
        cleanup()
        return
      }
      const nextRevision = readCurrentDataRevision(this.engine)
      if (nextRevision !== lastRevision) {
        lastRevision = nextRevision
        safeWrite(`event: change\ndata: ${JSON.stringify({ type: 'change', revision: nextRevision, ts: Date.now() })}\n\n`)
      }
    }, this.ssePollIntervalMs)
    pollTimer.unref?.()

    heartbeatTimer = setInterval(() => {
      if (closed) return
      safeWrite(`: heartbeat ${Date.now()}\n\n`)
    }, this.sseHeartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  private async handleMcpRequest(req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return sendRpcError(res, 405, -32000, 'Method not allowed')
    }

    await this.evictIdleMcpSessions()
    const sessionId = headerAsString(req.headers['mcp-session-id'])?.trim()

    if (method === 'GET' || method === 'DELETE') {
      if (!sessionId) return sendRpcError(res, 400, -32000, 'Missing mcp-session-id header')
      const existing = this.mcpSessions.get(sessionId)
      if (!existing) return sendRpcError(res, 404, -32001, 'MCP session not found')
      existing.inFlightCount += 1
      existing.lastActivityAt = Date.now()
      try {
        await existing.transport.handleRequest(req, res)
      } finally {
        existing.inFlightCount = Math.max(0, existing.inFlightCount - 1)
        existing.lastActivityAt = Date.now()
      }
      return
    }

    const parsed = await readJsonBodyBounded(req)
    if (!parsed.ok) return sendRpcError(res, parsed.status, -32700, parsed.message)

    if (sessionId) {
      const existing = this.mcpSessions.get(sessionId)
      if (!existing) return sendRpcError(res, 404, -32001, 'MCP session not found')
      existing.inFlightCount += 1
      existing.lastActivityAt = Date.now()
      try {
        await existing.transport.handleRequest(req, res, parsed.value)
      } finally {
        existing.inFlightCount = Math.max(0, existing.inFlightCount - 1)
        existing.lastActivityAt = Date.now()
      }
      return
    }

    if (!isInitializeJsonRpc(parsed.value)) {
      return sendRpcError(res, 400, -32000, 'Bad Request: No valid mcp-session-id provided for non-initialize request')
    }

    await this.enforceMcpSessionCapacity()

    const mcpServer = new McpServer(
      { name: 'magic-memory-daemon', version: DAEMON_VERSION },
      { instructions: MAGIC_MEMORY_MCP_INSTRUCTIONS },
    )
    registerMemoryMcpTools(mcpServer, this.engine, {
      defaultCwd: this.defaultCwd,
      sourceHarness: 'mcp',
      includeBootstrap: true,
      formatMode: 'json',
      env: this.env,
    })

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sid => {
        this.mcpSessions.set(sid, {
          id: sid,
          server: mcpServer,
          transport,
          lastActivityAt: Date.now(),
          inFlightCount: 0,
        })
      },
      onsessionclosed: sid => {
        this.mcpSessions.delete(sid)
      },
    })

    transport.onclose = () => {
      if (transport.sessionId) this.mcpSessions.delete(transport.sessionId)
    }

    await mcpServer.connect(transport)
    await transport.handleRequest(req, res, parsed.value)
  }
}

export function createDaemonServer(options: DaemonServerOptions): DaemonServer {
  return new DaemonServer(options)
}
