/**
 * Daily rolling structured JSONL logging, `MAGIC_MEMORY_LOG` filtering, secret redaction,
 * log tailing, and mutation audit events for `@magic-memory/core`.
 *
 * Strict stdout invariant:
 * - NEVER writes to `process.stdout` (reserved exclusively for CLI `--json` envelopes and MCP frames).
 * - Writes structured JSONL events to `<logsDir>/app.jsonl.YYYY-MM-DD` (retaining 14 days).
 * - Emits human-readable WARN+ messages to `process.stderr` unless suppressed or `MAGIC_MEMORY_LOG=off`.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { resolveSharedLogsDir } from './config.js'

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'
export type LogFilterLevel = LogLevel | 'off'
export type AuditSource = 'cli' | 'mcp' | 'gui' | 'daemon'

export interface StructuredLogEntry {
  readonly ts: string
  readonly level: LogLevel
  readonly component: string
  readonly target: string
  readonly message: string
  readonly code?: string
  readonly hint?: string
  readonly [key: string]: unknown
}

export interface WriteLogOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly logsDir?: string
  readonly emitStderr?: boolean
  readonly stderrWriter?: (text: string) => void
  readonly now?: Date
}

export interface AuditEventInput {
  readonly source: AuditSource
  readonly action: string
  readonly objectId?: string | number | null
  readonly detail?: Record<string, unknown>
  readonly env?: NodeJS.ProcessEnv
  readonly logsDir?: string
}

export interface ReadLogsOptions {
  readonly lines?: number
  readonly level?: LogLevel
  readonly target?: string
  readonly env?: NodeJS.ProcessEnv
  readonly logsDir?: string
}

export interface ReadLogsResult {
  readonly logDir: string
  readonly files: readonly string[]
  readonly count: number
  readonly lines: readonly StructuredLogEntry[]
}

const LOG_LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
}

const LOG_FILE_PREFIX = 'app.jsonl.'
const LOG_FILE_RE = /^app\.jsonl\.(\d{4}-\d{2}-\d{2})$/
const LOG_RETENTION_DAYS = 14
const SAFE_METADATA_KEY_RE = /^(?:hasApiKey|apiKeyEnv|apiKeyPreview|tokenPath|.*BudgetTokens|.*InputTokens|.*OutputTokens|.*MaxTokens)$/i
const SENSITIVE_KEY_RE = /(?:^|[_-])(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|daemon[_-]?token|token|secret|password|passwd|authorization|cookie|private[_-]?key)$|^(?:apiKey|accessToken|authToken|bearerToken|daemonToken|privateKey)$/i
const SENSITIVE_STRING_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
]

let lastPrunedDayKey = ''

export function parseLogFilterLevel(raw: string | undefined): LogFilterLevel {
  const norm = raw?.trim().toLowerCase()
  if (!norm) return 'info'
  if (norm === 'off' || norm === 'none' || norm === 'silent') return 'off'
  if (norm === 'trace' || norm === 'debug' || norm === 'info' || norm === 'warn' || norm === 'error') {
    return norm
  }
  if (norm === 'warning') return 'warn'
  return 'info'
}

export function formatUtcDateStamp(date: Date = new Date()): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function resolveStructuredLogPath(
  date: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
  logsDir?: string,
): string {
  const dir = logsDir?.trim() || resolveSharedLogsDir(env)
  return join(dir, `${LOG_FILE_PREFIX}${formatUtcDateStamp(date)}`)
}

export function redactSensitiveString(raw: string): string {
  let out = raw
  for (const re of SENSITIVE_STRING_PATTERNS) {
    out = out.replace(re, '[REDACTED]')
  }
  return out
}

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]'
  if (typeof value === 'string') return redactSensitiveString(value)
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveValue(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!SAFE_METADATA_KEY_RE.test(k) && SENSITIVE_KEY_RE.test(k)) {
      out[k] = typeof v === 'string' && v.trim().length > 0 ? '[REDACTED]' : ''
    } else {
      out[k] = redactSensitiveValue(v, depth + 1)
    }
  }
  return out
}

function pruneOldLogFiles(logsDir: string, now: Date): void {
  const dayKey = `${logsDir}|${formatUtcDateStamp(now)}`
  if (lastPrunedDayKey === dayKey) return
  lastPrunedDayKey = dayKey

  try {
    const cutoffMs = now.getTime() - LOG_RETENTION_DAYS * 86_400_000
    for (const name of readdirSync(logsDir)) {
      const m = LOG_FILE_RE.exec(name)
      if (!m) continue
      const parsedMs = Date.parse(`${m[1]}T00:00:00.000Z`)
      if (Number.isFinite(parsedMs) && parsedMs < cutoffMs) {
        try { rmSync(join(logsDir, name), { force: true }) } catch { /* non-fatal */ }
      }
    }
  } catch {
    // Non-fatal retention cleanup failure
  }
}

