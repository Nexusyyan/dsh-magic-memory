/**
 * Thin DSH Host <-> Client API bridge over DSH's authenticated exact Fetch route
 * (`ctx.connection.fetch.register({ path: '/api/dsh-magic-memory', ... })`),
 * delegating all RPC actions to `@magic-memory/core`'s `dispatchMagicMemoryAction`.
 *
 * IMPORTANT: Never call `ctx.connection.rpc.intercept('/api', ...)` -- that single
 * slot belongs exclusively to DSH's core API Gateway.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ConnectionRpcHandlerResult, HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { dispatchMagicMemoryAction, type RpcDispatchResolvers } from '@magic-memory/core'
import type { MagicMemoryService } from '../service/memory-service.js'

export const MAGIC_MEMORY_API_PATH = '/api/dsh-magic-memory'

export interface DshRpcBridgeOptions {
  /** Allow privileged administrative actions (`settings.update`, `settings.test*`, `settings.listHttpModels`, `snapshots.restore`). Defaults to `true`. */
  readonly allowAdminRpc?: boolean
}

const DSH_ADMIN_RPC_OPS: ReadonlySet<string> = new Set<string>([
  'settings.update',
  'settings.testLlm',
  'settings.listHttpModels',
  'settings.testEmbedding',
  'settings.testDecision',
  'snapshots.restore',
])

const DSH_DAEMON_PROXIED_RPC_OPS: ReadonlySet<string> = new Set<string>([
  'memories.create',
  'memories.update',
  'memories.archive',
  'memories.restore',
  'memories.revert',
  'memories.unmerge',
  'memories.resolveConflict',
  'dreamer.run',
  'snapshots.create',
  'snapshots.restore',
  'queue.process',
  'queue.requeue',
  'settings.update',
  'settings.reindexEmbeddings',
])

const fail = (code: string, message: string): ConnectionRpcHandlerResult => ({ ok: false, error: { code, message, details: {} } })
const asRecord = (p: unknown): Record<string, unknown> => (typeof p === 'object' && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : {})

export async function dispatchMagicMemoryRpc(
  ctx: Context,
  service: MagicMemoryService,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  options?: DshRpcBridgeOptions,
): Promise<ConnectionRpcHandlerResult> {
  const allowAdminRpc = options?.allowAdminRpc ?? true
  const normalizedOp = endpoint.startsWith('magic-memory/') ? endpoint.slice('magic-memory/'.length) : endpoint
  if (!allowAdminRpc && DSH_ADMIN_RPC_OPS.has(normalizedOp)) {
    return fail('magic-memory/forbidden', `Administrative RPC action "${normalizedOp}" is not permitted in this context`)
  }

  const resolveProjectCwdForSession = (sessionId: string): string | null =>
    (ctx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined)?.get?.(sessionId)?.session.header.cwd ?? null

  if (DSH_DAEMON_PROXIED_RPC_OPS.has(normalizedOp) && service.isDaemonProxyEnabled?.()) {
    const forwardedPayload = { ...asRecord(payload) }
    const rawSessionId = typeof forwardedPayload['sessionId'] === 'string' ? forwardedPayload['sessionId'].trim() : ''
    if (rawSessionId && !forwardedPayload['projectId'] && !forwardedPayload['cwd']) {
      const sessCwd = resolveProjectCwdForSession(rawSessionId)?.trim()
      if (sessCwd) forwardedPayload['cwd'] = sessCwd
    }
    const proxied = await service.proxyDaemonRpc(endpoint, forwardedPayload, { allowAdminRpc }, signal)
    if (proxied.proxied) {
      const env = proxied.envelope
      return env.ok
        ? { ok: true, value: env.value }
        : { ok: false, error: { code: env.error.code, message: env.error.message, details: env.error.details ?? {} } }
    }
    if (proxied.shouldWarn) {
      ctx.logger?.warn?.(
        '[dsh-magic-memory] daemon proxy unavailable for RPC "%s" (%s); falling back to local engine',
        normalizedOp,
        proxied.reason,
      )
    }
  }

  const resolvers: RpcDispatchResolvers & { readonly allowAdminRpc?: boolean } = {
    defaultHarness: 'dsh',
    allowAdminRpc,
    resolveProjectCwdForSession,
  }
  const res = await dispatchMagicMemoryAction(service.engine, endpoint, payload, signal, resolvers)
  return res.ok
    ? { ok: true, value: res.value }
    : { ok: false, error: { code: res.error.code, message: res.error.message, details: res.error.details ?? {} } }
}

export function createMagicMemoryFetchHandler(
  ctx: Context,
  service: MagicMemoryService,
  options?: DshRpcBridgeOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method && request.method.toUpperCase() !== 'POST') {
      return Response.json(fail('http/method-not-allowed', 'Method not allowed'), { status: 405 })
    }
    let raw: unknown
    try { raw = await request.json() } catch {
      return Response.json(fail('magic-memory/bad-json', 'Request body must be valid JSON'), { status: 400 })
    }
    const reqObj = asRecord(raw)
    const op = typeof reqObj['op'] === 'string' ? reqObj['op'].trim() : ''
    if (!op) return Response.json(fail('magic-memory/missing-op', 'Request body must include string `op`'), { status: 400 })
    return Response.json(await dispatchMagicMemoryRpc(ctx, service, op, reqObj['payload'], request.signal, options), { status: 200 })
  }
}

export function registerRpcBridge(ctx: Context, service: MagicMemoryService): void {
  ctx.inject(['connection'], (connCtx: Context) => {
    const connection = connCtx.get('connection') as HostConnectionHandle | undefined
    if (!connection?.fetch?.register) return
    try {
      connCtx.effect(
        () => connection.fetch.register({
          path: MAGIC_MEMORY_API_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: createMagicMemoryFetchHandler(ctx, service),
        }),
        'dsh-magic-memory /api/dsh-magic-memory route',
      )
    } catch (err) {
      ctx.logger?.warn?.('[dsh-magic-memory] failed to register API route %s: %o', MAGIC_MEMORY_API_PATH, err)
    }
  })
}
