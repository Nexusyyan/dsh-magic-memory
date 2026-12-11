/**
 * Unified hybrid search across project memories, workspace shared memories,
 * global user profile, extracted session episodes (with status weighting),
 * notes, and opt-in session highlights (`sources: ['session']`).
 *
 * Offline default: CJK-aware SQLite FTS5 BM25 + character n-gram overlap + recency/importance.
 * Optional enhancement: OpenAI-compatible vector cosine similarity fused with FTS5.
 */

import type { ResolvedConfig } from '../config.js'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  type EpisodeStatus,
  type HarnessId,
  type MemoryCategory,
  type MemoryScope,
  type ProjectMemoryCategory,
  type SearchSource,
  type UnifiedSearchHit,
  type UnifiedSearchRequest,
  type UnifiedSearchResponse,
  type VerificationState,
} from '../shared/types.js'
import type { MemoryDatabase } from '../storage/database.js'
import { cosineSimilarity, type EmbeddingService } from './embedding.js'
import { extractFtsQueryTerms, queryLexicalOverlap } from './tokenizer.js'

export const DEFAULT_SEARCH_SOURCES: readonly SearchSource[] = ['memory', 'episode', 'note']
const MIN_ADAPTIVE_VECTOR_CORPUS = 8
const STATIC_VECTOR_FLOOR = 0.22

interface VectorCalibration {
  readonly floor: number
  readonly span: number
  readonly adaptive: boolean
}

const EPISODE_STATUS_WEIGHT: Readonly<Record<EpisodeStatus, number>> = {
  active: 1.0,
  cooling: 0.84,
  resolved: 0.72,
  historic: 0.66,
}

export function episodeStatusWeight(status: string | undefined): number {
  if (!status) return 1.0
  return EPISODE_STATUS_WEIGHT[status as EpisodeStatus] ?? 0.8
}

export function parseDateBound(raw: string | undefined, endOfDay: boolean): number | null {
  if (!raw || raw.trim().length === 0) return null
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'
    const ms = Date.parse(trimmed + suffix)
    return Number.isFinite(ms) ? ms : null
  }
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

function normalizeBm25(rawRank: number, queryTermCount = 1): number {
  // SQLite FTS5 bm25() yields negative scores where more negative = stronger match.
  // Scale damping with OR-query width so 1-2 incidental matches in a long prompt do not saturate.
  const magnitude = rawRank < 0 ? -rawRank : 0
  const damping = 3.5 + 0.65 * Math.max(0, queryTermCount - 1)
  return magnitude / (magnitude + damping)
}

function computeVectorCalibration(
  queryVector: Float32Array,
  embeddingMaps: readonly ReadonlyMap<number, Float32Array>[],
): VectorCalibration {
  const sims: number[] = []
  for (const map of embeddingMaps) {
    for (const vec of map.values()) {
      sims.push(cosineSimilarity(queryVector, vec))
    }
  }
  if (sims.length < MIN_ADAPTIVE_VECTOR_CORPUS) {
    return { floor: STATIC_VECTOR_FLOOR, span: 1, adaptive: false }
  }
  sims.sort((a, b) => a - b)
  const p50 = sims[Math.min(sims.length - 1, Math.floor(sims.length * 0.5))]!
  const p75 = sims[Math.min(sims.length - 1, Math.floor(sims.length * 0.75))]!
  const iqr = Math.max(0.03, p75 - p50)
  // Anisotropic models (e.g. Gemini embeddings) often place unrelated pairs around 0.45-0.58;
  // anchoring the floor to corpus p50 + max(0.06, IQR) and scaling span by corpus IQR adapts
  // automatically to both narrow-cone and wide-cone embedding spaces without model hardcoding.
  const floor = Math.max(0.28, p50 + Math.max(0.06, iqr))
  const span = Math.max(0.16, Math.min(0.24, 5 * iqr))
  return { floor, span, adaptive: true }
}

function calibrateVectorScore(rawSim: number, calibration: VectorCalibration): number {
  if (!calibration.adaptive) {
    return rawSim >= calibration.floor ? rawSim : 0
  }
  if (rawSim <= calibration.floor) return 0
  return Math.min(1, (rawSim - calibration.floor) / calibration.span)
}

