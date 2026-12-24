import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { MemoryEngine, dispatchMagicMemoryAction } from '@magic-memory/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as magicMemoryPlugin from '../src/index.js'
import { dispatchMagicMemoryRpc } from '../src/rpc/bridge.js'
import { detectLegacyDshDbWarning, resolveDshDbPath } from '../src/service/memory-service.js'

const contexts: Context[] = []
const tempDirs: string[] = []

function makeTempDir(prefix = 'dmm-dsh-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (contexts.length > 0) {
    contexts.pop()!.fiber.dispose()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Cordis Multi-Mode Integration (Full Web/Desktop vs Minimal Headless/ACP/SDK + Disposal)', () => {
  it('mounts cleanly on real Cordis + real DSH Tools & SystemPrompt in Minimal Headless/ACP/SDK mode and delegates to unified memory-tools', async () => {
    const ctx = new Context()
    contexts.push(ctx)

    // Mount real DSH ToolsService and a minimal sessions stub (Headless/ACP/SDK minimal profile)
    ctx.plugin(SystemPrompt)
    ctx.plugin(ToolsService)
    ctx.provide('sessions' as never, {
      get: () => undefined,
    } as never)

    const fork = ctx.plugin(magicMemoryPlugin, {
      dbPath: ':memory:',
      dreamer: { enabled: false },
    })

    await new Promise(r => setTimeout(r, 20))

    // Verify MagicMemoryService is mounted on ctx.magicMemory
    expect(ctx.magicMemory).toBeDefined()
    expect(ctx.magicMemory.storage.isClosed()).toBe(false)

    // Verify Route-B model tools (`ctx_memory`, `ctx_search`) are registered and retired `ctx_note` is absent
    const registeredTools = ctx.tools.definitions()
    const toolNames = registeredTools.map(t => t.name)
    expect(toolNames).toEqual(expect.arrayContaining(['ctx_memory', 'ctx_search']))
    expect(toolNames).not.toContain('ctx_note')
    expect(ctx.tools.schemas().map(s => s.name)).toEqual(
      expect.arrayContaining(['ctx_memory', 'ctx_search']),
    )

    // Execute real `ctx_memory` write -> `ctx_search` (with display_name fallback & min_score=0.34) -> cross-project mutation by id
    const memTool = ctx.tools.get('ctx_memory')!
    const searchTool = ctx.tools.get('ctx_search')!
    const execCtx = { signal: new AbortController().signal } as never

    ctx.magicMemory.upsertProject('proj-alpha', 'AlphaRepo', '/tmp/alpha-repo')
    const writeRes = (await memTool.execute(
      {
        action: 'write',
        project_id: 'alpharepo', // case-insensitive display_name fallback
        category: 'ARCHITECTURE',
        content: 'Plugin uses zero-dependency node:sqlite across macOS, Windows, and Linux.',
        importance: 90,
      },
      execCtx,
    )) as { ok: boolean; action: string; memory: { id: number; projectId: string; sourceHarness: string } }
    expect(writeRes.ok).toBe(true)
    expect(writeRes.action).toBe('created')
    expect(writeRes.memory.projectId).toBe('proj-alpha')
    expect(writeRes.memory.sourceHarness).toBe('dsh')

    const searchRes = (await searchTool.execute(
      { query: 'zero-dependency sqlite', project_id: 'alpharepo', sources: ['memory'], include_visible: true },
      execCtx,
    )) as { ok: boolean; hits: { score: number }[] }
    expect(searchRes.ok).toBe(true)
    expect(searchRes.hits.length).toBeGreaterThanOrEqual(1)
    expect(searchRes.hits.every(h => h.score >= 0.34)).toBe(true)

    // Cross-project update without matching project_id or cross_project=true is refused by default
    const blockedUpdateRes = (await memTool.execute(
      {
        action: 'update',
        id: writeRes.memory.id,
        importance: 95,
      },
      execCtx,
    )) as { ok: boolean; error?: string }
    expect(blockedUpdateRes.ok).toBe(false)
    expect(blockedUpdateRes.error).toMatch(/Cross-project mutation refused/i)

    // Explicit cross_project=true authorizes updating the memory owned by another project
    const updateRes = (await memTool.execute(
      {
        action: 'update',
        id: writeRes.memory.id,
        importance: 95,
        cross_project: true,
      },
      execCtx,
    )) as { ok: boolean; memory: { id: number; importance: number; projectId: string } }
    expect(updateRes.ok).toBe(true)
    expect(updateRes.memory.projectId).toBe('proj-alpha')
    expect(updateRes.memory.importance).toBe(95)

    // Clean disposal MUST close SQLite DB, abort lifecycle signal, and unregister all tools
    const serviceRef = ctx.magicMemory
    fork.dispose()
    await new Promise(r => setTimeout(r, 15))
    expect(serviceRef.storage.isClosed()).toBe(true)
    expect(serviceRef.getLifecycleSignal().aborted).toBe(true)
    expect(ctx.tools.get('ctx_memory')).toBeUndefined()
    expect(ctx.tools.get('ctx_search')).toBeUndefined()
  })

  it('registers all 5 slash commands and /api/dsh-magic-memory fetch route when Full Web/Desktop services are present (never rpc.intercept)', async () => {
    const ctx = new Context()
    contexts.push(ctx)

    ctx.plugin(SystemPrompt)
    ctx.plugin(ToolsService)
    ctx.provide('sessions' as never, { get: () => undefined } as never)

    const registeredCommands = new Map<string, { handler: (inv: unknown) => Promise<unknown> }>()
    let commandsDisposed = 0
    ctx.provide('commands' as never, {
      register(def: { name: string; handler: (inv: unknown) => Promise<unknown> }) {
        registeredCommands.set(def.name, def)
        return () => {
          registeredCommands.delete(def.name)
          commandsDisposed += 1
        }
      },
    } as never)

    let fetchRoute: {
      path: string
      methods: readonly string[]
      requestBody: string
      fetch: (req: Request) => Promise<Response>
    } | null = null
    let rpcDisposed = false
    let interceptCalled = false
    ctx.provide('connection' as never, {
      rpc: {
        intercept() {
          interceptCalled = true
          throw new Error('Plugins must NEVER call connection.rpc.intercept(/api)!')
        },
      },
      fetch: {
        register(route: {
          path: string
          methods: readonly string[]
          requestBody: string
          fetch: (req: Request) => Promise<Response>
        }) {
          expect(route.path).toBe('/api/dsh-magic-memory')
          expect(route.methods).toEqual(['POST'])
          expect(route.requestBody).toBe('buffered')
          fetchRoute = route
          return async () => {
            rpcDisposed = true
            fetchRoute = null
          }
        },
      },
    } as never)

    const fork = ctx.plugin(magicMemoryPlugin, {
      dbPath: ':memory:',
      dreamer: { enabled: false },
    })

    await new Promise(r => setTimeout(r, 20))

    // Verify all 5 slash commands registered
    expect(Array.from(registeredCommands.keys())).toEqual(
      expect.arrayContaining(['ctx-status', 'ctx-extract', 'ctx-dream', 'ctx-sync', 'ctx-memory']),
    )

    // Write a memory via service and verify /ctx-status, /ctx-dream housekeep, /ctx-sync, /ctx-memory doctor & RPC
    const fakeAgent = {
      session: { id: 'cmd-sess-1', header: { id: 'cmd-sess-1', cwd: '/tmp/cmd-proj', origin: 'user' } },
    }
    const proj = await ctx.magicMemory.resolveAndRegisterProject('/tmp/cmd-proj')
    const written = ctx.magicMemory.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Never commit .env files to git',
      importance: 90,
    })
    expect(written.memory.sourceHarness).toBe('dsh')

    const statusCmdRes = (await registeredCommands.get('ctx-status')!.handler({
      agent: fakeAgent,
      rawInput: '',
      signal: new AbortController().signal,
    })) as { kind: string; text: string }
    expect(statusCmdRes.kind).toBe('success')
    expect(statusCmdRes.text).toContain('Magic Memory')

    const dreamHousekeepRes = (await registeredCommands.get('ctx-dream')!.handler({
      agent: fakeAgent,
      rawInput: 'housekeep',
      signal: new AbortController().signal,
    })) as { kind: string; text: string }
    expect(dreamHousekeepRes.kind).toBe('success')
    expect(dreamHousekeepRes.text).toContain('housekeep')

    const invalidDreamRes = (await registeredCommands.get('ctx-dream')!.handler({
      agent: fakeAgent,
      rawInput: 'map-memories',
      signal: new AbortController().signal,
    })) as { kind: string; text: string }
    expect(invalidDreamRes.kind).toBe('error')
    expect(invalidDreamRes.text).toContain('housekeep, curate')

    const syncCmdRes = (await registeredCommands.get('ctx-sync')!.handler({
      agent: fakeAgent,
      rawInput: '',
      signal: new AbortController().signal,
    })) as { kind: string; text: string }
    expect(syncCmdRes.kind).toBe('success')
    expect(syncCmdRes.text).toContain('re-anchor')

    const doctorCmdRes = (await registeredCommands.get('ctx-memory')!.handler({
      agent: fakeAgent,
      rawInput: 'doctor',
      signal: new AbortController().signal,
    })) as { kind: string; text: string }
    expect(doctorCmdRes.kind).toBe('success')
    expect(doctorCmdRes.text).toContain('HEALTHY')

    // Invoke /api/dsh-magic-memory Fetch route directly & confirm rpc.intercept was NEVER touched
    expect(interceptCalled).toBe(false)
    expect(fetchRoute).not.toBeNull()
    const httpRes = await fetchRoute!.fetch(
      new Request('http://localhost/api/dsh-magic-memory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'overview', payload: { projectId: proj.projectId, sessionId: 'cmd-sess-1' } }),
      }),
    )
    expect(httpRes.status).toBe(200)
    const rpcRes = (await httpRes.json()) as { ok: boolean; value: { overview: { activeMemoryCount: number } } }
    expect(rpcRes.ok).toBe(true)
    expect(rpcRes.value.overview.activeMemoryCount).toBe(1)

    // Dispose cleans up commands, RPC bridge, and SQLite DB
    fork.dispose()
    await new Promise(r => setTimeout(r, 15))
    expect(commandsDisposed).toBe(5)
    expect(rpcDisposed).toBe(true)
  })

  it('supports llm & subagentPolicy in Cordis Schema, tolerates legacy keys, and reacts live to .volatile() updates', async () => {
    // 1. Validate Config Schema includes llm & subagentPolicy and tolerates saved legacy DSH keys without throwing
    const parsedLegacy = magicMemoryPlugin.Config({
      deltaBudgetTokens: 800,
      maxMemoryChars: 1500,
      includeSubagents: 'full',
      extractor: { enabled: true, triggerTokens: 12_000, onCompaction: true, autoPromote: true },
      dreamer: { enabled: false, separateModel: true, taskIntervalsMinutes: { curate: 360 } },
      llm: { mode: 'cli-fallback', acpModel: 'gemini-4-hydrogen-low', endpoint: 'https://llm.example.test/v1' },
    }) as unknown as {
      subagentPolicy: { get(): string }
      llm: { get(): { mode: string; acpModel: string; endpoint: string } }
    }
    expect(parsedLegacy.subagentPolicy.get()).toBe('search-only')
    expect(parsedLegacy.llm.get().mode).toBe('host-or-http')
    expect(parsedLegacy.llm.get().acpModel).toBe('gemini-4-hydrogen-low')
    expect(parsedLegacy.llm.get().endpoint).toBe('https://llm.example.test/v1')

    // 2. Verify live Cordis fork.update hot-reload
    const ctx = new Context()
    contexts.push(ctx)
    ctx.plugin(SystemPrompt)
    ctx.plugin(ToolsService)
    ctx.provide('sessions' as never, { get: () => undefined } as never)

    const baseCfg = { dbPath: ':memory:', enabled: true, dreamer: { enabled: false } }
    const fork = ctx.plugin(magicMemoryPlugin, baseCfg)
    await new Promise(r => setTimeout(r, 20))

    expect(ctx.magicMemory.getConfig().enabled).toBe(true)

    await fork.update({ ...baseCfg, enabled: false })
    await new Promise(r => setTimeout(r, 20))
    expect(ctx.magicMemory.getConfig().enabled).toBe(false)

    // Tool immediately honors paused state
    const memTool = ctx.tools.get('ctx_memory')!
    const pausedRes = (await memTool.execute(
      { action: 'list' },
      { signal: new AbortController().signal } as never,
    )) as { ok: boolean; error?: string }
    expect(pausedRes.ok).toBe(false)
    expect(pausedRes.error).toMatch(/disabled/i)

    // 3. Verify in-place Volatile<T> cell mutation (DSH Settings hot-reload without restart)
    let liveEnabled = true
    const standaloneCtx = new Context()
    contexts.push(standaloneCtx)
    const liveService = new magicMemoryPlugin.MagicMemoryService(standaloneCtx, {
      dbPath: ':memory:',
      enabled: { get: () => liveEnabled } as never,
    })
    expect(liveService.getConfig().enabled).toBe(true)
    liveEnabled = false
    expect(liveService.getConfig().enabled).toBe(false)
  })

  it('converges default DSH DB path onto shared ~/.magic-memory/memory.db and warns when legacy $DSH_HOME DB coexists', () => {
    const sharedHome = makeTempDir('dmm-shared-home-')
    const dshHome = makeTempDir('dmm-dsh-home-')
    const customDb = join(makeTempDir('dmm-custom-'), 'custom.db')
    const sharedDb = join(sharedHome, 'memory.db')
    const legacyDshDb = join(dshHome, 'magic-memory', 'memory.db')

    // 1. Explicit :memory: always stays :memory:
    expect(
      resolveDshDbPath(':memory:', { MAGIC_MEMORY_DB: sharedDb, MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome }),
    ).toBe(':memory:')

    // 2. MAGIC_MEMORY_DB overrides empty or default DSH dbPath
    expect(
      resolveDshDbPath('', { MAGIC_MEMORY_DB: sharedDb, MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome }),
    ).toBe(resolve(sharedDb))
    expect(
      resolveDshDbPath(legacyDshDb, {
        MAGIC_MEMORY_DB: sharedDb,
        MAGIC_MEMORY_HOME: sharedHome,
        DSH_HOME: dshHome,
      }),
    ).toBe(resolve(sharedDb))

    // 3. Even when shared config and shared DB file do NOT exist yet, empty & default DSH paths converge to shared DB
    expect(resolveDshDbPath('', { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(sharedDb))
    expect(resolveDshDbPath(legacyDshDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(sharedDb))
    expect(resolveDshDbPath(customDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(customDb))

    // 4. When legacy $DSH_HOME/magic-memory/memory.db does not exist -> no legacy warning
    expect(detectLegacyDshDbWarning('', sharedDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBeNull()

    // 5. When legacy $DSH_HOME/magic-memory/memory.db exists alongside shared DB -> emits prominent migration warning
    mkdirSync(join(dshHome, 'magic-memory'), { recursive: true })
    writeFileSync(legacyDshDb, 'legacy-placeholder', 'utf8')
    const warning = detectLegacyDshDbWarning('', sharedDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })
    expect(warning).toContain('pnpm migrate:dsh-db')
    expect(warning).toContain(legacyDshDb)

    // Mounting MagicMemoryService auto-creates the shared DB and logs the legacy warning via ctx.logger.warn
    const warnSpy = vi.fn()
    const ctx = new Context()
    contexts.push(ctx)
    ;(ctx as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger = { warn: warnSpy }

    const sharedSubHome = join(makeTempDir('dmm-auto-create-'), 'nested-mm-home')
    const svc = new magicMemoryPlugin.MagicMemoryService(
      ctx,
      { dbPath: '' },
      { env: { MAGIC_MEMORY_HOME: sharedSubHome, DSH_HOME: dshHome }, enableDaemonProxy: false },
    )
    expect(svc.storage.path).toBe(join(sharedSubHome, 'memory.db'))
    expect(existsSync(svc.storage.path)).toBe(true)
    expect(svc.legacyDbWarning).toContain('pnpm migrate:dsh-db')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('pnpm migrate:dsh-db'))

    // 6. Explicit shared ~/.magic-memory/config.json#dbPath continues to be respected
    const altSharedDb = join(makeTempDir('dmm-alt-shared-'), 'alt-shared.db')
    writeFileSync(join(sharedHome, 'config.json'), JSON.stringify({ dbPath: altSharedDb }), 'utf8')
    expect(resolveDshDbPath('', { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(altSharedDb))
    expect(resolveDshDbPath(legacyDshDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(altSharedDb))
    expect(resolveDshDbPath(customDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(customDb))
  })

  it('proxies DSH write RPCs to an online same-DB daemon and falls back cleanly when daemon is offline', async () => {
    const dir = makeTempDir('dmm-dsh-route-a-')
    const dbPath = join(dir, 'memory.db')
    const statePath = join(dir, 'daemon.json')
    const tokenPath = join(dir, 'daemon.token')
    const token = 'c'.repeat(32)
    writeFileSync(tokenPath, `${token}\n`, 'utf8')

    const daemonEngine = new MemoryEngine({ dbPath }, { defaultHarness: 'cli' })
    const proxiedOps: Array<{ op: string; defaultHarness?: unknown }> = []

    const mockDaemon = createServer((req, res) => {
      if (req.headers['authorization'] !== `Bearer ${token}`) {
        res.writeHead(401)
        res.end()
        return
      }
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          status: 'ok',
          schemaVersion: daemonEngine.storage.schemaVersion,
          version: '0.3.0',
          coreVersion: '0.3.0',
          pid: process.ppid,
          dbPath,
          workerHealthy: true,
          workerWarnings: [],
        }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/magic-memory') {
        const chunks: Buffer[] = []
        req.on('data', c => chunks.push(Buffer.from(c)))
        req.on('end', () => {
          void (async () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
            const op = String(body['op'] ?? '')
            proxiedOps.push({ op, defaultHarness: body['defaultHarness'] })
            const envelope = await dispatchMagicMemoryAction(
              daemonEngine,
              op,
              body['payload'] ?? {},
              new AbortController().signal,
              { defaultHarness: (body['defaultHarness'] as 'dsh' | undefined) ?? 'dsh' },
            )
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(envelope))
          })()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(r => mockDaemon.listen(0, '127.0.0.1', () => r()))
    let daemonClosed = false
    const closeDaemon = async () => {
      if (daemonClosed) return
      daemonClosed = true
      await new Promise<void>(r => mockDaemon.close(() => r()))
    }

    try {
      const port = (mockDaemon.address() as AddressInfo).port
      writeFileSync(
        statePath,
        JSON.stringify({ pid: process.ppid, host: '127.0.0.1', port, dbPath, version: '0.3.0' }),
        'utf8',
      )

      const warnSpy = vi.fn()
      const ctx = new Context()
      contexts.push(ctx)
      ;(ctx as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger = { warn: warnSpy }

      const service = new magicMemoryPlugin.MagicMemoryService(
        ctx,
        { dbPath },
        { daemonStatePath: statePath, daemonTokenPath: tokenPath, daemonProbeCacheTtlMs: 20 },
      )
      const proj = await service.resolveAndRegisterProject(dir)

      // Write RPC routes through daemon single writer
      const createRes = await dispatchMagicMemoryRpc(
        ctx,
        service,
        'memories.create',
        { projectId: proj.projectId, category: 'ARCHITECTURE', content: 'DSH write proxied via daemon single writer.' },
        new AbortController().signal,
      )
      expect(createRes.ok).toBe(true)
      expect(proxiedOps).toEqual([{ op: 'memories.create', defaultHarness: 'dsh' }])

      // Read RPC stays local (not sent to daemon)
      const overviewRes = await dispatchMagicMemoryRpc(
        ctx,
        service,
        'overview',
        { projectId: proj.projectId },
        new AbortController().signal,
      )
      expect(overviewRes.ok).toBe(true)
      expect(proxiedOps).toHaveLength(1)

      // Daemon stops -> next write RPC warns and falls back smoothly to local engine
      await closeDaemon()
      const fallbackRes = await dispatchMagicMemoryRpc(
        ctx,
        service,
        'memories.create',
        { projectId: proj.projectId, category: 'CONSTRAINTS', content: 'DSH offline fallback write succeeds locally.' },
        new AbortController().signal,
      )
      expect(fallbackRes.ok).toBe(true)
      expect(service.listMemories({ projectId: proj.projectId })).toHaveLength(2)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('daemon proxy unavailable'),
        'memories.create',
        expect.any(String),
      )
    } finally {
      await closeDaemon()
      daemonEngine.dispose()
    }
  })

  it('falls back to HttpOpenAiLlmAdapter when ctx.llm is absent and standalone HTTP LLM is configured', async () => {
    const ctx = new Context()
    contexts.push(ctx)

    let fetchedUrl = ''
    const service = new magicMemoryPlugin.MagicMemoryService(
      ctx,
      {
        dbPath: ':memory:',
        llm: {
          mode: 'host-or-http',
          endpoint: 'https://llm.example.test/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-mock-key',
          apiKeyEnv: 'OPENAI_API_KEY',
          timeoutMs: 10_000,
        },
      },
      {
        fetchImpl: (async (input: string) => {
          fetchedUrl = String(input)
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }),
            text: async () => JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }),
          }
        }) as never,
      },
    )

    const testRes = await service.testLlmRoute()
    expect(testRes.ok).toBe(true)
    expect(testRes.route).toEqual({ provider: 'http', model: 'deepseek-chat' })
    expect(fetchedUrl).toBe('https://llm.example.test/v1/chat/completions')
  })
})
