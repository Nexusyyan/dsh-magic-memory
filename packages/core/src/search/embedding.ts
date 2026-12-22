/**
 * Optional remote embedding client (OpenAI-compatible & Native Gemini `embedContent` /
 * `batchEmbedContents` with asymmetric retrieval task conditioning) + Float32Array SQLite BLOB codec
 * + persistent `vector_index_jobs` outbox with exponential backoff retry.
 */

import type { EmbeddingConfig } from '../config.js'
import type { MemoryDatabase } from '../storage/database.js'
import { computeContentHash } from './tokenizer.js'
import { InMemoryVectorIndex } from './vector-index.js'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<{
  readonly ok: boolean
  readonly status: number
  readonly statusText?: string
  json(): Promise<unknown>
  text(): Promise<string>
}>

export type EmbeddingTargetKind = 'memory' | 'episode'
export type VectorJobOp = 'upsert' | 'delete'
export type EmbedPurpose = 'query' | 'document'

export interface EmbedInputItem {
  readonly text: string
  readonly title?: string
}

export interface StoredEmbeddingVector {
  readonly providerModel: string
  readonly vector: Float32Array
}

export interface VectorDrainResult {
  readonly processed: number
  readonly succeeded: number
  readonly deleted: number
  readonly failed: number
  readonly skipped: boolean
}

type EmbedRequestOutcome =
  | { readonly ok: true; readonly vectors: Float32Array[]; readonly endpoint: string; readonly model: string }
  | { readonly ok: false; readonly error: string; readonly endpoint: string; readonly model: string }

const MAX_VECTOR_JOB_ATTEMPTS = 5
const CONNECTIVITY_PROBE_TEXT = 'Magic Memory embedding connectivity check'
const QUERY_EMBED_CACHE_MAX = 256
const QUERY_EMBED_CACHE_TTL_MS = 10 * 60_000

interface QueryEmbedCacheEntry {
  readonly vector: Float32Array
  readonly expiresAt: number
}

export function serializeVector(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice()
}

