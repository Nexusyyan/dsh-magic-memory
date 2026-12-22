import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { runHousekeep } from '../src/background/dreamer-tasks.js'
import {
  MAX_SESSION_COOLDOWN_ENTRIES,
  SessionExtractor,
  formatTranscriptEntries,
  truncateEntryHeadTail,
} from '../src/background/extractor.js'
import { QueueWorker } from '../src/background/queue-worker.js'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { handleAgyHookEvent } from '../src/hooks/agy-hook-handler.js'
import {
  ProviderCircuitBreaker,
  buildAndCommitBaseline,
  runAutoSearchRecall,
} from '../src/hooks/injection-coordinator.js'
import type { AuxiliaryCompletionRequest, AuxiliaryLlmAdapter } from '../src/llm/adapter.js'
import {
  AGY_ACP_PROVIDER_ID,
  AgyAcpLlmAdapter,
  DEFAULT_AGY_ACP_MODEL,
  type AcpSpawnLike,
} from '../src/llm/agy-acp-adapter.js'
import type { FetchLike } from '../src/search/embedding.js'
import type { SharedLlmConfig } from '../src/shared/types.js'
import { MemoryDatabase } from '../src/storage/database.js'
import { LeaseManager, startLeaseHeartbeat } from '../src/storage/leases.js'
import { LATEST_SUPPORTED_VERSION } from '../src/storage/migrations.js'
import { MAINTENANCE_RESTORE_LEASE_KEY } from '../src/storage/snapshots.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-w2-rel-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEngine(
  config: ConstructorParameters<typeof MemoryEngine>[0] = { dbPath: ':memory:' },
  deps: ConstructorParameters<typeof MemoryEngine>[1] = {},
): MemoryEngine {
  const engine = new MemoryEngine(config, deps)
  engines.push(engine)
  return engine
}

function createFakeAcpSpawner(
  onPrompt: (
    msg: { id: number; params: Record<string, unknown> },
    emit: (payload: Record<string, unknown>) => void,
  ) => void,
): AcpSpawnLike {
  let sessCounter = 0
  return () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      killed: false,
      kill() {
        this.killed = true
        this.exitCode = 0
        this.emit('exit', 0, 'SIGTERM')
        return true
      },
    })
    const emit = (payload: Record<string, unknown>) => {
      stdout.write(`${JSON.stringify(payload)}\n`)
    }
    let buf = ''
    stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
          if (msg.method === 'initialize' && typeof msg.id === 'number') {
            emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
          } else if (msg.method === 'session/new' && typeof msg.id === 'number') {
            sessCounter += 1
            emit({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: `sess-${sessCounter}`,
                models: {
                  currentModelId: DEFAULT_AGY_ACP_MODEL,
                  availableModels: [{ modelId: DEFAULT_AGY_ACP_MODEL, name: 'Gemini Helium Low' }],
                },
              },
            })
          } else if (msg.method === 'session/set_model' && typeof msg.id === 'number') {
            emit({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/close' && typeof msg.id === 'number') {
            emit({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt' && typeof msg.id === 'number') {
            onPrompt({ id: msg.id, params: msg.params ?? {} }, emit)
          }
        }
        nl = buf.indexOf('\n')
      }
    })
    return child as unknown as ReturnType<AcpSpawnLike>
  }
}

