/**
 * Host-agnostic configuration defaults, snapshot resolution, and shared runtime
 * config (`~/.magic-memory/config.json`) helpers for `@magic-memory/core`.
 * Zero host-framework dependencies (no Cordis, no Schemastery).
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  DreamTaskName,
  SharedLlmConfig,
  SharedRuntimeConfig,
} from './shared/types.js'

export type SubagentMemoryMode = 'search-only' | 'full' | 'off'
export type EmbeddingProviderMode = 'off' | 'openai-compatible' | 'gemini'

export function isEmbeddingProviderMode(value: unknown): value is EmbeddingProviderMode {
  return value === 'off' || value === 'openai-compatible' || value === 'gemini'
}

/** Duck-typed box compatible with Cordis `Volatile<T>` or plain values. */
export type MaybeBox<T> = T | { get(): T }

export interface AutoSearchConfig {
  enabled: boolean
  scoreThreshold: number
  maxHints: number
  minPromptChars: number
}

export interface EmbeddingConfig {
  provider: EmbeddingProviderMode
  endpoint: string
  model: string
  apiKey?: string
  apiKeyEnv: string
  timeoutMs: number
}

export interface ExtractorConfig {
  enabled: boolean
  triggerTokens: number
  onCompaction: boolean
  cooldownSeconds: number
  provider: string
  model: string
  maxOutputTokens: number
  autoPromote: boolean
}

export interface DreamerTaskIntervals {
  'map-memories': number
  verify: number
  curate: number
  'classify-memories': number
  retrospective: number
  'review-user-memories': number
}

export interface DreamerConfig {
  enabled: boolean
  tickIntervalMinutes: number
  separateModel?: boolean
  provider: string
  model: string
  maxOutputTokens: number
  timeoutMs: number
  recencyDays: number
  userMemoriesEnabled: boolean
  userPromoteThreshold: number
  taskIntervalsMinutes: DreamerTaskIntervals
}

export interface MagicMemoryConfigInput {
  dbPath?: string
  enabled?: MaybeBox<boolean>
  injectOnStart?: MaybeBox<boolean>
  reanchorAfterCompaction?: MaybeBox<boolean>
  includeSubagents?: MaybeBox<SubagentMemoryMode>
  baselineBudgetTokens?: MaybeBox<number>
  userProfileBudgetTokens?: MaybeBox<number>
  deltaBudgetTokens?: MaybeBox<number>
  maxMemoryChars?: MaybeBox<number>
  autoSearch?: MaybeBox<Partial<AutoSearchConfig>>
  embedding?: MaybeBox<Partial<EmbeddingConfig>>
  extractor?: MaybeBox<Partial<ExtractorConfig>>
  dreamer?: MaybeBox<
    Partial<Omit<DreamerConfig, 'taskIntervalsMinutes'>> & {
      taskIntervalsMinutes?: Partial<DreamerTaskIntervals>
    }
  >
  llm?: MaybeBox<Partial<SharedLlmConfig>>
}

export interface ResolvedConfig {
  readonly dbPath: string
  readonly enabled: boolean
  readonly injectOnStart: boolean
  readonly reanchorAfterCompaction: boolean
  readonly includeSubagents: SubagentMemoryMode
  readonly baselineBudgetTokens: number
  readonly userProfileBudgetTokens: number
  readonly deltaBudgetTokens: number
  readonly maxMemoryChars: number
  readonly autoSearch: Readonly<AutoSearchConfig>
  readonly embedding: Readonly<EmbeddingConfig>
  readonly extractor: Readonly<ExtractorConfig>
  readonly dreamer: Readonly<DreamerConfig>
  readonly llm: Readonly<SharedLlmConfig>
}

export const DEFAULT_AUTO_SEARCH: AutoSearchConfig = {
  enabled: true,
  scoreThreshold: 0.42,
  maxHints: 4,
  minPromptChars: 10,
}

export const DEFAULT_EMBEDDING: EmbeddingConfig = {
  provider: 'off',
  endpoint: '',
  model: 'text-embedding-3-small',
  apiKey: '',
  apiKeyEnv: 'OPENAI_API_KEY',
  timeoutMs: 15_000,
}

export const DEFAULT_EXTRACTOR: ExtractorConfig = {
  enabled: true,
  triggerTokens: 12_000,
  onCompaction: true,
  cooldownSeconds: 180,
  provider: '',
  model: '',
  maxOutputTokens: 2048,
  autoPromote: true,
}

export const DEFAULT_DREAMER_INTERVALS: DreamerTaskIntervals = {
  'map-memories': 720,
  verify: 1440,
  curate: 10080,
  'classify-memories': 1440,
  retrospective: 1440,
  'review-user-memories': 1440,
}

export const DEFAULT_DREAMER: DreamerConfig = {
  enabled: true,
  tickIntervalMinutes: 15,
  separateModel: false,
  provider: '',
  model: '',
  maxOutputTokens: 3072,
  timeoutMs: 90_000,
  recencyDays: 30,
  userMemoriesEnabled: true,
  userPromoteThreshold: 3,
  taskIntervalsMinutes: { ...DEFAULT_DREAMER_INTERVALS },
}

export const DEFAULT_LLM: SharedLlmConfig = {
  mode: 'host-or-http',
  endpoint: '',
  model: '',
  apiKey: '',
  apiKeyEnv: 'OPENAI_API_KEY',
  timeoutMs: 90_000,
  acpBinaryPath: '',
  acpModel: 'gemini-4-hydrogen-low',
}

