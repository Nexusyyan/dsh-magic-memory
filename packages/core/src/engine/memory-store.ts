/**
 * Pure SQLite CRUD store for projects, memories, episodes, session highlights,
 * and session telemetry state (`@magic-memory/core`).
 *
 * Key invariants:
 * - Fail-closed `containsSecretPattern()` guard rejects credentials on write, update, and merge.
 * - Automatic git root-commit reconciliation inside `resolveAndRegisterProject()`.
 * - Atomic FTS5 + `vector_index_jobs` synchronization on every memory/episode mutation.
 * - Single unified `findNearDuplicate()` (exact hash -> lexical -> optional semantic cosine).
 */

import { INTERNAL_CONFIG, type ResolvedConfig } from '../config.js'
import type { EmbeddingService, EmbeddingTargetKind } from '../search/embedding.js'
import {
  computeContentHash,
  containsSecretPattern,
  ngramJaccardSimilarity,
  tokenizeForSearch,
} from '../search/tokenizer.js'
import {
  GLOBAL_PROJECT_ID,
  type EpisodeStatus,
  type HarnessId,
  type MappingOrigin,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryScope,
  type MemorySourceKind,
  type MemoryStatus,
  type MergeMemoriesInput,
  type MergeProjectResult,
  type ProjectRecord,
  type SessionEpisodeRecord,
  type SessionTelemetryState,
  type UpdateMemoryInput,
  type WriteMemoryInput,
  type WriteMemoryResult,
} from '../shared/types.js'
import type { MemoryDatabase } from '../storage/database.js'
import type { ProjectIdentityResolver, ResolvedProjectIdentity } from '../storage/project-identity.js'
import {
  applySessionStatePatchInTx,
  clampImportance,
  compareBaselineOrder,
  DREAMER_LEXICAL_DEDUP_THRESHOLD,
  DREAMER_SEMANTIC_DEDUP_THRESHOLD,
  findNearDuplicateRecord,
  mapEpisodeRow,
  mapMemoryRow,
  mapProjectRow,
  mapSessionStateRow,
  mergeProjectInTx,
  type RecordEpisodeInput,
  type SessionStatePatch,
  type SqlRow,
  type UpdateMemoryMetadataPatch,
} from './store-helpers.js'

export { DREAMER_LEXICAL_DEDUP_THRESHOLD, DREAMER_SEMANTIC_DEDUP_THRESHOLD }
export type { RecordEpisodeInput, SessionStatePatch, UpdateMemoryMetadataPatch } from './store-helpers.js'

export const EPISODE_COOLING_AGE_DAYS = 30
export const EPISODE_HISTORIC_AGE_DAYS = 90

const SECRET_REJECTION_MSG = 'Refused to store memory containing a secret or credential pattern'

const EXPLICIT_WRITE_DEFAULT_IMPORTANCE: Readonly<Record<MemoryCategory, number>> = {
  PROJECT_RULES: 78,
  CONSTRAINTS: 78,
  ARCHITECTURE: 84,
  USER_PROFILE: 80,
  CONFIG_VALUES: 65,
  NAMING: 65,
}

export function resolveDefaultMemoryImportance(category: MemoryCategory, sourceKind: MemorySourceKind): number {
  return sourceKind === 'agent' || sourceKind === 'user' ? (EXPLICIT_WRITE_DEFAULT_IMPORTANCE[category] ?? 55) : 55
}

export interface MemoryStoreDeps {
  readonly storage: MemoryDatabase
  readonly embeddings: EmbeddingService
  readonly projectResolver: ProjectIdentityResolver
  readonly defaultHarness: HarnessId
  readonly getConfig: () => ResolvedConfig
  readonly scheduleEmbedding?: (kind: EmbeddingTargetKind, id: number, text: string, contentHash: string, title?: string) => void
}

export class MemoryStore {
  constructor(private readonly deps: MemoryStoreDeps) {}
  private get storage(): MemoryDatabase { return this.deps.storage }

  // --- Projects -------------------------------------------------------------