afterEach(() => {
  while (engines.length > 0) engines.pop()!.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Schema v6 triggers, monotonic data_revision caches, db_epoch, and snapshot maintenance lease', () => {
  it('migrates v5 -> v6 losslessly, respects custom busyTimeoutMs, and increments data_revision strictly on data DML', async () => {
    const dir = makeTempDir('mm-v5-v6-')
    const dbPath = join(dir, 'v5.db')
    const now = Date.now()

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
        superseded_by_id INTEGER, conflict_with_id INTEGER, conflict_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE memory_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id INTEGER NOT NULL, project_id TEXT NOT NULL, version INTEGER NOT NULL,
        op TEXT NOT NULL, prev_content TEXT, next_content TEXT, prev_category TEXT, next_category TEXT, prev_importance INTEGER,
        next_importance INTEGER, prev_pinned INTEGER, next_pinned INTEGER, prev_status TEXT, next_status TEXT,
        actor_kind TEXT NOT NULL DEFAULT 'agent', actor_harness TEXT NOT NULL DEFAULT 'unknown', actor_model TEXT,
        session_id TEXT, dream_run_id INTEGER, source_ids_json TEXT NOT NULL DEFAULT '[]', reason TEXT, created_at INTEGER NOT NULL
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
    raw.prepare('INSERT INTO schema_meta VALUES (1, 5, ?)').run(now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('__global__', 'Global', '', now, now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('p-v5', 'V5Repo', '/v5', now, now)
    raw.prepare(
      `INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, source_kind, source_harness, created_at, updated_at)
       VALUES ('p-v5', 'ARCHITECTURE', 'V5 memory preserved across v6 upgrade.', 'v5-h1', 'v5 memory preserved across upgrade', 88, 'project', 'active', 'agent', 'agy', ?, ?)`,
    ).run(now, now)
    raw.prepare("INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (1, 'v5 memory preserved across upgrade', 'ARCHITECTURE', 'p-v5')").run()
    raw.close()

    const engine = makeEngine({ dbPath }, { busyTimeoutMs: 250 })
    expect(LATEST_SUPPORTED_VERSION).toBe(6)
    expect(engine.storage.schemaVersion).toBe(6)
    expect(engine.storage.busyTimeoutMs).toBe(250)
    const busyRow = engine.storage.db.prepare('PRAGMA busy_timeout').get() as { timeout?: number }
    expect(busyRow.timeout).toBe(250)
    expect(engine.getMemory(1)?.content).toBe('V5 memory preserved across v6 upgrade.')

    const rev0 = engine.storage.getDataRevision()
    expect(rev0).toBe(1)
    expect(engine.storage.getDbEpoch().length).toBeGreaterThan(0)

    // Non-data mutations (leases, session_memory_state, turn_queue) MUST NOT bump data_revision
    const lease = engine.leases.acquire('test:noise', 30_000)!
    lease.renew(30_000)
    engine.ensureSessionState('s-noise', 'p-v5', false, 'agy')
    engine.updateSessionState('s-noise', 'p-v5', false, { incTotalSteps: 1, incDeferSteps: 1 })
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p-v5',
      sessionId: 's-noise',
      userPrompt: 'hello queue',
      assistantResponse: 'world queue',
    })
    lease.release()
    expect(engine.storage.getDataRevision()).toBe(rev0)

    // Data DML on memories, session_episodes, memory_embeddings MUST monotonically bump data_revision
    const m = engine.writeMemory({
      projectId: 'p-v5',
      category: 'CONFIG_VALUES',
      content: 'Port 19732 is reserved for local metrics.',
      importance: 70,
    }).memory
    const rev1 = engine.storage.getDataRevision()
    expect(rev1).toBeGreaterThan(rev0)

    engine.updateMemoryMetadata(m.id, { importance: 92, verificationState: 'verified', lastVerifiedAt: Date.now() })
    const rev2 = engine.storage.getDataRevision()
    expect(rev2).toBeGreaterThan(rev1)

    const ep = engine.recordEpisode({
      sessionId: 's-ep',
      projectId: 'p-v5',
      startSeq: 1,
      endSeq: 2,
      title: 'Metric port setup',
      summary: 'Configured local metrics exporter on port 19732.',
      createdAt: Date.now() - 100 * 86_400_000,
    })
    const rev3 = engine.storage.getDataRevision()
    expect(rev3).toBeGreaterThan(rev2)

    // Warm search & baseline caches, then verify mergeProject, updateMemoryMetadata, and ageEpisodes invalidate immediately
    const beforeAge = await engine.search({ query: 'Metric port setup', projectId: 'p-v5', sources: ['episode'] })
    expect(beforeAge.hits[0]?.episodeStatus).toBe('active')
    const scoreActive = beforeAge.hits[0]!.score

    engine.ageEpisodes('p-v5')
    const rev4 = engine.storage.getDataRevision()
    expect(rev4).toBeGreaterThan(rev3)
    const afterAge = await engine.search({ query: 'Metric port setup', projectId: 'p-v5', sources: ['episode'] })
    expect(afterAge.hits[0]?.episodeStatus).toBe('historic')
    expect(afterAge.hits[0]!.score).toBeLessThan(scoreActive)

    // mergeProject invalidates memory corpus + baseline caches immediately
    engine.upsertProject('p-target', 'TargetRepo', '/target')
    buildAndCommitBaseline(engine, {
      sessionId: 's-base',
      projectId: 'p-target',
      displayName: 'TargetRepo',
      sourceHarness: 'agy',
      commitState: false,
    })
    expect((await engine.search({ query: 'Port 19732 local metrics', projectId: 'p-target', sources: ['memory'] })).hits).toHaveLength(0)

    engine.mergeProject('p-v5', 'p-target')
    const afterMerge = await engine.search({ query: 'Port 19732 local metrics', projectId: 'p-target', sources: ['memory'] })
    expect(afterMerge.hits.some(h => h.id === m.id)).toBe(true)
    const baselineAfter = buildAndCommitBaseline(engine, {
      sessionId: 's-base',
      projectId: 'p-target',
      displayName: 'TargetRepo',
      sourceHarness: 'agy',
      commitState: false,
    })
    expect(baselineAfter.includedIds).toContain(1)

    // memory_embeddings DML also bumps data_revision
    const revBeforeEmb = engine.storage.getDataRevision()
    engine.embeddings.saveEmbeddingIfHashMatches(
      'episode',
      ep.id,
      engine.storage.db.prepare('SELECT content_hash FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?').get('episode', ep.id)
        ? String((engine.storage.db.prepare('SELECT content_hash FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?').get('episode', ep.id) as { content_hash: string }).content_hash)
        : 'h',
      { provider: 'openai-compatible', endpoint: 'https://mock/v1', model: 'emb-1', apiKeyEnv: 'OPENAI_API_KEY', timeoutMs: 3000 },
      new Float32Array([1, 0, 0]),
    )
    expect(engine.storage.getDataRevision()).toBeGreaterThan(revBeforeEmb)
  })

  it('keeps Decision auto-search cache warm across lease heartbeats and invalidates immediately on memory writes', async () => {
    let decisionCalls = 0
    const mockFetch: FetchLike = async () => {
      decisionCalls += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            c0: {
              type: 'choice',
              choice: 'inject',
              probabilities: { inject: 0.92, borderline: 0.05, unrelated: 0.03 },
            },
          },
          usage: { total_input_tokens: 42 },
        }),
        text: async () => '{}',
      }
    }

    const engine = makeEngine(
      {
        dbPath: ':memory:',
        autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
        decision: {
          mode: 'active',
          endpoint: 'https://mock.gemini/v1beta/decisions',
          model: 'gemini-decision-2',
          apiKey: 'dec-key',
          autoSearchThreshold: 0.5,
          autoSearchGate: true,
        },
      },
      { fetchImpl: mockFetch },
    )
    const pid = 'p-dec-cache'
    engine.upsertProject(pid, 'DecCacheRepo', '/dec')
    engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Use port 29111 for internal quartz scheduler metrics.',
      importance: 60,
    })

    const q = 'What port does the quartz scheduler metrics service use?'
    const r1 = await runAutoSearchRecall(engine, {
      sessionId: 's-dc-1',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: q,
      enableDecisionCache: true,
      commitState: false,
    })
    expect(r1?.decisionApplied).toBe(true)
    expect(decisionCalls).toBe(1)

    // Lease acquire/renew/release MUST NOT bust Decision cache because data_revision is unchanged!
    const lease = engine.leases.acquire('worker:turn_queue', 60_000)!
    lease.renew(60_000)
    lease.release()

    const r2 = await runAutoSearchRecall(engine, {
      sessionId: 's-dc-2',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: q,
      enableDecisionCache: true,
      commitState: false,
    })
    expect(r2?.decisionApplied).toBe(true)
    expect(decisionCalls).toBe(1)

    // Mutating a memory bumps data_revision -> Decision cache invalidates cleanly
    engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Unrelated architecture note triggering data_revision bump.',
      importance: 60,
    })
    const r3 = await runAutoSearchRecall(engine, {
      sessionId: 's-dc-3',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: q,
      enableDecisionCache: true,
      commitState: false,
    })
    expect(r3?.decisionApplied).toBe(true)
    expect(decisionCalls).toBe(2)
  })

  it('guards restoreSnapshot with maintenance:restore lease, bumps db_epoch, and triggers external handle reopen', () => {
    const dir = makeTempDir('mm-snap-lock-')
    const dbPath = join(dir, 'memory.db')
    const engineA = makeEngine({ dbPath })
    engineA.upsertProject('p-snap', 'SnapRepo', dir)
    const m1 = engineA.writeMemory({
      projectId: 'p-snap',
      category: 'ARCHITECTURE',
      content: 'State captured inside snapshot one.',
      importance: 85,
    }).memory

    const snap = engineA.snapshots.createSnapshot('baseline')
    const epochBefore = engineA.storage.getDbEpoch()

    // Open a second concurrent connection to the same database file
    const connB = new MemoryDatabase(dbPath)
    try {
      const m2 = engineA.writeMemory({
        projectId: 'p-snap',
        category: 'CONFIG_VALUES',
        content: 'Temporary memory written after snapshot.',
        importance: 70,
      }).memory
      expect(connB.db.prepare('SELECT COUNT(*) AS cnt FROM memories WHERE id = ?').get(m2.id)).toEqual({ cnt: 1 })

      // While another holder owns `maintenance:restore`, restoreSnapshot MUST refuse!
      const blockerLease = new LeaseManager(connB).acquire(MAINTENANCE_RESTORE_LEASE_KEY, 60_000, 'other-proc')
      expect(blockerLease).not.toBeNull()
      expect(() => engineA.snapshots.restoreSnapshot(snap.filename)).toThrow(/maintenance:restore/i)
      blockerLease!.release()

      // Once released, restoreSnapshot succeeds, bumps db_epoch, and releases the maintenance lease
      const restored = engineA.snapshots.restoreSnapshot(snap.filename)
      expect(restored.dbEpoch).toBeTruthy()
      expect(restored.dbEpoch).not.toBe(epochBefore)
      expect(engineA.storage.getDbEpoch()).toBe(restored.dbEpoch)
      expect(
        engineA.storage.db.prepare('SELECT COUNT(*) AS cnt FROM leases WHERE lease_key = ?').get(MAINTENANCE_RESTORE_LEASE_KEY),
      ).toEqual({ cnt: 0 })

      // connB automatically detects the replaced file / bumped db_epoch and reopens cleanly!
      expect(connB.getDbEpoch()).toBe(restored.dbEpoch)
      expect(connB.db.prepare('SELECT COUNT(*) AS cnt FROM memories WHERE id = ?').get(m1.id)).toEqual({ cnt: 1 })
      expect(connB.db.prepare('SELECT COUNT(*) AS cnt FROM memories WHERE id = ?').get(m2.id)).toEqual({ cnt: 0 })
    } finally {
      connB.close()
    }
  })
})

