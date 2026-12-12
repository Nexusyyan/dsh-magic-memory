#!/usr/bin/env node
/**
 * One-off legacy migration script: safely migrates `~/.dsh/magic-memory/memory.db`
 * to `~/.magic-memory/memory.db` (Schema v4) with timestamped backups and `--dry-run`.
 *
 * Usage:
 *   node scripts/migrate-dsh-db.mjs [--dry-run] [--source <path>] [--target <path>]
 *     [--config-path <path>] [--backups-dir <dir>]
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  LATEST_SUPPORTED_VERSION,
  MemoryDatabase,
  readSchemaVersion,
  readSharedConfigFile,
  resolveSharedConfigPath,
  resolveSharedHomeDir,
  writeSharedConfigFile,
} from '../packages/core/dist/index.js'

function formatBackupTimestamp(now = Date.now()) {
  const d = new Date(now)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

function inspectSqliteSummary(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const schemaVersion = readSchemaVersion(db)
    const countTable = table => {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()
        return Number(row?.cnt ?? 0)
      } catch {
        return 0
      }
    }
    return {
      schemaVersion: schemaVersion > 0 ? schemaVersion : null,
      rowCounts: {
        projects: countTable('projects'),
        memories: countTable('memories'),
        episodes: countTable('session_episodes'),
        highlights: countTable('session_highlights'),
      },
    }
  } finally {
    db.close()
  }
}

export function migrateDshDatabase(options = {}) {
  const dryRun = options.dryRun === true
  const sourcePath = resolve(options.sourcePath?.trim() || join(homedir(), '.dsh', 'magic-memory', 'memory.db'))
  const sharedHome = resolveSharedHomeDir()
  const targetPath = resolve(options.targetPath?.trim() || join(sharedHome, 'memory.db'))
  const configPath = resolve(options.configPath?.trim() || resolveSharedConfigPath())
  const backupsDir = resolve(options.backupsDir?.trim() || join(dirname(targetPath), 'backups'))

  const sourceExists = existsSync(sourcePath)
  const targetAlreadyExists = existsSync(targetPath)
  const actions = []

  if (!sourceExists) {
    actions.push(`Source database not found at ${sourcePath}; nothing to migrate.`)
    return {
      dryRun, sourcePath, sourceExists: false, sourceSchemaVersion: null,
      targetPath, targetAlreadyExists, configPath, backupPath: null,
      upgradedSchemaVersion: null, rowCounts: null, actions,
    }
  }

  const summary = inspectSqliteSummary(sourcePath)
  const ts = formatBackupTimestamp()
  const backupPath = join(backupsDir, `dsh-memory-backup-${ts}.db`)

  actions.push(`Backup source database ${sourcePath} -> ${backupPath}`)
  if (targetAlreadyExists) actions.push(`Existing target ${targetPath} will also be backed up before replacement`)
  actions.push(`Copy consolidated SQLite database ${sourcePath} -> ${targetPath}`)
  actions.push(`Upgrade schema v${summary.schemaVersion ?? '?'} -> v${LATEST_SUPPORTED_VERSION}`)
  actions.push(`Write shared runtime config ${configPath} with dbPath=${targetPath}`)

  if (dryRun) {
    return {
      dryRun: true, sourcePath, sourceExists: true, sourceSchemaVersion: summary.schemaVersion,
      targetPath, targetAlreadyExists, configPath, backupPath,
      upgradedSchemaVersion: LATEST_SUPPORTED_VERSION, rowCounts: summary.rowCounts, actions,
    }
  }

  mkdirSync(backupsDir, { recursive: true })
  mkdirSync(dirname(targetPath), { recursive: true })

  copyFileSync(sourcePath, backupPath)
  if (existsSync(`${sourcePath}-wal`)) copyFileSync(`${sourcePath}-wal`, `${backupPath}-wal`)
  if (existsSync(`${sourcePath}-shm`)) copyFileSync(`${sourcePath}-shm`, `${backupPath}-shm`)

  if (targetAlreadyExists && targetPath !== sourcePath) {
    copyFileSync(targetPath, join(backupsDir, `target-pre-migrate-${ts}.db`))
  }

  const stagedTarget = `${targetPath}.migrate.${process.pid}.${Date.now()}.tmp`
  try {
    const srcDb = new DatabaseSync(sourcePath)
    try {
      srcDb.exec('PRAGMA busy_timeout = 5000')
      srcDb.exec(`VACUUM INTO '${stagedTarget.replace(/'/g, "''")}'`)
    } finally {
      srcDb.close()
    }
  } catch {
    copyFileSync(sourcePath, stagedTarget)
  }

  if (existsSync(targetPath)) {
    rmSync(`${targetPath}-wal`, { force: true })
    rmSync(`${targetPath}-shm`, { force: true })
  }
  copyFileSync(stagedTarget, targetPath)
  rmSync(stagedTarget, { force: true })
  if (process.platform !== 'win32') {
    try { chmodSync(targetPath, 0o600) } catch { /* non-fatal */ }
  }

  const migratedDb = new MemoryDatabase(targetPath)
  let upgradedSchemaVersion
  try {
    const check = migratedDb.db.prepare('PRAGMA integrity_check').get()
    if (check?.integrity_check !== 'ok') {
      throw new Error(`Migrated database failed integrity_check: ${check?.integrity_check ?? 'unknown'}`)
    }
    upgradedSchemaVersion = migratedDb.getCurrentSchemaVersion()
  } finally {
    migratedDb.close()
  }

  const existingCfg = readSharedConfigFile(configPath)
  writeSharedConfigFile({ ...existingCfg, dbPath: targetPath }, configPath)

  return {
    dryRun: false, sourcePath, sourceExists: true, sourceSchemaVersion: summary.schemaVersion,
    targetPath, targetAlreadyExists, configPath, backupPath,
    upgradedSchemaVersion, rowCounts: summary.rowCounts, actions,
  }
}

function isDirectExecution() {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(argv1))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
      source: { type: 'string' },
      target: { type: 'string' },
      'config-path': { type: 'string' },
      'backups-dir': { type: 'string' },
    },
    allowPositionals: true,
    strict: false,
  })
  const res = migrateDshDatabase({
    dryRun: Boolean(values['dry-run']),
    sourcePath: typeof values.source === 'string' ? values.source : undefined,
    targetPath: typeof values.target === 'string' ? values.target : undefined,
    configPath: typeof values['config-path'] === 'string' ? values['config-path'] : undefined,
    backupsDir: typeof values['backups-dir'] === 'string' ? values['backups-dir'] : undefined,
  })
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
}
