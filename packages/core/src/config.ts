/**
 * Host-agnostic declarative configuration defaults, snapshot resolution, and shared
 * runtime config (`~/.magic-memory/config.json`) helpers for `@magic-memory/core`.
 * Zero host-framework dependencies (no Cordis, no Schemastery).
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  ReasoningEffort,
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
  ReasoningEffort,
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

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh'
}

/** Unified near-duplicate & suppression thresholds shared across storage, search, prompt builder, and write tools. */
export const DEDUP_THRESHOLDS = {
  /** Minimum lexical similarity for `findNearDuplicate()` (Dreamer / Extractor / tool pre-check). */
  nearDuplicateLexical: 0.58,
  /** Minimum semantic cosine similarity for `findNearDuplicate()`. */
  nearDuplicateSemantic: 0.85,
  /** Minimum character n-gram Jaccard similarity reported as `nearDuplicates` warning on `writeMemory()`. */
  writeWarningNgram: 0.78,
  /** Hard lexical similarity fallback block in `ctx_memory(action="write")` when Decision gate is inactive. */
  writeGuardLexical: 0.85,
  /** Hard semantic cosine fallback block in `ctx_memory(action="write")` when Decision gate is inactive. */
  writeGuardSemantic: 0.92,
  /** Within-category lexical similarity suppression threshold in SessionStart baseline prompt rendering. */
  baselinePromptLexical: 0.65,
  /** Semantic cosine similarity suppression threshold against already-injected baseline memories in search. */
  baselineRecallCosine: 0.88,
  /** Title n-gram Jaccard similarity threshold for consecutive/same-session episode deduplication. */
  episodeTitleJaccard: 0.72,
} as const

/** Safe numeric bounds enforced by `readConfigSnapshot()` and `normalizeSharedLlmConfig()`. */
export const CONFIG_BOUNDS = {
  baselineBudgetTokens: { min: 200, max: 32_000, integer: true },
  userProfileBudgetTokens: { min: 100, max: 8_000, integer: true },
  autoSearchScoreThreshold: { min: 0.05, max: 1, integer: false },
  autoSearchMaxHints: { min: 1, max: 10, integer: true },
  autoSearchMinPromptChars: { min: 4, max: 200, integer: true },
  embeddingTimeoutMs: { min: 1_000, max: 120_000, integer: true },
  decisionTimeoutMs: { min: 300, max: 15_000, integer: true },
  decisionAutoSearchThreshold: { min: 0.05, max: 0.99, integer: false },
  llmTimeoutMs: { min: 5_000, max: 300_000, integer: true },
} as const

