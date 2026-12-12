/**
 * Tool-free OpenAI-compatible HTTP LLM adapter (`POST /chat/completions` + `GET /models`).
 * Enforces zero tool usage, fail-closed rejection of `tool_calls`/`function_call`/`length`,
 * Bearer auth, 2 MiB response body cap, and timeout/abort classification.
 */

import type { AvailableModelInfo, AuxiliaryRoute, SharedLlmConfig } from '../shared/types.js'
import {
  TtlCache,
  withTimeoutSignal,
  type AuxiliaryCompletionRequest,
  type AuxiliaryLlmAdapter,
  type AuxiliaryLlmOutcome,
} from './adapter.js'

export const MAX_HTTP_LLM_RESPONSE_BYTES = 2 * 1024 * 1024 // 2 MiB
const MODELS_OK_TTL_MS = 5 * 60_000
const MODELS_ERR_TTL_MS = 30_000
const MAX_DISCOVERED_MODELS = 200

const PROVIDER_LABELS: readonly [string, string][] = [
  ['googleapis.com', 'Gemini API (HTTP)'],
  ['deepseek.com', 'DeepSeek (HTTP)'],
  ['openai.com', 'OpenAI (HTTP)'],
  ['openrouter.ai', 'OpenRouter (HTTP)'],
]

export type HttpFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<{
  readonly ok: boolean
  readonly status: number
  readonly statusText?: string
  readonly headers?: { get(name: string): string | null }
  readonly body?: ReadableStream<Uint8Array> | null
  text(): Promise<string>
}>

export interface HttpModelsFetchResult {
  readonly ok: boolean
  readonly latencyMs: number
  readonly endpoint: string
  readonly models: readonly AvailableModelInfo[]
  readonly message: string
}

function resolveEndpointSuffix(rawEndpoint: string, target: '/chat/completions' | '/models'): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  const other = target === '/models' ? '/chat/completions' : '/models'
  if (trimmed.endsWith(target)) return trimmed
  if (trimmed.endsWith(other)) return `${trimmed.slice(0, -other.length)}${target}`
  return `${trimmed}${target}`
}

export const resolveChatCompletionsEndpoint = (raw: string): string => resolveEndpointSuffix(raw, '/chat/completions')
export const resolveModelsEndpoint = (raw: string): string => resolveEndpointSuffix(raw, '/models')

export function inferHttpProviderName(rawEndpoint: string): string {
  try {
    const { hostname, port } = new URL(rawEndpoint.trim())
    const h = hostname.toLowerCase()
    if ((h === 'localhost' || h === '127.0.0.1' || h === '::1') && port === '11434') return 'Ollama (Local HTTP)'
    const hit = PROVIDER_LABELS.find(([d]) => h === d || h.endsWith(`.${d}`))
    if (hit) return hit[1]
  } catch { /* fallback */ }
  return 'HTTP OpenAI-Compatible'
}

export function resolveLlmApiKey(config: Readonly<SharedLlmConfig>): string {
  if (config.apiKey?.trim()) return config.apiKey.trim()
  return config.apiKeyEnv?.trim() ? (process.env[config.apiKeyEnv.trim()] ?? '').trim() : ''
}

type BoundedJsonResult =
  | { readonly ok: true; readonly data: unknown; readonly latencyMs: number }
  | {
      readonly ok: false
      readonly failureClass: 'provider_timeout' | 'aborted' | 'provider_error' | 'parse_failed'
      readonly message: string
      readonly latencyMs: number
    }

async function readResponseTextBounded(
  response: Awaited<ReturnType<HttpFetchLike>>,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  const declared = Number(response.headers?.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, message: `Response content-length (${declared} bytes) exceeds ${maxBytes}-byte cap` }
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          return { ok: false, message: `Response body exceeded ${maxBytes}-byte cap` }
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(merged) }
  }
  const text = await response.text()
  const byteLen = Buffer.byteLength(text, 'utf8')
  if (byteLen > maxBytes) return { ok: false, message: `Response body (${byteLen} bytes) exceeds ${maxBytes}-byte cap` }
  return { ok: true, text }
}