describe('Archived tombstones, resolveConflict verification cleanup, and same-root git protection', () => {
  it('writes tombstones on archive, blocks extractor resurrection, feeds <rejected_memories> to prompt, and clears on restore/user write', async () => {
    const engine = makeEngine()
    const pid = 'p-tomb'
    engine.upsertProject(pid, 'TombRepo', '/tomb')

    const m = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Legacy webhook port 4001 is deprecated.',
      importance: 70,
      sourceKind: 'user',
    }).memory

    engine.archiveMemory(m.id, pid, 'obsolete legacy port')
    const tombstones = engine.listTombstones(pid, 15)
    expect(tombstones).toHaveLength(1)
    expect(tombstones[0]!.contentPreview).toContain('Legacy webhook port 4001')
    expect(tombstones[0]!.reason).toBe('obsolete legacy port')

    // Extractor attempting to re-create the exact archived fact is blocked by tombstone
    const blocked = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Legacy webhook port 4001 is deprecated.',
      sourceKind: 'extractor',
    })
    expect(blocked.action).toBe('deduplicated')
    expect(blocked.blockedByTombstone).toBe(true)
    expect(engine.listMemories({ projectId: pid, status: 'active' })).toHaveLength(0)

    // SessionExtractor feeds <rejected_memories> into prompt and refuses resurrection
    const capturedPrompts: string[] = []
    const adapter: AuxiliaryLlmAdapter = {
      name: 'mock-tomb',
      async resolveRoute() { return { provider: 'mock', model: 'm1' } },
      async complete(req) {
        capturedPrompts.push(req.userPrompt)
        return {
          ok: true,
          route: { provider: 'mock', model: 'm1' },
          text: [
            '<extract>',
            '  <episode type="work" importance="65">',
            '    <title>Checked webhook config</title>',
            '    <summary>Reviewed webhook configuration and confirmed legacy port stays removed.</summary>',
            '  </episode>',
            '  <facts>',
            '    <fact category="CONFIG_VALUES" importance="60">Legacy webhook port 4001 is deprecated.</fact>',
            '  </facts>',
            '</extract>',
          ].join('\n'),
        }
      },
    }
    const extractor = new SessionExtractor(engine, adapter)
    const extRes = await extractor.extractTranscript({
      sessionId: 's-tomb-1',
      projectId: pid,
      force: true,
      skipDecisionGate: true,
      entries: [
        { seq: 1, role: 'user', text: 'Please check if legacy webhook port 4001 is still referenced in configs.' },
        { seq: 2, role: 'assistant', text: 'Verified legacy webhook port 4001 is removed and replaced by port 8443.' },
      ],
    })
    expect(extRes.status).toBe('extracted')
    expect(extRes.factsPromoted).toBe(0)
    expect(extRes.factsDeduplicated).toBe(1)
    expect(capturedPrompts[0]).toContain('<rejected_memories>')
    expect(capturedPrompts[0]).toContain('Legacy webhook port 4001 is deprecated.')

    // Explicit restoreMemory clears the tombstone
    engine.restoreMemory(m.id, pid)
    expect(engine.listTombstones(pid, 15)).toHaveLength(0)

    // Re-archive then explicit user/agent write clears tombstone and creates active row
    engine.archiveMemory(m.id, pid, 'removed again')
    expect(engine.listTombstones(pid, 15)).toHaveLength(1)
    const recreated = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Legacy webhook port 4001 is deprecated.',
      sourceKind: 'user',
    })
    expect(recreated.action).toBe('created')
    expect(engine.listTombstones(pid, 15)).toHaveLength(0)
  })

  it('clears verification_state from conflict to unverified on archived memories in resolveConflict', () => {
    const engine = makeEngine()
    const pid = 'p-conf'
    engine.upsertProject(pid, 'ConfRepo', '/conf')

    const a = engine.writeMemory({ projectId: pid, category: 'CONFIG_VALUES', content: 'Cache TTL is 60 seconds.' }).memory
    const b = engine.writeMemory({ projectId: pid, category: 'CONFIG_VALUES', content: 'Cache TTL is 600 seconds.' }).memory
    engine.updateMemoryMetadata(a.id, { verificationState: 'conflict', conflictWithId: b.id, conflictReason: 'contradicts' })
    engine.updateMemoryMetadata(b.id, { verificationState: 'conflict', conflictWithId: a.id, conflictReason: 'contradicts' })

    const res = engine.resolveConflict({ id: a.id, resolution: 'keep_current', projectId: pid })
    expect(res.memory.status).toBe('active')
    expect(res.memory.verificationState).toBe('verified')
    expect(res.counterpart?.status).toBe('archived')
    expect(res.counterpart?.verificationState).toBe('unverified')
    expect(res.counterpart?.conflictWithId).toBeNull()
    expect(res.counterpart?.conflictReason).toBeNull()
    expect(engine.listTombstones(pid, 10)).toHaveLength(1)
  })

  it('forbids automatic hard merge across distinct git:* root commits at the same canonical_root', async () => {
    const root = makeTempDir('mm-distinct-git-')
    const repoDir = join(root, 'shared-slot')
    mkdirSync(repoDir, { recursive: true })

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'README.md'), 'Repo Alpha\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'alpha root'], { cwd: repoDir, stdio: 'ignore' })

    const dbPath = join(root, 'memory.db')
    const engine1 = makeEngine({ dbPath })
    const alpha = await engine1.resolveAndRegisterProject(repoDir)
    engine1.writeMemory({ projectId: alpha.projectId, category: 'PROJECT_RULES', content: 'Alpha repo specific rule.' })

    // Replace git history in the same directory to simulate cloning an unrelated repo into the reused path
    rmSync(join(repoDir, '.git'), { recursive: true, force: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'README.md'), 'Repo Beta\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'beta root'], { cwd: repoDir, stdio: 'ignore' })

    const engine2 = makeEngine({ dbPath })
    const beta = await engine2.resolveAndRegisterProject(repoDir)
    expect(beta.projectId).not.toBe(alpha.projectId)
    expect(engine2.getProject(alpha.projectId)).not.toBeNull()
    expect(engine2.listMemories({ projectId: alpha.projectId })).toHaveLength(1)
    expect(engine2.listMemories({ projectId: beta.projectId })).toHaveLength(0)
  })
})

