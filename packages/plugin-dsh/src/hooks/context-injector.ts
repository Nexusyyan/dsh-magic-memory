/**
 * Thin DSH cache-stable context injector & tail-only Auto-Search vague recall hint.
 * Delegates prompt payload rendering to `@magic-memory/core`'s deterministic pure helpers
 * so DSH, AGY, and Pi share identical formatting & token budgets while keeping DSH's
 * KV-cache prefix 100% stable across steady-state turns.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import {
  STATIC_MEMORY_SYSTEM_PROMPT,
  effectiveAutoSearchPromptLength,
  extractTextContent,
  renderAutoSearchHint,
  renderBaselinePayload,
  renderDeltaPayload,
  sanitizeAutoSearchPrompt,
  type MemoryMutationRecord,
  type MemoryRecord,
  type NoteRecord,
} from '@magic-memory/core'
import type { MagicMemoryService } from '../service/memory-service.js'

export { STATIC_MEMORY_SYSTEM_PROMPT }

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'magic-memory': {
      readonly kind: 'magic-memory'
      readonly slot: 'baseline' | 'delta' | 'auto-search'
      readonly projectId: string
      readonly form: 'snapshot' | 'recall'
      readonly sections?: readonly ContextSnapshotSection[]
    }
  }
}

export function buildBaselineMessage(params: {
  readonly projectId: string
  readonly displayName: string
  readonly userProfile: readonly MemoryRecord[]
  readonly projectMemories: readonly MemoryRecord[]
  readonly workspaceMemories: readonly MemoryRecord[]
  readonly activeNotes: readonly NoteRecord[]
  readonly userProfileBudgetTokens: number
  readonly baselineBudgetTokens: number
  readonly containerDir?: boolean
}): { message: UserMessage; includedIds: number[] } | null {
  const rendered = renderBaselinePayload({
    displayName: params.displayName,
    userProfile: params.userProfile,
    projectMemories: params.projectMemories,
    workspaceMemories: params.workspaceMemories,
    activeNotes: params.activeNotes,
    userProfileBudgetTokens: params.userProfileBudgetTokens,
    baselineBudgetTokens: params.baselineBudgetTokens,
    containerDir: params.containerDir,
  })
  if (!rendered) return null

  const message = createUserMessage({
    content: [{ type: 'text', text: rendered.text }],
    source: {
      kind: 'magic-memory',
      slot: 'baseline',
      projectId: params.projectId,
      form: 'snapshot',
      sections: rendered.sections.map(s => ({ name: s.name, text: s.text })),
    } as UserMessage['source'],
  })

  return { message, includedIds: [...rendered.includedIds] }
}

export function buildDeltaMessage(params: {
  readonly projectId: string
  readonly newMemories: readonly MemoryRecord[]
  readonly mutations: readonly MemoryMutationRecord[]
  readonly budgetTokens: number
}): { message: UserMessage; includedIds: number[] } | null {
  const rendered = renderDeltaPayload({
    newMemories: params.newMemories,
    mutations: params.mutations,
    budgetTokens: params.budgetTokens,
  })
  if (!rendered) return null

  const message = createUserMessage({
    content: [{ type: 'text', text: rendered.text }],
    source: {
      kind: 'magic-memory',
      slot: 'delta',
      projectId: params.projectId,
      form: 'snapshot',
      sections: rendered.sections.map(s => ({ name: s.name, text: s.text })),
    } as UserMessage['source'],
  })

  return { message, includedIds: [...rendered.includedIds] }
}

export async function resolveAgentCwd(ctx: Context, agent: Agent, signal?: AbortSignal): Promise<string> {
  const wd = ctx.get('workingDirectory') as
    | { ensure?: (a: Agent, s?: AbortSignal) => Promise<string> }
    | undefined
  if (wd?.ensure) {
    try {
      const dir = await wd.ensure(agent, signal)
      if (dir && dir.trim().length > 0) return dir
    } catch {
      // Fallback to header cwd
    }
  }
  return agent.session.header.cwd ?? process.cwd()
}

function findLatestCompactionSummarySeq(session: Session): number {
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const events = session.snapshotEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'compaction/summary') {
        return events[i]!.seq
      }
    }
  } catch {
    // Fallback if log snapshot is unavailable
  }
  return -1
}

function extractHumanUserPrompt(messages: readonly UserMessage[]): string {
  const texts: string[] = []
  for (const msg of messages) {
    if (msg.source.kind !== 'user') continue
    const t = extractTextContent(msg.content).trim()
    if (t.length > 0) texts.push(t)
  }
  return texts.join('\n').trim()
}

export function registerContextInjector(ctx: Context, service: MagicMemoryService): void {
  // 1. Static cache-stable system prompt guidance
  ctx.inject(['systemPrompt'], (spCtx: Context) => {
    const sp = spCtx.systemPrompt
    sp.section({
      name: 'dsh-magic-memory:guidance',
      order: 650,
      interpolate: false,
      text: STATIC_MEMORY_SYSTEM_PROMPT,
    })
  })

  // 2. Cache-friendly agent/pre-step hook (baseline on step 1, post-compaction re-anchor, tail auto-search)
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    const cfg = service.getConfig()
    if (!cfg.enabled || decision.kind === 'reject') return decision
    if (step === 1 && decision.messages.length === 0) return decision

    const isSubagent = agent.session.header.origin === 'subagent'
    if (isSubagent && cfg.includeSubagents !== 'full') {
      return decision
    }

    const cwd = await resolveAgentCwd(ctx, agent, signal)
    const project = await service.resolveAndRegisterProject(cwd)
    const effectiveContainerDir =
      project.isContainerDir
      && service.listMemories({
        projectId: project.projectId,
        scope: 'project',
        status: 'active',
        limit: 1,
      }).length === 0
    const sessionId = String(agent.session.id)
    const state = service.ensureSessionState(sessionId, project.projectId, isSubagent, 'dsh')

    const latestCompactionSeq = findLatestCompactionSummarySeq(agent.session)
    const needsFirstBaseline = cfg.injectOnStart && state.baselineInjectedAt === null
    const needsPostCompactionReanchor =
      cfg.reanchorAfterCompaction
      && state.baselineInjectedAt !== null
      && latestCompactionSeq > state.lastCompactionSeq

    let workingMessages = [...decision.messages]
    let mutated = false

    // A. Baseline or Post-Compaction Re-Anchor
    if (needsFirstBaseline || needsPostCompactionReanchor) {
      const baseline = service.getBaselineMemories(project.projectId)
      const activeNotes = effectiveContainerDir ? [] : service.listNotes(project.projectId, false)
      const built = buildBaselineMessage({
        projectId: project.projectId,
        displayName: project.displayName,
        userProfile: baseline.userProfile,
        projectMemories: effectiveContainerDir ? [] : baseline.projectMemories,
        workspaceMemories: effectiveContainerDir ? [] : baseline.workspaceMemories,
        activeNotes,
        userProfileBudgetTokens: cfg.userProfileBudgetTokens,
        baselineBudgetTokens: cfg.baselineBudgetTokens,
        containerDir: effectiveContainerDir,
      })

      if (built) {
        workingMessages = [built.message, ...workingMessages]
        mutated = true
        service.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'dsh',
          baselineInjectedAt: Date.now(),
          baselineMaxMemoryId: baseline.maxMemoryId,
          baselineMaxMutationId: baseline.maxMutationId,
          baselineProfileVersion: baseline.profileVersion,
          injectedMemoryIds: built.includedIds,
          hintedKeys: [],
          lastCompactionSeq: Math.max(state.lastCompactionSeq, latestCompactionSeq),
          pendingSyncRequested: false,
          incTotalSteps: 1,
          incReanchorCount: needsPostCompactionReanchor ? 1 : 0,
        })
      } else {
        service.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'dsh',
          baselineInjectedAt: Date.now(),
          baselineMaxMemoryId: baseline.maxMemoryId,
          baselineMaxMutationId: baseline.maxMutationId,
          baselineProfileVersion: baseline.profileVersion,
          hintedKeys: [],
          lastCompactionSeq: Math.max(state.lastCompactionSeq, latestCompactionSeq),
          pendingSyncRequested: false,
          incTotalSteps: 1,
          incDeferSteps: 1,
        })
      }
    } else if (state.pendingSyncRequested) {
      // B. Explicit /ctx-sync incremental delta
      const delta = service.getDeltaSinceWatermark(
        project.projectId,
        state.baselineMaxMemoryId,
        state.baselineMaxMutationId,
      )
      const built = buildDeltaMessage({
        projectId: project.projectId,
        newMemories: delta.newMemories,
        mutations: delta.mutations,
        budgetTokens: cfg.deltaBudgetTokens,
      })
      if (built) {
        workingMessages = [...workingMessages, built.message]
        mutated = true
        const mergedIds = Array.from(new Set([...state.injectedMemoryIds, ...built.includedIds]))
        service.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'dsh',
          baselineMaxMemoryId: delta.maxMemoryId,
          baselineMaxMutationId: delta.maxMutationId,
          injectedMemoryIds: mergedIds,
          pendingSyncRequested: false,
          incTotalSteps: 1,
        })
      } else {
        service.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'dsh',
          pendingSyncRequested: false,
          incTotalSteps: 1,
          incDeferSteps: 1,
        })
      }
    } else {
      // C. Steady-state Defer pass: ZERO prefix mutation (100% KV cache preserved)
      service.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness: 'dsh',
        incTotalSteps: 1,
        incDeferSteps: 1,
      })
    }

    // D. Tail-only Auto-Search vague recall hint on genuine human prompts (never touches prefix)
    if (cfg.autoSearch.enabled && !isSubagent) {
      const humanPrompt = sanitizeAutoSearchPrompt(extractHumanUserPrompt(messages))
      if (effectiveAutoSearchPromptLength(humanPrompt) >= cfg.autoSearch.minPromptChars) {
        try {
          const latestState = service.getSessionState(sessionId)
          const existingHintedKeys = latestState?.hintedKeys ?? []
          const sessionVisibleSinceMs =
            latestState
            && latestState.reanchorCount > 0
            && latestState.baselineInjectedAt !== null
              ? latestState.baselineInjectedAt
              : undefined
          const searchRes = await service.search(
            {
              query: humanPrompt,
              projectId: project.projectId,
              allProjects: effectiveContainerDir,
              sessionId,
              sources: ['memory', 'episode', 'note'],
              limit: cfg.autoSearch.maxHints,
              includeVisible: false,
              excludeKeys: existingHintedKeys,
              maxEpisodesPerSession: 1,
              sameSessionBeforeVisiblePenalty: 0.07,
              ...(sessionVisibleSinceMs !== undefined ? { sessionVisibleSinceMs } : {}),
              recordRetrieval: false,
            },
            signal,
          )

          const effectiveThreshold = effectiveContainerDir
            ? Math.min(0.64, cfg.autoSearch.scoreThreshold + 0.04)
            : cfg.autoSearch.scoreThreshold
          const hint = renderAutoSearchHint(searchRes.hits, effectiveThreshold)
          if (hint) {
            const recallMsg = createUserMessage({
              content: [{ type: 'text', text: hint.text }],
              source: {
                kind: 'magic-memory',
                slot: 'auto-search',
                projectId: project.projectId,
                form: 'recall',
              } as UserMessage['source'],
            })
            workingMessages = [...workingMessages, recallMsg]
            mutated = true
            const mergedHinted = Array.from(
              new Set([...existingHintedKeys, ...hint.qualifiedHits.map(h => `${h.source}:${h.id}`)]),
            )
            service.updateSessionState(sessionId, project.projectId, isSubagent, {
              sourceHarness: 'dsh',
              hintedKeys: mergedHinted,
              incAutoSearchHits: 1,
            })
          }
        } catch {
          // Auto-search must fail open and never block a user turn
        }
      }
    }

    if (!mutated) return decision
    return {
      ...decision,
      messages: workingMessages,
    }
  })
}
