/**
 * Unified hybrid search across project memories, global user profile, session episodes,
 * opt-in notes, and opt-in session highlights.
 *
 * Strictly monotonic Noisy-OR fusion + continuous within-project IDF specificity scaling
 * + adaptive p50/IQR anisotropy calibration (offline mode simply sets v = 0).
 */

import type { ResolvedConfig } from '../config.js'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  type EpisodeStatus,
  type HarnessId,
  type MemoryCategory,
  type MemoryScope,
  type SearchSource,
  type UnifiedSearchHit,
  type UnifiedSearchRequest,
  type UnifiedSearchResponse,
  type VerificationState,
} from '../shared/types.js'
import type { MemoryDatabase } from '../storage/database.js'
import {
  cosineSimilarity,
  providerModelKey,
  type EmbeddingService,
  type StoredEmbeddingVector,
} from './embedding.js'
import {
  CJK_CHAR_RE,
  extractCharNgrams,
  extractFtsQueryTerms,
  ngramJaccardSimilarity,
  normalizeForHash,
  queryLexicalOverlap,
  tokenizeForSearch,
} from './tokenizer.js'

export const DEFAULT_SEARCH_SOURCES: readonly SearchSource[] = ['memory', 'episode']

const MIN_ADAPTIVE_VECTOR_CORPUS = 8
const STATIC_VECTOR_FLOOR = 0.22
const MIN_VECTOR_CANDIDATE_SCORE = 0.12
const MIN_PROJECT_DOCS_FOR_IDF = 5
const IDF_SPECIFICITY_POWER = 1.5
const BASELINE_NEAR_DUP_COSINE_THRESHOLD = 0.88
const EPISODE_TITLE_DEDUP_JACCARD = 0.72
const EPISODE_CONSECUTIVE_WINDOW_MS = 24 * 3_600_000

export interface VectorCalibration {
  readonly floor: number
  readonly span: number
}

export interface AutoSearchGateOptions {
  readonly scoreThreshold: number
  readonly maxHints?: number
  readonly maxEpisodesPerSession?: number
  readonly rerank?: (hits: readonly UnifiedSearchHit[]) => readonly UnifiedSearchHit[]
}

export interface AutoSearchGateDecision {
  readonly shouldInject: boolean
  readonly qualifiedHits: readonly UnifiedSearchHit[]
  readonly topScore: number
}

interface QueryIdfProfile {
  readonly termIdfs: ReadonlyMap<string, number>
  readonly totalIdfSum: number
  readonly minTermPower: number
}

interface SourceVectorScores {
  readonly rawById: Map<number, number>
  readonly calById: Map<number, number>
  readonly candidateIds: number[]
}

interface SearchContext {
  readonly req: UnifiedSearchRequest
  readonly now: number
  readonly hasQuery: boolean
  readonly searchAllProjects: boolean
  readonly projectNames: ReadonlyMap<string, string> | null
  readonly queryTermCount: number
  readonly normalizedQueryTerms: readonly string[]
  readonly ftsExpr: string | null
  readonly queryNgrams: ReadonlySet<string>
  readonly idfProfile: QueryIdfProfile | null
  readonly categoryFilter: ReadonlySet<MemoryCategory> | null
  readonly fromMs: number | null
  readonly toMs: number | null
  readonly injectedMemoryIds: ReadonlySet<number>
  readonly excludeKeySet: ReadonlySet<string>
  readonly activeEmbeddingModelKey: string | null
}

interface CandidateScoreInput {
  readonly id: number
  readonly text: string
  readonly searchTokens?: string
  readonly defaultEmptyLex: number
  readonly bm25ById: ReadonlyMap<number, number>
  readonly vectors: SourceVectorScores | null
  readonly importance: number
  readonly recencyTs: number
  readonly scoreMultiplier?: number
  readonly scoreBonus?: number
  readonly sessionId?: string | null
  readonly createdAt: number
}

const EPISODE_STATUS_WEIGHT: Readonly<Record<EpisodeStatus, number>> = {
  active: 1.0,
  cooling: 0.84,
  resolved: 0.72,
  historic: 0.66,
}

export function episodeStatusWeight(status: string | undefined): number {
  return !status ? 1.0 : (EPISODE_STATUS_WEIGHT[status as EpisodeStatus] ?? 0.8)
}

