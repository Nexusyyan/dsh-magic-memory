/**
 * DSH host auxiliary LLM adapter over `ctx.llm.stream()` + `CompositeLlmAdapter`
 * with `HttpOpenAiLlmAdapter` fallback.
 *
 * Mirrors `dsh-compaction-basic`'s pattern: non-loop request, `BlockAssembler`
 * collection, explicit timeout & cancellation, fail-closed error classification.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  BlockAssembler,
  createSystemMessage,
  type GenerateOptions,
  type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  AgyAcpLlmAdapter,
  CompositeLlmAdapter,
  HttpOpenAiLlmAdapter,
  type AuxiliaryCompletionRequest,
  type AuxiliaryLlmAdapter,
  type AuxiliaryLlmContext,
  type AuxiliaryLlmFailure,
  type AuxiliaryLlmOutcome,
  type AuxiliaryLlmResult,
  type AuxiliaryRoute,
  type AvailableModelInfo,
  type HttpFetchLike,
  type SharedLlmConfig,
} from '@magic-memory/core'

export type {
  AuxiliaryLlmFailure,
  AuxiliaryLlmOutcome,
  AuxiliaryLlmResult,
  AuxiliaryRoute,
}

function validRoute(provider?: string, model?: string): AuxiliaryRoute | null {
  const p = provider?.trim() ?? ''
  const m = model?.trim() ?? ''
  if (p.length === 0 || m.length === 0) return null
  return { provider: p, model: m }
}

/**
 * Resolve the model route for background extraction or Dreamer tasks.
 * Priority: explicit config override -> session's latest answered assistant ->
 * session's latest request header -> agent options -> first live agent/adapter model.
 */
export function resolveAuxiliaryRoute(
  ctx: Context,
  override: { provider?: string; model?: string },
  session?: Session,
  agent?: Agent,
): AuxiliaryRoute | null {
  const explicit = validRoute(override.provider, override.model)
  if (explicit) return explicit

  if (session) {
    try {
      const nodes = session.surface.nodes
      for (let i = nodes.length - 1; i >= 0; i--) {
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        const ev = session.eventAt(nodes[i]!)
        if (ev?.type === 'assistant/message') {
          const src = ev.data.message.source
          const r = validRoute(src.provider, src.model)
          if (r) return r
        }
      }
    } catch {
      // Ignore if session inspection is unavailable
    }

    const headerCfg = typeof session.requestHeader === 'function' ? session.requestHeader()?.config : undefined
    const fromHeader = validRoute(headerCfg?.provider, headerCfg?.model)
    if (fromHeader) return fromHeader
  }

  if (agent) {
    const fromAgentModel = agent.model?.current?.()
    const fromModelSel = validRoute(fromAgentModel?.provider, fromAgentModel?.model)
    if (fromModelSel) return fromModelSel

    const fromOptions = validRoute(agent.options?.provider, agent.options?.model)
    if (fromOptions) return fromOptions
  }

  // Fallback to any active live agent in the registry
  const agentsRegistry = ctx.get('agents') as
    | { list?: () => readonly Agent[] }
    | undefined
  if (agentsRegistry?.list) {
    for (const liveAgent of agentsRegistry.list()) {
      const fromLive = resolveAuxiliaryRoute(ctx, {}, liveAgent.session, liveAgent)
      if (fromLive) return fromLive
    }
  }

  // Final fallback: first registered adapter model from ctx.llm (sync mock shape)
  const llm = ctx.get('llm') as
    | {
        listProviders?: () => readonly { id?: string; name?: string }[]
        listModels?: (provider?: string) => unknown
      }
    | undefined
  if (llm?.listModels && llm.listModels.length === 0) {
    try {
      const maybeModels = llm.listModels()
      if (Array.isArray(maybeModels)) {
        for (const m of maybeModels as readonly { provider?: string; id?: string; model?: string }[]) {
          const r = validRoute(m.provider, m.id ?? m.model)
          if (r) return r
        }
      }
    } catch {
      // Ignore if listModels requires a provider argument
    }
  }

  return null
}

/**
 * Enumerate all currently registered DSH LLM providers and their advertised models.
 * Supports DSH's real `listProviders()` + `await listModels(provider)` runtime API
 * as well as zero-arg sync mocks used in tests.
 */
