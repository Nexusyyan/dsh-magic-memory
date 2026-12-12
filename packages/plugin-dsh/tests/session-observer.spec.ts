import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { DreamerScheduler } from '../src/background/dreamer.js'
import { SessionExtractor, dshSessionEventsToTranscriptEntries } from '../src/background/extractor.js'
import { registerSessionObserver } from '../src/hooks/session-observer.js'
import { MagicMemoryService } from '../src/service/memory-service.js'

const contexts: Context[] = []
const tempDirs: string[] = []

function makeTempDir(prefix = 'dmm-obs-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

function makeMockLlm(responder: (systemPrompt: string, userPrompt: string) => string) {
  return {
    stream: async function* (req: {
      messages: { role: string; content: { type: string; text?: string }[] }[]
    }): AsyncGenerator<StreamChunk> {
      const sys = req.messages.find(m => m.role === 'system')?.content?.[0]?.text ?? ''
      const user = req.messages.find(m => m.role === 'user')?.content?.[0]?.text ?? ''
      const reply = responder(sys, user)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: 'stop' }
    },
    listModels: () => [{ provider: 'mock', model: 'mock-aux' }],
  }
}

function createFakeSession(
  sessionId: string,
  cwd: string,
  turns: { role: 'user' | 'assistant'; text: string; sourceKind?: string }[],
): Session {
  const events: SessionEvent[] = []
  let seq = 0
  for (const turn of turns) {
    seq += 1
    if (turn.role === 'user') {
      events.push({
        type: 'user/message',
        seq,
        timestamp: Date.now(),
        data: {
          content: [{ type: 'text', text: turn.text }],
          source: { kind: turn.sourceKind ?? 'user' },
        },
      } as unknown as SessionEvent)
    } else {
      events.push({
        type: 'assistant/message',
        seq,
        timestamp: Date.now(),
        data: {
          message: createAssistantMessage({
            content: [{ type: 'text', text: turn.text }],
            source: { provider: 'mock', model: 'mock-main' },
          }),
        },
      } as unknown as SessionEvent)
    }
  }
  return {
    id: sessionId,
    header: { id: sessionId, cwd, origin: 'user', createdAt: Date.now() },
    snapshotEvents: () => [...events],
  } as unknown as Session
}

