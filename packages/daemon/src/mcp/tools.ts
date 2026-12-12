/**
 * MCP tool registration (`ctx_memory`, `ctx_search`, `ctx_note`, `ctx_bootstrap`,
 * `ctx_status`, `ctx_extract`, `ctx_dream`) shared by both Streamable HTTP `/mcp`
 * and `magic-memory mcp-stdio`.
 *
 * - Resolves `git:<sha>` project identity from optional `cwd` or explicit `project_id`.
 * - Tags all writes with `sourceHarness: 'mcp'`.
 * - Uses Zod schemas compatible with `@modelcontextprotocol/sdk@1.32+`.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ALL_PROJECTS_SCOPE,
  DREAM_TASK_NAMES,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  STATIC_MEMORY_SYSTEM_PROMPT,
  normalizeCanonicalPath,
  renderBaselinePayload,
  type DreamTaskName,
  type HarnessId,
  type MemoryCategory,
  type MemoryEngine,
  type SearchSource,
} from '@magic-memory/core'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { QueueWorker } from '../worker/queue-worker.js'

export interface RegisterMcpToolsOptions {
  readonly defaultCwd?: string
  readonly sourceHarness?: HarnessId
}

const MEMORY_CATEGORY_ENUM = z.enum(MEMORY_CATEGORIES)
const SEARCH_SOURCE_ENUM = z.enum(['memory', 'episode', 'note', 'session'])
const DREAM_TASK_ENUM = z.enum(DREAM_TASK_NAMES)

function jsonResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

export const DEFAULT_MCP_SEARCH_MIN_SCORE = 0.34

export function resolveMcpMinScore(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_MCP_SEARCH_MIN_SCORE
  }
  const clamped = Math.max(0, Math.min(1, raw))
  return clamped === 0 ? undefined : clamped
}

function looksLikeFilesystemPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    value.startsWith('~\\') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('.\\') ||
    value.startsWith('..\\') ||
    value.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.includes('/') ||
    value.includes('\\')
  )
}

function expandHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homedir(), value.slice(2))
  }
  return value
}

function matchDaemonProjectByDisplayName(
  engine: MemoryEngine,
  queryName: string,
): { readonly projectId: string; readonly displayName: string } | null {
  const lower = queryName.toLowerCase()
  const matches = engine
    .listProjects()
    .filter(p => p.displayName.trim().toLowerCase() === lower)
  if (matches.length === 0) return null
  if (matches.length === 1) {
    return { projectId: matches[0]!.projectId, displayName: matches[0]!.displayName }
  }

  const ranked = matches.map(proj => ({
    proj,
    activeCount: engine.listMemories({
      projectId: proj.projectId,
      scope: 'project',
      status: 'active',
      limit: 500,
    }).length,
    exactCase: proj.displayName.trim() === queryName ? 1 : 0,
  }))
  ranked.sort(
    (a, b) =>
      b.activeCount - a.activeCount ||
      b.exactCase - a.exactCase ||
      b.proj.lastActiveAt - a.proj.lastActiveAt,
  )
  const winner = ranked[0]!.proj
  return { projectId: winner.projectId, displayName: winner.displayName }
}

async function resolveMcpProjectContext(
  engine: MemoryEngine,
  args: { readonly cwd?: string; readonly project_id?: string; readonly session_id?: string },
  defaultCwd?: string,
  options: { readonly createIfMissing?: boolean } = {},
): Promise<{ readonly projectId: string; readonly displayName: string; readonly sessionId?: string }> {
  const sessionId = args.session_id?.trim() || undefined

  if (args.project_id && args.project_id.trim().length > 0) {
    const pid = args.project_id.trim()
    if (pid === ALL_PROJECTS_SCOPE) {
      return {
        projectId: ALL_PROJECTS_SCOPE,
        displayName: 'All Projects',
        sessionId,
      }
    }
    if (pid === GLOBAL_PROJECT_ID) {
      return {
        projectId: GLOBAL_PROJECT_ID,
        displayName: 'Global User Profile',
        sessionId,
      }
    }

    const existing = engine.getProject(pid)
    if (existing) {
      return {
        projectId: existing.projectId,
        displayName: existing.displayName,
        sessionId,
      }
    }

    if (looksLikeFilesystemPath(pid)) {
      const expanded = expandHomePath(pid)
      const normPath = normalizeCanonicalPath(expanded)
      const isWinPath = /^[a-z]:\//i.test(normPath)
      const byRoot = engine.listProjects().find(p => {
        if (!p.canonicalRoot) return false
        return isWinPath
          ? p.canonicalRoot.toLowerCase() === normPath.toLowerCase()
          : p.canonicalRoot === normPath
      })
      if (byRoot) {
        return {
          projectId: byRoot.projectId,
          displayName: byRoot.displayName,
          sessionId,
        }
      }
      if (existsSync(expanded)) {
        const resolved = options.createIfMissing
          ? await engine.resolveAndRegisterProject(expanded)
          : await engine.projectResolver.resolve(expanded)
        const registered = engine.getProject(resolved.projectId)
        return {
          projectId: resolved.projectId,
          displayName: registered?.displayName ?? resolved.displayName,
          sessionId,
        }
      }
    }

    const byName = matchDaemonProjectByDisplayName(engine, pid)
    if (byName) {
      return {
        projectId: byName.projectId,
        displayName: byName.displayName,
        sessionId,
      }
    }

    if (options.createIfMissing) {
      engine.upsertProject(pid, pid, '')
    }
    return {
      projectId: pid,
      displayName: pid,
      sessionId,
    }
  }

  if (args.cwd && args.cwd.trim().length > 0) {
    const resolved = await engine.resolveAndRegisterProject(args.cwd.trim())
    return {
      projectId: resolved.projectId,
      displayName: resolved.displayName,
      sessionId,
    }
  }

  if (sessionId) {
    const state = engine.getSessionState(sessionId)
    if (state?.projectId) {
      const proj = engine.getProject(state.projectId)
      return {
        projectId: state.projectId,
        displayName: proj?.displayName ?? state.projectId,
        sessionId,
      }
    }
  }

  if (defaultCwd && defaultCwd.trim().length > 0) {
    const resolved = await engine.resolveAndRegisterProject(defaultCwd.trim())
    return {
      projectId: resolved.projectId,
      displayName: resolved.displayName,
      sessionId,
    }
  }

  const projects = engine.listProjects()
  if (projects.length > 0) {
    const latest = projects[0]!
    return {
      projectId: latest.projectId,
      displayName: latest.displayName,
      sessionId,
    }
  }

  const fallback = await engine.resolveAndRegisterProject(process.cwd())
  return {
    projectId: fallback.projectId,
    displayName: fallback.displayName,
    sessionId,
  }
}

function resolveDaemonMutationProjectId(
  engine: MemoryEngine,
  fallbackProjectId: string,
  memoryId: number,
  hasExplicitTarget: boolean,
): string {
  if (hasExplicitTarget) return fallbackProjectId
  const existing = engine.getMemory(memoryId)
  if (existing && existing.scope !== 'global') {
    return existing.projectId
  }
  return fallbackProjectId
}

/**
 * Register all 7 Magic Memory MCP tools onto an `McpServer` instance.
 */
