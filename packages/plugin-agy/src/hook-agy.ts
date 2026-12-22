/**
 * Native Antigravity (AGY) lifecycle hook CLI entrypoint (`SessionStart`, `PreInvocation`, `Stop`).
 *
 * Delegates all business logic to `@magic-memory/core`'s canonical `handleAgyHookEvent`
 * (shared 1:1 with the persistent `magic-memoryd` Unix-socket hook server) while providing
 * the standalone fail-open Node.js stdin/stdout fallback binary.
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  handleAgyHookEvent,
  isInternalInvocationEnv,
  type AgyHookOutput,
  type AgyHookPayload,
  type AgyInjectStep,
  type HandleAgyHookOptions,
} from '@magic-memory/core'

export {
  isInternalInvocationEnv,
  type AgyHookOutput,
  type AgyHookPayload,
  type AgyInjectStep,
}
export type HandleHookOptions = HandleAgyHookOptions

export async function handleHookEvent(
  payload: AgyHookPayload,
  options: HandleHookOptions = {},
): Promise<AgyHookOutput> {
  return handleAgyHookEvent(payload, {
    ...options,
    entryFileUrl: options.entryFileUrl ?? import.meta.url,
  })
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function runHookCli(): Promise<void> {
  if (isInternalInvocationEnv(process.env)) {
    process.stdout.write('{}\n')
    return
  }
  try {
    const raw = (await readStdinText()).trim()
    if (!raw) {
      process.stdout.write('{}\n')
      return
    }
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      process.stdout.write('{}\n')
      return
    }
    const result = await handleHookEvent(parsed as AgyHookPayload)
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (err: unknown) {
    process.stderr.write(`[magic-memory:hook-agy] fail-open error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.stdout.write('{}\n')
  }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isExecutedDirectly()) {
  void runHookCli().finally(() => {
    process.exitCode = 0
  })
}
