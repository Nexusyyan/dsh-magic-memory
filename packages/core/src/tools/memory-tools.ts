/**
 * Canonical zero-dependency application-layer tool executors for Magic Memory.
 * Shared across Daemon HTTP/Stdio MCP, AGY Stdio MCP, and host tool integrations.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { hasNoisyEphemeralPattern } from '../background/extractor.js'
import { DEDUP_THRESHOLDS } from '../config.js'
import type { MemoryEngine } from '../engine/memory-engine.js'
import { classifyError, defaultHintForCode, type AppErrorCode } from '../errors.js'
import { isEphemeralWorkspaceDir } from '../hooks/agy-project-context.js'
import { emitAuditEvent, type AuditSource } from '../logging.js'
import { renderBaselinePayload, STATIC_MEMORY_SYSTEM_PROMPT } from '../prompt/builder.js'
import { appendDecisionEventLog, type ConflictTargetMatch } from '../search/decision.js'
import { computeNearDuplicateSimilarity, containsSecretPattern } from '../search/tokenizer.js'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DreamTaskName,
  type HarnessId,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryStatus,
  type MutationActor,
  type SearchSource,
} from '../shared/types.js'
import { normalizeCanonicalPath } from '../storage/project-identity.js'

const WRITE_GATE_MIN_TIMEOUT_MS = 5_000

export const DEFAULT_SEARCH_MIN_SCORE = 0.34
export const GLOBAL_DISPLAY_NAME = 'Global User Profile'
const CONCURRENT_SESSION_WINDOW_MS = 5 * 60_000
const SESSION_ATTRIBUTION_WINDOW_MS = 30 * 60_000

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
  /** Window in ms for detecting concurrent active sessions across distinct projects (default 5 min). */
  readonly concurrentWindowMs?: number
}
export interface ResolvedToolProjectContext {
  readonly projectId: string
  readonly displayName: string
  readonly sessionId?: string
  /** Set when >= 2 distinct projects have active sessions in the concurrent window and caller omitted cwd/project_id. */
  readonly ambiguousSessionProjects?: readonly string[]
}
export interface ToolExecutionOptions extends Omit<ResolveToolProjectOptions, 'createIfMissing'> {
  readonly sourceHarness?: HarnessId
  readonly isSubagent?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly auditSource?: AuditSource
}
export interface ToolExecutionResult {
  readonly ok: boolean
  readonly isError?: boolean
  readonly text: string
  readonly data: Record<string, unknown>
}

