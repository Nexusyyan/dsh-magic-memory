/**
 * Online SQLite WAL snapshot manager (`VACUUM INTO` + `PRAGMA integrity_check` + safe restore).
 *
 * - Captures consistent snapshots including committed WAL frames without stopping live writers.
 * - Verifies every snapshot via `PRAGMA integrity_check` before keeping or restoring it.
 * - Restores safely by first taking a `pre_restore` safety backup, swapping the file atomically,
 *   cleaning stale `-wal`/`-shm` sidecars, reopening the live handle, and bumping `meta_generation`.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SnapshotInfo, SnapshotRestoreResult } from '../shared/types.js'
import type { MemoryDatabase } from './database.js'
import { LATEST_SUPPORTED_VERSION, readSchemaVersion } from './migrations.js'

const DEFAULT_MAX_SNAPSHOTS = 20
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+\.db$/

function sanitizeTag(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return cleaned.length > 0 ? cleaned : 'manual'
}

function formatTimestamp(now: number): string {
  const d = new Date(now)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
    + `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
    + `-${pad(d.getUTCMilliseconds(), 3)}`
  )
}

function parseTagFromFilename(filename: string): string {
  // Expected pattern: memory-YYYYMMDD-HHMMSS-mmm-<tag>.db
  const m = /^memory-\d{8}-\d{6}-\d{3}-([A-Za-z0-9_-]+)\.db$/.exec(filename)
  return m?.[1] ?? 'snapshot'
}

function inspectSnapshotFile(filePath: string): { ok: boolean; schemaVersion: number | null; error?: string } {
  const conn = new DatabaseSync(filePath, { readOnly: true })
  try {
    const check = conn.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    if (check?.integrity_check !== 'ok') {
      return {
        ok: false,
        schemaVersion: null,
        error: `integrity_check returned "${check?.integrity_check ?? 'unknown'}"`,
      }
    }
    const version = readSchemaVersion(conn)
    return { ok: true, schemaVersion: version > 0 ? version : null }
  } catch (err: unknown) {
    return {
      ok: false,
      schemaVersion: null,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    try {
      conn.close()
    } catch {
      // Ignore
    }
  }
}

export class SnapshotManager {
  readonly snapshotsDir: string | null

  constructor(
    private readonly storage: MemoryDatabase,
    snapshotsDir?: string,
  ) {
    if (snapshotsDir && snapshotsDir.trim().length > 0) {
      this.snapshotsDir = snapshotsDir.trim()
    } else if (storage.path !== ':memory:') {
      this.snapshotsDir = join(dirname(storage.path), 'snapshots')
    } else {
      this.snapshotsDir = null
    }
  }

  /**
   * Create an online WAL-safe snapshot using `VACUUM INTO` and verify it via `PRAGMA integrity_check`.
   */
  createSnapshot(tag = 'manual', maxKeep: number = DEFAULT_MAX_SNAPSHOTS): SnapshotInfo {
    if (this.storage.path === ':memory:' || !this.snapshotsDir) {
      throw new Error('Snapshots require a file-backed SQLite database')
    }

    mkdirSync(this.snapshotsDir, { recursive: true })
    if (process.platform !== 'win32') {
      try {
        chmodSync(this.snapshotsDir, 0o700)
      } catch {
        // Non-fatal
      }
    }

    const cleanTag = sanitizeTag(tag)
    const now = Date.now()
    let filename = `memory-${formatTimestamp(now)}-${cleanTag}.db`
    let destPath = join(this.snapshotsDir, filename)
    let counter = 1
    while (existsSync(destPath)) {
      filename = `memory-${formatTimestamp(now)}-${cleanTag}-${counter}.db`
      destPath = join(this.snapshotsDir, filename)
      counter += 1
    }

    const escaped = destPath.replace(/'/g, "''")
    this.storage.db.exec(`VACUUM INTO '${escaped}'`)

    const inspected = inspectSnapshotFile(destPath)
    if (!inspected.ok) {
      try {
        rmSync(destPath, { force: true })
      } catch {
        // Ignore cleanup failure
      }
      throw new Error(`Snapshot verification failed: ${inspected.error ?? 'corrupted snapshot'}`)
    }

    if (process.platform !== 'win32') {
      try {
        chmodSync(destPath, 0o600)
      } catch {
        // Non-fatal
      }
    }

    const st = statSync(destPath)
    this.pruneSnapshots(maxKeep)

    return {
      filename,
      path: destPath,
      tag: cleanTag,
      sizeBytes: st.size,
      createdAt: Math.round(st.mtimeMs),
      schemaVersion: inspected.schemaVersion,
    }
  }

  listSnapshots(): SnapshotInfo[] {
    if (!this.snapshotsDir || !existsSync(this.snapshotsDir)) {
      return []
    }
    const entries = readdirSync(this.snapshotsDir, { withFileTypes: true })
    const results: SnapshotInfo[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !SAFE_FILENAME_RE.test(entry.name)) continue
      const fullPath = join(this.snapshotsDir, entry.name)
      try {
        const st = statSync(fullPath)
        const conn = new DatabaseSync(fullPath, { readOnly: true })
        let schemaVersion: number | null = null
        try {
          const v = readSchemaVersion(conn)
          schemaVersion = v > 0 ? v : null
        } catch {
          schemaVersion = null
        } finally {
          conn.close()
        }
        results.push({
          filename: entry.name,
          path: fullPath,
          tag: parseTagFromFilename(entry.name),
          sizeBytes: st.size,
          createdAt: Math.round(st.mtimeMs),
          schemaVersion,
        })
      } catch {
        // Skip unreadable or vanished snapshot file
      }
    }
    results.sort((a, b) => b.createdAt - a.createdAt || b.filename.localeCompare(a.filename))
    return results
  }

  /**
   * Restore the live database from an existing snapshot:
   * 1. Validates target snapshot integrity & schema compatibility.
   * 2. Takes a `pre_restore` safety backup of the current database.
   * 3. Closes the live handle, atomically swaps the DB file, removes stale `-wal`/`-shm` sidecars.
   * 4. Reopens the handle and increments `meta_generation` (`db_generation`) above prior generation.
   */
  restoreSnapshot(filename: string): SnapshotRestoreResult {
    if (this.storage.path === ':memory:' || !this.snapshotsDir) {
      throw new Error('Snapshot restore requires a file-backed SQLite database')
    }
    const safeName = basename(filename.trim())
    if (safeName !== filename.trim() || !SAFE_FILENAME_RE.test(safeName)) {
      throw new Error(`Invalid snapshot filename: "${filename}"`)
    }

    const sourcePath = join(this.snapshotsDir, safeName)
    if (!existsSync(sourcePath)) {
      throw new Error(`Snapshot not found: "${safeName}"`)
    }

    const inspected = inspectSnapshotFile(sourcePath)
    if (!inspected.ok) {
      throw new Error(`Refused to restore corrupted snapshot "${safeName}": ${inspected.error}`)
    }
    if (inspected.schemaVersion !== null && inspected.schemaVersion > LATEST_SUPPORTED_VERSION) {
      throw new Error(
        `Refused to restore snapshot "${safeName}" (schema v${inspected.schemaVersion} > supported v${LATEST_SUPPORTED_VERSION})`,
      )
    }

    const previousGeneration = this.storage.getGeneration()
    const safetyBackup = this.createSnapshot('pre_restore')

    const dbPath = this.storage.path
    const stagedPath = `${dbPath}.restore.${process.pid}.${Date.now()}.tmp`

    this.storage.close()
    try {
      copyFileSync(sourcePath, stagedPath)
      renameSync(stagedPath, dbPath)
      // Remove stale WAL/SHM sidecars from the old database so SQLite does not replay old frames
      rmSync(`${dbPath}-wal`, { force: true })
      rmSync(`${dbPath}-shm`, { force: true })
      this.storage.reopen()
    } catch (err) {
      try {
        rmSync(stagedPath, { force: true })
      } catch {
        // Ignore
      }
      // Best-effort reopen so caller isn't left dead if copy failed before swap
      if (this.storage.isClosed() && existsSync(dbPath)) {
        try {
          this.storage.reopen()
        } catch {
          // Ignore
        }
      }
      throw err
    }

    // Ensure generation is strictly greater than both the restored file's generation AND previous live generation
    const restoredGen = this.storage.getGeneration()
    const targetGen = Math.max(previousGeneration, restoredGen) + 1
    this.storage.transaction(() => {
      this.storage.db
        .prepare(
          `INSERT INTO meta_generation (key, value) VALUES ('db_generation', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(String(targetGen))
    })

    return {
      restoredFrom: safeName,
      safetyBackup,
      generation: targetGen,
    }
  }

  private pruneSnapshots(maxKeep: number): void {
    if (!this.snapshotsDir || maxKeep <= 0) return
    const all = this.listSnapshots()
    if (all.length <= maxKeep) return
    const toRemove = all.slice(maxKeep)
    for (const snap of toRemove) {
      try {
        rmSync(snap.path, { force: true })
      } catch {
        // Best-effort prune
      }
    }
  }
}
