/**
 * Tool-free OpenAI-compatible HTTP LLM adapter (`POST /chat/completions` + `GET /models`).
 *
 * Security & fail-closed guarantees:
 * - Never sends `tools` or `tool_choice`.
 * - Rejects responses containing `tool_calls` or `function_call`.
 * - Enforces strict 2 MiB response body cap and timeout cancellation.
 * - Dynamically discovers models via `GET /models` with bounded TTL caching and graceful fallback.
 * - Compatible with Google Gemini OpenAI-compat API, DeepSeek, OpenAI, OpenRouter, and local Ollama.
 */

import { createHash } from 'node:crypto'
import type { SharedLlmConfig } from '../shared/types.js'
import type { AvailableModelInfo, AuxiliaryRoute } from '../shared/types.js'
import type {
  AuxiliaryCompletionRequest,
  AuxiliaryLlmAdapter,
  AuxiliaryLlmOutcome,
} from './adapter.js'

export const MAX_HTTP_LLM_RESPONSE_BYTES = 2 * 1024 * 1024 // 2 MiB
const MODELS_CACHE_SUCCESS_TTL_MS = 5 * 60_000 // 5 minutes
const MODELS_CACHE_ERROR_TTL_MS = 30_000 // 30 seconds
const MAX_DISCOVERED_MODELS = 200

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

export function resolveChatCompletionsEndpoint(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  if (trimmed.length === 0) return ''
  if (trimmed.endsWith('/chat/completions')) return trimmed
  if (trimmed.endsWith('/models')) return `${trimmed.slice(0, -'/models'.length)}/chat/completions`
  return `${trimmed}/chat/completions`
}

export function resolveModelsEndpoint(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  if (trimmed.length === 0) return ''
  if (trimmed.endsWith('/models')) return trimmed
  if (trimmed.endsWith('/chat/completions')) {
    return `${trimmed.slice(0, -'/chat/completions'.length)}/models`
  }
  return `${trimmed}/models`
}

export function inferHttpProviderName(rawEndpoint: string): string {
  try {
    const parsed = new URL(rawEndpoint.trim())
    const host = parsed.hostname.toLowerCase()
    if (host === 'generativelanguage.googleapis.com' || host.endsWith('.googleapis.com')) {
      return 'Gemini API (HTTP)'
    }
    if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) {
      return 'DeepSeek (HTTP)'
    }
    if (host === 'api.openai.com' || host.endsWith('.openai.com')) {
      return 'OpenAI (HTTP)'
    }
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
      return 'OpenRouter (HTTP)'
    }
    if ((host === 'localhost' || host === '127.0.0.1' || host === '::1') && parsed.port === '11434') {
      return 'Ollama (Local HTTP)'
    }
  } catch {
    // Fallback to generic provider label
  }
  return 'HTTP OpenAI-Compatible'
}

export function resolveLlmApiKey(config: Readonly<SharedLlmConfig>): string {
  if (config.apiKey && config.apiKey.trim().length > 0) {
    return config.apiKey.trim()
  }
  if (config.apiKeyEnv && config.apiKeyEnv.trim().length > 0) {
    return (process.env[config.apiKeyEnv.trim()] ?? '').trim()
  }
  return ''
}

function normalizeDiscoveredModelId(rawId: string): string {
  const trimmed = rawId.trim()
  // Google Gemini OpenAI-compat `/v1beta/openai/models` may prefix IDs with `models/`
  if (trimmed.startsWith('models/') && trimmed.length > 'models/'.length) {
    return trimmed.slice('models/'.length)
  }
  return trimmed
}

function parseModelsResponsePayload(
  parsed: unknown,
  providerName: string,
  fallbackDescription: string,
): AvailableModelInfo[] | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const obj = parsed as Record<string, unknown>
  const rawList = Array.isArray(obj['data'])
    ? obj['data']
    : Array.isArray(obj['models'])
      ? obj['models']
      : null
  if (!rawList) return null

  const seen = new Set<string>()
  const models: AvailableModelInfo[] = []
  for (const item of rawList) {
    if (models.length >= MAX_DISCOVERED_MODELS) break
    if (typeof item === 'string') {
      const id = normalizeDiscoveredModelId(item)
      if (!id || seen.has(id)) continue
      seen.add(id)
      models.push({
        provider: 'http',
        providerName,
        id,
        name: id,
        description: fallbackDescription,
      })
      continue
    }
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const rawId =
      typeof rec['id'] === 'string'
        ? rec['id']
        : typeof rec['name'] === 'string'
          ? rec['name']
          : ''
    const id = normalizeDiscoveredModelId(rawId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const displayName =
      typeof rec['display_name'] === 'string' && rec['display_name'].trim().length > 0
        ? rec['display_name'].trim()
        : typeof rec['displayName'] === 'string' && rec['displayName'].trim().length > 0
          ? rec['displayName'].trim()
          : id
    const ownedBy = typeof rec['owned_by'] === 'string' && rec['owned_by'].trim().length > 0
      ? rec['owned_by'].trim()
      : fallbackDescription
    models.push({
      provider: 'http',
      providerName,
      id,
      name: displayName,
      description: ownedBy,
    })
  }
  return models
}

