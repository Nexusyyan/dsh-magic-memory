/**
 * Online SQLite WAL snapshot manager (`VACUUM INTO` + `PRAGMA integrity_check` + safe restore).
 *
 * - Captures consistent WAL snapshots without stopping live writers, verified via `PRAGMA integrity_check`.
 * - `listSnapshots()` is fast & metadata-only (filesystem stats + filename parsing, never opens `.db` files).
 * - Restores safely with mandatory `pre_restore` safety backup, close-handle + atomic swap + `-wal`/`-shm` cleanup + `reopen()`.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SnapshotInfo, SnapshotRestoreResult } from '../shared/types.js'
import type { MemoryDatabase } from './database.js'
import { LeaseManager } from './leases.js'
import { LATEST_SUPPORTED_VERSION, readSchemaVersion } from './migrations.js'

const DEFAULT_MAX_SNAPSHOTS = 20
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+\.db$/
export const MAINTENANCE_RESTORE_LEASE_KEY = 'maintenance:restore'
const MAINTENANCE_RESTORE_LEASE_TTL_MS = 120_000

function sanitizeTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'manual'
}

function formatTimestamp(now: number): string {
  const d = new Date(now)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`
}

function parseTagFromFilename(filename: string): string {
  return /^memory-\d{8}-\d{6}-\d{3}-([A-Za-z0-9_-]+)\.db$/.exec(filename)?.[1] ?? 'snapshot'
}

function inspectSnapshotFile(filePath: string): { ok: boolean; schemaVersion: number | null; error?: string } {
  const conn = new DatabaseSync(filePath, { readOnly: true })
  try {
    const check = conn.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    if (check?.integrity_check !== 'ok') {
      return { ok: false, schemaVersion: null, error: `integrity_check returned "${check?.integrity_check ?? 'unknown'}"` }
    }
    const version = readSchemaVersion(conn)
    return { ok: true, schemaVersion: version > 0 ? version : null }
  } catch (err: unknown) {
    return { ok: false, schemaVersion: null, error: err instanceof Error ? err.message : String(err) }
  } finally {
    try { conn.close() } catch { /* ignore */ }
  }
}

export class SnapshotManager {
  readonly snapshotsDir: string | null
  private readonly leases: LeaseManager

  constructor(private readonly storage: MemoryDatabase, snapshotsDir?: string, leases?: LeaseManager) {
    this.snapshotsDir = snapshotsDir?.trim()
      ? snapshotsDir.trim()
      : storage.path !== ':memory:' ? join(dirname(storage.path), 'snapshots') : null
    this.leases = leases ?? new LeaseManager(storage)
  }

  createSnapshot(tag = 'manual', maxKeep: number = DEFAULT_MAX_SNAPSHOTS): SnapshotInfo {
    if (this.storage.path === ':memory:' || !this.snapshotsDir) {
      throw new Error('Snapshots require a file-backed SQLite database')
    }
    mkdirSync(this.snapshotsDir, { recursive: true })
    if (process.platform !== 'win32') {
      try { chmodSync(this.snapshotsDir, 0o700) } catch { /* non-fatal */ }
    }

    const cleanTag = sanitizeTag(tag)
    const ts = formatTimestamp(Date.now())
    let filename = `memory-${ts}-${cleanTag}.db`
    let destPath = join(this.snapshotsDir, filename)
    for (let counter = 1; existsSync(destPath); counter += 1) {
      filename = `memory-${ts}-${cleanTag}-${counter}.db`
      destPath = join(this.snapshotsDir, filename)
    }

    this.storage.db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
    const inspected = inspectSnapshotFile(destPath)
    if (!inspected.ok) {
      try { rmSync(destPath, { force: true }) } catch { /* ignore */ }
      throw new Error(`Snapshot verification failed: ${inspected.error ?? 'corrupted snapshot'}`)
    }
    if (process.platform !== 'win32') {
      try { chmodSync(destPath, 0o600) } catch { /* non-fatal */ }
    }

    const st = statSync(destPath)
    this.pruneSnapshots(maxKeep)
    return { filename, path: destPath, tag: cleanTag, sizeBytes: st.size, createdAt: Math.round(st.mtimeMs), schemaVersion: inspected.schemaVersion }
  }

