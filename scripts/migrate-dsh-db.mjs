#!/usr/bin/env node
/**
 * Safe database migration script: migrates legacy `~/.dsh/magic-memory/memory.db`
 * into shared `~/.magic-memory/memory.db` with live-daemon guard, strict `VACUUM INTO`
 * consolidation, safety backup snapshots, and transactional SQLite `ATTACH DATABASE`
 * merging whenever the target database already exists.
 *
 * Usage:
 *   node scripts/migrate-dsh-db.mjs [--dry-run] [--source <path>] [--target <path>]
 *     [--config-path <path>] [--backups-dir <dir>] [--daemon-state <path>]
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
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

function escapeSqlLiteral(value) {
  return String(value).replace(/'/g, "''")
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM')
  }
}

function readDaemonState(statePath) {
  if (!existsSync(statePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : 0
    if (pid <= 0) return null
    return {
      pid,
      host: typeof parsed.host === 'string' ? parsed.host : '',
      port: typeof parsed.port === 'number' ? parsed.port : 0,
      dbPath: typeof parsed.dbPath === 'string' ? parsed.dbPath.trim() : '',
      statePath,
    }
  } catch {
    return null
  }
}

function normalizePathCompare(filePath) {
  if (!filePath) return ''
  const abs = resolve(filePath)
  try {
    return process.platform === 'win32' ? realpathSync(abs).toLowerCase() : realpathSync(abs)
  } catch {
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
}

/**
 * Check whether a live Magic Memory daemon is currently serving `targetPath`.
 * Checks `<dirname(targetPath)>/daemon.json` (or explicit `daemonStatePath`) and,
 * if different, `<sharedHome>/daemon.json` when its `dbPath` points to `targetPath`.
 */
export function detectRunningDaemon(targetPath, options = {}) {
  const normTarget = normalizePathCompare(targetPath)
  const explicitState = options.daemonStatePath?.trim()
  if (explicitState) {
    const state = readDaemonState(resolve(explicitState))
    return state && isPidAlive(state.pid) ? state : null
  }

  const targetDirStatePath = join(dirname(resolve(targetPath)), 'daemon.json')
  const localState = readDaemonState(targetDirStatePath)
  if (localState && isPidAlive(localState.pid)) {
    if (!localState.dbPath || normalizePathCompare(localState.dbPath) === normTarget) {
      return localState
    }
  }

  const sharedStatePath = join(resolveSharedHomeDir(), 'daemon.json')
  if (normalizePathCompare(sharedStatePath) !== normalizePathCompare(targetDirStatePath)) {
    const sharedState = readDaemonState(sharedStatePath)
    if (sharedState && isPidAlive(sharedState.pid) && sharedState.dbPath) {
      if (normalizePathCompare(sharedState.dbPath) === normTarget) {
        return sharedState
      }
    }
  }

  return null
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

/**
 * Consolidate a SQLite database (including active WAL frames) into `destPath` via `VACUUM INTO`.
 * Never falls back to raw `copyFileSync`, which would silently drop uncommitted WAL frames.
 */
function vacuumDatabaseInto(srcPath, destPath) {
  mkdirSync(dirname(destPath), { recursive: true })
  if (existsSync(destPath)) rmSync(destPath, { force: true })
  let db = null
  try {
    db = new DatabaseSync(srcPath)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`VACUUM INTO '${escapeSqlLiteral(destPath)}'`)
  } catch (err) {
    try { if (existsSync(destPath)) rmSync(destPath, { force: true }) } catch { /* ignore */ }
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`VACUUM INTO failed (${srcPath} -> ${destPath}): ${msg}`)
  } finally {
    if (db) {
      try { db.close() } catch { /* ignore */ }
    }
  }
}

function tableExistsInSchema(db, schema, table) {
  const row = db
    .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table)
  return Boolean(row?.name)
}

function getCommonColumns(db, table, exclude = []) {
  const excludeSet = new Set(exclude)
  const mainCols = new Set(db.prepare(`PRAGMA main.table_info(${table})`).all().map(r => r.name))
  const srcCols = db.prepare(`PRAGMA src.table_info(${table})`).all().map(r => r.name)
  return srcCols.filter(name => mainCols.has(name) && !excludeSet.has(name))
}

function remapSourceIdsJson(rawJson, idMap) {
  if (typeof rawJson !== 'string' || rawJson.length === 0) return '[]'
  try {
    const parsed = JSON.parse(rawJson)
    if (!Array.isArray(parsed)) return rawJson
    const remapped = parsed.map(item => (typeof item === 'number' && idMap.has(item) ? idMap.get(item) : item))
    return JSON.stringify(remapped)
  } catch {
    return rawJson
  }
}

