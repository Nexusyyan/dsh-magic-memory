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
import { redactSecrets } from '../search/tokenizer.js'
import { applyEpisodeSessionThrottle, evaluateAutoSearchGate } from '../search/unified-search.js'
import { GLOBAL_PROJECT_ID, type DecisionMode, type HarnessId, type UnifiedSearchHit } from '../shared/types.js'

export const AUTO_SEARCH_EMBEDDING_TIMEOUT_MS = 4_000
export const AUTO_SEARCH_DECISION_TIMEOUT_MS = 3_000
export const AUTO_SEARCH_DEFAULT_MAX_LATENCY_MS = 4_000
export const AUTO_SEARCH_DECISION_MAX_CANDIDATES = 6
export const AUTO_SEARCH_DECISION_NOISE_FLOOR = 0.18
export const AUTO_SEARCH_CROSS_PROJECT_DECISION_MIN_PROB = 0.6
export const AUTO_SEARCH_SAME_SESSION_PENALTY = 0.18
export const AUTO_SEARCH_PRE_COMPACTION_EPISODE_GRACE_MS = 30 * 60_000
export const AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_BUMP = 0.04
export const AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_CAP = 0.64

export type ProviderCircuitKind = 'embedding' | 'decision'

export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000

export interface ProviderCircuitBreakerOptions {
  readonly failureThreshold?: number
  readonly cooldownMs?: number
  readonly now?: () => number
}

export interface ProviderCircuitState {
  readonly consecutiveFailures: number
  readonly openUntil: number
  readonly isOpen: boolean
}

/**
 * Lightweight per-provider hot-path circuit breaker (`embedding` / `decision`).
 * Opens for `cooldownMs` (default 60s) after `failureThreshold` (default 3) consecutive
 * failures/timeouts so hot-path recall degrades immediately to pure lexical search.
 */
export class ProviderCircuitBreaker {
  readonly failureThreshold: number
  readonly cooldownMs: number
  private readonly now: () => number
  private readonly state = new Map<ProviderCircuitKind, { consecutiveFailures: number; openUntil: number }>()

  constructor(options: ProviderCircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, Math.round(options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD))
    this.cooldownMs = Math.max(100, Math.round(options.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS))
    this.now = options.now ?? (() => Date.now())
  }

  private getSlot(kind: ProviderCircuitKind): { consecutiveFailures: number; openUntil: number } {
    let slot = this.state.get(kind)
    if (!slot) {
      slot = { consecutiveFailures: 0, openUntil: 0 }
      this.state.set(kind, slot)
    }
    return slot
  }

  isOpen(kind: ProviderCircuitKind): boolean {
    const slot = this.getSlot(kind)
    const now = this.now()
    if (slot.openUntil > now) return true
    if (slot.openUntil > 0 && slot.openUntil <= now) {
      // Half-open transition: allow one probe; a single failure immediately re-opens.
      slot.openUntil = 0
      slot.consecutiveFailures = Math.max(0, this.failureThreshold - 1)
    }
    return false
  }

  recordSuccess(kind: ProviderCircuitKind): void {
    const slot = this.getSlot(kind)
    slot.consecutiveFailures = 0
    slot.openUntil = 0
  }

  recordFailure(kind: ProviderCircuitKind): boolean {
    const slot = this.getSlot(kind)
    slot.consecutiveFailures += 1
    if (slot.consecutiveFailures >= this.failureThreshold) {
      slot.openUntil = this.now() + this.cooldownMs
      return true
    }
    return false
  }

  getState(kind: ProviderCircuitKind): ProviderCircuitState {
    const slot = this.getSlot(kind)
    const isOpen = slot.openUntil > this.now()
    return {
      consecutiveFailures: slot.consecutiveFailures,
      openUntil: slot.openUntil,
      isOpen,
    }
  }

  reset(kind?: ProviderCircuitKind): void {
    if (kind) {
      this.state.delete(kind)
      return
    }
    this.state.clear()
  }
}