/** Normalize raw/persisted LLM config, gracefully upgrading legacy modes (`cli-fallback` -> `host-or-http`). */
export function normalizeSharedLlmConfig(raw?: Partial<SharedLlmConfig> | Record<string, unknown>): SharedLlmConfig {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const mode =
    src['mode'] === 'http-only'
      ? 'http-only'
      : src['mode'] === 'agy-acp'
        ? 'agy-acp'
        : 'host-or-http'
  return {
    mode,
    endpoint: typeof src['endpoint'] === 'string' ? src['endpoint'] : DEFAULT_LLM.endpoint,
    model: typeof src['model'] === 'string' ? src['model'] : DEFAULT_LLM.model,
    apiKey: typeof src['apiKey'] === 'string' ? src['apiKey'] : DEFAULT_LLM.apiKey,
    apiKeyEnv: typeof src['apiKeyEnv'] === 'string' ? src['apiKeyEnv'] : DEFAULT_LLM.apiKeyEnv,
    timeoutMs: typeof src['timeoutMs'] === 'number' && Number.isFinite(src['timeoutMs'])
      ? src['timeoutMs']
      : DEFAULT_LLM.timeoutMs,
    acpBinaryPath: typeof src['acpBinaryPath'] === 'string' ? src['acpBinaryPath'] : DEFAULT_LLM.acpBinaryPath,
    acpModel: typeof src['acpModel'] === 'string' ? src['acpModel'] : DEFAULT_LLM.acpModel,
  }
}

function isBox<T>(value: MaybeBox<T> | undefined): value is { get(): T } {
  return typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function'
}

/** Unwrap either a boxed volatile value (`{ get(): T }`) or a plain runtime value. */
export function unwrapMaybeBox<T>(value: MaybeBox<T> | undefined, fallback: T): T {
  if (value === undefined) return fallback
  const unwrapped = isBox(value) ? value.get() : value
  return (unwrapped === undefined ? fallback : unwrapped) as T
}

/** Alias kept for compatibility with DSH Cordis wrappers. */
export const unwrapVolatile = unwrapMaybeBox

/** Snapshot all configuration fields into an immutable resolved object. */
export function readConfigSnapshot(raw: Partial<MagicMemoryConfigInput> = {}): ResolvedConfig {
  const autoSearch = unwrapMaybeBox(raw.autoSearch, DEFAULT_AUTO_SEARCH)
  const embedding = unwrapMaybeBox(raw.embedding, DEFAULT_EMBEDDING)
  const extractor = unwrapMaybeBox(raw.extractor, DEFAULT_EXTRACTOR)
  const dreamer = unwrapMaybeBox(raw.dreamer, DEFAULT_DREAMER)
  const llm = unwrapMaybeBox(raw.llm, DEFAULT_LLM)
  const intervals = dreamer.taskIntervalsMinutes ?? DEFAULT_DREAMER_INTERVALS

  return {
    dbPath: raw.dbPath ?? '',
    enabled: unwrapMaybeBox(raw.enabled, true),
    injectOnStart: unwrapMaybeBox(raw.injectOnStart, true),
    reanchorAfterCompaction: unwrapMaybeBox(raw.reanchorAfterCompaction, true),
    includeSubagents: unwrapMaybeBox(raw.includeSubagents, 'search-only'),
    baselineBudgetTokens: unwrapMaybeBox(raw.baselineBudgetTokens, 1000),
    userProfileBudgetTokens: unwrapMaybeBox(raw.userProfileBudgetTokens, 600),
    deltaBudgetTokens: unwrapMaybeBox(raw.deltaBudgetTokens, 800),
    maxMemoryChars: unwrapMaybeBox(raw.maxMemoryChars, 1500),
    autoSearch: { ...DEFAULT_AUTO_SEARCH, ...autoSearch },
    embedding: { ...DEFAULT_EMBEDDING, ...embedding },
    extractor: { ...DEFAULT_EXTRACTOR, ...extractor },
    dreamer: {
      ...DEFAULT_DREAMER,
      ...dreamer,
      taskIntervalsMinutes: {
        ...DEFAULT_DREAMER_INTERVALS,
        ...intervals,
      },
    },
    llm: normalizeSharedLlmConfig(llm),
  }
}

export function getDreamTaskIntervalMinutes(config: ResolvedConfig, task: DreamTaskName): number {
  return config.dreamer.taskIntervalsMinutes[task] ?? 0
}

/** Resolve the neutral shared home directory (`MAGIC_MEMORY_HOME` -> `~/.magic-memory`). */
export function resolveSharedHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['MAGIC_MEMORY_HOME']?.trim()
  if (fromEnv && fromEnv.length > 0) {
    return resolve(fromEnv)
  }
  return join(homedir(), '.magic-memory')
}

/** Resolve the shared config file path (`<sharedHome>/config.json`). */
export function resolveSharedConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'config.json')
}

/** Read `~/.magic-memory/config.json` safely, returning `{}` if absent or unreadable. */
export function readSharedConfigFile(configPath: string = resolveSharedConfigPath()): SharedRuntimeConfig {
  try {
    if (!existsSync(configPath)) return {}
    const raw = readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as SharedRuntimeConfig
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
    try {
      chmodSync(parent, 0o700)
    } catch {
      // Non-fatal
    }
  }
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, configPath)
  if (process.platform !== 'win32') {
    try {
      chmodSync(configPath, 0o600)
    } catch {
      // Non-fatal
    }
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

  const sharedCfg = readSharedConfigFile(resolveSharedConfigPath(env))
  const fromFile = sharedCfg.dbPath?.trim()
  if (fromFile && fromFile.length > 0) {
    return fromFile === ':memory:' ? ':memory:' : resolve(fromFile)
  }

  return join(resolveSharedHomeDir(env), 'memory.db')
}