export async function listAvailableLlmModels(ctx: Context): Promise<AvailableModelInfo[]> {
  const llm = ctx.get('llm') as
    | {
        listProviders?: () => readonly { id: string; name?: string }[]
        listModels?: (provider?: string) =>
          | Promise<readonly { provider?: string; id?: string; model?: string; name?: string; description?: string }[]>
          | readonly { provider?: string; id?: string; model?: string; name?: string; description?: string }[]
      }
    | undefined
  if (!llm) return []

  const results: AvailableModelInfo[] = []
  const seen = new Set<string>()

  const pushModel = (
    provider: string,
    providerName: string,
    id: string,
    name?: string,
    description?: string,
  ): void => {
    const p = provider.trim()
    const m = id.trim()
    if (!p || !m) return
    const key = `${p}::${m}`
    if (seen.has(key)) return
    seen.add(key)
    results.push({
      provider: p,
      providerName: providerName.trim() || p,
      id: m,
      name: (name ?? '').trim() || m,
      ...(description ? { description } : {}),
    })
  }

  if (typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
    let providers: readonly { id: string; name?: string }[] = []
    try {
      providers = llm.listProviders() ?? []
    } catch {
      providers = []
    }
    await Promise.all(
      providers.map(async prov => {
        if (!prov?.id) return
        try {
          const models = await llm.listModels!(prov.id)
          if (Array.isArray(models)) {
            for (const m of models) {
              const modelId = m.id ?? m.model ?? ''
              pushModel(m.provider ?? prov.id, prov.name ?? prov.id, modelId, m.name, m.description)
            }
          }
        } catch {
          // Ignore individual failing provider discovery
        }
      }),
    )
    if (results.length > 0) return results
  }

  // Fallback for zero-arg listModels() mocks
  if (typeof llm.listModels === 'function') {
    try {
      const models = await llm.listModels()
      if (Array.isArray(models)) {
        for (const m of models) {
          const prov = m.provider ?? ''
          const modelId = m.id ?? m.model ?? ''
          pushModel(prov, prov, modelId, m.name, m.description)
        }
      }
    } catch {
      // Ignore
    }
  }

  return results
}

/**
 * Async version of `resolveAuxiliaryRoute` that also consults `ctx.llm.listProviders()`
 * + `await ctx.llm.listModels(provider)` when no active session/explicit override exists.
 */
export async function resolveAuxiliaryRouteAsync(
  ctx: Context,
  override: { provider?: string; model?: string },
  session?: Session,
  agent?: Agent,
): Promise<AuxiliaryRoute | null> {
  const syncRoute = resolveAuxiliaryRoute(ctx, override, session, agent)
  if (syncRoute) return syncRoute
  const catalog = await listAvailableLlmModels(ctx)
  if (catalog.length > 0) {
    return { provider: catalog[0]!.provider, model: catalog[0]!.id }
  }
  return null
}

/**
 * Execute a single tool-free auxiliary completion through `ctx.llm.stream()`.
 * Fails closed on empty completions, max-tokens truncation, timeouts, or errors.
 */
