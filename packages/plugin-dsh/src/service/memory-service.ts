/**
 * Thin Cordis Service (`ctx.magicMemory`) wrapping `@magic-memory/core`'s `MemoryEngine`.
 * Preserves `$DSH_HOME` + `~/.magic-memory` dual-track DB resolution and delegates all
 * `MemoryEngine` methods/sub-services via prototype forwarding + TS interface merging.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  MemoryEngine,
  readSharedConfigFile,
  resolveSharedConfigPath,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  type DreamCallback,
  type ExtractCallback,
  type FetchLike,
  type HttpFetchLike,
  type ProcessQueueCallback,
} from '@magic-memory/core'
import { createDshCompositeLlmAdapter } from '../background/llm-helper.js'
import { createLiveConfigView, unwrapVolatile, type MagicMemoryConfig } from '../config.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    magicMemory: MagicMemoryService
  }
}

export interface MagicMemoryServiceDeps {
  readonly fetchImpl?: FetchLike
}

export type { DreamCallback, ExtractCallback, ProcessQueueCallback }

/**
 * Dual-track DB path resolver for standalone DSH and shared cross-agent setups:
 * 1. Explicit `':memory:'` stays `':memory:'`.
 * 2. `MAGIC_MEMORY_DB` env var always overrides disk path.
 * 3. Default `$DSH_HOME/magic-memory/memory.db` follows `~/.magic-memory/config.json#dbPath`
 *    when present; any other explicit path is respected verbatim.
 * 4. Empty path honors shared config / existing `~/.magic-memory/memory.db`, else `$DSH_HOME`.
 */
export function resolveDshDbPath(configuredDbPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = configuredDbPath?.trim() ?? ''
  if (trimmed === ':memory:') return ':memory:'

  const fromEnv = env['MAGIC_MEMORY_DB']?.trim()
  if (fromEnv) return fromEnv === ':memory:' ? ':memory:' : resolve(fromEnv)

  const dshHome = env['DSH_HOME']?.trim() ? resolve(env['DSH_HOME'].trim()) : join(homedir(), '.dsh')
  const defaultDshPath = join(dshHome, 'magic-memory', 'memory.db')
  const sharedCfgDbPath = readSharedConfigFile(resolveSharedConfigPath(env)).dbPath?.trim()

  if (trimmed) {
    const resolvedConfigured = resolve(trimmed)
    if (resolvedConfigured === defaultDshPath && sharedCfgDbPath) {
      return sharedCfgDbPath === ':memory:' ? ':memory:' : resolve(sharedCfgDbPath)
    }
    return resolvedConfigured
  }

  if (sharedCfgDbPath) return resolveSharedDbPath(env)
  const sharedDefaultDb = join(resolveSharedHomeDir(env), 'memory.db')
  return existsSync(sharedDefaultDb) ? sharedDefaultDb : defaultDshPath
}

const ENGINE_SUBSERVICES = [
  'storage', 'leases', 'embeddings', 'decisions', 'searchEngine', 'projectResolver',
  'turnQueue', 'snapshots', 'store', 'settings', 'maintenance', 'defaultHarness',
] as const

export interface MagicMemoryService extends MemoryEngine {}

export class MagicMemoryService extends Service {
  readonly engine: MemoryEngine

  constructor(ctx: Context, config: Partial<MagicMemoryConfig> = {}, deps: MagicMemoryServiceDeps = {}) {
    super(ctx, 'magicMemory')

    const effectiveDbPath = resolveDshDbPath(unwrapVolatile(config.dbPath))
    this.engine = new MemoryEngine(createLiveConfigView(config, effectiveDbPath), {
      fetchImpl: deps.fetchImpl,
      defaultHarness: 'dsh',
    })

    this.engine.setLlmAdapter(
      createDshCompositeLlmAdapter(
        ctx,
        () => this.engine.getConfig().llm,
        deps.fetchImpl as unknown as HttpFetchLike | undefined,
      ),
    )

    for (const key of ENGINE_SUBSERVICES) {
      Object.defineProperty(this, key, { value: this.engine[key], enumerable: true, configurable: true })
    }

    ctx.effect(() => () => {
      this.engine.dispose()
    })
  }
}

for (const key of Object.getOwnPropertyNames(MemoryEngine.prototype)) {
  if (key === 'constructor' || key in MagicMemoryService.prototype) continue
  const fn = Object.getOwnPropertyDescriptor(MemoryEngine.prototype, key)?.value
  if (typeof fn !== 'function') continue
  Object.defineProperty(MagicMemoryService.prototype, key, {
    configurable: true,
    writable: true,
    value(this: MagicMemoryService, ...args: unknown[]) {
      return (fn as (this: MemoryEngine, ...a: unknown[]) => unknown).apply(this.engine, args)
    },
  })
}
