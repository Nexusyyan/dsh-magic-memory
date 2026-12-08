/**
 * Typed client API caller and pluggable transports for `@magic-memory/ui`:
 * - `createFetchTransport(fetchImpl, route, authToken?)` for DSH exact Fetch route & Daemon Web UI (with optional Bearer token)
 * - `createMcpAppTransport(appLike, toolName)` for AGY MCP App (`callServerTool` with a max-3 in-flight concurrency queue)
 */

import type {
  DoctorCheckResult,
  DreamRunRecord,
  DreamTaskName,
  DreamTaskScheduleState,
  ExtractRunResult,
  MagicMemoryOverview,
  MagicMemorySettingsPatch,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  MemoryStatus,
  NoteRecord,
  ProjectRecord,
  QueueProcessResult,
  SearchSource,
  SessionEpisodeRecord,
  SettingsGetResponse,
  SettingsListHttpModelsResponse,
  SettingsReindexEmbeddingsResponse,
  SettingsTestEmbeddingResponse,
  SettingsTestLlmResponse,
  SnapshotInfo,
  SnapshotRestoreResult,
  TurnQueueItem,
  TurnQueueStats,
  UnifiedSearchResponse,
  WriteMemoryResult,
} from '@magic-memory/core/types'

export const MAGIC_MEMORY_CLIENT_ROUTE = './api/dsh-magic-memory'
export const DEFAULT_MCP_APP_RPC_TOOL = 'magic_memory_rpc'
export const MCP_APP_MAX_CONCURRENCY = 3

export type ApiResponseEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

export type MagicMemoryTransport = (
  op: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ApiResponseEnvelope>

export interface McpAppToolResultLike {
  readonly content?: readonly { readonly type: string; readonly text?: string }[]
  readonly structuredContent?: unknown
  readonly isError?: boolean
}

export interface McpAppLike {
  callServerTool(
    params: { readonly name: string; readonly arguments?: Record<string, unknown> },
    options?: { readonly signal?: AbortSignal },
  ): Promise<McpAppToolResultLike>
}

function isEnvelope(value: unknown): value is ApiResponseEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
  )
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  )
}

export function createFetchTransport(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  route: string = MAGIC_MEMORY_CLIENT_ROUTE,
  authToken?: string,
): MagicMemoryTransport {
  return async (op, payload, signal) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (authToken && authToken.trim().length > 0) {
      headers['authorization'] = `Bearer ${authToken.trim()}`
    }
    const response = await fetchImpl(route, {
      method: 'POST',
      headers,
      body: JSON.stringify({ op, payload }),
      signal,
    })
    if (!response.ok) {
      return {
        ok: false,
        error: {
          code: `http/${response.status}`,
          message: `Magic Memory API request "${op}" failed with HTTP ${response.status}`,
        },
      }
    }
    const json = (await response.json()) as unknown
    if (!isEnvelope(json)) {
      return {
        ok: false,
        error: {
          code: 'magic-memory/invalid-response',
          message: `Magic Memory API returned an unexpected response for "${op}"`,
        },
      }
    }
    return json
  }
}

function parseMcpToolResult(op: string, result: McpAppToolResultLike | null | undefined): ApiResponseEnvelope {
  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      error: {
        code: 'magic-memory/invalid-response',
        message: `MCP App tool returned an empty response for "${op}"`,
      },
    }
  }

  if (isEnvelope(result.structuredContent)) {
    return result.structuredContent
  }

  const textBlock = result.content?.find(
    block => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
  )
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text) as unknown
      if (isEnvelope(parsed)) {
        return parsed
      }
      if (!result.isError) {
        return { ok: true, value: parsed }
      }
    } catch {
      if (result.isError) {
        return {
          ok: false,
          error: {
            code: 'mcp/tool-error',
            message: textBlock.text,
          },
        }
      }
    }
  }

  if (result.isError) {
    return {
      ok: false,
      error: {
        code: 'mcp/tool-error',
        message: textBlock?.text || `MCP App tool call "${op}" returned an error`,
      },
    }
  }

  if (result.structuredContent !== undefined) {
    return { ok: true, value: result.structuredContent }
  }

  return {
    ok: false,
    error: {
      code: 'magic-memory/invalid-response',
      message: `MCP App tool returned an unexpected response for "${op}"`,
    },
  }
}

/**
 * MCP App transport backed by `app.callServerTool` with an internal FIFO concurrency
 * limiter capped at 3 in-flight calls (staying strictly below AGY's hard cap of 4).
 */
