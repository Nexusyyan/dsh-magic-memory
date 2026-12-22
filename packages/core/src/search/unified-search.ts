/**
 * Unified hybrid search across project memories, global user profile, session episodes,
 * and opt-in session highlights.
 *
 * Strictly monotonic Noisy-OR fusion + continuous within-project IDF specificity scaling
 * + adaptive p50/IQR anisotropy calibration (offline mode simply sets v = 0).
 */

import { DEDUP_THRESHOLDS, type ResolvedConfig } from '../config.js'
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
  dotUnitVectors,
  unitNormalizeVector,
  type VectorSlab,
} from './vector-index.js'
import {
  CJK_CHAR_RE,
  compileQueryNgramMatcher,
  extractCharNgrams,
  extractFtsQueryTerms,
  ngramJaccardSimilarity,
  normalizeForHash,
  queryLexicalOverlap,
  tokenizeForSearch,
  type CompiledQueryNgramScorer,
} from './tokenizer.js'

export const DEFAULT_SEARCH_SOURCES: readonly SearchSource[] = ['memory', 'episode']

const MIN_ADAPTIVE_VECTOR_CORPUS = 8
const STATIC_VECTOR_FLOOR = 0.22
const MIN_VECTOR_CANDIDATE_SCORE = 0.12
const MIN_PROJECT_DOCS_FOR_IDF = 5
const IDF_SPECIFICITY_POWER = 1.5
const OFFLINE_LEXICAL_BASE_WEIGHT = 0.80
const OFFLINE_LEXICAL_STRONG_WEIGHT = 0.95
const OFFLINE_LEXICAL_RAMP_START = 0.44
const OFFLINE_LEXICAL_RAMP_END = 0.56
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
  readonly getRaw: (id: number) => number | null
  readonly calById: Map<number, number>
  readonly candidateIds: number[]
}

interface ProjectIdfCacheEntry {
  stamp: string
  readonly totalActive: number
  readonly dfByTerm: Map<string, number>
}

interface CachedMemoryRow {
  readonly row: MemoryRowRaw
  readonly normText: string
  readonly paddedTokens: string | null
  readonly fallbackTokens: ReadonlySet<string> | null
}

interface CachedEpisodeRow {
  readonly row: EpisodeRowRaw
  readonly text: string
  readonly normText: string
  readonly paddedTokens: string | null
  readonly fallbackTokens: ReadonlySet<string> | null
}

interface InMemoryBm25Index {
  readonly docCount: number
  readonly avgDocLen: number
  readonly docLens: Uint16Array
  /** Interleaved `[slot0, tf0, slot1, tf1, ...]` posting list per lowercased token. */
  readonly postings: Map<string, Int32Array>
}

interface MemoryCorpusSnapshot {
  stamp: string
  readonly byId: Map<number, CachedMemoryRow>
  readonly items: readonly CachedMemoryRow[]
  readonly orderedByImportance: readonly CachedMemoryRow[]
  readonly orderedByPinned: readonly CachedMemoryRow[]
  readonly bm25: InMemoryBm25Index
}

interface EpisodeCorpusSnapshot {
  stamp: string
  readonly byId: Map<number, CachedEpisodeRow>
  readonly orderedAll: readonly CachedEpisodeRow[]
  readonly byProject: Map<string, readonly CachedEpisodeRow[]>
  readonly bm25: InMemoryBm25Index
}

function buildInMemoryBm25Index(tokenStreams: readonly string[]): InMemoryBm25Index {
  const docCount = tokenStreams.length
  const docLens = new Uint16Array(docCount)
  const postingsMut = new Map<string, number[]>()
  const docTf = new Map<string, number>()
  let totalLen = 0

  for (let slot = 0; slot < docCount; slot++) {
    const tokStr = tokenStreams[slot]!
    if (!tokStr) continue
    docTf.clear()
    let docLen = 0
    let start = 0
    const len = tokStr.length
    for (let i = 0; i <= len; i++) {
      const ch = i < len ? tokStr.charCodeAt(i) : 32
      if (ch <= 32) {
        if (i > start) {
          const tok = tokStr.slice(start, i)
          docLen += 1
          docTf.set(tok, (docTf.get(tok) ?? 0) + 1)
        }
        start = i + 1
      }
    }
    docLens[slot] = docLen > 65535 ? 65535 : docLen
    totalLen += docLen
    for (const [tok, tf] of docTf.entries()) {
      let list = postingsMut.get(tok)
      if (!list) {
        list = []
        postingsMut.set(tok, list)
      }
      list.push(slot, tf)
    }
  }

  const postings = new Map<string, Int32Array>()
  for (const [tok, list] of postingsMut.entries()) {
    postings.set(tok, Int32Array.from(list))
  }
  return {
    docCount,
    avgDocLen: docCount > 0 ? Math.max(1, totalLen / docCount) : 1,
    docLens,
    postings,
  }
}

/**
 * Exact SQLite FTS5-equivalent Okapi BM25 scorer (`k1 = 1.2, b = 0.75`) over an
 * in-memory inverted posting index. Eliminates cross-boundary FTS5 B-tree scans
 * (~0.02 ms vs ~0.71 ms).
 */