  async resolveAndRegisterProject(cwd: string): Promise<ResolvedProjectIdentity> {
    const resolved = await this.deps.projectResolver.resolve(cwd)
    if (!this.storage.readOnly) {
      const existedBefore = this.getProject(resolved.projectId) !== null
      const priorAtSameRoot = !existedBefore && resolved.isGitRepo && resolved.canonicalRoot.length > 0
        ? (this.storage.db
            .prepare('SELECT project_id FROM projects WHERE canonical_root = ? AND project_id != ? AND project_id != ? ORDER BY last_active_at DESC')
            .all(resolved.canonicalRoot, resolved.projectId, GLOBAL_PROJECT_ID) as { project_id: string }[]).map(r => r.project_id)
        : []
      this.upsertProject(resolved.projectId, resolved.displayName, resolved.canonicalRoot)
      for (const priorId of priorAtSameRoot) this.mergeProject(priorId, resolved.projectId)
    }
    return resolved
  }

  upsertProject(projectId: string, displayName: string, canonicalRoot: string): ProjectRecord {
    const now = Date.now()
    return this.storage.transaction(() => {
      this.storage.db.prepare(
        `INSERT INTO projects (project_id, display_name, canonical_root, last_active_at, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE projects.display_name END,
           canonical_root = CASE WHEN excluded.canonical_root != '' THEN excluded.canonical_root ELSE projects.canonical_root END,
           last_active_at = excluded.last_active_at`,
      ).run(projectId, displayName, canonicalRoot, now, now)
      return this.getProject(projectId)!
    })
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.storage.db.prepare('SELECT project_id, display_name, canonical_root, last_active_at, created_at FROM projects WHERE project_id = ?').get(projectId) as SqlRow | undefined
    return row ? mapProjectRow(row) : null
  }

  listProjects(options: { readonly includeGlobal?: boolean } = {}): ProjectRecord[] {
    const rows = this.storage.db
      .prepare('SELECT project_id, display_name, canonical_root, last_active_at, created_at FROM projects WHERE project_id != ? ORDER BY last_active_at DESC')
      .all(GLOBAL_PROJECT_ID) as SqlRow[]
    const projects = rows.map(mapProjectRow)
    if (options.includeGlobal) {
      const globalProj = this.getProject(GLOBAL_PROJECT_ID)
      if (globalProj) return [globalProj, ...projects]
    }
    return projects
  }

  mergeProject(fromProjectId: string, toProjectId: string): MergeProjectResult {
    const fromId = fromProjectId.trim()
    const toId = toProjectId.trim()
    if (!fromId || !toId || fromId === GLOBAL_PROJECT_ID || toId === GLOBAL_PROJECT_ID) {
      throw new Error(`Cannot merge reserved or empty project ids ("${fromProjectId}" -> "${toProjectId}")`)
    }
    const empty: MergeProjectResult = {
      fromProjectId: fromId, toProjectId: toId, merged: false,
      memoriesMoved: 0, memoriesDeduplicated: 0, episodesMoved: 0, highlightsMoved: 0, sessionsMoved: 0, turnsMoved: 0,
    }
    if (fromId === toId) return empty
    return this.storage.transaction(() => {
      const fromProj = this.getProject(fromId)
      if (!fromProj) return empty
      return mergeProjectInTx(this.storage.db, fromId, toId, fromProj, this.getProject(toId), () => {
        this.upsertProject(toId, fromProj.displayName, fromProj.canonicalRoot)
      })
    })
  }

  // --- Memories CRUD & Unified Near-Duplicate Check -------------------------

