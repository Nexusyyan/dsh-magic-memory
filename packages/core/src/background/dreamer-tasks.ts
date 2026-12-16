/**
 * Host-agnostic Route-B Dreamer maintenance primitives & claim-safety guardrails.
 *
 * Clean 2-task Route-B design:
 * 1. `housekeep` (pure SQL, 0 LLM calls): ages episodes (30d/90d), prunes 30d+ `session_highlights` (+ FTS),
 *    cleans 14d+ processed/failed `turn_queue` rows, and sweeps stale leases.
 * 2. `curate` (ONLY LLM task): runs `housekeep` as Phase A, checks an incremental memory signature gate
 *    (0 LLM calls if unchanged), rotates fairly across all 5 project categories, and enforces
 *    `evaluateClaimSafety` under `runLeaseGuardedWrite`.
 */

import { INTERNAL_CONFIG, type ResolvedConfig } from '../config.js'
import type { MemoryEngine } from '../engine/memory-engine.js'
import type { AuxiliaryLlmAdapter } from '../llm/adapter.js'
import { appendDecisionShadowLog } from '../search/decision.js'
import type { DreamFailureClass, DreamTaskName, MemoryRecord, ProjectMemoryCategory } from '../shared/types.js'
import type { LeaseHandle } from '../storage/leases.js'
import { readAttr, unescapeXml } from './extractor.js'

const HIGHLIGHT_RETENTION_DAYS = 30
const TURN_QUEUE_RETENTION_DAYS = 14
const MIN_CATEGORY_CURATE_ITEMS = 4
const DREAMER_DECISION_MIN_TIMEOUT_MS = 8_000
const DREAMER_CURATE_CONSOLIDATION_SKIP_BELOW = 0.40
const DREAMER_CURATE_OBSOLETE_SKIP_BELOW = 0.40
const CURATE_CATEGORY_ORDER: readonly ProjectMemoryCategory[] = [
  'PROJECT_RULES',
  'CONSTRAINTS',
  'ARCHITECTURE',
  'CONFIG_VALUES',
  'NAMING',
]

export interface DreamTaskOutcome {
  readonly status: 'success' | 'skipped' | 'failed'
  readonly summary: string
  readonly itemsProcessed: number
  readonly mutationsApplied: number
  readonly modelUsed: string | null
  readonly failureClass: DreamFailureClass | null
  readonly errorMessage: string | null
}

export interface HousekeepStats {
  readonly episodesCooled: number
  readonly episodesHistoric: number
  readonly highlightsPruned: number
  readonly turnsPruned: number
  readonly leasesCleaned: number
  readonly totalMutations: number
}

export interface DreamTaskParams {
  readonly engine: MemoryEngine
  readonly llmAdapter: AuxiliaryLlmAdapter
  readonly config: ResolvedConfig
  readonly projectId: string
  readonly taskName: DreamTaskName
  readonly trigger?: 'scheduled' | 'manual'
  readonly shadowLogPath?: string
  readonly lease: LeaseHandle
  readonly signal?: AbortSignal
}

/**
 * Host-side claim-safety guardrail:
 * - Refuses auto-archiving `PROJECT_RULES` or `pinned` memories.
 * - Refuses updates that shrink text by >50% unless explicitly marked `consolidation: true`.
 */
export function evaluateClaimSafety(
  memory: MemoryRecord,
  verdict: { readonly action: 'verified' | 'update' | 'archive'; readonly newContent?: string; readonly consolidation?: boolean },
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (verdict.action === 'verified') return { allowed: true }
  if (verdict.action === 'archive') {
    if (memory.category === 'PROJECT_RULES' || memory.pinned) {
      return { allowed: false, reason: `Refused to auto-archive ${memory.pinned ? 'pinned' : 'PROJECT_RULES'} memory #${memory.id}` }
    }
    return { allowed: true }
  }
  const next = verdict.newContent?.trim() ?? ''
  if (!next) return { allowed: false, reason: `Refused empty update for memory #${memory.id}` }
  if (!verdict.consolidation && next.length < Math.floor(memory.content.length * 0.5)) {
    return {
      allowed: false,
      reason: `Refused >50% shrink without consolidation flag on memory #${memory.id} (${memory.content.length} -> ${next.length} chars)`,
    }
  }
  return { allowed: true }
}

