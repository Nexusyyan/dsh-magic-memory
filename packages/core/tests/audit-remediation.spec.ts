import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  MemoryEngine,
  ProviderCircuitBreaker,
  QueueWorker,
  SessionExtractor,
  appendDecisionEventLog,
  clearTranscriptParserCache,
  executeCtxMemory,
  executeCtxSearch,
  extractLatestQuotedContext,
  handleAgyHookEvent,
  inspectTranscriptBaselinePresence,
  isEphemeralWorkspaceDir,
  renderAutoSearchHint,
  renderBaselinePayload,
  resolveDecisionEventLogPathForDb,
  resolveHookProjectDir,
  runAutoSearchRecall,
  sanitizeAutoSearchPrompt,
  type AuxiliaryLlmAdapter,
  type FetchLike,
  type UnifiedSearchHit,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearTranscriptParserCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Audit remediation regressions (P0/P1/P2)', () => {
  it('filters AGY ephemeral brain/<cid>/scratch dirs into global-only mode without creating ghost projects', async () => {
    expect(isEphemeralWorkspaceDir('/Users/alice/.gemini/antigravity/brain/abc-123/scratch')).toBe(true)
    expect(isEphemeralWorkspaceDir('C:\\Users\\alice\\.gemini\\antigravity\\brain\\abc-123\\scratch')).toBe(true)
    expect(isEphemeralWorkspaceDir('/Users/alice/Desktop/dev/scratch')).toBe(false)

    const scratchDir = '/Users/alice/.gemini/antigravity/brain/conv-ephemeral-1/scratch'
    expect(resolveHookProjectDir({ cwd: scratchDir, workspacePaths: [scratchDir] })).toBeNull()

    const dir = makeTempDir('mm-scratch-guard-')
    const dbPath = join(dir, 'memory.db')
    const transcriptPath = join(dir, 'transcript.jsonl')
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Check cobalt relay config</USER_REQUEST>' })}\n`,
      'utf8',
    )

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    try {
      const realProj = engine.upsertProject('git:real-1', 'real-repo', '/tmp/real-repo')
      engine.writeMemory({
        projectId: realProj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Cobalt relay listens on internal overlay port 8789.',
        importance: 80,
      })

      const startOut = await handleAgyHookEvent(
        {
          hookEventName: 'SessionStart',
          conversationId: 'conv-ephemeral-1',
          cwd: scratchDir,
          workspacePaths: [scratchDir],
          transcriptPath,
          lastUserInput: 'Check cobalt relay config',
        },
        { engine },
      )
      expect(startOut).toBeDefined()
      expect(engine.listProjects().some(p => p.displayName === 'scratch')).toBe(false)
      expect(engine.getSessionState('conv-ephemeral-1')?.projectId).toBe(GLOBAL_PROJECT_ID)

      // PreInvocation runs with cross-project recall enabled because global-only mode is active
      await engine.updateSettings({
        autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
      })
      const preOut = await handleAgyHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-ephemeral-1',
          cwd: scratchDir,
          transcriptPath,
          lastUserInput: 'Where does the cobalt relay listen on internal overlay port?',
        },
        { engine },
      )
      const hintText = preOut.injectSteps?.map(s => s.systemMessage.systemMessage).join('\n') ?? ''
      expect(hintText).toContain('8789')
      expect(engine.listProjects().some(p => p.displayName === 'scratch')).toBe(false)
    } finally {
      engine.dispose()
    }
  })

  it('prevents concurrent multi-tab MCP write hijacking, widens ambiguous search, and tracks accessed IDs against self-echo', async () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' }, { defaultHarness: 'agy' })
    try {
      const projA = engine.upsertProject('git:proj-a', 'palex', '/workspace/palex')
      const projB = engine.upsertProject('git:proj-b', 'pinex', '/workspace/pinex')
      const projC = engine.upsertProject('git:proj-c', 'dormant', '/workspace/dormant')

      const memA = engine.writeMemory({
        projectId: projA.projectId,
        category: 'ARCHITECTURE',
        content: 'Palex fuzzy matcher uses nucleo scoring for app discovery.',
        importance: 80,
      }).memory
      const memB = engine.writeMemory({
        projectId: projB.projectId,
        category: 'CONSTRAINTS',
        content: 'Pinex overlay panel must preserve NonactivatingPanel style.',
        importance: 80,
      }).memory
      const memC = engine.writeMemory({
        projectId: projC.projectId,
        category: 'CONSTRAINTS',
        content: 'Dormant project constraint that should stay protected.',
        importance: 80,
      }).memory

      // Two concurrently active AGY tabs within 5 minutes
      engine.updateSessionState('sess-tab-a', projA.projectId, false, { sourceHarness: 'agy', incTotalSteps: 1 })
      engine.updateSessionState('sess-tab-b', projB.projectId, false, { sourceHarness: 'agy', incTotalSteps: 1 })

      const mcpOpts = {
        defaultCwd: '/ignored/plugin-root',
        isIgnoredDir: (d: string) => d === '/ignored/plugin-root',
        fallbackHarnessSession: 'agy' as const,
        preferLatestProject: true,
        sourceHarness: 'agy' as const,
      }

      // 1. Bare write without cwd/project_id MUST be refused when >=2 distinct projects are active
      const blockedWrite = await executeCtxMemory(
        engine,
        { action: 'write', category: 'CONSTRAINTS', content: 'Ambiguous write that must not hijack tab B.' },
        mcpOpts,
      )
      expect(blockedWrite.ok).toBe(false)
      expect(blockedWrite.text).toContain('Ambiguous project context')

      // 2. Explicit project_id write succeeds and infers the matching project's recent sessionId
      const explicitWrite = await executeCtxMemory(
        engine,
        {
          action: 'write',
          project_id: projA.projectId,
          category: 'CONFIG_VALUES',
          content: 'Palex fuzzy camel-case floor is 850.',
        },
        mcpOpts,
      )
      expect(explicitWrite.ok).toBe(true)
      const createdMem = explicitWrite.data['memory'] as { id: number; sourceSessionId: string | null }
      expect(createdMem.sourceSessionId).toBe('sess-tab-a')
      expect(engine.getSessionState('sess-tab-a')?.injectedMemoryIds).toContain(createdMem.id)

      // 3. Bare ctx_search widens to all_projects instead of being hijacked into only tab B
      const searchRes = await executeCtxSearch(engine, { query: 'Palex fuzzy matcher nucleo' }, mcpOpts)
      expect(searchRes.ok).toBe(true)
      expect(searchRes.data['allProjects']).toBe(true)
      expect(searchRes.text).toContain('Palex fuzzy matcher')
      expect(searchRes.text).toContain('concurrent sessions')

      // 4. Bare update on a memory belonging to either active tab succeeds, while dormant tab C is still refused
      const okUpdateA = await executeCtxMemory(
        engine,
        { action: 'update', id: memA.id, content: 'Palex fuzzy matcher uses nucleo scoring and pinyin index.' },
        mcpOpts,
      )
      expect(okUpdateA.ok).toBe(true)

      const blockedUpdateC = await executeCtxMemory(
        engine,
        { action: 'update', id: memC.id, content: 'Unauthorized mutation on dormant project.' },
        mcpOpts,
      )
      expect(blockedUpdateC.ok).toBe(false)
      expect(blockedUpdateC.text).toContain('Cross-project mutation refused')

      // 5. ctx_memory(get) records the memory ID into injectedMemoryIds so Auto-Search won't self-echo it
      const getRes = await executeCtxMemory(engine, { action: 'get', id: memB.id }, mcpOpts)
      expect(getRes.ok).toBe(true)
      expect(engine.getSessionState('sess-tab-b')?.injectedMemoryIds).toContain(memB.id)
    } finally {
      engine.dispose()
    }
  })

  it('throttles ctx_search to max 1 episode per session on mixed memory+episode queries', async () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' }, { defaultHarness: 'agy' })
    try {
      const proj = engine.upsertProject('git:ep-throttle', 'terratty', '/workspace/terratty')
      engine.recordEpisode({
        sessionId: 'sess-old-1',
        projectId: proj.projectId,
        startSeq: 1,
        endSeq: 10,
        title: 'Memory optimization pass 1 for terminal rendering',
        summary: 'Reduced terminal rendering memory footprint in pass 1.',
        importance: 75,
      })
      engine.recordEpisode({
        sessionId: 'sess-old-1',
        projectId: proj.projectId,
        startSeq: 11,
        endSeq: 20,
        title: 'Terminal rendering buffer pooling follow-up',
        summary: 'Further reduced terminal rendering memory allocations.',
        importance: 72,
      })
      engine.recordEpisode({
        sessionId: 'sess-old-1',
        projectId: proj.projectId,
        startSeq: 21,
        endSeq: 30,
        title: 'Mimalloc allocator tuning for terminal rendering',
        summary: 'Switched terminal rendering allocator to mimalloc.',
        importance: 70,
      })
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONSTRAINTS',
        content: 'Terminal rendering must align CJK cells to fixed columns to prevent drift.',
        importance: 80,
      })

      const res = await executeCtxSearch(engine, {
        project_id: proj.projectId,
        query: 'terminal rendering',
        limit: 5,
      })
      expect(res.ok).toBe(true)
      const hits = res.data['hits'] as UnifiedSearchHit[]
      const sameSessEpisodes = hits.filter(h => h.source === 'episode' && h.sessionId === 'sess-old-1')
      expect(sameSessEpisodes).toHaveLength(1)
    } finally {
      engine.dispose()
    }
  })

  it('preserves long constraint hints without 120-char cutoff, widens small-project baselines, and strips pasted logs', () => {
    const longRule =
      'Version bumps update Cargo.toml, package.json, src-tauri/tauri.conf.json, and Cargo.lock with [skip ci]; trigger release.yml manually via workflow_dispatch (tag=vX.Y.Z, skip_rust_checks=true) after main CI finishes to avoid macOS runner contention.'
    const hit: UnifiedSearchHit = {
      source: 'memory',
      id: 2028,
      projectId: 'git:bypax',
      title: '[CONSTRAINTS] #2028',
      content: longRule,
      category: 'CONSTRAINTS',
      importance: 75,
      score: 0.85,
      decisionScore: 0.94,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    const rendered = renderAutoSearchHint([hit], 0.55)
    expect(rendered).not.toBeNull()
    expect(rendered!.text).toContain('workflow_dispatch')
    expect(rendered!.text).toContain('skip_rust_checks=true')

    const longArch = 'A'.repeat(520)
    const baseline = renderBaselinePayload({
      displayName: 'lunampv',
      userProfile: [],
      projectMemories: [
        {
          id: 2570,
          projectId: 'git:lunampv',
          category: 'CONSTRAINTS',
          content: longArch,
          contentHash: 'h',
          importance: 90,
          scope: 'project',
          status: 'active',
          sourceKind: 'agent',
          sourceSessionId: null,
          sourceHarness: 'agy',
          backingFiles: [],
          mappingOrigin: 'unmapped',
          verificationState: 'verified',
          lastVerifiedAt: Date.now(),
          retrievalCount: 0,
          pinned: true,
          supersededById: null,
          conflictWithId: null,
          conflictReason: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      userProfileBudgetTokens: 950,
      baselineBudgetTokens: 1000,
    })
    expect(baseline?.text).toContain(longArch)
    expect(baseline?.text).not.toContain('[ctx_memory get #2570]')

    const noisyPrompt = [
      'Why does the OIDC login callback fail on localhost?',
      '```js',
      'function minifiedBundle(){return e.map(t=>t.a+t.b).filter(Boolean)}',
      '```',
      'Traceback (most recent call last):',
      '  File "probe.py", line 12, in <module>',
      'SyntaxError: f-string expression part cannot include a backslash',
      'x'.repeat(300),
    ].join('\n')
    const sanitized = sanitizeAutoSearchPrompt(noisyPrompt)
    expect(sanitized).toContain('OIDC login callback fail on localhost')
    expect(sanitized).not.toContain('minifiedBundle')
    expect(sanitized).not.toContain('Traceback')
    expect(sanitized).not.toContain('xxxx')
  })

  it('suppresses duplicate baseline on forked/side-question transcripts, extracts @[Quote] context, and defers Stop when continuationActive=true', async () => {
    const dir = makeTempDir('mm-fork-quote-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const dbPath = join(dir, 'memory.db')
    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })

    try {
      const proj = await engine.resolveAndRegisterProject(repo)
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'OIDC localhost callback uses sos_auth.py on port 9288 with explicit Chrome launch.',
        importance: 85,
        pinned: true,
      })
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Motong OIDC gateway endpoint is /motonggateway/motongauthservice/parse-token with code exchange.',
        importance: 70,
      })
      await engine.updateSettings({
        autoSearch: { enabled: true, scoreThreshold: 0.28, maxHints: 3, minPromptChars: 10 },
      })

      // 1. Side-Question starting at step_index=992 with @[Quote] metadata
      const sideTranscript = join(dir, 'side_transcript.jsonl')
      writeFileSync(
        sideTranscript,
        `${JSON.stringify({
          step_index: 992,
          type: 'USER_INPUT',
          content: [
            '<USER_REQUEST>',
            '@[Quote] Explain this flow',
            '</USER_REQUEST>',
            '<ADDITIONAL_METADATA>',
            '@[Quote] is a [Text Block]:',
            'Motong OIDC gateway parse-token endpoint exchanges the callback code on localhost.',
            '</ADDITIONAL_METADATA>',
          ].join('\n'),
        })}\n`,
        'utf8',
      )
      expect(inspectTranscriptBaselinePresence(sideTranscript)).toBe(true)
      expect(extractLatestQuotedContext(sideTranscript)).toContain('parse-token')

      const sidePre = await handleAgyHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-side-1',
          cwd: repo,
          transcriptPath: sideTranscript,
          lastUserInput: '@[Quote] Explain this flow',
        },
        { engine },
      )
      const sideTexts = (sidePre.injectSteps ?? []).map(s => s.systemMessage.systemMessage)
      // Must NOT inject a duplicate <magic-memory-baseline> on Side-Question
      expect(sideTexts.some(t => t.includes('<magic-memory-baseline>'))).toBe(false)
      // MUST enrich query from @[Quote] metadata and recall the Motong parse-token memory
      expect(sideTexts.some(t => t.includes('parse-token'))).toBe(true)

      // 2. Forked transcript copying parent <magic-memory-baseline> also skips duplicate baseline
      const forkTranscript = join(dir, 'fork_transcript.jsonl')
      writeFileSync(
        forkTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Parent turn</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: '<magic-memory-baseline>parent baseline</magic-memory-baseline>' }),
          JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>Forked turn</USER_REQUEST>' }),
        ].join('\n') + '\n',
        'utf8',
      )
      expect(inspectTranscriptBaselinePresence(forkTranscript)).toBe(true)

      // 3. Stop hook with continuationActive=true defers without advancing lastTranscriptLine
      const activeTranscript = join(dir, 'active_transcript.jsonl')
      writeFileSync(
        activeTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Audit everything</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Checking the codebase first...' }),
        ].join('\n') + '\n',
        'utf8',
      )
      await handleAgyHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: 'conv-cont-1',
          cwd: repo,
          transcriptPath: activeTranscript,
          lastUserInput: 'Audit everything',
          continuationActive: true,
        },
        { engine },
      )
      expect(engine.turnQueue.getRecentTurns(10)).toHaveLength(0)

      // Once final answer arrives and continuationActive=false, the entire turn is captured
      writeFileSync(
        activeTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Audit everything</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Checking the codebase first...' }),
          JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Full final audit report with root causes and verified fixes.' }),
        ].join('\n') + '\n',
        'utf8',
      )
      await handleAgyHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: 'conv-cont-1',
          cwd: repo,
          transcriptPath: activeTranscript,
          lastUserInput: 'Audit everything',
          continuationActive: false,
        },
        { engine },
      )
      const queued = engine.turnQueue.getRecentTurns(10)
      expect(queued).toHaveLength(1)
      expect(queued[0]!.assistantResponse).toContain('Full final audit report')
    } finally {
      engine.dispose()
    }
  })

  it('defers QueueWorker drain for actively executing sessions while draining idle sessions', async () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' }, { defaultHarness: 'agy' })
    const stubLlm: AuxiliaryLlmAdapter = {
      id: 'stub',
      resolveRoute: async () => ({ provider: 'http', model: 'stub-model' }),
      complete: async () => ({
        ok: true,
        text: '<extract><episode type="work" importance="60"><title>Idle session finished</title><summary>Completed idle task.</summary><decision>Kept clean config</decision></episode><facts></facts></extract>',
        route: { provider: 'http', model: 'stub-model' },
        latencyMs: 5,
      }),
    }
    const worker = new QueueWorker(engine, { llmAdapter: stubLlm, idleSeconds: 300, maxWaitSeconds: 900 })
    try {
      const proj = engine.upsertProject('git:worker-idle', 'worker-repo', '/worker-repo')
      const t0 = 1_700_000_000_000
      engine.turnQueue.enqueueTurn({
        sourceHarness: 'agy',
        projectId: proj.projectId,
        sessionId: 'sess-active-coding',
        userPrompt: 'Does this support lunampv:// yet?',
        assistantResponse: 'Not yet implemented.',
        createdAt: t0,
      })
      engine.turnQueue.enqueueTurn({
        sourceHarness: 'agy',
        projectId: proj.projectId,
        sessionId: 'sess-idle-done',
        userPrompt: 'Ship the fix.',
        assistantResponse: 'Fixed and verified all checks.',
        createdAt: t0,
      })

      // Mark sess-active-coding as actively calling tools at t0 + 350s (within 300s of now = t0 + 400s)
      const now = t0 + 400_000
      engine.storage.db
        .prepare(
          'INSERT INTO session_memory_state (session_id, project_id, source_harness, is_subagent, updated_at) VALUES (?, ?, ?, 0, ?)',
        )
        .run('sess-active-coding', proj.projectId, 'agy', now - 20_000)

      const res = await worker.drain({ force: false, now })
      expect(res.batchesProcessed).toBe(1)
      const turns = engine.turnQueue.getRecentTurns(10)
      const activeTurn = turns.find(t => t.sessionId === 'sess-active-coding')
      const idleTurn = turns.find(t => t.sessionId === 'sess-idle-done')
      expect(activeTurn?.status).toBe('pending')
      expect(activeTurn?.attemptCount).toBe(0)
      expect(idleTurn?.status).toBe('processed')
    } finally {
      engine.dispose()
    }
  })

  it('catches same-session cross-category conflicts past Top-8 importance cutoff and auto-supersedes obsolete mid-session facts', async () => {
    const tempDir = makeTempDir('mm-conflict-top8-')
    let seenExistingInPostGate = ''
    const fetchImpl: FetchLike = async (url, init) => {
      const reqUrl = String(url)
      if (reqUrl.includes('/v1beta/decisions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string; questions?: Record<string, unknown> }
        const qKeys = Object.keys(body.questions ?? {})
        if (qKeys.includes('action')) {
          return jsonResponse({
            answers: { action: { type: 'choice', choice: 'extract', confidence: 0.95, probabilities: { extract: 0.95, skip_trivial: 0.03, skip_wrong_project: 0.02 } } },
          })
        }
        if (qKeys.includes('f0_quality')) {
          seenExistingInPostGate = body.input ?? ''
          return jsonResponse({
            answers: {
              f0_quality: { type: 'choice', choice: 'keep', confidence: 0.96, probabilities: { keep: 0.96, duplicate: 0.02, noise: 0.01, sensitive: 0.01 } },
              f0_conflict: { type: 'choice', choice: 'conflict', confidence: 0.92, probabilities: { compatible: 0.08, conflict: 0.92 } },
            },
          })
        }
        // evaluateConflictTargets
        const answers: Record<string, unknown> = {}
        for (const k of qKeys) {
          const lineRe = new RegExp(`\\[${k}\\] \\(#(\\d+),`)
          const m = lineRe.exec(body.input ?? '')
          const isOldBug = m && (body.input ?? '').includes(`[${k}] (#${m[1]}, [CONSTRAINTS]) Pre-fix bug:`)
          answers[k] = isOldBug
            ? { type: 'choice', choice: 'supersedes', confidence: 0.91, probabilities: { compatible: 0.05, supersedes: 0.91, contradicts: 0.04 } }
            : { type: 'choice', choice: 'compatible', confidence: 0.95, probabilities: { compatible: 0.95, supersedes: 0.03, contradicts: 0.02 } }
        }
        return jsonResponse({ answers })
      }
      return jsonResponse({ error: 'unexpected' }, 500)
    }

    const stubLlm: AuxiliaryLlmAdapter = {
      id: 'stub',
      resolveRoute: async () => ({ provider: 'http', model: 'stub-model' }),
      complete: async () => ({
        ok: true,
        text: [
          '<extract>',
          '  <episode type="work" importance="70"><title>Replaced content-visibility with contain</title><summary>Switched CSS rule after visual verification.</summary><decision>Use contain: layout style</decision></episode>',
          '  <facts>',
          '    <fact category="ARCHITECTURE" importance="55">Use contain: layout style instead of content-visibility: auto to prevent white-card flashes.</fact>',
          '  </facts>',
          '</extract>',
        ].join('\n'),
        route: { provider: 'http', model: 'stub-model' },
        latencyMs: 10,
      }),
    }

    const engine = new MemoryEngine(
      {
        dbPath: join(tempDir, 'memory.db'),
        decision: {
          mode: 'active',
          endpoint: 'https://dec.example.com',
          model: 'gemini-decision-2',
          apiKey: 'dec-key',
          backgroundGate: true,
          timeoutMs: 2000,
        },
      },
      { fetchImpl, llmAdapter: stubLlm, defaultHarness: 'agy' },
    )
    try {
      const proj = engine.upsertProject('git:top8', 'vm_disk_prediction', '/vm')
      // Seed 12 older high-importance memories that would previously push a same-session imp=50 memory out of Top-8
      for (let i = 0; i < 12; i++) {
        engine.writeMemory({
          projectId: proj.projectId,
          category: 'ARCHITECTURE',
          content: `Legacy high-importance architecture rule #${i} for unrelated subsystem ${i}.`,
          importance: 85,
          sourceSessionId: 'older-session',
        })
      }
      // Mid-session earlier fact in a DIFFERENT category (CONSTRAINTS) with lower importance (50)
      const oldMidSession = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONSTRAINTS',
        content: 'Pre-fix bug: use content-visibility: auto for long drawer sections.',
        importance: 50,
        sourceKind: 'extractor',
        sourceSessionId: 'sess-same-fix',
      }).memory

      const extractor = new SessionExtractor(engine, stubLlm)
      const res = await extractor.extractTranscript({
        sessionId: 'sess-same-fix',
        projectId: proj.projectId,
        force: true,
        entries: [
          { seq: 1, role: 'user', text: 'Replace content-visibility: auto because it causes white flashes.' },
          { seq: 2, role: 'assistant', text: 'Replaced content-visibility: auto with contain: layout style.' },
        ],
      })
      expect(res.status).toBe('extracted')
      expect(res.factsPromoted).toBe(1)
      // Verify the lower-importance same-session cross-category memory WAS visible to extract-post!
      expect(seenExistingInPostGate).toContain(`#${oldMidSession.id}`)
      // Verify same-session superseded memory was automatically superseded rather than left active+conflict!
      const updatedOld = engine.getMemory(oldMidSession.id)
      expect(updatedOld?.status).toBe('superseded')
      expect(updatedOld?.supersededById).toBeGreaterThan(oldMidSession.id)
      // Verify telemetry log stayed isolated inside tempDir/logs/decision-events.jsonl
      expect(existsSync(join(tempDir, 'logs', 'decision-events.jsonl'))).toBe(true)
    } finally {
      engine.dispose()
    }
  })

  it('isolates :memory: decision logs, logs Decision 2 circuit-open skips, and refreshes renamed git repo metadata', async () => {
    expect(resolveDecisionEventLogPathForDb(':memory:')).toBeNull()
    expect(resolveDecisionEventLogPathForDb('/tmp/p1/memory.db')).toBe('/tmp/p1/logs/decision-events.jsonl')

    // 1. Verify Decision 2 circuit-open skip logs a structured telemetry event instead of failing silently
    const logDir = makeTempDir('mm-circuit-log-')
    const dbPath = join(logDir, 'memory.db')
    const engine = new MemoryEngine(
      {
        dbPath,
        autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
        decision: {
          mode: 'active',
          endpoint: 'https://dec.example.com',
          model: 'gemini-decision-2',
          apiKey: 'dec-key',
          autoSearchGate: true,
        },
      },
      { defaultHarness: 'agy' },
    )
    try {
      const proj = engine.upsertProject('git:cb-log', 'cb-repo', '/cb')
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Cobalt telemetry sink runs on loopback port 19888.',
        importance: 80,
      })
      const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 })
      breaker.recordFailure('decision')
      await runAutoSearchRecall(engine, {
        sessionId: 'sess-cb-visible',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: 'Which port does Cobalt telemetry sink run on?',
        circuitBreaker: breaker,
        commitState: false,
      })
      const logFile = join(logDir, 'logs', 'decision-events.jsonl')
      expect(existsSync(logFile)).toBe(true)
      const content = readFileSync(logFile, 'utf8')
      expect(content).toContain('Decision 2 circuit breaker open')
    } finally {
      engine.dispose()
    }

    // 2. Verify renamed git repository refreshes projects.display_name and canonical_root on read/search
    const renameRoot = makeTempDir('mm-rename-')
    const oldRepoDir = join(renameRoot, 'foliex')
    const newRepoDir = join(renameRoot, 'usagedesk')
    mkdirSync(oldRepoDir, { recursive: true })
    execFileSync('git', ['init'], { cwd: oldRepoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: oldRepoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: oldRepoDir, stdio: 'ignore' })
    writeFileSync(join(oldRepoDir, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: oldRepoDir, stdio: 'ignore' })
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: oldRepoDir, stdio: 'ignore' })

    const renameEngine = new MemoryEngine({ dbPath: ':memory:' }, { defaultHarness: 'agy' })
    try {
      const registered = await renameEngine.resolveAndRegisterProject(oldRepoDir)
      expect(registered.displayName).toBe('foliex')

      // Rename repo directory on disk
      renameSync(oldRepoDir, newRepoDir)
      renameEngine.projectResolver.clearCache()

      // Calling ctx_search with the new cwd should automatically refresh display_name & canonical_root
      const searchRes = await executeCtxSearch(renameEngine, { cwd: newRepoDir, query: 'nonexistent' })
      expect(searchRes.ok).toBe(true)
      const updatedProj = renameEngine.getProject(registered.projectId)
      expect(updatedProj?.displayName).toBe('usagedesk')
      expect(updatedProj?.canonicalRoot).toContain('usagedesk')
    } finally {
      renameEngine.dispose()
    }

    // Ensure appendDecisionEventLog(':memory:') is a safe no-op
    appendDecisionEventLog({ stage: 'auto-search', ok: true }, { dbPath: ':memory:' })
  })

  it('reserves Decision 2 candidate seats for pure-semantic cross-lingual hits behind lexical distractors', async () => {
    let seenDecisionInput = ''
    let semanticTargetId = -1
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('embed.example.com')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { input?: string | string[] }
        const inputs = Array.isArray(reqBody.input) ? reqBody.input : [String(reqBody.input ?? '')]
        const data = inputs.map((text, index) => {
          if (text.includes('workflow_dispatch')) {
            // Pure-semantic match: high cosine (0.78) with query [1,0,0,0], zero lexical overlap
            return { index, embedding: [0.78, 0.6258, 0, 0] }
          }
          if (text.includes('generic layout')) {
            // Lexical distractors: moderate cosine (0.60) + high BM25 -> rank ahead of pure-semantic hit
            return { index, embedding: [0.6, 0.8, 0, 0] }
          }
          // Query embedding
          return { index, embedding: [1, 0, 0, 0] }
        })
        return new Response(
          JSON.stringify({ data }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        input?: string
        questions?: Record<string, unknown>
      }
      seenDecisionInput = body.input ?? ''
      const answers: Record<string, unknown> = {}
      for (const qKey of Object.keys(body.questions ?? {})) {
        const isTarget = seenDecisionInput.includes(`[${qKey}] (memory #${semanticTargetId},`)
        answers[qKey] = isTarget
          ? { type: 'choice', choice: 'inject', confidence: 0.94, probabilities: { inject: 0.94, borderline: 0.04, unrelated: 0.02 } }
          : { type: 'choice', choice: 'unrelated', confidence: 0.95, probabilities: { inject: 0.02, borderline: 0.03, unrelated: 0.95 } }
      }
      return new Response(
        JSON.stringify({ answers, usage: { input_tokens: 120 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const engine = new MemoryEngine(
      {
        dbPath: ':memory:',
        autoSearch: { enabled: true, scoreThreshold: 0.45, maxHints: 3, minPromptChars: 6 },
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://embed.example.com/v1/embeddings',
          model: 'test-embed',
          apiKey: 'embed-key',
          dimensions: 4,
          timeoutMs: 2_000,
        },
        decision: {
          mode: 'active',
          endpoint: 'https://dec.example.com',
          model: 'gemini-decision-2',
          apiKey: 'dec-key',
          autoSearchGate: true,
        },
      },
      { fetchImpl, defaultHarness: 'agy' },
    )
    try {
      const proj = engine.upsertProject('git:xling', 'xling-repo', '/xling')
      for (let i = 1; i <= 7; i += 1) {
        engine.writeMemory({
          projectId: proj.projectId,
          category: 'CONTEXT',
          content: `alpha beta gamma delta lexical distractor note number ${i} about generic layout`,
          importance: 95,
        })
      }
      const semanticTarget = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONSTRAINTS',
        content: 'Remote workflow trigger uses workflow_dispatch after tagging to bypass skip-ci guard.',
        importance: 40,
      })
      semanticTargetId = semanticTarget.memory.id
      await engine.flushPendingEmbeddings()

      const res = await runAutoSearchRecall(engine, {
        sessionId: 'sess-xling-1',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        rawPrompt: 'alpha beta gamma delta lexical distractor note',
        commitState: false,
      })

      expect(seenDecisionInput).toContain(`(memory #${semanticTarget.memory.id},`)
      expect(res?.decisionApplied).toBe(true)
      expect(res?.hint.qualifiedHits.some(h => h.id === semanticTarget.memory.id)).toBe(true)
    } finally {
      engine.dispose()
    }
  })
})