function computeHybridScore(
  bm25Score: number,
  lexicalScore: number,
  calibratedVectorScore: number | null,
  boost: number,
): number {
  if (calibratedVectorScore !== null) {
    const primary = Math.max(bm25Score, calibratedVectorScore)
    const agreement = Math.min(bm25Score, calibratedVectorScore)
    return 0.50 * primary + 0.28 * agreement + 0.12 * lexicalScore + 0.10 * boost
  }
  return 0.60 * bm25Score + 0.25 * lexicalScore + 0.15 * boost
}

function scoreVectorMap(
  queryVector: Float32Array | null,
  vectorMap: ReadonlyMap<number, Float32Array> | null,
  calibration: VectorCalibration | null,
): { rawById: Map<number, number>; calById: Map<number, number> } {
  const rawById = new Map<number, number>()
  const calById = new Map<number, number>()
  if (!queryVector || !vectorMap || !calibration) {
    return { rawById, calById }
  }
  for (const [id, vec] of vectorMap.entries()) {
    const sim = cosineSimilarity(queryVector, vec)
    rawById.set(id, sim)
    const cal = calibrateVectorScore(sim, calibration)
    if (cal >= 0.12) {
      calById.set(id, cal)
    }
  }
  return { rawById, calById }
}

function computeBoost(importance: number, updatedAt: number, now: number): number {
  const impNorm = Math.max(0, Math.min(1, importance / 100))
  const ageDays = Math.max(0, (now - updatedAt) / 86_400_000)
  const recency = 1 / (1 + ageDays / 45)
  return 0.65 * impNorm + 0.35 * recency
}

interface WorkspaceShareInfo {
  readonly projectId: string
  readonly displayName: string
  readonly categories: ReadonlySet<ProjectMemoryCategory>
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
    const searchAllProjects = req.allProjects === true || req.projectId === ALL_PROJECTS_SCOPE
    const projectNames = searchAllProjects ? this.loadProjectDisplayNames() : null
    const sources = new Set<SearchSource>(
      req.sources && req.sources.length > 0 ? req.sources : DEFAULT_SEARCH_SOURCES,
    )
    const categoryFilter = req.categories && req.categories.length > 0 ? new Set<MemoryCategory>(req.categories) : null
    const fromMs = parseDateBound(req.from, false)
    const toMs = parseDateBound(req.to, true)
    const limit = Math.max(1, Math.min(50, req.limit ?? 10))
    const queryTerms = extractFtsQueryTerms(req.query)
    const queryTermCount = Math.max(1, queryTerms.length)
    const ftsExpr = queryTerms.length > 0
      ? queryTerms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
      : null

    // Optional query vector for hybrid semantic recall
    let queryVector: Float32Array | null = null
    if (req.query.trim().length > 0 && this.embeddings.isConfigured(config.embedding)) {
      const vecs = await this.embeddings.embedTexts([req.query], config.embedding, signal, 'query')
      queryVector = vecs?.[0] ?? null
    }
    const usedVectorSearch = queryVector !== null

    let memVecMap: Map<number, Float32Array> | null = null
    let epVecMap: Map<number, Float32Array> | null = null
    let noteVecMap: Map<number, Float32Array> | null = null
    let vectorCalibration: VectorCalibration | null = null

    if (queryVector) {
      memVecMap = sources.has('memory') ? this.embeddings.loadEmbeddingsForKind('memory', config.embedding) : null
      epVecMap = sources.has('episode') ? this.embeddings.loadEmbeddingsForKind('episode', config.embedding) : null
      noteVecMap = sources.has('note') ? this.embeddings.loadEmbeddingsForKind('note', config.embedding) : null

      const calibrationMaps: ReadonlyMap<number, Float32Array>[] = []
      if (memVecMap) calibrationMaps.push(memVecMap)
      if (epVecMap) calibrationMaps.push(epVecMap)
      if (noteVecMap) calibrationMaps.push(noteVecMap)
      const loadedCount = calibrationMaps.reduce((acc, m) => acc + m.size, 0)
      if (loadedCount < MIN_ADAPTIVE_VECTOR_CORPUS && !memVecMap) {
        const refMemMap = this.embeddings.loadEmbeddingsForKind('memory', config.embedding)
        if (refMemMap.size > 0) calibrationMaps.push(refMemMap)
      }
      vectorCalibration = computeVectorCalibration(queryVector, calibrationMaps)
    }

    const candidates: UnifiedSearchHit[] = []
    let suppressedCount = 0
    const excludeKeySet = new Set<string>(req.excludeKeys ?? [])