export function parseDateBound(raw: string | undefined, endOfDay: boolean): number | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? `${trimmed}${endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'}`
    : trimmed
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/** Continuous within-project IDF in [0, 1]: clamp(ln((N+1)/(df+0.5))/ln(N+1), 0, 1). */
export function computeTermIdf(df: number, totalDocs: number): number {
  if (totalDocs <= 0) return 1
  const denom = Math.log(totalDocs + 1)
  if (denom <= 0) return 1
  return Math.max(0, Math.min(1, Math.log((totalDocs + 1) / (Math.max(0, df) + 0.5)) / denom))
}

/** Strictly monotonic Noisy-OR aggregation of per-term specificity evidence in [0, 1]. */
export function computeContinuousIdfScale(matchedIdfs: readonly number[], fallbackScale = 1): number {
  if (matchedIdfs.length === 0) return Math.max(0, Math.min(1, fallbackScale))
  let complement = 1
  for (const rawIdf of matchedIdfs) {
    const clamped = Math.max(0, Math.min(1, rawIdf))
    complement *= 1 - Math.pow(clamped, IDF_SPECIFICITY_POWER)
  }
  return Math.max(0, Math.min(1, 1 - complement))
}

/** Single strictly monotonic Noisy-OR fusion formula (offline supplies v = 0). */
export function computeNoisyOrScore(textScore: number, calibratedVectorScore: number, boost: number): number {
  const t = Math.max(0, Math.min(1, textScore))
  const v = Math.max(0, Math.min(1, calibratedVectorScore))
  const b = Math.max(0, Math.min(1, boost))
  const rel = 1 - (1 - 0.85 * v) * (1 - 0.80 * t)
  return Math.min(1, rel + 0.10 * b)
}

/** Smooth continuous calibration mapping raw cosine similarity into [0, 1] with zero cliffs. */
export function calibrateVectorScore(rawSim: number, calibration: VectorCalibration): number {
  if (rawSim <= calibration.floor || calibration.span <= 0) return 0
  return Math.min(1, (rawSim - calibration.floor) / calibration.span)
}

function buildVectorCalibration(allRawSims: readonly number[]): VectorCalibration {
  if (allRawSims.length < MIN_ADAPTIVE_VECTOR_CORPUS) {
    return { floor: STATIC_VECTOR_FLOOR, span: 1 - STATIC_VECTOR_FLOOR }
  }
  const sorted = [...allRawSims].sort((a, b) => a - b)
  const p50 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5))]!
  const p75 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))]!
  const iqr = Math.max(0.03, p75 - p50)
  return {
    floor: Math.max(0.28, p50 + Math.max(0.06, iqr)),
    span: Math.max(0.16, Math.min(0.24, 5 * iqr)),
  }
}

function normalizeBm25(rawRank: number, queryTermCount = 1): number {
  const magnitude = rawRank < 0 ? -rawRank : 0
  return magnitude / (magnitude + 2.0 + 0.35 * Math.max(0, queryTermCount - 1))
}

function normalizeQueryTermForMatch(term: string): string {
  return CJK_CHAR_RE.test(term) ? term : term.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
}

function computeBoost(importance: number, updatedAt: number, now: number): number {
  const impNorm = Math.max(0, Math.min(1, importance / 100))
  const recency = 1 / (1 + Math.max(0, (now - updatedAt) / 86_400_000) / 45)
  return 0.65 * impNorm + 0.35 * recency
}

function isHiddenSameSession(req: UnifiedSearchRequest, hitSessionId: string | null | undefined, createdAt: number): boolean {
  if (req.includeVisible === true || !req.sessionId || hitSessionId !== req.sessionId) return false
  return req.sessionVisibleSinceMs === undefined || createdAt >= req.sessionVisibleSinceMs
}

function applySameSessionPenalty(score: number, req: UnifiedSearchRequest, hitSessionId: string | null | undefined, createdAt: number): number {
  const p = req.sameSessionBeforeVisiblePenalty
  if (typeof p === 'number' && Number.isFinite(p) && p > 0 && req.sessionId && req.sessionVisibleSinceMs !== undefined) {
    if (hitSessionId === req.sessionId && createdAt < req.sessionVisibleSinceMs) return Math.max(0, score - p)
  }
  return score
}

