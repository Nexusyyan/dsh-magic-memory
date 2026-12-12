import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DreamerScheduler } from '../src/background/dreamer.js'
import { evaluateClaimSafety, runHousekeep } from '../src/background/dreamer-tasks.js'
import {
  EXTRACTOR_SYSTEM_PROMPT,
  GLOBAL_EXTRACTOR_SYSTEM_PROMPT,
  SessionExtractor,
  buildExtractorSystemPrompt,
  isEmptyReceiptEpisode,
  isNoisyExtractedFact,
  isTrivialTranscriptSlice,
  parseExtractionManifest,
  turnsToTranscriptEntries,
} from '../src/background/extractor.js'
import { QUEUE_WORKER_LEASE_KEY, QueueWorker } from '../src/background/queue-worker.js'
import { DEFAULT_LLM } from '../src/config.js'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import {
  CompositeLlmAdapter,
  type AuxiliaryCompletionRequest,
  type AuxiliaryLlmAdapter,
  type AuxiliaryLlmOutcome,
} from '../src/llm/adapter.js'
import {
  HttpOpenAiLlmAdapter,
  MAX_HTTP_LLM_RESPONSE_BYTES,
  type HttpFetchLike,
} from '../src/llm/http-adapter.js'
import {
  BASELINE_CATEGORY_ORDER,
  STATIC_MEMORY_SYSTEM_PROMPT,
  effectiveAutoSearchPromptLength,
  renderAutoSearchHint,
  renderBaselinePayload,
  renderDeltaPayload,
  sanitizeAutoSearchPrompt,
  selectBaselineProjectMemories,
} from '../src/prompt/builder.js'
import { isMultiRepoContainerDir } from '../src/storage/project-identity.js'
import { GLOBAL_PROJECT_ID, type MemoryRecord } from '../src/shared/types.js'

const engines: MemoryEngine[] = []
const tempDirs: string[] = []

function makeTempDir(prefix = 'dmm-core-bg-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

function makeMockAdapter(responder: (sys: string, user: string) => string): AuxiliaryLlmAdapter {
  return {
    name: 'mock',
    listAvailableModels: async () => [
      { provider: 'mock', providerName: 'Mock', id: 'mock-aux', name: 'Mock Aux' },
    ],
    resolveRoute: async () => ({ provider: 'mock', model: 'mock-aux' }),
    complete: async (params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> => {
      const text = responder(params.systemPrompt, params.userPrompt)
      return {
        ok: true,
        text,
        route: params.route ?? { provider: 'mock', model: 'mock-aux' },
      }
    },
  }
}

afterEach(() => {
  while (engines.length > 0) engines.pop()!.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('HttpOpenAiLlmAdapter & CompositeLlmAdapter (tool-free safety, 2MB cap, fallback)', () => {
  it('sends tool-free chat/completions requests and rejects responses with tool_calls or oversized bodies', async () => {
    let lastBody: Record<string, unknown> | null = null
    let mode: 'ok' | 'tool_calls' | 'oversized' = 'ok'

    const mockFetch: HttpFetchLike = async (_url, init) => {
      lastBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (mode === 'tool_calls') {
        const body = JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'rm', arguments: '{}' } }],
              },
            },
          ],
        })
        return { ok: true, status: 200, text: async () => body }
      }
      if (mode === 'oversized') {
        return {
          ok: true,
          status: 200,
          headers: { get: name => (name.toLowerCase() === 'content-length' ? String(MAX_HTTP_LLM_RESPONSE_BYTES + 10) : null) },
          text: async () => 'x',
        }
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }),
      }
    }

    const adapter = new HttpOpenAiLlmAdapter(
      () => ({
        ...DEFAULT_LLM,
        mode: 'http-only',
        endpoint: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'test-key',
      }),
      mockFetch,
    )

    const okRes = await adapter.complete({
      route: await adapter.resolveRoute(),
      systemPrompt: 'sys',
      userPrompt: 'ping',
      maxTokens: 64,
      timeoutMs: 5000,
      purpose: 'test',
    })
    expect(okRes.ok).toBe(true)
    expect(lastBody?.['tools']).toBeUndefined()
    expect(lastBody?.['tool_choice']).toBeUndefined()

    mode = 'tool_calls'
    const tcRes = await adapter.complete({
      route: await adapter.resolveRoute(),
      systemPrompt: 'sys',
      userPrompt: 'ping',
      maxTokens: 64,
      timeoutMs: 5000,
      purpose: 'test',
    })
    expect(tcRes.ok).toBe(false)
    if (!tcRes.ok) {
      expect(tcRes.failureClass).toBe('parse_failed')
      expect(tcRes.message).toContain('tool_calls')
    }

    mode = 'oversized'
    const bigRes = await adapter.complete({
      route: await adapter.resolveRoute(),
      systemPrompt: 'sys',
      userPrompt: 'ping',
      maxTokens: 64,
      timeoutMs: 5000,
      purpose: 'test',
    })
    expect(bigRes.ok).toBe(false)
    if (!bigRes.ok) {
      expect(bigRes.message).toContain('exceeds')
    }
  })

  it('falls back across adapters in CompositeLlmAdapter when primary has no_models', async () => {
    const emptyPrimary: AuxiliaryLlmAdapter = {
      name: 'empty-host',
      resolveRoute: async () => null,
      complete: async () => ({
        ok: false,
        failureClass: 'no_models',
        message: 'host offline',
        route: null,
      }),
    }
    const secondary = makeMockAdapter(() => 'FALLBACK_OK')
    const composite = new CompositeLlmAdapter([emptyPrimary, secondary])

    const res = await composite.complete({
      route: null,
      systemPrompt: 'sys',
      userPrompt: 'user',
      maxTokens: 64,
      timeoutMs: 5000,
      purpose: 'test',
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.text).toBe('FALLBACK_OK')
  })
})