    if (sources.has('memory')) {
      const memRes = this.searchMemories(
        req,
        searchAllProjects,
        projectNames,
        ftsExpr,
        queryTermCount,
        queryVector,
        memVecMap,
        vectorCalibration,
        categoryFilter,
        fromMs,
        toMs,
        injectedMemoryIds,
        excludeKeySet,
        now,
      )
      candidates.push(...memRes.hits)
      suppressedCount += memRes.suppressed
    }

    if (sources.has('episode')) {
      const epRes = this.searchEpisodes(
        req,
        searchAllProjects,
        projectNames,
        ftsExpr,
        queryTermCount,
        queryVector,
        epVecMap,
        vectorCalibration,
        fromMs,
        toMs,
        excludeKeySet,
        now,
      )
      candidates.push(...epRes.hits)
      suppressedCount += epRes.suppressed
    }

    if (sources.has('note')) {
      const noteRes = this.searchNotes(
        req,
        searchAllProjects,
        projectNames,
        ftsExpr,
        queryTermCount,
        queryVector,
        noteVecMap,
        vectorCalibration,
        fromMs,
        toMs,
        excludeKeySet,
        now,
      )
      candidates.push(...noteRes.hits)
      suppressedCount += noteRes.suppressed
    }

    if (sources.has('session')) {
      candidates.push(
        ...this.searchSessionHighlights(
          req,
          searchAllProjects,
          projectNames,
          ftsExpr,
          queryTermCount,
          fromMs,
          toMs,
          now,
        ),
      )
    }

