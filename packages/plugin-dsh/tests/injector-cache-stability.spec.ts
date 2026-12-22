import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import { extractTextContent } from '@magic-memory/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionExtractor } from '../src/background/extractor.js'
import {
  STATIC_MEMORY_SYSTEM_PROMPT,
  registerContextInjector,
  requestBaselineReanchor,
} from '../src/hooks/context-injector.js'
import { registerSessionObserver } from '../src/hooks/session-observer.js'
import { MagicMemoryService } from '../src/service/memory-service.js'

const contexts: Context[] = []
const tempDirs: string[] = []

function makeTempDir(prefix = 'dmm-inj-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

interface FakeAgentHarness {
  session: Session
  agent: Agent
  events: SessionEvent[]
  pushCompactionSummary(): void
  runStep(ctx: Context, step: number, userText: string): Promise<PreStepDecision>
}

function createFakeAgent(sessionId: string, cwd: string, origin: 'user' | 'subagent' = 'user'): FakeAgentHarness {
  const events: SessionEvent[] = []

  const session = {
    id: sessionId,
    header: { id: sessionId, cwd, origin, createdAt: Date.now() },
    snapshotEvents: () => [...events],
  } as unknown as Session

  const agent = {
    session,
    model: { provider: 'mock', model: 'mock-chat' },
  } as unknown as Agent

  return {
    session,
    agent,
    events,
    pushCompactionSummary() {
      const seq = events.length + 1
      events.push({
        type: 'compaction/summary',
        seq,
        timestamp: Date.now(),
        data: { summary: 'Compacted earlier turns', fromSeq: 1, toSeq: Math.max(1, seq - 1) },
      } as unknown as SessionEvent)
    },
    async runStep(ctx: Context, step: number, userText: string): Promise<PreStepDecision> {
      const userMsg = createUserMessage({
        content: [{ type: 'text', text: userText }],
        source: { kind: 'user' },
      }) as UserMessage
      const messages: UserMessage[] = [userMsg]
      const signal = new AbortController().signal
      return (
        ctx.waterfall as unknown as (
          event: string,
          payload: { agent: Agent; messages: readonly UserMessage[]; step: number; signal: AbortSignal },
          inner: () => Promise<PreStepDecision>,
        ) => Promise<PreStepDecision>
      )('agent/pre-step', { agent, messages, step, signal }, async () => ({
        kind: 'continue',
        messages,
      }))
    },
  }
}

afterEach(() => {
  while (contexts.length > 0) contexts.pop()!.fiber.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Context Injector: KV-cache stability, Re-Anchor, Tail Auto-Search, Container Override, Subagents', () => {
  it('registers byte-static system prompt guidance, preserves KV-cache prefix, and delegates baseline/auto-search to InjectionCoordinator', async () => {
    const ctx = new Context()
    contexts.push(ctx)

    const promptSections: { name: string; text: string; interpolate?: boolean }[] = []
    ctx.provide('systemPrompt' as never, {
      section(sec: { name: string; text: string; interpolate?: boolean }) {
        promptSections.push(sec)
        return () => {}
      },
    } as never)

    const service = new MagicMemoryService(ctx, {
      dbPath: ':memory:',
      autoSearch: { enabled: true, scoreThreshold: 0.35, maxHints: 2, minPromptChars: 6 },
    })
    registerContextInjector(ctx, service)

    await Promise.resolve()
    expect(promptSections.length).toBe(1)
    expect(promptSections[0]?.text).toBe(STATIC_MEMORY_SYSTEM_PROMPT)
    expect(promptSections[0]?.interpolate).toBe(false)

    const cwd = '/tmp/dmm-injector-proj'
    const resolved = await service.resolveAndRegisterProject(cwd)
    const mRule = service.writeMemory({
      projectId: resolved.projectId,
      category: 'PROJECT_RULES',
      content: 'Always use strict TypeScript with noUncheckedIndexedAccess enabled.',
      importance: 95,
      pinned: true,
    }).memory
    service.writeMemory({
      projectId: resolved.projectId,
      category: 'USER_PROFILE',
      scope: 'global',
      content: 'User prefers concise Chinese technical explanations.',
      importance: 85,
    })

    const fake = createFakeAgent('sess-cache-1', cwd)

    // Step 1: baseline snapshot MUST be prepended before user prompt
    const dec1 = await fake.runStep(ctx, 1, 'Help me set up tsconfig for this repo.')
    expect(dec1.kind).toBe('continue')
    if (dec1.kind !== 'continue') throw new Error('expected continue')
    expect(dec1.messages.length).toBe(2)
    const baselineMsg = dec1.messages[0]!
    expect((baselineMsg.source as { kind?: string; slot?: string; form?: string }).kind).toBe('magic-memory')
    expect((baselineMsg.source as { slot?: string }).slot).toBe('baseline')
    expect((baselineMsg.source as { form?: string }).form).toBe('snapshot')
    expect(extractTextContent(baselineMsg.content)).toContain(`#${mRule.id}`)
    expect(extractTextContent(baselineMsg.content)).toContain('concise Chinese')
    expect(service.getSessionState('sess-cache-1')?.sourceHarness).toBe('dsh')

    // Write two NEW relevant memories out-of-band during the session
    const mNew1 = service.writeMemory({
      projectId: resolved.projectId,
      category: 'CONFIG_VALUES',
      content: 'Redis sentinel cluster endpoint is redis-sentinel.internal:26379.',
      importance: 80,
    }).memory
    service.writeMemory({
      projectId: resolved.projectId,
      category: 'CONFIG_VALUES',
      content: 'Redis sentinel master group name is prod-cache-primary.',
      importance: 78,
    })

    // Step 2: Unrelated steady-state turn MUST Defer (ZERO prefix mutation, ZERO new baseline!)
    const dec2 = await fake.runStep(ctx, 2, 'Thanks, now list the files in src.')
    expect(dec2.kind).toBe('continue')
    if (dec2.kind !== 'continue') throw new Error('expected continue')
    expect(dec2.messages.length).toBe(1)
    const stateAfterStep2 = service.getSessionState('sess-cache-1')!
    expect(stateAfterStep2.totalSteps).toBe(2)
    expect(stateAfterStep2.deferSteps).toBe(1)
    expect(stateAfterStep2.reanchorCount).toBe(0)

    // Step 3: Relevant user prompt triggers TAIL-ONLY Auto-Search recall hint & increments autoSearchHits by hint.hitCount
    const dec3 = await fake.runStep(ctx, 3, 'What is our Redis sentinel cluster endpoint and master group?')
    expect(dec3.kind).toBe('continue')
    if (dec3.kind !== 'continue') throw new Error('expected continue')
    expect(dec3.messages.length).toBe(2)
    expect(dec3.messages[0]!.source.kind).toBe('user')
    const recallMsg = dec3.messages[1]!
    expect((recallMsg.source as { slot?: string; form?: string }).slot).toBe('auto-search')
    expect((recallMsg.source as { form?: string }).form).toBe('recall')
    expect(extractTextContent(recallMsg.content)).toContain('redis-sentinel.internal:26379')
    expect(service.getMemory(mNew1.id)?.retrievalCount).toBe(0)
    expect(service.getSessionState('sess-cache-1')?.autoSearchHits).toBe(2)

    // Step 4: Manual /ctx-sync triggers a clean baseline re-anchor (replacing retired delta sync)
    const mConstraint = service.writeMemory({
      projectId: resolved.projectId,
      category: 'CONSTRAINTS',
      content: 'Never run migrations outside a WAL backup window.',
      importance: 85,
    }).memory
    requestBaselineReanchor('sess-cache-1')
    const dec4 = await fake.runStep(ctx, 4, 'Continue with next step.')
    expect(dec4.kind).toBe('continue')
    if (dec4.kind !== 'continue') throw new Error('expected continue')
    const manualReanchorMsg = dec4.messages[0]!
    expect((manualReanchorMsg.source as { slot?: string; form?: string }).slot).toBe('baseline')
    expect(extractTextContent(manualReanchorMsg.content)).toContain(`#${mConstraint.id}`)
    expect(extractTextContent(manualReanchorMsg.content)).not.toContain(`#${mNew1.id}`)
    expect(service.getSessionState('sess-cache-1')?.reanchorCount).toBe(1)

    // Step 5: DSH emits compaction/summary -> next pre-step MUST Re-Anchor fresh baseline again
    fake.pushCompactionSummary()
    const dec5 = await fake.runStep(ctx, 5, 'Summarize where we are.')
    expect(dec5.kind).toBe('continue')
    if (dec5.kind !== 'continue') throw new Error('expected continue')
    const compactionReanchorMsg = dec5.messages[0]!
    expect((compactionReanchorMsg.source as { slot?: string; form?: string }).slot).toBe('baseline')
    expect(extractTextContent(compactionReanchorMsg.content)).toContain(`#${mConstraint.id}`)
    expect(service.getSessionState('sess-cache-1')?.reanchorCount).toBe(2)
  })

  it('uses isEffectiveContainerDir so multi-repo tool workspaces with active DB memories are NOT treated as containers', async () => {
    const containerDir = makeTempDir('dmm-multi-repo-')
    mkdirSync(join(containerDir, 'repo-a', '.git'), { recursive: true })
    mkdirSync(join(containerDir, 'repo-b', '.git'), { recursive: true })

    const ctx = new Context()
    contexts.push(ctx)
    const service = new MagicMemoryService(ctx, { dbPath: ':memory:' })
    registerContextInjector(ctx, service)

    const proj = await service.resolveAndRegisterProject(containerDir)
    expect(proj.isContainerDir).toBe(true)

    // 1. No project memory yet -> container mode (only global user profile injected)
    service.writeMemory({
      projectId: proj.projectId,
      category: 'USER_PROFILE',
      scope: 'global',
      content: 'Prefer pnpm for workspace tasks.',
      importance: 85,
    })
    const fake1 = createFakeAgent('sess-container-empty', containerDir)
    const decEmpty = await fake1.runStep(ctx, 1, 'Check workspace status.')
    if (decEmpty.kind !== 'continue') throw new Error('expected continue')
    expect(extractTextContent(decEmpty.messages[0]!.content)).toContain('Multi-repo container workspace detected')

    // 2. Once this workspace owns >= 1 active project memory -> treated as active project workspace!
    service.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Shared tool workspace scripts must stay POSIX-compatible.',
      importance: 90,
      pinned: true,
    })
    const fake2 = createFakeAgent('sess-container-active', containerDir)
    const decActive = await fake2.runStep(ctx, 1, 'Check workspace rules.')
    if (decActive.kind !== 'continue') throw new Error('expected continue')
    const baselineText = extractTextContent(decActive.messages[0]!.content)
    expect(baselineText).toContain('POSIX-compatible')
    expect(baselineText).not.toContain('Multi-repo container workspace detected')
  })

  it('respects subagentPolicy (and legacy includeSubagents alias): search-only & off skip baseline; full injects', async () => {
    for (const key of ['subagentPolicy', 'includeSubagents'] as const) {
      for (const mode of ['off', 'search-only', 'full'] as const) {
        const ctx = new Context()
        contexts.push(ctx)
        const service = new MagicMemoryService(ctx, {
          dbPath: ':memory:',
          [key]: mode,
        })
        registerContextInjector(ctx, service)

        const cwd = `/tmp/dmm-subagent-${key}-${mode}`
        const proj = await service.resolveAndRegisterProject(cwd)
        service.writeMemory({
          projectId: proj.projectId,
          category: 'PROJECT_RULES',
          content: 'Subagent test rule.',
          importance: 90,
        })

        const sub = createFakeAgent(`sub-${key}-${mode}`, cwd, 'subagent')
        const dec = await sub.runStep(ctx, 1, 'Run subagent task.')
        expect(dec.kind).toBe('continue')
        if (dec.kind !== 'continue') throw new Error('expected continue')

        const injected = dec.messages.filter(m => (m.source as { kind?: string }).kind === 'magic-memory')
        expect(injected.length).toBe(mode === 'full' ? 1 : 0)
      }
    }
  })

  it('fails open across agent/pre-step and session/event when SQLite throws SQLITE_BUSY without interrupting the conversation', async () => {
    const warnSpy = vi.fn()
    const ctx = new Context()
    contexts.push(ctx)
    ;(ctx as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger = { warn: warnSpy }

    const service = new MagicMemoryService(ctx, { dbPath: ':memory:' })
    const extractor = new SessionExtractor(ctx, service)
    registerContextInjector(ctx, service)
    registerSessionObserver(ctx, service, extractor)

    const cwd = makeTempDir('dmm-busy-')
    const fake = createFakeAgent('sess-busy-1', cwd)
    const busyErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' })

    // 1. resolveAndRegisterProject throws SQLITE_BUSY -> agent/pre-step returns original decision intact
    const origResolve = service.resolveAndRegisterProject.bind(service)
    vi.spyOn(service, 'resolveAndRegisterProject').mockRejectedValueOnce(busyErr)
    const dec1 = await fake.runStep(ctx, 1, 'Continue debugging despite SQLITE_BUSY.')
    expect(dec1.kind).toBe('continue')
    if (dec1.kind !== 'continue') throw new Error('expected continue')
    expect(dec1.messages).toHaveLength(1)
    expect(extractTextContent(dec1.messages[0]!.content)).toBe('Continue debugging despite SQLITE_BUSY.')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('agent/pre-step failed open'), busyErr)

    // 2. ensureSessionState throws SQLITE_BUSY -> agent/pre-step still returns original decision intact
    vi.spyOn(service, 'resolveAndRegisterProject').mockImplementationOnce(origResolve)
    vi.spyOn(service, 'ensureSessionState').mockImplementationOnce(() => {
      throw busyErr
    })
    const dec2 = await fake.runStep(ctx, 2, 'Second turn during transient lock.')
    expect(dec2.kind).toBe('continue')
    if (dec2.kind !== 'continue') throw new Error('expected continue')
    expect(dec2.messages).toHaveLength(1)
    expect(extractTextContent(dec2.messages[0]!.content)).toBe('Second turn during transient lock.')

    // 3. session/event highlight recording throws SQLITE_BUSY inside microtask -> never throws to caller
    const recSpy = vi.spyOn(service, 'recordSessionHighlight').mockImplementationOnce(() => {
      throw busyErr
    })
    expect(() => {
      ctx.emit('session/event' as never, fake.session, {
        type: 'user/message',
        seq: 1,
        timestamp: Date.now(),
        data: {
          content: [{ type: 'text', text: 'A real user prompt triggering highlight recording.' }],
          source: { kind: 'user' },
        },
      })
    }).not.toThrow()
    await new Promise(r => setTimeout(r, 20))
    expect(recSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('highlight recording failed open'), busyErr)

    // 4. turn/end enqueues completed turn into Calm-Memory turn_queue even when no host LLM is attached
    const turnSession = {
      id: 'sess-queue-dsh',
      header: { id: 'sess-queue-dsh', cwd, origin: 'user', createdAt: Date.now() },
      snapshotEvents: () => [
        {
          type: 'user/message',
          seq: 1,
          timestamp: Date.now(),
          data: {
            content: [{ type: 'text', text: 'Remember we use pnpm workspace scripts for builds.' }],
            source: { kind: 'user' },
          },
        },
        {
          type: 'assistant/message',
          seq: 2,
          timestamp: Date.now(),
          data: {
            message: createAssistantMessage({
              content: [{ type: 'text', text: 'Noted: workspace builds run through pnpm.' }],
              source: { provider: 'mock', model: 'mock-main' },
            }),
          },
        },
      ],
    } as unknown as Session

    ctx.emit('session/event' as never, turnSession, {
      type: 'turn/end',
      seq: 3,
      timestamp: Date.now(),
      data: {},
    })
    await new Promise(r => setTimeout(r, 40))
    const queued = service.turnQueue.getRecentTurns(10)
    expect(queued.some(item => item.sourceHarness === 'dsh' && item.sessionId === 'sess-queue-dsh')).toBe(true)
  })
})
