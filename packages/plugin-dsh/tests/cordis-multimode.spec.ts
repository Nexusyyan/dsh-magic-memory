import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import * as magicMemoryPlugin from '../src/index.js'
import { resolveDshDbPath } from '../src/service/memory-service.js'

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
  it('mounts cleanly on real Cordis + real DSH Tools & SystemPrompt in Minimal Headless/ACP/SDK mode (no commands/connection/cwd)', async () => {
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

    // Verify all 3 model tools are registered in real DSH ToolsService and export valid ToolSchemas
    const registeredTools = ctx.tools.definitions()
    const toolNames = registeredTools.map(t => t.name)
    expect(toolNames).toEqual(expect.arrayContaining(['ctx_memory', 'ctx_search', 'ctx_note']))
    expect(ctx.tools.schemas().map(s => s.name)).toEqual(
      expect.arrayContaining(['ctx_memory', 'ctx_search', 'ctx_note']),
    )

    // Execute real `ctx_memory` write -> `ctx_search` -> `ctx_note` directly through tool definitions
    const memTool = ctx.tools.get('ctx_memory')!
    const searchTool = ctx.tools.get('ctx_search')!
    const noteTool = ctx.tools.get('ctx_note')!
    const execCtx = { signal: new AbortController().signal } as never

    const writeRes = (await memTool.execute(
      {
        action: 'write',
        category: 'ARCHITECTURE',
        content: 'Plugin uses zero-dependency node:sqlite across macOS, Windows, and Linux.',
        importance: 90,
      },
      execCtx,
    )) as { ok: boolean; action: string; memory: { sourceHarness: string } }
    expect(writeRes.ok).toBe(true)
    expect(writeRes.action).toBe('created')
    expect(writeRes.memory.sourceHarness).toBe('dsh')

    const searchRes = (await searchTool.execute(
      { query: 'zero-dependency sqlite', sources: ['memory'], include_visible: true },
      execCtx,
    )) as { ok: boolean; hits: unknown[] }
    expect(searchRes.ok).toBe(true)
    expect(searchRes.hits.length).toBeGreaterThanOrEqual(1)

    const noteRes = (await noteTool.execute(
      { action: 'add', title: 'Smoke Test Note', content: 'Check WAL cleanup on shutdown.' },
      execCtx,
    )) as { ok: boolean; note: { title: string } }
    expect(noteRes.ok).toBe(true)
    expect(noteRes.note.title).toBe('Smoke Test Note')

    // Clean disposal MUST close SQLite DB, abort lifecycle signal, and unregister all 3 tools
    const serviceRef = ctx.magicMemory
    fork.dispose()
    await new Promise(r => setTimeout(r, 15))
    expect(serviceRef.storage.isClosed()).toBe(true)
    expect(serviceRef.getLifecycleSignal().aborted).toBe(true)
    expect(ctx.tools.get('ctx_memory')).toBeUndefined()
    expect(ctx.tools.get('ctx_search')).toBeUndefined()
    expect(ctx.tools.get('ctx_note')).toBeUndefined()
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

    // Write a memory via service and verify /ctx-status + /ctx-memory doctor + /api/dsh-magic-memory overview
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

  it('reacts immediately to Schemastery .volatile() live config updates via Cordis fork.update and in-place Volatile cells', async () => {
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

    // Also verify in-place Volatile<T> cell mutation (DSH Settings hot-reload without restart)
    let liveAutoSearch = true
    const standaloneCtx = new Context()
    contexts.push(standaloneCtx)
    const liveService = new magicMemoryPlugin.MagicMemoryService(standaloneCtx, {
      dbPath: ':memory:',
      enabled: { get: () => liveAutoSearch } as never,
    })
    expect(liveService.getConfig().enabled).toBe(true)
    liveAutoSearch = false
    expect(liveService.getConfig().enabled).toBe(false)
  })

  it('resolves shared DB path seamlessly across MAGIC_MEMORY_DB, ~/.magic-memory/config.json, and $DSH_HOME fallback', () => {
    const sharedHome = makeTempDir('dmm-shared-home-')
    const dshHome = makeTempDir('dmm-dsh-home-')
    const customDb = join(makeTempDir('dmm-custom-'), 'custom.db')
    const sharedDb = join(sharedHome, 'memory.db')

    // 1. Explicit :memory: always stays :memory:
    expect(
      resolveDshDbPath(':memory:', { MAGIC_MEMORY_DB: sharedDb, MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome }),
    ).toBe(':memory:')

    // 2. MAGIC_MEMORY_DB overrides empty or default DSH dbPath
    expect(
      resolveDshDbPath('', { MAGIC_MEMORY_DB: sharedDb, MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome }),
    ).toBe(resolve(sharedDb))
    expect(
      resolveDshDbPath(join(dshHome, 'magic-memory', 'memory.db'), {
        MAGIC_MEMORY_DB: sharedDb,
        MAGIC_MEMORY_HOME: sharedHome,
        DSH_HOME: dshHome,
      }),
    ).toBe(resolve(sharedDb))

    // 3. When shared config is absent and config.dbPath is empty -> falls back to $DSH_HOME/magic-memory/memory.db
    expect(resolveDshDbPath('', { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(
      join(resolve(dshHome), 'magic-memory', 'memory.db'),
    )

    // 4. When ~/.magic-memory/config.json defines dbPath -> empty config.dbPath & default cordis.patch.yml path both follow shared DB,
    //    while explicit custom paths remain untouched
    writeFileSync(join(sharedHome, 'config.json'), JSON.stringify({ dbPath: sharedDb }), 'utf8')
    expect(resolveDshDbPath('', { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(sharedDb))
    expect(
      resolveDshDbPath(join(dshHome, 'magic-memory', 'memory.db'), {
        MAGIC_MEMORY_HOME: sharedHome,
        DSH_HOME: dshHome,
      }),
    ).toBe(resolve(sharedDb))
    expect(resolveDshDbPath(customDb, { MAGIC_MEMORY_HOME: sharedHome, DSH_HOME: dshHome })).toBe(resolve(customDb))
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