export function createMcpAppTransport(
  appLike: McpAppLike,
  toolName: string = DEFAULT_MCP_APP_RPC_TOOL,
  maxConcurrent: number = MCP_APP_MAX_CONCURRENCY,
): MagicMemoryTransport {
  const limit = Math.max(1, Math.min(MCP_APP_MAX_CONCURRENCY, Math.floor(maxConcurrent)))
  let inFlight = 0
  const waitQueue: Array<() => void> = []

  const kickNext = () => {
    while (inFlight < limit && waitQueue.length > 0) {
      const next = waitQueue.shift()
      if (next) next()
    }
  }

  const release = () => {
    inFlight = Math.max(0, inFlight - 1)
    kickNext()
  }

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }
    if (inFlight < limit) {
      inFlight += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = waitQueue.indexOf(grant)
        if (idx >= 0) waitQueue.splice(idx, 1)
        reject(createAbortError())
      }
      const grant = () => {
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted) {
          reject(createAbortError())
          return
        }
        inFlight += 1
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      waitQueue.push(grant)
    })
  }

  return async (op, payload, signal) => {
    await acquire(signal)
    try {
      if (signal?.aborted) {
        throw createAbortError()
      }
      const result = await appLike.callServerTool(
        { name: toolName, arguments: { op, payload } },
        signal ? { signal } : undefined,
      )
      return parseMcpToolResult(op, result)
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw err
      }
      return {
        ok: false,
        error: {
          code: 'mcp/call-failed',
          message: err instanceof Error ? err.message : String(err),
        },
      }
    } finally {
      release()
    }
  }
}

export class MagicMemoryApi {
  private readonly transport: MagicMemoryTransport

  constructor(transport: MagicMemoryTransport = createFetchTransport()) {
    this.transport = transport
  }

  private async invoke<T>(op: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const res = await this.transport(op, payload, signal)
    if (!res.ok) {
      throw new Error(res.error?.message || `RPC ${op} failed (${res.error?.code ?? 'error'})`)
    }
    return res.value as T
  }

  getOverview(params: { projectId?: string; sessionId?: string }, signal?: AbortSignal): Promise<{
    overview: MagicMemoryOverview
    projects: ProjectRecord[]
  }> {
    return this.invoke('overview', params, signal)
  }

  listMemories(
    params: {
      projectId?: string
      scope?: 'project' | 'global' | 'all'
      status?: MemoryStatus | 'all'
      category?: MemoryCategory
      limit?: number
    },
    signal?: AbortSignal,
  ): Promise<{ projectId: string; memories: MemoryRecord[] }> {
    return this.invoke('memories.list', params, signal)
  }

  searchMemories(
    params: {
      projectId?: string
      allProjects?: boolean
      sessionId?: string
      query: string
      sources?: SearchSource[]
      categories?: MemoryCategory[]
      limit?: number
    },
    signal?: AbortSignal,
  ): Promise<UnifiedSearchResponse> {
    return this.invoke('memories.search', params, signal)
  }

  createMemory(
    params: {
      projectId?: string
      sessionId?: string
      category: MemoryCategory
      scope: MemoryScope
      content: string
      importance: number
      pinned: boolean
    },
    signal?: AbortSignal,
  ): Promise<WriteMemoryResult> {
    return this.invoke('memories.create', params, signal)
  }

  updateMemory(
    params: {
      projectId?: string
      id: number
      category?: MemoryCategory
      content?: string
      importance?: number
      pinned?: boolean
    },
    signal?: AbortSignal,
  ): Promise<{ memory: MemoryRecord }> {
    return this.invoke('memories.update', params, signal)
  }

  archiveMemory(params: { projectId?: string; id: number; reason?: string }, signal?: AbortSignal): Promise<{ memory: MemoryRecord }> {
    return this.invoke('memories.archive', params, signal)
  }

  restoreMemory(params: { projectId?: string; id: number }, signal?: AbortSignal): Promise<{ memory: MemoryRecord }> {
    return this.invoke('memories.restore', params, signal)
  }

  listEpisodes(params: { projectId?: string; limit?: number }, signal?: AbortSignal): Promise<{
    projectId: string
    episodes: SessionEpisodeRecord[]
  }> {
    return this.invoke('episodes.list', params, signal)
  }

  listNotes(params: { projectId?: string; includeDismissed?: boolean }, signal?: AbortSignal): Promise<{
    projectId: string
    notes: NoteRecord[]
  }> {
    return this.invoke('notes.list', params, signal)
  }

