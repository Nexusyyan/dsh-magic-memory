/**
 * Native Antigravity (AGY) MCP Server & MCP App host (`@magic-memory/plugin-agy`).
 *
 * Exposes:
 * - Model tools: `ctx_memory`, `ctx_search`, `ctx_note`, `ctx_status`, `ctx_extract`, `ctx_dream`
 * - MCP App entrypoint tool: `open_magic_memory` (all args optional, `aux_pane` + `global` entrypoints)
 * - App-only RPC tool: `magic_memory_rpc` (`visibility: ["app"]`) backed by `dispatchMagicMemoryAction()`
 * - UI Resource: `ui://magic-memory/app.html` (`text/html;profile=mcp-app`, `prefersBorder: false`)
 * - Autonomous unref'd background loop (SQLite-lease guarded) draining `turn_queue`,
 *   `vector_index_jobs`, and Dreamer via `HttpOpenAiLlmAdapter`.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  ALL_PROJECTS_SCOPE,
  DREAM_TASK_NAMES,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  MemoryEngine,
  createDefaultLlmAdapter,
  dispatchMagicMemoryAction,
  normalizeCanonicalPath,
  resolveSharedDbPath,
  type AuxiliaryLlmAdapter,
  type DreamTaskName,
  type MemoryCategory,
  type SearchSource,
} from '@magic-memory/core'
import { GLOBAL_DISPLAY_NAME, isPluginInstallRoot } from './project-context.js'
import { AgyBackgroundRunner } from './queue-runner.js'

export const MAGIC_MEMORY_APP_URI = 'ui://magic-memory/app.html'
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'
export const MAGIC_MEMORY_SERVER_NAME = 'magic-memory'
export const MAGIC_MEMORY_SERVER_VERSION = '0.2.0'

export interface CreateMcpServerOptions {
  readonly dbPath?: string
  readonly engine?: MemoryEngine
  readonly llmAdapter?: AuxiliaryLlmAdapter
  readonly appHtmlPath?: string
  readonly appHtmlContent?: string
  readonly enableBackgroundLoop?: boolean
  readonly bgTickIntervalMs?: number
  readonly defaultCwd?: string
  readonly env?: NodeJS.ProcessEnv
}

export interface MagicMemoryMcpHandle {
  readonly server: McpServer
  readonly engine: MemoryEngine
  readonly runner: AgyBackgroundRunner
  readonly dispose: () => Promise<void>
}

const MEMORY_CATEGORY_ENUM = z.enum(MEMORY_CATEGORIES)
const DREAM_TASK_ENUM = z.enum(DREAM_TASK_NAMES)
const SEARCH_SOURCE_ENUM = z.enum(['memory', 'episode', 'note', 'session'])

function loadAppHtml(options: CreateMcpServerOptions): string {
  if (typeof options.appHtmlContent === 'string' && options.appHtmlContent.length > 0) {
    return options.appHtmlContent
  }

  const envOverride = (options.env ?? process.env)['MAGIC_MEMORY_APP_HTML']?.trim()
  if (envOverride && existsSync(envOverride)) {
    return readFileSync(envOverride, 'utf8')
  }

  const defaultPath =
    options.appHtmlPath ?? resolve(dirname(fileURLToPath(import.meta.url)), 'mcp-app.html')
  if (existsSync(defaultPath)) {
    return readFileSync(defaultPath, 'utf8')
  }

  // Fallback dev check when running directly from src/ via tsx/vitest
  const siblingDistPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'mcp-app.html')
  if (existsSync(siblingDistPath)) {
    return readFileSync(siblingDistPath, 'utf8')
  }

  throw new Error(
    `Magic Memory MCP App HTML bundle not found at ${defaultPath}. Run "pnpm --filter @magic-memory/plugin-agy build" first.`,
  )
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

function matchProjectByDisplayName(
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

async function resolveTargetProject(
  engine: MemoryEngine,
  params: { readonly project_id?: string; readonly cwd?: string; readonly session_id?: string },
  defaultCwd: string,
  env: NodeJS.ProcessEnv,
  options: { readonly registerPathIfMissing?: boolean } = {},
): Promise<{ readonly projectId: string; readonly displayName: string; readonly sessionId?: string }> {
  const sessionId = params.session_id?.trim() || undefined

  if (params.project_id && params.project_id.trim().length > 0) {
    const pid = params.project_id.trim()
    if (pid === ALL_PROJECTS_SCOPE) {
      return { projectId: ALL_PROJECTS_SCOPE, displayName: 'All Projects', sessionId }
    }
    if (pid === GLOBAL_PROJECT_ID) {
      return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId }
    }

    const exact = engine.getProject(pid)
    if (exact) {
      return { projectId: exact.projectId, displayName: exact.displayName, sessionId }
    }

    if (looksLikeFilesystemPath(pid)) {
      const expanded = expandHomePath(pid)
      if (isPluginInstallRoot(expanded, env, import.meta.url)) {
        return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId }
      }
      const normPath = normalizeCanonicalPath(expanded)
      const isWinPath = /^[a-z]:\//i.test(normPath)
      const byRoot = engine.listProjects().find(p => {
        if (!p.canonicalRoot) return false
        return isWinPath
          ? p.canonicalRoot.toLowerCase() === normPath.toLowerCase()
          : p.canonicalRoot === normPath
      })
      if (byRoot) {
        return { projectId: byRoot.projectId, displayName: byRoot.displayName, sessionId }
      }
      if (existsSync(expanded)) {
        const resolved = options.registerPathIfMissing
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

    const byName = matchProjectByDisplayName(engine, pid)
    if (byName) {
      return { projectId: byName.projectId, displayName: byName.displayName, sessionId }
    }

    return { projectId: pid, displayName: pid, sessionId }
  }

  if (params.cwd && params.cwd.trim().length > 0) {
    const cwd = params.cwd.trim()
    if (isPluginInstallRoot(cwd, env, import.meta.url)) {
      return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId }
    }
    const resolved = await engine.resolveAndRegisterProject(cwd)
    return { projectId: resolved.projectId, displayName: resolved.displayName, sessionId }
  }

  if (sessionId) {
    const st = engine.getSessionState(sessionId)
    if (st?.projectId) {
      if (st.projectId === GLOBAL_PROJECT_ID) {
        return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId }
      }
      const proj = engine.getProject(st.projectId)
      return { projectId: st.projectId, displayName: proj?.displayName ?? st.projectId, sessionId }
    }
  }

  if (!defaultCwd.trim() || isPluginInstallRoot(defaultCwd, env, import.meta.url)) {
    const latestAgySession = engine.getLatestSessionState({
      sourceHarness: 'agy',
      excludeSubagents: true,
    })
    if (latestAgySession?.projectId) {
      if (latestAgySession.projectId === GLOBAL_PROJECT_ID) {
        return {
          projectId: GLOBAL_PROJECT_ID,
          displayName: GLOBAL_DISPLAY_NAME,
          sessionId: latestAgySession.sessionId,
        }
      }
      const proj = engine.getProject(latestAgySession.projectId)
      if (proj) {
        return {
          projectId: proj.projectId,
          displayName: proj.displayName,
          sessionId: latestAgySession.sessionId,
        }
      }
    }
    return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, sessionId }
  }

  const projects = engine.listProjects()
  if (projects.length > 0) {
    return {
      projectId: projects[0]!.projectId,
      displayName: projects[0]!.displayName,
      sessionId,
    }
  }

  const fallback = await engine.resolveAndRegisterProject(defaultCwd)
  return { projectId: fallback.projectId, displayName: fallback.displayName, sessionId }
}

function resolveMutationProjectId(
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

function jsonTextResult(summary: string, data: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text: summary }],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  }
}

export function createMagicMemoryMcpServer(
  options: CreateMcpServerOptions = {},
): MagicMemoryMcpHandle {
  const env = options.env ?? process.env
  const defaultCwd = options.defaultCwd ?? process.cwd()
  const ownsEngine = !options.engine

  const engine =
    options.engine ??
    new MemoryEngine(
      { dbPath: options.dbPath ?? resolveSharedDbPath(env) },
      { defaultHarness: 'agy', llmAdapter: options.llmAdapter },
    )

  if (!options.llmAdapter && ownsEngine) {
    engine.setLlmAdapter(createDefaultLlmAdapter(() => engine.getConfig().llm))
  }

  const runner = new AgyBackgroundRunner(engine, {
    tickIntervalMs: options.bgTickIntervalMs,
    logger: {
      warn: (msg, ...args) => {
        process.stderr.write(`${msg} ${args.map(String).join(' ')}\n`)
      },
    },
  })

  if (options.enableBackgroundLoop) {
    runner.start()
  }

  const server = new McpServer(
    {
      name: MAGIC_MEMORY_SERVER_NAME,
      version: MAGIC_MEMORY_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  )

  // -- 1. Model Tool: ctx_memory -----------------------------------------------

  server.registerTool(
    'ctx_memory',
    {
      title: 'Manage Project & User Memories',
      description:
        'Create, update, archive (single id or batch ids), restore, merge, inspect, or list durable cross-session memories (PROJECT_RULES, ARCHITECTURE, CONSTRAINTS, CONFIG_VALUES, NAMING, USER_PROFILE). Proactively call update, archive, or merge whenever code changes invalidate an existing [#id] memory or you spot stale, duplicate, cross-project, or ephemeral entries. Never store secrets.',
      inputSchema: {
        action: z.enum(['write', 'update', 'archive', 'restore', 'merge', 'get', 'list']),
        id: z.number().int().positive().optional(),
        ids: z
          .array(z.number().int().positive())
          .max(50)
          .optional()
          .describe('Batch memory ids for action="archive" (up to 50).'),
        targetId: z.number().int().positive().optional(),
        sourceIds: z.array(z.number().int().positive()).optional(),
        category: MEMORY_CATEGORY_ENUM.optional(),
        content: z.string().optional(),
        mergedContent: z.string().optional(),
        scope: z.enum(['project', 'global', 'all']).optional(),
        status: z.enum(['active', 'archived', 'superseded', 'all']).optional(),
        importance: z.number().min(1).max(100).optional(),
        pinned: z.boolean().optional(),
        reason: z.string().optional(),
        backingFiles: z.array(z.string()).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async args => {
      try {
        const hasExplicitTarget = Boolean(args.project_id?.trim() || args.cwd?.trim())
        const { projectId, sessionId } = await resolveTargetProject(engine, args, defaultCwd, env, {
          registerPathIfMissing: args.action === 'write',
        })

        switch (args.action) {
          case 'write': {
            if (!args.content?.trim()) {
              return jsonTextResult('Error: "content" is required for action="write".', { ok: false }, true)
            }
            const scope =
              args.scope === 'global' ||
              args.category === 'USER_PROFILE' ||
              projectId === GLOBAL_PROJECT_ID
                ? 'global'
                : 'project'
            const category: MemoryCategory =
              scope === 'global' ? 'USER_PROFILE' : (args.category ?? 'PROJECT_RULES')
            const res = engine.writeMemory({
              projectId: scope === 'global' ? GLOBAL_PROJECT_ID : projectId,
              category,
              content: args.content,
              importance: args.importance,
              scope,
              pinned: args.pinned,
              backingFiles: args.backingFiles,
              sourceKind: 'agent',
              sourceSessionId: sessionId ?? null,
              sourceHarness: 'agy',
            })
            let summary =
              res.action === 'created'
                ? `Created memory #${res.memory.id} [${res.memory.category}] (importance=${res.memory.importance}).`
                : `Deduplicated into existing memory #${res.memory.id} [${res.memory.category}].`
            if (res.nearDuplicates.length > 0) {
              const dupList = res.nearDuplicates
                .map(d => `#${d.id} (sim=${d.similarity})`)
                .join(', ')
              summary += ` Near-duplicate(s) detected: ${dupList} -- consider ctx_memory(action="merge"|"archive").`
            }
            return jsonTextResult(summary, { ...res, projectId })
          }

          case 'update': {
            if (!args.id) {
              return jsonTextResult('Error: "id" is required for action="update".', { ok: false }, true)
            }
            const effectiveProjectId = resolveMutationProjectId(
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
            return jsonTextResult(`Updated memory #${updated.id} [${updated.category}].`, {
              memory: updated,
              projectId: effectiveProjectId,
            })
          }

          case 'archive': {
            const targetIds = Array.from(
              new Set([
                ...(args.id ? [args.id] : []),
                ...(args.ids ?? []),
              ]),
            )
            if (targetIds.length === 0) {
              return jsonTextResult(
                'Error: "id" or non-empty "ids" is required for action="archive".',
                { ok: false },
                true,
              )
            }
            const reason = args.reason ?? 'archived via MCP ctx_memory'
            const archivedList = targetIds.map(id => {
              const effectiveProjectId = resolveMutationProjectId(
                engine,
                projectId,
                id,
                hasExplicitTarget,
              )
              return engine.archiveMemory(id, effectiveProjectId, reason, args.scope === 'global')
            })
            if (archivedList.length === 1) {
              const archived = archivedList[0]!
              return jsonTextResult(`Archived memory #${archived.id}.`, {
                memory: archived,
                archived: archivedList,
                count: 1,
                projectId: archived.projectId,
              })
            }
            return jsonTextResult(
              `Archived ${archivedList.length} memories: ${archivedList.map(m => `#${m.id}`).join(', ')}.`,
              {
                archived: archivedList,
                count: archivedList.length,
                projectId,
              },
            )
          }

          case 'restore': {
            if (!args.id) {
              return jsonTextResult('Error: "id" is required for action="restore".', { ok: false }, true)
            }
            const effectiveProjectId = resolveMutationProjectId(
              engine,
              projectId,
              args.id,
              hasExplicitTarget,
            )
            const restored = engine.restoreMemory(
              args.id,
              effectiveProjectId,
              args.scope === 'global',
            )
            return jsonTextResult(`Restored memory #${restored.id}.`, {
              memory: restored,
              projectId: effectiveProjectId,
            })
          }

          case 'merge': {
            if (!args.targetId || !args.sourceIds?.length || !args.mergedContent?.trim()) {
              return jsonTextResult(
                'Error: "targetId", non-empty "sourceIds", and "mergedContent" are required for action="merge".',
                { ok: false },
                true,
              )
            }
            const effectiveProjectId = resolveMutationProjectId(
              engine,
              projectId,
              args.targetId,
              hasExplicitTarget,
            )
            const merged = engine.mergeMemories({
              projectId: effectiveProjectId,
              targetId: args.targetId,
              sourceIds: args.sourceIds,
              mergedContent: args.mergedContent,
              importance: args.importance,
              allowGlobalMutation: args.scope === 'global',
            })
            return jsonTextResult(
              `Merged [${args.sourceIds.map(id => `#${id}`).join(', ')}] into #${merged.id}.`,
              { memory: merged, projectId: effectiveProjectId },
            )
          }

          case 'get': {
            if (!args.id) {
              return jsonTextResult('Error: "id" is required for action="get".', { ok: false }, true)
            }
            const memory = engine.getMemory(args.id)
            if (!memory) {
              return jsonTextResult(`Memory #${args.id} not found.`, { memory: null, projectId }, true)
            }
            return jsonTextResult(
              `#${memory.id} [${memory.category}] (${memory.status}, imp=${memory.importance}): ${memory.content}`,
              { memory, projectId },
            )
          }

          case 'list': {
            const memories = engine.listMemories({
              projectId,
              scope: args.scope ?? 'all',
              status: args.status ?? 'active',
              category: args.category,
              limit: args.limit ?? 50,
            })
            const lines =
              memories.length === 0
                ? ['No matching memories found.']
                : memories.map(
                    m =>
                      `- [#${m.id} ${m.category} imp=${m.importance}${m.pinned ? ' PINNED' : ''}] ${m.content}`,
                  )
            return jsonTextResult(lines.join('\n'), { projectId, count: memories.length, memories })
          }
        }
      } catch (err: unknown) {
        return jsonTextResult(
          `ctx_memory error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 2. Model Tool: ctx_search -----------------------------------------------

  server.registerTool(
    'ctx_search',
    {
      title: 'Search Shared Memories & History',
      description:
        'Unified CJK+code FTS5 and optional vector hybrid search across project memories, workspace shared memories, global user profile, session episodes, and notes (default sources: ["memory", "episode", "note"]). Use proactively whenever you need architecture, config, naming, or historical details not preloaded in baseline. Pass all_projects: true (or project_id: "*") in no-project or cross-project tasks to search across all registered projects and global profile. Explicitly pass sources: ["session"] (or include "session") to search raw prior conversation highlights / verbatim quotes.',
      inputSchema: {
        query: z.string(),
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
        includeVisible: z.boolean().optional(),
        all_projects: z
          .boolean()
          .optional()
          .describe(
            'When true (or when project_id is "*"), search memories/episodes/notes across all registered projects and global user profile.',
          ),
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
    async args => {
      try {
        const rawProjectId = args.project_id?.trim()
        const hasExplicitScope = Boolean(rawProjectId || args.cwd?.trim() || args.session_id?.trim())
        const explicitAllProjects = args.all_projects === true || rawProjectId === ALL_PROJECTS_SCOPE
        const { projectId, sessionId } = explicitAllProjects
          ? {
              projectId: ALL_PROJECTS_SCOPE,
              sessionId: args.session_id?.trim() || undefined,
            }
          : await resolveTargetProject(engine, args, defaultCwd, env)
        const allProjects =
          explicitAllProjects ||
          (!hasExplicitScope && args.all_projects !== false && projectId === GLOBAL_PROJECT_ID)
        const minScore = resolveMcpMinScore(
          args.min_score !== undefined
            ? args.min_score
            : args.query.trim().length > 0
              ? undefined
              : 0,
        )
        const res = await engine.search({
          query: args.query,
          projectId: explicitAllProjects ? ALL_PROJECTS_SCOPE : projectId,
          allProjects,
          sessionId,
          sources: args.sources as SearchSource[] | undefined,
          categories: args.categories as MemoryCategory[] | undefined,
          from: args.from,
          to: args.to,
          limit: args.limit ?? 10,
          includeVisible: args.includeVisible ?? false,
          recordRetrieval: true,
        })
        const hits =
          minScore !== undefined ? res.hits.filter(h => h.score >= minScore) : res.hits

        const lines =
          hits.length === 0
            ? [`No hits for "${args.query}" (suppressed visible=${res.suppressedCount}).`]
            : [
                `Found ${hits.length} hit(s) (suppressed=${res.suppressedCount}, vector=${res.usedVectorSearch}${allProjects ? ', scope=all_projects' : ''}):`,
                ...hits.map(h => {
                  const projectTag = h.projectName ? `, project=${h.projectName}` : ''
                  return `- (${h.source} #${h.id}${projectTag}, score=${h.score.toFixed(2)}) ${h.title}: ${h.content.slice(0, 260)}`
                }),
              ]
        return jsonTextResult(lines.join('\n'), {
          projectId: allProjects ? ALL_PROJECTS_SCOPE : projectId,
          allProjects,
          ...res,
          hits,
        })
      } catch (err: unknown) {
        return jsonTextResult(
          `ctx_search error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 3. Model Tool: ctx_note -------------------------------------------------

  server.registerTool(
    'ctx_note',
    {
      title: 'Manage Working Notes',
      description: 'Add, list, read, or dismiss temporary working notes separate from durable project memories.',
      inputSchema: {
        action: z.enum(['add', 'list', 'read', 'dismiss']),
        id: z.number().int().positive().optional(),
        title: z.string().optional(),
        content: z.string().optional(),
        includeDismissed: z.boolean().optional(),
        sessionOnly: z.boolean().optional(),
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async args => {
      try {
        const { projectId, sessionId } = await resolveTargetProject(engine, args, defaultCwd, env, {
          registerPathIfMissing: args.action === 'add',
        })
        switch (args.action) {
          case 'add': {
            if (!args.title?.trim() || !args.content?.trim()) {
              return jsonTextResult('Error: "title" and "content" are required for action="add".', { ok: false }, true)
            }
            const note = engine.addNote({
              projectId,
              sessionId: args.sessionOnly ? (sessionId ?? null) : null,
              title: args.title,
              content: args.content,
            })
            return jsonTextResult(`Added note #${note.id}: ${note.title}`, { note, projectId })
          }

          case 'list': {
            const notes = engine.listNotes(projectId, args.includeDismissed === true)
            const text =
              notes.length === 0
                ? 'No active notes.'
                : notes.map(n => `- [Note #${n.id} (${n.status})] ${n.title}: ${n.content.slice(0, 180)}`).join('\n')
            return jsonTextResult(text, { projectId, count: notes.length, notes })
          }

          case 'read': {
            if (!args.id) {
              return jsonTextResult('Error: "id" is required for action="read".', { ok: false }, true)
            }
            const note = engine.getNote(args.id)
            if (!note) {
              return jsonTextResult(`Note #${args.id} not found.`, { note: null, projectId }, true)
            }
            return jsonTextResult(`# Note #${note.id}: ${note.title}\n\n${note.content}`, { note, projectId })
          }

          case 'dismiss': {
            if (!args.id) {
              return jsonTextResult('Error: "id" is required for action="dismiss".', { ok: false }, true)
            }
            const note = engine.dismissNote(args.id, projectId)
            return jsonTextResult(`Dismissed note #${note.id}.`, { note, projectId })
          }
        }
      } catch (err: unknown) {
        return jsonTextResult(
          `ctx_note error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 4. Model Tool: ctx_status -----------------------------------------------

  server.registerTool(
    'ctx_status',
    {
      title: 'Magic Memory Status & Health',
      description: 'Inspect Magic Memory project stats, shared DB health, Calm-Memory turn queue backlog, and Dreamer schedule.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
        runDoctor: z.boolean().optional(),
      },
    },
    async args => {
      try {
        const { projectId, displayName, sessionId } = await resolveTargetProject(engine, args, defaultCwd, env)
        const overview = engine.getOverview(projectId, sessionId)
        const doctor = args.runDoctor ? engine.runDoctor() : undefined
        const q = overview.queueStats
        const summary = [
          `Magic Memory -- ${displayName} (${projectId})`,
          `- DB: ${overview.dbPath} (schema v${overview.schemaVersion}, ${overview.dbSizeBytes} bytes)`,
          `- Memories: ${overview.activeMemoryCount} active, ${overview.archivedMemoryCount} archived, ${overview.globalProfileCount} global profile`,
          `- Episodes: ${overview.episodeCount} | Active notes: ${overview.activeNoteCount} | Pending observations: ${overview.pendingObservationCount}`,
          q
            ? `- Turn Queue: pending=${q.pending}, claimed=${q.claimed}, processed=${q.processed}, failed=${q.failed} (${q.shouldProcessReason})`
            : null,
          doctor ? `- Doctor: ok=${doctor.ok}, ftsConsistent=${doctor.ftsConsistent}, warnings=${doctor.warnings.length}` : null,
        ]
          .filter(Boolean)
          .join('\n')

        return jsonTextResult(summary, { projectId, overview, ...(doctor ? { doctor } : {}) })
      } catch (err: unknown) {
        return jsonTextResult(
          `ctx_status error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 5. Model Tool: ctx_extract ----------------------------------------------

  server.registerTool(
    'ctx_extract',
    {
      title: 'Drain Turn Queue & Extract Memories',
      description: 'Force immediate processing of pending turns in turn_queue to extract durable memories, session episodes, and user observations.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
        force: z.boolean().optional(),
      },
    },
    async (args, extra) => {
      try {
        const { projectId, sessionId } = await resolveTargetProject(engine, args, defaultCwd, env)
        const result = await runner.processTurnQueue({
          force: args.force ?? true,
          signal: extra.signal,
        })
        const summary = result.skippedReason
          ? `Turn queue skipped (${result.skippedReason}).`
          : `Processed ${result.turnsProcessed} turn(s) in ${result.batchesProcessed} batch(es): promoted=${result.factsPromoted}, deduplicated=${result.factsDeduplicated}, observations=${result.observationsRecorded}, failed=${result.turnsFailed}.`
        return jsonTextResult(summary, {
          projectId,
          ...(sessionId ? { sessionId } : {}),
          ...result,
        })
      } catch (err: unknown) {
        return jsonTextResult(
          `ctx_extract error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 6. Model Tool: ctx_dream ------------------------------------------------

  server.registerTool(
    'ctx_dream',
    {
      title: 'Run Dreamer Maintenance Tasks',
      description:
        'Execute one or all Dreamer background verification & curation tasks (map-memories, verify, curate, classify-memories, retrospective, review-user-memories).',
      inputSchema: {
        task: DREAM_TASK_ENUM.optional(),
        cwd: z.string().optional(),
        project_id: z.string().optional(),
      },
    },
    async (args, extra) => {
      try {
        const { projectId } = await resolveTargetProject(engine, args, defaultCwd, env)
        const runs = await engine.triggerDream(projectId, args.task as DreamTaskName | undefined, extra.signal)
        const summary =
          runs.length === 0
            ? 'No Dreamer tasks ran (lease busy or no matching tasks).'
            : runs
                .map(
                  r =>
                    `- ${r.taskName}: ${r.status} (processed=${r.itemsProcessed}, mutations=${r.mutationsApplied}) -- ${r.summary}`,
                )
                .join('\n')
        return jsonTextResult(summary, { projectId, runs })
      } catch (err: unknown) {
        return jsonTextResult(
          `ctx_dream error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 7. MCP App Entrypoint Tool: open_magic_memory ---------------------------

  server.registerTool(
    'open_magic_memory',
    {
      title: 'Magic Memory',
      description:
        'Open the interactive Magic Memory MCP App dashboard in the side pane or global sidebar to inspect and manage memories, episodes, Dreamer tasks, turn queue, WAL snapshots, and settings.',
      inputSchema: {
        project_id: z.string().optional(),
        cwd: z.string().optional(),
        session_id: z.string().optional(),
        tab: z.enum(['memories', 'episodes', 'dreamer', 'telemetry', 'settings']).optional(),
        view: z.enum(['sidebar', 'page']).optional(),
      },
      _meta: {
        ui: { resourceUri: MAGIC_MEMORY_APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Magic Memory' },
            { type: 'global', title: 'Magic Memory' },
          ],
        },
      },
    },
    async args => {
      try {
        const { projectId, displayName, sessionId } = await resolveTargetProject(engine, args ?? {}, defaultCwd, env)
        const overview = engine.getOverview(projectId, sessionId)
        const summary = `Opened Magic Memory for ${displayName} (${overview.activeMemoryCount} project memories, ${overview.globalProfileCount} global profile items, ${overview.episodeCount} episodes, ${overview.activeNoteCount} notes).`
        return jsonTextResult(summary, {
          projectId,
          projectName: displayName,
          ...(sessionId ? { sessionId } : {}),
          ...(args?.tab ? { initialTab: args.tab } : {}),
          ...(args?.view ? { view: args.view } : {}),
          activeMemoryCount: overview.activeMemoryCount,
          globalProfileCount: overview.globalProfileCount,
          episodeCount: overview.episodeCount,
          activeNoteCount: overview.activeNoteCount,
          pendingQueueCount: overview.queueStats?.pending ?? 0,
        })
      } catch (err: unknown) {
        return jsonTextResult(
          `open_magic_memory error: ${err instanceof Error ? err.message : String(err)}`,
          { ok: false },
          true,
        )
      }
    },
  )

  // -- 8. App-Only RPC Tool: magic_memory_rpc ----------------------------------

  server.registerTool(
    'magic_memory_rpc',
    {
      title: 'Magic Memory UI RPC',
      description: 'Internal app-only JSON RPC endpoint used by the Magic Memory MCP App UI.',
      inputSchema: {
        op: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args, extra) => {
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      extra.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const envelope = await dispatchMagicMemoryAction(
          engine,
          args.op,
          args.payload ?? {},
          controller.signal,
          {
            defaultHarness: 'agy',
            fallbackProjectId: isPluginInstallRoot(defaultCwd, env, import.meta.url)
              ? GLOBAL_PROJECT_ID
              : undefined,
            isIgnoredProjectDir: dir => isPluginInstallRoot(dir, env, import.meta.url),
          },
        )
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(envelope) }],
          structuredContent: envelope as unknown as Record<string, unknown>,
        }
      } finally {
        extra.signal?.removeEventListener('abort', onAbort)
      }
    },
  )

  // -- 9. UI Resource: ui://magic-memory/app.html ------------------------------

  server.registerResource(
    'magic-memory-app',
    MAGIC_MEMORY_APP_URI,
    {
      title: 'Magic Memory Dashboard',
      description:
        'Single-file self-contained MCP App HTML console for Magic Memory (Memories, Episodes & Notes, Dreamer, Telemetry & WAL Snapshots, Settings).',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async uri => {
      const html = loadAppHtml(options)
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: MCP_APP_MIME_TYPE,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
            text: html,
          },
        ],
      }
    },
  )

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    runner.stop()
    try {
      await server.close()
    } catch {
      // Ignore close error on already-closed transport
    }
    if (ownsEngine) {
      engine.dispose()
    }
  }

  return { server, engine, runner, dispose }
}

async function runStdioServer(): Promise<void> {
  const handle = createMagicMemoryMcpServer({
    enableBackgroundLoop: true,
  })
  const transport = new StdioServerTransport()
  await handle.server.connect(transport)

  const shutdown = () => {
    void handle.dispose().finally(() => {
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.stdin.on('close', shutdown)
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isExecutedDirectly()) {
  void runStdioServer().catch(err => {
    process.stderr.write(
      `[magic-memory:mcp-agy] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    )
    process.exit(1)
  })
}
