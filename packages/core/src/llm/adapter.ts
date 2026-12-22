/**
 * Host-agnostic auxiliary LLM adapter contract, shared timeout/TTL helpers,
 * priority-ordered composite adapter, and centralized SharedLlmMode router.
 */

import type {
  AuxiliaryRoute,
  AvailableModelInfo,
  DreamFailureClass,
  ReasoningEffort,
  SharedLlmConfig,
} from '../shared/types.js'

export interface AuxiliaryLlmResult {
  readonly ok: true
  readonly text: string
  readonly route: AuxiliaryRoute
}

export interface AuxiliaryLlmFailure {
  readonly ok: false
  readonly failureClass: DreamFailureClass
  readonly message: string
  readonly route: AuxiliaryRoute | null
}

export type AuxiliaryLlmOutcome = AuxiliaryLlmResult | AuxiliaryLlmFailure

export interface AuxiliaryLlmContext {
  readonly sessionId?: string
  readonly projectId?: string
  readonly [key: string]: unknown
}

export type AuxiliaryLlmPriority = 'high' | 'low'

export interface AuxiliaryCompletionRequest {
  readonly route: AuxiliaryRoute | null
  readonly systemPrompt: string
  readonly userPrompt: string
  readonly maxTokens: number
  readonly timeoutMs: number
  readonly purpose: string
  readonly priority?: AuxiliaryLlmPriority
  readonly reasoningEffort?: ReasoningEffort
  readonly sessionId?: string
  readonly signal?: AbortSignal
}

export interface AuxiliaryLlmAdapter {
  readonly name: string
  listAvailableModels?(): Promise<AvailableModelInfo[]>
  resolveRoute(
    override?: { readonly provider?: string; readonly model?: string },
    context?: AuxiliaryLlmContext,
  ): Promise<AuxiliaryRoute | null>
  complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome>
  dispose?(): void
}

export interface TimeoutSignalHandle {
  readonly signal: AbortSignal
  isTimedOut(): boolean
  cleanup(): void
}

/** Combine an optional caller AbortSignal with a bounded timeout AbortController. */
export function withTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
  timeoutMessage = `Timed out after ${timeoutMs}ms`,
): TimeoutSignalHandle {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    if (parentSignal?.aborted) return
    timedOut = true
    controller.abort(new Error(timeoutMessage))
  }, timeoutMs)
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal
  return { signal, isTimedOut: () => timedOut, cleanup: () => clearTimeout(timer) }
}

/** Lightweight TTL cache with in-flight promise deduplication. */
export class TtlCache<K, V> {
  private readonly entries = new Map<K, { readonly value: V; readonly expiresAt: number }>()
  private readonly inFlight = new Map<K, Promise<V>>()

  get(key: K): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  set(key: K, value: V, ttlMs: number): void {
    this.entries.set(key, { value, expiresAt: Date.now() + ttlMs })
  }

  getOrLoad(key: K, loader: () => Promise<{ readonly value: V; readonly ttlMs: number }>): Promise<V> {
    const cached = this.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    let pending = this.inFlight.get(key)
    if (!pending) {
      pending = loader()
        .then(({ value, ttlMs }) => {
          this.set(key, value, ttlMs)
          return value
        })
        .finally(() => this.inFlight.delete(key))
      this.inFlight.set(key, pending)
    }
    return pending
  }

  clear(): void {
    this.entries.clear()
  }
}

/**
 * Priority-ordered composite LLM adapter (e.g., Host LLM -> ACP -> HTTP OpenAI-compat).
 * Preserves the primary substantive failure class and immediately propagates `aborted`.
 */
export class CompositeLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = 'composite'
  private readonly adapters: readonly AuxiliaryLlmAdapter[]

  constructor(adapters: readonly AuxiliaryLlmAdapter[]) {
    this.adapters = [...adapters]
  }

  dispose(): void {
    for (const adapter of this.adapters) {
      try { adapter.dispose?.() } catch { /* ignore */ }
    }
  }

  async listAvailableModels(): Promise<AvailableModelInfo[]> {
    const seen = new Set<string>()
    const merged: AvailableModelInfo[] = []
    for (const adapter of this.adapters) {
      if (!adapter.listAvailableModels) continue
      try {
        for (const m of await adapter.listAvailableModels()) {
          const key = `${m.provider}::${m.id}`
          if (seen.has(key)) continue
          seen.add(key)
          merged.push(m)
        }
      } catch { /* ignore */ }
    }
    return merged
  }

  async resolveRoute(
    override?: { readonly provider?: string; readonly model?: string },
    context?: AuxiliaryLlmContext,
  ): Promise<AuxiliaryRoute | null> {
    for (const adapter of this.adapters) {
      try {
        const route = await adapter.resolveRoute(override, context)
        if (route) return route
      } catch { /* fall through */ }
    }
    return null
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    if (this.adapters.length === 0) {
      return { ok: false, failureClass: 'no_models', message: 'No auxiliary LLM adapters configured', route: params.route }
    }

    let primaryFailure: AuxiliaryLlmFailure | null = null
    let lastFailure: AuxiliaryLlmFailure | null = null
    let active = params

    for (const adapter of this.adapters) {
      if (active.signal?.aborted) {
        return { ok: false, failureClass: 'aborted', message: 'Auxiliary completion cancelled by caller', route: active.route }
      }
      const route = active.route ?? (await adapter.resolveRoute(undefined, { sessionId: active.sessionId }))
      const outcome = await adapter.complete({ ...active, route })
      if (outcome.ok || outcome.failureClass === 'aborted') return outcome

      if (outcome.failureClass !== 'no_models' && primaryFailure === null) primaryFailure = outcome
      lastFailure = outcome
      if (active.route && (outcome.failureClass !== 'no_models' || primaryFailure !== null)) {
        active = { ...active, route: null }
      }
    }

    return primaryFailure ?? lastFailure ?? {
      ok: false,
      failureClass: 'no_models',
      message: 'No configured LLM adapter could complete the request',
      route: params.route,
    }
  }
}

/**
 * Centralized `SharedLlmMode` router across Antigravity ACP and HTTP adapters:
 * - `agy-acp`: strictly routes to ACP (or HTTP only on explicit `provider='http'`).
 * - `http-only`: strictly routes to HTTP.
 * - `host-or-http`: routes to HTTP with ACP fallback (preserving primary failure & abort).
 */
export function createModeRoutedLlmAdapter(
  getConfig: () => Readonly<SharedLlmConfig>,
  adapters: { readonly acp: AuxiliaryLlmAdapter; readonly http: AuxiliaryLlmAdapter },
): AuxiliaryLlmAdapter {
  const selectChain = (explicitProvider?: string): readonly AuxiliaryLlmAdapter[] => {
    const mode = getConfig().mode
    const provider = explicitProvider?.trim() ?? ''
    if (mode === 'http-only') return [adapters.http]
    if (mode === 'agy-acp') return provider === 'http' ? [adapters.http] : [adapters.acp]
    return provider === 'agy-acp' ? [adapters.acp] : [adapters.http, adapters.acp]
  }

  return {
    name: 'default-composite',
    listAvailableModels: () => new CompositeLlmAdapter(selectChain()).listAvailableModels(),
    resolveRoute: (override, ctx) => new CompositeLlmAdapter(selectChain(override?.provider)).resolveRoute(override, ctx),
    complete: params => new CompositeLlmAdapter(selectChain(params.route?.provider)).complete(params),
    dispose(): void {
      adapters.acp.dispose?.()
      adapters.http.dispose?.()
    },
  }
}

export type { AuxiliaryRoute }
