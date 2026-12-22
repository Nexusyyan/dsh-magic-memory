import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  dispatchMagicMemoryAction,
  executeCtxMemory,
  LATEST_SUPPORTED_VERSION,
  MemoryEngine,
  type FetchLike,
  type MemoryHistoryResponse,
} from '../src/index.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-rev-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEngine(dbPath = ':memory:', fetchImpl?: FetchLike): MemoryEngine {
  const eng = new MemoryEngine({ dbPath }, { defaultHarness: 'agy', fetchImpl })
  engines.push(eng)
  return eng
}

function jsonResponse(body: unknown, status = 200, statusText = 'OK') {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => raw,
  }
}

afterEach(() => {
  while (engines.length > 0) {
    try { engines.pop()?.dispose() } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Schema v5 migration & atomic memory_revisions ledger', () => {
  it('migrates a populated v4 database losslessly to v5 and supports reverting pre-v5 edits via target="before"', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'legacy-v4.db')
    const now = Date.now() - 60_000

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE projects (project_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, canonical_root TEXT NOT NULL, last_active_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL, content TEXT NOT NULL,
        content_hash TEXT NOT NULL, search_tokens TEXT NOT NULL, importance INTEGER NOT NULL DEFAULT 50,
        scope TEXT NOT NULL DEFAULT 'project', status TEXT NOT NULL DEFAULT 'active', source_kind TEXT NOT NULL DEFAULT 'agent',
        source_session_id TEXT, source_harness TEXT NOT NULL DEFAULT 'dsh', backing_files_json TEXT NOT NULL DEFAULT '[]',
        mapping_origin TEXT NOT NULL DEFAULT 'unmapped', verification_state TEXT NOT NULL DEFAULT 'unverified',
        last_verified_at INTEGER, retrieval_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        superseded_by_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE memory_fts USING fts5(search_tokens, category UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE session_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
        status TEXT NOT NULL DEFAULT 'active', start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, episode_type TEXT NOT NULL DEFAULT 'work',
        importance INTEGER NOT NULL DEFAULT 50, title TEXT NOT NULL, summary TEXT NOT NULL, key_decisions_json TEXT NOT NULL DEFAULT '[]',
        search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE episode_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE session_highlights (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
        seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, seq)
      );
      CREATE VIRTUAL TABLE session_highlights_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE memory_embeddings (
        target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, provider_model TEXT NOT NULL, content_hash TEXT NOT NULL,
        dims INTEGER NOT NULL, vector_blob BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id)
      );
      CREATE TABLE vector_index_jobs (
        target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, op TEXT NOT NULL DEFAULT 'upsert', content_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
        last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id)
      );
      CREATE TABLE session_memory_state (
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh', is_subagent INTEGER NOT NULL DEFAULT 0,
        baseline_injected_at INTEGER, baseline_max_memory_id INTEGER NOT NULL DEFAULT 0, injected_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        hinted_keys_json TEXT NOT NULL DEFAULT '[]', last_compaction_seq INTEGER NOT NULL DEFAULT -1, last_extracted_seq INTEGER NOT NULL DEFAULT -1,
        last_user_input_hash TEXT, last_transcript_line INTEGER NOT NULL DEFAULT 0, total_steps INTEGER NOT NULL DEFAULT 0,
        defer_steps INTEGER NOT NULL DEFAULT 0, reanchor_count INTEGER NOT NULL DEFAULT 0, auto_search_hits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE turn_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, content_hash TEXT NOT NULL UNIQUE, source_harness TEXT NOT NULL, project_id TEXT NOT NULL,
        session_id TEXT NOT NULL, event_id TEXT, user_prompt TEXT NOT NULL, assistant_response TEXT NOT NULL, tool_summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending', batch_id TEXT, lease_token TEXT, lease_expires_at INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0,
        error TEXT, extracted_summary TEXT, created_at INTEGER NOT NULL, processed_at INTEGER
      );
      CREATE TABLE leases (lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, expires_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
      CREATE TABLE dream_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_name TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
        summary TEXT NOT NULL, items_processed INTEGER NOT NULL DEFAULT 0, mutations_applied INTEGER NOT NULL DEFAULT 0, model_used TEXT,
        failure_class TEXT, error_message TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL
      );
      CREATE TABLE dream_task_schedule (
        project_id TEXT NOT NULL, task_name TEXT NOT NULL, last_run_at INTEGER, next_due_at INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_status TEXT NOT NULL DEFAULT 'never', last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, task_name)
      );
      CREATE TABLE plugin_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `)
    raw.prepare('INSERT INTO schema_meta VALUES (1, 4, ?)').run(now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('__global__', 'Global User Profile', '', now, now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('git:v4proj0000000001', 'V4Repo', '/work/v4', now, now)
    raw.prepare(
      `INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, source_kind, source_harness, created_at, updated_at)
       VALUES ('git:v4proj0000000001', 'ARCHITECTURE', 'Original v4 memory content before upgrade.', 'v4-hash', 'original memory content before upgrade', 82, 'project', 'active', 'agent', 'dsh', ?, ?)`,
    ).run(now, now)
    raw.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (1, ?, ?, ?)').run(
      'original memory content before upgrade',
      'ARCHITECTURE',
      'git:v4proj0000000001',
    )
    raw.close()

    const engine = makeEngine(dbPath)
    expect(LATEST_SUPPORTED_VERSION).toBe(6)
    expect(engine.storage.schemaVersion).toBe(6)
    expect(engine.storage.getCurrentSchemaVersion()).toBe(6)

    const indexes = engine.storage.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map(r => String(r['name']))
    expect(indexes).toContain('idx_memory_revisions_mem')
    expect(indexes).toContain('idx_memory_revisions_project_time')

    const legacy = engine.getMemory(1)!
    expect(legacy.content).toBe('Original v4 memory content before upgrade.')
    expect(legacy.conflictWithId).toBeNull()
    expect(legacy.conflictReason).toBeNull()
    expect(engine.listMemoryRevisions(1)).toHaveLength(0)

    engine.updateMemory({
      id: 1,
      projectId: 'git:v4proj0000000001',
      content: 'Dreamer rewritten v5 memory content.',
      actor: {
        actorKind: 'dreamer',
        actorHarness: 'agy',
        actorModel: 'agy-acp/gemini-helium-high',
        dreamRunId: 42,
        reason: 'curate rewrite',
      },
    })

    const revs = engine.listMemoryRevisions(1)
    expect(revs).toHaveLength(1)
    expect(revs[0]!.version).toBe(1)
    expect(revs[0]!.op).toBe('update')
    expect(revs[0]!.prevContent).toBe('Original v4 memory content before upgrade.')
    expect(revs[0]!.nextContent).toBe('Dreamer rewritten v5 memory content.')
    expect(revs[0]!.actorKind).toBe('dreamer')
    expect(revs[0]!.actorModel).toBe('agy-acp/gemini-helium-high')
    expect(revs[0]!.dreamRunId).toBe(42)

    const reverted = engine.revertMemory({
      id: 1,
      revisionId: revs[0]!.id,
      target: 'before',
      projectId: 'git:v4proj0000000001',
      actor: { actorKind: 'user', actorHarness: 'agy', reason: 'undo bad rewrite' },
    })
    expect(reverted.content).toBe('Original v4 memory content before upgrade.')
    expect(engine.listMemoryRevisions(1).map(r => r.op)).toEqual(['revert', 'update'])
    expect(engine.runDoctor().ok).toBe(true)
  })

  it('records atomic revisions for create, update, archive, restore, merge, and migrates revisions on mergeProject', () => {
    const engine = makeEngine()
    const pid = 'proj-ledger'
    const pidTarget = 'proj-ledger-target'
    engine.upsertProject(pid, 'LedgerRepo', '/work/ledger')
    engine.upsertProject(pidTarget, 'LedgerTarget', '/work/ledger-target')

    // 1. Create (records v1) + exact deduplicate (adds zero revisions)
    const created = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Use strict WAL transactions for all SQLite writes.',
      importance: 75,
      sourceKind: 'agent',
      sourceHarness: 'agy',
      sourceSessionId: 'sess-1',
    })
    expect(created.action).toBe('created')
    const memA = created.memory

    const dedup = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Use strict WAL transactions for all SQLite writes.',
      importance: 80,
    })
    expect(dedup.action).toBe('deduplicated')
    expect(engine.listMemoryRevisions(memA.id)).toHaveLength(1)
    expect(engine.listMemoryRevisions(memA.id)[0]!.op).toBe('create')
    expect(engine.listMemoryRevisions(memA.id)[0]!.prevContent).toBeNull()
    expect(engine.listMemoryRevisions(memA.id)[0]!.nextContent).toBe(memA.content)
    expect(engine.listMemoryRevisions(memA.id)[0]!.sessionId).toBe('sess-1')

    // 2. Update records full before/after diff + actor
    engine.updateMemory({
      id: memA.id,
      projectId: pid,
      content: 'Use BEGIN IMMEDIATE WAL transactions for all SQLite mutations.',
      importance: 88,
      pinned: true,
      actor: { actorKind: 'user', actorHarness: 'dsh', reason: 'clarify isolation' },
    })
    const afterUpdate = engine.listMemoryRevisions(memA.id)
    expect(afterUpdate[0]!.version).toBe(2)
    expect(afterUpdate[0]!.op).toBe('update')
    expect(afterUpdate[0]!.prevImportance).toBe(80)
    expect(afterUpdate[0]!.nextImportance).toBe(88)
    expect(afterUpdate[0]!.prevPinned).toBe(false)
    expect(afterUpdate[0]!.nextPinned).toBe(true)
    expect(afterUpdate[0]!.reason).toBe('clarify isolation')

    // 3. Archive persists reason and removes from FTS + marks vector delete
    engine.archiveMemory(memA.id, pid, 'superseded by newer policy', false, {
      actorKind: 'user',
      actorHarness: 'dsh',
    })
    const ftsAfterArchive = engine.storage.db
      .prepare('SELECT COUNT(*) AS cnt FROM memory_fts WHERE rowid = ?')
      .get(memA.id) as { cnt: number }
    expect(ftsAfterArchive.cnt).toBe(0)
    const afterArchive = engine.listMemoryRevisions(memA.id)
    expect(afterArchive[0]!.op).toBe('archive')
    expect(afterArchive[0]!.prevStatus).toBe('active')
    expect(afterArchive[0]!.nextStatus).toBe('archived')
    expect(afterArchive[0]!.reason).toBe('superseded by newer policy')

    // 4. Restore blocks duplicate active memory, then succeeds once duplicate is removed
    const dupActive = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Use BEGIN IMMEDIATE WAL transactions for all SQLite mutations.',
      importance: 70,
    }).memory
    expect(() => engine.restoreMemory(memA.id, pid)).toThrow(/Duplicate active memory/i)

    engine.archiveMemory(dupActive.id, pid, 'remove temp dup')
    const restored = engine.restoreMemory(memA.id, pid, false, {
      actorKind: 'user',
      actorHarness: 'agy',
      reason: 'keep original pinned record',
    })
    expect(restored.status).toBe('active')
    expect(restored.supersededById).toBeNull()
    expect(engine.listMemoryRevisions(memA.id)[0]!.op).toBe('restore')
    expect(engine.listMemoryRevisions(memA.id)[0]!.reason).toBe('keep original pinned record')

    // 5. Merge records revisions on BOTH target (with sourceIds) and superseded source
    const memB = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'SQLite busy_timeout must be 5000ms before running schema checks.',
      importance: 72,
    }).memory
    const merged = engine.mergeMemories({
      projectId: pid,
      targetId: memA.id,
      sourceIds: [memB.id],
      mergedContent: 'Use BEGIN IMMEDIATE WAL transactions with busy_timeout=5000ms for all SQLite writes.',
      actor: {
        actorKind: 'dreamer',
        actorHarness: 'agy',
        actorModel: 'http/gpt-4.1',
        reason: 'consolidate sqlite constraints',
      },
    })
    expect(merged.id).toBe(memA.id)

    const targetHistory = engine.getMemoryHistory(memA.id)!
    expect(targetHistory.revisions[0]!.op).toBe('merge')
    expect(targetHistory.revisions[0]!.sourceIds).toEqual([memB.id])
    expect(targetHistory.revisions[0]!.actorModel).toBe('http/gpt-4.1')
    expect(targetHistory.supersededSources.map(s => s.id)).toEqual([memB.id])
    expect(targetHistory.supersededBy).toBeNull()

    const sourceHistory = engine.getMemoryHistory(memB.id)!
    expect(sourceHistory.memory.status).toBe('superseded')
    expect(sourceHistory.memory.supersededById).toBe(memA.id)
    expect(sourceHistory.supersededBy?.id).toBe(memA.id)
    expect(sourceHistory.revisions[0]!.op).toBe('merge')
    expect(sourceHistory.revisions[0]!.prevStatus).toBe('active')
    expect(sourceHistory.revisions[0]!.nextStatus).toBe('superseded')
    expect(sourceHistory.revisions[0]!.reason).toContain(`#${memA.id}`)

    // 6. mergeProject moves memory_revisions.project_id to target project
    const beforeRecent = engine.listRecentRevisions(pid, 50)
    expect(beforeRecent.length).toBeGreaterThanOrEqual(7)
    engine.mergeProject(pid, pidTarget)
    expect(engine.listRecentRevisions(pid, 50)).toHaveLength(0)
    expect(engine.listRecentRevisions(pidTarget, 50).length).toBe(beforeRecent.length)
  })

  it('supports revertMemory (before/after + guards) and unmergeMemory (with active duplicate protection)', () => {
    const engine = makeEngine()
    const pid = 'proj-revert'
    engine.upsertProject(pid, 'RevertRepo', '/work/revert')

    const m1 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Version one architecture note for daemon gateway.',
      importance: 70,
    }).memory
    const m2 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Separate architecture note about hook socket transport.',
      importance: 72,
    }).memory

    const revCreate = engine.listMemoryRevisions(m1.id)[0]!
    expect(() =>
      engine.revertMemory({ id: m1.id, revisionId: revCreate.id, target: 'before', projectId: pid }),
    ).toThrow(/no snapshot exists/i)

    const revOther = engine.listMemoryRevisions(m2.id)[0]!
    expect(() =>
      engine.revertMemory({ id: m1.id, revisionId: revOther.id, target: 'after', projectId: pid }),
    ).toThrow(/does not belong/i)

    engine.updateMemory({
      id: m1.id,
      projectId: pid,
      content: 'Version two architecture note for daemon gateway.',
      importance: 85,
    })
    const revUpdate = engine.listMemoryRevisions(m1.id)[0]!
    engine.archiveMemory(m1.id, pid, 'accidental archive')
    const revArchive = engine.listMemoryRevisions(m1.id)[0]!

    // Revert archive via target="before" brings memory back to active + FTS + upsert vector job
    const unarchived = engine.revertMemory({
      id: m1.id,
      revisionId: revArchive.id,
      target: 'before',
      projectId: pid,
    })
    expect(unarchived.status).toBe('active')
    expect(unarchived.content).toBe('Version two architecture note for daemon gateway.')
    const ftsActive = engine.storage.db
      .prepare('SELECT COUNT(*) AS cnt FROM memory_fts WHERE rowid = ?')
      .get(m1.id) as { cnt: number }
    expect(ftsActive.cnt).toBe(1)

    // Revert to v1 via target="after"
    const rolledBack = engine.revertMemory({
      id: m1.id,
      revisionId: revCreate.id,
      target: 'after',
      projectId: pid,
    })
    expect(rolledBack.content).toBe('Version one architecture note for daemon gateway.')
    expect(rolledBack.importance).toBe(70)
    expect(engine.listMemoryRevisions(m1.id)[0]!.op).toBe('revert')

    // Revert to revUpdate via target="after"
    const reapplied = engine.revertMemory({
      id: m1.id,
      revisionId: revUpdate.id,
      target: 'after',
      projectId: pid,
    })
    expect(reapplied.content).toBe('Version two architecture note for daemon gateway.')

    // Unmerge fails on active memory
    expect(() => engine.unmergeMemory({ sourceId: m2.id, projectId: pid })).toThrow(/not superseded/i)

    // Merge m2 into m1, then test unmerge duplicate guard + clean unmerge
    engine.mergeMemories({
      projectId: pid,
      targetId: m1.id,
      sourceIds: [m2.id],
      mergedContent: 'Combined daemon gateway and hook socket architecture note.',
    })
    expect(engine.getMemory(m2.id)?.status).toBe('superseded')

    const collider = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Separate architecture note about hook socket transport.',
    }).memory
    expect(() => engine.unmergeMemory({ sourceId: m2.id, projectId: pid })).toThrow(/Duplicate active memory/i)

    engine.archiveMemory(collider.id, pid, 'clear collision')
    const unmerged = engine.unmergeMemory({
      sourceId: m2.id,
      projectId: pid,
      actor: { actorKind: 'user', actorHarness: 'agy', reason: 'restore distinct note' },
    })
    expect(unmerged.status).toBe('active')
    expect(unmerged.supersededById).toBeNull()
    const unmergeRev = engine.listMemoryRevisions(m2.id)[0]!
    expect(unmergeRev.op).toBe('unmerge')
    expect(unmergeRev.sourceIds).toEqual([m1.id])
    expect(unmergeRev.reason).toBe('restore distinct note')
    expect(engine.runDoctor().ok).toBe(true)
  })

  it('implements all 4 resolveConflict flows and verificationState="needs_review" filtering', () => {
    const engine = makeEngine()
    const pid = 'proj-conflict'
    engine.upsertProject(pid, 'ConflictRepo', '/work/conflict')

    const makePair = (suffix: string) => {
      const a = engine.writeMemory({
        projectId: pid,
        category: 'CONFIG_VALUES',
        content: `Service port ${suffix} is 8080.`,
        importance: 70,
      }).memory
      const b = engine.writeMemory({
        projectId: pid,
        category: 'CONFIG_VALUES',
        content: `Service port ${suffix} is 9090.`,
        importance: 75,
      }).memory
      engine.updateMemoryMetadata(a.id, {
        verificationState: 'conflict',
        lastVerifiedAt: null,
        conflictWithId: b.id,
        conflictReason: `contradicts #${b.id}`,
      })
      engine.updateMemoryMetadata(b.id, {
        verificationState: 'conflict',
        lastVerifiedAt: null,
        conflictWithId: a.id,
        conflictReason: `contradicts #${a.id}`,
      })
      return { a, b }
    }

    const staleMem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Legacy staging host was old-staging.internal.',
    }).memory
    const prevUpdatedAt = staleMem.updatedAt
    const staleUpdated = engine.updateMemoryMetadata(staleMem.id, {
      verificationState: 'stale',
      lastVerifiedAt: prevUpdatedAt,
    })!
    expect(staleUpdated.updatedAt).toBe(prevUpdatedAt)

    // 1. keep_current
    const p1 = makePair('alpha')
    const needsReview = engine.listMemories({ projectId: pid, verificationState: 'needs_review' })
    expect(needsReview.map(m => m.id)).toEqual(expect.arrayContaining([staleMem.id, p1.a.id, p1.b.id]))
    expect(engine.getMemoryHistory(p1.a.id)?.conflictCounterpart?.id).toBe(p1.b.id)

    const resKeepCurrent = engine.resolveConflict({
      id: p1.a.id,
      resolution: 'keep_current',
      projectId: pid,
      actor: { actorKind: 'user', actorHarness: 'agy', reason: '8080 is canonical' },
    })
    expect(resKeepCurrent.memory.status).toBe('active')
    expect(resKeepCurrent.memory.verificationState).toBe('verified')
    expect(resKeepCurrent.memory.lastVerifiedAt).toBeGreaterThanOrEqual(resKeepCurrent.memory.updatedAt)
    expect(resKeepCurrent.memory.conflictWithId).toBeNull()
    expect(resKeepCurrent.memory.conflictReason).toBeNull()
    expect(resKeepCurrent.counterpart?.status).toBe('archived')
    expect(resKeepCurrent.counterpart?.verificationState).toBe('unverified')
    expect(resKeepCurrent.counterpart?.conflictWithId).toBeNull()
    expect(resKeepCurrent.counterpart?.conflictReason).toBeNull()
    expect(engine.listMemoryRevisions(p1.a.id)[0]!.op).toBe('resolve_conflict')
    expect(engine.listMemoryRevisions(p1.b.id)[0]!.op).toBe('resolve_conflict')

    // 2. keep_counterpart
    const p2 = makePair('beta')
    const resKeepCounterpart = engine.resolveConflict({
      id: p2.a.id,
      resolution: 'keep_counterpart',
      projectId: pid,
      actor: { actorKind: 'user', actorHarness: 'dsh' },
    })
    expect(resKeepCounterpart.memory.status).toBe('archived')
    expect(resKeepCounterpart.memory.verificationState).toBe('unverified')
    expect(resKeepCounterpart.memory.conflictWithId).toBeNull()
    expect(resKeepCounterpart.counterpart?.status).toBe('active')
    expect(resKeepCounterpart.counterpart?.verificationState).toBe('verified')
    expect(resKeepCounterpart.counterpart?.conflictWithId).toBeNull()
    expect(engine.listMemoryRevisions(p2.a.id)[0]!.op).toBe('resolve_conflict')
    expect(engine.listMemoryRevisions(p2.b.id)[0]!.op).toBe('resolve_conflict')

    // keep_counterpart fails when no counterpart is linked
    expect(() =>
      engine.resolveConflict({ id: staleMem.id, resolution: 'keep_counterpart', projectId: pid }),
    ).toThrow(/no linked conflict counterpart/i)

    // 3. archive_current
    const p3 = makePair('gamma')
    const resArchive = engine.resolveConflict({
      id: p3.a.id,
      resolution: 'archive_current',
      projectId: pid,
    })
    expect(resArchive.memory.status).toBe('archived')
    expect(resArchive.memory.verificationState).toBe('unverified')
    expect(resArchive.memory.conflictWithId).toBeNull()
    expect(resArchive.counterpart?.status).toBe('active')
    expect(resArchive.counterpart?.verificationState).toBe('unverified')
    expect(resArchive.counterpart?.conflictWithId).toBeNull()
    expect(resArchive.counterpart?.conflictReason).toBeNull()

    // 4. mark_verified
    const p4 = makePair('delta')
    const resVerified = engine.resolveConflict({
      id: p4.a.id,
      resolution: 'mark_verified',
      projectId: pid,
    })
    expect(resVerified.memory.status).toBe('active')
    expect(resVerified.memory.verificationState).toBe('verified')
    expect(resVerified.memory.conflictWithId).toBeNull()
    expect(resVerified.counterpart?.status).toBe('active')
    expect(resVerified.counterpart?.verificationState).toBe('verified')
    expect(resVerified.counterpart?.conflictWithId).toBeNull()

    // Verify FTS stays consistent across all conflict archives
    expect(engine.runDoctor().ok).toBe(true)
  })

  it('wires RPC dispatcher actions (history, revert, unmerge, resolveConflict, verificationState filter) and ctx_memory history/revert + write-gate conflict linkage', async () => {
    const dir = makeTempDir('mm-rpc-tools-')
    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { questions: Record<string, unknown> }
      const answers: Record<string, unknown> = {}
      for (const key of Object.keys(body.questions)) {
        if (key === 'quality') {
          answers[key] = {
            type: 'choice',
            choice: 'keep',
            confidence: 0.91,
            probabilities: { keep: 0.91, duplicate: 0.03, noise: 0.03, sensitive: 0.03 },
          }
        } else if (key === 'conflict') {
          answers[key] = {
            type: 'choice',
            choice: 'conflict',
            confidence: 0.94,
            probabilities: { conflict: 0.94, compatible: 0.06 },
          }
        } else {
          answers[key] = {
            type: 'choice',
            choice: 'contradicts',
            confidence: 0.93,
            probabilities: { contradicts: 0.93, supersedes: 0.04, compatible: 0.03 },
          }
        }
      }
      return jsonResponse({ answers, usage: { totalInputTokens: 64 } })
    }

    const engine = makeEngine(join(dir, 'memory.db'), mockFetch)
    const proj = await engine.resolveAndRegisterProject(dir)
    const sig = new AbortController().signal

    // 1. RPC create -> update -> history -> revert
    const createdRpc = await dispatchMagicMemoryAction(
      engine,
      'memories.create',
      {
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Run vitest before releasing builds.',
        sessionId: 'ui-sess-1',
      },
      sig,
      { defaultHarness: 'dsh' },
    )
    expect(createdRpc.ok).toBe(true)
    const createdId = ((createdRpc as { ok: true; value: { memory: { id: number } } }).value).memory.id

    const updatedRpc = await dispatchMagicMemoryAction(
      engine,
      'memories.update',
      {
        id: createdId,
        projectId: proj.projectId,
        content: 'Run targeted vitest and typecheck before releasing builds.',
        reason: 'strengthen gate',
        sessionId: 'ui-sess-1',
      },
      sig,
      { defaultHarness: 'dsh' },
    )
    expect(updatedRpc.ok).toBe(true)

    const histRpc = await dispatchMagicMemoryAction(engine, 'memories.history', { id: createdId }, sig)
    expect(histRpc.ok).toBe(true)
    const hist = (histRpc as { ok: true; value: MemoryHistoryResponse }).value
    expect(hist.revisions).toHaveLength(2)
    expect(hist.revisions[0]!.op).toBe('update')
    expect(hist.revisions[0]!.actorKind).toBe('user')
    expect(hist.revisions[0]!.actorHarness).toBe('dsh')
    expect(hist.revisions[0]!.sessionId).toBe('ui-sess-1')
    expect(hist.revisions[0]!.reason).toBe('strengthen gate')
    expect(hist.revisions[1]!.op).toBe('create')

    const revertRpc = await dispatchMagicMemoryAction(
      engine,
      'memories.revert',
      {
        id: createdId,
        revisionId: hist.revisions[0]!.id,
        target: 'before',
        projectId: proj.projectId,
        reason: 'revert from UI',
      },
      sig,
      { defaultHarness: 'dsh' },
    )
    expect(revertRpc.ok).toBe(true)
    expect(engine.getMemory(createdId)?.content).toBe('Run vitest before releasing builds.')

    // 2. ctx_memory write + merge + history (including search-only subagent) + revert + RPC unmerge
    const w2 = await executeCtxMemory(
      engine,
      {
        action: 'write',
        category: 'PROJECT_RULES',
        content: 'Always verify lockfile integrity before tagging.',
        session_id: 'agent-sess-9',
        reason: 'capture release rule',
      },
      { defaultCwd: dir, sourceHarness: 'mcp' },
    )
    expect(w2.ok).toBe(true)
    const id2 = (w2.data['memory'] as { id: number }).id

    const mergeRes = await executeCtxMemory(
      engine,
      {
        action: 'merge',
        id: createdId,
        source_ids: [id2],
        content: 'Run vitest and verify lockfile integrity before tagging releases.',
        session_id: 'agent-sess-9',
        reason: 'combine release rules',
      },
      { defaultCwd: dir, sourceHarness: 'mcp' },
    )
    expect(mergeRes.ok).toBe(true)

    // Subagent in search-only mode can call history, but NOT revert
    const subHist = await executeCtxMemory(
      engine,
      { action: 'history', id: createdId },
      { defaultCwd: dir, sourceHarness: 'mcp', isSubagent: true },
    )
    expect(subHist.ok).toBe(true)
    expect((subHist.data['supersededSources'] as Array<{ id: number }>).map(s => s.id)).toEqual([id2])

    const latestRevId = (subHist.data['revisions'] as Array<{ id: number }>)[0]!.id
    const subRevertBlocked = await executeCtxMemory(
      engine,
      { action: 'revert', id: createdId, revision_id: latestRevId, revert_target: 'before' },
      { defaultCwd: dir, sourceHarness: 'mcp', isSubagent: true },
    )
    expect(subRevertBlocked.ok).toBe(false)

    // Main agent revert succeeds and records actorKind='agent'
    const agentRevert = await executeCtxMemory(
      engine,
      {
        action: 'revert',
        id: createdId,
        revision_id: latestRevId,
        revert_target: 'before',
        session_id: 'agent-sess-9',
        reason: 'undo merge text',
      },
      { defaultCwd: dir, sourceHarness: 'mcp' },
    )
    expect(agentRevert.ok).toBe(true)
    expect(engine.getMemory(createdId)?.content).toBe('Run vitest before releasing builds.')
    const latestAgentRev = engine.listMemoryRevisions(createdId)[0]!
    expect(latestAgentRev.op).toBe('revert')
    expect(latestAgentRev.actorKind).toBe('agent')
    expect(latestAgentRev.actorHarness).toBe('mcp')

    // RPC unmerge restores id2
    const unmergeRpc = await dispatchMagicMemoryAction(
      engine,
      'memories.unmerge',
      { id: id2, projectId: proj.projectId, reason: 'keep separate' },
      sig,
      { defaultHarness: 'agy' },
    )
    expect(unmergeRpc.ok).toBe(true)
    expect(engine.getMemory(id2)?.status).toBe('active')

    // 3. Write-gate conflict detection sets conflictWithId + conflictReason, visible in RPC needs_review and resolvable via RPC
    await engine.updateSettings({
      decision: {
        mode: 'active',
        endpoint: 'https://decision.example.test',
        model: 'gemini-decision-2',
        apiKey: 'dec-test-key',
      },
    })
    const existingCfg = engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Primary daemon listens on port 19456.',
      importance: 75,
    }).memory

    const conflictingWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        category: 'CONFIG_VALUES',
        content: 'Primary daemon now listens on port 28000 instead.',
      },
      { defaultCwd: dir, sourceHarness: 'mcp' },
    )
    expect(conflictingWrite.ok).toBe(true)
    const newCfgId = (conflictingWrite.data['memory'] as { id: number }).id
    const flagged = engine.getMemory(existingCfg.id)!
    expect(flagged.verificationState).toBe('conflict')
    expect(flagged.conflictWithId).toBe(newCfgId)
    expect(flagged.conflictReason).toBe('contradicts')

    const listNeedsReviewRpc = await dispatchMagicMemoryAction(
      engine,
      'memories.list',
      { projectId: proj.projectId, verificationState: 'needs_review' },
      sig,
    )
    expect(listNeedsReviewRpc.ok).toBe(true)
    const flaggedIds = ((listNeedsReviewRpc as { ok: true; value: { memories: Array<{ id: number }> } }).value).memories.map(m => m.id)
    expect(flaggedIds).toContain(existingCfg.id)

    const resolveRpc = await dispatchMagicMemoryAction(
      engine,
      'memories.resolveConflict',
      { id: existingCfg.id, resolution: 'keep_counterpart', projectId: proj.projectId },
      sig,
      { defaultHarness: 'agy' },
    )
    expect(resolveRpc.ok).toBe(true)
    expect(engine.getMemory(existingCfg.id)?.status).toBe('archived')
    expect(engine.getMemory(newCfgId)?.verificationState).toBe('verified')
    expect(engine.getMemory(existingCfg.id)?.conflictWithId).toBeNull()
  })

  it('serves read-only revisions.recent RPC with project scoping, allProjects wildcard, and default/clamped limits', async () => {
    const engine = makeEngine()
    const sig = new AbortController().signal
    engine.upsertProject('proj-alpha', 'Alpha', '/alpha')
    engine.upsertProject('proj-beta', 'Beta', '/beta')

    for (let i = 0; i < 40; i++) {
      engine.writeMemory({
        projectId: 'proj-alpha',
        category: 'CONFIG_VALUES',
        content: `Alpha configuration key-${i} value=${i * 10}.`,
        importance: 70,
      })
    }
    for (let i = 0; i < 75; i++) {
      engine.writeMemory({
        projectId: 'proj-beta',
        category: 'CONFIG_VALUES',
        content: `Beta configuration key-${i} value=${i * 20}.`,
        importance: 70,
      })
    }

    const revBefore = engine.storage.getDataRevision()

    // 1. Default limit = 30 across all projects when projectId is omitted
    const defaultAll = await dispatchMagicMemoryAction(engine, 'revisions.recent', {}, sig)
    expect(defaultAll.ok).toBe(true)
    if (defaultAll.ok) {
      const { revisions } = defaultAll.value as { revisions: Array<{ projectId: string; id: number }> }
      expect(revisions).toHaveLength(30)
      expect(revisions[0]!.id).toBeGreaterThan(revisions[revisions.length - 1]!.id)
    }

    // 2. Project-scoped query filters strictly to that project
    const alphaOnly = await dispatchMagicMemoryAction(
      engine,
      'revisions.recent',
      { projectId: 'proj-alpha', limit: 50 },
      sig,
    )
    expect(alphaOnly.ok).toBe(true)
    if (alphaOnly.ok) {
      const { revisions } = alphaOnly.value as { revisions: Array<{ projectId: string }> }
      expect(revisions).toHaveLength(40)
      expect(revisions.every(r => r.projectId === 'proj-alpha')).toBe(true)
    }

    // 3. allProjects=true overrides projectId and caps limit at 100
    const cappedAll = await dispatchMagicMemoryAction(
      engine,
      'revisions.recent',
      { projectId: 'proj-alpha', allProjects: true, limit: 500 },
      sig,
    )
    expect(cappedAll.ok).toBe(true)
    if (cappedAll.ok) {
      const { revisions } = cappedAll.value as { revisions: Array<{ projectId: string }> }
      expect(revisions).toHaveLength(100)
      expect(revisions.some(r => r.projectId === 'proj-alpha')).toBe(true)
      expect(revisions.some(r => r.projectId === 'proj-beta')).toBe(true)
    }

    // 4. Wildcard projectId="*" and lower bound clamp (limit <= 0 -> 1)
    const wildcardOne = await dispatchMagicMemoryAction(
      engine,
      'revisions.recent',
      { projectId: '*', limit: 0 },
      sig,
    )
    expect(wildcardOne.ok).toBe(true)
    if (wildcardOne.ok) {
      const { revisions } = wildcardOne.value as { revisions: Array<{ projectId: string }> }
      expect(revisions).toHaveLength(1)
    }

    // 5. Strictly read-only: zero DB revision bumps
    expect(engine.storage.getDataRevision()).toBe(revBefore)
  })
})
