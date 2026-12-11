/**
 * Host-agnostic auxiliary LLM adapter contract & priority-ordered composite adapter.
 *
 * Allows DSH (`ctx.llm.stream()`) and standalone OpenAI-compatible HTTP endpoints
 * (Gemini API, DeepSeek, OpenAI, Ollama, etc.) to share one extractor & Dreamer core.
 */

import type {
  AuxiliaryRoute,
  AvailableModelInfo,
  DreamFailureClass,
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

export interface AuxiliaryCompletionRequest {
  readonly route: AuxiliaryRoute | null
  readonly systemPrompt: string
  readonly userPrompt: string
  readonly maxTokens: number
  readonly timeoutMs: number
  readonly purpose: string
  readonly sessionId?: string
  readonly signal?: AbortSignal
  readonly jsonSchema?: Record<string, unknown>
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

/**
 * Priority-ordered composite LLM adapter (e.g., Host LLM -> HTTP OpenAI-compat -> CLI fallback).
 * Tries each child adapter in order when an earlier adapter has no models or fails on transport.
 */
export class CompositeLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = 'composite'
  private readonly adapters: readonly AuxiliaryLlmAdapter[]

  constructor(adapters: readonly AuxiliaryLlmAdapter[]) {
    this.adapters = [...adapters]
  }

  dispose(): void {
    for (const adapter of this.adapters) {
      try {
        adapter.dispose?.()
      } catch {
        // Ignore individual disposal failures
      }
    }
  }

  async listAvailableModels(): Promise<AvailableModelInfo[]> {
    const seen = new Set<string>()
    const merged: AvailableModelInfo[] = []
    for (const adapter of this.adapters) {
      if (!adapter.listAvailableModels) continue
      try {
        const models = await adapter.listAvailableModels()
        for (const m of models) {
          const key = `${m.provider}::${m.id}`
          if (seen.has(key)) continue
          seen.add(key)
          merged.push(m)
        }
      } catch {
        // Ignore individual failing adapter model discovery
      }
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
      } catch {
        // Fall through to next adapter
      }
    }
    return null
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    if (this.adapters.length === 0) {
      return {
        ok: false,
        failureClass: 'no_models',
        message: 'No auxiliary LLM adapters configured',
        route: params.route,
      }
    }

    let primaryFailure: AuxiliaryLlmFailure | null = null
    let lastFailure: AuxiliaryLlmFailure | null = null
    let activeParams = params

    for (const adapter of this.adapters) {
      if (activeParams.signal?.aborted) {
        return {
          ok: false,
          failureClass: 'aborted',
          message: 'Auxiliary completion cancelled by caller',
          route: activeParams.route,
        }
      }

      const routeForAdapter =
        activeParams.route ?? (await adapter.resolveRoute(undefined, { sessionId: activeParams.sessionId }))

      // When a caller passed an explicit route that this adapter cannot satisfy (no_models),
      // let the next adapter resolve or handle it without clobbering a prior substantive failure.
      const outcome = await adapter.complete({
        ...activeParams,
        route: routeForAdapter,
      })
      if (outcome.ok) return outcome
      if (outcome.failureClass === 'aborted') return outcome

      if (outcome.failureClass !== 'no_models' && primaryFailure === null) {
        primaryFailure = outcome
      }
      lastFailure = outcome

      // Clear an adapter-specific route before trying subsequent fallback adapters so a downstream
      // adapter can resolve its own default route (or cleanly reject under fail-closed modes).
      if (activeParams.route) {
        if (outcome.failureClass !== 'no_models') {
          activeParams = { ...activeParams, route: null }
        } else if (primaryFailure !== null) {
          activeParams = { ...activeParams, route: null }
        }
      }
    }

    return (
      primaryFailure
      ?? lastFailure
      ?? {
        ok: false,
        failureClass: 'no_models',
        message: 'No configured LLM adapter could complete the request',
        route: params.route,
      }
    )
  }
}

export type { AuxiliaryRoute }
