/**
 * Host-agnostic declarative configuration defaults, snapshot resolution, and shared
 * runtime config (`~/.magic-memory/config.json`) helpers for `@magic-memory/core`.
 * Zero host-framework dependencies (no Cordis, no Schemastery).
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  AutoSearchConfig,
  CoreRuntimeSettings,
  DecisionConfig,
  DecisionMode,
  DreamTaskName,
  DreamerConfig,
  EmbeddingConfig,
  EmbeddingProviderMode,
  ExtractorConfig,
  SharedLlmConfig,
  SharedRuntimeConfig,
  SubagentMemoryMode,
} from './shared/types.js'

export type {
  AutoSearchConfig,
  DecisionConfig,
  DecisionMode,
  DreamerConfig,
  EmbeddingConfig,
  EmbeddingProviderMode,
  ExtractorConfig,
  SharedLlmConfig,
  SharedRuntimeConfig,
  SubagentMemoryMode,
} from './shared/types.js'

export function isEmbeddingProviderMode(value: unknown): value is EmbeddingProviderMode {
  return value === 'off' || value === 'openai-compatible' || value === 'gemini'
}

export function isDecisionMode(value: unknown): value is DecisionMode {
  return value === 'off' || value === 'shadow' || value === 'active'
}

export function isSubagentMemoryMode(value: unknown): value is SubagentMemoryMode {
  return value === 'search-only' || value === 'full' || value === 'off'
}

/** Internal tuning constants removed from user-facing config surface in Route-B. */
export const INTERNAL_CONFIG = {
  maxMemoryChars: 4000,
  extractorTriggerTokens: 12_000,
  extractorCooldownSeconds: 120,
  extractorMaxOutputTokens: 4096,
  dreamerTickIntervalMinutes: 15,
  dreamerCurateIntervalMinutes: 720,
  dreamerHousekeepIntervalMinutes: 360,
  dreamerMaxOutputTokens: 4096,
  dreamerTimeoutMs: 90_000,
  dreamerRecencyDays: 30,
  highlightRetentionDays: 30,
  turnQueueRetentionDays: 14,
  minCategoryCurateItems: 4,
} as const

export interface MagicMemoryConfigInput {
  dbPath?: string
  enabled?: boolean
  injectOnStart?: boolean
  reanchorAfterCompaction?: boolean
  subagentPolicy?: SubagentMemoryMode
  baselineBudgetTokens?: number
  userProfileBudgetTokens?: number
  autoSearch?: Partial<AutoSearchConfig>
  embedding?: Partial<EmbeddingConfig>
  decision?: Partial<DecisionConfig>
  llm?: Partial<SharedLlmConfig>
  extractor?: Partial<ExtractorConfig>
  dreamer?: Partial<DreamerConfig>
}

export interface ResolvedConfig extends CoreRuntimeSettings {
  readonly dbPath: string
  readonly embedding: Readonly<EmbeddingConfig>
  readonly decision: Readonly<DecisionConfig>
  readonly llm: Readonly<SharedLlmConfig>
}

export const DEFAULT_AUTO_SEARCH: Readonly<AutoSearchConfig> = {
  enabled: true,
  scoreThreshold: 0.5,
  maxHints: 4,
  minPromptChars: 13,
}

export const DEFAULT_EMBEDDING: Readonly<EmbeddingConfig> = {
  provider: 'off',
  endpoint: '',
  model: 'text-embedding-3-small',
  apiKey: '',
  apiKeyEnv: 'OPENAI_API_KEY',
  timeoutMs: 15_000,
}

export const DEFAULT_DECISION: Readonly<DecisionConfig> = {
  mode: 'off',
  endpoint: '',
  model: 'gemini-decision-2',
  apiKey: '',
  apiKeyEnv: 'GEMINI_API_KEY',
  timeoutMs: 2_000,
  autoSearchThreshold: 0.5,
  autoSearchGate: true,
  backgroundGate: true,
}

export const DEFAULT_LLM: Readonly<SharedLlmConfig> = {
  mode: 'host-or-http',
  endpoint: '',
  model: '',
  apiKey: '',
  apiKeyEnv: 'OPENAI_API_KEY',
  timeoutMs: 90_000,
  acpBinaryPath: '',
  acpModel: 'gemini-4-hydrogen-low',
}

export const DEFAULT_EXTRACTOR: Readonly<ExtractorConfig> = {
  enabled: true,
  provider: '',
  model: '',
}

export const DEFAULT_DREAMER: Readonly<DreamerConfig> = {
  enabled: true,
  provider: '',
  model: '',
}

