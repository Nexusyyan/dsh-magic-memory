/**
 * DSH host auxiliary LLM adapter over `ctx.llm.stream()` composed ahead of
 * `@magic-memory/core`'s mode-routed ACP/HTTP adapter chain.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, createSystemMessage, type GenerateOptions, type RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  CompositeLlmAdapter,
  createDefaultLlmAdapter,
  withTimeoutSignal,
  type AuxiliaryCompletionRequest,
  type AuxiliaryLlmAdapter,
  type AuxiliaryLlmContext,
  type AuxiliaryLlmFailure,
  type AuxiliaryLlmOutcome,
  type AuxiliaryLlmResult,
  type AuxiliaryRoute,
  type AvailableModelInfo,
  type DreamFailureClass,
  type HttpFetchLike,
  type SharedLlmConfig,
} from '@magic-memory/core'

export type { AuxiliaryLlmFailure, AuxiliaryLlmOutcome, AuxiliaryLlmResult, AuxiliaryRoute }

interface HostLlmModelEntry {
  readonly provider?: string
  readonly id?: string
  readonly model?: string
  readonly name?: string
  readonly description?: string
}

interface HostLlmServiceLike {
  listProviders?: () => readonly { readonly id: string; readonly name?: string }[]
  listModels?: (provider?: string) => Promise<readonly HostLlmModelEntry[]> | readonly HostLlmModelEntry[]
  stream?: (opts: GenerateOptions) => AsyncIterable<unknown>
}

const DELEGATED_PROVIDERS = new Set(['http', 'agy-acp'])

export const isDelegatedLlmMode = (mode?: string): boolean => mode === 'http-only' || mode === 'agy-acp'

const getHostLlm = (ctx: Context): HostLlmServiceLike | undefined => ctx.get('llm') as HostLlmServiceLike | undefined

const failOutcome = (
  failureClass: DreamFailureClass,
  message: string,
  route: AuxiliaryRoute | null,
): AuxiliaryLlmFailure => ({ ok: false, failureClass, message, route })

function validRoute(provider?: string, model?: string): AuxiliaryRoute | null {
  const p = provider?.trim() ?? ''
  const m = model?.trim() ?? ''
  return p && m ? { provider: p, model: m } : null
}

function resolveRouteFromRuntime(
  ctx: Context,
  override: { readonly provider?: string; readonly model?: string },
  session?: Session,
  agent?: Agent,
  visitedAgents = false,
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
          const r = validRoute(ev.data.message.source.provider, ev.data.message.source.model)
          if (r) return r
        }
      }
    } catch { /* ignore if session inspection is unavailable */ }

    const headerCfg = typeof session.requestHeader === 'function' ? session.requestHeader()?.config : undefined
    const fromHeader = validRoute(headerCfg?.provider, headerCfg?.model)
    if (fromHeader) return fromHeader
  }

  if (agent) {
    const current = agent.model?.current?.()
    const fromCurrent = validRoute(current?.provider, current?.model)
    if (fromCurrent) return fromCurrent
    const fromOptions = validRoute(agent.options?.provider, agent.options?.model)
    if (fromOptions) return fromOptions
  }

  if (!visitedAgents) {
    const agents = ctx.get('agents') as { list?: () => readonly Agent[] } | undefined
    for (const live of agents?.list?.() ?? []) {
      const fromLive = resolveRouteFromRuntime(ctx, {}, live.session, live, true)
      if (fromLive) return fromLive
    }
  }
  return null
}

/** Enumerate currently registered DSH host LLM providers and models. */
export async function listAvailableLlmModels(ctx: Context): Promise<AvailableModelInfo[]> {
  const llm = getHostLlm(ctx)
  if (!llm?.listModels) return []

  const results: AvailableModelInfo[] = []
  const seen = new Set<string>()
  const push = (provider: string, providerName: string, entry: HostLlmModelEntry): void => {
    const p = (entry.provider ?? provider).trim()
    const id = (entry.id ?? entry.model ?? '').trim()
    if (!p || !id) return
    const key = `${p}::${id}`
    if (seen.has(key)) return
    seen.add(key)
    results.push({
      provider: p,
      providerName: providerName.trim() || p,
      id,
      name: (entry.name ?? '').trim() || id,
      ...(entry.description ? { description: entry.description } : {}),
    })
  }

  if (typeof llm.listProviders === 'function') {
    let providers: readonly { readonly id: string; readonly name?: string }[] = []
    try { providers = llm.listProviders() ?? [] } catch { providers = [] }
    await Promise.all(
      providers.map(async prov => {
        if (!prov?.id) return
        try {
          const models = await llm.listModels!(prov.id)
          if (Array.isArray(models)) for (const entry of models) push(prov.id, prov.name ?? prov.id, entry)
        } catch { /* ignore individual provider discovery failure */ }
      }),
    )
    if (results.length > 0) return results
  }

  try {
    const models = await llm.listModels()
    if (Array.isArray(models)) for (const entry of models) push('', entry.provider ?? '', entry)
  } catch { /* ignore when listModels requires a provider argument */ }
  return results
}

