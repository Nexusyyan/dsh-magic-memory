/**
 * Host-agnostic RPC action dispatcher shared across:
 * - DSH Host Fetch bridge (`/api/dsh-magic-memory`)
 * - Standalone Daemon HTTP Web UI (`/api/magic-memory`)
 * - AGY MCP App tool (`magic_memory_rpc`)
 */

import { isEmbeddingProviderMode } from '../config.js'
import {
  ALL_PROJECTS_SCOPE,
  DREAM_TASK_NAMES,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DreamTaskName,
  type HarnessId,
  type MagicMemorySettingsPatch,
  type MemoryCategory,
  type MemoryStatus,
  type RpcResponseEnvelope,
  type SearchSource,
  type SharedLlmConfig,
} from '../shared/types.js'
import type { MemoryEngine } from './memory-engine.js'

const VALID_CATEGORIES = new Set<string>(MEMORY_CATEGORIES)
const VALID_DREAM_TASKS = new Set<string>(DREAM_TASK_NAMES)

export interface RpcDispatchResolvers {
  /** Optional host hook to map a live sessionId to its project cwd or projectId. */
  readonly resolveProjectCwdForSession?: (sessionId: string) => Promise<string | null> | string | null
  /** Optional fallback projectId when no projects are registered yet (avoids registering process.cwd()). */
  readonly fallbackProjectId?: string
  /** Optional predicate to treat directories such as an AGY plugin install root as global-only. */
  readonly isIgnoredProjectDir?: (dirPath: string) => boolean
  readonly defaultHarness?: HarnessId
}

function ok(value: unknown): RpcResponseEnvelope {
  return { ok: true, value }
}

function fail(code: string, message: string): RpcResponseEnvelope {
  return { ok: false, error: { code, message, details: {} } }
}

function asRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
}

async function resolveProjectFromPayload(
  engine: MemoryEngine,
  body: Record<string, unknown>,
  resolvers?: RpcDispatchResolvers,
): Promise<{ projectId: string; sessionId?: string }> {
  const sessionId = typeof body['sessionId'] === 'string' && body['sessionId'].trim().length > 0
    ? body['sessionId'].trim()
    : undefined

  if (typeof body['projectId'] === 'string' && body['projectId'].trim().length > 0) {
    return { projectId: body['projectId'].trim(), sessionId }
  }

  if (typeof body['cwd'] === 'string' && body['cwd'].trim().length > 0) {
    const cwd = body['cwd'].trim()
    if (resolvers?.isIgnoredProjectDir?.(cwd)) {
      return { projectId: GLOBAL_PROJECT_ID, sessionId }
    }
    const resolved = await engine.resolveAndRegisterProject(cwd)
    return { projectId: resolved.projectId, sessionId }
  }

  if (sessionId) {
    const state = engine.getSessionState(sessionId)
    if (state?.projectId) {
      return { projectId: state.projectId, sessionId }
    }
    if (resolvers?.resolveProjectCwdForSession) {
      const cwd = await resolvers.resolveProjectCwdForSession(sessionId)
      if (cwd && cwd.trim().length > 0) {
        if (resolvers.isIgnoredProjectDir?.(cwd.trim())) {
          return { projectId: GLOBAL_PROJECT_ID, sessionId }
        }
        const resolved = await engine.resolveAndRegisterProject(cwd)
        return { projectId: resolved.projectId, sessionId }
      }
    }
  }

  if (resolvers?.fallbackProjectId === GLOBAL_PROJECT_ID) {
    const latestSession = engine.getLatestSessionState({
      sourceHarness: resolvers.defaultHarness,
      excludeSubagents: true,
    })
    if (latestSession?.projectId) {
      return {
        projectId: latestSession.projectId,
        sessionId: sessionId ?? latestSession.sessionId,
      }
    }
    return { projectId: GLOBAL_PROJECT_ID, sessionId }
  }

  const projects = engine.listProjects()
  if (projects.length > 0) {
    return { projectId: projects[0]!.projectId, sessionId }
  }

  if (resolvers?.fallbackProjectId) {
    return { projectId: resolvers.fallbackProjectId, sessionId }
  }

  if (resolvers?.isIgnoredProjectDir?.(process.cwd())) {
    return { projectId: GLOBAL_PROJECT_ID, sessionId }
  }

  const fallback = await engine.resolveAndRegisterProject(process.cwd())
  return { projectId: fallback.projectId, sessionId }
}

