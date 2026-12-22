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
  appendDecisionEventLog,
  dispatchMagicMemoryAction,
  executeCtxMemory,
  executeDreamTask,
  resolveDecisionConnection,
  resolveGeminiDecisionsEndpoint,
  runAutoSearchRecall,
  summarizeDecisionEventLog,
  type AuxiliaryLlmAdapter,
  type DecisionTelemetrySummary,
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

function choicePayload(
  spec: Record<string, { readonly choice: string; readonly probabilities: Record<string, number>; readonly confidence?: number }>,
  inputTokens = 180,
) {
  const answers: Record<string, { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }> = {}
  for (const [k, v] of Object.entries(spec)) {
    answers[k] = {
      type: 'choice',
      choice: v.choice,
      confidence: v.confidence ?? v.probabilities[v.choice] ?? 0,
      probabilities: v.probabilities,
    }
  }
  return {
    answers,
    usage: { total_tokens: inputTokens, total_input_tokens: inputTokens, total_output_tokens: 0 },
  }
}

function autoChoice(choice: 'inject' | 'borderline' | 'unrelated', injectProb: number) {
  const rem = Math.max(0, 1 - injectProb)
  if (choice === 'inject') {
    return { choice, probabilities: { inject: injectProb, borderline: rem * 0.7, unrelated: rem * 0.3 } }
  }
  if (choice === 'borderline') {
    const border = Math.max(injectProb + 0.05, rem * 0.8)
    const unrel = Math.max(0, 1 - injectProb - border)
    return { choice, probabilities: { inject: injectProb, borderline: Math.min(1, border), unrelated: unrel } }
  }
  const unrel = Math.max(injectProb + 0.05, rem * 0.85)
  const border = Math.max(0, 1 - injectProb - unrel)
  return { choice, probabilities: { inject: injectProb, borderline: border, unrelated: Math.min(1, unrel) } }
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

  it('sends valid /v1beta/decisions noul and choice wire payloads and fails open on errors', async () => {
    const recorded: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    let nextBody: unknown = noulPayload({ isGreeting: 0.9963 }, 141)
    const okFetch: FetchLike = async (input, init) => {
      recorded.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return jsonResponse(nextBody)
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

    // Native choice wire payload + parsing (requires both instructions and criteria per Gemini Decisions API)
    nextBody = choicePayload({ action: { choice: 'clean', probabilities: { clean: 0.97, curate: 0.03 } } }, 188)
    const choiceRes = await client.evaluateChoice({
      input: 'Check category health',
      questions: { action: { instructions: 'Decide if cleanup is needed.', criteria: { clean: 'No work needed', curate: 'Needs cleanup' } } },
      config: cfg,
    })
    expect(choiceRes.ok).toBe(true)
    if (choiceRes.ok) {
      expect(choiceRes.answers['action']?.choice).toBe('clean')
      expect(choiceRes.answers['action']?.confidence).toBeCloseTo(0.97, 3)
      expect(choiceRes.answers['action']?.probabilities['curate']).toBeCloseTo(0.03, 3)
      expect(choiceRes.totalInputTokens).toBe(188)
    }
    const sentChoiceQ = (
      recorded[1]!.body['questions'] as Record<string, { type: string; instructions: string; criteria: Record<string, string> }>
    )['action']
    expect(sentChoiceQ?.type).toBe('choice')
    expect(sentChoiceQ?.instructions).toBe('Decide if cleanup is needed.')
    expect(Object.keys(sentChoiceQ?.criteria ?? {})).toEqual(['clean', 'curate'])

    // Invalid choice key fails open cleanly
    const unknownChoiceClient = new DecisionClient(async () =>
      jsonResponse(choicePayload({ action: { choice: 'invented', probabilities: { clean: 0.5, curate: 0.5 } } })),
    )
    const badChoiceRes = await unknownChoiceClient.evaluateChoice({
      input: 'Check',
      questions: { action: { instructions: 'Pick one.', criteria: { clean: 'a', curate: 'b' } } },
      config: cfg,
    })
    expect(badChoiceRes.ok).toBe(false)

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

  it('supports off, shadow, active (native 3-way choice + unified active logs), cross-project tightening, and fail-open in runAutoSearchRecall', async () => {
    const dir = makeTempDir('mm-decision-autosearch-')
    const decisionLogPath = join(dir, 'decision-events.jsonl')
    let decisionCalls = 0
    let failDecision = false
    let lastRequestInput = ''
    let verdictById = new Map<number, { choice: 'inject' | 'borderline' | 'unrelated'; injectProb: number }>()

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      expect(url).toContain('/v1beta/decisions')
      decisionCalls += 1
      if (failDecision) return jsonResponse('timeout', 504, 'Gateway Timeout')

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        input: string
        questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }>
      }
      lastRequestInput = body.input
      const spec: Record<string, { choice: string; probabilities: Record<string, number> }> = {}
      const lines = body.input.split('\n')
      for (const [qKey, qDef] of Object.entries(body.questions)) {
        expect(qDef.type).toBe('choice')
        expect(typeof qDef.instructions).toBe('string')
        expect(qDef.instructions.length).toBeGreaterThan(0)
        expect(qDef.instructions.length).toBeLessThanOrEqual(80)
        expect(Object.keys(qDef.criteria)).toEqual(['inject', 'borderline', 'unrelated'])
        for (const desc of Object.values(qDef.criteria)) {
          expect(desc.length).toBeLessThanOrEqual(80)
        }
        const line = lines.find(l => l.startsWith(`[${qKey}]`)) ?? ''
        const idMatch = /#(\d+)/.exec(line)
        const id = idMatch ? Number(idMatch[1]) : -1
        const cfgVerdict = verdictById.get(id) ?? { choice: 'unrelated' as const, injectProb: 0.05 }
        spec[qKey] = autoChoice(cfgVerdict.choice, cfgVerdict.injectProb)
      }
      return jsonResponse(choicePayload(spec, 320))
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
          autoSearchThreshold: 0.5,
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
      // Borderline retrieval memory (~0.44) that misses baseline 0.50 but is forwarded in Top-K
      const borderlineMatch = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'OpenClaw knowledge plugin vault entities link claims across meetings cleanly.',
        importance: 85,
      }).memory
      for (let i = 0; i < 10; i++) {
        engine.writeMemory({
          projectId: proj.projectId,
          category: 'NAMING',
          content: `Unrelated billing invoice ledger worker convention number ${i} for settlement.`,
          importance: 50,
        })
      }

      verdictById = new Map([
        [falsePos.id, { choice: 'unrelated', injectProb: 0.04 }],
        [trueMatch.id, { choice: 'inject', injectProb: 0.94 }],
        [borderlineMatch.id, { choice: 'inject', injectProb: 0.88 }],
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

      // 2. mode='shadow' returns exact baseline result AND logs diff JSONL
      await engine.updateSettings({ decision: { mode: 'shadow' } })
      const shadowRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-shadow',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        decisionLogPath,
        commitState: false,
      })
      expect(decisionCalls).toBe(1)
      expect(shadowRes?.decisionApplied).toBe(false)
      expect(shadowRes?.hint.qualifiedHits.map(h => h.id)).toEqual(offRes?.hint.qualifiedHits.map(h => h.id))

      // 3. mode='active' suppresses falsePos, rescues borderlineMatch, ranks trueMatch first, AND logs active event!
      await engine.updateSettings({ decision: { mode: 'active' } })
      const activeRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-active',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        decisionLogPath,
        commitState: false,
      })
      expect(decisionCalls).toBe(2)
      expect(activeRes?.decisionApplied).toBe(true)
      expect(activeRes?.hint.qualifiedHits.map(h => h.id)).toEqual([trueMatch.id, borderlineMatch.id])
      expect(activeRes?.hint.text).toContain('rel=0.94')
      expect(activeRes?.hint.text).toContain('rel=0.88')

      // 4. Cross-project tightening: enforces choice==='inject' AND P(inject) >= max(threshold, 0.60)
      verdictById = new Map([
        [falsePos.id, { choice: 'borderline', injectProb: 0.42 }],
        [trueMatch.id, { choice: 'inject', injectProb: 0.62 }], // passes >= 0.60
        [borderlineMatch.id, { choice: 'inject', injectProb: 0.55 }], // passes same-project (0.50), blocked cross-project (< 0.60)
      ])
      const crossRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-cross',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        isGlobalOnly: true,
        decisionLogPath,
        commitState: false,
      })
      expect(lastRequestInput).toContain('cross-project')
      expect(lastRequestInput).toContain('<rubric>')
      expect(crossRes?.decisionApplied).toBe(true)
      expect(crossRes?.effectiveThreshold).toBe(0.6)
      expect(crossRes?.hint.qualifiedHits.map(h => h.id)).toEqual([trueMatch.id])

      // 5. mode='active' with ALL candidates non-inject suppresses injection completely (returns null)
      verdictById = new Map([
        [falsePos.id, { choice: 'unrelated', injectProb: 0.05 }],
        [trueMatch.id, { choice: 'borderline', injectProb: 0.31 }],
        [borderlineMatch.id, { choice: 'unrelated', injectProb: 0.09 }],
      ])
      const suppressedRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-suppressed',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        decisionLogPath,
        commitState: false,
      })
      expect(suppressedRes).toBeNull()

      // 6. mode='active' fail-open on HTTP 504 returns exact baselineGate result AND records fallbackUsed=true
      failDecision = true
      const fallbackRes = await runAutoSearchRecall(engine, {
        sessionId: 'sess-fallback',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: query,
        decisionLogPath,
        commitState: false,
      })
      expect(fallbackRes?.decisionApplied).toBe(false)
      expect(fallbackRes?.hint.qualifiedHits.map(h => h.id)).toEqual(offRes?.hint.qualifiedHits.map(h => h.id))

      // Verify unified JSONL captured shadow + all active + fallback events
      const lines = readFileSync(decisionLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(lines).toHaveLength(5)
      expect(lines.map(l => l['mode'])).toEqual(['shadow', 'active', 'active', 'active', 'active'])
      expect(lines[1]?.['suppressedKeys']).toContain(`memory:${falsePos.id}`)
      expect(lines[1]?.['promotedKeys']).toContain(`memory:${borderlineMatch.id}`)
      expect(lines[2]?.['crossProject']).toBe(true)
      expect(lines[2]?.['decisionThreshold']).toBe(0.6)
      expect(lines[4]?.['ok']).toBe(false)
      expect(lines[4]?.['fallbackUsed']).toBe(true)
    } finally {
      engine.dispose()
    }
  })

  it('gates Extractor pre-extract and post-extract via native choice in active/shadow modes and logs both', async () => {
    const dir = makeTempDir('mm-decision-extract-')
    const decisionLogPath = join(dir, 'decision-events.jsonl')
    const recordedQuestions: Array<Record<string, unknown>> = []
    let nextChoiceSpecs: Array<Record<string, { choice: string; probabilities: Record<string, number> }>> = []

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }>
      }
      for (const qDef of Object.values(body.questions)) {
        expect(qDef.type).toBe('choice')
        expect(typeof qDef.instructions).toBe('string')
        expect(qDef.instructions.length).toBeGreaterThan(0)
      }
      recordedQuestions.push(body.questions)
      const spec = nextChoiceSpecs.shift()
      if (!spec) return jsonResponse('unexpected', 500)
      return jsonResponse(choicePayload(spec, 220))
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

      // 1. Active Pre-Extract skips pure conceptual Q&A via native choice verdict='skip_trivial'
      const stub1 = createStubLlmAdapter('<extract><facts></facts></extract>')
      const extractor1 = new SessionExtractor(engine, stub1.adapter)
      nextChoiceSpecs = [
        { action: { choice: 'skip_trivial', probabilities: { extract: 0.06, skip_trivial: 0.91, skip_wrong_project: 0.03 } } },
      ]
      const skipRes = await extractor1.extractTranscript({
        sessionId: 'sess-qa',
        projectId: proj.projectId,
        entries,
        force: true,
        decisionLogPath,
      })
      expect(skipRes.status).toBe('skipped')
      expect(skipRes.reason).toContain('skip_trivial')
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

      // 3. Active Post-Extract routes directly by native 4-way quality + 2-way conflict choice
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
      nextChoiceSpecs = [
        { action: { choice: 'extract', probabilities: { extract: 0.94, skip_trivial: 0.04, skip_wrong_project: 0.02 } } },
        {
          f0_quality: { choice: 'keep', probabilities: { keep: 0.93, duplicate: 0.03, noise: 0.03, sensitive: 0.01 } },
          f0_conflict: { choice: 'compatible', probabilities: { compatible: 0.95, conflict: 0.05 } },
          f1_quality: { choice: 'noise', probabilities: { keep: 0.04, duplicate: 0.02, noise: 0.93, sensitive: 0.01 } },
          f1_conflict: { choice: 'compatible', probabilities: { compatible: 0.99, conflict: 0.01 } },
          f2_quality: { choice: 'sensitive', probabilities: { keep: 0.02, duplicate: 0.01, noise: 0.02, sensitive: 0.95 } },
          f2_conflict: { choice: 'compatible', probabilities: { compatible: 0.98, conflict: 0.02 } },
          f3_quality: { choice: 'duplicate', probabilities: { keep: 0.06, duplicate: 0.90, noise: 0.03, sensitive: 0.01 } },
          f3_conflict: { choice: 'compatible', probabilities: { compatible: 0.97, conflict: 0.03 } },
        },
      ]
      const postRes = await extractorPost.extractTranscript({
        sessionId: 'sess-post',
        projectId: proj.projectId,
        entries,
        force: true,
        decisionLogPath,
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
      nextChoiceSpecs = [
        { action: { choice: 'skip_trivial', probabilities: { extract: 0.10, skip_trivial: 0.88, skip_wrong_project: 0.02 } } },
        {
          f0_quality: { choice: 'noise', probabilities: { keep: 0.05, duplicate: 0.03, noise: 0.91, sensitive: 0.01 } },
          f0_conflict: { choice: 'compatible', probabilities: { compatible: 0.98, conflict: 0.02 } },
        },
      ]
      const shadowRes = await extractorShadow.extractTranscript({
        sessionId: 'sess-shadow-ext',
        projectId: proj.projectId,
        entries,
        force: true,
        decisionLogPath,
      })
      expect(shadowRes.status).toBe('extracted')
      expect(shadowRes.factsPromoted).toBe(1)
      expect(stubShadow.calls).toBe(1)

      const logs = readFileSync(decisionLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(logs.map(l => `${l['mode']}:${l['stage']}`)).toEqual([
        'active:extract-pre',
        'active:extract-pre',
        'active:extract-post',
        'shadow:extract-pre',
        'shadow:extract-post',
      ])
      expect(logs[0]?.['skipped']).toBe(true)
      expect(logs[2]?.['keptCount']).toBe(1)
      expect(logs[2]?.['droppedCount']).toBe(2)
      expect(logs[2]?.['deduplicatedCount']).toBe(1)
      expect(logs[3]?.['wouldSkip']).toBe(true)
      expect(logs[3]?.['skipped']).toBe(false)
      expect(recordedQuestions.length).toBe(5)
    } finally {
      engine.dispose()
    }
  })

  it('skips scheduled Dreamer curate LLM on clean categories via native 2-way choice and logs active telemetry', async () => {
    const dir = makeTempDir('mm-decision-dreamer-')
    const decisionLogPath = join(dir, 'decision-events.jsonl')
    let decisionCalls = 0
    let nextVerdict: 'clean' | 'curate' = 'clean'

    const mockFetch: FetchLike = async (_input, init) => {
      decisionCalls += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }>
      }
      expect(body.questions['action']?.type).toBe('choice')
      expect(typeof body.questions['action']?.instructions).toBe('string')
      expect((body.questions['action']?.instructions ?? '').length).toBeGreaterThan(0)
      expect(Object.keys(body.questions['action']?.criteria ?? {})).toEqual(['clean', 'curate'])
      return jsonResponse(
        choicePayload(
          {
            action: {
              choice: nextVerdict,
              probabilities: nextVerdict === 'clean' ? { clean: 0.96, curate: 0.04 } : { clean: 0.12, curate: 0.88 },
            },
          },
          260,
        ),
      )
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
        const outcome = await executeDreamTask({
          engine,
          llmAdapter: stub.adapter,
          config: engine.getConfig(),
          projectId: proj.projectId,
          taskName: 'curate',
          trigger: 'scheduled',
          decisionLogPath,
          lease,
        })
        expect(outcome.status).toBe('success')
        expect(outcome.modelUsed).toBe('decision/gemini-decision-2')
        expect(outcome.summary).toContain('Curated PROJECT_RULES')
        expect(outcome.summary).toContain('0 LLM calls')
        expect(outcome.summary).toMatch(/\[cat=PROJECT_RULES;sig=\d+:\d+:\d+\]/)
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
          decisionLogPath,
          lease,
        })
        expect(manualOutcome.status).toBe('success')
        expect(manualOutcome.modelUsed).toBe('stub/stub-model')
        expect(decisionCalls).toBe(1)
        expect(stub.calls).toBe(1)
      } finally {
        lease.release()
      }

      // Verify active Dreamer telemetry log was written
      const dreamLogs = readFileSync(decisionLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(dreamLogs).toHaveLength(1)
      expect(dreamLogs[0]?.['stage']).toBe('dream-curate-pre')
      expect(dreamLogs[0]?.['mode']).toBe('active')
      expect(dreamLogs[0]?.['verdict']).toBe('clean')
      expect(dreamLogs[0]?.['skipped']).toBe(true)

      // Verify DreamerScheduler records scheduled clean pre-check and advances per-category watermark
      await engine.updateSettings({ dreamer: { auditEnabled: false } })
      nextVerdict = 'clean'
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

  it('aggregates unified decision-events.jsonl telemetry and exposes decision.stats via RPC', async () => {
    const dir = makeTempDir('mm-decision-stats-')
    const logPath = join(dir, 'logs', 'decision-events.jsonl')
    const now = Date.now()
    const recentIso = (offsetMs: number) => new Date(now - offsetMs).toISOString()

    // Write events across all 4 stages plus an old event outside window and a fail-open event
    appendDecisionEventLog(
      {
        ts: recentIso(48 * 3_600_000), // outside 24h window
        stage: 'auto-search',
        mode: 'active',
        ok: true,
        latencyMs: 999,
        inputTokens: 9999,
        baselineKeys: ['memory:1'],
        decisionKeys: [],
        suppressedKeys: ['memory:1'],
        promotedKeys: [],
      },
      { logPath },
    )
    appendDecisionEventLog(
      {
        ts: recentIso(60_000),
        stage: 'auto-search',
        mode: 'active',
        ok: true,
        fallbackUsed: false,
        crossProject: true,
        latencyMs: 500,
        inputTokens: 1200,
        baselineKeys: ['memory:1', 'episode:2'],
        decisionKeys: ['memory:1', 'memory:3'],
        suppressedKeys: ['episode:2'],
        promotedKeys: ['memory:3'],
      },
      { logPath },
    )
    appendDecisionEventLog(
      {
        ts: recentIso(50_000),
        stage: 'auto-search',
        mode: 'active',
        ok: true,
        fallbackUsed: false,
        latencyMs: 700,
        inputTokens: 900,
        baselineKeys: ['memory:9'],
        decisionKeys: [],
        suppressedKeys: ['memory:9'],
        promotedKeys: [],
      },
      { logPath },
    )
    appendDecisionEventLog(
      {
        ts: recentIso(40_000),
        stage: 'auto-search',
        mode: 'active',
        ok: false,
        fallbackUsed: true,
        latencyMs: 2000,
        inputTokens: 0,
        error: 'HTTP 504 timeout',
      },
      { logPath },
    )
    appendDecisionEventLog(
      {
        ts: recentIso(30_000),
        stage: 'extract-pre',
        mode: 'active',
        ok: true,
        fallbackUsed: false,
        latencyMs: 420,
        inputTokens: 1500,
        verdict: 'skip_trivial',
        skipped: true,
      },
      { logPath },
    )
    appendDecisionEventLog(
      {
        ts: recentIso(20_000),
        stage: 'extract-post',
        mode: 'active',
        ok: true,
        fallbackUsed: false,
        latencyMs: 610,
        inputTokens: 1100,
        keptCount: 2,
        droppedCount: 3,
        deduplicatedCount: 1,
      },
      { logPath },
    )
    appendDecisionEventLog(
      {
        ts: recentIso(10_000),
        stage: 'dream-curate-pre',
        mode: 'active',
        ok: true,
        fallbackUsed: false,
        latencyMs: 520,
        inputTokens: 800,
        category: 'NAMING',
        verdict: 'clean',
        skipped: true,
      },
      { logPath },
    )

    const summary = summarizeDecisionEventLog({ windowHours: 24, logPath, now, mode: 'active' })
    expect(summary.mode).toBe('active')
    expect(summary.totalCalls).toBe(6)
    expect(summary.okCalls).toBe(5)
    expect(summary.failedCalls).toBe(1)
    expect(summary.fallbackCalls).toBe(1)
    expect(summary.totalInputTokens).toBe(5500)
    expect(summary.avgLatencyMs).toBe(Math.round((500 + 700 + 2000 + 420 + 610 + 520) / 6))
    expect(summary.p95LatencyMs).toBe(2000)
    expect(summary.autoSearchCalls).toBe(3)
    expect(summary.autoSearchSuppressedHints).toBe(2)
    expect(summary.autoSearchPromotedHints).toBe(1)
    expect(summary.autoSearchEmptyAfterGate).toBe(1)
    expect(summary.extractPreCalls).toBe(1)
    expect(summary.extractPreSkipped).toBe(1)
    expect(summary.extractPostCalls).toBe(1)
    expect(summary.extractPostDropped).toBe(3)
    expect(summary.extractPostDeduplicated).toBe(1)
    expect(summary.dreamPreCalls).toBe(1)
    expect(summary.dreamPreSkipped).toBe(1)
    expect(summary.recentEvents).toHaveLength(6)
    expect(summary.recentEvents[0]?.stage).toBe('dream-curate-pre')

    // Verify RPC `decision.stats` uses MAGIC_MEMORY_HOME and attaches live engine decision.mode
    const prevHome = process.env['MAGIC_MEMORY_HOME']
    process.env['MAGIC_MEMORY_HOME'] = dir
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db'), decision: { mode: 'active' } })
    try {
      const rpc = await dispatchMagicMemoryAction(engine, 'decision.stats', { windowHours: 24 }, new AbortController().signal)
      expect(rpc.ok).toBe(true)
      const val = (rpc as { ok: true; value: DecisionTelemetrySummary }).value
      expect(val.mode).toBe('active')
      expect(val.totalCalls).toBe(6)
      expect(val.extractPostDropped).toBe(3)
    } finally {
      engine.dispose()
      if (prevHome === undefined) delete process.env['MAGIC_MEMORY_HOME']
      else process.env['MAGIC_MEMORY_HOME'] = prevHome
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

  it('caches repeat Auto-Search decisions when enableDecisionCache=true and skips Decision API on pure vector noise floor', async () => {
    const dir = makeTempDir('mm-decision-cache-')
    let decisionCalls = 0
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      if (url.includes(':embedContent')) {
        return jsonResponse({ embedding: { values: [1, 0, 0, 0] } })
      }
      decisionCalls += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as { questions: Record<string, unknown> }
      const spec: Record<string, { choice: string; probabilities: Record<string, number> }> = {}
      for (const k of Object.keys(body.questions)) {
        spec[k] = autoChoice('inject', 0.91)
      }
      return jsonResponse(choicePayload(spec, 210))
    }

    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'memory.db'),
        autoSearch: { enabled: true, scoreThreshold: 0.5, maxHints: 3, minPromptChars: 8 },
        decision: {
          mode: 'active',
          endpoint: 'https://gemini-proxy.example.com',
          model: 'gemini-decision-2',
          apiKey: 'ak-cache',
          timeoutMs: 1500,
          autoSearchThreshold: 0.5,
          autoSearchGate: true,
          backgroundGate: true,
        },
      },
      { fetchImpl: mockFetch, defaultHarness: 'agy' },
    )

    try {
      const proj = engine.upsertProject('proj-cache', 'CacheRepo', dir)
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'ARCHITECTURE',
        content: 'Helios cache gateway validates JWT scopes with ed25519 keys.',
        importance: 85,
      })

      const r1 = await runAutoSearchRecall(engine, {
        sessionId: 'sess-c1',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: 'How does Helios cache gateway validate JWT scopes?',
        commitState: false,
        enableDecisionCache: true,
      })
      expect(r1?.decisionApplied).toBe(true)
      expect(decisionCalls).toBe(1)

      // Exact repeat query with unchanged DB stamp hits Decision LRU cache (0 extra HTTP calls)
      const r2 = await runAutoSearchRecall(engine, {
        sessionId: 'sess-c2',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: 'How does Helios cache gateway validate JWT scopes?',
        commitState: false,
        enableDecisionCache: true,
      })
      expect(r2?.decisionApplied).toBe(true)
      expect(decisionCalls).toBe(1)

      // Mutating DB invalidates stamp -> re-evaluates freshly
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Helios cache gateway listens on port 9091.',
        importance: 80,
      })
      const r3 = await runAutoSearchRecall(engine, {
        sessionId: 'sess-c3',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: 'How does Helios cache gateway validate JWT scopes?',
        commitState: false,
        enableDecisionCache: true,
      })
      expect(r3?.decisionApplied).toBe(true)
      expect(decisionCalls).toBe(2)
    } finally {
      engine.dispose()
    }
  })

  it('gates ctx_memory(action="write") against secrets/noise/duplicates and flags conflicting old memories in both ctx_memory and SessionExtractor', async () => {
    const tempDir = makeTempDir('mm-write-gate-')
    let decisionCalls = 0
    let writeChoice: 'keep' | 'duplicate' | 'noise' | 'sensitive' = 'keep'
    let writeConflict = false

    const fetchImpl: FetchLike = async (url, init) => {
      if (!String(url).includes('/v1beta/decisions')) {
        return jsonResponse({ embedding: { values: [0.1, 0.2, 0.3, 0.4] } })
      }
      decisionCalls += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as { questions: Record<string, unknown>; input: string }
      const qKeys = Object.keys(body.questions)

      // Conflict target pinpointing (`m0`, `m1`, ...)
      if (qKeys.every(k => /^m\d+$/.test(k))) {
        const spec: Record<string, { choice: string; probabilities: Record<string, number> }> = {}
        for (const k of qKeys) {
          spec[k] = k === 'm0'
            ? { choice: 'supersedes', probabilities: { compatible: 0.05, supersedes: 0.88, contradicts: 0.07 } }
            : { choice: 'compatible', probabilities: { compatible: 0.92, supersedes: 0.04, contradicts: 0.04 } }
        }
        return jsonResponse(choicePayload(spec, 140))
      }

      // Explicit ctx_memory(write) gate (`quality` + `conflict`)
      if (qKeys.includes('quality') && qKeys.includes('conflict')) {
        const qProbs = { keep: 0.05, duplicate: 0.05, noise: 0.05, sensitive: 0.05, [writeChoice]: 0.85 }
        const cChoice = writeConflict ? 'conflict' : 'compatible'
        const cProbs = writeConflict ? { compatible: 0.1, conflict: 0.9 } : { compatible: 0.92, conflict: 0.08 }
        return jsonResponse(choicePayload({ quality: { choice: writeChoice, probabilities: qProbs }, conflict: { choice: cChoice, probabilities: cProbs } }, 160))
      }

      // Extractor pre-gate (`action`)
      if (qKeys.length === 1 && qKeys[0] === 'action') {
        return jsonResponse(choicePayload({ action: { choice: 'extract', probabilities: { extract: 0.92, skip_trivial: 0.05, skip_wrong_project: 0.03 } } }, 120))
      }

      // Extractor post-gate (`f0_quality`, `f0_conflict`)
      return jsonResponse(
        choicePayload(
          {
            f0_quality: { choice: 'keep', probabilities: { keep: 0.88, duplicate: 0.05, noise: 0.04, sensitive: 0.03 } },
            f0_conflict: { choice: 'conflict', probabilities: { compatible: 0.08, conflict: 0.92 } },
          },
          180,
        ),
      )
    }

    const stubLlm = createStubLlmAdapter([
      '<extract>',
      '  <episode type="work" importance="80">',
      '    <title>Switched RPC port to 19999</title>',
      '    <summary>Updated daemon listen port from 19456 to 19999.</summary>',
      '  </episode>',
      '  <facts>',
      '    <fact category="CONFIG_VALUES" importance="85">Daemon RPC server listens on port 19999.</fact>',
      '  </facts>',
      '</extract>',
    ].join('\n'))

    const engine = new MemoryEngine(
      {
        dbPath: join(tempDir, 'memory.db'),
        embedding: { provider: 'gemini', endpoint: 'https://gemini-proxy.example.com', model: 'gemini-embedding-2', apiKey: 'test-key' },
        decision: { mode: 'active', backgroundGate: true, timeoutMs: 2000 },
      },
      { fetchImpl, llmAdapter: stubLlm.adapter, defaultHarness: 'agy' },
    )

    try {
      const proj = engine.upsertProject('proj-gate', 'GateRepo', '/gate')
      const oldMem = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Daemon RPC server listens on port 19456.',
        importance: 80,
      }).memory
      engine.updateMemoryMetadata(oldMem.id, { verificationState: 'verified', lastVerifiedAt: Date.now() })

      // 1. Hard secret check blocks BEFORE any external Decision API call
      const secretRes = await executeCtxMemory(engine, {
        action: 'write',
        project_id: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Production key is sk-live1234567890abcdefghij',
      })
      expect(secretRes.ok).toBe(false)
      expect(decisionCalls).toBe(0)

      // 2. Deterministic ephemeral noise check blocks CI run IDs without burning Decision call
      const regexNoiseRes = await executeCtxMemory(engine, {
        action: 'write',
        project_id: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Workflow run ID is 9876543210 passed.',
      })
      expect(regexNoiseRes.ok).toBe(false)
      expect(decisionCalls).toBe(0)

      // 3. Decision active gate rejects semantic noise & sensitive, deduplicates duplicates
      writeChoice = 'noise'
      const noiseRes = await executeCtxMemory(engine, {
        action: 'write',
        project_id: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Ran vitest today and saw 140 passing tests.',
      })
      expect(noiseRes.ok).toBe(false)
      expect(noiseRes.text).toContain('Decision write gate')

      writeChoice = 'sensitive'
      const sensRes = await executeCtxMemory(engine, {
        action: 'write',
        project_id: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Home ISP public IPv4 is 203.0.113.42 for SSH.',
      })
      expect(sensRes.ok).toBe(false)
      expect(sensRes.text).toContain('sensitive')

      writeChoice = 'duplicate'
      const dupRes = await executeCtxMemory(engine, {
        action: 'write',
        project_id: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'The daemon RPC endpoint runs on port 19456.',
      })
      expect(dupRes.ok).toBe(true)
      expect(dupRes.data['action']).toBe('deduplicated')
      expect((dupRes.data['memory'] as { id: number }).id).toBe(oldMem.id)

      // 4. Decision conflict triggers evaluateConflictTargets and marks oldMem verificationState='conflict' & lastVerifiedAt=null
      writeChoice = 'keep'
      writeConflict = true
      const conflictWrite = await executeCtxMemory(engine, {
        action: 'write',
        project_id: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Daemon RPC server now listens on port 19888.',
      })
      expect(conflictWrite.ok).toBe(true)
      expect(conflictWrite.text).toContain(`#${oldMem.id}`)
      expect(conflictWrite.text).toContain('Conflict(s) detected')
      expect(engine.getMemory(oldMem.id)?.verificationState).toBe('conflict')
      expect(engine.getMemory(oldMem.id)?.lastVerifiedAt).toBeNull()

      // 5. SessionExtractor conflict also pinpoints and flags conflicting old memory
      engine.updateMemoryMetadata(oldMem.id, { verificationState: 'verified', lastVerifiedAt: Date.now() })
      const extractor = new SessionExtractor(engine, stubLlm.adapter)
      const extRes = await extractor.extractTranscript({
        sessionId: 'sess-conflict-1',
        projectId: proj.projectId,
        force: true,
        decisionLogPath: join(tempDir, 'decision-events.jsonl'),
        entries: [
          { seq: 1, role: 'user', text: 'Change daemon RPC port to 19999 across configs.' },
          { seq: 2, role: 'assistant', text: 'Updated daemon RPC default port to 19999.' },
        ],
      })
      expect(extRes.status).toBe('extracted')
      expect(extRes.factsPromoted).toBe(1)
      expect(engine.getMemory(oldMem.id)?.verificationState).toBe('conflict')
      expect(engine.getMemory(oldMem.id)?.lastVerifiedAt).toBeNull()

      // 6. Telemetry summary captures conflict-check events cleanly
      const stats = summarizeDecisionEventLog({ logPath: join(tempDir, 'decision-events.jsonl'), mode: 'active' })
      expect(stats.conflictCheckCalls).toBe(1)
      expect(stats.conflictMarkedCount).toBe(1)
    } finally {
      engine.dispose()
    }
  })
})
