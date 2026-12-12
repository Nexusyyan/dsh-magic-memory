import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ALL_PROJECTS_SCOPE, GLOBAL_PROJECT_ID, QUEUE_WORKER_LEASE_KEY, type AuxiliaryLlmAdapter } from '@magic-memory/core'
import {
  DEFAULT_MCP_SEARCH_MIN_SCORE,
  MAGIC_MEMORY_APP_URI,
  MCP_APP_MIME_TYPE,
  createMagicMemoryMcpServer,
  isLocalDaemonRunning,
  resolveMcpMinScore,
} from '../src/mcp-agy.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const mcpBundlePath = resolve(pkgRoot, 'dist/mcp-agy.mjs')
const builtHtmlPath = resolve(pkgRoot, 'dist/mcp-app.html')

const tempDirs: string[] = []
const disposers: Array<() => Promise<void>> = []

function makeTempDir(prefix = 'mm-agy-mcp-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMockLlmAdapter(xmlResponse: string): AuxiliaryLlmAdapter {
  return {
    name: 'mock-llm',
    async listAvailableModels() {
      return [{ provider: 'mock', providerName: 'Mock', id: 'mock-flash', name: 'Mock Flash' }]
    },
    async resolveRoute() {
      return { provider: 'mock', model: 'mock-flash' }
    },
    async complete() {
      return { ok: true, text: xmlResponse, route: { provider: 'mock', model: 'mock-flash' } }
    },
  }
}

