/**
 * Thin DSH Host <-> Client API bridge over DSH's authenticated exact Fetch route
 * (`ctx.connection.fetch.register({ path: '/api/dsh-magic-memory', ... })`),
 * delegating all RPC actions to `@magic-memory/core`'s `dispatchMagicMemoryAction`.
 *
 * IMPORTANT: Never call `ctx.connection.rpc.intercept('/api', ...)` — that single
 * slot belongs exclusively to DSH's core API Gateway.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ConnectionRpcHandlerResult, HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { dispatchMagicMemoryAction } from '@magic-memory/core'
import type { MagicMemoryService } from '../service/memory-service.js'

export const MAGIC_MEMORY_API_PATH = '/api/dsh-magic-memory'

function fail(code: string, message: string): ConnectionRpcHandlerResult {
  return { ok: false, error: { code, message, details: {} } }
}

function asRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
}

export async function dispatchMagicMemoryRpc(
  ctx: Context,
  service: MagicMemoryService,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<ConnectionRpcHandlerResult> {
  const result = await dispatchMagicMemoryAction(
    service.engine,
    endpoint,
    payload,
    signal,
    {
      defaultHarness: 'dsh',
      resolveProjectCwdForSession: (sessionId: string) => {
        const agents = ctx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined
        const liveAgent = agents?.get?.(sessionId)
        return liveAgent?.session.header.cwd ?? null
      },
    },
  )

  if (result.ok) {
    return { ok: true, value: result.value }
  }
  return {
    ok: false,
    error: {
      code: result.error.code,
      message: result.error.message,
      details: result.error.details ?? {},
    },
  }
}

export function createMagicMemoryFetchHandler(
  ctx: Context,
  service: MagicMemoryService,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return Response.json(fail('magic-memory/bad-json', 'Request body must be valid JSON'), { status: 400 })
    }
    const reqObj = asRecord(raw)
    const op = typeof reqObj['op'] === 'string' ? reqObj['op'].trim() : ''
    if (!op) {
      return Response.json(fail('magic-memory/missing-op', 'Request body must include string `op`'), { status: 400 })
    }
    const result = await dispatchMagicMemoryRpc(ctx, service, op, reqObj['payload'], request.signal)
    return Response.json(result, { status: 200 })
  }
}

export function registerRpcBridge(ctx: Context, service: MagicMemoryService): void {
  ctx.inject(['connection'], (connCtx: Context) => {
    const connection = connCtx.get('connection') as HostConnectionHandle | undefined
    if (!connection?.fetch?.register) return

    try {
      connCtx.effect(
        () =>
          connection.fetch.register({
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