/**
 * Transactionally merge a normalized staging source DB into an existing target DB
 * using SQLite `ATTACH DATABASE`, preserving both sides and deduplicating by hash/key.
 */
function mergeStagedSourceIntoTarget(targetDb, stagedSourcePath) {
  const stats = {
    projectsInserted: 0,
    memoriesInserted: 0,
    memoriesDeduplicated: 0,
    revisionsInserted: 0,
    episodesInserted: 0,
    episodesDeduplicated: 0,
    highlightsInserted: 0,
    highlightsDeduplicated: 0,
    embeddingsInserted: 0,
    turnQueueInserted: 0,
    tombstonesInserted: 0,
  }

  targetDb.exec(`ATTACH DATABASE '${escapeSqlLiteral(stagedSourcePath)}' AS src`)
  try {
    targetDb.exec('BEGIN IMMEDIATE')
    try {
      // 1. Projects
      if (tableExistsInSchema(targetDb, 'main', 'projects') && tableExistsInSchema(targetDb, 'src', 'projects')) {
        const projCols = getCommonColumns(targetDb, 'projects')
        const colList = projCols.join(', ')
        const res = targetDb.prepare(`INSERT OR IGNORE INTO main.projects (${colList}) SELECT ${colList} FROM src.projects`).run()
        stats.projectsInserted = Number(res.changes ?? 0)
        targetDb.exec(`
          UPDATE main.projects
          SET last_active_at = MAX(
            last_active_at,
            COALESCE((SELECT s.last_active_at FROM src.projects s WHERE s.project_id = main.projects.project_id), last_active_at)
          )
        `)
      }

      // 2. Memories (deduplicated by project_id + category + content_hash, remapping autoincrement IDs & FTS5)
      const memoryIdMap = new Map()
      const insertedMemorySrcIds = new Set()
      const pendingLinkRemaps = []

      if (tableExistsInSchema(targetDb, 'main', 'memories') && tableExistsInSchema(targetDb, 'src', 'memories')) {
        const memCols = getCommonColumns(targetDb, 'memories', ['id'])
        const placeholders = memCols.map(() => '?').join(', ')
        const findDupStmt = targetDb.prepare(
          'SELECT id FROM main.memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = ? LIMIT 1',
        )
        const insertMemStmt = targetDb.prepare(
          `INSERT INTO main.memories (${memCols.join(', ')}) VALUES (${placeholders})`,
        )
        const insertFtsStmt = targetDb.prepare(
          'INSERT INTO main.memory_fts (rowid, search_tokens, category, project_id) VALUES (?, ?, ?, ?)',
        )
        const hasConflictCol = memCols.includes('conflict_with_id')
        const hasSupersededCol = memCols.includes('superseded_by_id')

        const srcMemories = targetDb.prepare('SELECT * FROM src.memories ORDER BY id ASC').all()
        for (const row of srcMemories) {
          const existing = findDupStmt.get(row.project_id, row.category, row.content_hash, row.status)
          if (existing?.id != null) {
            memoryIdMap.set(row.id, Number(existing.id))
            stats.memoriesDeduplicated += 1
            continue
          }

          const values = memCols.map(col => {
            if (col === 'superseded_by_id' || col === 'conflict_with_id') return null
            return row[col]
          })
          const ins = insertMemStmt.run(...values)
          const newId = Number(ins.lastInsertRowid)
          if (row.status === 'active') {
            insertFtsStmt.run(newId, row.search_tokens ?? '', row.category, row.project_id)
          }
          memoryIdMap.set(row.id, newId)
          insertedMemorySrcIds.add(row.id)
          stats.memoriesInserted += 1

          if ((hasSupersededCol && row.superseded_by_id != null) || (hasConflictCol && row.conflict_with_id != null)) {
            pendingLinkRemaps.push({
              newId,
              supersededBy: row.superseded_by_id ?? null,
              conflictWith: row.conflict_with_id ?? null,
            })
          }
        }

        if (pendingLinkRemaps.length > 0) {
          const updateLinksStmt = hasConflictCol && hasSupersededCol
            ? targetDb.prepare('UPDATE main.memories SET superseded_by_id = ?, conflict_with_id = ? WHERE id = ?')
            : hasSupersededCol
              ? targetDb.prepare('UPDATE main.memories SET superseded_by_id = ? WHERE id = ?')
              : null
          if (updateLinksStmt) {
            for (const remap of pendingLinkRemaps) {
              const nextSup = remap.supersededBy != null ? (memoryIdMap.get(remap.supersededBy) ?? null) : null
              const nextConf = remap.conflictWith != null ? (memoryIdMap.get(remap.conflictWith) ?? null) : null
              if (hasConflictCol && hasSupersededCol) {
                updateLinksStmt.run(nextSup, nextConf, remap.newId)
              } else {
                updateLinksStmt.run(nextSup, remap.newId)
              }
            }
          }
        }
      }

      // 3. Memory revisions (only for newly inserted memories)
      if (tableExistsInSchema(targetDb, 'main', 'memory_revisions') && tableExistsInSchema(targetDb, 'src', 'memory_revisions')) {
        const revCols = getCommonColumns(targetDb, 'memory_revisions', ['id'])
        const placeholders = revCols.map(() => '?').join(', ')
        const insertRevStmt = targetDb.prepare(
          `INSERT INTO main.memory_revisions (${revCols.join(', ')}) VALUES (${placeholders})`,
        )
        const srcRevs = targetDb.prepare('SELECT * FROM src.memory_revisions ORDER BY id ASC').all()
        for (const row of srcRevs) {
          if (!insertedMemorySrcIds.has(row.memory_id)) continue
          const mappedMemId = memoryIdMap.get(row.memory_id)
          if (mappedMemId === undefined) continue
          const values = revCols.map(col => {
            if (col === 'memory_id') return mappedMemId
            if (col === 'source_ids_json') return remapSourceIdsJson(row[col], memoryIdMap)
            return row[col]
          })
          insertRevStmt.run(...values)
          stats.revisionsInserted += 1
        }
      }

      // 4. Session episodes + episode_fts
      const episodeIdMap = new Map()
      const insertedEpisodeSrcIds = new Set()
      if (tableExistsInSchema(targetDb, 'main', 'session_episodes') && tableExistsInSchema(targetDb, 'src', 'session_episodes')) {
        const epCols = getCommonColumns(targetDb, 'session_episodes', ['id'])
        const placeholders = epCols.map(() => '?').join(', ')
        const findEpStmt = targetDb.prepare(
          'SELECT id FROM main.session_episodes WHERE session_id = ? AND project_id = ? AND start_seq = ? AND end_seq = ? AND title = ? LIMIT 1',
        )
        const insertEpStmt = targetDb.prepare(
          `INSERT INTO main.session_episodes (${epCols.join(', ')}) VALUES (${placeholders})`,
        )
        const insertEpFtsStmt = targetDb.prepare(
          'INSERT INTO main.episode_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)',
        )
        const srcEps = targetDb.prepare('SELECT * FROM src.session_episodes ORDER BY id ASC').all()
        for (const row of srcEps) {
          const existing = findEpStmt.get(row.session_id, row.project_id, row.start_seq, row.end_seq, row.title)
          if (existing?.id != null) {
            episodeIdMap.set(row.id, Number(existing.id))
            stats.episodesDeduplicated += 1
            continue
          }
          const ins = insertEpStmt.run(...epCols.map(col => row[col]))
          const newId = Number(ins.lastInsertRowid)
          insertEpFtsStmt.run(newId, row.search_tokens ?? '', row.project_id)
          episodeIdMap.set(row.id, newId)
          insertedEpisodeSrcIds.add(row.id)
          stats.episodesInserted += 1
        }
      }

      // 5. Session highlights + session_highlights_fts (dedup by UNIQUE(session_id, seq))
      if (tableExistsInSchema(targetDb, 'main', 'session_highlights') && tableExistsInSchema(targetDb, 'src', 'session_highlights')) {
        const hlCols = getCommonColumns(targetDb, 'session_highlights', ['id'])
        const placeholders = hlCols.map(() => '?').join(', ')
        const findHlStmt = targetDb.prepare(
          'SELECT id FROM main.session_highlights WHERE session_id = ? AND seq = ? LIMIT 1',
        )
        const insertHlStmt = targetDb.prepare(
          `INSERT INTO main.session_highlights (${hlCols.join(', ')}) VALUES (${placeholders})`,
        )
        const insertHlFtsStmt = targetDb.prepare(
          'INSERT INTO main.session_highlights_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)',
        )
        const srcHls = targetDb.prepare('SELECT * FROM src.session_highlights ORDER BY id ASC').all()
        for (const row of srcHls) {
          const existing = findHlStmt.get(row.session_id, row.seq)
          if (existing?.id != null) {
            stats.highlightsDeduplicated += 1
            continue
          }
          const ins = insertHlStmt.run(...hlCols.map(col => row[col]))
          const newId = Number(ins.lastInsertRowid)
          insertHlFtsStmt.run(newId, row.search_tokens ?? '', row.project_id)
          stats.highlightsInserted += 1
        }
      }

      // 6. Embeddings & vector jobs (only for newly inserted targets, with remapped target_id)
      if (tableExistsInSchema(targetDb, 'main', 'memory_embeddings') && tableExistsInSchema(targetDb, 'src', 'memory_embeddings')) {
        const embCols = getCommonColumns(targetDb, 'memory_embeddings')
        const placeholders = embCols.map(() => '?').join(', ')
        const insertEmbStmt = targetDb.prepare(
          `INSERT OR IGNORE INTO main.memory_embeddings (${embCols.join(', ')}) VALUES (${placeholders})`,
        )
        for (const row of targetDb.prepare('SELECT * FROM src.memory_embeddings').all()) {
          const mappedTarget = row.target_kind === 'memory'
            ? (insertedMemorySrcIds.has(row.target_id) ? memoryIdMap.get(row.target_id) : undefined)
            : row.target_kind === 'episode'
              ? (insertedEpisodeSrcIds.has(row.target_id) ? episodeIdMap.get(row.target_id) : undefined)
              : undefined
          if (mappedTarget === undefined) continue
          const res = insertEmbStmt.run(...embCols.map(col => (col === 'target_id' ? mappedTarget : row[col])))
          stats.embeddingsInserted += Number(res.changes ?? 0)
        }
      }

      if (tableExistsInSchema(targetDb, 'main', 'vector_index_jobs') && tableExistsInSchema(targetDb, 'src', 'vector_index_jobs')) {
        const jobCols = getCommonColumns(targetDb, 'vector_index_jobs')
        const placeholders = jobCols.map(() => '?').join(', ')
        const insertJobStmt = targetDb.prepare(
          `INSERT OR IGNORE INTO main.vector_index_jobs (${jobCols.join(', ')}) VALUES (${placeholders})`,
        )
        for (const row of targetDb.prepare('SELECT * FROM src.vector_index_jobs').all()) {
          const mappedTarget = row.target_kind === 'memory'
            ? (insertedMemorySrcIds.has(row.target_id) ? memoryIdMap.get(row.target_id) : undefined)
            : row.target_kind === 'episode'
              ? (insertedEpisodeSrcIds.has(row.target_id) ? episodeIdMap.get(row.target_id) : undefined)
              : undefined
          if (mappedTarget === undefined) continue
          insertJobStmt.run(...jobCols.map(col => (col === 'target_id' ? mappedTarget : row[col])))
        }
      }

      // 7. Session state, turn_queue (dedup by UNIQUE content_hash), Dreamer schedules/runs, tombstones, settings
      if (tableExistsInSchema(targetDb, 'main', 'session_memory_state') && tableExistsInSchema(targetDb, 'src', 'session_memory_state')) {
        const cols = getCommonColumns(targetDb, 'session_memory_state').join(', ')
        targetDb.exec(`INSERT OR IGNORE INTO main.session_memory_state (${cols}) SELECT ${cols} FROM src.session_memory_state`)
      }

      if (tableExistsInSchema(targetDb, 'main', 'turn_queue') && tableExistsInSchema(targetDb, 'src', 'turn_queue')) {
        const cols = getCommonColumns(targetDb, 'turn_queue', ['id']).join(', ')
        const res = targetDb.prepare(`INSERT OR IGNORE INTO main.turn_queue (${cols}) SELECT ${cols} FROM src.turn_queue`).run()
        stats.turnQueueInserted = Number(res.changes ?? 0)
      }

      if (tableExistsInSchema(targetDb, 'main', 'dream_task_schedule') && tableExistsInSchema(targetDb, 'src', 'dream_task_schedule')) {
        const cols = getCommonColumns(targetDb, 'dream_task_schedule').join(', ')
        targetDb.exec(`INSERT OR IGNORE INTO main.dream_task_schedule (${cols}) SELECT ${cols} FROM src.dream_task_schedule`)
      }

      if (tableExistsInSchema(targetDb, 'main', 'dream_runs') && tableExistsInSchema(targetDb, 'src', 'dream_runs')) {
        const runCols = getCommonColumns(targetDb, 'dream_runs', ['id'])
        const colList = runCols.join(', ')
        const srcPrefixed = runCols.map(c => `s.${c}`).join(', ')
        targetDb.exec(`
          INSERT INTO main.dream_runs (${colList})
          SELECT ${srcPrefixed} FROM src.dream_runs s
          WHERE NOT EXISTS (
            SELECT 1 FROM main.dream_runs m
            WHERE m.project_id = s.project_id
              AND m.task_name = s.task_name
              AND m.started_at = s.started_at
              AND m.finished_at = s.finished_at
          )
        `)
      }

      if (tableExistsInSchema(targetDb, 'main', 'memory_tombstones') && tableExistsInSchema(targetDb, 'src', 'memory_tombstones')) {
        const cols = getCommonColumns(targetDb, 'memory_tombstones', ['id']).join(', ')
        const res = targetDb.prepare(
          `INSERT OR IGNORE INTO main.memory_tombstones (${cols}) SELECT ${cols} FROM src.memory_tombstones`,
        ).run()
        stats.tombstonesInserted = Number(res.changes ?? 0)
      }

      if (tableExistsInSchema(targetDb, 'main', 'plugin_settings') && tableExistsInSchema(targetDb, 'src', 'plugin_settings')) {
        const cols = getCommonColumns(targetDb, 'plugin_settings').join(', ')
        targetDb.exec(`INSERT OR IGNORE INTO main.plugin_settings (${cols}) SELECT ${cols} FROM src.plugin_settings`)
      }

      targetDb.exec('COMMIT')
    } catch (txErr) {
      try { targetDb.exec('ROLLBACK') } catch { /* ignore rollback error */ }
      throw txErr
    }
  } finally {
    try { targetDb.exec('DETACH DATABASE src') } catch { /* ignore detach error */ }
  }

  return stats
}

