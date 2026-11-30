import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { dispatchMagicMemoryAction } from '../src/engine/rpc-dispatcher.js'
import {
  HttpOpenAiLlmAdapter,
  fetchHttpModels,
  inferHttpProviderName,
  resolveModelsEndpoint,
  type HttpFetchLike,
} from '../src/llm/http-adapter.js'
import {
  MAX_TURN_FIELD_CHARS,
  RETRY_SPLIT_AFTER,
  truncateHeadTail,
} from '../src/storage/turn-queue.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'dmm-qsnap-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEngine(dbPath = ':memory:'): MemoryEngine {
  const eng = new MemoryEngine({ dbPath })
  engines.push(eng)
  return eng
}

afterEach(() => {
  while (engines.length > 0) engines.pop()!.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('TurnQueueManager (Calm-Memory debounce, partitioning, poison-pill split, receipts)', () => {
  it('truncates oversized fields preserving both head context and conclusion tail within 20k chars', () => {
    const head = 'HEAD_CONTEXT_START '.repeat(1000)
    const middle = 'MIDDLE_NOISE '.repeat(3000)
    const tail = ' FINAL_CONCLUSION_DECISION_END'
    const huge = head + middle + tail
    const truncated = truncateHeadTail(huge, MAX_TURN_FIELD_CHARS)

    expect(truncated.length).toBeLessThanOrEqual(MAX_TURN_FIELD_CHARS)
    expect(truncated.startsWith('HEAD_CONTEXT_START')).toBe(true)
    expect(truncated.endsWith(tail)).toBe(true)
    expect(truncated).toContain('[truncated')
  })

  it('deduplicates identical turns and creates :revN continuations for growing same-event turns', () => {
    const engine = makeEngine()

    const r1 = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 's1',
      eventId: 'turn-42',
      userPrompt: 'Fix the flaky test',
      assistantResponse: 'Investigating...',
    })
    expect(r1.action).toBe('enqueued')
    expect(r1.item.eventId).toBe('turn-42')

    // Exact duplicate -> deduplicated
    const rDup = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 's1',
      eventId: 'turn-42',
      userPrompt: 'Fix the flaky test',
      assistantResponse: 'Investigating...',
    })
    expect(rDup.action).toBe('deduplicated')
    expect(rDup.item.id).toBe(r1.item.id)

    // Same eventId with updated assistant response -> :rev2 continuation
    const rRev2 = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 's1',
      eventId: 'turn-42',
      userPrompt: 'Fix the flaky test',
      assistantResponse: 'Investigating... Found root cause and patched retry timer.',
    })
    expect(rRev2.action).toBe('enqueued')
    expect(rRev2.item.eventId).toBe('turn-42:rev2')

    const rRev3 = engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 's1',
      eventId: 'turn-42',
      userPrompt: 'Fix the flaky test',
      assistantResponse: 'Investigating... Verified green across 5 runs.',
    })
    expect(rRev3.action).toBe('enqueued')
    expect(rRev3.item.eventId).toBe('turn-42:rev3')
  })

  it('enforces Calm-Memory 300s idle debounce and 900s max-wait gate', () => {
    const engine = makeEngine()
    const t0 = 1_700_000_000_000

    expect(engine.turnQueue.shouldProcessQueue({ now: t0 }).shouldProcess).toBe(false)

    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 's1',
      userPrompt: 'Turn 1',
      assistantResponse: 'Ans 1',
      createdAt: t0,
    })

    // 100s after newest -> still debouncing
    expect(engine.turnQueue.shouldProcessQueue({ now: t0 + 100_000 })).toMatchObject({
      shouldProcess: false,
      reason: 'debouncing',
    })

    // Force overrides debounce
    expect(engine.turnQueue.shouldProcessQueue({ now: t0 + 100_000, force: true })).toMatchObject({
      shouldProcess: true,
      reason: 'forced',
    })

    // 300s idle -> triggers
    expect(engine.turnQueue.shouldProcessQueue({ now: t0 + 300_000 })).toMatchObject({
      shouldProcess: true,
      reason: 'idle_debounce_reached',
    })

    // Continuous chatter keeps resetting idle clock, but 900s max wait triggers anyway!
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 's1',
      userPrompt: 'Turn 2',
      assistantResponse: 'Ans 2',
      createdAt: t0 + 850_000,
    })
    expect(engine.turnQueue.shouldProcessQueue({ now: t0 + 890_000 }).shouldProcess).toBe(false)
    expect(engine.turnQueue.shouldProcessQueue({ now: t0 + 900_000 })).toMatchObject({
      shouldProcess: true,
      reason: 'max_wait_reached',
    })
  })

  it('partitions claims by (harness, project, session), interleaves fresh/retry, splits poison pills after 3 retries, and supports receipts', () => {
    const engine = makeEngine()
    const t0 = 1_700_000_000_000

    // Two turns in session A, one turn in session B
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 'sess-A',
      userPrompt: 'A1',
      assistantResponse: 'R1',
      createdAt: t0,
    })
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: 'p1',
      sessionId: 'sess-A',
      userPrompt: 'A2',
      assistantResponse: 'R2',
      createdAt: t0 + 1000,
    })
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'dsh',
      projectId: 'p1',
      sessionId: 'sess-B',
      userPrompt: 'B1',
      assistantResponse: 'RB1',
      createdAt: t0 + 2000,
    })

    // 1. First claim gets ONLY sess-A's 2 turns (partitioned!)
    const claim1 = engine.turnQueue.claimBatch({ now: t0 + 5000 })
    expect(claim1).not.toBeNull()
    expect(claim1!.sessionId).toBe('sess-A')
    expect(claim1!.sourceHarness).toBe('agy')
    expect(claim1!.items).toHaveLength(2)
    expect(claim1!.isRetryBatch).toBe(false)
    expect(claim1!.singleItemSplit).toBe(false)

    // Release with failure (attempt 1 -> pending retry pool)
    const rel1 = engine.turnQueue.releaseBatch(claim1!.batchId, claim1!.leaseToken, 'transient timeout', 5)
    expect(rel1).toEqual({ releasedToPending: 2, markedFailed: 0 })

    // Next claim should interleave retry (since last claim was fresh)
    const claim2 = engine.turnQueue.claimBatch({ now: t0 + 6000 })
    expect(claim2!.sessionId).toBe('sess-A')
    expect(claim2!.isRetryBatch).toBe(true)
    expect(claim2!.items).toHaveLength(2)
    expect(claim2!.singleItemSplit).toBe(false)

    // Fail attempt 2 -> back to pending
    engine.turnQueue.releaseBatch(claim2!.batchId, claim2!.leaseToken, 'transient timeout 2', 5)

    // Next claim interleaves back to FRESH pool -> gets sess-B!
    const claimFreshB = engine.turnQueue.claimBatch({ now: t0 + 7000 })
    expect(claimFreshB!.sessionId).toBe('sess-B')
    expect(claimFreshB!.isRetryBatch).toBe(false)
    expect(claimFreshB!.items).toHaveLength(1)

    // Record receipt for crash-replay idempotency & acknowledge
    engine.turnQueue.recordBatchReceipt(claimFreshB!.batchId, { factsPromoted: 1 }, t0 + 7500)
    expect(engine.turnQueue.checkBatchReceipt(claimFreshB!.batchId)?.result).toEqual({ factsPromoted: 1 })
    expect(engine.turnQueue.acknowledgeBatch(claimFreshB!.batchId, claimFreshB!.leaseToken, 'Extracted 1 fact', t0 + 7600)).toBe(1)

    // Fail sess-A attempt 3 (so attempt_count becomes 3 === RETRY_SPLIT_AFTER)
    const claim3 = engine.turnQueue.claimBatch({ now: t0 + 8000 })
    expect(claim3!.items).toHaveLength(2)
    expect(claim3!.items[0]!.attemptCount).toBe(RETRY_SPLIT_AFTER)
    engine.turnQueue.releaseBatch(claim3!.batchId, claim3!.leaseToken, 'poison pill error', 5)

    // Attempt 4 MUST split poison pill down to a single item!
    const splitClaim = engine.turnQueue.claimBatch({ now: t0 + 9000 })
    expect(splitClaim).not.toBeNull()
    expect(splitClaim!.singleItemSplit).toBe(true)
    expect(splitClaim!.items).toHaveLength(1)
    expect(splitClaim!.items[0]!.userPrompt).toBe('A1')

    // Fail until maxAttempts=5 -> marked failed, then requeueFailedTurns restores it
    engine.turnQueue.releaseBatch(splitClaim!.batchId, splitClaim!.leaseToken, 'still failing', 5)
    const claim5 = engine.turnQueue.claimBatch({ now: t0 + 10_000 })
    expect(claim5!.items).toHaveLength(1)
    const relFinal = engine.turnQueue.releaseBatch(claim5!.batchId, claim5!.leaseToken, 'fatal', 5)
    expect(relFinal).toEqual({ releasedToPending: 0, markedFailed: 1 })

    const statsBefore = engine.turnQueue.getQueueStats(t0 + 11_000)
    expect(statsBefore.failed).toBe(1)
    expect(statsBefore.processed).toBe(1)

    const requeued = engine.turnQueue.requeueFailedTurns('p1')
    expect(requeued).toBe(1)
    expect(engine.turnQueue.getQueueStats(t0 + 11_000).failed).toBe(0)

    // Prune old processed turns
    const pruned = engine.turnQueue.pruneProcessedTurns(7, t0 + 10 * 86_400_000)
    expect(pruned).toBe(1)
  })
})

