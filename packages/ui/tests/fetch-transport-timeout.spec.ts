import { describe, expect, it } from 'vitest'
import { createFetchTransport } from '../src/api.js'

describe('createFetchTransport timeout hardening', () => {
  it('aborts hanging fetch requests via default AbortController timeout even when caller omits signal', async () => {
    let observedSignal: AbortSignal | undefined
    const hangingFetch: typeof fetch = (_input, init) => {
      observedSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        })
      })
    }

    const transport = createFetchTransport(hangingFetch, '/api/magic-memory', 'secret-token', {
      timeoutMs: 80,
    })

    await expect(transport('overview', {})).rejects.toThrow(/timed out/i)
    expect(observedSignal).toBeDefined()
    expect(observedSignal?.aborted).toBe(true)
  })

  it('forwards caller AbortSignal cancellation immediately', async () => {
    const hangingFetch: typeof fetch = (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('caller aborted'))
        })
      })
    }

    const transport = createFetchTransport(hangingFetch, '/api/magic-memory', undefined, {
      timeoutMs: 5_000,
    })
    const caller = new AbortController()
    setTimeout(() => caller.abort(new Error('manual cancel')), 20)

    await expect(transport('overview', {}, caller.signal)).rejects.toThrow(/manual cancel/i)
  })
})