export interface CtxMemoryInput extends ToolProjectParams {
  readonly action: 'write' | 'update' | 'archive' | 'restore' | 'merge' | 'get' | 'list' | 'history' | 'revert'
  readonly id?: number
  readonly ids?: readonly number[]
  readonly targetId?: number
  readonly source_ids?: readonly number[]
  readonly sourceIds?: readonly number[]
  readonly revision_id?: number
  readonly revisionId?: number
  readonly revert_target?: 'before' | 'after'
  readonly revertTarget?: 'before' | 'after'
  readonly category?: MemoryCategory
  readonly content?: string
  readonly mergedContent?: string
  readonly scope?: 'project' | 'global' | 'all'
  readonly status?: MemoryStatus | 'all'
  readonly importance?: number
  readonly pinned?: boolean
  readonly reason?: string
  readonly backingFiles?: readonly string[]
  readonly force?: boolean
  readonly dry_run?: boolean
  readonly dryRun?: boolean
  readonly confirm?: boolean
  readonly cross_project?: boolean
  readonly crossProject?: boolean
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
export interface CtxExtractInput extends ToolProjectParams {
  readonly force?: boolean
  readonly extractSession?: boolean
  readonly dry_run?: boolean
  readonly dryRun?: boolean
}
export interface CtxDreamInput extends ToolProjectParams {
  readonly task?: DreamTaskName
  readonly all_projects?: boolean
  readonly dry_run?: boolean
  readonly dryRun?: boolean
  readonly confirm?: boolean
}

export function resolveMcpMinScore(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SEARCH_MIN_SCORE
  const clamped = Math.max(0, Math.min(1, raw))
  return clamped === 0 ? undefined : clamped
}

const BULK_ARCHIVE_CONFIRM_THRESHOLD = 5

const ok = (text: string, data: Record<string, unknown>): ToolExecutionResult => ({ ok: true, text, data: { ok: true, ...data } })
const fail = (
  message: string,
  extra: Record<string, unknown> = {},
  code?: AppErrorCode,
  hint?: string,
): ToolExecutionResult => {
  const classified = code
    ? { code, message, hint: hint ?? defaultHintForCode(code) }
    : classifyError(new Error(message))
  const resolvedHint = hint ?? classified.hint
  return {
    ok: false,
    isError: true,
    text: message,
    data: {
      ok: false,
      error: {
        code: classified.code,
        message,
        hint: resolvedHint,
      },
      ...extra,
    },
  }
}
const globalCtx = (sessionId?: string): ResolvedToolProjectContext => ({
  projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId,
})

async function runSafe(fn: () => Promise<ToolExecutionResult> | ToolExecutionResult): Promise<ToolExecutionResult> {
  try {
    return await fn()
  } catch (err: unknown) {
    const classified = classifyError(err)
    return fail(classified.message, {}, classified.code, classified.hint)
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

function inferRecentSessionIdForProject(
  engine: MemoryEngine,
  projectId: string,
  harness: HarnessId | undefined,
): string | undefined {
  if (!harness || !projectId || projectId === ALL_PROJECTS_SCOPE) return undefined
  const recent = engine.listRecentSessionStates({
    sourceHarness: harness,
    excludeSubagents: true,
    projectId,
    withinMs: SESSION_ATTRIBUTION_WINDOW_MS,
    limit: 1,
  })
  return recent[0]?.sessionId
}

function maybeRefreshRenamedGitProject(
  engine: MemoryEngine,
  projectId: string,
  nextDisplayName: string,
  nextCanonicalRoot: string,
): { readonly displayName: string; readonly canonicalRoot: string } {
  const registered = engine.getProject(projectId)
  if (!registered) return { displayName: nextDisplayName, canonicalRoot: nextCanonicalRoot }
  if (
    !engine.storage.readOnly
    && projectId.startsWith('git:')
    && nextCanonicalRoot.length > 0
    && nextCanonicalRoot !== registered.canonicalRoot
    && existsSync(nextCanonicalRoot)
    && (!registered.canonicalRoot || !existsSync(registered.canonicalRoot))
  ) {
    const updated = engine.upsertProject(projectId, nextDisplayName || registered.displayName, nextCanonicalRoot)
    return { displayName: updated.displayName, canonicalRoot: updated.canonicalRoot }
  }
  return { displayName: registered.displayName, canonicalRoot: registered.canonicalRoot }
}

async function resolveDir(engine: MemoryEngine, dirPath: string, create: boolean, sessionId?: string): Promise<ResolvedToolProjectContext> {
  if (create) {
    const resolved = await engine.resolveAndRegisterProject(dirPath)
    const registered = engine.getProject(resolved.projectId)
    return { projectId: resolved.projectId, displayName: registered?.displayName ?? resolved.displayName, sessionId }
  }
  const resolved = await engine.projectResolver.resolve(dirPath)
  if (!resolved.isGitRepo && resolved.canonicalRoot.length > 0) {
    const registeredGit = engine.findRegisteredGitProjectByPath(resolved.canonicalRoot)
    if (registeredGit) {
      return { projectId: registeredGit.projectId, displayName: registeredGit.displayName, sessionId }
    }
  }
  if (resolved.isGitRepo) {
    const refreshed = maybeRefreshRenamedGitProject(engine, resolved.projectId, resolved.displayName, resolved.canonicalRoot)
    return { projectId: resolved.projectId, displayName: refreshed.displayName, sessionId }
  }
  const registered = engine.getProject(resolved.projectId)
  return { projectId: resolved.projectId, displayName: registered?.displayName ?? resolved.displayName, sessionId }
}

export async function resolveToolProjectContext(
  engine: MemoryEngine,
  params: ToolProjectParams,
  opts: ResolveToolProjectOptions = {},
): Promise<ResolvedToolProjectContext> {
  const explicitSessionId = params.session_id?.trim() || undefined
  const create = opts.createIfMissing === true
  const pid = params.project_id?.trim()
  const cwd = params.cwd?.trim()
  const withInferredSession = (ctx: ResolvedToolProjectContext): ResolvedToolProjectContext => {
    if (ctx.sessionId) return ctx
    const inferred = inferRecentSessionIdForProject(engine, ctx.projectId, opts.fallbackHarnessSession)
    return inferred ? { ...ctx, sessionId: inferred } : ctx
  }

  if (pid) {
    if (pid === ALL_PROJECTS_SCOPE) return { projectId: ALL_PROJECTS_SCOPE, displayName: 'All Projects', sessionId: explicitSessionId }
    if (pid === GLOBAL_PROJECT_ID) return withInferredSession(globalCtx(explicitSessionId))
    const exact = engine.getProject(pid)
    if (exact) {
      if (cwd && exact.projectId.startsWith('git:') && !opts.isIgnoredDir?.(cwd) && !isEphemeralWorkspaceDir(cwd)) {
        try {
          const localResolved = await engine.projectResolver.resolve(cwd)
          if (localResolved.isGitRepo && localResolved.projectId === exact.projectId) {
            const refreshed = maybeRefreshRenamedGitProject(
              engine,
              exact.projectId,
              localResolved.displayName,
              localResolved.canonicalRoot,
            )
            return withInferredSession({ projectId: exact.projectId, displayName: refreshed.displayName, sessionId: explicitSessionId })
          }
        } catch {
          // Non-fatal: fall through to existing registered project metadata
        }
      }
      return withInferredSession({ projectId: exact.projectId, displayName: exact.displayName, sessionId: explicitSessionId })
    }

    if (PATH_PREFIX_RE.test(pid) || pid.includes('/') || pid.includes('\\')) {
      const expanded = expandHomePath(pid)
      if (opts.isIgnoredDir?.(expanded) || isEphemeralWorkspaceDir(expanded)) return withInferredSession(globalCtx(explicitSessionId))
      const norm = normalizeCanonicalPath(expanded)
      const isWin = /^[a-z]:\//i.test(norm)
      const byRoot = engine.listProjects().find(p => p.canonicalRoot && (isWin ? p.canonicalRoot.toLowerCase() === norm.toLowerCase() : p.canonicalRoot === norm))
      if (byRoot) return withInferredSession({ projectId: byRoot.projectId, displayName: byRoot.displayName, sessionId: explicitSessionId })
      if (existsSync(expanded)) return withInferredSession(await resolveDir(engine, expanded, create, explicitSessionId))
    }

    const byName = matchProjectByDisplayName(engine, pid)
    if (byName) return withInferredSession({ ...byName, sessionId: explicitSessionId })
    if (create) {
      throw new Error(
        `Unknown project_id "${pid}". Pass an existing workspace directory via \`cwd\` or a registered project_id/displayName (or "${GLOBAL_PROJECT_ID}" for global user profile).`,
      )
    }
    return { projectId: pid, displayName: pid, sessionId: explicitSessionId }
  }

  if (cwd) {
    if (opts.isIgnoredDir?.(cwd) || isEphemeralWorkspaceDir(cwd)) return withInferredSession(globalCtx(explicitSessionId))
    return withInferredSession(await resolveDir(engine, cwd, create, explicitSessionId))
  }

  if (explicitSessionId) {
    const st = engine.getSessionState(explicitSessionId)
    if (st?.projectId) {
      if (st.projectId === GLOBAL_PROJECT_ID) return globalCtx(explicitSessionId)
      const stProj = engine.getProject(st.projectId)
      if (stProj && isEphemeralWorkspaceDir(stProj.canonicalRoot)) return globalCtx(explicitSessionId)
      return { projectId: st.projectId, displayName: stProj?.displayName ?? st.projectId, sessionId: explicitSessionId }
    }
  }

  const rawDefault = opts.defaultCwd?.trim() ?? ''
  const defaultIgnored = rawDefault.length > 0 && (opts.isIgnoredDir?.(rawDefault) === true || isEphemeralWorkspaceDir(rawDefault))
  if (defaultIgnored || (rawDefault.length === 0 && opts.fallbackHarnessSession)) {
    if (opts.fallbackHarnessSession) {
      const windowMs = opts.concurrentWindowMs ?? CONCURRENT_SESSION_WINDOW_MS
      const recentSessions = engine.listRecentSessionStates({
        sourceHarness: opts.fallbackHarnessSession,
        excludeSubagents: true,
        withinMs: windowMs,
        limit: 10,
      })
      const activeByProject = new Map<string, { readonly projectId: string; readonly displayName: string; readonly sessionId: string }>()
      for (const s of recentSessions) {
        if (!s.projectId) continue
        if (s.projectId === GLOBAL_PROJECT_ID) {
          if (!activeByProject.has(GLOBAL_PROJECT_ID)) {
            activeByProject.set(GLOBAL_PROJECT_ID, { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId: s.sessionId })
          }
          continue
        }
        const proj = engine.getProject(s.projectId)
        if (!proj || isEphemeralWorkspaceDir(proj.canonicalRoot)) continue
        if (!activeByProject.has(proj.projectId)) {
          activeByProject.set(proj.projectId, { projectId: proj.projectId, displayName: proj.displayName, sessionId: s.sessionId })
        }
      }

      if (activeByProject.size >= 2) {
        const distinctIds = Array.from(activeByProject.keys())
        if (create) {
          const labels = Array.from(activeByProject.values()).map(p => `${p.displayName} (${p.projectId})`).join(', ')
          throw new Error(
            `Ambiguous project context: multiple concurrent ${opts.fallbackHarnessSession} sessions are active (${labels}). Pass explicit \`cwd\` or \`project_id\` (or \`scope: "global"\`) to avoid cross-session write hijacking.`,
          )
        }
        const mostRecent = Array.from(activeByProject.values())[0]!
        return {
          projectId: mostRecent.projectId,
          displayName: mostRecent.displayName,
          sessionId: explicitSessionId,
          ambiguousSessionProjects: distinctIds,
        }
      }

      if (activeByProject.size === 1) {
        const only = Array.from(activeByProject.values())[0]!
        return { projectId: only.projectId, displayName: only.displayName, sessionId: explicitSessionId ?? only.sessionId }
      }

      const latest = engine.getLatestSessionState({ sourceHarness: opts.fallbackHarnessSession, excludeSubagents: true })
      if (latest?.projectId) {
        if (latest.projectId === GLOBAL_PROJECT_ID) return globalCtx(explicitSessionId ?? latest.sessionId)
        const proj = engine.getProject(latest.projectId)
        if (proj && !isEphemeralWorkspaceDir(proj.canonicalRoot)) {
          return { projectId: proj.projectId, displayName: proj.displayName, sessionId: explicitSessionId ?? latest.sessionId }
        }
      }
    }
    return globalCtx(explicitSessionId)
  }

  if (rawDefault && !opts.preferLatestProject) return withInferredSession(await resolveDir(engine, rawDefault, create, explicitSessionId))
  if (create && !rawDefault && !opts.fallbackHarnessSession) {
    throw new Error(
      'Project context is required for action "write" when no default workspace is bound. Pass `cwd` or a registered `project_id`, or set `scope: "global"` for global user profile.',
    )
  }
  const latestProject = engine.listProjects().find(p => !isEphemeralWorkspaceDir(p.canonicalRoot))
  if (latestProject) return withInferredSession({ projectId: latestProject.projectId, displayName: latestProject.displayName, sessionId: explicitSessionId })

  const fallbackDir = rawDefault || process.cwd()
  return opts.isIgnoredDir?.(fallbackDir) || isEphemeralWorkspaceDir(fallbackDir)
    ? globalCtx(explicitSessionId)
    : withInferredSession(await resolveDir(engine, fallbackDir, create, explicitSessionId))
}

export interface ResolveMutationProjectOptions {
  readonly hasExplicitTarget?: boolean
  readonly allowCrossProject?: boolean
  readonly hasBoundProject?: boolean
  /** Projects with concurrently active sessions in this harness (allowed when caller omitted cwd/project_id). */
  readonly ambiguousSessionProjects?: readonly string[]
}

export function resolveMutationProjectId(
  engine: MemoryEngine,
  id: number,
  callerProjectId: string,
  explicitOrOptions: boolean | ResolveMutationProjectOptions = false,
): string {
  const opts: ResolveMutationProjectOptions =
    typeof explicitOrOptions === 'boolean'
      ? { hasExplicitTarget: explicitOrOptions }
      : explicitOrOptions
  const existing = engine.getMemory(id)
  if (!existing || existing.scope === 'global') return callerProjectId
  if (existing.projectId === callerProjectId) return callerProjectId
  if (opts.allowCrossProject === true) return existing.projectId
  if (
    opts.hasExplicitTarget !== true
    && Array.isArray(opts.ambiguousSessionProjects)
    && opts.ambiguousSessionProjects.includes(existing.projectId)
  ) {
    return existing.projectId
  }

  const callerHasProject =
    opts.hasBoundProject === true
    || opts.hasExplicitTarget === true
    || (callerProjectId !== GLOBAL_PROJECT_ID && callerProjectId !== ALL_PROJECTS_SCOPE)

  if (callerHasProject) {
    const ownerProj = engine.getProject(existing.projectId)
    const ownerLabel =
      ownerProj?.displayName && ownerProj.displayName !== existing.projectId
        ? `${ownerProj.displayName} (${existing.projectId})`
        : existing.projectId
    throw new Error(
      `Cross-project mutation refused: memory #${id} belongs to project ${ownerLabel}, not current project "${callerProjectId}". Pass \`cross_project: true\` or target the owning \`project_id\`/\`cwd\`.`,
    )
  }
  return existing.projectId
}

export function executeCtxMemory(
  engine: MemoryEngine,
  input: CtxMemoryInput,
  opts: ToolExecutionOptions = {},
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  return runSafe(async () => {
    const cfg = engine.getConfig()
    if (!cfg.enabled) return fail('Magic Memory is currently disabled.')
    if (opts.isSubagent) {
      if (cfg.subagentPolicy === 'off') return fail('Magic Memory is disabled for subagents.')
      if (cfg.subagentPolicy === 'search-only' && input.action !== 'get' && input.action !== 'list' && input.action !== 'history') {
        return fail('Subagents have read-only Magic Memory access in search-only mode.')
      }
    }

    const explicit = Boolean(input.project_id?.trim() || input.cwd?.trim())
    const isExplicitGlobalWrite =
      input.action === 'write'
      && (input.scope === 'global' || input.category === 'USER_PROFILE' || input.project_id?.trim() === GLOBAL_PROJECT_ID)
    const resolvedCtx = isExplicitGlobalWrite && !explicit
      ? globalCtx(input.session_id?.trim() || undefined)
      : await resolveToolProjectContext(engine, input, {
          ...opts,
          createIfMissing: input.action === 'write' && !isExplicitGlobalWrite,
        })
    const { projectId, displayName, sessionId, ambiguousSessionProjects } = resolvedCtx
    const mutationOpts: ResolveMutationProjectOptions = {
      hasExplicitTarget: explicit,
      allowCrossProject: input.cross_project === true || input.crossProject === true,
      hasBoundProject:
        (projectId !== GLOBAL_PROJECT_ID && projectId !== ALL_PROJECTS_SCOPE)
        || explicit
        || Boolean(ambiguousSessionProjects && ambiguousSessionProjects.length > 0)
        || Boolean(opts.defaultCwd?.trim() && !opts.isIgnoredDir?.(opts.defaultCwd.trim())),
      ambiguousSessionProjects,
    }
    const actorForProject = (targetPid: string): MutationActor => {
      const effectiveSessionId = sessionId ?? inferRecentSessionIdForProject(engine, targetPid, opts.fallbackHarnessSession)
      return {
        actorKind: 'agent',
        actorHarness: opts.sourceHarness ?? engine.defaultHarness,
        sessionId: effectiveSessionId ?? null,
        reason: input.reason ?? null,
      }
    }
    const dryRun = input.dry_run === true || input.dryRun === true
    const auditSource: AuditSource = opts.auditSource ?? (opts.sourceHarness === 'cli' ? 'cli' : 'mcp')
    const agentActor: MutationActor = actorForProject(projectId)

    switch (input.action) {
      case 'write': {
        const trimmedContent = input.content?.trim() ?? ''
        if (!trimmedContent) return fail('`content` is required for action "write"')
        // Hard secret check runs BEFORE any external Decision API call so credentials never leave the host
        if (containsSecretPattern(trimmedContent)) {
          return fail('Refused to store memory containing a secret or credential pattern')
        }
        const isGlobal = input.scope === 'global' || input.category === 'USER_PROFILE' || projectId === GLOBAL_PROJECT_ID
        if (!isGlobal && projectId === ALL_PROJECTS_SCOPE) {
          return fail(
            'Cannot write a project memory to wildcard project_id "*". Pass `cwd` or a registered `project_id`, or set `scope: "global"` for global user profile.',
          )
        }
        const scope = isGlobal ? 'global' : 'project'
        const category = (isGlobal ? 'USER_PROFILE' : (input.category ?? 'PROJECT_RULES')) as MemoryCategory
        if (!VALID_CATEGORIES.has(category)) return fail(`Invalid memory category: ${String(category)}`, {}, 'INVALID_ARGUMENT')
        const targetProjectId = isGlobal ? GLOBAL_PROJECT_ID : projectId

        if (dryRun) {
          return ok(
            `[dry-run] Would write memory [${category}] in ${targetProjectId} (scope=${scope}, importance=${input.importance ?? 60}).`,
            {
              dryRun: true,
              projectId: targetProjectId,
              action: 'write',
              preview: {
                projectId: targetProjectId,
                category,
                scope,
                content: trimmedContent,
                importance: input.importance ?? 60,
                pinned: input.pinned === true,
              },
            },
          )
        }

        let conflictMatches: readonly ConflictTargetMatch[] = []
        if (input.force !== true) {
          if (hasNoisyEphemeralPattern(trimmedContent)) {
            return fail(
              'Refused to store ephemeral session noise (CI run ID, temporary PID, or /tmp path). Pass force=true to override if truly durable.',
            )
          }

          const nearDup = await engine.findNearDuplicate({
            projectId: targetProjectId,
            category,
            scope,
            content: trimmedContent,
            signal,
          })

          if (nearDup?.matchKind !== 'exact') {
            const sameCatPeers = engine.listMemories({
              projectId: targetProjectId,
              scope,
              status: 'active',
              category,
              limit: 8,
            })
            const peerMap = new Map<number, MemoryRecord>(sameCatPeers.map(m => [m.id, m]))
            if (!isGlobal) {
              try {
                const searchRes = await engine.search(
                  {
                    query: trimmedContent,
                    projectId: targetProjectId,
                    sources: ['memory'],
                    limit: 6,
                    includeVisible: true,
                    recordRetrieval: false,
                  },
                  signal,
                )
                let crossAdded = 0
                for (const hit of searchRes.hits) {
                  if (crossAdded >= 4) break
                  if (hit.source !== 'memory' || hit.projectId !== targetProjectId || peerMap.has(hit.id)) continue
                  const rec = engine.getMemory(hit.id)
                  if (rec && rec.status === 'active') {
                    peerMap.set(rec.id, rec)
                    crossAdded += 1
                  }
                }
              } catch {
                // Non-fatal: proceed with same-category peers
              }
            }
            const existingPeers = Array.from(peerMap.values()).slice(0, 12)
            let decisionActiveApplied = false

            if (cfg.decision.mode !== 'off' && engine.decisions.isConfigured(cfg)) {
              const gateTimeoutMs = Math.max(cfg.decision.timeoutMs, WRITE_GATE_MIN_TIMEOUT_MS)
              const gateRes = await engine.decisions.evaluateMemoryWrite({
                content: trimmedContent,
                category,
                scope,
                existingMemories: existingPeers,
                projectLabel: isGlobal ? GLOBAL_DISPLAY_NAME : displayName,
                config: cfg,
                timeoutMs: gateTimeoutMs,
                signal,
              })

              if (gateRes.ok) {
                decisionActiveApplied = cfg.decision.mode === 'active'
                const v = gateRes.verdict
                appendDecisionEventLog(
                  {
                    stage: 'memory-write',
                    mode: cfg.decision.mode,
                    ok: true,
                    fallbackUsed: false,
                    projectId: targetProjectId,
                    sessionId: sessionId ?? null,
                    category,
                    scope,
                    model: gateRes.model,
                    latencyMs: gateRes.latencyMs,
                    inputTokens: gateRes.totalInputTokens,
                    verdict: v.verdict,
                    confidence: Number(v.confidence.toFixed(3)),
                    sensitive: Number(v.sensitiveProb.toFixed(3)),
                    conflicts: v.conflicts,
                    conflictProb: Number(v.conflictProb.toFixed(3)),
                  },
                  { dbPath: engine.storage.path, env: opts.env },
                )

                if (cfg.decision.mode === 'active') {
                  if (v.verdict === 'sensitive') {
                    return fail(
                      'Refused by Decision write gate: potential secret, token, or private sensitive data detected. Redact sensitive values or pass force=true if verified safe.',
                      { verdict: v.verdict, confidence: v.confidence },
                    )
                  }
                  if (v.verdict === 'noise') {
                    return fail(
                      'Refused by Decision write gate: content classified as ephemeral or low-signal noise. Store only durable rules/facts, or pass force=true to override.',
                      { verdict: v.verdict, confidence: v.confidence },
                    )
                  }
                  if (v.verdict === 'duplicate') {
                    let bestPeer: MemoryRecord | undefined = nearDup?.memory
                    let bestSim = nearDup?.similarity ?? 0
                    if (!bestPeer) {
                      for (const peer of existingPeers) {
                        const sim = computeNearDuplicateSimilarity(trimmedContent, peer.content)
                        if (!bestPeer || sim > bestSim) {
                          bestPeer = peer
                          bestSim = Number(sim.toFixed(3))
                        }
                      }
                    }
                    if (bestPeer) {
                      const preview = bestPeer.content.slice(0, 100)
                      const dupInfo = [{ id: bestPeer.id, similarity: bestSim, preview }]
                      return ok(
                        `Deduplicated by Decision write gate: semantically covered by existing memory #${bestPeer.id} [${bestPeer.category}]. Use ctx_memory(action="update"|"merge") to refine it, or pass force=true to store separately.`,
                        {
                          projectId: targetProjectId,
                          action: 'deduplicated',
                          blockedByGate: 'decision-duplicate',
                          memory: bestPeer,
                          nearDuplicates: dupInfo,
                        },
                      )
                    }
                    return fail(
                      'Duplicate memory detected by Decision write gate. Update an existing memory instead or pass force=true to override.',
                      { verdict: v.verdict, confidence: v.confidence },
                    )
                  }
                  if (v.conflicts && existingPeers.length > 0) {
                    const targetRes = await engine.decisions.evaluateConflictTargets({
                      candidateContent: trimmedContent,
                      candidateCategory: category,
                      existingMemories: existingPeers,
                      projectLabel: isGlobal ? GLOBAL_DISPLAY_NAME : displayName,
                      config: cfg,
                      timeoutMs: gateTimeoutMs,
                      signal,
                    })
                    if (targetRes.ok) {
                      conflictMatches = targetRes.matches
                      appendDecisionEventLog(
                        {
                          stage: 'conflict-check',
                          mode: cfg.decision.mode,
                          ok: true,
                          fallbackUsed: false,
                          source: 'ctx_memory',
                          projectId: targetProjectId,
                          sessionId: sessionId ?? null,
                          model: targetRes.model,
                          latencyMs: targetRes.latencyMs,
                          inputTokens: targetRes.totalInputTokens,
                          checkedCount: existingPeers.length,
                          markedCount: targetRes.matches.length,
                          matches: targetRes.matches.map(m => ({ id: m.memoryId, relation: m.relation, confidence: Number(m.confidence.toFixed(3)) })),
                        },
                        { dbPath: engine.storage.path, env: opts.env },
                      )
                    } else {
                      appendDecisionEventLog(
                        {
                          stage: 'conflict-check',
                          mode: cfg.decision.mode,
                          ok: false,
                          fallbackUsed: true,
                          source: 'ctx_memory',
                          projectId: targetProjectId,
                          sessionId: sessionId ?? null,
                          latencyMs: targetRes.latencyMs,
                          inputTokens: 0,
                          error: targetRes.error,
                        },
                        { dbPath: engine.storage.path, env: opts.env },
                      )
                    }
                  }
                }
              } else {
                appendDecisionEventLog(
                  {
                    stage: 'memory-write',
                    mode: cfg.decision.mode,
                    ok: false,
                    fallbackUsed: true,
                    projectId: targetProjectId,
                    sessionId: sessionId ?? null,
                    category,
                    scope,
                    latencyMs: gateRes.latencyMs,
                    inputTokens: 0,
                    error: gateRes.error,
                  },
                  { dbPath: engine.storage.path, env: opts.env },
                )
              }
            }

            if (
              !decisionActiveApplied
              && nearDup
              && (
                (nearDup.matchKind === 'lexical' && nearDup.similarity >= DEDUP_THRESHOLDS.writeGuardLexical)
                || (nearDup.matchKind === 'semantic' && nearDup.similarity >= DEDUP_THRESHOLDS.writeGuardSemantic)
              )
            ) {
              const dupInfo = [{ id: nearDup.memory.id, similarity: nearDup.similarity, preview: nearDup.memory.content.slice(0, 100) }]
              return ok(
                `Deduplicated by ${nearDup.matchKind} near-duplicate guard (sim=${nearDup.similarity}): matches existing memory #${nearDup.memory.id} [${nearDup.memory.category}]. Use ctx_memory(action="update"|"merge") to refine it, or pass force=true to store separately.`,
                {
                  projectId: targetProjectId,
                  action: 'deduplicated',
                  blockedByGate: `near-duplicate-${nearDup.matchKind}`,
                  memory: nearDup.memory,
                  nearDuplicates: dupInfo,
                },
              )
            }
          }
        }

        const res = engine.writeMemory({
          projectId: targetProjectId, category, content: trimmedContent, importance: input.importance,
          scope, pinned: input.pinned, backingFiles: input.backingFiles,
          sourceKind: 'agent', sourceSessionId: sessionId ?? null, sourceHarness: opts.sourceHarness,
          actor: agentActor,
        })
        if (sessionId) engine.addInjectedMemoryIds(sessionId, [res.memory.id])
        emitAuditEvent({
          source: auditSource,
          action: `memory.${res.action}`,
          objectId: res.memory.id,
          detail: { projectId: targetProjectId, category, scope },
          env: opts.env,
          dbPath: engine.storage.path,
        })

        const markedConflicts = conflictMatches.filter(m => m.memoryId !== res.memory.id)
        for (const conflict of markedConflicts) {
          engine.updateMemoryMetadata(conflict.memoryId, {
            verificationState: 'conflict',
            lastVerifiedAt: null,
            conflictWithId: res.memory.id,
            conflictReason: conflict.relation,
          })
        }

        let summary = res.action === 'created'
          ? `Created memory #${res.memory.id} [${res.memory.category}] (importance=${res.memory.importance}).`
          : `Deduplicated into existing memory #${res.memory.id} [${res.memory.category}].`
        if (markedConflicts.length > 0) {
          summary += ` Conflict(s) detected and flagged: ${markedConflicts.map(c => `#${c.memoryId} [${c.category}] (${c.relation})`).join(', ')} -- resolve via ctx_memory(action="update"|"archive").`
        }
        if (res.nearDuplicates.length > 0) {
          summary += ` Near-duplicate(s) detected: ${res.nearDuplicates.map(d => `#${d.id} (sim=${d.similarity})`).join(', ')} -- consider ctx_memory(action="merge"|"archive").`
        }
        return ok(summary, {
          projectId: targetProjectId,
          action: res.action,
          memory: res.memory,
          nearDuplicates: res.nearDuplicates,
          ...(markedConflicts.length > 0 ? { conflicts: markedConflicts } : {}),
        })
      }
      case 'update': {
        if (input.id === undefined) return fail('`id` is required for action "update"', {}, 'INVALID_ARGUMENT')
        const pid = resolveMutationProjectId(engine, input.id, projectId, mutationOpts)
        const existing = engine.getMemory(input.id)
        if (!existing) return fail(`Memory #${input.id} not found`, { projectId: pid }, 'NOT_FOUND')
        if (dryRun) {
          return ok(
            `[dry-run] Would update memory #${input.id} in ${pid}.`,
            {
              dryRun: true,
              projectId: pid,
              action: 'update',
              preview: {
                id: input.id,
                category: input.category ?? existing.category,
                content: input.content ?? existing.content,
                importance: input.importance ?? existing.importance,
                pinned: input.pinned ?? existing.pinned,
              },
            },
          )
        }
        const memory = engine.updateMemory({
          id: input.id, projectId: pid, content: input.content, category: input.category,
          importance: input.importance, pinned: input.pinned, allowGlobalMutation: input.scope === 'global',
          actor: actorForProject(pid),
        })
        const effectiveUpdateSessionId = sessionId ?? inferRecentSessionIdForProject(engine, pid, opts.fallbackHarnessSession)
        if (effectiveUpdateSessionId) engine.addInjectedMemoryIds(effectiveUpdateSessionId, [memory.id])
        emitAuditEvent({
          source: auditSource,
          action: 'memory.update',
          objectId: memory.id,
          detail: { projectId: pid, category: memory.category },
          env: opts.env,
          dbPath: engine.storage.path,
        })
        return ok(`Updated memory #${memory.id} [${memory.category}].`, { projectId: pid, memory })
      }
      case 'archive': {
        const ids = Array.from(new Set([...(input.id !== undefined ? [input.id] : []), ...(input.ids ?? [])]))
        if (ids.length === 0) return fail('`id` or non-empty `ids` is required for action "archive"', {}, 'INVALID_ARGUMENT')
        const reason = input.reason ?? 'archived via ctx_memory'
        const archiveActor: MutationActor = { ...agentActor, reason }
        const targets = ids.map(id => ({ id, pid: resolveMutationProjectId(engine, id, projectId, mutationOpts) }))
        if (dryRun) {
          return ok(
            `[dry-run] Would archive ${targets.length} memory item(s): ${targets.map(t => `#${t.id}`).join(', ')}.`,
            {
              dryRun: true,
              projectId,
              action: 'archive',
              count: targets.length,
              targets,
              requiresConfirm: targets.length >= BULK_ARCHIVE_CONFIRM_THRESHOLD,
            },
          )
        }
        if ((targets.length >= BULK_ARCHIVE_CONFIRM_THRESHOLD && input.confirm !== true) || input.confirm === false) {
          return fail(
            `Bulk/destructive archive of ${targets.length} memory item(s) requires explicit confirmation (confirm: true).`,
            { count: targets.length, ids },
            'CONFIRMATION_REQUIRED',
            'Preview with dry_run: true, then re-run ctx_memory(action="archive", ..., confirm: true) to proceed.',
          )
        }
        const archived = targets.map(t => engine.archiveMemory(t.id, t.pid, reason, input.scope === 'global', archiveActor))
        emitAuditEvent({
          source: auditSource,
          action: 'memory.archive',
          objectId: archived.map(m => m.id).join(','),
          detail: { count: archived.length, projectId, reason },
          env: opts.env,
          dbPath: engine.storage.path,
        })
        return archived.length === 1
          ? ok(`Archived memory #${archived[0]!.id}.`, { projectId: archived[0]!.projectId, memory: archived[0], archived, count: 1 })
          : ok(`Archived ${archived.length} memories: ${archived.map(m => `#${m.id}`).join(', ')}.`, { projectId, archived, count: archived.length })
      }
      case 'restore': {
        if (input.id === undefined) return fail('`id` is required for action "restore"', {}, 'INVALID_ARGUMENT')
        const pid = resolveMutationProjectId(engine, input.id, projectId, mutationOpts)
        if (dryRun) {
          return ok(`[dry-run] Would restore memory #${input.id} in ${pid}.`, {
            dryRun: true,
            projectId: pid,
            action: 'restore',
            id: input.id,
          })
        }
        const memory = engine.restoreMemory(input.id, pid, input.scope === 'global', agentActor)
        emitAuditEvent({
          source: auditSource,
          action: 'memory.restore',
          objectId: memory.id,
          detail: { projectId: pid },
          env: opts.env,
          dbPath: engine.storage.path,
        })
        return ok(`Restored memory #${memory.id}.`, { projectId: pid, memory })
      }
      case 'merge': {
        const targetId = input.id ?? input.targetId
        const sourceIds = input.source_ids ?? input.sourceIds
        const mergedContent = input.content ?? input.mergedContent
        if (targetId === undefined || !sourceIds?.length || !mergedContent?.trim()) {
          return fail('`id`, `source_ids`, and `content` are required for action "merge"', {}, 'INVALID_ARGUMENT')
        }
        const pid = resolveMutationProjectId(engine, targetId, projectId, mutationOpts)
        if (dryRun) {
          return ok(
            `[dry-run] Would merge [${sourceIds.map(id => `#${id}`).join(', ')}] into #${targetId}.`,
            {
              dryRun: true,
              projectId: pid,
              action: 'merge',
              targetId,
              sourceIds,
              mergedContent: mergedContent.trim(),
            },
          )
        }
        if (input.confirm === false) {
          return fail(
            'Merge operation refused because confirm was explicitly false; pass confirm: true to apply.',
            { targetId, sourceIds },
            'CONFIRMATION_REQUIRED',
          )
        }
        const memory = engine.mergeMemories({
          projectId: pid, targetId, sourceIds, mergedContent, importance: input.importance,
          allowGlobalMutation: input.scope === 'global', actor: agentActor,
        })
        emitAuditEvent({
          source: auditSource,
          action: 'memory.merge',
          objectId: memory.id,
          detail: { projectId: pid, sourceIds },
          env: opts.env,
          dbPath: engine.storage.path,
        })
        return ok(`Merged [${sourceIds.map(id => `#${id}`).join(', ')}] into #${memory.id}.`, { projectId: pid, memory })
      }
      case 'history': {
        if (input.id === undefined) return fail('`id` is required for action "history"', {}, 'INVALID_ARGUMENT')
        const history = engine.getMemoryHistory(input.id, input.limit ?? 50)
        if (!history) return fail(`Memory #${input.id} not found`, { history: null, projectId }, 'NOT_FOUND')
        const lines = [
          `History for #${history.memory.id} [${history.memory.category}] (${history.memory.status}, ${history.revisions.length} revision(s)):`,
          ...history.revisions.map(
            r => `- v${r.version} (#${r.id}) ${r.op} by ${r.actorKind}/${r.actorHarness}${r.actorModel ? ` (${r.actorModel})` : ''}${r.reason ? ` -- ${r.reason}` : ''}`,
          ),
        ]
        if (history.supersededSources.length > 0) {
          lines.push(`Superseded sources: ${history.supersededSources.map(s => `#${s.id}`).join(', ')}`)
        }
        if (history.supersededBy) {
          lines.push(`Superseded by: #${history.supersededBy.id}`)
        }
        if (history.conflictCounterpart) {
          lines.push(`Conflict counterpart: #${history.conflictCounterpart.id}`)
        }
        return ok(lines.join('\n'), { projectId, ...history })
      }
      case 'revert': {
        if (input.id === undefined) return fail('`id` is required for action "revert"', {}, 'INVALID_ARGUMENT')
        const revisionId = input.revision_id ?? input.revisionId
        if (revisionId === undefined) return fail('`revision_id` is required for action "revert"', {}, 'INVALID_ARGUMENT')
        const target = input.revert_target ?? input.revertTarget ?? 'after'
        if (target !== 'before' && target !== 'after') {
          return fail(`Invalid revert_target "${String(target)}". Expected "before" or "after".`, {}, 'INVALID_ARGUMENT')
        }
        const pid = resolveMutationProjectId(engine, input.id, projectId, mutationOpts)
        if (dryRun) {
          return ok(`[dry-run] Would revert memory #${input.id} to revision #${revisionId} (${target}).`, {
            dryRun: true,
            projectId: pid,
            action: 'revert',
            id: input.id,
            revisionId,
            target,
          })
        }
        if (input.confirm === false) {
          return fail(
            'Revert operation refused because confirm was explicitly false; pass confirm: true to apply.',
            { id: input.id, revisionId },
            'CONFIRMATION_REQUIRED',
          )
        }
        const memory = engine.revertMemory({
          id: input.id,
          revisionId,
          target,
          projectId: pid,
          allowGlobalMutation: input.scope === 'global',
          actor: agentActor,
        })
        emitAuditEvent({
          source: auditSource,
          action: 'memory.revert',
          objectId: memory.id,
          detail: { projectId: pid, revisionId, target },
          env: opts.env,
          dbPath: engine.storage.path,
        })
        return ok(`Reverted memory #${memory.id} to revision #${revisionId} (${target}).`, { projectId: pid, memory })
      }
      case 'get': {
        if (input.id === undefined) return fail('`id` is required for action "get"')
        const memory = engine.getMemory(input.id)
        if (memory) {
          const effectiveGetSessionId = sessionId ?? inferRecentSessionIdForProject(engine, memory.projectId, opts.fallbackHarnessSession)
          if (effectiveGetSessionId) engine.addInjectedMemoryIds(effectiveGetSessionId, [memory.id])
        }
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
    const resolvedSearchCtx = explicitAll
      ? { projectId: ALL_PROJECTS_SCOPE, sessionId: input.session_id?.trim() || undefined, ambiguousSessionProjects: undefined }
      : await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const { projectId, sessionId, ambiguousSessionProjects } = resolvedSearchCtx
    const widenedByConcurrency =
      !explicitAll && !hasExplicitScope && input.all_projects !== false && Boolean(ambiguousSessionProjects && ambiguousSessionProjects.length >= 2)
    const allProjects =
      explicitAll
      || widenedByConcurrency
      || (!hasExplicitScope && input.all_projects !== false && projectId === GLOBAL_PROJECT_ID)

    const rawMin = input.min_score ?? input.minScore
    const minScore = resolveMcpMinScore(rawMin !== undefined ? rawMin : input.query.trim().length > 0 ? undefined : 0)
    const sources = input.sources?.filter((s): s is SearchSource => VALID_SEARCH_SOURCES.has(s))
    const throttleEpisodes = !(sources && sources.length === 1 && sources[0] === 'episode')
    const res = await engine.search(
      {
        query: input.query, projectId: allProjects ? ALL_PROJECTS_SCOPE : projectId, allProjects, sessionId,
        sources: sources && sources.length > 0 ? sources : undefined, categories: input.categories,
        from: input.from, to: input.to, limit: input.limit ?? 10,
        ...(minScore !== undefined ? { minScore } : {}),
        ...(throttleEpisodes ? { maxEpisodesPerSession: 1 } : {}),
        includeVisible: input.include_visible === true || input.includeVisible === true,
        recordRetrieval: true,
      },
      signal,
    )
    const scopeNote = widenedByConcurrency
      ? ', scope=all_projects (concurrent sessions)'
      : allProjects
        ? ', scope=all_projects'
        : ''
    const text = res.hits.length === 0
      ? `No hits for "${input.query}" (suppressed visible=${res.suppressedCount}).`
      : [
          `Found ${res.hits.length} hit(s) (suppressed=${res.suppressedCount}, vector=${res.usedVectorSearch}${scopeNote}):`,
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
    const doctor = input.runDoctor === false ? undefined : engine.maintenance.runDoctor({ repair: false })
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
    if (!engine.getConfig().enabled) return fail('Magic Memory is currently disabled.', {}, 'DISABLED')
    const { projectId, sessionId } = await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })
    const dryRun = input.dry_run === true || input.dryRun === true
    if (dryRun) {
      const queueStats = engine.turnQueue.getQueueStats()
      return ok(
        `[dry-run] Would drain turn queue (pending=${queueStats.pending}, claimed=${queueStats.claimed}, failed=${queueStats.failed}) for ${projectId}.`,
        { dryRun: true, projectId, ...(sessionId ? { sessionId } : {}), queueStats },
      )
    }
    const queue = await engine.triggerProcessQueue(input.force ?? true, signal)
    const explicitSessionId = input.session_id?.trim() || undefined
    const session = explicitSessionId && input.extractSession !== false
      ? await engine.triggerExtract(explicitSessionId, signal)
      : undefined
    emitAuditEvent({
      source: opts.auditSource ?? (opts.sourceHarness === 'cli' ? 'cli' : 'mcp'),
      action: 'extract.run',
      objectId: explicitSessionId ?? projectId,
      detail: { projectId, turnsProcessed: queue.turnsProcessed, factsPromoted: queue.factsPromoted },
      env: opts.env,
      dbPath: engine.storage.path,
    })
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
    if (!engine.getConfig().enabled) return fail('Magic Memory is currently disabled.', {}, 'DISABLED')
    const allProjects = input.all_projects === true || input.project_id?.trim() === ALL_PROJECTS_SCOPE
    const projectId = allProjects
      ? ALL_PROJECTS_SCOPE
      : (await resolveToolProjectContext(engine, input, { ...opts, createIfMissing: false })).projectId
    const dryRun = input.dry_run === true || input.dryRun === true
    const taskName = input.task ?? 'curate'
    if (dryRun) {
      const targetProjects = allProjects
        ? engine.listProjects({ includeGlobal: true }).map(p => p.projectId)
        : [projectId]
      const plan = targetProjects.map(pid => ({
        projectId: pid,
        task: taskName,
        backlogCount: engine.computeTaskBacklog(pid, taskName),
      }))
      return ok(
        `[dry-run] Would run Dreamer task "${taskName}" across ${targetProjects.length} project(s).`,
        {
          dryRun: true,
          projectId,
          task: taskName,
          requiresConfirm: allProjects,
          plan,
        },
      )
    }
    if ((allProjects && input.confirm !== true) || input.confirm === false) {
      return fail(
        `Running Dreamer task "${taskName}" across all projects requires explicit confirmation (confirm: true).`,
        { projectId, task: taskName },
        'CONFIRMATION_REQUIRED',
        'Preview backlog with dry_run: true, then re-run ctx_dream with confirm: true.',
      )
    }
    const runs = await engine.triggerDream(projectId, input.task, signal)
    emitAuditEvent({
      source: opts.auditSource ?? (opts.sourceHarness === 'cli' ? 'cli' : 'mcp'),
      action: 'dream.run',
      objectId: projectId,
      detail: { task: taskName, runCount: runs.length },
      env: opts.env,
      dbPath: engine.storage.path,
    })
    const text = runs.length === 0
      ? 'No Dreamer tasks ran (lease busy or no matching tasks).'
      : runs
          .map(r => `- [${r.projectId}] ${r.taskName}: ${r.status} (processed=${r.itemsProcessed}, mutations=${r.mutationsApplied}) -- ${r.summary}`)
          .join('\n')
    return ok(text, { projectId, runs })
  })
}