  writeMemory(input: WriteMemoryInput): WriteMemoryResult {
    const content = this.validateMemoryContent(input.content, 'Memory content')
    const isGlobal = input.scope === 'global' || input.category === 'USER_PROFILE' || input.projectId === GLOBAL_PROJECT_ID
    const scope: MemoryScope = isGlobal ? 'global' : 'project'
    const targetProjectId = isGlobal ? GLOBAL_PROJECT_ID : input.projectId
    const category: MemoryCategory = isGlobal ? 'USER_PROFILE' : input.category
    const sourceKind: MemorySourceKind = input.sourceKind ?? 'agent'
    const importance = clampImportance(input.importance ?? resolveDefaultMemoryImportance(category, sourceKind))
    const contentHash = computeContentHash(content)
    const searchTokens = tokenizeForSearch(content)
    const sourceHarness: HarnessId = input.sourceHarness ?? this.deps.defaultHarness
    const now = Date.now()

    const result = this.storage.transaction(() => {
      const existing = this.storage.db
        .prepare("SELECT id, importance, pinned FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = 'active' LIMIT 1")
        .get(targetProjectId, category, contentHash) as { id: number; importance: number; pinned: number } | undefined
      if (existing) {
        this.storage.db
          .prepare('UPDATE memories SET importance = ?, pinned = ?, updated_at = ? WHERE id = ?')
          .run(Math.max(existing.importance, importance), input.pinned === true ? 1 : existing.pinned, now, existing.id)
        return { action: 'deduplicated' as const, memory: this.getMemory(existing.id)!, nearDuplicates: [] }
      }

      const peers = this.storage.db
        .prepare("SELECT id, content FROM memories WHERE project_id = ? AND category = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 80")
        .all(targetProjectId, category) as { id: number; content: string }[]
      const nearDuplicates = peers
        .map(p => ({ id: p.id, similarity: Number(ngramJaccardSimilarity(content, p.content).toFixed(3)), preview: p.content.slice(0, 100) }))
        .filter(d => d.similarity >= 0.78)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 3)

      const mappingOrigin: MappingOrigin = input.backingFiles && input.backingFiles.length > 0 ? 'dreamer' : 'unmapped'
      const res = this.storage.db.prepare(
        `INSERT INTO memories (
           project_id, category, content, content_hash, search_tokens,
           importance, scope, status, source_kind, source_session_id, source_harness,
           backing_files_json, mapping_origin, verification_state, last_verified_at,
           retrieval_count, pinned, superseded_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 'unverified', NULL, 0, ?, NULL, ?, ?)`,
      ).run(
        targetProjectId, category, content, contentHash, searchTokens,
        importance, scope, sourceKind, input.sourceSessionId ?? null, sourceHarness,
        JSON.stringify(input.backingFiles ?? []), mappingOrigin, input.pinned ? 1 : 0, now, now,
      )
      const memoryId = Number(res.lastInsertRowid)
      this.syncMemoryFts(memoryId, targetProjectId, category, searchTokens, 'active')
      this.deps.embeddings.enqueueVectorJob('memory', memoryId, contentHash, 'upsert', now)
      this.touchProject(targetProjectId, now)
      return { action: 'created' as const, memory: this.getMemory(memoryId)!, nearDuplicates }
    })

