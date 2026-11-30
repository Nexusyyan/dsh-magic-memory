/**
 * Plugin configuration schema (Schemastery) with live `.volatile()` fields so
 * DSH's Plugins Settings page renders an editable form automatically.
 * Reuses all defaults & types from `@magic-memory/core`.
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_AUTO_SEARCH,
  DEFAULT_DREAMER,
  DEFAULT_DREAMER_INTERVALS,
  DEFAULT_EMBEDDING,
  DEFAULT_EXTRACTOR,
  DEFAULT_LLM,
  getDreamTaskIntervalMinutes,
  readConfigSnapshot,
  unwrapVolatile,
  type AutoSearchConfig,
  type DreamerConfig,
  type DreamerTaskIntervals,
  type EmbeddingConfig,
  type EmbeddingProviderMode,
  type ExtractorConfig,
  type MagicMemoryConfigInput,
  type ResolvedConfig,
  type SharedLlmConfig,
  type SubagentMemoryMode,
} from '@magic-memory/core'

export {
  DEFAULT_AUTO_SEARCH,
  DEFAULT_DREAMER,
  DEFAULT_DREAMER_INTERVALS,
  DEFAULT_EMBEDDING,
  DEFAULT_EXTRACTOR,
  DEFAULT_LLM,
  getDreamTaskIntervalMinutes,
  readConfigSnapshot,
  unwrapVolatile,
}

export type {
  AutoSearchConfig,
  DreamerConfig,
  DreamerTaskIntervals,
  EmbeddingConfig,
  EmbeddingProviderMode,
  ExtractorConfig,
  MagicMemoryConfigInput,
  ResolvedConfig,
  SharedLlmConfig,
  SubagentMemoryMode,
}

export interface MagicMemoryConfig {
  dbPath: string
  enabled: Volatile<boolean> | boolean
  injectOnStart: Volatile<boolean> | boolean
  reanchorAfterCompaction: Volatile<boolean> | boolean
  includeSubagents: Volatile<SubagentMemoryMode> | SubagentMemoryMode
  baselineBudgetTokens: Volatile<number> | number
  userProfileBudgetTokens: Volatile<number> | number
  deltaBudgetTokens: Volatile<number> | number
  maxMemoryChars: Volatile<number> | number
  autoSearch: Volatile<Partial<AutoSearchConfig>> | Partial<AutoSearchConfig>
  embedding: Volatile<Partial<EmbeddingConfig>> | Partial<EmbeddingConfig>
  extractor: Volatile<Partial<ExtractorConfig>> | Partial<ExtractorConfig>
  dreamer:
    | Volatile<
        Partial<Omit<DreamerConfig, 'taskIntervalsMinutes'>> & {
          taskIntervalsMinutes?: Partial<DreamerTaskIntervals>
        }
      >
    | (Partial<Omit<DreamerConfig, 'taskIntervalsMinutes'>> & {
        taskIntervalsMinutes?: Partial<DreamerTaskIntervals>
      })
  llm?: Volatile<Partial<SharedLlmConfig>> | Partial<SharedLlmConfig>
}

export const Config = z.object({
  dbPath: z
    .string()
    .default('')
    .description(
      'Absolute path to the SQLite WAL database (defaults to $DSH_HOME/magic-memory/memory.db via bundle patch, or ~/.magic-memory/memory.db when shared config / MAGIC_MEMORY_DB is set).',
    ),
  enabled: z
    .boolean()
    .default(true)
    .volatile()
    .description('Enable or pause Magic Memory injection, extraction, and maintenance.'),
  injectOnStart: z
    .boolean()
    .default(true)
    .volatile()
    .description('Inject deterministic baseline project memories and user profile on step 1.'),
  reanchorAfterCompaction: z
    .boolean()
    .default(true)
    .volatile()
    .description('Re-anchor baseline memories once after native DSH compaction finishes.'),
  includeSubagents: z
    .union(['search-only', 'full', 'off'] as const)
    .default('search-only')
    .volatile()
    .description('Memory access level for delegated subagent sessions.'),
  baselineBudgetTokens: z
    .number()
    .step(100)
    .min(200)
    .max(32_000)
    .default(3200)
    .volatile()
    .description('Approximate token budget for the frozen baseline project-memory snapshot.'),
  userProfileBudgetTokens: z
    .number()
    .step(50)
    .min(100)
    .max(8_000)
    .default(600)
    .volatile()
    .description('Approximate token budget for cross-project user profile memories.'),
  deltaBudgetTokens: z
    .number()
    .step(50)
    .min(100)
    .max(8_000)
    .default(800)
    .volatile()
    .description('Approximate token budget for manual /ctx-sync incremental memory deltas.'),
  maxMemoryChars: z
    .number()
    .step(100)
    .min(200)
    .max(10_000)
    .default(1500)
    .volatile()
    .description('Maximum characters per individual memory entry.'),
  autoSearch: z
    .object({
      enabled: z.boolean().default(DEFAULT_AUTO_SEARCH.enabled),
      scoreThreshold: z.number().min(0.05).max(1).default(DEFAULT_AUTO_SEARCH.scoreThreshold),
      maxHints: z.number().step(1).min(1).max(10).default(DEFAULT_AUTO_SEARCH.maxHints),
      minPromptChars: z.number().step(1).min(4).max(200).default(DEFAULT_AUTO_SEARCH.minPromptChars),
    })
    .default(DEFAULT_AUTO_SEARCH)
    .volatile()
    .description('Tail-only vague recall hint attached to new user messages (zero prefix cache bust).'),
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
    .description('Optional OpenAI-compatible remote embedding provider for hybrid semantic reranking.'),
  extractor: z
    .object({
      enabled: z.boolean().default(DEFAULT_EXTRACTOR.enabled),
      triggerTokens: z.number().step(500).min(1000).max(200_000).default(DEFAULT_EXTRACTOR.triggerTokens),
      onCompaction: z.boolean().default(DEFAULT_EXTRACTOR.onCompaction),
      cooldownSeconds: z.number().step(10).min(0).max(3600).default(DEFAULT_EXTRACTOR.cooldownSeconds),
      provider: z.string().default(DEFAULT_EXTRACTOR.provider),
      model: z.string().default(DEFAULT_EXTRACTOR.model),
      maxOutputTokens: z.number().step(128).min(256).max(16_384).default(DEFAULT_EXTRACTOR.maxOutputTokens),
      autoPromote: z.boolean().default(DEFAULT_EXTRACTOR.autoPromote),
    })
    .default(DEFAULT_EXTRACTOR)
    .volatile()
    .description('Out-of-band background session fact & episode extractor (Historian knowledge layer).'),
  dreamer: z
    .object({
      enabled: z.boolean().default(DEFAULT_DREAMER.enabled),
      tickIntervalMinutes: z.number().step(1).min(1).max(1440).default(DEFAULT_DREAMER.tickIntervalMinutes),
      provider: z.string().default(DEFAULT_DREAMER.provider),
      model: z.string().default(DEFAULT_DREAMER.model),
      maxOutputTokens: z.number().step(128).min(512).max(16_384).default(DEFAULT_DREAMER.maxOutputTokens),
      timeoutMs: z.number().step(1000).min(5000).max(300_000).default(DEFAULT_DREAMER.timeoutMs),
      recencyDays: z.number().step(1).min(1).max(365).default(DEFAULT_DREAMER.recencyDays),
      userMemoriesEnabled: z.boolean().default(DEFAULT_DREAMER.userMemoriesEnabled),
      userPromoteThreshold: z.number().step(1).min(2).max(20).default(DEFAULT_DREAMER.userPromoteThreshold),
      taskIntervalsMinutes: z
        .object({
          'map-memories': z.number().step(10).min(0).default(DEFAULT_DREAMER_INTERVALS['map-memories']),
          verify: z.number().step(10).min(0).default(DEFAULT_DREAMER_INTERVALS.verify),
          curate: z.number().step(10).min(0).default(DEFAULT_DREAMER_INTERVALS.curate),
          'classify-memories': z.number().step(10).min(0).default(DEFAULT_DREAMER_INTERVALS['classify-memories']),
          retrospective: z.number().step(10).min(0).default(DEFAULT_DREAMER_INTERVALS.retrospective),
          'review-user-memories': z.number().step(10).min(0).default(DEFAULT_DREAMER_INTERVALS['review-user-memories']),
        })
        .default(DEFAULT_DREAMER_INTERVALS),
    })
    .default(DEFAULT_DREAMER)
    .volatile()
    .description('Scheduled background Dreamer self-maintenance loop (set a task interval to 0 to disable it).'),
})
