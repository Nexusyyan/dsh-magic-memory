/**
 * SQLite schema & versioned migrations for `@magic-memory/core`.
 * Uses Node.js built-in `node:sqlite` with FTS5 (`unicode61`) and zero native addons.
 *
 * Schema history:
 * - v1: Core memories, FTS5, embeddings, episodes, highlights, session state, Dreamer, leases.
 * - v2: `plugin_settings` runtime override store.
 * - v3: Multi-harness provenance (`source_harness`), episode aging (`status`), AGY hook watermarks,
 *       Calm-Memory `turn_queue`, and `vector_index_jobs` outbox.
 * - v4: Route-B canonical schema. Fresh DBs execute one clean DDL directly; upgrades from v1-v3
 *       losslessly preserve all live tables/rows while dropping 8 retired tables and dead columns.
 * - v5: Memory revision ledger (`memory_revisions`) and conflict linkage columns
 *       (`conflict_with_id`, `conflict_reason`) on `memories`.
 * - v6: Monotonic runtime metadata (`db_runtime_meta` with `data_revision` DML triggers on
 *       `memories`, `session_episodes`, `memory_embeddings`, plus `db_epoch`) and archived
 *       anti-resurrection tombstones (`memory_tombstones`).
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { GLOBAL_PROJECT_ID } from '../shared/types.js'

export const LATEST_SUPPORTED_VERSION = 6

export class SchemaFenceError extends Error {
  readonly code = 'SCHEMA_FENCE_UNSUPPORTED'
  readonly dbVersion: number
  readonly supportedVersion: number

  constructor(dbVersion: number, supportedVersion: number) {
    super(
      `Magic Memory database schema version ${dbVersion} is newer than this build supports (${supportedVersion}). `
      + 'Upgrade Magic Memory before opening this database.',
    )
    this.name = 'SchemaFenceError'
    this.dbVersion = dbVersion
    this.supportedVersion = supportedVersion
  }
}

const V6_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  canonical_root TEXT NOT NULL,
  last_active_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  search_tokens TEXT NOT NULL,
  importance INTEGER NOT NULL DEFAULT 50,
  scope TEXT NOT NULL DEFAULT 'project',
  status TEXT NOT NULL DEFAULT 'active',
  source_kind TEXT NOT NULL DEFAULT 'agent',
  source_session_id TEXT,
  source_harness TEXT NOT NULL DEFAULT 'dsh',
  backing_files_json TEXT NOT NULL DEFAULT '[]',
  mapping_origin TEXT NOT NULL DEFAULT 'unmapped',
  verification_state TEXT NOT NULL DEFAULT 'unverified',
  last_verified_at INTEGER,
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  superseded_by_id INTEGER,
  conflict_with_id INTEGER,
  conflict_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_project_status ON memories(project_id, status, category);
CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(project_id, category, content_hash);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, status);

CREATE TABLE IF NOT EXISTS memory_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  op TEXT NOT NULL,
  prev_content TEXT,
  next_content TEXT,
  prev_category TEXT,
  next_category TEXT,
  prev_importance INTEGER,
  next_importance INTEGER,
  prev_pinned INTEGER,
  next_pinned INTEGER,
  prev_status TEXT,
  next_status TEXT,
  actor_kind TEXT NOT NULL DEFAULT 'agent',
  actor_harness TEXT NOT NULL DEFAULT 'unknown',
  actor_model TEXT,
  session_id TEXT,
  dream_run_id INTEGER,
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_mem ON memory_revisions(memory_id, version DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memory_revisions_project_time ON memory_revisions(project_id, created_at DESC, id DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  search_tokens,
  category UNINDEXED,
  project_id UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS session_episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  source_harness TEXT NOT NULL DEFAULT 'dsh',
  status TEXT NOT NULL DEFAULT 'active',
  start_seq INTEGER NOT NULL,
  end_seq INTEGER NOT NULL,
  episode_type TEXT NOT NULL DEFAULT 'work',
  importance INTEGER NOT NULL DEFAULT 50,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  key_decisions_json TEXT NOT NULL DEFAULT '[]',
  search_tokens TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_episodes_project ON session_episodes(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_session ON session_episodes(session_id, end_seq DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_project_status ON session_episodes(project_id, status, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS episode_fts USING fts5(
  search_tokens,
  project_id UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS session_highlights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  source_harness TEXT NOT NULL DEFAULT 'dsh',
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  search_tokens TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_highlights_project_time ON session_highlights(project_id, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS session_highlights_fts USING fts5(
  search_tokens,
  project_id UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  target_kind TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  provider_model TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);

CREATE INDEX IF NOT EXISTS idx_embeddings_model ON memory_embeddings(provider_model);

CREATE TABLE IF NOT EXISTS vector_index_jobs (
  target_kind TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  op TEXT NOT NULL DEFAULT 'upsert',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);

CREATE INDEX IF NOT EXISTS idx_vec_jobs_claim ON vector_index_jobs(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS session_memory_state (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_harness TEXT NOT NULL DEFAULT 'dsh',
  is_subagent INTEGER NOT NULL DEFAULT 0,
  baseline_injected_at INTEGER,
  baseline_max_memory_id INTEGER NOT NULL DEFAULT 0,
  injected_memory_ids_json TEXT NOT NULL DEFAULT '[]',
  hinted_keys_json TEXT NOT NULL DEFAULT '[]',
  last_compaction_seq INTEGER NOT NULL DEFAULT -1,
  last_extracted_seq INTEGER NOT NULL DEFAULT -1,
  last_user_input_hash TEXT,
  last_transcript_line INTEGER NOT NULL DEFAULT 0,
  total_steps INTEGER NOT NULL DEFAULT 0,
  defer_steps INTEGER NOT NULL DEFAULT 0,
  reanchor_count INTEGER NOT NULL DEFAULT 0,
  auto_search_hits INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_hash TEXT NOT NULL UNIQUE,
  source_harness TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_id TEXT,
  user_prompt TEXT NOT NULL,
  assistant_response TEXT NOT NULL,
  tool_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  batch_id TEXT,
  lease_token TEXT,
  lease_expires_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  extracted_summary TEXT,
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_turn_queue_status ON turn_queue(status, id);
CREATE INDEX IF NOT EXISTS idx_turn_queue_batch ON turn_queue(batch_id);
CREATE INDEX IF NOT EXISTS idx_turn_queue_lease ON turn_queue(status, lease_expires_at);

CREATE TABLE IF NOT EXISTS leases (
  lease_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dream_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  task_name TEXT NOT NULL,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  summary TEXT NOT NULL,
  items_processed INTEGER NOT NULL DEFAULT 0,
  mutations_applied INTEGER NOT NULL DEFAULT 0,
  model_used TEXT,
  failure_class TEXT,
  error_message TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dream_runs_project_time ON dream_runs(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS dream_task_schedule (
  project_id TEXT NOT NULL,
  task_name TEXT NOT NULL,
  last_run_at INTEGER,
  next_due_at INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_status TEXT NOT NULL DEFAULT 'never',
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, task_name)
);

CREATE TABLE IF NOT EXISTS plugin_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS db_runtime_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  category TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_preview TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, category, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_memory_tombstones_project_time
  ON memory_tombstones(project_id, created_at DESC, id DESC);
`

const V2_UPGRADE_SQL = `
CREATE TABLE IF NOT EXISTS plugin_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS db_runtime_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  category TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_preview TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, category, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_memory_tombstones_project_time
  ON memory_tombstones(project_id, created_at DESC, id DESC);
`

const V3_UPGRADE_TABLES_SQL = `
CREATE INDEX IF NOT EXISTS idx_episodes_project_status ON session_episodes(project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS turn_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_hash TEXT NOT NULL UNIQUE,
  source_harness TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_id TEXT,
  user_prompt TEXT NOT NULL,
  assistant_response TEXT NOT NULL,
  tool_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  batch_id TEXT,
  lease_token TEXT,
  lease_expires_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  extracted_summary TEXT,
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_turn_queue_status ON turn_queue(status, id);
CREATE INDEX IF NOT EXISTS idx_turn_queue_batch ON turn_queue(batch_id);
CREATE INDEX IF NOT EXISTS idx_turn_queue_lease ON turn_queue(status, lease_expires_at);

CREATE TABLE IF NOT EXISTS vector_index_jobs (
  target_kind TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  op TEXT NOT NULL DEFAULT 'upsert',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);

CREATE INDEX IF NOT EXISTS idx_vec_jobs_claim ON vector_index_jobs(status, next_attempt_at);
`

const V4_DROP_RETIRED_SQL = `
DROP INDEX IF EXISTS idx_turn_queue_event;
DROP TABLE IF EXISTS workspace_members;
DROP TABLE IF EXISTS workspaces;
DROP TABLE IF EXISTS note_fts;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS user_observations;
DROP TABLE IF EXISTS batch_receipts;
DROP TABLE IF EXISTS meta_generation;
DROP TABLE IF EXISTS memory_mutation_log;
DELETE FROM dream_task_schedule WHERE task_name NOT IN ('housekeep', 'curate');
DELETE FROM memory_embeddings WHERE target_kind = 'note';
DELETE FROM vector_index_jobs WHERE target_kind = 'note';
`

const V5_UPGRADE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS memory_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  op TEXT NOT NULL,
  prev_content TEXT,
  next_content TEXT,
  prev_category TEXT,
  next_category TEXT,
  prev_importance INTEGER,
  next_importance INTEGER,
  prev_pinned INTEGER,
  next_pinned INTEGER,
  prev_status TEXT,
  next_status TEXT,
  actor_kind TEXT NOT NULL DEFAULT 'agent',
  actor_harness TEXT NOT NULL DEFAULT 'unknown',
  actor_model TEXT,
  session_id TEXT,
  dream_run_id INTEGER,
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_mem ON memory_revisions(memory_id, version DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memory_revisions_project_time ON memory_revisions(project_id, created_at DESC, id DESC);
`

const V6_UPGRADE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS db_runtime_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  category TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_preview TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, category, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_memory_tombstones_project_time
  ON memory_tombstones(project_id, created_at DESC, id DESC);
`

const V6_REVISION_BUMP_STMT = `
  INSERT INTO db_runtime_meta (key, value, updated_at)
  VALUES ('data_revision', '1', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  ON CONFLICT(key) DO UPDATE SET
    value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
    updated_at = excluded.updated_at;
`

const V6_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_memories_rev_ins AFTER INSERT ON memories
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_rev_upd AFTER UPDATE ON memories
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_rev_del AFTER DELETE ON memories
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_session_episodes_rev_ins AFTER INSERT ON session_episodes
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_session_episodes_rev_upd AFTER UPDATE ON session_episodes
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_session_episodes_rev_del AFTER DELETE ON session_episodes
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_embeddings_rev_ins AFTER INSERT ON memory_embeddings
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_embeddings_rev_upd AFTER UPDATE ON memory_embeddings
BEGIN
${V6_REVISION_BUMP_STMT}
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_embeddings_rev_del AFTER DELETE ON memory_embeddings
BEGIN
${V6_REVISION_BUMP_STMT}
END;
`

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[]
  return rows.some(r => r.name === column)
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

function dropColumnIfPresent(db: DatabaseSync, table: string, column: string): void {
  if (hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
  }
}

function applyV3ColumnsAndTables(db: DatabaseSync): void {
  addColumnIfMissing(db, 'memories', 'source_harness', "TEXT NOT NULL DEFAULT 'dsh'")
  addColumnIfMissing(db, 'session_episodes', 'source_harness', "TEXT NOT NULL DEFAULT 'dsh'")
  addColumnIfMissing(db, 'session_episodes', 'status', "TEXT NOT NULL DEFAULT 'active'")
  addColumnIfMissing(db, 'session_highlights', 'source_harness', "TEXT NOT NULL DEFAULT 'dsh'")
  addColumnIfMissing(db, 'session_memory_state', 'source_harness', "TEXT NOT NULL DEFAULT 'dsh'")
  addColumnIfMissing(db, 'session_memory_state', 'last_user_input_hash', 'TEXT')
  addColumnIfMissing(db, 'session_memory_state', 'last_transcript_line', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'session_memory_state', 'hinted_keys_json', "TEXT NOT NULL DEFAULT '[]'")
  db.exec(V3_UPGRADE_TABLES_SQL)
}

function applyV4Migration(db: DatabaseSync): void {
  addColumnIfMissing(db, 'session_memory_state', 'hinted_keys_json', "TEXT NOT NULL DEFAULT '[]'")
  db.exec(V3_UPGRADE_TABLES_SQL)
  db.exec(V4_DROP_RETIRED_SQL)
  dropColumnIfPresent(db, 'projects', 'memory_epoch')
  dropColumnIfPresent(db, 'memories', 'shareable')
  dropColumnIfPresent(db, 'memories', 'expires_at')
  dropColumnIfPresent(db, 'session_memory_state', 'baseline_profile_version')
  dropColumnIfPresent(db, 'session_memory_state', 'baseline_max_mutation_id')
  dropColumnIfPresent(db, 'session_memory_state', 'pending_sync_requested')
}

function applyV5Migration(db: DatabaseSync): void {
  addColumnIfMissing(db, 'memories', 'conflict_with_id', 'INTEGER')
  addColumnIfMissing(db, 'memories', 'conflict_reason', 'TEXT')
  db.exec(V5_UPGRADE_TABLES_SQL)
}

function seedRuntimeMeta(db: DatabaseSync, now: number): void {
  const stmt = db.prepare('INSERT OR IGNORE INTO db_runtime_meta (key, value, updated_at) VALUES (?, ?, ?)')
  stmt.run('data_revision', '1', now)
  stmt.run('db_epoch', randomUUID(), now)
}

function applyV6Migration(db: DatabaseSync, now: number): void {
  db.exec(V6_UPGRADE_TABLES_SQL)
  seedRuntimeMeta(db, now)
  db.exec(V6_TRIGGERS_SQL)
}

export function readSchemaVersion(db: DatabaseSync): number {
  const tableRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
    .get() as { name?: string } | undefined
  if (!tableRow?.name) return 0
  const row = db
    .prepare('SELECT version FROM schema_meta WHERE singleton = 1')
    .get() as { version?: number } | undefined
  return typeof row?.version === 'number' ? row.version : 0
}

/**
 * Validate schema fence and apply pending migrations atomically.
 * Opening an already-current v6 database takes zero write locks.
 */