function buildConfiguredModelEntry(cfg: Readonly<SharedLlmConfig>): AvailableModelInfo | null {
  const model = cfg.model.trim()
  const endpoint = resolveChatCompletionsEndpoint(cfg.endpoint)
  if (!model || !endpoint) return null
  return {
    provider: 'http',
    providerName: inferHttpProviderName(cfg.endpoint),
    id: model,
    name: model,
    description: endpoint,
  }
}

function mergeConfiguredModelFirst(
  discovered: readonly AvailableModelInfo[],
  configured: AvailableModelInfo | null,
): AvailableModelInfo[] {
  if (!configured) return [...discovered]
  const rest = discovered.filter(m => m.id !== configured.id)
  const matching = discovered.find(m => m.id === configured.id)
  return [matching ?? configured, ...rest]
}

/**
 * Live-fetch available models from an OpenAI-compatible `GET /models` endpoint.
 * Never throws; returns structured diagnostics and merges any configured default model.
 */
export async function fetchHttpModels(
  config: Readonly<SharedLlmConfig>,
  fetchImpl: HttpFetchLike = globalThis.fetch as unknown as HttpFetchLike,
  signal?: AbortSignal,
): Promise<HttpModelsFetchResult> {
  const startedAt = Date.now()
  const modelsEndpoint = resolveModelsEndpoint(config.endpoint)
  const configuredEntry = buildConfiguredModelEntry(config)
  if (!modelsEndpoint) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      endpoint: '',
      models: [],
      message: 'HTTP LLM endpoint is not configured',
    }
  }

  const providerName = inferHttpProviderName(config.endpoint)
  const apiKey = resolveLlmApiKey(config)
  const timeoutMs = Math.min(10_000, Math.max(2_000, config.timeoutMs || 10_000))

  const timeoutController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort(new Error(`GET ${modelsEndpoint} timed out after ${timeoutMs}ms`))
  }, timeoutMs)

  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal

  try {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (apiKey.length > 0) {
      headers['authorization'] = `Bearer ${apiKey}`
    }

    const response = await fetchImpl(modelsEndpoint, {
      method: 'GET',
      headers,
      signal: combinedSignal,
    })

    const bodyRes = await readResponseTextBounded(response, MAX_HTTP_LLM_RESPONSE_BYTES)
    const latencyMs = Date.now() - startedAt

    if (!bodyRes.ok) {
      return {
        ok: false,
        latencyMs,
        endpoint: modelsEndpoint,
        models: configuredEntry ? [configuredEntry] : [],
        message: bodyRes.message,
      }
    }

    if (!response.ok) {
      const snippet = bodyRes.text.slice(0, 200).trim()
      const keyHint = apiKey.length === 0 && (response.status === 401 || response.status === 403)
        ? ` (no API key configured and env ${config.apiKeyEnv || 'unset'} is empty)`
        : ''
      return {
        ok: false,
        latencyMs,
        endpoint: modelsEndpoint,
        models: configuredEntry ? [configuredEntry] : [],
        message: `HTTP ${response.status} ${response.statusText ?? ''}${snippet ? `: ${snippet}` : ''}${keyHint}`.trim(),
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyRes.text)
    } catch {
      return {
        ok: false,
        latencyMs,
        endpoint: modelsEndpoint,
        models: configuredEntry ? [configuredEntry] : [],
        message: 'HTTP /models endpoint returned invalid JSON',
      }
    }

    const discovered = parseModelsResponsePayload(parsed, providerName, modelsEndpoint)
    if (!discovered) {
      return {
        ok: false,
        latencyMs,
        endpoint: modelsEndpoint,
        models: configuredEntry ? [configuredEntry] : [],
        message: 'HTTP /models response missing data[] array',
      }
    }

    const merged = mergeConfiguredModelFirst(discovered, configuredEntry)
    return {
      ok: true,
      latencyMs,
      endpoint: modelsEndpoint,
      models: merged,
      message: `Fetched ${discovered.length} model(s) from ${providerName} (${latencyMs}ms)`,
    }
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt
    const message = timedOut
      ? `Timed out fetching models after ${timeoutMs}ms`
      : signal?.aborted
        ? 'Model discovery cancelled by caller'
        : err instanceof Error
          ? err.message
          : String(err)
    return {
      ok: false,
      latencyMs,
      endpoint: modelsEndpoint,
      models: configuredEntry ? [configuredEntry] : [],
      message,
    }
  } finally {
    clearTimeout(timer)
  }
}