function applyEpisodeSessionThrottle(rankedHits: readonly UnifiedSearchHit[], maxEpisodesPerSession: number): UnifiedSearchHit[] {
  const maxPerSession = Math.floor(maxEpisodesPerSession)
  if (!Number.isFinite(maxPerSession) || maxPerSession <= 0) return [...rankedHits]
  const out: UnifiedSearchHit[] = []
  const countBySession = new Map<string, number>()
  const keptEpisodes: UnifiedSearchHit[] = []

  for (const hit of rankedHits) {
    if (hit.source !== 'episode') {
      out.push(hit)
      continue
    }
    const sessKey = hit.sessionId?.trim() ?? ''
    if (sessKey && (countBySession.get(sessKey) ?? 0) >= maxPerSession) continue

    const isDup = keptEpisodes.some(prev => {
      if (prev.projectId !== hit.projectId) return false
      const sameSess = sessKey.length > 0 && prev.sessionId?.trim() === sessKey
      if (!sameSess && Math.abs(hit.createdAt - prev.createdAt) > EPISODE_CONSECUTIVE_WINDOW_MS) return false
      const normA = normalizeForHash(prev.title)
      const normB = normalizeForHash(hit.title)
      return (normA.length > 0 && normA === normB) || ngramJaccardSimilarity(prev.title, hit.title) >= EPISODE_TITLE_DEDUP_JACCARD
    })
    if (isDup) continue

    if (sessKey) countBySession.set(sessKey, (countBySession.get(sessKey) ?? 0) + 1)
    keptEpisodes.push(hit)
    out.push(hit)
  }
  return out
}

/** Explicit Auto-Search injection gate separated from recall (threshold + throttling + optional reranker). */
export function evaluateAutoSearchGate(hits: readonly UnifiedSearchHit[], options: AutoSearchGateOptions): AutoSearchGateDecision {
  const ordered = options.rerank ? [...options.rerank(hits)] : [...hits]
  const throttled =
    typeof options.maxEpisodesPerSession === 'number' && Number.isFinite(options.maxEpisodesPerSession) && options.maxEpisodesPerSession > 0
      ? applyEpisodeSessionThrottle(ordered, options.maxEpisodesPerSession)
      : ordered
  const qualified = throttled.filter(hit => hit.score >= options.scoreThreshold)
  const cap = typeof options.maxHints === 'number' && Number.isFinite(options.maxHints) && options.maxHints > 0
    ? Math.floor(options.maxHints)
    : qualified.length
  const selected = qualified.slice(0, cap)
  return { shouldInject: selected.length > 0, qualifiedHits: selected, topScore: selected[0]?.score ?? 0 }
}

export class UnifiedSearchEngine {
  constructor(
    private readonly storage: MemoryDatabase,
    private readonly embeddings: EmbeddingService,
  ) {}

