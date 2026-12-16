import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_DECISION,
  DEFAULT_EMBEDDING,
  DecisionClient,
  DreamerScheduler,
  MemoryEngine,
  SessionExtractor,
  dispatchMagicMemoryAction,
  executeDreamTask,
  resolveDecisionConnection,
  resolveGeminiDecisionsEndpoint,
  runAutoSearchRecall,
  type AuxiliaryLlmAdapter,
  type FetchLike,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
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

function jsonResponse(body: unknown, status = 200, statusText = 'OK') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    async json() { return body },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body) },
  }
}

function noulPayload(probs: Record<string, number>, inputTokens = 128) {
  const answers: Record<string, { type: 'noul'; noul: number; confidence: number }> = {}
  for (const [k, v] of Object.entries(probs)) {
    answers[k] = { type: 'noul', noul: v, confidence: v }
  }
  return {
    answers,
    usage: { total_tokens: inputTokens, total_input_tokens: inputTokens, total_output_tokens: 0 },
  }
}

function createStubLlmAdapter(replyText: string): { adapter: AuxiliaryLlmAdapter; calls: number } {
  const state = { calls: 0 }
  const adapter: AuxiliaryLlmAdapter = {
    async resolveRoute() {
      return { provider: 'stub', model: 'stub-model' }
    },
    async complete() {
      state.calls += 1
      return {
        ok: true,
        text: replyText,
        route: { provider: 'stub', model: 'stub-model' },
      }
    },
  }
  return {
    adapter,
    get calls() { return state.calls },
  }
}

