/**
 * Shared domain, search, Dreamer, turn queue, snapshot, telemetry, settings, and RPC types
 * for Magic Memory (`@magic-memory/core/types`).
 * Strictly browser-safe (zero `node:` imports) so Host, Daemon, MCP App, and Client
 * bundles all share one contract.
 */

export const MEMORY_CATEGORIES = [
  'PROJECT_RULES',
  'ARCHITECTURE',
  'CONSTRAINTS',
  'CONFIG_VALUES',
  'NAMING',
  'USER_PROFILE',
] as const

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number]

/** Project-level categories matching Magic-context's five canonical buckets. */
export const PROJECT_MEMORY_CATEGORIES = [
  'PROJECT_RULES',
  'ARCHITECTURE',
  'CONSTRAINTS',
  'CONFIG_VALUES',
  'NAMING',
] as const

export type ProjectMemoryCategory = (typeof PROJECT_MEMORY_CATEGORIES)[number]

export const CATEGORY_PRIORITY: Readonly<Record<MemoryCategory, number>> = {
  PROJECT_RULES: 1,
  CONSTRAINTS: 2,
  ARCHITECTURE: 3,
  CONFIG_VALUES: 4,
  NAMING: 5,
  USER_PROFILE: 0,
}

export const GLOBAL_PROJECT_ID = '__global__'
export const ALL_PROJECTS_SCOPE = '*'

export type HarnessId = 'dsh' | 'agy' | 'pi' | 'mcp' | 'cli' | 'unknown'
export type EpisodeStatus = 'active' | 'cooling' | 'historic' | 'resolved'
export type MemoryScope = 'project' | 'global'
export type MemoryStatus = 'active' | 'archived' | 'superseded'
export type MemorySourceKind = 'agent' | 'extractor' | 'dreamer' | 'user'
export type VerificationState = 'unverified' | 'verified' | 'stale' | 'conflict'
export type MemoryVerificationFilter = VerificationState | 'needs_review'
export type MappingOrigin = 'unmapped' | 'dreamer' | 'file_independent' | 'host_rejected_fallback'
export type MemoryRevisionOp =
  | 'create'
  | 'update'
  | 'merge'
  | 'archive'
  | 'restore'
  | 'revert'
  | 'unmerge'
  | 'resolve_conflict'
export type ConflictResolutionAction =
  | 'keep_current'
  | 'archive_current'
  | 'keep_counterpart'
  | 'mark_verified'

export interface MutationActor {
  readonly actorKind?: MemorySourceKind
  readonly actorHarness?: HarnessId
  readonly actorModel?: string | null
  readonly sessionId?: string | null
  readonly dreamRunId?: number | null
  readonly reason?: string | null
}