function queryInMemoryBm25<T extends { readonly row: { readonly id: number; readonly project_id: string } }>(
  index: InMemoryBm25Index,
  items: readonly T[],
  queryTerms: readonly string[],
  limit: number,
  allowedProjects: ReadonlySet<string> | null,
): Map<number, number> {
  const result = new Map<number, number>()
  if (queryTerms.length === 0 || index.docCount === 0) return result

  const N = index.docCount
  const avgdl = index.avgDocLen
  const k1 = 1.2
  const b = 0.75
  const docLens = index.docLens

  const scoreBySlot = new Map<number, number>()
  const seenQueryTerms = new Set<string>()
  for (let t = 0; t < queryTerms.length; t++) {
    const rawTerm = queryTerms[t]!.toLowerCase()
    if (!rawTerm || seenQueryTerms.has(rawTerm)) continue
    seenQueryTerms.add(rawTerm)
    const plist = index.postings.get(rawTerm)
    if (!plist || plist.length === 0) continue
    const df = plist.length >>> 1
    // Standard FTS5 BM25 IDF: ln((N - df + 0.5) / (df + 0.5) + 1)
    const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1)
    for (let j = 0; j < plist.length; j += 2) {
      const slot = plist[j]!
      if (allowedProjects && !allowedProjects.has(items[slot]!.row.project_id)) continue
      const tf = plist[j + 1]!
      const dl = docLens[slot]!
      const denom = tf + k1 * (1 - b + (b * dl) / avgdl)
      const contrib = idf * ((tf * (k1 + 1)) / denom)
      scoreBySlot.set(slot, (scoreBySlot.get(slot) ?? 0) + contrib)
    }
  }

  if (scoreBySlot.size === 0) return result

  const qCount = Math.max(1, queryTerms.length)
  if (scoreBySlot.size <= limit) {
    for (const [slot, mag] of scoreBySlot.entries()) {
      result.set(items[slot]!.row.id, normalizeBm25(-mag, qCount))
    }
    return result
  }

  const ranked = Array.from(scoreBySlot.entries()).sort((a, bPair) => bPair[1] - a[1])
  const cap = Math.min(limit, ranked.length)
  for (let i = 0; i < cap; i++) {
    const [slot, mag] = ranked[i]!
    result.set(items[slot]!.row.id, normalizeBm25(-mag, qCount))
  }
  return result
}

const MAX_PROJECT_IDF_CACHE = 32
const PROJECT_IDF_TOKENS_SQL =
  "SELECT search_tokens FROM memories WHERE project_id = ? AND status = 'active'"
const LOAD_PROJECTS_DISPLAY_SQL = 'SELECT project_id, display_name FROM projects'
const MEM_CORPUS_LOAD_SQL =
  "SELECT id, project_id, category, content, search_tokens, importance, scope, source_session_id, source_harness, verification_state, pinned, created_at, updated_at FROM memories WHERE status = 'active'"
const EP_CORPUS_LOAD_SQL =
  'SELECT id, session_id, project_id, source_harness, status, title, summary, search_tokens, importance, created_at FROM session_episodes ORDER BY created_at DESC'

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
  readonly queryNgramScorer: CompiledQueryNgramScorer | null
  readonly idfProfile: QueryIdfProfile | null
  readonly categoryFilter: ReadonlySet<MemoryCategory> | null
  readonly fromMs: number | null
  readonly toMs: number | null
  readonly injectedMemoryIds: ReadonlySet<number>
  readonly excludeKeySet: ReadonlySet<string>
  readonly usedVectorSearch: boolean
  readonly activeEmbeddingModelKey: string | null
}