describe('Extractor zero-drop budget ack, head+tail truncation, near-dup dedup, lease heartbeat, DLQ, and ACP priority queue', () => {
  it('truncates long turns with head+tail preservation and partially acks batches exceeding budget without dropping turns', async () => {
    const head = 'HEAD_CONTEXT_MARKER '.repeat(120)
    const middle = 'MIDDLE_FILLER_NOISE '.repeat(300)
    const tail = ' FINAL_VERDICT_TAIL_MARKER'
    const clipped = truncateEntryHeadTail(head + middle + tail, 1400, 900)
    expect(clipped.startsWith('HEAD_CONTEXT_MARKER')).toBe(true)
    expect(clipped.endsWith(tail)).toBe(true)
    expect(clipped).toContain('[truncated')

    const formatted = formatTranscriptEntries(
      [
        { seq: 1, role: 'user', text: 'Turn 1 opening question ' + 'A'.repeat(900), turnId: 101 },
        { seq: 2, role: 'assistant', text: 'Turn 1 answer ' + 'B'.repeat(900), turnId: 101 },
        { seq: 3, role: 'user', text: 'Turn 2 opening question ' + 'C'.repeat(900), turnId: 102 },
        { seq: 4, role: 'assistant', text: 'Turn 2 answer ' + 'D'.repeat(900), turnId: 102 },
      ],
      2200,
    )
    expect(formatted.includedTurnIds).toEqual([101])
    expect(formatted.text).toContain('Turn 1')
    expect(formatted.text).not.toContain('Turn 2')

    // End-to-end QueueWorker partial ack: 3 large turns exceed budget -> Batch 1 processes first turn(s), defers rest cleanly
    const engine = makeEngine()
    const pid = 'p-partial'
    engine.upsertProject(pid, 'PartialRepo', '/partial')
    for (let i = 1; i <= 3; i++) {
      engine.turnQueue.enqueueTurn({
        sourceHarness: 'agy',
        projectId: pid,
        sessionId: 'sess-partial',
        userPrompt: `Turn ${i} user request: ${'U'.repeat(1200)}`,
        assistantResponse: `Turn ${i} implemented fix: ${'M'.repeat(2500)} CONCLUSION_TURN_${i}`,
      })
    }

    const seenPrompts: string[] = []
    const adapter: AuxiliaryLlmAdapter = {
      name: 'mock-partial',
      async resolveRoute() { return { provider: 'mock', model: 'm1' } },
      async complete(req) {
        seenPrompts.push(req.userPrompt)
        return {
          ok: true,
          route: { provider: 'mock', model: 'm1' },
          text: [
            '<extract>',
            '  <episode type="work" importance="60">',
            `    <title>Processed batch ${seenPrompts.length}</title>`,
            '    <summary>Extracted turn slice cleanly without dropping trailing turns.</summary>',
            '  </episode>',
            '  <facts></facts>',
            '</extract>',
          ].join('\n'),
        }
      },
    }

    const worker = new QueueWorker(engine, { llmAdapter: adapter })

    // Run exactly 1 batch under a tight 3200-char transcript budget: only Turn 1 fits, Turns 2 & 3 stay pending with attempt_count=0!
    const drain1 = await worker.drain({ force: true, maxBatches: 1, maxTranscriptChars: 3200 })
    expect(drain1.batchesProcessed).toBe(1)
    expect(drain1.turnsProcessed).toBe(1)
    expect(seenPrompts[0]).toContain('CONCLUSION_TURN_1')
    expect(seenPrompts[0]).not.toContain('CONCLUSION_TURN_2')

    const afterFirst = engine.turnQueue.getRecentTurns(10, pid)
    const pendingAfterFirst = afterFirst.filter(t => t.status === 'pending')
    const processedAfterFirst = afterFirst.filter(t => t.status === 'processed')
    expect(processedAfterFirst).toHaveLength(1)
    expect(pendingAfterFirst).toHaveLength(2)
    expect(pendingAfterFirst.every(t => t.attemptCount === 0)).toBe(true)

    // Subsequent drain processes remaining turns 2 and 3 cleanly!
    const drain2 = await worker.drain({ force: true, maxBatches: 5, maxTranscriptChars: 3200 })
    expect(drain2.turnsProcessed).toBe(2)
    expect(engine.turnQueue.getQueueStats().pending).toBe(0)
    expect(engine.turnQueue.getQueueStats().processed).toBe(3)
    expect(seenPrompts.join('\n')).toContain('CONCLUSION_TURN_2')
    expect(seenPrompts.join('\n')).toContain('CONCLUSION_TURN_3')
  })

  it('deduplicates near-duplicate extracted facts via findNearDuplicate, renews lease via heartbeat, and bounds lastRunAtBySession', async () => {
    const engine = makeEngine()
    const pid = 'p-ext-rel'
    engine.upsertProject(pid, 'ExtRelRepo', '/ext-rel')

    engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Always bump package.json, tauri.conf.json, and Cargo.toml together before tagging a release.',
      importance: 85,
      sourceKind: 'agent',
    })

    // Slow LLM call exceeding short 180ms lease TTL -> lease heartbeat MUST keep lease alive!
    let renewObserved = false
    const slowAdapter: AuxiliaryLlmAdapter = {
      name: 'mock-slow-dedup',
      async resolveRoute() { return { provider: 'mock', model: 'm1' } },
      async complete() {
        await new Promise(r => setTimeout(r, 260))
        renewObserved = true
        return {
          ok: true,
          route: { provider: 'mock', model: 'm1' },
          text: [
            '<extract>',
            '  <episode type="work" importance="65">',
            '    <title>Release version sync</title>',
            '    <summary>Reviewed release checklist and SQLite heartbeat renewal.</summary>',
            '  </episode>',
            '  <facts>',
            '    <fact category="PROJECT_RULES" importance="60">Before tagging a release, always bump Cargo.toml, tauri.conf.json, and package.json together.</fact>',
            '    <fact category="ARCHITECTURE" importance="60">Daemon runs periodic lease heartbeats during long extractions.</fact>',
            '  </facts>',
            '</extract>',
          ].join('\n'),
        }
      },
    }

    const extractor = new SessionExtractor(engine, slowAdapter)
    const res = await extractor.extractTranscript({
      sessionId: 's-heartbeat-1',
      projectId: pid,
      force: true,
      skipDecisionGate: true,
      leaseTtlMs: 160,
      leaseHeartbeatMs: 40,
      entries: [
        { seq: 1, role: 'user', text: 'Verify release version bumping and long-running extraction leases.' },
        { seq: 2, role: 'assistant', text: 'Implemented lease heartbeat renewal and unified near-duplicate checks.' },
      ],
    })
    expect(renewObserved).toBe(true)
    expect(res.status).toBe('extracted')
    expect(res.factsPromoted).toBe(1) // Only the new ARCHITECTURE fact; near-dup PROJECT_RULES fact deduplicated!
    expect(res.factsDeduplicated).toBe(1)
    expect(engine.listMemories({ projectId: pid, category: 'PROJECT_RULES' })).toHaveLength(1)
    expect(engine.listMemories({ projectId: pid, category: 'ARCHITECTURE' })).toHaveLength(1)

    // Direct startLeaseHeartbeat test
    const lease = engine.leases.acquire('test:hb', 150)!
    const stopHb = startLeaseHeartbeat(lease, 35, 150)
    await new Promise(r => setTimeout(r, 210))
    expect(lease.isHeld()).toBe(true)
    stopHb()
    lease.release()

    // Bound lastRunAtBySession Map size at MAX_SESSION_COOLDOWN_ENTRIES (500)
    const fastAdapter: AuxiliaryLlmAdapter = {
      name: 'mock-fast',
      async resolveRoute() { return { provider: 'mock', model: 'm1' } },
      async complete() {
        return { ok: true, route: { provider: 'mock', model: 'm1' }, text: '<extract><facts></facts></extract>' }
      },
    }
    const boundedExtractor = new SessionExtractor(engine, fastAdapter)
    for (let i = 0; i < MAX_SESSION_COOLDOWN_ENTRIES + 25; i++) {
      await boundedExtractor.extractTranscript({
        sessionId: `sess-cap-${i}`,
        projectId: pid,
        force: true,
        skipDecisionGate: true,
        entries: [
          { seq: 1, role: 'user', text: `Implemented cache guard number ${i} for memory engine.` },
          { seq: 2, role: 'assistant', text: `Verified cache guard number ${i} with deterministic assertions.` },
        ],
      })
    }
    expect(boundedExtractor.getSessionCooldownCacheSize()).toBe(MAX_SESSION_COOLDOWN_ENTRIES)
  })

  it('preserves failed turn_queue rows as dead-letter queue during housekeep while pruning expired processed rows', () => {
    const engine = makeEngine()
    const pid = 'p-dlq'
    engine.upsertProject(pid, 'DlqRepo', '/dlq')
    const now = Date.now()

    const failedTurn = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: pid,
      sessionId: 's-dlq',
      userPrompt: 'Poison pill turn',
      assistantResponse: 'Poison pill reply',
      createdAt: now - 30 * 86_400_000,
    }).item
    engine.storage.db.prepare("UPDATE turn_queue SET status = 'failed', error = 'fatal' WHERE id = ?").run(failedTurn.id)

    const processedTurn = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: pid,
      sessionId: 's-ok',
      userPrompt: 'Old ok turn',
      assistantResponse: 'Old ok reply',
      createdAt: now - 30 * 86_400_000,
    }).item
    engine.storage.db
      .prepare("UPDATE turn_queue SET status = 'processed', processed_at = ? WHERE id = ?")
      .run(now - 30 * 86_400_000, processedTurn.id)

    expect(engine.computeTaskBacklog(pid, 'housekeep', now)).toBe(1)

    const lease = engine.leases.acquire(`dream:memory:${pid}`, 30_000)!
    const hk = runHousekeep(engine, pid, lease, now)
    lease.release()
    expect(hk.ok).toBe(true)
    if (hk.ok) expect(hk.stats.turnsPruned).toBe(1)

    expect(engine.storage.db.prepare('SELECT status FROM turn_queue WHERE id = ?').get(failedTurn.id)).toEqual({ status: 'failed' })
    expect(engine.storage.db.prepare('SELECT status FROM turn_queue WHERE id = ?').get(processedTurn.id)).toBeUndefined()
    expect(engine.computeTaskBacklog(pid, 'housekeep', now)).toBe(0)
  })

  it('prioritizes high-priority ACP requests (extractor/test) ahead of queued low-priority Dreamer calls', async () => {
    const executionOrder: string[] = []
    let releaseFirst: (() => void) | null = null
    let callCount = 0

    const spawnImpl = createFakeAcpSpawner((msg, emit) => {
      callCount += 1
      const sid = String(msg.params['sessionId'] ?? '')
      const promptArr = msg.params['prompt'] as Array<{ text?: string }> | undefined
      const promptText = promptArr?.[0]?.text ?? ''
      const label = /LABEL=([A-Z0-9_-]+)/.exec(promptText)?.[1] ?? `call-${callCount}`
      executionOrder.push(label)

      const finish = () => {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `DONE:${label}` } } },
        })
        emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }
      if (callCount === 1) releaseFirst = finish
      else finish()
    })

    const cfg: SharedLlmConfig = {
      mode: 'agy-acp',
      endpoint: '',
      model: '',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 10_000,
      acpModel: DEFAULT_AGY_ACP_MODEL,
    }
    const adapter = new AgyAcpLlmAdapter(() => cfg, {
      spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
    })
    const route = { provider: AGY_ACP_PROVIDER_ID, model: DEFAULT_AGY_ACP_MODEL }
    const makeReq = (label: string, purpose: string, priority?: 'high' | 'low'): AuxiliaryCompletionRequest => ({
      route,
      systemPrompt: 'sys',
      userPrompt: `LABEL=${label}`,
      maxTokens: 32,
      timeoutMs: 5_000,
      purpose,
      ...(priority ? { priority } : {}),
    })

    try {
      const pHolder = adapter.complete(makeReq('HOLDER_AUDIT', 'magic-memory-dream-audit', 'low'))
      await new Promise(r => setTimeout(r, 30))

      // Queue low-priority Dreamer calls first, then high-priority Extractor & Settings Test calls
      const pLow1 = adapter.complete(makeReq('LOW_CURATE_1', 'magic-memory-dream-curate'))
      const pLow2 = adapter.complete(makeReq('LOW_AUDIT_2', 'magic-memory-dream-audit', 'low'))
      const pHigh1 = adapter.complete(makeReq('HIGH_EXTRACT_1', 'magic-memory-extract', 'high'))
      const pHigh2 = adapter.complete(makeReq('HIGH_TEST_2', 'magic-memory-settings-test'))

      expect(releaseFirst).not.toBeNull()
      releaseFirst!()

      const results = await Promise.all([pHolder, pLow1, pLow2, pHigh1, pHigh2])
      expect(results.every(r => r.ok)).toBe(true)
      expect(executionOrder).toEqual(['HOLDER_AUDIT', 'HIGH_EXTRACT_1', 'HIGH_TEST_2', 'LOW_CURATE_1', 'LOW_AUDIT_2'])
    } finally {
      adapter.dispose()
    }
  })
})

