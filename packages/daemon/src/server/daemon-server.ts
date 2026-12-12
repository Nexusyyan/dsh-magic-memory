/**
 * Unified Magic Memory local HTTP + Streamable HTTP MCP daemon server.
 *
 * Security invariants:
 * - Binds strictly to loopback (`127.0.0.1` by default).
 * - Enforces Host and Origin loopback validation (blocks DNS rebinding & cross-site CSRF).
 * - Auto-generates a 256-bit hex Bearer token in `~/.magic-memory/daemon.token` (`0600`).
 * - Returns HTTP 401 WITHOUT leaking or echoing the token on unauthenticated requests.
 * - Evicts idle Streamable HTTP MCP sessions after a configurable TTL (default 30 min).
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  dispatchMagicMemoryAction,
  resolveSharedHomeDir,
  type MemoryEngine,
  type QueueWorker,
} from '@magic-memory/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { registerMemoryMcpTools } from '../mcp/tools.js'

export const DEFAULT_DAEMON_HOST = '127.0.0.1'
export const DEFAULT_DAEMON_PORT = 19456
export const DAEMON_VERSION = '0.2.0'
export const UI_SESSION_COOKIE_NAME = 'mm_ui_session'
export const DEFAULT_MCP_SESSION_IDLE_TTL_MS = 30 * 60_000

const UI_SESSION_HMAC_CONTEXT = 'magic-memory-ui-session'
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024 // 4 MiB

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
  readonly onShutdownRequested?: () => void
}

export interface DaemonAddress {
  readonly host: string
  readonly port: number
  readonly url: string
}

interface ActiveMcpSession {
  readonly server: McpServer
  readonly transport: StreamableHTTPServerTransport
  lastActivityAt: number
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
): void {
  sendJson(res, statusCode, { ok: false, error: { code, message } }, extraHeaders)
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
  private readonly webUiHtmlPath?: string
  private readonly defaultCwd?: string
  private readonly mcpSessionIdleTtlMs: number
  private readonly onShutdownRequested?: () => void
  private readonly startedAt = Date.now()
  private readonly mcpSessions = new Map<string, ActiveMcpSession>()
  private httpServer: Server | null = null
  private listeningAddress: DaemonAddress | null = null
  private sessionReaperTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: DaemonServerOptions) {
    this.engine = options.engine
    this.host = options.host?.trim() || DEFAULT_DAEMON_HOST
    this.requestedPort = options.port ?? DEFAULT_DAEMON_PORT
    this.webUiHtmlPath = options.webUiHtmlPath
    this.defaultCwd = options.defaultCwd
    this.mcpSessionIdleTtlMs = Math.max(50, options.mcpSessionIdleTtlMs ?? DEFAULT_MCP_SESSION_IDLE_TTL_MS)
    this.onShutdownRequested = options.onShutdownRequested

    if (options.token?.trim()) {
      this.token = options.token.trim()
      this.tokenPath = options.tokenPath ?? null
    } else {
      const targetTokenPath = options.tokenPath ?? resolveDaemonTokenPath()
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

  /** Close and evict MCP sessions idle for at least `mcpSessionIdleTtlMs`. */
  async evictIdleMcpSessions(now: number = Date.now()): Promise<number> {
    const expired: ActiveMcpSession[] = []
    for (const [sid, session] of this.mcpSessions.entries()) {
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

    return this.listeningAddress
  }

  async stop(): Promise<void> {
    if (this.sessionReaperTimer) {
      clearInterval(this.sessionReaperTimer)
      this.sessionReaperTimer = null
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
      const stats = this.engine.turnQueue.getQueueStats()
      sendJson(res, 200, {
        ok: true,
        schemaVersion: this.engine.storage.schemaVersion,
        dbPath: this.engine.storage.path,
        queuePending: stats.pending,
        queueStats: stats,
        uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
        pid: process.pid,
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
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      }
      if (authedByToken) {
        headers['set-cookie'] = `${UI_SESSION_COOKIE_NAME}=${deriveUiSessionCookieValue(this.token)}; HttpOnly; SameSite=Strict; Path=/`
      }
      res.writeHead(200, headers)
      res.end(this.loadWebUiHtml())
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
      const op = typeof bodyObj['op'] === 'string' ? bodyObj['op'].trim() : ''
      if (!op) return sendApiError(res, 400, 'magic-memory/missing-op', 'Missing required RPC "op" string')

      const reqAbort = new AbortController()
      const onClose = () => {
        if (!res.writableEnded) reqAbort.abort(new Error('HTTP client disconnected'))
      }
      res.once('close', onClose)
      try {
        const envelope = await dispatchMagicMemoryAction(
          this.engine, op, bodyObj['payload'] ?? {}, reqAbort.signal, { defaultHarness: 'cli' },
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
      existing.lastActivityAt = Date.now()
      await existing.transport.handleRequest(req, res)
      return
    }

    const parsed = await readJsonBodyBounded(req)
    if (!parsed.ok) return sendRpcError(res, parsed.status, -32700, parsed.message)

    if (sessionId) {
      const existing = this.mcpSessions.get(sessionId)
      if (!existing) return sendRpcError(res, 404, -32001, 'MCP session not found')
      existing.lastActivityAt = Date.now()
      await existing.transport.handleRequest(req, res, parsed.value)
      return
    }

    if (!isInitializeJsonRpc(parsed.value)) {
      return sendRpcError(res, 400, -32000, 'Bad Request: No valid mcp-session-id provided for non-initialize request')
    }

    const mcpServer = new McpServer({ name: 'magic-memory-daemon', version: DAEMON_VERSION })
    registerMemoryMcpTools(mcpServer, this.engine, {
      defaultCwd: this.defaultCwd,
      sourceHarness: 'mcp',
      includeBootstrap: true,
      formatMode: 'json',
    })

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sid => {
        this.mcpSessions.set(sid, { server: mcpServer, transport, lastActivityAt: Date.now() })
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
