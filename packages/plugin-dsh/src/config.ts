/**
 * Cordis / Schemastery plugin configuration for `dsh-magic-memory`.
 * Absorbs Cordis `Volatile<T>` cell unwrapping locally while reusing all
 * canonical defaults and types from `@magic-memory/core`.
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_AUTO_SEARCH,
  DEFAULT_DECISION,
  DEFAULT_DREAMER,
  DEFAULT_EMBEDDING,
  DEFAULT_EXTRACTOR,
  DEFAULT_LLM,
  type MagicMemoryConfigInput,
  type SubagentMemoryMode,
} from '@magic-memory/core'

export * from '@magic-memory/core'

export type MaybeBox<T> = T | Volatile<T> | { readonly get: () => T }

export type MagicMemoryConfig = {
  [K in keyof MagicMemoryConfigInput]: MaybeBox<NonNullable<MagicMemoryConfigInput[K]>>
} & {
  /** Legacy alias tolerated for saved DSH configs predating `subagentPolicy`. */
  includeSubagents?: MaybeBox<SubagentMemoryMode>
}

/** Unwrap a Cordis `Volatile<T>` cell or plain value without mutating the cell. */
export function unwrapVolatile<T>(value: MaybeBox<T> | undefined): T | undefined {
  if (typeof value === 'object' && value !== null && 'get' in value && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get: () => T }).get()
  }
  return value as T | undefined
}

/** Live read-through proxy so `@magic-memory/core` always sees current `.volatile()` cell snapshots. */
export function createLiveConfigView(
  raw: Partial<MagicMemoryConfig>,
  effectiveDbPath: string,
): Partial<MagicMemoryConfigInput> {
  const unwrapDeep = (val: unknown): unknown => {
    const inner = unwrapVolatile(val as MaybeBox<unknown>)
    if (typeof inner === 'object' && inner !== null && !Array.isArray(inner)) {
      return new Proxy(inner as Record<string, unknown>, {
        get: (target, prop) => (typeof prop === 'string' ? unwrapDeep(target[prop]) : Reflect.get(target, prop)),
      })
    }
    return inner
  }
  return new Proxy(raw as Record<string, unknown>, {
    get: (target, prop) => {
      if (prop === 'dbPath') return effectiveDbPath
      return typeof prop === 'string' ? unwrapDeep(target[prop]) : Reflect.get(target, prop)
    },
  }) as Partial<MagicMemoryConfigInput>
}