export function registerMemoryMcpTools(
  mcpServer: McpServer,
  engine: MemoryEngine,
  worker?: QueueWorker,
  options: RegisterMcpToolsOptions = {},
): void {
  const sourceHarness: HarnessId = options.sourceHarness ?? 'mcp'
  const defaultCwd = options.defaultCwd

  // -- 1. ctx_memory -----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_memory',
    {
      title: 'Manage Magic Memory',
      description: [
        'Manage durable cross-session project memories and global user profile.',
        'Actions: write, update, archive (single id or batch ids), restore, merge, get, list.',
        'Categories: PROJECT_RULES, ARCHITECTURE, CONSTRAINTS, CONFIG_VALUES, NAMING, USER_PROFILE.',
        'Proactively call update, archive, or merge whenever code changes invalidate an existing [#id] memory or you spot stale, duplicate, cross-project, or ephemeral entries.',
        'Store only durable, high-signal facts (never secrets or temporary debug output).',
      ].join(' '),
      inputSchema: {
        action: z.enum(['write', 'update', 'archive', 'restore', 'merge', 'get', 'list']),
        id: z.number().int().positive().optional(),
        ids: z.array(z.number().int().positive()).max(50).optional(),
        source_ids: z.array(z.number().int().positive()).optional(),
        category: MEMORY_CATEGORY_ENUM.optional(),
        content: z.string().optional(),
        scope: z.enum(['project', 'global', 'all']).optional(),
        importance: z.number().int().min(1).max(100).optional(),
        pinned: z.boolean().optional(),
        reason: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async args => {
      try {
        const cfg = engine.getConfig()
        if (!cfg.enabled) {
          return jsonResult({ ok: false, error: 'Magic Memory is currently disabled.' }, true)
        }
        const hasExplicitTarget = Boolean(args.project_id?.trim() || args.cwd?.trim())
        const { projectId, sessionId } = await resolveMcpProjectContext(engine, args, defaultCwd, {
          createIfMissing: args.action === 'write',
        })

        switch (args.action) {
          case 'write': {
            const cat = (args.category ?? (args.scope === 'global' ? 'USER_PROFILE' : 'PROJECT_RULES')) as MemoryCategory
            if (!args.content || args.content.trim().length === 0) {
              return jsonResult({ ok: false, error: '`content` is required for action "write"' }, true)
            }
            const res = engine.writeMemory({
              projectId,
              category: cat,
              content: args.content,
              importance: args.importance,
              scope: args.scope === 'global' || cat === 'USER_PROFILE' ? 'global' : 'project',
              sourceKind: 'agent',
              sourceSessionId: sessionId ?? null,
              sourceHarness,
              pinned: args.pinned,
            })
            return jsonResult({
              ok: true,
              projectId,
              action: res.action,
              memory: res.memory,
              nearDuplicates: res.nearDuplicates,
            })
          }

          case 'update': {
            if (args.id === undefined) {
              return jsonResult({ ok: false, error: '`id` is required for action "update"' }, true)
            }
            const effectiveProjectId = resolveDaemonMutationProjectId(
              engine,
              projectId,
              args.id,
              hasExplicitTarget,
            )
            const updated = engine.updateMemory({
              id: args.id,
              projectId: effectiveProjectId,
              content: args.content,
              category: args.category,
              importance: args.importance,
              pinned: args.pinned,
              allowGlobalMutation: args.scope === 'global',
            })
            return jsonResult({ ok: true, projectId: effectiveProjectId, memory: updated })
          }

          case 'archive': {
            const targetIds = Array.from(
              new Set([
                ...(args.id !== undefined ? [args.id] : []),
                ...(args.ids ?? []),
              ]),
            )
            if (targetIds.length === 0) {
              return jsonResult({ ok: false, error: '`id` or non-empty `ids` is required for action "archive"' }, true)
            }
            const reason = args.reason ?? 'archived via MCP'
            const archivedList = targetIds.map(id => {
              const effectiveProjectId = resolveDaemonMutationProjectId(
                engine,
                projectId,
                id,
                hasExplicitTarget,
              )
              return engine.archiveMemory(id, effectiveProjectId, reason, args.scope === 'global')
            })
            if (archivedList.length === 1) {
              return jsonResult({
                ok: true,
                projectId: archivedList[0]!.projectId,
                memory: archivedList[0],
                archived: archivedList,
                count: 1,
              })
            }
            return jsonResult({ ok: true, projectId, archived: archivedList, count: archivedList.length })
          }

          case 'restore': {
            if (args.id === undefined) {
              return jsonResult({ ok: false, error: '`id` is required for action "restore"' }, true)
            }
            const effectiveProjectId = resolveDaemonMutationProjectId(
              engine,
              projectId,
              args.id,
              hasExplicitTarget,
            )
            const restored = engine.restoreMemory(args.id, effectiveProjectId, args.scope === 'global')
            return jsonResult({ ok: true, projectId: effectiveProjectId, memory: restored })
          }

          case 'merge': {
            if (args.id === undefined || !args.source_ids || args.source_ids.length === 0 || !args.content) {
              return jsonResult(
                { ok: false, error: '`id`, `source_ids`, and `content` are required for action "merge"' },
                true,
              )
            }
            const effectiveProjectId = resolveDaemonMutationProjectId(
              engine,
              projectId,
              args.id,
              hasExplicitTarget,
            )
            const merged = engine.mergeMemories({
              projectId: effectiveProjectId,
              targetId: args.id,
              sourceIds: args.source_ids,
              mergedContent: args.content,
              importance: args.importance,
              allowGlobalMutation: args.scope === 'global',
            })
            return jsonResult({ ok: true, projectId: effectiveProjectId, memory: merged })
          }

          case 'get': {
            if (args.id === undefined) {
              return jsonResult({ ok: false, error: '`id` is required for action "get"' }, true)
            }
            const mem = engine.getMemory(args.id)
            return mem
              ? jsonResult({ ok: true, memory: mem })
              : jsonResult({ ok: false, error: `Memory #${args.id} not found` }, true)
          }

          case 'list': {
            const memories = engine.listMemories({
              projectId,
              scope: args.scope ?? 'all',
              status: 'active',
              category: args.category,
              limit: args.limit ?? 30,
            })
            return jsonResult({ ok: true, projectId, count: memories.length, memories })
          }
        }
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )

  // -- 2. ctx_search -----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_search',
    {
      title: 'Search Magic Memory',
      description: [
        'Unified CJK-aware hybrid search across cross-session project memories, shared workspace constraints,',
        'global user profile, extracted session episodes, and notes (default sources: ["memory", "episode", "note"]).',
        'Use proactively whenever you need architecture, config, naming, or historical details not preloaded in baseline.',
        'Pass all_projects: true (or project_id: "*") to search across all registered projects and global profile.',
        'Explicitly pass sources: ["session"] (or include "session") to search raw prior session highlights / verbatim quotes.',
      ].join(' '),
      inputSchema: {
        query: z.string().min(1),
        sources: z
          .array(SEARCH_SOURCE_ENUM)
          .optional()
          .describe(
            'Sources to query. Defaults to ["memory", "episode", "note"]. Explicitly pass ["session"] (or include "session") when searching raw prior conversation highlights / verbatim quotes.',
          ),
        categories: z.array(MEMORY_CATEGORY_ENUM).optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        min_score: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            'Minimum relevance score floor (0..1). Defaults to 0.34 to filter low-confidence tail noise; pass 0 to disable.',
          ),
        include_visible: z.boolean().optional(),
        all_projects: z.boolean().optional(),
        cwd: z.string().optional(),
        project_id: z
          .string()
          .optional()
          .describe(
            'Project ID (e.g. git:...), registered project display name (case-insensitive), filesystem path, "__global__", or "*" for all projects.',
          ),
        session_id: z.string().optional(),
      },
    },
    async (args, extra) => {
      try {
        const cfg = engine.getConfig()
        if (!cfg.enabled) {
          return jsonResult({ ok: false, error: 'Magic Memory is currently disabled.' }, true)
        }
        const explicitAllProjects = args.all_projects === true || args.project_id?.trim() === ALL_PROJECTS_SCOPE
        const { projectId, sessionId } = explicitAllProjects
          ? { projectId: ALL_PROJECTS_SCOPE, sessionId: args.session_id?.trim() || undefined }
          : await resolveMcpProjectContext(engine, args, defaultCwd)
        const minScore = resolveMcpMinScore(
          args.min_score !== undefined
            ? args.min_score
            : args.query.trim().length > 0
              ? undefined
              : 0,
        )
        const res = await engine.search(
          {
            query: args.query,
            projectId,
            allProjects: explicitAllProjects,
            sessionId,
            sources: args.sources as SearchSource[] | undefined,
            categories: args.categories as MemoryCategory[] | undefined,
            from: args.from,
            to: args.to,
            limit: args.limit ?? 10,
            includeVisible: args.include_visible === true,
            recordRetrieval: true,
          },
          extra.signal,
        )
        const hits =
          minScore !== undefined ? res.hits.filter(h => h.score >= minScore) : res.hits
        return jsonResult({
          ok: true,
          projectId,
          allProjects: explicitAllProjects,
          suppressedCount: res.suppressedCount,
          usedVectorSearch: res.usedVectorSearch,
          totalCandidates: res.totalCandidates,
          hits,
        })
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )

  // -- 3. ctx_note -------------------------------------------------------------
  mcpServer.registerTool(
    'ctx_note',
    {
      title: 'Manage Magic Memory Notes',
      description: 'Store, list, read, or dismiss lightweight working notes for the current project or session.',
      inputSchema: {
        action: z.enum(['add', 'list', 'read', 'dismiss']),
        id: z.number().int().positive().optional(),
        title: z.string().optional(),
        content: z.string().optional(),
        session_only: z.boolean().optional(),
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async args => {
      try {
        const { projectId, sessionId } = await resolveMcpProjectContext(engine, args, defaultCwd, {
          createIfMissing: args.action === 'add',
        })
        switch (args.action) {
          case 'add': {
            if (!args.title || !args.content) {
              return jsonResult({ ok: false, error: '`title` and `content` are required for action "add"' }, true)
            }
            const note = engine.addNote({
              projectId,
              sessionId: args.session_only ? (sessionId ?? null) : null,
              title: args.title,
              content: args.content,
            })
            return jsonResult({ ok: true, projectId, note })
          }
          case 'list': {
            const notes = engine.listNotes(projectId, false)
            return jsonResult({
              ok: true,
              projectId,
              count: notes.length,
              notes: notes.map(n => ({ id: n.id, title: n.title, status: n.status, updatedAt: n.updatedAt })),
            })
          }
          case 'read': {
            if (args.id === undefined) {
              return jsonResult({ ok: false, error: '`id` is required for action "read"' }, true)
            }
            const note = engine.getNote(args.id)
            return note
              ? jsonResult({ ok: true, note })
              : jsonResult({ ok: false, error: `Note #${args.id} not found` }, true)
          }
          case 'dismiss': {
            if (args.id === undefined) {
              return jsonResult({ ok: false, error: '`id` is required for action "dismiss"' }, true)
            }
            const note = engine.dismissNote(args.id, projectId)
            return jsonResult({ ok: true, projectId, note })
          }
        }
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )

  // -- 4. ctx_bootstrap --------------------------------------------------------
  mcpServer.registerTool(
    'ctx_bootstrap',
    {
      title: 'Bootstrap Session Memory Baseline',
      description:
        'Retrieve deterministic KV-cache-stable baseline project memories, shared workspace constraints, global user profile, and active notes for session start or re-anchoring.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async args => {
      try {
        const cfg = engine.getConfig()
        const { projectId, displayName, sessionId } = await resolveMcpProjectContext(engine, args, defaultCwd)
        const baseline = engine.getBaselineMemories(projectId)
        const activeNotes = engine.listNotes(projectId, false)

        const rendered = renderBaselinePayload({
          displayName,
          userProfile: baseline.userProfile,
          projectMemories: baseline.projectMemories,
          workspaceMemories: baseline.workspaceMemories,
          activeNotes,
          userProfileBudgetTokens: cfg.userProfileBudgetTokens,
          baselineBudgetTokens: cfg.baselineBudgetTokens,
        })

        if (sessionId) {
          engine.updateSessionState(sessionId, projectId, false, {
            sourceHarness,
            baselineInjectedAt: Date.now(),
            baselineMaxMemoryId: baseline.maxMemoryId,
            baselineMaxMutationId: baseline.maxMutationId,
            baselineProfileVersion: baseline.profileVersion,
            injectedMemoryIds: rendered?.includedIds ?? [],
            incTotalSteps: 1,
          })
        }

        return jsonResult({
          ok: true,
          projectId,
          displayName,
          systemPrompt: STATIC_MEMORY_SYSTEM_PROMPT,
          baseline: rendered?.text ?? '',
          includedIds: rendered?.includedIds ?? [],
          counts: {
            userProfile: baseline.userProfile.length,
            projectMemories: baseline.projectMemories.length,
            workspaceMemories: baseline.workspaceMemories.length,
            activeNotes: activeNotes.length,
          },
        })
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )

  // -- 5. ctx_status -----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_status',
    {
      title: 'Magic Memory Status & Diagnostics',
      description: 'Inspect memory counts, turn queue status, Dreamer schedule, and SQLite health diagnostics.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async args => {
      try {
        const { projectId, sessionId } = await resolveMcpProjectContext(engine, args, defaultCwd)
        const overview = engine.getOverview(projectId, sessionId)
        const doctor = engine.runDoctor()
        const queue = engine.turnQueue.getQueueStats()
        return jsonResult({
          ok: true,
          projectId,
          overview,
          queue,
          doctor,
        })
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )

  // -- 6. ctx_extract ----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_extract',
    {
      title: 'Run Memory Extraction / Drain Turn Queue',
      description:
        'Drain pending Calm-Memory turns (with optional force override) and/or extract durable memories from a specific session.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
        force: z.boolean().optional(),
      },
    },
    async (args, extra) => {
      try {
        const { projectId, sessionId } = await resolveMcpProjectContext(engine, args, defaultCwd)
        const force = args.force ?? true
        const queueResult = worker
          ? await worker.drain({ force }, extra.signal)
          : await engine.triggerProcessQueue(force, extra.signal)

        let sessionResult = undefined
        if (sessionId) {
          sessionResult = worker
            ? await worker.extractSession(sessionId, extra.signal)
            : await engine.triggerExtract(sessionId, extra.signal)
        }

        return jsonResult({
          ok: true,
          projectId,
          queue: queueResult,
          ...(sessionResult ? { session: sessionResult } : {}),
        })
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )

  // -- 7. ctx_dream ------------------------------------------------------------
  mcpServer.registerTool(
    'ctx_dream',
    {
      title: 'Run Dreamer Self-Maintenance',
      description:
        'Run Dreamer verification, mapping, curation, classification, retrospective, or user-profile promotion tasks for a project.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        task: DREAM_TASK_ENUM.optional(),
      },
    },
    async (args, extra) => {
      try {
        const { projectId } = await resolveMcpProjectContext(engine, args, defaultCwd)
        const taskName = args.task as DreamTaskName | undefined
        const runs = worker
          ? await worker.runDream(projectId, taskName, extra.signal)
          : await engine.triggerDream(projectId, taskName, extra.signal)

        return jsonResult({
          ok: true,
          projectId,
          runs,
        })
      } catch (err: unknown) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )
}
