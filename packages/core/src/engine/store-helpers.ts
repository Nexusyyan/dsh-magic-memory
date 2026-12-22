/**
 * Row mappers and atomic `mergeProject` helper for `MemoryStore` (`@magic-memory/core`).
 */

import type { DatabaseSync } from 'node:sqlite'
import { DEDUP_THRESHOLDS, type ResolvedConfig } from '../config.js'
import { cosineSimilarity, type EmbeddingService } from '../search/embedding.js'
import { computeContentHash, computeNearDuplicateSimilarity } from '../search/tokenizer.js'
import {
  CATEGORY_PRIORITY,
  GLOBAL_PROJECT_ID,
  type EpisodeStatus,
  type HarnessId,
  type MappingOrigin,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryRevisionOp,
  type MemoryRevisionRecord,
  type MemoryScope,
  type MemorySourceKind,
  type MemoryStatus,
  type MemoryTombstoneRecord,
  type MergeProjectResult,
  type MutationActor,
  type ProjectRecord,
  type SessionEpisodeRecord,
  type SessionTelemetryState,
  type VerificationState,
} from '../shared/types.js'

export type SqlRow = Record<string, unknown>

export interface RecordEpisodeInput {
  readonly sessionId: string
  readonly projectId: string
  readonly sourceHarness?: HarnessId
  readonly status?: EpisodeStatus
  readonly startSeq: number
  readonly endSeq: number
  readonly episodeType?: string
  readonly importance?: number
  readonly title: string
  readonly summary: string
  readonly keyDecisions?: readonly string[]
  readonly createdAt?: number
}

export interface UpdateMemoryMetadataPatch {
  readonly backingFiles?: readonly string[]
  readonly mappingOrigin?: MappingOrigin
  readonly verificationState?: VerificationState
  readonly lastVerifiedAt?: number | null
  readonly importance?: number
  readonly conflictWithId?: number | null
  readonly conflictReason?: string | null
}

export interface MemorySnapshotFields {
  readonly content: string
  readonly category: MemoryCategory
  readonly importance: number
  readonly pinned: boolean
  readonly status: MemoryStatus
}

export interface RecordMemoryRevisionInput {
  readonly memoryId: number
  readonly projectId: string
  readonly op: MemoryRevisionOp
  readonly prev?: MemorySnapshotFields | null
  readonly next?: MemorySnapshotFields | null
  readonly actor?: MutationActor
  readonly defaultActorKind?: MemorySourceKind
  readonly defaultActorHarness?: HarnessId
  readonly defaultSessionId?: string | null
  readonly sourceIds?: readonly number[]
  readonly reason?: string | null
  readonly createdAt: number
}

export interface SessionStatePatch {
  readonly sourceHarness?: HarnessId
  readonly baselineInjectedAt?: number
  readonly baselineMaxMemoryId?: number
  readonly injectedMemoryIds?: readonly number[]
  readonly hintedKeys?: readonly string[]
  readonly lastCompactionSeq?: number
  readonly lastExtractedSeq?: number
  readonly lastUserInputHash?: string | null
  readonly lastTranscriptLine?: number
  readonly incTotalSteps?: number
  readonly incDeferSteps?: number
  readonly incReanchorCount?: number
  readonly incAutoSearchHits?: number
}

const SESSION_DIRECT_COLUMNS: ReadonlyArray<readonly [keyof SessionStatePatch, string, ((v: unknown) => string | number | null)?]> = [
  ['sourceHarness', 'source_harness'],
  ['baselineInjectedAt', 'baseline_injected_at'],
  ['baselineMaxMemoryId', 'baseline_max_memory_id'],
  ['injectedMemoryIds', 'injected_memory_ids_json', v => JSON.stringify(v)],
  ['hintedKeys', 'hinted_keys_json', v => JSON.stringify(Array.isArray(v) && v.length > 200 ? v.slice(-200) : v)],
  ['lastCompactionSeq', 'last_compaction_seq'],
  ['lastExtractedSeq', 'last_extracted_seq'],
  ['lastUserInputHash', 'last_user_input_hash'],
  ['lastTranscriptLine', 'last_transcript_line'],
]

