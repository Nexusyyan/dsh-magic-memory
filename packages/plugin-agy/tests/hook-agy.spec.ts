import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:http'
import { createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { GLOBAL_PROJECT_ID, MemoryEngine } from '@magic-memory/core'
import { DaemonServer } from '@magic-memory/daemon'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const hookBundlePath = resolve(pkgRoot, 'dist/hook-agy.mjs')
const nativeHookBinPath = resolve(pkgRoot, 'dist/hook-agy-fast')

const tempDirs: string[] = []

function makeTempDir(prefix = 'mm-agy-hook-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTempGitRepo(): string {
  const dir = makeTempDir('mm-agy-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function runHookSubprocess(
  payload: unknown,
  envOverrides: Record<string, string | undefined> = {},
  spawnCwd?: string,
): {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly json: Record<string, unknown>
  readonly elapsedMs: number
} {
  const stdinStr = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['AGY_INTERNAL_INVOCATION']
  delete env['MAGIC_MEMORY_INTERNAL']
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }

  const startedAt = performance.now()
  const res = spawnSync(process.execPath, [hookBundlePath], {
    input: stdinStr,
    encoding: 'utf8',
    env,
    ...(spawnCwd ? { cwd: spawnCwd } : {}),
    timeout: 10_000,
  })
  const elapsedMs = performance.now() - startedAt
  const stdout = (res.stdout ?? '').trim()
  const json = JSON.parse(stdout) as Record<string, unknown>
  return {
    status: res.status,
    stdout,
    stderr: res.stderr ?? '',
    json,
    elapsedMs,
  }
}

function runHookSubprocessAsync(
  payload: unknown,
  envOverrides: Record<string, string | undefined> = {},
): Promise<{
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly json: Record<string, unknown>
  readonly elapsedMs: number
}> {
  const stdinStr = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['AGY_INTERNAL_INVOCATION']
  delete env['MAGIC_MEMORY_INTERNAL']
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = performance.now()
    const child = spawn(process.execPath, [hookBundlePath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })
    child.on('error', rejectPromise)
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') rejectPromise(err)
    })
    child.on('close', code => {
      const elapsedMs = performance.now() - startedAt
      const trimmed = stdout.trim()
      resolvePromise({
        status: code,
        stdout: trimmed,
        stderr,
        json: JSON.parse(trimmed) as Record<string, unknown>,
        elapsedMs,
      })
    })
    child.stdin.end(stdinStr)
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('AGY native hook subprocess (dist/hook-agy.mjs)', () => {
  it('ships valid native AGY plugin manifests at required root locations', () => {
    const pluginJson = JSON.parse(readFileSync(resolve(pkgRoot, 'plugin.json'), 'utf8')) as {
      name: string
      displayName: string
      version: string
      logo: string
      suggestedPrompts: string[]
    }
    expect(pluginJson.name).toBe('magic-memory')
    expect(pluginJson.displayName).toBe('Magic Memory')
    expect(pluginJson.version).toBe('0.3.0')
    expect(pluginJson.logo).toBe('assets/logo.svg')
    expect(existsSync(resolve(pkgRoot, pluginJson.logo))).toBe(true)
    expect(pluginJson.suggestedPrompts).toHaveLength(3)

    // hooks.json MUST live at plugin root!
    const hooksJson = JSON.parse(readFileSync(resolve(pkgRoot, 'hooks.json'), 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    expect(hooksJson['magic-memory']?.['enabled']).toBe(true)
    const expectedHookCmd = '~/.magic-memory/runtime/hook-agy-fast || node ./dist/hook-agy.mjs'
    expect(hooksJson['magic-memory']?.['SessionStart']).toEqual([
      { type: 'command', command: expectedHookCmd, timeout: 10 },
    ])
    expect(hooksJson['magic-memory']?.['PreInvocation']).toEqual([
      { type: 'command', command: expectedHookCmd, timeout: 10 },
    ])
    expect(hooksJson['magic-memory']?.['Stop']).toEqual([
      { type: 'command', command: expectedHookCmd, timeout: 10 },
    ])

    const mcpConfig = JSON.parse(readFileSync(resolve(pkgRoot, 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>
    }
    expect(mcpConfig.mcpServers['magic-memory']).toEqual({
      command: 'node',
      args: ['${PLUGIN_ROOT}/dist/mcp-agy.mjs'],
      env: { MAGIC_MEMORY_PLUGIN_DATA: '${PLUGIN_DATA}' },
    })

    const agentsMd = readFileSync(resolve(pkgRoot, 'rules/AGENTS.md'), 'utf8')
    expect(agentsMd.startsWith('---')).toBe(false)
    expect(agentsMd).toContain('ctx_memory')
    expect(agentsMd).not.toContain('ctx_note')

    const skillMd = readFileSync(resolve(pkgRoot, 'skills/memory-ops/SKILL.md'), 'utf8')
    expect(skillMd.startsWith('---')).toBe(true)
    expect(skillMd).toContain('name: memory-ops')
  })

  it('short-circuits immediately with {} when AGY_INTERNAL_INVOCATION=1 or MAGIC_MEMORY_INTERNAL=1', async () => {
    const repo = makeTempGitRepo()
    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await engine.resolveAndRegisterProject(repo)
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Always use pnpm workspace protocol for internal packages.',
      importance: 90,
      sourceHarness: 'agy',
    })
    engine.dispose()

    const r1 = runHookSubprocess(
      { hookEventName: 'SessionStart', conversationId: 'conv-guard-1', cwd: repo },
      { MAGIC_MEMORY_DB: dbPath, AGY_INTERNAL_INVOCATION: '1' },
    )
    expect(r1.status).toBe(0)
    expect(r1.json).toEqual({})

    const r2 = runHookSubprocess(
      { hookEventName: 'SessionStart', conversationId: 'conv-guard-2', cwd: repo },
      { MAGIC_MEMORY_DB: dbPath, MAGIC_MEMORY_INTERNAL: '1' },
    )
    expect(r2.status).toBe(0)
    expect(r2.json).toEqual({})

    const verify = new MemoryEngine({ dbPath })
    expect(verify.getSessionState('conv-guard-1')).toBeNull()
    expect(verify.getSessionState('conv-guard-2')).toBeNull()
    verify.dispose()
  })

  it('executes full SessionStart -> PreInvocation (Auto-Search / Defer / Re-Anchor) -> Stop loop via real subprocess', async () => {
    const repo = makeTempGitRepo()
    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const logsDir = makeTempDir('mm-agy-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')
    const sessionId = 'conv-e2e-lifecycle'

    // Seed DB with a baseline memory AND a non-baseline episode (so Auto-Search finds the episode!)
    // Also configure an unreachable remote embedding endpoint to prove PreInvocation fails open to offline FTS5.
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'dsh' })
    const proj = await seed.resolveAndRegisterProject(repo)
    expect(proj.projectId.startsWith('git:')).toBe(true)

    const mem = seed.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Never run git push --force on release branches.',
      importance: 95,
      pinned: true,
      sourceHarness: 'dsh',
    })
    await seed.updateSettings({
      embedding: {
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:1/unreachable-embeddings',
        model: 'text-embedding-3-small',
      },
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.3,
        maxHints: 3,
        minPromptChars: 8,
      },
    })
    seed.recordEpisode({
      sessionId: 'prior-session-99',
      projectId: proj.projectId,
      sourceHarness: 'dsh',
      startSeq: 1,
      endSeq: 8,
      title: 'ClickHouse partitioning key migration',
      summary:
        'Migrated ClickHouse event_logs table to monthly toYYYYMM(created_at) partitioning with ZSTD compression to cut storage by 60%.',
      keyDecisions: ['Use toYYYYMM(created_at) partition key with ZSTD codec'],
      importance: 88,
    })
    seed.dispose()

    // Seed an empty transcript_full.jsonl before SessionStart
    writeFileSync(transcriptFullPath, '', 'utf8')
    writeFileSync(transcriptPath, '', 'utf8')

    // 1. SessionStart -> injects <magic-memory-baseline> and records injectedMemoryIds + line count
    const userPrompt = 'How did we configure ClickHouse partitioning and ZSTD compression for event_logs?'
    const startRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: sessionId,
        workspacePaths: [repo],
        transcriptPath,
        lastUserInput: userPrompt,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(startRes.status).toBe(0)
    const startSteps = startRes.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(startSteps).toHaveLength(1)
    expect(startSteps[0]?.systemMessage.systemMessage).toContain('<magic-memory-baseline>')
    expect(startSteps[0]?.systemMessage.systemMessage).toContain('Never run git push --force')

    const afterStart = new MemoryEngine({ dbPath })
    const st1 = afterStart.getSessionState(sessionId)
    expect(st1?.sourceHarness).toBe('agy')
    expect(st1?.injectedMemoryIds).toContain(mem.memory.id)
    expect(st1?.lastTranscriptLine).toBe(0)
    afterStart.dispose()

    // 2. PreInvocation #1 with genuine new user prompt matching historical ClickHouse episode -> Auto-Search hint!
    const pre1 = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        lastUserInput: userPrompt,
        invocationNum: 1,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(pre1.status).toBe(0)
    const pre1Steps = pre1.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(pre1Steps).toHaveLength(1)
    expect(pre1Steps[0]?.systemMessage.systemMessage).toContain('<memory-recall-hint>')
    expect(pre1Steps[0]?.systemMessage.systemMessage).toContain('ClickHouse')

    // 3. PreInvocation #2 with IDENTICAL lastUserInput (tool-call loop!) -> 100% KV-cache Defer ({})
    const pre2 = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        lastUserInput: userPrompt,
        invocationNum: 2,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(pre2.status).toBe(0)
    expect(pre2.json).toEqual({})

    const afterDefer = new MemoryEngine({ dbPath })
    const st2 = afterDefer.getSessionState(sessionId)
    expect(st2?.deferSteps).toBe(1)
    expect(st2?.autoSearchHits).toBeGreaterThanOrEqual(1)
    expect(st2?.lastUserInputHash).toBeTruthy()
    afterDefer.dispose()

    // 4. Append Turn 1 + Browser Session Checkpoint to transcript_full.jsonl, then fire Stop
    const turn1Lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>${userPrompt}</USER_REQUEST><ADDITIONAL_METADATA>ts=1</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'Created At: 2026-11-24T02:00:00Z\nCompleted At: 2026-11-24T02:00:01Z\nFound 1 matching episode.',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'We partitioned event_logs monthly using toYYYYMM(created_at) with ZSTD compression.',
      }),
    ]
    writeFileSync(transcriptFullPath, `${turn1Lines.join('\n')}\n`, 'utf8')

    const stop1 = runHookSubprocess(
      {
        hookEventName: 'Stop',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        lastUserInput: userPrompt,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(stop1.status).toBe(0)
    expect(stop1.json).toEqual({})

    const afterStop1 = new MemoryEngine({ dbPath })
    const st3 = afterStop1.getSessionState(sessionId)
    expect(st3?.lastTranscriptLine).toBe(3)
    const queueItems = afterStop1.turnQueue.getRecentTurns(10, proj.projectId)
    expect(queueItems).toHaveLength(1)
    expect(queueItems[0]?.sourceHarness).toBe('agy')
    expect(queueItems[0]?.userPrompt).toBe(userPrompt)
    expect(queueItems[0]?.assistantResponse).toContain('toYYYYMM(created_at)')
    expect(queueItems[0]?.toolSummary).toBe('Found 1 matching episode.')
    const hlRows = afterStop1.storage.db
      .prepare('SELECT role, source_harness, content FROM session_highlights WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as Array<{ role: string; source_harness: string; content: string }>
    expect(hlRows).toHaveLength(2)
    expect(hlRows.every(r => r.source_harness === 'agy')).toBe(true)
    afterStop1.dispose()

    // 5. Append a Browser Session Checkpoint -> PreInvocation MUST ignore it (no re-anchor!)
    const browserLine = JSON.stringify({
      step_index: 3,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '# Browser Session Checkpoint\n\nViewing localhost:3000',
    })
    writeFileSync(transcriptFullPath, `${[...turn1Lines, browserLine].join('\n')}\n`, 'utf8')

    const preBrowser = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        lastUserInput: userPrompt, // unchanged
        invocationNum: 3,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(preBrowser.status).toBe(0)
    expect(preBrowser.json).toEqual({})

    // 6. Append a real Compaction CHECKPOINT -> PreInvocation MUST Re-Anchor Baseline!
    const compactionLine = JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      input_tokens: 3120,
      content: '# Resuming from a compaction\n\nSummary of prior steps...',
    })
    writeFileSync(transcriptFullPath, `${[...turn1Lines, browserLine, compactionLine].join('\n')}\n`, 'utf8')

    const preCompact = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        lastUserInput: userPrompt,
        invocationNum: 4,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(preCompact.status).toBe(0)
    const compactSteps = preCompact.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(compactSteps).toHaveLength(1)
    expect(compactSteps[0]?.systemMessage.systemMessage).toContain('<magic-memory-baseline>')

    // Subsequent PreInvocation without new compaction MUST NOT re-anchor again
    const preAfterCompact = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        lastUserInput: userPrompt,
        invocationNum: 5,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(preAfterCompact.status).toBe(0)
    expect(preAfterCompact.json).toEqual({})

    const afterReanchor = new MemoryEngine({ dbPath })
    const st4 = afterReanchor.getSessionState(sessionId)
    expect(st4?.reanchorCount).toBe(1)
    expect(st4?.lastTranscriptLine).toBe(5)
    afterReanchor.dispose()

    // 7. Canceled empty turn on Stop -> skipped cleanly without adding to turn_queue
    const canceledUserLine = JSON.stringify({
      step_index: 5,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>Nevermind cancel this</USER_REQUEST>',
    })
    writeFileSync(
      transcriptFullPath,
      `${[...turn1Lines, browserLine, compactionLine, canceledUserLine].join('\n')}\n`,
      'utf8',
    )
    const stopCanceled = runHookSubprocess(
      {
        hookEventName: 'Stop',
        conversationId: sessionId,
        cwd: repo,
        transcriptPath,
        terminationReason: 'USER_CANCELED',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(stopCanceled.status).toBe(0)
    expect(stopCanceled.json).toEqual({})

    const finalCheck = new MemoryEngine({ dbPath })
    expect(finalCheck.turnQueue.getRecentTurns(10, proj.projectId)).toHaveLength(1)
    finalCheck.dispose()
  })

  it('fails open with {} and exit code 0 on malformed stdin or invalid DB path', () => {
    const badJson = runHookSubprocess('{not valid json')
    expect(badJson.status).toBe(0)
    expect(badJson.json).toEqual({})

    // Point MAGIC_MEMORY_DB at an impossible directory path (file inside /dev/null)
    const badDb = runHookSubprocess(
      { hookEventName: 'SessionStart', conversationId: 'conv-err', cwd: process.cwd() },
      { MAGIC_MEMORY_DB: '/dev/null/impossible/memory.db' },
    )
    expect(badDb.status).toBe(0)
    expect(badDb.json).toEqual({})
    expect(badDb.stderr).toContain('[magic-memory:hook-agy]')
  })

  it('excludes raw session_highlights and uses configured remote embeddings in PreInvocation', async () => {
    const repo = makeTempGitRepo()
    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const logsDir = makeTempDir('mm-agy-emb-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    writeFileSync(transcriptPath, '', 'utf8')

    let embedRequests = 0
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/embeddings') {
        embedRequests += 1
        let body = ''
        req.on('data', chunk => {
          body += String(chunk)
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { input: string[] }
          const data = parsed.input.map((text, index) => {
            const lower = text.toLowerCase()
            const vec = lower.includes('canary') || lower.includes('progressive traffic')
              ? [1, 0, 0]
              : [0, 1, 0]
            return { index, embedding: vec }
          })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data }))
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (server.address() as AddressInfo).port

    try {
      const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
      const proj = await seed.resolveAndRegisterProject(repo)

      await seed.updateSettings({
        embedding: {
          provider: 'openai-compatible',
          endpoint: `http://127.0.0.1:${port}/v1`,
          model: 'mock-gemini-embed',
          timeoutMs: 5000,
        },
        autoSearch: {
          enabled: true,
          scoreThreshold: 0.42,
          maxHints: 3,
          minPromptChars: 8,
        },
      })

      // Seed noisy historical session highlights that previously hijacked PreInvocation
      seed.recordSessionHighlight(
        'old-session-noise',
        proj.projectId,
        1,
        'user',
        '\u770b\u4e0b\u4e3a\u4ec0\u4e48\u6d4b\u8bd5\u5ba2\u6237\u7aef\u8fde\u63a5\u672c\u5730\u7f13\u5b58\u4ee3\u7406\u8282\u70b9\u611f\u89c9\u5f88\u6162',
        'agy',
      )
      seed.recordSessionHighlight(
        'old-session-noise',
        proj.projectId,
        2,
        'user',
        '[Quoted] \u8fd9\u6761\u62a5\u9519\u5177\u4f53\u6307\u7684\u662f\u4ec0\u4e48',
        'agy',
      )

      // Seed a structured episode whose wording has ZERO lexical overlap with "canary rollout"
      seed.recordEpisode({
        sessionId: 'prior-release-session',
        projectId: proj.projectId,
        sourceHarness: 'agy',
        startSeq: 1,
        endSeq: 4,
        title: 'Progressive traffic shifting runbook',
        summary: 'Always start progressive traffic shifting at 5 percent before full promotion.',
        importance: 85,
      })

      const drain = await seed.drainVectorJobs()
      expect(drain.succeeded).toBe(1)
      seed.dispose()

      const sessionId = 'conv-emb-verify'
      const startRes = await runHookSubprocessAsync(
        {
          hookEventName: 'SessionStart',
          conversationId: sessionId,
          cwd: repo,
          transcriptPath,
        },
        { MAGIC_MEMORY_DB: dbPath },
      )
      expect(startRes.status).toBe(0)

      // 1. Conversational Chinese prompt sharing common phrases with noisy session_highlights
      //    MUST NOT inject raw `session` highlights!
      const noisyRes = await runHookSubprocessAsync(
        {
          hookEventName: 'PreInvocation',
          conversationId: sessionId,
          cwd: repo,
          transcriptPath,
          lastUserInput: '\u770b\u4e0bV2 Cache\u7684\u6765\u6e90\u662f\u4ec0\u4e48\uff0c\u51c6\u5907\u5e26\u6570\u636e\u4e00\u8d77\u6e05\u7406\u4e86',
          invocationNum: 1,
        },
        { MAGIC_MEMORY_DB: dbPath },
      )
      expect(noisyRes.status).toBe(0)
      expect(noisyRes.json).toEqual({})

      // 2. Semantic query with ZERO lexical overlap recalls the episode via remote embedding!
      const embedBefore = embedRequests
      const semRes = await runHookSubprocessAsync(
        {
          hookEventName: 'PreInvocation',
          conversationId: sessionId,
          cwd: repo,
          transcriptPath,
          lastUserInput: 'How should we handle canary rollouts for production?',
          invocationNum: 2,
        },
        { MAGIC_MEMORY_DB: dbPath },
      )
      expect(semRes.status).toBe(0)
      expect(embedRequests).toBeGreaterThan(embedBefore)
      const steps = semRes.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
      expect(steps).toHaveLength(1)
      expect(steps[0]?.systemMessage.systemMessage).toContain('<memory-recall-hint>')
      expect(steps[0]?.systemMessage.systemMessage).toContain('Progressive traffic shifting runbook')
      expect(steps[0]?.systemMessage.systemMessage).not.toContain('(session #')
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    }
  })

  it('isolates AGY subagents (0 baseline, 0 auto-search, 0 turn_queue) and falls back cleanly for deferred main sessions', async () => {
    const repo = makeTempGitRepo()
    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await seed.resolveAndRegisterProject(repo)
    seed.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Production rule that subagents must not be flooded with.',
      importance: 95,
      pinned: true,
    })
    seed.dispose()

    // A. Subagent session: empty transcript + empty lastUserInput at SessionStart -> [Message] sender=... at PreInvocation -> Stop
    const subLogs = makeTempDir('mm-agy-sub-')
    const subTranscript = join(subLogs, 'transcript.jsonl')
    const subTranscriptFull = join(subLogs, 'transcript_full.jsonl')
    writeFileSync(subTranscript, '', 'utf8')
    writeFileSync(subTranscriptFull, '', 'utf8')
    const subId = 'conv-subagent-browser'

    const subStart = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: subId,
        cwd: repo,
        transcriptPath: subTranscript,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(subStart.status).toBe(0)
    expect(subStart.json).toEqual({})

    const subLines = [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T06:00:00Z sender=parent-conv-123 priority=MESSAGE_PRIORITY_NORMAL\nOpen http://127.0.0.1:4173 and screenshot\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'Captured the screenshot and verified layout.',
      }),
    ]
    writeFileSync(subTranscriptFull, `${subLines.join('\n')}\n`, 'utf8')

    const subPre = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: subId,
        cwd: repo,
        transcriptPath: subTranscript,
        invocationNum: 1,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(subPre.status).toBe(0)
    expect(subPre.json).toEqual({})

    const subStop = runHookSubprocess(
      {
        hookEventName: 'Stop',
        conversationId: subId,
        cwd: repo,
        transcriptPath: subTranscript,
        terminationReason: 'NO_TOOL_CALL',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(subStop.status).toBe(0)
    expect(subStop.json).toEqual({})

    // B. Deferred main session fallback: empty at SessionStart, genuine USER_INPUT at PreInvocation #1
    const mainLogs = makeTempDir('mm-agy-deferred-main-')
    const mainTranscript = join(mainLogs, 'transcript.jsonl')
    const mainTranscriptFull = join(mainLogs, 'transcript_full.jsonl')
    writeFileSync(mainTranscript, '', 'utf8')
    writeFileSync(mainTranscriptFull, '', 'utf8')
    const mainId = 'conv-deferred-main'

    const deferredStart = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: mainId,
        cwd: repo,
        transcriptPath: mainTranscript,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(deferredStart.json).toEqual({})

    writeFileSync(
      mainTranscriptFull,
      `${JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Check build setup</USER_REQUEST>',
      })}\n`,
      'utf8',
    )
    const mainPre1 = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: mainId,
        cwd: repo,
        transcriptPath: mainTranscript,
        lastUserInput: 'Check build setup',
        invocationNum: 1,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    const pre1Steps = mainPre1.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(pre1Steps).toHaveLength(1)
    expect(pre1Steps[0]?.systemMessage.systemMessage).toContain('<magic-memory-baseline>')
    expect(pre1Steps[0]?.systemMessage.systemMessage).toContain('Production rule')

    // Subsequent identical PreInvocation defers with {}
    const mainPre2 = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: mainId,
        cwd: repo,
        transcriptPath: mainTranscript,
        lastUserInput: 'Check build setup',
        invocationNum: 2,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(mainPre2.json).toEqual({})

    const verify = new MemoryEngine({ dbPath })
    expect(verify.getSessionState(subId)?.isSubagent).toBe(true)
    expect(verify.getSessionState(mainId)?.isSubagent).toBe(false)
    expect(verify.turnQueue.getRecentTurns(10, proj.projectId)).toHaveLength(0)
    verify.dispose()
  })

  it('suppresses project-memory injection and Stop extraction in empty multi-repo container directories', async () => {
    const container = makeTempDir('mm-agy-container-')
    const repoA = join(container, 'repo-a')
    const repoB = join(container, 'repo-b')
    execFileSync('git', ['init', '-b', 'main', repoA], { stdio: 'ignore' })
    execFileSync('git', ['init', '-b', 'main', repoB], { stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: repoA, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoA, stdio: 'ignore' })
    writeFileSync(join(repoA, 'README.md'), '# repo-a\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoA, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoA, stdio: 'ignore' })

    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const containerProj = await seed.resolveAndRegisterProject(container)
    const repoAProj = await seed.resolveAndRegisterProject(repoA)
    expect(containerProj.isContainerDir).toBe(true)
    await seed.updateSettings({
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.35,
        maxHints: 3,
        minPromptChars: 8,
      },
    })
    seed.writeMemory({
      projectId: containerProj.projectId,
      category: 'USER_PROFILE',
      scope: 'global',
      content: 'Global user preference stays visible.',
      importance: 95,
      pinned: true,
    })
    // Archived container memory (0 active project memories) must still keep container behavior
    const archivedMem = seed.writeMemory({
      projectId: containerProj.projectId,
      category: 'PROJECT_RULES',
      content: 'Archived container memory should not trigger single-domain override.',
      importance: 95,
    }).memory
    seed.archiveMemory(archivedMem.id, containerProj.projectId, 'cleanup')
    // Child repo memory lives under repo-a, NOT containerProj
    seed.writeMemory({
      projectId: repoAProj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Repo-a quartz scheduler endpoint runs on port 44118.',
      importance: 85,
    })
    // Seed unrelated background memories so SQLite FTS5 BM25 IDF is well-defined
    for (const content of [
      'Frontend Vite dev server listens on port 5173 with strictPort enabled.',
      'Database WAL snapshots use VACUUM INTO followed by integrity_check.',
      'Release workflow publishes SHA256SUMS.txt alongside macOS DMG artifacts.',
      'Theme tokens lock dual light and dark contrast ratios inside DESIGN.md.',
    ]) {
      seed.writeMemory({
        projectId: repoAProj.projectId,
        category: 'ARCHITECTURE',
        content,
        importance: 60,
      })
    }
    seed.dispose()

    const logsDir = makeTempDir('mm-agy-container-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')
    const turnLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Inspect hooks in dev workspace</USER_REQUEST>',
      }),
    ]
    writeFileSync(transcriptFullPath, `${turnLines.join('\n')}\n`, 'utf8')
    writeFileSync(transcriptPath, `${turnLines.join('\n')}\n`, 'utf8')

    const startRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-container-1',
        cwd: container,
        transcriptPath,
        lastUserInput: 'Inspect hooks in dev workspace',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(startRes.status).toBe(0)
    const steps = startRes.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(steps).toHaveLength(1)
    expect(steps[0]?.systemMessage.systemMessage).toContain('<user-profile>')
    expect(steps[0]?.systemMessage.systemMessage).toContain('Global user preference')
    expect(steps[0]?.systemMessage.systemMessage).toContain('Multi-repo container workspace detected')
    expect(steps[0]?.systemMessage.systemMessage).toContain('all_projects: true')
    expect(steps[0]?.systemMessage.systemMessage).not.toContain('<project-memory')
    expect(steps[0]?.systemMessage.systemMessage).not.toContain('Archived container memory')

    // PreInvocation in empty container dir runs cross-project Auto-Search and recalls child repo memory
    const preRes = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-container-1',
        cwd: container,
        transcriptPath,
        lastUserInput: 'Which port does repo-a quartz scheduler endpoint use?',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(preRes.status).toBe(0)
    const preMsg = ((preRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(preMsg).toContain('<memory-recall-hint>')
    expect(preMsg).toContain('44118')

    // Stop in empty container dir must NOT enqueue into turn_queue
    writeFileSync(
      transcriptFullPath,
      `${[
        ...turnLines,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Finished auditing hooks.',
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    const stopRes = runHookSubprocess(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-container-1',
        cwd: container,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(stopRes.status).toBe(0)
    const verify = new MemoryEngine({ dbPath })
    expect(verify.turnQueue.getRecentTurns(10, containerProj.projectId)).toHaveLength(0)
    verify.dispose()
  })

  it('overrides isContainerDir when a tool workspace with cloned git tools owns active project memories', async () => {
    const toolWorkspace = makeTempDir('mm-agy-ai-painting-')
    const clonedToolA = join(toolWorkspace, 'ComfyUI')
    const clonedToolB = join(toolWorkspace, 'sd-webui-forge')
    execFileSync('git', ['init', '-b', 'main', clonedToolA], { stdio: 'ignore' })
    execFileSync('git', ['init', '-b', 'main', clonedToolB], { stdio: 'ignore' })
    const unrelatedRepo = makeTempGitRepo()

    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const toolProj = await seed.resolveAndRegisterProject(toolWorkspace)
    const unrelatedProj = await seed.resolveAndRegisterProject(unrelatedRepo)
    expect(toolProj.isContainerDir).toBe(true)

    await seed.updateSettings({
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.35,
        maxHints: 4,
        minPromptChars: 8,
      },
    })

    // Seed active project memories directly on the tool workspace (like d:/AI_painting)
    seed.writeMemory({
      projectId: toolProj.projectId,
      category: 'PROJECT_RULES',
      content: 'Always store SDXL checkpoints under models/checkpoints with safetensors format.',
      importance: 95,
      pinned: true,
    })
    seed.writeMemory({
      projectId: toolProj.projectId,
      category: 'CONFIG_VALUES',
      content: 'ComfyUI workflow batch sampler uses euler_ancestral at 28 steps for flux-preview.',
      importance: 75,
    })
    // Seed an unrelated project sharing the same keyword to prove no cross-project bleed!
    seed.writeMemory({
      projectId: unrelatedProj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Unrelated bypath flux-preview proxy server runs on port 9999.',
      importance: 95,
    })
    // Seed unrelated background memories so SQLite FTS5 BM25 IDF is well-defined
    for (const content of [
      'Frontend Vite dev server listens on port 5173 with strictPort enabled.',
      'Database WAL snapshots use VACUUM INTO followed by integrity_check.',
      'Release workflow publishes SHA256SUMS.txt alongside macOS DMG artifacts.',
      'Theme tokens lock dual light and dark contrast ratios inside DESIGN.md.',
    ]) {
      seed.writeMemory({
        projectId: toolProj.projectId,
        category: 'ARCHITECTURE',
        content,
        importance: 60,
      })
    }
    seed.dispose()

    const logsDir = makeTempDir('mm-agy-toolws-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')
    const turnLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Check ComfyUI flux-preview sampler settings</USER_REQUEST>',
      }),
    ]
    writeFileSync(transcriptFullPath, `${turnLines.join('\n')}\n`, 'utf8')
    writeFileSync(transcriptPath, `${turnLines.join('\n')}\n`, 'utf8')

    // 1. SessionStart MUST inject <project-memory> baseline (NOT multi-repo container notice)
    const startRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-toolws-1',
        cwd: toolWorkspace,
        transcriptPath,
        lastUserInput: 'Check ComfyUI flux-preview sampler settings',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(startRes.status).toBe(0)
    const startMsg = ((startRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(startMsg).toContain('<project-memory')
    expect(startMsg).toContain('SDXL checkpoints')
    expect(startMsg).not.toContain('Multi-repo container workspace detected')

    // 2. PreInvocation Auto-Search MUST stay project-scoped (recalls own memory, ZERO bleed from unrelatedRepo)
    const preRes = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-toolws-1',
        cwd: toolWorkspace,
        transcriptPath,
        lastUserInput: 'What sampler settings do we use for flux-preview?',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(preRes.status).toBe(0)
    const preMsg = ((preRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(preMsg).toContain('<memory-recall-hint>')
    expect(preMsg).toContain('euler_ancestral')
    expect(preMsg).not.toContain('9999')
    expect(preMsg).not.toContain('bypath')

    // 3. Stop hook MUST enqueue turn into turn_queue for toolProj (NOT silently skip!)
    writeFileSync(
      transcriptFullPath,
      `${[
        ...turnLines,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Confirmed euler_ancestral at 28 steps for flux-preview workflows.',
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    const stopRes = runHookSubprocess(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-toolws-1',
        cwd: toolWorkspace,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(stopRes.status).toBe(0)
    const verify = new MemoryEngine({ dbPath })
    const queued = verify.turnQueue.getRecentTurns(10, toolProj.projectId)
    expect(queued).toHaveLength(1)
    expect(queued[0]?.projectId).toBe(toolProj.projectId)
    verify.dispose()
  })

  it('handles no-project sessions in global-only mode without registering plugin root as a project', async () => {
    const repo = makeTempGitRepo()
    const fakePluginRoot = makeTempDir('mm-agy-plugin-root-')
    writeFileSync(join(fakePluginRoot, 'plugin.json'), '{"name":"magic-memory"}\n', 'utf8')

    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const repoProj = await seed.resolveAndRegisterProject(repo)

    seed.writeMemory({
      projectId: GLOBAL_PROJECT_ID,
      category: 'USER_PROFILE',
      scope: 'global',
      content: 'Global preference: answer in Simplified Chinese and keep source code ASCII.',
      importance: 95,
      pinned: true,
    })
    seed.writeMemory({
      projectId: repoProj.projectId,
      category: 'PROJECT_RULES',
      content: 'Unrelated repo rule about nebula-catalyst-token deployment.',
      importance: 95,
      pinned: true,
    })
    await seed.updateSettings({
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.3,
        maxHints: 4,
        minPromptChars: 8,
      },
    })
    seed.recordEpisode({
      sessionId: 'prior-repo-sess',
      projectId: repoProj.projectId,
      sourceHarness: 'agy',
      startSeq: 0,
      endSeq: 2,
      episodeType: 'work',
      importance: 90,
      title: 'Private repo nebula-catalyst-token release notes',
      summary: 'Deployed nebula-catalyst-token service inside private git repo.',
      keyDecisions: ['Private repo decision must never leak to global-only'],
    })
    seed.recordEpisode({
      sessionId: 'prior-global-sess',
      projectId: GLOBAL_PROJECT_ID,
      sourceHarness: 'agy',
      startSeq: 0,
      endSeq: 2,
      episodeType: 'work',
      importance: 85,
      title: 'Homebrew weekly dry-run checklist',
      summary: 'Configured weekly nebula-catalyst-token Homebrew dry-run checks on macOS.',
      keyDecisions: ['Skip daily proxy during weekly updates'],
    })
    seed.dispose()

    const logsDir = makeTempDir('mm-agy-noproject-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')
    const turnLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Help me check my weekly automation plan</USER_REQUEST>',
      }),
    ]
    writeFileSync(transcriptFullPath, `${turnLines.join('\n')}\n`, 'utf8')
    writeFileSync(transcriptPath, `${turnLines.join('\n')}\n`, 'utf8')

    // 1. SessionStart with empty cwd & workspacePaths while process.cwd() is fakePluginRoot
    const startRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-noproject-1',
        cwd: '',
        workspacePaths: [],
        transcriptPath,
        lastUserInput: 'Help me check my weekly automation plan',
      },
      { MAGIC_MEMORY_DB: dbPath, PLUGIN_ROOT: fakePluginRoot },
      fakePluginRoot,
    )
    expect(startRes.status).toBe(0)
    const startSteps = startRes.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(startSteps).toHaveLength(1)
    const baselineMsg = startSteps[0]?.systemMessage.systemMessage ?? ''
    expect(baselineMsg).toContain('<user-profile>')
    expect(baselineMsg).toContain('Global preference')
    expect(baselineMsg).toContain('global-only mode')
    expect(baselineMsg).toContain('all_projects: true')
    expect(baselineMsg).toContain('project_id: "__global__"')
    expect(baselineMsg).not.toContain('<project-memory')
    expect(baselineMsg).not.toContain('Unrelated repo rule')

    // 2. SessionStart where cwd mistakenly equals PLUGIN_ROOT -> also treated as global-only
    const pluginCwdRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-noproject-2',
        cwd: fakePluginRoot,
        workspacePaths: [fakePluginRoot],
        transcriptPath,
        lastUserInput: 'General question with plugin root cwd',
      },
      { MAGIC_MEMORY_DB: dbPath, PLUGIN_ROOT: fakePluginRoot },
      fakePluginRoot,
    )
    expect(pluginCwdRes.status).toBe(0)
    const pluginCwdSteps = pluginCwdRes.json['injectSteps'] as Array<{ systemMessage: { systemMessage: string } }>
    expect(pluginCwdSteps[0]?.systemMessage.systemMessage).toContain('global-only mode')

    // 3. PreInvocation Auto-Search in no-project mode recalls BOTH global episodes and relevant
    //    cross-project memories/episodes (with project attribution) while ignoring unrelated prompts
    const preGlobalRes = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-noproject-1',
        cwd: '',
        workspacePaths: [],
        transcriptPath,
        lastUserInput: 'Review the weekly Homebrew dry-run checklist on macOS',
      },
      { MAGIC_MEMORY_DB: dbPath, PLUGIN_ROOT: fakePluginRoot },
      fakePluginRoot,
    )
    expect(preGlobalRes.status).toBe(0)
    const preGlobalSteps = (preGlobalRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>
    expect(preGlobalSteps.length).toBeGreaterThanOrEqual(1)
    const globalRecallMsg = preGlobalSteps.map(s => s.systemMessage.systemMessage).join('\n')
    expect(globalRecallMsg).toContain('<memory-recall-hint>')
    expect(globalRecallMsg).toContain('Homebrew weekly dry-run checklist')

    const preCrossRes = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-noproject-1',
        cwd: '',
        workspacePaths: [],
        transcriptPath,
        lastUserInput: 'Check private repo nebula-catalyst-token deployment release notes',
      },
      { MAGIC_MEMORY_DB: dbPath, PLUGIN_ROOT: fakePluginRoot },
      fakePluginRoot,
    )
    expect(preCrossRes.status).toBe(0)
    const preCrossSteps = (preCrossRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>
    expect(preCrossSteps.length).toBeGreaterThanOrEqual(1)
    const crossRecallMsg = preCrossSteps.map(s => s.systemMessage.systemMessage).join('\n')
    expect(crossRecallMsg).toContain('<memory-recall-hint>')
    expect(crossRecallMsg).toContain(`project=${repoProj.displayName}`)
    expect(crossRecallMsg).toContain('all_projects: true')
    expect(crossRecallMsg).toContain('nebula-catalyst-token')

    // Unrelated generic prompt should NOT inject cross-project noise
    const noiseRes = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-noproject-1',
        cwd: '',
        workspacePaths: [],
        transcriptPath,
        lastUserInput: 'Write a short poem about autumn rain and warm tea',
      },
      { MAGIC_MEMORY_DB: dbPath, PLUGIN_ROOT: fakePluginRoot },
      fakePluginRoot,
    )
    expect(noiseRes.status).toBe(0)
    expect(noiseRes.json['injectSteps']).toBeUndefined()

    // 4. Stop enqueues turn under __global__ (never registering fakePluginRoot)
    writeFileSync(
      transcriptFullPath,
      `${[
        ...turnLines,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Outlined the dry-run checklist and skipped the daily proxy.',
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    const stopRes = runHookSubprocess(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-noproject-1',
        cwd: '',
        workspacePaths: [],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      { MAGIC_MEMORY_DB: dbPath, PLUGIN_ROOT: fakePluginRoot },
      fakePluginRoot,
    )
    expect(stopRes.status).toBe(0)

    const verify = new MemoryEngine({ dbPath })
    // Only the pre-seeded real git repo exists; fakePluginRoot was never registered!
    expect(verify.listProjects().map(p => p.projectId)).toEqual([repoProj.projectId])
    expect(verify.getSessionState('conv-noproject-1')?.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(verify.getSessionState('conv-noproject-2')?.projectId).toBe(GLOBAL_PROJECT_ID)
    const queuedGlobal = verify.turnQueue.getRecentTurns(10, GLOBAL_PROJECT_ID)
    expect(queuedGlobal).toHaveLength(1)
    expect(queuedGlobal[0]?.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(verify.turnQueue.getRecentTurns(10, repoProj.projectId)).toHaveLength(0)
    verify.dispose()
  })

  it('deduplicates repeated in-session hints, suppresses same-session self-echoes, and skips raw download-path prompts', async () => {
    const repo = makeTempGitRepo()
    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await seed.resolveAndRegisterProject(repo)

    await seed.updateSettings({
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.35,
        maxHints: 4,
        minPromptChars: 13,
      },
    })

    const priorMem = seed.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Cobalt relay tunnel uses UDP port 51821 with strict firewall allowlist.',
      importance: 75,
      sourceSessionId: 'conv-prior-other',
    }).memory
    const sameSessMem = seed.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Cobalt relay live capture from current session should never self-echo.',
      importance: 95,
      sourceSessionId: 'conv-dedup-1',
    }).memory
    // Seed unrelated background memories so SQLite FTS5 BM25 IDF is well-defined
    for (const content of [
      'Frontend Vite dev server listens on port 5173 with strictPort enabled.',
      'Database WAL snapshots use VACUUM INTO followed by integrity_check.',
      'Release workflow publishes SHA256SUMS.txt alongside macOS DMG artifacts.',
      'Theme tokens lock dual light and dark contrast ratios inside DESIGN.md.',
    ]) {
      seed.writeMemory({
        projectId: proj.projectId,
        category: 'ARCHITECTURE',
        content,
        importance: 60,
        sourceSessionId: 'conv-bg-corpus',
      })
    }
    seed.dispose()

    const logsDir = makeTempDir('mm-agy-dedup-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')
    const initialLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Check cobalt relay tunnel UDP port 51821 config</USER_REQUEST>',
      }),
    ]
    writeFileSync(transcriptFullPath, `${initialLines.join('\n')}\n`, 'utf8')
    writeFileSync(transcriptPath, `${initialLines.join('\n')}\n`, 'utf8')

    const startRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-dedup-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: 'Check cobalt relay tunnel UDP port 51821 config',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(startRes.status).toBe(0)

    // Turn 1: hints priorMem, suppresses sameSessMem (self-echo)
    const pre1 = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-dedup-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: 'Check cobalt relay tunnel UDP port 51821 config',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(pre1.status).toBe(0)
    const pre1Msg = ((pre1.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(pre1Msg).toContain(`memory #${priorMem.id}`)
    expect(pre1Msg).not.toContain(`memory #${sameSessMem.id}`)

    // Turn 2: different prompt matching the same memory does NOT repeat already-hinted priorMem
    const pre2 = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-dedup-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: 'Inspect cobalt relay UDP 51821 firewall allowlist again',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(pre2.status).toBe(0)
    expect(pre2.json['injectSteps']).toBeUndefined()

    // Explicit engine.search (ctx_search) STILL returns priorMem because hintedKeys != injectedMemoryIds
    const verify = new MemoryEngine({ dbPath })
    const explicitSearch = await verify.search({
      query: 'cobalt relay tunnel UDP port 51821',
      projectId: proj.projectId,
      sessionId: 'conv-dedup-1',
      sources: ['memory'],
      includeVisible: false,
    })
    expect(explicitSearch.hits.some(h => h.id === priorMem.id)).toBe(true)
    expect(explicitSearch.hits.some(h => h.id === sameSessMem.id)).toBe(false)
    expect(verify.getSessionState('conv-dedup-1')?.hintedKeys).toContain(`memory:${priorMem.id}`)
    verify.dispose()

    // Turn 3: raw Downloads file path only -> sanitized to empty -> no Auto-Search hint
    const prePathOnly = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-dedup-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: '/Users/demo/Downloads/cobalt-relay-capture-2026-12-08.db',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(prePathOnly.status).toBe(0)
    expect(prePathOnly.json['injectSteps']).toBeUndefined()
  })

  it('wires effectiveAutoSearchPromptLength, maxEpisodesPerSession=1, and post-compaction sameSessionBeforeVisiblePenalty=0.07', async () => {
    const repo = makeTempGitRepo()
    const dbDir = makeTempDir()
    const dbPath = join(dbDir, 'memory.db')
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await seed.resolveAndRegisterProject(repo)

    await seed.updateSettings({
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.70,
        maxHints: 4,
        minPromptChars: 13,
      },
    })

    // Baseline-eligible rule so compaction re-anchor renders <magic-memory-baseline>
    seed.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Always verify compaction re-anchor rules before deploying.',
      importance: 95,
      pinned: true,
    })

    // 1. Memory matching dense 11-char CJK question (raw len 11 < 13, effective len 15 >= 13)
    const cjkMem = seed.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: '\u91cd\u65b0\u6388\u6743\u9700\u8981\u5237\u65b0 OAuth token\uff0c\u4ee5\u540e\u8fd8\u9700\u8981\u91cd\u65b0\u6388\u6743\u5417\u7b54\u6848\u662f\u4e0d\u9700\u8981\u3002',
      importance: 85,
      sourceSessionId: 'conv-prior-cjk',
    }).memory

    // 2. Identical-strength memories for post-compaction same-session penalty (~0.73 vs ~0.66 around 0.70 threshold)
    const preCompactSameMem = seed.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Zephyr ledger checkpoint uses crc32c validation with daily rotation.',
      importance: 75,
      sourceSessionId: 'conv-phase-b-1',
    }).memory
    const preCompactOtherMem = seed.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Zephyr ledger checkpoint uses crc32c validation with weekly rotation.',
      importance: 75,
      sourceSessionId: 'conv-other-sess',
    }).memory

    // Unrelated background memories so SQLite FTS5 BM25 IDF is well-defined
    for (const content of [
      'Frontend Vite dev server listens on port 5173 with strictPort enabled.',
      'Database WAL snapshots use VACUUM INTO followed by integrity_check.',
      'Release workflow publishes SHA256SUMS.txt alongside macOS DMG artifacts.',
      'Theme tokens lock dual light and dark contrast ratios inside DESIGN.md.',
      'Installer packages native binary with hardened runtime entitlements.',
    ]) {
      seed.writeMemory({
        projectId: proj.projectId,
        category: 'ARCHITECTURE',
        content,
        importance: 60,
        sourceSessionId: 'conv-bg-corpus',
      })
    }

    // 3. Multiple episodes from the SAME prior session + one from a different session
    const epBurst1 = seed.recordEpisode({
      sessionId: 'prior-burst-sess',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      startSeq: 1,
      endSeq: 3,
      title: 'Mercury telemetry pipeline shard bootstrap',
      summary: 'Configured mercury telemetry pipeline shard routing across primary collector nodes.',
      importance: 90,
    })
    const epBurst2 = seed.recordEpisode({
      sessionId: 'prior-burst-sess',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      startSeq: 4,
      endSeq: 6,
      title: 'Mercury telemetry pipeline failover probes',
      summary: 'Tuned mercury telemetry pipeline failover probes across backup collector nodes.',
      importance: 88,
    })
    const epBurst3 = seed.recordEpisode({
      sessionId: 'prior-burst-sess',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      startSeq: 7,
      endSeq: 9,
      title: 'Mercury telemetry pipeline batch export',
      summary: 'Verified mercury telemetry pipeline batch export across regional collector nodes.',
      importance: 86,
    })
    const epOtherSess = seed.recordEpisode({
      sessionId: 'prior-distinct-sess',
      projectId: proj.projectId,
      sourceHarness: 'agy',
      startSeq: 1,
      endSeq: 3,
      title: 'Mercury telemetry pipeline retention audit',
      summary: 'Documented mercury telemetry pipeline retention limits across collector nodes.',
      importance: 85,
    })
    for (let i = 0; i < 12; i++) {
      seed.recordEpisode({
        sessionId: `prior-bg-ep-${i}`,
        projectId: proj.projectId,
        sourceHarness: 'agy',
        startSeq: 1,
        endSeq: 2,
        title: `Unrelated UI polish milestone ${i}`,
        summary: `Adjusted sidebar spacing and icon alignment for release batch ${i}.`,
        importance: 50,
      })
    }
    seed.dispose()

    const logsDir = makeTempDir('mm-agy-phaseb-logs-')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const transcriptFullPath = join(logsDir, 'transcript_full.jsonl')
    const line0 = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>Start phase B hook verification</USER_REQUEST>',
    })
    writeFileSync(transcriptFullPath, `${line0}\n`, 'utf8')
    writeFileSync(transcriptPath, `${line0}\n`, 'utf8')

    const startRes = runHookSubprocess(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-phase-b-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: 'Start phase B hook verification',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(startRes.status).toBe(0)

    // A. Dense 11-char Chinese question (raw length 11 < 13, effective length 15 >= 13) triggers Auto-Search
    const denseCjkPrompt = '\u4ee5\u540e\u8fd8\u9700\u8981\u91cd\u65b0\u6388\u6743\u5417\uff1f'
    expect(denseCjkPrompt.length).toBe(11)
    const cjkPre = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-phase-b-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: denseCjkPrompt,
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(cjkPre.status).toBe(0)
    const cjkMsg = ((cjkPre.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(cjkMsg).toContain('<memory-recall-hint>')
    expect(cjkMsg).toContain(`memory #${cjkMem.id}`)

    // Short 5-char CJK chitchat (effective length 7 < 13) stays suppressed
    const shortPre = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-phase-b-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: '\u597d\u7684\u8c22\u8c22\u5566',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(shortPre.status).toBe(0)
    expect(shortPre.json['injectSteps']).toBeUndefined()

    // B. maxEpisodesPerSession=1 keeps at most 1 episode from prior-burst-sess while still allowing prior-distinct-sess
    const epPre = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-phase-b-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: 'How is the mercury telemetry pipeline configured across collector nodes?',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(epPre.status).toBe(0)
    const epMsg = ((epPre.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(epMsg).toContain('<memory-recall-hint>')
    const burstIdsPresent = [epBurst1.id, epBurst2.id, epBurst3.id].filter(id =>
      epMsg.includes(`episode #${id}`),
    )
    expect(burstIdsPresent).toHaveLength(1)
    expect(epMsg).toContain(`episode #${epOtherSess.id}`)

    // C. Post-compaction sameSessionBeforeVisiblePenalty=0.07 penalizes pre-compaction same-session hit
    //    (~0.73 - 0.07 = ~0.66 < 0.70) while peer hit from another session (~0.73 >= 0.70) still surfaces!
    await new Promise(r => setTimeout(r, 20))
    const compactLine = JSON.stringify({
      step_index: 1,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      input_tokens: 4200,
      content: '# Resuming from a compaction\n\nEarlier steps summarized.',
    })
    writeFileSync(transcriptFullPath, `${[line0, compactLine].join('\n')}\n`, 'utf8')

    const postCompactPre = runHookSubprocess(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-phase-b-1',
        cwd: repo,
        transcriptPath,
        lastUserInput: 'Check zephyr ledger checkpoint validation notes',
      },
      { MAGIC_MEMORY_DB: dbPath },
    )
    expect(postCompactPre.status).toBe(0)
    const postCompactMsg = ((postCompactPre.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
      .map(s => s.systemMessage.systemMessage)
      .join('\n')
    expect(postCompactMsg).toContain('<magic-memory-baseline>')
    expect(postCompactMsg).toContain('<memory-recall-hint>')
    expect(postCompactMsg).toContain(`memory #${preCompactOtherMem.id}`)
    expect(postCompactMsg).not.toContain(`memory #${preCompactSameMem.id}`)
  })

  it('executes ultra-fast native hook-agy-fast via Daemon Unix socket with recursion guard, telemetry coalescing, and fail-open fallback', async () => {
    if (process.platform === 'win32' || !existsSync(nativeHookBinPath)) return

    const repo = makeTempGitRepo()
    const dbDir = makeTempDir('mm-fast-sock-')
    const dbPath = join(dbDir, 'memory.db')
    const sockPath = join('/tmp', `mm-test-hook-${process.pid}-${Date.now()}.sock`)
    const transcriptPath = join(dbDir, 'transcript.jsonl')
    const transcriptFullPath = join(dbDir, 'transcript_full.jsonl')

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await engine.resolveAndRegisterProject(repo)
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Always use WASM SIMD pre-normalized slabs for vector ranking.',
      importance: 92,
      sourceHarness: 'agy',
    })
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Cobalt telemetry sink runs on loopback port 19888 with zstd framing.',
      importance: 86,
      sourceHarness: 'agy',
    })

    const server = new DaemonServer({
      engine,
      port: 0,
      token: 'test-hook-socket-token',
      hookSocketPath: sockPath,
      hookTelemetryFlushIntervalMs: 5_000,
    })

    const runNative = (
      payload: unknown,
      envOverrides: Record<string, string | undefined> = {},
    ): Promise<{ status: number | null; json: Record<string, unknown>; elapsedMs: number }> => {
      const stdinStr = typeof payload === 'string' ? payload : JSON.stringify(payload)
      const env: NodeJS.ProcessEnv = { ...process.env, MAGIC_MEMORY_HOME: dbDir }
      delete env['AGY_INTERNAL_INVOCATION']
      delete env['MAGIC_MEMORY_INTERNAL']
      delete env['MAGIC_MEMORY_DB']
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete env[k]
        else env[k] = v
      }
      return new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now()
        const child = spawn(nativeHookBinPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        child.stdout.on('data', d => { stdout += String(d) })
        child.on('error', rejectPromise)
        child.stdin.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') rejectPromise(err)
        })
        child.on('close', code => {
          resolvePromise({
            status: code,
            json: JSON.parse(stdout.trim()) as Record<string, unknown>,
            elapsedMs: performance.now() - t0,
          })
        })
        child.stdin.end(stdinStr)
      })
    }

    try {
      await server.start()
      expect(server.hookSocketPath).toBe(sockPath)

      writeFileSync(
        transcriptFullPath,
        `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Check cobalt telemetry sink</USER_REQUEST>' })}\n`,
        'utf8',
      )

      // 1. Instant recursion guard (never touches socket)
      const guardRes = await runNative(
        { hookEventName: 'SessionStart', conversationId: 'conv-fast-guard', cwd: repo },
        { MAGIC_MEMORY_HOOK_SOCK: sockPath, AGY_INTERNAL_INVOCATION: '1' },
      )
      expect(guardRes.status).toBe(0)
      expect(guardRes.json).toEqual({})

      // 2. SessionStart via live Daemon Unix socket injects baseline
      const startRes = await runNative(
        {
          hookEventName: 'SessionStart',
          conversationId: 'conv-fast-1',
          cwd: repo,
          transcriptPath,
          lastUserInput: 'Check cobalt telemetry sink',
        },
        { MAGIC_MEMORY_HOOK_SOCK: sockPath },
      )
      expect(startRes.status).toBe(0)
      const startText = ((startRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
        .map(s => s.systemMessage.systemMessage)
        .join('\n')
      expect(startText).toContain('Always use WASM SIMD pre-normalized slabs')

      // 3. PreInvocation with new prompt triggers Auto-Search recall
      const recallRes = await runNative(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-fast-1',
          cwd: repo,
          transcriptPath,
          lastUserInput: 'Where is the cobalt telemetry sink port configured?',
          invocationNum: 0,
        },
        { MAGIC_MEMORY_HOOK_SOCK: sockPath },
      )
      expect(recallRes.status).toBe(0)
      const recallText = ((recallRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
        .map(s => s.systemMessage.systemMessage)
        .join('\n')
      expect(recallText).toContain('19888')

      // 4. PreInvocation tool-loop defer hits zero-SQL coalesced fast path and returns {}
      const defer1 = await runNative(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-fast-1',
          cwd: repo,
          transcriptPath,
          lastUserInput: 'Where is the cobalt telemetry sink port configured?',
          invocationNum: 1,
        },
        { MAGIC_MEMORY_HOOK_SOCK: sockPath },
      )
      const defer2 = await runNative(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-fast-1',
          cwd: repo,
          transcriptPath,
          lastUserInput: 'Where is the cobalt telemetry sink port configured?',
          invocationNum: 2,
        },
        { MAGIC_MEMORY_HOOK_SOCK: sockPath },
      )
      expect(defer1.status).toBe(0)
      expect(defer1.json).toEqual({})
      expect(defer2.status).toBe(0)
      expect(defer2.json).toEqual({})

      // Coalesced telemetry flushes cleanly on Stop (and explicit flush)
      server.flushHookTelemetry()
      const sessState = engine.getSessionState('conv-fast-1')
      expect(sessState?.deferSteps).toBe(2)
      expect(sessState?.totalSteps).toBe(4)

      // 5. DB mismatch isolation: passing a different MAGIC_MEMORY_DB falls back cleanly to standalone Node
      const otherDb = join(makeTempDir('mm-other-db-'), 'other.db')
      const otherEngine = new MemoryEngine({ dbPath: otherDb }, { defaultHarness: 'agy' })
      const otherProj = await otherEngine.resolveAndRegisterProject(repo)
      otherEngine.writeMemory({
        projectId: otherProj.projectId,
        category: 'PROJECT_RULES',
        content: 'ISOLATED_OTHER_DB_RULE_MARKER',
        importance: 95,
        sourceHarness: 'agy',
      })
      otherEngine.dispose()

      const mismatchRes = await runNative(
        {
          hookEventName: 'SessionStart',
          conversationId: 'conv-fast-mismatch',
          cwd: repo,
          transcriptPath,
          lastUserInput: 'Check isolated DB',
        },
        { MAGIC_MEMORY_HOOK_SOCK: sockPath, MAGIC_MEMORY_DB: otherDb },
      )
      expect(mismatchRes.status).toBe(0)
      const mismatchText = ((mismatchRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
        .map(s => s.systemMessage.systemMessage)
        .join('\n')
      expect(mismatchText).toContain('ISOLATED_OTHER_DB_RULE_MARKER')

      // 6. Offline daemon socket falls back seamlessly to standalone Node hook-agy.mjs
      await server.stop()
      const offlineRes = await runNative(
        {
          hookEventName: 'SessionStart',
          conversationId: 'conv-fast-offline',
          cwd: repo,
          transcriptPath,
          lastUserInput: 'Check offline fallback',
        },
        { MAGIC_MEMORY_HOOK_SOCK: join(dbDir, 'nonexistent.sock'), MAGIC_MEMORY_DB: dbPath },
      )
      expect(offlineRes.status).toBe(0)
      const offlineText = ((offlineRes.json['injectSteps'] ?? []) as Array<{ systemMessage: { systemMessage: string } }>)
        .map(s => s.systemMessage.systemMessage)
        .join('\n')
      expect(offlineText).toContain('Always use WASM SIMD pre-normalized slabs')
    } finally {
      await server.stop()
      engine.dispose()
      try { if (existsSync(sockPath)) rmSync(sockPath, { force: true }) } catch { /* ignore */ }
    }
  })

  it('compiles native hook-agy-fast.c cleanly and enforces 6s read timeout + POSIX >=96-byte FNV-1a socket path fallback', async () => {
    if (process.platform === 'win32') return

    const ccCheck = spawnSync('cc', ['--version'], { stdio: 'pipe' })
    if (ccCheck.status !== 0) return

    const buildDir = makeTempDir('mm-fast-c-check-')
    const compiledBin = join(buildDir, 'hook-agy-fast-test')
    const cSrcPath = resolve(pkgRoot, 'native/hook-agy-fast.c')
    execFileSync('cc', ['-O3', '-Wall', '-Wextra', '-Werror', '-o', compiledBin, cSrcPath], { stdio: 'pipe' })

    // 1. Verify POSIX >=96-byte MAGIC_MEMORY_HOME resolves to /tmp/mm-<uid>/mm-<fnv1a8>.sock
    const longHome = join(
      buildDir,
      'very-long-home-directory-segment-for-unix-sun-path-fallback-alignment-1234567890-abcdef',
    )
    mkdirSync(longHome, { recursive: true })
    expect(Buffer.byteLength(`${longHome}/hook.sock`, 'utf8')).toBeGreaterThanOrEqual(96)

    const fnv1aHex = (text: string): string => {
      let h = 2166136261 >>> 0
      for (const b of Buffer.from(text, 'utf8')) {
        h ^= b
        h = Math.imul(h, 16777619) >>> 0
      }
      return h.toString(16).padStart(8, '0')
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const fallbackDir = `/tmp/mm-${uid}`
    const fallbackSock = join(fallbackDir, `mm-${fnv1aHex(longHome)}.sock`)
    mkdirSync(fallbackDir, { recursive: true, mode: 0o700 })
    if (existsSync(fallbackSock)) rmSync(fallbackSock, { force: true })

    let sawFallbackSocketHit = false
    const fallbackServer = createNetServer(sock => {
      sawFallbackSocketHit = true
      sock.on('data', () => { /* consume */ })
      sock.on('end', () => {
        sock.end('{"injectSteps":[{"systemMessage":{"systemMessage":"FNV1A_FALLBACK_OK"}}]}\n')
      })
    })
    await new Promise<void>(r => fallbackServer.listen(fallbackSock, () => r()))

    // 2. Verify hanging daemon socket times out around 3s (leaving >=6s budget under 10s host cap) and fails open
    const hangSock = join(fallbackDir, `mm-hang-${process.pid}-${Date.now()}.sock`)
    const heldSockets: Socket[] = []
    const hangServer = createNetServer(sock => {
      heldSockets.push(sock)
      // Intentionally never reply to trigger client 3s read timeout
    })
    await new Promise<void>(r => hangServer.listen(hangSock, () => r()))

    try {
      const longPathRes = await new Promise<{ status: number | null; stdout: string }>((resolveP, rejectP) => {
        const child = spawn(compiledBin, [], {
          env: {
            ...process.env,
            MAGIC_MEMORY_HOME: longHome,
            MAGIC_MEMORY_HOOK_SOCK: '',
            MAGIC_MEMORY_DB: '',
            AGY_INTERNAL_INVOCATION: '',
            MAGIC_MEMORY_INTERNAL: '',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        child.stdout.on('data', d => { stdout += String(d) })
        child.on('error', rejectP)
        child.stdin.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') rejectP(err)
        })
        child.on('close', status => resolveP({ status, stdout: stdout.trim() }))
        child.stdin.end(JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'conv-fnv1a' }))
      })
      expect(sawFallbackSocketHit).toBe(true)
      expect(longPathRes.status).toBe(0)
      expect(longPathRes.stdout).toContain('FNV1A_FALLBACK_OK')

      const t0 = performance.now()
      const timeoutRes = await new Promise<{ status: number | null; stdout: string }>((resolveP, rejectP) => {
        const child = spawn(compiledBin, [], {
          env: {
            ...process.env,
            MAGIC_MEMORY_HOME: buildDir,
            MAGIC_MEMORY_HOOK_SOCK: hangSock,
            MAGIC_MEMORY_DB: join(buildDir, 'fallback-timeout.db'),
            PLUGIN_ROOT: pkgRoot,
            AGY_INTERNAL_INVOCATION: '',
            MAGIC_MEMORY_INTERNAL: '',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        child.stdout.on('data', d => { stdout += String(d) })
        child.on('error', rejectP)
        child.stdin.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') rejectP(err)
        })
        child.on('close', status => resolveP({ status, stdout: stdout.trim() }))
        child.stdin.end(JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'conv-hang-timeout' }))
      })
      const elapsedMs = performance.now() - t0
      expect(timeoutRes.status).toBe(0)
      expect(JSON.parse(timeoutRes.stdout)).toEqual({})
      expect(elapsedMs).toBeGreaterThanOrEqual(5_500)
      expect(elapsedMs).toBeLessThan(9_500)

      // 3. Verify V1 frame header sanitizes \t, \r, \n in PLUGIN_ROOT and MAGIC_MEMORY_DB
      const frameSock = join(fallbackDir, `mm-frame-${process.pid}-${Date.now()}.sock`)
      let capturedRawFrame = ''
      const frameServer = createNetServer(sock => {
        sock.on('data', chunk => { capturedRawFrame += chunk.toString('utf8') })
        sock.on('end', () => {
          sock.end('{"injectSteps":[{"systemMessage":{"systemMessage":"FRAME_SANITIZED_OK"}}]}\n')
        })
      })
      await new Promise<void>(r => frameServer.listen(frameSock, () => r()))
      try {
        const frameRes = await new Promise<{ status: number | null; stdout: string }>((resolveP, rejectP) => {
          const child = spawn(compiledBin, [], {
            env: {
              ...process.env,
              MAGIC_MEMORY_HOME: buildDir,
              MAGIC_MEMORY_HOOK_SOCK: frameSock,
              PLUGIN_ROOT: '/safe/plugin\t/spoofed.db\r\n{"injected":true}',
              MAGIC_MEMORY_DB: '/real/db\t/extra\r\nline',
              AGY_INTERNAL_INVOCATION: '',
              MAGIC_MEMORY_INTERNAL: '',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          let stdout = ''
          child.stdout.on('data', d => { stdout += String(d) })
          child.on('error', rejectP)
          child.stdin.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') rejectP(err)
          })
          child.on('close', status => resolveP({ status, stdout: stdout.trim() }))
          child.stdin.end(JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'conv-sanitize' }))
        })
        expect(frameRes.status).toBe(0)
        expect(frameRes.stdout).toContain('FRAME_SANITIZED_OK')
        const firstNewline = capturedRawFrame.indexOf('\n')
        expect(firstNewline).toBeGreaterThan(0)
        const headerLine = capturedRawFrame.slice(0, firstNewline)
        expect(headerLine).not.toContain('\r')
        const parts = headerLine.split('\t')
        expect(parts).toHaveLength(3)
        expect(parts[0]).toBe('V1')
        expect(parts[1]).toBe('/safe/plugin/spoofed.db{"injected":true}')
        expect(parts[2]).toBe('/real/db/extraline')
        const bodyJson = JSON.parse(capturedRawFrame.slice(firstNewline + 1)) as { conversationId: string }
        expect(bodyJson.conversationId).toBe('conv-sanitize')
      } finally {
        await new Promise<void>(r => frameServer.close(() => r()))
        try { if (existsSync(frameSock)) rmSync(frameSock, { force: true }) } catch { /* ignore */ }
      }
    } finally {
      for (const s of heldSockets) s.destroy()
      await new Promise<void>(r => fallbackServer.close(() => r()))
      await new Promise<void>(r => hangServer.close(() => r()))
      try { if (existsSync(fallbackSock)) rmSync(fallbackSock, { force: true }) } catch { /* ignore */ }
      try { if (existsSync(hangSock)) rmSync(hangSock, { force: true }) } catch { /* ignore */ }
    }
  })
})
