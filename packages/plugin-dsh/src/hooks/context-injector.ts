/**
 * Thin DSH cache-stable context injector & tail-only Auto-Search recall hint.
 * Delegates container-dir override, baseline rendering/commit, and bounded-latency
 * Auto-Search recall to `@magic-memory/core`'s `InjectionCoordinator`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import {
  STATIC_MEMORY_SYSTEM_PROMPT,
  buildAndCommitBaseline,
  extractTextContent,
  isEffectiveContainerDir,
  runAutoSearchRecall,
  type RenderedBaselinePayload,
} from '@magic-memory/core'
import type { MagicMemoryService } from '../service/memory-service.js'

export { STATIC_MEMORY_SYSTEM_PROMPT }

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'magic-memory': {
      readonly kind: 'magic-memory'
      readonly slot: 'baseline' | 'auto-search'
      readonly projectId: string
      readonly form: 'snapshot' | 'recall'
      readonly sections?: readonly ContextSnapshotSection[]
    }
  }
}

const pendingReanchorSessions = new Set<string>()

/** Schedule a fresh baseline re-anchor on the next `agent/pre-step` for `/ctx-sync`. */
export function requestBaselineReanchor(sessionId: string): void {
  if (sessionId.trim()) pendingReanchorSessions.add(sessionId)
}

function toMemoryMessage(
  projectId: string,
  slot: 'baseline' | 'auto-search',
  text: string,
  sections?: RenderedBaselinePayload['sections'],
): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'magic-memory',
      slot,
      projectId,
      form: slot === 'baseline' ? 'snapshot' : 'recall',
      ...(sections ? { sections: sections.map(s => ({ name: s.name, text: s.text })) } : {}),
    } as UserMessage['source'],
  })
}

export async function resolveAgentCwd(ctx: Context, agent: Agent, signal?: AbortSignal): Promise<string> {
  const wd = ctx.get('workingDirectory') as { ensure?: (a: Agent, s?: AbortSignal) => Promise<string> } | undefined
  if (wd?.ensure) {
    try {
      const dir = await wd.ensure(agent, signal)
      if (dir?.trim()) return dir
    } catch { /* fallback to header cwd */ }
  }
  return agent.session.header.cwd ?? process.cwd()
}

function findLatestCompactionSummarySeq(session: Session): number {
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const events = session.snapshotEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'compaction/summary') return events[i]!.seq
    }
  } catch { /* fallback if snapshot unavailable */ }
  return -1
}

function extractHumanUserPrompt(messages: readonly UserMessage[]): string {
  return messages
    .filter(m => m.source.kind === 'user')
    .map(m => extractTextContent(m.content).trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

export function registerContextInjector(ctx: Context, service: MagicMemoryService): void {
  ctx.inject(['systemPrompt'], (spCtx: Context) => {
    spCtx.systemPrompt.section({
      name: 'dsh-magic-memory:guidance',
      order: 650,
      interpolate: false,
      text: STATIC_MEMORY_SYSTEM_PROMPT,
    })
  })

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    try {
      const cfg = service.getConfig()
      if (!cfg.enabled || decision.kind === 'reject' || service.storage.isClosed()) return decision
      if (step === 1 && decision.messages.length === 0) return decision

      const isSubagent = agent.session.header.origin === 'subagent'
      if (isSubagent && cfg.subagentPolicy !== 'full') return decision

      const cwd = await resolveAgentCwd(ctx, agent, signal)
      const project = await service.resolveAndRegisterProject(cwd)
      const effectiveContainerDir = isEffectiveContainerDir(service.engine, project)
      const sessionId = String(agent.session.id)
      const state = service.ensureSessionState(sessionId, project.projectId, isSubagent, 'dsh')

      const latestCompactionSeq = findLatestCompactionSummarySeq(agent.session)
      const manualReanchor = pendingReanchorSessions.has(sessionId)
      const needsFirstBaseline = cfg.injectOnStart && state.baselineInjectedAt === null
      const needsPostCompactionReanchor =
        cfg.reanchorAfterCompaction && state.baselineInjectedAt !== null && latestCompactionSeq > state.lastCompactionSeq
      const isReanchor = manualReanchor || needsPostCompactionReanchor

      let workingMessages = [...decision.messages]
      let mutated = false

      if (needsFirstBaseline || isReanchor) {
        const baseline = buildAndCommitBaseline(service.engine, {
          sessionId,
          projectId: project.projectId,
          displayName: project.displayName,
          sourceHarness: 'dsh',
          isSubagent,
          isContainerDir: effectiveContainerDir,
          isReanchor,
          lastCompactionSeq: Math.max(state.lastCompactionSeq, latestCompactionSeq),
          incTotalSteps: 1,
        })
        if (manualReanchor) pendingReanchorSessions.delete(sessionId)
        if (baseline.rendered) {
          workingMessages = [toMemoryMessage(project.projectId, 'baseline', baseline.rendered.text, baseline.rendered.sections), ...workingMessages]
          mutated = true
        } else {
          service.updateSessionState(sessionId, project.projectId, isSubagent, { sourceHarness: 'dsh', incDeferSteps: 1 })
        }
      } else {
        service.updateSessionState(sessionId, project.projectId, isSubagent, { sourceHarness: 'dsh', incTotalSteps: 1, incDeferSteps: 1 })
      }

      if (cfg.autoSearch.enabled && !isSubagent) {
        const rawPrompt = extractHumanUserPrompt(messages)
        if (rawPrompt) {
          try {
            const recall = await runAutoSearchRecall(service.engine, {
              sessionId,
              projectId: project.projectId,
              sourceHarness: 'dsh',
              rawPrompt,
              isSubagent,
              isContainerDir: effectiveContainerDir,
              signal,
            })
            if (recall) {
              workingMessages = [...workingMessages, toMemoryMessage(project.projectId, 'auto-search', recall.hint.text)]
              mutated = true
            }
          } catch (err: unknown) {
            ctx.logger?.warn?.('[dsh-magic-memory] auto-search recall failed open: %o', err)
          }
        }
      }

      return mutated ? { ...decision, messages: workingMessages } : decision
    } catch (err: unknown) {
      ctx.logger?.warn?.('[dsh-magic-memory] agent/pre-step failed open: %o', err)
      return decision
    }
  })
}