const SESSION_INC_COLUMNS: ReadonlyArray<readonly [keyof SessionStatePatch, string]> = [
  ['incTotalSteps', 'total_steps'],
  ['incDeferSteps', 'defer_steps'],
  ['incReanchorCount', 'reanchor_count'],
  ['incAutoSearchHits', 'auto_search_hits'],
]

export function applySessionStatePatchInTx(
  db: DatabaseSync,
  sessionId: string,
  projectId: string,
  isSubagent: boolean,
  patch: SessionStatePatch,
  now: number,
): void {
  const sets: string[] = ['project_id = ?', 'is_subagent = ?']
  const params: (string | number | null)[] = [projectId, isSubagent ? 1 : 0]
  for (const [key, col, encode] of SESSION_DIRECT_COLUMNS) {
    const val = patch[key]
    if (val !== undefined) {
      sets.push(`${col} = ?`)
      params.push(encode ? encode(val) : (val as string | number | null))
    }
  }
  for (const [key, col] of SESSION_INC_COLUMNS) {
    const delta = patch[key]
    if (typeof delta === 'number' && delta !== 0) {
      sets.push(`${col} = ${col} + ?`)
      params.push(delta)
    }
  }
  sets.push('updated_at = ?')
  params.push(now, sessionId)
  db.prepare(`UPDATE session_memory_state SET ${sets.join(', ')} WHERE session_id = ?`).run(...params)
}

export function clampImportance(val: number): number {
  return Math.max(1, Math.min(100, Math.round(val)))
}

export function compareBaselineOrder(a: MemoryRecord, b: MemoryRecord): number {
  return (CATEGORY_PRIORITY[a.category] ?? 99) - (CATEGORY_PRIORITY[b.category] ?? 99)
    || Number(b.pinned) - Number(a.pinned)
    || b.importance - a.importance
    || a.id - b.id
}

function parseJsonArray<T>(raw: unknown, guard: (x: unknown) => x is T): T[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter(guard) : []
  } catch {
    return []
  }
}

const isStr = (x: unknown): x is string => typeof x === 'string'
const isNum = (x: unknown): x is number => typeof x === 'number'
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const optBool = (v: unknown): boolean | null => (v === null || v === undefined ? null : Number(v) === 1)

