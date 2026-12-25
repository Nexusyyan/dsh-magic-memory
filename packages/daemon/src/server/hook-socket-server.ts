/**
 * Local Unix Domain Socket (POSIX) / Named Pipe (Windows) server for sub-millisecond
 * Antigravity (AGY) lifecycle hooks (`SessionStart`, `PreInvocation`, `Stop`).
 *
 * Security & reliability invariants:
 * - Owner-only socket permissions (`0600`) on POSIX, stored under `~/.magic-memory/hook.sock`
 *   or private per-user `/tmp/mm-<uid>/mm-<hash8>.sock` when preferred path >= 96 bytes.
 * - Never calls `chmod` on shared system directories (`/tmp`, `os.tmpdir()`, `/var/tmp`).
 * - Probes existing socket files before unlinking so two live daemons never hijack each other,
 *   and only unlinks sockets this instance actually bound.
 * - Enforces a per-request `AbortController` timeout budget (default 2500ms) with immediate
 *   fail-open `{}\n` response so a stalled hook never freezes the event loop or host client.
 * - Strictly isolates custom `MAGIC_MEMORY_DB` overrides: if a client targets a different DB path
 *   than this daemon's `MemoryEngine`, closes with 0 bytes so the thin client seamlessly falls
 *   back to standalone `node ./dist/hook-agy.mjs`.
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { connect as netConnect, createServer as netCreateServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  DeferredTelemetryBuffer,
  handleAgyHookEvent,
  normalizeCanonicalPath,
  resolveSharedHomeDir,
  type AgyHookOutput,
  type AgyHookPayload,
  type HandleAgyHookOptions,
  type MemoryEngine,
} from '@magic-memory/core'

export const DEFAULT_HOOK_REQUEST_TIMEOUT_MS = 5_500
export const MAX_UNIX_SUN_PATH_BYTES = 96
export const HOOK_SOCKET_CORE_VERSION = '0.3.0'

const MAX_HOOK_REQUEST_BYTES = 2 * 1024 * 1024
const STALE_PROBE_TIMEOUT_MS = 150

export interface HookSocketLogger {
  warn?(message: string): void
  info?(message: string): void
}

export type HookEventHandler = (
  payload: AgyHookPayload,
  options: HandleAgyHookOptions & { readonly signal?: AbortSignal },
) => Promise<AgyHookOutput>

export interface HookSocketServerStatus {
  readonly socketPath: string
  readonly isListening: boolean
  readonly lastError: string | null
  readonly coreVersion: string
  readonly totalRequests: number
  readonly timedOutRequests: number
  readonly lastRequestAt: number | null
}

/**
 * Deterministic 32-bit FNV-1a hex digest (8 lowercase hex chars) shared with
 * the zero-dependency C thin client (`hook-agy-fast.c`) for POSIX long-path fallback.
 */
export function computePosixSocketHash8(sharedHome: string): string {
  const bytes = Buffer.from(sharedHome, 'utf8')
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function resolveDaemonHookSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['MAGIC_MEMORY_HOOK_SOCK']?.trim()
  if (override && override.length > 0) return override

  const sharedHome = resolveSharedHomeDir(env)
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(sharedHome.toLowerCase()).digest('hex').slice(0, 12)
    return `\\\\.\\pipe\\magic-memory-hook-${hash}`
  }

  const preferred = join(sharedHome, 'hook.sock')
  if (Buffer.byteLength(preferred, 'utf8') < MAX_UNIX_SUN_PATH_BYTES) {
    return preferred
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const hash8 = computePosixSocketHash8(sharedHome)
  return join('/tmp', `mm-${uid}`, `mm-${hash8}.sock`)
}