    if (result.action === 'created') {
      this.deps.scheduleEmbedding?.('memory', result.memory.id, result.memory.content, result.memory.contentHash, result.memory.category)
    }
    return result
  }

  findNearDuplicate(params: {
    readonly projectId: string
    readonly category: MemoryCategory
    readonly scope?: MemoryScope
    readonly content: string
    readonly candidateVector?: Float32Array | null
    readonly signal?: AbortSignal
  }) {
    return findNearDuplicateRecord(this.storage.db, this.deps.embeddings, this.deps.getConfig, params)
  }

  getMemory(id: number): MemoryRecord | null {
    const row = this.storage.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapMemoryRow(row) : null
  }

  listMemories(options: {
    projectId: string; scope?: 'project' | 'global' | 'all'; status?: MemoryStatus | 'all'; category?: MemoryCategory; limit?: number
  }): MemoryRecord[] {
    const scope = options.scope ?? 'project'
    const status = options.status ?? 'active'
    const limit = Math.max(1, Math.min(500, options.limit ?? 200))
    const where: string[] = []
    const params: (string | number)[] = []
    if (scope === 'global') { where.push('project_id = ?'); params.push(GLOBAL_PROJECT_ID) }
    else if (scope === 'project') { where.push('project_id = ?'); params.push(options.projectId) }
    else { where.push('(project_id = ? OR project_id = ?)'); params.push(options.projectId, GLOBAL_PROJECT_ID) }
    if (status !== 'all') { where.push('status = ?'); params.push(status) }
    if (options.category) { where.push('category = ?'); params.push(options.category) }
    const rows = this.storage.db
      .prepare(`SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY pinned DESC, importance DESC, id ASC LIMIT ?`)
      .all(...params, limit) as SqlRow[]
    return rows.map(mapMemoryRow)
  }

  getBaselineMemories(projectId: string): { userProfile: MemoryRecord[]; projectMemories: MemoryRecord[]; maxMemoryId: number } {
    const profileRows = this.storage.db
      .prepare("SELECT * FROM memories WHERE project_id = ? AND status = 'active' ORDER BY pinned DESC, importance DESC, id ASC")
      .all(GLOBAL_PROJECT_ID) as SqlRow[]
    const projectMemories = projectId === GLOBAL_PROJECT_ID
      ? []
      : (this.storage.db.prepare("SELECT * FROM memories WHERE project_id = ? AND status = 'active'").all(projectId) as SqlRow[])
          .map(mapMemoryRow)
          .sort(compareBaselineOrder)
    const maxMemRow = this.storage.db
      .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM memories WHERE project_id IN (?, ?)')
      .get(projectId, GLOBAL_PROJECT_ID) as { max_id: number }
    return { userProfile: profileRows.map(mapMemoryRow), projectMemories, maxMemoryId: Number(maxMemRow?.max_id ?? 0) }
  }

  updateMemory(input: UpdateMemoryInput): MemoryRecord {
    const now = Date.now()
    let contentChanged = false
    const updated = this.storage.transaction(() => {
      const existing = this.getMemory(input.id)
      if (!existing) throw new Error(`Memory #${input.id} not found`)
      this.assertMutationScope(existing, input.projectId, input.allowGlobalMutation === true)

      const nextContent = input.content !== undefined ? this.validateMemoryContent(input.content, 'Updated memory content') : existing.content
      if (
        input.content !== undefined
        && input.consolidation === false
        && existing.content.length >= 20
        && nextContent.length < Math.floor(existing.content.length * 0.5)
      ) {
        throw new Error(`Refused >50% shrink without consolidation flag on memory #${existing.id} (${existing.content.length} -> ${nextContent.length} chars)`)
      }

      const nextCategory = existing.scope === 'global' ? 'USER_PROFILE' : (input.category ?? existing.category)
      const nextImportance = input.importance !== undefined ? clampImportance(input.importance) : existing.importance
      const nextPinned = input.pinned !== undefined ? input.pinned : existing.pinned
      const nextHash = computeContentHash(nextContent)
      const nextTokens = tokenizeForSearch(nextContent)
      const dup = this.storage.db
        .prepare("SELECT id FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = 'active' AND id != ?")
        .get(existing.projectId, nextCategory, nextHash, existing.id) as { id?: number } | undefined
      if (dup?.id !== undefined) {
        throw new Error(`Duplicate active memory #${dup.id} already exists with identical content in ${nextCategory}`)
      }

      contentChanged = nextHash !== existing.contentHash
      this.storage.db
        .prepare('UPDATE memories SET category = ?, content = ?, content_hash = ?, search_tokens = ?, importance = ?, pinned = ?, updated_at = ? WHERE id = ?')
        .run(nextCategory, nextContent, nextHash, nextTokens, nextImportance, nextPinned ? 1 : 0, now, existing.id)
      this.syncMemoryFts(existing.id, existing.projectId, nextCategory, nextTokens, existing.status)
      if (contentChanged && existing.status === 'active') {
        this.deps.embeddings.enqueueVectorJob('memory', existing.id, nextHash, 'upsert', now)
      }
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })
    if (contentChanged) {
      this.deps.scheduleEmbedding?.('memory', updated.id, updated.content, updated.contentHash, updated.category)
    }
    return updated
  }

  archiveMemory(id: number, projectId: string, _reason = 'archived', allowGlobalMutation = false): MemoryRecord {
    const now = Date.now()
    return this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) throw new Error(`Memory #${id} not found`)
      this.assertMutationScope(existing, projectId, allowGlobalMutation)
      this.storage.db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?").run(now, id)
      this.syncMemoryFts(id, existing.projectId, existing.category, '', 'archived')
      this.deps.embeddings.enqueueVectorJob('memory', id, existing.contentHash, 'delete', now)
      this.touchProject(existing.projectId, now)
      return this.getMemory(id)!
    })
  }

  restoreMemory(id: number, projectId: string, allowGlobalMutation = false): MemoryRecord {
    const now = Date.now()
    const restored = this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) throw new Error(`Memory #${id} not found`)
      this.assertMutationScope(existing, projectId, allowGlobalMutation)
      const tokens = tokenizeForSearch(existing.content)
      this.storage.db.prepare("UPDATE memories SET status = 'active', search_tokens = ?, updated_at = ? WHERE id = ?").run(tokens, now, id)
      this.syncMemoryFts(id, existing.projectId, existing.category, tokens, 'active')
      this.deps.embeddings.enqueueVectorJob('memory', id, existing.contentHash, 'upsert', now)
      this.touchProject(existing.projectId, now)
      return this.getMemory(id)!
    })
    this.deps.scheduleEmbedding?.('memory', restored.id, restored.content, restored.contentHash, restored.category)
    return restored
  }

  mergeMemories(input: MergeMemoriesInput): MemoryRecord {
    const mergedText = this.validateMemoryContent(input.mergedContent, 'Merged content')
    const now = Date.now()
    const merged = this.storage.transaction(() => {
      const target = this.getMemory(input.targetId)
      if (!target) throw new Error(`Target memory #${input.targetId} not found`)
      this.assertMutationScope(target, input.projectId, input.allowGlobalMutation === true)
      const uniqueSources = Array.from(new Set(input.sourceIds)).filter(sid => sid !== target.id)
      if (uniqueSources.length === 0) throw new Error('mergeMemories requires at least one distinct source memory id')

      const combinedFiles = new Set<string>(target.backingFiles)
      let maxImportance = input.importance ?? target.importance
      for (const sid of uniqueSources) {
        const src = this.getMemory(sid)
        if (!src) throw new Error(`Source memory #${sid} not found`)
        this.assertMutationScope(src, input.projectId, input.allowGlobalMutation === true)
        if (src.category !== target.category) {
          throw new Error(`Cross-category merge refused: #${sid} (${src.category}) != #${target.id} (${target.category})`)
        }
        for (const f of src.backingFiles) combinedFiles.add(f)
        maxImportance = Math.max(maxImportance, src.importance)
        this.storage.db.prepare("UPDATE memories SET status = 'superseded', superseded_by_id = ?, updated_at = ? WHERE id = ?").run(target.id, now, sid)
        this.syncMemoryFts(sid, src.projectId, src.category, '', 'superseded')
        this.deps.embeddings.enqueueVectorJob('memory', sid, src.contentHash, 'delete', now)
      }

      const nextHash = computeContentHash(mergedText)
      const nextTokens = tokenizeForSearch(mergedText)
      this.storage.db
        .prepare('UPDATE memories SET content = ?, content_hash = ?, search_tokens = ?, importance = ?, backing_files_json = ?, updated_at = ? WHERE id = ?')
        .run(mergedText, nextHash, nextTokens, clampImportance(maxImportance), JSON.stringify(Array.from(combinedFiles)), now, target.id)
      this.syncMemoryFts(target.id, target.projectId, target.category, nextTokens, target.status)
      this.deps.embeddings.enqueueVectorJob('memory', target.id, nextHash, 'upsert', now)
      this.touchProject(target.projectId, now)
      return this.getMemory(target.id)!
    })
    this.deps.scheduleEmbedding?.('memory', merged.id, merged.content, merged.contentHash, merged.category)
    return merged
  }

  updateMemoryMetadata(id: number, patch: UpdateMemoryMetadataPatch): MemoryRecord | null {
    return this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) return null
      const sets: string[] = []
      const params: (string | number | null)[] = []
      if (patch.backingFiles !== undefined) { sets.push('backing_files_json = ?'); params.push(JSON.stringify(patch.backingFiles)) }
      if (patch.mappingOrigin !== undefined) { sets.push('mapping_origin = ?'); params.push(patch.mappingOrigin) }
      if (patch.verificationState !== undefined) { sets.push('verification_state = ?'); params.push(patch.verificationState) }
      if (patch.lastVerifiedAt !== undefined) { sets.push('last_verified_at = ?'); params.push(patch.lastVerifiedAt) }
      if (patch.importance !== undefined) { sets.push('importance = ?'); params.push(clampImportance(patch.importance)) }
      if (sets.length === 0) return existing
      params.push(id)
      this.storage.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params)
      return this.getMemory(id)
    })
  }

  // --- Episodes, Highlights & Session Telemetry State -----------------------

  recordEpisode(input: RecordEpisodeInput): SessionEpisodeRecord {
    const now = input.createdAt ?? Date.now()
    const title = input.title.trim()
    const summary = input.summary.trim()
    const decisions = input.keyDecisions ?? []
    const tokens = tokenizeForSearch(`${title}\n${summary}\n${decisions.join('\n')}`)
    const sourceHarness: HarnessId = input.sourceHarness ?? this.deps.defaultHarness
    const status: EpisodeStatus = input.status ?? 'active'
    const importance = clampImportance(input.importance ?? 55)
    const episodeType = input.episodeType ?? 'work'

    const episode = this.storage.transaction(() => {
      const res = this.storage.db.prepare(
        `INSERT INTO session_episodes
           (session_id, project_id, source_harness, status, start_seq, end_seq, episode_type, importance, title, summary, key_decisions_json, search_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.sessionId, input.projectId, sourceHarness, status, input.startSeq, input.endSeq, episodeType, importance, title, summary, JSON.stringify(decisions), tokens, now)
      const id = Number(res.lastInsertRowid)
      this.storage.db.prepare('INSERT INTO episode_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)').run(id, tokens, input.projectId)
      this.deps.embeddings.enqueueVectorJob('episode', id, computeContentHash(summary), 'upsert', now)
      return { id, sessionId: input.sessionId, projectId: input.projectId, sourceHarness, status, startSeq: input.startSeq, endSeq: input.endSeq, episodeType, importance, title, summary, keyDecisions: [...decisions], createdAt: now }
    })
    this.deps.scheduleEmbedding?.('episode', episode.id, `${episode.title}\n${episode.summary}`, computeContentHash(episode.summary), episode.title)
    return episode
  }

  listEpisodes(projectId: string, limit = 40): SessionEpisodeRecord[] {
    const rows = this.storage.db
      .prepare('SELECT * FROM session_episodes WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.min(200, limit))) as SqlRow[]
    return rows.map(mapEpisodeRow)
  }

  ageEpisodes(projectId?: string, now: number = Date.now()): { readonly cooled: number; readonly archivedToHistoric: number } {
    const coolingCutoff = now - EPISODE_COOLING_AGE_DAYS * 86_400_000
    const historicCutoff = now - EPISODE_HISTORIC_AGE_DAYS * 86_400_000
    const projClause = projectId ? 'project_id = ? AND ' : ''
    const projArg = projectId ? [projectId] : []
    return this.storage.transaction(() => {
      const historic = this.storage.db.prepare(`UPDATE session_episodes SET status = 'historic' WHERE ${projClause}status IN ('active', 'cooling') AND created_at <= ?`).run(...projArg, historicCutoff)
      const cooled = this.storage.db.prepare(`UPDATE session_episodes SET status = 'cooling' WHERE ${projClause}status = 'active' AND created_at <= ? AND created_at > ?`).run(...projArg, coolingCutoff, historicCutoff)
      return { cooled: Number(cooled.changes), archivedToHistoric: Number(historic.changes) }
    })
  }

  recordSessionHighlight(sessionId: string, projectId: string, seq: number, role: 'user' | 'assistant', content: string, sourceHarness?: HarnessId): void {
    const trimmed = content.trim()
    if (trimmed.length < 8) return
    const clipped = trimmed.slice(0, 2000)
    const tokens = tokenizeForSearch(clipped)
    if (!tokens) return
    const now = Date.now()
    const harness: HarnessId = sourceHarness ?? this.deps.defaultHarness
    this.storage.transaction(() => {
      const res = this.storage.db.prepare(
        `INSERT OR IGNORE INTO session_highlights (session_id, project_id, source_harness, seq, role, content, search_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(sessionId, projectId, harness, seq, role, clipped, tokens, now)
      if (Number(res.changes) > 0) {
        this.storage.db.prepare('INSERT INTO session_highlights_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)').run(Number(res.lastInsertRowid), tokens, projectId)
      }
    })
  }

  getSessionState(sessionId: string): SessionTelemetryState | null {
    const row = this.storage.db.prepare('SELECT * FROM session_memory_state WHERE session_id = ?').get(sessionId) as SqlRow | undefined
    return row ? mapSessionStateRow(row) : null
  }

  getLatestSessionState(options: { readonly sourceHarness?: HarnessId; readonly excludeSubagents?: boolean } = {}): SessionTelemetryState | null {
    const where: string[] = []
    const params: (string | number)[] = []
    if (options.sourceHarness) { where.push('source_harness = ?'); params.push(options.sourceHarness) }
    if (options.excludeSubagents !== false) where.push('is_subagent = 0')
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const row = this.storage.db.prepare(`SELECT * FROM session_memory_state ${clause} ORDER BY updated_at DESC LIMIT 1`).get(...params) as SqlRow | undefined
    return row ? mapSessionStateRow(row) : null
  }

  ensureSessionState(sessionId: string, projectId: string, isSubagent: boolean, sourceHarness?: HarnessId): SessionTelemetryState {
    const now = Date.now()
    const harness: HarnessId = sourceHarness ?? this.deps.defaultHarness
    return this.storage.transaction(() => {
      this.storage.db
        .prepare('INSERT OR IGNORE INTO session_memory_state (session_id, project_id, source_harness, is_subagent, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, projectId, harness, isSubagent ? 1 : 0, now)
      if (projectId === GLOBAL_PROJECT_ID) this.touchProject(GLOBAL_PROJECT_ID, now)
      return this.getSessionState(sessionId)!
    })
  }

  updateSessionState(sessionId: string, projectId: string, isSubagent: boolean, patch: SessionStatePatch): SessionTelemetryState {
    const now = Date.now()
    return this.storage.transaction(() => {
      this.ensureSessionState(sessionId, projectId, isSubagent, patch.sourceHarness)
      applySessionStatePatchInTx(this.storage.db, sessionId, projectId, isSubagent, patch, now)
      if (projectId === GLOBAL_PROJECT_ID) this.touchProject(GLOBAL_PROJECT_ID, now)
      return this.getSessionState(sessionId)!
    })
  }

  // --- Internal Helpers -----------------------------------------------------

  private validateMemoryContent(raw: string, label: string): string {
    const trimmed = raw.trim()
    if (!trimmed) throw new Error(`${label} cannot be empty`)
    if (trimmed.length > INTERNAL_CONFIG.maxMemoryChars) {
      throw new Error(`${label} exceeds maxMemoryChars (${trimmed.length} > ${INTERNAL_CONFIG.maxMemoryChars})`)
    }
    if (containsSecretPattern(trimmed)) throw new Error(SECRET_REJECTION_MSG)
    return trimmed
  }

  private assertMutationScope(memory: MemoryRecord, callerProjectId: string, allowGlobal: boolean): void {
    if (memory.scope === 'global') {
      if (!allowGlobal) throw new Error('Global user profile memories cannot be mutated without explicit global scope permission')
      return
    }
    if (memory.projectId !== callerProjectId) {
      throw new Error(`Cannot mutate memory #${memory.id} owned by another project (${memory.projectId} != ${callerProjectId})`)
    }
  }

  private syncMemoryFts(id: number, projectId: string, category: string, searchTokens: string, status: MemoryStatus): void {
    this.storage.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(id)
    if (status === 'active') {
      this.storage.db.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (?, ?, ?, ?)').run(id, searchTokens, category, projectId)
    }
  }

  private touchProject(projectId: string, now: number): void {
    this.storage.db.prepare('UPDATE projects SET last_active_at = ? WHERE project_id = ?').run(now, projectId)
  }
}