afterEach(() => {
  while (contexts.length > 0) contexts.pop()!.fiber.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('DSH SessionExtractor, SessionObserver & DreamerScheduler Integration', () => {
  it('filters synthetic magic-memory messages when converting DSH SessionEvents to TranscriptEntries', () => {
    const sess = createFakeSession('sess-conv', '/tmp/conv', [
      { role: 'user', text: '<magic-memory-baseline>injected</magic-memory-baseline>', sourceKind: 'magic-memory' },
      { role: 'user', text: 'Real human question about SQLite WAL locking.' },
      { role: 'assistant', text: 'We set busy_timeout to 5000ms.' },
    ])
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const entries = dshSessionEventsToTranscriptEntries(sess.snapshotEvents())
    expect(entries).toHaveLength(2)
    expect(entries[0]?.role).toBe('user')
    expect(entries[0]?.seq).toBe(2)
    expect(entries[1]?.role).toBe('assistant')
    expect(entries[1]?.seq).toBe(3)
  })

  it('extracts episode, promotes facts with sourceHarness="dsh", deduplicates on compaction rescue, and advances watermark', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide(
      'llm' as never,
      makeMockLlm(() => `
<extract>
  <episode type="bugfix" importance="80">
    <title>Fixed SQLite busy lock retry</title>
    <summary>Added WAL mode and 5000ms busy_timeout so concurrent CLI processes do not hit SQLITE_BUSY.</summary>
    <decision>Enable WAL pragma at connection open</decision>
  </episode>
  <facts>
    <fact category="PROJECT_RULES" importance="90">Always configure SQLite with WAL mode and busy_timeout=5000.</fact>
    <fact category="CONSTRAINTS" importance="85">Zero native C++ SQLite addons allowed; rely exclusively on node:sqlite.</fact>
  </facts>
  <user_observations>
    <user_observation>User prefers running vitest with --run in CI scripts.</user_observation>
  </user_observations>
</extract>`) as never,
    )

    const service = new MagicMemoryService(ctx, {
      dbPath: ':memory:',
      extractor: { enabled: true, triggerTokens: 10, onCompaction: true },
    })
    const extractor = new SessionExtractor(ctx, service)
    const proj = service.upsertProject('proj-ext', 'Ext', '/ext')

    const session = createFakeSession('sess-ext-1', '/ext', [
      { role: 'user', text: 'We are hitting SQLITE_BUSY under parallel runs, please fix it without native modules.' },
      { role: 'assistant', text: 'I enabled WAL mode and PRAGMA busy_timeout = 5000 on node:sqlite.' },
    ])

    const res = await extractor.extractSession({
      session,
      projectId: proj.projectId,
      force: true,
    })

    expect(res.status).toBe('extracted')
    expect(res.episode?.title).toBe('Fixed SQLite busy lock retry')
    expect(res.episode?.sourceHarness).toBe('dsh')
    expect(res.factsPromoted).toBe(2)
    expect(res.factsDeduplicated).toBe(0)
    expect(res.observationsRecorded).toBe(0)

    const mems = service.listMemories({ projectId: proj.projectId })
    expect(mems).toHaveLength(2)
    expect(mems.every(m => m.sourceHarness === 'dsh')).toBe(true)
    expect(service.listEpisodes(proj.projectId)).toHaveLength(1)
    expect(service.listPendingUserObservations()).toHaveLength(0)
    expect(service.getSessionState('sess-ext-1')?.lastExtractedSeq).toBe(2)

    // Compaction rescue over explicit range deduplicates cleanly
    const res2 = await extractor.extractSession({
      session,
      projectId: proj.projectId,
      explicitRange: { startSeq: 1, endSeq: 2 },
      force: true,
    })
    expect(res2.status).toBe('extracted')
    expect(res2.factsPromoted).toBe(0)
    expect(res2.factsDeduplicated).toBe(2)
  })

  it('SessionObserver indexes human highlights, ignores synthetic messages, rescues facts on compaction/summary, and extracts on turn/end', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide(
      'llm' as never,
      makeMockLlm(() => `
<extract>
  <episode type="debugging" importance="82">
    <title>Rescued compaction decision</title>
    <summary>Preserved Redis cluster timeout constraint before compaction folded earlier turns.</summary>
  </episode>
  <facts>
    <fact category="CONSTRAINTS" importance="88">Redis cluster command timeout must stay <= 1500ms in production.</fact>
  </facts>
</extract>`) as never,
    )

    const service = new MagicMemoryService(ctx, {
      dbPath: ':memory:',
      extractor: { enabled: true, triggerTokens: 100_000, onCompaction: true, cooldownSeconds: 0 },
    })
    const extractor = new SessionExtractor(ctx, service)
    registerSessionObserver(ctx, service, extractor)

    const cwd = makeTempDir('dmm-obs-proj-')
    const proj = await service.resolveAndRegisterProject(cwd)
    const sess = createFakeSession('sess-obs-1', cwd, [
      { role: 'user', text: 'Remember that Redis cluster command timeout must stay <= 1500ms in production.' },
      { role: 'assistant', text: 'Understood, I configured commandTimeout: 1500 in the cluster client.' },
    ])

    // 1. Genuine user + assistant messages -> indexed
    ctx.emit('session/event' as never, sess, {
      type: 'user/message',
      seq: 1,
      timestamp: Date.now(),
      data: {
        content: [{ type: 'text', text: 'Remember that Redis cluster command timeout must stay <= 1500ms in production.' }],
        source: { kind: 'user' },
      },
    })
    ctx.emit('session/event' as never, sess, {
      type: 'assistant/message',
      seq: 2,
      timestamp: Date.now(),
      data: {
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Understood, I configured commandTimeout: 1500 in the cluster client.' }],
          source: { provider: 'mock', model: 'mock-main' },
        }),
      },
    })
    // 2. Synthetic magic-memory message -> MUST NOT be indexed into session_highlights!
    ctx.emit('session/event' as never, sess, {
      type: 'user/message',
      seq: 3,
      timestamp: Date.now(),
      data: {
        content: [{ type: 'text', text: '<magic-memory-baseline>synthetic text should not loop</magic-memory-baseline>' }],
        source: { kind: 'magic-memory' },
      },
    })

    const searchSynth = await service.search({
      query: 'synthetic text should not loop',
      projectId: proj.projectId,
      sources: ['session'],
      includeVisible: true,
    })
    expect(searchSynth.hits).toHaveLength(0)

    const searchHuman = await service.search({
      query: 'Redis cluster command timeout',
      projectId: proj.projectId,
      sources: ['session'],
      includeVisible: true,
    })
    // Both genuine user/message and assistant/message highlights match; synthetic magic-memory is excluded
    expect(searchHuman.hits).toHaveLength(2)
    expect(searchHuman.hits.every(h => h.sourceHarness === 'dsh')).toBe(true)

    // 3. Native DSH compaction/summary -> rescues facts asynchronously
    ctx.emit('session/event' as never, sess, {
      type: 'compaction/summary',
      seq: 4,
      timestamp: Date.now(),
      data: { shadowedRange: { start: 1, end: 2 } },
    })
    await new Promise(r => setTimeout(r, 40))

    const rescued = service.listMemories({ projectId: proj.projectId })
    expect(rescued.some(m => m.content.includes('1500ms') && m.sourceHarness === 'dsh')).toBe(true)
    expect(service.listEpisodes(proj.projectId).some(e => e.title === 'Rescued compaction decision')).toBe(true)

    // 4. turn/end incremental extraction triggers when token threshold (>= 1000 tokens) is met
    const cwd2 = makeTempDir('dmm-obs-turn-')
    const proj2 = await service.resolveAndRegisterProject(cwd2)
    await service.updateSettings({ extractor: { triggerTokens: 1000, cooldownSeconds: 0 } })
    const longDetail = 'Detailed Redis cluster failover and latency budget analysis. '.repeat(90)
    const sess2 = createFakeSession('sess-obs-2', cwd2, [
      { role: 'user', text: `Please enforce strict 1500ms timeout on all Redis cluster commands in production. ${longDetail}` },
      { role: 'assistant', text: `Done -- set commandTimeout to 1500ms in the Redis cluster config. ${longDetail}` },
    ])
    ctx.emit('session/event' as never, sess2, {
      type: 'turn/end',
      seq: 3,
      timestamp: Date.now(),
      data: {},
    })
    await new Promise(r => setTimeout(r, 80))

    expect(service.listMemories({ projectId: proj2.projectId }).some(m => m.content.includes('1500ms'))).toBe(true)
  })

  it('runs DSH DreamerScheduler over ctx.llm adapter and cleans up timer on Cordis disposal', async () => {
    const repoDir = makeTempDir('dmm-dsh-dream-')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src', 'db.ts'), 'export const DB_MODE = "WAL";\n')

    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide(
      'llm' as never,
      makeMockLlm((sys, user) => {
        if (sys.includes('<curate>')) {
          const ids = Array.from(user.matchAll(/<memory id="(\d+)"/g)).map(m => m[1]!)
          if (ids.length >= 2) {
            return `<curate><merge target="${ids[0]}" sources="${ids[1]}">SQLite opens in WAL mode with 5000ms busy timeout in src/db.ts.</merge></curate>`
          }
          return '<curate></curate>'
        }
        return ''
      }) as never,
    )

    const service = new MagicMemoryService(ctx, { dbPath: ':memory:' })
    const dreamer = new DreamerScheduler(ctx, service)
    dreamer.start()

    const proj = service.upsertProject('proj-dsh-dream', 'DreamRepo', repoDir)
    const m1 = service.writeMemory({
      projectId: proj.projectId,
      category: 'ARCHITECTURE',
      content: 'Database uses WAL mode in src/db.ts.',
      importance: 90,
    }).memory
    const m2 = service.writeMemory({
      projectId: proj.projectId,
      category: 'ARCHITECTURE',
      content: 'SQLite busy timeout is 5000ms in src/db.ts.',
      importance: 85,
    }).memory
    service.writeMemory({
      projectId: proj.projectId,
      category: 'ARCHITECTURE',
      content: 'FTS5 unicode61 indexes tokenized memories.',
      importance: 80,
    })
    service.writeMemory({
      projectId: proj.projectId,
      category: 'ARCHITECTURE',
      content: 'Leases coordinate Dreamer across processes.',
      importance: 75,
    })

    const runs = await dreamer.runManual(proj.projectId, 'curate')
    expect(runs).toHaveLength(1)
    expect(runs[0]?.status).toBe('success')
    expect(service.getMemory(m2.id)?.status).toBe('superseded')
    expect(service.getMemory(m2.id)?.supersededById).toBe(m1.id)

    // Retired legacy task name skips gracefully without error
    const retired = await dreamer.runManual(proj.projectId, 'map-memories')
    expect(retired).toHaveLength(1)
    expect(retired[0]?.status).toBe('skipped')
  })
})