export interface MemoryRecord {
  readonly id: number
  readonly projectId: string
  readonly category: MemoryCategory
  readonly content: string
  readonly contentHash: string
  readonly importance: number
  readonly scope: MemoryScope
  readonly status: MemoryStatus
  readonly sourceKind: MemorySourceKind
  readonly sourceSessionId: string | null
  readonly sourceHarness: HarnessId
  readonly backingFiles: readonly string[]
  readonly mappingOrigin: MappingOrigin
  readonly verificationState: VerificationState
  readonly lastVerifiedAt: number | null
  readonly retrievalCount: number
  readonly pinned: boolean
  readonly supersededById: number | null
  readonly conflictWithId?: number | null
  readonly conflictReason?: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface MemoryRevisionRecord {
  readonly id: number
  readonly memoryId: number
  readonly projectId: string
  readonly version: number
  readonly op: MemoryRevisionOp
  readonly prevContent: string | null
  readonly nextContent: string | null
  readonly prevCategory: MemoryCategory | null
  readonly nextCategory: MemoryCategory | null
  readonly prevImportance: number | null
  readonly nextImportance: number | null
  readonly prevPinned: boolean | null
  readonly nextPinned: boolean | null
  readonly prevStatus: MemoryStatus | null
  readonly nextStatus: MemoryStatus | null
  readonly actorKind: MemorySourceKind
  readonly actorHarness: HarnessId
  readonly actorModel: string | null
  readonly sessionId: string | null
  readonly dreamRunId: number | null
  readonly sourceIds: readonly number[]
  readonly reason: string | null
  readonly createdAt: number
}

export interface MemoryTombstoneRecord {
  readonly id: number
  readonly projectId: string
  readonly category: MemoryCategory
  readonly contentHash: string
  readonly contentPreview: string
  readonly reason: string | null
  readonly createdAt: number
}

export interface MemoryHistoryResponse {
  readonly memory: MemoryRecord
  readonly revisions: readonly MemoryRevisionRecord[]
  readonly supersededSources: readonly MemoryRecord[]
  readonly supersededBy: MemoryRecord | null
  readonly conflictCounterpart: MemoryRecord | null
}

export interface SessionEpisodeRecord {
  readonly id: number
  readonly sessionId: string
  readonly projectId: string
  readonly sourceHarness: HarnessId
  readonly status: EpisodeStatus
  readonly startSeq: number
  readonly endSeq: number
  readonly episodeType: string
  readonly importance: number
  readonly title: string
  readonly summary: string
  readonly keyDecisions: readonly string[]
  readonly createdAt: number
}

export interface ProjectRecord {
  readonly projectId: string
  readonly displayName: string
  readonly canonicalRoot: string
  readonly lastActiveAt: number
  readonly createdAt: number
}

export const DREAM_TASK_NAMES = ['housekeep', 'curate', 'audit'] as const
export type DreamTaskName = (typeof DREAM_TASK_NAMES)[number]

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

export type DreamFailureClass =
  | 'provider_timeout'
  | 'provider_error'
  | 'empty_completion'
  | 'no_models'
  | 'aborted'
  | 'parse_failed'
  | 'lease_lost'
  | 'unknown'

export interface AuxiliaryRoute {
  readonly provider: string
  readonly model: string
}

export interface DreamRunRecord {
  readonly id: number
  readonly projectId: string
  readonly taskName: DreamTaskName
  readonly status: 'success' | 'skipped' | 'failed'
  readonly trigger: 'scheduled' | 'manual'
  readonly summary: string
  readonly itemsProcessed: number
  readonly mutationsApplied: number
  readonly modelUsed: string | null
  readonly failureClass: DreamFailureClass | null
  readonly errorMessage: string | null
  readonly durationMs: number
  readonly startedAt: number
  readonly finishedAt: number
}

export interface DreamTaskScheduleState {
  readonly projectId: string
  readonly taskName: DreamTaskName
  readonly enabled: boolean
  readonly intervalMinutes: number
  readonly backlogCount: number
  readonly lastRunAt: number | null
  readonly nextDueAt: number | null
  readonly consecutiveFailures: number
  readonly lastStatus: 'success' | 'skipped' | 'failed' | 'never'
  readonly lastError: string | null
}

export type SearchSource = 'memory' | 'episode' | 'session'

export interface UnifiedSearchRequest {
  readonly query: string
  readonly projectId: string
  readonly allProjects?: boolean
  readonly sessionId?: string
  readonly sources?: readonly SearchSource[]
  readonly categories?: readonly MemoryCategory[]
  readonly from?: string
  readonly to?: string
  readonly limit?: number
  readonly includeVisible?: boolean
  readonly excludeKeys?: readonly string[]
  readonly sessionVisibleSinceMs?: number
  readonly recordRetrieval?: boolean
  readonly minScore?: number
  readonly maxEpisodesPerSession?: number
  readonly sameSessionBeforeVisiblePenalty?: number
}

export interface UnifiedSearchHit {
  readonly source: SearchSource
  readonly id: number
  readonly score: number
  readonly decisionScore?: number
  readonly bm25Score: number
  readonly lexicalScore: number
  readonly vectorScore: number | null
  readonly title: string
  readonly content: string
  readonly category?: MemoryCategory
  readonly scope?: MemoryScope
  readonly projectId: string
  readonly projectName?: string
  readonly sessionId?: string | null
  readonly sourceHarness?: HarnessId
  readonly episodeStatus?: EpisodeStatus
  readonly verificationState?: VerificationState
  readonly createdAt: number
  readonly updatedAt: number
}

export interface UnifiedSearchResponse {
  readonly hits: readonly UnifiedSearchHit[]
  readonly suppressedCount: number
  readonly usedVectorSearch: boolean
  readonly totalCandidates: number
}

export interface SessionTelemetryState {
  readonly sessionId: string
  readonly projectId: string
  readonly sourceHarness: HarnessId
  readonly isSubagent: boolean
  readonly baselineInjectedAt: number | null
  readonly baselineMaxMemoryId: number
  readonly injectedMemoryIds: readonly number[]
  readonly hintedKeys: readonly string[]
  readonly lastCompactionSeq: number
  readonly lastExtractedSeq: number
  readonly lastUserInputHash: string | null
  readonly lastTranscriptLine: number
  readonly totalSteps: number
  readonly deferSteps: number
  readonly reanchorCount: number
  readonly autoSearchHits: number
  readonly updatedAt: number
}

export interface MergeProjectResult {
  readonly fromProjectId: string
  readonly toProjectId: string
  readonly merged: boolean
  readonly memoriesMoved: number
  readonly memoriesDeduplicated: number
  readonly episodesMoved: number
  readonly highlightsMoved: number
  readonly sessionsMoved: number
  readonly turnsMoved: number
}

// -- Calm-Memory Turn Queue & WAL Snapshots -----------------------------------

export type TurnQueueStatus = 'pending' | 'claimed' | 'processed' | 'failed'

export interface TurnQueueItem {
  readonly id: number
  readonly contentHash: string
  readonly sourceHarness: HarnessId
  readonly projectId: string
  readonly sessionId: string
  readonly eventId: string | null
  readonly userPrompt: string
  readonly assistantResponse: string
  readonly toolSummary: string
  readonly status: TurnQueueStatus
  readonly batchId: string | null
  readonly leaseToken: string | null
  readonly leaseExpiresAt: number | null
  readonly attemptCount: number
  readonly error: string | null
  readonly extractedSummary: string | null
  readonly createdAt: number
  readonly processedAt: number | null
}

export interface TurnQueueStats {
  readonly pending: number
  readonly claimed: number
  readonly processed: number
  readonly failed: number
  readonly total: number
  readonly oldestPendingAt: number | null
  readonly newestPendingAt: number | null
  readonly shouldProcess: boolean
  readonly shouldProcessReason: string
}

export interface BatchClaim {
  readonly batchId: string
  readonly leaseToken: string
  readonly leaseExpiresAt: number
  readonly sourceHarness: HarnessId
  readonly projectId: string
  readonly sessionId: string
  readonly items: readonly TurnQueueItem[]
}

export interface QueueProcessResult {
  readonly batchesProcessed: number
  readonly turnsProcessed: number
  readonly turnsFailed: number
  readonly factsPromoted: number
  readonly factsDeduplicated: number
  readonly skippedReason?: string
  readonly errors: readonly string[]
}

export interface SnapshotInfo {
  readonly filename: string
  readonly path: string
  readonly tag: string
  readonly sizeBytes: number
  readonly createdAt: number
  readonly schemaVersion: number | null
}

export interface SnapshotRestoreResult {
  readonly restoredFrom: string
  readonly safetyBackup: SnapshotInfo
  readonly dbEpoch?: string
}

// -- Transcript, CRUD Inputs, Overview & Diagnostics --------------------------

export interface TranscriptEntry {
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'tool_result'
  readonly text: string
  readonly label?: string
  readonly turnId?: number
}

export interface MagicMemoryOverview {
  readonly project: ProjectRecord | null
  readonly countsByCategory: Readonly<Record<MemoryCategory, number>>
  readonly activeMemoryCount: number
  readonly archivedMemoryCount: number
  readonly globalProfileCount: number
  readonly episodeCount: number
  readonly embeddingProvider: EmbeddingProviderMode
  readonly embeddedMemoryCount: number
  readonly dbPath: string
  readonly dbSizeBytes: number
  readonly schemaVersion: number
  readonly session: SessionTelemetryState | null
  readonly dreamerEnabled: boolean
  readonly dreamerTasks: readonly DreamTaskScheduleState[]
  readonly recentDreamRuns: readonly DreamRunRecord[]
  readonly queueStats?: TurnQueueStats
}

export interface WriteMemoryInput {
  readonly projectId: string
  readonly category: MemoryCategory
  readonly content: string
  readonly importance?: number
  readonly scope?: MemoryScope
  readonly sourceKind?: MemorySourceKind
  readonly sourceSessionId?: string | null
  readonly sourceHarness?: HarnessId
  readonly backingFiles?: readonly string[]
  readonly pinned?: boolean
  readonly actor?: MutationActor
}

export interface WriteMemoryResult {
  readonly action: 'created' | 'deduplicated'
  readonly memory: MemoryRecord
  readonly nearDuplicates: readonly { id: number; similarity: number; preview: string }[]
  readonly blockedByTombstone?: boolean
}

export interface UpdateMemoryInput {
  readonly id: number
  readonly projectId: string
  readonly content?: string
  readonly category?: MemoryCategory
  readonly importance?: number
  readonly pinned?: boolean
  readonly allowGlobalMutation?: boolean
  readonly consolidation?: boolean
  readonly actor?: MutationActor
}

export interface MergeMemoriesInput {
  readonly projectId: string
  readonly targetId: number
  readonly sourceIds: readonly number[]
  readonly mergedContent: string
  readonly importance?: number
  readonly allowGlobalMutation?: boolean
  readonly actor?: MutationActor
}

export interface RevertMemoryInput {
  readonly id: number
  readonly revisionId: number
  readonly target?: 'before' | 'after'
  readonly projectId: string
  readonly allowGlobalMutation?: boolean
  readonly actor?: MutationActor
}

export interface UnmergeMemoryInput {
  readonly sourceId: number
  readonly projectId: string
  readonly allowGlobalMutation?: boolean
  readonly actor?: MutationActor
}

export interface ResolveConflictInput {
  readonly id: number
  readonly resolution: ConflictResolutionAction
  readonly projectId: string
  readonly allowGlobalMutation?: boolean
  readonly actor?: MutationActor
}

export interface ResolveConflictResult {
  readonly memory: MemoryRecord
  readonly counterpart: MemoryRecord | null
}

export interface ExtractRunResult {
  readonly status: 'extracted' | 'skipped' | 'busy' | 'failed'
  readonly reason?: string
  readonly episode?: SessionEpisodeRecord
  readonly factsPromoted: number
  readonly factsDeduplicated: number
  readonly range?: { startSeq: number; endSeq: number }
  readonly includedTurnIds?: readonly number[]
}

export interface DoctorCheckItem {
  readonly id: string
  readonly ok: boolean
  readonly detail: string
  readonly hint: string
}

export interface DoctorCheckResult {
  readonly ok: boolean
  readonly healthy: boolean
  readonly version: string
  readonly checks: readonly DoctorCheckItem[]
  readonly schemaVersion: number
  readonly journalMode: string
  readonly dbPath: string
  readonly dbSizeBytes: number
  readonly activeLeases: number
  readonly staleLeasesCleaned: number
  readonly ftsConsistent: boolean
  readonly warnings: readonly string[]
}

export interface AvailableModelInfo {
  readonly provider: string
  readonly providerName: string
  readonly id: string
  readonly name: string
  readonly description?: string
}

// -- Declarative Configuration & Settings Contracts ---------------------------

export type SubagentMemoryMode = 'search-only' | 'full' | 'off'
export type EmbeddingProviderMode = 'off' | 'openai-compatible' | 'gemini'
export type DecisionMode = 'off' | 'shadow' | 'active'
export type SharedLlmMode = 'host-or-http' | 'http-only' | 'agy-acp'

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

export interface DecisionConfig {
  mode: DecisionMode
  endpoint: string
  model: string
  apiKey?: string
  apiKeyEnv: string
  timeoutMs: number
  autoSearchThreshold: number
  autoSearchGate: boolean
  backgroundGate: boolean
}

export interface SharedLlmConfig {
  mode: SharedLlmMode
  endpoint: string
  model: string
  apiKey?: string
  apiKeyEnv: string
  timeoutMs: number
  acpBinaryPath?: string
  acpModel?: string
}

export interface ExtractorConfig {
  enabled: boolean
  provider: string
  model: string
}

export interface DreamerConfig {
  enabled: boolean
  provider: string
  model: string
  auditEnabled: boolean
  auditProvider: string
  auditModel: string
  auditEffort: ReasoningEffort
}

export interface SharedRuntimeConfig {
  readonly dbPath?: string
  readonly llm?: Partial<SharedLlmConfig>
  readonly embedding?: Partial<EmbeddingConfig>
  readonly decision?: Partial<DecisionConfig>
}

type MaskedSecretConfig<T extends { apiKey?: string }> = Readonly<Omit<T, 'apiKey'>> & {
  readonly hasApiKey: boolean
  readonly apiKeyPreview: string
}

export type PublicEmbeddingSettings = MaskedSecretConfig<EmbeddingConfig>
export type PublicDecisionSettings = MaskedSecretConfig<DecisionConfig>
export type PublicLlmSettings = MaskedSecretConfig<SharedLlmConfig>

export interface CoreRuntimeSettings {
  readonly enabled: boolean
  readonly injectOnStart: boolean
  readonly reanchorAfterCompaction: boolean
  readonly subagentPolicy: SubagentMemoryMode
  readonly baselineBudgetTokens: number
  readonly userProfileBudgetTokens: number
  readonly autoSearch: Readonly<AutoSearchConfig>
  readonly extractor: Readonly<ExtractorConfig>
  readonly dreamer: Readonly<DreamerConfig>
}

export type PublicSettings = CoreRuntimeSettings & {
  readonly embedding: PublicEmbeddingSettings
  readonly decision?: PublicDecisionSettings
  readonly llm?: PublicLlmSettings
}

export type MagicMemorySettingsPayload = PublicSettings

export type MagicMemorySettingsPatch = Partial<
  Omit<CoreRuntimeSettings, 'autoSearch' | 'extractor' | 'dreamer'>
> & {
  readonly autoSearch?: Partial<AutoSearchConfig>
  readonly extractor?: Partial<ExtractorConfig>
  readonly dreamer?: Partial<DreamerConfig>
  readonly embedding?: Partial<EmbeddingConfig> & { readonly clearApiKey?: boolean }
  readonly decision?: Partial<DecisionConfig> & { readonly clearApiKey?: boolean }
  readonly llm?: Partial<SharedLlmConfig> & { readonly clearApiKey?: boolean }
}

export interface SettingsGetResponse {
  readonly settings: MagicMemorySettingsPayload
  readonly availableModels: readonly AvailableModelInfo[]
  readonly resolvedExtractorRoute: AuxiliaryRoute | null
  readonly resolvedDreamerRoute: AuxiliaryRoute | null
  readonly resolvedAuditRoute?: AuxiliaryRoute | null
  readonly hasEnvEmbeddingKey: boolean
  readonly hasEnvDecisionKey?: boolean
  readonly decisionInheritsEmbedding?: boolean
  readonly hasEnvLlmKey?: boolean
  readonly dbPath: string
}

export interface SettingsListHttpModelsResponse {
  readonly ok: boolean
  readonly latencyMs: number
  readonly endpoint: string
  readonly models: readonly AvailableModelInfo[]
  readonly message: string
}

export interface SettingsTestLlmResponse {
  readonly ok: boolean
  readonly latencyMs: number
  readonly route: AuxiliaryRoute | null
  readonly message: string
}

export interface SettingsTestEmbeddingResponse {
  readonly ok: boolean
  readonly latencyMs: number
  readonly dims?: number
  readonly endpoint?: string
  readonly model?: string
  readonly message: string
}

export interface SettingsTestDecisionResponse {
  readonly ok: boolean
  readonly latencyMs: number
  readonly endpoint?: string
  readonly model?: string
  readonly probability?: number
  readonly inheritedEmbedding?: boolean
  readonly message: string
}

export type DecisionTelemetryStage =
  | 'auto-search'
  | 'extract-pre'
  | 'extract-post'
  | 'dream-curate-pre'
  | 'memory-write'
  | 'conflict-check'

export interface DecisionTelemetryEventPreview {
  readonly ts: string
  readonly stage: DecisionTelemetryStage
  readonly mode: DecisionMode
  readonly ok: boolean
  readonly fallbackUsed: boolean
  readonly latencyMs: number
  readonly inputTokens: number
  readonly summary: string
}

export interface DecisionTelemetrySummary {
  readonly mode: DecisionMode
  readonly windowHours: number
  readonly logPath: string
  readonly totalCalls: number
  readonly okCalls: number
  readonly failedCalls: number
  readonly fallbackCalls: number
  readonly avgLatencyMs: number
  readonly p95LatencyMs: number
  readonly totalInputTokens: number
  readonly autoSearchCalls: number
  readonly autoSearchSuppressedHints: number
  readonly autoSearchPromotedHints: number
  readonly autoSearchEmptyAfterGate: number
  readonly extractPreCalls: number
  readonly extractPreSkipped: number
  readonly extractPostCalls: number
  readonly extractPostDropped: number
  readonly extractPostDeduplicated: number
  readonly dreamPreCalls: number
  readonly dreamPreSkipped: number
  readonly memoryWriteCalls?: number
  readonly memoryWriteDropped?: number
  readonly memoryWriteDeduplicated?: number
  readonly memoryWriteConflicts?: number
  readonly conflictCheckCalls?: number
  readonly conflictMarkedCount?: number
  readonly recentEvents: readonly DecisionTelemetryEventPreview[]
}

export interface SettingsReindexEmbeddingsResponse {
  readonly total: number
  readonly embedded: number
  readonly skipped: number
  readonly failed: number
  readonly message: string
}

export type RpcResponseEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details?: Record<string, unknown> } }