export function writeStructuredLog(
  input: {
    readonly level: LogLevel
    readonly component: string
    readonly target?: string
    readonly message: string
    readonly code?: string
    readonly hint?: string
    readonly data?: Record<string, unknown>
  },
  options: WriteLogOptions = {},
): void {
  const env = options.env ?? process.env
  const filter = parseLogFilterLevel(env['MAGIC_MEMORY_LOG'])
  if (filter === 'off') return
  if (LOG_LEVEL_WEIGHT[input.level] < LOG_LEVEL_WEIGHT[filter]) return

  const now = options.now ?? new Date()
  const logsDir = options.logsDir?.trim() || resolveSharedLogsDir(env)
  const logPath = resolveStructuredLogPath(now, env, logsDir)

  const extra = input.data ? (redactSensitiveValue(input.data) as Record<string, unknown>) : {}
  const record: StructuredLogEntry = {
    ts: now.toISOString(),
    level: input.level,
    component: input.component,
    target: input.target ?? input.component,
    message: redactSensitiveString(input.message),
    ...(input.code ? { code: input.code } : {}),
    ...(input.hint ? { hint: redactSensitiveString(input.hint) } : {}),
    ...extra,
  }

  try {
    mkdirSync(logsDir, { recursive: true })
    if (process.platform !== 'win32') {
      try { chmodSync(logsDir, 0o700) } catch { /* non-fatal */ }
    }
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    pruneOldLogFiles(logsDir, now)
  } catch {
    // Logging must never crash core operations
  }

  const shouldEmitStderr =
    options.emitStderr !== false
    && (input.level === 'warn' || input.level === 'error')
  if (shouldEmitStderr) {
    const writer = options.stderrWriter ?? (s => process.stderr.write(s))
    const codeTag = record.code ? ` [${record.code}]` : ''
    const hintSuffix = record.hint ? ` (hint: ${record.hint})` : ''
    writer(`[magic-memory:${record.component}] ${record.level}${codeTag}: ${record.message}${hintSuffix}\n`)
  }
}

/**
 * Resolve the logs directory associated with a specific database handle so isolated
 * `--db <tmp>/memory.db` runs never write into the user's real `~/.magic-memory/logs/`,
 * and `:memory:` databases skip disk logging unless a profile/home env var is explicit.
 */
export function resolveEngineLogsDir(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const fromProfile = env['MAGIC_MEMORY_PROFILE']?.trim()
  if (fromProfile && fromProfile.length > 0) return join(resolve(fromProfile), 'logs')
  const fromHome = env['MAGIC_MEMORY_HOME']?.trim()
  if (fromHome && fromHome.length > 0) return join(resolve(fromHome), 'logs')
  const trimmed = dbPath.trim()
  if (!trimmed || trimmed === ':memory:') return null
  return join(dirname(resolve(trimmed)), 'logs')
}

export function emitAuditEvent(input: AuditEventInput & { readonly dbPath?: string }): void {
  let logsDir = input.logsDir
  if (!logsDir && input.dbPath !== undefined) {
    const resolved = resolveEngineLogsDir(input.dbPath, input.env)
    if (!resolved) return
    logsDir = resolved
  }
  writeStructuredLog(
    {
      level: 'info',
      component: 'audit',
      target: 'audit',
      message: `${input.source}:${input.action}`,
      data: {
        source: input.source,
        action: input.action,
        ...(input.objectId !== undefined && input.objectId !== null ? { objectId: String(input.objectId) } : {}),
        ...(input.detail ? { detail: input.detail } : {}),
      },
    },
    {
      env: input.env,
      logsDir,
      emitStderr: false,
    },
  )
}

export function readRecentStructuredLogs(options: ReadLogsOptions = {}): ReadLogsResult {
  const env = options.env ?? process.env
  const logDir = options.logsDir?.trim() || resolveSharedLogsDir(env)
  const limit = Math.max(1, Math.min(1000, Math.floor(options.lines ?? 100)))
  const minWeight = options.level ? LOG_LEVEL_WEIGHT[options.level] : 0
  const targetFilter = options.target?.trim()

  if (!existsSync(logDir)) {
    return { logDir, files: [], count: 0, lines: [] }
  }

  let logFiles: string[] = []
  try {
    logFiles = readdirSync(logDir)
      .filter(name => LOG_FILE_RE.test(name))
      .sort()
      .reverse()
  } catch {
    return { logDir, files: [], count: 0, lines: [] }
  }

  const collectedNewestFirst: StructuredLogEntry[] = []
  const usedFiles: string[] = []

  for (const filename of logFiles) {
    if (collectedNewestFirst.length >= limit) break
    const fullPath = join(logDir, filename)
    usedFiles.push(filename)
    let raw: string
    try {
      raw = readFileSync(fullPath, 'utf8')
    } catch {
      continue
    }
    const rawLines = raw.split(/\r?\n/)
    for (let i = rawLines.length - 1; i >= 0 && collectedNewestFirst.length < limit; i--) {
      const line = rawLines[i]?.trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const lvl = parsed['level']
        if (typeof lvl !== 'string' || !(lvl in LOG_LEVEL_WEIGHT)) continue
        if (LOG_LEVEL_WEIGHT[lvl as LogLevel] < minWeight) continue
        if (targetFilter && parsed['target'] !== targetFilter && parsed['component'] !== targetFilter) continue
        collectedNewestFirst.push(parsed as StructuredLogEntry)
      } catch {
        // Skip malformed line without throwing
      }
    }
  }

  const lines = collectedNewestFirst.reverse()
  return {
    logDir,
    files: usedFiles,
    count: lines.length,
    lines,
  }
}

export function readLastStructuredError(
  options: { readonly env?: NodeJS.ProcessEnv; readonly logsDir?: string } = {},
): StructuredLogEntry | null {
  const res = readRecentStructuredLogs({
    lines: 1,
    level: 'error',
    env: options.env,
    logsDir: options.logsDir,
  })
  return res.lines[res.lines.length - 1] ?? null
}