describe('SnapshotManager (online WAL VACUUM INTO, integrity_check, safe restore & meta_generation bump)', () => {
  it('creates verified WAL snapshots, lists them, and restores safely with pre_restore backup + generation bump', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'memory.db')
    const engine = makeEngine(dbPath)

    engine.upsertProject('p-snap', 'SnapRepo', dir)
    const m1 = engine.writeMemory({
      projectId: 'p-snap',
      category: 'ARCHITECTURE',
      content: 'Original state before risky migration.',
      importance: 90,
      sourceHarness: 'agy',
    }).memory

    // Create online snapshot while WAL is active
    const snap1 = engine.snapshots.createSnapshot('before-migration')
    expect(snap1.tag).toBe('before-migration')
    expect(snap1.sizeBytes).toBeGreaterThan(0)
    expect(snap1.schemaVersion).toBe(3)

    // Mutate DB after snapshot
    const m2 = engine.writeMemory({
      projectId: 'p-snap',
      category: 'CONFIG_VALUES',
      content: 'Accidental bad config value that must be rolled back.',
      importance: 50,
    }).memory
    expect(engine.listMemories({ projectId: 'p-snap' })).toHaveLength(2)

    const genBefore = engine.storage.getGeneration()
    expect(genBefore).toBe(1)

    // Restore snap1
    const restored = engine.snapshots.restoreSnapshot(snap1.filename)
    expect(restored.restoredFrom).toBe(snap1.filename)
    expect(restored.safetyBackup.tag).toBe('pre_restore')
    expect(restored.generation).toBeGreaterThan(genBefore)
    expect(engine.storage.getGeneration()).toBe(restored.generation)

    // Live MemoryEngine handle immediately reflects the restored snapshot!
    const afterMems = engine.listMemories({ projectId: 'p-snap' })
    expect(afterMems.map(m => m.id)).toEqual([m1.id])
    expect(engine.getMemory(m2.id)).toBeNull()

    // Reject path traversal & corrupted snapshot file
    expect(() => engine.snapshots.restoreSnapshot('../escape.db')).toThrow(/Invalid snapshot filename/i)
    writeFileSync(join(engine.snapshots.snapshotsDir!, 'corrupt.db'), 'not a sqlite file')
    expect(() => engine.snapshots.restoreSnapshot('corrupt.db')).toThrow(/corrupted snapshot/i)

    // Verify RPC dispatcher exposes snapshots.*, queue.*, and llm settings cleanly
    const ac = new AbortController()
    const listRpc = await dispatchMagicMemoryAction(engine, 'snapshots.list', {}, ac.signal)
    expect(listRpc.ok).toBe(true)
    expect((listRpc as { ok: true; value: { snapshots: unknown[] } }).value.snapshots.length).toBeGreaterThanOrEqual(2)

    const qStatusRpc = await dispatchMagicMemoryAction(engine, 'queue.status', {}, ac.signal)
    expect(qStatusRpc.ok).toBe(true)

    const settingsRpc = await dispatchMagicMemoryAction(
      engine,
      'settings.update',
      {
        patch: {
          llm: {
            mode: 'http-only',
            endpoint: 'https://api.example.com/v1',
            model: 'gpt-4o-mini',
            apiKey: 'sk-test-secret-123456',
          },
        },
      },
      ac.signal,
    )
    expect(settingsRpc.ok).toBe(true)
    const llmSettings = (settingsRpc as {
      ok: true
      value: { settings: { llm?: { mode: string; hasApiKey: boolean; apiKeyPreview: string; model: string } } }
    }).value.settings.llm
    expect(llmSettings?.mode).toBe('http-only')
    expect(llmSettings?.model).toBe('gpt-4o-mini')
    expect(llmSettings?.hasApiKey).toBe(true)
    expect(llmSettings?.apiKeyPreview).not.toContain('secret-123')
  })

  it('discovers OpenAI-compatible GET /models with Gemini prefix normalization, caching, and graceful fallback', async () => {
    expect(resolveModelsEndpoint('https://generativelanguage.googleapis.com/v1beta/openai/')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/models',
    )
    expect(resolveModelsEndpoint('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/v1/models',
    )
    expect(inferHttpProviderName('https://generativelanguage.googleapis.com/v1beta/openai')).toBe('Gemini API (HTTP)')
    expect(inferHttpProviderName('https://api.deepseek.com/v1')).toBe('DeepSeek (HTTP)')
    expect(inferHttpProviderName('http://localhost:11434/v1')).toBe('Ollama (Local HTTP)')

    let fetchCount = 0
    const mockFetch: HttpFetchLike = async (input, init) => {
      fetchCount += 1
      expect(String(input)).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models')
      expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer AIza-demo-key')
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () =>
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'models/gemini-4-hydrogen', owned_by: 'google' },
              { id: 'models/gemini-3.8-flash', owned_by: 'google' },
            ],
          }),
      }
    }

    const cfg = {
      mode: 'host-or-http' as const,
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-3.8-flash',
      apiKey: 'AIza-demo-key',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutMs: 15_000,
    }

    const adapter = new HttpOpenAiLlmAdapter(() => cfg, mockFetch)
    const first = await adapter.listAvailableModels()
    const second = await adapter.listAvailableModels()

    expect(fetchCount).toBe(1) // Served from TTL cache on second call
    expect(first.map(m => m.id)).toEqual(['gemini-3.8-flash', 'gemini-4-hydrogen'])
    expect(first[0]?.providerName).toBe('Gemini API (HTTP)')
    expect(second).toEqual(first)

    // Live fetchHttpModels handles errors gracefully and retains configured model fallback
    const failed = await fetchHttpModels(cfg, async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => '{"error":"bad key"}',
    }))
    expect(failed.ok).toBe(false)
    expect(failed.message).toContain('HTTP 401')
    expect(failed.models.map(m => m.id)).toEqual(['gemini-3.8-flash'])

    // Engine RPC settings.listHttpModels works with draft payload
    const dir = makeTempDir()
    const engine = new MemoryEngine(
      { dbPath: join(dir, 'models.db') },
      { fetchImpl: mockFetch as never },
    )
    engines.push(engine)
    const rpcRes = await dispatchMagicMemoryAction(
      engine,
      'settings.listHttpModels',
      { llm: cfg },
      new AbortController().signal,
    )
    expect(rpcRes.ok).toBe(true)
    const val = (rpcRes as { ok: true; value: { ok: boolean; models: Array<{ id: string }> } }).value
    expect(val.ok).toBe(true)
    expect(val.models.map(m => m.id)).toEqual(['gemini-3.8-flash', 'gemini-4-hydrogen'])
  })
})