  async search(
    req: UnifiedSearchRequest,
    config: ResolvedConfig,
    injectedMemoryIds: ReadonlySet<number> = new Set(),
    signal?: AbortSignal,
  ): Promise<UnifiedSearchResponse> {
    const now = Date.now()
    const hasQuery = req.query.trim().length > 0
    const searchAllProjects = req.allProjects === true || req.projectId === ALL_PROJECTS_SCOPE
    const sources = new Set<SearchSource>(req.sources && req.sources.length > 0 ? req.sources : DEFAULT_SEARCH_SOURCES)
    const limit = Math.max(1, Math.min(50, req.limit ?? 10))
    const queryTerms = extractFtsQueryTerms(req.query)
    const normalizedQueryTerms = Array.from(
      new Set(queryTerms.map(normalizeQueryTermForMatch).filter(t => t.length >= 2 || CJK_CHAR_RE.test(t))),
    )
    const ftsExpr = queryTerms.length > 0 ? queryTerms.map(t => `"${t.replaceAll('"', '""')}"`).join(' OR ') : null

    let queryVector: Float32Array | null = null
    if (hasQuery && this.embeddings.isConfigured(config.embedding)) {
      const vecs = await this.embeddings.embedItems([{ text: req.query }], config.embedding, { purpose: 'query', signal })
      queryVector = vecs?.[0] ?? null
    }
    const vecBundle = queryVector ? this.prepareVectorScores(queryVector, sources, config) : null

    const ctx: SearchContext = {
      req,
      now,
      hasQuery,
      searchAllProjects,
      projectNames: searchAllProjects ? this.loadProjectDisplayNames() : null,
      queryTermCount: Math.max(1, queryTerms.length),
      normalizedQueryTerms,
      ftsExpr,
      queryNgrams: hasQuery ? extractCharNgrams(req.query) : new Set(),
      idfProfile: hasQuery ? this.buildQueryIdfProfile(normalizedQueryTerms, searchAllProjects, req.projectId, now) : null,
      categoryFilter: req.categories?.length ? new Set<MemoryCategory>(req.categories) : null,
      fromMs: parseDateBound(req.from, false),
      toMs: parseDateBound(req.to, true),
      injectedMemoryIds,
      excludeKeySet: new Set<string>(req.excludeKeys ?? []),
      activeEmbeddingModelKey: queryVector ? providerModelKey(config.embedding) : null,
    }

    const candidates: UnifiedSearchHit[] = []
    let suppressedCount = 0
    if (sources.has('memory')) {
      const res = this.searchMemories(ctx, vecBundle?.memVecMap ?? null, vecBundle?.memory ?? null)
      candidates.push(...res.hits)
      suppressedCount += res.suppressed
    }
    if (sources.has('episode')) {
      const res = this.searchTableSource<EpisodeRowRaw>(ctx, vecBundle?.episode ?? null, {
        source: 'episode',
        ftsTable: 'episode_fts',
        table: 'session_episodes',
        cols: 'id, session_id, project_id, source_harness, status, title, summary, search_tokens, importance, created_at',
        orderBy: 'created_at DESC',
        ftsLimit: ctx.searchAllProjects ? 80 : 60,
        fallbackLimit: ctx.searchAllProjects ? 60 : 50,
        adapt: row => {
          const status = (row.status || 'active') as EpisodeStatus
          return {
            id: row.id,
            projectId: row.project_id,
            sessionId: row.session_id,
            createdAt: row.created_at,
            updatedAt: row.created_at,
            text: `${row.title}\n${row.summary}`,
            searchTokens: row.search_tokens,
            defaultEmptyLex: 0.45,
            importance: row.importance,
            scoreMultiplier: episodeStatusWeight(status),
            checkSessionVisibility: true,
            title: row.title,
            content: row.summary,
            sourceHarness: (row.source_harness || 'dsh') as HarnessId,
            episodeStatus: status,
          }
        },
      })
      candidates.push(...res.hits)
      suppressedCount += res.suppressed
    }
    if (sources.has('note')) {
      const res = this.searchTableSource<NoteRowRaw>(ctx, vecBundle?.note ?? null, {
        source: 'note',
        ftsTable: 'note_fts',
        table: 'notes',
        cols: 'id, project_id, session_id, title, content, search_tokens, created_at, updated_at',
        orderBy: 'updated_at DESC',
        ftsLimit: ctx.searchAllProjects ? 50 : 40,
        fallbackLimit: ctx.searchAllProjects ? 80 : 60,
        extraWhere: "status != 'dismissed'",
        adapt: row => ({
          id: row.id,
          projectId: row.project_id,
          sessionId: row.session_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          text: `${row.title}\n${row.content}`,
          searchTokens: row.search_tokens,
          defaultEmptyLex: 0.45,
          importance: 60,
          checkSessionVisibility: false,
          title: row.title,
          content: row.content,
        }),
      })
      candidates.push(...res.hits)
      suppressedCount += res.suppressed
    }
    if (sources.has('session')) {
      const res = this.searchTableSource<HighlightRowRaw>(ctx, null, {
        source: 'session',
        ftsTable: 'session_highlights_fts',
        table: 'session_highlights',
        cols: 'id, session_id, project_id, source_harness, seq, role, content, created_at',
        orderBy: 'created_at DESC',
        ftsLimit: ctx.searchAllProjects ? 50 : 40,
        fallbackLimit: 50,
        requireFts: true,
        adapt: row => ({
          id: row.id,
          projectId: row.project_id,
          sessionId: row.session_id,
          createdAt: row.created_at,
          updatedAt: row.created_at,
          text: row.content,
          defaultEmptyLex: 0.4,
          importance: 45,
          skipSameSessionOnly: true,
          title: `Session ${row.session_id.slice(0, 8)} #${row.seq} (${row.role})`,
          content: row.content,
          sourceHarness: (row.source_harness || 'dsh') as HarnessId,
        }),
      })
      candidates.push(...res.hits)
    }

    candidates.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || b.id - a.id)

    let filtered = candidates
    if (typeof req.minScore === 'number' && Number.isFinite(req.minScore) && req.minScore > 0) {
      filtered = filtered.filter(hit => hit.score >= req.minScore!)
    }
    if (typeof req.maxEpisodesPerSession === 'number' && Number.isFinite(req.maxEpisodesPerSession) && req.maxEpisodesPerSession > 0) {
      filtered = applyEpisodeSessionThrottle(filtered, req.maxEpisodesPerSession)
    }

    const topHits = filtered.slice(0, limit)
    if (req.recordRetrieval === true && !this.storage.readOnly) {
      const memIds = topHits.filter(h => h.source === 'memory').map(h => h.id)
      if (memIds.length > 0) {
        this.storage.transaction(() => {
          const stmt = this.storage.db.prepare('UPDATE memories SET retrieval_count = retrieval_count + 1 WHERE id = ?')
          for (const id of memIds) stmt.run(id)
        })
      }
    }