export async function runAuxiliaryCompletion(
  ctx: Context,
  params: {
    readonly route: AuxiliaryRoute | null
    readonly systemPrompt: string
    readonly userPrompt: string
    readonly maxTokens: number
    readonly timeoutMs: number
    readonly purpose: string
    readonly sessionId?: Session['id']
    readonly signal?: AbortSignal
  },
): Promise<AuxiliaryLlmOutcome> {
  if (!params.route) {
    return {
      ok: false,
      failureClass: 'no_models',
      message: 'No provider/model route available for auxiliary Magic Memory task',
      route: null,
    }
  }

  const llm = ctx.get('llm') as
    | { stream?: (opts: GenerateOptions) => AsyncIterable<unknown> }
    | undefined
  if (!llm?.stream) {
    return {
      ok: false,
      failureClass: 'no_models',
      message: 'ctx.llm service is unavailable',
      route: params.route,
    }
  }

  const timeoutController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort(new Error(`auxiliary LLM call timed out after ${params.timeoutMs}ms`))
  }, params.timeoutMs)

  const combinedSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutController.signal])
    : timeoutController.signal

  const messages: RequestMessage[] = [
    createSystemMessage(params.systemPrompt),
    { role: 'user', content: [{ type: 'text', text: params.userPrompt }] },
  ]

  const options: GenerateOptions<string> = {
    provider: params.route.provider,
    model: params.route.model,
    messages,
    maxTokens: params.maxTokens,
    purpose: params.purpose,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    signal: combinedSignal,
  }

  try {
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(options as GenerateOptions) as AsyncIterable<
      Parameters<BlockAssembler['push']>[0]
    >) {
      assembler.push(chunk)
    }

    const finish = assembler.finish
    if (finish.kind === 'aborted') {
      return {
        ok: false,
        failureClass: timedOut ? 'provider_timeout' : 'aborted',
        message: timedOut ? `Timed out after ${params.timeoutMs}ms` : 'Auxiliary completion aborted',
        route: params.route,
      }
    }
    if (finish.kind === 'error') {
      return {
        ok: false,
        failureClass: 'provider_error',
        message: finish.failure?.message ?? 'Provider stream error',
        route: params.route,
      }
    }
    if (finish.kind === 'max-tokens') {
      return {
        ok: false,
        failureClass: 'parse_failed',
        message: 'Auxiliary completion truncated at maxTokens cap',
        route: params.route,
      }
    }

    const text = assembler
      .blocks()
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim()

    if (text.length === 0) {
      return {
        ok: false,
        failureClass: 'empty_completion',
        message: 'Provider returned an empty completion',
        route: params.route,
      }
    }

    return { ok: true, text, route: params.route }
  } catch (err: unknown) {
    if (timedOut) {
      return {
        ok: false,
        failureClass: 'provider_timeout',
        message: `Timed out after ${params.timeoutMs}ms`,
        route: params.route,
      }
    }
    if (params.signal?.aborted) {
      return {
        ok: false,
        failureClass: 'aborted',
        message: 'Auxiliary completion cancelled by caller',
        route: params.route,
      }
    }
    return {
      ok: false,
      failureClass: 'provider_error',
      message: err instanceof Error ? err.message : String(err),
      route: params.route,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `AuxiliaryLlmAdapter` backed by DSH's built-in `ctx.llm.stream()` service.
 */
export class DshLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = 'dsh-host'

  constructor(
    private readonly ctx: Context,
    private readonly getLlmConfig?: () => Readonly<SharedLlmConfig>,
  ) {}

  async listAvailableModels(): Promise<AvailableModelInfo[]> {
    const mode = this.getLlmConfig?.().mode
    if (mode === 'http-only' || mode === 'agy-acp') return []
    return listAvailableLlmModels(this.ctx)
  }

  async resolveRoute(
    override?: { readonly provider?: string; readonly model?: string },
    context?: AuxiliaryLlmContext,
  ): Promise<AuxiliaryRoute | null> {
    const mode = this.getLlmConfig?.().mode
    if (mode === 'http-only' || mode === 'agy-acp') return null
    const prov = override?.provider?.trim()
    if (prov === 'http' || prov === 'agy-acp') return null

    const session = context?.['session'] as Session | undefined
    const agent = context?.['agent'] as Agent | undefined
    return resolveAuxiliaryRouteAsync(
      this.ctx,
      { provider: override?.provider, model: override?.model },
      session,
      agent,
    )
  }

  async complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    const mode = this.getLlmConfig?.().mode
    if (mode === 'http-only' || mode === 'agy-acp') {
      return {
        ok: false,
        failureClass: 'no_models',
        message: `DSH host LLM bypassed in ${mode} mode`,
        route: params.route,
      }
    }
    if (params.route?.provider === 'http' || params.route?.provider === 'agy-acp') {
      return {
        ok: false,
        failureClass: 'no_models',
        message: `DSH host adapter delegates ${params.route.provider} provider`,
        route: params.route,
      }
    }

    return runAuxiliaryCompletion(this.ctx, {
      route: params.route,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      maxTokens: params.maxTokens,
      timeoutMs: params.timeoutMs,
      purpose: params.purpose,
      sessionId: params.sessionId as Session['id'] | undefined,
      signal: params.signal,
    })
  }
}

/**
 * Create the default DSH auxiliary LLM adapter chain:
 * DSH built-in `ctx.llm` -> Antigravity ACP (`agy acp`) -> HTTP OpenAI-compatible fallback.
 */
export function createDshCompositeLlmAdapter(
  ctx: Context,
  getLlmConfig: () => Readonly<SharedLlmConfig>,
  fetchImpl?: HttpFetchLike,
): CompositeLlmAdapter {
  return new CompositeLlmAdapter([
    new DshLlmAdapter(ctx, getLlmConfig),
    new AgyAcpLlmAdapter(getLlmConfig),
    new HttpOpenAiLlmAdapter(getLlmConfig, fetchImpl),
  ])
}