export const Config = z.object({
  dbPath: z
    .string()
    .default('')
    .description('Absolute path to SQLite WAL database (defaults to $DSH_HOME/magic-memory/memory.db or shared ~/.magic-memory/memory.db).'),
  enabled: z.boolean().default(true).volatile().description('Enable or pause Magic Memory injection, extraction, and maintenance.'),
  injectOnStart: z.boolean().default(true).volatile().description('Inject deterministic baseline project memories and user profile on step 1.'),
  reanchorAfterCompaction: z.boolean().default(true).volatile().description('Re-anchor baseline memories once after native DSH compaction finishes.'),
  subagentPolicy: z
    .union(['search-only', 'full', 'off'] as const)
    .default('search-only')
    .volatile()
    .description('Memory access level for delegated subagent sessions.'),
  baselineBudgetTokens: z
    .number().step(100).min(200).max(32_000).default(1000).volatile()
    .description('Approximate token budget for the frozen baseline project-memory snapshot.'),
  userProfileBudgetTokens: z
    .number().step(50).min(100).max(8_000).default(600).volatile()
    .description('Approximate token budget for cross-project user profile memories.'),
  autoSearch: z
    .object({
      enabled: z.boolean().default(DEFAULT_AUTO_SEARCH.enabled),
      scoreThreshold: z.number().min(0.05).max(1).default(DEFAULT_AUTO_SEARCH.scoreThreshold),
      maxHints: z.number().step(1).min(1).max(10).default(DEFAULT_AUTO_SEARCH.maxHints),
      minPromptChars: z.number().step(1).min(4).max(200).default(DEFAULT_AUTO_SEARCH.minPromptChars),
    })
    .default(DEFAULT_AUTO_SEARCH)
    .volatile()
    .description('Tail-only recall hint attached to new user messages (zero prefix cache bust).'),
  embedding: z
    .object({
      provider: z.union(['off', 'openai-compatible', 'gemini'] as const).default(DEFAULT_EMBEDDING.provider),
      endpoint: z.string().default(DEFAULT_EMBEDDING.endpoint),
      model: z.string().default(DEFAULT_EMBEDDING.model),
      apiKey: z.string().role('secret').default(''),
      apiKeyEnv: z.string().default(DEFAULT_EMBEDDING.apiKeyEnv),
      timeoutMs: z.number().step(500).min(1000).max(120_000).default(DEFAULT_EMBEDDING.timeoutMs),
    })
    .default(DEFAULT_EMBEDDING)
    .volatile()
    .description('Optional OpenAI-compatible or Gemini remote embedding provider for hybrid reranking.'),
  decision: z
    .object({
      mode: z.union(['off', 'shadow', 'active'] as const).default(DEFAULT_DECISION.mode),
      endpoint: z.string().default(DEFAULT_DECISION.endpoint),
      model: z.string().default(DEFAULT_DECISION.model),
      apiKey: z.string().role('secret').default(''),
      apiKeyEnv: z.string().default(DEFAULT_DECISION.apiKeyEnv),
      timeoutMs: z.number().step(100).min(300).max(15_000).default(DEFAULT_DECISION.timeoutMs),
      autoSearchThreshold: z.number().step(0.05).min(0.05).max(0.99).default(DEFAULT_DECISION.autoSearchThreshold),
      autoSearchGate: z.boolean().default(DEFAULT_DECISION.autoSearchGate),
      backgroundGate: z.boolean().default(DEFAULT_DECISION.backgroundGate),
    })
    .default(DEFAULT_DECISION)
    .volatile()
    .description('Optional Gemini Decision 2 semantic gate for Auto-Search reranking and background extraction/curation.'),
  llm: z
    .object({
      mode: z
        .union([
          'host-or-http',
          'http-only',
          'agy-acp',
          z.transform(z.const('cli-fallback'), () => 'host-or-http' as const).hidden(),
        ] as const)
        .default(DEFAULT_LLM.mode),
      acpBinaryPath: z.string().default(DEFAULT_LLM.acpBinaryPath ?? ''),
      acpModel: z.string().default(DEFAULT_LLM.acpModel ?? 'gemini-helium-low'),
      endpoint: z.string().default(DEFAULT_LLM.endpoint),
      model: z.string().default(DEFAULT_LLM.model),
      apiKey: z.string().role('secret').default(''),
      apiKeyEnv: z.string().default(DEFAULT_LLM.apiKeyEnv),
      timeoutMs: z.number().step(1000).min(5000).max(300_000).default(DEFAULT_LLM.timeoutMs),
    })
    .default(DEFAULT_LLM)
    .volatile()
    .description('Auxiliary LLM routing for background extraction and Dreamer curation.'),
  extractor: z
    .object({
      enabled: z.boolean().default(DEFAULT_EXTRACTOR.enabled),
      provider: z.string().default(DEFAULT_EXTRACTOR.provider),
      model: z.string().default(DEFAULT_EXTRACTOR.model),
    })
    .default(DEFAULT_EXTRACTOR)
    .volatile()
    .description('Out-of-band background session fact and episode extractor.'),
  dreamer: z
    .object({
      enabled: z.boolean().default(DEFAULT_DREAMER.enabled),
      provider: z.string().default(DEFAULT_DREAMER.provider),
      model: z.string().default(DEFAULT_DREAMER.model),
      auditEnabled: z.boolean().default(DEFAULT_DREAMER.auditEnabled),
      auditProvider: z.string().default(DEFAULT_DREAMER.auditProvider),
      auditModel: z.string().default(DEFAULT_DREAMER.auditModel),
      auditEffort: z.union(['low', 'medium', 'high', 'xhigh'] as const).default(DEFAULT_DREAMER.auditEffort),
    })
    .default(DEFAULT_DREAMER)
    .volatile()
    .description('Scheduled background Dreamer self-maintenance loop (housekeep + curate + full audit).'),
})
