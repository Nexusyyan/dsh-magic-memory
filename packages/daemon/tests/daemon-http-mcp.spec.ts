import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_LLM,
  HttpOpenAiLlmAdapter,
  LATEST_SUPPORTED_VERSION,
  MemoryEngine,
  QUEUE_WORKER_LEASE_KEY,
  buildAndCommitBaseline,
  executeCtxBootstrap,
  executeCtxDream,
  executeCtxExtract,
  executeCtxMemory,
  executeCtxSearch,
  isEffectiveContainerDir,
  runAutoSearchRecall,
  type AuxiliaryLlmAdapter,
  type HttpFetchLike,
  type SharedLlmConfig,
} from '@magic-memory/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DaemonServer,
  QueueWorker,
  installLaunchdAgent,
  loadOrCreateDaemonToken,
  renderLaunchdPlist,
  runCli,
} from '../src/index.js'
import { installAgyPlugin, installDshLocal } from '../../../scripts/install-local.mjs'
import { migrateDshDatabase } from '../../../scripts/migrate-dsh-db.mjs'

const VALID_EXTRACT_XML = [
  '<extract>',
  '  <episode type="design" importance="82">',
  '    <title>Adopted Calm-Memory queue batching</title>',
  '    <summary>Configured asynchronous turn queue with batch receipts and WAL snapshots.</summary>',
  '    <decision>Always enforce Bearer auth on daemon endpoints without leaking tokens.</decision>',
  '  </episode>',
  '  <facts>',
  '    <fact category="ARCHITECTURE" importance="85">Magic Memory daemon listens on 127.0.0.1 and exposes /api/magic-memory and /mcp.</fact>',
  '    <fact category="CONSTRAINTS" importance="90">Never execute launchctl during dry-run install-launchd.</fact>',
  '  </facts>',
  '  <user_observations>',
  '    <user_observation>User prefers concise automated verification reports with test counts.</user_observation>',
  '  </user_observations>',
  '</extract>',
].join('\n')