function asObj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function pickBool(src: Record<string, unknown>, key: string, fallback: boolean): boolean {
  return typeof src[key] === 'boolean' ? (src[key] as boolean) : fallback
}

function pickStr(src: Record<string, unknown>, key: string, fallback: string): string {
  return typeof src[key] === 'string' ? (src[key] as string) : fallback
}

function pickNum(src: Record<string, unknown>, key: string, fallback: number): number {
  const val = src[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

/** Normalize raw/persisted LLM config, upgrading legacy modes (`cli-fallback` -> `host-or-http`) and ignoring unknown keys. */
export function normalizeSharedLlmConfig(raw?: Partial<SharedLlmConfig> | Record<string, unknown>): SharedLlmConfig {
  const src = asObj(raw)
  const mode = src['mode'] === 'http-only' ? 'http-only' : src['mode'] === 'agy-acp' ? 'agy-acp' : 'host-or-http'
  return {
    mode,
    endpoint: pickStr(src, 'endpoint', DEFAULT_LLM.endpoint),
    model: pickStr(src, 'model', DEFAULT_LLM.model),
    apiKey: pickStr(src, 'apiKey', DEFAULT_LLM.apiKey ?? ''),
    apiKeyEnv: pickStr(src, 'apiKeyEnv', DEFAULT_LLM.apiKeyEnv),
    timeoutMs: pickNum(src, 'timeoutMs', DEFAULT_LLM.timeoutMs),
    acpBinaryPath: pickStr(src, 'acpBinaryPath', DEFAULT_LLM.acpBinaryPath ?? ''),
    acpModel: pickStr(src, 'acpModel', DEFAULT_LLM.acpModel ?? 'gemini-4-hydrogen-low'),
  }
}

/**
 * Snapshot all core configuration fields into an immutable resolved object.
 * Silently ignores unknown legacy keys (e.g. `separateModel`, `taskIntervalsMinutes`,
 * `deltaBudgetTokens`, `autoPromote`) and gracefully maps legacy `includeSubagents`.
 */
export function readConfigSnapshot(raw: Partial<MagicMemoryConfigInput> | Record<string, unknown> = {}): ResolvedConfig {
  const src = asObj(raw)
  const autoSrc = asObj(src['autoSearch'])
  const embSrc = asObj(src['embedding'])
  const decSrc = asObj(src['decision'])
  const extSrc = asObj(src['extractor'])
  const drmSrc = asObj(src['dreamer'])

  const subagentCandidate = src['subagentPolicy'] ?? src['includeSubagents']
  const subagentPolicy: SubagentMemoryMode = isSubagentMemoryMode(subagentCandidate)
    ? subagentCandidate
    : 'search-only'

  return {
    dbPath: pickStr(src, 'dbPath', ''),
    enabled: pickBool(src, 'enabled', true),
    injectOnStart: pickBool(src, 'injectOnStart', true),
    reanchorAfterCompaction: pickBool(src, 'reanchorAfterCompaction', true),
    subagentPolicy,
    baselineBudgetTokens: pickNum(src, 'baselineBudgetTokens', 1000),
    userProfileBudgetTokens: pickNum(src, 'userProfileBudgetTokens', 600),
    autoSearch: {
      enabled: pickBool(autoSrc, 'enabled', DEFAULT_AUTO_SEARCH.enabled),
      scoreThreshold: pickNum(autoSrc, 'scoreThreshold', DEFAULT_AUTO_SEARCH.scoreThreshold),
      maxHints: pickNum(autoSrc, 'maxHints', DEFAULT_AUTO_SEARCH.maxHints),
      minPromptChars: pickNum(autoSrc, 'minPromptChars', DEFAULT_AUTO_SEARCH.minPromptChars),
    },
    embedding: {
      provider: isEmbeddingProviderMode(embSrc['provider']) ? embSrc['provider'] : DEFAULT_EMBEDDING.provider,
      endpoint: pickStr(embSrc, 'endpoint', DEFAULT_EMBEDDING.endpoint),
      model: pickStr(embSrc, 'model', DEFAULT_EMBEDDING.model),
      apiKey: pickStr(embSrc, 'apiKey', DEFAULT_EMBEDDING.apiKey ?? ''),
      apiKeyEnv: pickStr(embSrc, 'apiKeyEnv', DEFAULT_EMBEDDING.apiKeyEnv),
      timeoutMs: pickNum(embSrc, 'timeoutMs', DEFAULT_EMBEDDING.timeoutMs),
    },
    decision: {
      mode: isDecisionMode(decSrc['mode']) ? decSrc['mode'] : DEFAULT_DECISION.mode,
      endpoint: pickStr(decSrc, 'endpoint', DEFAULT_DECISION.endpoint),
      model: pickStr(decSrc, 'model', DEFAULT_DECISION.model),
      apiKey: pickStr(decSrc, 'apiKey', DEFAULT_DECISION.apiKey ?? ''),
      apiKeyEnv: pickStr(decSrc, 'apiKeyEnv', DEFAULT_DECISION.apiKeyEnv),
      timeoutMs: pickNum(decSrc, 'timeoutMs', DEFAULT_DECISION.timeoutMs),
      autoSearchThreshold: pickNum(decSrc, 'autoSearchThreshold', DEFAULT_DECISION.autoSearchThreshold),
      autoSearchGate: pickBool(decSrc, 'autoSearchGate', DEFAULT_DECISION.autoSearchGate),
      backgroundGate: pickBool(decSrc, 'backgroundGate', DEFAULT_DECISION.backgroundGate),
    },
    extractor: {
      enabled: pickBool(extSrc, 'enabled', DEFAULT_EXTRACTOR.enabled),
      provider: pickStr(extSrc, 'provider', DEFAULT_EXTRACTOR.provider),
      model: pickStr(extSrc, 'model', DEFAULT_EXTRACTOR.model),
    },
    dreamer: {
      enabled: pickBool(drmSrc, 'enabled', DEFAULT_DREAMER.enabled),
      provider: pickStr(drmSrc, 'provider', DEFAULT_DREAMER.provider),
      model: pickStr(drmSrc, 'model', DEFAULT_DREAMER.model),
    },
    llm: normalizeSharedLlmConfig(asObj(src['llm'])),
  }
}

export function getDreamTaskIntervalMinutes(task: DreamTaskName): number {
  return task === 'housekeep'
    ? INTERNAL_CONFIG.dreamerHousekeepIntervalMinutes
    : INTERNAL_CONFIG.dreamerCurateIntervalMinutes
}

/** Resolve the neutral shared home directory (`MAGIC_MEMORY_HOME` -> `~/.magic-memory`). */
export function resolveSharedHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['MAGIC_MEMORY_HOME']?.trim()
  return fromEnv && fromEnv.length > 0 ? resolve(fromEnv) : join(homedir(), '.magic-memory')
}

/** Resolve the shared config file path (`<sharedHome>/config.json`). */
export function resolveSharedConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'config.json')
}

