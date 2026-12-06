import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DreamerScheduler } from '../src/background/dreamer.js'
import { evaluateClaimSafety, isHeadlessDaemonTccProtectedPath } from '../src/background/dreamer-tasks.js'
import {
  GLOBAL_EXTRACTOR_SYSTEM_PROMPT,
  SessionExtractor,
  isNoisyExtractedFact,
  parseExtractionManifest,
  turnsToTranscriptEntries,
} from '../src/background/extractor.js'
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
  renderAutoSearchHint,
  renderBaselinePayload,
  renderDeltaPayload,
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
    expect(parsed!.userObservations).toHaveLength(1)

    expect(parseExtractionManifest('<extract><episode><title>Truncated')).toBeNull()
    expect(parseExtractionManifest('No XML envelope here')).toBeNull()
  })

  it('extracts episodes, facts, and observations with sourceHarness and skips synthetic memory tags', async () => {
    let seenUserPrompt = ''
    const llm = makeMockAdapter((_sys, user) => {
      seenUserPrompt = user
      return `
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
  <user_observations>
    <user_observation>User prefers running vitest with --run in CI scripts.</user_observation>
  </user_observations>
</extract>`
    })

    const engine = new MemoryEngine(
      { dbPath: ':memory:', extractor: { enabled: true, triggerTokens: 10, cooldownSeconds: 0 } },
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
    expect(seenUserPrompt).not.toContain('MUST NOT BE SENT TO EXTRACTOR')
    expect(res.episode?.sourceHarness).toBe('agy')
    expect(res.episode?.status).toBe('active')
    expect(res.factsPromoted).toBe(2)
    expect(res.observationsRecorded).toBe(1)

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

  it('executes all 6 Dreamer tasks end-to-end including episode aging (30d cooling, 90d historic) in curate Phase A', async () => {
    const repoDir = makeTempDir('dmm-dream-repo-')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src', 'db.ts'), 'export const DB_MODE = "WAL";\nexport const BUSY_MS = 5000;\n')

    const llm = makeMockAdapter((sys, user) => {
      if (sys.includes('<map>')) {
        const items = Array.from(user.matchAll(/<memory id="(\d+)" category="([^"]+)">/g))
        return `<map>${items
          .map(m =>
            m[2] === 'PROJECT_RULES'
              ? `<item id="${m[1]}" files="" independent="true"/>`
              : `<item id="${m[1]}" files="src/db.ts" independent="false"/>`,
          )
          .join('')}</map>`
      }
      if (sys.includes('<verify>')) {
        const ids = Array.from(user.matchAll(/<check id="(\d+)"/g)).map(m => m[1]!)
        return `<verify>${ids.map(id => `<verdict id="${id}" action="verified" consolidation="false">OK</verdict>`).join('')}</verify>`
      }
      if (sys.includes('<curate>')) {
        const ids = Array.from(user.matchAll(/<memory id="(\d+)"/g)).map(m => m[1]!)
        if (ids.length >= 2) {
          return `<curate><merge target="${ids[0]}" sources="${ids[1]}">SQLite uses WAL mode with 5000ms busy timeout and 900s JWT token TTL.</merge></curate>`
        }
        return '<curate></curate>'
      }
      if (sys.includes('<classify>')) {
        const ids = Array.from(user.matchAll(/<memory id="(\d+)"/g)).map(m => m[1]!)
        return `<classify>${ids.map(id => `<item id="${id}" importance="82" shareable="true"/>`).join('')}</classify>`
      }
      if (sys.includes('<retrospective>')) {
        return `<retrospective><learning scope="project" category="PROJECT_RULES" importance="84">Always run pnpm run typecheck before committing changes.</learning></retrospective>`
      }
      if (sys.includes('<user_profile_review>')) {
        const obsId = /<obs id="(\d+)"/.exec(user)?.[1] ?? '1'
        return `<user_profile_review><promote obs_id="${obsId}" importance="88">User prefers concise Chinese responses with clickable file links.</promote></user_profile_review>`
      }
      return ''
    })

    const engine = new MemoryEngine(
      {
        dbPath: ':memory:',
        dreamer: {
          enabled: true,
          tickIntervalMinutes: 60,
          userMemoriesEnabled: true,
          userPromoteThreshold: 3,
        },
      },
      { llmAdapter: llm, defaultHarness: 'dsh' },
    )
    engines.push(engine)

    const dreamer = new DreamerScheduler(engine)
    const proj = engine.upsertProject('proj-dream', 'DreamRepo', repoDir)

    const mArch = engine.writeMemory({
      projectId: proj.projectId,
      category: 'ARCHITECTURE',
      content: 'Database opens in WAL mode with 5000ms busy timeout in src/db.ts.',
      importance: 90,
    }).memory
    const mCfg1 = engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'SQLite uses WAL mode with 5000ms busy timeout.',
      importance: 75,
    }).memory
    const mCfg2 = engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'JWT token TTL is configured to 900 seconds.',
      importance: 75,
    }).memory
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'HTTP server listen port defaults to 3000.',
      importance: 60,
    })
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Max JSON payload size is 2MB.',
      importance: 60,
    })
    const mSecret = engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONSTRAINTS',
      content: 'Webhook signing uses secret token sk-live-supersecret9876543210abcdef.',
      importance: 70,
    }).memory
    const mExpired = engine.writeMemory({
      projectId: proj.projectId,
      category: 'NAMING',
      content: 'Temporary migration branch prefix temp-v1.',
      importance: 40,
      expiresAt: Date.now() - 10_000,
    }).memory

    // Seed episodes of varying ages to verify 30d cooling / 90d historic aging & resolved preservation
    const now = Date.now()
    const epFresh = engine.recordEpisode({
      sessionId: 's-ep-1',
      projectId: proj.projectId,
      startSeq: 1,
      endSeq: 2,
      title: 'Fresh Episode',
      summary: 'Recent work from 5 days ago',
      createdAt: now - 5 * 86_400_000,
    })
    const epOld35 = engine.recordEpisode({
      sessionId: 's-ep-2',
      projectId: proj.projectId,
      startSeq: 1,
      endSeq: 2,
      title: '35-day Episode',
      summary: 'Work from 35 days ago should cool',
      createdAt: now - 35 * 86_400_000,
    })
    const epOld100 = engine.recordEpisode({
      sessionId: 's-ep-3',
      projectId: proj.projectId,
      startSeq: 1,
      endSeq: 2,
      title: '100-day Episode',
      summary: 'Work from 100 days ago should become historic',
      createdAt: now - 100 * 86_400_000,
    })
    const epResolvedOld = engine.recordEpisode({
      sessionId: 's-ep-4',
      projectId: proj.projectId,
      status: 'resolved',
      startSeq: 1,
      endSeq: 2,
      title: 'Resolved Old Episode',
      summary: 'Already resolved 120 days ago must stay resolved',
      createdAt: now - 120 * 86_400_000,
    })

    engine.recordSessionHighlight('s1', proj.projectId, 1, 'user', 'Remember to always run pnpm run typecheck first!')
    engine.recordSessionHighlight('s2', proj.projectId, 1, 'user', 'Please do not forget pnpm run typecheck before finishing.')
    engine.recordSessionHighlight('s3', proj.projectId, 1, 'user', 'Typecheck failed again, please run pnpm run typecheck every time.')

    engine.recordUserObservation('User prefers concise Chinese responses', 'sess-a')
    engine.recordUserObservation('User prefers concise Chinese responses', 'sess-b')
    engine.recordUserObservation('User prefers concise Chinese responses', 'sess-c')

    const runs = await dreamer.runManual(proj.projectId)
    expect(runs).toHaveLength(6)
    expect(runs.map(r => `${r.taskName}:${r.status}`)).toEqual([
      'map-memories:success',
      'verify:success',
      'curate:success',
      'classify-memories:success',
      'retrospective:success',
      'review-user-memories:success',
    ])

    // Verify episode aging occurred in curate Phase A
    const epsById = new Map(engine.listEpisodes(proj.projectId, 20).map(e => [e.id, e]))
    expect(epsById.get(epFresh.id)?.status).toBe('active')
    expect(epsById.get(epOld35.id)?.status).toBe('cooling')
    expect(epsById.get(epOld100.id)?.status).toBe('historic')
    expect(epsById.get(epResolvedOld.id)?.status).toBe('resolved')

    expect(engine.getMemory(mArch.id)?.verificationState).toBe('verified')
    expect(engine.getMemory(mCfg2.id)?.status).toBe('superseded')
    expect(engine.getMemory(mCfg2.id)?.supersededById).toBe(mCfg1.id)
    expect(engine.getMemory(mExpired.id)?.status).toBe('archived')
    expect(engine.getMemory(mSecret.id)?.shareable).toBe(false)
    expect(engine.listPendingUserObservations()).toHaveLength(0)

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
      content: 'Production DB DSN lives in Vault Service secret PROD_DB_URL.',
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
    expect(isNoisyExtractedFact('Snippet does not show catalog delete logic.')).toBe(true)
    expect(isNoisyExtractedFact('Release v0.2.0 CI workflow run ID is 46355025876.')).toBe(true)
    expect(isNoisyExtractedFact('Local app relaunched (PID 27822) after update.')).toBe(true)
    expect(isNoisyExtractedFact('QA output saved under /tmp/demo-hud-qa.a1b2c3.')).toBe(true)
    expect(isNoisyExtractedFact('a'.repeat(650))).toBe(true)
    expect(isNoisyExtractedFact('Strict known_hosts verification requires SHA-256 fingerprint prompt.')).toBe(false)
  })

  it('skips workspace file scans for macOS TCC-protected folders in headless launchd daemon mode', async () => {
    expect(
      isHeadlessDaemonTccProtectedPath('/Users/alice/Desktop/dev', { MAGIC_MEMORY_HEADLESS_DAEMON: '1' }, 'darwin', '/Users/alice'),
    ).toBe(true)
    expect(
      isHeadlessDaemonTccProtectedPath('/Users/alice/Documents/repo', { MAGIC_MEMORY_HEADLESS_DAEMON: '1' }, 'darwin', '/Users/alice'),
    ).toBe(true)
    expect(
      isHeadlessDaemonTccProtectedPath('/Users/alice/Downloads/tmp', { MAGIC_MEMORY_HEADLESS_DAEMON: '1' }, 'darwin', '/Users/alice'),
    ).toBe(true)
    expect(
      isHeadlessDaemonTccProtectedPath('/Users/alice/code/repo', { MAGIC_MEMORY_HEADLESS_DAEMON: '1' }, 'darwin', '/Users/alice'),
    ).toBe(false)
    expect(
      isHeadlessDaemonTccProtectedPath('/Users/alice/Desktop/dev', {}, 'darwin', '/Users/alice'),
    ).toBe(false)

    if (process.platform === 'darwin') {
      const prev = process.env['MAGIC_MEMORY_HEADLESS_DAEMON']
      process.env['MAGIC_MEMORY_HEADLESS_DAEMON'] = '1'
      try {
        const engine = new MemoryEngine({ dbPath: ':memory:' })
        engines.push(engine)
        const proj = engine.upsertProject('proj-tcc', 'DesktopRepo', join(process.env['HOME'] ?? '/Users/alice', 'Desktop', 'dev'))
        const m = engine.writeMemory({
          projectId: proj.projectId,
          category: 'ARCHITECTURE',
          content: 'Desktop workspace memory should stay unmapped rather than file_independent in headless launchd.',
          importance: 80,
        }).memory

        const dreamer = new DreamerScheduler(engine, makeMockAdapter(() => ''))
        const [mapRun] = await dreamer.runManual(proj.projectId, 'map-memories')
        expect(mapRun?.status).toBe('skipped')
        expect(mapRun?.summary).toContain('TCC-protected')
        expect(engine.getMemory(m.id)?.mappingOrigin).toBe('unmapped')

        engine.updateMemoryMetadata(m.id, { backingFiles: ['README.md'], mappingOrigin: 'dreamer' })
        const [verifyRun] = await dreamer.runManual(proj.projectId, 'verify')
        expect(verifyRun?.status).toBe('skipped')
        expect(verifyRun?.summary).toContain('TCC-protected')
      } finally {
        if (prev === undefined) delete process.env['MAGIC_MEMORY_HEADLESS_DAEMON']
        else process.env['MAGIC_MEMORY_HEADLESS_DAEMON'] = prev
      }
    }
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
    expect(extractRes.observationsRecorded).toBe(1)
    expect(extractRes.episode?.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(capturedPrompts[0]?.systemPrompt).toBe(GLOBAL_EXTRACTOR_SYSTEM_PROMPT)
    expect(capturedPrompts[0]?.userPrompt).toContain('<existing_user_profile>')
    expect(capturedPrompts[0]?.userPrompt).not.toContain('<existing_project_memory>')
    expect(
      engine.listMemories({ projectId: GLOBAL_PROJECT_ID, scope: 'all', status: 'all' }),
    ).toHaveLength(1)

    // Dreamer manual runs on __global__ only execute review-user-memories
    const dreamer = new DreamerScheduler(
      engine,
      makeMockAdapter(() => '<review_user_memories></review_user_memories>'),
    )
    const globalRuns = await dreamer.runManual(GLOBAL_PROJECT_ID)
    expect(globalRuns.map(r => r.taskName)).toEqual(['review-user-memories'])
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
})
