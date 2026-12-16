/**
 * Host-agnostic RPC action dispatcher shared across:
 * - DSH Host Fetch bridge (`/api/dsh-magic-memory`)
 * - Standalone Daemon HTTP Web UI (`/api/magic-memory`)
 * - AGY MCP App tool (`magic_memory_rpc`)
 */

import {
  ALL_PROJECTS_SCOPE,
  DREAM_TASK_NAMES,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DecisionConfig,
  type DreamTaskName,
  type EmbeddingConfig,
  type HarnessId,
  type MagicMemorySettingsPatch,
  type MemoryCategory,
  type MemoryStatus,
  type RpcResponseEnvelope,
  type SearchSource,
  type SharedLlmConfig,
} from '../shared/types.js'
import { summarizeDecisionEventLog } from '../search/decision.js'
import type { MemoryEngine } from './memory-engine.js'

const VALID_CATEGORIES = new Set<string>(MEMORY_CATEGORIES)
const VALID_DREAM_TASKS = new Set<string>(DREAM_TASK_NAMES)
const VALID_SEARCH_SOURCES = new Set<string>(['memory', 'episode', 'session'])

export interface RpcDispatchResolvers {
  readonly resolveProjectCwdForSession?: (sessionId: string) => Promise<string | null> | string | null
  readonly fallbackProjectId?: string
  readonly isIgnoredProjectDir?: (dirPath: string) => boolean
  readonly defaultHarness?: HarnessId
}

const ok = (value: unknown): RpcResponseEnvelope => ({ ok: true, value })
const fail = (code: string, message: string): RpcResponseEnvelope => ({ ok: false, error: { code, message, details: {} } })
const asRecord = (p: unknown): Record<string, unknown> => (typeof p === 'object' && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : {})
const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const finiteNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const parsePositiveIntId = (v: unknown): number | null => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null)
const asLlmDraft = (v: unknown) =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Partial<SharedLlmConfig> & { clearApiKey?: boolean }) : undefined

