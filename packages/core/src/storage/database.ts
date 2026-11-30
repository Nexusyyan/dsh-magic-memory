/**
 * Cross-platform SQLite connection wrapper over Node.js built-in `node:sqlite`.
 * Works identically on macOS (arm64/x64), Windows (x64), and Linux (x64/arm64)
 * with zero native addon compilation.
 */

import { chmodSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveSharedDbPath } from '../config.js'
import {
  ensureSchema,
  LATEST_SUPPORTED_VERSION,
  readSchemaVersion,
  SchemaFenceError,
} from './migrations.js'

export interface MemoryDatabaseOptions {
  readonly readOnly?: boolean
}

export function resolveDefaultDbPath(): string {
  return resolveSharedDbPath()
}

export class MemoryDatabase {
  readonly path: string
  readonly readOnly: boolean
  private _db: DatabaseSync
  private _schemaVersion: number
  private txDepth = 0
  private closed = false

  constructor(dbPath?: string, options: MemoryDatabaseOptions = {}) {
    const resolvedPath = dbPath && dbPath.trim().length > 0
      ? (dbPath.trim() === ':memory:' ? ':memory:' : resolve(dbPath.trim()))
      : resolveDefaultDbPath()
    this.path = resolvedPath
    this.readOnly = options.readOnly === true && resolvedPath !== ':memory:'

    const { db, schemaVersion } = this.openConnection()
    this._db = db
    this._schemaVersion = schemaVersion
  }

  get db(): DatabaseSync {
    this.assertOpen()
    return this._db
  }

  get schemaVersion(): number {
    return this._schemaVersion
  }

  private openConnection(): { db: DatabaseSync; schemaVersion: number } {
    if (this.path !== ':memory:' && !this.readOnly) {
      const parentDir = dirname(this.path)
      mkdirSync(parentDir, { recursive: true })
      if (process.platform !== 'win32') {
        try {
          chmodSync(parentDir, 0o700)
        } catch {
          // Non-fatal on restricted filesystems
        }
      }
    }

    const db = this.readOnly
      ? new DatabaseSync(this.path, { readOnly: true })
      : new DatabaseSync(this.path)

    try {
      // busy_timeout must precede any schema read so concurrent hosts don't fail immediately
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA foreign_keys = ON')
      if (this.readOnly) {
        const version = readSchemaVersion(db)
        if (version > LATEST_SUPPORTED_VERSION) {
          throw new SchemaFenceError(version, LATEST_SUPPORTED_VERSION)
        }
        return { db, schemaVersion: version }
      }
      if (this.path !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('PRAGMA synchronous = NORMAL')
      }
      const schemaVersion = ensureSchema(db)
      return { db, schemaVersion }
    } catch (err) {
      try {
        db.close()
      } catch {
        // Ignore close error on failed init
      }
      throw err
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
      try {
        this._db.close()
      } catch {
        // Best-effort close before reopen
      }
    }
    this.txDepth = 0
    this.closed = false
    const { db, schemaVersion } = this.openConnection()
    this._db = db
    this._schemaVersion = schemaVersion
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
      return result
    } catch (err) {
      try {
        this._db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure
      }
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

  getGeneration(): number {
    this.assertOpen()
    try {
      const row = this._db
        .prepare("SELECT value FROM meta_generation WHERE key = 'db_generation'")
        .get() as { value?: string } | undefined
      const parsed = Number(row?.value ?? 1)
      return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1
    } catch {
      return 1
    }
  }

  bumpGeneration(): number {
    return this.transaction(() => {
      const next = this.getGeneration() + 1
      this._db
        .prepare(
          `INSERT INTO meta_generation (key, value) VALUES ('db_generation', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(String(next))
      return next
    })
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
    try {
      this._db.close()
    } catch {
      // Idempotent close
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('Magic Memory database handle is already closed')
    }
  }
}

export { LATEST_SUPPORTED_VERSION }