interface CandidateScoreInput {
  readonly id: number
  readonly text: string
  readonly normText?: string
  readonly searchTokens?: string
  readonly paddedTokens?: string | null
  readonly fallbackTokens?: ReadonlySet<string> | null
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

const VERIFICATION_STATE_WEIGHT: Readonly<Record<VerificationState, number>> = {
  verified: 1.0,
  unverified: 1.0,
  stale: 0.55,
  conflict: 0.35,
}

export function verificationStateWeight(state: string | undefined): number {
  return !state ? 1.0 : (VERIFICATION_STATE_WEIGHT[state as VerificationState] ?? 1.0)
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

/** Single strictly monotonic Noisy-OR fusion formula for hybrid vector + lexical search. */
export function computeNoisyOrScore(textScore: number, calibratedVectorScore: number, boost: number): number {
  const t = Math.max(0, Math.min(1, textScore))
  const v = Math.max(0, Math.min(1, calibratedVectorScore))
  const b = Math.max(0, Math.min(1, boost))
  const rel = 1 - (1 - 0.85 * v) * (1 - 0.80 * t)
  return Math.min(1, rel + 0.10 * b)
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (x <= edge0) return 0
  if (x >= edge1) return 1
  const u = (x - edge0) / (edge1 - edge0)
  return u * u * (3 - 2 * u)
}

/**
 * Strictly monotonic offline lexical score (`usedVectorSearch === false`).
 * When no embedding channel is active, smoothly renormalizes lexical relevance weight
 * from 0.80 in the low/borderline band up to 0.95 for strong lexical hits so valid
 * offline matches clear `autoSearch.scoreThreshold` (0.50) without lifting noise.
 */
export function computeOfflineLexicalScore(textScore: number, boost: number): number {
  const t = Math.max(0, Math.min(1, textScore))
  const b = Math.max(0, Math.min(1, boost))
  const weight =
    OFFLINE_LEXICAL_BASE_WEIGHT
    + (OFFLINE_LEXICAL_STRONG_WEIGHT - OFFLINE_LEXICAL_BASE_WEIGHT)
      * smoothstep(OFFLINE_LEXICAL_RAMP_START, OFFLINE_LEXICAL_RAMP_END, t)
  return Math.min(1, weight * t + 0.10 * b)
}

/** Smooth continuous calibration mapping raw cosine similarity into [0, 1] with zero cliffs. */
export function calibrateVectorScore(rawSim: number, calibration: VectorCalibration): number {
  if (rawSim <= calibration.floor || calibration.span <= 0) return 0
  return Math.min(1, (rawSim - calibration.floor) / calibration.span)
}

function buildVectorCalibrationFromFloat32(allRawSims: Float32Array, count: number): VectorCalibration {
  if (count < MIN_ADAPTIVE_VECTOR_CORPUS) {
    return { floor: STATIC_VECTOR_FLOOR, span: 1 - STATIC_VECTOR_FLOOR }
  }
  const view = count === allRawSims.length ? allRawSims : allRawSims.subarray(0, count)
  view.sort()
  const p50 = view[Math.min(count - 1, Math.floor(count * 0.5))]!
  const p75 = view[Math.min(count - 1, Math.floor(count * 0.75))]!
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

export function applyEpisodeSessionThrottle(rankedHits: readonly UnifiedSearchHit[], maxEpisodesPerSession: number): UnifiedSearchHit[] {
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
      return (normA.length > 0 && normA === normB)
        || ngramJaccardSimilarity(prev.title, hit.title) >= DEDUP_THRESHOLDS.episodeTitleJaccard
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
  private readonly idfCache = new Map<string, ProjectIdfCacheEntry>()
  private memCorpusCache: MemoryCorpusSnapshot | null = null
  private epCorpusCache: EpisodeCorpusSnapshot | null = null
  private projectNamesCache: { stamp: string; map: Map<string, string> } | null = null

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

    // Fire remote query embedding first so local SQLite FTS + IDF run concurrently with network I/O.
    const embedPromise =
      hasQuery && this.embeddings.isConfigured(config.embedding)
        ? this.embeddings.embedItems([{ text: req.query }], config.embedding, { purpose: 'query', signal })
        : null

    const queryTermCount = Math.max(1, queryTerms.length)
    const projectNames = searchAllProjects ? this.loadProjectDisplayNames() : null
    const queryNgrams = hasQuery ? extractCharNgrams(req.query) : new Set<string>()
    const queryNgramScorer = hasQuery ? compileQueryNgramMatcher(queryNgrams) : null
    const idfProfile = hasQuery ? this.buildQueryIdfProfile(normalizedQueryTerms, searchAllProjects, req.projectId) : null
    const memCorpus = sources.has('memory') ? this.getMemoryCorpus() : null
    const epCorpus = sources.has('episode') ? this.getEpisodeCorpus() : null
    const memAllowedProjects = !searchAllProjects ? new Set<string>([req.projectId, GLOBAL_PROJECT_ID]) : null
    const epAllowedProjects = !searchAllProjects ? new Set<string>([req.projectId]) : null
    const precomputedMemBm25 = memCorpus && hasQuery
      ? queryInMemoryBm25(memCorpus.bm25, memCorpus.items, queryTerms, 120, memAllowedProjects)
      : null
    const precomputedEpBm25 = epCorpus && hasQuery
      ? queryInMemoryBm25(epCorpus.bm25, epCorpus.orderedAll, queryTerms, searchAllProjects ? 80 : 60, epAllowedProjects)
      : null

    let queryVector: Float32Array | null = null
    if (embedPromise) {
      const vecs = await embedPromise
      queryVector = vecs?.[0] ?? null
    }
    const vecBundle = queryVector
      ? this.prepareVectorScores(queryVector, sources, config, searchAllProjects, req.projectId)
      : null

    const ctx: SearchContext = {
      req,
      now,
      hasQuery,
      searchAllProjects,
      projectNames,
      queryTermCount,
      normalizedQueryTerms,
      ftsExpr,
      queryNgrams,
      queryNgramScorer,
      idfProfile,
      categoryFilter: req.categories?.length ? new Set<MemoryCategory>(req.categories) : null,
      fromMs: parseDateBound(req.from, false),
      toMs: parseDateBound(req.to, true),
      injectedMemoryIds,
      excludeKeySet: new Set<string>(req.excludeKeys ?? []),
      usedVectorSearch: queryVector !== null,
      activeEmbeddingModelKey: queryVector ? providerModelKey(config.embedding) : null,
    }

    const candidates: UnifiedSearchHit[] = []
    let suppressedCount = 0
    if (sources.has('memory')) {
      const res = this.searchMemories(ctx, vecBundle?.memSlab ?? null, vecBundle?.memory ?? null, precomputedMemBm25 ?? undefined, memCorpus ?? undefined)
      candidates.push(...res.hits)
      suppressedCount += res.suppressed
    }
    if (sources.has('episode')) {
      const res = this.searchEpisodes(ctx, vecBundle?.episode ?? null, precomputedEpBm25 ?? undefined, epCorpus ?? undefined)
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
    searchAllProjects: boolean,
    projectId: string,
  ): {
    memSlab: VectorSlab | null
    memory: SourceVectorScores | null
    episode: SourceVectorScores | null
  } {
    const modelKey = providerModelKey(config.embedding)
    const queryUnit = unitNormalizeVector(queryVector)

    const memSlab = sources.has('memory') ? this.embeddings.vectorIndex.getSlab('memory', modelKey) : null
    const epSlab = sources.has('episode') ? this.embeddings.vectorIndex.getSlab('episode', modelKey) : null

    const memScopedSlots = !searchAllProjects && memSlab
      ? memSlab.collectSlotsForProjects([projectId, GLOBAL_PROJECT_ID])
      : null
    const epScopedSlots = !searchAllProjects && epSlab
      ? epSlab.collectSlotsForProjects([projectId])
      : null

    const scopedTotal = (memScopedSlots?.length ?? 0) + (epScopedSlots?.length ?? 0)
    const totalCorpus = (memSlab?.count ?? 0) + (epSlab?.count ?? 0)
    // Use project-partitioned WASM SIMD scan whenever the scoped project has enough vectors for calibration
    // or the global corpus itself is below the adaptive threshold.
    const useScoped =
      !searchAllProjects
      && (scopedTotal >= MIN_ADAPTIVE_VECTOR_CORPUS || totalCorpus < MIN_ADAPTIVE_VECTOR_CORPUS)

    const scoreSlab = (
      slab: VectorSlab | null,
      scopedSlots: Int32Array | null,
    ): { slab: VectorSlab; slots: Int32Array | null; scores: Float32Array } | null => {
      if (!slab) return null
      if (useScoped && scopedSlots) {
        return { slab, slots: scopedSlots, scores: slab.scoreSlots(queryUnit, scopedSlots) }
      }
      return { slab, slots: null, scores: slab.scoreAll(queryUnit) }
    }

    const memScored = scoreSlab(memSlab, memScopedSlots)
    const epScored = scoreSlab(epSlab, epScopedSlots)

    let extraMemScores: Float32Array | null = null
    const baseLen = (memScored?.scores.length ?? 0) + (epScored?.scores.length ?? 0)
    if (baseLen < MIN_ADAPTIVE_VECTOR_CORPUS && !memSlab) {
      const fallbackSlab = this.embeddings.vectorIndex.getSlab('memory', modelKey)
      if (fallbackSlab.count > 0) extraMemScores = fallbackSlab.scoreAll(queryUnit)
    }

    const totalSims = baseLen + (extraMemScores?.length ?? 0)
    const calBuf = new Float32Array(totalSims)
    let calOff = 0
    if (memScored && memScored.scores.length > 0) {
      calBuf.set(memScored.scores, calOff)
      calOff += memScored.scores.length
    }
    if (epScored && epScored.scores.length > 0) {
      calBuf.set(epScored.scores, calOff)
      calOff += epScored.scores.length
    }
    if (extraMemScores && extraMemScores.length > 0) {
      calBuf.set(extraMemScores, calOff)
      calOff += extraMemScores.length
    }

    const cal = buildVectorCalibrationFromFloat32(calBuf, calOff)

    const finalize = (
      scored: { slab: VectorSlab; slots: Int32Array | null; scores: Float32Array } | null,
    ): SourceVectorScores | null => {
      if (!scored) return null
      const { slab, slots, scores } = scored
      const calById = new Map<number, number>()
      const candidateIds: number[] = []

      if (slots === null) {
        for (let slot = 0; slot < scores.length; slot++) {
          const score = calibrateVectorScore(scores[slot]!, cal)
          if (score > 0) {
            const id = slab.ids[slot]!
            calById.set(id, score)
            if (score >= MIN_VECTOR_CANDIDATE_SCORE) candidateIds.push(id)
          }
        }
        return {
          getRaw: (id: number) => {
            const slot = slab.idToSlot.get(id)
            return slot !== undefined ? scores[slot]! : null
          },
          calById,
          candidateIds,
        }
      }

      const posById = new Map<number, number>()
      for (let i = 0; i < slots.length; i++) {
        const id = slab.ids[slots[i]!]!
        posById.set(id, i)
        const score = calibrateVectorScore(scores[i]!, cal)
        if (score > 0) {
          calById.set(id, score)
          if (score >= MIN_VECTOR_CANDIDATE_SCORE) candidateIds.push(id)
        }
      }
      return {
        getRaw: (id: number) => {
          const pos = posById.get(id)
          return pos !== undefined ? scores[pos]! : null
        },
        calById,
        candidateIds,
      }
    }

    return { memSlab, memory: finalize(memScored), episode: finalize(epScored) }
  }

  private getOrBuildProjectIdf(projectId: string): ProjectIdfCacheEntry | null {
    const stamp = this.storage.getDataRevisionStamp()
    const cached = this.idfCache.get(projectId)
    if (cached && cached.stamp === stamp) {
      return cached.totalActive >= MIN_PROJECT_DOCS_FOR_IDF ? cached : null
    }

    const rows = this.storage.prepareCached(PROJECT_IDF_TOKENS_SQL).all(projectId) as { search_tokens?: string }[]
    const totalActive = rows.length
    if (totalActive < MIN_PROJECT_DOCS_FOR_IDF) {
      const emptyEntry: ProjectIdfCacheEntry = {
        stamp,
        totalActive,
        dfByTerm: new Map(),
      }
      this.storeIdfCache(projectId, emptyEntry)
      return null
    }

    const dfByTerm = new Map<string, number>()
    const docSeen = new Set<string>()
    for (const row of rows) {
      const tokStr = row.search_tokens
      if (!tokStr) continue
      docSeen.clear()
      let start = 0
      const len = tokStr.length
      for (let i = 0; i <= len; i++) {
        const ch = i < len ? tokStr.charCodeAt(i) : 32
        if (ch <= 32) {
          if (i > start) {
            const tok = tokStr.slice(start, i)
            if (!docSeen.has(tok)) {
              docSeen.add(tok)
              dfByTerm.set(tok, (dfByTerm.get(tok) ?? 0) + 1)
            }
          }
          start = i + 1
        }
      }
    }

    const entry: ProjectIdfCacheEntry = { stamp, totalActive, dfByTerm }
    this.storeIdfCache(projectId, entry)
    return entry
  }

  private storeIdfCache(projectId: string, entry: ProjectIdfCacheEntry): void {
    if (!this.idfCache.has(projectId) && this.idfCache.size >= MAX_PROJECT_IDF_CACHE) {
      const oldestKey = this.idfCache.keys().next().value
      if (oldestKey !== undefined) this.idfCache.delete(oldestKey)
    }
    this.idfCache.set(projectId, entry)
  }

  private buildQueryIdfProfile(terms: readonly string[], searchAll: boolean, projectId: string): QueryIdfProfile | null {
    if (searchAll || projectId === GLOBAL_PROJECT_ID || terms.length === 0) return null
    const idfIndex = this.getOrBuildProjectIdf(projectId)
    if (!idfIndex) return null

    const termIdfs = new Map<string, number>()
    let totalIdfSum = 0
    let minTermPower = 1
    for (const term of terms) {
      const df = idfIndex.dfByTerm.get(term) ?? 0
      const idf = computeTermIdf(df, idfIndex.totalActive)
      termIdfs.set(term, idf)
      totalIdfSum += idf
      minTermPower = Math.min(minTermPower, Math.pow(idf, IDF_SPECIFICITY_POWER))
    }
    return { termIdfs, totalIdfSum, minTermPower }
  }

  private runFtsQueryRaw(
    ftsTable: 'memory_fts' | 'episode_fts' | 'session_highlights_fts',
    ftsExpr: string | null,
    queryTermCount: number,
    projectId: string,
    limit: number,
    scopeByProject: boolean,
  ): Map<number, number> {
    const bm25ById = new Map<number, number>()
    if (!ftsExpr) return bm25ById
    const sql = scopeByProject
      ? `SELECT rowid AS id, bm25(${ftsTable}) AS rank FROM ${ftsTable} WHERE ${ftsTable} MATCH ? AND project_id = ? ORDER BY rank ASC LIMIT ?`
      : `SELECT rowid AS id, bm25(${ftsTable}) AS rank FROM ${ftsTable} WHERE ${ftsTable} MATCH ? ORDER BY rank ASC LIMIT ?`
    const rows = (scopeByProject
      ? this.storage.prepareCached(sql).all(ftsExpr, projectId, limit)
      : this.storage.prepareCached(sql).all(ftsExpr, limit)) as { id: number; rank: number }[]
    for (const row of rows) bm25ById.set(row.id, normalizeBm25(row.rank, queryTermCount))
    return bm25ById
  }

  private runFtsQuery(
    ftsTable: 'memory_fts' | 'episode_fts' | 'session_highlights_fts',
    ctx: SearchContext,
    limit: number,
    scopeByProject: boolean,
  ): Map<number, number> {
    return this.runFtsQueryRaw(ftsTable, ctx.ftsExpr, ctx.queryTermCount, ctx.req.projectId, limit, scopeByProject)
  }

  private scoreCandidate(ctx: SearchContext, input: CandidateScoreInput): {
    score: number
    bm25Score: number
    lexicalScore: number
    vectorScore: number | null
  } | null {
    const bm25Score = input.bm25ById.get(input.id) ?? 0
    const lexicalScore = ctx.hasQuery
      ? (ctx.queryNgramScorer && input.normText !== undefined
          ? ctx.queryNgramScorer(input.normText)
          : queryLexicalOverlap(ctx.req.query, input.text, ctx.queryNgrams))
      : input.defaultEmptyLex
    const vectorScore = input.vectors ? input.vectors.getRaw(input.id) : null
    const calibratedVector = input.vectors?.calById.get(input.id) ?? 0
    if (ctx.hasQuery && bm25Score === 0 && lexicalScore < 0.15 && calibratedVector < 0.15) return null

    let textScore: number
    if (!ctx.hasQuery) {
      textScore = 0.28 * lexicalScore
    } else if (ctx.normalizedQueryTerms.length === 0) {
      textScore = 0.72 * bm25Score + 0.28 * lexicalScore
    } else {
      let paddedTokens = input.paddedTokens ?? null
      let fallbackTokenSet = input.fallbackTokens ?? null
      if (paddedTokens === null && fallbackTokenSet === null) {
        const rawTokens = input.searchTokens || tokenizeForSearch(input.text)
        if (rawTokens.includes('\n') || rawTokens.includes('\t') || rawTokens.includes('\r')) {
          fallbackTokenSet = new Set(rawTokens.split(/\s+/).filter(Boolean))
        } else {
          paddedTokens = rawTokens.length > 0 ? ` ${rawTokens} ` : ''
        }
      }
      const matchedIdfs: number[] = []
      let matchedIdfSum = 0
      for (const term of ctx.normalizedQueryTerms) {
        const matched = fallbackTokenSet
          ? fallbackTokenSet.has(term)
          : (paddedTokens !== null && paddedTokens.includes(` ${term} `))
        if (!matched) continue
        const wIdf = ctx.idfProfile ? (ctx.idfProfile.termIdfs.get(term) ?? 1) : 1
        matchedIdfSum += wIdf
        matchedIdfs.push(wIdf)
      }
      const totalIdf = ctx.idfProfile ? ctx.idfProfile.totalIdfSum : ctx.normalizedQueryTerms.length
      const termRecall = totalIdf > 0 ? matchedIdfSum / totalIdf : 0
      const idfScale = ctx.idfProfile ? computeContinuousIdfScale(matchedIdfs, ctx.idfProfile.minTermPower) : 1
      textScore = (0.72 * Math.max(bm25Score, 0.50 * termRecall) + 0.28 * lexicalScore) * idfScale
    }

    const boost = computeBoost(input.importance, input.recencyTs, ctx.now)
    const base = ctx.hasQuery && !ctx.usedVectorSearch
      ? computeOfflineLexicalScore(textScore, boost)
      : computeNoisyOrScore(textScore, calibratedVector, boost)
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
    const stamp = this.storage.getCacheStamp()
    if (this.projectNamesCache && this.projectNamesCache.stamp === stamp) {
      return this.projectNamesCache.map
    }
    const rows = this.storage.prepareCached(LOAD_PROJECTS_DISPLAY_SQL).all() as { project_id: string; display_name: string }[]
    const map = new Map<string, string>()
    for (const r of rows) if (r.display_name?.trim()) map.set(r.project_id, r.display_name.trim())
    this.projectNamesCache = { stamp, map }
    return map
  }

  private getMemoryCorpus(): MemoryCorpusSnapshot {
    const stamp = this.storage.getDataRevisionStamp()
    const cached = this.memCorpusCache
    if (cached && cached.stamp === stamp) return cached

    const rawRows = this.storage.prepareCached(MEM_CORPUS_LOAD_SQL).all() as unknown as MemoryRowRaw[]
    const byId = new Map<number, CachedMemoryRow>()
    const items: CachedMemoryRow[] = new Array(rawRows.length)
    const tokenStreams: string[] = new Array(rawRows.length)
    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i]!
      const rawTokens = row.search_tokens || tokenizeForSearch(row.content)
      tokenStreams[i] = rawTokens
      const hasNonSpaceWs = rawTokens.includes('\n') || rawTokens.includes('\t') || rawTokens.includes('\r')
      const entry: CachedMemoryRow = {
        row,
        normText: normalizeForHash(row.content),
        paddedTokens: !hasNonSpaceWs ? (rawTokens.length > 0 ? ` ${rawTokens} ` : '') : null,
        fallbackTokens: hasNonSpaceWs ? new Set(rawTokens.split(/\s+/).filter(Boolean)) : null,
      }
      items[i] = entry
      byId.set(row.id, entry)
    }

    const orderedByImportance = [...items].sort(
      (a, b) => b.row.importance - a.row.importance || b.row.updated_at - a.row.updated_at,
    )
    const orderedByPinned = [...items].sort(
      (a, b) => (b.row.pinned ?? 0) - (a.row.pinned ?? 0) || b.row.importance - a.row.importance || b.row.updated_at - a.row.updated_at,
    )
    const next: MemoryCorpusSnapshot = {
      stamp,
      byId,
      items,
      orderedByImportance,
      orderedByPinned,
      bm25: buildInMemoryBm25Index(tokenStreams),
    }
    this.memCorpusCache = next
    return next
  }

  private getEpisodeCorpus(): EpisodeCorpusSnapshot {
    const stamp = this.storage.getDataRevisionStamp()
    const cached = this.epCorpusCache
    if (cached && cached.stamp === stamp) return cached

    const rawRows = this.storage.prepareCached(EP_CORPUS_LOAD_SQL).all() as unknown as EpisodeRowRaw[]
    const byId = new Map<number, CachedEpisodeRow>()
    const orderedAll: CachedEpisodeRow[] = new Array(rawRows.length)
    const tokenStreams: string[] = new Array(rawRows.length)
    const byProjMut = new Map<string, CachedEpisodeRow[]>()
    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i]!
      const text = `${row.title}\n${row.summary}`
      const rawTokens = row.search_tokens || tokenizeForSearch(text)
      tokenStreams[i] = rawTokens
      const hasNonSpaceWs = rawTokens.includes('\n') || rawTokens.includes('\t') || rawTokens.includes('\r')
      const entry: CachedEpisodeRow = {
        row,
        text,
        normText: normalizeForHash(text),
        paddedTokens: !hasNonSpaceWs ? (rawTokens.length > 0 ? ` ${rawTokens} ` : '') : null,
        fallbackTokens: hasNonSpaceWs ? new Set(rawTokens.split(/\s+/).filter(Boolean)) : null,
      }
      orderedAll[i] = entry
      byId.set(row.id, entry)
      let projList = byProjMut.get(row.project_id)
      if (!projList) {
        projList = []
        byProjMut.set(row.project_id, projList)
      }
      projList.push(entry)
    }