function isSharedSystemDir(dirPath: string): boolean {
  const norm = resolve(dirPath)
  const protectedDirs = new Set<string>(['/', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'])
  const sysTmp = resolve(tmpdir())
  protectedDirs.add(sysTmp)
  try {
    protectedDirs.add(realpathSync(sysTmp))
  } catch {
    // Ignore unresolvable tmpdir symlink
  }
  if (protectedDirs.has(norm)) return true
  try {
    return protectedDirs.has(realpathSync(norm))
  } catch {
    return false
  }
}

function ensurePrivateParentDir(parentDir: string): void {
  mkdirSync(parentDir, { recursive: true })
  if (process.platform === 'win32' || isSharedSystemDir(parentDir)) return
  try {
    const st = lstatSync(parentDir)
    if (!st.isDirectory() || st.isSymbolicLink()) return
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return
    chmodSync(parentDir, 0o700)
  } catch {
    // Non-fatal on restricted filesystems
  }
}

function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise(resolvePromise => {
    let settled = false
    const done = (alive: boolean) => {
      if (settled) return
      settled = true
      try { probe.destroy() } catch { /* ignore */ }
      resolvePromise(alive)
    }
    const probe = netConnect(socketPath)
    probe.setTimeout(STALE_PROBE_TIMEOUT_MS)
    probe.once('connect', () => done(true))
    probe.once('timeout', () => done(false))
    probe.once('error', () => done(false))
  })
}

export interface HookSocketServerOptions {
  readonly engine: MemoryEngine
  readonly socketPath?: string
  readonly env?: NodeJS.ProcessEnv
  readonly telemetryFlushIntervalMs?: number
  readonly requestTimeoutMs?: number
  readonly coreVersion?: string
  readonly logger?: HookSocketLogger
  readonly hookHandler?: HookEventHandler
}

export class HookSocketServer {
  readonly socketPath: string
  readonly coreVersion: string
  private readonly engine: MemoryEngine
  private readonly env: NodeJS.ProcessEnv
  private readonly telemetryBuffer: DeferredTelemetryBuffer
  private readonly normalizedEngineDbPath: string
  private readonly requestTimeoutMs: number
  private readonly logger?: HookSocketLogger
  private readonly hookHandler: HookEventHandler
  private server: NetServer | null = null
  private listening = false
  private ownedSocket = false
  private lastStartError: string | null = null
  private totalRequests = 0
  private timedOutRequests = 0
  private lastRequestAt: number | null = null

  constructor(options: HookSocketServerOptions) {
    this.engine = options.engine
    this.env = options.env ?? process.env
    this.socketPath = options.socketPath?.trim() || resolveDaemonHookSocketPath(this.env)
    this.coreVersion = options.coreVersion?.trim() || HOOK_SOCKET_CORE_VERSION
    this.requestTimeoutMs = Math.max(50, options.requestTimeoutMs ?? DEFAULT_HOOK_REQUEST_TIMEOUT_MS)
    this.logger = options.logger
    this.hookHandler = options.hookHandler ?? ((payload, opts) => handleAgyHookEvent(payload, opts))
    this.telemetryBuffer = new DeferredTelemetryBuffer(options.engine, options.telemetryFlushIntervalMs ?? 1_500)
    this.normalizedEngineDbPath =
      options.engine.storage.path === ':memory:'
        ? ':memory:'
        : normalizeCanonicalPath(options.engine.storage.path)
  }

  get isListening(): boolean {
    return this.listening
  }

  get lastError(): string | null {
    return this.lastStartError
  }

  getStatus(): HookSocketServerStatus {
    return {
      socketPath: this.socketPath,
      isListening: this.listening,
      lastError: this.lastStartError,
      coreVersion: this.coreVersion,
      totalRequests: this.totalRequests,
      timedOutRequests: this.timedOutRequests,
      lastRequestAt: this.lastRequestAt,
    }
  }

  flushTelemetry(): void {
    this.telemetryBuffer.flushAll()
  }

  private logWarn(message: string): void {
    if (this.logger?.warn) {
      this.logger.warn(message)
    } else {
      process.stderr.write(`${message}\n`)
    }
  }

  async start(): Promise<string | null> {
    if (this.server && this.listening) return this.socketPath
    this.lastStartError = null

    if (process.platform !== 'win32') {
      const parent = dirname(this.socketPath)
      try {
        ensurePrivateParentDir(parent)
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        this.lastStartError = `Failed to prepare hook socket directory "${parent}": ${msg}`
        this.logWarn(`[magic-memory] ${this.lastStartError} (coreVersion=${this.coreVersion})`)
        return null
      }

      if (existsSync(this.socketPath)) {
        const alive = await isSocketAlive(this.socketPath)
        if (alive) {
          this.lastStartError = `Hook socket path is already owned by another live daemon: ${this.socketPath}`
          this.logWarn(`[magic-memory] ${this.lastStartError} (coreVersion=${this.coreVersion})`)
          return null
        }
        try { unlinkSync(this.socketPath) } catch { /* ignore race */ }
      }
    }

    const server = netCreateServer({ allowHalfOpen: process.platform !== 'win32' }, socket => {
      this.handleConnection(socket)
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(this.socketPath, () => {
          server.off('error', rejectListen)
          resolveListen()
        })
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      const transportKind = process.platform === 'win32' ? 'Windows named pipe' : 'Unix domain socket'
      this.lastStartError = `Failed to bind ${transportKind} "${this.socketPath}": ${msg}`
      this.logWarn(`[magic-memory] ${this.lastStartError} (coreVersion=${this.coreVersion})`)
      try { server.close() } catch { /* ignore */ }
      return null
    }

    if (process.platform !== 'win32') {
      try { chmodSync(this.socketPath, 0o600) } catch { /* non-fatal */ }
    }

    this.server = server
    this.listening = true
    this.ownedSocket = true
    return this.socketPath
  }

  async stop(): Promise<void> {
    this.telemetryBuffer.dispose()
    const srv = this.server
    const shouldUnlink = this.ownedSocket
    this.server = null
    this.listening = false
    this.ownedSocket = false
    if (srv) {
      await new Promise<void>(resolveClose => {
        srv.close(() => resolveClose())
      })
    }
    if (shouldUnlink && process.platform !== 'win32') {
      try {
        if (existsSync(this.socketPath)) unlinkSync(this.socketPath)
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private handleConnection(socket: Socket): void {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let aborted = false
    let dispatched = false
    let responseWritten = false
    let v2ExpectedTotal: number | null = null
    const reqAbort = new AbortController()

    const cancelIfOpen = (reason: string) => {
      if (!responseWritten && !reqAbort.signal.aborted) {
        reqAbort.abort(new Error(reason))
      }
    }

    const dispatchBuffer = (rawBuf: Buffer) => {
      if (dispatched || aborted) return
      dispatched = true
      void this.processRawFrame(rawBuf, reqAbort)
        .then(responseText => {
          responseWritten = true
          if (!socket.destroyed) {
            socket.end(responseText)
          }
        })
        .catch(() => {
          responseWritten = true
          if (!socket.destroyed) {
            socket.end('{}\n')
          }
        })
    }

    socket.setTimeout(Math.max(5_000, this.requestTimeoutMs + 2_000))
    socket.on('timeout', () => {
      aborted = true
      cancelIfOpen('Hook socket read timed out')
      socket.destroy()
    })
    socket.on('error', () => {
      aborted = true
      cancelIfOpen('Hook socket connection error')
    })
    socket.on('close', () => {
      cancelIfOpen('Hook socket client closed connection')
    })
    socket.on('data', (chunk: Buffer) => {
      if (aborted || dispatched) return
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_HOOK_REQUEST_BYTES) {
        aborted = true
        try { socket.end('{}\n') } catch { /* ignore */ }
        socket.destroy()
        return
      }
      chunks.push(chunk)

      // V2 length-framed protocol (`V2\t<bodyBytes>\t<pluginRoot>\t<dbPath>\n<bodyBytes>`)
      // dispatches immediately without waiting for half-close EOF (required for Windows Named Pipes).
      if (v2ExpectedTotal === null && totalBytes >= 4) {
        const probe = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes)
        if (probe[0] === 0x56 && probe[1] === 0x32 && probe[2] === 0x09) {
          const nlIdx = probe.indexOf(0x0a)
          if (nlIdx > 0) {
            const headerBuf = probe.subarray(0, nlIdx)
            const hasInvalidControl = headerBuf.includes(0x00) || headerBuf.includes(0x0d)
            const parts = headerBuf.toString('utf8').split('\t')
            const bodyLen = Number(parts[1] ?? '')
            if (
              !hasInvalidControl
              && parts.length === 4
              && Number.isInteger(bodyLen)
              && bodyLen >= 0
              && nlIdx + 1 + bodyLen <= MAX_HOOK_REQUEST_BYTES
            ) {
              v2ExpectedTotal = nlIdx + 1 + bodyLen
            } else {
              aborted = true
              try { socket.end('{}\n') } catch { /* ignore */ }
              socket.destroy()
              return
            }
          }
        }
      }

      if (v2ExpectedTotal !== null && totalBytes >= v2ExpectedTotal) {
        const rawBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes)
        dispatchBuffer(rawBuf.subarray(0, v2ExpectedTotal))
      }
    })
    socket.on('end', () => {
      if (aborted || dispatched) return
      const rawBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes)
      dispatchBuffer(rawBuf)
    })
  }

  private async processRawFrame(rawBuf: Buffer, reqAbort: AbortController): Promise<string> {
    if (rawBuf.byteLength === 0) return '{}\n'

    let pluginRoot = ''
    let requestedDbPath = ''
    let payloadStr = ''

    const nlIdx = rawBuf.indexOf(0x0a)
    if (nlIdx > 0 && rawBuf[0] === 0x56 && rawBuf[1] === 0x32 && rawBuf[2] === 0x09) {
      // Length-framed protocol: `V2\t<bodyBytes>\t<pluginRoot>\t<requestedDbPath>\n<jsonPayload>`
      const headerBuf = rawBuf.subarray(0, nlIdx)
      if (headerBuf.includes(0x00) || headerBuf.includes(0x0d)) return '{}\n'
      const header = headerBuf.toString('utf8')
      const parts = header.split('\t')
      if (parts.length !== 4) return '{}\n'
      pluginRoot = parts[2]?.trim() ?? ''
      requestedDbPath = parts[3]?.trim() ?? ''
      payloadStr = rawBuf.subarray(nlIdx + 1).toString('utf8').trim()
    } else if (nlIdx > 0 && rawBuf[0] === 0x56 && rawBuf[1] === 0x31 && rawBuf[2] === 0x09) {
      // EOF-framed protocol: `V1\t<pluginRoot>\t<requestedDbPath>\n<jsonPayload>`
      const headerBuf = rawBuf.subarray(0, nlIdx)
      if (headerBuf.includes(0x00) || headerBuf.includes(0x0d)) return '{}\n'
      const header = headerBuf.toString('utf8')
      const parts = header.split('\t')
      if (parts.length !== 3) return '{}\n'
      pluginRoot = parts[1]?.trim() ?? ''
      requestedDbPath = parts[2]?.trim() ?? ''
      payloadStr = rawBuf.subarray(nlIdx + 1).toString('utf8').trim()
    } else {
      // Bare JSON fallback (useful for simple CLI/nc probes)
      payloadStr = rawBuf.toString('utf8').trim()
    }

    if (requestedDbPath.length > 0) {
      const normReq = requestedDbPath === ':memory:' ? ':memory:' : normalizeCanonicalPath(requestedDbPath)
      if (normReq !== this.normalizedEngineDbPath) {
        // Signal DB mismatch with 0-byte EOF so thin client falls back cleanly to standalone Node.
        return ''
      }
    }

    if (!payloadStr) return '{}\n'
    let parsed: unknown
    try {
      parsed = JSON.parse(payloadStr)
    } catch {
      return '{}\n'
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return '{}\n'
    }

    const payload = parsed as AgyHookPayload
    const reqEnv: NodeJS.ProcessEnv = pluginRoot
      ? { ...this.env, PLUGIN_ROOT: pluginRoot }
      : this.env

    this.totalRequests += 1
    this.lastRequestAt = Date.now()

    let timer: ReturnType<typeof setTimeout> | null = null
    let timedOut = false

    const timeoutPromise = new Promise<AgyHookOutput>(resolveTimeout => {
      const onAbort = () => {
        resolveTimeout({})
      }
      if (reqAbort.signal.aborted) {
        resolveTimeout({})
        return
      }
      reqAbort.signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        timedOut = true
        this.timedOutRequests += 1
        reqAbort.signal.removeEventListener('abort', onAbort)
        reqAbort.abort(new Error(`Hook socket request timed out after ${this.requestTimeoutMs}ms`))
        this.logWarn(
          `[magic-memory] hook socket request timed out after ${this.requestTimeoutMs}ms `
          + `(event=${payload.hookEventName ?? 'unknown'}, coreVersion=${this.coreVersion}); returning fail-open {}`,
        )
        resolveTimeout({})
      }, this.requestTimeoutMs)
      timer.unref?.()
    })

    const handlerPromise = Promise.resolve()
      .then(() =>
        this.hookHandler(payload, {
          engine: this.engine,
          env: reqEnv,
          telemetryBuffer: this.telemetryBuffer,
          enableDecisionCache: true,
          signal: reqAbort.signal,
        }),
      )
      .catch(err => {
        if (!timedOut && !reqAbort.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err)
          this.logWarn(
            `[magic-memory] hook socket handler error `
            + `(event=${payload.hookEventName ?? 'unknown'}, coreVersion=${this.coreVersion}): ${msg}`,
          )
        }
        return {} as AgyHookOutput
      })

    try {
      const result = await Promise.race([handlerPromise, timeoutPromise])
      return `${JSON.stringify(result ?? {})}\n`
    } finally {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
  }
}
