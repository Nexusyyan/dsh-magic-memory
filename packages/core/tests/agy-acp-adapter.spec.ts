import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  AGY_ACP_PROVIDER_ID,
  AgyAcpLlmAdapter,
  DEFAULT_AGY_ACP_MODEL,
  MemoryEngine,
  createDefaultLlmAdapter,
  normalizeSharedLlmConfig,
  resolveAuditLlmRoute,
  type AcpSpawnLike,
  type SharedLlmConfig,
} from '../src/index.js'

interface FakeRpcRecord {
  readonly method?: string
  readonly id?: number
  readonly params?: Record<string, unknown>
  readonly result?: unknown
  readonly error?: unknown
}

function createFakeAcpSpawner(
  handler: (
    msg: FakeRpcRecord,
    emit: (obj: Record<string, unknown>) => void,
    child: EventEmitter & { exitCode: number | null; killed: boolean },
  ) => void,
) {
  const spawns: {
    command: string
    args: readonly string[]
    cwd: string
    env: NodeJS.ProcessEnv
  }[] = []
  const received: FakeRpcRecord[] = []

  const spawnImpl: AcpSpawnLike = (command, args, options) => {
    spawns.push({ command, args, cwd: options.cwd, env: options.env })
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

    const emitObj = (obj: Record<string, unknown>) => {
      stdout.write(`${JSON.stringify(obj)}\n`)
    }

    let buf = ''
    stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.length > 0) {
          const parsed = JSON.parse(line) as FakeRpcRecord
          received.push(parsed)
          handler(parsed, emitObj, child)
        }
        nl = buf.indexOf('\n')
      }
    })

    return child as unknown as ChildProcessWithoutNullStreams
  }

  return { spawnImpl, spawns, received }
}