afterEach(async () => {
  while (disposers.length > 0) {
    const fn = disposers.pop()
    if (fn) await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('AGY MCP Server & MCP App (src/mcp-agy.ts + dist/mcp-agy.mjs)', () => {
  it('exposes all required tools, open_magic_memory entrypoints _meta, app-only magic_memory_rpc, and valid self-contained MCP App resource', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'memory.db')

    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlPath: builtHtmlPath,
      enableBackgroundLoop: false,
      defaultCwd: dir,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-client', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    // 1. Verify tools/list & exact MCP App metadata
    const toolsRes = await client.listTools()
    const byName = new Map(toolsRes.tools.map(t => [t.name, t]))

    for (const expected of [
      'ctx_memory',
      'ctx_search',
      'ctx_status',
      'ctx_extract',
      'ctx_dream',
      'open_magic_memory',
      'magic_memory_rpc',
    ]) {
      expect(byName.has(expected), `missing tool ${expected}`).toBe(true)
    }
    expect(byName.has('ctx_note')).toBe(false)

    const openTool = byName.get('open_magic_memory') as Record<string, unknown>
    expect(openTool['_meta']).toEqual({
      ui: { resourceUri: MAGIC_MEMORY_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Magic Memory' },
          { type: 'global', title: 'Magic Memory' },
        ],
      },
    })

    const rpcTool = byName.get('magic_memory_rpc') as Record<string, unknown>
    expect(rpcTool['_meta']).toEqual({
      ui: { visibility: ['app'] },
    })

    // 2. Entrypoint launch with empty `{}` arguments MUST succeed
    const openRes = await client.callTool({ name: 'open_magic_memory', arguments: {} })
    expect(openRes.isError).not.toBe(true)
    expect(openRes.structuredContent).toBeTruthy()
    expect((openRes.structuredContent as Record<string, unknown>)['projectId']).toBeTruthy()

    // 3. Verify UI Resource listing, MIME type, _meta.ui.prefersBorder, and self-contained HTML compliance
    const resourcesRes = await client.listResources()
    const appResource = resourcesRes.resources.find(r => r.uri === MAGIC_MEMORY_APP_URI) as
      | (Record<string, unknown> & { uri: string; mimeType?: string })
      | undefined
    expect(appResource).toBeTruthy()
    expect(appResource?.mimeType).toBe(MCP_APP_MIME_TYPE)
    expect(appResource?.['_meta']).toEqual({ ui: { prefersBorder: false } })

    const readRes = await client.readResource({ uri: MAGIC_MEMORY_APP_URI })
    expect(readRes.contents).toHaveLength(1)
    const item = readRes.contents[0] as { uri: string; mimeType?: string; text?: string; _meta?: unknown }
    expect(item.mimeType).toBe(MCP_APP_MIME_TYPE)
    expect(item._meta).toEqual({ ui: { prefersBorder: false } })
    expect(typeof item.text).toBe('string')

    const html = item.text ?? ''
    expect(html.length).toBeGreaterThan(10_000)
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(5 * 1024 * 1024)
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=/i)
    expect(html).not.toMatch(/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i)
    expect(html).not.toMatch(/<link\b[^>]*\bhref\s*=/i)
    expect(html).not.toMatch(/\blocalStorage\b|\bsessionStorage\b/)
    // Picks up CSS fix for collapsed Settings cards, Gemini API preset, and zero agy CLI fallback
    expect(html).toContain('.dmm-settings-head:last-child')
    expect(html).toContain('generativelanguage.googleapis.com/v1beta/openai')
    expect(html).not.toContain('agy --print')
    // Verify our app source code (excluding comments) never touches browser storage or raw fetch
    const appSourceNoComments = readFileSync(resolve(pkgRoot, 'src/app/index.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    expect(appSourceNoComments).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bfetch\s*\(/)

    // Strict CSP (no unsafe-eval / no new Function) regression test against compiled dist/mcp-app.html:
    // Executes the inline bundle in a V8 context with codeGeneration.strings=false AND a Function spy.
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html)
    expect(scriptMatch?.[1]).toBeTruthy()
    let evalOrFunctionCalls = 0
    const strictSandbox: Record<string, unknown> = {
      console,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      Promise,
      URL,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      AbortController,
      AbortSignal,
      navigator: { language: 'en-US', userAgent: 'Chrome/158' },
      document: {
        documentElement: {
          getAttribute: () => null,
          setAttribute: () => undefined,
          style: {},
        },
        getElementById: () => null,
        createElement: () => ({ setAttribute: () => undefined, style: {} }),
        head: { appendChild: () => undefined },
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }
    strictSandbox['window'] = strictSandbox
    strictSandbox['self'] = strictSandbox
    strictSandbox['globalThis'] = strictSandbox
    const ctx = vm.createContext(strictSandbox, {
      codeGeneration: { strings: false, wasm: false },
    })
    const NativeFunction = vm.runInContext('Function', ctx) as FunctionConstructor
    const SpyFunction = new Proxy(NativeFunction, {
      apply(target, thisArg, argArray) {
        evalOrFunctionCalls += 1
        return Reflect.apply(target, thisArg, argArray)
      },
      construct(target, argArray, newTarget) {
        evalOrFunctionCalls += 1
        return Reflect.construct(target, argArray, newTarget)
      },
    })
    strictSandbox['Function'] = SpyFunction
    vm.runInContext(scriptMatch![1]!, ctx, { filename: 'mcp-app.inline.js' })
    expect(evalOrFunctionCalls).toBe(0)
  })

  it('supports MAGIC_MEMORY_APP_HTML env override for live MCP App UI development', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'memory.db')
    const devHtmlPath = join(dir, 'dev-override.html')
    writeFileSync(devHtmlPath, '<!DOCTYPE html><html><body>LIVE DEV OVERRIDE</body></html>', 'utf8')

    const handle = createMagicMemoryMcpServer({
      dbPath,
      enableBackgroundLoop: false,
      defaultCwd: dir,
      env: { ...process.env, MAGIC_MEMORY_APP_HTML: devHtmlPath },
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-dev-override', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    const readRes = await client.readResource({ uri: MAGIC_MEMORY_APP_URI })
    const item = readRes.contents[0] as { text?: string }
    expect(item.text).toContain('LIVE DEV OVERRIDE')
  })

  it('executes ctx_memory, ctx_search, ctx_status, ctx_extract, ctx_dream, and magic_memory_rpc end-to-end', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'memory.db')

    const extractionXml = [
      '<extract>',
      '  <episode type="work" importance="82">',
      '    <title>Switched AGY hook to pure offline FTS5</title>',
      '    <summary>Removed remote embedding fetches from PreInvocation so AGY hooks stay under 15ms.</summary>',
      '    <decision>Skip remote embeddings during synchronous PreInvocation hooks</decision>',
      '  </episode>',
      '  <facts>',
      '    <fact category="ARCHITECTURE" importance="85">AGY PreInvocation hooks always run pure offline CJK+FTS5 search without remote embedding fetches.</fact>',
      '  </facts>',
      '  <user_observations>',
      '    <user_observation>User insists on keeping synchronous agent hooks under 20ms latency.</user_observation>',
      '  </user_observations>',
      '</extract>',
    ].join('\n')

    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlContent: '<!DOCTYPE html><html><body>ok</body></html>',
      enableBackgroundLoop: false,
      defaultCwd: dir,
      llmAdapter: createMockLlmAdapter(extractionXml),
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-e2e', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    // 1. ctx_memory write -> get -> update -> list -> archive -> restore
    const writeRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        category: 'CONFIG_VALUES',
        content: 'Default Magic Memory daemon HTTP port is 19456 on 127.0.0.1.',
        importance: 80,
        cwd: dir,
      },
    })
    expect(writeRes.isError).not.toBe(true)
    const createdMem = (writeRes.structuredContent as { memory: { id: number; sourceHarness: string } }).memory
    expect(createdMem.id).toBeGreaterThan(0)
    expect(createdMem.sourceHarness).toBe('agy')

    const updRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'update',
        id: createdMem.id,
        pinned: true,
        cwd: dir,
      },
    })
    expect((updRes.structuredContent as { memory: { pinned: boolean } }).memory.pinned).toBe(true)

    // 2. ctx_search finds the written memory and excludes raw session_highlights unless explicitly requested
    const projForHighlight = await handle.engine.resolveAndRegisterProject(dir)
    handle.engine.recordSessionHighlight(
      'sess-prior-quote',
      projForHighlight.projectId,
      1,
      'assistant',
      'Verbatim chat transcript mentioning daemon port 19456 daemon port 19456 during debugging.',
      'agy',
    )
    // Seed unrelated background highlights so SQLite FTS5 BM25 IDF is well-defined
    handle.engine.recordSessionHighlight(
      'sess-prior-bg-1',
      projForHighlight.projectId,
      1,
      'assistant',
      'Reviewed Vite CSS tokens and light theme contrast ratios in UI package.',
      'agy',
    )
    handle.engine.recordSessionHighlight(
      'sess-prior-bg-2',
      projForHighlight.projectId,
      1,
      'assistant',
      'Prepared macOS launchd plist dry-run verification checklist.',
      'agy',
    )

    const searchRes = await client.callTool({
      name: 'ctx_search',
      arguments: {
        query: 'daemon port 19456',
        includeVisible: true,
        cwd: dir,
      },
    })
    const hits = (searchRes.structuredContent as { hits: Array<{ id: number; source: string }> }).hits
    expect(hits.some(h => h.source === 'memory' && h.id === createdMem.id)).toBe(true)
    expect(hits.some(h => h.source === 'session')).toBe(false)

    const sessionSearchRes = await client.callTool({
      name: 'ctx_search',
      arguments: {
        query: 'daemon port 19456',
        sources: ['session'],
        includeVisible: true,
        cwd: dir,
      },
    })
    const sessionHits = (sessionSearchRes.structuredContent as { hits: Array<{ id: number; source: string }> }).hits
    expect(sessionHits.length).toBeGreaterThan(0)
    expect(sessionHits.every(h => h.source === 'session')).toBe(true)

    // 3. Enqueue an AGY turn and force immediate drain via ctx_extract (verifying single worker:turn_queue lease)
    const proj = await handle.engine.resolveAndRegisterProject(dir)
    handle.engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: proj.projectId,
      sessionId: 'sess-extract-1',
      userPrompt: 'Make sure PreInvocation never blocks on network embeddings.',
      assistantResponse: 'Updated PreInvocation to override embedding provider to off for <15ms latency.',
    })
    const heldLease = handle.engine.leases.acquire(QUEUE_WORKER_LEASE_KEY, 60_000)
    expect(heldLease).not.toBeNull()
    const busyExtract = await client.callTool({
      name: 'ctx_extract',
      arguments: { project_id: proj.projectId, force: true },
    })
    expect((busyExtract.structuredContent as { skippedReason?: string }).skippedReason).toBe('worker_busy')
    heldLease?.release()

    const extractRes = await client.callTool({
      name: 'ctx_extract',
      arguments: { project_id: proj.projectId, force: true },
    })
    const extSc = extractRes.structuredContent as {
      batchesProcessed: number
      turnsProcessed: number
      factsPromoted: number
    }
    expect(extSc.batchesProcessed).toBe(1)
    expect(extSc.turnsProcessed).toBe(1)
    expect(extSc.factsPromoted).toBe(1)

    // 5. ctx_status with runDoctor
    const statusRes = await client.callTool({
      name: 'ctx_status',
      arguments: { project_id: proj.projectId, runDoctor: true },
    })
    const statusSc = statusRes.structuredContent as {
      overview: { activeMemoryCount: number; episodeCount: number; queueStats: { processed: number } }
      doctor: { ok: boolean }
    }
    expect(statusSc.overview.activeMemoryCount).toBe(2)
    expect(statusSc.overview.episodeCount).toBe(1)
    expect(statusSc.overview.queueStats.processed).toBe(1)
    expect(statusSc.doctor.ok).toBe(true)

    // 6. ctx_dream manual execution
    const dreamRes = await client.callTool({
      name: 'ctx_dream',
      arguments: { project_id: proj.projectId, task: 'curate' },
    })
    expect(dreamRes.isError).not.toBe(true)
    const dreamSc = dreamRes.structuredContent as { runs: Array<{ taskName: string }> }
    expect(dreamSc.runs).toHaveLength(1)
    expect(dreamSc.runs[0]?.taskName).toBe('curate')

    // 7. magic_memory_rpc (app-only tool) returns consistent envelope in both text and structuredContent
    const rpcOverview = await client.callTool({
      name: 'magic_memory_rpc',
      arguments: { op: 'overview', payload: { projectId: proj.projectId } },
    })
    const rpcSc = rpcOverview.structuredContent as { ok: boolean; value: { overview: { activeMemoryCount: number } } }
    expect(rpcSc.ok).toBe(true)
    expect(rpcSc.value.overview.activeMemoryCount).toBe(2)
    const rpcText = (rpcOverview.content as Array<{ type: string; text: string }>)[0]?.text ?? ''
    expect(JSON.parse(rpcText)).toEqual(rpcSc)

    // Snapshot RPC through magic_memory_rpc
    const rpcSnap = await client.callTool({
      name: 'magic_memory_rpc',
      arguments: { op: 'snapshots.create', payload: { tag: 'mcp-test' } },
    })
    expect((rpcSnap.structuredContent as { ok: boolean }).ok).toBe(true)
  })

  it('uses mode-aware default-composite adapter (HTTP + opt-in AGY ACP) and exposes settings.listHttpModels via magic_memory_rpc', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'http-only-memory.db')

    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlPath: builtHtmlPath,
      enableBackgroundLoop: false,
      defaultCwd: dir,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'http-llm-check', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    expect(handle.engine.getLlmAdapter().name).toBe('default-composite')

    const settingsRes = await client.callTool({
      name: 'magic_memory_rpc',
      arguments: { op: 'settings.get', payload: {} },
    })
    const env = settingsRes.structuredContent as {
      ok: boolean
      value?: { availableModels: Array<{ provider: string; id: string }> }
    }
    expect(env.ok).toBe(true)
    expect(env.value?.availableModels).toEqual([])

    // Calling settings.listHttpModels with empty endpoint returns structured non-throwing error
    const listRes = await client.callTool({
      name: 'magic_memory_rpc',
      arguments: { op: 'settings.listHttpModels', payload: { llm: { endpoint: '' } } },
    })
    const listEnv = listRes.structuredContent as {
      ok: boolean
      value?: { ok: boolean; models: unknown[]; message: string }
    }
    expect(listEnv.ok).toBe(true)
    expect(listEnv.value?.ok).toBe(false)
    expect(listEnv.value?.models).toEqual([])
  })

  it('runs the bundled dist/mcp-agy.mjs over real StdioClientTransport cleanly', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'stdio-memory.db')

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpBundlePath],
      env: {
        ...process.env,
        MAGIC_MEMORY_DB: dbPath,
      },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'stdio-smoke', version: '1.0.0' })

    await client.connect(transport)
    disposers.push(async () => {
      await client.close()
    })

    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).toContain('open_magic_memory')
    expect(tools.tools.map(t => t.name)).toContain('magic_memory_rpc')

    const openRes = await client.callTool({ name: 'open_magic_memory', arguments: {} })
    expect(openRes.isError).not.toBe(true)

    const resRead = await client.readResource({ uri: MAGIC_MEMORY_APP_URI })
    expect((resRead.contents[0] as { mimeType?: string })?.mimeType).toBe(MCP_APP_MIME_TYPE)
  })

  it('auto-resolves owning projectId on ID mutations, supports batch archive ids, and surfaces nearDuplicates on write', async () => {
    const dirA = makeTempDir('mm-mcp-a-')
    const dirB = makeTempDir('mm-mcp-b-')
    const dbPath = join(dirA, 'memory.db')

    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlPath: builtHtmlPath,
      enableBackgroundLoop: false,
      defaultCwd: dirB,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-ctx-hygiene', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    const projA = await handle.engine.resolveAndRegisterProject(dirA)
    const projB = await handle.engine.resolveAndRegisterProject(dirB)
    const m1 = handle.engine.writeMemory({
      projectId: projA.projectId,
      category: 'CONSTRAINTS',
      content: 'Legacy constraint in project A that needs updating.',
      importance: 80,
    }).memory
    const m2 = handle.engine.writeMemory({
      projectId: projA.projectId,
      category: 'CONFIG_VALUES',
      content: 'Stale build size metric 7.18 MiB.',
      importance: 50,
    }).memory
    const m3 = handle.engine.writeMemory({
      projectId: projB.projectId,
      category: 'CONFIG_VALUES',
      content: 'Stale CI workflow run ID in project B.',
      importance: 45,
    }).memory

    // 1. Update memory in project A WITHOUT passing cwd or project_id (even though project B is latest)
    const updRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'update',
        id: m1.id,
        content: 'Updated constraint in project A.',
      },
    })
    expect(updRes.isError).not.toBe(true)
    expect(handle.engine.getMemory(m1.id)?.content).toBe('Updated constraint in project A.')

    // 2. Batch archive across multiple IDs (even spanning different projects) in one call
    const archRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'archive',
        ids: [m2.id, m3.id],
        reason: 'ephemeral metrics cleanup',
      },
    })
    expect(archRes.isError).not.toBe(true)
    expect((archRes.structuredContent as { count: number }).count).toBe(2)
    expect(handle.engine.getMemory(m2.id)?.status).toBe('archived')
    expect(handle.engine.getMemory(m3.id)?.status).toBe('archived')

    // 3. Write near-duplicate surfaces merge/archive hint in text summary
    const nearRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: dirA,
        category: 'CONSTRAINTS',
        content: 'Updated constraint in project A!',
      },
    })
    expect(nearRes.isError).not.toBe(true)
    const nearText = (nearRes.content as Array<{ type: string; text: string }>)[0]?.text ?? ''
    expect(nearText).toContain('Near-duplicate(s) detected')
    expect(nearText).toContain(`#${m1.id}`)
  })

  it('keeps no-project and PLUGIN_ROOT MCP calls in global-only mode without registering ghost projects', async () => {
    const dbDir = makeTempDir('mm-mcp-global-db-')
    const fakePluginRoot = makeTempDir('mm-mcp-plugin-root-')
    const realProjectDir = makeTempDir('mm-mcp-real-proj-')
    writeFileSync(join(fakePluginRoot, 'plugin.json'), '{"name":"magic-memory"}\n', 'utf8')
    const dbPath = join(dbDir, 'memory.db')

    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlContent: '<!DOCTYPE html><html><body>ok</body></html>',
      enableBackgroundLoop: false,
      defaultCwd: fakePluginRoot,
      env: { ...process.env, PLUGIN_ROOT: fakePluginRoot },
      llmAdapter: createMockLlmAdapter('<review_user_memories></review_user_memories>'),
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-noproject-mcp', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    // 1. Empty DB + defaultCwd=PLUGIN_ROOT -> resolves to __global__ and never registers fakePluginRoot
    const openRes = await client.callTool({ name: 'open_magic_memory', arguments: {} })
    expect(openRes.isError).not.toBe(true)
    expect((openRes.structuredContent as { projectId: string }).projectId).toBe(GLOBAL_PROJECT_ID)

    const rpcOverview = await client.callTool({
      name: 'magic_memory_rpc',
      arguments: { op: 'overview', payload: { cwd: fakePluginRoot } },
    })
    expect((rpcOverview.structuredContent as { ok: boolean }).ok).toBe(true)

    const statusRes = await client.callTool({
      name: 'ctx_status',
      arguments: { cwd: fakePluginRoot },
    })
    expect((statusRes.structuredContent as { projectId: string }).projectId).toBe(GLOBAL_PROJECT_ID)
    expect(handle.engine.listProjects()).toEqual([])

    // 2. Writing under project_id="__global__" normalizes to global USER_PROFILE
    const writeGlobal = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        project_id: GLOBAL_PROJECT_ID,
        category: 'PROJECT_RULES',
        content: 'Global user rule for orbital-beacon workflow.',
        importance: 85,
      },
    })
    expect(writeGlobal.isError).not.toBe(true)
    const writtenMem = (writeGlobal.structuredContent as {
      memory: { projectId: string; scope: string; category: string }
    }).memory
    expect(writtenMem.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(writtenMem.scope).toBe('global')
    expect(writtenMem.category).toBe('USER_PROFILE')

    // 3. Seed a real project when NO AGY session exists yet:
    //    defaultCwd=PLUGIN_ROOT must still resolve bare calls to __global__ (never drifting to realProj)
    const realProj = await handle.engine.resolveAndRegisterProject(realProjectDir)
    handle.engine.writeMemory({
      projectId: realProj.projectId,
      category: 'PROJECT_RULES',
      content: 'Private repo rule for orbital-beacon deployment.',
      importance: 90,
    })

    const bareOpenWithExistingProj = await client.callTool({ name: 'open_magic_memory', arguments: {} })
    expect(bareOpenWithExistingProj.isError).not.toBe(true)
    const bareOpenSc = bareOpenWithExistingProj.structuredContent as {
      projectId: string
      activeMemoryCount: number
      globalProfileCount: number
    }
    expect(bareOpenSc.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(bareOpenSc.activeMemoryCount).toBe(0)
    expect(bareOpenSc.globalProfileCount).toBe(1)

    // Overview RPC includes __global__ in projects dropdown alongside real projects
    const overviewWithGlobal = await client.callTool({
      name: 'magic_memory_rpc',
      arguments: { op: 'overview', payload: {} },
    })
    const ovVal = (overviewWithGlobal.structuredContent as {
      ok: boolean
      value: {
        overview: { project: { projectId: string }; activeMemoryCount: number; globalProfileCount: number; dreamerTasks: Array<{ taskName: string }> }
        projects: Array<{ projectId: string }>
      }
    }).value
    expect(ovVal.overview.project.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(ovVal.overview.activeMemoryCount).toBe(0)
    expect(ovVal.overview.globalProfileCount).toBe(1)
    expect(ovVal.overview.dreamerTasks.map(t => t.taskName)).toEqual(['housekeep'])
    expect(ovVal.projects.map(p => p.projectId)).toEqual([GLOBAL_PROJECT_ID, realProj.projectId])

    // 4. Active no-project AGY session: explicit session_id/project_id stays scoped to __global__,
    //    while bare ctx_search, all_projects=true, and project_id="*" search across all projects
    handle.engine.ensureSessionState('sess-global-only', GLOBAL_PROJECT_ID, false, 'agy')

    const searchRes = await client.callTool({
      name: 'ctx_search',
      arguments: {
        session_id: 'sess-global-only',
        query: 'orbital-beacon',
      },
    })
    expect(searchRes.isError).not.toBe(true)
    const searchData = searchRes.structuredContent as {
      projectId: string
      hits: Array<{ projectId: string; content: string }>
    }
    expect(searchData.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(searchData.hits).toHaveLength(1)
    expect(searchData.hits[0]?.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(searchData.hits[0]?.content).toContain('Global user rule')

    const bareCrossSearch = await client.callTool({
      name: 'ctx_search',
      arguments: { query: 'orbital-beacon' },
    })
    const bareCrossData = bareCrossSearch.structuredContent as {
      projectId: string
      allProjects: boolean
      hits: Array<{ projectId: string; projectName?: string; content: string }>
    }
    expect(bareCrossData.allProjects).toBe(true)
    expect(bareCrossData.projectId).toBe(ALL_PROJECTS_SCOPE)
    expect(bareCrossData.hits).toHaveLength(2)
    expect(bareCrossData.hits.some(h => h.projectId === GLOBAL_PROJECT_ID)).toBe(true)
    expect(bareCrossData.hits.some(h => h.projectId === realProj.projectId && h.projectName === realProj.displayName)).toBe(true)

    const wildcardSearch = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: ALL_PROJECTS_SCOPE, query: 'orbital-beacon' },
    })
    const wildcardData = wildcardSearch.structuredContent as { hits: Array<{ projectId: string }> }
    expect(wildcardData.hits).toHaveLength(2)

    // 5. When an active AGY workspace session becomes the latest main session, bare calls follow it
    await new Promise(r => setTimeout(r, 15))
    handle.engine.updateSessionState('sess-real-workspace', realProj.projectId, false, {
      sourceHarness: 'agy',
      incTotalSteps: 1,
    })
    const activeWorkspaceOpen = await client.callTool({ name: 'open_magic_memory', arguments: {} })
    expect((activeWorkspaceOpen.structuredContent as { projectId: string }).projectId).toBe(realProj.projectId)

    // 6. Dreamer on __global__ only triggers housekeep
    const dreamRes = await client.callTool({
      name: 'ctx_dream',
      arguments: { project_id: GLOBAL_PROJECT_ID },
    })
    expect(dreamRes.isError).not.toBe(true)
    const dreamRuns = (dreamRes.structuredContent as { runs: Array<{ taskName: string }> }).runs
    expect(dreamRuns.map(r => r.taskName)).toEqual(['housekeep'])

    // Still only the explicitly registered realProjectDir exists in listProjects() (non-global default)
    expect(handle.engine.listProjects().map(p => p.projectId)).toEqual([realProj.projectId])
    expect(handle.engine.listProjects({ includeGlobal: true }).map(p => p.projectId)).toEqual([
      GLOBAL_PROJECT_ID,
      realProj.projectId,
    ])
  })

  it('resolves project_id via case-insensitive display_name and filesystem path, and applies min_score floor in ctx_search', async () => {
    const dbDir = makeTempDir('mm-mcp-resolve-db-')
    const repoParent = makeTempDir('mm-mcp-repos-')
    const deskexDir = join(repoParent, 'deskex')
    const deskexSubdir = join(deskexDir, 'packages', 'app')
    mkdirSync(deskexSubdir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main', deskexDir], { stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test-user@users.noreply.github.com'], { cwd: deskexDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: deskexDir, stdio: 'ignore' })
    writeFileSync(join(deskexDir, 'README.md'), '# deskex\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: deskexDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: deskexDir, stdio: 'ignore' })

    const dbPath = join(dbDir, 'memory.db')
    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlContent: '<!DOCTYPE html><html><body>ok</body></html>',
      enableBackgroundLoop: false,
      defaultCwd: dbDir,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-resolve-and-min-score', version: '1.0.0' })

    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    disposers.push(async () => {
      await client.close()
      await handle.dispose()
    })

    // Helper unit assertions for resolveMcpMinScore
    expect(DEFAULT_MCP_SEARCH_MIN_SCORE).toBe(0.34)
    expect(resolveMcpMinScore(undefined)).toBe(0.34)
    expect(resolveMcpMinScore(0)).toBeUndefined()
    expect(resolveMcpMinScore(-0.5)).toBeUndefined()
    expect(resolveMcpMinScore(1.5)).toBe(1)
    expect(resolveMcpMinScore(0.55)).toBe(0.55)

    // Verify ctx_search schema advertises min_score
    const tools = await client.listTools()
    const searchTool = tools.tools.find(t => t.name === 'ctx_search')
    expect(searchTool?.inputSchema.properties).toHaveProperty('min_score')

    // Register deskex git project and seed strong + weak tail memories
    const deskexProj = await handle.engine.resolveAndRegisterProject(deskexDir)
    expect(deskexProj.projectId.startsWith('git:')).toBe(true)
    expect(deskexProj.displayName).toBe('deskex')

    const strongMem = handle.engine.writeMemory({
      projectId: deskexProj.projectId,
      category: 'ARCHITECTURE',
      content: 'Deskex dual-cursor hidpi bridge synchronizes macOS and Windows pointer coordinates.',
      importance: 90,
    }).memory
    // Seed background corpus + a weak tangential hit so score gap is well-defined
    const weakMem = handle.engine.writeMemory({
      projectId: deskexProj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Telemetry heartbeat window uses 30s backoff with jitter and bridge log rotation.',
      importance: 10,
    }).memory
    for (const filler of [
      'Installer builds signed MSIX bundles for Windows release workflows.',
      'Clipboard sync ignores binary images larger than 20 MiB.',
      'Tray icon uses monochrome template glyph on macOS.',
      'Audio loopback stream defaults to 48 kHz stereo PCM.',
      'Settings modal stores theme preference in local JSON.',
    ]) {
      handle.engine.writeMemory({
        projectId: deskexProj.projectId,
        category: 'CONFIG_VALUES',
        content: filler,
        importance: 50,
      })
    }

    // 1. Case-insensitive display_name fallback: "deskex" and "DESKEX" both resolve to git:<sha>
    const byLower = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'deskex', query: 'dual-cursor hidpi bridge', includeVisible: true },
    })
    expect(byLower.isError).not.toBe(true)
    const lowerData = byLower.structuredContent as {
      projectId: string
      hits: Array<{ id: number; score: number }>
    }
    expect(lowerData.projectId).toBe(deskexProj.projectId)
    expect(lowerData.hits.some(h => h.id === strongMem.id)).toBe(true)

    const byUpper = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'DESKEX', query: 'dual-cursor hidpi bridge', includeVisible: true },
    })
    const upperData = byUpper.structuredContent as { projectId: string; hits: Array<{ id: number }> }
    expect(upperData.projectId).toBe(deskexProj.projectId)
    expect(upperData.hits.some(h => h.id === strongMem.id)).toBe(true)

    // 2. Filesystem path project_id (both repo root and nested subdir) resolves to git:<sha>
    const byRootPath = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: deskexDir, query: 'dual-cursor hidpi bridge', includeVisible: true },
    })
    expect((byRootPath.structuredContent as { projectId: string }).projectId).toBe(deskexProj.projectId)

    const bySubdirPath = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: deskexSubdir, query: 'dual-cursor hidpi bridge', includeVisible: true },
    })
    expect((bySubdirPath.structuredContent as { projectId: string }).projectId).toBe(deskexProj.projectId)

    // 3. Duplicate displayName tie-breaking: most active memories wins over empty ghost; exact case breaks ties
    handle.engine.upsertProject('dir:dup-alpha-empty', 'Alpha', '/tmp/alpha-empty')
    handle.engine.upsertProject('dir:dup-alpha-rich', 'alpha', '/tmp/alpha-rich')
    handle.engine.writeMemory({
      projectId: 'dir:dup-alpha-rich',
      category: 'PROJECT_RULES',
      content: 'Alpha rich project rule for tiebreak verification.',
      importance: 85,
    })
    const dupRes = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'Alpha', query: 'tiebreak verification', includeVisible: true },
    })
    const dupData = dupRes.structuredContent as { projectId: string; hits: Array<{ content: string }> }
    expect(dupData.projectId).toBe('dir:dup-alpha-rich')
    expect(dupData.hits).toHaveLength(1)

    handle.engine.upsertProject('dir:dup-beta-upper', 'Beta', '/tmp/beta-upper')
    handle.engine.upsertProject('dir:dup-beta-lower', 'beta', '/tmp/beta-lower')
    handle.engine.writeMemory({
      projectId: 'dir:dup-beta-upper',
      category: 'PROJECT_RULES',
      content: 'Beta exactcase upper token.',
      importance: 80,
    })
    handle.engine.writeMemory({
      projectId: 'dir:dup-beta-lower',
      category: 'PROJECT_RULES',
      content: 'Beta exactcase lower token.',
      importance: 80,
    })
    const exactCaseRes = await client.callTool({
      name: 'ctx_search',
      arguments: { project_id: 'Beta', query: 'exactcase', includeVisible: true },
    })
    expect((exactCaseRes.structuredContent as { projectId: string }).projectId).toBe('dir:dup-beta-upper')

    // 4. min_score filtering runs inside UnifiedSearchEngine BEFORE limit slicing and recordRetrieval:
    //    default 0.34 drops weakMem (without incrementing its retrievalCount), min_score=0 returns it, min_score=0.99 drops all
    const defaultFiltered = await client.callTool({
      name: 'ctx_search',
      arguments: {
        project_id: 'deskex',
        query: 'dual-cursor hidpi bridge pointer coordinates',
        includeVisible: true,
      },
    })
    const defaultData = defaultFiltered.structuredContent as {
      totalCandidates: number
      hits: Array<{ id: number; score: number }>
    }
    expect(defaultData.hits.length).toBeGreaterThanOrEqual(1)
    expect(defaultData.hits.every(h => h.score >= 0.34)).toBe(true)
    expect(defaultData.hits[0]?.id).toBe(strongMem.id)
    expect(defaultData.hits.some(h => h.id === weakMem.id)).toBe(false)
    expect(handle.engine.getMemory(weakMem.id)?.retrievalCount).toBe(0)

    const allUnfiltered = await client.callTool({
      name: 'ctx_search',
      arguments: {
        project_id: 'deskex',
        query: 'dual-cursor hidpi bridge pointer coordinates',
        min_score: 0,
        includeVisible: true,
      },
    })
    const unfilteredData = allUnfiltered.structuredContent as {
      totalCandidates: number
      hits: Array<{ id: number; score: number }>
    }
    expect(unfilteredData.hits.length).toBeGreaterThan(defaultData.hits.length)
    expect(unfilteredData.totalCandidates).toBeGreaterThan(defaultData.totalCandidates)
    expect(unfilteredData.hits.some(h => h.id === weakMem.id && h.score < 0.34)).toBe(true)
    expect(handle.engine.getMemory(weakMem.id)?.retrievalCount).toBe(1)

    const strictFiltered = await client.callTool({
      name: 'ctx_search',
      arguments: {
        project_id: 'deskex',
        query: 'dual-cursor hidpi bridge pointer coordinates',
        min_score: 0.99,
        includeVisible: true,
      },
    })
    expect((strictFiltered.structuredContent as { hits: unknown[] }).hits).toHaveLength(0)
  })

  it('backs off background polling when a live local daemon is running and seamlessly takes over when daemon stops', async () => {
    const dir = makeTempDir('mm-mcp-daemon-backoff-')
    const dbPath = join(dir, 'memory.db')
    const statePath = join(dir, 'daemon.json')

    // Unit checks for isLocalDaemonRunning
    expect(isLocalDaemonRunning(process.env, statePath)).toBe(false)
    writeFileSync(statePath, JSON.stringify({ pid: process.pid }), 'utf8')
    expect(isLocalDaemonRunning(process.env, statePath)).toBe(false) // ignores self PID
    writeFileSync(statePath, JSON.stringify({ pid: 999_999_999 }), 'utf8')
    expect(isLocalDaemonRunning(process.env, statePath)).toBe(false) // dead PID
    writeFileSync(statePath, JSON.stringify({ pid: process.ppid }), 'utf8')
    expect(isLocalDaemonRunning(process.env, statePath)).toBe(true) // live external PID

    const extractionXml = [
      '<extract>',
      '  <episode type="work" importance="80">',
      '    <title>Fallback drain after daemon stop</title>',
      '    <summary>mcp-agy seamlessly resumed queue draining after local daemon stopped.</summary>',
      '    <decision>Yield background ticks while daemon is alive</decision>',
      '  </episode>',
      '  <facts>',
      '    <fact category="ARCHITECTURE" importance="82">mcp-agy backs off background polling when local daemon.json PID is alive.</fact>',
      '  </facts>',
      '</extract>',
    ].join('\n')

    let daemonOnline = true
    const handle = createMagicMemoryMcpServer({
      dbPath,
      appHtmlContent: '<!DOCTYPE html><html><body>ok</body></html>',
      enableBackgroundLoop: true,
      bgTickIntervalMs: 60,
      isDaemonRunning: () => daemonOnline,
      defaultCwd: dir,
      llmAdapter: createMockLlmAdapter(extractionXml),
    })
    disposers.push(() => handle.dispose())

    const proj = await handle.engine.resolveAndRegisterProject(dir)
    // Enqueue a turn older than the 300s idle debounce so any active tick drains it immediately
    handle.engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: proj.projectId,
      sessionId: 'sess-backoff-1',
      userPrompt: 'Verify mcp-agy yields background polling to daemon.',
      assistantResponse: 'Confirmed single-responsibility background boundary.',
      createdAt: Date.now() - 400_000,
    })

    // While daemon is online, mcp-agy stays backed off and does NOT drain the turn
    expect(handle.isDaemonBackedOff()).toBe(true)
    await new Promise(r => setTimeout(r, 180))
    expect(handle.isDaemonBackedOff()).toBe(true)
    expect(handle.engine.turnQueue.getQueueStats().pending).toBe(1)

    // Once daemon goes offline, mcp-agy seamlessly takes over draining on the next tick
    daemonOnline = false
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline && handle.engine.turnQueue.getQueueStats().processed === 0) {
      await new Promise(r => setTimeout(r, 40))
    }
    expect(handle.isDaemonBackedOff()).toBe(false)
    expect(handle.engine.turnQueue.getQueueStats().processed).toBe(1)
    expect(handle.engine.listMemories({ projectId: proj.projectId })).toHaveLength(1)
  })
})