/** Resolve auxiliary route: explicit override -> active session/agent -> first `ctx.llm` model. */
export async function resolveAuxiliaryRoute(
  ctx: Context,
  override: { readonly provider?: string; readonly model?: string } = {},
  session?: Session,
  agent?: Agent,
): Promise<AuxiliaryRoute | null> {
  const direct = resolveRouteFromRuntime(ctx, override, session, agent)
  if (direct) return direct
  const catalog = await listAvailableLlmModels(ctx)
  return catalog.length > 0 ? { provider: catalog[0]!.provider, model: catalog[0]!.id } : null
}

/** Execute a single tool-free auxiliary completion through `ctx.llm.stream()`. */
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
  if (!params.route) return failOutcome('no_models', 'No provider/model route available for auxiliary Magic Memory task', null)
  const llm = getHostLlm(ctx)
  if (!llm?.stream) return failOutcome('no_models', 'ctx.llm service is unavailable', params.route)

  const timeout = withTimeoutSignal(params.timeoutMs, params.signal, `auxiliary LLM call timed out after ${params.timeoutMs}ms`)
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
    signal: timeout.signal,
  }

  try {
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(options as GenerateOptions) as AsyncIterable<Parameters<BlockAssembler['push']>[0]>) {
      assembler.push(chunk)
    }

    const finish = assembler.finish
    if (finish.kind === 'aborted') {
      return failOutcome(
        timeout.isTimedOut() ? 'provider_timeout' : 'aborted',
        timeout.isTimedOut() ? `Timed out after ${params.timeoutMs}ms` : 'Auxiliary completion aborted',
        params.route,
      )
    }
    if (finish.kind === 'error') return failOutcome('provider_error', finish.failure?.message ?? 'Provider stream error', params.route)
    if (finish.kind === 'max-tokens') return failOutcome('parse_failed', 'Auxiliary completion truncated at maxTokens cap', params.route)

    const text = assembler.blocks()
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim()

    return text
      ? { ok: true, text, route: params.route }
      : failOutcome('empty_completion', 'Provider returned an empty completion', params.route)
  } catch (err: unknown) {
    if (timeout.isTimedOut()) return failOutcome('provider_timeout', `Timed out after ${params.timeoutMs}ms`, params.route)
    if (params.signal?.aborted) return failOutcome('aborted', 'Auxiliary completion cancelled by caller', params.route)
    return failOutcome('provider_error', err instanceof Error ? err.message : String(err), params.route)
  } finally {
    timeout.cleanup()
  }
}

/** `AuxiliaryLlmAdapter` backed by DSH's built-in `ctx.llm.stream()` service. */
export class DshLlmAdapter implements AuxiliaryLlmAdapter {
  readonly name = 'dsh-host'

  constructor(
    private readonly ctx: Context,
    private readonly getLlmConfig?: () => Readonly<SharedLlmConfig>,
  ) {}

  private isBypassed(provider?: string): boolean {
    if (isDelegatedLlmMode(this.getLlmConfig?.().mode)) return true
    const p = provider?.trim() ?? ''
    return p.length > 0 && DELEGATED_PROVIDERS.has(p)
  }

  listAvailableModels(): Promise<AvailableModelInfo[]> {
    return this.isBypassed() ? Promise.resolve([]) : listAvailableLlmModels(this.ctx)
  }

  resolveRoute(override?: { readonly provider?: string; readonly model?: string }, context?: AuxiliaryLlmContext): Promise<AuxiliaryRoute | null> {
    if (this.isBypassed(override?.provider)) return Promise.resolve(null)
    return resolveAuxiliaryRoute(this.ctx, override, context?.['session'] as Session | undefined, context?.['agent'] as Agent | undefined)
  }

  complete(params: AuxiliaryCompletionRequest): Promise<AuxiliaryLlmOutcome> {
    if (this.isBypassed(params.route?.provider)) {
      return Promise.resolve(failOutcome('no_models', 'DSH host LLM bypassed for delegated mode/provider', params.route))
    }
    return runAuxiliaryCompletion(this.ctx, { ...params, sessionId: params.sessionId as Session['id'] | undefined })
  }
}

/** Create the default DSH auxiliary LLM chain: DSH `ctx.llm` -> mode-routed HTTP/ACP. */
export function createDshCompositeLlmAdapter(
  ctx: Context,
  getLlmConfig: () => Readonly<SharedLlmConfig>,
  fetchImpl?: HttpFetchLike,
): CompositeLlmAdapter {
  return new CompositeLlmAdapter([
    new DshLlmAdapter(ctx, getLlmConfig),
    createDefaultLlmAdapter(getLlmConfig, { fetchImpl }),
  ])
}
