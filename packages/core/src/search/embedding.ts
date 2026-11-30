/**
 * Optional remote embedding client (OpenAI-compatible & Native Gemini `embedContent` /
 * `batchEmbedContents` with asymmetric retrieval task conditioning) + Float32Array SQLite BLOB codec
 * + persistent `vector_index_jobs` outbox with exponential backoff retry.
 * Zero native dependencies: uses Node.js built-in `fetch` and in-memory Float32Array cosine math.
 */

import type { EmbeddingConfig } from '../config.js'
import type { MemoryDatabase } from '../storage/database.js'
import { computeContentHash } from './tokenizer.js'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<{
  readonly ok: boolean
  readonly status: number
  readonly statusText?: string
  json(): Promise<unknown>
  text(): Promise<string>
}>

export type EmbeddingTargetKind = 'memory' | 'episode' | 'note'
export type VectorJobOp = 'upsert' | 'delete'
export type EmbedPurpose = 'query' | 'document'

export interface EmbedInputItem {
  readonly text: string
  readonly title?: string
}

export interface StoredEmbeddingRow {
  readonly targetKind: EmbeddingTargetKind
  readonly targetId: number
  readonly providerModel: string
  readonly contentHash: string
  readonly dims: number
  readonly vector: Float32Array
}

export interface VectorDrainResult {
  readonly processed: number
  readonly succeeded: number
  readonly deleted: number
  readonly failed: number
  readonly skipped: boolean
}

const MAX_VECTOR_JOB_ATTEMPTS = 5

export function serializeVector(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice()
}

export function deserializeVector(blob: Uint8Array): Float32Array {
  // Always copy into an aligned ArrayBuffer to avoid misaligned TypedArray views
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4))
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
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
  if (config.apiKey && config.apiKey.trim().length > 0) {
    return config.apiKey.trim()
  }
  if (config.apiKeyEnv && config.apiKeyEnv.trim().length > 0) {
    return (process.env[config.apiKeyEnv.trim()] ?? '').trim()
  }
  return ''
}

export function resolveEmbeddingEndpoint(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  if (trimmed.length === 0) return ''
  if (trimmed.endsWith('/embeddings')) return trimmed
  return `${trimmed}/embeddings`
}

export function normalizeGeminiModelId(rawModel: string): string {
  return rawModel.trim().replace(/^models\//i, '')
}

/**
 * Resolve a native Gemini Embedding REST endpoint (`:embedContent` for single item,
 * `:batchEmbedContents` for multiple items). Accepts bare host/base URLs, `/v1`,
 * `/v1/embeddings`, `/v1beta`, or pre-formatted `:embedContent` URLs cleanly.
 */
export function resolveGeminiEmbedEndpoint(rawEndpoint: string, rawModel: string, batch: boolean): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  const model = normalizeGeminiModelId(rawModel)
  if (trimmed.length === 0 || model.length === 0) return ''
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
  if (root.length === 0) return ''
  return `${root}/v1beta/models/${encodeURIComponent(model)}:${action}`
}

/**
 * Gemini Embedding 2 (`gemini-embedding-2*`) conditions asymmetric retrieval via official
 * text task instruction prefixes rather than the legacy `taskType` parameter alone.
 */
export function usesGemini2TaskPrefixes(rawModel: string): boolean {
  return /^gemini-embedding-2\b/i.test(normalizeGeminiModelId(rawModel))
}

export function formatGeminiInputText(
  item: EmbedInputItem,
  purpose: EmbedPurpose,
  rawModel: string,
): string {
  if (!usesGemini2TaskPrefixes(rawModel)) {
    return item.text
  }
  if (purpose === 'query') {
    return `task: search result | query: ${item.text}`
  }
  const cleanTitle = item.title?.trim()
  return `title: ${cleanTitle && cleanTitle.length > 0 ? cleanTitle : 'none'} | text: ${item.text}`
}

export function providerModelKey(config: Readonly<EmbeddingConfig>): string {
  const model = config.provider === 'gemini' ? normalizeGeminiModelId(config.model) : config.model.trim()
  return `${config.provider}:${model}`
}

export class EmbeddingService {
  private readonly fetchImpl: FetchLike