/** Read `~/.magic-memory/config.json` safely, returning `{}` if absent or unreadable. */
export function readSharedConfigFile(configPath: string = resolveSharedConfigPath()): SharedRuntimeConfig {
  try {
    if (!existsSync(configPath)) return {}
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    return {
      ...(typeof obj['dbPath'] === 'string' ? { dbPath: obj['dbPath'] } : {}),
      ...(obj['llm'] && typeof obj['llm'] === 'object' && !Array.isArray(obj['llm'])
        ? { llm: normalizeSharedLlmConfig(obj['llm'] as Record<string, unknown>) }
        : {}),
      ...(obj['embedding'] && typeof obj['embedding'] === 'object' && !Array.isArray(obj['embedding'])
        ? { embedding: obj['embedding'] as Partial<EmbeddingConfig> }
        : {}),
      ...(obj['decision'] && typeof obj['decision'] === 'object' && !Array.isArray(obj['decision'])
        ? { decision: obj['decision'] as Partial<DecisionConfig> }
        : {}),
    }
  } catch {
    return {}
  }
}

/** Atomically write `~/.magic-memory/config.json` with restrictive permissions on POSIX. */
export function writeSharedConfigFile(
  config: SharedRuntimeConfig,
  configPath: string = resolveSharedConfigPath(),
): void {
  const parent = dirname(configPath)
  mkdirSync(parent, { recursive: true })
  if (process.platform !== 'win32') {
    try { chmodSync(parent, 0o700) } catch { /* non-fatal */ }
  }
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, configPath)
  if (process.platform !== 'win32') {
    try { chmodSync(configPath, 0o600) } catch { /* non-fatal */ }
  }
}

/**
 * Resolve the canonical shared SQLite database path:
 * 1. `MAGIC_MEMORY_DB` environment variable
 * 2. `~/.magic-memory/config.json#dbPath`
 * 3. `~/.magic-memory/memory.db`
 */
export function resolveSharedDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['MAGIC_MEMORY_DB']?.trim()
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv === ':memory:' ? ':memory:' : resolve(fromEnv)
  }
  const fromFile = readSharedConfigFile(resolveSharedConfigPath(env)).dbPath?.trim()
  if (fromFile && fromFile.length > 0) {
    return fromFile === ':memory:' ? ':memory:' : resolve(fromFile)
  }
  return join(resolveSharedHomeDir(env), 'memory.db')
}
