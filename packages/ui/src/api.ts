/**
 * Typed client API caller and pluggable transports for `@magic-memory/ui`:
 * - `createFetchTransport(fetchImpl, route, authToken?, onUnauthorized?)` for DSH Fetch bridge & Daemon Web UI
 * - `createMcpAppTransport(appLike, toolName)` for AGY MCP App (`callServerTool` with max-3 FIFO queue)
 */

import type {
  ConflictResolutionAction,
  DecisionTelemetrySummary,
  DoctorCheckResult,
  DreamRunRecord,
  DreamTaskName,
  ExtractRunResult,
  MagicMemoryOverview,
  MagicMemorySettingsPatch,
  MemoryCategory,
  MemoryHistoryResponse,
  MemoryRecord,
  MemoryRevisionRecord,
  MemoryScope,
  MemoryStatus,
  MemoryVerificationFilter,
  ProjectRecord,
  QueueProcessResult,
  ResolveConflictResult,
  SearchSource,
  SessionEpisodeRecord,
  SettingsGetResponse,
  SettingsListHttpModelsResponse,
  SettingsReindexEmbeddingsResponse,
  SettingsTestDecisionResponse,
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
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000
export const LONG_FETCH_TIMEOUT_MS = 180_000

const LONG_RPC_OPS = new Set<string>([
  'dreamer.run',
  'settings.reindexEmbeddings',
  'queue.process',
  'extract.now',
])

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

const isEnvelope = (v: unknown): v is ApiResponseEnvelope =>
  typeof v === 'object' && v !== null && typeof (v as { ok?: unknown }).ok === 'boolean'

const fail = (code: string, message: string): ApiResponseEnvelope => ({ ok: false, error: { code, message } })

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('The operation was aborted.', 'AbortError')
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

const isAbortError = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError'

export interface FetchTransportOptions {
  readonly onUnauthorized?: () => void
  readonly timeoutMs?: number
}

function createTimeoutAbortHandle(timeoutMs: number, callerSignal?: AbortSignal): {
  readonly signal: AbortSignal
  readonly cleanup: () => void
} {
  const controller = new AbortController()
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? createAbortError())
  }
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort()
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }
  const timer = setTimeout(() => {
    const timeoutErr = typeof DOMException !== 'undefined'
      ? new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError')
      : Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { name: 'TimeoutError' })
    controller.abort(timeoutErr)
  }, Math.max(50, timeoutMs))

  const cleanup = () => {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
  return { signal: controller.signal, cleanup }
}

export function createFetchTransport(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  route: string = MAGIC_MEMORY_CLIENT_ROUTE,
  authToken?: string,
  onUnauthorized?: (() => void) | FetchTransportOptions,
): MagicMemoryTransport {
  const handleUnauthorized = typeof onUnauthorized === 'function' ? onUnauthorized : onUnauthorized?.onUnauthorized
  const explicitTimeoutMs = typeof onUnauthorized === 'object' && onUnauthorized !== null ? onUnauthorized.timeoutMs : undefined
  return async (op, payload, signal) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (authToken && authToken.trim().length > 0) headers['authorization'] = `Bearer ${authToken.trim()}`
    const normalizedOp = op.startsWith('magic-memory/') ? op.slice('magic-memory/'.length) : op
    const timeoutMs = explicitTimeoutMs ?? (LONG_RPC_OPS.has(normalizedOp) ? LONG_FETCH_TIMEOUT_MS : DEFAULT_FETCH_TIMEOUT_MS)
    const abortHandle = createTimeoutAbortHandle(timeoutMs, signal)
    let res: Response
    try {
      res = await fetchImpl(route, {
        method: 'POST',
        headers,
        body: JSON.stringify({ op, payload }),
        signal: abortHandle.signal,
      })
    } finally {
      abortHandle.cleanup()
    }
    if (!res.ok) {
      if (res.status === 401) {
        try { handleUnauthorized?.() } catch { /* ignore unauthorized callback error */ }
      }
      let code = `http/${res.status}`
      let message = `Magic Memory API request "${op}" failed with HTTP ${res.status}`
      try {
        const errJson = (await res.json()) as unknown
        if (isEnvelope(errJson) && !errJson.ok) {
          if (errJson.error.code) code = errJson.error.code
          if (errJson.error.message) message = errJson.error.message
        } else if (typeof errJson === 'object' && errJson !== null) {
          const errObj = (errJson as { error?: unknown }).error
          if (typeof errObj === 'object' && errObj !== null) {
            const c = (errObj as { code?: unknown }).code
            const m = (errObj as { message?: unknown }).message
            if (typeof c === 'string' && c.trim().length > 0) code = c.trim()
            if (typeof m === 'string' && m.trim().length > 0) message = m.trim()
          } else if (typeof (errJson as { message?: unknown }).message === 'string') {
            const m = (errJson as { message: string }).message.trim()
            if (m.length > 0) message = m
          }
        }
      } catch {
        // Non-JSON error response; keep fallback HTTP message
      }
      return fail(code, message)
    }
    const json = (await res.json()) as unknown
    return isEnvelope(json)
      ? json
      : fail('magic-memory/invalid-response', `Magic Memory API returned an unexpected response for "${op}"`)
  }
}