/** Deterministic pure-SQL housekeeping (0 LLM calls, lease-guarded). */
export function runHousekeep(
  engine: MemoryEngine,
  projectId: string,
  lease: LeaseHandle,
  now: number = Date.now(),
): { readonly ok: true; readonly stats: HousekeepStats } | { readonly ok: false; readonly reason: 'lease_lost' } {
  const guarded = engine.leases.runLeaseGuardedWrite(lease, () => {
    const aged = engine.ageEpisodes(projectId, now)
    const highlightsPruned = engine.pruneOldHighlights(HIGHLIGHT_RETENTION_DAYS, projectId, now)
    const turnCutoff = now - TURN_QUEUE_RETENTION_DAYS * 86_400_000
    const turnsPruned =
      engine.turnQueue.pruneProcessedTurns(TURN_QUEUE_RETENTION_DAYS, now)
      + Number(engine.storage.db.prepare("DELETE FROM turn_queue WHERE status = 'failed' AND created_at < ?").run(turnCutoff).changes)
    const leasesCleaned = engine.leases.cleanupStaleLeases().cleaned
    const totalMutations = aged.cooled + aged.archivedToHistoric + highlightsPruned + turnsPruned + leasesCleaned
    return {
      episodesCooled: aged.cooled,
      episodesHistoric: aged.archivedToHistoric,
      highlightsPruned,
      turnsPruned,
      leasesCleaned,
      totalMutations,
    }
  })

  return guarded.ok ? { ok: true, stats: guarded.value } : { ok: false, reason: 'lease_lost' }
}

export async function executeDreamTask(params: DreamTaskParams): Promise<DreamTaskOutcome> {
  if (params.taskName === 'housekeep') {
    const hkRes = runHousekeep(params.engine, params.projectId, params.lease)
    if (!hkRes.ok) {
      return failed('lease_lost', 'Lease lost before write commit', 'Dreamer task lost conflict-domain lease mid-run', null)
    }
    const hk = hkRes.stats
    return hk.totalMutations > 0
      ? housekeepOnlySuccess(hk, 'pure-SQL maintenance complete')
      : skipped('No housekeeping work due')
  }
  return runCurateTask(params)
}