describe('parseExtractionManifest & SessionExtractor (host-agnostic TranscriptEntry[] + feedback filter)', () => {
  it('parses well-formed <extract> manifest and fails closed on truncated XML', () => {
    const xml = `
<extract>
  <episode type="architecture" importance="85">
    <title>Migrated auth to JWT &amp; Redis</title>
    <summary>Switched session cookies to short-lived JWTs with refresh tokens in Redis.</summary>
    <decision>Refresh TTL set to 14 days</decision>
  </episode>
  <facts>
    <fact category="ARCHITECTURE" importance="88">Authentication uses 15-minute JWTs with Redis refresh rotation.</fact>
  </facts>
  <user_observations>
    <user_observation>User prefers explicit TypeScript return types on exported functions.</user_observation>
  </user_observations>
</extract>`
    const parsed = parseExtractionManifest(xml)
    expect(parsed).not.toBeNull()
    expect(parsed!.episode?.title).toBe('Migrated auth to JWT & Redis')
    expect(parsed!.facts).toHaveLength(1)
    expect(parsed!.userObservations).toEqual([])

    expect(parseExtractionManifest('<extract><episode><title>Truncated')).toBeNull()
    expect(parseExtractionManifest('No XML envelope here')).toBeNull()
  })

  it('extracts episodes and facts with sourceHarness, honors cfg.llm.timeoutMs, and skips synthetic memory tags', async () => {
    let seenUserPrompt = ''
    let seenTimeoutMs = 0
    const llm: AuxiliaryLlmAdapter = {
      name: 'mock',
      resolveRoute: async () => ({ provider: 'mock', model: 'mock-aux' }),
      complete: async params => {
        seenUserPrompt = params.userPrompt
        seenTimeoutMs = params.timeoutMs
        return {
          ok: true,
          route: params.route ?? { provider: 'mock', model: 'mock-aux' },
          text: `
<extract>
  <episode type="bugfix" importance="80">
    <title>Fixed SQLite busy lock retry</title>
    <summary>Added WAL mode and 5000ms busy_timeout so concurrent processes do not hit SQLITE_BUSY.</summary>
    <decision>Enable WAL pragma at connection open</decision>
  </episode>
  <facts>
    <fact category="PROJECT_RULES" importance="90">Always configure SQLite with WAL mode and busy_timeout=5000.</fact>
    <fact category="CONSTRAINTS" importance="85">Zero native C++ SQLite addons allowed; rely exclusively on node:sqlite.</fact>
  </facts>
</extract>`,
        }
      },
    }

    const engine = new MemoryEngine(
      {
        dbPath: ':memory:',
        llm: { timeoutMs: 42_000 },
        extractor: { enabled: true, triggerTokens: 10, cooldownSeconds: 0 },
      },
      { llmAdapter: llm, defaultHarness: 'agy' },
    )
    engines.push(engine)

    const extractor = new SessionExtractor(engine)
    const proj = engine.upsertProject('proj-ext', 'Ext', '/ext')

    const res = await extractor.extractTranscript({
      sessionId: 'sess-agy-1',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      force: true,
      entries: [
        { seq: 1, role: 'user', text: '<magic-memory-baseline>MUST NOT BE SENT TO EXTRACTOR</magic-memory-baseline>' },
        { seq: 2, role: 'user', text: 'We are hitting SQLITE_BUSY under parallel runs, please fix it without native modules.' },
        { seq: 3, role: 'assistant', text: 'I enabled WAL mode and PRAGMA busy_timeout = 5000 on node:sqlite.' },
      ],
    })

    expect(res.status).toBe('extracted')
    expect(seenTimeoutMs).toBe(42_000)
    expect(seenUserPrompt).not.toContain('MUST NOT BE SENT TO EXTRACTOR')
    expect(EXTRACTOR_SYSTEM_PROMPT).not.toContain('<user_observations>')
    expect(GLOBAL_EXTRACTOR_SYSTEM_PROMPT).not.toContain('<user_observations>')
    expect(buildExtractorSystemPrompt(false)).toBe(EXTRACTOR_SYSTEM_PROMPT)
    expect(buildExtractorSystemPrompt(true)).toBe(GLOBAL_EXTRACTOR_SYSTEM_PROMPT)
    expect(res.episode?.sourceHarness).toBe('agy')
    expect(res.episode?.status).toBe('active')
    expect(res.factsPromoted).toBe(2)
    expect(res.observationsRecorded).toBe(0)
    expect(engine.listPendingUserObservations()).toHaveLength(0)

    const mems = engine.listMemories({ projectId: proj.projectId })
    expect(mems).toHaveLength(2)
    expect(mems.every(m => m.sourceHarness === 'agy')).toBe(true)
    expect(engine.getSessionState('sess-agy-1')?.lastExtractedSeq).toBe(3)

    // Verify turnsToTranscriptEntries helper
    const q1 = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: proj.projectId,
      sessionId: 'sess-agy-2',
      userPrompt: 'Explain WAL snapshots',
      assistantResponse: 'We use VACUUM INTO for online WAL snapshots.',
      toolSummary: 'read snapshots.ts',
    })
    const entries = turnsToTranscriptEntries([q1.item])
    expect(entries.map(e => e.role)).toEqual(['user', 'tool_result', 'assistant'])
  })
})

