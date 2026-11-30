/**
 * Unified Magic Memory local HTTP + Streamable HTTP MCP daemon server.
 *
 * Security invariants:
 * - Binds strictly to loopback (`127.0.0.1` by default).
 * - Enforces Host and Origin loopback validation (blocks DNS rebinding & cross-site CSRF).
 * - Auto-generates a 256-bit hex Bearer token in `~/.magic-memory/daemon.token` (`0600`).
 * - Returns HTTP 401 WITHOUT leaking or echoing the token on unauthenticated requests to
 *   `GET /`, `POST /api/magic-memory`, `/mcp`, and `/admin/shutdown`.
 * - Exposes:
 *   - `GET /health`
 *   - `GET /` (single-file standalone Web UI `dist/web-ui.html`)
 *   - `POST /api/magic-memory` (shared `dispatchMagicMemoryAction` RPC)
 *   - `/mcp` (`POST`/`GET`/`DELETE` via `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport`)
 *   - `POST /admin/shutdown` (authenticated graceful shutdown)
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
} from '@magic-memory/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { registerMemoryMcpTools } from '../mcp/tools.js'
import type { QueueWorker } from '../worker/queue-worker.js'

export const DEFAULT_DAEMON_HOST = '127.0.0.1'
export const DEFAULT_DAEMON_PORT = 19456
export const DAEMON_VERSION = '0.2.0'
export const UI_SESSION_COOKIE_NAME = 'mm_ui_session'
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
}

export function resolveDaemonTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'daemon.token')
}

export function resolveDaemonStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'daemon.json')
}

/**
 * Load an existing 256-bit hex daemon token or atomically generate one (`0600`).
 */
export function loadOrCreateDaemonToken(tokenPath: string = resolveDaemonTokenPath()): string {
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 16) {
      if (process.platform !== 'win32') {
        try {
          chmodSync(tokenPath, 0o600)
        } catch {
          // Non-fatal
        }
      }
      return existing
    }
  }

  const parent = dirname(tokenPath)
  mkdirSync(parent, { recursive: true })
  if (process.platform !== 'win32') {
    try {
      chmodSync(parent, 0o700)
    } catch {
      // Non-fatal
    }
  }

  const generated = randomBytes(32).toString('hex')
  const tmpPath = `${tokenPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, tokenPath)
  if (process.platform !== 'win32') {
    try {
      chmodSync(tokenPath, 0o600)
    } catch {
      // Non-fatal
    }
  }
  return generated
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

export function constantTimeTokenEqual(expected: string, candidate: string): boolean {
  if (!expected || !candidate) return false
  return timingSafeEqual(sha256Buffer(expected), sha256Buffer(candidate))
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return (
    lower === '127.0.0.1'
    || lower === 'localhost'
    || lower === '::1'
    || lower === '[::1]'
  )
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true
  const raw = hostHeader.trim()
  if (raw.length === 0) return false
  if (raw.startsWith('[')) {
    const endBracket = raw.indexOf(']')
    if (endBracket < 0) return false
    const hostPart = raw.slice(0, endBracket + 1)
    const rest = raw.slice(endBracket + 1)
    if (rest.length > 0 && !/^:\d{1,5}$/.test(rest)) return false
    return isLoopbackHostname(hostPart)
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
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return isLoopbackHostname(parsed.hostname)
  } catch {
    return false
  }
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers['authorization']
  if (typeof raw !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match?.[1]?.trim() || null
}

export function deriveUiSessionCookieValue(token: string): string {
  return createHmac('sha256', token).update(UI_SESSION_HMAC_CONTEXT, 'utf8').digest('hex')
}

function extractCookieValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers['cookie']
  if (typeof raw !== 'string' || raw.trim().length === 0) return null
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
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(payload)
}

function sendUnauthorized(res: ServerResponse): void {
  sendJson(
    res,
    401,
    {
      ok: false,
      error: {
        code: 'auth/unauthorized',
        message: 'Unauthorized: valid Bearer token required',
      },
    },
    { 'www-authenticate': 'Bearer realm="magic-memory"' },
  )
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

    req.on('error', err => {
      finish({ ok: false, status: 400, message: err.message })
    })

    req.on('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw.length === 0) {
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
  if (Array.isArray(body)) {
    return body.some(item => isInitializeJsonRpc(item))
  }
  return (
    typeof body === 'object'
    && body !== null
    && (body as { method?: unknown }).method === 'initialize'
  )
}

function resolveDefaultWebUiPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, 'web-ui.html'),
    resolve(here, '../web-ui.html'),
    resolve(here, '../../dist/web-ui.html'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

const FALLBACK_WEB_UI_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Magic Memory Daemon Console</title>
</head>
<body>
  <div id="root">Magic Memory Web UI bundle not built yet. Run <code>pnpm --filter @magic-memory/daemon build</code>.</div>
</body>
</html>
`

