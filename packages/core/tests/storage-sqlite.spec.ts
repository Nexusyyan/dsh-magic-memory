import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readSharedConfigFile,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  writeSharedConfigFile,
} from '../src/config.js'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { selectBaselineProjectMemories } from '../src/prompt/builder.js'
import type { FetchLike } from '../src/search/embedding.js'
import { GLOBAL_PROJECT_ID } from '../src/shared/types.js'
import { MemoryDatabase } from '../src/storage/database.js'
import { LeaseManager, isPidDefinitelyDead } from '../src/storage/leases.js'
import { LATEST_SUPPORTED_VERSION, SchemaFenceError } from '../src/storage/migrations.js'
import { ProjectIdentityResolver, normalizeCanonicalPath } from '../src/storage/project-identity.js'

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

describe('MemoryDatabase (node:sqlite WAL, v2 -> v3 lossless migration, readOnly, schema fence)', () => {
  it('opens file-backed SQLite in WAL mode with v3 schema & all core tables', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'nested', 'memory.db')
    const storage = new MemoryDatabase(dbPath)
    try {
      expect(LATEST_SUPPORTED_VERSION).toBe(3)
      expect(storage.schemaVersion).toBe(3)
      expect(storage.getCurrentSchemaVersion()).toBe(3)
      expect(storage.getJournalMode().toLowerCase()).toBe('wal')
      expect(storage.getFileSizeBytes()).toBeGreaterThan(0)
      expect(storage.getGeneration()).toBe(1)

      const tables = storage.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map(r => String(r['name']))
      expect(tables).toEqual(
        expect.arrayContaining([
          'schema_meta',
          'projects',
          'workspaces',
          'workspace_members',
          'memories',
          'memory_fts',
          'memory_embeddings',
          'memory_mutation_log',
          'session_episodes',
          'episode_fts',
          'notes',
          'note_fts',
          'session_highlights',
          'session_highlights_fts',
          'user_observations',
          'session_memory_state',
          'dream_runs',
          'dream_task_schedule',
          'leases',
          'plugin_settings',
          'meta_generation',
          'turn_queue',
          'batch_receipts',
          'vector_index_jobs',
        ]),
      )
    } finally {
      storage.close()
      expect(storage.isClosed()).toBe(true)
    }
  })

  it('migrates an existing v2 database losslessly to v3 preserving all data and adding v3 columns/tables', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'legacy-v2.db')
    const now = Date.now()

    // Seed an authentic v2 database (without v3 columns or tables)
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

    // Open with MemoryEngine -> triggers lossless v2 -> v3 upgrade
    const engine = new MemoryEngine({ dbPath })
    try {
      expect(engine.storage.schemaVersion).toBe(3)
      expect(engine.storage.getCurrentSchemaVersion()).toBe(3)
      expect(engine.storage.getGeneration()).toBe(1)

      const mems = engine.listMemories({ projectId: 'git:legacy1234567890' })
      expect(mems).toHaveLength(1)
      expect(mems[0]!.content).toBe('Legacy DSH rule must survive upgrade')
      expect(mems[0]!.sourceHarness).toBe('dsh')

      const episodes = engine.listEpisodes('git:legacy1234567890')
      expect(episodes).toHaveLength(1)
      expect(episodes[0]!.sourceHarness).toBe('dsh')
      expect(episodes[0]!.status).toBe('active')

      const sess = engine.getSessionState('s-legacy')
      expect(sess?.sourceHarness).toBe('dsh')
      expect(sess?.totalSteps).toBe(7)
      expect(sess?.lastUserInputHash).toBeNull()
      expect(sess?.lastTranscriptLine).toBe(0)

      // New v3 tables are ready for immediate use
      const qRes = engine.turnQueue.enqueueTurn({
        sourceHarness: 'agy',
        projectId: 'git:legacy1234567890',
        sessionId: 'agy-1',
        userPrompt: 'hello',
        assistantResponse: 'world',
      })
      expect(qRes.action).toBe('enqueued')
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
            'INSERT INTO projects (project_id, display_name, canonical_root, memory_epoch, last_active_at, created_at) VALUES (?, ?, ?, 1, ?, ?)',
          )
          .run('proj-outer', 'Outer', '/outer', now, now)

        expect(() =>
          storage.transaction(() => {
            storage.db
              .prepare(
                'INSERT INTO projects (project_id, display_name, canonical_root, memory_epoch, last_active_at, created_at) VALUES (?, ?, ?, 1, ?, ?)',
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

  it('auto-reconciles split git project IDs after root-commit history rewrite and supports atomic mergeProject()', async () => {
    const root = makeTempDir('dmm-git-rewrite-')
    const repoDir = join(root, 'demo-app')
    const dbPath = join(root, 'memory.db')
    mkdirSync(repoDir, { recursive: true })

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'README.md'), '# v1\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'ignore' })

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    try {
      const firstProj = await engine.resolveAndRegisterProject(repoDir)
      const memA = engine.writeMemory({
        projectId: firstProj.projectId,
        category: 'PROJECT_RULES',
        content: 'Preserve zero-downtime hot reload for demo-app router.',
        importance: 90,
        pinned: true,
      }).memory
      engine.recordEpisode({
        sessionId: 'sess-before-rewrite',
        projectId: firstProj.projectId,
        startSeq: 0,
        endSeq: 2,
        importance: 80,
        title: 'Configured demo-app router hot reload',
        summary: 'Verified atomic reload of demo-app router rules.',
      })

      // Simulate history rewrite creating a brand-new orphan root commit at the same canonicalRoot
      execFileSync('git', ['checkout', '--orphan', 'clean-main'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'README.md'), '# v1 clean\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'rewritten clean root'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['branch', '-M', 'clean-main', 'main'], { cwd: repoDir, stdio: 'ignore' })

      // Fresh engine resolves the rewritten repo and auto-migrates old project into the new git:<hash>
      const engine2 = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
      try {
        const rewrittenProj = await engine2.resolveAndRegisterProject(repoDir)
        expect(rewrittenProj.projectId).not.toBe(firstProj.projectId)
        expect(engine2.getProject(firstProj.projectId)).toBeNull()

        const migratedMems = engine2.listMemories({ projectId: rewrittenProj.projectId })
        expect(migratedMems.map(m => m.id)).toContain(memA.id)
        expect(engine2.listEpisodes(rewrittenProj.projectId)).toHaveLength(1)

        // FTS5 search works immediately under the new project ID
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

  it('deduplicates Dreamer writes by lexical Jaccard (>= 0.58) and embedding cosine (>= 0.85)', async () => {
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

      // 1. Synchronous lexical near-duplicate guard on sourceKind='dreamer'
      const lexDup = engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Before tagging a Bypax release, always bump Cargo.toml, tauri.conf.json, and package.json together.',
        importance: 86,
        sourceKind: 'dreamer',
      })
      expect(lexDup.action).toBe('deduplicated')
      expect(lexDup.memory.id).toBe(canonical.id)
      expect(lexDup.memory.importance).toBe(86)
      expect(lexDup.nearDuplicates[0]?.id).toBe(canonical.id)
      expect(engine.listMemories({ projectId: pid, category: 'PROJECT_RULES' })).toHaveLength(1)

      // 2. Semantic cosine (>= 0.85) near-duplicate check catches lexically disjoint paraphrase
      const semanticHit = await engine.findDreamerNearDuplicate({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: 'Synchronize every version manifest prior to publishing a new build.',
      })
      expect(semanticHit).not.toBeNull()
      expect(semanticHit!.matchKind).toBe('semantic')
      expect(semanticHit!.memory.id).toBe(canonical.id)
      expect(semanticHit!.similarity).toBeGreaterThanOrEqual(0.85)

      // 3. Unrelated rule passes both lexical and semantic checks cleanly
      const unrelatedHit = await engine.findDreamerNearDuplicate({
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

      // 4. Same wording in a DIFFERENT category is not falsely suppressed by same-category guard
      const crossCategory = engine.writeMemory({
        projectId: pid,
        category: 'CONSTRAINTS',
        content: 'Always bump package.json, tauri.conf.json, and Cargo.toml together before tagging a Bypax release.',
        importance: 78,
        sourceKind: 'dreamer',
      })
      expect(crossCategory.action).toBe('created')
    } finally {
      engine.dispose()
    }
  })
})
