/**
 * Canonical zero-dependency application-layer tool executors for Magic Memory.
 * Shared across Daemon HTTP/Stdio MCP, AGY Stdio MCP, and host tool integrations.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MemoryEngine } from '../engine/memory-engine.js'
import { renderBaselinePayload, STATIC_MEMORY_SYSTEM_PROMPT } from '../prompt/builder.js'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DreamTaskName,
  type HarnessId,
  type MemoryCategory,
  type MemoryStatus,
  type SearchSource,
} from '../shared/types.js'
import { normalizeCanonicalPath } from '../storage/project-identity.js'

export const DEFAULT_SEARCH_MIN_SCORE = 0.34
export const GLOBAL_DISPLAY_NAME = 'Global User Profile'

const VALID_CATEGORIES = new Set<string>(MEMORY_CATEGORIES)
const VALID_SEARCH_SOURCES = new Set<string>(['memory', 'episode', 'session'])
const PATH_PREFIX_RE = /^(?:\/|~[\\/]|(?:\.\.?)[\\/]|\\\\|[A-Za-z]:[\\/])/

export interface ToolProjectParams { readonly cwd?: string; readonly project_id?: string; readonly session_id?: string }
export interface ResolveToolProjectOptions {
  readonly defaultCwd?: string
  readonly createIfMissing?: boolean
  readonly isIgnoredDir?: (dirPath: string) => boolean
  readonly fallbackHarnessSession?: HarnessId
  readonly preferLatestProject?: boolean
}
export interface ResolvedToolProjectContext { readonly projectId: string; readonly displayName: string; readonly sessionId?: string }
export interface ToolExecutionOptions extends Omit<ResolveToolProjectOptions, 'createIfMissing'> {
  readonly sourceHarness?: HarnessId
  readonly isSubagent?: boolean
}
export interface ToolExecutionResult {
  readonly ok: boolean
  readonly isError?: boolean
  readonly text: string
  readonly data: Record<string, unknown>
}

export interface CtxMemoryInput extends ToolProjectParams {
  readonly action: 'write' | 'update' | 'archive' | 'restore' | 'merge' | 'get' | 'list'
  readonly id?: number
  readonly ids?: readonly number[]
  readonly targetId?: number
  readonly source_ids?: readonly number[]
  readonly sourceIds?: readonly number[]
  readonly category?: MemoryCategory
  readonly content?: string
  readonly mergedContent?: string
  readonly scope?: 'project' | 'global' | 'all'
  readonly status?: MemoryStatus | 'all'
  readonly importance?: number
  readonly pinned?: boolean
  readonly reason?: string
  readonly backingFiles?: readonly string[]
  readonly limit?: number
}

export interface CtxSearchInput extends ToolProjectParams {
  readonly query: string
  readonly sources?: readonly SearchSource[]
  readonly categories?: readonly MemoryCategory[]
  readonly from?: string
  readonly to?: string
  readonly limit?: number
  readonly min_score?: number
  readonly minScore?: number
  readonly include_visible?: boolean
  readonly includeVisible?: boolean
  readonly all_projects?: boolean
}

export interface CtxStatusInput extends ToolProjectParams { readonly runDoctor?: boolean }
export interface CtxExtractInput extends ToolProjectParams { readonly force?: boolean; readonly extractSession?: boolean }
export interface CtxDreamInput extends ToolProjectParams { readonly task?: DreamTaskName }

export function resolveMcpMinScore(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SEARCH_MIN_SCORE
  const clamped = Math.max(0, Math.min(1, raw))
  return clamped === 0 ? undefined : clamped
}

const ok = (text: string, data: Record<string, unknown>): ToolExecutionResult => ({ ok: true, text, data: { ok: true, ...data } })
const fail = (message: string, extra: Record<string, unknown> = {}): ToolExecutionResult => ({
  ok: false, isError: true, text: message, data: { ok: false, error: message, ...extra },
})
const globalCtx = (sessionId?: string): ResolvedToolProjectContext => ({
  projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId,
})

async function runSafe(fn: () => Promise<ToolExecutionResult> | ToolExecutionResult): Promise<ToolExecutionResult> {
  try {
    return await fn()
  } catch (err: unknown) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}

function expandHomePath(value: string): string {
  if (value === '~') return homedir()
  return value.startsWith('~/') || value.startsWith('~\\') ? join(homedir(), value.slice(2)) : value
}

function matchProjectByDisplayName(engine: MemoryEngine, queryName: string): { projectId: string; displayName: string } | null {
  const lower = queryName.toLowerCase()
  const matches = engine.listProjects().filter(p => p.displayName.trim().toLowerCase() === lower)
  if (matches.length <= 1) return matches[0] ? { projectId: matches[0].projectId, displayName: matches[0].displayName } : null
  const ranked = matches.map(proj => ({
    proj,
    activeCount: engine.listMemories({ projectId: proj.projectId, scope: 'project', status: 'active', limit: 500 }).length,
    exactCase: proj.displayName.trim() === queryName ? 1 : 0,
  }))
  ranked.sort((a, b) => b.activeCount - a.activeCount || b.exactCase - a.exactCase || b.proj.lastActiveAt - a.proj.lastActiveAt)
  return { projectId: ranked[0]!.proj.projectId, displayName: ranked[0]!.proj.displayName }
}

async function resolveDir(engine: MemoryEngine, dirPath: string, create: boolean, sessionId?: string): Promise<ResolvedToolProjectContext> {
  const resolved = create ? await engine.resolveAndRegisterProject(dirPath) : await engine.projectResolver.resolve(dirPath)
  const registered = engine.getProject(resolved.projectId)
  return { projectId: resolved.projectId, displayName: registered?.displayName ?? resolved.displayName, sessionId }
}

export async function resolveToolProjectContext(
  engine: MemoryEngine,
  params: ToolProjectParams,
  opts: ResolveToolProjectOptions = {},
): Promise<ResolvedToolProjectContext> {
  const sessionId = params.session_id?.trim() || undefined
  const create = opts.createIfMissing === true
  const pid = params.project_id?.trim()

  if (pid) {
    if (pid === ALL_PROJECTS_SCOPE) return { projectId: ALL_PROJECTS_SCOPE, displayName: 'All Projects', sessionId }
    if (pid === GLOBAL_PROJECT_ID) return globalCtx(sessionId)
    const exact = engine.getProject(pid)
    if (exact) return { projectId: exact.projectId, displayName: exact.displayName, sessionId }

    if (PATH_PREFIX_RE.test(pid) || pid.includes('/') || pid.includes('\\')) {
      const expanded = expandHomePath(pid)
      if (opts.isIgnoredDir?.(expanded)) return globalCtx(sessionId)
      const norm = normalizeCanonicalPath(expanded)
      const isWin = /^[a-z]:\//i.test(norm)
      const byRoot = engine.listProjects().find(p => p.canonicalRoot && (isWin ? p.canonicalRoot.toLowerCase() === norm.toLowerCase() : p.canonicalRoot === norm))
      if (byRoot) return { projectId: byRoot.projectId, displayName: byRoot.displayName, sessionId }
      if (existsSync(expanded)) return resolveDir(engine, expanded, create, sessionId)
    }

    const byName = matchProjectByDisplayName(engine, pid)
    if (byName) return { ...byName, sessionId }
    if (create) engine.upsertProject(pid, pid, '')
    return { projectId: pid, displayName: pid, sessionId }
  }

  const cwd = params.cwd?.trim()
  if (cwd) return opts.isIgnoredDir?.(cwd) ? globalCtx(sessionId) : resolveDir(engine, cwd, create, sessionId)

  if (sessionId) {
    const st = engine.getSessionState(sessionId)
    if (st?.projectId) {
      if (st.projectId === GLOBAL_PROJECT_ID) return globalCtx(sessionId)
      return { projectId: st.projectId, displayName: engine.getProject(st.projectId)?.displayName ?? st.projectId, sessionId }
    }
  }

  const rawDefault = opts.defaultCwd?.trim() ?? ''
  const defaultIgnored = rawDefault.length > 0 && opts.isIgnoredDir?.(rawDefault) === true
  if (defaultIgnored || (rawDefault.length === 0 && opts.fallbackHarnessSession)) {
    if (opts.fallbackHarnessSession) {
      const latest = engine.getLatestSessionState({ sourceHarness: opts.fallbackHarnessSession, excludeSubagents: true })
      if (latest?.projectId) {
        if (latest.projectId === GLOBAL_PROJECT_ID) return globalCtx(sessionId ?? latest.sessionId)
        const proj = engine.getProject(latest.projectId)
        if (proj) return { projectId: proj.projectId, displayName: proj.displayName, sessionId: sessionId ?? latest.sessionId }
      }
    }
    return globalCtx(sessionId)
  }

  if (rawDefault && !opts.preferLatestProject) return resolveDir(engine, rawDefault, create, sessionId)
  const latestProject = engine.listProjects()[0]
  if (latestProject) return { projectId: latestProject.projectId, displayName: latestProject.displayName, sessionId }

  const fallbackDir = rawDefault || process.cwd()
  return opts.isIgnoredDir?.(fallbackDir) ? globalCtx(sessionId) : resolveDir(engine, fallbackDir, create, sessionId)
}

export function resolveMutationProjectId(engine: MemoryEngine, id: number, fallbackProjectId: string, hasExplicitTarget = false): string {
  if (hasExplicitTarget) return fallbackProjectId
  const existing = engine.getMemory(id)
  return existing && existing.scope !== 'global' ? existing.projectId : fallbackProjectId
}

export function executeCtxMemory(engine: MemoryEngine, input: CtxMemoryInput, opts: ToolExecutionOptions = {}): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    const cfg = engine.getConfig()
    if (!cfg.enabled) return fail('Magic Memory is currently disabled.')
    if (opts.isSubagent) {
      if (cfg.subagentPolicy === 'off') return fail('Magic Memory is disabled for subagents.')
      if (cfg.subagentPolicy === 'search-only' && input.action !== 'get' && input.action !== 'list') {
        return fail('Subagents have read-only Magic Memory access in search-only mode.')
      }
    }

    const explicit = Boolean(input.project_id?.trim() || input.cwd?.trim())
    const { projectId, sessionId } = await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: input.action === 'write' })

    switch (input.action) {
      case 'write': {
        if (!input.content?.trim()) return fail('`content` is required for action "write"')
        const isGlobal = input.scope === 'global' || input.category === 'USER_PROFILE' || projectId === GLOBAL_PROJECT_ID
        const category = (isGlobal ? 'USER_PROFILE' : (input.category ?? 'PROJECT_RULES')) as MemoryCategory
        if (!VALID_CATEGORIES.has(category)) return fail(`Invalid memory category: ${String(category)}`)
        const targetProjectId = isGlobal ? GLOBAL_PROJECT_ID : projectId
        const res = engine.writeMemory({
          projectId: targetProjectId, category, content: input.content, importance: input.importance,
          scope: isGlobal ? 'global' : 'project', pinned: input.pinned, backingFiles: input.backingFiles,
          sourceKind: 'agent', sourceSessionId: sessionId ?? null, sourceHarness: opts.sourceHarness,
        })
        let summary = res.action === 'created'
          ? `Created memory #${res.memory.id} [${res.memory.category}] (importance=${res.memory.importance}).`
          : `Deduplicated into existing memory #${res.memory.id} [${res.memory.category}].`
        if (res.nearDuplicates.length > 0) {
          summary += ` Near-duplicate(s) detected: ${res.nearDuplicates.map(d => `#${d.id} (sim=${d.similarity})`).join(', ')} -- consider ctx_memory(action="merge"|"archive").`
        }
        return ok(summary, { projectId: targetProjectId, action: res.action, memory: res.memory, nearDuplicates: res.nearDuplicates })
      }
      case 'update': {
        if (input.id === undefined) return fail('`id` is required for action "update"')
        const pid = resolveMutationProjectId(engine, input.id, projectId, explicit)
        const memory = engine.updateMemory({
          id: input.id, projectId: pid, content: input.content, category: input.category,
          importance: input.importance, pinned: input.pinned, allowGlobalMutation: input.scope === 'global',
        })
        return ok(`Updated memory #${memory.id} [${memory.category}].`, { projectId: pid, memory })
      }
      case 'archive': {
        const ids = Array.from(new Set([...(input.id !== undefined ? [input.id] : []), ...(input.ids ?? [])]))
        if (ids.length === 0) return fail('`id` or non-empty `ids` is required for action "archive"')
        const reason = input.reason ?? 'archived via ctx_memory'
        const archived = ids.map(id => engine.archiveMemory(id, resolveMutationProjectId(engine, id, projectId, explicit), reason, input.scope === 'global'))
        return archived.length === 1
          ? ok(`Archived memory #${archived[0]!.id}.`, { projectId: archived[0]!.projectId, memory: archived[0], archived, count: 1 })
          : ok(`Archived ${archived.length} memories: ${archived.map(m => `#${m.id}`).join(', ')}.`, { projectId, archived, count: archived.length })
      }
      case 'restore': {
        if (input.id === undefined) return fail('`id` is required for action "restore"')
        const pid = resolveMutationProjectId(engine, input.id, projectId, explicit)
        const memory = engine.restoreMemory(input.id, pid, input.scope === 'global')
        return ok(`Restored memory #${memory.id}.`, { projectId: pid, memory })
      }
      case 'merge': {
        const targetId = input.id ?? input.targetId
        const sourceIds = input.source_ids ?? input.sourceIds
        const mergedContent = input.content ?? input.mergedContent
        if (targetId === undefined || !sourceIds?.length || !mergedContent?.trim()) {
          return fail('`id`, `source_ids`, and `content` are required for action "merge"')
        }
        const pid = resolveMutationProjectId(engine, targetId, projectId, explicit)
        const memory = engine.mergeMemories({
          projectId: pid, targetId, sourceIds, mergedContent, importance: input.importance, allowGlobalMutation: input.scope === 'global',
        })
        return ok(`Merged [${sourceIds.map(id => `#${id}`).join(', ')}] into #${memory.id}.`, { projectId: pid, memory })
      }
      case 'get': {
        if (input.id === undefined) return fail('`id` is required for action "get"')
        const memory = engine.getMemory(input.id)
        return memory
          ? ok(`#${memory.id} [${memory.category}] (${memory.status}, imp=${memory.importance}): ${memory.content}`, { projectId, memory })
          : fail(`Memory #${input.id} not found`, { memory: null, projectId })
      }
      case 'list': {
        const memories = engine.listMemories({
          projectId, scope: input.scope ?? 'all', status: input.status ?? 'active', category: input.category, limit: input.limit ?? 50,
        })
        const text = memories.length === 0
          ? 'No matching memories found.'
          : memories.map(m => `- [#${m.id} ${m.category} imp=${m.importance}${m.pinned ? ' PINNED' : ''}] ${m.content}`).join('\n')
        return ok(text, { projectId, count: memories.length, memories })
      }
    }
  })
}

export function executeCtxSearch(
  engine: MemoryEngine,
  input: CtxSearchInput,
  opts: ToolExecutionOptions = {},
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    const cfg = engine.getConfig()
    if (!cfg.enabled) return fail('Magic Memory is currently disabled.')
    if (opts.isSubagent && cfg.subagentPolicy === 'off') return fail('Magic Memory is disabled for subagents.')

    const rawPid = input.project_id?.trim()
    const hasExplicitScope = Boolean(rawPid || input.cwd?.trim() || input.session_id?.trim())
    const explicitAll = input.all_projects === true || rawPid === ALL_PROJECTS_SCOPE
    const { projectId, sessionId } = explicitAll
      ? { projectId: ALL_PROJECTS_SCOPE, sessionId: input.session_id?.trim() || undefined }
      : await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const allProjects = explicitAll || (!hasExplicitScope && input.all_projects !== false && projectId === GLOBAL_PROJECT_ID)

    const rawMin = input.min_score ?? input.minScore
    const minScore = resolveMcpMinScore(rawMin !== undefined ? rawMin : input.query.trim().length > 0 ? undefined : 0)
    const sources = input.sources?.filter((s): s is SearchSource => VALID_SEARCH_SOURCES.has(s))
    const res = await engine.search(
      {
        query: input.query, projectId: explicitAll ? ALL_PROJECTS_SCOPE : projectId, allProjects, sessionId,
        sources: sources && sources.length > 0 ? sources : undefined, categories: input.categories,
        from: input.from, to: input.to, limit: input.limit ?? 10,
        ...(minScore !== undefined ? { minScore } : {}),
        includeVisible: input.include_visible === true || input.includeVisible === true,
        recordRetrieval: true,
      },
      signal,
    )
    const text = res.hits.length === 0
      ? `No hits for "${input.query}" (suppressed visible=${res.suppressedCount}).`
      : [
          `Found ${res.hits.length} hit(s) (suppressed=${res.suppressedCount}, vector=${res.usedVectorSearch}${allProjects ? ', scope=all_projects' : ''}):`,
          ...res.hits.map(h => `- (${h.source} #${h.id}${h.projectName ? `, project=${h.projectName}` : ''}, score=${h.score.toFixed(2)}) ${h.title}: ${h.content.slice(0, 260)}`),
        ].join('\n')
    return ok(text, { projectId: allProjects ? ALL_PROJECTS_SCOPE : projectId, allProjects, ...res })
  })
}

export function executeCtxBootstrap(engine: MemoryEngine, input: ToolProjectParams, opts: ToolExecutionOptions = {}): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    const cfg = engine.getConfig()
    if (!cfg.enabled) return fail('Magic Memory is currently disabled.')
    const { projectId, displayName, sessionId } = await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const baseline = engine.getBaselineMemories(projectId)
    const rendered = renderBaselinePayload({
      displayName, userProfile: baseline.userProfile, projectMemories: baseline.projectMemories,
      userProfileBudgetTokens: cfg.userProfileBudgetTokens, baselineBudgetTokens: cfg.baselineBudgetTokens,
      globalOnly: projectId === GLOBAL_PROJECT_ID,
    })
    if (sessionId) {
      engine.updateSessionState(sessionId, projectId, false, {
        sourceHarness: opts.sourceHarness, baselineInjectedAt: Date.now(), baselineMaxMemoryId: baseline.maxMemoryId,
        injectedMemoryIds: rendered?.includedIds ?? [], hintedKeys: [], incTotalSteps: 1,
      })
    }
    return ok(rendered?.text ?? `No baseline memories for ${displayName}.`, {
      projectId, displayName, systemPrompt: STATIC_MEMORY_SYSTEM_PROMPT,
      baseline: rendered?.text ?? '', includedIds: rendered?.includedIds ?? [],
      counts: { userProfile: baseline.userProfile.length, projectMemories: baseline.projectMemories.length },
    })
  })
}

export function executeCtxStatus(engine: MemoryEngine, input: CtxStatusInput, opts: ToolExecutionOptions = {}): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    const { projectId, displayName, sessionId } = await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const overview = engine.getOverview(projectId, sessionId)
    const queue = overview.queueStats ?? engine.turnQueue.getQueueStats()
    const doctor = input.runDoctor === false ? undefined : engine.runDoctor()
    const text = [
      `Magic Memory -- ${displayName} (${projectId})`,
      `- DB: ${overview.dbPath} (schema v${overview.schemaVersion}, ${overview.dbSizeBytes} bytes)`,
      `- Memories: ${overview.activeMemoryCount} active, ${overview.archivedMemoryCount} archived, ${overview.globalProfileCount} global profile`,
      `- Episodes: ${overview.episodeCount}`,
      `- Turn Queue: pending=${queue.pending}, claimed=${queue.claimed}, processed=${queue.processed}, failed=${queue.failed} (${queue.shouldProcessReason})`,
      doctor ? `- Doctor: ok=${doctor.ok}, ftsConsistent=${doctor.ftsConsistent}, warnings=${doctor.warnings.length}` : null,
    ].filter(Boolean).join('\n')
    return ok(text, { projectId, overview, queue, ...(doctor ? { doctor } : {}) })
  })
}

export function executeCtxExtract(
  engine: MemoryEngine,
  input: CtxExtractInput,
  opts: ToolExecutionOptions = {},
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    if (!engine.getConfig().enabled) return fail('Magic Memory is currently disabled.')
    const { projectId, sessionId } = await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const queue = await engine.triggerProcessQueue(input.force ?? true, signal)
    const explicitSessionId = input.session_id?.trim() || undefined
    const session = explicitSessionId && input.extractSession !== false
      ? await engine.triggerExtract(explicitSessionId, signal)
      : undefined
    const text = queue.skippedReason
      ? `Turn queue skipped (${queue.skippedReason}).`
      : `Processed ${queue.turnsProcessed} turn(s) in ${queue.batchesProcessed} batch(es): promoted=${queue.factsPromoted}, deduplicated=${queue.factsDeduplicated}, failed=${queue.turnsFailed}.`
    return ok(text, { projectId, ...(sessionId ? { sessionId } : {}), ...queue, queue, ...(session ? { session } : {}) })
  })
}

export function executeCtxDream(
  engine: MemoryEngine,
  input: CtxDreamInput,
  opts: ToolExecutionOptions = {},
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    if (!engine.getConfig().enabled) return fail('Magic Memory is currently disabled.')
    const { projectId } = await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const runs = await engine.triggerDream(projectId, input.task, signal)
    const text = runs.length === 0
      ? 'No Dreamer tasks ran (lease busy or no matching tasks).'
      : runs.map(r => `- ${r.taskName}: ${r.status} (processed=${r.itemsProcessed}, mutations=${r.mutationsApplied}) -- ${r.summary}`).join('\n')
    return ok(text, { projectId, runs })
  })
}
