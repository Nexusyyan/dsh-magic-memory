/**
 * Canonical hook and context-injection coordinator shared across AGY and DSH runtimes.
 * Centralizes container-dir DB-memory override, deterministic baseline rendering/commit,
 * and bounded-latency tail Auto-Search recall with consistent telemetry accounting.
 */

import type { ResolvedConfig } from '../config.js'
import type { MemoryEngine } from '../engine/memory-engine.js'
import {
  effectiveAutoSearchPromptLength,
  renderAutoSearchHint,
  renderBaselinePayload,
  sanitizeAutoSearchPrompt,
  type RenderedAutoSearchHint,
  type RenderedBaselinePayload,
} from '../prompt/builder.js'
import { evaluateAutoSearchGate } from '../search/unified-search.js'
import { GLOBAL_PROJECT_ID, type HarnessId } from '../shared/types.js'

export const AUTO_SEARCH_EMBEDDING_TIMEOUT_MS = 4_000
export const AUTO_SEARCH_SAME_SESSION_PENALTY = 0.07
export const AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_BUMP = 0.04
export const AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_CAP = 0.64

export interface ContainerDirCandidate {
  readonly projectId: string
  readonly isContainerDir: boolean
}

/**
 * Multi-repo container override: if a multi-repo dir already owns `>= 1` active project memory
 * in the DB (e.g. a shared tool workspace), treat it as a project workspace, NOT a container.
 */
export function isEffectiveContainerDir(engine: MemoryEngine, project: ContainerDirCandidate): boolean {
  if (!project.isContainerDir || project.projectId === GLOBAL_PROJECT_ID) return false
  return engine.listMemories({ projectId: project.projectId, scope: 'project', status: 'active', limit: 1 }).length === 0
}

export interface BaselineCommitParams {
  readonly sessionId: string
  readonly projectId: string
  readonly displayName: string
  readonly sourceHarness: HarnessId
  readonly isSubagent?: boolean
  readonly isContainerDir?: boolean
  readonly isGlobalOnly?: boolean
  readonly isReanchor?: boolean
  readonly lastCompactionSeq?: number
  readonly lastTranscriptLine?: number
  readonly incTotalSteps?: number
  readonly incDeferSteps?: number
  readonly now?: number
  readonly commitState?: boolean
}

export interface BaselineCommitResult {
  readonly rendered: RenderedBaselinePayload | null
  readonly includedIds: readonly number[]
  readonly maxMemoryId: number
  readonly baselineInjectedAt: number
}

/** Render deterministic baseline and commit `session_memory_state` (resetting `hintedKeys = []`). */
export function buildAndCommitBaseline(engine: MemoryEngine, params: BaselineCommitParams): BaselineCommitResult {
  const cfg = engine.getConfig()
  const globalOnly = params.isGlobalOnly === true || params.projectId === GLOBAL_PROJECT_ID
  const containerDir = params.isContainerDir === true && !globalOnly
  const skipProject = globalOnly || containerDir
  const baseline = engine.getBaselineMemories(params.projectId)

  const rendered = renderBaselinePayload({
    displayName: params.displayName,
    userProfile: baseline.userProfile,
    projectMemories: skipProject ? [] : baseline.projectMemories,
    userProfileBudgetTokens: cfg.userProfileBudgetTokens,
    baselineBudgetTokens: cfg.baselineBudgetTokens,
    globalOnly,
    containerDir,
  })

  const baselineInjectedAt = params.now ?? Date.now()
  const includedIds = rendered ? rendered.includedIds : []

  if (params.commitState !== false) {
    engine.updateSessionState(params.sessionId, params.projectId, params.isSubagent === true, {
      sourceHarness: params.sourceHarness,
      baselineInjectedAt,
      baselineMaxMemoryId: baseline.maxMemoryId,
      injectedMemoryIds: includedIds,
      hintedKeys: [],
      ...(params.lastCompactionSeq !== undefined ? { lastCompactionSeq: params.lastCompactionSeq } : {}),
      ...(params.lastTranscriptLine !== undefined ? { lastTranscriptLine: params.lastTranscriptLine } : {}),
      ...(params.incTotalSteps ? { incTotalSteps: params.incTotalSteps } : {}),
      ...(params.incDeferSteps ? { incDeferSteps: params.incDeferSteps } : {}),
      ...(params.isReanchor ? { incReanchorCount: 1 } : {}),
    })
  }

  return { rendered, includedIds, maxMemoryId: baseline.maxMemoryId, baselineInjectedAt }
}