describe('AgyAcpLlmAdapter', () => {
  const baseCfg = (overrides: Partial<SharedLlmConfig> = {}): SharedLlmConfig =>
    normalizeSharedLlmConfig({
      mode: 'agy-acp',
      acpModel: 'gemini-4-hydrogen-low',
      timeoutMs: 30_000,
      ...overrides,
    })

  it('completes a prompt via JSON-RPC, enforces recursion guards, denies tool permission, and closes session', async () => {
    const fake = createFakeAcpSpawner((msg, emit) => {
      if (msg.method === 'initialize') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-1',
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
              ],
            },
          },
        })
      } else if (msg.method === 'session/set_model') {
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        // Trigger a server-initiated permission request to verify fail-closed cancellation
        emit({
          jsonrpc: '2.0',
          id: 999,
          method: 'session/request_permission',
          params: { sessionId: 'sess-1', toolCall: { title: 'run shell' } },
        })
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '{"ok":' },
            },
          },
        })
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'true}' },
            },
          },
        })
        emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      } else if (msg.method === 'session/close') {
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })

    const adapter = new AgyAcpLlmAdapter(() => baseCfg(), {
      spawnImpl: fake.spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
    })

    try {
      const route = await adapter.resolveRoute()
      expect(route).toEqual({ provider: AGY_ACP_PROVIDER_ID, model: 'gemini-4-hydrogen-low' })

      const outcome = await adapter.complete({
        route,
        systemPrompt: 'Return JSON only.',
        userPrompt: 'Ping',
        maxTokens: 256,
        timeoutMs: 10_000,
        purpose: 'test',
      })

      expect(outcome).toEqual({
        ok: true,
        text: '{"ok":true}',
        route: { provider: AGY_ACP_PROVIDER_ID, model: 'gemini-4-hydrogen-low' },
      })

      // Verify recursion guard env & CLI flags (including isolated --app-data-dir)
      expect(fake.spawns).toHaveLength(1)
      expect(fake.spawns[0]!.args).toContain('acp')
      expect(fake.spawns[0]!.args).toContain('--app-data-dir')
      expect(fake.spawns[0]!.args).toContain('magic-memory-acp')
      expect(fake.spawns[0]!.args).toContain('--include-default-customizations=false')
      expect(fake.spawns[0]!.env['AGY_INTERNAL_INVOCATION']).toBe('1')
      expect(fake.spawns[0]!.env['MAGIC_MEMORY_INTERNAL']).toBe('1')

      // Verify model selection, permission denial, and session close
      expect(fake.received.some(m => m.method === 'session/set_model' && m.params?.['modelId'] === 'gemini-4-hydrogen-low')).toBe(true)
      expect(fake.received.some(m => m.id === 999 && (m.result as { outcome?: { outcome?: string } })?.outcome?.outcome === 'cancelled')).toBe(true)
      expect(fake.received.some(m => m.method === 'session/close' && m.params?.['sessionId'] === 'sess-1')).toBe(true)

      // Opportunistically cached models from session/new
      const models = await adapter.listAvailableModels()
      expect(models.map(m => m.id)).toEqual(['gemini-4-neon-high', 'gemini-4-hydrogen-low'])
    } finally {
      adapter.dispose()
    }
  })

  it('supports model family slug via session/set_config_option', async () => {
    const fake = createFakeAcpSpawner((msg, emit) => {
      if (msg.method === 'initialize') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-fam',
            models: { availableModels: [] },
            configOptions: [
              { id: 'model', options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }] },
              { id: 'thought_level', options: [{ value: 'low', name: 'Low' }] },
            ],
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-fam',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } },
          },
        })
        emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      } else if (msg.method === 'session/close') {
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })

    const adapter = new AgyAcpLlmAdapter(() => baseCfg({ acpModel: 'gemini-4-hydrogen' }), {
      spawnImpl: fake.spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
    })

    try {
      const outcome = await adapter.complete({
        route: { provider: AGY_ACP_PROVIDER_ID, model: 'gemini-4-hydrogen' },
        systemPrompt: 'Say OK',
        userPrompt: 'Ping',
        maxTokens: 16,
        timeoutMs: 10_000,
        purpose: 'test-family',
      })
      expect(outcome.ok).toBe(true)
      expect(fake.received.some(m => m.method === 'session/set_config_option' && m.params?.['configId'] === 'model' && m.params?.['value'] === 'gemini-4-hydrogen')).toBe(true)
      expect(fake.received.some(m => m.method === 'session/set_config_option' && m.params?.['configId'] === 'thought_level' && m.params?.['value'] === 'low')).toBe(true)
    } finally {
      adapter.dispose()
    }
  })

  it('surfaces actionable error when agy CLI is not authenticated (-32000)', async () => {
    const fake = createFakeAcpSpawner((msg, emit) => {
      if (msg.method === 'initialize') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } })
      }
    })

    const adapter = new AgyAcpLlmAdapter(() => baseCfg(), {
      spawnImpl: fake.spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
    })

    try {
      const outcome = await adapter.complete({
        route: { provider: AGY_ACP_PROVIDER_ID, model: DEFAULT_AGY_ACP_MODEL },
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxTokens: 64,
        timeoutMs: 10_000,
        purpose: 'test-auth',
      })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.failureClass).toBe('provider_error')
        expect(outcome.message).toContain('agy acp --login')
      }
    } finally {
      adapter.dispose()
    }
  })

  it('routes according to SharedLlmMode in createDefaultLlmAdapter', async () => {
    let cfg = baseCfg({
      mode: 'agy-acp',
      endpoint: 'http://127.0.0.1:9090/v1',
      model: 'deepseek-v4.1-flash',
      acpModel: 'gemini-4-hydrogen-low',
    })
    const adapter = createDefaultLlmAdapter(() => cfg, {
      acpOptions: { resolveBinaryImpl: () => '/usr/local/bin/agy' },
    })
    try {
      expect(await adapter.resolveRoute()).toEqual({
        provider: 'agy-acp',
        model: 'gemini-4-hydrogen-low',
      })
      // Explicit HTTP override still works even in agy-acp mode
      expect(await adapter.resolveRoute({ provider: 'http', model: 'deepseek-v4.1-flash' })).toEqual({
        provider: 'http',
        model: 'deepseek-v4.1-flash',
      })

      cfg = baseCfg({
        mode: 'http-only',
        endpoint: 'http://127.0.0.1:9090/v1',
        model: 'deepseek-v4.1-flash',
      })
      expect(await adapter.resolveRoute()).toEqual({
        provider: 'http',
        model: 'deepseek-v4.1-flash',
      })
      expect(await adapter.resolveRoute({ provider: 'agy-acp', model: 'gemini-4-hydrogen-low' })).toBeNull()
    } finally {
      adapter.dispose?.()
    }
  })

  it('MemoryEngine preserves HTTP fields when switching mode to agy-acp and refreshes cross-process overrides', async () => {
    const engine = new MemoryEngine({ dbPath: ':memory:' })
    try {
      await engine.updateSettings({
        llm: {
          mode: 'host-or-http',
          endpoint: 'http://198.51.100.10:9090/v1',
          model: 'deepseek-v4.1-flash',
          apiKey: 'sk-test-secret-key-123456',
        },
      })
      const updated = await engine.updateSettings({
        llm: {
          mode: 'agy-acp',
          acpModel: 'gemini-4-hydrogen-low',
        },
      })
      expect(updated.settings.llm?.mode).toBe('agy-acp')
      expect(updated.settings.llm?.acpModel).toBe('gemini-4-hydrogen-low')
      expect(updated.settings.llm?.endpoint).toBe('http://198.51.100.10:9090/v1')
      expect(updated.settings.llm?.model).toBe('deepseek-v4.1-flash')
      expect(updated.settings.llm?.hasApiKey).toBe(true)
    } finally {
      engine.dispose()
    }
  })

  it('preserves substantive agy-acp failure instead of clobbering it with downstream HTTP no_models error', async () => {
    const fake = createFakeAcpSpawner((msg, emit) => {
      if (msg.method === 'initialize') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'ACP upstream overloaded' } })
      }
    })

    const cfg = baseCfg({
      mode: 'agy-acp',
      endpoint: 'http://127.0.0.1:9090/v1',
      model: 'deepseek-v4.1-flash',
      acpModel: 'gemini-4-hydrogen-low',
    })
    const adapter = createDefaultLlmAdapter(() => cfg, {
      acpOptions: {
        spawnImpl: fake.spawnImpl,
        resolveBinaryImpl: () => '/usr/local/bin/agy',
      },
    })

    try {
      const route = await adapter.resolveRoute({ provider: 'agy-acp', model: 'gemini-4-hydrogen-low' })
      expect(route).toEqual({ provider: 'agy-acp', model: 'gemini-4-hydrogen-low' })

      const outcome = await adapter.complete({
        route,
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxTokens: 64,
        timeoutMs: 10_000,
        purpose: 'test-preserve-error',
      })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.failureClass).toBe('provider_error')
        expect(outcome.message).toContain('ACP upstream overloaded')
        expect(outcome.message).not.toContain('HTTP adapter cannot serve provider')
      }
    } finally {
      adapter.dispose?.()
    }
  })

  it('aborts and times out queued callers in withMutex without deadlocking subsequent turns', async () => {
    let releaseFirstPrompt: (() => void) | null = null
    let promptCount = 0

    const fake = createFakeAcpSpawner((msg, emit) => {
      if (msg.method === 'initialize') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-${promptCount + 1}` } })
      } else if (msg.method === 'session/set_model' || msg.method === 'session/close') {
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        promptCount += 1
        const sid = String(msg.params?.['sessionId'] ?? '')
        const finish = () => {
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `OK-${sid}` } } },
          })
          emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
        if (promptCount === 1) releaseFirstPrompt = finish
        else finish()
      }
    })

    const adapter = new AgyAcpLlmAdapter(() => baseCfg(), {
      spawnImpl: fake.spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
    })

    try {
      const route = { provider: AGY_ACP_PROVIDER_ID, model: DEFAULT_AGY_ACP_MODEL }
      const p1 = adapter.complete({ route, systemPrompt: 's', userPrompt: '1', maxTokens: 32, timeoutMs: 5_000, purpose: 'p1' })
      // Wait until Call #1 holds the mutex inside session/prompt
      await new Promise(r => setTimeout(r, 30))

      // Call #2 times out waiting on mutex
      const started2 = Date.now()
      const res2 = await adapter.complete({ route, systemPrompt: 's', userPrompt: '2', maxTokens: 32, timeoutMs: 90, purpose: 'p2' })
      expect(Date.now() - started2).toBeLessThan(1_000)
      expect(res2.ok).toBe(false)
      if (!res2.ok) expect(res2.failureClass).toBe('provider_timeout')

      // Call #3 is aborted by caller AbortSignal while queued on mutex
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 40)
      const res3 = await adapter.complete({ route, systemPrompt: 's', userPrompt: '3', maxTokens: 32, timeoutMs: 5_000, purpose: 'p3', signal: ac.signal })
      expect(res3.ok).toBe(false)
      if (!res3.ok) expect(res3.failureClass).toBe('aborted')

      // Unblock Call #1; Call #4 must then acquire the mutex cleanly (no deadlock)
      expect(releaseFirstPrompt).not.toBeNull()
      releaseFirstPrompt!()
      const res1 = await p1
      expect(res1.ok).toBe(true)

      const res4 = await adapter.complete({ route, systemPrompt: 's', userPrompt: '4', maxTokens: 32, timeoutMs: 5_000, purpose: 'p4' })
      expect(res4.ok).toBe(true)
      if (res4.ok) expect(res4.text).toBe('OK-sess-2')
    } finally {
      adapter.dispose()
    }
  })

  it('tears down wedged subprocess on RPC timeout, escalates SIGTERM to SIGKILL, and respawns cleanly', async () => {
    let spawnIndex = 0
    const signalsSent: string[] = []

    const spawnImpl: AcpSpawnLike = () => {
      spawnIndex += 1
      const currentSpawn = spawnIndex
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        exitCode: null as number | null,
        killed: false,
        kill(sig?: NodeJS.Signals | number) {
          const label = String(sig ?? 'SIGTERM')
          signalsSent.push(`${currentSpawn}:${label}`)
          // First child ignores SIGTERM to prove SIGKILL escalation works
          if (currentSpawn === 1 && label === 'SIGTERM') return true
          this.killed = true
          this.exitCode = 0
          this.emit('exit', 0, label)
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
            const msg = JSON.parse(line) as FakeRpcRecord
            if (msg.method === 'initialize') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`)
            } else if (msg.method === 'session/new') {
              // First spawn wedges on session/new; second spawn responds normally
              if (currentSpawn === 2) {
                stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-recovered' } })}\n`)
              }
            } else if (msg.method === 'session/set_model' || msg.method === 'session/close') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
            } else if (msg.method === 'session/prompt') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-recovered', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RECOVERED' } } } })}\n`)
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`)
            }
          }
          nl = buf.indexOf('\n')
        }
      })

      return child as unknown as ChildProcessWithoutNullStreams
    }

    const adapter = new AgyAcpLlmAdapter(() => baseCfg(), {
      spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
      killGraceMs: 40,
    })

    try {
      const route = { provider: AGY_ACP_PROVIDER_ID, model: DEFAULT_AGY_ACP_MODEL }
      const timedOutRes = await adapter.complete({
        route,
        systemPrompt: 's',
        userPrompt: 'u',
        maxTokens: 32,
        timeoutMs: 90,
        purpose: 'test-hang',
      })
      expect(timedOutRes.ok).toBe(false)
      if (!timedOutRes.ok) expect(timedOutRes.failureClass).toBe('provider_timeout')

      // Allow grace timer to escalate SIGTERM -> SIGKILL
      await new Promise(r => setTimeout(r, 80))
      expect(signalsSent).toContain('1:SIGTERM')
      expect(signalsSent).toContain('1:SIGKILL')

      // Next request spawns a fresh subprocess and succeeds
      const recovered = await adapter.complete({
        route,
        systemPrompt: 's',
        userPrompt: 'u',
        maxTokens: 32,
        timeoutMs: 5_000,
        purpose: 'test-recover',
      })
      expect(recovered.ok).toBe(true)
      if (recovered.ok) expect(recovered.text).toBe('RECOVERED')
      expect(spawnIndex).toBe(2)
    } finally {
      adapter.dispose()
    }
  })

  it('never falls through into HttpOpenAiLlmAdapter when mode is agy-acp', async () => {
    let httpCalls = 0
    const cfg = baseCfg({
      mode: 'agy-acp',
      endpoint: 'http://127.0.0.1:9090/v1',
      model: 'deepseek-v4.1-flash',
      acpModel: 'gemini-4-hydrogen-low',
    })
    const adapter = createDefaultLlmAdapter(() => cfg, {
      fetchImpl: async () => {
        httpCalls += 1
        return { ok: true, status: 200, text: async () => '{}' }
      },
      acpOptions: { resolveBinaryImpl: () => null },
    })

    try {
      const res = await adapter.complete({
        route: null,
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxTokens: 32,
        timeoutMs: 2_000,
        purpose: 'test-no-fallthrough',
      })
      expect(res.ok).toBe(false)
      expect(httpCalls).toBe(0)
      if (!res.ok) {
        expect(res.failureClass).toBe('no_models')
        expect(res.message).toContain('Antigravity CLI')
      }
    } finally {
      adapter.dispose?.()
    }
  })

  it('resolves dedicated audit route with automatic ACP effort upgrade and forwards reasoningEffort to thought_level', async () => {
    expect(DEFAULT_AGY_ACP_MODEL).toBe('gemini-helium-low')
    const recordedSetConfigs: Array<{ configId?: string; value?: string }> = []
    const fake = createFakeAcpSpawner((msg, emit) => {
      if (msg.method === 'initialize') {
        emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-effort',
            models: {
              currentModelId: 'gemini-helium-low',
              availableModels: [
                { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
                { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
                { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
                { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
              ],
            },
            configOptions: [
              { id: 'model', options: [{ value: 'custom-config-model', name: 'Custom' }] },
              { id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
            ],
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        recordedSetConfigs.push({
          configId: String(msg.params?.['configId'] ?? ''),
          value: String(msg.params?.['value'] ?? ''),
        })
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/set_model' || msg.method === 'session/close') {
        emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        const sid = String(msg.params?.['sessionId'] ?? '')
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<audit></audit>' } } },
        })
        emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }
    })

    const adapter = new AgyAcpLlmAdapter(() => baseCfg({ acpModel: DEFAULT_AGY_ACP_MODEL }), {
      spawnImpl: fake.spawnImpl,
      resolveBinaryImpl: () => '/usr/local/bin/agy',
    })

    try {
      // 1. Auto-upgrade effort suffix when auditModel is blank (helium-low -> helium-high / helium-xhigh)
      const autoHigh = await resolveAuditLlmRoute(adapter, {
        provider: '',
        model: '',
        auditProvider: '',
        auditModel: '',
        auditEffort: 'high',
      })
      expect(autoHigh).toEqual({ provider: AGY_ACP_PROVIDER_ID, model: 'gemini-helium-high' })

      const autoXHigh = await resolveAuditLlmRoute(adapter, {
        provider: '',
        model: '',
        auditProvider: '',
        auditModel: '',
        auditEffort: 'xhigh',
      })
      expect(autoXHigh).toEqual({ provider: AGY_ACP_PROVIDER_ID, model: 'gemini-helium-xhigh' })

      // 2. Explicit auditModel override takes priority
      const explicitNeon = await resolveAuditLlmRoute(adapter, {
        provider: '',
        model: '',
        auditProvider: 'agy-acp',
        auditModel: 'gemini-4-neon-high',
        auditEffort: 'high',
      })
      expect(explicitNeon).toEqual({ provider: AGY_ACP_PROVIDER_ID, model: 'gemini-4-neon-high' })

      // 3. Config-option fallback honors reasoningEffort instead of hardcoding low
      const res = await adapter.complete({
        route: { provider: AGY_ACP_PROVIDER_ID, model: 'custom-config-model' },
        systemPrompt: 'audit',
        userPrompt: 'items',
        maxTokens: 256,
        timeoutMs: 5_000,
        purpose: 'magic-memory-dream-audit',
        reasoningEffort: 'xhigh',
      })
      expect(res.ok).toBe(true)
      expect(recordedSetConfigs).toContainEqual({ configId: 'thought_level', value: 'high' })
    } finally {
      adapter.dispose()
    }
  })
})
