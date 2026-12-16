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
import { appendDecisionEventLog } from '../search/decision.js'
import { applyEpisodeSessionThrottle, evaluateAutoSearchGate } from '../search/unified-search.js'
import { GLOBAL_PROJECT_ID, type DecisionMode, type HarnessId, type UnifiedSearchHit } from '../shared/types.js'

export const AUTO_SEARCH_EMBEDDING_TIMEOUT_MS = 4_000
export const AUTO_SEARCH_DECISION_TIMEOUT_MS = 2_000
export const AUTO_SEARCH_DECISION_MAX_CANDIDATES = 10
export const AUTO_SEARCH_CROSS_PROJECT_DECISION_MIN_PROB = 0.6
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
  readonly maxDecisionTimeoutMs?: number
  readonly decisionLogPath?: string
  readonly shadowLogPath?: string
  readonly signal?: AbortSignal
  readonly commitState?: boolean
}

export interface AutoSearchRecallResult {
  readonly hint: RenderedAutoSearchHint
  readonly hintedKeys: readonly string[]
  readonly effectiveThreshold: number
  readonly usedVectorSearch: boolean
  readonly decisionMode?: DecisionMode
  readonly decisionApplied?: boolean
}

/**
 * Run tail-only Auto-Search recall on a sanitized prompt with capped embedding timeout,
 * optional Gemini Decision 2 semantic gate/reranking (fail-open), episode throttling,
 * post-compaction penalty, and consistent `hintedKeys` / `autoSearchHits`.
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
  const decisionEnabled =
    cfg.decision.mode !== 'off'
    && cfg.decision.autoSearchGate
    && engine.decisions.isConfigured(cfg)
  const searchLimit = decisionEnabled
    ? Math.min(12, Math.max(8, cfg.autoSearch.maxHints * 3))
    : cfg.autoSearch.maxHints

  const searchRes = await engine.searchEngine.search(
    {
      query,
      projectId: params.projectId,
      allProjects: useCrossProject,
      sessionId: params.sessionId,
      sources: ['memory', 'episode'],
      limit: searchLimit,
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

  const baselineGate = evaluateAutoSearchGate(searchRes.hits, {
    scoreThreshold: effectiveThreshold,
    maxHints: cfg.autoSearch.maxHints,
    maxEpisodesPerSession: 1,
  })

  let selectedHits: readonly UnifiedSearchHit[] = baselineGate.qualifiedHits
  let renderThreshold = effectiveThreshold
  let decisionApplied = false

  if (decisionEnabled && searchRes.hits.length > 0) {
    // Forward pure Top-K above-noise candidates directly into native 3-way choice (zero pre-floor magic numbers)
    const candidates = applyEpisodeSessionThrottle(searchRes.hits, 1)
      .slice(0, AUTO_SEARCH_DECISION_MAX_CANDIDATES)
    const eventLogPath = params.decisionLogPath ?? params.shadowLogPath

    if (candidates.length > 0) {
      const projectRecord = params.projectId !== GLOBAL_PROJECT_ID ? engine.getProject(params.projectId) : null
      const projectLabel = useCrossProject
        ? (params.isGlobalOnly ? 'global-only (all projects)' : 'container workspace (all projects)')
        : (projectRecord?.displayName || params.projectId)
      const maxDecisionTimeoutMs = params.maxDecisionTimeoutMs ?? AUTO_SEARCH_DECISION_TIMEOUT_MS
      const decRes = await engine.decisions.evaluateAutoSearchCandidates({
        query,
        projectLabel,
        candidates,
        crossProject: useCrossProject,
        config: cfg,
        timeoutMs: Math.min(cfg.decision.timeoutMs, maxDecisionTimeoutMs),
        signal: params.signal,
      })

      if (decRes.ok) {
        const decisionThreshold = useCrossProject
          ? Math.max(cfg.decision.autoSearchThreshold, AUTO_SEARCH_CROSS_PROJECT_DECISION_MIN_PROB)
          : cfg.decision.autoSearchThreshold
        const scored: UnifiedSearchHit[] = candidates
          .filter(hit => {
            const d = decRes.decisionsByKey.get(`${hit.source}:${hit.id}`)
            return d !== undefined && d.choice === 'inject' && d.injectProb >= decisionThreshold
          })
          .map(hit => {
            const prob = decRes.scoresByKey.get(`${hit.source}:${hit.id}`) ?? 0
            return { ...hit, decisionScore: prob }
          })
          .sort((a, b) => (b.decisionScore ?? 0) - (a.decisionScore ?? 0) || b.score - a.score)
        const decisionSelected = applyEpisodeSessionThrottle(scored, 1).slice(0, cfg.autoSearch.maxHints)

        const baselineKeys = baselineGate.qualifiedHits.map(h => `${h.source}:${h.id}`)
        const decisionKeys = decisionSelected.map(h => `${h.source}:${h.id}`)
        const baselineSet = new Set(baselineKeys)
        const decisionSet = new Set(decisionKeys)

        appendDecisionEventLog(
          {
            stage: 'auto-search',
            mode: cfg.decision.mode,
            ok: true,
            fallbackUsed: false,
            crossProject: useCrossProject,
            projectId: params.projectId,
            sessionId: params.sessionId,
            queryPreview: query.slice(0, 120),
            model: decRes.model,
            latencyMs: decRes.latencyMs,
            inputTokens: decRes.totalInputTokens,
            retrievalThreshold: effectiveThreshold,
            decisionThreshold,
            baselineKeys,
            decisionKeys,
            suppressedKeys: baselineKeys.filter(k => !decisionSet.has(k)),
            promotedKeys: decisionKeys.filter(k => !baselineSet.has(k)),
            candidates: candidates.map(h => {
              const key = `${h.source}:${h.id}`
              const d = decRes.decisionsByKey.get(key)
              return {
                key,
                score: Number(h.score.toFixed(3)),
                choice: d?.choice ?? 'unrelated',
                decisionScore: Number((d?.injectProb ?? 0).toFixed(3)),
              }
            }),
          },
          { logPath: eventLogPath },
        )

        if (cfg.decision.mode === 'active') {
          selectedHits = decisionSelected
          renderThreshold = decisionThreshold
          decisionApplied = true
        }
      } else {
        appendDecisionEventLog(
          {
            stage: 'auto-search',
            mode: cfg.decision.mode,
            ok: false,
            fallbackUsed: true,
            crossProject: useCrossProject,
            projectId: params.projectId,
            sessionId: params.sessionId,
            queryPreview: query.slice(0, 120),
            latencyMs: decRes.latencyMs,
            inputTokens: 0,
            error: decRes.error,
          },
          { logPath: eventLogPath },
        )
      }
    }
  }

  if (selectedHits.length === 0) return null

  const hint = renderAutoSearchHint(selectedHits, renderThreshold)
  if (!hint) return null

  const hintedKeys = Array.from(new Set([...existingHintedKeys, ...hint.qualifiedHits.map(h => `${h.source}:${h.id}`)]))
  if (params.commitState !== false) {
    engine.updateSessionState(params.sessionId, params.projectId, params.isSubagent === true, {
      sourceHarness: params.sourceHarness,
      hintedKeys,
      incAutoSearchHits: hint.hitCount,
    })
  }
  return {
    hint,
    hintedKeys,
    effectiveThreshold: renderThreshold,
    usedVectorSearch: searchRes.usedVectorSearch,
    decisionMode: cfg.decision.mode,
    decisionApplied,
  }
}