async function fetchJsonBounded(
  fetchImpl: HttpFetchLike,
  url: string,
  opts: {
    readonly method: 'GET' | 'POST'
    readonly apiKey: string
    readonly body?: string
    readonly timeoutMs: number
    readonly maxBytes?: number
    readonly signal?: AbortSignal
    readonly missingKeyHintEnv?: string
  },
): Promise<BoundedJsonResult> {
  const startedAt = Date.now()
  const timeout = withTimeoutSignal(opts.timeoutMs, opts.signal, `Timed out after ${opts.timeoutMs}ms`)
  try {
    const headers: Record<string, string> =
      opts.method === 'POST' ? { 'content-type': 'application/json' } : { accept: 'application/json' }
    if (opts.apiKey) headers['authorization'] = `Bearer ${opts.apiKey}`

    const response = await fetchImpl(url, {
      method: opts.method,
      headers,
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: timeout.signal,
    })
    const bodyRes = await readResponseTextBounded(response, opts.maxBytes ?? MAX_HTTP_LLM_RESPONSE_BYTES)
    const latencyMs = Date.now() - startedAt
    if (!bodyRes.ok) return { ok: false, failureClass: 'provider_error', message: bodyRes.message, latencyMs }
    if (!response.ok) {
      const snippet = bodyRes.text.slice(0, 240).trim()
      const hint = opts.missingKeyHintEnv !== undefined && !opts.apiKey && (response.status === 401 || response.status === 403)
        ? ` (no API key configured and env ${opts.missingKeyHintEnv || 'unset'} is empty)`
        : ''
      return {
        ok: false,
        failureClass: 'provider_error',
        message: `HTTP ${response.status} ${response.statusText ?? ''}${snippet ? `: ${snippet}` : ''}${hint}`.trim(),
        latencyMs,
      }
    }
    try {
      return { ok: true, data: JSON.parse(bodyRes.text), latencyMs }
    } catch {
      return { ok: false, failureClass: 'parse_failed', message: 'HTTP LLM endpoint returned invalid JSON', latencyMs }
    }
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt
    if (timeout.isTimedOut()) return { ok: false, failureClass: 'provider_timeout', message: `Timed out after ${opts.timeoutMs}ms`, latencyMs }
    if (opts.signal?.aborted) return { ok: false, failureClass: 'aborted', message: 'Auxiliary HTTP request cancelled by caller', latencyMs }
    return { ok: false, failureClass: 'provider_error', message: err instanceof Error ? err.message : String(err), latencyMs }
  } finally {
    timeout.cleanup()
  }
}

function parseModelsPayload(parsed: unknown, providerName: string, fallbackDesc: string): AvailableModelInfo[] | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  const rawList = Array.isArray(obj['data']) ? obj['data'] : Array.isArray(obj['models']) ? obj['models'] : null
  if (!rawList) return null
  const seen = new Set<string>()
  const models: AvailableModelInfo[] = []
  for (const item of rawList) {
    if (models.length >= MAX_DISCOVERED_MODELS) break
    const rec = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : null
    const rawId = typeof item === 'string' ? item : typeof rec?.['id'] === 'string' ? rec['id'] : ''
    const trimmed = rawId.trim()
    const id = trimmed.startsWith('models/') && trimmed.length > 7 ? trimmed.slice(7) : trimmed
    if (!id || seen.has(id)) continue
    seen.add(id)
    const ownedBy = typeof rec?.['owned_by'] === 'string' && rec['owned_by'].trim() ? rec['owned_by'].trim() : fallbackDesc
    models.push({ provider: 'http', providerName, id, name: id, description: ownedBy })
  }
  return models
}

function buildConfiguredModel(cfg: Readonly<SharedLlmConfig>): AvailableModelInfo | null {
  const model = cfg.model.trim()
  const endpoint = resolveChatCompletionsEndpoint(cfg.endpoint)
  return model && endpoint
    ? { provider: 'http', providerName: inferHttpProviderName(cfg.endpoint), id: model, name: model, description: endpoint }
    : null
}

