/**
 * Cross-platform SQLite connection wrapper over Node.js built-in `node:sqlite`.
 * Works identically on macOS (arm64/x64), Windows (x64), and Linux (x64/arm64)
 * with zero native addon compilation.
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { resolveSharedDbPath } from '../config.js'
import {
  ensureSchema,
  LATEST_SUPPORTED_VERSION,
  readSchemaVersion,
  SchemaFenceError,
} from './migrations.js'

const MAX_CACHED_STATEMENTS = 128
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000

export interface MemoryDatabaseOptions {
  readonly readOnly?: boolean
  readonly busyTimeoutMs?: number
}

interface OpenedConnectionMeta {
  readonly db: DatabaseSync
  readonly schemaVersion: number
  readonly fileDev: number | null
  readonly fileIno: number | null
  readonly dbEpoch: string
}

export class MemoryDatabase {
  readonly path: string
  readonly readOnly: boolean
  readonly busyTimeoutMs: number
  private _db: DatabaseSync
  private _schemaVersion: number
  private readonly stmtCache = new Map<string, StatementSync>()
  private txDepth = 0
  private mutationEpoch = 0
  private openedFileDev: number | null = null
  private openedFileIno: number | null = null
  private openedDbEpoch = ''
  private checkingExternal = false
  private closed = false

  constructor(dbPath?: string, options: MemoryDatabaseOptions = {}) {
    const trimmed = dbPath?.trim() ?? ''
    const resolvedPath = trimmed.length > 0
      ? (trimmed === ':memory:' ? ':memory:' : resolve(trimmed))
      : resolveSharedDbPath()
    this.path = resolvedPath
    this.readOnly = options.readOnly === true && resolvedPath !== ':memory:'
    this.busyTimeoutMs = Number.isFinite(options.busyTimeoutMs)
      ? Math.max(0, Math.round(options.busyTimeoutMs!))
      : DEFAULT_BUSY_TIMEOUT_MS

    const opened = this.openConnection()
    this._db = opened.db
    this._schemaVersion = opened.schemaVersion
    this.openedFileDev = opened.fileDev
    this.openedFileIno = opened.fileIno
    this.openedDbEpoch = opened.dbEpoch
  }

  get db(): DatabaseSync {
    this.assertOpen()
    this.ensureFreshConnection()
    return this._db
  }

  get schemaVersion(): number {
    return this._schemaVersion
  }

  private openConnection(): OpenedConnectionMeta {
    if (this.path !== ':memory:' && !this.readOnly) {
      const parentDir = dirname(this.path)
      mkdirSync(parentDir, { recursive: true })
      if (process.platform !== 'win32') {
        try { chmodSync(parentDir, 0o700) } catch { /* non-fatal on restricted filesystems */ }
      }
    }

    const db = this.readOnly
      ? new DatabaseSync(this.path, { readOnly: true })
      : new DatabaseSync(this.path)

    try {
      // busy_timeout must precede any schema read so concurrent hosts do not fail immediately
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA temp_store = MEMORY')
      if (this.path !== ':memory:') {
        db.exec('PRAGMA cache_size = -16384')
      }
      let schemaVersion: number
      if (this.readOnly) {
        schemaVersion = readSchemaVersion(db)
        if (schemaVersion > LATEST_SUPPORTED_VERSION) {
          throw new SchemaFenceError(schemaVersion, LATEST_SUPPORTED_VERSION)
        }
      } else {
        if (this.path !== ':memory:') {
          db.exec('PRAGMA journal_mode = WAL')
          db.exec('PRAGMA synchronous = NORMAL')
        }
        schemaVersion = ensureSchema(db)
      }
      const fileStat = this.readFileIdentity()
      const dbEpoch = this.readDbEpochRaw(db, schemaVersion)
      return {
        db,
        schemaVersion,
        fileDev: fileStat?.dev ?? null,
        fileIno: fileStat?.ino ?? null,
        dbEpoch,
      }
    } catch (err) {
      try { db.close() } catch { /* ignore close error on failed init */ }
      throw err
    }
  }

  private readFileIdentity(): { readonly dev: number; readonly ino: number } | null {
    if (this.path === ':memory:') return null
    try {
      const st = statSync(this.path)
      return { dev: Number(st.dev), ino: Number(st.ino) }
    } catch {
      return null
    }
  }

  private readDbEpochRaw(db: DatabaseSync, schemaVersion: number): string {
    if (schemaVersion < 6) return ''
    try {
      const row = db.prepare("SELECT value FROM db_runtime_meta WHERE key = 'db_epoch'").get() as
        | { value?: string }
        | undefined
      return typeof row?.value === 'string' ? row.value : ''
    } catch {
      return ''
    }
  }

  /**
   * Detect external database file replacement (inode/device change, such as WAL snapshot restore)
   * or external `db_epoch` bump and safely reopen this handle before serving queries.
   */
  ensureFreshConnection(): boolean {
    if (this.closed || this.path === ':memory:' || this.txDepth > 0 || this.checkingExternal) {
      return false
    }
    this.checkingExternal = true
    try {
      if (this.openedFileIno !== null && this.openedFileDev !== null) {
        const currentStat = this.readFileIdentity()
        if (currentStat && (currentStat.ino !== this.openedFileIno || currentStat.dev !== this.openedFileDev)) {
          this.reopen()
          return true
        }
      }
      if (this._schemaVersion >= 6 && this.openedDbEpoch) {
        try {
          const stmt = this.prepareCachedRaw("SELECT value FROM db_runtime_meta WHERE key = 'db_epoch'")
          const row = stmt.get() as { value?: string } | undefined
          const liveEpoch = typeof row?.value === 'string' ? row.value : ''
          if (liveEpoch && liveEpoch !== this.openedDbEpoch) {
            this.reopen()
            return true
          }
        } catch {
          // Non-fatal on transient read error
        }
      }
      return false
    } finally {
      this.checkingExternal = false
    }
  }

  /**
   * Reopen the underlying SQLite connection after an external file replacement
   * (such as WAL snapshot restoration). Resets transaction state cleanly.
   */
  reopen(): void {
    if (this.path === ':memory:') {
      throw new Error('Cannot reopen an in-memory SQLite database')
    }
    if (!this.closed) {
      this.stmtCache.clear()
      try { this._db.close() } catch { /* best-effort close before reopen */ }
    }
    this.txDepth = 0
    this.mutationEpoch += 1
    this.closed = false
    const opened = this.openConnection()
    this._db = opened.db
    this._schemaVersion = opened.schemaVersion
    this.openedFileDev = opened.fileDev
    this.openedFileIno = opened.fileIno
    this.openedDbEpoch = opened.dbEpoch
  }

  private prepareCachedRaw(sql: string): StatementSync {
    const cached = this.stmtCache.get(sql)
    if (cached) return cached
    const stmt = this._db.prepare(sql)
    if (this.stmtCache.size >= MAX_CACHED_STATEMENTS) {
      const oldestKey = this.stmtCache.keys().next().value
      if (oldestKey !== undefined) this.stmtCache.delete(oldestKey)
    }
    this.stmtCache.set(sql, stmt)
    return stmt
  }

  /** Return a cached prepared statement for hot repeated queries on this connection. */
  prepareCached(sql: string): StatementSync {
    this.assertOpen()
    this.ensureFreshConnection()
    return this.prepareCachedRaw(sql)
  }

  getMutationEpoch(): number {
    return this.mutationEpoch
  }

  bumpMutationEpoch(): void {
    this.mutationEpoch += 1
  }

  /** O(1) read of monotonic trigger-maintained `data_revision` counter in `db_runtime_meta`. */
  getDataRevision(): number {
    this.assertOpen()
    this.ensureFreshConnection()
    if (this._schemaVersion < 6) return 0
    try {
      const row = this.prepareCachedRaw("SELECT value FROM db_runtime_meta WHERE key = 'data_revision'").get() as
        | { value?: string }
        | undefined
      const parsed = Number.parseInt(row?.value ?? '0', 10)
      return Number.isFinite(parsed) ? parsed : 0
    } catch {
      return 0
    }
  }

  /** O(1) read of `db_epoch` identifier in `db_runtime_meta`. */
  getDbEpoch(): string {
    this.assertOpen()
    this.ensureFreshConnection()
    if (this._schemaVersion < 6) return ''
    try {
      const row = this.prepareCachedRaw("SELECT value FROM db_runtime_meta WHERE key = 'db_epoch'").get() as
        | { value?: string }
        | undefined
      return typeof row?.value === 'string' ? row.value : ''
    } catch {
      return ''
    }
  }

  /** Persist and return a fresh `db_epoch` UUID (e.g. immediately after WAL snapshot restore). */
  bumpDbEpoch(): string {
    this.assertOpen()
    if (this.readOnly) {
      throw new Error('Cannot bump db_epoch on read-only Magic Memory database')
    }
    const nextEpoch = randomUUID()
    const now = Date.now()
    this.transaction(() => {
      this._db
        .prepare(
          `INSERT INTO db_runtime_meta (key, value, updated_at)
           VALUES ('db_epoch', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(nextEpoch, now)
    })
    this.openedDbEpoch = nextEpoch
    return nextEpoch
  }

  /**
   * Combined `db_epoch:data_revision` stamp for memory/episode/embedding caches.
   * Immune to lease heartbeats, session telemetry, and turn-queue churn while
   * invalidating immediately on any memory/episode/embedding DML or snapshot restore.
   */
  getDataRevisionStamp(): string {
    this.assertOpen()
    this.ensureFreshConnection()
    if (this._schemaVersion < 6) {
      return this.getCacheStamp()
    }
    try {
      const rows = this.prepareCachedRaw(
        "SELECT key, value FROM db_runtime_meta WHERE key IN ('data_revision', 'db_epoch')",
      ).all() as { key?: string; value?: string }[]
      let rev = '0'
      let epoch = this.openedDbEpoch
      for (const r of rows) {
        if (r.key === 'data_revision' && typeof r.value === 'string') rev = r.value
        else if (r.key === 'db_epoch' && typeof r.value === 'string') epoch = r.value
      }
      return `${epoch}:${rev}`
    } catch {
      return this.getCacheStamp()
    }
  }

  getDataVersion(): number {
    this.assertOpen()
    this.ensureFreshConnection()
    if (this.path === ':memory:') return 0
    try {
      const row = this.prepareCachedRaw('PRAGMA data_version').get() as { data_version?: number } | undefined
      return typeof row?.data_version === 'number' ? row.data_version : 0
    } catch {
      return 0
    }
  }

  /** Fast combined cross-process + in-process change stamp for persistent caches. */
  getCacheStamp(): string {
    return `${this.getDataVersion()}:${this.mutationEpoch}:${this.openedDbEpoch}`
  }

  /**
   * Run a synchronous operation inside an immediate SQLite transaction.
   * Supports nested calls transparently via named SAVEPOINTs.
   */
  transaction<T>(fn: () => T): T {
    this.assertOpen()
    if (this.readOnly) {
      throw new Error('Cannot run write transaction on read-only Magic Memory database')
    }
    if (this.txDepth === 0) {
      this.ensureFreshConnection()
    }
    if (this.txDepth > 0) {
      const sp = `dmm_sp_${this.txDepth}`
      this.txDepth += 1
      this._db.exec(`SAVEPOINT ${sp}`)
      try {
        const result = fn()
        this._db.exec(`RELEASE SAVEPOINT ${sp}`)
        return result
      } catch (err) {
        try {
          this._db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
          this._db.exec(`RELEASE SAVEPOINT ${sp}`)
        } catch {
          // Ignore nested rollback failure
        }
        throw err
      } finally {
        this.txDepth -= 1
      }
    }

    this.txDepth = 1
    this._db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this._db.exec('COMMIT')
      this.mutationEpoch += 1
      return result
    } catch (err) {
      try { this._db.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
      throw err
    } finally {
      this.txDepth = 0
    }
  }

  getJournalMode(): string {
    this.assertOpen()
    const row = this._db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
    return row?.journal_mode ?? 'unknown'
  }

  getCurrentSchemaVersion(): number {
    this.assertOpen()
    return readSchemaVersion(this._db)
  }

  getFileSizeBytes(): number {
    if (this.path === ':memory:') return 0
    try {
      return statSync(this.path).size
    } catch {
      return 0
    }
  }

  isClosed(): boolean {
    return this.closed
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.txDepth = 0
    this.stmtCache.clear()
    try { this._db.close() } catch { /* idempotent close */ }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('Magic Memory database handle is already closed')
    }
  }
}

export { LATEST_SUPPORTED_VERSION }
