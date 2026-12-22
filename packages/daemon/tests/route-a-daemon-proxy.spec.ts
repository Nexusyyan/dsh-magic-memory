import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer, connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LATEST_SUPPORTED_VERSION, MemoryEngine, QueueWorker } from '@magic-memory/core'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CORE_VERSION,
  DAEMON_VERSION,
  DaemonServer,
  HookSocketServer,
  MAX_UNIX_SUN_PATH_BYTES,
  callDaemonRpc,
  callDaemonTool,
  computePosixSocketHash8,
  probeLocalDaemon,
  removeOwnedDaemonState,
  resolveDaemonHookSocketPath,
  runCli,
} from '../src/index.js'
import { installAgyPlugin } from '../../../scripts/install-local.mjs'
import { migrateDshDatabase } from '../../../scripts/migrate-dsh-db.mjs'

function createTempDir(prefix = 'mm-route-a-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function sendSocketFrame(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    const sock = netConnect(socketPath)
    sock.setTimeout(5_000)
    sock.once('connect', () => {
      sock.end(payload)
    })
    sock.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    sock.once('end', () => {
      resolvePromise(Buffer.concat(chunks).toString('utf8'))
    })
    sock.once('timeout', () => {
      sock.destroy()
      rejectPromise(new Error('Test socket client timed out'))
    })
    sock.once('error', rejectPromise)
  })
}

async function readSseUntil(
  url: string,
  headers: Record<string, string>,
  predicate: (accumulated: string) => boolean,
  onFirstChunk?: () => Promise<void> | void,
  timeoutMs = 5_000,
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('SSE read timed out')), timeoutMs)
  try {
    const resp = await fetch(url, { headers, signal: controller.signal })
    expect(resp.status).toBe(200)
    expect(resp.headers.get('content-type')).toContain('text/event-stream')
    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let accumulated = ''
    let triggered = false
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      accumulated += decoder.decode(value, { stream: true })
      if (!triggered) {
        triggered = true
        await onFirstChunk?.()
      }
      if (predicate(accumulated)) {
        controller.abort()
        await reader.cancel().catch(() => undefined)
        return accumulated
      }
    }
    return accumulated
  } finally {
    clearTimeout(timer)
  }
}