function parseMcpToolResult(op: string, result: McpAppToolResultLike | null | undefined): ApiResponseEnvelope {
  if (!result || typeof result !== 'object') {
    return fail('magic-memory/invalid-response', `MCP App tool returned an empty response for "${op}"`)
  }
  if (isEnvelope(result.structuredContent)) return result.structuredContent

  const text = result.content?.find(b => b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0)?.text
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown
      if (isEnvelope(parsed)) return parsed
      if (!result.isError) return { ok: true, value: parsed }
    } catch {
      if (result.isError) return fail('mcp/tool-error', text)
    }
  }
  if (result.isError) return fail('mcp/tool-error', text || `MCP App tool call "${op}" returned an error`)
  if (result.structuredContent !== undefined) return { ok: true, value: result.structuredContent }
  return fail('magic-memory/invalid-response', `MCP App tool returned an unexpected response for "${op}"`)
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

  const release = () => {
    inFlight = Math.max(0, inFlight - 1)
    while (inFlight < limit && waitQueue.length > 0) waitQueue.shift()?.()
  }

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(createAbortError())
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
      if (signal?.aborted) throw createAbortError()
      const result = await appLike.callServerTool(
        { name: toolName, arguments: { op, payload } },
        signal ? { signal } : undefined,
      )
      return parseMcpToolResult(op, result)
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err
      return fail('mcp/call-failed', err instanceof Error ? err.message : String(err))
    } finally {
      release()
    }
  }
}

export class MagicMemoryApi {
  constructor(private readonly transport: MagicMemoryTransport = createFetchTransport()) {}

  private async invoke<T>(op: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const res = await this.transport(op, payload, signal)
    if (!res.ok) throw new Error(res.error?.message || `RPC ${op} failed (${res.error?.code ?? 'error'})`)
    return res.value as T
  }

  getOverview(params: { projectId?: string; sessionId?: string }, signal?: AbortSignal) {
    return this.invoke<{ overview: MagicMemoryOverview; projects: ProjectRecord[] }>('overview', params, signal)
  }

  listMemories(
    params: {
      projectId?: string
      scope?: 'project' | 'global' | 'all'
      status?: MemoryStatus | 'all'
      category?: MemoryCategory
      verificationState?: MemoryVerificationFilter
      limit?: number
    },
    signal?: AbortSignal,
  ) {
    return this.invoke<{ projectId: string; memories: MemoryRecord[] }>('memories.list', params, signal)
  }