const circuitBreakerByEngine = new WeakMap<MemoryEngine, ProviderCircuitBreaker>()

/** Return the process-local `ProviderCircuitBreaker` bound to `engine` (reset on config changes). */
export function getProviderCircuitBreaker(engine: MemoryEngine): ProviderCircuitBreaker {
  let breaker = circuitBreakerByEngine.get(engine)
  if (!breaker) {
    breaker = new ProviderCircuitBreaker()
    circuitBreakerByEngine.set(engine, breaker)
    engine.onConfigChange(() => breaker!.reset())
  }
  return breaker
}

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

interface CachedBaselineRender {
  stamp: string
  readonly rendered: RenderedBaselinePayload | null
  readonly maxMemoryId: number
}

const renderedBaselineCacheByEngine = new WeakMap<MemoryEngine, Map<string, CachedBaselineRender>>()

/** Render deterministic baseline and commit `session_memory_state` (resetting `hintedKeys = []`). */
export function buildAndCommitBaseline(engine: MemoryEngine, params: BaselineCommitParams): BaselineCommitResult {
  const cfg = engine.getConfig()
  const globalOnly = params.isGlobalOnly === true || params.projectId === GLOBAL_PROJECT_ID
  const containerDir = params.isContainerDir === true && !globalOnly
  const skipProject = globalOnly || containerDir

  const cacheKey = [
    params.projectId,
    params.displayName,
    cfg.userProfileBudgetTokens,
    cfg.baselineBudgetTokens,
    globalOnly ? '1' : '0',
    containerDir ? '1' : '0',
  ].join('\0')
  let engineCache = renderedBaselineCacheByEngine.get(engine)
  if (!engineCache) {
    engineCache = new Map()
    renderedBaselineCacheByEngine.set(engine, engineCache)
  }

  const stamp = engine.storage.getDataRevisionStamp()
  const cached = engineCache.get(cacheKey)
  let rendered: RenderedBaselinePayload | null
  let maxMemoryId: number

  if (cached && cached.stamp === stamp) {
    rendered = cached.rendered
    maxMemoryId = cached.maxMemoryId
  } else {
    const baseline = engine.getBaselineMemories(params.projectId)
    rendered = renderBaselinePayload({
      displayName: params.displayName,
      userProfile: baseline.userProfile,
      projectMemories: skipProject ? [] : baseline.projectMemories,
      userProfileBudgetTokens: cfg.userProfileBudgetTokens,
      baselineBudgetTokens: cfg.baselineBudgetTokens,
      globalOnly,
      containerDir,
    })
    maxMemoryId = baseline.maxMemoryId
    if (!engineCache.has(cacheKey) && engineCache.size >= 32) {
      const oldest = engineCache.keys().next().value
      if (oldest !== undefined) engineCache.delete(oldest)
    }
    engineCache.set(cacheKey, { stamp, rendered, maxMemoryId })
  }

  const baselineInjectedAt = params.now ?? Date.now()
  const includedIds = rendered ? rendered.includedIds : []

  if (params.commitState !== false) {
    engine.updateSessionState(params.sessionId, params.projectId, params.isSubagent === true, {
      sourceHarness: params.sourceHarness,
      baselineInjectedAt,
      baselineMaxMemoryId: maxMemoryId,
      injectedMemoryIds: includedIds,
      hintedKeys: [],
      ...(params.lastCompactionSeq !== undefined ? { lastCompactionSeq: params.lastCompactionSeq } : {}),
      ...(params.lastTranscriptLine !== undefined ? { lastTranscriptLine: params.lastTranscriptLine } : {}),
      ...(params.incTotalSteps ? { incTotalSteps: params.incTotalSteps } : {}),
      ...(params.incDeferSteps ? { incDeferSteps: params.incDeferSteps } : {}),
      ...(params.isReanchor ? { incReanchorCount: 1 } : {}),
    })
  }

  return { rendered, includedIds, maxMemoryId, baselineInjectedAt }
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
  /** Total hot-path remote latency budget in ms (default 1500ms); aborts remote waits and degrades to lexical hits when exhausted. */
  readonly maxLatencyMs?: number
  readonly circuitBreaker?: ProviderCircuitBreaker
  readonly decisionLogPath?: string
  readonly shadowLogPath?: string
  readonly signal?: AbortSignal
  readonly commitState?: boolean
  readonly enableDecisionCache?: boolean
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

  const query = redactSecrets(sanitizeAutoSearchPrompt(redactSecrets(params.rawPrompt)))
  if (effectiveAutoSearchPromptLength(query) < cfg.autoSearch.minPromptChars) return null

  const state = engine.getSessionState(params.sessionId)
  const injectedIds = new Set(state?.injectedMemoryIds ?? [])
  const existingHintedKeys = state?.hintedKeys ?? []
  const sessionVisibleSinceMs =
    state && state.reanchorCount > 0 && state.baselineInjectedAt !== null ? state.baselineInjectedAt : undefined

  const maxEmbedTimeoutMs = params.maxEmbeddingTimeoutMs ?? AUTO_SEARCH_EMBEDDING_TIMEOUT_MS
  const totalBudgetMs = params.maxLatencyMs ?? AUTO_SEARCH_DEFAULT_MAX_LATENCY_MS
  const hasLatencyBudget = Number.isFinite(totalBudgetMs) && totalBudgetMs > 0
  const startedAt = Date.now()
  const remainingBudgetMs = (): number =>
    hasLatencyBudget ? Math.max(0, totalBudgetMs - (Date.now() - startedAt)) : Number.POSITIVE_INFINITY

  const budgetController = hasLatencyBudget ? new AbortController() : null
  const budgetTimer = budgetController
    ? setTimeout(
        () => budgetController.abort(new Error(`Auto-Search hot-path latency budget (${totalBudgetMs}ms) exhausted`)),
        Math.max(10, Math.round(totalBudgetMs)),
      )
    : null
  budgetTimer?.unref?.()
  const effectiveSignal = budgetController
    ? (params.signal ? AbortSignal.any([params.signal, budgetController.signal]) : budgetController.signal)
    : params.signal

  const breaker = params.circuitBreaker ?? getProviderCircuitBreaker(engine)

  try {
    const useCrossProject = params.isGlobalOnly === true || params.isContainerDir === true
    const decisionEnabled =
      cfg.decision.mode !== 'off'
      && cfg.decision.autoSearchGate
      && engine.decisions.isConfigured(cfg)

    const embeddingConfigured = cfg.embedding.provider !== 'off' && engine.embeddings.isConfigured(cfg.embedding)
    const embeddingCircuitOpen = embeddingConfigured && breaker.isOpen('embedding')
    const remForEmbed = remainingBudgetMs()
    const attemptEmbedding = embeddingConfigured && !embeddingCircuitOpen && remForEmbed > 0 && !effectiveSignal?.aborted

    // Reserve dedicated budget for Decision 2 when both remote channels are active so a slow
    // embedding call cannot starve Decision 2 on the shared hot-path budget.
    const reservedForDecisionMs =
      decisionEnabled && hasLatencyBudget && totalBudgetMs >= 1_000
        ? Math.min(1_600, Math.floor(totalBudgetMs * 0.45))
        : 0
    const embedCapMs =
      reservedForDecisionMs > 0
        ? Math.max(400, remForEmbed - reservedForDecisionMs)
        : remForEmbed

    const searchConfig: ResolvedConfig = attemptEmbedding
      ? {
          ...cfg,
          embedding: {
            ...cfg.embedding,
            timeoutMs: Math.max(10, Math.min(cfg.embedding.timeoutMs, maxEmbedTimeoutMs, embedCapMs)),
          },
        }
      : { ...cfg, embedding: { ...cfg.embedding, provider: 'off' } }

    const searchLimit = decisionEnabled
      ? Math.min(16, Math.max(12, cfg.autoSearch.maxHints * 4))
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
      effectiveSignal,
    )

    if (attemptEmbedding) {
      if (searchRes.usedVectorSearch) {
        breaker.recordSuccess('embedding')
      } else if (!params.signal?.aborted) {
        breaker.recordFailure('embedding')
      }
    }

    const effectiveThreshold = useCrossProject
      ? Math.min(AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_CAP, cfg.autoSearch.scoreThreshold + AUTO_SEARCH_CROSS_PROJECT_THRESHOLD_BUMP)
      : cfg.autoSearch.scoreThreshold

    // Never silently push confirmed-conflict memories into automatic prompt recall hints.
    // Also suppress same-session episodes created right before a recent compaction since the
    // compaction checkpoint summary itself already covers that immediate pre-compaction window.
    const recallCandidates = searchRes.hits.filter(hit => {
      if (hit.source === 'memory' && hit.verificationState === 'conflict') return false
      if (
        hit.source === 'episode'
        && sessionVisibleSinceMs !== undefined
        && hit.sessionId === params.sessionId
        && hit.createdAt >= sessionVisibleSinceMs - AUTO_SEARCH_PRE_COMPACTION_EPISODE_GRACE_MS
      ) {
        return false
      }
      return true
    })

    const baselineGate = evaluateAutoSearchGate(recallCandidates, {
      scoreThreshold: effectiveThreshold,
      maxHints: cfg.autoSearch.maxHints,
      maxEpisodesPerSession: 1,
    })

    let selectedHits: readonly UnifiedSearchHit[] = baselineGate.qualifiedHits
    let renderThreshold = effectiveThreshold
    let decisionApplied = false

    const decisionCircuitOpen = decisionEnabled && breaker.isOpen('decision')
    const remForDecision = remainingBudgetMs()
    const eventLogPath = params.decisionLogPath ?? params.shadowLogPath

    if (
      decisionEnabled
      && recallCandidates.length > 0
      && (decisionCircuitOpen || effectiveSignal?.aborted || remForDecision < 25)
    ) {
      const skipErr = decisionCircuitOpen
        ? 'Decision 2 circuit breaker open'
        : `Auto-Search hot-path latency budget (${totalBudgetMs}ms) exhausted before Decision 2`
      appendDecisionEventLog(
        {
          stage: 'auto-search',
          mode: cfg.decision.mode,
          ok: false,
          fallbackUsed: true,
          crossProject: useCrossProject,
          projectId: params.projectId,
          sessionId: params.sessionId,
          queryLength: query.length,
          latencyMs: Date.now() - startedAt,
          inputTokens: 0,
          error: skipErr,
        },
        { logPath: eventLogPath, dbPath: engine.storage.path },
      )
    }

    if (
      decisionEnabled
      && !decisionCircuitOpen
      && !effectiveSignal?.aborted
      && remForDecision >= 25
      && recallCandidates.length > 0
    ) {
      // Forward bounded Top-K candidates into native 3-way choice, pruning pure tail noise
      const throttled = applyEpisodeSessionThrottle(recallCandidates, 1)
      const topScore = throttled[0]?.score ?? 0
      // Smart early-exit: when vector + lexical search both ran and even the best hit is below the
      // noise floor with zero baseline matches, skip the ~1s remote Decision API call cleanly.
      const skipPureNoise =
        searchRes.usedVectorSearch
        && baselineGate.qualifiedHits.length === 0
        && topScore < AUTO_SEARCH_DECISION_NOISE_FLOOR

      const eligible = skipPureNoise
        ? []
        : throttled.filter((hit, idx) => idx < 2 || hit.score >= AUTO_SEARCH_DECISION_NOISE_FLOOR)
      // Cross-lingual protection: when vector search is active, reserve up to 2 seats in the
      // Decision 2 slate for top pure-semantic hits (bm25Score === 0) so irrelevant lexical matches
      // in one language cannot crowd out relevant semantic memories written in another language.
      let candidates: UnifiedSearchHit[]
      if (searchRes.usedVectorSearch && eligible.length > AUTO_SEARCH_DECISION_MAX_CANDIDATES) {
        const primaryCap = Math.max(1, AUTO_SEARCH_DECISION_MAX_CANDIDATES - 2)
        const chosen: UnifiedSearchHit[] = eligible.slice(0, primaryCap)
        const chosenKeys = new Set(chosen.map(h => `${h.source}:${h.id}`))
        const semanticBonus = eligible
          .slice(primaryCap)
          .filter(h => !chosenKeys.has(`${h.source}:${h.id}`) && (h.bm25Score ?? 0) === 0 && (h.vectorScore ?? 0) > 0)
          .sort((a, b) => (b.vectorScore ?? 0) - (a.vectorScore ?? 0) || b.score - a.score)
          .slice(0, 2)
        for (const hit of semanticBonus) {
          chosen.push(hit)
          chosenKeys.add(`${hit.source}:${hit.id}`)
        }
        for (const hit of eligible.slice(primaryCap)) {
          if (chosen.length >= AUTO_SEARCH_DECISION_MAX_CANDIDATES) break
          const k = `${hit.source}:${hit.id}`
          if (!chosenKeys.has(k)) {
            chosen.push(hit)
            chosenKeys.add(k)
          }
        }
        candidates = chosen
      } else {
        candidates = eligible.slice(0, AUTO_SEARCH_DECISION_MAX_CANDIDATES)
      }

      if (candidates.length > 0) {
        const projectRecord = params.projectId !== GLOBAL_PROJECT_ID ? engine.getProject(params.projectId) : null
        const projectLabel = useCrossProject
          ? (params.isGlobalOnly ? 'global-only (all projects)' : 'container workspace (all projects)')
          : (projectRecord?.displayName || params.projectId)
        const maxDecisionTimeoutMs = params.maxDecisionTimeoutMs ?? AUTO_SEARCH_DECISION_TIMEOUT_MS
        const decisionCacheKey = params.enableDecisionCache === true
          ? [
              engine.storage.getDataRevisionStamp(),
              cfg.decision.mode,
              cfg.decision.model,
              useCrossProject ? '1' : '0',
              params.projectId,
              query.toLowerCase(),
              candidates.map(c => `${c.source}:${c.id}:${c.updatedAt}`).join(','),
            ].join('\0')
          : undefined
        const decRes = await engine.decisions.evaluateAutoSearchCandidates({
          query,
          projectLabel,
          candidates,
          crossProject: useCrossProject,
          config: cfg,
          timeoutMs: Math.max(20, Math.min(cfg.decision.timeoutMs, maxDecisionTimeoutMs, remForDecision)),
          signal: effectiveSignal,
          cacheKey: decisionCacheKey,
        })

        if (decRes.ok) {
          breaker.recordSuccess('decision')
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
              queryLength: query.length,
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
            { logPath: eventLogPath, dbPath: engine.storage.path },
          )

          if (cfg.decision.mode === 'active') {
            selectedHits = decisionSelected
            renderThreshold = decisionThreshold
            decisionApplied = true
          }
        } else {
          if (!params.signal?.aborted) {
            breaker.recordFailure('decision')
          }
          appendDecisionEventLog(
            {
              stage: 'auto-search',
              mode: cfg.decision.mode,
              ok: false,
              fallbackUsed: true,
              crossProject: useCrossProject,
              projectId: params.projectId,
              sessionId: params.sessionId,
              queryLength: query.length,
              latencyMs: decRes.latencyMs,
              inputTokens: 0,
              error: redactSecrets(decRes.error),
            },
            { logPath: eventLogPath, dbPath: engine.storage.path },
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
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer)
  }
}
