/**
 * Zero-dependency cross-platform ZIP archive writer and offline `debug-bundle` builder
 * for `@magic-memory/daemon`. Uses Node's built-in `node:zlib` so bundle creation works
 * identically on macOS, Linux, and Windows without external `zip` executables.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  readRecentStructuredLogs,
  redactSensitiveString,
  redactSensitiveValue,
  resolveDecisionEventLogPath,
  resolveEngineLogsDir,
  resolveSharedConfigPath,
  resolveSharedHomeDir,
  type MemoryEngine,
} from '@magic-memory/core'
import { CORE_VERSION, DAEMON_VERSION } from '../server/daemon-server.js'
import { collectRuntimeStatus, runFullDoctor } from './diagnostics.js'

export interface ZipEntryInput {
  readonly name: string
  readonly content: Buffer | string
}

export interface DebugBundleResult {
  readonly outPath: string
  readonly sizeBytes: number
  readonly entries: readonly string[]
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosTimestamp(date: Date): { readonly time: number; readonly date: number } {
  const year = Math.max(1980, date.getUTCFullYear())
  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  const hours = date.getUTCHours()
  const minutes = date.getUTCMinutes()
  const seconds = Math.floor(date.getUTCSeconds() / 2)
  return {
    time: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  }
}

/** Build a valid standard PKZIP archive buffer (DEFLATE method 8) in pure Node.js. */
export function buildZipBuffer(entries: readonly ZipEntryInput[], now: Date = new Date()): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  const ts = dosTimestamp(now)
  let offset = 0

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '').replace(/\\/g, '/')
    const nameBuf = Buffer.from(cleanName, 'utf8')
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8')
    const compressedBuf = deflateRawSync(rawBuf, { level: 6 })
    const checksum = crc32(rawBuf)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8) // compression: DEFLATE
    localHeader.writeUInt16LE(ts.time, 10)
    localHeader.writeUInt16LE(ts.date, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressedBuf.length, 18)
    localHeader.writeUInt32LE(rawBuf.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressedBuf)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed
    centralHeader.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10) // compression: DEFLATE
    centralHeader.writeUInt16LE(ts.time, 12)
    centralHeader.writeUInt16LE(ts.date, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(compressedBuf.length, 20)
    centralHeader.writeUInt32LE(rawBuf.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressedBuf.length
  }

  const centralDirBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDirBuf, eocd])
}

function readRedactedSharedConfig(configPath: string): unknown {
  if (!existsSync(configPath)) return { present: false }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    return { present: true, parsed: redactSensitiveValue(parsed) }
  } catch (err: unknown) {
    return {
      present: true,
      parseError: err instanceof Error ? err.message : String(err),
    }
  }
}

function readTailLinesRedacted(filePath: string, maxLines: number): string | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0)
    const sliced = lines.slice(-maxLines).map(line => {
      try {
        return JSON.stringify(redactSensitiveValue(JSON.parse(line)))
      } catch {
        return redactSensitiveString(line)
      }
    })
    return sliced.length > 0 ? `${sliced.join('\n')}\n` : ''
  } catch {
    return null
  }
}

export async function createDebugBundle(
  engine: MemoryEngine,
  options: {
    readonly outPath: string
    readonly env?: NodeJS.ProcessEnv
    readonly lines?: number
    readonly host?: string
    readonly port?: number
    readonly tokenPath?: string
  },
): Promise<DebugBundleResult> {
  const env = options.env ?? process.env
  const outPath = resolve(options.outPath)
  const profileDir = resolveSharedHomeDir(env)
  const configPath = resolveSharedConfigPath(env)
  const logsDir = resolveEngineLogsDir(engine.storage.path, env) ?? resolve(profileDir, 'logs')
  const lineLimit = Math.max(1, Math.min(1000, Math.floor(options.lines ?? 200)))

  const [doctor, status] = await Promise.all([
    runFullDoctor(engine, { env, repair: false }),
    collectRuntimeStatus(engine, {
      env,
      host: options.host,
      port: options.port,
      tokenPath: options.tokenPath,
    }),
  ])

  const recentLogs = readRecentStructuredLogs({ lines: lineLimit, env, logsDir })
  const decisionTail = readTailLinesRedacted(resolveDecisionEventLogPath(env), Math.min(lineLimit, 100))

  const entries: ZipEntryInput[] = [
    {
      name: 'meta.json',
      content: `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        version: DAEMON_VERSION,
        coreVersion: CORE_VERSION,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        profileDir,
      }, null, 2)}\n`,
    },
    {
      name: 'status.json',
      content: `${JSON.stringify(redactSensitiveValue(status), null, 2)}\n`,
    },
    {
      name: 'doctor.json',
      content: `${JSON.stringify(redactSensitiveValue(doctor), null, 2)}\n`,
    },
    {
      name: 'config-redacted.json',
      content: `${JSON.stringify({
        effectivePublicSettings: redactSensitiveValue(engine.getPublicSettings()),
        sharedConfigFile: readRedactedSharedConfig(configPath),
      }, null, 2)}\n`,
    },
    {
      name: 'logs/recent.jsonl',
      content: recentLogs.lines.map(item => JSON.stringify(redactSensitiveValue(item))).join('\n')
        + (recentLogs.lines.length > 0 ? '\n' : ''),
    },
  ]

  if (decisionTail !== null) {
    entries.push({
      name: 'logs/decision-events-tail.jsonl',
      content: decisionTail,
    })
  }

  const zipBuf = buildZipBuffer(entries)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, zipBuf, { mode: 0o600 })
  const sizeBytes = statSync(outPath).size

  return {
    outPath,
    sizeBytes,
    entries: entries.map(e => e.name),
  }
}
