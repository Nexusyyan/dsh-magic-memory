import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  MemoryEngine,
  REDACTED_SECRET_PLACEHOLDER,
  containsSecretPattern,
  executeCtxMemory,
  executeCtxSearch,
  handleAgyHookEvent,
  redactSecrets,
  runAutoSearchRecall,
  type FetchLike,
} from '../src/index.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-boundary-'): string {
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
    text: async () => raw,
  }
}

// Assemble synthetic test fixtures dynamically so repository secret scanners never flag test code
const FAKE_OPENAI_KEY = ['sk', '-proj-secret1234567890abcdef'].join('')
const FAKE_GITHUB_PAT = ['ghp', '_1234567890abcdefghij1234567890'].join('')
const FAKE_AWS_KEY = ['AKIA', 'IOSFODNN7EXAMPLE'].join('')
const FAKE_GOOGLE_KEY = ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWxYz012345'].join('')
const FAKE_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ1c2VyXzQyIiwicm9sZSI6ImFkbWluIn0',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.')
const FAKE_BEARER_TOKEN = ['tok', '_live_9876543210abcdef'].join('')
const FAKE_PEM_BLOCK = [
  ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
  'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg',
  'x9R1V2k3L4m5N6o7P8q9R0s1T2u3V4w5X6y7Z8a9B0c1D2e3F4g',
  ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
].join('\n')
const FAKE_TRUNCATED_PEM = [
  ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' '),
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMw',
].join('\n')
const FAKE_PG_URL = ['postgres', '://dbadmin:Sup3rS3cr3t!@db.internal:5432/prod'].join('')
const FAKE_REDIS_URL = ['redis', '://:redisPass987654@cache.internal:6379/0'].join('')
const FAKE_PASSWORD_VAL = ['MyStr0ng', 'Passw0rd2026!'].join('')