export interface AutoSearchRecallParams {
  readonly sessionId: string
  readonly projectId: string
  readonly sourceHarness: HarnessId
  readonly rawPrompt: string
  readonly isSubagent?: boolean
  readonly isContainerDir?: boolean
  readonly isGlobalOnly?: boolean
  readonly maxEmbeddingTimeoutMs?: number
  readonly signal?: AbortSignal
  readonly commitState?: boolean
}

export interface AutoSearchRecallResult {
  readonly hint: RenderedAutoSearchHint
  readonly hintedKeys: readonly string[]
  readonly effectiveThreshold: number
  readonly usedVectorSearch: boolean
}

/**
 * Run tail-only Auto-Search recall on a sanitized prompt with capped embedding timeout,
 * episode throttling, post-compaction penalty, and consistent `hintedKeys` / `autoSearchHits`.
 */
export async function runAutoSearchRecall(
  engine: MemoryEngine,
  params: AutoSearchRecallParams,
): Promise<AutoSearchRecallResult | null> {
  const cfg = engine.getConfig()
  if (!cfg.enabled || !cfg.autoSearch.enabled) return null

  const query = sanitizeAutoSearchPrompt(params.rawPrompt)
  if (effectiveAutoSearchPromptLength(query) < cfg.autoSearch.minPromptChars) return null

  const state = engine.getSessionState(params.sessionId)
  const injectedIds = new Set(state?.injectedMemoryIds ?? [])
  const existingHintedKeys = state?.hintedKeys ?? []
  const sessionVisibleSinceMs =
    state && state.reanchorCount > 0 && state.baselineInjectedAt !== null ? state.baselineInjectedAt : undefined

  const maxEmbedTimeoutMs = params.maxEmbeddingTimeoutMs ?? AUTO_SEARCH_EMBEDDING_TIMEOUT_MS
  const searchConfig: ResolvedConfig = cfg.embedding.provider !== 'off'
    ? { ...cfg, embedding: { ...cfg.embedding, timeoutMs: Math.min(cfg.embedding.timeoutMs, maxEmbedTimeoutMs) } }
    : cfg

  const useCrossProject = params.isGlobalOnly === true || params.isContainerDir === true
  const searchRes = await engine.searchEngine.search(
    {
      query,
      projectId: params.projectId,
      allProjects: useCrossProject,
      sessionId: params.sessionId,
      sources: ['memory', 'episode'],
      limit: cfg.autoSearch.maxHints,
      includeVisible: false,
      excludeKeys: existingHintedKeys,
      maxEpisodesPerSession: 1,
      sameSessionBeforeVisiblePenalty: AUTO_SEARCH_SAME_SESSION_PENALTY,
      ...(sessionVisibleSinceMs !== undefined ? { sessionVisibleSinceMs } : {}),
      recordRetrieval: false,
    },
    searchConfig,
    injectedIds,
    params.signal,
  )

  const effectiveThreshold = useCrossProject
    ? Math.min(AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_CAP, cfg.autoSearch.scoreThreshold + AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_BUMP)
    : cfg.autoSearch.scoreThreshold

  const gate = evaluateAutoSearchGate(searchRes.hits, {
    scoreThreshold: effectiveThreshold,
    maxHints: cfg.autoSearch.maxHints,
    maxEpisodesPerSession: 1,
  })
  if (!gate.shouldInject) return null

  const hint = renderAutoSearchHint(gate.qualifiedHits, effectiveThreshold)
  if (!hint) return null

  const hintedKeys = Array.from(new Set([...existingHintedKeys, ...hint.qualifiedHits.map(h => `${h.source}:${h.id}`)]))
  if (params.commitState !== false) {
    engine.updateSessionState(params.sessionId, params.projectId, params.isSubagent === true, {
      sourceHarness: params.sourceHarness,
      hintedKeys,
      incAutoSearchHits: hint.hitCount,
    })
  }
  return { hint, hintedKeys, effectiveThreshold, usedVectorSearch: searchRes.usedVectorSearch }
}