async function resolveProjectFromPayload(
  engine: MemoryEngine,
  body: Record<string, unknown>,
  resolvers?: RpcDispatchResolvers,
): Promise<{ projectId: string; sessionId?: string }> {
  const sessionId = nonEmptyStr(body['sessionId'])
  const directProjectId = nonEmptyStr(body['projectId'])
  if (directProjectId) return { projectId: directProjectId, sessionId }

  const cwd = nonEmptyStr(body['cwd'])
  if (cwd) {
    if (resolvers?.isIgnoredProjectDir?.(cwd)) return { projectId: GLOBAL_PROJECT_ID, sessionId }
    return { projectId: (await engine.resolveAndRegisterProject(cwd)).projectId, sessionId }
  }

  if (sessionId) {
    const state = engine.getSessionState(sessionId)
    if (state?.projectId) return { projectId: state.projectId, sessionId }
    const sessCwd = (await resolvers?.resolveProjectCwdForSession?.(sessionId))?.trim()
    if (sessCwd) {
      if (resolvers?.isIgnoredProjectDir?.(sessCwd)) return { projectId: GLOBAL_PROJECT_ID, sessionId }
      return { projectId: (await engine.resolveAndRegisterProject(sessCwd)).projectId, sessionId }
    }
  }

  if (resolvers?.fallbackProjectId === GLOBAL_PROJECT_ID) {
    const latest = engine.getLatestSessionState({ sourceHarness: resolvers.defaultHarness, excludeSubagents: true })
    if (latest?.projectId) return { projectId: latest.projectId, sessionId: sessionId ?? latest.sessionId }
    return { projectId: GLOBAL_PROJECT_ID, sessionId }
  }

  const projects = engine.listProjects()
  if (projects.length > 0) return { projectId: projects[0]!.projectId, sessionId }
  if (resolvers?.fallbackProjectId) return { projectId: resolvers.fallbackProjectId, sessionId }
  if (resolvers?.isIgnoredProjectDir?.(process.cwd())) return { projectId: GLOBAL_PROJECT_ID, sessionId }
  return { projectId: (await engine.resolveAndRegisterProject(process.cwd())).projectId, sessionId }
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
        return ok({ overview: engine.getOverview(projectId, sessionId), projects: engine.listProjects({ includeGlobal: true }) })
      }
      case 'memories.list': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const category = typeof body['category'] === 'string' && VALID_CATEGORIES.has(body['category'])
          ? (body['category'] as MemoryCategory) : undefined
        return ok({
          projectId,
          memories: engine.listMemories({
            projectId,
            scope: (body['scope'] as 'project' | 'global' | 'all' | undefined) ?? 'all',
            status: (body['status'] as MemoryStatus | 'all' | undefined) ?? 'active',
            category,
            limit: typeof body['limit'] === 'number' ? body['limit'] : 200,
          }),
        })
      }
      case 'memories.search': {
        const rawProjectId = nonEmptyStr(body['projectId']) ?? ''
        const allProjects = body['allProjects'] === true || rawProjectId === ALL_PROJECTS_SCOPE
        const { projectId, sessionId } = rawProjectId === ALL_PROJECTS_SCOPE
          ? { projectId: ALL_PROJECTS_SCOPE, sessionId: nonEmptyStr(body['sessionId']) }
          : await resolveProjectFromPayload(engine, body, extraResolvers)
        const sources = Array.isArray(body['sources'])
          ? body['sources'].filter((s): s is SearchSource => typeof s === 'string' && VALID_SEARCH_SOURCES.has(s)) : undefined
        const categories = Array.isArray(body['categories'])
          ? body['categories'].filter((c): c is MemoryCategory => typeof c === 'string' && VALID_CATEGORIES.has(c)) : undefined
        const minScore = finiteNum(body['minScore'])
        const maxEpisodesPerSession = finiteNum(body['maxEpisodesPerSession'])
        const sameSessionBeforeVisiblePenalty = finiteNum(body['sameSessionBeforeVisiblePenalty'])
        return ok(await engine.search({
          query: typeof body['query'] === 'string' ? body['query'] : '',
          projectId, allProjects, sessionId, sources, categories,
          limit: typeof body['limit'] === 'number' ? body['limit'] : 25,
          includeVisible: true, recordRetrieval: false,
          ...(minScore !== undefined ? { minScore } : {}),
          ...(maxEpisodesPerSession !== undefined ? { maxEpisodesPerSession } : {}),
          ...(sameSessionBeforeVisiblePenalty !== undefined ? { sameSessionBeforeVisiblePenalty } : {}),
        }, signal))
      }
      case 'memories.create': {
        const { projectId, sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const scope = body['scope'] === 'global' ? 'global' : 'project'
        const rawCat = typeof body['category'] === 'string' ? body['category'] : (scope === 'global' ? 'USER_PROFILE' : 'PROJECT_RULES')
        if (!VALID_CATEGORIES.has(rawCat)) return fail('magic-memory/invalid-category', `Invalid category: ${rawCat}`)
        return ok(engine.writeMemory({
          projectId: scope === 'global' ? GLOBAL_PROJECT_ID : projectId,
          category: rawCat as MemoryCategory,
          content: typeof body['content'] === 'string' ? body['content'] : '',
          importance: typeof body['importance'] === 'number' ? body['importance'] : 60,
          scope, pinned: body['pinned'] === true, sourceKind: 'user',
          sourceSessionId: sessionId ?? null, sourceHarness: extraResolvers?.defaultHarness,
        }))
      }
      case 'memories.update': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = parsePositiveIntId(body['id'])
        if (id === null) return fail('magic-memory/invalid-id', 'Valid memory id is required')
        return ok({
          memory: engine.updateMemory({
            id, projectId, allowGlobalMutation: true,
            content: typeof body['content'] === 'string' ? body['content'] : undefined,
            category: typeof body['category'] === 'string' && VALID_CATEGORIES.has(body['category']) ? (body['category'] as MemoryCategory) : undefined,
            importance: typeof body['importance'] === 'number' ? body['importance'] : undefined,
            pinned: typeof body['pinned'] === 'boolean' ? body['pinned'] : undefined,
          }),
        })
      }
      case 'memories.archive': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = parsePositiveIntId(body['id'])
        if (id === null) return fail('magic-memory/invalid-id', 'Valid memory id is required')
        return ok({ memory: engine.archiveMemory(id, projectId, typeof body['reason'] === 'string' ? body['reason'] : 'archived from UI', true) })
      }
      case 'memories.restore': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const id = parsePositiveIntId(body['id'])
        if (id === null) return fail('magic-memory/invalid-id', 'Valid memory id is required')
        return ok({ memory: engine.restoreMemory(id, projectId, true) })
      }
      case 'episodes.list': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        return ok({ projectId, episodes: engine.listEpisodes(projectId, typeof body['limit'] === 'number' ? body['limit'] : 40) })
      }
      case 'extract.now': {
        const { sessionId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        if (!sessionId) return fail('magic-memory/no-session', 'Active sessionId is required to run extraction')
        return ok(await engine.triggerExtract(sessionId, signal))
      }
      case 'dreamer.run': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const rawTask = nonEmptyStr(body['taskName'])
        if (rawTask && !VALID_DREAM_TASKS.has(rawTask)) return fail('magic-memory/invalid-task', `Unknown dreamer task: ${rawTask}`)
        return ok({ runs: await engine.triggerDream(projectId, rawTask as DreamTaskName | undefined, signal) })
      }
      case 'doctor':
        return ok(engine.runDoctor())
      case 'export': {
        const { projectId } = await resolveProjectFromPayload(engine, body, extraResolvers)
        const format = body['format'] === 'json' ? 'json' : 'markdown'
        return ok({ format, content: engine.exportSnapshot(projectId, format) })
      }
      case 'snapshots.list':
        return ok({ snapshots: engine.snapshots.listSnapshots() })
      case 'snapshots.create':
        return ok({ snapshot: engine.snapshots.createSnapshot(nonEmptyStr(body['tag']) ?? 'manual') })
      case 'snapshots.restore': {
        const filename = nonEmptyStr(body['filename'])
        if (!filename) return fail('magic-memory/invalid-snapshot', 'Snapshot filename is required')
        return ok(engine.snapshots.restoreSnapshot(filename))
      }
      case 'queue.status':
        return ok({
          stats: engine.turnQueue.getQueueStats(),
          recent: engine.turnQueue.getRecentTurns(typeof body['limit'] === 'number' ? body['limit'] : 30, nonEmptyStr(body['projectId'])),
        })
      case 'queue.process':
        return ok(await engine.triggerProcessQueue(body['force'] === true, signal))
      case 'queue.requeue':
        return ok({ requeued: engine.turnQueue.requeueFailedTurns(nonEmptyStr(body['projectId'])) })
      case 'decision.stats': {
        const rawHours = finiteNum(body['windowHours'])
        const windowHours = rawHours !== undefined ? Math.max(1, Math.min(168, Math.round(rawHours))) : 24
        return ok(summarizeDecisionEventLog({ windowHours, mode: engine.getConfig().decision.mode }))
      }
      case 'settings.get':
        return ok(await engine.getSettingsState())
      case 'settings.update':
        return ok(await engine.updateSettings(asRecord(body['patch'] ?? body) as MagicMemorySettingsPatch))
      case 'settings.testLlm':
        return ok(await engine.testLlmRoute({
          provider: typeof body['provider'] === 'string' ? body['provider'] : '',
          model: typeof body['model'] === 'string' ? body['model'] : '',
          llm: asLlmDraft(body['llm']),
        }, signal))
      case 'settings.listHttpModels':
        return ok(await engine.listHttpModels(asLlmDraft(body['llm']), signal))
      case 'settings.testEmbedding':
        return ok(await engine.testEmbeddingSettings(asRecord(body['embedding'] ?? body) as Partial<EmbeddingConfig> & { clearApiKey?: boolean }, signal))
      case 'settings.testDecision': {
        const decDraft = asRecord(body['decision'] ?? body) as Partial<DecisionConfig> & { clearApiKey?: boolean }
        const embRaw = body['embedding']
        const embDraft = typeof embRaw === 'object' && embRaw !== null && !Array.isArray(embRaw)
          ? (embRaw as Partial<EmbeddingConfig> & { clearApiKey?: boolean })
          : undefined
        return ok(await engine.testDecisionSettings(decDraft, signal, embDraft))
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
