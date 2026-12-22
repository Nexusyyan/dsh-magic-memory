import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONFIG_BOUNDS,
  DEDUP_THRESHOLDS,
  DEFAULT_AUTO_SEARCH,
  DEFAULT_DECISION,
  DEFAULT_EMBEDDING,
  DEFAULT_LLM,
  normalizeSharedLlmConfig,
  readConfigSnapshot,
  readSharedConfigFile,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  writeSharedConfigFile,
} from '../src/config.js'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { dispatchMagicMemoryAction } from '../src/engine/rpc-dispatcher.js'
import { DREAMER_LEXICAL_DEDUP_THRESHOLD, DREAMER_SEMANTIC_DEDUP_THRESHOLD } from '../src/engine/store-helpers.js'
import { selectBaselineProjectMemories } from '../src/prompt/builder.js'
import type { FetchLike } from '../src/search/embedding.js'
import { GLOBAL_PROJECT_ID } from '../src/shared/types.js'
import { MemoryDatabase } from '../src/storage/database.js'
import { LeaseManager, isPidDefinitelyDead } from '../src/storage/leases.js'
import { LATEST_SUPPORTED_VERSION, SchemaFenceError } from '../src/storage/migrations.js'
import { ProjectIdentityResolver, normalizeCanonicalPath } from '../src/storage/project-identity.js'
import { executeCtxStatus } from '../src/tools/memory-tools.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dmm-core-storage-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('MemoryDatabase (node:sqlite WAL, v2/v3 -> v6 lossless migration, readOnly, schema fence)', () => {
  it('opens file-backed SQLite in WAL mode with canonical v6 schema and ONLY live tables', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'nested', 'memory.db')
    const storage = new MemoryDatabase(dbPath)
    try {
      expect(LATEST_SUPPORTED_VERSION).toBe(6)
      expect(storage.schemaVersion).toBe(6)
      expect(storage.getCurrentSchemaVersion()).toBe(6)
      expect(storage.getJournalMode().toLowerCase()).toBe('wal')
      expect(storage.getFileSizeBytes()).toBeGreaterThan(0)
      expect(storage.getDataRevision()).toBe(1)
      expect(storage.getDbEpoch().length).toBeGreaterThan(0)

      const tables = storage.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map(r => String(r['name']))
      expect(tables).toEqual(
        expect.arrayContaining([
          'schema_meta',
          'db_runtime_meta',
          'projects',
          'memories',
          'memory_revisions',
          'memory_tombstones',
          'memory_fts',
          'memory_embeddings',
          'session_episodes',
          'episode_fts',
          'session_highlights',
          'session_highlights_fts',
          'session_memory_state',
          'dream_runs',
          'dream_task_schedule',
          'leases',
          'plugin_settings',
          'turn_queue',
          'vector_index_jobs',
        ]),
      )
      for (const retired of [
        'workspaces',
        'workspace_members',
        'notes',
        'note_fts',
        'user_observations',
        'batch_receipts',
        'meta_generation',
        'memory_mutation_log',
      ]) {
        expect(tables).not.toContain(retired)
      }
    } finally {
      storage.close()
      expect(storage.isClosed()).toBe(true)
    }
  })

  it('migrates an existing v2 database losslessly to v6 preserving all live data and dropping dead tables', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'legacy-v2.db')
    const now = Date.now()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE projects (project_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, canonical_root TEXT NOT NULL, memory_epoch INTEGER NOT NULL DEFAULT 1, last_active_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, share_categories_json TEXT NOT NULL DEFAULT '["CONSTRAINTS"]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE workspace_members (workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, project_id));
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL, content TEXT NOT NULL,
        content_hash TEXT NOT NULL, search_tokens TEXT NOT NULL, importance INTEGER NOT NULL DEFAULT 50,
        scope TEXT NOT NULL DEFAULT 'project', status TEXT NOT NULL DEFAULT 'active', source_kind TEXT NOT NULL DEFAULT 'agent',
        source_session_id TEXT, backing_files_json TEXT NOT NULL DEFAULT '[]', mapping_origin TEXT NOT NULL DEFAULT 'unmapped',
        verification_state TEXT NOT NULL DEFAULT 'unverified', last_verified_at INTEGER, retrieval_count INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0, shareable INTEGER NOT NULL DEFAULT 1, expires_at INTEGER, superseded_by_id INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE memory_fts USING fts5(search_tokens, category UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE memory_embeddings (target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, provider_model TEXT NOT NULL, content_hash TEXT NOT NULL, dims INTEGER NOT NULL, vector_blob BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id));
      CREATE TABLE memory_mutation_log (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, memory_id INTEGER NOT NULL, op TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE session_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL, episode_type TEXT NOT NULL DEFAULT 'work', importance INTEGER NOT NULL DEFAULT 50,
        title TEXT NOT NULL, summary TEXT NOT NULL, key_decisions_json TEXT NOT NULL DEFAULT '[]', search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE episode_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, session_id TEXT, title TEXT NOT NULL, content TEXT NOT NULL, condition_expr TEXT, status TEXT NOT NULL DEFAULT 'active', search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE note_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE session_highlights (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, seq));
      CREATE VIRTUAL TABLE session_highlights_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE user_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, normalized_key TEXT NOT NULL UNIQUE, observation TEXT NOT NULL, evidence_sessions_json TEXT NOT NULL DEFAULT '[]', seen_count INTEGER NOT NULL DEFAULT 1, promoted_memory_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE session_memory_state (
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, is_subagent INTEGER NOT NULL DEFAULT 0, baseline_injected_at INTEGER,
        baseline_max_memory_id INTEGER NOT NULL DEFAULT 0, baseline_max_mutation_id INTEGER NOT NULL DEFAULT 0,
        baseline_profile_version INTEGER NOT NULL DEFAULT 0, injected_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        last_compaction_seq INTEGER NOT NULL DEFAULT -1, last_extracted_seq INTEGER NOT NULL DEFAULT -1,
        pending_sync_requested INTEGER NOT NULL DEFAULT 0, total_steps INTEGER NOT NULL DEFAULT 0,
        defer_steps INTEGER NOT NULL DEFAULT 0, reanchor_count INTEGER NOT NULL DEFAULT 0, auto_search_hits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE dream_task_schedule (project_id TEXT NOT NULL, task_name TEXT NOT NULL, last_run_at INTEGER, next_due_at INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_status TEXT NOT NULL DEFAULT 'never', last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, task_name));
      CREATE TABLE dream_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_name TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL, summary TEXT NOT NULL, items_processed INTEGER NOT NULL DEFAULT 0, mutations_applied INTEGER NOT NULL DEFAULT 0, model_used TEXT, failure_class TEXT, error_message TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL);
      CREATE TABLE leases (lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, expires_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
      CREATE TABLE plugin_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `)
    raw.prepare('INSERT INTO schema_meta (singleton, version, updated_at) VALUES (1, 2, ?)').run(now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, 1, ?, ?)').run('git:legacy1234567890', 'LegacyRepo', '/repo', now, now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, 1, ?, ?)').run('__global__', 'Global', '', now, now)
    raw.prepare(
      `INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, source_kind, created_at, updated_at)
       VALUES (?, 'PROJECT_RULES', 'Legacy DSH rule must survive upgrade', 'hash1', 'legacy dsh rule', 85, 'project', 'active', 'agent', ?, ?)`,
    ).run('git:legacy1234567890', now, now)
    raw.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (1, ?, ?, ?)').run(
      'legacy dsh rule',
      'PROJECT_RULES',
      'git:legacy1234567890',
    )
    raw.prepare(
      `INSERT INTO session_episodes (session_id, project_id, start_seq, end_seq, title, summary, search_tokens, created_at)
       VALUES ('s-legacy', 'git:legacy1234567890', 1, 4, 'Legacy Episode', 'Summary preserved', 'legacy episode summary', ?)`,
    ).run(now)
    raw.prepare(
      `INSERT INTO session_memory_state (session_id, project_id, is_subagent, total_steps, updated_at)
       VALUES ('s-legacy', 'git:legacy1234567890', 0, 7, ?)`,
    ).run(now)
    raw.prepare('INSERT INTO plugin_settings VALUES (?, ?, ?)').run('runtime_override', '{"enabled":true}', now)
    raw.close()

    const engine = new MemoryEngine({ dbPath })
    try {
      expect(engine.storage.schemaVersion).toBe(6)
      expect(engine.storage.getCurrentSchemaVersion()).toBe(6)
      expect(engine.storage.getDataRevision()).toBeGreaterThanOrEqual(1)
      expect(engine.storage.getDbEpoch().length).toBeGreaterThan(0)

      const mems = engine.listMemories({ projectId: 'git:legacy1234567890' })
      expect(mems).toHaveLength(1)
      expect(mems[0]!.content).toBe('Legacy DSH rule must survive upgrade')
      expect(mems[0]!.sourceHarness).toBe('dsh')
      expect(mems[0]!.conflictWithId).toBeNull()
      expect(mems[0]!.conflictReason).toBeNull()

      const episodes = engine.listEpisodes('git:legacy1234567890')
      expect(episodes).toHaveLength(1)
      expect(episodes[0]!.sourceHarness).toBe('dsh')
      expect(episodes[0]!.status).toBe('active')

      const sess = engine.getSessionState('s-legacy')
      expect(sess?.sourceHarness).toBe('dsh')
      expect(sess?.totalSteps).toBe(7)
      expect(sess?.lastUserInputHash).toBeNull()
      expect(sess?.lastTranscriptLine).toBe(0)
      expect(sess?.hintedKeys).toEqual([])

      const qRes = engine.turnQueue.enqueueTurn({
        sourceHarness: 'agy',
        projectId: 'git:legacy1234567890',
        sessionId: 'agy-1',
        userPrompt: 'hello',
        assistantResponse: 'world',
      })
      expect(qRes.action).toBe('enqueued')
      expect(engine.runDoctor().ok).toBe(true)
    } finally {
      engine.dispose()
    }
  })

  it('migrates a populated production v3 database losslessly to v6, drops all 8 dead tables, and ignores legacy settings keys', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'prod-v3.db')
    const now = Date.now()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE projects (project_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, canonical_root TEXT NOT NULL, memory_epoch INTEGER NOT NULL DEFAULT 1, last_active_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, share_categories_json TEXT NOT NULL DEFAULT '["CONSTRAINTS"]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE workspace_members (workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE, added_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, project_id));
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL, content TEXT NOT NULL,
        content_hash TEXT NOT NULL, search_tokens TEXT NOT NULL, importance INTEGER NOT NULL DEFAULT 50,
        scope TEXT NOT NULL DEFAULT 'project', status TEXT NOT NULL DEFAULT 'active', source_kind TEXT NOT NULL DEFAULT 'agent',
        source_session_id TEXT, source_harness TEXT NOT NULL DEFAULT 'dsh', backing_files_json TEXT NOT NULL DEFAULT '[]',
        mapping_origin TEXT NOT NULL DEFAULT 'unmapped', verification_state TEXT NOT NULL DEFAULT 'unverified',
        last_verified_at INTEGER, retrieval_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        shareable INTEGER NOT NULL DEFAULT 1, expires_at INTEGER, superseded_by_id INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE memory_fts USING fts5(search_tokens, category UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE memory_embeddings (target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, provider_model TEXT NOT NULL, content_hash TEXT NOT NULL, dims INTEGER NOT NULL, vector_blob BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id));
      CREATE TABLE memory_mutation_log (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, memory_id INTEGER NOT NULL, op TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE session_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
        status TEXT NOT NULL DEFAULT 'active', start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL,
        episode_type TEXT NOT NULL DEFAULT 'work', importance INTEGER NOT NULL DEFAULT 50,
        title TEXT NOT NULL, summary TEXT NOT NULL, key_decisions_json TEXT NOT NULL DEFAULT '[]', search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE episode_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, session_id TEXT, title TEXT NOT NULL, content TEXT NOT NULL, condition_expr TEXT, status TEXT NOT NULL DEFAULT 'active', search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE note_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE session_highlights (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh', seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, seq));
      CREATE VIRTUAL TABLE session_highlights_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE user_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, normalized_key TEXT NOT NULL UNIQUE, observation TEXT NOT NULL, evidence_sessions_json TEXT NOT NULL DEFAULT '[]', seen_count INTEGER NOT NULL DEFAULT 1, promoted_memory_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE session_memory_state (
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
        is_subagent INTEGER NOT NULL DEFAULT 0, baseline_injected_at INTEGER,
        baseline_max_memory_id INTEGER NOT NULL DEFAULT 0, baseline_max_mutation_id INTEGER NOT NULL DEFAULT 0,
        baseline_profile_version INTEGER NOT NULL DEFAULT 0, injected_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        last_compaction_seq INTEGER NOT NULL DEFAULT -1, last_extracted_seq INTEGER NOT NULL DEFAULT -1,
        last_user_input_hash TEXT, last_transcript_line INTEGER NOT NULL DEFAULT 0,
        pending_sync_requested INTEGER NOT NULL DEFAULT 0, total_steps INTEGER NOT NULL DEFAULT 0,
        defer_steps INTEGER NOT NULL DEFAULT 0, reanchor_count INTEGER NOT NULL DEFAULT 0, auto_search_hits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE dream_task_schedule (project_id TEXT NOT NULL, task_name TEXT NOT NULL, last_run_at INTEGER, next_due_at INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_status TEXT NOT NULL DEFAULT 'never', last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, task_name));
      CREATE TABLE dream_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_name TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL, summary TEXT NOT NULL, items_processed INTEGER NOT NULL DEFAULT 0, mutations_applied INTEGER NOT NULL DEFAULT 0, model_used TEXT, failure_class TEXT, error_message TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL);
      CREATE TABLE leases (lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, expires_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
      CREATE TABLE plugin_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE meta_generation (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE turn_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, content_hash TEXT NOT NULL UNIQUE, source_harness TEXT NOT NULL,
        project_id TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT, user_prompt TEXT NOT NULL,
        assistant_response TEXT NOT NULL, tool_summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
        batch_id TEXT, lease_token TEXT, lease_expires_at INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0,
        error TEXT, extracted_summary TEXT, created_at INTEGER NOT NULL, processed_at INTEGER
      );
      CREATE INDEX idx_turn_queue_event ON turn_queue(source_harness, project_id, session_id, event_id);
      CREATE TABLE batch_receipts (batch_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, committed_at INTEGER NOT NULL);
      CREATE TABLE vector_index_jobs (
        target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, op TEXT NOT NULL DEFAULT 'upsert',
        content_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL, last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id)
      );
    `)
    raw.prepare('INSERT INTO schema_meta VALUES (1, 3, ?)').run(now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, 9, ?, ?)').run('__global__', 'Global User Profile', '', now, now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, 4, ?, ?)').run('git:prodrepo12345678', 'ProdApp', '/work/prod', now, now)
    raw.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)').run('ws-1', 'Suite', '["CONSTRAINTS"]', now, now)
    raw.prepare('INSERT INTO workspace_members VALUES (?, ?, ?)').run('ws-1', 'git:prodrepo12345678', now)
    raw.prepare(
      `INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, source_kind, source_harness, pinned, shareable, created_at, updated_at)
       VALUES ('git:prodrepo12345678', 'PROJECT_RULES', 'Production rule survives v3 to v4 migration cleanly.', 'prod-hash-1', 'production rule survives migration cleanly', 90, 'project', 'active', 'agent', 'agy', 1, 1, ?, ?)`,
    ).run(now, now)
    raw.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (1, ?, ?, ?)').run(
      'production rule survives migration cleanly',
      'PROJECT_RULES',
      'git:prodrepo12345678',
    )
    raw.prepare('INSERT INTO memory_mutation_log (project_id, memory_id, op, summary, created_at) VALUES (?, 1, ?, ?, ?)').run(
      'git:prodrepo12345678',
      'update',
      'legacy mutation',
      now,
    )
    raw.prepare(
      `INSERT INTO session_episodes (session_id, project_id, source_harness, status, start_seq, end_seq, title, summary, search_tokens, created_at)
       VALUES ('s-prod-1', 'git:prodrepo12345678', 'agy', 'active', 1, 5, 'Shipped v3 daemon', 'Daemon shipped on macOS and Windows.', 'shipped daemon macos windows', ?)`,
    ).run(now)
    raw.prepare('INSERT INTO episode_fts (rowid, search_tokens, project_id) VALUES (1, ?, ?)').run(
      'shipped daemon macos windows',
      'git:prodrepo12345678',
    )
    raw.prepare(
      `INSERT INTO session_highlights (session_id, project_id, source_harness, seq, role, content, search_tokens, created_at)
       VALUES ('s-prod-1', 'git:prodrepo12345678', 'agy', 1, 'user', 'Verify zero data loss on v4 upgrade.', 'verify zero data loss upgrade', ?)`,
    ).run(now)
    raw.prepare('INSERT INTO session_highlights_fts (rowid, search_tokens, project_id) VALUES (1, ?, ?)').run(
      'verify zero data loss upgrade',
      'git:prodrepo12345678',
    )
    const vecBytes = new Uint8Array(new Float32Array([1, 0, 0]).buffer)
    raw.prepare('INSERT INTO memory_embeddings VALUES (?, ?, ?, ?, ?, ?, ?)').run('memory', 1, 'gemini:embed', 'prod-hash-1', 3, vecBytes, now)
    raw.prepare('INSERT INTO memory_embeddings VALUES (?, ?, ?, ?, ?, ?, ?)').run('note', 1, 'gemini:embed', 'note-hash', 3, vecBytes, now)
    raw.prepare('INSERT INTO vector_index_jobs VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)').run('memory', 1, 'upsert', 'prod-hash-1', 'pending', now, now)
    raw.prepare('INSERT INTO vector_index_jobs VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)').run('note', 1, 'upsert', 'note-hash', 'pending', now, now)
    raw.prepare(
      `INSERT INTO session_memory_state (session_id, project_id, source_harness, is_subagent, total_steps, baseline_max_mutation_id, baseline_profile_version, pending_sync_requested, updated_at)
       VALUES ('s-prod-1', 'git:prodrepo12345678', 'agy', 0, 12, 5, 3, 1, ?)`,
    ).run(now)
    raw.prepare(
      `INSERT INTO turn_queue (content_hash, source_harness, project_id, session_id, user_prompt, assistant_response, status, created_at)
       VALUES ('q-hash-1', 'agy', 'git:prodrepo12345678', 's-prod-1', 'pending prompt', 'pending reply', 'pending', ?)`,
    ).run(now)
    raw.prepare('INSERT INTO notes (project_id, title, content, status, search_tokens, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'git:prodrepo12345678', 'Old Note', 'Dead note', 'active', 'old dead note', now, now,
    )
    raw.prepare('INSERT INTO note_fts (rowid, search_tokens, project_id) VALUES (1, ?, ?)').run('old dead note', 'git:prodrepo12345678')
    raw.prepare('INSERT INTO user_observations (normalized_key, observation, created_at, updated_at) VALUES (?, ?, ?, ?)').run('k1', 'obs', now, now)
    raw.prepare('INSERT INTO batch_receipts VALUES (?, ?, ?)').run('b1', '{"ok":true}', now)
    raw.prepare('INSERT INTO meta_generation VALUES (?, ?)').run('db_generation', '7')
    raw.prepare('INSERT INTO dream_task_schedule VALUES (?, ?, ?, ?, 0, ?, NULL, ?)').run('git:prodrepo12345678', 'curate', now, now + 60_000, 'success', now)
    raw.prepare('INSERT INTO dream_task_schedule VALUES (?, ?, ?, ?, 0, ?, NULL, ?)').run('git:prodrepo12345678', 'map-memories', now, now + 60_000, 'success', now)
    raw.prepare('INSERT INTO dream_task_schedule VALUES (?, ?, ?, ?, 0, ?, NULL, ?)').run('__global__', 'review-user-memories', now, now + 60_000, 'success', now)
    raw.prepare('INSERT INTO plugin_settings VALUES (?, ?, ?)').run(
      'runtime_override',
      JSON.stringify({
        enabled: true,
        includeSubagents: 'full',
        deltaBudgetTokens: 800,
        maxMemoryChars: 1500,
        extractor: { enabled: true, autoPromote: true, triggerTokens: 9000, provider: 'http', model: 'legacy-ext' },
        dreamer: {
          enabled: true,
          separateModel: true,
          taskIntervalsMinutes: { curate: 999, 'map-memories': 720 },
          provider: 'http',
          model: 'legacy-dream',
        },
      }),
      now,
    )
    raw.close()

    const engine = new MemoryEngine({ dbPath })
    try {
      expect(engine.storage.schemaVersion).toBe(6)
      expect(engine.storage.getCurrentSchemaVersion()).toBe(6)

      // All 8 retired tables + idx_turn_queue_event are dropped, and v5/v6 tables exist
      const tables = engine.storage.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(r => String(r['name']))
      expect(tables).toContain('memory_revisions')
      expect(tables).toContain('db_runtime_meta')
      expect(tables).toContain('memory_tombstones')
      for (const dead of [
        'workspaces',
        'workspace_members',
        'notes',
        'note_fts',
        'user_observations',
        'batch_receipts',
        'meta_generation',
        'memory_mutation_log',
      ]) {
        expect(tables).not.toContain(dead)
      }
      const indexes = engine.storage.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map(r => String(r['name']))
      expect(indexes).not.toContain('idx_turn_queue_event')

      // 100% of live data preserved
      expect(engine.getProject('git:prodrepo12345678')?.displayName).toBe('ProdApp')
      const mems = engine.listMemories({ projectId: 'git:prodrepo12345678' })
      expect(mems).toHaveLength(1)
      expect(mems[0]!.content).toBe('Production rule survives v3 to v4 migration cleanly.')
      expect(engine.listEpisodes('git:prodrepo12345678')).toHaveLength(1)
      expect(engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM session_highlights').get()).toEqual({ cnt: 1 })
      expect(engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM session_highlights_fts').get()).toEqual({ cnt: 1 })
      expect(engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM memory_embeddings').get()).toEqual({ cnt: 1 })
      expect(engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM vector_index_jobs').get()).toEqual({ cnt: 1 })
      expect(engine.turnQueue.getRecentTurns(10)).toHaveLength(1)

      const sess = engine.getSessionState('s-prod-1')
      expect(sess?.totalSteps).toBe(12)
      expect(sess?.hintedKeys).toEqual([])

      // Retired dream_task_schedule rows cleaned while preserving 'curate'
      const schedTasks = engine.storage.db
        .prepare('SELECT task_name FROM dream_task_schedule')
        .all()
        .map(r => String(r['task_name']))
      expect(schedTasks).toEqual(['curate'])

      // Doctor passes cleanly and FTS search works immediately
      const doctor = engine.runDoctor()
      expect(doctor.ok).toBe(true)
      expect(doctor.ftsConsistent).toBe(true)
      const searchRes = await engine.search({
        query: 'Production rule survives migration',
        projectId: 'git:prodrepo12345678',
      })
      expect(searchRes.hits).toHaveLength(1)

      // Legacy keys in plugin_settings.runtime_override are gracefully ignored; legacy includeSubagents migrates to subagentPolicy
      const cfg = engine.getConfig()
      expect(cfg.subagentPolicy).toBe('full')
      expect(cfg.extractor).toEqual({ enabled: true, provider: 'http', model: 'legacy-ext' })
      expect(cfg.dreamer).toEqual({
        enabled: true,
        provider: 'http',
        model: 'legacy-dream',
        auditEnabled: true,
        auditProvider: '',
        auditModel: '',
        auditEffort: 'high',
      })
      expect('deltaBudgetTokens' in cfg).toBe(false)
      expect('separateModel' in cfg.dreamer).toBe(false)
    } finally {
      engine.dispose()
    }
  })

  it('throws SchemaFenceError when opening a database created by a newer version (both rw and readOnly)', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'future.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO schema_meta (singleton, version, updated_at) VALUES (1, 999, 0);
    `)
    raw.close()

    expect(() => new MemoryDatabase(dbPath)).toThrowError(SchemaFenceError)
    expect(() => new MemoryDatabase(dbPath, { readOnly: true })).toThrowError(SchemaFenceError)
  })

  it('supports read-only connections and rejects write transactions on them', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ro.db')
    const rw = new MemoryDatabase(dbPath)
    rw.close()

    const ro = new MemoryDatabase(dbPath, { readOnly: true })
    try {
      expect(ro.readOnly).toBe(true)
      expect(ro.schemaVersion).toBe(LATEST_SUPPORTED_VERSION)
      expect(() => ro.transaction(() => 1)).toThrow(/read-only/i)
    } finally {
      ro.close()
    }
  })

  it('supports nested transactions via SAVEPOINT with independent inner rollback', () => {
    const storage = new MemoryDatabase(':memory:')
    try {
      const now = Date.now()
      storage.transaction(() => {
        storage.db
          .prepare(
            'INSERT INTO projects (project_id, display_name, canonical_root, last_active_at, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('proj-outer', 'Outer', '/outer', now, now)

        expect(() =>
          storage.transaction(() => {
            storage.db
              .prepare(
                'INSERT INTO projects (project_id, display_name, canonical_root, last_active_at, created_at) VALUES (?, ?, ?, ?, ?)',
              )
              .run('proj-inner', 'Inner', '/inner', now, now)
            throw new Error('inner rollback')
          }),
        ).toThrow('inner rollback')
      })

      const outer = storage.db.prepare('SELECT project_id FROM projects WHERE project_id = ?').get('proj-outer')
      const inner = storage.db.prepare('SELECT project_id FROM projects WHERE project_id = ?').get('proj-inner')
      expect(outer?.['project_id']).toBe('proj-outer')
      expect(inner).toBeUndefined()
    } finally {
      storage.close()
    }
  })
})

describe('Shared config & DB path resolution', () => {
  it('resolves MAGIC_MEMORY_DB -> config.json#dbPath -> MAGIC_MEMORY_HOME/memory.db', () => {
    const home = makeTempDir('dmm-home-')
    const cfgPath = join(home, 'config.json')
    expect(resolveSharedHomeDir({ MAGIC_MEMORY_HOME: home })).toBe(home)
    expect(resolveSharedDbPath({ MAGIC_MEMORY_HOME: home })).toBe(join(home, 'memory.db'))

    const customFromFile = join(home, 'custom', 'shared.db')
    writeSharedConfigFile({ dbPath: customFromFile, llm: { model: 'gpt-4o-mini' } }, cfgPath)
    expect(readSharedConfigFile(cfgPath).dbPath).toBe(customFromFile)
    expect(resolveSharedDbPath({ MAGIC_MEMORY_HOME: home })).toBe(customFromFile)

    const customFromEnv = join(home, 'env-override.db')
    expect(
      resolveSharedDbPath({ MAGIC_MEMORY_HOME: home, MAGIC_MEMORY_DB: customFromEnv }),
    ).toBe(customFromEnv)
  })
})

describe('ProjectIdentityResolver (cross-platform paths & Git worktrees)', () => {
  it('normalizes Windows drive-letter, backslashes, and trailing slashes identically', async () => {
    const normA = normalizeCanonicalPath('C:\\Users\\Dev\\MyRepo\\')
    const normB = normalizeCanonicalPath('c:/Users/Dev/MyRepo')
    expect(normA).toBe('c:/Users/Dev/MyRepo')
    expect(normB).toBe('c:/Users/Dev/MyRepo')

    const resolver = new ProjectIdentityResolver()
    const dir = makeTempDir()
    const res1 = await resolver.resolve(dir)
    const res2 = await resolver.resolve(join(dir, '/'))
    expect(res1.isGitRepo).toBe(false)
    expect(res1.projectId).toMatch(/^dir:[a-f0-9]{16}$/)
    expect(res1.projectId).toBe(res2.projectId)
  })

  it('resolves main Git repo, nested subdir, and Git worktree to the exact same git:<hash> identity', async () => {
    const root = makeTempDir('dmm-git-')
    const repoDir = join(root, 'main-repo')
    const subDir = join(repoDir, 'packages', 'core')
    const worktreeDir = join(root, 'feature-wt')
    mkdirSync(subDir, { recursive: true })

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'README.md'), '# hello\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['worktree', 'add', '-b', 'feat-branch', worktreeDir], { cwd: repoDir, stdio: 'ignore' })

    const resolver = new ProjectIdentityResolver()
    const idMain = await resolver.resolve(repoDir)
    const idSub = await resolver.resolve(subDir)
    const idWt = await resolver.resolve(worktreeDir)

    expect(idMain.isGitRepo).toBe(true)
    expect(idMain.projectId).toMatch(/^git:[a-f0-9]{16}$/)
    expect(idSub.projectId).toBe(idMain.projectId)
    expect(idWt.projectId).toBe(idMain.projectId)
    expect(realpathSync(idMain.canonicalRoot)).toBe(realpathSync(repoDir))
  })

  it('auto-upgrades dir:* to git:* on git init, refuses auto-merging distinct git:* repos at same path, and supports explicit mergeProject()', async () => {
    const root = makeTempDir('dmm-git-rewrite-')
    const repoDir = join(root, 'demo-app')
    const dbPath = join(root, 'memory.db')
    mkdirSync(repoDir, { recursive: true })

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    try {
      // 1. Register plain directory (dir:*) before git init and store a memory + episode
      const dirProj = await engine.resolveAndRegisterProject(repoDir)
      expect(dirProj.projectId.startsWith('dir:')).toBe(true)
      const memA = engine.writeMemory({
        projectId: dirProj.projectId,
        category: 'PROJECT_RULES',
        content: 'Preserve zero-downtime hot reload for demo-app router.',
        importance: 90,
        pinned: true,
      }).memory
      engine.recordEpisode({
        sessionId: 'sess-before-git-init',
        projectId: dirProj.projectId,
        startSeq: 0,
        endSeq: 2,
        importance: 80,
        title: 'Configured demo-app router hot reload',
        summary: 'Verified atomic reload of demo-app router rules.',
      })

      // 2. Initialize git repository in the same directory -> dir:* auto-merges into git:*
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'README.md'), '# v1\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'ignore' })

      const engineGit = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
      let firstProjId = ''
      try {
        const firstProj = await engineGit.resolveAndRegisterProject(repoDir)
        firstProjId = firstProj.projectId
        expect(firstProj.projectId.startsWith('git:')).toBe(true)
        expect(engineGit.getProject(dirProj.projectId)).toBeNull()
        expect(engineGit.listMemories({ projectId: firstProj.projectId }).map(m => m.id)).toContain(memA.id)
        expect(engineGit.listEpisodes(firstProj.projectId)).toHaveLength(1)
      } finally {
        engineGit.dispose()
      }

      // 3. Simulate distinct git root commit at the same canonicalRoot (e.g. directory reused for a new repo)
      execFileSync('git', ['checkout', '--orphan', 'clean-main'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'README.md'), '# v1 clean\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'rewritten clean root'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['branch', '-M', 'clean-main', 'main'], { cwd: repoDir, stdio: 'ignore' })

      // Fresh engine MUST keep distinct git:* projects separate (no silent auto-merge/delete)
      const engine2 = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
      try {
        const rewrittenProj = await engine2.resolveAndRegisterProject(repoDir)
        expect(rewrittenProj.projectId).not.toBe(firstProjId)
        expect(engine2.getProject(firstProjId)).not.toBeNull()
        expect(engine2.listMemories({ projectId: firstProjId }).map(m => m.id)).toContain(memA.id)
        expect(engine2.listMemories({ projectId: rewrittenProj.projectId })).toHaveLength(0)

        // Explicit mergeProject migrates memories/episodes and passes search + runDoctor()
        const manualMerge = engine2.mergeProject(firstProjId, rewrittenProj.projectId)
        expect(manualMerge.merged).toBe(true)
        expect(engine2.getProject(firstProjId)).toBeNull()
        expect(engine2.listMemories({ projectId: rewrittenProj.projectId }).map(m => m.id)).toContain(memA.id)
        expect(engine2.listEpisodes(rewrittenProj.projectId)).toHaveLength(1)

        // FTS5 search works immediately under the merged project ID
        const searchRes = await engine2.search({
          query: 'zero-downtime hot reload',
          projectId: rewrittenProj.projectId,
          sources: ['memory', 'episode'],
        })
        expect(searchRes.hits.some(h => h.source === 'memory' && h.id === memA.id)).toBe(true)

        // Explicit mergeProject deduplicates exact active duplicates and passes runDoctor()
        engine2.upsertProject('git:legacy0000000000', 'demo-app', rewrittenProj.canonicalRoot)
        engine2.writeMemory({
          projectId: 'git:legacy0000000000',
          category: 'PROJECT_RULES',
          content: 'Preserve zero-downtime hot reload for demo-app router.',
          importance: 95,
          pinned: true,
        })
        engine2.writeMemory({
          projectId: 'git:legacy0000000000',
          category: 'CONFIG_VALUES',
          content: 'Unique legacy port 19456 for demo-app.',
          importance: 75,
        })
        const mergeRes = engine2.mergeProject('git:legacy0000000000', rewrittenProj.projectId)
        expect(mergeRes.merged).toBe(true)
        expect(mergeRes.memoriesDeduplicated).toBe(1)
        expect(mergeRes.memoriesMoved).toBe(1)
        expect(engine2.getProject('git:legacy0000000000')).toBeNull()
        expect(engine2.runDoctor().ok).toBe(true)
      } finally {
        engine2.dispose()
      }
    } finally {
      engine.dispose()
    }
  })
})

describe('LeaseManager (multi-process contention, dead-PID takeover, guarded writes)', () => {
  it('enforces exclusive domain leases, allows renew/release, and takes over dead PIDs', () => {
    const storage = new MemoryDatabase(':memory:')
    try {
      const lm = new LeaseManager(storage)

      const leaseA = lm.acquire('dream:curate:p1', 30_000, 'owner-A')
      expect(leaseA).not.toBeNull()
      expect(lm.acquire('dream:curate:p1', 30_000, 'owner-B')).toBeNull()
      expect(leaseA!.isHeld()).toBe(true)
      expect(leaseA!.renew(60_000)).toBe(true)

      const guardedOk = lm.runLeaseGuardedWrite(leaseA!, () => 42)
      expect(guardedOk).toEqual({ ok: true, value: 42 })

      leaseA!.release()
      const leaseB = lm.acquire('dream:curate:p1', 30_000, 'owner-B')
      expect(leaseB).not.toBeNull()

      const guardedLost = lm.runLeaseGuardedWrite(leaseA!, () => 99)
      expect(guardedLost).toEqual({ ok: false, reason: 'lease_lost' })

      const now = Date.now()
      storage.db
        .prepare(
          `INSERT INTO leases (lease_key, owner_id, owner_pid, expires_at, heartbeat_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run('dream:dead-test', 'dead-owner', 999999, now + 600_000, now)

      if (isPidDefinitelyDead(999999)) {
        const taken = lm.acquire('dream:dead-test', 30_000, 'owner-A')
        expect(taken).not.toBeNull()
        expect(taken!.isHeld()).toBe(true)
      }

      storage.db
        .prepare(
          `INSERT INTO leases (lease_key, owner_id, owner_pid, expires_at, heartbeat_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run('dream:expired', 'old-owner', process.pid, now - 1, now - 10_000)
      const cleaned = lm.cleanupStaleLeases()
      expect(cleaned.cleaned).toBeGreaterThanOrEqual(1)
    } finally {
      storage.close()
    }
  })
})

describe('MemoryEngine category-aware write importance defaults & Dreamer dedup guard', () => {
  it('assigns category-aware default importance for explicit agent/user writes while preserving 55 for extractor/dreamer', () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' })
    try {
      const pid = 'proj-defaults'
      engine.upsertProject(pid, 'DefaultsRepo', '/defaults')

      const rule = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Always update release notes before tagging.',
      }).memory
      const constraint = engine.writeMemory({
        projectId: pid,
        category: 'CONSTRAINTS',
        content: 'Do not invoke osascript from headless daemon processes.',
        sourceKind: 'user',
      }).memory
      const arch = engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: 'Daemon exposes authenticated HTTP RPC on loopback only.',
        sourceKind: 'agent',
      }).memory
      const profile = engine.writeMemory({
        projectId: GLOBAL_PROJECT_ID,
        scope: 'global',
        category: 'USER_PROFILE',
        content: 'Prefer concise Chinese responses with clickable file links.',
        sourceKind: 'user',
      }).memory
      const cfg = engine.writeMemory({
        projectId: pid,
        category: 'CONFIG_VALUES',
        content: 'Default daemon port is 19732.',
      }).memory
      const naming = engine.writeMemory({
        projectId: pid,
        category: 'NAMING',
        content: 'Use kebab-case for package folder names.',
      }).memory

      expect(rule.importance).toBe(78)
      expect(constraint.importance).toBe(78)
      expect(arch.importance).toBe(84)
      expect(profile.importance).toBe(80)
      expect(cfg.importance).toBe(65)
      expect(naming.importance).toBe(65)

      // Explicit agent/user rules, constraints, and architecture immediately qualify for Baseline injection
      const baselineSelected = selectBaselineProjectMemories(engine.getBaselineMemories(pid).projectMemories)
      const selectedIds = baselineSelected.map(m => m.id)
      expect(selectedIds).toContain(rule.id)
      expect(selectedIds).toContain(constraint.id)
      expect(selectedIds).toContain(arch.id)
      expect(selectedIds).not.toContain(cfg.id)
      expect(selectedIds).not.toContain(naming.id)

      // Extractor & Dreamer omitted-importance writes preserve legacy default 55
      const extMem = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Extractor candidate rule without explicit importance.',
        sourceKind: 'extractor',
      }).memory
      const dreamMem = engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: 'Dreamer candidate note without explicit importance.',
        sourceKind: 'dreamer',
      }).memory
      expect(extMem.importance).toBe(55)
      expect(dreamMem.importance).toBe(55)

      // Explicit importance always wins regardless of sourceKind
      const explicitAgent = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Low-priority advisory note explicitly scored by agent.',
        importance: 42,
        sourceKind: 'agent',
      }).memory
      const explicitExtractor = engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: 'High-priority invariant explicitly scored by extractor.',
        importance: 88,
        sourceKind: 'extractor',
      }).memory
      expect(explicitAgent.importance).toBe(42)
      expect(explicitExtractor.importance).toBe(88)
    } finally {
      engine.dispose()
    }
  })

  it('detects near-duplicates via unified findNearDuplicate() (exact, lexical >= 0.58, semantic >= 0.85) and enforces fail-closed secret & consolidation guards', async () => {
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        let vec = [0, 0, 1]
        if (lower.includes('release') || lower.includes('manifest') || lower.includes('version')) {
          vec = [0.99, 0.14, 0]
        } else if (lower.includes('bump') || lower.includes('package.json') || lower.includes('cargo.toml')) {
          vec = [1, 0, 0]
        } else if (lower.includes('sqlite') || lower.includes('wal')) {
          vec = [0, 1, 0]
        }
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = new MemoryEngine(
      {
        dbPath: ':memory:',
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'mock-embed-3d',
          timeoutMs: 3000,
        },
      },
      { fetchImpl: mockFetch },
    )

    try {
      const pid = 'proj-dream-dedup'
      engine.upsertProject(pid, 'Bypax', '/bypax')

      const canonical = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Always bump package.json, tauri.conf.json, and Cargo.toml together before tagging a Bypax release.',
        importance: 80,
        sourceKind: 'agent',
      }).memory
      await engine.flushPendingEmbeddings()

      // 1. Unified findNearDuplicate detects lexical near-duplicate (>= 0.58)
      const lexHit = await engine.findNearDuplicate({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Before tagging a Bypax release, always bump Cargo.toml, tauri.conf.json, and package.json together.',
      })
      expect(lexHit).not.toBeNull()
      expect(lexHit!.matchKind).toBe('lexical')
      expect(lexHit!.memory.id).toBe(canonical.id)

      // 2. Semantic cosine (>= 0.85) near-duplicate check catches lexically disjoint paraphrase
      const semanticHit = await engine.findNearDuplicate({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Synchronize every version manifest prior to publishing a new build.',
      })
      expect(semanticHit).not.toBeNull()
      expect(semanticHit!.matchKind).toBe('semantic')
      expect(semanticHit!.memory.id).toBe(canonical.id)
      expect(semanticHit!.similarity).toBeGreaterThanOrEqual(0.85)

      // 3. Unrelated rule passes cleanly
      const unrelatedHit = await engine.findNearDuplicate({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Enable SQLite WAL journal mode with 5000ms busy timeout.',
      })
      expect(unrelatedHit).toBeNull()

      const created = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Enable SQLite WAL journal mode with 5000ms busy timeout.',
        importance: 78,
        sourceKind: 'dreamer',
      })
      expect(created.action).toBe('created')
      expect(engine.listMemories({ projectId: pid, category: 'PROJECT_RULES' })).toHaveLength(2)

      // 4. Fail-closed containsSecretPattern guard rejects credentials on write, update, and merge
      const fakeOpenAiKey = ['sk', '-prodsecret1234567890abcdef'].join('')
      const fakeGithubToken = ['ghp', '_1234567890abcdefghij1234567890'].join('')
      const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('')
      expect(() =>
        engine.writeMemory({
          projectId: pid,
          category: 'CONFIG_VALUES',
          content: `Staging secret token is ${fakeOpenAiKey} for smoke tests.`,
        }),
      ).toThrow(/secret|credential/i)
      expect(() =>
        engine.updateMemory({
          id: created.memory.id,
          projectId: pid,
          content: `Bearer key: ${fakeGithubToken}`,
        }),
      ).toThrow(/secret|credential/i)
      expect(() =>
        engine.mergeMemories({
          projectId: pid,
          targetId: canonical.id,
          sourceIds: [created.memory.id],
          mergedContent: `Merged rule containing ${fakeAwsKey} secret.`,
        }),
      ).toThrow(/secret|credential/i)

      // 5. UpdateMemory consolidation=false guard blocks >50% shrink while consolidation=true allows it
      expect(() =>
        engine.updateMemory({
          id: canonical.id,
          projectId: pid,
          content: 'Bump versions.',
          consolidation: false,
        }),
      ).toThrow(/50% shrink/i)
      const consolidated = engine.updateMemory({
        id: canonical.id,
        projectId: pid,
        content: 'Bump all 3 Bypax manifests together.',
        consolidation: true,
      })
      expect(consolidated.content).toBe('Bump all 3 Bypax manifests together.')
    } finally {
      engine.dispose()
    }
  })

  it('exports unified DEDUP_THRESHOLDS and clamps invalid/out-of-range numeric config values safely', () => {
    expect(DREAMER_LEXICAL_DEDUP_THRESHOLD).toBe(DEDUP_THRESHOLDS.nearDuplicateLexical)
    expect(DREAMER_SEMANTIC_DEDUP_THRESHOLD).toBe(DEDUP_THRESHOLDS.nearDuplicateSemantic)
    expect(DEDUP_THRESHOLDS).toEqual({
      nearDuplicateLexical: 0.58,
      nearDuplicateSemantic: 0.85,
      writeWarningNgram: 0.78,
      writeGuardLexical: 0.85,
      writeGuardSemantic: 0.92,
      baselinePromptLexical: 0.65,
      baselineRecallCosine: 0.88,
      episodeTitleJaccard: 0.72,
    })

    // Zero / negative values clamp to lower bounds instead of breaking runtime budgets or timeouts
    const lowCfg = readConfigSnapshot({
      baselineBudgetTokens: 0,
      userProfileBudgetTokens: -50,
      autoSearch: { scoreThreshold: -1, maxHints: 0, minPromptChars: 0 },
      embedding: { timeoutMs: 0 },
      decision: { timeoutMs: -100, autoSearchThreshold: 0 },
      llm: { timeoutMs: 0 },
    })
    expect(lowCfg.baselineBudgetTokens).toBe(CONFIG_BOUNDS.baselineBudgetTokens.min)
    expect(lowCfg.userProfileBudgetTokens).toBe(CONFIG_BOUNDS.userProfileBudgetTokens.min)
    expect(lowCfg.autoSearch.scoreThreshold).toBe(CONFIG_BOUNDS.autoSearchScoreThreshold.min)
    expect(lowCfg.autoSearch.maxHints).toBe(CONFIG_BOUNDS.autoSearchMaxHints.min)
    expect(lowCfg.autoSearch.minPromptChars).toBe(CONFIG_BOUNDS.autoSearchMinPromptChars.min)
    expect(lowCfg.embedding.timeoutMs).toBe(CONFIG_BOUNDS.embeddingTimeoutMs.min)
    expect(lowCfg.decision.timeoutMs).toBe(CONFIG_BOUNDS.decisionTimeoutMs.min)
    expect(lowCfg.decision.autoSearchThreshold).toBe(CONFIG_BOUNDS.decisionAutoSearchThreshold.min)
    expect(lowCfg.llm.timeoutMs).toBe(CONFIG_BOUNDS.llmTimeoutMs.min)

    // Oversized values clamp to upper bounds
    const highCfg = readConfigSnapshot({
      baselineBudgetTokens: 999_999,
      userProfileBudgetTokens: 999_999,
      autoSearch: { scoreThreshold: 2.5, maxHints: 99, minPromptChars: 999 },
      embedding: { timeoutMs: 999_999 },
      decision: { timeoutMs: 999_999, autoSearchThreshold: 5 },
      llm: { timeoutMs: 999_999 },
    })
    expect(highCfg.baselineBudgetTokens).toBe(CONFIG_BOUNDS.baselineBudgetTokens.max)
    expect(highCfg.userProfileBudgetTokens).toBe(CONFIG_BOUNDS.userProfileBudgetTokens.max)
    expect(highCfg.autoSearch.scoreThreshold).toBe(CONFIG_BOUNDS.autoSearchScoreThreshold.max)
    expect(highCfg.autoSearch.maxHints).toBe(CONFIG_BOUNDS.autoSearchMaxHints.max)
    expect(highCfg.autoSearch.minPromptChars).toBe(CONFIG_BOUNDS.autoSearchMinPromptChars.max)
    expect(highCfg.embedding.timeoutMs).toBe(CONFIG_BOUNDS.embeddingTimeoutMs.max)
    expect(highCfg.decision.timeoutMs).toBe(CONFIG_BOUNDS.decisionTimeoutMs.max)
    expect(highCfg.decision.autoSearchThreshold).toBe(CONFIG_BOUNDS.decisionAutoSearchThreshold.max)
    expect(highCfg.llm.timeoutMs).toBe(CONFIG_BOUNDS.llmTimeoutMs.max)

    // NaN and Infinity fall back to safe defaults
    const nanCfg = readConfigSnapshot({
      baselineBudgetTokens: Number.NaN,
      userProfileBudgetTokens: Number.POSITIVE_INFINITY,
      autoSearch: { scoreThreshold: Number.NaN, maxHints: Number.NEGATIVE_INFINITY, minPromptChars: Number.NaN },
      embedding: { timeoutMs: Number.NaN },
      decision: { timeoutMs: Number.NaN, autoSearchThreshold: Number.POSITIVE_INFINITY },
      llm: { timeoutMs: Number.NaN },
    })
    expect(nanCfg.baselineBudgetTokens).toBe(1000)
    expect(nanCfg.userProfileBudgetTokens).toBe(600)
    expect(nanCfg.autoSearch.scoreThreshold).toBe(DEFAULT_AUTO_SEARCH.scoreThreshold)
    expect(nanCfg.autoSearch.maxHints).toBe(DEFAULT_AUTO_SEARCH.maxHints)
    expect(nanCfg.autoSearch.minPromptChars).toBe(DEFAULT_AUTO_SEARCH.minPromptChars)
    expect(nanCfg.embedding.timeoutMs).toBe(DEFAULT_EMBEDDING.timeoutMs)
    expect(nanCfg.decision.timeoutMs).toBe(DEFAULT_DECISION.timeoutMs)
    expect(nanCfg.decision.autoSearchThreshold).toBe(DEFAULT_DECISION.autoSearchThreshold)
    expect(nanCfg.llm.timeoutMs).toBe(DEFAULT_LLM.timeoutMs)

    expect(normalizeSharedLlmConfig({ timeoutMs: -5 }).timeoutMs).toBe(CONFIG_BOUNDS.llmTimeoutMs.min)
    expect(normalizeSharedLlmConfig({ timeoutMs: Number.NaN }).timeoutMs).toBe(DEFAULT_LLM.timeoutMs)
  })

  it('keeps runDoctor() and ctx_status strictly read-only by default and repairs FTS/leases only when repair=true', async () => {
    const dir = makeTempDir('dmm-doctor-ro-')
    const dbPath = join(dir, 'memory.db')
    const engine = new MemoryEngine({ dbPath })
    try {
      const pid = 'proj-doc-ro'
      engine.upsertProject(pid, 'DocRo', dir)
      const mem = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Read-only doctor diagnostics must never trigger writes.',
        importance: 80,
      }).memory

      // Introduce an FTS inconsistency and an expired lease directly
      engine.storage.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(mem.id)
      const past = Date.now() - 10_000
      engine.storage.db
        .prepare('INSERT INTO leases (lease_key, owner_id, owner_pid, expires_at, heartbeat_at) VALUES (?, ?, ?, ?, ?)')
        .run('dream:stale-ro-test', 'stale-owner', process.pid, past, past)

      const revBefore = engine.storage.getDataRevision()

      // 1. Default runDoctor() and ctx_status detect mismatch without mutating DB
      const roDoc = engine.runDoctor()
      expect(roDoc.ok).toBe(false)
      expect(roDoc.ftsConsistent).toBe(false)
      expect(roDoc.staleLeasesCleaned).toBe(0)
      expect(roDoc.warnings.some(w => w.includes('memory_fts index mismatch'))).toBe(true)
      expect(roDoc.warnings.some(w => w.includes('stale lease'))).toBe(true)
      expect(engine.storage.getDataRevision()).toBe(revBefore)
      expect(
        (engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM memory_fts').get() as { cnt: number }).cnt,
      ).toBe(0)

      const statusRes = await executeCtxStatus(engine, { project_id: pid }, { defaultCwd: dir })
      expect(statusRes.ok).toBe(true)
      expect((statusRes.data['doctor'] as { ftsConsistent: boolean }).ftsConsistent).toBe(false)
      expect(engine.storage.getDataRevision()).toBe(revBefore)

      // 2. Read-only SQLite connection can run runDoctor() without throwing SQLITE_READONLY
      const roEngine = new MemoryEngine({ dbPath }, { readOnly: true })
      try {
        const roConnDoc = roEngine.maintenance.runDoctor({ repair: true })
        expect(roConnDoc.ok).toBe(false)
        expect(roConnDoc.ftsConsistent).toBe(false)
      } finally {
        roEngine.dispose()
      }

      // 3. Explicit repair=true (via MaintenanceService or RPC doctor) repairs FTS and cleans stale leases
      const sig = new AbortController().signal
      const rpcRepaired = await dispatchMagicMemoryAction(engine, 'doctor', { repair: true }, sig)
      expect(rpcRepaired.ok).toBe(true)
      if (rpcRepaired.ok) {
        const repairedDoc = rpcRepaired.value as { ok: boolean; ftsConsistent: boolean; staleLeasesCleaned: number; warnings: string[] }
        expect(repairedDoc.ftsConsistent).toBe(true)
        expect(repairedDoc.staleLeasesCleaned).toBe(1)
        expect(repairedDoc.warnings.some(w => w.includes('Rebuilt memory_fts index'))).toBe(true)
      }

      // 4. Subsequent read-only doctor check is completely clean
      const cleanDoc = engine.runDoctor()
      expect(cleanDoc.ok).toBe(true)
      expect(cleanDoc.ftsConsistent).toBe(true)
      expect(cleanDoc.warnings).toEqual([])
    } finally {
      engine.dispose()
    }
  })
})