/** Internal tuning constants removed from user-facing config surface in Route-B. */
export const INTERNAL_CONFIG = {
  maxMemoryChars: 4000,
  extractorTriggerTokens: 12_000,
  extractorCooldownSeconds: 120,
  extractorMaxOutputTokens: 4096,
  dreamerTickIntervalMinutes: 15,
  dreamerCurateIntervalMinutes: 720,
  dreamerHousekeepIntervalMinutes: 360,
  dreamerAuditIntervalMinutes: 1440,
  dreamerAuditReverifyDays: 14,
  dreamerMaxOutputTokens: 4096,
  dreamerAuditMaxOutputTokens: 8192,
  dreamerTimeoutMs: 90_000,
  dreamerAuditTimeoutMs: 180_000,
  dreamerCurateChunkSize: 50,
  dreamerAuditBatchSize: 20,
  dreamerMaxLlmTasksPerTick: 4,
  dreamerRecencyDays: 30,
  highlightRetentionDays: 30,
  turnQueueRetentionDays: 14,
  minCategoryCurateItems: 2,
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
  acpModel: 'gemini-helium-low',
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
  auditEnabled: true,
  auditProvider: '',
  auditModel: '',
  auditEffort: 'high',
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

interface NumericBound {
  readonly min: number
  readonly max: number
  readonly integer?: boolean
}

function clampNum(src: Record<string, unknown>, key: string, fallback: number, bound: NumericBound): number {
  const val = src[key]
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  const normalized = bound.integer ? Math.round(val) : val
  return Math.max(bound.min, Math.min(bound.max, normalized))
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
    timeoutMs: clampNum(src, 'timeoutMs', DEFAULT_LLM.timeoutMs, CONFIG_BOUNDS.llmTimeoutMs),
    acpBinaryPath: pickStr(src, 'acpBinaryPath', DEFAULT_LLM.acpBinaryPath ?? ''),
    acpModel: pickStr(src, 'acpModel', DEFAULT_LLM.acpModel ?? 'gemini-helium-low'),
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
    baselineBudgetTokens: clampNum(src, 'baselineBudgetTokens', 1000, CONFIG_BOUNDS.baselineBudgetTokens),
    userProfileBudgetTokens: clampNum(src, 'userProfileBudgetTokens', 600, CONFIG_BOUNDS.userProfileBudgetTokens),
    autoSearch: {
      enabled: pickBool(autoSrc, 'enabled', DEFAULT_AUTO_SEARCH.enabled),
      scoreThreshold: clampNum(
        autoSrc,
        'scoreThreshold',
        DEFAULT_AUTO_SEARCH.scoreThreshold,
        CONFIG_BOUNDS.autoSearchScoreThreshold,
      ),
      maxHints: clampNum(autoSrc, 'maxHints', DEFAULT_AUTO_SEARCH.maxHints, CONFIG_BOUNDS.autoSearchMaxHints),
      minPromptChars: clampNum(
        autoSrc,
        'minPromptChars',
        DEFAULT_AUTO_SEARCH.minPromptChars,
        CONFIG_BOUNDS.autoSearchMinPromptChars,
      ),
    },
    embedding: {
      provider: isEmbeddingProviderMode(embSrc['provider']) ? embSrc['provider'] : DEFAULT_EMBEDDING.provider,
      endpoint: pickStr(embSrc, 'endpoint', DEFAULT_EMBEDDING.endpoint),
      model: pickStr(embSrc, 'model', DEFAULT_EMBEDDING.model),
      apiKey: pickStr(embSrc, 'apiKey', DEFAULT_EMBEDDING.apiKey ?? ''),
      apiKeyEnv: pickStr(embSrc, 'apiKeyEnv', DEFAULT_EMBEDDING.apiKeyEnv),
      timeoutMs: clampNum(embSrc, 'timeoutMs', DEFAULT_EMBEDDING.timeoutMs, CONFIG_BOUNDS.embeddingTimeoutMs),
    },
    decision: {
      mode: isDecisionMode(decSrc['mode']) ? decSrc['mode'] : DEFAULT_DECISION.mode,
      endpoint: pickStr(decSrc, 'endpoint', DEFAULT_DECISION.endpoint),
      model: pickStr(decSrc, 'model', DEFAULT_DECISION.model),
      apiKey: pickStr(decSrc, 'apiKey', DEFAULT_DECISION.apiKey ?? ''),
      apiKeyEnv: pickStr(decSrc, 'apiKeyEnv', DEFAULT_DECISION.apiKeyEnv),
      timeoutMs: clampNum(decSrc, 'timeoutMs', DEFAULT_DECISION.timeoutMs, CONFIG_BOUNDS.decisionTimeoutMs),
      autoSearchThreshold: clampNum(
        decSrc,
        'autoSearchThreshold',
        DEFAULT_DECISION.autoSearchThreshold,
        CONFIG_BOUNDS.decisionAutoSearchThreshold,
      ),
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
      auditEnabled: pickBool(drmSrc, 'auditEnabled', DEFAULT_DREAMER.auditEnabled),
      auditProvider: pickStr(drmSrc, 'auditProvider', DEFAULT_DREAMER.auditProvider),
      auditModel: pickStr(drmSrc, 'auditModel', DEFAULT_DREAMER.auditModel),
      auditEffort: isReasoningEffort(drmSrc['auditEffort']) ? drmSrc['auditEffort'] : DEFAULT_DREAMER.auditEffort,
    },
    llm: normalizeSharedLlmConfig(asObj(src['llm'])),
  }
}