function cleanOptText(v?: string | null): string | null {
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function snapshotMemoryFields(memory: MemoryRecord): MemorySnapshotFields {
  return {
    content: memory.content,
    category: memory.category,
    importance: memory.importance,
    pinned: memory.pinned,
    status: memory.status,
  }
}

export function recordMemoryRevisionInTx(
  db: DatabaseSync,
  input: RecordMemoryRevisionInput,
): MemoryRevisionRecord {
  const verRow = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM memory_revisions WHERE memory_id = ?')
    .get(input.memoryId) as { max_ver?: number } | undefined
  const version = Number(verRow?.max_ver ?? 0) + 1
  const prev = input.prev ?? null
  const next = input.next ?? null
  const actorKind: MemorySourceKind = input.actor?.actorKind ?? input.defaultActorKind ?? 'agent'
  const actorHarness: HarnessId = input.actor?.actorHarness ?? input.defaultActorHarness ?? 'unknown'
  const actorModel = cleanOptText(input.actor?.actorModel)
  const sessionId = cleanOptText(input.actor?.sessionId ?? input.defaultSessionId)
  const dreamRunId = typeof input.actor?.dreamRunId === 'number' && Number.isFinite(input.actor.dreamRunId)
    ? Math.trunc(input.actor.dreamRunId)
    : null
  const sourceIds = input.sourceIds ? Array.from(input.sourceIds) : []
  const reason = cleanOptText(input.actor?.reason) ?? cleanOptText(input.reason)

  const res = db.prepare(
    `INSERT INTO memory_revisions (
       memory_id, project_id, version, op,
       prev_content, next_content, prev_category, next_category,
       prev_importance, next_importance, prev_pinned, next_pinned,
       prev_status, next_status,
       actor_kind, actor_harness, actor_model, session_id, dream_run_id,
       source_ids_json, reason, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.memoryId,
    input.projectId,
    version,
    input.op,
    prev ? prev.content : null,
    next ? next.content : null,
    prev ? prev.category : null,
    next ? next.category : null,
    prev ? prev.importance : null,
    next ? next.importance : null,
    prev ? (prev.pinned ? 1 : 0) : null,
    next ? (next.pinned ? 1 : 0) : null,
    prev ? prev.status : null,
    next ? next.status : null,
    actorKind,
    actorHarness,
    actorModel,
    sessionId,
    dreamRunId,
    JSON.stringify(sourceIds),
    reason,
    input.createdAt,
  )

  return {
    id: Number(res.lastInsertRowid),
    memoryId: input.memoryId,
    projectId: input.projectId,
    version,
    op: input.op,
    prevContent: prev ? prev.content : null,
    nextContent: next ? next.content : null,
    prevCategory: prev ? prev.category : null,
    nextCategory: next ? next.category : null,
    prevImportance: prev ? prev.importance : null,
    nextImportance: next ? next.importance : null,
    prevPinned: prev ? prev.pinned : null,
    nextPinned: next ? next.pinned : null,
    prevStatus: prev ? prev.status : null,
    nextStatus: next ? next.status : null,
    actorKind,
    actorHarness,
    actorModel,
    sessionId,
    dreamRunId,
    sourceIds,
    reason,
    createdAt: input.createdAt,
  }
}

export function mapProjectRow(r: SqlRow): ProjectRecord {
  return {
    projectId: String(r['project_id'] ?? ''),
    displayName: String(r['display_name'] ?? ''),
    canonicalRoot: String(r['canonical_root'] ?? ''),
    lastActiveAt: Number(r['last_active_at'] ?? 0),
    createdAt: Number(r['created_at'] ?? 0),
  }
}

export function mapMemoryRow(r: SqlRow): MemoryRecord {
  return {
    id: Number(r['id']),
    projectId: String(r['project_id']),
    category: r['category'] as MemoryCategory,
    content: String(r['content']),
    contentHash: String(r['content_hash']),
    importance: Number(r['importance']),
    scope: r['scope'] as MemoryScope,
    status: r['status'] as MemoryStatus,
    sourceKind: r['source_kind'] as MemorySourceKind,
    sourceSessionId: (r['source_session_id'] as string | null) ?? null,
    sourceHarness: String(r['source_harness'] || 'dsh') as HarnessId,
    backingFiles: parseJsonArray(r['backing_files_json'], isStr),
    mappingOrigin: r['mapping_origin'] as MappingOrigin,
    verificationState: r['verification_state'] as VerificationState,
    lastVerifiedAt: optNum(r['last_verified_at']),
    retrievalCount: Number(r['retrieval_count'] ?? 0),
    pinned: Number(r['pinned'] ?? 0) === 1,
    supersededById: optNum(r['superseded_by_id']),
    conflictWithId: optNum(r['conflict_with_id']),
    conflictReason: optStr(r['conflict_reason']),
    createdAt: Number(r['created_at']),
    updatedAt: Number(r['updated_at']),
  }
}

export function mapMemoryRevisionRow(r: SqlRow): MemoryRevisionRecord {
  return {
    id: Number(r['id']),
    memoryId: Number(r['memory_id']),
    projectId: String(r['project_id']),
    version: Number(r['version']),
    op: r['op'] as MemoryRevisionOp,
    prevContent: optStr(r['prev_content']),
    nextContent: optStr(r['next_content']),
    prevCategory: optStr(r['prev_category']) as MemoryCategory | null,
    nextCategory: optStr(r['next_category']) as MemoryCategory | null,
    prevImportance: optNum(r['prev_importance']),
    nextImportance: optNum(r['next_importance']),
    prevPinned: optBool(r['prev_pinned']),
    nextPinned: optBool(r['next_pinned']),
    prevStatus: optStr(r['prev_status']) as MemoryStatus | null,
    nextStatus: optStr(r['next_status']) as MemoryStatus | null,
    actorKind: String(r['actor_kind'] || 'agent') as MemorySourceKind,
    actorHarness: String(r['actor_harness'] || 'unknown') as HarnessId,
    actorModel: optStr(r['actor_model']),
    sessionId: optStr(r['session_id']),
    dreamRunId: optNum(r['dream_run_id']),
    sourceIds: parseJsonArray(r['source_ids_json'], isNum),
    reason: optStr(r['reason']),
    createdAt: Number(r['created_at']),
  }
}

export function mapMemoryTombstoneRow(r: SqlRow): MemoryTombstoneRecord {
  return {
    id: Number(r['id']),
    projectId: String(r['project_id']),
    category: r['category'] as MemoryCategory,
    contentHash: String(r['content_hash']),
    contentPreview: String(r['content_preview'] ?? ''),
    reason: optStr(r['reason']),
    createdAt: Number(r['created_at']),
  }
}

export function mapEpisodeRow(r: SqlRow): SessionEpisodeRecord {
  return {
    id: Number(r['id']),
    sessionId: String(r['session_id']),
    projectId: String(r['project_id']),
    sourceHarness: String(r['source_harness'] || 'dsh') as HarnessId,
    status: String(r['status'] || 'active') as EpisodeStatus,
    startSeq: Number(r['start_seq']),
    endSeq: Number(r['end_seq']),
    episodeType: String(r['episode_type']),
    importance: Number(r['importance']),
    title: String(r['title']),
    summary: String(r['summary']),
    keyDecisions: parseJsonArray(r['key_decisions_json'], isStr),
    createdAt: Number(r['created_at']),
  }
}

export function mapSessionStateRow(r: SqlRow): SessionTelemetryState {
  return {
    sessionId: String(r['session_id']),
    projectId: String(r['project_id']),
    sourceHarness: String(r['source_harness'] || 'dsh') as HarnessId,
    isSubagent: Number(r['is_subagent'] ?? 0) === 1,
    baselineInjectedAt: optNum(r['baseline_injected_at']),
    baselineMaxMemoryId: Number(r['baseline_max_memory_id'] ?? 0),
    injectedMemoryIds: parseJsonArray(r['injected_memory_ids_json'], isNum),
    hintedKeys: parseJsonArray(r['hinted_keys_json'], isStr),
    lastCompactionSeq: Number(r['last_compaction_seq'] ?? -1),
    lastExtractedSeq: Number(r['last_extracted_seq'] ?? -1),
    lastUserInputHash: (r['last_user_input_hash'] as string | null) ?? null,
    lastTranscriptLine: Number(r['last_transcript_line'] ?? 0),
    totalSteps: Number(r['total_steps'] ?? 0),
    deferSteps: Number(r['defer_steps'] ?? 0),
    reanchorCount: Number(r['reanchor_count'] ?? 0),
    autoSearchHits: Number(r['auto_search_hits'] ?? 0),
    updatedAt: Number(r['updated_at'] ?? 0),
  }
}

function moveProjectTableWithFts(
  db: DatabaseSync,
  fromId: string,
  toId: string,
  table: 'session_episodes' | 'session_highlights',
  ftsTable: 'episode_fts' | 'session_highlights_fts',
): number {
  const rows = db.prepare(`SELECT id, search_tokens FROM ${table} WHERE project_id = ?`).all(fromId) as {
    id: number
    search_tokens: string
  }[]
  const moveStmt = db.prepare(`UPDATE ${table} SET project_id = ? WHERE id = ?`)
  const delFts = db.prepare(`DELETE FROM ${ftsTable} WHERE rowid = ?`)
  const insFts = db.prepare(`INSERT INTO ${ftsTable} (rowid, search_tokens, project_id) VALUES (?, ?, ?)`)
  for (const row of rows) {
    moveStmt.run(toId, row.id)
    delFts.run(row.id)
    insFts.run(row.id, row.search_tokens, toId)
  }
  db.prepare(`DELETE FROM ${ftsTable} WHERE project_id = ?`).run(fromId)
  return rows.length
}

/** Merge all project-scoped tables from `fromId` into `toId` inside an active transaction. */
export function mergeProjectInTx(
  db: DatabaseSync,
  fromId: string,
  toId: string,
  fromProj: ProjectRecord,
  toProj: ProjectRecord | null,
  upsertTarget: () => void,
): MergeProjectResult {
  const now = Date.now()
  if (!toProj) upsertTarget()

  const srcMemories = db
    .prepare('SELECT id, category, content_hash, search_tokens, importance, status, retrieval_count, pinned FROM memories WHERE project_id = ?')
    .all(fromId) as {
    id: number; category: string; content_hash: string; search_tokens: string
    importance: number; status: string; retrieval_count: number; pinned: number
  }[]

  const findDup = db.prepare(
    "SELECT id, importance, retrieval_count, pinned FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = 'active' LIMIT 1",
  )
  const mergeDup = db.prepare('UPDATE memories SET importance = ?, pinned = ?, retrieval_count = ?, updated_at = ? WHERE id = ?')
  const deleteMem = db.prepare('DELETE FROM memories WHERE id = ?')
  const moveMem = db.prepare('UPDATE memories SET project_id = ? WHERE id = ?')
  const delMemFts = db.prepare('DELETE FROM memory_fts WHERE rowid = ?')
  const insMemFts = db.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (?, ?, ?, ?)')
  const delEmbed = db.prepare('DELETE FROM memory_embeddings WHERE target_kind = ? AND target_id = ?')
  const delVecJob = db.prepare('DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?')

  let memoriesMoved = 0
  let memoriesDeduplicated = 0
  for (const mem of srcMemories) {
    if (mem.status === 'active') {
      const dup = findDup.get(toId, mem.category, mem.content_hash) as
        | { id: number; importance: number; retrieval_count: number; pinned: number }
        | undefined
      if (dup) {
        mergeDup.run(
          Math.max(Number(dup.importance), Number(mem.importance)),
          Math.max(Number(dup.pinned), Number(mem.pinned)),
          Number(dup.retrieval_count) + Number(mem.retrieval_count),
          now,
          dup.id,
        )
        delMemFts.run(mem.id)
        delEmbed.run('memory', mem.id)
        delVecJob.run('memory', mem.id)
        deleteMem.run(mem.id)
        memoriesDeduplicated += 1
        continue
      }
    }
    moveMem.run(toId, mem.id)
    delMemFts.run(mem.id)
    if (mem.status === 'active') insMemFts.run(mem.id, mem.search_tokens, mem.category, toId)
    memoriesMoved += 1
  }

  const episodesMoved = moveProjectTableWithFts(db, fromId, toId, 'session_episodes', 'episode_fts')
  const highlightsMoved = moveProjectTableWithFts(db, fromId, toId, 'session_highlights', 'session_highlights_fts')
  db.prepare('DELETE FROM memory_fts WHERE project_id = ?').run(fromId)

  const sessionsMoved = Number(db.prepare('UPDATE session_memory_state SET project_id = ? WHERE project_id = ?').run(toId, fromId).changes)
  const turnsMoved = Number(db.prepare('UPDATE turn_queue SET project_id = ? WHERE project_id = ?').run(toId, fromId).changes)
  db.prepare('UPDATE memory_revisions SET project_id = ? WHERE project_id = ?').run(toId, fromId)
  db.prepare(
    `INSERT OR IGNORE INTO memory_tombstones (project_id, category, content_hash, content_preview, reason, created_at)
     SELECT ?, category, content_hash, content_preview, reason, created_at
     FROM memory_tombstones WHERE project_id = ?`,
  ).run(toId, fromId)
  db.prepare('DELETE FROM memory_tombstones WHERE project_id = ?').run(fromId)
  db.prepare('UPDATE dream_runs SET project_id = ? WHERE project_id = ?').run(toId, fromId)
  db.prepare(
    `INSERT OR IGNORE INTO dream_task_schedule
       (project_id, task_name, last_run_at, next_due_at, consecutive_failures, last_status, last_error, updated_at)
     SELECT ?, task_name, last_run_at, next_due_at, consecutive_failures, last_status, last_error, updated_at
     FROM dream_task_schedule WHERE project_id = ?`,
  ).run(toId, fromId)
  db.prepare('DELETE FROM dream_task_schedule WHERE project_id = ?').run(fromId)

  const mergedLastActive = Math.max(now, fromProj.lastActiveAt, toProj?.lastActiveAt ?? 0)
  db.prepare(
    `UPDATE projects
     SET last_active_at = ?,
         canonical_root = CASE WHEN canonical_root = '' THEN ? ELSE canonical_root END,
         display_name = CASE WHEN display_name = '' THEN ? ELSE display_name END
     WHERE project_id = ?`,
  ).run(mergedLastActive, fromProj.canonicalRoot, fromProj.displayName, toId)
  db.prepare('DELETE FROM projects WHERE project_id = ?').run(fromId)

  return {
    fromProjectId: fromId,
    toProjectId: toId,
    merged: true,
    memoriesMoved,
    memoriesDeduplicated,
    episodesMoved,
    highlightsMoved,
    sessionsMoved,
    turnsMoved,
  }
}

export const DREAMER_LEXICAL_DEDUP_THRESHOLD = DEDUP_THRESHOLDS.nearDuplicateLexical
export const DREAMER_SEMANTIC_DEDUP_THRESHOLD = DEDUP_THRESHOLDS.nearDuplicateSemantic

/** Unified exact -> lexical (>= DEDUP_THRESHOLDS.nearDuplicateLexical) -> optional semantic cosine (>= DEDUP_THRESHOLDS.nearDuplicateSemantic) near-duplicate lookup. */
export async function findNearDuplicateRecord(
  db: DatabaseSync,
  embeddings: EmbeddingService,
  getConfig: () => ResolvedConfig,
  params: {
    readonly projectId: string
    readonly category: MemoryCategory
    readonly scope?: MemoryScope
    readonly content: string
    readonly candidateVector?: Float32Array | null
    readonly signal?: AbortSignal
  },
): Promise<{ readonly memory: MemoryRecord; readonly similarity: number; readonly matchKind: 'exact' | 'lexical' | 'semantic' } | null> {
  const content = params.content.trim()
  if (!content) return null
  const isGlobal = params.scope === 'global' || params.category === 'USER_PROFILE' || params.projectId === GLOBAL_PROJECT_ID
  const targetProjectId = isGlobal ? GLOBAL_PROJECT_ID : params.projectId
  const category: MemoryCategory = isGlobal ? 'USER_PROFILE' : params.category
  const contentHash = computeContentHash(content)

  const peers = (db
    .prepare("SELECT * FROM memories WHERE project_id = ? AND category = ? AND status = 'active' ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT 200")
    .all(targetProjectId, category) as SqlRow[]).map(mapMemoryRow)
  if (peers.length === 0) return null

  const exact = peers.find(p => p.contentHash === contentHash)
  if (exact) return { memory: exact, similarity: 1, matchKind: 'exact' }

  let bestLex: { memory: MemoryRecord; similarity: number } | null = null
  for (const peer of peers) {
    const sim = computeNearDuplicateSimilarity(content, peer.content)
    if (sim >= DREAMER_LEXICAL_DEDUP_THRESHOLD && (!bestLex || sim > bestLex.similarity)) {
      bestLex = { memory: peer, similarity: sim }
    }
  }
  if (bestLex) return { memory: bestLex.memory, similarity: Number(bestLex.similarity.toFixed(3)), matchKind: 'lexical' }

  const embCfg = getConfig().embedding
  if (!embeddings.isConfigured(embCfg)) return null
  const stored = embeddings.loadEmbeddingsForKind('memory', embCfg)
  const embeddedPeers = peers.filter(p => stored.has(p.id))
  if (embeddedPeers.length === 0) return null

  const candidateVec =
    params.candidateVector
    ?? (await embeddings.embedItems([{ text: content, title: category }], embCfg, { purpose: 'document', signal: params.signal }))?.[0]
    ?? null
  if (!candidateVec) return null

  let bestSem: { memory: MemoryRecord; similarity: number } | null = null
  for (const peer of embeddedPeers) {
    const sim = cosineSimilarity(candidateVec, stored.get(peer.id)!)
    if (sim >= DREAMER_SEMANTIC_DEDUP_THRESHOLD && (!bestSem || sim > bestSem.similarity)) {
      bestSem = { memory: peer, similarity: sim }
    }
  }
  return bestSem ? { memory: bestSem.memory, similarity: Number(bestSem.similarity.toFixed(3)), matchKind: 'semantic' } : null
}