  constructor(
    private readonly storage: MemoryDatabase,
    fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
  ) {
    this.fetchImpl = fetchImpl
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

  /** Enqueue an upsert or delete job into the persistent `vector_index_jobs` outbox. */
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
             op = excluded.op,
             content_hash = excluded.content_hash,
             status = 'pending',
             attempts = 0,
             next_attempt_at = excluded.next_attempt_at,
             last_error = NULL,
             updated_at = excluded.updated_at`,
        )
        .run(targetKind, targetId, op, contentHash, now, now)
    })
  }

  removeVectorJob(targetKind: EmbeddingTargetKind, targetId: number): void {
    this.storage.transaction(() => {
      this.storage.db
        .prepare('DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?')
        .run(targetKind, targetId)
    })
  }

  countPendingVectorJobs(): number {
    const row = this.storage.db
      .prepare("SELECT COUNT(*) AS cnt FROM vector_index_jobs WHERE status IN ('pending', 'retry')")
      .get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  /**
   * Drain due `vector_index_jobs` outbox rows with batching and exponential backoff on error.
   */
  async drainVectorJobs(
    config: Readonly<EmbeddingConfig>,
    options: {
      readonly batchSize?: number
      readonly maxJobs?: number
      readonly now?: number
      readonly signal?: AbortSignal
    } = {},
  ): Promise<VectorDrainResult> {
    if (!this.isConfigured(config)) {
      return { processed: 0, succeeded: 0, deleted: 0, failed: 0, skipped: true }
    }

    const now = options.now ?? Date.now()
    const batchSize = Math.max(1, Math.min(64, options.batchSize ?? 16))
    const maxJobs = Math.max(1, Math.min(256, options.maxJobs ?? 64))

    const jobs = this.storage.db
      .prepare(
        `SELECT target_kind, target_id, op, content_hash, attempts
         FROM vector_index_jobs
         WHERE status IN ('pending', 'retry') AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, updated_at ASC
         LIMIT ?`,
      )
      .all(now, maxJobs) as {
      target_kind: EmbeddingTargetKind
      target_id: number
      op: VectorJobOp
      content_hash: string
      attempts: number
    }[]

    if (jobs.length === 0) {
      return { processed: 0, succeeded: 0, deleted: 0, failed: 0, skipped: false }
    }

    let processed = 0
    let succeeded = 0
    let deleted = 0
    let failed = 0

    const upsertItems: {
      targetKind: EmbeddingTargetKind
      targetId: number
      contentHash: string
      attempts: number
      text: string
      title?: string
    }[] = []

    for (const job of jobs) {
      if (job.op === 'delete') {
        this.storage.transaction(() => {
          this.storage.db
            .prepare('DELETE FROM memory_embeddings WHERE target_kind = ? AND target_id = ?')
            .run(job.target_kind, job.target_id)
          this.storage.db
            .prepare('DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?')
            .run(job.target_kind, job.target_id)
        })
        processed += 1
        deleted += 1
        continue
      }

      const resolved = this.loadTargetText(job.target_kind, job.target_id)
      if (!resolved) {
        // Target no longer active/exists -> clean outbox & stale vector
        this.storage.transaction(() => {
          this.storage.db
            .prepare('DELETE FROM memory_embeddings WHERE target_kind = ? AND target_id = ?')
            .run(job.target_kind, job.target_id)
          this.storage.db
            .prepare('DELETE FROM vector_index_jobs WHERE target_kind = ? AND target_id = ?')
            .run(job.target_kind, job.target_id)
        })
        processed += 1
        deleted += 1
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
            `UPDATE vector_index_jobs
             SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE target_kind = ? AND target_id = ?`,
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
            )
            processed += 1
            failed += 1
          }
        })
        continue
      }

      for (let j = 0; j < batch.length; j++) {
        const item = batch[j]!
        const vec = vectors[j]!
        const saved = this.saveEmbeddingIfHashMatches(item.targetKind, item.targetId, item.contentHash, config, vec)
        this.removeVectorJob(item.targetKind, item.targetId)
        processed += 1
        if (saved) succeeded += 1
      }
    }

    return { processed, succeeded, deleted, failed, skipped: false }
  }

  private loadTargetText(
    kind: EmbeddingTargetKind,
    id: number,
  ): { text: string; title?: string; contentHash: string } | null {
    if (kind === 'memory') {
      const row = this.storage.db
        .prepare("SELECT category, content, content_hash FROM memories WHERE id = ? AND status = 'active'")
        .get(id) as { category: string; content: string; content_hash: string } | undefined
      return row ? { text: row.content, title: row.category, contentHash: row.content_hash } : null
    }
    if (kind === 'episode') {
      const row = this.storage.db
        .prepare('SELECT title, summary FROM session_episodes WHERE id = ?')
        .get(id) as { title: string; summary: string } | undefined
      return row
        ? { text: `${row.title}\n${row.summary}`, title: row.title, contentHash: computeContentHash(row.summary) }
        : null
    }
    const row = this.storage.db
      .prepare("SELECT title, content FROM notes WHERE id = ? AND status != 'dismissed'")
      .get(id) as { title: string; content: string } | undefined
    return row
      ? { text: `${row.title}\n${row.content}`, title: row.title, contentHash: computeContentHash(row.content) }
      : null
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
      return {
        ok: false,
        latencyMs: 0,
        endpoint,
        model,
        message: 'Embedding provider is currently disabled (off).',
      }
    }
    if (!config.endpoint.trim() || !endpoint) {
      return {
        ok: false,
        latencyMs: 0,
        endpoint,
        model,
        message: 'Embedding endpoint URL is required.',
      }
    }
    if (!model) {
      return {
        ok: false,
        latencyMs: 0,
        endpoint,
        model,
        message: 'Embedding model name is required.',
      }
    }

    const apiKey = resolveEmbeddingApiKey(config)
    const timeoutController = new AbortController()
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`Timed out after ${config.timeoutMs}ms`)),
      config.timeoutMs,
    )
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal

    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      let payload: unknown
      if (isGemini) {
        if (apiKey.length > 0) headers['x-goog-api-key'] = apiKey
        const sampleText = formatGeminiInputText(
          { text: 'Magic Memory embedding connectivity check' },
          'query',
          model,
        )
        payload = {
          model: `models/${model}`,
          content: { parts: [{ text: sampleText }] },
          taskType: 'RETRIEVAL_QUERY',
        }
      } else {
        if (apiKey.length > 0) headers['authorization'] = `Bearer ${apiKey}`
        payload = { model, input: ['Magic Memory embedding connectivity check'] }
      }

      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combinedSignal,
      })
      const latencyMs = Date.now() - startedAt
      if (!response.ok) {
        let detail = ''
        try {
          const text = (await response.text()).slice(0, 220).trim()
          if (text) detail = `: ${text}`
        } catch {
          // Ignore body read error
        }
        return {
          ok: false,
          latencyMs,
          endpoint,
          model,
          message: `HTTP ${response.status} ${response.statusText ?? ''}${detail}`.trim(),
        }
      }

      if (isGemini) {
        const json = (await response.json()) as { embedding?: { values?: unknown } }
        const values = json.embedding?.values
        if (!Array.isArray(values) || values.length === 0) {
          return {
            ok: false,
            latencyMs,
            endpoint,
            model,
            message: 'Response missing valid embedding.values array.',
          }
        }
        const modeHint = usesGemini2TaskPrefixes(model) ? 'Gemini native + task prefix' : 'Gemini native'
        return {
          ok: true,
          latencyMs,
          dims: values.length,
          endpoint,
          model,
          message: `Connected (${modeHint}, ${values.length} dims in ${latencyMs}ms)`,
        }
      }

      const json = (await response.json()) as { data?: Array<{ embedding?: unknown }> }
      const first = Array.isArray(json.data) ? json.data[0] : undefined
      if (!first || !Array.isArray(first.embedding) || first.embedding.length === 0) {
        return {
          ok: false,
          latencyMs,
          endpoint,
          model,
          message: 'Response missing valid data[0].embedding array.',
        }
      }
      return {
        ok: true,
        latencyMs,
        dims: first.embedding.length,
        endpoint,
        model,
        message: `Connected (${first.embedding.length} dims in ${latencyMs}ms)`,
      }
    } catch (err: unknown) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        endpoint,
        model,
        message: err instanceof Error ? err.message : String(err),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async embedTexts(
    texts: readonly string[],
    config: Readonly<EmbeddingConfig>,
    signal?: AbortSignal,
    purpose: EmbedPurpose = 'document',
  ): Promise<Float32Array[] | null> {
    return this.embedItems(
      texts.map(text => ({ text })),
      config,
      { purpose, signal },
    )
  }

  async embedItems(
    items: readonly EmbedInputItem[],
    config: Readonly<EmbeddingConfig>,
    options: {
      readonly purpose?: EmbedPurpose
      readonly signal?: AbortSignal
    } = {},
  ): Promise<Float32Array[] | null> {
    if (!this.isConfigured(config) || items.length === 0) return null
    if (config.provider === 'gemini') {
      return this.embedItemsGemini(items, config, options.purpose ?? 'document', options.signal)
    }
    return this.embedItemsOpenAi(items, config, options.signal)
  }

  private async embedItemsOpenAi(
    items: readonly EmbedInputItem[],
    config: Readonly<EmbeddingConfig>,
    signal?: AbortSignal,
  ): Promise<Float32Array[] | null> {
    const url = resolveEmbeddingEndpoint(config.endpoint)
    const apiKey = resolveEmbeddingApiKey(config)

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error('embedding request timed out')), config.timeoutMs)
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      }
      if (apiKey.length > 0) {
        headers['authorization'] = `Bearer ${apiKey}`
      }
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model.trim(),
          input: items.map(item => item.text),
        }),
        signal: combinedSignal,
      })
      if (!response.ok) {
        return null
      }
      const json = (await response.json()) as {
        data?: Array<{ index?: number; embedding?: unknown }>
      }
      if (!Array.isArray(json.data) || json.data.length !== items.length) {
        return null
      }

      const ordered = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      return parseVectorList(ordered.map(item => item.embedding))
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private async embedItemsGemini(
    items: readonly EmbedInputItem[],
    config: Readonly<EmbeddingConfig>,
    purpose: EmbedPurpose,
    signal?: AbortSignal,
  ): Promise<Float32Array[] | null> {
    const cleanModel = normalizeGeminiModelId(config.model)
    const isBatch = items.length > 1
    const url = resolveGeminiEmbedEndpoint(config.endpoint, cleanModel, isBatch)
    if (!url) return null
    const apiKey = resolveEmbeddingApiKey(config)
    const taskType = purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT'
    const usePrefixes = usesGemini2TaskPrefixes(cleanModel)

    const buildRequest = (item: EmbedInputItem) => {
      const text = formatGeminiInputText(item, purpose, cleanModel)
      const cleanTitle = item.title?.trim()
      return {
        model: `models/${cleanModel}`,
        content: { parts: [{ text }] },
        taskType,
        ...(purpose === 'document' && !usePrefixes && cleanTitle && cleanTitle.length > 0
          ? { title: cleanTitle }
          : {}),
      }
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error('embedding request timed out')), config.timeoutMs)
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      }
      if (apiKey.length > 0) {
        headers['x-goog-api-key'] = apiKey
      }
      const body = isBatch
        ? { requests: items.map(buildRequest) }
        : buildRequest(items[0]!)
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      })
      if (!response.ok) {
        return null
      }

      if (isBatch) {
        const json = (await response.json()) as {
          embeddings?: Array<{ values?: unknown }>
        }
        if (!Array.isArray(json.embeddings) || json.embeddings.length !== items.length) {
          return null
        }
        return parseVectorList(json.embeddings.map(entry => entry.values))
      }

      const json = (await response.json()) as {
        embedding?: { values?: unknown }
      }
      return parseVectorList([json.embedding?.values])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Persist an embedding vector only if the target record's `content_hash` still
   * matches `expectedHash`, preventing stale async responses from overwriting newer text.
   */
  saveEmbeddingIfHashMatches(
    targetKind: EmbeddingTargetKind,
    targetId: number,
    expectedHash: string,
    config: Readonly<EmbeddingConfig>,
    vector: Float32Array,
  ): boolean {
    const modelKey = providerModelKey(config)
    const blob = serializeVector(vector)
    const now = Date.now()

    return this.storage.transaction(() => {
      if (targetKind === 'memory') {
        const row = this.storage.db
          .prepare('SELECT content_hash FROM memories WHERE id = ?')
          .get(targetId) as { content_hash?: string } | undefined
        if (!row || row.content_hash !== expectedHash) {
          return false
        }
      }
      this.storage.db
        .prepare(
          `INSERT INTO memory_embeddings (target_kind, target_id, provider_model, content_hash, dims, vector_blob, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(target_kind, target_id) DO UPDATE SET
             provider_model = excluded.provider_model,
             content_hash = excluded.content_hash,
             dims = excluded.dims,
             vector_blob = excluded.vector_blob,
             updated_at = excluded.updated_at`,
        )
        .run(targetKind, targetId, modelKey, expectedHash, vector.length, blob, now)
      return true
    })
  }

  loadEmbeddingsForKind(
    targetKind: EmbeddingTargetKind,
    config: Readonly<EmbeddingConfig>,
  ): Map<number, Float32Array> {
    const result = new Map<number, Float32Array>()
    if (!this.isConfigured(config)) return result
    const modelKey = providerModelKey(config)
    const rows = this.storage.db
      .prepare('SELECT target_id, vector_blob FROM memory_embeddings WHERE target_kind = ? AND provider_model = ?')
      .all(targetKind, modelKey) as { target_id: number; vector_blob: Uint8Array }[]
    for (const row of rows) {
      if (row.vector_blob && row.vector_blob.byteLength >= 4) {
        result.set(row.target_id, deserializeVector(row.vector_blob))
      }
    }
    return result
  }

  countEmbeddedMemories(projectId?: string): number {
    if (projectId) {
      const row = this.storage.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM memory_embeddings e
           JOIN memories m ON m.id = e.target_id
           WHERE e.target_kind = 'memory' AND m.status = 'active' AND m.project_id = ?`,
        )
        .get(projectId) as { cnt: number }
      return Number(row?.cnt ?? 0)
    }
    const row = this.storage.db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_embeddings WHERE target_kind = 'memory'")
      .get() as { cnt: number }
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