describe('@magic-memory/core - Gemini Decision 2 Client & Semantic Gates', () => {
  it('normalizes Gemini Decisions endpoint variants cleanly', () => {
    expect(resolveGeminiDecisionsEndpoint('')).toBe('')
    expect(resolveGeminiDecisionsEndpoint('https://gemini-proxy.example.com')).toBe('https://gemini-proxy.example.com/v1beta/decisions')
    expect(resolveGeminiDecisionsEndpoint('https://gemini-proxy.example.com/')).toBe('https://gemini-proxy.example.com/v1beta/decisions')
    expect(resolveGeminiDecisionsEndpoint('https://gemini-proxy.example.com/v1beta')).toBe('https://gemini-proxy.example.com/v1beta/decisions')
    expect(resolveGeminiDecisionsEndpoint('https://gemini-proxy.example.com/v1beta/decisions')).toBe('https://gemini-proxy.example.com/v1beta/decisions')
    expect(resolveGeminiDecisionsEndpoint('https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/decisions')
    expect(resolveGeminiDecisionsEndpoint('https://gemini-proxy.example.com/v1')).toBe('https://gemini-proxy.example.com/v1beta/decisions')
  })

  it('inherits Gemini Embedding endpoint/key when decision.endpoint is blank, and isolates custom endpoints', () => {
    const inherited = resolveDecisionConnection(
      {
        embedding: {
          ...DEFAULT_EMBEDDING,
          provider: 'gemini',
          endpoint: 'https://gemini-proxy.example.com',
          apiKey: 'proxy-shared-key',
        },
        decision: { ...DEFAULT_DECISION, mode: 'active', endpoint: '', apiKey: '' },
      },
      {},
    )
    expect(inherited.inheritedEmbedding).toBe(true)
    expect(inherited.endpoint).toBe('https://gemini-proxy.example.com/v1beta/decisions')
    expect(inherited.apiKey).toBe('proxy-shared-key')
    expect(inherited.model).toBe('gemini-decision-2')

    // Explicit custom endpoint MUST NOT leak the embedding proxy key
    const explicit = resolveDecisionConnection(
      {
        embedding: {
          ...DEFAULT_EMBEDDING,
          provider: 'gemini',
          endpoint: 'https://gemini-proxy.example.com',
          apiKey: 'proxy-shared-key',
        },
        decision: {
          ...DEFAULT_DECISION,
          mode: 'active',
          endpoint: 'https://generativelanguage.googleapis.com',
          apiKey: '',
          apiKeyEnv: 'CUSTOM_DECISION_KEY',
        },
      },
      { CUSTOM_DECISION_KEY: 'official-gemini-key' },
    )
    expect(explicit.inheritedEmbedding).toBe(false)
    expect(explicit.endpoint).toBe('https://generativelanguage.googleapis.com/v1beta/decisions')
    expect(explicit.apiKey).toBe('official-gemini-key')

    // Non-gemini embedding provider is never inherited
    const openaiEmb = resolveDecisionConnection(
      {
        embedding: {
          ...DEFAULT_EMBEDDING,
          provider: 'openai-compatible',
          endpoint: 'https://api.openai.com/v1',
          apiKey: 'sk-openai',
        },
        decision: { ...DEFAULT_DECISION, mode: 'active', endpoint: '' },
      },
      {},
    )
    expect(openaiEmb.inheritedEmbedding).toBe(false)
    expect(openaiEmb.endpoint).toBe('')
  })

  it('sends valid /v1beta/decisions noul wire payloads and fails open on HTTP, schema, or timeout errors', async () => {
    const recorded: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const okFetch: FetchLike = async (input, init) => {
      recorded.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return jsonResponse(noulPayload({ isGreeting: 0.9963 }, 141))
    }

    const client = new DecisionClient(okFetch)
    const cfg = {
      embedding: { ...DEFAULT_EMBEDDING, provider: 'gemini' as const, endpoint: 'https://gemini-proxy.example.com', apiKey: 'test-ak' },
      decision: { ...DEFAULT_DECISION, mode: 'active' as const },
    }
    const probe = await client.testConnectivity(cfg)
    expect(probe.ok).toBe(true)
    expect(probe.inheritedEmbedding).toBe(true)
    expect(probe.probability).toBeCloseTo(0.9963, 4)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.url).toBe('https://gemini-proxy.example.com/v1beta/decisions')
    expect(recorded[0]!.headers['x-goog-api-key']).toBe('test-ak')
    expect(recorded[0]!.body['model']).toBe('gemini-decision-2')
    const q = (recorded[0]!.body['questions'] as Record<string, { type: string; instructions: string }>)['isGreeting']
    expect(q?.type).toBe('noul')

    // HTTP 503 fails open cleanly
    const errClient = new DecisionClient(async () => jsonResponse('upstream down', 503, 'Service Unavailable'))
    const errRes = await errClient.evaluateNoul({ input: 'hi', questions: { q1: 'yes?' }, config: cfg })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) expect(errRes.error).toContain('503')

    // Malformed answer fails open cleanly
    const badClient = new DecisionClient(async () => jsonResponse({ answers: { q1: { type: 'choice', choice: 'a' } } }))
    const badRes = await badClient.evaluateNoul({ input: 'hi', questions: { q1: 'yes?' }, config: cfg })
    expect(badRes.ok).toBe(false)

    // Timeout aborts cleanly without throwing
    const slowClient = new DecisionClient((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    const slowRes = await slowClient.evaluateNoul({ input: 'hi', questions: { q1: 'yes?' }, config: cfg, timeoutMs: 200 })
    expect(slowRes.ok).toBe(false)
  })

  it('supports off, shadow (with JSONL diff), active (suppress false positive + rescue borderline), and fail-open in runAutoSearchRecall', async () => {
    const dir = makeTempDir('mm-decision-autosearch-')
    const shadowLogPath = join(dir, 'decision-shadow.jsonl')
    let decisionCalls = 0
    let failDecision = false
    let probById = new Map<number, number>()

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      expect(url).toContain('/v1beta/decisions')
      decisionCalls += 1
      if (failDecision) return jsonResponse('timeout', 504, 'Gateway Timeout')

      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string; questions: Record<string, unknown> }
      const probs: Record<string, number> = {}
      const lines = body.input.split('\n')
      for (const qKey of Object.keys(body.questions)) {
        const line = lines.find(l => l.startsWith(`[${qKey}]`)) ?? ''
        const idMatch = /#(\d+)/.exec(line)
        const id = idMatch ? Number(idMatch[1]) : -1
        probs[qKey] = probById.get(id) ?? 0.1
      }
      return jsonResponse(noulPayload(probs, 320))
    }

    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'memory.db'),
        autoSearch: { enabled: true, scoreThreshold: 0.5, maxHints: 3, minPromptChars: 8 },
        decision: {
          mode: 'off',
          endpoint: 'https://gemini-proxy.example.com',
          model: 'gemini-decision-2',
          apiKey: 'ak-1',
          timeoutMs: 1500,
          autoSearchThreshold: 0.65,
          autoSearchGate: true,
          backgroundGate: true,
        },
      },
      { fetchImpl: mockFetch, defaultHarness: 'agy' },
    )

    try {
      const proj = engine.upsertProject('proj-dec', 'DecisionRepo', dir)
      const falsePos = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'knowledge plugin vault architecture tarball sync uses COPYFILE_DISABLE=1 on macOS.',
        importance: 90,
      }).memory
      const trueMatch = engine.writeMemory({
        projectId: proj.projectId,
        category: 'ARCHITECTURE',
        content: 'OpenClaw knowledge plugin vault architecture stores markdown claims with recall-gate.',
        importance: 90,
      }).memory
      // Borderline memory (~0.44) that misses baseline 0.50 but passes preGateFloor 0.38
      const borderlineMatch = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'OpenClaw knowledge plugin vault entities link claims across meetings cleanly.',
        importance: 85,
      }).memory
      // Seed unrelated background memories so IDF specificity reflects a realistic project pool
      for (let i = 0; i < 10; i++) {
        engine.writeMemory({
          projectId: proj.projectId,
          category: 'NAMING',
          content: `Unrelated billing invoice ledger worker convention number ${i} for settlement.`,
          importance: 50,
        })
      }

      probById = new Map([
        [falsePos.id, 0.06],
        [trueMatch.id, 0.94],
        [borderlineMatch.id, 0.88],
      ])

      const query = 'knowledge plugin vault architecture'

      // 1. mode='off' makes zero Decision calls and includes both high-lexical hits (falsePos + trueMatch)
      const offRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-off',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        commitState: false,
      })
      expect(offRes).not.toBeNull()
      expect(offRes!.hint.qualifiedHits.some(h => h.id === falsePos.id)).toBe(true)
      expect(offRes!.hint.qualifiedHits.some(h => h.id === trueMatch.id)).toBe(true)
      expect(offRes!.hint.qualifiedHits.some(h => h.id === borderlineMatch.id)).toBe(false)
      expect(decisionCalls).toBe(0)

      // 2. mode='shadow' returns exact baseline result AND logs diff JSONL (suppressed falsePos + promoted borderlineMatch)
      await engine.updateSettings({ decision: { mode: 'shadow' } })
      const shadowRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-shadow',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        shadowLogPath,
        commitState: false,
      })
      expect(decisionCalls).toBe(1)
      expect(shadowRes?.decisionApplied).toBe(false)
      expect(shadowRes?.hint.qualifiedHits.map(h => h.id)).toEqual(offRes?.hint.qualifiedHits.map(h => h.id))

      const shadowLines = readFileSync(shadowLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(shadowLines).toHaveLength(1)
      expect(shadowLines[0]?.['stage']).toBe('auto-search')
      expect(shadowLines[0]?.['ok']).toBe(true)
      expect(shadowLines[0]?.['suppressedKeys']).toContain(`memory:${falsePos.id}`)
      expect(shadowLines[0]?.['decisionKeys']).toContain(`memory:${trueMatch.id}`)
      expect(shadowLines[0]?.['promotedKeys']).toContain(`memory:${borderlineMatch.id}`)

      // 3. mode='active' suppresses falsePos (p=0.06), rescues borderlineMatch (p=0.88), ranks trueMatch (0.94) first
      await engine.updateSettings({ decision: { mode: 'active' } })
      const activeRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-active',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        commitState: false,
      })
      expect(decisionCalls).toBe(2)
      expect(activeRes?.decisionApplied).toBe(true)
      expect(activeRes?.hint.qualifiedHits.map(h => h.id)).toEqual([trueMatch.id, borderlineMatch.id])
      expect(activeRes?.hint.text).toContain('rel=0.94')
      expect(activeRes?.hint.text).toContain('rel=0.88')

      // 4. mode='active' with ALL candidates low-probability suppresses injection completely (returns null)
      probById = new Map([
        [falsePos.id, 0.05],
        [trueMatch.id, 0.12],
        [borderlineMatch.id, 0.09],
      ])
      const suppressedRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-suppressed',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        commitState: false,
      })
      expect(suppressedRes).toBeNull()

      // 5. mode='active' fail-open on HTTP 504 returns exact baselineGate result (never leaks expanded hits)
      failDecision = true
      const fallbackRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-fallback',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        commitState: false,
      })
      expect(fallbackRes?.decisionApplied).toBe(false)
      expect(fallbackRes?.hint.qualifiedHits.map(h => h.id)).toEqual(offRes?.hint.qualifiedHits.map(h => h.id))
    } finally {
      engine.dispose()
    }
  })

  it('gates Extractor pre-extract and post-extract facts in active/shadow modes and respects skipDecisionGate', async () => {
    const dir = makeTempDir('mm-decision-extract-')
    const shadowLogPath = join(dir, 'decision-shadow.jsonl')
    let nextDecisionProbs: Array<Record<string, number>> = []

    const mockFetch: FetchLike = async () => {
      const probs = nextDecisionProbs.shift()
      if (!probs) return jsonResponse('unexpected', 500)
      return jsonResponse(noulPayload(probs, 220))
    }

    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'memory.db'),
        decision: {
          mode: 'active',
          endpoint: 'https://gemini-proxy.example.com',
          model: 'gemini-decision-2',
          apiKey: 'ak-1',
          backgroundGate: true,
        },
      },
      { fetchImpl: mockFetch, defaultHarness: 'agy' },
    )

    try {
      const proj = engine.upsertProject('proj-ext', 'ExtractRepo', dir)
      const entries = [
        { seq: 1, role: 'user' as const, text: 'Can you explain conceptually what a B-tree is versus an LSM tree in databases? Give me a detailed overview with examples.' },
        { seq: 2, role: 'assistant' as const, text: 'A B-tree stores sorted keys in fixed-size pages updated in place for fast point reads, whereas an LSM-tree buffers writes sequentially in memory and flushes immutable SSTables compacted in the background.' },
      ]

      // 1. Active Pre-Extract skips pure conceptual Q&A without calling LLM
      const stub1 = createStubLlmAdapter('<extract><facts></facts></extract>')
      const extractor1 = new SessionExtractor(engine, stub1.adapter)
      nextDecisionProbs = [{ has_durable_fact: 0.08, has_substantive_episode: 0.12, wrong_project_only: 0.05 }]
      const skipRes = await extractor1.extractTranscript({
        sessionId: 'sess-qa',
        projectId: proj.projectId,
        entries,
        force: true,
      })
      expect(skipRes.status).toBe('skipped')
      expect(skipRes.reason).toContain('decision-gate')
      expect(stub1.calls).toBe(0)
      expect(engine.getSessionState('sess-qa')?.lastExtractedSeq).toBe(2)

      // 2. Manual skipDecisionGate=true bypasses Pre-Extract and runs LLM
      const stubManual = createStubLlmAdapter([
        '<extract>',
        '  <episode type="design" importance="60"><title>Storage engine study</title><summary>Reviewed storage structures for future design.</summary></episode>',
        '  <facts></facts>',
        '</extract>',
      ].join('\n'))
      const extractorManual = new SessionExtractor(engine, stubManual.adapter)
      const manualRes = await extractorManual.extractTranscript({
        sessionId: 'sess-manual',
        projectId: proj.projectId,
        entries,
        force: true,
        skipDecisionGate: true,
      })
      expect(manualRes.status).toBe('extracted')
      expect(stubManual.calls).toBe(1)

      // 3. Active Post-Extract filters noise + sensitive leak + semantic dup, while preserving durable fact
      const stubPost = createStubLlmAdapter([
        '<extract>',
        '  <episode type="work" importance="75"><title>Added Decision Gate</title><summary>Integrated Decision 2 client with fail-open timeout.</summary></episode>',
        '  <facts>',
        '    <fact category="ARCHITECTURE" importance="82">DecisionClient fails open on HTTP errors and inherits Gemini Embedding route when endpoint is blank.</fact>',
        '    <fact category="CONFIG_VALUES" importance="60">Unit test suite passed 142 tests in 1.8 seconds during local verification.</fact>',
        '    <fact category="CONFIG_VALUES" importance="70">Production host sits at public IP 203.0.113.42 with admin password hunter2.</fact>',
        '    <fact category="ARCHITECTURE" importance="70">SQLite WAL is used for shared storage across all harnesses.</fact>',
        '  </facts>',
        '</extract>',
      ].join('\n'))
      const extractorPost = new SessionExtractor(engine, stubPost.adapter)
      nextDecisionProbs = [
        // Pre-Extract: passes
        { has_durable_fact: 0.92, has_substantive_episode: 0.90, wrong_project_only: 0.02 },
        // Post-Extract: f0 keep, f1 noise drop, f2 sensitive drop, f3 semantic dup
        {
          f0_ephemeral_noise: 0.04, f0_duplicate: 0.08, f0_sensitive: 0.01, f0_conflicts: 0.05,
          f1_ephemeral_noise: 0.93, f1_duplicate: 0.02, f1_sensitive: 0.01, f1_conflicts: 0.01,
          f2_ephemeral_noise: 0.10, f2_duplicate: 0.02, f2_sensitive: 0.96, f2_conflicts: 0.01,
          f3_ephemeral_noise: 0.05, f3_duplicate: 0.88, f3_sensitive: 0.01, f3_conflicts: 0.02,
        },
      ]
      const postRes = await extractorPost.extractTranscript({
        sessionId: 'sess-post',
        projectId: proj.projectId,
        entries,
        force: true,
      })
      expect(postRes.status).toBe('extracted')
      expect(postRes.factsPromoted).toBe(1)
      expect(postRes.factsDeduplicated).toBe(1)
      const stored = engine.listMemories({ projectId: proj.projectId, scope: 'project', status: 'active' })
      expect(stored).toHaveLength(1)
      expect(stored[0]!.content).toContain('DecisionClient fails open')

      // 4. Shadow mode logs pre + post verdicts without suppressing LLM or writes
      await engine.updateSettings({ decision: { mode: 'shadow' } })
      const stubShadow = createStubLlmAdapter([
        '<extract>',
        '  <episode type="work" importance="65"><title>Shadow test</title><summary>Verified shadow logging path.</summary></episode>',
        '  <facts><fact category="CONSTRAINTS" importance="75">Shadow mode never suppresses writes during observation.</fact></facts>',
        '</extract>',
      ].join('\n'))
      const extractorShadow = new SessionExtractor(engine, stubShadow.adapter)
      nextDecisionProbs = [
        { has_durable_fact: 0.10, has_substantive_episode: 0.10, wrong_project_only: 0.02 },
        { f0_ephemeral_noise: 0.90, f0_duplicate: 0.05, f0_sensitive: 0.01, f0_conflicts: 0.01 },
      ]
      const shadowRes = await extractorShadow.extractTranscript({
        sessionId: 'sess-shadow-ext',
        projectId: proj.projectId,
        entries,
        force: true,
        shadowLogPath,
      })
      expect(shadowRes.status).toBe('extracted')
      expect(shadowRes.factsPromoted).toBe(1)
      expect(stubShadow.calls).toBe(1)
      const logs = readFileSync(shadowLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(logs.map(l => l['stage'])).toEqual(['extract-pre', 'extract-post'])
      expect(logs[0]?.['wouldSkip']).toBe(true)
    } finally {
      engine.dispose()
    }
  })

  it('skips scheduled Dreamer curate LLM on clean categories while advancing signature, and bypasses pre-check on manual runs', async () => {
    const dir = makeTempDir('mm-decision-dreamer-')
    let decisionCalls = 0
    let probs = { needs_consolidation: 0.12, has_obsolete_or_conflict: 0.08 }

    const mockFetch: FetchLike = async () => {
      decisionCalls += 1
      return jsonResponse(noulPayload(probs, 260))
    }

    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'memory.db'),
        decision: {
          mode: 'active',
          endpoint: 'https://gemini-proxy.example.com',
          model: 'gemini-decision-2',
          apiKey: 'ak-1',
          backgroundGate: true,
        },
      },
      { fetchImpl: mockFetch, defaultHarness: 'agy' },
    )

    try {
      const proj = engine.upsertProject('proj-drm', 'DreamRepo', dir)
      for (let i = 1; i <= 4; i++) {
        engine.writeMemory({
          projectId: proj.projectId,
          category: 'PROJECT_RULES',
          content: `Distinct project invariant number ${i} governing subsystem ${i} behavior cleanly.`,
          importance: 75,
        })
      }

      const stub = createStubLlmAdapter('<curate></curate>')
      const lease = engine.leases.acquire(`dream:memory:${proj.projectId}`, 60_000)!
      try {
        // Scheduled run on clean category skips LLM and stamps modelUsed + [sig=...]
        const outcome = await executeDreamTask({
          engine,
          llmAdapter: stub.adapter,
          config: engine.getConfig(),
          projectId: proj.projectId,
          taskName: 'curate',
          trigger: 'scheduled',
          lease,
        })
        expect(outcome.status).toBe('success')
        expect(outcome.modelUsed).toBe('decision/gemini-decision-2')
        expect(outcome.summary).toContain('Curated PROJECT_RULES')
        expect(outcome.summary).toContain('0 LLM calls')
        expect(outcome.summary).toMatch(/\[sig=\d+:\d+:\d+\]/)
        expect(decisionCalls).toBe(1)
        expect(stub.calls).toBe(0)

        // Manual run always bypasses Decision pre-check and calls LLM
        const manualOutcome = await executeDreamTask({
          engine,
          llmAdapter: stub.adapter,
          config: engine.getConfig(),
          projectId: proj.projectId,
          taskName: 'curate',
          trigger: 'manual',
          lease,
        })
        expect(manualOutcome.status).toBe('success')
        expect(manualOutcome.modelUsed).toBe('stub/stub-model')
        expect(decisionCalls).toBe(1)
        expect(stub.calls).toBe(1)
      } finally {
        lease.release()
      }

      // Verify DreamerScheduler records scheduled clean pre-check and advances watermark
      probs = { needs_consolidation: 0.05, has_obsolete_or_conflict: 0.05 }
      const stub2 = createStubLlmAdapter('<curate></curate>')
      const scheduler = new DreamerScheduler(engine, stub2.adapter)
      const runs = await scheduler.tick()
      const curateRun = runs.find(r => r.taskName === 'curate')
      expect(curateRun?.status).toBe('success')
      expect(curateRun?.modelUsed).toBe('decision/gemini-decision-2')
      expect(stub2.calls).toBe(0)
    } finally {
      engine.dispose()
    }
  })

  it('persists decision settings, masks secrets, and handles settings.testDecision via RPC', async () => {
    const dir = makeTempDir('mm-decision-rpc-')
    const mockFetch: FetchLike = async () => jsonResponse(noulPayload({ isGreeting: 0.991 }, 42))
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db') }, { fetchImpl: mockFetch })

    try {
      const sig = new AbortController().signal
      const upd = await dispatchMagicMemoryAction(
        engine,
        'settings.update',
        {
          patch: {
            embedding: { provider: 'gemini', endpoint: 'https://gemini-proxy.example.com', model: 'gemini-embedding-2', apiKey: 'shared-secret-9999' },
            decision: { mode: 'shadow', autoSearchThreshold: 0.72, timeoutMs: 1800, apiKey: 'dec-override-5678' },
          },
        },
        sig,
      )
      expect(upd.ok).toBe(true)
      const val = (upd as { ok: true; value: { settings: { decision?: { mode: string; autoSearchThreshold: number; timeoutMs: number; hasApiKey: boolean; apiKeyPreview: string } }; decisionInheritsEmbedding?: boolean } }).value
      expect(val.settings.decision?.mode).toBe('shadow')
      expect(val.settings.decision?.autoSearchThreshold).toBe(0.72)
      expect(val.settings.decision?.timeoutMs).toBe(1800)
      expect(val.settings.decision?.hasApiKey).toBe(true)
      expect(val.settings.decision?.apiKeyPreview).toBe('dec-\u2022\u2022\u2022\u20225678')
      expect(val.decisionInheritsEmbedding).toBe(true)

      const testRpc = await dispatchMagicMemoryAction(
        engine,
        'settings.testDecision',
        { decision: { mode: 'shadow' } },
        sig,
      )
      expect(testRpc.ok).toBe(true)
      const testVal = (testRpc as { ok: true; value: { ok: boolean; probability?: number; inheritedEmbedding?: boolean } }).value
      expect(testVal.ok).toBe(true)
      expect(testVal.probability).toBeCloseTo(0.991, 3)
      expect(testVal.inheritedEmbedding).toBe(true)
    } finally {
      engine.dispose()
    }
  })
})