function mergeConfiguredFirst(discovered: readonly AvailableModelInfo[], configured: AvailableModelInfo | null): AvailableModelInfo[] {
  if (!configured) return [...discovered]
  const match = discovered.find(m => m.id === configured.id)
  return [match ?? configured, ...discovered.filter(m => m.id !== configured.id)]
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map(p => (typeof p === 'string' ? p : typeof p === 'object' && p !== null && (p as { type?: unknown }).type === 'text' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
    .join('')
    .trim()
}

/** Live-fetch available models from an OpenAI-compatible `GET /models` endpoint. */
export async function fetchHttpModels(
  config: Readonly<SharedLlmConfig>,
  fetchImpl: HttpFetchLike = globalThis.fetch as unknown as HttpFetchLike,
  signal?: AbortSignal,
): Promise<HttpModelsFetchResult> {
  const modelsEndpoint = resolveModelsEndpoint(config.endpoint)
  const configured = buildConfiguredModel(config)
  if (!modelsEndpoint) return { ok: false, latencyMs: 0, endpoint: '', models: [], message: 'HTTP LLM endpoint is not configured' }

  const providerName = inferHttpProviderName(config.endpoint)
  const res = await fetchJsonBounded(fetchImpl, modelsEndpoint, {
    method: 'GET',
    apiKey: resolveLlmApiKey(config),
    timeoutMs: Math.min(10_000, Math.max(2_000, config.timeoutMs || 10_000)),
    signal,
    missingKeyHintEnv: config.apiKeyEnv,
  })
  const fallback = configured ? [configured] : []
  if (!res.ok) return { ok: false, latencyMs: res.latencyMs, endpoint: modelsEndpoint, models: fallback, message: res.message }
  const discovered = parseModelsPayload(res.data, providerName, modelsEndpoint)
  if (!discovered) {
    return { ok: false, latencyMs: res.latencyMs, endpoint: modelsEndpoint, models: fallback, message: 'HTTP /models response missing data[] array' }
  }
  return {
    ok: true,
    latencyMs: res.latencyMs,
    endpoint: modelsEndpoint,
    models: mergeConfiguredFirst(discovered, configured),
    message: `Fetched ${discovered.length} model(s) from ${providerName} (${res.latencyMs}ms)`,
  }
}

export class HttpOpenAiLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = 'http-openai'
  private readonly modelsCache = new TtlCache<string, readonly AvailableModelInfo[]>()

  constructor(
    private readonly getConfig: () => Readonly<SharedLlmConfig>,
    private readonly fetchImpl: HttpFetchLike = globalThis.fetch as unknown as HttpFetchLike,
  ) {}

  async listAvailableModels(): Promise<AvailableModelInfo[]> {
    const cfg = this.getConfig()
    const modelsEndpoint = resolveModelsEndpoint(cfg.endpoint)
    if (!modelsEndpoint) return []
    const apiKey = resolveLlmApiKey(cfg)
    const cacheKey = `${modelsEndpoint}\0${cfg.model.trim()}\0${apiKey.length}:${apiKey.slice(-4)}`
    const discovered = await this.modelsCache.getOrLoad(cacheKey, async () => {
      const res = await fetchHttpModels(cfg, this.fetchImpl)
      return { value: res.models, ttlMs: res.ok ? MODELS_OK_TTL_MS : MODELS_ERR_TTL_MS }
    })
    return mergeConfiguredFirst(discovered, buildConfiguredModel(cfg))
  }

  async resolveRoute(override?: { readonly provider?: string; readonly model?: string }): Promise<AuxiliaryRoute | null> {
    const cfg = this.getConfig()
    if (!resolveChatCompletionsEndpoint(cfg.endpoint)) return null
    const overrideProvider = override?.provider?.trim() ?? ''
    if ((cfg.mode === 'agy-acp' && overrideProvider !== 'http') || (overrideProvider && overrideProvider !== 'http')) return null
    const model = override?.model?.trim() || cfg.model.trim()
    return model ? { provider: 'http', model } : null
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    const cfg = this.getConfig()
    const endpoint = resolveChatCompletionsEndpoint(cfg.endpoint)
    const model = params.route?.model?.trim() || cfg.model.trim()
    if (!endpoint || !model) {
      return { ok: false, failureClass: 'no_models', message: 'Standalone HTTP OpenAI-compatible LLM endpoint or model is not configured', route: params.route }
    }
    if (params.route && params.route.provider !== 'http') {
      return { ok: false, failureClass: 'no_models', message: `HTTP adapter cannot serve provider "${params.route.provider}"`, route: params.route }
    }
    if (!params.route && cfg.mode === 'agy-acp') {
      return { ok: false, failureClass: 'no_models', message: 'HTTP adapter bypassed in agy-acp mode', route: null }
    }

    const route: AuxiliaryRoute = { provider: 'http', model }
    const res = await fetchJsonBounded(this.fetchImpl, endpoint, {
      method: 'POST',
      apiKey: resolveLlmApiKey(cfg),
      timeoutMs: Math.max(1_000, params.timeoutMs || cfg.timeoutMs || 90_000),
      signal: params.signal,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPrompt },
        ],
        max_tokens: params.maxTokens,
        temperature: 0.1,
      }),
    })
    if (!res.ok) return { ok: false, failureClass: res.failureClass, message: res.message, route }

    const choices = (res.data as { choices?: unknown })?.choices
    const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined
    if (!first || typeof first !== 'object') {
      return { ok: false, failureClass: 'empty_completion', message: 'HTTP LLM response missing choices[0]', route }
    }
    const message = (first['message'] as Record<string, unknown> | undefined) ?? {}
    if ((Array.isArray(message['tool_calls']) && message['tool_calls'].length > 0) || message['function_call']) {
      return { ok: false, failureClass: 'parse_failed', message: 'Refused auxiliary HTTP LLM response containing tool_calls', route }
    }
    if (first['finish_reason'] === 'length') {
      return { ok: false, failureClass: 'parse_failed', message: 'Auxiliary completion truncated at max_tokens cap', route }
    }
    const text = extractMessageText(message['content'])
    if (!text) return { ok: false, failureClass: 'empty_completion', message: 'HTTP LLM returned an empty completion', route }
    return { ok: true, text, route }
  }
}