function createTempDir(prefix = 'mm-daemon-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createV2SourceDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE schema_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO schema_meta (singleton, version, updated_at) VALUES (1, 2, 1700000000000);

      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        canonical_root TEXT NOT NULL,
        memory_epoch INTEGER NOT NULL DEFAULT 1,
        last_active_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO projects VALUES ('git:deadbeef12345678', 'legacy-app', '/tmp/legacy-app', 1, 1700000000000, 1700000000000);

      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        share_categories_json TEXT NOT NULL DEFAULT '["CONSTRAINTS"]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE workspace_members (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, project_id)
      );

      CREATE TABLE memories (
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
        backing_files_json TEXT NOT NULL DEFAULT '[]',
        mapping_origin TEXT NOT NULL DEFAULT 'unmapped',
        verification_state TEXT NOT NULL DEFAULT 'unverified',
        last_verified_at INTEGER,
        retrieval_count INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        shareable INTEGER NOT NULL DEFAULT 1,
        expires_at INTEGER,
        superseded_by_id INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, created_at, updated_at)
      VALUES ('git:deadbeef12345678', 'PROJECT_RULES', 'Use strict TypeScript checks in CI', 'hash123', 'use strict typescript checks in ci', 80, 'project', 'active', 1700000000000, 1700000000000);

      CREATE VIRTUAL TABLE memory_fts USING fts5(search_tokens, category UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61');
      INSERT INTO memory_fts (rowid, search_tokens, category, project_id)
      VALUES (1, 'use strict typescript checks in ci', 'PROJECT_RULES', 'git:deadbeef12345678');

      CREATE TABLE memory_embeddings (
        target_kind TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        provider_model TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (target_kind, target_id)
      );

      CREATE TABLE memory_mutation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        memory_id INTEGER NOT NULL,
        op TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE session_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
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

      CREATE VIRTUAL TABLE episode_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');

      CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        session_id TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        condition_expr TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        search_tokens TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE note_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');

      CREATE TABLE session_highlights (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        search_tokens TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, seq)
      );
      INSERT INTO session_highlights (session_id, project_id, seq, role, content, search_tokens, created_at)
      VALUES ('s-legacy', 'git:deadbeef12345678', 1, 'user', 'Remember strict TypeScript checks', 'remember strict typescript checks', 1700000000000);

      CREATE VIRTUAL TABLE session_highlights_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');

      CREATE TABLE user_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        normalized_key TEXT NOT NULL UNIQUE,
        observation TEXT NOT NULL,
        evidence_sessions_json TEXT NOT NULL DEFAULT '[]',
        seen_count INTEGER NOT NULL DEFAULT 1,
        promoted_memory_id INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE session_memory_state (
        session_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        is_subagent INTEGER NOT NULL DEFAULT 0,
        baseline_injected_at INTEGER,
        baseline_max_memory_id INTEGER NOT NULL DEFAULT 0,
        baseline_max_mutation_id INTEGER NOT NULL DEFAULT 0,
        baseline_profile_version INTEGER NOT NULL DEFAULT 0,
        injected_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        last_compaction_seq INTEGER NOT NULL DEFAULT -1,
        last_extracted_seq INTEGER NOT NULL DEFAULT -1,
        pending_sync_requested INTEGER NOT NULL DEFAULT 0,
        total_steps INTEGER NOT NULL DEFAULT 0,
        defer_steps INTEGER NOT NULL DEFAULT 0,
        reanchor_count INTEGER NOT NULL DEFAULT 0,
        auto_search_hits INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE dream_task_schedule (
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

      CREATE TABLE dream_runs (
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

      CREATE TABLE leases (
        lease_key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL
      );

      CREATE TABLE plugin_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  } finally {
    db.close()
  }
}

describe('@magic-memory/daemon -- HTTP, Auth, MCP, CLI Fallback, Worker, Launchd & Migration', () => {
  const tempDirs: string[] = []
  const cleanupTasks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const fn = cleanupTasks.pop()
      if (fn) {
        try {
          await fn()
        } catch {
          // Best-effort test cleanup
        }
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  })

  async function startTestDaemon(options: { llmAdapter?: AuxiliaryLlmAdapter; fetchImpl?: HttpFetchLike } = {}) {
    const dir = createTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'memory.db')
    const tokenPath = join(dir, 'daemon.token')

    const engine = new MemoryEngine(
      { dbPath },
      { defaultHarness: 'cli', fetchImpl: options.fetchImpl as never },
    )
    const worker = new QueueWorker(engine, {
      llmAdapter: options.llmAdapter,
      fetchImpl: options.fetchImpl,
    })
    const server = new DaemonServer({
      engine,
      worker,
      host: '127.0.0.1',
      port: 0,
      tokenPath,
      defaultCwd: dir,
    })
    const address = await server.start()

    cleanupTasks.push(async () => {
      worker.stop()
      await server.stop()
      engine.dispose()
    })

    return { dir, dbPath, tokenPath, engine, worker, server, address }
  }

  // -- 1. Security & Auth (401 without token leakage + Host/Origin validation) -

  it('auto-generates 256-bit 0600 token and rejects unauthenticated GET /, POST /api/magic-memory, and /mcp with 401 and zero token leakage', async () => {
    const { dbPath, tokenPath, server, address } = await startTestDaemon()

    // Token file was created with 64-char hex (256 bits) and 0600 mode on POSIX
    expect(existsSync(tokenPath)).toBe(true)
    expect(server.token).toMatch(/^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') {
      const mode = statSync(tokenPath).mode & 0o777
      expect(mode).toBe(0o600)
    }
    // Idempotent reload returns identical token
    expect(loadOrCreateDaemonToken(tokenPath)).toBe(server.token)

    // Unauthenticated GET /health returns minimal status without leaking dbPath, pid, hookSocketPath, or token
    const healthRes = await fetch(`${address.url}/health`)
    expect(healthRes.status).toBe(200)
    const healthText = await healthRes.text()
    expect(healthText).not.toContain(server.token)
    expect(healthText).not.toContain(dbPath)
    const healthJson = JSON.parse(healthText) as Record<string, unknown>
    expect(healthJson['ok']).toBe(true)
    expect(healthJson['status']).toBe('ok')
    expect(healthJson['schemaVersion']).toBe(LATEST_SUPPORTED_VERSION)
    expect(typeof healthJson['version']).toBe('string')
    expect(healthJson['dbPath']).toBeUndefined()
    expect(healthJson['pid']).toBeUndefined()
    expect(healthJson['hookSocketPath']).toBeUndefined()
    expect(healthJson['queueStats']).toBeUndefined()

    // Authenticated GET /health with valid Bearer token returns full diagnostic metadata
    const authedHealthRes = await fetch(`${address.url}/health`, {
      headers: { authorization: `Bearer ${server.token}` },
    })
    expect(authedHealthRes.status).toBe(200)
    const authedHealthJson = (await authedHealthRes.json()) as {
      ok: boolean
      status: string
      schemaVersion: number
      dbPath: string
      pid: number
      queuePending: number
      version: string
    }
    expect(authedHealthJson.ok).toBe(true)
    expect(authedHealthJson.status).toBe('ok')
    expect(authedHealthJson.schemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    expect(authedHealthJson.dbPath).toBe(dbPath)
    expect(authedHealthJson.pid).toBe(process.pid)
    expect(authedHealthJson.queuePending).toBe(0)
    expect(typeof authedHealthJson.version).toBe('string')

    // Unauthenticated GET / -> 401, zero token leakage in body or headers
    const rootUnauth = await fetch(`${address.url}/`)
    expect(rootUnauth.status).toBe(401)
    const rootBody = await rootUnauth.text()
    expect(rootBody).not.toContain(server.token)
    expect(rootBody).not.toContain(server.token.slice(0, 12))
    expect(Array.from(rootUnauth.headers.values()).join(' ')).not.toContain(server.token)

    // Wrong token on GET /?token=wrong -> 401, zero token leakage
    const rootWrong = await fetch(`${address.url}/?token=deadbeef`)
    expect(rootWrong.status).toBe(401)
    expect(await rootWrong.text()).not.toContain(server.token)

    // Unauthenticated POST /api/magic-memory -> 401, zero token leakage
    const apiUnauth = await fetch(`${address.url}/api/magic-memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'doctor', payload: {} }),
    })
    expect(apiUnauth.status).toBe(401)
    const apiBody = await apiUnauth.text()
    expect(apiBody).not.toContain(server.token)

    // Unauthenticated POST /mcp -> 401, zero token leakage
    const mcpUnauth = await fetch(`${address.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(mcpUnauth.status).toBe(401)
    expect(await mcpUnauth.text()).not.toContain(server.token)

    // Non-loopback Origin rejected with 403 (CSRF protection)
    const badOrigin = await fetch(`${address.url}/api/magic-memory`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${server.token}`,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ op: 'doctor', payload: {} }),
    })
    expect(badOrigin.status).toBe(403)

    // Authenticated GET / via ?token= serves single-file Web UI HTML with hardened CSP/headers & sets HttpOnly HMAC session cookie
    const authedHtmlRes = await fetch(`${address.url}/?token=${server.token}`)
    expect(authedHtmlRes.status).toBe(200)
    expect(authedHtmlRes.headers.get('content-type')).toContain('text/html')
    expect(authedHtmlRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(authedHtmlRes.headers.get('x-frame-options')).toBe('DENY')
    expect(authedHtmlRes.headers.get('referrer-policy')).toBe('no-referrer')
    const csp = authedHtmlRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self' 'unsafe-inline'")
    expect(csp).toContain("style-src 'self' 'unsafe-inline'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("base-uri 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'self'")
    expect(csp).not.toContain('unsafe-eval')
    const setCookie = authedHtmlRes.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('mm_ui_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).toContain('Path=/')
    expect(setCookie).not.toContain(server.token)
    const html = await authedHtmlRes.text()
    expect(html).toContain('<!doctype html>')
    expect(html).toContain('<div id="root">')
    expect(html).toContain('rel="icon"')

    // Reloading GET / (and /index.html) with ONLY the HMAC session cookie succeeds (no 401 after ?token= strip)
    const cookiePair = setCookie.split(';')[0] ?? ''
    const reloadRes = await fetch(`${address.url}/`, { headers: { cookie: cookiePair } })
    expect(reloadRes.status).toBe(200)
    expect(await reloadRes.text()).toContain('<div id="root">')

    // Invalid/forged cookie still returns 401 with zero token leakage
    const badCookieRes = await fetch(`${address.url}/`, { headers: { cookie: 'mm_ui_session=forged' } })
    expect(badCookieRes.status).toBe(401)
    expect(await badCookieRes.text()).not.toContain(server.token)

    // API, MCP, and admin endpoints remain strictly Bearer-only (cookie alone is rejected with 401)
    const apiWithCookieOnly = await fetch(`${address.url}/api/magic-memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ op: 'doctor', payload: {} }),
    })
    expect(apiWithCookieOnly.status).toBe(401)

    const mcpWithCookieOnly = await fetch(`${address.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(mcpWithCookieOnly.status).toBe(401)

    // GET /favicon.ico returns 204 (no browser 404 noise)
    const favRes = await fetch(`${address.url}/favicon.ico`)
    expect(favRes.status).toBe(204)
  })

  // -- 2. Authenticated /api/magic-memory CRUD, Search, Snapshots, Queue ------

  it('handles authenticated /api/magic-memory CRUD, search, snapshots, and queue status/process', async () => {
    const fakeLlm: AuxiliaryLlmAdapter = {
      name: 'fake-test-llm',
      async resolveRoute() {
        return { provider: 'test', model: 'mock-flash' }
      },
      async complete() {
        return { ok: true, text: VALID_EXTRACT_XML, route: { provider: 'test', model: 'mock-flash' } }
      },
    }
    const { engine, server, address } = await startTestDaemon({ llmAdapter: fakeLlm })
    engine.upsertProject('proj-rpc', 'RPC Project', '/tmp/proj-rpc')

    const callRpc = async (op: string, payload: Record<string, unknown> = {}) => {
      const res = await fetch(`${address.url}/api/magic-memory`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify({ op, payload }),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as { ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } }
    }

    // Create memory
    const created = await callRpc('memories.create', {
      projectId: 'proj-rpc',
      category: 'PROJECT_RULES',
      scope: 'project',
      content: 'Always run pnpm --filter @magic-memory/daemon build before shipping.',
      importance: 88,
      pinned: true,
    })
    expect(created.ok).toBe(true)
    const createdMem = created.value?.['memory'] as { id: number; content: string }
    expect(createdMem.id).toBeGreaterThan(0)

    // Update memory
    const updated = await callRpc('memories.update', {
      projectId: 'proj-rpc',
      id: createdMem.id,
      content: 'Always run daemon build and vitest suite before shipping.',
    })
    expect(updated.ok).toBe(true)

    // Search memory
    const searched = await callRpc('memories.search', {
      projectId: 'proj-rpc',
      query: 'vitest daemon build',
    })
    expect(searched.ok).toBe(true)
    const hits = searched.value?.['hits'] as Array<{ id: number; content: string }>
    expect(hits.some(h => h.id === createdMem.id)).toBe(true)

    // Archive & restore
    const archived = await callRpc('memories.archive', { projectId: 'proj-rpc', id: createdMem.id, reason: 'test' })
    expect(archived.ok).toBe(true)
    const restored = await callRpc('memories.restore', { projectId: 'proj-rpc', id: createdMem.id })
    expect(restored.ok).toBe(true)

    // Snapshots create & list
    const snapCreate = await callRpc('snapshots.create', { tag: 'ci-check' })
    expect(snapCreate.ok).toBe(true)
    const snapList = await callRpc('snapshots.list')
    expect(snapList.ok).toBe(true)
    const snapshots = snapList.value?.['snapshots'] as Array<{ tag: string; filename: string }>
    expect(snapshots.some(s => s.tag === 'ci-check')).toBe(true)

    // Enqueue turn -> queue.status -> queue.process (force)
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'proj-rpc',
      sessionId: 'sess-rpc-1',
      eventId: 'ev-1',
      userPrompt: 'Let us wire Calm-Memory turn queue into the HTTP daemon.',
      assistantResponse: 'Done, wired QueueWorker.drain into queue.process RPC.',
    })

    const qStatusBefore = await callRpc('queue.status')
    expect(qStatusBefore.ok).toBe(true)
    expect((qStatusBefore.value?.['stats'] as { pending: number }).pending).toBe(1)

    const qProcess = await callRpc('queue.process', { force: true })
    expect(qProcess.ok).toBe(true)
    expect(qProcess.value?.['batchesProcessed']).toBe(1)
    expect(qProcess.value?.['turnsProcessed']).toBe(1)
    expect(Number(qProcess.value?.['factsPromoted'])).toBe(2)

    const qStatusAfter = await callRpc('queue.status')
    expect((qStatusAfter.value?.['stats'] as { pending: number; processed: number }).pending).toBe(0)
    expect((qStatusAfter.value?.['stats'] as { processed: number }).processed).toBe(1)
  })

  // -- 3. Authenticated Streamable HTTP /mcp Client Call ----------------------

  it('serves Streamable HTTP /mcp client calls for ctx_memory write, ctx_search, and ctx_bootstrap', async () => {
    const { dir, engine, server, address } = await startTestDaemon()

    const transport = new StreamableHTTPClientTransport(new URL(`${address.url}/mcp`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${server.token}`,
        },
      },
    })
    const client = new Client({ name: 'daemon-test-client', version: '0.1.0' })
    await client.connect(transport)
    cleanupTasks.push(async () => {
      await client.close()
    })

    const toolsList = await client.listTools()
    const toolNames = toolsList.tools.map(t => t.name)
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'ctx_memory',
        'ctx_search',
        'ctx_bootstrap',
        'ctx_status',
        'ctx_extract',
        'ctx_dream',
      ]),
    )
    expect(toolNames).not.toContain('ctx_note')

    // 1. Write memory via MCP ctx_memory
    const writeRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: dir,
        category: 'ARCHITECTURE',
        content: 'Streamable HTTP MCP server runs at /mcp with Bearer token authentication.',
        importance: 85,
      },
    })
    expect(writeRes.isError).toBeFalsy()
    const writeText = (writeRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? ''
    const writeJson = JSON.parse(writeText) as {
      ok: boolean
      projectId: string
      action: string
      memory: { id: number; sourceHarness: string; content: string }
    }
    expect(writeJson.ok).toBe(true)
    expect(writeJson.action).toBe('created')
    expect(writeJson.memory.sourceHarness).toBe('mcp')

    // 2. Search via MCP ctx_search (excludes session by default, includes session when explicitly requested)
    engine.recordSessionHighlight(
      'mcp-prior-session',
      writeJson.projectId,
      1,
      'assistant',
      'Verbatim prior transcript about Streamable HTTP Bearer token verification.',
      'mcp',
    )
    // Seed unrelated background highlights so SQLite FTS5 BM25 IDF is well-defined
    engine.recordSessionHighlight(
      'mcp-prior-bg-1',
      writeJson.projectId,
      1,
      'assistant',
      'Reviewed Vite CSS tokens and light theme contrast ratios in UI package.',
      'mcp',
    )
    engine.recordSessionHighlight(
      'mcp-prior-bg-2',
      writeJson.projectId,
      1,
      'assistant',
      'Prepared macOS launchd plist dry-run verification checklist.',
      'mcp',
    )
    const searchRes = await client.callTool({
      name: 'ctx_search',
      arguments: {
        cwd: dir,
        query: 'Streamable HTTP Bearer token',
        include_visible: true,
      },
    })
    const searchText = (searchRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? ''
    const searchJson = JSON.parse(searchText) as {
      ok: boolean
      hits: Array<{ id: number; source: string; sourceHarness?: string }>
    }
    expect(searchJson.ok).toBe(true)
    expect(searchJson.hits.some(h => h.source === 'memory' && h.id === writeJson.memory.id)).toBe(true)
    expect(searchJson.hits.some(h => h.source === 'session')).toBe(false)

    const sessionSearchRes = await client.callTool({
      name: 'ctx_search',
      arguments: {
        cwd: dir,
        query: 'Streamable HTTP Bearer token',
        sources: ['session'],
        include_visible: true,
      },
    })
    const sessionSearchText = (sessionSearchRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? ''
    const sessionSearchJson = JSON.parse(sessionSearchText) as {
      ok: boolean
      hits: Array<{ id: number; source: string }>
    }
    expect(sessionSearchJson.ok).toBe(true)
    expect(sessionSearchJson.hits.length).toBeGreaterThan(0)
    expect(sessionSearchJson.hits.every(h => h.source === 'session')).toBe(true)

    // 3. Bootstrap via MCP ctx_bootstrap
    const bootRes = await client.callTool({
      name: 'ctx_bootstrap',
      arguments: {
        cwd: dir,
        session_id: 'mcp-session-1',
      },
    })
    const bootText = (bootRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? ''
    const bootJson = JSON.parse(bootText) as {
      ok: boolean
      projectId: string
      systemPrompt: string
      baseline: string
      includedIds: number[]
    }
    expect(bootJson.ok).toBe(true)
    expect(bootJson.projectId).toBe(writeJson.projectId)
    expect(bootJson.systemPrompt).toContain('ctx_memory')
    expect(bootJson.baseline).toContain('<magic-memory-baseline>')
    expect(bootJson.baseline).toContain('Streamable HTTP MCP server runs at /mcp')
    expect(bootJson.includedIds).toContain(writeJson.memory.id)
  })

  // -- 4. HttpOpenAiLlmAdapter Model Discovery & Zero CLI Fallback ------------

  it('discovers HTTP OpenAI-compatible GET /models and exposes settings.listHttpModels over daemon RPC', async () => {
    const requestedUrls: string[] = []
    const mockFetch: HttpFetchLike = async input => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.endsWith('/models')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () =>
            JSON.stringify({
              object: 'list',
              data: [
                { id: 'deepseek-v4.1-flash', owned_by: 'cpa' },
                { id: 'models/gemini-4-hydrogen', owned_by: 'google' },
              ],
            }),
        }
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          }),
      }
    }

    const cfg: SharedLlmConfig = {
      ...DEFAULT_LLM,
      mode: 'http-only',
      endpoint: 'https://llm.example.test/v1',
      model: 'deepseek-v4.1-flash',
      apiKey: 'sk-demo-key',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 15_000,
    }

    const adapter = new HttpOpenAiLlmAdapter(() => cfg, mockFetch)
    const models = await adapter.listAvailableModels()
    expect(models.map(m => m.id)).toEqual(['deepseek-v4.1-flash', 'gemini-4-hydrogen'])

    const { server, address } = await startTestDaemon({ fetchImpl: mockFetch })
    const rpcRes = await fetch(`${address.url}/api/magic-memory`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${server.token}`,
      },
      body: JSON.stringify({
        op: 'settings.listHttpModels',
        payload: { llm: cfg },
      }),
    })
    expect(rpcRes.status).toBe(200)
    const body = (await rpcRes.json()) as {
      ok: boolean
      value: { ok: boolean; models: Array<{ id: string }> }
    }
    expect(body.ok).toBe(true)
    expect(body.value.ok).toBe(true)
    expect(body.value.models.map(m => m.id)).toEqual(['deepseek-v4.1-flash', 'gemini-4-hydrogen'])
    expect(requestedUrls.filter(u => u.endsWith('/models')).length).toBeGreaterThanOrEqual(2)
  })

  // -- 5. QueueWorker E2E: Debounce -> Single Canonical Lease -> Claim -> Extract -> Ack

  it('drains turn queue E2E with Calm-Memory debounce, HttpOpenAiLlmAdapter, and single worker:turn_queue lease', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'memory.db'),
        llm: {
          mode: 'http-only',
          endpoint: 'https://llm.example.test/v1',
          model: 'deepseek-v4.1-flash',
          apiKey: 'sk-worker-key',
          apiKeyEnv: 'OPENAI_API_KEY',
          timeoutMs: 15_000,
        },
      },
      { defaultHarness: 'agy' },
    )
    cleanupTasks.push(() => engine.dispose())
    engine.upsertProject('proj-worker', 'Worker Repo', dir)

    const httpCalls = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: VALID_EXTRACT_XML }, finish_reason: 'stop' }],
        }),
    }))

    // Default HttpOpenAiLlmAdapter (mocked HTTP /chat/completions)
    const worker = new QueueWorker(engine, { fetchImpl: httpCalls })
    expect(QUEUE_WORKER_LEASE_KEY).toBe('worker:turn_queue')

    const baseTime = 1_750_000_000_000
    const enq = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'proj-worker',
      sessionId: 'sess-w1',
      eventId: 'turn-1',
      userPrompt: 'Set up the background worker with Calm-Memory debounce.',
      assistantResponse: 'Implemented QueueWorker with 300s idle / 900s max wait and single worker lease.',
      createdAt: baseTime,
    })
    expect(enq.action).toBe('enqueued')

    // 1. Before 300s idle debounce -> skipped without invoking LLM
    const debounced = await worker.drain({ force: false, now: baseTime + 60_000 })
    expect(debounced.batchesProcessed).toBe(0)
    expect(debounced.skippedReason).toBe('debouncing')
    expect(httpCalls).toHaveBeenCalledTimes(0)

    // 2. When another holder owns canonical 'worker:turn_queue' lease -> worker skips cleanly
    const heldWorkerLease = engine.leases.acquire(QUEUE_WORKER_LEASE_KEY, 60_000)
    expect(heldWorkerLease).not.toBeNull()
    const busy = await worker.drain({ force: true, now: baseTime + 305_000 })
    expect(busy.batchesProcessed).toBe(0)
    expect(busy.skippedReason).toBe('worker_busy')
    expect(httpCalls).toHaveBeenCalledTimes(0)
    heldWorkerLease?.release()

    // 3. After 300s idle debounce -> claims batch, extracts via HttpOpenAiLlmAdapter, acknowledges
    const drained = await worker.drain({ force: false, now: baseTime + 305_000 })
    expect(drained.batchesProcessed).toBe(1)
    expect(drained.turnsProcessed).toBe(1)
    expect(drained.factsPromoted).toBe(2)
    expect(httpCalls).toHaveBeenCalledTimes(1)

    const processedRow = engine.turnQueue.getRecentTurns(5, 'proj-worker')[0]!
    expect(processedRow.status).toBe('processed')
    expect(processedRow.batchId).toBeTruthy()
    expect(engine.listEpisodes('proj-worker', 10)).toHaveLength(1)
    expect(engine.listMemories({ projectId: 'proj-worker' })).toHaveLength(2)
  })

  // -- 6. install-launchd Dry-Run Plist XML & migrate-dsh-db Dry-Run + Apply --

  it('renders valid macOS launchd plist XML in dry-run mode without invoking launchctl', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const launchctlSpy = vi.fn()

    const res = installLaunchdAgent({
      apply: false,
      outputDir: dir,
      host: '127.0.0.1',
      port: 19500,
      dbPath: join(dir, 'memory.db'),
      homeDir: dir,
      execLaunchctl: launchctlSpy,
    })

    expect(res.applied).toBe(false)
    expect(launchctlSpy).not.toHaveBeenCalled()
    expect(res.plistPath).toBe(join(dir, 'local.magic-memory.daemon.plist'))
    expect(existsSync(res.plistPath)).toBe(true)
    expect(res.bootstrapCommand).toContain('launchctl bootstrap gui/')
    expect(res.plistXml).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(res.plistXml).toContain('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"')
    expect(res.plistXml).toContain('<key>Label</key>')
    expect(res.plistXml).toContain('<string>local.magic-memory.daemon</string>')
    expect(res.plistXml).toContain('<key>ProgramArguments</key>')
    expect(res.plistXml).toContain('<string>19500</string>')

    // Also test via runCli (default dry-run, no --apply)
    let cliOut = ''
    const code = await runCli(
      ['daemon', 'install-launchd', '--output-dir', join(dir, 'cli-out'), '--port', '19600'],
      { stdout: s => { cliOut += s } },
    )
    expect(code).toBe(0)
    const cliJson = JSON.parse(cliOut) as { applied: boolean; plistXml: string; bootstrapCommand: string }
    expect(cliJson.applied).toBe(false)
    expect(cliJson.plistXml).toContain('<string>19600</string>')
    expect(cliJson.bootstrapCommand).toContain('launchctl bootstrap')

    // Standalone pure renderer check (includes ~/.local/bin in PATH, stages runtime under homeDir, sets headless daemon flag, and avoids Cellar path on macOS)
    const rawXml = renderLaunchdPlist({ port: 19456, homeDir: dir })
    expect(rawXml).toContain('<string>19456</string>')
    expect(rawXml).toContain(`>${join(dir, 'runtime', 'cli.mjs')}<`)
    expect(rawXml).toContain('<key>WorkingDirectory</key>')
    expect(rawXml).toContain('<key>MAGIC_MEMORY_HEADLESS_DAEMON</key>')
    expect(rawXml).toContain('/.local/bin:/opt/homebrew/bin')
    if (process.platform === 'darwin' && existsSync('/opt/homebrew/bin/node')) {
      expect(rawXml).toContain('<string>/opt/homebrew/bin/node</string>')
      expect(rawXml).not.toContain('/Cellar/node/')
    }

    // Apply mode stages self-contained runtime files under <homeDir>/runtime/ (TCC-safe outside ~/Desktop)
    const applyDir = createTempDir('mm-launchd-apply-')
    tempDirs.push(applyDir)
    const applySpy = vi.fn()
    const appliedRes = installLaunchdAgent({
      apply: true,
      outputDir: join(applyDir, 'agents'),
      homeDir: applyDir,
      execLaunchctl: applySpy,
    })
    expect(appliedRes.applied).toBe(true)
    expect(existsSync(join(applyDir, 'runtime', 'cli.mjs'))).toBe(true)
    expect(existsSync(join(applyDir, 'runtime', 'web-ui.html'))).toBe(true)
    expect(applySpy).toHaveBeenCalledWith(expect.arrayContaining(['bootstrap']))
  })

  it('handles poison-pill retries, Dreamer lease mutual exclusion, and CLI doctor/snapshot/queue commands', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'memory.db')
    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    cleanupTasks.push(() => engine.dispose())
    engine.upsertProject('proj-pill', 'Pill Repo', dir)

    let failTurns = true
    const flakyLlm: AuxiliaryLlmAdapter = {
      name: 'flaky-test-llm',
      async resolveRoute() {
        return { provider: 'test', model: 'mock' }
      },
      async complete() {
        if (failTurns) {
          return {
            ok: false,
            failureClass: 'provider_error',
            message: 'Simulated transient upstream outage',
            route: { provider: 'test', model: 'mock' },
          }
        }
        return { ok: true, text: VALID_EXTRACT_XML, route: { provider: 'test', model: 'mock' } }
      },
    }

    const worker = new QueueWorker(engine, { llmAdapter: flakyLlm })
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'proj-pill',
      sessionId: 'sess-p1',
      eventId: 'ev-p1',
      userPrompt: 'First turn in poison pill test.',
      assistantResponse: 'First response in poison pill test.',
    })
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'proj-pill',
      sessionId: 'sess-p1',
      eventId: 'ev-p2',
      userPrompt: 'Second turn in poison pill test.',
      assistantResponse: 'Second response in poison pill test.',
    })

    // Repeated failures hit MAX_TURN_ATTEMPTS (6) after poison-pill single-item splitting at >= 3
    for (let i = 0; i < 12; i++) {
      const stats = engine.turnQueue.getQueueStats()
      if (stats.pending === 0) break
      await worker.drain({ force: true })
    }
    const afterFails = engine.turnQueue.getQueueStats()
    expect(afterFails.failed).toBe(2)
    expect(afterFails.pending).toBe(0)

    // Requeue via CLI and drain once LLM recovers
    let requeueOut = ''
    expect(await runCli(['queue', 'requeue', '--db', dbPath], { stdout: s => { requeueOut += s } })).toBe(0)
    expect((JSON.parse(requeueOut) as { requeued: number }).requeued).toBe(2)

    failTurns = false
    const recovered = await worker.drain({ force: true })
    expect(recovered.turnsProcessed).toBe(2)
    expect(recovered.errors).toHaveLength(0)

    // Dreamer lease mutual exclusion: when another holder owns the project dream lease, tick skips it
    const heldLease = engine.leases.acquire('dream:memory:proj-pill', 60_000)
    expect(heldLease).not.toBeNull()
    const tickWhileLocked = await worker.tick()
    expect(tickWhileLocked.dreamRuns.filter(r => r.projectId === 'proj-pill')).toHaveLength(0)
    heldLease?.release()

    // CLI doctor + snapshot create/list/restore in temp dir
    let doctorOut = ''
    expect(await runCli(['doctor', '--db', dbPath], { stdout: s => { doctorOut += s } })).toBe(0)
    expect((JSON.parse(doctorOut) as { ok: boolean }).ok).toBe(true)

    let snapCreateOut = ''
    expect(await runCli(['snapshot', 'create', 'pre-test', '--db', dbPath], { stdout: s => { snapCreateOut += s } })).toBe(0)
    const snapFilename = (JSON.parse(snapCreateOut) as { snapshot: { filename: string } }).snapshot.filename
    expect(snapFilename).toContain('pre-test')

    let snapListOut = ''
    expect(await runCli(['snapshot', 'list', '--db', dbPath], { stdout: s => { snapListOut += s } })).toBe(0)
    expect((JSON.parse(snapListOut) as { snapshots: Array<{ filename: string }> }).snapshots.some(s => s.filename === snapFilename)).toBe(true)
  })

  it('rejects non-loopback Host headers (DNS rebinding) and supports MCP ctx_status and ctx_extract', async () => {
    const fakeLlm: AuxiliaryLlmAdapter = {
      name: 'fake-mcp-llm',
      async resolveRoute() {
        return { provider: 'test', model: 'mock' }
      },
      async complete() {
        return { ok: true, text: VALID_EXTRACT_XML, route: { provider: 'test', model: 'mock' } }
      },
    }
    const { dir, engine, server, address } = await startTestDaemon({ llmAdapter: fakeLlm })

    // Verify Host header DNS rebinding guard directly via Node http request
    const { request } = await import('node:http')
    const rebindStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: address.port,
          path: '/health',
          method: 'GET',
          headers: { host: 'evil.example.com:19456' },
        },
        res => {
          res.resume()
          resolveStatus(res.statusCode ?? 0)
        },
      )
      req.on('error', rejectStatus)
      req.end()
    })
    expect(rebindStatus).toBe(403)

    // Verify GET / works with Authorization: Bearer header as well as ?token=
    const htmlWithBearer = await fetch(`${address.url}/`, {
      headers: { authorization: `Bearer ${server.token}` },
    })
    expect(htmlWithBearer.status).toBe(200)
    expect(await htmlWithBearer.text()).toContain('Magic Memory Daemon Console')

    // Connect MCP client and verify ctx_memory write, ctx_status, ctx_extract
    const transport = new StreamableHTTPClientTransport(new URL(`${address.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${server.token}` } },
    })
    const client = new Client({ name: 'daemon-test-client-2', version: '0.1.0' })
    await client.connect(transport)
    cleanupTasks.push(async () => {
      await client.close()
    })

    const memWrite = await client.callTool({
      name: 'ctx_memory',
      arguments: { action: 'write', cwd: dir, category: 'PROJECT_RULES', content: 'Verify WAL snapshot integrity before restore.' },
    })
    const memWriteJson = JSON.parse(((memWrite.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      ok: boolean
      projectId: string
      memory: { id: number }
    }
    expect(memWriteJson.ok).toBe(true)
    expect(memWriteJson.memory.id).toBeGreaterThan(0)

    const statusRes = await client.callTool({
      name: 'ctx_status',
      arguments: { cwd: dir },
    })
    const statusJson = JSON.parse(((statusRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      ok: boolean
      doctor: { ok: boolean }
      overview: { activeMemoryCount: number }
    }
    expect(statusJson.ok).toBe(true)
    expect(statusJson.doctor.ok).toBe(true)
    expect(statusJson.overview.activeMemoryCount).toBe(1)

    engine.turnQueue.enqueueTurn({
      sourceHarness: 'mcp',
      projectId: memWriteJson.projectId,
      sessionId: 'mcp-sess-extract',
      userPrompt: 'Extract this queued turn via ctx_extract MCP tool.',
      assistantResponse: 'Draining queued turn via QueueWorker.',
    })
    const extractRes = await client.callTool({
      name: 'ctx_extract',
      arguments: { cwd: dir, force: true },
    })
    const extractJson = JSON.parse(((extractRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      ok: boolean
      queue: { turnsProcessed: number; factsPromoted: number }
    }
    expect(extractJson.ok).toBe(true)
    expect(extractJson.queue.turnsProcessed).toBe(1)
    expect(extractJson.queue.factsPromoted).toBe(2)
  })

  it('supports standalone scripts/migrate-dsh-db.mjs (v2 -> v4) and scripts/install-local.mjs runtime-only asset filtering', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const sourcePath = join(dir, 'legacy-dsh', 'memory.db')
    const targetPath = join(dir, 'shared-home', 'memory.db')
    const configPath = join(dir, 'shared-home', 'config.json')
    const backupsDir = join(dir, 'shared-home', 'backups')
    mkdirSync(join(dir, 'legacy-dsh'), { recursive: true })
    createV2SourceDb(sourcePath)

    // 1. Dry-run inspects source read-only and creates ZERO target/backup/config files
    const dryJson = migrateDshDatabase({
      dryRun: true,
      sourcePath,
      targetPath,
      configPath,
      backupsDir,
    })
    expect(dryJson.dryRun).toBe(true)
    expect(dryJson.sourceExists).toBe(true)
    expect(dryJson.sourceSchemaVersion).toBe(2)
    expect(dryJson.upgradedSchemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    expect(dryJson.rowCounts?.projects).toBe(1)
    expect(dryJson.rowCounts?.memories).toBe(1)
    expect(dryJson.rowCounts?.highlights).toBe(1)
    expect(existsSync(targetPath)).toBe(false)
    expect(existsSync(configPath)).toBe(false)
    expect(existsSync(backupsDir)).toBe(false)

    // 2. Real migration in temp dir backs up source, copies cleanly, upgrades v2 -> v4, writes config.json
    const applied = migrateDshDatabase({
      dryRun: false,
      sourcePath,
      targetPath,
      configPath,
      backupsDir,
    })
    expect(applied.dryRun).toBe(false)
    expect(applied.upgradedSchemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    expect(applied.backupPath && existsSync(applied.backupPath)).toBe(true)
    expect(existsSync(targetPath)).toBe(true)
    expect(existsSync(configPath)).toBe(true)

    const cfgJson = JSON.parse(readFileSync(configPath, 'utf8')) as { dbPath?: string }
    expect(cfgJson.dbPath).toBe(targetPath)

    // Verify upgraded DB opens cleanly at LATEST_SUPPORTED_VERSION and preserved legacy rows
    const migratedEngine = new MemoryEngine({ dbPath: targetPath })
    cleanupTasks.push(() => migratedEngine.dispose())
    expect(migratedEngine.storage.schemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    const mems = migratedEngine.listMemories({ projectId: 'git:deadbeef12345678' })
    expect(mems).toHaveLength(1)
    expect(mems[0]?.content).toBe('Use strict TypeScript checks in CI')
    expect(mems[0]?.sourceHarness).toBe('dsh')

    // 3. install-local.mjs copies ONLY runtime AGY plugin assets (never src/ or tsconfig.json)
    const fakeAgySrc = join(dir, 'src-agy')
    const fakeAgyDst = join(dir, 'target-agy')
    const fakeDshSrc = join(dir, 'src-dsh')
    mkdirSync(join(fakeAgySrc, 'dist'), { recursive: true })
    mkdirSync(join(fakeAgySrc, 'src'), { recursive: true })
    mkdirSync(join(fakeAgySrc, 'rules'), { recursive: true })
    mkdirSync(fakeDshSrc, { recursive: true })
    writeFileSync(join(fakeAgySrc, 'plugin.json'), '{"name":"magic-memory"}\n', 'utf8')
    writeFileSync(join(fakeAgySrc, 'dist', 'hook-agy.mjs'), '// bundle\n', 'utf8')
    writeFileSync(join(fakeAgySrc, 'dist', 'hook-agy-fast'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))
    writeFileSync(join(fakeAgySrc, 'rules', 'AGENTS.md'), '# rules\n', 'utf8')
    writeFileSync(join(fakeAgySrc, 'rules', '._AGENTS.md'), Buffer.from([0x00, 0x05, 0x16, 0x07, 0xff, 0xfe]))
    writeFileSync(join(fakeAgySrc, 'dist', '.DS_Store'), 'junk\n', 'utf8')
    writeFileSync(join(fakeAgySrc, 'src', 'hook-agy.ts'), '// dev source\n', 'utf8')
    writeFileSync(join(fakeAgySrc, 'tsconfig.json'), '{}\n', 'utf8')
    writeFileSync(join(fakeDshSrc, 'package.json'), '{"name":"dsh-magic-memory"}\n', 'utf8')

    const fakeRuntimeDir = join(dir, 'runtime-stage')
    const agyDry = installAgyPlugin({
      dryRun: true,
      sourceDir: fakeAgySrc,
      targetDir: fakeAgyDst,
      backupsDir,
      runtimeDir: fakeRuntimeDir,
    })
    expect(agyDry.dryRun).toBe(true)
    expect(existsSync(fakeAgyDst)).toBe(false)
    expect(existsSync(join(fakeRuntimeDir, 'hook-agy-fast'))).toBe(false)

    const agyApplied = installAgyPlugin({
      dryRun: false,
      sourceDir: fakeAgySrc,
      targetDir: fakeAgyDst,
      backupsDir,
      runtimeDir: fakeRuntimeDir,
    })
    expect(agyApplied.dryRun).toBe(false)
    expect(existsSync(join(fakeAgyDst, 'plugin.json'))).toBe(true)
    expect(existsSync(join(fakeAgyDst, 'dist', 'hook-agy.mjs'))).toBe(true)
    // Native binary is staged to non-TCC runtimeDir and excluded from AGY plugin dir to keep plugin 100% UTF-8
    expect(existsSync(join(fakeAgyDst, 'dist', 'hook-agy-fast'))).toBe(false)
    expect(existsSync(join(fakeRuntimeDir, 'hook-agy-fast'))).toBe(true)
    expect(existsSync(join(fakeAgyDst, 'rules', 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(fakeAgyDst, 'rules', '._AGENTS.md'))).toBe(false)
    expect(existsSync(join(fakeAgyDst, 'dist', '.DS_Store'))).toBe(false)
    expect(existsSync(join(fakeAgyDst, 'src'))).toBe(false)
    expect(existsSync(join(fakeAgyDst, 'tsconfig.json'))).toBe(false)

    const dshDry = installDshLocal({
      dryRun: true,
      sourceDir: fakeDshSrc,
      profilePath: join(dir, 'dsh-profile', 'package.json'),
      backupsDir,
    })
    expect(dshDry.dryRun).toBe(true)
    expect(existsSync(join(dir, 'dsh-profile', 'package.json'))).toBe(false)
  })

  it('supports CLI project list and project merge commands end-to-end', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'project-merge-cli.db')

    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'cli' })
    seed.upsertProject('git:old0000000000001', 'Alpha', '/tmp/alpha')
    seed.upsertProject('git:new0000000000002', 'Alpha', '/tmp/alpha')
    seed.writeMemory({
      projectId: 'git:old0000000000001',
      category: 'CONFIG_VALUES',
      content: 'Alpha listens on port 4011.',
      importance: 80,
    })
    seed.dispose()

    let listOut = ''
    const listCode = await runCli(['project', 'list', '--db', dbPath], {
      stdout: s => {
        listOut += s
      },
    })
    expect(listCode).toBe(0)
    const listed = JSON.parse(listOut) as { projects: Array<{ projectId: string }> }
    expect(listed.projects.map(p => p.projectId)).toContain('git:old0000000000001')

    let mergeOut = ''
    const mergeCode = await runCli(
      ['project', 'merge', 'git:old0000000000001', 'git:new0000000000002', '--db', dbPath],
      {
        stdout: s => {
          mergeOut += s
        },
      },
    )
    expect(mergeCode).toBe(0)
    const merged = JSON.parse(mergeOut) as { merged: boolean; memoriesMoved: number }
    expect(merged.merged).toBe(true)
    expect(merged.memoriesMoved).toBe(1)

    const verify = new MemoryEngine({ dbPath })
    cleanupTasks.push(() => verify.dispose())
    expect(verify.getProject('git:old0000000000001')).toBeNull()
    expect(verify.listMemories({ projectId: 'git:new0000000000002' })).toHaveLength(1)
    expect(verify.runDoctor().ok).toBe(true)
  })

  it('resolves MCP project_id by display_name and path without creating ghost projects, and filters via min_score', async () => {
    const { engine, server, address } = await startTestDaemon()

    const repoRoot = createTempDir('mm-daemon-deskex-')
    tempDirs.push(repoRoot)
    const deskexDir = join(repoRoot, 'deskex')
    mkdirSync(deskexDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main', deskexDir], { stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: deskexDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: deskexDir, stdio: 'ignore' })
    writeFileSync(join(deskexDir, 'README.md'), '# deskex\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: deskexDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: deskexDir, stdio: 'ignore' })

    const deskexProj = await engine.resolveAndRegisterProject(deskexDir)
    const mem = engine.writeMemory({
      projectId: deskexProj.projectId,
      category: 'ARCHITECTURE',
      content: 'Deskex pointer tunnel relays hidpi cursor events across macOS and Windows.',
      importance: 92,
    }).memory
    const weakMem = engine.writeMemory({
      projectId: deskexProj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Background retry queue uses tunnel log marker with low priority.',
      importance: 10,
    }).memory
    for (const filler of [
      'Installer builds signed MSIX bundles for Windows release workflows.',
      'Clipboard sync ignores binary images larger than 20 MiB.',
      'Tray icon uses monochrome template glyph on macOS.',
      'Audio loopback stream defaults to 48 kHz stereo PCM.',
      'Settings modal stores theme preference in local JSON.',
    ]) {
      engine.writeMemory({
        projectId: deskexProj.projectId,
        category: 'CONFIG_VALUES',
        content: filler,
        importance: 50,
      })
    }

    // Duplicate display_name: empty ghost vs active project
    engine.upsertProject('dir:gamma-empty', 'Gamma', '/tmp/gamma-empty')
    engine.upsertProject('dir:gamma-active', 'gamma', '/tmp/gamma-active')
    engine.writeMemory({
      projectId: 'dir:gamma-active',
      category: 'PROJECT_RULES',
      content: 'Gamma active project rule for daemon MCP resolution.',
      importance: 85,
    })

    const transport = new StreamableHTTPClientTransport(new URL(`${address.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${server.token}` } },
    })
    const client = new Client({ name: 'daemon-resolve-test', version: '0.1.0' })
    await client.connect(transport)
    cleanupTasks.push(async () => {
      await client.close()
    })

    const tools = await client.listTools()
    const searchTool = tools.tools.find(t => t.name === 'ctx_search')
    expect(searchTool?.inputSchema.properties).toHaveProperty('min_score')

    // 1. display_name fallback (case-insensitive) resolves to git:<sha> without creating a ghost "deskex" project
    const byName = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'DeSkEx', query: 'pointer tunnel hidpi cursor', include_visible: true },
    })
    const byNameJson = JSON.parse(((byName.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      ok: boolean
      projectId: string
      hits: Array<{ id: number; score: number }>
    }
    expect(byNameJson.ok).toBe(true)
    expect(byNameJson.projectId).toBe(deskexProj.projectId)
    expect(byNameJson.hits.some(h => h.id === mem.id)).toBe(true)
    expect(engine.getProject('DeSkEx')).toBeNull()
    expect(engine.getProject('deskex')).toBeNull()

    // 2. Filesystem path project_id resolves cleanly
    const byPath = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: deskexDir, query: 'pointer tunnel hidpi cursor', include_visible: true },
    })
    const byPathJson = JSON.parse(((byPath.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      ok: boolean
      projectId: string
      hits: Array<{ id: number }>
    }
    expect(byPathJson.ok).toBe(true)
    expect(byPathJson.projectId).toBe(deskexProj.projectId)
    expect(byPathJson.hits.some(h => h.id === mem.id)).toBe(true)

    // 3. Duplicate displayName picks the project with active memories
    const byDup = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'Gamma', query: 'daemon MCP resolution', include_visible: true },
    })
    const byDupJson = JSON.parse(((byDup.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      ok: boolean
      projectId: string
      hits: Array<{ id: number }>
    }
    expect(byDupJson.ok).toBe(true)
    expect(byDupJson.projectId).toBe('dir:gamma-active')
    expect(byDupJson.hits).toHaveLength(1)

    // 4. Unknown project_id on read-only ctx_search does NOT pollute projects table
    const byUnknown = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'nonexistent-ghost-proj', query: 'anything', include_visible: true },
    })
    expect((JSON.parse(((byUnknown.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as { ok: boolean }).ok).toBe(true)
    expect(engine.getProject('nonexistent-ghost-proj')).toBeNull()

    // 5. min_score filtering runs inside UnifiedSearchEngine BEFORE limit slicing and recordRetrieval:
    //    default 0.34 drops weakMem (without incrementing retrievalCount), min_score=0 returns it, min_score=0.99 filters all
    const defaultFloor = await client.callTool({
      name: 'ctx_search',
      arguments: {
        project_id: 'deskex',
        query: 'pointer tunnel hidpi cursor events macOS Windows',
        include_visible: true,
      },
    })
    const defaultFloorJson = JSON.parse(((defaultFloor.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      totalCandidates: number
      hits: Array<{ id: number; score: number }>
    }
    expect(defaultFloorJson.hits.length).toBeGreaterThanOrEqual(1)
    expect(defaultFloorJson.hits.every(h => h.score >= 0.34)).toBe(true)
    expect(defaultFloorJson.hits[0]?.id).toBe(mem.id)
    expect(defaultFloorJson.hits.some(h => h.id === weakMem.id)).toBe(false)
    expect(engine.getMemory(weakMem.id)?.retrievalCount).toBe(0)

    const noFloor = await client.callTool({
      name: 'ctx_search',
      arguments: {
        project_id: 'deskex',
        query: 'pointer tunnel hidpi cursor events macOS Windows',
        min_score: 0,
        include_visible: true,
      },
    })
    const noFloorJson = JSON.parse(((noFloor.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      totalCandidates: number
      hits: Array<{ id: number; score: number }>
    }
    expect(noFloorJson.hits.length).toBeGreaterThan(defaultFloorJson.hits.length)
    expect(noFloorJson.totalCandidates).toBeGreaterThan(defaultFloorJson.totalCandidates)
    expect(noFloorJson.hits.some(h => h.id === weakMem.id && h.score < 0.34)).toBe(true)
    expect(engine.getMemory(weakMem.id)?.retrievalCount).toBe(1)

    const strictFloor = await client.callTool({
      name: 'ctx_search',
      arguments: {
        project_id: 'deskex',
        query: 'pointer tunnel hidpi cursor events macOS Windows',
        min_score: 0.99,
        include_visible: true,
      },
    })
    const strictFloorJson = JSON.parse(((strictFloor.content as Array<{ text?: string }>)[0]?.text) ?? '{}') as {
      hits: unknown[]
    }
    expect(strictFloorJson.hits).toHaveLength(0)
  })

  it('evicts idle Streamable HTTP MCP sessions after mcpSessionIdleTtlMs without leaking memory', async () => {
    const dir = createTempDir('mm-daemon-ttl-')
    tempDirs.push(dir)
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db') }, { defaultHarness: 'cli' })
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(dir, 'daemon.token'),
      mcpSessionIdleTtlMs: 120,
    })
    const address = await server.start()
    cleanupTasks.push(async () => {
      await server.stop()
      engine.dispose()
    })

    // Initialize an MCP session via raw HTTP POST /mcp so we capture mcp-session-id directly
    const initRes = await fetch(`${address.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${server.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'ttl-test', version: '0.1.0' },
        },
      }),
    })
    expect(initRes.status).toBe(200)
    const sid = initRes.headers.get('mcp-session-id')
    expect(sid).toBeTruthy()
    expect(server.activeMcpSessionCount).toBe(1)

    // Wait past idle TTL (120ms) and confirm session is evicted cleanly
    await new Promise(r => setTimeout(r, 260))
    expect(server.activeMcpSessionCount).toBe(0)

    const staleRes = await fetch(`${address.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${server.token}`,
        'mcp-session-id': sid!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(staleRes.status).toBe(404)
  })

  it('enforces cfg.enabled, subagentPolicy, merge aliases, and consistent autoSearchHits via core shared modules', async () => {
    const dir = createTempDir('mm-core-shared-')
    tempDirs.push(dir)
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db') }, { defaultHarness: 'cli' })
    cleanupTasks.push(() => engine.dispose())
    engine.upsertProject('proj-shared', 'SharedProj', dir)

    // 1. Canonical write + legacy & canonical merge aliases
    const w1 = await executeCtxMemory(engine, {
      action: 'write',
      project_id: 'SharedProj',
      category: 'PROJECT_RULES',
      content: 'Always run vitest before opening a PR.',
    })
    const w2 = await executeCtxMemory(engine, {
      action: 'write',
      project_id: 'proj-shared',
      category: 'PROJECT_RULES',
      content: 'Also run pnpm typecheck before opening a PR.',
    })
    expect(w1.ok).toBe(true)
    expect(w2.ok).toBe(true)
    const m1 = (w1.data['memory'] as { id: number }).id
    const m2 = (w2.data['memory'] as { id: number }).id

    const merged = await executeCtxMemory(engine, {
      action: 'merge',
      targetId: m1,
      sourceIds: [m2],
      mergedContent: 'Always run vitest and pnpm typecheck before opening a PR.',
    })
    expect(merged.ok).toBe(true)
    expect(engine.getMemory(m1)?.content).toContain('vitest and pnpm typecheck')
    expect(engine.getMemory(m2)?.status).toBe('superseded')

    // 2. Subagent policy enforcement (search-only blocks write, allows list/search; off blocks all)
    await engine.updateSettings({ subagentPolicy: 'search-only' })
    const subWrite = await executeCtxMemory(
      engine,
      { action: 'write', project_id: 'proj-shared', category: 'NAMING', content: 'Blocked subagent write.' },
      { isSubagent: true },
    )
    expect(subWrite.ok).toBe(false)
    const subList = await executeCtxMemory(engine, { action: 'list', project_id: 'proj-shared' }, { isSubagent: true })
    expect(subList.ok).toBe(true)
    await engine.updateSettings({ subagentPolicy: 'off' })
    const subSearchOff = await executeCtxSearch(engine, { query: 'vitest', project_id: 'proj-shared' }, { isSubagent: true })
    expect(subSearchOff.ok).toBe(false)

    // 3. InjectionCoordinator: isEffectiveContainerDir override + buildAndCommitBaseline + runAutoSearchRecall hitCount accounting
    expect(isEffectiveContainerDir(engine, { projectId: 'proj-shared', isContainerDir: true })).toBe(false)
    expect(isEffectiveContainerDir(engine, { projectId: 'dir:empty-container', isContainerDir: true })).toBe(true)

    await engine.updateSettings({
      autoSearch: { enabled: true, scoreThreshold: 0.35, maxHints: 4, minPromptChars: 8 },
    })
    engine.writeMemory({
      projectId: 'proj-shared',
      category: 'CONFIG_VALUES',
      content: 'Quantum telemetry collector listens on TCP port 54321.',
      importance: 75,
    })
    engine.writeMemory({
      projectId: 'proj-shared',
      category: 'CONFIG_VALUES',
      content: 'Quantum telemetry collector batches spans every 5 seconds.',
      importance: 72,
    })
    for (const filler of [
      'Desktop icon uses monochrome SVG template.',
      'Snapshot backups run VACUUM INTO with integrity_check.',
      'Release pipeline signs DMG archives with notarization.',
      'Sidebar filter collapses empty categories automatically.',
    ]) {
      engine.writeMemory({ projectId: 'proj-shared', category: 'ARCHITECTURE', content: filler, importance: 55 })
    }

    const baseRes = buildAndCommitBaseline(engine, {
      sessionId: 'sess-coord-1',
      projectId: 'proj-shared',
      displayName: 'SharedProj',
      sourceHarness: 'dsh',
      incTotalSteps: 1,
    })
    expect(baseRes.rendered?.text).toContain('vitest and pnpm typecheck')

    const recall = await runAutoSearchRecall(engine, {
      sessionId: 'sess-coord-1',
      projectId: 'proj-shared',
      sourceHarness: 'dsh',
      rawPrompt: 'How is the quantum telemetry collector port and batch interval configured?',
    })
    expect(recall).not.toBeNull()
    expect(recall!.hint.hitCount).toBe(2)
    const st = engine.getSessionState('sess-coord-1')
    expect(st?.autoSearchHits).toBe(2)
    expect(st?.hintedKeys.length).toBe(2)

    // 4. cfg.enabled = false blocks all mutating/search/bootstrap/extract/dream tools cleanly
    await engine.updateSettings({ enabled: false })
    expect((await executeCtxMemory(engine, { action: 'list', project_id: 'proj-shared' })).ok).toBe(false)
    expect((await executeCtxSearch(engine, { query: 'quantum', project_id: 'proj-shared' })).ok).toBe(false)
    expect((await executeCtxBootstrap(engine, { project_id: 'proj-shared' })).ok).toBe(false)
    expect((await executeCtxExtract(engine, { project_id: 'proj-shared' })).ok).toBe(false)
    expect((await executeCtxDream(engine, { project_id: 'proj-shared' })).ok).toBe(false)

    // 5. CLI `dream status` and `dream run --task housekeep --project *` work end-to-end
    const cliDir = createTempDir('mm-cli-dream-')
    try {
      const cliDb = join(cliDir, 'memory.db')
      let statusOut = ''
      const statusCode = await runCli(['dream', 'status', '--db', cliDb], { stdout: s => { statusOut += s } })
      expect(statusCode).toBe(0)
      const statusJson = JSON.parse(statusOut) as { projects: Array<{ projectId: string; tasks: Array<{ taskName: string }> }> }
      expect(statusJson.projects[0]?.tasks.map(t => t.taskName)).toEqual(['housekeep', 'curate', 'audit'])

      let runOut = ''
      const runCode = await runCli(['dream', 'run', '--task', 'housekeep', '--project', '*', '--db', cliDb], { stdout: s => { runOut += s } })
      expect(runCode).toBe(0)
      const runJson = JSON.parse(runOut) as { projectId: string; task: string; runs: Array<{ taskName: string }> }
      expect(runJson.projectId).toBe('*')
      expect(runJson.task).toBe('housekeep')
      expect(runJson.runs.every(r => r.taskName === 'housekeep')).toBe(true)
    } finally {
      rmSync(cliDir, { recursive: true, force: true })
    }
  })
})