describe('Dreamer 6-Task Self-Maintenance, Claim-Safety & Episode Aging (30d/90d)', () => {
  it('enforces claim-safety guards directly', () => {
    const baseMem = (overrides: Partial<MemoryRecord>): MemoryRecord => ({
      id: 1,
      projectId: 'p1',
      category: 'ARCHITECTURE',
      content: 'This is a detailed architectural description explaining all five services and their strict boundaries.',
      contentHash: 'abc',
      importance: 70,
      scope: 'project',
      status: 'active',
      sourceKind: 'agent',
      sourceSessionId: null,
      sourceHarness: 'dsh',
      backingFiles: [],
      mappingOrigin: 'unmapped',
      verificationState: 'unverified',
      lastVerifiedAt: null,
      retrievalCount: 0,
      pinned: false,
      shareable: true,
      expiresAt: null,
      supersededById: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...overrides,
    })

    expect(evaluateClaimSafety(baseMem({ category: 'PROJECT_RULES' }), { action: 'archive' }).allowed).toBe(false)
    expect(evaluateClaimSafety(baseMem({ pinned: true }), { action: 'archive' }).allowed).toBe(false)
    expect(
      evaluateClaimSafety(baseMem({}), { action: 'update', newContent: 'Short summary.', consolidation: false }).allowed,
    ).toBe(false)
    expect(
      evaluateClaimSafety(baseMem({}), { action: 'update', newContent: 'Short consolidated.', consolidation: true })
        .allowed,
    ).toBe(true)
  })

  it('executes Route-B Dreamer curate + pure-SQL housekeep, category rotation, incremental skip gate, and retired-task skip', async () => {
    const repoDir = makeTempDir('dmm-dream-repo-')
    let llmCalls = 0
    const curatedCategories: string[] = []

    const llm = makeMockAdapter((sys, user) => {
      llmCalls += 1
      const catMatch = /strictly within category ([A-Z_]+)/.exec(sys)
      if (catMatch) curatedCategories.push(catMatch[1]!)
      const ids = Array.from(user.matchAll(/<memory id="(\d+)"/g)).map(m => m[1]!)
      if (catMatch?.[1] === 'CONFIG_VALUES' && ids.length >= 2) {
        return `<curate><merge target="${ids[0]}" sources="${ids[1]}">SQLite uses WAL mode with 5000ms busy timeout and 900s JWT token TTL.</merge></curate>`
      }
      return '<curate></curate>'
    })

    const engine = new MemoryEngine(
      {
        dbPath: ':memory:',
        dreamer: { enabled: true, tickIntervalMinutes: 60 },
      },
      { llmAdapter: llm, defaultHarness: 'dsh' },
    )
    engines.push(engine)

    const dreamer = new DreamerScheduler(engine)
    const proj = engine.upsertProject('proj-dream', 'DreamRepo', repoDir)

    // Seed 5 CONFIG_VALUES (largest), 4 PROJECT_RULES, and 4 CONSTRAINTS to verify rotation
    const mCfg1 = engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'SQLite uses WAL mode with 5000ms busy timeout.', importance: 75 }).memory
    const mCfg2 = engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'JWT token TTL is configured to 900 seconds.', importance: 75 }).memory
    engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'HTTP server listen port defaults to 3000.', importance: 60 })
    engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'Max JSON payload size is 2MB.', importance: 60 })
    engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'Loopback RPC port defaults to 19732.', importance: 65 })

    for (let i = 1; i <= 4; i++) {
      engine.writeMemory({ projectId: proj.projectId, category: 'PROJECT_RULES', content: `Project rule invariant number ${i} for release hygiene.`, importance: 85 })
      engine.writeMemory({ projectId: proj.projectId, category: 'CONSTRAINTS', content: `Runtime constraint number ${i} on SQLite locking.`, importance: 80 })
    }

    const now = Date.now()
    const mExpired = engine.writeMemory({
      projectId: proj.projectId,
      category: 'NAMING',
      content: 'Temporary migration branch prefix temp-v1.',
      importance: 40,
      expiresAt: now - 10_000,
    }).memory

    // Seed episodes (fresh, 35d cooling, 100d historic, 120d resolved)
    const epFresh = engine.recordEpisode({ sessionId: 's-ep-1', projectId: proj.projectId, startSeq: 1, endSeq: 2, title: 'Fresh Episode', summary: 'Recent work', createdAt: now - 5 * 86_400_000 })
    const epOld35 = engine.recordEpisode({ sessionId: 's-ep-2', projectId: proj.projectId, startSeq: 1, endSeq: 2, title: '35-day Episode', summary: 'Should cool', createdAt: now - 35 * 86_400_000 })
    const epOld100 = engine.recordEpisode({ sessionId: 's-ep-3', projectId: proj.projectId, startSeq: 1, endSeq: 2, title: '100-day Episode', summary: 'Should become historic', createdAt: now - 100 * 86_400_000 })
    const epResolvedOld = engine.recordEpisode({ sessionId: 's-ep-4', projectId: proj.projectId, status: 'resolved', startSeq: 1, endSeq: 2, title: 'Resolved Old', summary: 'Stays resolved', createdAt: now - 120 * 86_400_000 })

    // Seed old (>30d) and recent session_highlights + old (>14d) processed/failed turn_queue + expired lease
    engine.recordSessionHighlight('s-old', proj.projectId, 1, 'user', 'Legacy session highlight older than thirty days.')
    engine.storage.db.prepare("UPDATE session_highlights SET created_at = ? WHERE session_id = 's-old'").run(now - 45 * 86_400_000)
    engine.recordSessionHighlight('s-fresh', proj.projectId, 1, 'user', 'Recent session highlight within retention window.')

    const oldTurn = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: proj.projectId,
      sessionId: 's-old-turn',
      userPrompt: 'Old failed turn prompt',
      assistantResponse: 'Old failed turn reply',
      createdAt: now - 20 * 86_400_000,
    }).item
    engine.storage.db.prepare("UPDATE turn_queue SET status = 'failed' WHERE id = ?").run(oldTurn.id)
    engine.storage.db
      .prepare("INSERT INTO leases (lease_key, owner_id, owner_pid, expires_at, heartbeat_at) VALUES ('stale:test', 'old-owner', ?, ?, ?)")
      .run(process.pid, now - 60_000, now - 120_000)

    // 1. Default runManual executes ONLY curate (which bundles pure-SQL housekeep Phase A)
    const runs1 = await dreamer.runManual(proj.projectId)
    expect(runs1).toHaveLength(1)
    expect(runs1[0]?.taskName).toBe('curate')
    expect(runs1[0]?.status).toBe('success')
    expect(llmCalls).toBe(1)
    expect(curatedCategories).toEqual(['CONFIG_VALUES'])

    // Verify housekeep Phase A mutations + FTS consistency
    const epsById = new Map(engine.listEpisodes(proj.projectId, 20).map(e => [e.id, e]))
    expect(epsById.get(epFresh.id)?.status).toBe('active')
    expect(epsById.get(epOld35.id)?.status).toBe('cooling')
    expect(epsById.get(epOld100.id)?.status).toBe('historic')
    expect(epsById.get(epResolvedOld.id)?.status).toBe('resolved')
    expect(engine.getMemory(mCfg2.id)?.status).toBe('superseded')
    expect(engine.getMemory(mCfg2.id)?.supersededById).toBe(mCfg1.id)
    expect(engine.getMemory(mExpired.id)?.status).toBe('archived')
    const remainingHighlights = engine.storage.db.prepare('SELECT session_id FROM session_highlights WHERE project_id = ?').all(proj.projectId) as { session_id: string }[]
    expect(remainingHighlights.map(r => r.session_id)).toEqual(['s-fresh'])
    expect(engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM turn_queue WHERE id = ?').get(oldTurn.id)).toEqual({ cnt: 0 })
    expect(engine.storage.db.prepare("SELECT COUNT(*) AS cnt FROM leases WHERE lease_key = 'stale:test'").get()).toEqual({ cnt: 0 })
    expect(engine.runDoctor().ftsConsistent).toBe(true)

    // 2. Incremental watermark gate: immediate second run with 0 new/updated memories skips with 0 LLM calls
    const runs2 = await dreamer.runManual(proj.projectId, 'curate')
    expect(runs2[0]?.status).toBe('skipped')
    expect(llmCalls).toBe(1)

    // Even if Phase A housekeep expires a memory, Phase B still skips with 0 LLM calls
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'NAMING',
      content: 'Expired temp marker that must not trigger LLM curation.',
      importance: 40,
      expiresAt: now - 5_000,
    })
    // Reset project memory_epoch back to run1's epoch via a fresh curate after adding an expired row ->
    // verify standalone runHousekeep also works deterministically with 0 LLM calls
    const directLease = engine.leases.acquire(`dream:memory:${proj.projectId}`, 60_000)!
    const hkDirect = runHousekeep(engine, proj.projectId, directLease, Date.now())
    directLease.release()
    expect(hkDirect.ok).toBe(true)
    if (hkDirect.ok) expect(hkDirect.stats.expiredArchived).toBe(1)

    // 3. Category rotation: new memory unlocks Run 2 and Run 3 -> rotates fairly across all 3 eligible categories without starving or repeating
    engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'Another config value added after run 1.', importance: 70 })
    const runs3 = await dreamer.runManual(proj.projectId, 'curate')
    expect(runs3[0]?.status).toBe('success')
    expect(curatedCategories).toHaveLength(2)
    expect(curatedCategories[0]).toBe('CONFIG_VALUES')
    expect(['PROJECT_RULES', 'CONSTRAINTS']).toContain(curatedCategories[1])

    engine.writeMemory({ projectId: proj.projectId, category: 'CONFIG_VALUES', content: 'Yet another config value added after run 2.', importance: 70 })
    const runs4 = await dreamer.runManual(proj.projectId, 'curate')
    expect(runs4[0]?.status).toBe('success')
    expect(curatedCategories).toHaveLength(3)
    expect(new Set(curatedCategories)).toEqual(new Set(['CONFIG_VALUES', 'PROJECT_RULES', 'CONSTRAINTS']))
    expect(llmCalls).toBe(3)

    // 4. All 5 retired task names gracefully return status: 'skipped' with 0 LLM calls
    for (const retired of ['map-memories', 'verify', 'classify-memories', 'retrospective', 'review-user-memories'] as const) {
      const [rec] = await dreamer.runManual(proj.projectId, retired)
      expect(rec?.status).toBe('skipped')
      expect(rec?.summary).toContain('retired')
    }
    expect(llmCalls).toBe(3)

    dreamer.stop()
  })
})