afterEach(() => {
  while (engines.length > 0) engines.pop()!.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Unified secret redaction (redactSecrets + containsSecretPattern)', () => {
  it('redacts API keys, Bearer tokens, JWTs, PEM private keys, credential URLs, and key-value secrets while preserving non-sensitive text', () => {
    const samples: Array<{ readonly label: string; readonly input: string; readonly secret: string; readonly keep: string }> = [
      {
        label: 'OpenAI key',
        input: `Use ${FAKE_OPENAI_KEY} to call the completions API`,
        secret: FAKE_OPENAI_KEY,
        keep: 'to call the completions API',
      },
      {
        label: 'GitHub PAT',
        input: `Export token ${FAKE_GITHUB_PAT} for release script`,
        secret: FAKE_GITHUB_PAT,
        keep: 'for release script',
      },
      {
        label: 'AWS access key',
        input: `S3 credentials include ${FAKE_AWS_KEY} in staging`,
        secret: FAKE_AWS_KEY,
        keep: 'in staging',
      },
      {
        label: 'Google API key',
        input: `Gemini key=${FAKE_GOOGLE_KEY} for embedding calls`,
        secret: FAKE_GOOGLE_KEY,
        keep: 'for embedding calls',
      },
      {
        label: 'JWT token',
        input: `Decoded session token ${FAKE_JWT} failed audience check`,
        secret: FAKE_JWT,
        keep: 'failed audience check',
      },
      {
        label: 'Authorization Bearer header',
        input: `curl -H "Authorization: Bearer ${FAKE_BEARER_TOKEN}" https://api.example.com/v1/items`,
        secret: FAKE_BEARER_TOKEN,
        keep: 'https://api.example.com/v1/items',
      },
      {
        label: 'Standalone Bearer token',
        input: `Header sent Bearer ${FAKE_BEARER_TOKEN} on retry`,
        secret: FAKE_BEARER_TOKEN,
        keep: 'on retry',
      },
      {
        label: 'Full PEM private key block',
        input: `SSH key:\n${FAKE_PEM_BLOCK}\nEnd of config`,
        secret: 'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn',
        keep: 'End of config',
      },
      {
        label: 'Truncated PEM private key',
        input: `Partial key:\n${FAKE_TRUNCATED_PEM}\nNotice: rotate soon`,
        secret: 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU',
        keep: 'Notice: rotate soon',
      },
      {
        label: 'PostgreSQL URL with password',
        input: `Connect via ${FAKE_PG_URL} during migration`,
        secret: 'Sup3rS3cr3t!',
        keep: 'postgres://[REDACTED]@db.internal:5432/prod',
      },
      {
        label: 'Redis URL with password-only userinfo',
        input: `Cache endpoint ${FAKE_REDIS_URL} timed out`,
        secret: 'redisPass987654',
        keep: 'redis://[REDACTED]@cache.internal:6379/0',
      },
      {
        label: 'JSON password assignment',
        input: `{"host":"db.local","password":"${FAKE_PASSWORD_VAL}","port":5432}`,
        secret: FAKE_PASSWORD_VAL,
        keep: '"host":"db.local"',
      },
    ]

    for (const sample of samples) {
      expect(containsSecretPattern(sample.input), `${sample.label} should be detected`).toBe(true)
      const redacted = redactSecrets(sample.input)
      expect(redacted, `${sample.label} should contain placeholder`).toContain(REDACTED_SECRET_PLACEHOLDER)
      expect(redacted, `${sample.label} must strip raw secret`).not.toContain(sample.secret)
      expect(redacted, `${sample.label} must preserve surrounding text`).toContain(sample.keep)
      expect(containsSecretPattern(redacted), `${sample.label} redacted output must be clean`).toBe(false)
      expect(redactSecrets(redacted), `${sample.label} redaction must be idempotent`).toBe(redacted)
    }

    // Non-sensitive prose, normal URLs, and identifiers remain completely lossless
    const cleanInputs = [
      'Streamable HTTP MCP server runs at /mcp with Bearer token authentication.',
      'Always enforce Bearer auth on daemon endpoints without leaking tokens.',
      'Ollama endpoint runs at http://localhost:11434/v1 with no credentials.',
      'Use pnpm test --run to execute Vitest for task-1234567890abcdefghij.',
      'Redis sentinel cluster endpoint is redis-sentinel.internal:26379.',
    ]
    for (const clean of cleanInputs) {
      expect(containsSecretPattern(clean), `clean input false positive: ${clean}`).toBe(false)
      expect(redactSecrets(clean)).toBe(clean)
    }
  })

  it('redacts turn_queue inputs before hashing and persistence', () => {
    const engine = makeEngine()

    const first = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'proj-sec',
      sessionId: 'sess-sec-1',
      userPrompt: `Fix auth using ${FAKE_OPENAI_KEY} and ${FAKE_PG_URL}`,
      assistantResponse: `Checked header Authorization: Bearer ${FAKE_BEARER_TOKEN} and token ${FAKE_JWT}`,
      toolSummary: `Read key block:\n${FAKE_PEM_BLOCK}`,
    })
    expect(first.action).toBe('enqueued')
    expect(first.item.userPrompt).toContain('[REDACTED]')
    expect(first.item.userPrompt).not.toContain(FAKE_OPENAI_KEY)
    expect(first.item.userPrompt).not.toContain('Sup3rS3cr3t!')
    expect(first.item.assistantResponse).not.toContain(FAKE_BEARER_TOKEN)
    expect(first.item.assistantResponse).not.toContain(FAKE_JWT)
    expect(first.item.toolSummary).not.toContain('MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn')
    expect(containsSecretPattern(first.item.userPrompt)).toBe(false)
    expect(containsSecretPattern(first.item.assistantResponse)).toBe(false)
    expect(containsSecretPattern(first.item.toolSummary)).toBe(false)

    // Identical prompt structure with a different secret redacts to the same hash and deduplicates
    const otherKey = ['sk', '-proj-other9999999999999999'].join('')
    const otherPg = ['postgres', '://other:DiffPass9999@db.internal:5432/prod'].join('')
    const otherBearer = ['tok', '_live_0000000000fedcba'].join('')
    const second = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'proj-sec',
      sessionId: 'sess-sec-1',
      userPrompt: `Fix auth using ${otherKey} and ${otherPg}`,
      assistantResponse: `Checked header Authorization: Bearer ${otherBearer} and token ${FAKE_JWT}`,
      toolSummary: `Read key block:\n${FAKE_PEM_BLOCK}`,
    })
    expect(second.action).toBe('deduplicated')
    expect(second.item.id).toBe(first.item.id)
  })

  it('redacts session_highlights before DB insertion and FTS indexing', async () => {
    const engine = makeEngine()
    engine.upsertProject('proj-hl', 'HighlightRepo', '/tmp/hl-repo')

    engine.recordSessionHighlight(
      'sess-hl-1',
      'proj-hl',
      1,
      'user',
      `Debugging webhook signature with ${FAKE_GITHUB_PAT} and ${FAKE_PG_URL}`,
      'agy',
    )

    const rawRow = engine.storage.db
      .prepare('SELECT content, search_tokens FROM session_highlights WHERE session_id = ?')
      .get('sess-hl-1') as { content: string; search_tokens: string } | undefined
    expect(rawRow).toBeDefined()
    expect(rawRow!.content).toContain('[REDACTED]')
    expect(rawRow!.content).not.toContain(FAKE_GITHUB_PAT)
    expect(rawRow!.content).not.toContain('Sup3rS3cr3t!')
    expect(rawRow!.search_tokens).not.toContain(FAKE_GITHUB_PAT.toLowerCase())
    expect(rawRow!.search_tokens).not.toContain('sup3rs3cr3t')

    const ftsRow = engine.storage.db
      .prepare('SELECT search_tokens FROM session_highlights_fts WHERE project_id = ?')
      .get('proj-hl') as { search_tokens: string } | undefined
    expect(ftsRow).toBeDefined()
    expect(ftsRow!.search_tokens).not.toContain(FAKE_GITHUB_PAT.toLowerCase())
    expect(ftsRow!.search_tokens).toContain('webhook')
  })

  it('redacts outbound Auto-Search queries and omits plaintext prompt previews from decision-events.jsonl', async () => {
    const dir = makeTempDir('mm-autosearch-redact-')
    const logPath = join(dir, 'decision-events.jsonl')
    const capturedBodies: string[] = []
    let failDecision = false

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const bodyStr = String(init?.body ?? '')
      capturedBodies.push(bodyStr)
      if (url.includes(':embedContent')) {
        return jsonResponse({ embedding: { values: [0.5, 0.5, 0.5, 0.5] } })
      }
      if (failDecision) {
        return jsonResponse(`Upstream rejected token ${FAKE_OPENAI_KEY}`, 502, 'Bad Gateway')
      }
      const parsed = JSON.parse(bodyStr) as { questions: Record<string, unknown> }
      const answers: Record<string, unknown> = {}
      for (const key of Object.keys(parsed.questions)) {
        answers[key] = {
          type: 'choice',
          choice: 'inject',
          confidence: 0.92,
          probabilities: { inject: 0.92, borderline: 0.05, unrelated: 0.03 },
        }
      }
      return jsonResponse({ answers, usage: { totalInputTokens: 120 } })
    }

    const engine = makeEngine(join(dir, 'memory.db'), mockFetch)
    await engine.updateSettings({
      autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
      embedding: {
        provider: 'gemini',
        endpoint: 'https://gemini-proxy.example.test',
        model: 'gemini-embedding-2',
        apiKey: 'emb-test-key',
      },
      decision: {
        mode: 'active',
        endpoint: 'https://gemini-proxy.example.test',
        model: 'gemini-decision-2',
        apiKey: 'dec-test-key',
        autoSearchGate: true,
        autoSearchThreshold: 0.5,
      },
    })

    const proj = engine.upsertProject('proj-as', 'AutoSearchRepo', dir)
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'ARCHITECTURE',
      content: 'Billing webhook dispatcher validates HMAC headers before queuing retries.',
      importance: 88,
    })
    for (const filler of [
      'Desktop tray icon uses monochrome SVG template.',
      'Release pipeline signs DMG archives with notarization.',
      'Snapshot backups run VACUUM INTO with integrity checks.',
      'Sidebar filter collapses empty categories automatically.',
    ]) {
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: filler,
        importance: 50,
      })
    }

    const sensitivePrompt = `Why did billing webhook dispatcher fail with ${FAKE_OPENAI_KEY} and ${FAKE_PG_URL}?`

    const okRecall = await runAutoSearchRecall(engine, {
      sessionId: 'sess-as-1',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      rawPrompt: sensitivePrompt,
      decisionLogPath: logPath,
      commitState: false,
    })
    expect(okRecall).not.toBeNull()

    // Also exercise the fail-open logging branch
    failDecision = true
    await runAutoSearchRecall(engine, {
      sessionId: 'sess-as-2',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      rawPrompt: sensitivePrompt,
      decisionLogPath: logPath,
      commitState: false,
    })

    // Outbound embedding + decision payloads must never receive raw secrets
    expect(capturedBodies.length).toBeGreaterThanOrEqual(2)
    for (const payload of capturedBodies) {
      expect(payload).not.toContain(FAKE_OPENAI_KEY)
      expect(payload).not.toContain('Sup3rS3cr3t!')
    }
    expect(capturedBodies.some(p => p.includes('[REDACTED]'))).toBe(true)

    // Telemetry JSONL must never persist plaintext prompt previews or raw secrets
    const rawLog = readFileSync(logPath, 'utf8')
    expect(rawLog).not.toContain(FAKE_OPENAI_KEY)
    expect(rawLog).not.toContain('Sup3rS3cr3t!')
    expect(rawLog).not.toContain('billing webhook dispatcher')
    const events = rawLog.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(events).toHaveLength(2)
    for (const ev of events) {
      expect(ev).not.toHaveProperty('queryPreview')
      expect(ev).not.toHaveProperty('promptPreview')
      expect(typeof ev['queryLength']).toBe('number')
      expect(Number(ev['queryLength'])).toBeGreaterThan(0)
    }
  })

  it('redacts secrets end-to-end across AGY Stop hook into turn_queue and session_highlights', async () => {
    const dir = makeTempDir('mm-agy-stop-redact-')
    const repoDir = join(dir, 'repo')
    const logsDir = join(dir, 'logs')
    const dbPath = join(dir, 'memory.db')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')

    const { mkdirSync } = await import('node:fs')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(logsDir, { recursive: true })

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>Please debug login with ${FAKE_JWT} and ${FAKE_OPENAI_KEY}</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        content: `Checked DB ${FAKE_PG_URL} connection pool metrics.`,
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: `Rotated Authorization: Bearer ${FAKE_BEARER_TOKEN} and restarted worker.`,
      }),
    ]
    writeFileSync(transcriptPath, '', 'utf8')
    writeFileSync(transcriptFullPath, `${lines.join('\n')}\n`, 'utf8')

    const engine = makeEngine(dbPath)
    await handleAgyHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-redact-stop',
        cwd: repoDir,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      { engine },
    )

    const queued = engine.turnQueue.getRecentTurns(5)
    expect(queued).toHaveLength(1)
    expect(queued[0]!.userPrompt).not.toContain(FAKE_JWT)
    expect(queued[0]!.userPrompt).not.toContain(FAKE_OPENAI_KEY)
    expect(queued[0]!.toolSummary).not.toContain('Sup3rS3cr3t!')
    expect(queued[0]!.assistantResponse).not.toContain(FAKE_BEARER_TOKEN)
    expect(queued[0]!.userPrompt).toContain('[REDACTED]')

    const highlights = engine.storage.db
      .prepare('SELECT content FROM session_highlights WHERE session_id = ?')
      .all('conv-redact-stop') as Array<{ content: string }>
    expect(highlights.length).toBeGreaterThanOrEqual(2)
    for (const hl of highlights) {
      expect(hl.content).not.toContain(FAKE_JWT)
      expect(hl.content).not.toContain(FAKE_OPENAI_KEY)
      expect(hl.content).not.toContain(FAKE_BEARER_TOKEN)
      expect(containsSecretPattern(hl.content)).toBe(false)
    }
  })
})