export function deserializeVector(blob: Uint8Array): Float32Array {
  // Always copy into a 4-byte aligned ArrayBuffer to avoid misaligned TypedArray views
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4))
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = a.length
  if (len === 0 || len !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  const end4 = len & ~3
  let i = 0
  for (; i < end4; i += 4) {
    const a0 = a[i]!
    const b0 = b[i]!
    const a1 = a[i + 1]!
    const b1 = b[i + 1]!
    const a2 = a[i + 2]!
    const b2 = b[i + 2]!
    const a3 = a[i + 3]!
    const b3 = b[i + 3]!
    dot += a0 * b0 + a1 * b1 + a2 * b2 + a3 * b3
    normA += a0 * a0 + a1 * a1 + a2 * a2 + a3 * a3
    normB += b0 * b0 + b1 * b1 + b2 * b2 + b3 * b3
  }
  for (; i < len; i++) {
    const va = a[i]!
    const vb = b[i]!
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (denom === 0 || !Number.isFinite(denom)) return 0
  return Math.max(0, Math.min(1, dot / denom))
}

export function resolveEmbeddingApiKey(config: Readonly<EmbeddingConfig>): string {
  if (config.apiKey?.trim()) return config.apiKey.trim()
  if (config.apiKeyEnv?.trim()) return (process.env[config.apiKeyEnv.trim()] ?? '').trim()
  return ''
}

export function resolveEmbeddingEndpoint(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/embeddings') ? trimmed : `${trimmed}/embeddings`
}

export function normalizeGeminiModelId(rawModel: string): string {
  return rawModel.trim().replace(/^models\//i, '')
}

/** Resolve native Gemini Embedding REST endpoint (`:embedContent` or `:batchEmbedContents`). */
export function resolveGeminiEmbedEndpoint(rawEndpoint: string, rawModel: string, batch: boolean): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  const model = normalizeGeminiModelId(rawModel)
  if (!trimmed || !model) return ''
  const action = batch ? 'batchEmbedContents' : 'embedContent'
  if (/:(?:embedContent|batchEmbedContents)$/i.test(trimmed)) {
    return trimmed.replace(/:(?:embedContent|batchEmbedContents)$/i, `:${action}`)
  }
  const root = trimmed
    .replace(/\/v1\/embeddings$/i, '')
    .replace(/\/embeddings$/i, '')
    .replace(/\/v1beta$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '')
  return root ? `${root}/v1beta/models/${encodeURIComponent(model)}:${action}` : ''
}

export function usesGemini2TaskPrefixes(rawModel: string): boolean {
  return /^gemini-embedding-2\b/i.test(normalizeGeminiModelId(rawModel))
}

export function formatGeminiInputText(item: EmbedInputItem, purpose: EmbedPurpose, rawModel: string): string {
  if (!usesGemini2TaskPrefixes(rawModel)) return item.text
  if (purpose === 'query') return `task: search result | query: ${item.text}`
  const title = item.title?.trim()
  return `title: ${title || 'none'} | text: ${item.text}`
}

export function providerModelKey(config: Readonly<EmbeddingConfig>): string {
  const model = config.provider === 'gemini' ? normalizeGeminiModelId(config.model) : config.model.trim()
  return `${config.provider}:${model}`
}

export class EmbeddingService {
  readonly vectorIndex: InMemoryVectorIndex
  private readonly fetchImpl: FetchLike
  private readonly queryCache = new Map<string, QueryEmbedCacheEntry>()

  constructor(
    private readonly storage: MemoryDatabase,
    fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
  ) {
    this.fetchImpl = fetchImpl
    this.vectorIndex = new InMemoryVectorIndex(storage)
  }

  clearQueryCache(): void {
    this.queryCache.clear()
  }

  isConfigured(config: Readonly<EmbeddingConfig>): boolean {
    if (config.provider === 'openai-compatible') {
      return resolveEmbeddingEndpoint(config.endpoint).length > 0 && config.model.trim().length > 0
    }
    if (config.provider === 'gemini') {
      return resolveGeminiEmbedEndpoint(config.endpoint, config.model, false).length > 0
    }
    return false
  }

  enqueueVectorJob(
    targetKind: EmbeddingTargetKind,
    targetId: number,
    contentHash: string,
    op: VectorJobOp = 'upsert',
    now: number = Date.now(),
  ): void {
    this.storage.transaction(() => {
      this.storage.db
        .prepare(
          `INSERT INTO vector_index_jobs (
             target_kind, target_id, op, content_hash, status, attempts, next_attempt_at, last_error, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, ?)
           ON CONFLICT(target_kind, target_id) DO UPDATE SET
             op = excluded.op, content_hash = excluded.content_hash, status = 'pending',
             attempts = 0, next_attempt_at = excluded.next_attempt_at, last_error = NULL, updated_at = excluded.updated_at`,
        )
        .run(targetKind, targetId, op, contentHash, now, now)
    })
  }

  removeVectorJob(targetKind: EmbeddingTargetKind, targetId: number, expectedHash?: string): void {
    this.storage.transaction(() => {
      if (expectedHash !== undefined) {
        this.storage.db
          .prepare('DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ? AND content_hash = ?')
          .run(targetKind, targetId, expectedHash)
      } else {
        this.storage.db
          .prepare('DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?')
          .run(targetKind, targetId)
      }
    })
  }

  countPendingVectorJobs(): number {
    const row = this.storage.db
      .prepare("SELECT COUNT(*) AS cnt FROM vector_index_jobs WHERE status IN ('pending', 'retry')")
      .get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  async drainVectorJobs(
    config: Readonly<EmbeddingConfig>,
    options: { readonly batchSize?: number; readonly maxJobs?: number; readonly now?: number; readonly signal?: AbortSignal } = {},
  ): Promise<VectorDrainResult> {
    if (!this.isConfigured(config)) {
      return { processed: 0, succeeded: 0, deleted: 0, failed: 0, skipped: true }
    }
    const now = options.now ?? Date.now()
    const batchSize = Math.max(1, Math.min(64, options.batchSize ?? 16))
    const maxJobs = Math.max(1, Math.min(256, options.maxJobs ?? 64))

    const jobs = this.storage.db
      .prepare(
        `SELECT target_kind, target_id, op, content_hash, attempts FROM vector_index_jobs
         WHERE status IN ('pending', 'retry') AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, updated_at ASC LIMIT ?`,
      )
      .all(now, maxJobs) as {
      target_kind: EmbeddingTargetKind
      target_id: number
      op: VectorJobOp
      content_hash: string
      attempts: number
    }[]
    if (jobs.length === 0) return { processed: 0, succeeded: 0, deleted: 0, failed: 0, skipped: false }

    let processed = 0
    let succeeded = 0
    let deleted = 0
    let failed = 0

    const deleteJobs: { targetKind: EmbeddingTargetKind; targetId: number; op: VectorJobOp; contentHash: string }[] = []
    const upsertItems: {
      targetKind: EmbeddingTargetKind
      targetId: number
      contentHash: string
      attempts: number
      text: string
      title?: string
    }[] = []

    for (const job of jobs) {
      const resolved = job.op === 'delete' ? null : this.loadTargetText(job.target_kind, job.target_id)
      if (!resolved) {
        deleteJobs.push({ targetKind: job.target_kind, targetId: job.target_id, op: job.op, contentHash: job.content_hash })
        continue
      }
      upsertItems.push({
        targetKind: job.target_kind,
        targetId: job.target_id,
        contentHash: resolved.contentHash,
        attempts: job.attempts,
        text: resolved.text,
        title: resolved.title,
      })
    }

    if (deleteJobs.length > 0) {
      this.storage.transaction(() => {
        const delEmb = this.storage.db.prepare('DELETE FROM memory_embeddings WHERE target_kind = ? AND target_id = ?')
        const delJob = this.storage.db.prepare(
          'DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ? AND op = ? AND content_hash = ?',
        )
        for (const job of deleteJobs) {
          delEmb.run(job.targetKind, job.targetId)
          delJob.run(job.targetKind, job.targetId, job.op, job.contentHash)
          processed += 1
          deleted += 1
        }
      })
      this.vectorIndex.invalidate()
    }

    for (let i = 0; i < upsertItems.length; i += batchSize) {
      if (options.signal?.aborted || this.storage.isClosed()) break
      const batch = upsertItems.slice(i, i + batchSize)
      const vectors = await this.embedItems(
        batch.map(b => ({ text: b.text, title: b.title })),
        config,
        { purpose: 'document', signal: options.signal },
      )
      const finishNow = Date.now()

      if (!vectors || vectors.length !== batch.length) {
        this.storage.transaction(() => {
          const failStmt = this.storage.db.prepare(
            `UPDATE vector_index_jobs SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE target_kind = ? AND target_id = ? AND op = 'upsert' AND content_hash = ?`,
          )
          for (const item of batch) {
            const nextAttempts = item.attempts + 1
            const nextStatus = nextAttempts >= MAX_VECTOR_JOB_ATTEMPTS ? 'failed' : 'retry'
            const backoffMs = Math.min(3_600_000, 15_000 * 2 ** (nextAttempts - 1))
            failStmt.run(
              nextStatus,
              nextAttempts,
              finishNow + backoffMs,
              'Embedding API returned no vectors or mismatched batch length',
              finishNow,
              item.targetKind,
              item.targetId,
              item.contentHash,
            )
            processed += 1
            failed += 1
          }
        })
        continue
      }

      // Single batch transaction + hash-guarded delete prevents losing concurrent edit/archive jobs.
      this.storage.transaction(() => {
        const delJob = this.storage.db.prepare(
          "DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ? AND op = 'upsert' AND content_hash = ?",
        )
        for (let j = 0; j < batch.length; j++) {
          const item = batch[j]!
          const saved = this.saveEmbeddingIfHashMatchesInTx(
            item.targetKind,
            item.targetId,
            item.contentHash,
            config,
            vectors[j]!,
            finishNow,
          )
          delJob.run(item.targetKind, item.targetId, item.contentHash)
          processed += 1
          if (saved) succeeded += 1
        }
      })
    }

    return { processed, succeeded, deleted, failed, skipped: false }
  }

  private loadTargetText(kind: EmbeddingTargetKind, id: number): { text: string; title?: string; contentHash: string } | null {
    if (kind === 'memory') {
      const row = this.storage.db
        .prepare("SELECT category, content, content_hash FROM memories WHERE id = ? AND status = 'active'")
        .get(id) as { category: string; content: string; content_hash: string } | undefined
      return row ? { text: row.content, title: row.category, contentHash: row.content_hash } : null
    }
    const row = this.storage.db
      .prepare('SELECT title, summary FROM session_episodes WHERE id = ?')
      .get(id) as { title: string; summary: string } | undefined
    return row ? { text: `${row.title}\n${row.summary}`, title: row.title, contentHash: computeContentHash(row.summary) } : null
  }

  async testConnectivity(
    config: Readonly<EmbeddingConfig>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; dims?: number; endpoint: string; model: string; message: string }> {
    const startedAt = Date.now()
    const isGemini = config.provider === 'gemini'
    const model = isGemini ? normalizeGeminiModelId(config.model) : config.model.trim()
    const endpoint = isGemini
      ? resolveGeminiEmbedEndpoint(config.endpoint, model, false)
      : resolveEmbeddingEndpoint(config.endpoint)

    if (config.provider === 'off') {
      return { ok: false, latencyMs: 0, endpoint, model, message: 'Embedding provider is currently disabled (off).' }
    }
    if (!config.endpoint.trim() || !endpoint) {
      return { ok: false, latencyMs: 0, endpoint, model, message: 'Embedding endpoint URL is required.' }
    }
    if (!model) {
      return { ok: false, latencyMs: 0, endpoint, model, message: 'Embedding model name is required.' }
    }

    const res = await this.requestEmbeddings([{ text: CONNECTIVITY_PROBE_TEXT }], config, 'query', signal)
    const latencyMs = Date.now() - startedAt
    if (!res.ok) {
      return { ok: false, latencyMs, endpoint: res.endpoint, model: res.model, message: res.error }
    }
    const dims = res.vectors[0]!.length
    const hint = isGemini
      ? `${usesGemini2TaskPrefixes(res.model) ? 'Gemini native + task prefix' : 'Gemini native'}, `
      : ''
    return {
      ok: true,
      latencyMs,
      dims,
      endpoint: res.endpoint,
      model: res.model,
      message: `Connected (${hint}${dims} dims in ${latencyMs}ms)`,
    }
  }

  async embedItems(
    items: readonly EmbedInputItem[],
    config: Readonly<EmbeddingConfig>,
    options: { readonly purpose?: EmbedPurpose; readonly signal?: AbortSignal; readonly bypassCache?: boolean } = {},
  ): Promise<Float32Array[] | null> {
    if (!this.isConfigured(config) || items.length === 0) return null
    const purpose = options.purpose ?? 'document'
    const cacheable = purpose === 'query' && items.length === 1 && options.bypassCache !== true
    let cacheKey = ''
    if (cacheable) {
      const normalizedEndpoint = config.endpoint.trim().replace(/\/+$/, '')
      cacheKey = `${providerModelKey(config)}\0${normalizedEndpoint}\0${items[0]!.text}`
      const hit = this.queryCache.get(cacheKey)
      if (hit) {
        if (hit.expiresAt > Date.now()) {
          // Refresh LRU order
          this.queryCache.delete(cacheKey)
          this.queryCache.set(cacheKey, hit)
          return [hit.vector]
        }
        this.queryCache.delete(cacheKey)
      }
    }

    const res = await this.requestEmbeddings(items, config, purpose, options.signal)
    if (!res.ok) return null

    if (cacheable && res.vectors[0]) {
      if (this.queryCache.size >= QUERY_EMBED_CACHE_MAX) {
        const oldestKey = this.queryCache.keys().next().value
        if (oldestKey !== undefined) this.queryCache.delete(oldestKey)
      }
      this.queryCache.set(cacheKey, {
        vector: res.vectors[0],
        expiresAt: Date.now() + QUERY_EMBED_CACHE_TTL_MS,
      })
    }
    return res.vectors
  }

  private async postJsonWithTimeout(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly error: string }> {
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal
    let onAbort: (() => void) | null = null
    try {
      const abortPromise = new Promise<never>((_, reject) => {
        const fail = () => {
          const reason = combinedSignal.reason
          reject(reason instanceof Error ? reason : new Error(String(reason || `Timed out after ${timeoutMs}ms`)))
        }
        if (combinedSignal.aborted) {
          fail()
          return
        }
        onAbort = fail
        combinedSignal.addEventListener('abort', fail, { once: true })
      })
      const fetchPromise = this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      })
      void fetchPromise.catch(() => undefined)
      const response = await Promise.race([fetchPromise, abortPromise])
      if (!response.ok) {
        let detail = ''
        try {
          const text = (await response.text()).slice(0, 220).trim()
          if (text) detail = `: ${text}`
        } catch {
          // Ignore body read error
        }
        return { ok: false, error: `HTTP ${response.status} ${response.statusText ?? ''}${detail}`.trim() }
      }
      const jsonPromise = response.json()
      void jsonPromise.catch(() => undefined)
      return { ok: true, json: await Promise.race([jsonPromise, abortPromise]) }
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      clearTimeout(timer)
      if (onAbort) combinedSignal.removeEventListener('abort', onAbort)
    }
  }

  private async requestEmbeddings(
    items: readonly EmbedInputItem[],
    config: Readonly<EmbeddingConfig>,
    purpose: EmbedPurpose,
    signal?: AbortSignal,
  ): Promise<EmbedRequestOutcome> {
    const isGemini = config.provider === 'gemini'
    const isBatch = items.length > 1
    const model = isGemini ? normalizeGeminiModelId(config.model) : config.model.trim()
    const endpoint = isGemini
      ? resolveGeminiEmbedEndpoint(config.endpoint, model, isBatch)
      : resolveEmbeddingEndpoint(config.endpoint)
    if (!endpoint || !model) {
      return { ok: false, error: 'Embedding provider is not configured.', endpoint, model }
    }

    const apiKey = resolveEmbeddingApiKey(config)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    let payload: unknown

    if (isGemini) {
      if (apiKey) headers['x-goog-api-key'] = apiKey
      const taskType = purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT'
      const usePrefixes = usesGemini2TaskPrefixes(model)
      const buildReq = (item: EmbedInputItem) => {
        const cleanTitle = item.title?.trim()
        return {
          model: `models/${model}`,
          content: { parts: [{ text: formatGeminiInputText(item, purpose, model) }] },
          taskType,
          ...(purpose === 'document' && !usePrefixes && cleanTitle ? { title: cleanTitle } : {}),
        }
      }
      payload = isBatch ? { requests: items.map(buildReq) } : buildReq(items[0]!)
    } else {
      if (apiKey) headers['authorization'] = `Bearer ${apiKey}`
      payload = { model, input: items.map(item => item.text) }
    }

    const http = await this.postJsonWithTimeout(endpoint, headers, payload, config.timeoutMs, signal)
    if (!http.ok) return { ok: false, error: http.error, endpoint, model }

    let rawVectors: unknown[] | null = null
    let missingMsg = 'Response missing valid data[0].embedding array.'
    if (isGemini) {
      if (isBatch) {
        const json = http.json as { embeddings?: Array<{ values?: unknown }> }
        missingMsg = 'Response missing valid embeddings array.'
        if (Array.isArray(json.embeddings) && json.embeddings.length === items.length) {
          rawVectors = json.embeddings.map(e => e.values)
        }
      } else {
        const json = http.json as { embedding?: { values?: unknown } }
        missingMsg = 'Response missing valid embedding.values array.'
        if (json.embedding?.values !== undefined) rawVectors = [json.embedding.values]
      }
    } else {
      const json = http.json as { data?: Array<{ index?: number; embedding?: unknown }> }
      if (Array.isArray(json.data) && json.data.length === items.length) {
        rawVectors = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(e => e.embedding)
      }
    }

    const vectors = rawVectors ? parseVectorList(rawVectors) : null
    if (!vectors || vectors.length !== items.length) {
      return { ok: false, error: missingMsg, endpoint, model }
    }
    return { ok: true, vectors, endpoint, model }
  }

  saveEmbeddingIfHashMatches(
    targetKind: EmbeddingTargetKind,
    targetId: number,
    expectedHash: string,
    config: Readonly<EmbeddingConfig>,
    vector: Float32Array,
  ): boolean {
    return this.storage.transaction(() =>
      this.saveEmbeddingIfHashMatchesInTx(targetKind, targetId, expectedHash, config, vector, Date.now()),
    )
  }

  private saveEmbeddingIfHashMatchesInTx(
    targetKind: EmbeddingTargetKind,
    targetId: number,
    expectedHash: string,
    config: Readonly<EmbeddingConfig>,
    vector: Float32Array,
    now: number,
  ): boolean {
    if (targetKind === 'memory') {
      const row = this.storage.db
        .prepare("SELECT content_hash FROM memories WHERE id = ? AND status = 'active'")
        .get(targetId) as { content_hash?: string } | undefined
      if (!row || row.content_hash !== expectedHash) return false
    }
    this.storage.db
      .prepare(
        `INSERT INTO memory_embeddings (target_kind, target_id, provider_model, content_hash, dims, vector_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_kind, target_id) DO UPDATE SET
           provider_model = excluded.provider_model, content_hash = excluded.content_hash,
           dims = excluded.dims, vector_blob = excluded.vector_blob, updated_at = excluded.updated_at`,
      )
      .run(targetKind, targetId, providerModelKey(config), expectedHash, vector.length, serializeVector(vector), now)
    this.vectorIndex.invalidate(targetKind)
    return true
  }

  loadEmbeddingsForKind(targetKind: EmbeddingTargetKind, config: Readonly<EmbeddingConfig>): Map<number, Float32Array> {
    const result = new Map<number, Float32Array>()
    if (!this.isConfigured(config)) return result
    const rows = this.storage.db
      .prepare('SELECT target_id, vector_blob FROM memory_embeddings WHERE target_kind = ? AND provider_model = ?')
      .all(targetKind, providerModelKey(config)) as { target_id: number; vector_blob: Uint8Array }[]
    for (const row of rows) {
      if (row.vector_blob && row.vector_blob.byteLength >= 4) {
        result.set(row.target_id, deserializeVector(row.vector_blob))
      }
    }
    return result
  }

  loadEmbeddingsByIds(targetKind: EmbeddingTargetKind, ids: readonly number[]): Map<number, StoredEmbeddingVector> {
    const result = new Map<number, StoredEmbeddingVector>()
    if (ids.length === 0) return result
    const ph = ids.map(() => '?').join(', ')
    const rows = this.storage.db
      .prepare(`SELECT target_id, provider_model, vector_blob FROM memory_embeddings WHERE target_kind = ? AND target_id IN (${ph})`)
      .all(targetKind, ...ids) as { target_id: number; provider_model: string; vector_blob: Uint8Array }[]
    for (const row of rows) {
      if (row.vector_blob && row.vector_blob.byteLength >= 4) {
        result.set(row.target_id, { providerModel: row.provider_model, vector: deserializeVector(row.vector_blob) })
      }
    }
    return result
  }

  countEmbeddedMemories(projectId?: string): number {
    const row = (
      projectId
        ? this.storage.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM memory_embeddings e
               JOIN memories m ON m.id = e.target_id
               WHERE e.target_kind = 'memory' AND m.status = 'active' AND m.project_id = ?`,
            )
            .get(projectId)
        : this.storage.db
            .prepare("SELECT COUNT(*) AS cnt FROM memory_embeddings WHERE target_kind = 'memory'")
            .get()
    ) as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }
}

function parseVectorList(rawList: readonly unknown[]): Float32Array[] | null {
  if (rawList.length === 0) return null
  const vectors: Float32Array[] = []
  let expectedDims = -1
  for (const raw of rawList) {
    if (!Array.isArray(raw) || raw.length === 0) return null
    const vec = new Float32Array(raw.length)
    for (let i = 0; i < raw.length; i++) {
      const val = Number(raw[i])
      if (!Number.isFinite(val)) return null
      vec[i] = val
    }
    if (expectedDims === -1) expectedDims = vec.length
    else if (vec.length !== expectedDims) return null
    vectors.push(vec)
  }
  return vectors
}