    const next: EpisodeCorpusSnapshot = {
      stamp,
      byId,
      orderedAll,
      byProject: byProjMut,
      bm25: buildInMemoryBm25Index(tokenStreams),
    }
    this.epCorpusCache = next
    return next
  }

  private loadVisibleBaselineEmbeddings(
    injectedIds: ReadonlySet<number>,
    memSlab: VectorSlab | null,
    activeModelKey: string | null,
    memCorpus: MemoryCorpusSnapshot,
  ): Map<string, Array<{ readonly providerModel: string; readonly vector: Float32Array; readonly isUnit: boolean }>> {
    const byBucket = new Map<string, Array<{ readonly providerModel: string; readonly vector: Float32Array; readonly isUnit: boolean }>>()
    if (injectedIds.size === 0) return byBucket
    const idsList = Array.from(injectedIds)

    const embById = new Map<number, { readonly providerModel: string; readonly vector: Float32Array; readonly isUnit: boolean }>()
    const missingIds: number[] = []
    if (memSlab && activeModelKey) {
      for (const id of idsList) {
        const unit = memSlab.getUnitVector(id)
        if (unit) embById.set(id, { providerModel: activeModelKey, vector: unit, isUnit: true })
        else missingIds.push(id)
      }
    } else {
      missingIds.push(...idsList)
    }

    if (missingIds.length > 0) {
      const loaded = this.embeddings.loadEmbeddingsByIds('memory', missingIds)
      for (const [id, emb] of loaded.entries()) {
        embById.set(id, { providerModel: emb.providerModel, vector: emb.vector, isUnit: false })
      }
    }
    if (embById.size === 0) return byBucket

    const missingMetaIds: number[] = []
    for (const [id, emb] of embById.entries()) {
      const cachedRow = memCorpus.byId.get(id)?.row
      if (cachedRow) {
        const key = `${cachedRow.project_id}\0${cachedRow.category}`
        const list = byBucket.get(key)
        if (list) list.push(emb)
        else byBucket.set(key, [emb])
      } else {
        missingMetaIds.push(id)
      }
    }
    if (missingMetaIds.length > 0) {
      const rows = this.storage.db
        .prepare(`SELECT id, project_id, category FROM memories WHERE id IN (${missingMetaIds.map(() => '?').join(', ')})`)
        .all(...missingMetaIds) as { id: number; project_id: string; category: string }[]
      for (const row of rows) {
        const emb = embById.get(row.id)
        if (!emb) continue
        const key = `${row.project_id}\0${row.category}`
        const list = byBucket.get(key)
        if (list) list.push(emb)
        else byBucket.set(key, [emb])
      }
    }
    return byBucket
  }

  private searchMemories(
    ctx: SearchContext,
    memSlab: VectorSlab | null,
    vectors: SourceVectorScores | null,
    precomputedBm25?: Map<number, number>,
    preloadedCorpus?: MemoryCorpusSnapshot,
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    const allowedProjects = new Set<string>([ctx.req.projectId, GLOBAL_PROJECT_ID])
    const corpus = preloadedCorpus ?? this.getMemoryCorpus()
    const bm25ById = precomputedBm25 ?? new Map<number, number>()

    let candidateEntries: readonly CachedMemoryRow[]
    if (ctx.hasQuery && (bm25ById.size > 0 || (vectors && vectors.candidateIds.length > 0))) {
      const seenIds = new Set<number>()
      const resolved: CachedMemoryRow[] = []
      for (const id of bm25ById.keys()) {
        seenIds.add(id)
        const entry = corpus.byId.get(id)
        if (entry) resolved.push(entry)
      }
      if (vectors) {
        for (const id of vectors.candidateIds) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
          const entry = corpus.byId.get(id)
          if (entry) resolved.push(entry)
        }
      }
      candidateEntries = resolved
    } else {
      candidateEntries = ctx.hasQuery
        ? corpus.orderedByImportance.slice(0, 150)
        : corpus.orderedByPinned.slice(0, 200)
    }

    const visibleByBucket =
      ctx.req.includeVisible !== true && ctx.injectedMemoryIds.size > 0
        ? this.loadVisibleBaselineEmbeddings(ctx.injectedMemoryIds, memSlab, ctx.activeEmbeddingModelKey, corpus)
        : null
    let fallbackEmbMap: Map<number, StoredEmbeddingVector> | null = null
    if (visibleByBucket && visibleByBucket.size > 0 && memSlab === null) {
      const needIds = candidateEntries
        .filter(e => !ctx.injectedMemoryIds.has(e.row.id) && !ctx.excludeKeySet.has(`memory:${e.row.id}`) && visibleByBucket.has(`${e.row.project_id}\0${e.row.category}`))
        .map(e => e.row.id)
      if (needIds.length > 0) fallbackEmbMap = this.embeddings.loadEmbeddingsByIds('memory', needIds)
    }

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0
    for (const entry of candidateEntries) {
      const row = entry.row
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

      const verificationState = (row.verification_state || 'unverified') as VerificationState
      const scored = this.scoreCandidate(ctx, {
        id: row.id,
        text: row.content,
        normText: entry.normText,
        searchTokens: row.search_tokens,
        paddedTokens: entry.paddedTokens,
        fallbackTokens: entry.fallbackTokens,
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
      const finalScore = scored.score * verificationStateWeight(verificationState)

      const bucket = visibleByBucket?.get(`${row.project_id}\0${row.category}`)
      if (bucket && bucket.length > 0) {
        const unitVec = memSlab && ctx.activeEmbeddingModelKey ? memSlab.getUnitVector(row.id) : null
        const candEmb = unitVec && ctx.activeEmbeddingModelKey
          ? { providerModel: ctx.activeEmbeddingModelKey, vector: unitVec, isUnit: true }
          : fallbackEmbMap?.has(row.id)
            ? { ...fallbackEmbMap.get(row.id)!, isUnit: false }
            : null
        if (
          candEmb
          && bucket.some(v => {
            if (v.providerModel !== candEmb.providerModel) return false
            const sim = v.isUnit && candEmb.isUnit
              ? dotUnitVectors(candEmb.vector, v.vector)
              : cosineSimilarity(candEmb.vector, v.vector)
            return sim >= DEDUP_THRESHOLDS.baselineRecallCosine
          })
        ) {
          suppressed += 1
          continue
        }
      }

      const projectName = this.resolveProjectName(ctx, row.project_id)
      hits.push({
        source: 'memory',
        id: row.id,
        ...scored,
        score: finalScore,
        title: `[${row.category}] #${row.id}`,
        content: row.content,
        category: row.category as MemoryCategory,
        scope: row.scope as MemoryScope,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        sourceHarness: (row.source_harness || 'dsh') as HarnessId,
        verificationState,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })
    }
    return { hits, suppressed }
  }

  private searchEpisodes(
    ctx: SearchContext,
    vectors: SourceVectorScores | null,
    precomputedBm25?: Map<number, number>,
    preloadedCorpus?: EpisodeCorpusSnapshot,
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    const fallbackLimit = ctx.searchAllProjects ? 60 : 50
    const corpus = preloadedCorpus ?? this.getEpisodeCorpus()
    const bm25ById = precomputedBm25 ?? new Map<number, number>()

    let candidateEntries: readonly CachedEpisodeRow[]
    if (ctx.hasQuery && (bm25ById.size > 0 || (vectors && vectors.candidateIds.length > 0))) {
      const seenIds = new Set<number>()
      const resolved: CachedEpisodeRow[] = []
      for (const id of bm25ById.keys()) {
        seenIds.add(id)
        const entry = corpus.byId.get(id)
        if (entry && (ctx.searchAllProjects || entry.row.project_id === ctx.req.projectId)) {
          resolved.push(entry)
        }
      }
      if (vectors) {
        for (const id of vectors.candidateIds) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
          const entry = corpus.byId.get(id)
          if (entry && (ctx.searchAllProjects || entry.row.project_id === ctx.req.projectId)) {
            resolved.push(entry)
          }
        }
      }
      candidateEntries = resolved
    } else {
      const list = ctx.searchAllProjects ? corpus.orderedAll : (corpus.byProject.get(ctx.req.projectId) ?? [])
      candidateEntries = list.slice(0, fallbackLimit)
    }

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0
    for (const entry of candidateEntries) {
      const row = entry.row
      if ((ctx.fromMs !== null && row.created_at < ctx.fromMs) || (ctx.toMs !== null && row.created_at > ctx.toMs)) {
        continue
      }
      if (
        ctx.req.includeVisible !== true
        && (ctx.excludeKeySet.has(`episode:${row.id}`) || isHiddenSameSession(ctx.req, row.session_id, row.created_at))
      ) {
        suppressed += 1
        continue
      }
      const status = (row.status || 'active') as EpisodeStatus
      const scored = this.scoreCandidate(ctx, {
        id: row.id,
        text: entry.text,
        normText: entry.normText,
        searchTokens: row.search_tokens,
        paddedTokens: entry.paddedTokens,
        fallbackTokens: entry.fallbackTokens,
        defaultEmptyLex: 0.45,
        bm25ById,
        vectors,
        importance: row.importance,
        recencyTs: row.created_at,
        scoreMultiplier: episodeStatusWeight(status),
        sessionId: row.session_id,
        createdAt: row.created_at,
      })
      if (!scored) continue

      const projectName = this.resolveProjectName(ctx, row.project_id)
      hits.push({
        source: 'episode',
        id: row.id,
        ...scored,
        title: row.title,
        content: row.summary,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        sessionId: row.session_id,
        sourceHarness: (row.source_harness || 'dsh') as HarnessId,
        episodeStatus: status,
        createdAt: row.created_at,
        updatedAt: row.created_at,
      })
    }
    return { hits, suppressed }
  }

  private searchTableSource<Row>(
    ctx: SearchContext,
    vectors: SourceVectorScores | null,
    spec: {
      readonly source: 'episode' | 'session'
      readonly ftsTable: 'episode_fts' | 'session_highlights_fts'
      readonly table: 'session_episodes' | 'session_highlights'
      readonly cols: string
      readonly orderBy: string
      readonly ftsLimit: number
      readonly fallbackLimit: number
      readonly extraWhere?: string
      readonly requireFts?: boolean
      readonly precomputedBm25?: Map<number, number>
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
    const bm25ById = spec.precomputedBm25 ?? this.runFtsQuery(spec.ftsTable, ctx, spec.ftsLimit, !ctx.searchAllProjects)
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
  verification_state: string; pinned?: number; created_at: number; updated_at: number
}
interface EpisodeRowRaw {
  id: number; session_id: string; project_id: string; source_harness: string; status: string
  title: string; summary: string; search_tokens?: string; importance: number; created_at: number
}
interface HighlightRowRaw {
  id: number; session_id: string; project_id: string; source_harness: string
  seq: number; role: string; content: string; created_at: number
}