export function ensureSchema(db: DatabaseSync): number {
  const current = readSchemaVersion(db)
  if (current > LATEST_SUPPORTED_VERSION) {
    throw new SchemaFenceError(current, LATEST_SUPPORTED_VERSION)
  }
  if (current === LATEST_SUPPORTED_VERSION) {
    return current
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const rechecked = readSchemaVersion(db)
    if (rechecked > LATEST_SUPPORTED_VERSION) {
      throw new SchemaFenceError(rechecked, LATEST_SUPPORTED_VERSION)
    }
    if (rechecked === LATEST_SUPPORTED_VERSION) {
      db.exec('COMMIT')
      return rechecked
    }

    const now = Date.now()
    if (rechecked === 0) {
      db.exec(V6_SCHEMA_SQL)
      seedRuntimeMeta(db, now)
      db.exec(V6_TRIGGERS_SQL)
      db.prepare('INSERT INTO schema_meta (singleton, version, updated_at) VALUES (1, ?, ?)').run(
        LATEST_SUPPORTED_VERSION,
        now,
      )
      db.prepare(
        `INSERT OR IGNORE INTO projects (project_id, display_name, canonical_root, last_active_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(GLOBAL_PROJECT_ID, 'Global User Profile', '', now, now)
    } else {
      if (rechecked < 2) db.exec(V2_UPGRADE_SQL)
      if (rechecked < 3) applyV3ColumnsAndTables(db)
      if (rechecked < 4) applyV4Migration(db)
      if (rechecked < 5) applyV5Migration(db)
      if (rechecked < 6) applyV6Migration(db, now)
      db.prepare('UPDATE schema_meta SET version = ?, updated_at = ? WHERE singleton = 1').run(
        LATEST_SUPPORTED_VERSION,
        now,
      )
    }

    db.exec('COMMIT')
    return LATEST_SUPPORTED_VERSION
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback errors if connection already rolled back
    }
    throw err
  }
}