    return { hits: topHits, suppressedCount, usedVectorSearch: queryVector !== null, totalCandidates: filtered.length }
  }

  private prepareVectorScores(
    queryVector: Float32Array,
    sources: ReadonlySet<SearchSource>,
    config: ResolvedConfig,
  ): {
    memVecMap: Map<number, Float32Array> | null
    memory: SourceVectorScores | null
    episode: SourceVectorScores | null
    note: SourceVectorScores | null
  } {
    const loadRaw = (kind: 'memory' | 'episode' | 'note') => {
      if (!sources.has(kind)) return { map: null, raw: null }
      const map = this.embeddings.loadEmbeddingsForKind(kind, config.embedding)
      const raw = new Map<number, number>()
      for (const [id, vec] of map.entries()) raw.set(id, cosineSimilarity(queryVector, vec))
      return { map, raw }
    }
    const mem = loadRaw('memory')
    const ep = loadRaw('episode')
    const note = loadRaw('note')

    const allSims: number[] = []
    for (const raw of [mem.raw, ep.raw, note.raw]) {
      if (raw) for (const s of raw.values()) allSims.push(s)
    }
    if (allSims.length < MIN_ADAPTIVE_VECTOR_CORPUS && !mem.map) {
      for (const vec of this.embeddings.loadEmbeddingsForKind('memory', config.embedding).values()) {
        allSims.push(cosineSimilarity(queryVector, vec))
      }
    }

    const cal = buildVectorCalibration(allSims)
    const finalize = (rawById: Map<number, number> | null): SourceVectorScores | null => {
      if (!rawById) return null
      const calById = new Map<number, number>()
      const candidateIds: number[] = []
      for (const [id, rawSim] of rawById.entries()) {
        const score = calibrateVectorScore(rawSim, cal)
        if (score > 0) {
          calById.set(id, score)
          if (score >= MIN_VECTOR_CANDIDATE_SCORE) candidateIds.push(id)
        }
      }
      return { rawById, calById, candidateIds }
    }
    return { memVecMap: mem.map, memory: finalize(mem.raw), episode: finalize(ep.raw), note: finalize(note.raw) }
  }

  private buildQueryIdfProfile(terms: readonly string[], searchAll: boolean, projectId: string, now: number): QueryIdfProfile | null {
    if (searchAll || projectId === GLOBAL_PROJECT_ID || terms.length === 0) return null
    const countRow = this.storage.db
      .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE project_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)")
      .get(projectId, now) as { cnt?: number } | undefined
    const totalActive = Number(countRow?.cnt ?? 0)
    if (totalActive < MIN_PROJECT_DOCS_FOR_IDF) return null

    const dfStmt = this.storage.db.prepare(
      `SELECT COUNT(*) AS cnt FROM memory_fts f JOIN memories m ON m.id = f.rowid
       WHERE memory_fts MATCH ? AND m.project_id = ? AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > ?)`,
    )
    const termIdfs = new Map<string, number>()
    let totalIdfSum = 0
    let minTermPower = 1
    for (const term of terms) {
      const dfRow = dfStmt.get(`"${term.replaceAll('"', '""')}"`, projectId, now) as { cnt?: number } | undefined
      const idf = computeTermIdf(Number(dfRow?.cnt ?? 0), totalActive)
      termIdfs.set(term, idf)
      totalIdfSum += idf
      minTermPower = Math.min(minTermPower, Math.pow(idf, IDF_SPECIFICITY_POWER))
    }
    return { termIdfs, totalIdfSum, minTermPower }
  }

  private runFtsQuery(
    ftsTable: 'memory_fts' | 'episode_fts' | 'note_fts' | 'session_highlights_fts',
    ctx: SearchContext,
    limit: number,
    scopeByProject: boolean,
  ): Map<number, number> {
    const bm25ById = new Map<number, number>()
    if (!ctx.ftsExpr) return bm25ById
    const sql = scopeByProject
      ? `SELECT rowid AS id, bm25(${ftsTable}) AS rank FROM ${ftsTable} WHERE ${ftsTable} MATCH ? AND project_id = ? ORDER BY rank ASC LIMIT ?`
      : `SELECT rowid AS id, bm25(${ftsTable}) AS rank FROM ${ftsTable} WHERE ${ftsTable} MATCH ? ORDER BY rank ASC LIMIT ?`
    const rows = (scopeByProject
      ? this.storage.db.prepare(sql).all(ctx.ftsExpr, ctx.req.projectId, limit)
      : this.storage.db.prepare(sql).all(ctx.ftsExpr, limit)) as { id: number; rank: number }[]
    for (const row of rows) bm25ById.set(row.id, normalizeBm25(row.rank, ctx.queryTermCount))
    return bm25ById
  }

  private scoreCandidate(ctx: SearchContext, input: CandidateScoreInput): {
    score: number
    bm25Score: number
    lexicalScore: number
    vectorScore: number | null
  } | null {
    const bm25Score = input.bm25ById.get(input.id) ?? 0
    const lexicalScore = ctx.hasQuery ? queryLexicalOverlap(ctx.req.query, input.text, ctx.queryNgrams) : input.defaultEmptyLex
    const vectorScore = input.vectors?.rawById.has(input.id) ? input.vectors.rawById.get(input.id)! : null
    const calibratedVector = input.vectors?.calById.get(input.id) ?? 0
    if (ctx.hasQuery && bm25Score === 0 && lexicalScore < 0.15 && calibratedVector < 0.15) return null

    let textScore: number
    if (!ctx.hasQuery) {
      textScore = 0.28 * lexicalScore
    } else if (ctx.normalizedQueryTerms.length === 0) {
      textScore = 0.72 * bm25Score + 0.28 * lexicalScore
    } else {
      const tokenSet = new Set((input.searchTokens || tokenizeForSearch(input.text)).split(/\s+/).filter(Boolean))
      const matchedIdfs: number[] = []
      let matchedIdfSum = 0
      for (const term of ctx.normalizedQueryTerms) {
        if (!tokenSet.has(term)) continue
        const wIdf = ctx.idfProfile ? (ctx.idfProfile.termIdfs.get(term) ?? 1) : 1
        matchedIdfSum += wIdf
        matchedIdfs.push(wIdf)
      }
      const totalIdf = ctx.idfProfile ? ctx.idfProfile.totalIdfSum : ctx.normalizedQueryTerms.length
      const termRecall = totalIdf > 0 ? matchedIdfSum / totalIdf : 0
      const idfScale = ctx.idfProfile ? computeContinuousIdfScale(matchedIdfs, ctx.idfProfile.minTermPower) : 1
      textScore = (0.72 * Math.max(bm25Score, 0.50 * termRecall) + 0.28 * lexicalScore) * idfScale
    }

    const base = computeNoisyOrScore(textScore, calibratedVector, computeBoost(input.importance, input.recencyTs, ctx.now))
    const adjusted = Math.min(1, base * (input.scoreMultiplier ?? 1) + (input.scoreBonus ?? 0))
    return {
      score: applySameSessionPenalty(adjusted, ctx.req, input.sessionId, input.createdAt),
      bm25Score,
      lexicalScore,
      vectorScore,
    }
  }

  private resolveProjectName(ctx: SearchContext, projectId: string): string | undefined {
    return ctx.searchAllProjects && projectId !== GLOBAL_PROJECT_ID ? ctx.projectNames?.get(projectId) : undefined
  }

  private loadProjectDisplayNames(): Map<string, string> {
    const rows = this.storage.db.prepare('SELECT project_id, display_name FROM projects').all() as { project_id: string; display_name: string }[]
    const map = new Map<string, string>()
    for (const r of rows) if (r.display_name?.trim()) map.set(r.project_id, r.display_name.trim())
    return map
  }

  private loadVisibleBaselineEmbeddings(injectedIds: ReadonlySet<number>): Map<string, StoredEmbeddingVector[]> {
    const byBucket = new Map<string, StoredEmbeddingVector[]>()
    if (injectedIds.size === 0) return byBucket
    const embById = this.embeddings.loadEmbeddingsByIds('memory', Array.from(injectedIds))
    if (embById.size === 0) return byBucket
    const ids = Array.from(embById.keys())
    const rows = this.storage.db
      .prepare(`SELECT id, project_id, category FROM memories WHERE id IN (${ids.map(() => '?').join(', ')})`)
      .all(...ids) as { id: number; project_id: string; category: string }[]
    for (const row of rows) {
      const emb = embById.get(row.id)
      if (!emb) continue
      const key = `${row.project_id}\0${row.category}`
      const list = byBucket.get(key)
      if (list) list.push(emb)
      else byBucket.set(key, [emb])
    }
    return byBucket
  }

  private searchMemories(
    ctx: SearchContext,
    vectorMap: ReadonlyMap<number, Float32Array> | null,
    vectors: SourceVectorScores | null,
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    const allowedProjects = new Set<string>([ctx.req.projectId, GLOBAL_PROJECT_ID])
    const bm25ById = this.runFtsQuery('memory_fts', ctx, 120, false)
    const candidateIds = new Set<number>([...bm25ById.keys(), ...(vectors?.candidateIds ?? [])])
    const cols = 'id, project_id, category, content, search_tokens, importance, scope, source_session_id, source_harness, verification_state, created_at, updated_at'

    const rows = (
      ctx.hasQuery && candidateIds.size > 0
        ? this.storage.db
            .prepare(`SELECT ${cols} FROM memories WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND id IN (${Array.from(candidateIds).map(() => '?').join(', ')})`)
            .all(ctx.now, ...candidateIds)
        : this.storage.db
            .prepare(`SELECT ${cols} FROM memories WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY ${ctx.hasQuery ? 'importance DESC, updated_at DESC LIMIT 150' : 'pinned DESC, importance DESC, updated_at DESC LIMIT 200'}`)
            .all(ctx.now)
    ) as unknown as MemoryRowRaw[]

    const visibleByBucket =
      ctx.req.includeVisible !== true && ctx.injectedMemoryIds.size > 0
        ? this.loadVisibleBaselineEmbeddings(ctx.injectedMemoryIds)
        : null
    let fallbackEmbMap: Map<number, StoredEmbeddingVector> | null = null
    if (visibleByBucket && visibleByBucket.size > 0 && vectorMap === null) {
      const needIds = rows
        .filter(r => !ctx.injectedMemoryIds.has(r.id) && !ctx.excludeKeySet.has(`memory:${r.id}`) && visibleByBucket.has(`${r.project_id}\0${r.category}`))
        .map(r => r.id)
      if (needIds.length > 0) fallbackEmbMap = this.embeddings.loadEmbeddingsByIds('memory', needIds)
    }

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0
    for (const row of rows) {
      if (!ctx.searchAllProjects && !allowedProjects.has(row.project_id)) continue
      if (ctx.categoryFilter && !ctx.categoryFilter.has(row.category as MemoryCategory)) continue
      if ((ctx.fromMs !== null && row.updated_at < ctx.fromMs) || (ctx.toMs !== null && row.updated_at > ctx.toMs)) continue
      if (
        ctx.req.includeVisible !== true
        && (ctx.injectedMemoryIds.has(row.id) || ctx.excludeKeySet.has(`memory:${row.id}`) || isHiddenSameSession(ctx.req, row.source_session_id, row.created_at))
      ) {
        suppressed += 1
        continue
      }

      const scored = this.scoreCandidate(ctx, {
        id: row.id,
        text: row.content,
        searchTokens: row.search_tokens,
        defaultEmptyLex: 0.5,
        bm25ById,
        vectors,
        importance: row.importance,
        recencyTs: row.updated_at,
        scoreBonus: row.project_id === ctx.req.projectId ? 0.03 : 0,
        sessionId: row.source_session_id,
        createdAt: row.created_at,
      })
      if (!scored) continue

      const bucket = visibleByBucket?.get(`${row.project_id}\0${row.category}`)
      if (bucket && bucket.length > 0) {
        const candEmb = vectorMap && ctx.activeEmbeddingModelKey && vectorMap.has(row.id)
          ? { providerModel: ctx.activeEmbeddingModelKey, vector: vectorMap.get(row.id)! }
          : fallbackEmbMap?.get(row.id)
        if (candEmb && bucket.some(v => v.providerModel === candEmb.providerModel && cosineSimilarity(candEmb.vector, v.vector) >= BASELINE_NEAR_DUP_COSINE_THRESHOLD)) {
          suppressed += 1
          continue
        }
      }

      const projectName = this.resolveProjectName(ctx, row.project_id)
      hits.push({
        source: 'memory',
        id: row.id,
        ...scored,
        title: `[${row.category}] #${row.id}`,
        content: row.content,
        category: row.category as MemoryCategory,
        scope: row.scope as MemoryScope,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        sourceHarness: (row.source_harness || 'dsh') as HarnessId,
        verificationState: row.verification_state as VerificationState,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })
    }
    return { hits, suppressed }
  }

  private searchTableSource<Row>(
    ctx: SearchContext,
    vectors: SourceVectorScores | null,
    spec: {
      readonly source: 'episode' | 'note' | 'session'
      readonly ftsTable: 'episode_fts' | 'note_fts' | 'session_highlights_fts'
      readonly table: 'session_episodes' | 'notes' | 'session_highlights'
      readonly cols: string
      readonly orderBy: string
      readonly ftsLimit: number
      readonly fallbackLimit: number
      readonly extraWhere?: string
      readonly requireFts?: boolean
      readonly adapt: (row: Row) => {
        readonly id: number
        readonly projectId: string
        readonly sessionId: string | null
        readonly createdAt: number
        readonly updatedAt: number
        readonly text: string
        readonly searchTokens?: string
        readonly defaultEmptyLex: number
        readonly importance: number
        readonly scoreMultiplier?: number
        readonly checkSessionVisibility?: boolean
        readonly skipSameSessionOnly?: boolean
        readonly title: string
        readonly content: string
        readonly sourceHarness?: HarnessId
        readonly episodeStatus?: EpisodeStatus
      }
    },
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    if (spec.requireFts && !ctx.ftsExpr) return { hits: [], suppressed: 0 }
    const bm25ById = this.runFtsQuery(spec.ftsTable, ctx, spec.ftsLimit, !ctx.searchAllProjects)
    if (spec.requireFts && bm25ById.size === 0) return { hits: [], suppressed: 0 }

    const candidateIds = new Set<number>([...bm25ById.keys(), ...(vectors?.candidateIds ?? [])])
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (!ctx.searchAllProjects) {
      clauses.push('project_id = ?')
      params.push(ctx.req.projectId)
    }
    if (spec.extraWhere) clauses.push(spec.extraWhere)

    let rows: Row[]
    if (ctx.hasQuery && candidateIds.size > 0) {
      const ids = Array.from(candidateIds)
      clauses.push(`id IN (${ids.map(() => '?').join(', ')})`)
      params.push(...ids)
      rows = this.storage.db
        .prepare(`SELECT ${spec.cols} FROM ${spec.table} WHERE ${clauses.join(' AND ')}`)
        .all(...params) as unknown as Row[]
    } else {
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      rows = this.storage.db
        .prepare(`SELECT ${spec.cols} FROM ${spec.table} ${where} ORDER BY ${spec.orderBy} LIMIT ?`)
        .all(...params, spec.fallbackLimit) as unknown as Row[]
    }

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0
    for (const raw of rows) {
      const item = spec.adapt(raw)
      if ((ctx.fromMs !== null && item.updatedAt < ctx.fromMs) || (ctx.toMs !== null && item.updatedAt > ctx.toMs)) {
        continue
      }
      if (ctx.req.includeVisible !== true) {
        if (item.skipSameSessionOnly) {
          if (ctx.req.sessionId && item.sessionId === ctx.req.sessionId) continue
        } else if (
          ctx.excludeKeySet.has(`${spec.source}:${item.id}`)
          || (item.checkSessionVisibility && isHiddenSameSession(ctx.req, item.sessionId, item.createdAt))
        ) {
          suppressed += 1
          continue
        }
      }

      const scored = this.scoreCandidate(ctx, {
        id: item.id,
        text: item.text,
        searchTokens: item.searchTokens,
        defaultEmptyLex: item.defaultEmptyLex,
        bm25ById,
        vectors,
        importance: item.importance,
        recencyTs: item.updatedAt,
        scoreMultiplier: item.scoreMultiplier,
        sessionId: item.sessionId,
        createdAt: item.createdAt,
      })
      if (!scored) continue

      const projectName = this.resolveProjectName(ctx, item.projectId)
      hits.push({
        source: spec.source,
        id: item.id,
        ...scored,
        title: item.title,
        content: item.content,
        projectId: item.projectId,
        ...(projectName ? { projectName } : {}),
        ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
        ...(item.sourceHarness ? { sourceHarness: item.sourceHarness } : {}),
        ...(item.episodeStatus ? { episodeStatus: item.episodeStatus } : {}),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })
    }
    return { hits, suppressed }
  }
}

interface MemoryRowRaw {
  id: number; project_id: string; category: string; content: string; search_tokens?: string
  importance: number; scope: string; source_session_id: string | null; source_harness: string
  verification_state: string; created_at: number; updated_at: number
}
interface EpisodeRowRaw {
  id: number; session_id: string; project_id: string; source_harness: string; status: string
  title: string; summary: string; search_tokens?: string; importance: number; created_at: number
}
interface NoteRowRaw {
  id: number; project_id: string; session_id: string | null; title: string; content: string
  search_tokens?: string; created_at: number; updated_at: number
}
interface HighlightRowRaw {
  id: number; session_id: string; project_id: string; source_harness: string
  seq: number; role: string; content: string; created_at: number
}