    candidates.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || b.id - a.id)
    const topHits = candidates.slice(0, limit)

    if (req.recordRetrieval === true && !this.storage.readOnly) {
      const hitMemoryIds = topHits.filter(h => h.source === 'memory').map(h => h.id)
      if (hitMemoryIds.length > 0) {
        this.storage.transaction(() => {
          const stmt = this.storage.db.prepare(
            'UPDATE memories SET retrieval_count = retrieval_count + 1 WHERE id = ?',
          )
          for (const id of hitMemoryIds) {
            stmt.run(id)
          }
        })
      }
    }

    return {
      hits: topHits,
      suppressedCount,
      usedVectorSearch,
      totalCandidates: candidates.length,
    }
  }

  private loadProjectDisplayNames(): Map<string, string> {
    const rows = this.storage.db
      .prepare('SELECT project_id, display_name FROM projects')
      .all() as { project_id: string; display_name: string }[]
    const map = new Map<string, string>()
    for (const row of rows) {
      if (row.display_name && row.display_name.trim().length > 0) {
        map.set(row.project_id, row.display_name.trim())
      }
    }
    return map
  }

  private getWorkspaceSiblings(projectId: string): Map<string, WorkspaceShareInfo> {
    const map = new Map<string, WorkspaceShareInfo>()
    const rows = this.storage.db
      .prepare(
        `SELECT wm2.project_id, p.display_name, w.share_categories_json
         FROM workspace_members wm1
         JOIN workspaces w ON w.id = wm1.workspace_id
         JOIN workspace_members wm2 ON wm2.workspace_id = w.id
         JOIN projects p ON p.project_id = wm2.project_id
         WHERE wm1.project_id = ? AND wm2.project_id != ?`,
      )
      .all(projectId, projectId) as {
      project_id: string
      display_name: string
      share_categories_json: string
    }[]

    for (const row of rows) {
      let cats: ProjectMemoryCategory[] = ['CONSTRAINTS']
      try {
        const parsed = JSON.parse(row.share_categories_json) as unknown
        if (Array.isArray(parsed)) {
          cats = parsed.filter((x): x is ProjectMemoryCategory => typeof x === 'string')
        }
      } catch {
        // Use default share categories
      }
      map.set(row.project_id, {
        projectId: row.project_id,
        displayName: row.display_name,
        categories: new Set(cats),
      })
    }
    return map
  }

  private searchMemories(
    req: UnifiedSearchRequest,
    searchAllProjects: boolean,
    projectNames: ReadonlyMap<string, string> | null,
    ftsExpr: string | null,
    queryTermCount: number,
    queryVector: Float32Array | null,
    vectorMap: ReadonlyMap<number, Float32Array> | null,
    calibration: VectorCalibration | null,
    categoryFilter: ReadonlySet<MemoryCategory> | null,
    fromMs: number | null,
    toMs: number | null,
    injectedMemoryIds: ReadonlySet<number>,
    excludeKeySet: ReadonlySet<string>,
    now: number,
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    const siblings = searchAllProjects
      ? new Map<string, WorkspaceShareInfo>()
      : this.getWorkspaceSiblings(req.projectId)
    const allowedProjects = new Set<string>([req.projectId, GLOBAL_PROJECT_ID, ...siblings.keys()])
    const bm25ById = new Map<number, number>()

    if (ftsExpr !== null) {
      const ftsRows = this.storage.db
        .prepare(
          `SELECT f.rowid AS id, bm25(memory_fts) AS rank
           FROM memory_fts f
           WHERE memory_fts MATCH ?
           ORDER BY rank ASC
           LIMIT 120`,
        )
        .all(ftsExpr) as { id: number; rank: number }[]
      for (const row of ftsRows) {
        bm25ById.set(row.id, normalizeBm25(row.rank, queryTermCount))
      }
    }

    const { rawById: rawVecById, calById: calVecById } = scoreVectorMap(queryVector, vectorMap, calibration)

    const candidateIds = new Set<number>([...bm25ById.keys(), ...calVecById.keys()])
    let rows: MemoryRowRaw[]

    if (req.query.trim().length === 0) {
      rows = this.storage.db
        .prepare(
          `SELECT id, project_id, category, content, importance, scope, source_session_id, source_harness, verification_state, shareable, expires_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY pinned DESC, importance DESC, updated_at DESC
           LIMIT 200`,
        )
        .all(now) as unknown as MemoryRowRaw[]
    } else if (candidateIds.size === 0) {
      rows = this.storage.db
        .prepare(
          `SELECT id, project_id, category, content, importance, scope, source_session_id, source_harness, verification_state, shareable, expires_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY importance DESC, updated_at DESC
           LIMIT 150`,
        )
        .all(now) as unknown as MemoryRowRaw[]
    } else {
      const ids = Array.from(candidateIds)
      const placeholders = ids.map(() => '?').join(', ')
      rows = this.storage.db
        .prepare(
          `SELECT id, project_id, category, content, importance, scope, source_session_id, source_harness, verification_state, shareable, expires_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND id IN (${placeholders})`,
        )
        .all(now, ...ids) as unknown as MemoryRowRaw[]
    }

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0

    for (const row of rows) {
      let sibling: WorkspaceShareInfo | undefined
      if (!searchAllProjects) {
        if (!allowedProjects.has(row.project_id)) continue
        sibling = siblings.get(row.project_id)
        if (sibling) {
          if (row.shareable !== 1) continue
          if (!sibling.categories.has(row.category as ProjectMemoryCategory)) continue
        }
      }
      if (categoryFilter && !categoryFilter.has(row.category as MemoryCategory)) continue
      if (fromMs !== null && row.updated_at < fromMs) continue
      if (toMs !== null && row.updated_at > toMs) continue

      if (req.includeVisible !== true) {
        if (injectedMemoryIds.has(row.id) || excludeKeySet.has(`memory:${row.id}`)) {
          suppressed += 1
          continue
        }
        if (
          req.sessionId
          && row.source_session_id === req.sessionId
          && (req.sessionVisibleSinceMs === undefined || row.created_at >= req.sessionVisibleSinceMs)
        ) {
          suppressed += 1
          continue
        }
      }

      const bm25Score = bm25ById.get(row.id) ?? 0
      const lexicalScore = req.query.trim().length > 0 ? queryLexicalOverlap(req.query, row.content) : 0.5
      const vectorScore = rawVecById.has(row.id) ? rawVecById.get(row.id)! : null
      const calibratedVectorScore = vectorScore !== null && calibration
        ? calibrateVectorScore(vectorScore, calibration)
        : null
      const boost = computeBoost(row.importance, row.updated_at, now)

      if (req.query.trim().length > 0 && bm25Score === 0 && lexicalScore < 0.15 && (calibratedVectorScore ?? 0) < 0.15) {
        continue
      }

      const combined = computeHybridScore(bm25Score, lexicalScore, calibratedVectorScore, boost)

      const projectBonus = row.project_id === req.projectId ? 0.03 : 0
      const projectName =
        searchAllProjects && row.project_id !== GLOBAL_PROJECT_ID
          ? projectNames?.get(row.project_id)
          : undefined

      hits.push({
        source: 'memory',
        id: row.id,
        score: Math.min(1, combined + projectBonus),
        bm25Score,
        lexicalScore,
        vectorScore,
        title: `[${row.category}] #${row.id}`,
        content: row.content,
        category: row.category as MemoryCategory,
        scope: row.scope as MemoryScope,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        workspaceLabel: sibling?.displayName,
        sourceHarness: (row.source_harness || 'dsh') as HarnessId,
        verificationState: row.verification_state as VerificationState,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })
    }

    return { hits, suppressed }
  }

  private searchEpisodes(
    req: UnifiedSearchRequest,
    searchAllProjects: boolean,
    projectNames: ReadonlyMap<string, string> | null,
    ftsExpr: string | null,
    queryTermCount: number,
    queryVector: Float32Array | null,
    vecMap: ReadonlyMap<number, Float32Array> | null,
    calibration: VectorCalibration | null,
    fromMs: number | null,
    toMs: number | null,
    excludeKeySet: ReadonlySet<string>,
    now: number,
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    const bm25ById = new Map<number, number>()
    if (ftsExpr !== null) {
      const ftsRows = (
        searchAllProjects
          ? this.storage.db
              .prepare(
                `SELECT rowid AS id, bm25(episode_fts) AS rank
                 FROM episode_fts
                 WHERE episode_fts MATCH ?
                 ORDER BY rank ASC
                 LIMIT 80`,
              )
              .all(ftsExpr)
          : this.storage.db
              .prepare(
                `SELECT rowid AS id, bm25(episode_fts) AS rank
                 FROM episode_fts
                 WHERE episode_fts MATCH ? AND project_id = ?
                 ORDER BY rank ASC
                 LIMIT 60`,
              )
              .all(ftsExpr, req.projectId)
      ) as { id: number; rank: number }[]
      for (const row of ftsRows) bm25ById.set(row.id, normalizeBm25(row.rank, queryTermCount))
    }

    const { rawById: rawVecById, calById: calVecById } = scoreVectorMap(queryVector, vecMap, calibration)

    const candidateIds = new Set<number>([...bm25ById.keys(), ...calVecById.keys()])
    let rows: EpisodeRowRaw[]
    if (req.query.trim().length === 0 || candidateIds.size === 0) {
      rows = (
        searchAllProjects
          ? this.storage.db
              .prepare(
                `SELECT id, session_id, project_id, source_harness, status, title, summary, importance, created_at
                 FROM session_episodes
                 ORDER BY created_at DESC
                 LIMIT 60`,
              )
              .all()
          : this.storage.db
              .prepare(
                `SELECT id, session_id, project_id, source_harness, status, title, summary, importance, created_at
                 FROM session_episodes
                 WHERE project_id = ?
                 ORDER BY created_at DESC
                 LIMIT 50`,
              )
              .all(req.projectId)
      ) as unknown as EpisodeRowRaw[]
    } else {
      const ids = Array.from(candidateIds)
      const ph = ids.map(() => '?').join(', ')
      rows = (
        searchAllProjects
          ? this.storage.db
              .prepare(
                `SELECT id, session_id, project_id, source_harness, status, title, summary, importance, created_at
                 FROM session_episodes
                 WHERE id IN (${ph})`,
              )
              .all(...ids)
          : this.storage.db
              .prepare(
                `SELECT id, session_id, project_id, source_harness, status, title, summary, importance, created_at
                 FROM session_episodes
                 WHERE project_id = ? AND id IN (${ph})`,
              )
              .all(req.projectId, ...ids)
      ) as unknown as EpisodeRowRaw[]
    }

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0
    for (const row of rows) {
      if (fromMs !== null && row.created_at < fromMs) continue
      if (toMs !== null && row.created_at > toMs) continue
      if (req.includeVisible !== true) {
        if (excludeKeySet.has(`episode:${row.id}`)) {
          suppressed += 1
          continue
        }
        if (
          req.sessionId
          && row.session_id === req.sessionId
          && (req.sessionVisibleSinceMs === undefined || row.created_at >= req.sessionVisibleSinceMs)
        ) {
          suppressed += 1
          continue
        }
      }
      const fullText = `${row.title}\n${row.summary}`
      const bm25Score = bm25ById.get(row.id) ?? 0
      const lexicalScore = req.query.trim().length > 0 ? queryLexicalOverlap(req.query, fullText) : 0.45
      const vectorScore = rawVecById.has(row.id) ? rawVecById.get(row.id)! : null
      const calibratedVectorScore = vectorScore !== null && calibration
        ? calibrateVectorScore(vectorScore, calibration)
        : null
      if (req.query.trim().length > 0 && bm25Score === 0 && lexicalScore < 0.15 && (calibratedVectorScore ?? 0) < 0.15) {
        continue
      }
      const boost = computeBoost(row.importance, row.created_at, now)
      const baseScore = computeHybridScore(bm25Score, lexicalScore, calibratedVectorScore, boost)
      const status = (row.status || 'active') as EpisodeStatus
      const weightedScore = baseScore * episodeStatusWeight(status)
      const projectName =
        searchAllProjects && row.project_id !== GLOBAL_PROJECT_ID
          ? projectNames?.get(row.project_id)
          : undefined

      hits.push({
        source: 'episode',
        id: row.id,
        score: Math.min(1, weightedScore),
        bm25Score,
        lexicalScore,
        vectorScore,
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

  private searchNotes(
    req: UnifiedSearchRequest,
    searchAllProjects: boolean,
    projectNames: ReadonlyMap<string, string> | null,
    ftsExpr: string | null,
    queryTermCount: number,
    queryVector: Float32Array | null,
    vecMap: ReadonlyMap<number, Float32Array> | null,
    calibration: VectorCalibration | null,
    fromMs: number | null,
    toMs: number | null,
    excludeKeySet: ReadonlySet<string>,
    now: number,
  ): { hits: UnifiedSearchHit[]; suppressed: number } {
    const bm25ById = new Map<number, number>()
    if (ftsExpr !== null) {
      const ftsRows = (
        searchAllProjects
          ? this.storage.db
              .prepare(
                `SELECT rowid AS id, bm25(note_fts) AS rank
                 FROM note_fts
                 WHERE note_fts MATCH ?
                 ORDER BY rank ASC
                 LIMIT 50`,
              )
              .all(ftsExpr)
          : this.storage.db
              .prepare(
                `SELECT rowid AS id, bm25(note_fts) AS rank
                 FROM note_fts
                 WHERE note_fts MATCH ? AND project_id = ?
                 ORDER BY rank ASC
                 LIMIT 40`,
              )
              .all(ftsExpr, req.projectId)
      ) as { id: number; rank: number }[]
      for (const row of ftsRows) bm25ById.set(row.id, normalizeBm25(row.rank, queryTermCount))
    }

    const { rawById: rawVecById } = scoreVectorMap(queryVector, vecMap, calibration)

    const rows = (
      searchAllProjects
        ? this.storage.db
            .prepare(
              `SELECT id, project_id, session_id, title, content, created_at, updated_at
               FROM notes
               WHERE status != 'dismissed'
               ORDER BY updated_at DESC
               LIMIT 80`,
            )
            .all()
        : this.storage.db
            .prepare(
              `SELECT id, project_id, session_id, title, content, created_at, updated_at
               FROM notes
               WHERE project_id = ? AND status != 'dismissed'
               ORDER BY updated_at DESC
               LIMIT 60`,
            )
            .all(req.projectId)
    ) as unknown as NoteRowRaw[]

    const hits: UnifiedSearchHit[] = []
    let suppressed = 0
    for (const row of rows) {
      if (fromMs !== null && row.updated_at < fromMs) continue
      if (toMs !== null && row.updated_at > toMs) continue
      if (req.includeVisible !== true && excludeKeySet.has(`note:${row.id}`)) {
        suppressed += 1
        continue
      }
      const fullText = `${row.title}\n${row.content}`
      const bm25Score = bm25ById.get(row.id) ?? 0
      const lexicalScore = req.query.trim().length > 0 ? queryLexicalOverlap(req.query, fullText) : 0.45
      const vectorScore = rawVecById.has(row.id) ? rawVecById.get(row.id)! : null
      const calibratedVectorScore = vectorScore !== null && calibration
        ? calibrateVectorScore(vectorScore, calibration)
        : null
      if (req.query.trim().length > 0 && bm25Score === 0 && lexicalScore < 0.15 && (calibratedVectorScore ?? 0) < 0.15) {
        continue
      }
      const boost = computeBoost(60, row.updated_at, now)
      const score = computeHybridScore(bm25Score, lexicalScore, calibratedVectorScore, boost)
      const projectName =
        searchAllProjects && row.project_id !== GLOBAL_PROJECT_ID
          ? projectNames?.get(row.project_id)
          : undefined

      hits.push({
        source: 'note',
        id: row.id,
        score: Math.min(1, score),
        bm25Score,
        lexicalScore,
        vectorScore,
        title: row.title,
        content: row.content,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        sessionId: row.session_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })
    }
    return { hits, suppressed }
  }

  private searchSessionHighlights(
    req: UnifiedSearchRequest,
    searchAllProjects: boolean,
    projectNames: ReadonlyMap<string, string> | null,
    ftsExpr: string | null,
    queryTermCount: number,
    fromMs: number | null,
    toMs: number | null,
    now: number,
  ): UnifiedSearchHit[] {
    if (ftsExpr === null) return []
    const ftsRows = (
      searchAllProjects
        ? this.storage.db
            .prepare(
              `SELECT rowid AS id, bm25(session_highlights_fts) AS rank
               FROM session_highlights_fts
               WHERE session_highlights_fts MATCH ?
               ORDER BY rank ASC
               LIMIT 50`,
            )
            .all(ftsExpr)
        : this.storage.db
            .prepare(
              `SELECT rowid AS id, bm25(session_highlights_fts) AS rank
               FROM session_highlights_fts
               WHERE session_highlights_fts MATCH ? AND project_id = ?
               ORDER BY rank ASC
               LIMIT 40`,
            )
            .all(ftsExpr, req.projectId)
    ) as { id: number; rank: number }[]
    if (ftsRows.length === 0) return []

    const bm25ById = new Map(ftsRows.map(r => [r.id, normalizeBm25(r.rank, queryTermCount)]))
    const ids = ftsRows.map(r => r.id)
    const ph = ids.map(() => '?').join(', ')
    const rows = (
      searchAllProjects
        ? this.storage.db
            .prepare(
              `SELECT id, session_id, project_id, source_harness, seq, role, content, created_at
               FROM session_highlights
               WHERE id IN (${ph})`,
            )
            .all(...ids)
        : this.storage.db
            .prepare(
              `SELECT id, session_id, project_id, source_harness, seq, role, content, created_at
               FROM session_highlights
               WHERE project_id = ? AND id IN (${ph})`,
            )
            .all(req.projectId, ...ids)
    ) as unknown as HighlightRowRaw[]

    const hits: UnifiedSearchHit[] = []
    for (const row of rows) {
      if (req.includeVisible !== true && req.sessionId && row.session_id === req.sessionId) continue
      if (fromMs !== null && row.created_at < fromMs) continue
      if (toMs !== null && row.created_at > toMs) continue
      const bm25Score = bm25ById.get(row.id) ?? 0
      const lexicalScore = queryLexicalOverlap(req.query, row.content)
      if (bm25Score < 0.15 && lexicalScore < 0.15) continue
      const boost = computeBoost(45, row.created_at, now)
      const score = 0.62 * bm25Score + 0.25 * lexicalScore + 0.13 * boost
      const projectName =
        searchAllProjects && row.project_id !== GLOBAL_PROJECT_ID
          ? projectNames?.get(row.project_id)
          : undefined

      hits.push({
        source: 'session',
        id: row.id,
        score: Math.min(1, score),
        bm25Score,
        lexicalScore,
        vectorScore: null,
        title: `Session ${row.session_id.slice(0, 8)} #${row.seq} (${row.role})`,
        content: row.content,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        sessionId: row.session_id,
        sourceHarness: (row.source_harness || 'dsh') as HarnessId,
        createdAt: row.created_at,
        updatedAt: row.created_at,
      })
    }
    return hits
  }
}

interface MemoryRowRaw {
  id: number
  project_id: string
  category: string
  content: string
  importance: number
  scope: string
  source_session_id: string | null
  source_harness: string
  verification_state: string
  shareable: number
  expires_at: number | null
  created_at: number
  updated_at: number
}

interface EpisodeRowRaw {
  id: number
  session_id: string
  project_id: string
  source_harness: string
  status: string
  title: string
  summary: string
  importance: number
  created_at: number
}

interface NoteRowRaw {
  id: number
  project_id: string
  session_id: string | null
  title: string
  content: string
  created_at: number
  updated_at: number
}

interface HighlightRowRaw {
  id: number
  session_id: string
  project_id: string
  source_harness: string
  seq: number
  role: string
  content: string
  created_at: number
}