  createNote(
    params: {
      projectId?: string
      sessionId?: string
      title: string
      content: string
      sessionOnly?: boolean
    },
    signal?: AbortSignal,
  ): Promise<{ note: NoteRecord }> {
    return this.invoke('notes.create', params, signal)
  }

  dismissNote(params: { projectId?: string; id: number }, signal?: AbortSignal): Promise<{ note: NoteRecord }> {
    return this.invoke('notes.dismiss', params, signal)
  }

  extractNow(params: { projectId?: string; sessionId: string }, signal?: AbortSignal): Promise<ExtractRunResult> {
    return this.invoke('extract.now', params, signal)
  }

  getDreamerStatus(params: { projectId?: string }, signal?: AbortSignal): Promise<{
    enabled: boolean
    tasks: DreamTaskScheduleState[]
    recentRuns: DreamRunRecord[]
  }> {
    return this.invoke('dreamer.status', params, signal)
  }

  runDreamer(params: { projectId?: string; taskName?: DreamTaskName }, signal?: AbortSignal): Promise<{
    runs: DreamRunRecord[]
  }> {
    return this.invoke('dreamer.run', params, signal)
  }

  requestSync(params: { projectId?: string; sessionId: string }, signal?: AbortSignal): Promise<{ queued: boolean }> {
    return this.invoke('sync.request', params, signal)
  }

  runDoctor(signal?: AbortSignal): Promise<DoctorCheckResult> {
    return this.invoke('doctor', {}, signal)
  }

  exportSnapshot(params: { projectId?: string; format: 'markdown' | 'json' }, signal?: AbortSignal): Promise<{
    format: 'markdown' | 'json'
    content: string
  }> {
    return this.invoke('export', params, signal)
  }

  listSnapshots(signal?: AbortSignal): Promise<{ snapshots: SnapshotInfo[] }> {
    return this.invoke('snapshots.list', {}, signal)
  }

  createSnapshot(tag?: string, signal?: AbortSignal): Promise<{ snapshot: SnapshotInfo }> {
    return this.invoke('snapshots.create', tag ? { tag } : {}, signal)
  }

  restoreSnapshot(filename: string, signal?: AbortSignal): Promise<SnapshotRestoreResult> {
    return this.invoke('snapshots.restore', { filename }, signal)
  }

  getQueueStatus(
    params: { limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ stats: TurnQueueStats; recent: TurnQueueItem[] }> {
    return this.invoke('queue.status', params, signal)
  }

  processQueue(force?: boolean, signal?: AbortSignal): Promise<QueueProcessResult> {
    return this.invoke('queue.process', force !== undefined ? { force } : {}, signal)
  }

  requeueFailedTurns(signal?: AbortSignal): Promise<{ requeued: number }> {
    return this.invoke('queue.requeue', {}, signal)
  }

  getSettings(signal?: AbortSignal): Promise<SettingsGetResponse> {
    return this.invoke('settings.get', {}, signal)
  }

  updateSettings(patch: MagicMemorySettingsPatch, signal?: AbortSignal): Promise<SettingsGetResponse> {
    return this.invoke('settings.update', { patch }, signal)
  }

  testLlm(
    params: { provider?: string; model?: string; llm?: MagicMemorySettingsPatch['llm'] },
    signal?: AbortSignal,
  ): Promise<SettingsTestLlmResponse> {
    return this.invoke('settings.testLlm', params, signal)
  }

  listHttpModels(
    params: { llm?: MagicMemorySettingsPatch['llm'] } = {},
    signal?: AbortSignal,
  ): Promise<SettingsListHttpModelsResponse> {
    return this.invoke('settings.listHttpModels', params, signal)
  }

  testEmbedding(
    params: {
      provider?: 'off' | 'openai-compatible' | 'gemini'
      endpoint?: string
      model?: string
      apiKey?: string
      clearApiKey?: boolean
      apiKeyEnv?: string
      timeoutMs?: number
    },
    signal?: AbortSignal,
  ): Promise<SettingsTestEmbeddingResponse> {
    return this.invoke('settings.testEmbedding', { embedding: params }, signal)
  }

  reindexEmbeddings(params: { projectId?: string }, signal?: AbortSignal): Promise<SettingsReindexEmbeddingsResponse> {
    return this.invoke('settings.reindexEmbeddings', params, signal)
  }
}