function readActiveMemorySignature(engine: MemoryEngine, projectId: string): string {
  const row = engine.storage.db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id, COALESCE(MAX(updated_at), 0) AS max_upd
       FROM memories WHERE project_id = ? AND scope = 'project' AND status = 'active'`,
    )
    .get(projectId) as { cnt: number; max_id: number; max_upd: number } | undefined
  return `${Number(row?.cnt ?? 0)}:${Number(row?.max_id ?? 0)}:${Number(row?.max_upd ?? 0)}`
}

function hasNewOrUpdatedMemoriesSinceLastCurate(engine: MemoryEngine, projectId: string): boolean {
  const lastRun = engine.storage.db
    .prepare(
      `SELECT summary, finished_at FROM dream_runs
       WHERE project_id = ? AND task_name = 'curate' AND status = 'success' AND model_used IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 1`,
    )
    .get(projectId) as { summary: string; finished_at: number } | undefined
  if (!lastRun) return true

  const sigMatch = /\[sig=(\d+:\d+:\d+)\]/.exec(lastRun.summary)
  const currentSig = readActiveMemorySignature(engine, projectId)
  if (sigMatch) return currentSig !== sigMatch[1]

  const maxUpd = Number(currentSig.split(':')[2] ?? 0)
  return maxUpd > lastRun.finished_at
}

function selectNextCurateCategory(
  engine: MemoryEngine,
  projectId: string,
): { readonly category: ProjectMemoryCategory; readonly items: MemoryRecord[] } | null {
  const recentRuns = engine.storage.db
    .prepare(
      `SELECT id, summary, finished_at FROM dream_runs
       WHERE project_id = ? AND task_name = 'curate' AND status = 'success' AND model_used IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 30`,
    )
    .all(projectId) as { id: number; summary: string; finished_at: number }[]

  const lastByCat = new Map<ProjectMemoryCategory, { readonly runId: number; readonly finishedAt: number }>()
  for (const row of recentRuns) {
    const cat = /^Curated\s+(PROJECT_RULES|CONSTRAINTS|ARCHITECTURE|CONFIG_VALUES|NAMING)\b/.exec(row.summary)?.[1] as
      | ProjectMemoryCategory
      | undefined
    if (cat && !lastByCat.has(cat)) lastByCat.set(cat, { runId: row.id, finishedAt: row.finished_at })
  }

  const candidates = CURATE_CATEGORY_ORDER.map(category => {
    const items = engine.listMemories({ projectId, scope: 'project', status: 'active', category, limit: 60 })
    const last = lastByCat.get(category)
    return {
      category,
      items,
      lastRunId: last?.runId ?? 0,
      uncuratedCount: last ? items.filter(m => m.updatedAt > last.finishedAt).length : items.length,
      newestUpdatedAt: items.reduce((mx, m) => Math.max(mx, m.updatedAt), 0),
    }
  }).filter(c => c.items.length >= MIN_CATEGORY_CURATE_ITEMS)

  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    const freshDiff = (b.uncuratedCount > 0 ? 1 : 0) - (a.uncuratedCount > 0 ? 1 : 0)
    if (freshDiff !== 0) return freshDiff
    if (a.lastRunId !== b.lastRunId) return a.lastRunId - b.lastRunId
    if (a.uncuratedCount !== b.uncuratedCount) return b.uncuratedCount - a.uncuratedCount
    if (a.items.length !== b.items.length) return b.items.length - a.items.length
    return b.newestUpdatedAt - a.newestUpdatedAt
  })
  return { category: candidates[0]!.category, items: candidates[0]!.items }
}

const formatHk = (hk: HousekeepStats): string =>
  `episodes=${hk.episodesCooled}c/${hk.episodesHistoric}h, highlights=${hk.highlightsPruned}, turns=${hk.turnsPruned}, leases=${hk.leasesCleaned}`

const housekeepOnlySuccess = (hk: HousekeepStats, note: string): DreamTaskOutcome => ({
  status: 'success',
  summary: `Housekeep (${formatHk(hk)}); ${note}`,
  itemsProcessed: hk.totalMutations,
  mutationsApplied: hk.totalMutations,
  modelUsed: null,
  failureClass: null,
  errorMessage: null,
})

async function runCurateTask(params: Omit<DreamTaskParams, 'taskName'>): Promise<DreamTaskOutcome> {
  const { engine, llmAdapter, config, projectId, lease, signal } = params
  const now = Date.now()

  // Phase A (pure SQL, 0 LLM calls): housekeep
  const hkRes = runHousekeep(engine, projectId, lease, now)
  if (!hkRes.ok) return failed('lease_lost', 'Lease lost before write commit', 'Dreamer task lost conflict-domain lease mid-run', null)
  const hk = hkRes.stats

  // Incremental watermark gate: skip LLM if zero new/updated memories since last curate
  if (!hasNewOrUpdatedMemoriesSinceLastCurate(engine, projectId)) {
    return hk.totalMutations > 0
      ? housekeepOnlySuccess(hk, 'LLM curation skipped (no new/updated memories)')
      : skipped('No new or updated memories since last curate run')
  }

  // Phase B: rotate fairly across all 5 project categories
  const selected = selectNextCurateCategory(engine, projectId)
  if (!selected) {
    return hk.totalMutations > 0
      ? housekeepOnlySuccess(hk, 'pool below curation threshold')
      : skipped('Memory pool too small for curation')
  }

  const { category: targetCategory, items: targetItems } = selected

  // Scheduled Decision 2 pre-check: skip expensive LLM curation if category is already clean
  if (
    params.trigger !== 'manual'
    && config.decision.mode !== 'off'
    && config.decision.backgroundGate
    && engine.decisions.isConfigured(config)
  ) {
    const preRes = await engine.decisions.evaluateDreamCuratePreCheck({
      category: targetCategory,
      memories: targetItems,
      config,
      timeoutMs: Math.max(config.decision.timeoutMs, DREAMER_DECISION_MIN_TIMEOUT_MS),
      signal,
    })
    if (preRes.ok) {
      const isClean =
        preRes.needsConsolidation < DREAMER_CURATE_CONSOLIDATION_SKIP_BELOW
        && preRes.hasObsoleteOrConflict < DREAMER_CURATE_OBSOLETE_SKIP_BELOW
      if (config.decision.mode === 'shadow') {
        appendDecisionShadowLog(
          {
            stage: 'dream-curate-pre',
            mode: 'shadow',
            ok: true,
            projectId,
            category: targetCategory,
            items: targetItems.length,
            model: preRes.model,
            latencyMs: preRes.latencyMs,
            inputTokens: preRes.totalInputTokens,
            wouldSkipLlm: isClean,
            needsConsolidation: Number(preRes.needsConsolidation.toFixed(3)),
            hasObsoleteOrConflict: Number(preRes.hasObsoleteOrConflict.toFixed(3)),
          },
          { logPath: params.shadowLogPath },
        )
      } else if (isClean) {
        const postSig = readActiveMemorySignature(engine, projectId)
        return {
          status: 'success',
          summary: `Curated ${targetCategory} (${targetItems.length} scanned, decision pre-check clean, 0 LLM calls; ${formatHk(hk)}) [sig=${postSig}]`,
          itemsProcessed: targetItems.length + hk.totalMutations,
          mutationsApplied: hk.totalMutations,
          modelUsed: `decision/${preRes.model}`,
          failureClass: null,
          errorMessage: null,
        }
      }
    } else if (config.decision.mode === 'shadow') {
      appendDecisionShadowLog(
        {
          stage: 'dream-curate-pre',
          mode: 'shadow',
          ok: false,
          projectId,
          category: targetCategory,
          latencyMs: preRes.latencyMs,
          error: preRes.error,
        },
        { logPath: params.shadowLogPath },
      )
    }
  }

  const route = await llmAdapter.resolveRoute({ provider: config.dreamer.provider, model: config.dreamer.model }, { projectId })
  const outcome = await llmAdapter.complete({
    route,
    systemPrompt: [
      `Curate project memories strictly within category ${targetCategory}.`,
      'Consolidate duplicate/overlapping memories, tighten verbose entries, or archive obsolete ones.',
      'Never cross categories. Never archive critical rules.',
      'Return ONLY valid XML:',
      '<curate>',
      '  <merge target="10" sources="11,12">Consolidated content</merge>',
      '  <update id="15" consolidation="false">Tightened content</update>',
      '  <archive id="18">Reason</archive>',
      '</curate>',
    ].join('\n'),
    userPrompt: targetItems.map(m => `<memory id="${m.id}" imp="${m.importance}">${m.content}</memory>`).join('\n'),
    maxTokens: INTERNAL_CONFIG.dreamerMaxOutputTokens,
    timeoutMs: config.llm.timeoutMs || INTERNAL_CONFIG.dreamerTimeoutMs,
    purpose: 'magic-memory-dream-curate',
    signal,
  })
  if (!outcome.ok) {
    return failed(outcome.failureClass, `${outcome.failureClass}: ${outcome.message}`, outcome.message, outcome.route ? `${outcome.route.provider}/${outcome.route.model}` : null)
  }

  const rootMatch = /<curate\b[^>]*>([\s\S]*?)<\/curate>/i.exec(outcome.text)
  const modelUsed = `${outcome.route.provider}/${outcome.route.model}`
  if (!rootMatch) return failed('parse_failed', 'Manifest parse failed (missing required root XML element)', 'Model response missing required root XML manifest element', modelUsed)

  const body = rootMatch[1] ?? ''
  const byId = new Map(targetItems.map(m => [m.id, m]))
  const guarded = engine.leases.runLeaseGuardedWrite(lease, () => {
    let applied = hk.totalMutations
    const consumed = new Set<number>()

    for (const m of body.matchAll(/<merge\b([^>]*)>([\s\S]*?)<\/merge>/gi)) {
      const targetId = Number(readAttr(m[1] ?? '', 'target'))
      const sourceIds = (readAttr(m[1] ?? '', 'sources') ?? '')
        .split(',').map(s => Number(s.trim())).filter(id => byId.has(id) && id !== targetId && !consumed.has(id))
      const mergedContent = unescapeXml(m[2] ?? '')
      if (!byId.has(targetId) || sourceIds.length === 0 || !mergedContent) continue
      try {
        engine.mergeMemories({ projectId, targetId, sourceIds, mergedContent })
        for (const sid of sourceIds) consumed.add(sid)
        applied += 1
      } catch { /* guarded refusal */ }
    }

    for (const m of body.matchAll(/<update\b([^>]*)>([\s\S]*?)<\/update>/gi)) {
      const id = Number(readAttr(m[1] ?? '', 'id'))
      const mem = byId.get(id)
      if (!mem || consumed.has(id)) continue
      const newContent = unescapeXml(m[2] ?? '')
      const consolidation = readAttr(m[1] ?? '', 'consolidation')?.toLowerCase() === 'true'
      if (!evaluateClaimSafety(mem, { action: 'update', newContent, consolidation }).allowed) continue
      try { engine.updateMemory({ id, projectId, content: newContent, consolidation }); applied += 1 } catch { /* skip */ }
    }

    for (const m of body.matchAll(/<archive\b([^>]*)>([\s\S]*?)<\/archive>/gi)) {
      const id = Number(readAttr(m[1] ?? '', 'id'))
      const mem = byId.get(id)
      if (!mem || consumed.has(id)) continue
      if (!evaluateClaimSafety(mem, { action: 'archive' }).allowed) continue
      engine.archiveMemory(id, projectId, unescapeXml(m[2] ?? '') || 'curated by dreamer')
      applied += 1
    }
    return applied
  })

  if (!guarded.ok) return failed('lease_lost', 'Lease lost before write commit', 'Dreamer task lost conflict-domain lease mid-run', null)
  const postSig = readActiveMemorySignature(engine, projectId)
  return {
    status: 'success',
    summary: `Curated ${targetCategory} (${targetItems.length} scanned, ${guarded.value} mutations; ${formatHk(hk)}) [sig=${postSig}]`,
    itemsProcessed: targetItems.length + hk.totalMutations,
    mutationsApplied: guarded.value,
    modelUsed,
    failureClass: null,
    errorMessage: null,
  }
}

const skipped = (summary: string): DreamTaskOutcome => ({
  status: 'skipped', summary, itemsProcessed: 0, mutationsApplied: 0, modelUsed: null, failureClass: null, errorMessage: null,
})

const failed = (failureClass: DreamFailureClass, summary: string, errorMessage: string, modelUsed: string | null): DreamTaskOutcome => ({
  status: 'failed', summary, itemsProcessed: 0, mutationsApplied: 0, modelUsed, failureClass, errorMessage,
})
