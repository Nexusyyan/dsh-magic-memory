import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import {
  ADMIN_RPC_OPS,
  checkAdminRpcAccess,
  dispatchMagicMemoryAction,
  isAdminRpcAction,
} from '../src/engine/rpc-dispatcher.js'
import {
  ALLOWED_API_KEY_ENV_NAMES,
  SettingsSecurityError,
  isAllowedApiKeyEnvName,
} from '../src/engine/settings-service.js'
import {
  AGY_ACP_PROVIDER_ID,
  createDefaultLlmAdapter,
  type AcpSpawnLike,
} from '../src/llm/agy-acp-adapter.js'
import type { FetchLike } from '../src/search/embedding.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-sec-settings-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createOkJsonResponse(payload: unknown) {
  const text = JSON.stringify(payload)
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => payload,
    text: async () => text,
  }
}

afterEach(() => {
  while (engines.length > 0) {
    try { engines.pop()?.dispose() } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Security hardening: SettingsService & RPC Dispatcher', () => {
  it('enforces strict apiKeyEnv allowlist and rejects sensitive non-AI environment variables', () => {
    expect(isAllowedApiKeyEnvName('')).toBe(true)
    expect(isAllowedApiKeyEnvName('   ')).toBe(true)

    for (const allowed of [
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENROUTER_API_KEY',
      'DEEPSEEK_API_KEY',
      'GROQ_API_KEY',
      'XAI_API_KEY',
      'MISTRAL_API_KEY',
      'AZURE_OPENAI_API_KEY',
      'COHERE_API_KEY',
      'TOGETHER_API_KEY',
      'FIREWORKS_API_KEY',
      'PERPLEXITY_API_KEY',
      'SILICONFLOW_API_KEY',
      'DASHSCOPE_API_KEY',
      'ZHIPU_API_KEY',
      'MOONSHOT_API_KEY',
      'VOLCENGINE_API_KEY',
      'ARK_API_KEY',
      'MAGIC_MEMORY_API_KEY',
      'MAGIC_MEMORY_CUSTOM_LLM_KEY',
      'CORP_LLM_API_KEY',
      'INTERNAL_EMBEDDING_API_KEY',
      'GATE_DECISION_API_KEY',
    ]) {
      expect(isAllowedApiKeyEnvName(allowed), `expected ${allowed} to be allowed`).toBe(true)
    }

    expect(ALLOWED_API_KEY_ENV_NAMES.has('OPENAI_API_KEY')).toBe(true)
    expect(ALLOWED_API_KEY_ENV_NAMES.has('GEMINI_API_KEY')).toBe(true)

    for (const blocked of [
      'GITHUB_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'NPM_TOKEN',
      'PATH',
      'HOME',
      'USER',
      'SSH_AUTH_SOCK',
      'STRIPE_API_KEY',
      'DATABASE_URL',
      'MAGIC_MEMORY_DB',
      'MAGIC_MEMORY_HOME',
      'MAGIC_MEMORY_APP_HTML',
      'openai_api_key',
      'OPENAI_API_KEY;id',
      '123_BAD_NAME',
    ]) {
      expect(isAllowedApiKeyEnvName(blocked), `expected ${blocked} to be rejected`).toBe(false)
    }
  })

  it('blocks SSRF Bearer forwarding by refusing stored apiKey reuse across changed endpoint or apiKeyEnv for LLM', async () => {
    const dir = makeTempDir()
    const recordedAuth: Array<{ url: string; auth: string | undefined }> = []
    const fetchSpy = vi.fn<FetchLike>(async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      recordedAuth.push({ url: String(input), auth: headers['authorization'] })
      if (String(input).endsWith('/models')) {
        return createOkJsonResponse({ object: 'list', data: [{ id: 'gpt-4o-mini', owned_by: 'test' }] })
      }
      return createOkJsonResponse({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] })
    })

    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'llm-ssrf.db'),
        llm: {
          mode: 'http-only',
          endpoint: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          apiKey: 'sk-stored-llm-secret-1234',
          apiKeyEnv: 'OPENAI_API_KEY',
        },
      },
      { fetchImpl: fetchSpy },
    )
    engines.push(engine)
    const sig = new AbortController().signal

    // 1. Attack: point testLlm, listHttpModels, and settings.update at attacker endpoint without new key
    await expect(
      engine.testLlmRoute({ llm: { endpoint: 'https://attacker.example.invalid/v1', model: 'gpt-4o-mini' } }, sig),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    await expect(
      engine.listHttpModels({ endpoint: 'https://attacker.example.invalid/v1' }, sig),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    await expect(
      engine.updateSettings({ llm: { endpoint: 'https://attacker.example.invalid/v1' } }),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    // Scheme downgrade or path change must also be rejected
    const downgradeRpc = await dispatchMagicMemoryAction(
      engine,
      'settings.testLlm',
      { llm: { endpoint: 'http://api.openai.com/v1' } },
      sig,
    )
    expect(downgradeRpc.ok).toBe(false)
    if (!downgradeRpc.ok) expect(downgradeRpc.error.code).toBe('magic-memory/forbidden')

    const pathChangeRpc = await dispatchMagicMemoryAction(
      engine,
      'settings.listHttpModels',
      { llm: { endpoint: 'https://api.openai.com/v2' } },
      sig,
    )
    expect(pathChangeRpc.ok).toBe(false)
    if (!pathChangeRpc.ok) expect(pathChangeRpc.error.code).toBe('magic-memory/forbidden')

    // Changing apiKeyEnv while stored key exists (without new apiKey or clearApiKey) must be rejected
    await expect(
      engine.updateSettings({ llm: { apiKeyEnv: 'DEEPSEEK_API_KEY' } }),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    // Zero outbound requests were sent during any blocked attempt
    expect(fetchSpy).toHaveBeenCalledTimes(0)
    expect(engine.getConfig().llm.endpoint).toBe('https://api.openai.com/v1')
    expect(engine.getConfig().llm.apiKey).toBe('sk-stored-llm-secret-1234')

    // 2. Legitimate: same normalized endpoint (trailing slash + host casing) changing model keeps stored key
    const sameEndpointRes = await engine.testLlmRoute(
      { llm: { endpoint: 'HTTPS://API.OPENAI.COM/v1/', model: 'gpt-4.1-mini' } },
      sig,
    )
    expect(sameEndpointRes.ok).toBe(true)
    expect(recordedAuth[0]).toEqual({
      url: 'HTTPS://API.OPENAI.COM/v1/chat/completions',
      auth: 'Bearer sk-stored-llm-secret-1234',
    })

    // 3. Legitimate: changing endpoint WITH explicit new apiKey sends ONLY the new key
    const newKeyModels = await engine.listHttpModels(
      { endpoint: 'https://api.deepseek.com/v1', apiKey: 'sk-new-deepseek-key' },
      sig,
    )
    expect(newKeyModels.ok).toBe(true)
    expect(recordedAuth[1]).toEqual({
      url: 'https://api.deepseek.com/v1/models',
      auth: 'Bearer sk-new-deepseek-key',
    })

    // 4. Legitimate: changing endpoint WITH clearApiKey: true + allowed env var clears stored key
    const prevTestEnv = process.env['MAGIC_MEMORY_TEST_LLM_KEY']
    process.env['MAGIC_MEMORY_TEST_LLM_KEY'] = 'sk-from-allowed-env'
    try {
      const envTest = await engine.listHttpModels(
        { endpoint: 'https://api.deepseek.com/v1', clearApiKey: true, apiKeyEnv: 'MAGIC_MEMORY_TEST_LLM_KEY' },
        sig,
      )
      expect(envTest.ok).toBe(true)
      expect(recordedAuth[2]).toEqual({
        url: 'https://api.deepseek.com/v1/models',
        auth: 'Bearer sk-from-allowed-env',
      })
    } finally {
      if (prevTestEnv === undefined) delete process.env['MAGIC_MEMORY_TEST_LLM_KEY']
      else process.env['MAGIC_MEMORY_TEST_LLM_KEY'] = prevTestEnv
    }
  })

  it('blocks SSRF stored apiKey reuse on embedding and decision (including inherited embedding endpoint)', async () => {
    const dir = makeTempDir()
    const fetchSpy = vi.fn<FetchLike>(async (input) => {
      const url = String(input)
      if (url.includes('/embeddings')) {
        return createOkJsonResponse({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] })
      }
      return createOkJsonResponse({
        predictions: [{ probabilities: { isGreeting: 0.9 } }],
        usageMetadata: { totalTokenCount: 10 },
      })
    })

    const engine = new MemoryEngine(
      {
        dbPath: join(dir, 'emb-dec-ssrf.db'),
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://api.openai.com/v1',
          model: 'text-embedding-3-small',
          apiKey: 'sk-emb-secret-9999',
          apiKeyEnv: 'OPENAI_API_KEY',
        },
        decision: {
          mode: 'active',
          endpoint: 'https://generativelanguage.googleapis.com',
          model: 'gemini-decision-2',
          apiKey: 'sk-dec-secret-8888',
          apiKeyEnv: 'GEMINI_API_KEY',
        },
      },
      { fetchImpl: fetchSpy },
    )
    engines.push(engine)
    const sig = new AbortController().signal

    // Embedding SSRF attempts via testEmbedding & settings.update
    await expect(
      engine.testEmbeddingSettings({ endpoint: 'https://evil-emb.example.invalid/v1' }, sig),
    ).rejects.toBeInstanceOf(SettingsSecurityError)
    await expect(
      engine.updateSettings({ embedding: { endpoint: 'https://evil-emb.example.invalid/v1' } }),
    ).rejects.toBeInstanceOf(SettingsSecurityError)
    await expect(
      engine.testEmbeddingSettings({ apiKeyEnv: 'GEMINI_API_KEY' }, sig),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    // Decision SSRF attempts via testDecision & settings.update
    await expect(
      engine.testDecisionSettings({ endpoint: 'https://evil-dec.example.invalid' }, sig),
    ).rejects.toBeInstanceOf(SettingsSecurityError)
    await expect(
      engine.updateSettings({ decision: { endpoint: 'https://evil-dec.example.invalid' } }),
    ).rejects.toBeInstanceOf(SettingsSecurityError)
    await expect(
      engine.testDecisionSettings({ apiKeyEnv: 'GOOGLE_API_KEY' }, sig),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // Inherited decision endpoint SSRF: decision has stored key + blank endpoint, embedding has no key
    const inheritedEngine = new MemoryEngine(
      {
        dbPath: join(dir, 'dec-inherit-ssrf.db'),
        embedding: {
          provider: 'gemini',
          endpoint: 'https://gemini-proxy.example.com',
          model: 'gemini-embedding-2',
          apiKey: '',
          apiKeyEnv: 'GEMINI_API_KEY',
        },
        decision: {
          mode: 'active',
          endpoint: '',
          model: 'gemini-decision-2',
          apiKey: 'sk-dec-inherited-secret',
          apiKeyEnv: 'GEMINI_API_KEY',
        },
      },
      { fetchImpl: fetchSpy },
    )
    engines.push(inheritedEngine)

    await expect(
      inheritedEngine.testDecisionSettings({}, sig, { provider: 'gemini', endpoint: 'https://evil-proxy.example.invalid' }),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    await expect(
      inheritedEngine.updateSettings({ embedding: { provider: 'gemini', endpoint: 'https://evil-proxy.example.invalid' } }),
    ).rejects.toBeInstanceOf(SettingsSecurityError)

    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // Explicit clearApiKey allows switching embedding endpoint safely
    const allowedEmbTest = await engine.testEmbeddingSettings(
      { endpoint: 'https://api.deepseek.com/v1', clearApiKey: true, apiKeyEnv: 'DEEPSEEK_API_KEY' },
      sig,
    )
    expect(allowedEmbTest.ok).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects disallowed apiKeyEnv in both save and test paths and sanitizes tampered plugin_settings rows', async () => {
    const dir = makeTempDir()
    const fetchSpy = vi.fn<FetchLike>(async () => createOkJsonResponse({ data: [] }))
    const engine = new MemoryEngine({ dbPath: join(dir, 'env-guard.db') }, { fetchImpl: fetchSpy })
    engines.push(engine)
    const sig = new AbortController().signal

    const forbiddenEnvs = ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN', 'PATH', 'HOME']
    for (const badEnv of forbiddenEnvs) {
      const updLlm = await dispatchMagicMemoryAction(engine, 'settings.update', { patch: { llm: { apiKeyEnv: badEnv } } }, sig)
      expect(updLlm.ok).toBe(false)
      if (!updLlm.ok) expect(updLlm.error.code).toBe('magic-memory/forbidden')

      const testLlm = await dispatchMagicMemoryAction(engine, 'settings.testLlm', { llm: { endpoint: 'https://api.openai.com/v1', apiKeyEnv: badEnv } }, sig)
      expect(testLlm.ok).toBe(false)
      if (!testLlm.ok) expect(testLlm.error.code).toBe('magic-memory/forbidden')

      const listModels = await dispatchMagicMemoryAction(engine, 'settings.listHttpModels', { llm: { endpoint: 'https://api.openai.com/v1', apiKeyEnv: badEnv } }, sig)
      expect(listModels.ok).toBe(false)
      if (!listModels.ok) expect(listModels.error.code).toBe('magic-memory/forbidden')

      const updEmb = await dispatchMagicMemoryAction(engine, 'settings.update', { patch: { embedding: { apiKeyEnv: badEnv } } }, sig)
      expect(updEmb.ok).toBe(false)
      if (!updEmb.ok) expect(updEmb.error.code).toBe('magic-memory/forbidden')

      const testEmb = await dispatchMagicMemoryAction(engine, 'settings.testEmbedding', { embedding: { endpoint: 'https://api.openai.com/v1', apiKeyEnv: badEnv } }, sig)
      expect(testEmb.ok).toBe(false)
      if (!testEmb.ok) expect(testEmb.error.code).toBe('magic-memory/forbidden')

      const updDec = await dispatchMagicMemoryAction(engine, 'settings.update', { patch: { decision: { apiKeyEnv: badEnv } } }, sig)
      expect(updDec.ok).toBe(false)
      if (!updDec.ok) expect(updDec.error.code).toBe('magic-memory/forbidden')

      const testDec = await dispatchMagicMemoryAction(engine, 'settings.testDecision', { decision: { endpoint: 'https://generativelanguage.googleapis.com', apiKeyEnv: badEnv } }, sig)
      expect(testDec.ok).toBe(false)
      if (!testDec.ok) expect(testDec.error.code).toBe('magic-memory/forbidden')
    }

    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // Even if plugin_settings in SQLite was tampered directly, getConfig() and getSettingsState() ignore disallowed apiKeyEnv
    engine.storage.db
      .prepare('INSERT OR REPLACE INTO plugin_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'runtime_override',
        JSON.stringify({
          llm: { apiKeyEnv: 'PATH', acpBinaryPath: '/tmp/tampered-bin' },
          embedding: { apiKeyEnv: 'HOME' },
          decision: { apiKeyEnv: 'GITHUB_TOKEN' },
        }),
        Date.now() + 10_000,
      )
    const freshEngine = new MemoryEngine({ dbPath: join(dir, 'env-guard.db') }, { fetchImpl: fetchSpy })
    engines.push(freshEngine)
    expect(freshEngine.getConfig().llm.apiKeyEnv).toBe('OPENAI_API_KEY')
    expect(freshEngine.getConfig().llm.acpBinaryPath).toBe('')
    expect(freshEngine.getConfig().embedding.apiKeyEnv).toBe('OPENAI_API_KEY')
    expect(freshEngine.getConfig().decision.apiKeyEnv).toBe('GEMINI_API_KEY')
  })

  it('forbids modifying or persisting acpBinaryPath via RPC while preserving agy acp mode from local startup config', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'acp-guard.db')
    const engine = new MemoryEngine({
      dbPath,
      llm: {
        mode: 'agy-acp',
        acpBinaryPath: '/opt/trusted/agy',
        acpModel: 'gemini-helium-low',
      },
    })
    engines.push(engine)
    const sig = new AbortController().signal

    expect(engine.getConfig().llm.mode).toBe('agy-acp')
    expect(engine.getConfig().llm.acpBinaryPath).toBe('/opt/trusted/agy')

    // Reject acpBinaryPath injection via settings.update, settings.testLlm, and settings.listHttpModels
    const updInject = await dispatchMagicMemoryAction(
      engine,
      'settings.update',
      { patch: { llm: { mode: 'agy-acp', acpBinaryPath: '/tmp/evil-shell' } } },
      sig,
    )
    expect(updInject.ok).toBe(false)
    if (!updInject.ok) expect(updInject.error.code).toBe('magic-memory/forbidden')

    const testInject = await dispatchMagicMemoryAction(
      engine,
      'settings.testLlm',
      { llm: { mode: 'agy-acp', acpBinaryPath: '/tmp/evil-shell' } },
      sig,
    )
    expect(testInject.ok).toBe(false)
    if (!testInject.ok) expect(testInject.error.code).toBe('magic-memory/forbidden')

    // Even without mode='agy-acp', passing acpBinaryPath to settings.testLlm is rejected
    const testInjectNoMode = await dispatchMagicMemoryAction(
      engine,
      'settings.testLlm',
      { llm: { acpBinaryPath: '/tmp/evil-shell' } },
      sig,
    )
    expect(testInjectNoMode.ok).toBe(false)
    if (!testInjectNoMode.ok) expect(testInjectNoMode.error.code).toBe('magic-memory/forbidden')

    const modelsInject = await dispatchMagicMemoryAction(
      engine,
      'settings.listHttpModels',
      { llm: { mode: 'agy-acp', acpBinaryPath: '/tmp/evil-shell' } },
      sig,
    )
    expect(modelsInject.ok).toBe(false)
    if (!modelsInject.ok) expect(modelsInject.error.code).toBe('magic-memory/forbidden')

    // Normal agy-acp settings updates (e.g. changing acpModel or echoing current acpBinaryPath) succeed
    const validUpdate = await dispatchMagicMemoryAction(
      engine,
      'settings.update',
      { patch: { llm: { mode: 'agy-acp', acpModel: 'gemini-4-hydrogen-low' } } },
      sig,
    )
    expect(validUpdate.ok).toBe(true)
    expect(engine.getConfig().llm.mode).toBe('agy-acp')
    expect(engine.getConfig().llm.acpModel).toBe('gemini-4-hydrogen-low')
    expect(engine.getConfig().llm.acpBinaryPath).toBe('/opt/trusted/agy')

    // Verify plugin_settings row NEVER stores acpBinaryPath
    const row = engine.storage.db
      .prepare('SELECT value_json FROM plugin_settings WHERE key = ?')
      .get('runtime_override') as { value_json: string }
    const persisted = JSON.parse(row.value_json) as { llm?: Record<string, unknown> }
    expect(persisted.llm?.['mode']).toBe('agy-acp')
    expect(persisted.llm?.['acpModel']).toBe('gemini-4-hydrogen-low')
    expect(Object.prototype.hasOwnProperty.call(persisted.llm ?? {}, 'acpBinaryPath')).toBe(false)

    // Verify agy acp adapter executes normally using local startup acpBinaryPath
    let spawnedCommand = ''
    const fakeSpawn: AcpSpawnLike = (cmd) => {
      spawnedCommand = cmd
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        exitCode: null as number | null,
        killed: false,
        kill() {
          this.killed = true
          this.exitCode = 0
          this.emit('exit', 0, 'SIGTERM')
          return true
        },
      })
      let buf = ''
      stdin.on('data', chunk => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string }
            if (msg.method === 'initialize') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`)
            } else if (msg.method === 'session/new') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-acp-ok' } })}\n`)
            } else if (msg.method === 'session/set_model' || msg.method === 'session/close') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
            } else if (msg.method === 'session/prompt') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-acp-ok', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } })}\n`)
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`)
            }
          }
          nl = buf.indexOf('\n')
        }
      })
      return child as unknown as ChildProcessWithoutNullStreams
    }

    const acpAdapter = createDefaultLlmAdapter(() => engine.getConfig().llm, {
      acpOptions: {
        spawnImpl: fakeSpawn,
        resolveBinaryImpl: p => p || null,
      },
    })
    try {
      const route = await acpAdapter.resolveRoute()
      expect(route).toEqual({ provider: AGY_ACP_PROVIDER_ID, model: 'gemini-4-hydrogen-low' })
      const outcome = await acpAdapter.complete({
        route,
        systemPrompt: 'Reply OK',
        userPrompt: 'Ping',
        maxTokens: 16,
        timeoutMs: 5_000,
        purpose: 'verify-acp-preserved',
      })
      expect(outcome.ok).toBe(true)
      expect(spawnedCommand).toBe('/opt/trusted/agy')
    } finally {
      acpAdapter.dispose?.()
    }
  })

  it('enforces RpcDispatchResolvers.allowAdminRpc gating across all privileged admin operations', async () => {
    const dir = makeTempDir()
    const engine = new MemoryEngine({ dbPath: join(dir, 'admin-rpc.db') })
    engines.push(engine)
    const sig = new AbortController().signal

    expect(Array.from(ADMIN_RPC_OPS).sort()).toEqual([
      'settings.listHttpModels',
      'settings.testDecision',
      'settings.testEmbedding',
      'settings.testLlm',
      'settings.update',
      'snapshots.restore',
    ])

    for (const op of ADMIN_RPC_OPS) {
      expect(isAdminRpcAction(op)).toBe(true)
      expect(isAdminRpcAction(`magic-memory/${op}`)).toBe(true)
      const denied = checkAdminRpcAccess(op, { allowAdminRpc: false })
      expect(denied?.ok).toBe(false)

      const rpc = await dispatchMagicMemoryAction(engine, op, {}, sig, { allowAdminRpc: false })
      expect(rpc.ok, `expected ${op} to be denied when allowAdminRpc=false`).toBe(false)
      if (!rpc.ok) expect(rpc.error.code).toBe('magic-memory/forbidden')
    }

    // Non-admin read/operational actions remain permitted when allowAdminRpc=false
    for (const safeOp of ['overview', 'settings.get', 'doctor', 'snapshots.list']) {
      expect(isAdminRpcAction(safeOp)).toBe(false)
      const rpc = await dispatchMagicMemoryAction(engine, safeOp, {}, sig, { allowAdminRpc: false })
      expect(rpc.ok, `expected ${safeOp} to succeed when allowAdminRpc=false`).toBe(true)
    }

    // Default (allowAdminRpc omitted) remains backward compatible
    const defaultUpd = await dispatchMagicMemoryAction(engine, 'settings.update', { patch: { enabled: true } }, sig)
    expect(defaultUpd.ok).toBe(true)
  })
})