async function readResponseTextBounded(
  response: Awaited<ReturnType<HttpFetchLike>>,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  const lenHeader = response.headers?.get('content-length')
  if (lenHeader) {
    const declared = Number(lenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, message: `Response content-length (${declared} bytes) exceeds ${maxBytes}-byte cap` }
    }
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
  if (byteLen > maxBytes) {
    return { ok: false, message: `Response body (${byteLen} bytes) exceeds ${maxBytes}-byte cap` }
  }
  return { ok: true, text }
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (
        typeof part === 'object'
        && part !== null
        && (part as { type?: unknown }).type === 'text'
        && typeof (part as { text?: unknown }).text === 'string'
      ) {
        parts.push((part as { text: string }).text)
      }
    }
    return parts.join('').trim()
  }
  return ''
}

interface ModelsCacheEntry {
  readonly expiresAt: number
  readonly models: readonly AvailableModelInfo[]
}

export class HttpOpenAiLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = 'http-openai'
  private readonly fetchImpl: HttpFetchLike
  private readonly modelsCache = new Map<string, ModelsCacheEntry>()
  private readonly modelsInFlight = new Map<string, Promise<readonly AvailableModelInfo[]>>()

  constructor(
    private readonly getConfig: () => Readonly<SharedLlmConfig>,
    fetchImpl: HttpFetchLike = globalThis.fetch as unknown as HttpFetchLike,
  ) {
    this.fetchImpl = fetchImpl
  }

  hasEndpoint(): boolean {
    const cfg = this.getConfig()
    return resolveChatCompletionsEndpoint(cfg.endpoint).length > 0
  }

  isConfigured(): boolean {
    const cfg = this.getConfig()
    return this.hasEndpoint() && cfg.model.trim().length > 0
  }

  clearModelsCache(): void {
    this.modelsCache.clear()
  }

  async listAvailableModels(): Promise<AvailableModelInfo[]> {
    const cfg = this.getConfig()
    const modelsEndpoint = resolveModelsEndpoint(cfg.endpoint)
    if (!modelsEndpoint) return []

    const configuredEntry = buildConfiguredModelEntry(cfg)
    const apiKey = resolveLlmApiKey(cfg)
    const keyFingerprint = apiKey.length > 0
      ? createHash('sha256').update(apiKey).digest('hex').slice(0, 16)
      : 'nokey'
    const cacheKey = `${modelsEndpoint}\0${keyFingerprint}`
    const now = Date.now()

    const cached = this.modelsCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return mergeConfiguredModelFirst(cached.models, configuredEntry)
    }

    let pending = this.modelsInFlight.get(cacheKey)
    if (!pending) {
      pending = fetchHttpModels(cfg, this.fetchImpl)
        .then(res => {
          const ttl = res.ok ? MODELS_CACHE_SUCCESS_TTL_MS : MODELS_CACHE_ERROR_TTL_MS
          this.modelsCache.set(cacheKey, {
            expiresAt: Date.now() + ttl,
            models: res.models,
          })
          return res.models
        })
        .finally(() => {
          this.modelsInFlight.delete(cacheKey)
        })
      this.modelsInFlight.set(cacheKey, pending)
    }

    const discovered = await pending
    return mergeConfiguredModelFirst(discovered, configuredEntry)
  }

  async resolveRoute(
    override?: { readonly provider?: string; readonly model?: string },
  ): Promise<AuxiliaryRoute | null> {
    if (!this.hasEndpoint()) return null
    const cfg = this.getConfig()
    const overrideProvider = override?.provider?.trim() ?? ''
    const overrideModel = override?.model?.trim() ?? ''
    // In agy-acp mode, only serve HTTP when caller explicitly requested provider='http'
    if (cfg.mode === 'agy-acp' && overrideProvider !== 'http') {
      return null
    }
    // If caller explicitly specified another non-http provider, only handle it if it's 'http' or empty
    if (overrideProvider.length > 0 && overrideProvider !== 'http') {
      return null
    }
    const model = overrideModel.length > 0 ? overrideModel : cfg.model.trim()
    if (!model) return null
    return { provider: 'http', model }
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    const cfg = this.getConfig()
    const endpoint = resolveChatCompletionsEndpoint(cfg.endpoint)
    const fallbackModel = cfg.model.trim()
    const requestedModel = params.route?.model?.trim() || fallbackModel

    if (!endpoint || !requestedModel) {
      return {
        ok: false,
        failureClass: 'no_models',
        message: 'Standalone HTTP OpenAI-compatible LLM endpoint or model is not configured',
        route: params.route,
      }
    }

    if (params.route && params.route.provider !== 'http') {
      return {
        ok: false,
        failureClass: 'no_models',
        message: `HTTP adapter cannot serve provider "${params.route.provider}"`,
        route: params.route,
      }
    }
    if (!params.route && cfg.mode === 'agy-acp') {
      return {
        ok: false,
        failureClass: 'no_models',
        message: 'HTTP adapter bypassed in agy-acp mode',
        route: null,
      }
    }

    const model = requestedModel
    const route: AuxiliaryRoute = { provider: 'http', model }
    const timeoutMs = Math.max(1000, params.timeoutMs || cfg.timeoutMs || 90_000)
    const apiKey = resolveLlmApiKey(cfg)

    const timeoutController = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      timeoutController.abort(new Error(`HTTP LLM call timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const combinedSignal = params.signal
      ? AbortSignal.any([params.signal, timeoutController.signal])
      : timeoutController.signal

    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (apiKey.length > 0) {
        headers['authorization'] = `Bearer ${apiKey}`
      }

      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: params.systemPrompt },
            { role: 'user', content: params.userPrompt },
          ],
          max_tokens: params.maxTokens,
          temperature: 0.1,
        }),
        signal: combinedSignal,
      })

      const bodyRes = await readResponseTextBounded(response, MAX_HTTP_LLM_RESPONSE_BYTES)
      if (!bodyRes.ok) {
        return {
          ok: false,
          failureClass: 'provider_error',
          message: bodyRes.message,
          route,
        }
      }

      if (!response.ok) {
        const snippet = bodyRes.text.slice(0, 240).trim()
        return {
          ok: false,
          failureClass: 'provider_error',
          message: `HTTP ${response.status} ${response.statusText ?? ''}${snippet ? `: ${snippet}` : ''}`.trim(),
          route,
        }
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(bodyRes.text)
      } catch {
        return {
          ok: false,
          failureClass: 'parse_failed',
          message: 'HTTP LLM endpoint returned invalid JSON',
          route,
        }
      }

      const choices = (parsed as { choices?: unknown })?.choices
      const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined
      if (!first || typeof first !== 'object') {
        return {
          ok: false,
          failureClass: 'empty_completion',
          message: 'HTTP LLM response missing choices[0]',
          route,
        }
      }

      const message = (first['message'] as Record<string, unknown> | undefined) ?? {}
      const toolCalls = message['tool_calls']
      if ((Array.isArray(toolCalls) && toolCalls.length > 0) || message['function_call']) {
        return {
          ok: false,
          failureClass: 'parse_failed',
          message: 'Refused auxiliary HTTP LLM response containing tool_calls',
          route,
        }
      }

      if (first['finish_reason'] === 'length') {
        return {
          ok: false,
          failureClass: 'parse_failed',
          message: 'Auxiliary completion truncated at max_tokens cap',
          route,
        }
      }

      const text = extractMessageText(message['content'])
      if (text.length === 0) {
        return {
          ok: false,
          failureClass: 'empty_completion',
          message: 'HTTP LLM returned an empty completion',
          route,
        }
      }

      return { ok: true, text, route }
    } catch (err: unknown) {
      if (timedOut) {
        return {
          ok: false,
          failureClass: 'provider_timeout',
          message: `Timed out after ${timeoutMs}ms`,
          route,
        }
      }
      if (params.signal?.aborted) {
        return {
          ok: false,
          failureClass: 'aborted',
          message: 'Auxiliary HTTP completion cancelled by caller',
          route,
        }
      }
      return {
        ok: false,
        failureClass: 'provider_error',
        message: err instanceof Error ? err.message : String(err),
        route,
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