export class DaemonServer {
  readonly host: string
  readonly requestedPort: number
  readonly token: string
  readonly tokenPath: string | null

  private readonly engine: MemoryEngine
  private readonly worker?: QueueWorker
  private readonly webUiHtmlPath?: string
  private readonly defaultCwd?: string
  private readonly onShutdownRequested?: () => void
  private readonly startedAt = Date.now()
  private readonly mcpSessions = new Map<string, ActiveMcpSession>()
  private httpServer: Server | null = null
  private listeningAddress: DaemonAddress | null = null

  constructor(options: DaemonServerOptions) {
    this.engine = options.engine
    this.worker = options.worker
    this.host = options.host?.trim() || DEFAULT_DAEMON_HOST
    this.requestedPort = options.port ?? DEFAULT_DAEMON_PORT
    this.webUiHtmlPath = options.webUiHtmlPath
    this.defaultCwd = options.defaultCwd
    this.onShutdownRequested = options.onShutdownRequested

    if (options.token && options.token.trim().length > 0) {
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

  async start(): Promise<DaemonAddress> {
    if (this.httpServer && this.listeningAddress) {
      return this.listeningAddress
    }

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(err => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            error: {
              code: 'http/internal-error',
              message: err instanceof Error ? err.message : String(err),
            },
          })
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

    const addr = server.address() as AddressInfo | null
    const boundPort = addr?.port ?? this.requestedPort
    this.httpServer = server
    this.listeningAddress = {
      host: this.host,
      port: boundPort,
      url: `http://${this.host}:${boundPort}`,
    }
    return this.listeningAddress
  }

  async stop(): Promise<void> {
    const sessions = Array.from(this.mcpSessions.values())
    this.mcpSessions.clear()
    await Promise.allSettled(
      sessions.map(async s => {
        try {
          await s.transport.close()
        } catch {
          // Ignore close error
        }
        try {
          await s.server.close()
        } catch {
          // Ignore close error
        }
      }),
    )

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
    if (bearer && constantTimeTokenEqual(this.token, bearer)) {
      return true
    }
    if (allowQueryToken) {
      const qToken = url.searchParams.get('token')?.trim()
      if (qToken && constantTimeTokenEqual(this.token, qToken)) {
        return true
      }
    }
    return false
  }

  private hasValidUiSessionCookie(req: IncomingMessage): boolean {
    const cookieVal = extractCookieValue(req, UI_SESSION_COOKIE_NAME)
    if (!cookieVal) return false
    return constantTimeTokenEqual(deriveUiSessionCookieValue(this.token), cookieVal)
  }

  private loadWebUiHtml(): string {
    const htmlPath = this.webUiHtmlPath ?? resolveDefaultWebUiPath()
    if (htmlPath && existsSync(htmlPath)) {
      return readFileSync(htmlPath, 'utf8')
    }
    return FALLBACK_WEB_UI_HTML
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. Strict loopback Host & Origin validation against DNS rebinding and CSRF
    const hostHeader = headerAsString(req.headers['host'])
    if (!isLoopbackHostHeader(hostHeader)) {
      sendJson(res, 403, {
        ok: false,
        error: { code: 'auth/forbidden-host', message: 'Forbidden: non-loopback Host header' },
      })
      return
    }

    const originHeader = headerAsString(req.headers['origin'])
    if (!isLoopbackOriginHeader(originHeader)) {
      sendJson(res, 403, {
        ok: false,
        error: { code: 'auth/forbidden-origin', message: 'Forbidden: non-loopback Origin header' },
      })
      return
    }

    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.listeningAddress?.port ?? this.requestedPort}`)
    const pathname = url.pathname

    // 2. GET /health (loopback status endpoint — never leaks token)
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

    // 2b. GET /favicon.ico (avoid spurious browser 404 console noise)
    if (pathname === '/favicon.ico' && method === 'GET') {
      res.writeHead(204, {
        'cache-control': 'public, max-age=86400',
      })
      res.end()
      return
    }

    // 3. GET / (authenticated standalone Web UI; sets HttpOnly HMAC session cookie for clean reloads)
    if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
      const authedByToken = this.isAuthorized(req, true, url)
      const authedByCookie = !authedByToken && this.hasValidUiSessionCookie(req)
      if (!authedByToken && !authedByCookie) {
        sendUnauthorized(res)
        return
      }
      const html = this.loadWebUiHtml()
      const headers: Record<string, string> = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      }
      if (authedByToken) {
        const uiSessionMac = deriveUiSessionCookieValue(this.token)
        headers['set-cookie'] = `${UI_SESSION_COOKIE_NAME}=${uiSessionMac}; HttpOnly; SameSite=Strict; Path=/`
      }
      res.writeHead(200, headers)
      res.end(html)
      return
    }

    // 4. POST /api/magic-memory (authenticated RPC dispatcher)
    if (pathname === '/api/magic-memory') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'http/method-not-allowed', message: 'Method not allowed' } })
        return
      }
      if (!this.isAuthorized(req, false, url)) {
        sendUnauthorized(res)
        return
      }

      const parsed = await readJsonBodyBounded(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, {
          ok: false,
          error: { code: 'http/bad-request', message: parsed.message },
        })
        return
      }

      const bodyObj =
        typeof parsed.value === 'object' && parsed.value !== null && !Array.isArray(parsed.value)
          ? (parsed.value as Record<string, unknown>)
          : {}
      const op = typeof bodyObj['op'] === 'string' ? bodyObj['op'].trim() : ''
      if (!op) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'magic-memory/missing-op', message: 'Missing required RPC "op" string' },
        })
        return
      }

      const reqAbort = new AbortController()
      const onClose = () => {
        if (!res.writableEnded) {
          reqAbort.abort(new Error('HTTP client disconnected'))
        }
      }
      res.once('close', onClose)
      try {
        const envelope = await dispatchMagicMemoryAction(
          this.engine,
          op,
          bodyObj['payload'] ?? {},
          reqAbort.signal,
          { defaultHarness: 'cli' },
        )
        sendJson(res, 200, envelope)
      } finally {
        res.off('close', onClose)
      }
      return
    }

    // 5. /mcp (authenticated Streamable HTTP MCP transport)
    if (pathname === '/mcp') {
      if (!this.isAuthorized(req, false, url)) {
        sendUnauthorized(res)
        return
      }
      await this.handleMcpRequest(req, res, method)
      return
    }

    // 6. POST /admin/shutdown (authenticated graceful shutdown)
    if (pathname === '/admin/shutdown' && method === 'POST') {
      if (!this.isAuthorized(req, false, url)) {
        sendUnauthorized(res)
        return
      }
      sendJson(res, 200, { ok: true, stopping: true })
      setImmediate(() => {
        if (this.onShutdownRequested) {
          this.onShutdownRequested()
        } else {
          void this.stop()
        }
      })
      return
    }

    sendJson(res, 404, {
      ok: false,
      error: { code: 'http/not-found', message: `Route not found: ${method} ${pathname}` },
    })
  }

  private async handleMcpRequest(req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      sendJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed' },
        id: null,
      })
      return
    }

    const sessionId = headerAsString(req.headers['mcp-session-id'])?.trim()

    if (method === 'GET' || method === 'DELETE') {
      if (!sessionId) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Missing mcp-session-id header' },
          id: null,
        })
        return
      }
      const existing = this.mcpSessions.get(sessionId)
      if (!existing) {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'MCP session not found' },
          id: null,
        })
        return
      }
      await existing.transport.handleRequest(req, res)
      return
    }

    // POST /mcp
    const parsed = await readJsonBodyBounded(req)
    if (!parsed.ok) {
      sendJson(res, parsed.status, {
        jsonrpc: '2.0',
        error: { code: -32700, message: parsed.message },
        id: null,
      })
      return
    }

    if (sessionId) {
      const existing = this.mcpSessions.get(sessionId)
      if (!existing) {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'MCP session not found' },
          id: null,
        })
        return
      }
      await existing.transport.handleRequest(req, res, parsed.value)
      return
    }

    if (!isInitializeJsonRpc(parsed.value)) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid mcp-session-id provided for non-initialize request' },
        id: null,
      })
      return
    }

    const mcpServer = new McpServer({
      name: 'magic-memory-daemon',
      version: DAEMON_VERSION,
    })
    registerMemoryMcpTools(mcpServer, this.engine, this.worker, {
      defaultCwd: this.defaultCwd,
      sourceHarness: 'mcp',
    })

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sid => {
        this.mcpSessions.set(sid, { server: mcpServer, transport })
      },
      onsessionclosed: sid => {
        this.mcpSessions.delete(sid)
      },
    })

    transport.onclose = () => {
      if (transport.sessionId) {
        this.mcpSessions.delete(transport.sessionId)
      }
    }

    await mcpServer.connect(transport)
    await transport.handleRequest(req, res, parsed.value)
  }
}

export function createDaemonServer(options: DaemonServerOptions): DaemonServer {
  return new DaemonServer(options)
}