describe('Route A Single-Writer Daemon Proxy, Worker Health, SSE, HookSocket Timeout & Safe Ops', () => {
  const tempDirs: string[] = []
  const cleanupTasks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const fn = cleanupTasks.pop()
      if (fn) {
        try {
          await fn()
        } catch {
          // Best-effort cleanup
        }
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup
        }
      }
    }
  })

  it('proxies ctx_memory write/update/history/search via POST /api/magic-memory/tool with Bearer auth and daemon-client helpers', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'memory.db')
    const tokenPath = join(dir, 'daemon.token')
    const statePath = join(dir, 'daemon.json')

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'cli' })
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath,
      defaultCwd: dir,
    })
    const addr = await server.start()
    cleanupTasks.push(async () => {
      await server.stop()
      engine.dispose()
    })

    // Write daemon.json as CLI does and verify probeLocalDaemon
    writeFileSync(
      statePath,
      JSON.stringify({
        pid: process.pid,
        host: addr.host,
        port: addr.port,
        dbPath,
        version: DAEMON_VERSION,
        coreVersion: CORE_VERSION,
        startedAt: Date.now(),
      }),
      'utf8',
    )

    const probeOk = await probeLocalDaemon({ statePath, tokenPath, expectedDbPath: dbPath })
    expect(probeOk.ok).toBe(true)
    if (probeOk.ok) {
      expect(probeOk.dbMatches).toBe(true)
      expect(probeOk.health.schemaVersion).toBe(LATEST_SUPPORTED_VERSION)
      expect(probeOk.health.coreVersion).toBe(CORE_VERSION)
      expect(probeOk.health.version).toBe(DAEMON_VERSION)
    }

    const probeMismatch = await probeLocalDaemon({ statePath, tokenPath, expectedDbPath: join(dir, 'other.db') })
    expect(probeMismatch.ok).toBe(true)
    if (probeMismatch.ok) {
      expect(probeMismatch.dbMatches).toBe(false)
    }

    // Stale PID short-circuits immediately
    const staleStatePath = join(dir, 'stale-daemon.json')
    writeFileSync(staleStatePath, JSON.stringify({ pid: 99999999, host: '127.0.0.1', port: addr.port, dbPath }), 'utf8')
    const staleProbe = await probeLocalDaemon({ statePath: staleStatePath, tokenPath })
    expect(staleProbe.ok).toBe(false)
    if (!staleProbe.ok) {
      expect(staleProbe.reason).toBe('stale_pid')
    }

    // 1. Unauthenticated POST /api/magic-memory/tool returns 401 with zero token leakage
    const unauthRes = await fetch(`${addr.url}/api/magic-memory/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'ctx_status', args: { cwd: dir } }),
    })
    expect(unauthRes.status).toBe(401)
    expect(await unauthRes.text()).not.toContain(server.token)

    // 2. Invalid tool / invalid ctx_memory action returns 400
    const badToolRes = await fetch(`${addr.url}/api/magic-memory/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ tool: 'ctx_nonexistent', args: {} }),
    })
    expect(badToolRes.status).toBe(400)

    const badActionRes = await fetch(`${addr.url}/api/magic-memory/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ tool: 'ctx_memory', args: { action: 'drop_table' } }),
    })
    expect(badActionRes.status).toBe(400)

    // 3. Single-writer ctx_memory write -> update -> history via callDaemonTool
    const target = { url: addr.url, token: server.token }
    const writeResult = await callDaemonTool(target, {
      tool: 'ctx_memory',
      args: {
        action: 'write',
        cwd: dir,
        category: 'ARCHITECTURE',
        content: 'Route A daemon serializes all SQLite writes across hosts.',
        importance: 88,
      },
      sourceHarness: 'agy',
      defaultCwd: dir,
    })
    expect(writeResult.ok).toBe(true)
    const createdMem = writeResult.data['memory'] as { id: number; sourceHarness: string; content: string }
    expect(createdMem.id).toBeGreaterThan(0)
    expect(createdMem.sourceHarness).toBe('agy')

    const updateResult = await callDaemonTool(target, {
      tool: 'ctx_memory',
      args: {
        action: 'update',
        cwd: dir,
        id: createdMem.id,
        content: 'Route A daemon serializes all SQLite writes across AGY, DSH, and CLI.',
        reason: 'clarify hosts',
      },
      sourceHarness: 'dsh',
      defaultCwd: dir,
    })
    expect(updateResult.ok).toBe(true)
    expect((updateResult.data['memory'] as { content: string }).content).toContain('AGY, DSH, and CLI')

    const historyResult = await callDaemonTool(target, {
      tool: 'ctx_memory',
      args: {
        action: 'history',
        cwd: dir,
        id: createdMem.id,
      },
      sourceHarness: 'agy',
    })
    expect(historyResult.ok).toBe(true)
    const revisions = historyResult.data['revisions'] as Array<{ op: string; actorHarness: string }>
    expect(revisions.map(r => r.op)).toEqual(['update', 'create'])
    expect(revisions[0]?.actorHarness).toBe('dsh')
    expect(revisions[1]?.actorHarness).toBe('agy')

    // 4. callDaemonRpc + `action` alias compatibility on /api/magic-memory
    const rpcEnv = await callDaemonRpc(target, 'doctor', {}, { defaultHarness: 'agy' })
    expect(rpcEnv.ok).toBe(true)
    const aliasResp = await fetch(`${addr.url}/api/magic-memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ action: 'doctor', payload: {} }),
    })
    expect(aliasResp.status).toBe(200)
    expect(((await aliasResp.json()) as { ok: boolean }).ok).toBe(true)
  })

  it('reports authenticated /health workerHealthy diagnostics and missing API key warnings (P1-5)', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'memory.db')
    const engine = new MemoryEngine(
      {
        dbPath,
        llm: {
          mode: 'http-only',
          endpoint: 'https://llm.example.test/v1',
          model: 'deepseek-v4.1-flash',
          apiKey: '',
          apiKeyEnv: 'MM_ROUTE_A_MISSING_KEY',
          timeoutMs: 15_000,
        },
      },
      { defaultHarness: 'cli' },
    )
    const worker = new QueueWorker(engine)
    const testEnv: NodeJS.ProcessEnv = { PATH: '' }
    const server = new DaemonServer({
      engine,
      worker,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(dir, 'daemon.token'),
      env: testEnv,
    })
    const addr = await server.start()
    cleanupTasks.push(async () => {
      worker.stop()
      await server.stop()
      engine.dispose()
    })

    // Unauthenticated /health stays sanitized
    const unauthHealth = (await (await fetch(`${addr.url}/health`)).json()) as Record<string, unknown>
    expect(unauthHealth['workerHealthy']).toBeUndefined()
    expect(unauthHealth['workerWarnings']).toBeUndefined()
    expect(unauthHealth['coreVersion']).toBeUndefined()

    // Authenticated /health detects missing API key env var
    const missingKeyHealth = (await (await fetch(`${addr.url}/health`, {
      headers: { authorization: `Bearer ${server.token}` },
    })).json()) as {
      ok: boolean
      workerHealthy: boolean
      workerWarnings: string[]
      coreVersion: string
    }
    expect(missingKeyHealth.ok).toBe(true)
    expect(missingKeyHealth.coreVersion).toBe(CORE_VERSION)
    expect(missingKeyHealth.workerHealthy).toBe(false)
    expect(missingKeyHealth.workerWarnings.some(w => w.includes('MM_ROUTE_A_MISSING_KEY'))).toBe(true)

    // Providing the env var restores workerHealthy = true
    testEnv['MM_ROUTE_A_MISSING_KEY'] = 'sk-valid-env-key'
    const healthyRes = (await (await fetch(`${addr.url}/health`, {
      headers: { authorization: `Bearer ${server.token}` },
    })).json()) as { workerHealthy: boolean; workerWarnings: string[] }
    expect(healthyRes.workerHealthy).toBe(true)
    expect(healthyRes.workerWarnings).toEqual([])

    // Removing the key again and disabling both extractor & dreamer -> workerHealthy = true
    delete testEnv['MM_ROUTE_A_MISSING_KEY']
    await engine.updateSettings({ extractor: { enabled: false }, dreamer: { enabled: false } })
    const disabledRes = (await (await fetch(`${addr.url}/health`, {
      headers: { authorization: `Bearer ${server.token}` },
    })).json()) as { workerHealthy: boolean; workerWarnings: string[] }
    expect(disabledRes.workerHealthy).toBe(true)
    expect(disabledRes.workerWarnings).toEqual([])
  })

  it('streams initial connected event and change events on data revision bump via SSE /api/magic-memory/events', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'memory.db')
    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'cli' })
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(dir, 'daemon.token'),
      defaultCwd: dir,
      ssePollIntervalMs: 80,
      sseHeartbeatIntervalMs: 5_000,
      maxSseConnections: 2,
    })
    const addr = await server.start()
    cleanupTasks.push(async () => {
      await server.stop()
      engine.dispose()
    })

    // Unauthenticated SSE -> 401
    const unauthSse = await fetch(`${addr.url}/api/magic-memory/events`)
    expect(unauthSse.status).toBe(401)

    // Authenticated SSE receives connected -> write triggers change event with higher revision
    const streamText = await readSseUntil(
      `${addr.url}/api/magic-memory/events`,
      { authorization: `Bearer ${server.token}` },
      acc => acc.includes('event: change'),
      async () => {
        await callDaemonTool(
          { url: addr.url, token: server.token },
          {
            tool: 'ctx_memory',
            args: {
              action: 'write',
              cwd: dir,
              category: 'PROJECT_RULES',
              content: 'SSE change stream notifies UI panels whenever data_revision increments.',
            },
          },
        )
      },
    )

    expect(streamText).toContain('"type":"connected"')
    expect(streamText).toContain('event: change')
    expect(streamText).toContain('"type":"change"')

    const connectedMatch = /data: (\{"type":"connected"[^\n]+\})/.exec(streamText)
    const changeMatch = /event: change\ndata: (\{"type":"change"[^\n]+\})/.exec(streamText)
    expect(connectedMatch?.[1]).toBeTruthy()
    expect(changeMatch?.[1]).toBeTruthy()
    const connectedObj = JSON.parse(connectedMatch![1]!) as { revision: number }
    const changeObj = JSON.parse(changeMatch![1]!) as { revision: number; ts: number }
    expect(changeObj.revision).toBeGreaterThan(connectedObj.revision)
    expect(changeObj.ts).toBeGreaterThan(0)

    // Allow client disconnect cleanup to complete
    await new Promise(r => setTimeout(r, 80))
    expect(server.activeSseClientCount).toBe(0)

    // Cookie authentication also works on SSE and maxSseConnections (2) rejects 3rd with 503
    const uiResp = await fetch(`${addr.url}/?token=${server.token}`)
    const cookiePair = (uiResp.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const c1 = new AbortController()
    const c2 = new AbortController()
    const r1 = await fetch(`${addr.url}/api/magic-memory/events`, { headers: { cookie: cookiePair }, signal: c1.signal })
    const r2 = await fetch(`${addr.url}/api/magic-memory/events`, { headers: { authorization: `Bearer ${server.token}` }, signal: c2.signal })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(server.activeSseClientCount).toBe(2)

    const r3 = await fetch(`${addr.url}/api/magic-memory/events`, { headers: { authorization: `Bearer ${server.token}` } })
    expect(r3.status).toBe(503)

    c1.abort()
    c2.abort()
    await r1.body?.cancel().catch(() => undefined)
    await r2.body?.cancel().catch(() => undefined)
    await new Promise(r => setTimeout(r, 80))
    expect(server.activeSseClientCount).toBe(0)
  })

  it('caps concurrent MCP sessions via LRU eviction when maxMcpSessions is reached', async () => {
    const dir = createTempDir()
    tempDirs.push(dir)
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db') }, { defaultHarness: 'cli' })
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(dir, 'daemon.token'),
      maxMcpSessions: 2,
    })
    const addr = await server.start()
    cleanupTasks.push(async () => {
      await server.stop()
      engine.dispose()
    })

    const initSession = async (name: string): Promise<string> => {
      const resp = await fetch(`${addr.url}/mcp`, {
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
            clientInfo: { name, version: '0.1.0' },
          },
        }),
      })
      expect(resp.status).toBe(200)
      return resp.headers.get('mcp-session-id') ?? ''
    }

    const sid1 = await initSession('c1')
    await new Promise(r => setTimeout(r, 15))
    const sid2 = await initSession('c2')
    await new Promise(r => setTimeout(r, 15))
    expect(server.activeMcpSessionCount).toBe(2)

    // Opening 3rd session evicts oldest idle session (sid1)
    const sid3 = await initSession('c3')
    expect(sid3).toBeTruthy()
    expect(server.activeMcpSessionCount).toBe(2)

    const staleResp = await fetch(`${addr.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${server.token}`,
        'mcp-session-id': sid1,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(staleResp.status).toBe(404)

    const liveResp = await fetch(`${addr.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${server.token}`,
        'mcp-session-id': sid2,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(liveResp.status).toBe(200)
  })

  it('aborts slow HookSocketServer requests within timeout budget and computes POSIX fallback path under 96 bytes', async () => {
    if (process.platform === 'win32') return

    // 1. POSIX path resolution: short path stays in MAGIC_MEMORY_HOME, long path falls back to /tmp/mm-<uid>/mm-<hash8>.sock
    const shortHome = '/tmp/mm-short'
    expect(resolveDaemonHookSocketPath({ MAGIC_MEMORY_HOME: shortHome })).toBe('/tmp/mm-short/hook.sock')

    const longHome = `/tmp/${'a'.repeat(100)}`
    const resolvedLong = resolveDaemonHookSocketPath({ MAGIC_MEMORY_HOME: longHome })
    expect(Buffer.byteLength(resolvedLong, 'utf8')).toBeLessThan(MAX_UNIX_SUN_PATH_BYTES)
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : 0
    const expectedHash8 = computePosixSocketHash8(longHome)
    expect(resolvedLong).toBe(join('/tmp', `mm-${expectedUid}`, `mm-${expectedHash8}.sock`))

    // 2. Timeout fail-open with AbortSignal cancellation + coreVersion diagnostics
    const dir = createTempDir('mm-hook-to-')
    tempDirs.push(dir)
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db') }, { defaultHarness: 'agy' })
    const sockPath = join('/tmp', `mm-${expectedUid}`, `mm-to-${process.pid}-${Date.now()}.sock`)
    let receivedAborted = false
    const warnings: string[] = []

    const hookServer = new HookSocketServer({
      engine,
      socketPath: sockPath,
      requestTimeoutMs: 120,
      coreVersion: CORE_VERSION,
      logger: { warn: msg => warnings.push(msg) },
      hookHandler: (_payload, opts) =>
        new Promise(resolveHandler => {
          opts.signal?.addEventListener('abort', () => {
            receivedAborted = true
          })
          const t = setTimeout(() => resolveHandler({ injectSteps: [{ systemMessage: { systemMessage: 'late' } }] }), 3_000)
          t.unref?.()
        }),
    })
    cleanupTasks.push(async () => {
      await hookServer.stop()
      engine.dispose()
    })

    const boundPath = await hookServer.start()
    expect(boundPath).toBe(sockPath)

    const t0 = Date.now()
    const rawResp = await sendSocketFrame(
      sockPath,
      `${JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'conv-slow', lastUserInput: 'slow query' })}\n`,
    )
    const elapsedMs = Date.now() - t0
    expect(rawResp.trim()).toBe('{}')
    expect(elapsedMs).toBeLessThan(1_500)
    expect(receivedAborted).toBe(true)

    const status = hookServer.getStatus()
    expect(status.coreVersion).toBe(CORE_VERSION)
    expect(status.timedOutRequests).toBe(1)
    expect(warnings.some(w => w.includes(CORE_VERSION) && w.includes('timed out'))).toBe(true)

    // 3. Second HookSocketServer targeting same live socket fails cleanly and does NOT unlink owner's socket on stop()
    const conflicting = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(dir, 'daemon2.token'),
      hookSocketPath: sockPath,
      logger: { warn: () => undefined },
    })
    const conflictingAddr = await conflicting.start()
    cleanupTasks.push(() => conflicting.stop())

    expect(conflicting.hookSocketPath).toBeNull()
    expect(conflicting.hookSocketError).toContain('already owned by another live daemon')

    const healthWithErr = (await (await fetch(`${conflictingAddr.url}/health`, {
      headers: { authorization: `Bearer ${conflicting.token}` },
    })).json()) as { hookSocketPath: string | null; hookSocketError: string | null }
    expect(healthWithErr.hookSocketPath).toBeNull()
    expect(healthWithErr.hookSocketError).toContain('already owned')

    await conflicting.stop()
    expect(existsSync(sockPath)).toBe(true)
  })

  it('refuses to overwrite existing daemon.json when port is occupied and only deletes owned daemon.json on shutdown', async () => {
    const dir = createTempDir('mm-port-busy-')
    tempDirs.push(dir)
    const prevHome = process.env['MAGIC_MEMORY_HOME']
    process.env['MAGIC_MEMORY_HOME'] = dir
    cleanupTasks.push(() => {
      if (prevHome === undefined) delete process.env['MAGIC_MEMORY_HOME']
      else process.env['MAGIC_MEMORY_HOME'] = prevHome
    })

    // Occupy a loopback port
    const blocker = createNetServer()
    const occupiedPort = await new Promise<number>((resolvePort, rejectPort) => {
      blocker.once('error', rejectPort)
      blocker.listen(0, '127.0.0.1', () => {
        const info = blocker.address()
        resolvePort(typeof info === 'object' && info ? info.port : 0)
      })
    })
    cleanupTasks.push(async () => {
      await new Promise<void>(r => blocker.close(() => r()))
    })

    const statePath = join(dir, 'daemon.json')
    const sentinelState = JSON.stringify({ pid: 424242, host: '127.0.0.1', port: occupiedPort, dbPath: join(dir, 'memory.db') })
    writeFileSync(statePath, sentinelState, 'utf8')

    let stderrOut = ''
    const exitCode = await runCli(
      ['daemon', 'start', '--host', '127.0.0.1', '--port', String(occupiedPort), '--db', join(dir, 'memory.db')],
      { stderr: s => { stderrOut += s } },
    )
    expect(exitCode).toBe(1)
    expect(stderrOut).toContain('already in use')
    // Existing daemon.json was NOT overwritten or deleted
    expect(readFileSync(statePath, 'utf8')).toBe(sentinelState)

    // removeOwnedDaemonState deletes ONLY when pid matches
    expect(removeOwnedDaemonState(statePath, process.pid)).toBe(false)
    expect(existsSync(statePath)).toBe(true)
    expect(removeOwnedDaemonState(statePath, 424242)).toBe(true)
    expect(existsSync(statePath)).toBe(false)
  })

  it('blocks migrate-dsh-db.mjs when daemon is live, aborts on VACUUM INTO failure, and safely merges via ATTACH DATABASE when target exists', () => {
    const dir = createTempDir('mm-migrate-merge-')
    tempDirs.push(dir)
    const sourcePath = join(dir, 'legacy-dsh', 'memory.db')
    const targetPath = join(dir, 'shared-home', 'memory.db')
    const configPath = join(dir, 'shared-home', 'config.json')
    const backupsDir = join(dir, 'shared-home', 'backups')
    const daemonStatePath = join(dir, 'shared-home', 'daemon.json')
    mkdirSync(join(dir, 'legacy-dsh'), { recursive: true })
    mkdirSync(join(dir, 'shared-home'), { recursive: true })

    // Seed target DB with 1 shared project + 1 duplicate memory + 1 target-only memory
    const targetSeed = new MemoryEngine({ dbPath: targetPath }, { defaultHarness: 'agy' })
    targetSeed.upsertProject('proj-shared', 'SharedApp', '/tmp/shared-app')
    targetSeed.upsertProject('proj-target-only', 'TargetOnly', '/tmp/target-only')
    targetSeed.writeMemory({
      projectId: 'proj-shared',
      category: 'PROJECT_RULES',
      content: 'Always run pnpm typecheck before merging.',
      importance: 90,
      sourceHarness: 'agy',
    })
    targetSeed.writeMemory({
      projectId: 'proj-target-only',
      category: 'ARCHITECTURE',
      content: 'Target-only memory stored directly in shared home.',
      importance: 85,
      sourceHarness: 'agy',
    })
    targetSeed.dispose()

    // Seed source DB with the same duplicate memory + 1 source-only memory + 1 episode + 1 highlight
    const sourceSeed = new MemoryEngine({ dbPath: sourcePath }, { defaultHarness: 'dsh' })
    sourceSeed.upsertProject('proj-shared', 'SharedApp', '/tmp/shared-app')
    sourceSeed.upsertProject('proj-source-only', 'SourceOnly', '/tmp/source-only')
    sourceSeed.writeMemory({
      projectId: 'proj-shared',
      category: 'PROJECT_RULES',
      content: 'Always run pnpm typecheck before merging.',
      importance: 90,
      sourceHarness: 'dsh',
    })
    sourceSeed.writeMemory({
      projectId: 'proj-source-only',
      category: 'CONSTRAINTS',
      content: 'Source-only legacy DSH memory that must survive migration.',
      importance: 88,
      sourceHarness: 'dsh',
    })
    sourceSeed.recordEpisode({
      sessionId: 'sess-src-1',
      projectId: 'proj-source-only',
      startSeq: 1,
      endSeq: 4,
      title: 'Legacy DSH design session',
      summary: 'Discussed WAL snapshots and schema upgrades.',
      sourceHarness: 'dsh',
    })
    sourceSeed.recordSessionHighlight(
      'sess-src-1',
      'proj-source-only',
      1,
      'user',
      'Keep legacy DSH highlights intact during merge.',
      'dsh',
    )
    sourceSeed.dispose()

    // 1. Live daemon guard refuses hot migration (dryRun reports liveDaemonPid without throwing)
    writeFileSync(
      daemonStatePath,
      JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: 19456, dbPath: targetPath }),
      'utf8',
    )
    const dryBlocked = migrateDshDatabase({
      dryRun: true,
      sourcePath,
      targetPath,
      configPath,
      backupsDir,
      daemonStatePath,
    })
    expect(dryBlocked.liveDaemonPid).toBe(process.pid)
    expect(dryBlocked.actions.some(a => a.includes('BLOCKED'))).toBe(true)

    expect(() =>
      migrateDshDatabase({
        dryRun: false,
        sourcePath,
        targetPath,
        configPath,
        backupsDir,
        daemonStatePath,
      }),
    ).toThrow(/Refused hot database migration/)

    // Remove live daemon state file so migration can proceed
    rmSync(daemonStatePath, { force: true })

    // 2. Corrupt source causes VACUUM INTO to throw (no silent copyFileSync fallback)
    const corruptSource = join(dir, 'corrupt.db')
    writeFileSync(corruptSource, 'not-a-valid-sqlite-database-header', 'utf8')
    expect(() =>
      migrateDshDatabase({
        dryRun: false,
        sourcePath: corruptSource,
        targetPath: join(dir, 'corrupt-target.db'),
        configPath: join(dir, 'corrupt-config.json'),
        backupsDir,
      }),
    ).toThrow()

    // 3. Real merge into existing target preserves both sides, deduplicates overlapping hash, and keeps FTS consistent
    const merged = migrateDshDatabase({
      dryRun: false,
      sourcePath,
      targetPath,
      configPath,
      backupsDir,
    })
    expect(merged.mergedIntoExistingTarget).toBe(true)
    expect(merged.backupPath && existsSync(merged.backupPath)).toBe(true)
    expect(merged.targetBackupPath && existsSync(merged.targetBackupPath)).toBe(true)
    expect(merged.upgradedSchemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    expect(merged.mergeStats?.memoriesInserted).toBe(1)
    expect(merged.mergeStats?.memoriesDeduplicated).toBe(1)
    expect(merged.mergeStats?.episodesInserted).toBe(1)
    expect(merged.mergeStats?.highlightsInserted).toBe(1)

    const verifyEngine = new MemoryEngine({ dbPath: targetPath })
    cleanupTasks.push(() => verifyEngine.dispose())
    const sharedMems = verifyEngine.listMemories({ projectId: 'proj-shared' })
    expect(sharedMems).toHaveLength(1)
    expect(verifyEngine.listMemories({ projectId: 'proj-target-only' })).toHaveLength(1)
    expect(verifyEngine.listMemories({ projectId: 'proj-source-only' })).toHaveLength(1)
    expect(verifyEngine.listEpisodes('proj-source-only', 10)).toHaveLength(1)
    const doctor = verifyEngine.runDoctor()
    expect(doctor.ok).toBe(true)
    expect(doctor.ftsConsistent).toBe(true)

    // Verify target backup snapshot is intact and contains pre-merge state
    const preBackupDb = new DatabaseSync(merged.targetBackupPath!, { readOnly: true })
    try {
      const cnt = preBackupDb.prepare('SELECT COUNT(*) AS cnt FROM memories').get() as { cnt: number }
      expect(cnt.cnt).toBe(2)
    } finally {
      preBackupDb.close()
    }
  })

  it('preserves active memories over same-hash archived target rows and excludes archived rows from memory_fts during ATTACH merge', () => {
    const dir = createTempDir('mm-migrate-archived-')
    tempDirs.push(dir)
    const sourcePath = join(dir, 'legacy-dsh', 'memory.db')
    const targetPath = join(dir, 'shared-home', 'memory.db')
    const configPath = join(dir, 'shared-home', 'config.json')
    const backupsDir = join(dir, 'shared-home', 'backups')
    mkdirSync(join(dir, 'legacy-dsh'), { recursive: true })
    mkdirSync(join(dir, 'shared-home'), { recursive: true })

    // Target has: 1 active memory + 1 archived memory whose hash matches a live source memory
    const targetSeed = new MemoryEngine({ dbPath: targetPath }, { defaultHarness: 'agy' })
    targetSeed.upsertProject('proj-arch', 'ArchiveRepo', '/tmp/archive-repo')
    targetSeed.writeMemory({
      projectId: 'proj-arch',
      category: 'PROJECT_RULES',
      content: 'Target active baseline rule.',
      importance: 85,
      sourceHarness: 'agy',
    })
    const targetToArchive = targetSeed.writeMemory({
      projectId: 'proj-arch',
      category: 'CONSTRAINTS',
      content: 'Shared hash rule archived in target but active in source.',
      importance: 80,
      sourceHarness: 'agy',
    }).memory
    targetSeed.archiveMemory(targetToArchive.id, 'proj-arch', 'archived on target')
    targetSeed.dispose()

    // Source has: 1 active memory with same hash as target's archived row + 1 archived source-only memory
    const sourceSeed = new MemoryEngine({ dbPath: sourcePath }, { defaultHarness: 'dsh' })
    sourceSeed.upsertProject('proj-arch', 'ArchiveRepo', '/tmp/archive-repo')
    sourceSeed.writeMemory({
      projectId: 'proj-arch',
      category: 'CONSTRAINTS',
      content: 'Shared hash rule archived in target but active in source.',
      importance: 80,
      sourceHarness: 'dsh',
    })
    const sourceArchived = sourceSeed.writeMemory({
      projectId: 'proj-arch',
      category: 'ARCHITECTURE',
      content: 'Historical archived rule from legacy DSH database.',
      importance: 70,
      sourceHarness: 'dsh',
    }).memory
    sourceSeed.archiveMemory(sourceArchived.id, 'proj-arch', 'archived in legacy dsh')
    sourceSeed.dispose()

    const merged = migrateDshDatabase({
      dryRun: false,
      sourcePath,
      targetPath,
      configPath,
      backupsDir,
    })
    expect(merged.mergedIntoExistingTarget).toBe(true)
    expect(merged.mergeStats?.memoriesInserted).toBe(2)
    expect(merged.mergeStats?.memoriesDeduplicated).toBe(0)

    const verifyEngine = new MemoryEngine({ dbPath: targetPath })
    cleanupTasks.push(() => verifyEngine.dispose())

    // Active memories: target active + source active (NOT swallowed by target's archived same-hash row)
    const activeMems = verifyEngine.listMemories({ projectId: 'proj-arch', status: 'active' })
    expect(activeMems).toHaveLength(2)
    expect(activeMems.some(m => m.content === 'Shared hash rule archived in target but active in source.')).toBe(true)

    // Archived memories: target archived + source archived
    const archivedMems = verifyEngine.listMemories({ projectId: 'proj-arch', status: 'archived' })
    expect(archivedMems).toHaveLength(2)
    expect(archivedMems.some(m => m.content === 'Historical archived rule from legacy DSH database.')).toBe(true)

    // FTS5 count MUST match active count exactly (zero archived rows indexed, zero doctor warnings)
    const ftsRow = verifyEngine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM memory_fts').get() as { cnt: number }
    expect(ftsRow.cnt).toBe(2)
    const doctor = verifyEngine.runDoctor()
    expect(doctor.ok).toBe(true)
    expect(doctor.ftsConsistent).toBe(true)
    expect(doctor.warnings).toEqual([])
  })

  it('deploys AGY plugin assets atomically and emits restart reminders when a live daemon is detected', () => {
    const dir = createTempDir('mm-install-atomic-')
    tempDirs.push(dir)
    const srcDir = join(dir, 'src-agy')
    const dstDir = join(dir, 'dst-agy')
    const runtimeDir = join(dir, 'runtime')
    const backupsDir = join(dir, 'backups')
    const sharedHome = join(dir, 'shared-home')

    mkdirSync(join(srcDir, 'dist'), { recursive: true })
    mkdirSync(join(dstDir, 'dist'), { recursive: true })
    mkdirSync(sharedHome, { recursive: true })

    writeFileSync(join(srcDir, 'plugin.json'), JSON.stringify({ name: 'magic-memory', version: '0.2.0' }), 'utf8')
    writeFileSync(join(srcDir, 'dist', 'hook-agy.mjs'), '// v2 hook\n', 'utf8')
    writeFileSync(join(srcDir, 'dist', 'hook-agy-fast'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]))

    // Pre-populate destination with older file and stale junk that should be pruned after atomic swap
    writeFileSync(join(dstDir, 'dist', 'hook-agy.mjs'), '// v1 hook\n', 'utf8')
    writeFileSync(join(dstDir, 'dist', 'obsolete.mjs'), '// obsolete\n', 'utf8')
    writeFileSync(
      join(sharedHome, 'daemon.json'),
      JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: 19456, version: '0.1.9', startedAt: Date.now() - 60_000 }),
      'utf8',
    )

    const res = installAgyPlugin({
      dryRun: false,
      sourceDir: srcDir,
      targetDir: dstDir,
      runtimeDir,
      backupsDir,
      sharedHome,
    })

    expect(readFileSync(join(dstDir, 'dist', 'hook-agy.mjs'), 'utf8')).toBe('// v2 hook\n')
    expect(existsSync(join(dstDir, 'dist', 'obsolete.mjs'))).toBe(false)
    expect(existsSync(join(runtimeDir, 'hook-agy-fast'))).toBe(true)
    expect(readdirSync(join(dstDir, 'dist')).some(f => f.includes('.tmp.'))).toBe(false)
    expect(readdirSync(runtimeDir).some(f => f.includes('.tmp.'))).toBe(false)

    // Restart reminder detected live daemon without killing it
    expect(res.restartRequired).toBe(true)
    expect(res.runningDaemon?.pid).toBe(process.pid)
    expect(res.runningDaemon?.versionMismatch).toBe(true)
    expect(res.restartReminders.length).toBeGreaterThanOrEqual(1)
    expect(res.restartReminders[0]).toContain(String(process.pid))
  })
})