function cleanupSqliteArtifacts(basePath) {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${basePath}${suffix}`
    try { if (existsSync(p)) rmSync(p, { force: true }) } catch { /* ignore */ }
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

  const liveDaemon = detectRunningDaemon(targetPath, { daemonStatePath: options.daemonStatePath })
  if (liveDaemon) {
    const warning =
      `Live Magic Memory daemon detected (pid=${liveDaemon.pid}, state=${liveDaemon.statePath}). `
      + 'Stop the daemon first (e.g. "magic-memory daemon stop" or launchctl bootout) before running migration.'
    if (!dryRun) {
      throw new Error(`Refused hot database migration: ${warning}`)
    }
    actions.push(`BLOCKED (dry-run): ${warning}`)
  }

  if (!sourceExists) {
    actions.push(`Source database not found at ${sourcePath}; nothing to migrate.`)
    return {
      dryRun, sourcePath, sourceExists: false, sourceSchemaVersion: null,
      targetPath, targetAlreadyExists, configPath, backupPath: null, targetBackupPath: null,
      mergedIntoExistingTarget: false, mergeStats: null,
      liveDaemonPid: liveDaemon?.pid ?? null,
      upgradedSchemaVersion: null, rowCounts: null, actions,
    }
  }

  const summary = inspectSqliteSummary(sourcePath)
  const ts = formatBackupTimestamp()
  const backupPath = join(backupsDir, `dsh-memory-backup-${ts}.db`)
  const targetBackupPath = targetAlreadyExists && normalizePathCompare(targetPath) !== normalizePathCompare(sourcePath)
    ? join(backupsDir, `target-pre-migrate-${ts}.db`)
    : null

  actions.push(`Snapshot source database via VACUUM INTO: ${sourcePath} -> ${backupPath}`)
  if (targetBackupPath) {
    actions.push(`Snapshot existing target database via VACUUM INTO: ${targetPath} -> ${targetBackupPath}`)
    actions.push(`Safely merge source into existing target ${targetPath} via SQLite ATTACH DATABASE transaction (hash-deduplicated)`)
  } else {
    actions.push(`Consolidate source database via VACUUM INTO -> ${targetPath}`)
  }
  actions.push(`Upgrade schema v${summary.schemaVersion ?? '?'} -> v${LATEST_SUPPORTED_VERSION}`)
  actions.push(`Write shared runtime config ${configPath} with dbPath=${targetPath}`)

  if (dryRun) {
    return {
      dryRun: true, sourcePath, sourceExists: true, sourceSchemaVersion: summary.schemaVersion,
      targetPath, targetAlreadyExists, configPath, backupPath, targetBackupPath,
      mergedIntoExistingTarget: Boolean(targetBackupPath), mergeStats: null,
      liveDaemonPid: liveDaemon?.pid ?? null,
      upgradedSchemaVersion: LATEST_SUPPORTED_VERSION, rowCounts: summary.rowCounts, actions,
    }
  }

  mkdirSync(backupsDir, { recursive: true })
  mkdirSync(dirname(targetPath), { recursive: true })

  // 1. Create consistent WAL-consolidated backup of source (abort on any VACUUM INTO error)
  vacuumDatabaseInto(sourcePath, backupPath)

  // 2. If source and target are the same file, only ensure schema upgrade + integrity
  const sameFile = normalizePathCompare(sourcePath) === normalizePathCompare(targetPath)
  let mergedIntoExistingTarget = false
  let mergeStats = null
  let upgradedSchemaVersion = LATEST_SUPPORTED_VERSION

  if (sameFile) {
    const db = new MemoryDatabase(targetPath)
    try {
      const check = db.db.prepare('PRAGMA integrity_check').get()
      if (check?.integrity_check !== 'ok') {
        throw new Error(`Target database failed integrity_check: ${check?.integrity_check ?? 'unknown'}`)
      }
      upgradedSchemaVersion = db.getCurrentSchemaVersion()
    } finally {
      db.close()
    }
  } else if (targetAlreadyExists) {
    // 3a. Target exists -> backup target, stage & upgrade source copy, then ATTACH transactional merge!
    vacuumDatabaseInto(targetPath, targetBackupPath)

    const stagedSource = join(dirname(targetPath), `.${basename(targetPath)}.src-stage.${process.pid}.${Date.now()}.db`)
    try {
      vacuumDatabaseInto(sourcePath, stagedSource)

      // Upgrade the temporary staging copy to the canonical schema without mutating the original source DB
      const stagedMemDb = new MemoryDatabase(stagedSource)
      stagedMemDb.close()

      const targetMemDb = new MemoryDatabase(targetPath)
      try {
        mergeStats = mergeStagedSourceIntoTarget(targetMemDb.db, stagedSource)
        mergedIntoExistingTarget = true

        const check = targetMemDb.db.prepare('PRAGMA integrity_check').get()
        if (check?.integrity_check !== 'ok') {
          throw new Error(`Merged database failed integrity_check: ${check?.integrity_check ?? 'unknown'}`)
        }
        upgradedSchemaVersion = targetMemDb.getCurrentSchemaVersion()
      } finally {
        targetMemDb.close()
      }
    } finally {
      cleanupSqliteArtifacts(stagedSource)
    }
  } else {
    // 3b. Fresh target -> consolidate via VACUUM INTO and atomically move into place
    const stagedTarget = join(dirname(targetPath), `.${basename(targetPath)}.migrate.${process.pid}.${Date.now()}.tmp`)
    try {
      vacuumDatabaseInto(sourcePath, stagedTarget)
      if (process.platform !== 'win32') {
        try { chmodSync(stagedTarget, 0o600) } catch { /* non-fatal */ }
      }
      renameSync(stagedTarget, targetPath)
    } catch (err) {
      cleanupSqliteArtifacts(stagedTarget)
      throw err
    }

    const migratedDb = new MemoryDatabase(targetPath)
    try {
      const check = migratedDb.db.prepare('PRAGMA integrity_check').get()
      if (check?.integrity_check !== 'ok') {
        throw new Error(`Migrated database failed integrity_check: ${check?.integrity_check ?? 'unknown'}`)
      }
      upgradedSchemaVersion = migratedDb.getCurrentSchemaVersion()
    } finally {
      migratedDb.close()
    }
  }

  if (process.platform !== 'win32') {
    try { chmodSync(targetPath, 0o600) } catch { /* non-fatal */ }
  }

  const existingCfg = readSharedConfigFile(configPath)
  writeSharedConfigFile({ ...existingCfg, dbPath: targetPath }, configPath)

  return {
    dryRun: false, sourcePath, sourceExists: true, sourceSchemaVersion: summary.schemaVersion,
    targetPath, targetAlreadyExists, configPath, backupPath, targetBackupPath,
    mergedIntoExistingTarget, mergeStats,
    liveDaemonPid: null,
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
      'daemon-state': { type: 'string' },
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
    daemonStatePath: typeof values['daemon-state'] === 'string' ? values['daemon-state'] : undefined,
  })
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
}