describe('Hot-path ProviderCircuitBreaker, total latency budget, and AGY Hook idempotent response cache', () => {
  it('opens embedding & decision circuits independently after 3 consecutive failures and degrades immediately to lexical search', async () => {
    let embedFetchCalls = 0
    let decisionFetchCalls = 0
    let fakeNow = 1_000_000

    const failingFetch: FetchLike = async input => {
      const url = String(input)
      if (url.includes('/embeddings')) {
        embedFetchCalls += 1
        return { ok: false, status: 503, statusText: 'Unavailable', json: async () => ({}), text: async () => 'down' }
      }
      decisionFetchCalls += 1
      return { ok: false, status: 503, statusText: 'Unavailable', json: async () => ({}), text: async () => 'down' }
    }

    const engine = makeEngine(
      {
        dbPath: ':memory:',
        autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          model: 'embed-test',
          apiKey: 'emb-key',
          timeoutMs: 1000,
        },
        decision: {
          mode: 'active',
          endpoint: 'https://mock.gemini/v1beta/decisions',
          model: 'gemini-decision-2',
          apiKey: 'dec-key',
          autoSearchThreshold: 0.5,
          autoSearchGate: true,
          timeoutMs: 1000,
        },
      },
      { fetchImpl: failingFetch },
    )
    const pid = 'p-cb'
    engine.upsertProject(pid, 'CircuitRepo', '/cb')
    engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Cobalt telemetry sink listens on UDP port 19888.',
      importance: 80,
    })
    await engine.flushPendingEmbeddings()
    embedFetchCalls = 0
    decisionFetchCalls = 0

    const breaker = new ProviderCircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000, now: () => fakeNow })
    const query = 'Where is the cobalt telemetry sink port configured?'

    // 3 consecutive failing calls trip both embedding and decision circuits while still returning lexical recall!
    for (let i = 0; i < 3; i++) {
      const res = await runAutoSearchRecall(engine, {
        sessionId: `s-cb-${i}`,
        projectId: pid,
        sourceHarness: 'agy',
        rawPrompt: query,
        circuitBreaker: breaker,
        commitState: false,
      })
      expect(res?.hint.text).toContain('19888')
      expect(res?.usedVectorSearch).toBe(false)
    }
    expect(embedFetchCalls).toBe(3)
    expect(decisionFetchCalls).toBe(3)
    expect(breaker.getState('embedding').isOpen).toBe(true)
    expect(breaker.getState('decision').isOpen).toBe(true)

    // 4th call during 60s cooldown MUST short-circuit both remote providers (0 additional fetch calls) and return lexical hit!
    const shortCircuited = await runAutoSearchRecall(engine, {
      sessionId: 's-cb-4',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: query,
      circuitBreaker: breaker,
      commitState: false,
    })
    expect(shortCircuited?.hint.text).toContain('19888')
    expect(embedFetchCalls).toBe(3)
    expect(decisionFetchCalls).toBe(3)

    // After 60s cooldown elapses, half-open probe attempts remote provider again
    fakeNow += 61_000
    await runAutoSearchRecall(engine, {
      sessionId: 's-cb-5',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: query,
      circuitBreaker: breaker,
      commitState: false,
    })
    expect(embedFetchCalls).toBe(4)
    expect(decisionFetchCalls).toBe(4)
  })

  it('enforces runAutoSearchRecall total maxLatencyMs budget against hanging remote providers and returns lexical hits', async () => {
    const hangingFetch: FetchLike = async () =>
      new Promise(() => {
        // Deliberately never resolves (simulates wedged socket ignoring AbortSignal)
      })

    const engine = makeEngine(
      {
        dbPath: ':memory:',
        autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://slow.embed/v1/embeddings',
          model: 'embed-slow',
          apiKey: 'emb-key',
          timeoutMs: 10_000,
        },
        decision: {
          mode: 'active',
          endpoint: 'https://slow.dec/v1beta/decisions',
          model: 'gemini-decision-2',
          apiKey: 'dec-key',
          autoSearchGate: true,
          timeoutMs: 10_000,
        },
      },
      { fetchImpl: hangingFetch },
    )
    const pid = 'p-budget'
    engine.upsertProject(pid, 'BudgetRepo', '/budget')
    engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Nebula batch worker listens on loopback port 24444.',
      importance: 80,
    })

    const startedAt = Date.now()
    const res = await runAutoSearchRecall(engine, {
      sessionId: 's-budget-1',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: 'Which port does the Nebula batch worker listen on?',
      maxLatencyMs: 120,
      commitState: false,
    })
    const elapsedMs = Date.now() - startedAt
    expect(elapsedMs).toBeLessThan(800)
    expect(res).not.toBeNull()
    expect(res!.usedVectorSearch).toBe(false)
    expect(res!.hint.text).toContain('24444')
  })

  it('replays committed PreInvocation injection from 30s idempotent cache on timeout/fallback while keeping tool-loop defers empty', async () => {
    const dir = makeTempDir('mm-hook-idemp-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const dbPath = join(dir, 'memory.db')

    const engine1 = makeEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await engine1.resolveAndRegisterProject(repo)
    engine1.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Aurora metric collector binds exclusively to UDP port 27777.',
      importance: 55,
    })
    await engine1.updateSettings({
      autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
    })

    let fakeNow = 2_000_000
    const prompt = 'Which UDP port does the Aurora metric collector bind to?'

    // 1. SessionStart commits baseline
    await handleAgyHookEvent(
      { hookEventName: 'SessionStart', conversationId: 'conv-idemp-1', cwd: repo, lastUserInput: prompt },
      { engine: engine1, now: () => fakeNow },
    )

    // 2. First PreInvocation (invocationNum: 0) commits lastUserInputHash and returns Auto-Search hint
    const first = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-idemp-1', cwd: repo, lastUserInput: prompt, invocationNum: 0 },
      { engine: engine1, now: () => fakeNow },
    )
    expect(first.injectSteps).toHaveLength(1)
    expect(first.injectSteps![0]!.systemMessage.systemMessage).toContain('27777')

    // 3. Same-process replay (identical invocationNum: 0 within 30s) returns cached injection instead of {}
    fakeNow += 2_000
    const replaySameProc = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-idemp-1', cwd: repo, lastUserInput: prompt, invocationNum: 0 },
      { engine: engine1, now: () => fakeNow },
    )
    expect(replaySameProc).toEqual(first)

    // 4. Cross-process fallback (fresh MemoryEngine simulating `hook-agy-fast || node ./dist/hook-agy.mjs`)
    //    recovers the committed injection from db_runtime_meta instead of returning {}!
    const engineFallback = makeEngine({ dbPath }, { defaultHarness: 'agy' })
    const replayCrossProc = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-idemp-1', cwd: repo, lastUserInput: prompt, invocationNum: 0 },
      { engine: engineFallback, now: () => fakeNow },
    )
    expect(replayCrossProc).toEqual(first)

    // 5. Next tool-call loop step (invocationNum: 1) STILL defers with {} to preserve KV cache!
    const toolLoopDefer = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-idemp-1', cwd: repo, lastUserInput: prompt, invocationNum: 1 },
      { engine: engine1, now: () => fakeNow },
    )
    expect(toolLoopDefer).toEqual({})

    // 6. After 30s TTL expires, even an identical invocationNum: 0 returns {} (expired)
    fakeNow += 31_000
    const afterTtl = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-idemp-1', cwd: repo, lastUserInput: prompt, invocationNum: 0 },
      { engine: engine1, now: () => fakeNow },
    )
    expect(afterTtl).toEqual({})
  })
})