export function getDreamTaskIntervalMinutes(task: DreamTaskName): number {
  if (task === 'housekeep') return INTERNAL_CONFIG.dreamerHousekeepIntervalMinutes
  if (task === 'audit') return INTERNAL_CONFIG.dreamerAuditIntervalMinutes
  return INTERNAL_CONFIG.dreamerCurateIntervalMinutes
}

/** Resolve the neutral shared home/profile directory (`MAGIC_MEMORY_PROFILE` -> `MAGIC_MEMORY_HOME` -> `~/.magic-memory`). */
export function resolveSharedHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromProfile = env['MAGIC_MEMORY_PROFILE']?.trim()
  if (fromProfile && fromProfile.length > 0) return resolve(fromProfile)
  const fromEnv = env['MAGIC_MEMORY_HOME']?.trim()
  return fromEnv && fromEnv.length > 0 ? resolve(fromEnv) : join(homedir(), '.magic-memory')
}

/** Resolve the structured logs directory (`<sharedHome>/logs`). */
export function resolveSharedLogsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'logs')
}

/** Resolve the shared config file path (`<sharedHome>/config.json`). */
export function resolveSharedConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedHomeDir(env), 'config.json')
}

/**
 * Move (or copy as fallback) a corrupt JSON state/config file to `<path>.corrupt.<ts>`
 * and emit a warning on stderr so user/runtime state is never silently overwritten or lost.
 */
export function backupCorruptFile(
  filePath: string,
  reason: string,
  label = 'config file',
): string | null {
  let backupPath: string | null = `${filePath}.corrupt.${Date.now()}`
  if (existsSync(backupPath)) {
    backupPath = `${backupPath}.${process.pid}.${Math.floor(Math.random() * 1000)}`
  }
  try {
    if (existsSync(filePath)) {
      try {
        renameSync(filePath, backupPath)
      } catch {
        copyFileSync(filePath, backupPath)
      }
      if (process.platform !== 'win32') {
        try { chmodSync(backupPath, 0o600) } catch { /* non-fatal */ }
      }
    } else {
      backupPath = null
    }
  } catch (backupErr: unknown) {
    const backupMsg = backupErr instanceof Error ? backupErr.message : String(backupErr)
    process.stderr.write(
      `[magic-memory] warning: failed to back up corrupt ${label} "${filePath}": ${backupMsg}\n`,
    )
    backupPath = null
  }
  process.stderr.write(
    `[magic-memory] warning: corrupt ${label} at "${filePath}" (${reason}); `
    + `${backupPath ? `backed up to "${backupPath}"` : 'backup unavailable'} and falling back to defaults\n`,
  )
  return backupPath
}

/** Read `~/.magic-memory/config.json` safely, backing up corrupt files to `.corrupt.<ts>` with a warning. */
export function readSharedConfigFile(configPath: string = resolveSharedConfigPath()): SharedRuntimeConfig {
  if (!existsSync(configPath)) return {}
  let rawText: string
  try {
    rawText = readFileSync(configPath, 'utf8')
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory] warning: failed to read config file "${configPath}": ${msg}\n`)
    return {}
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText) as unknown
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    backupCorruptFile(configPath, `invalid JSON: ${msg}`, 'config.json')
    return {}
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    backupCorruptFile(configPath, 'expected a JSON object', 'config.json')
    return {}
  }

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
}

/** Atomically write `~/.magic-memory/config.json` with restrictive permissions on POSIX. */
export function writeSharedConfigFile(
  config: SharedRuntimeConfig,
  configPath: string = resolveSharedConfigPath(),
): void {
  if (existsSync(configPath)) {
    try {
      const existing = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
      if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
        backupCorruptFile(configPath, 'expected a JSON object before overwrite', 'config.json')
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      backupCorruptFile(configPath, `invalid JSON before overwrite: ${msg}`, 'config.json')
    }
  }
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