describe('Project ownership & cross-project mutation boundaries', () => {
  it('refuses unknown project_id on write without creating canonical_root="" ghost projects', async () => {
    const dir = makeTempDir('mm-ghost-guard-')
    const engine = makeEngine(join(dir, 'memory.db'))
    const realProj = await engine.resolveAndRegisterProject(dir)

    const ghostWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        project_id: 'unknown-ghost-name',
        category: 'PROJECT_RULES',
        content: 'Should not create an empty canonical_root ghost project.',
      },
      { defaultCwd: dir },
    )
    expect(ghostWrite.ok).toBe(false)
    expect(ghostWrite.text).toMatch(/Unknown project_id/i)
    expect(engine.getProject('unknown-ghost-name')).toBeNull()

    const nonexistentPathWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        project_id: join(dir, 'does-not-exist-on-disk'),
        category: 'PROJECT_RULES',
        content: 'Nonexistent path should not create a ghost project either.',
      },
      { defaultCwd: dir },
    )
    expect(nonexistentPathWrite.ok).toBe(false)
    expect(engine.listProjects().map(p => p.projectId)).toEqual([realProj.projectId])

    // Wildcard '*' cannot be used as a project write target
    const wildcardWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        project_id: ALL_PROJECTS_SCOPE,
        category: 'PROJECT_RULES',
        content: 'Wildcard write must be rejected.',
      },
      { defaultCwd: dir },
    )
    expect(wildcardWrite.ok).toBe(false)
    expect(wildcardWrite.text).toMatch(/wildcard/i)

    // Read-only ctx_search on an unknown project_id still succeeds without polluting projects table
    const readUnknown = await executeCtxSearch(
      engine,
      { query: 'anything', project_id: 'unknown-ghost-name' },
      { defaultCwd: dir },
    )
    expect(readUnknown.ok).toBe(true)
    expect(engine.getProject('unknown-ghost-name')).toBeNull()

    // Registered displayName and exact project_id writes still succeed cleanly
    const byDisplayName = await executeCtxMemory(
      engine,
      {
        action: 'write',
        project_id: realProj.displayName.toUpperCase(),
        category: 'PROJECT_RULES',
        content: 'Display name lookup resolves to existing registered project cleanly.',
      },
      { sourceHarness: 'mcp' },
    )
    expect(byDisplayName.ok).toBe(true)
    expect(byDisplayName.data['projectId']).toBe(realProj.projectId)
  })

  it('rejects contextless bare HTTP MCP project writes instead of falling back to listProjects()[0], while allowing global writes', async () => {
    const dirA = makeTempDir('mm-bare-mcp-a-')
    const engine = makeEngine(join(dirA, 'memory.db'))
    const projA = await engine.resolveAndRegisterProject(dirA)

    // Bare HTTP MCP client: no cwd, no project_id, no session_id, no defaultCwd, no fallbackHarnessSession
    const bareWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        category: 'PROJECT_RULES',
        content: 'Bare HTTP MCP write must never silently land in listProjects()[0].',
      },
      { sourceHarness: 'mcp' },
    )
    expect(bareWrite.ok).toBe(false)
    expect(bareWrite.text).toMatch(/Project context is required/i)
    expect(engine.listMemories({ projectId: projA.projectId })).toHaveLength(0)

    // Unregistered session_id without defaultCwd must also refuse fallback to listProjects()[0]
    const unknownSessionWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        session_id: 'never-seen-session',
        category: 'PROJECT_RULES',
        content: 'Unregistered session_id must not fall back to latest project.',
      },
      { sourceHarness: 'mcp' },
    )
    expect(unknownSessionWrite.ok).toBe(false)
    expect(engine.listMemories({ projectId: projA.projectId })).toHaveLength(0)

    // Explicit global write (scope='global' or USER_PROFILE) still succeeds without cwd/defaultCwd
    const globalWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        scope: 'global',
        content: 'User prefers concise PR summaries without filler.',
      },
      { sourceHarness: 'mcp' },
    )
    expect(globalWrite.ok).toBe(true)
    expect(globalWrite.data['projectId']).toBe(GLOBAL_PROJECT_ID)

    // Registered session_id or explicit cwd succeeds cleanly
    engine.ensureSessionState('known-mcp-session', projA.projectId, false, 'mcp')
    const sessionWrite = await executeCtxMemory(
      engine,
      {
        action: 'write',
        session_id: 'known-mcp-session',
        category: 'ARCHITECTURE',
        content: 'Session-bound write resolves to its registered project.',
      },
      { sourceHarness: 'mcp' },
    )
    expect(sessionWrite.ok).toBe(true)
    expect(sessionWrite.data['projectId']).toBe(projA.projectId)
  })

  it('blocks cross-project update/archive/restore/merge by default and allows them with cross_project=true while keeping same-project and global ops intact', async () => {
    const dirA = makeTempDir('mm-xproj-a-')
    const dirB = makeTempDir('mm-xproj-b-')
    const engine = makeEngine(join(dirA, 'memory.db'))

    const projA = await engine.resolveAndRegisterProject(dirA)
    const projB = await engine.resolveAndRegisterProject(dirB)

    const memA1 = engine.writeMemory({
      projectId: projA.projectId,
      category: 'CONSTRAINTS',
      content: 'Project A constraint one for cross-project boundary test.',
      importance: 80,
    }).memory
    const memA2 = engine.writeMemory({
      projectId: projA.projectId,
      category: 'CONSTRAINTS',
      content: 'Project A constraint two for cross-project merge test.',
      importance: 75,
    }).memory
    const memB1 = engine.writeMemory({
      projectId: projB.projectId,
      category: 'CONSTRAINTS',
      content: 'Project B constraint one for same-project mutation test.',
      importance: 80,
    }).memory
    const globalMem = engine.writeMemory({
      projectId: GLOBAL_PROJECT_ID,
      scope: 'global',
      category: 'USER_PROFILE',
      content: 'User prefers dark theme in terminal tools.',
      importance: 82,
    }).memory

    const optsB = { defaultCwd: dirB, sourceHarness: 'mcp' as const }

    // 1. Cross-project update refused by default
    const blockedUpdate = await executeCtxMemory(
      engine,
      { action: 'update', id: memA1.id, content: 'Silent cross-project overwrite.' },
      optsB,
    )
    expect(blockedUpdate.ok).toBe(false)
    expect(blockedUpdate.text).toMatch(/Cross-project mutation refused/i)
    expect(blockedUpdate.text).toContain(projA.projectId)
    expect(blockedUpdate.text).toContain('cross_project')
    expect(engine.getMemory(memA1.id)?.content).toBe(memA1.content)

    // 2. Cross-project batch archive fails closed atomically (memB1 must NOT be archived either)
    const blockedBatchArchive = await executeCtxMemory(
      engine,
      { action: 'archive', ids: [memB1.id, memA1.id], reason: 'mixed batch' },
      optsB,
    )
    expect(blockedBatchArchive.ok).toBe(false)
    expect(blockedBatchArchive.text).toMatch(/Cross-project mutation refused/i)
    expect(engine.getMemory(memB1.id)?.status).toBe('active')
    expect(engine.getMemory(memA1.id)?.status).toBe('active')

    // 3. Cross-project merge refused by default
    const blockedMerge = await executeCtxMemory(
      engine,
      {
        action: 'merge',
        id: memA1.id,
        source_ids: [memA2.id],
        content: 'Merged project A constraints without cross_project flag.',
      },
      optsB,
    )
    expect(blockedMerge.ok).toBe(false)
    expect(blockedMerge.text).toMatch(/Cross-project mutation refused/i)
    expect(engine.getMemory(memA2.id)?.status).toBe('active')

    // 4. Same-project update & global USER_PROFILE update succeed without cross_project
    const sameProjUpdate = await executeCtxMemory(
      engine,
      { action: 'update', id: memB1.id, importance: 90 },
      optsB,
    )
    expect(sameProjUpdate.ok).toBe(true)
    expect(engine.getMemory(memB1.id)?.importance).toBe(90)

    const globalUpdate = await executeCtxMemory(
      engine,
      { action: 'update', id: globalMem.id, scope: 'global', importance: 88 },
      optsB,
    )
    expect(globalUpdate.ok).toBe(true)
    expect(engine.getMemory(globalMem.id)?.importance).toBe(88)

    // 5. Explicit cross_project: true unlocks update, merge, archive, and restore cleanly
    const allowedUpdate = await executeCtxMemory(
      engine,
      {
        action: 'update',
        id: memA1.id,
        content: 'Explicitly authorized cross-project update for project A.',
        cross_project: true,
      },
      optsB,
    )
    expect(allowedUpdate.ok).toBe(true)
    expect(engine.getMemory(memA1.id)?.content).toBe('Explicitly authorized cross-project update for project A.')

    const allowedMerge = await executeCtxMemory(
      engine,
      {
        action: 'merge',
        id: memA1.id,
        source_ids: [memA2.id],
        content: 'Merged project A constraints with explicit cross_project authorization.',
        cross_project: true,
      },
      optsB,
    )
    expect(allowedMerge.ok).toBe(true)
    expect(engine.getMemory(memA2.id)?.status).toBe('superseded')

    const allowedArchive = await executeCtxMemory(
      engine,
      { action: 'archive', ids: [memB1.id, memA1.id], reason: 'authorized cleanup', cross_project: true },
      optsB,
    )
    expect(allowedArchive.ok).toBe(true)
    expect(engine.getMemory(memA1.id)?.status).toBe('archived')
    expect(engine.getMemory(memB1.id)?.status).toBe('archived')

    // Cross-project restore refused without flag, allowed with cross_project: true
    const blockedRestore = await executeCtxMemory(
      engine,
      { action: 'restore', id: memA1.id },
      optsB,
    )
    expect(blockedRestore.ok).toBe(false)
    expect(blockedRestore.text).toMatch(/Cross-project mutation refused/i)

    const allowedRestore = await executeCtxMemory(
      engine,
      { action: 'restore', id: memA1.id, cross_project: true },
      optsB,
    )
    expect(allowedRestore.ok).toBe(true)
    expect(engine.getMemory(memA1.id)?.status).toBe('active')

    // Even with cross_project: true, merging memories from two different projects remains refused
    const memB2 = engine.writeMemory({
      projectId: projB.projectId,
      category: 'CONSTRAINTS',
      content: 'Another project B constraint.',
      importance: 70,
    }).memory
    const crossOriginMerge = await executeCtxMemory(
      engine,
      {
        action: 'merge',
        id: memA1.id,
        source_ids: [memB2.id],
        content: 'Attempting to mix project A and project B memories.',
        cross_project: true,
      },
      optsB,
    )
    expect(crossOriginMerge.ok).toBe(false)
    expect(crossOriginMerge.text).toMatch(/owned by another project/i)
  })

  it('reuses a registered git project by canonicalRoot when git probe fails (e.g. macOS TCC-isolated daemon)', async () => {
    const dir = makeTempDir('mm-tcc-canonical-root-')
    const fakeRepoDir = join(dir, 'desktop-repo')
    const nestedSubdir = join(fakeRepoDir, 'packages', 'core')
    mkdirSync(nestedSubdir, { recursive: true })
    // Deliberately create no `.git` marker so ProjectIdentityResolver degrades to `dir:*`,
    // simulating a headless launchd daemon blocked by macOS TCC from reading `.git`.
    const engine = makeEngine(join(dir, 'memory.db'))
    engine.upsertProject('git:783e3c87ee47e0b1', 'magic-memory', fakeRepoDir)
    const mem = engine.writeMemory({
      projectId: 'git:783e3c87ee47e0b1',
      category: 'ARCHITECTURE',
      content: 'Initial architecture note on schema v4.',
      importance: 85,
    }).memory

    // 1. Exact canonical root lookup reuses registered git:* identity
    const resolvedExact = await engine.resolveAndRegisterProject(fakeRepoDir)
    expect(resolvedExact.projectId).toBe('git:783e3c87ee47e0b1')
    expect(resolvedExact.isGitRepo).toBe(true)

    // 2. Subdirectory under registered canonical root also reuses registered git:* identity
    const resolvedNested = await engine.resolveAndRegisterProject(nestedSubdir)
    expect(resolvedNested.projectId).toBe('git:783e3c87ee47e0b1')

    // 3. Updating memory via cwd succeeds without false cross-project refusal or creating a duplicate dir:* project
    const updated = await executeCtxMemory(
      engine,
      {
        action: 'update',
        id: mem.id,
        cwd: fakeRepoDir,
        content: 'Upgraded architecture note on schema v6.',
        reason: 'TCC canonical_root resolution test',
      },
      { sourceHarness: 'agy' },
    )
    expect(updated.ok).toBe(true)
    expect(engine.getMemory(mem.id)?.content).toBe('Upgraded architecture note on schema v6.')
    expect(engine.listProjects().map(p => p.projectId)).toEqual(['git:783e3c87ee47e0b1'])
  })
})