describe('Prompt builder pure functions (KV-cache-stable baseline, delta, auto-search hint)', () => {
  it('renders deterministic baseline, delta, and auto-search payloads', () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' })
    engines.push(engine)
    const pid = 'proj-prompt'
    engine.upsertProject(pid, 'PromptRepo', '/prompt')
    const m = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Always keep baseline prompt byte-stable.',
      importance: 95,
    }).memory
    const note = engine.addNote({
      projectId: pid,
      title: 'Release note',
      content: 'Check changelog before tagging.',
    })

    expect(STATIC_MEMORY_SYSTEM_PROMPT).toContain('ctx_memory')

    const base = renderBaselinePayload({
      displayName: 'PromptRepo',
      userProfile: [],
      projectMemories: [m],
      workspaceMemories: [],
      activeNotes: [note],
      userProfileBudgetTokens: 600,
      baselineBudgetTokens: 3200,
    })
    expect(base).not.toBeNull()
    expect(base!.text).toContain('<magic-memory-baseline>')
    expect(base!.text).toContain('### PROJECT_RULES')
    expect(base!.includedIds).toEqual([m.id])

    const delta = renderDeltaPayload({
      newMemories: [m],
      mutations: [],
      budgetTokens: 800,
    })
    expect(delta?.text).toContain('<memory-updates>')

    const hint = renderAutoSearchHint(
      [
        {
          source: 'memory',
          id: m.id,
          score: 0.72,
          bm25Score: 0.7,
          lexicalScore: 0.8,
          vectorScore: null,
          title: '[PROJECT_RULES] #1',
          content: m.content,
          projectId: pid,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        },
      ],
      0.42,
    )
    expect(hint?.hitCount).toBe(1)
    expect(hint?.text).toContain('<memory-recall-hint>')
    expect(base!.text).toContain('ctx_memory')
  })

  it('enforces CATEGORY_PRIORITY order, lean baseline eligibility, truncation, container-dir detection, and extractor noise filters', () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' })
    engines.push(engine)
    const pid = 'proj-lean'
    engine.upsertProject(pid, 'LeanRepo', '/lean')

    const mRule = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'All migrations must run inside a single SQLite transaction.',
      importance: 85,
    }).memory
    const mConstraint = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Never spawn osascript for macOS permissions.',
      importance: 80,
    }).memory
    const mLowConstraint = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Minor low-importance preference.',
      importance: 55,
    }).memory
    const mArchHigh = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Core workspace layout: 4 crates in single Cargo root.',
      importance: 88,
    }).memory
    const mArchMed = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Button label in settings view uses subtle outline styling.',
      importance: 72,
    }).memory
    const mConfigUnpinned = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Local preview server runs on port 4174.',
      importance: 90,
    }).memory
    const mConfigPinned = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Production DB DSN lives in Secrets Vault entry PROD_DB_URL.',
      importance: 60,
      pinned: true,
    }).memory
    const mNaming = engine.writeMemory({
      projectId: pid,
      category: 'NAMING',
      content: 'Internal helper file is named foo_bar.ts.',
      importance: 75,
    }).memory
    const mLong = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: `Very long rule: ${'detail '.repeat(80)}`,
      importance: 90,
    }).memory

    expect(BASELINE_CATEGORY_ORDER.indexOf('CONSTRAINTS')).toBeLessThan(
      BASELINE_CATEGORY_ORDER.indexOf('ARCHITECTURE'),
    )

    const allMems = engine.getBaselineMemories(pid).projectMemories
    const eligible = selectBaselineProjectMemories(allMems)
    const eligibleIds = eligible.map(x => x.id)
    expect(eligibleIds).toContain(mRule.id)
    expect(eligibleIds).toContain(mConstraint.id)
    expect(eligibleIds).toContain(mArchHigh.id)
    expect(eligibleIds).toContain(mConfigPinned.id)
    expect(eligibleIds).not.toContain(mLowConstraint.id)
    expect(eligibleIds).not.toContain(mArchMed.id)
    expect(eligibleIds).not.toContain(mConfigUnpinned.id)
    expect(eligibleIds).not.toContain(mNaming.id)

    const rendered = renderBaselinePayload({
      displayName: 'LeanRepo',
      userProfile: [],
      projectMemories: allMems,
      workspaceMemories: [],
      activeNotes: [],
      userProfileBudgetTokens: 600,
      baselineBudgetTokens: 1000,
    })
    expect(rendered).not.toBeNull()
    const constraintsIdx = rendered!.text.indexOf('### CONSTRAINTS')
    const archIdx = rendered!.text.indexOf('### ARCHITECTURE')
    expect(constraintsIdx).toBeGreaterThan(-1)
    expect(archIdx).toBeGreaterThan(constraintsIdx)
    expect(rendered!.text).toContain(`[ctx_memory get #${mLong.id}]`)
    expect(rendered!.text).not.toContain('4174')

    // Multi-repo container dir detection
    const container = makeTempDir('dmm-container-')
    mkdirSync(join(container, 'repo-a', '.git'), { recursive: true })
    expect(isMultiRepoContainerDir(container)).toBe(false)
    mkdirSync(join(container, 'repo-b', '.git'), { recursive: true })
    expect(isMultiRepoContainerDir(container)).toBe(true)

    // Deterministic extractor noise filter
    expect(isNoisyExtractedFact('Release v0.2.0 CI workflow run ID is 46355025876.')).toBe(true)
    expect(isNoisyExtractedFact('Local app relaunched (PID 27822) after update.')).toBe(true)
    expect(isNoisyExtractedFact('QA output saved under /tmp/demo-hud-qa.a1b2c3.')).toBe(true)
    expect(isNoisyExtractedFact('a'.repeat(650))).toBe(true)
    expect(isNoisyExtractedFact('Strict known_hosts verification requires SHA-256 fingerprint prompt.')).toBe(false)
  })

  it('runs canonical QueueWorker with single worker:turn_queue lease, <2 entry guard, debounce, and batch_receipts idempotency', async () => {
    let llmCalls = 0
    const llm = makeMockAdapter(() => {
      llmCalls += 1
      return [
        '<extract>',
        '  <episode type="work" importance="75">',
        '    <title>Lifted canonical QueueWorker</title>',
        '    <summary>Moved QueueWorker into core with single lease key.</summary>',
        '  </episode>',
        '  <facts>',
        '    <fact category="ARCHITECTURE" importance="85">QueueWorker coordinates turn draining via canonical lease worker:turn_queue.</fact>',
        '  </facts>',
        '</extract>',
      ].join('\n')
    })

    const engine = new MemoryEngine({ dbPath: ':memory:' }, { llmAdapter: llm, defaultHarness: 'agy' })
    engines.push(engine)
    const proj = engine.upsertProject('proj-qw', 'QueueWorkerRepo', '/qw')
    const worker = new QueueWorker(engine, { llmAdapter: llm })

    const baseTime = 1_750_000_000_000
    // 1. Trivial single-entry turn (< 2 entries) is skipped with 0 LLM calls and acknowledged
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: proj.projectId,
      sessionId: 's-trivial',
      userPrompt: 'Only user text without reply',
      assistantResponse: '',
      createdAt: baseTime,
    })
    const rTrivial = await worker.drain({ force: true, now: baseTime + 1_000 })
    expect(rTrivial.batchesProcessed).toBe(1)
    expect(rTrivial.turnsProcessed).toBe(1)
    expect(llmCalls).toBe(0)

    // 2. Real turn honors single canonical lease key `worker:turn_queue`
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: proj.projectId,
      sessionId: 's-real',
      userPrompt: 'Refactor queue draining into a single canonical QueueWorker.',
      assistantResponse: 'Lifted QueueWorker into packages/core with lease worker:turn_queue.',
      createdAt: baseTime + 2_000,
    })
    const externalLease = engine.leases.acquire(QUEUE_WORKER_LEASE_KEY, 60_000)!
    expect(externalLease).not.toBeNull()
    const busyRes = await worker.drain({ force: true, now: baseTime + 3_000 })
    expect(busyRes.skippedReason).toBe('worker_busy')
    expect(llmCalls).toBe(0)
    externalLease.release()

    // 3. After releasing canonical lease, drain extracts facts and records batch_receipt
    const okRes = await worker.drain({ force: true, now: baseTime + 4_000 })
    expect(okRes.batchesProcessed).toBe(1)
    expect(okRes.factsPromoted).toBe(1)
    expect(okRes.observationsRecorded).toBe(0)
    expect(llmCalls).toBe(1)
    worker.stop()
  })

  it('handles global-only (no-project) baseline, extraction, dreamer runs, and atomic purgeProject', async () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' })
    engines.push(engine)

    // Writing with projectId=__global__ normalizes scope/category to global USER_PROFILE
    const normalized = engine.writeMemory({
      projectId: GLOBAL_PROJECT_ID,
      category: 'PROJECT_RULES',
      content: 'Prefer concise Chinese responses and pure ASCII source code.',
      importance: 90,
      pinned: true,
    })
    expect(normalized.memory.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(normalized.memory.scope).toBe('global')
    expect(normalized.memory.category).toBe('USER_PROFILE')

    // getBaselineMemories(__global__) returns userProfile only, never duplicating into projectMemories
    const baseline = engine.getBaselineMemories(GLOBAL_PROJECT_ID)
    expect(baseline.userProfile.map(m => m.id)).toContain(normalized.memory.id)
    expect(baseline.projectMemories).toEqual([])
    expect(baseline.workspaceMemories).toEqual([])

    // renderBaselinePayload(globalOnly: true) suppresses project-memory & notes and emits global-only footer
    const rendered = renderBaselinePayload({
      displayName: 'Global User Profile',
      userProfile: baseline.userProfile,
      projectMemories: baseline.userProfile,
      workspaceMemories: [],
      activeNotes: [
        {
          id: 1,
          projectId: GLOBAL_PROJECT_ID,
          sessionId: null,
          title: 'Temp note',
          content: 'Should not appear in global-only baseline',
          conditionExpr: null,
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      userProfileBudgetTokens: 600,
      baselineBudgetTokens: 1000,
      globalOnly: true,
    })
    expect(rendered).not.toBeNull()
    expect(rendered!.text).toContain('<user-profile>')
    expect(rendered!.text).toContain('global-only mode')
    expect(rendered!.text).toContain('project_id: "__global__"')
    expect(rendered!.text).not.toContain('<project-memory')
    expect(rendered!.text).not.toContain('<active-notes>')

    // Global-only extraction uses GLOBAL_EXTRACTOR_SYSTEM_PROMPT, records global episode + observations,
    // and fail-closed skips any project <fact> elements emitted by the LLM.
    const capturedPrompts: Array<{ systemPrompt: string; userPrompt: string }> = []
    const globalExtractXml = [
      '<extract>',
      '  <episode type="work" importance="72">',
      '    <title>Planned weekly macOS software maintenance</title>',
      '    <summary>Reviewed Homebrew update flow without an active repository.</summary>',
      '    <decision>Skip daily proxy app during unattended updates</decision>',
      '  </episode>',
      '  <facts>',
      '    <fact category="PROJECT_RULES" importance="85">Hallucinated project fact that must NOT be promoted in global-only mode.</fact>',
      '  </facts>',
      '  <user_observations>',
      '    <user_observation>User prefers dry-run checks before automated system updates.</user_observation>',
      '  </user_observations>',
      '</extract>',
    ].join('\n')

    const extractor = new SessionExtractor(
      engine,
      makeMockAdapter((systemPrompt, userPrompt) => {
        capturedPrompts.push({ systemPrompt, userPrompt })
        return globalExtractXml
      }),
    )

    const extractRes = await extractor.extractTranscript({
      sessionId: 'global-sess-1',
      projectId: GLOBAL_PROJECT_ID,
      entries: [
        { seq: 1, role: 'user', text: 'Help me design a weekly software update checklist with dry-run.' },
        { seq: 2, role: 'assistant', text: 'Sure, we can structure a dry-run check first and skip your daily proxy.' },
      ],
      force: true,
    })

    expect(extractRes.status).toBe('extracted')
    expect(extractRes.factsPromoted).toBe(0)
    expect(extractRes.factsDeduplicated).toBe(0)
    expect(extractRes.observationsRecorded).toBe(0)
    expect(extractRes.episode?.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(capturedPrompts[0]?.systemPrompt).toBe(GLOBAL_EXTRACTOR_SYSTEM_PROMPT)
    expect(capturedPrompts[0]?.userPrompt).toContain('<existing_user_profile>')
    expect(capturedPrompts[0]?.userPrompt).not.toContain('<existing_project_memory>')
    expect(
      engine.listMemories({ projectId: GLOBAL_PROJECT_ID, scope: 'all', status: 'all' }),
    ).toHaveLength(1)

    // Dreamer manual runs on __global__ gracefully return skipped for retired review-user-memories
    const dreamer = new DreamerScheduler(
      engine,
      makeMockAdapter(() => ''),
    )
    const globalRuns = await dreamer.runManual(GLOBAL_PROJECT_ID)
    expect(globalRuns.map(r => r.taskName)).toEqual(['review-user-memories'])
    expect(globalRuns[0]?.status).toBe('skipped')
    expect(await dreamer.runManual(GLOBAL_PROJECT_ID, 'map-memories')).toEqual([])

    // Atomic purgeProject cleans all project rows & FTS tables while keeping __global__ intact
    const ghostProj = engine.upsertProject('dir:ghost1234567890', 'magic-memory', '/tmp/fake-plugin')
    engine.writeMemory({
      projectId: ghostProj.projectId,
      category: 'PROJECT_RULES',
      content: 'Ghost project rule to purge.',
      importance: 80,
    })
    engine.recordEpisode({
      sessionId: 'ghost-sess',
      projectId: ghostProj.projectId,
      startSeq: 0,
      endSeq: 2,
      episodeType: 'work',
      importance: 60,
      title: 'Ghost episode',
      summary: 'Ghost summary',
      keyDecisions: [],
    })
    engine.addNote({
      projectId: ghostProj.projectId,
      title: 'Ghost note',
      content: 'Ghost note content',
    })
    engine.recordSessionHighlight('ghost-sess', ghostProj.projectId, 0, 'user', 'Ghost highlight', 'agy')
    engine.ensureSessionState('ghost-sess', ghostProj.projectId, false, 'agy')
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: ghostProj.projectId,
      sessionId: 'ghost-sess',
      userPrompt: 'Ghost prompt',
      assistantResponse: 'Ghost reply',
    })

    expect(() => engine.purgeProject(GLOBAL_PROJECT_ID)).toThrow(/Cannot purge/)
    const purged = engine.purgeProject(ghostProj.projectId)
    expect(purged.projectDeleted).toBe(true)
    expect(purged.memoriesDeleted).toBe(1)
    expect(purged.episodesDeleted).toBe(1)
    expect(purged.notesDeleted).toBe(1)
    expect(purged.highlightsDeleted).toBe(1)
    expect(purged.sessionsDeleted).toBe(1)
    expect(purged.turnsDeleted).toBe(1)
    expect(engine.getProject(ghostProj.projectId)).toBeNull()
    expect(engine.getProject(GLOBAL_PROJECT_ID)).not.toBeNull()
    expect(engine.runDoctor().ftsConsistent).toBe(true)
  })

  it('skips machine probes, strips broadened Win/media paths before truncation, preserves head+tail, and weights CJK length', () => {
    // 1. Machine probe banners, multi-section headers, schema stats, and high-density Python dicts -> ''
    expect(sanitizeAutoSearchPrompt('=== SANITIZED JSON PROBE ===')).toBe('')
    expect(
      sanitizeAutoSearchPrompt(
        '=== SANITIZED JSON PROBE (files=15) ===\n{\'DATABASE\': 974, \'FLOW\': 128}\nfield: type=str | uniq=12 | present=15/15',
      ),
    ).toBe('')
    expect(
      sanitizeAutoSearchPrompt('=== TOP KEYS ===\nfoo bar\n=== SCHEMA SUMMARY ===\nbaz qux'),
    ).toBe('')
    expect(
      sanitizeAutoSearchPrompt("{'DATABASE': 974, 'TABLE': 412, 'INDEX': 88, 'VIEW': 12}"),
    ).toBe('')
    expect(
      sanitizeAutoSearchPrompt('node_id: type=str | uniq=42 | present=15/15'),
    ).toBe('')
    // Normal prose containing a tiny inline JSON snippet is preserved
    expect(
      sanitizeAutoSearchPrompt('Why does {"timeout": 5000} fail in config.ts?'),
    ).toBe('Why does {"timeout": 5000} fail in config.ts?')

    // 2. Broadened Windows paths (Downloads/Backup/Archives/Temp/ComfyUI\output) & media attachments stripped BEFORE truncation
    expect(sanitizeAutoSearchPrompt('D:\\Backup\\Downloads\\Archives\\x.zip')).toBe('')
    expect(sanitizeAutoSearchPrompt('D:\\ComfyUI\\output\\ComfyUI_00001_.png')).toBe('')
    expect(sanitizeAutoSearchPrompt('E:\\Temp\\trace_dump.log inspect sqlite lock')).toBe(
      'inspect sqlite lock',
    )
    expect(
      sanitizeAutoSearchPrompt('D:\\AI_painting\\ComfyUI\\output\\batch_01.webp explain sampler drift'),
    ).toBe('explain sampler drift')
    // Bare media path with CJK filename and non-media Backup\Downloads file are both stripped
    expect(
      sanitizeAutoSearchPrompt(
        'D:\\AI_painting\\\u53c2\u8003\u56fe\\\u89d2\u827201.png D:\\Backup\\Downloads\\notes.txt inspect lighting',
      ),
    ).toBe('inspect lighting')

    const tenPastedMediaPaths = [
      '"D:\\AI_painting\\refs\\character shot 01.png"',
      "'D:\\AI_painting\\refs\\character shot 02.jpg'",
      'D:\\AI_painting\\refs\\character_03_very_long_filename_padding_segment.jpeg',
      'D:\\AI_painting\\refs\\character_04_very_long_filename_padding_segment.webp',
      'D:\\AI_painting\\refs\\character_05_very_long_filename_padding_segment.gif',
      'D:\\AI_painting\\refs\\turntable_06_very_long_filename_padding_segment.mp4',
      'D:\\AI_painting\\refs\\turntable_07_very_long_filename_padding_segment.mov',
      '/Volumes/Studio/assets/archive_08_very_long_filename_padding_segment.zip',
      '/Volumes/Studio/assets/archive_09_very_long_filename_padding_segment.7z',
      '~/Downloads/pack_10_very_long_filename_padding_segment.rar',
    ].join('\n')
    expect(tenPastedMediaPaths.length).toBeGreaterThan(600)
    expect(
      sanitizeAutoSearchPrompt(`${tenPastedMediaPaths}\nWhy is LoRA weight drifting on SDXL?`),
    ).toBe('Why is LoRA weight drifting on SDXL?')

    // Non-media domain paths, URLs, and bare filenames remain intact
    expect(
      sanitizeAutoSearchPrompt('Render D:\\MediaLab\\RenderEngine\\scenes\\project.blend with Blender'),
    ).toContain('D:\\MediaLab\\RenderEngine\\scenes\\project.blend')
    expect(
      sanitizeAutoSearchPrompt('https://cdn.example.com/assets/banner.png why does CDN return 403?'),
    ).toContain('https://cdn.example.com/assets/banner.png')
    expect(sanitizeAutoSearchPrompt('Why is icon.png blurry on Retina displays?')).toContain('icon.png')

    // 3. Head + tail preservation on long prompts (> 500 chars)
    const longPrompt = `BEGIN_CONTEXT ${'word '.repeat(130)} TRAILING_QUESTION_FOR_PALEX_RATES`
    const sanitizedLong = sanitizeAutoSearchPrompt(longPrompt)
    expect(sanitizedLong.length).toBeLessThanOrEqual(500)
    expect(sanitizedLong).toContain(' ... ')
    expect(sanitizedLong.startsWith('BEGIN_CONTEXT')).toBe(true)
    expect(sanitizedLong.endsWith('TRAILING_QUESTION_FOR_PALEX_RATES')).toBe(true)

    // 4. CJK-weighted effectiveAutoSearchPromptLength
    // 10 Han + 1 fullwidth question mark -> 10*1.4 + 1.0 = 15 (>= 13)
    const zhEleven = '\u4ee5\u540e\u8fd8\u9700\u8981\u91cd\u65b0\u6388\u6743\u5417\uff1f'
    expect(effectiveAutoSearchPromptLength(zhEleven)).toBe(15)
    expect(effectiveAutoSearchPromptLength(zhEleven)).toBeGreaterThanOrEqual(13)
    // 10 pure Han chars -> 14 (>= 13)
    expect(
      effectiveAutoSearchPromptLength('\u4ee5\u540e\u8fd8\u9700\u8981\u91cd\u65b0\u6388\u6743\u5417'),
    ).toBe(14)
    // Short 3-6 char CJK chitchat stays well below 13
    expect(effectiveAutoSearchPromptLength('\u7ee7\u7eed\u5427')).toBe(4)
    expect(effectiveAutoSearchPromptLength('\u597d\u7684\u8c22\u8c22\u4f60\u554a')).toBe(8)
    expect(effectiveAutoSearchPromptLength('   ')).toBe(0)
    expect(effectiveAutoSearchPromptLength('ok thanks')).toBe(8)
  })

  it('deduplicates within-category near-duplicates and reserves CONSTRAINTS & ARCHITECTURE floor quotas in baseline', () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' })
    engines.push(engine)
    const pid = 'proj-quotas'
    engine.upsertProject(pid, 'QuotaRepo', '/quotas')

    // Seed 12 distinct PROJECT_RULES plus 2 near-duplicate copies of rule #1
    const distinctRuleTopics = [
      'Always bump package.json, tauri.conf.json, and Cargo.toml together before tagging a release.',
      'Never force-push main branch or rewrite shared history after publishing tags.',
      'Run cargo clippy with zero warnings before cutting Windows installer artifacts.',
      'Use vitest --run in CI so test workers exit deterministically without watch mode.',
      'Keep all SQLite schema migrations idempotent inside explicit SAVEPOINT transactions.',
      'Validate every relative workspace path against canonical root to prevent path traversal.',
      'Strip synthetic memory-recall-hint XML tags prior to feeding transcripts into extractor.',
      'Ensure IPC daemon tokens are stored with 0600 permissions outside workspace folders.',
      'Expose explicit --dry-run mode on every launchd and scheduled task installer command.',
      'Serialize Float32Array embeddings into aligned little-endian BLOBs for portable reads.',
      'Preserve pinned memories across baseline selection and automated Dreamer curation runs.',
      'Use pure 7-bit ASCII identifiers and unicode escapes in all TypeScript source files.',
    ]
    for (let i = 0; i < distinctRuleTopics.length; i++) {
      engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: distinctRuleTopics[i]!,
        importance: 95 - i,
      })
    }
    // Two near-duplicate rephrasings of distinctRuleTopics[0] with lower importance
    const dupRuleA = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Before tagging a release, always bump Cargo.toml, tauri.conf.json, and package.json together.',
      importance: 75,
    }).memory
    const dupRuleB = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Always bump package.json, Cargo.toml, and tauri.conf.json together before tagging a release!',
      importance: 74,
    }).memory

    // Seed 4 CONSTRAINTS and 3 ARCHITECTURE (imp=95, 85, 83)
    const c1 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'macOS launchd daemon must skip TCC-protected Desktop and Documents scans.',
      importance: 88,
    }).memory
    const c2 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Zero native C++ addons allowed; use built-in node:sqlite exclusively.',
      importance: 86,
    }).memory
    const c3 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Never restart local proxy service automatically during test suites.',
      importance: 82,
    }).memory
    engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Keep daemon memory footprint under 150MB during background indexing.',
      importance: 74,
    })

    const a1 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Core engine owns SQLite WAL storage, FTS5 search, and Dreamer task leases.',
      importance: 95,
    }).memory
    const a2 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Host plugins communicate with background daemon over loopback Bearer HTTP RPC.',
      importance: 85,
    }).memory
    engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Turn queue batches completed sessions with claim leases and retry backoff.',
      importance: 83,
    })

    const selected = selectBaselineProjectMemories(engine.getBaselineMemories(pid).projectMemories)
    expect(selected).toHaveLength(12)

    const selectedIds = selected.map(m => m.id)
    // Near-duplicates in PROJECT_RULES were dropped
    expect(selectedIds).not.toContain(dupRuleA.id)
    expect(selectedIds).not.toContain(dupRuleB.id)

    // Floor quotas guaranteed: >= 3 CONSTRAINTS and >= 2 ARCHITECTURE, remaining 7 PROJECT_RULES
    const rules = selected.filter(m => m.category === 'PROJECT_RULES')
    const constraints = selected.filter(m => m.category === 'CONSTRAINTS')
    const archs = selected.filter(m => m.category === 'ARCHITECTURE')
    expect(constraints).toHaveLength(3)
    expect(constraints.map(m => m.id)).toEqual([c1.id, c2.id, c3.id])
    expect(archs).toHaveLength(2)
    expect(archs.map(m => m.id)).toEqual([a1.id, a2.id])
    expect(rules).toHaveLength(7)

    // When CONSTRAINTS / ARCHITECTURE have fewer candidates than floor, unused slots return to PROJECT_RULES
    const sparsePid = 'proj-sparse-quotas'
    engine.upsertProject(sparsePid, 'SparseRepo', '/sparse')
    for (let i = 0; i < 12; i++) {
      engine.writeMemory({
        projectId: sparsePid,
        category: 'PROJECT_RULES',
        content: distinctRuleTopics[i]!,
        importance: 95 - i,
      })
    }
    const onlyConstraint = engine.writeMemory({
      projectId: sparsePid,
      category: 'CONSTRAINTS',
      content: 'Single pinned constraint counts toward floor without starving rules.',
      importance: 72,
      pinned: true,
    }).memory
    const sparseSelected = selectBaselineProjectMemories(
      engine.getBaselineMemories(sparsePid).projectMemories,
    )
    expect(sparseSelected).toHaveLength(12)
    expect(sparseSelected.filter(m => m.category === 'CONSTRAINTS').map(m => m.id)).toEqual([
      onlyConstraint.id,
    ])
    expect(sparseSelected.filter(m => m.category === 'PROJECT_RULES')).toHaveLength(11)
  })

  it('skips trivial and empty-receipt slices pre-LLM and keeps post-LLM fallback filter in SessionExtractor', async () => {
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('Omit <episode>')
    expect(GLOBAL_EXTRACTOR_SYSTEM_PROMPT).toContain('Omit <episode>')

    expect(
      isTrivialTranscriptSlice([
        { seq: 1, role: 'user', text: 'ok thanks' },
        { seq: 2, role: 'assistant', text: 'You are welcome!' },
      ]),
    ).toBe(true)
    expect(
      isTrivialTranscriptSlice([
        { seq: 1, role: 'user', text: '\u597d\u7684\u8c22\u8c22' },
        { seq: 2, role: 'assistant', text: '\u4e0d\u5ba2\u6c14' },
      ]),
    ).toBe(true)
    expect(
      isTrivialTranscriptSlice([
        { seq: 1, role: 'user', text: 'Are there any unfinished tasks left?' },
        { seq: 2, role: 'assistant', text: 'No unfinished tasks, everything is complete.' },
      ]),
    ).toBe(true)
    expect(
      isTrivialTranscriptSlice([
        { seq: 1, role: 'user', text: 'Fix the SQLite busy lock retry.' },
        { seq: 2, role: 'assistant', text: 'Implemented WAL mode and 5000ms busy_timeout.' },
      ]),
    ).toBe(false)

    expect(
      isEmptyReceiptEpisode({
        type: 'work',
        importance: 20,
        title: 'Status confirmation',
        summary: 'Confirmed no unfinished tasks, no new technical decisions.',
        decisions: [],
      }),
    ).toBe(true)
    expect(
      isEmptyReceiptEpisode({
        type: 'work',
        importance: 20,
        title: '\u72b6\u6001\u786e\u8ba4',
        summary: '\u5df2\u786e\u8ba4\u65e0\u672a\u5b8c\u6210\u4efb\u52a1\uff0c\u6ca1\u6709\u65b0\u7684\u6280\u672f\u51b3\u7b56\u3002',
        decisions: ['None'],
      }),
    ).toBe(true)
    expect(
      isEmptyReceiptEpisode({
        type: 'work',
        importance: 15,
        title: 'Idle check-in',
        summary: 'All clear.',
        decisions: [],
      }),
    ).toBe(true)
    expect(
      isEmptyReceiptEpisode({
        type: 'debugging',
        importance: 78,
        title: 'Fixed SQLite lock retry',
        summary: 'Implemented WAL mode and busy_timeout; no further action needed.',
        decisions: [],
      }),
    ).toBe(false)
    expect(
      isEmptyReceiptEpisode({
        type: 'work',
        importance: 75,
        title: 'Status check with routing decision',
        summary: 'Checked current tasks with no code changes yet.',
        decisions: ['Keep loopback HTTP RPC port pinned to 19732'],
      }),
    ).toBe(false)

    let llmCalls = 0
    const llm = makeMockAdapter(() => {
      llmCalls += 1
      return [
        '<extract>',
        '  <episode type="work" importance="20">',
        '    <title>Session status receipt</title>',
        '    <summary>User checked if anything remained; confirmed no unfinished tasks, no new technical decisions.</summary>',
        '  </episode>',
        '  <facts></facts>',
        '</extract>',
      ].join('\n')
    })

    const engine = new MemoryEngine(
      { dbPath: ':memory:', extractor: { enabled: true, triggerTokens: 1, cooldownSeconds: 0 } },
      { llmAdapter: llm, defaultHarness: 'agy' },
    )
    engines.push(engine)

    const pid = 'proj-receipt'
    engine.upsertProject(pid, 'ReceiptRepo', '/receipt')
    const extractor = new SessionExtractor(engine)

    // 1. Pre-LLM skip avoids burning an LLM call on pure empty-receipt exchange and advances watermark
    const preSkipped = await extractor.extractTranscript({
      sessionId: 'sess-receipt-1',
      projectId: pid,
      force: true,
      entries: [
        { seq: 1, role: 'user', text: 'Are there any unfinished tasks left?' },
        { seq: 2, role: 'assistant', text: 'No unfinished tasks, everything is complete.' },
      ],
    })
    expect(preSkipped.status).toBe('skipped')
    expect(llmCalls).toBe(0)
    expect(engine.listEpisodes(pid)).toHaveLength(0)
    expect(engine.getSessionState('sess-receipt-1')?.lastExtractedSeq).toBe(2)

    // 2. Post-LLM fallback suppresses empty-receipt episode when slice includes tool output
    const postFiltered = await extractor.extractTranscript({
      sessionId: 'sess-receipt-2',
      projectId: pid,
      force: true,
      entries: [
        { seq: 1, role: 'user', text: 'Check git status on the repository.' },
        { seq: 2, role: 'tool_result', label: 'git', text: 'nothing to commit, working tree clean' },
        { seq: 3, role: 'assistant', text: 'Working tree is clean, ready for next task.' },
      ],
    })
    expect(postFiltered.status).toBe('extracted')
    expect(llmCalls).toBe(1)
    expect(postFiltered.episode).toBeUndefined()
    expect(engine.listEpisodes(pid)).toHaveLength(0)
    expect(engine.getSessionState('sess-receipt-2')?.lastExtractedSeq).toBe(3)
  })
})