  searchMemories(
    params: { projectId?: string; allProjects?: boolean; sessionId?: string; query: string; sources?: SearchSource[]; categories?: MemoryCategory[]; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.invoke<UnifiedSearchResponse>('memories.search', params, signal)
  }

  createMemory(
    params: { projectId?: string; sessionId?: string; category: MemoryCategory; scope: MemoryScope; content: string; importance: number; pinned: boolean },
    signal?: AbortSignal,
  ) {
    return this.invoke<WriteMemoryResult>('memories.create', params, signal)
  }

  updateMemory(
    params: { projectId?: string; id: number; category?: MemoryCategory; content?: string; importance?: number; pinned?: boolean },
    signal?: AbortSignal,
  ) {
    return this.invoke<{ memory: MemoryRecord }>('memories.update', params, signal)
  }

  archiveMemory(params: { projectId?: string; id: number; reason?: string }, signal?: AbortSignal) {
    return this.invoke<{ memory: MemoryRecord }>('memories.archive', params, signal)
  }

  restoreMemory(params: { projectId?: string; id: number }, signal?: AbortSignal) {
    return this.invoke<{ memory: MemoryRecord }>('memories.restore', params, signal)
  }

  getMemoryHistory(params: { id: number; limit?: number }, signal?: AbortSignal) {
    return this.invoke<MemoryHistoryResponse>('memories.history', params, signal)
  }

  listRecentRevisions(
    params: { projectId?: string; allProjects?: boolean; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    return this.invoke<{ revisions: MemoryRevisionRecord[] }>('revisions.recent', params, signal)
  }

  revertMemory(
    params: { id: number; revisionId: number; target?: 'before' | 'after'; projectId?: string; reason?: string },
    signal?: AbortSignal,
  ) {
    return this.invoke<{ memory: MemoryRecord }>('memories.revert', params, signal)
  }

  unmergeMemory(params: { id: number; projectId?: string; reason?: string }, signal?: AbortSignal) {
    return this.invoke<{ memory: MemoryRecord }>('memories.unmerge', params, signal)
  }

  resolveConflict(
    params: { id: number; resolution: ConflictResolutionAction; projectId?: string; reason?: string },
    signal?: AbortSignal,
  ) {
    return this.invoke<ResolveConflictResult>('memories.resolveConflict', params, signal)
  }

  listEpisodes(params: { projectId?: string; limit?: number }, signal?: AbortSignal) {
    return this.invoke<{ projectId: string; episodes: SessionEpisodeRecord[] }>('episodes.list', params, signal)
  }

  extractNow(params: { projectId?: string; sessionId: string }, signal?: AbortSignal) {
    return this.invoke<ExtractRunResult>('extract.now', params, signal)
  }

  runDreamer(params: { projectId?: string; allProjects?: boolean; taskName?: DreamTaskName }, signal?: AbortSignal) {
    return this.invoke<{ runs: DreamRunRecord[] }>('dreamer.run', params, signal)
  }

  runDoctor(signal?: AbortSignal) {
    return this.invoke<DoctorCheckResult>('doctor', {}, signal)
  }

  exportSnapshot(params: { projectId?: string; format: 'markdown' | 'json' }, signal?: AbortSignal) {
    return this.invoke<{ format: 'markdown' | 'json'; content: string }>('export', params, signal)
  }

  listSnapshots(signal?: AbortSignal) {
    return this.invoke<{ snapshots: SnapshotInfo[] }>('snapshots.list', {}, signal)
  }

  createSnapshot(tag?: string, signal?: AbortSignal) {
    return this.invoke<{ snapshot: SnapshotInfo }>('snapshots.create', tag ? { tag } : {}, signal)
  }

  restoreSnapshot(filename: string, signal?: AbortSignal) {
    return this.invoke<SnapshotRestoreResult>('snapshots.restore', { filename }, signal)
  }

  getQueueStatus(params: { limit?: number } = {}, signal?: AbortSignal) {
    return this.invoke<{ stats: TurnQueueStats; recent: TurnQueueItem[] }>('queue.status', params, signal)
  }

  processQueue(force?: boolean, signal?: AbortSignal) {
    return this.invoke<QueueProcessResult>('queue.process', force !== undefined ? { force } : {}, signal)
  }

  requeueFailedTurns(signal?: AbortSignal) {
    return this.invoke<{ requeued: number }>('queue.requeue', {}, signal)
  }

  getDecisionStats(params: { windowHours?: number } = {}, signal?: AbortSignal) {
    return this.invoke<DecisionTelemetrySummary>('decision.stats', params, signal)
  }

  getSettings(signal?: AbortSignal) {
    return this.invoke<SettingsGetResponse>('settings.get', {}, signal)
  }

  updateSettings(patch: MagicMemorySettingsPatch, signal?: AbortSignal) {
    return this.invoke<SettingsGetResponse>('settings.update', { patch }, signal)
  }

  testLlm(params: { provider?: string; model?: string; llm?: MagicMemorySettingsPatch['llm'] }, signal?: AbortSignal) {
    return this.invoke<SettingsTestLlmResponse>('settings.testLlm', params, signal)
  }

  listHttpModels(params: { llm?: MagicMemorySettingsPatch['llm'] } = {}, signal?: AbortSignal) {
    return this.invoke<SettingsListHttpModelsResponse>('settings.listHttpModels', params, signal)
  }

  testEmbedding(params: NonNullable<MagicMemorySettingsPatch['embedding']>, signal?: AbortSignal) {
    return this.invoke<SettingsTestEmbeddingResponse>('settings.testEmbedding', { embedding: params }, signal)
  }

  testDecision(
    params: {
      decision: NonNullable<MagicMemorySettingsPatch['decision']>
      embedding?: MagicMemorySettingsPatch['embedding']
    },
    signal?: AbortSignal,
  ) {
    return this.invoke<SettingsTestDecisionResponse>('settings.testDecision', params, signal)
  }

  reindexEmbeddings(params: { projectId?: string }, signal?: AbortSignal) {
    return this.invoke<SettingsReindexEmbeddingsResponse>('settings.reindexEmbeddings', params, signal)
  }
}