export async function dispatchMagicMemoryAction(
  engine: MemoryEngine,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  extraResolvers?: RpcDispatchResolvers,
): Promise<RpcResponseEnvelope> {
  const body = asRecord(payload)
  const op = endpoint.startsWith('magic-memory/') ? endpoint.slice('magic-memory/'.length) : endpoint

  try {
    switch (op) {
      case 'overview': {
        const { projectId, sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        return ok({
          overview: engine.getOverview(projectId, sessionId),
          projects: engine.listProjects({ includeGlobal: true }),
        })
      }

      case 'memories.list': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const scope = (body['scope'] as 'project' | 'global' | 'all' | undefined) ?? 'all'
        const status = (body['status'] as MemoryStatus | 'all' | undefined) ?? 'active'
        const category = typeof body['category'] === 'string' && VALID_CATEGORIES.has(body['category'])
          ? (body['category'] as MemoryCategory)
          : undefined
        const limit = typeof body['limit'] === 'number' ? body['limit'] : 200
        return ok({
          projectId,
          memories: engine.listMemories({ projectId, scope, status, category, limit }),
        })
      }

      case 'memories.search': {
        const rawProjectId = typeof body['projectId'] === 'string' ? body['projectId'].trim() : ''
        const allProjects = body['allProjects'] === true || rawProjectId === ALL_PROJECTS_SCOPE
        const { projectId, sessionId } =
          rawProjectId === ALL_PROJECTS_SCOPE
            ? {
                projectId: ALL_PROJECTS_SCOPE,
                sessionId:
                  typeof body['sessionId'] === 'string' && body['sessionId'].trim().length > 0
                    ? body['sessionId'].trim()
                    : undefined,
              }
            : await resolveProjectFromPayload(engine, body, extraResolvers)
        const query = typeof body['query'] === 'string' ? body['query'] : ''
        const sources = Array.isArray(body['sources'])
          ? (body['sources'].filter((s): s is SearchSource => typeof s === 'string'))
          : undefined
        const categories = Array.isArray(body['categories'])
          ? (body['categories'].filter((c): c is MemoryCategory => typeof c === 'string' && VALID_CATEGORIES.has(c)))
          : undefined
        const limit = typeof body['limit'] === 'number' ? body['limit'] : 25
        const minScore =
          typeof body['minScore'] === 'number' && Number.isFinite(body['minScore'])
            ? body['minScore']
            : undefined
        const maxEpisodesPerSession =
          typeof body['maxEpisodesPerSession'] === 'number' && Number.isFinite(body['maxEpisodesPerSession'])
            ? body['maxEpisodesPerSession']
            : undefined
        const sameSessionBeforeVisiblePenalty =
          typeof body['sameSessionBeforeVisiblePenalty'] === 'number'
          && Number.isFinite(body['sameSessionBeforeVisiblePenalty'])
            ? body['sameSessionBeforeVisiblePenalty']
            : undefined
        const result = await engine.search(
          {
            query,
            projectId,
            allProjects,
            sessionId,
            sources,
            categories,
            limit,
            includeVisible: true,
            recordRetrieval: false,
            ...(minScore !== undefined ? { minScore } : {}),
            ...(maxEpisodesPerSession !== undefined ? { maxEpisodesPerSession } : {}),
            ...(sameSessionBeforeVisiblePenalty !== undefined ? { sameSessionBeforeVisiblePenalty } : {}),
          },
          signal,
        )
        return ok(result)
      }

      case 'memories.create': {
        const { projectId, sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const content = typeof body['content'] === 'string' ? body['content'] : ''
        const scope = body['scope'] === 'global' ? 'global' : 'project'
        const rawCat = typeof body['category'] === 'string' ? body['category'] : (scope === 'global' ? 'USER_PROFILE' : 'PROJECT_RULES')
        if (!VALID_CATEGORIES.has(rawCat)) {
          return fail('magic-memory/invalid-category', `Invalid category: ${rawCat}`)
        }
        const importance = typeof body['importance'] === 'number' ? body['importance'] : 60
        const pinned = body['pinned'] === true
        const result = engine.writeMemory({
          projectId: scope === 'global' ? GLOBAL_PROJECT_ID : projectId,
          category: rawCat as MemoryCategory,
          content,
          importance,
          scope,
          pinned,
          sourceKind: 'user',
          sourceSessionId: sessionId ?? null,
          sourceHarness: extraResolvers?.defaultHarness,
        })
        return ok(result)
      }

      case 'memories.update': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = Number(body['id'])
        if (!Number.isInteger(id) || id <= 0) {
          return fail('magic-memory/invalid-id', 'Valid memory id is required')
        }
        const updated = engine.updateMemory({
          id,
          projectId,
          content: typeof body['content'] === 'string' ? body['content'] : undefined,
          category: typeof body['category'] === 'string' && VALID_CATEGORIES.has(body['category'])
            ? (body['category'] as MemoryCategory)
            : undefined,
          importance: typeof body['importance'] === 'number' ? body['importance'] : undefined,
          pinned: typeof body['pinned'] === 'boolean' ? body['pinned'] : undefined,
          allowGlobalMutation: true,
        })
        return ok({ memory: updated })
      }

      case 'memories.archive': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = Number(body['id'])
        if (!Number.isInteger(id) || id <= 0) {
          return fail('magic-memory/invalid-id', 'Valid memory id is required')
        }
        const reason = typeof body['reason'] === 'string' ? body['reason'] : 'archived from UI'
        const archived = engine.archiveMemory(id, projectId, reason, true)
        return ok({ memory: archived })
      }

      case 'memories.restore': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = Number(body['id'])
        if (!Number.isInteger(id) || id <= 0) {
          return fail('magic-memory/invalid-id', 'Valid memory id is required')
        }
        const restored = engine.restoreMemory(id, projectId, true)
        return ok({ memory: restored })
      }

      case 'episodes.list': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const limit = typeof body['limit'] === 'number' ? body['limit'] : 40
        return ok({ projectId, episodes: engine.listEpisodes(projectId, limit) })
      }

      case 'notes.list': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const includeDismissed = body['includeDismissed'] === true
        return ok({ projectId, notes: engine.listNotes(projectId, includeDismissed) })
      }

      case 'notes.create': {
        const { projectId, sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const title = typeof body['title'] === 'string' ? body['title'] : ''
        const content = typeof body['content'] === 'string' ? body['content'] : ''
        const note = engine.addNote({
          projectId,
          sessionId: body['sessionOnly'] === true ? (sessionId ?? null) : null,
          title,
          content,
        })
        return ok({ note })
      }

      case 'notes.dismiss': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = Number(body['id'])
        if (!Number.isInteger(id) || id <= 0) {
          return fail('magic-memory/invalid-id', 'Valid note id is required')
        }
        return ok({ note: engine.dismissNote(id, projectId) })
      }

      case 'extract.now': {
        const { sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        if (!sessionId) {
          return fail('magic-memory/no-session', 'Active sessionId is required to run extraction')
        }
        const res = await engine.triggerExtract(sessionId, signal)
        return ok(res)
      }

      case 'dreamer.status': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        return ok({
          enabled: engine.getConfig().dreamer.enabled,
          tasks: engine.getDreamTaskStatuses(projectId),
          recentRuns: engine.listRecentDreamRuns(projectId, 25),
        })
      }

      case 'dreamer.run': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        let taskName: DreamTaskName | undefined
        if (typeof body['taskName'] === 'string' && body['taskName'].trim().length > 0) {
          const candidate = body['taskName'].trim()
          if (!VALID_DREAM_TASKS.has(candidate)) {
            return fail('magic-memory/invalid-task', `Unknown dreamer task: ${candidate}`)
          }
          taskName = candidate as DreamTaskName
        }
        const runs = await engine.triggerDream(projectId, taskName, signal)
        return ok({ runs })
      }

      case 'sync.request': {
        const { projectId, sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        if (!sessionId) {
          return fail('magic-memory/no-session', 'Active sessionId is required to queue sync')
        }
        engine.requestManualSync(sessionId, projectId)
        return ok({ queued: true })
      }

      case 'doctor': {
        return ok(engine.runDoctor())
      }

      case 'export': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const format = body['format'] === 'json' ? 'json' : 'markdown'
        return ok({ format, content: engine.exportSnapshot(projectId, format) })
      }

      case 'snapshots.list': {
        return ok({ snapshots: engine.snapshots.listSnapshots() })
      }

      case 'snapshots.create': {
        const tag = typeof body['tag'] === 'string' && body['tag'].trim().length > 0
          ? body['tag'].trim()
          : 'manual'
        const snapshot = engine.snapshots.createSnapshot(tag)
        return ok({ snapshot })
      }

      case 'snapshots.restore': {
        const filename = typeof body['filename'] === 'string' ? body['filename'].trim() : ''
        if (!filename) {
          return fail('magic-memory/invalid-snapshot', 'Snapshot filename is required')
        }
        const restored = engine.snapshots.restoreSnapshot(filename)
        return ok(restored)
      }

      case 'queue.status': {
        const limit = typeof body['limit'] === 'number' ? body['limit'] : 30
        const projectId = typeof body['projectId'] === 'string' && body['projectId'].trim().length > 0
          ? body['projectId'].trim()
          : undefined
        return ok({
          stats: engine.turnQueue.getQueueStats(),
          recent: engine.turnQueue.getRecentTurns(limit, projectId),
        })
      }

      case 'queue.process': {
        const force = body['force'] === true
        const result = await engine.triggerProcessQueue(force, signal)
        return ok(result)
      }

      case 'queue.requeue': {
        const projectId = typeof body['projectId'] === 'string' && body['projectId'].trim().length > 0
          ? body['projectId'].trim()
          : undefined
        const requeued = engine.turnQueue.requeueFailedTurns(projectId)
        return ok({ requeued })
      }

      case 'settings.get': {
        return ok(await engine.getSettingsState())
      }

      case 'settings.update': {
        const patch = asRecord(body['patch'] ?? body) as MagicMemorySettingsPatch
        return ok(await engine.updateSettings(patch))
      }

      case 'settings.testLlm': {
        const provider = typeof body['provider'] === 'string' ? body['provider'] : ''
        const model = typeof body['model'] === 'string' ? body['model'] : ''
        const llmDraft = body['llm'] && typeof body['llm'] === 'object' && !Array.isArray(body['llm'])
          ? (body['llm'] as Partial<SharedLlmConfig> & { clearApiKey?: boolean })
          : undefined
        return ok(await engine.testLlmRoute({ provider, model, llm: llmDraft }, signal))
      }

      case 'settings.listHttpModels': {
        const llmDraft = body['llm'] && typeof body['llm'] === 'object' && !Array.isArray(body['llm'])
          ? (body['llm'] as Partial<SharedLlmConfig> & { clearApiKey?: boolean })
          : undefined
        return ok(await engine.listHttpModels(llmDraft, signal))
      }

      case 'settings.testEmbedding': {
        const draft = asRecord(body['embedding'] ?? body)
        return ok(
          await engine.testEmbeddingSettings(
            {
              provider: isEmbeddingProviderMode(draft['provider']) ? draft['provider'] : undefined,
              endpoint: typeof draft['endpoint'] === 'string' ? draft['endpoint'] : undefined,
              model: typeof draft['model'] === 'string' ? draft['model'] : undefined,
              apiKey: typeof draft['apiKey'] === 'string' ? draft['apiKey'] : undefined,
              clearApiKey: draft['clearApiKey'] === true,
              apiKeyEnv: typeof draft['apiKeyEnv'] === 'string' ? draft['apiKeyEnv'] : undefined,
              timeoutMs: typeof draft['timeoutMs'] === 'number' ? draft['timeoutMs'] : undefined,
            },
            signal,
          ),
        )
      }

      case 'settings.reindexEmbeddings': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        return ok(await engine.reindexProjectEmbeddings(projectId, signal))
      }

      default:
        return fail('magic-memory/unknown-endpoint', `Unknown Magic Memory RPC endpoint: ${endpoint}`)
    }
  } catch (err: unknown) {
    return fail('magic-memory/error', err instanceof Error ? err.message : String(err))
  }
}