  /** Fast metadata-only snapshot listing (never opens historical `.db` files). */
  listSnapshots(): SnapshotInfo[] {
    if (!this.snapshotsDir || !existsSync(this.snapshotsDir)) return []
    const results: SnapshotInfo[] = []
    for (const entry of readdirSync(this.snapshotsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !SAFE_FILENAME_RE.test(entry.name)) continue
      const fullPath = join(this.snapshotsDir, entry.name)
      try {
        const st = statSync(fullPath)
        results.push({
          filename: entry.name,
          path: fullPath,
          tag: parseTagFromFilename(entry.name),
          sizeBytes: st.size,
          createdAt: Math.round(st.mtimeMs),
          schemaVersion: null,
        })
      } catch { /* skip vanished snapshot */ }
    }
    return results.sort((a, b) => b.createdAt - a.createdAt || b.filename.localeCompare(a.filename))
  }

  restoreSnapshot(filename: string): SnapshotRestoreResult {
    if (this.storage.path === ':memory:' || !this.snapshotsDir) {
      throw new Error('Snapshot restore requires a file-backed SQLite database')
    }
    const safeName = basename(filename.trim())
    if (safeName !== filename.trim() || !SAFE_FILENAME_RE.test(safeName)) {
      throw new Error(`Invalid snapshot filename: "${filename}"`)
    }
    const sourcePath = join(this.snapshotsDir, safeName)
    if (!existsSync(sourcePath)) throw new Error(`Snapshot not found: "${safeName}"`)

    const inspected = inspectSnapshotFile(sourcePath)
    if (!inspected.ok) throw new Error(`Refused to restore corrupted snapshot "${safeName}": ${inspected.error}`)
    if (inspected.schemaVersion !== null && inspected.schemaVersion > LATEST_SUPPORTED_VERSION) {
      throw new Error(`Refused to restore snapshot "${safeName}" (schema v${inspected.schemaVersion} > supported v${LATEST_SUPPORTED_VERSION})`)
    }

    const maintenanceLease = this.leases.acquire(MAINTENANCE_RESTORE_LEASE_KEY, MAINTENANCE_RESTORE_LEASE_TTL_MS)
    if (!maintenanceLease) {
      throw new Error(
        `Refused to restore snapshot "${safeName}": exclusive maintenance lease "${MAINTENANCE_RESTORE_LEASE_KEY}" is currently held by another process`,
      )
    }

    const dbPath = this.storage.path
    const stagedPath = `${dbPath}.restore.${process.pid}.${Date.now()}.tmp`

    try {
      const safetyBackup = this.createSnapshot('pre_restore')

      this.storage.close()
      try {
        copyFileSync(sourcePath, stagedPath)
        renameSync(stagedPath, dbPath)
        rmSync(`${dbPath}-wal`, { force: true })
        rmSync(`${dbPath}-shm`, { force: true })
        this.storage.reopen()
      } catch (err) {
        try { rmSync(stagedPath, { force: true }) } catch { /* ignore */ }
        if (this.storage.isClosed() && existsSync(dbPath)) {
          try { this.storage.reopen() } catch { /* ignore */ }
        }
        throw err
      }

      // Clear any snapshot-captured restore lease row and bump db_epoch so external handles reopen safely.
      try {
        this.storage.transaction(() => {
          this.storage.db.prepare('DELETE FROM leases WHERE lease_key = ?').run(MAINTENANCE_RESTORE_LEASE_KEY)
        })
      } catch {
        // Best-effort cleanup
      }
      const dbEpoch = this.storage.bumpDbEpoch()
      return { restoredFrom: safeName, safetyBackup, dbEpoch }
    } finally {
      if (!this.storage.isClosed()) {
        maintenanceLease.release()
      }
    }
  }

  private pruneSnapshots(maxKeep: number): void {
    if (!this.snapshotsDir || maxKeep <= 0) return
    for (const snap of this.listSnapshots().slice(maxKeep)) {
      try { rmSync(snap.path, { force: true }) } catch { /* best-effort prune */ }
    }
  }
}
