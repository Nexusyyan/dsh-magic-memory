/**
 * Thin Cordis Service (`ctx.magicMemory`) wrapping `@magic-memory/core`'s `MemoryEngine`.
 *
 * Follows DSH's "One operation, two callers" rule: Agent tools, Slash commands,
 * Background Extractor/Dreamer, and the Web/Desktop Sidebar Fetch bridge all invoke
 * the exact same underlying `MemoryEngine`.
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
  type EmbeddingConfig,
  type EmbeddingService,
  type EpisodeStatus,
  type ExtractCallback,
  type FetchLike,
  type HarnessId,
  type HttpFetchLike,
  type LeaseManager,
  type MagicMemoryConfigInput,
  type MagicMemorySettingsPatch,
  type MappingOrigin,
  type MemoryCategory,
  type MemoryDatabase,
  type MemoryStatus,
  type MergeMemoriesInput,
  type ProcessQueueCallback,
  type ProjectIdentityResolver,
  type ProjectMemoryCategory,
  type ResolvedConfig,
  type SharedLlmConfig,
  type SnapshotManager,
  type TurnQueueManager,
  type UnifiedSearchEngine,
  type UnifiedSearchRequest,
  type UpdateMemoryInput,
  type VerificationState,
  type WriteMemoryInput,
} from '@magic-memory/core'
import { createDshCompositeLlmAdapter } from '../background/llm-helper.js'
import type { MagicMemoryConfig } from '../config.js'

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
 * Resolve the SQLite database path for DSH while preserving 100% compatibility with
 * both standalone DSH installs and shared cross-agent (DSH + AGY + Pi) setups:
 * 1. Explicit `':memory:'` always stays `':memory:'` (unit tests / ephemeral instances).
 * 2. `MAGIC_MEMORY_DB` env var always overrides disk path so DSH and AGY share seamlessly.
 * 3. If `cordis.patch.yml` supplied `$DSH_HOME/magic-memory/memory.db` AND shared
 *    `~/.magic-memory/config.json#dbPath` is configured, honor the shared DB path.
 *    Any other explicit `config.dbPath` is respected verbatim.
 * 4. When `config.dbPath` is empty, honor `~/.magic-memory/config.json` (or existing
 *    `~/.magic-memory/memory.db`), otherwise fall back to `$DSH_HOME/magic-memory/memory.db`.
 */
export function resolveDshDbPath(
  configuredDbPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const trimmed = configuredDbPath?.trim() ?? ''
  if (trimmed === ':memory:') return ':memory:'

  const fromEnv = env['MAGIC_MEMORY_DB']?.trim()
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv === ':memory:' ? ':memory:' : resolve(fromEnv)
  }

  const dshHome = env['DSH_HOME']?.trim()
    ? resolve(env['DSH_HOME'].trim())
    : join(homedir(), '.dsh')
  const defaultDshPath = join(dshHome, 'magic-memory', 'memory.db')

  const sharedCfg = readSharedConfigFile(resolveSharedConfigPath(env))
  const sharedCfgDbPath = sharedCfg.dbPath?.trim()

  if (trimmed.length > 0) {
    const resolvedConfigured = resolve(trimmed)
    if (resolvedConfigured === defaultDshPath && sharedCfgDbPath && sharedCfgDbPath.length > 0) {
      return sharedCfgDbPath === ':memory:' ? ':memory:' : resolve(sharedCfgDbPath)
    }
    return resolvedConfigured
  }

  if (sharedCfgDbPath && sharedCfgDbPath.length > 0) {
    return resolveSharedDbPath(env)
  }

  const sharedDefaultDb = join(resolveSharedHomeDir(env), 'memory.db')
  if (existsSync(sharedDefaultDb)) {
    return sharedDefaultDb
  }

  return defaultDshPath
}

export class MagicMemoryService extends Service {
  readonly engine: MemoryEngine
  readonly storage: MemoryDatabase
  readonly leases: LeaseManager
  readonly embeddings: EmbeddingService
  readonly searchEngine: UnifiedSearchEngine
  readonly projectResolver: ProjectIdentityResolver
  readonly turnQueue: TurnQueueManager
  readonly snapshots: SnapshotManager

  constructor(
    ctx: Context,
    config: Partial<MagicMemoryConfig> = {},
    deps: MagicMemoryServiceDeps = {},
  ) {
    super(ctx, 'magicMemory')

    const effectiveDbPath = resolveDshDbPath(config.dbPath)
    const engineInput: Partial<MagicMemoryConfigInput> = {
      ...(config as Partial<MagicMemoryConfigInput>),
      dbPath: effectiveDbPath,
    }

    this.engine = new MemoryEngine(engineInput, {
      fetchImpl: deps.fetchImpl,
      defaultHarness: 'dsh',
    })

    // Wire DSH's built-in ctx.llm adapter with HTTP OpenAI-compatible fallback
    this.engine.setLlmAdapter(
      createDshCompositeLlmAdapter(
        ctx,
        () => this.engine.getConfig().llm,
        deps.fetchImpl as unknown as HttpFetchLike | undefined,
      ),
    )

    this.storage = this.engine.storage
    this.leases = this.engine.leases
    this.embeddings = this.engine.embeddings
    this.searchEngine = this.engine.searchEngine
    this.projectResolver = this.engine.projectResolver
    this.turnQueue = this.engine.turnQueue
    this.snapshots = this.engine.snapshots

    ctx.effect(() => () => {
      this.engine.dispose()
    })
  }

  getConfig(): ResolvedConfig {
    return this.engine.getConfig()
  }

  onConfigChange(listener: () => void): () => void {
    return this.engine.onConfigChange(listener)
  }

  getLifecycleSignal(): AbortSignal {
    return this.engine.getLifecycleSignal()
  }

  registerBackgroundHandlers(handlers: {
    extract?: ExtractCallback
    dream?: DreamCallback
    processQueue?: ProcessQueueCallback
  }): void {
    this.engine.registerBackgroundHandlers(handlers)
  }

  // ── Runtime Settings & Diagnostics ──────────────────────────────────────────

  getPublicSettings() {
    return this.engine.getPublicSettings()
  }

  getSettingsState() {
    return this.engine.getSettingsState()
  }

  updateSettings(patch: MagicMemorySettingsPatch) {
    return this.engine.updateSettings(patch)
  }

  testLlmRoute(
    override: {
      provider?: string
      model?: string
      llm?: Partial<SharedLlmConfig> & { clearApiKey?: boolean }
    } = {},
    signal?: AbortSignal,
  ) {
    return this.engine.testLlmRoute(override, signal)
  }

  testEmbeddingSettings(
    draft: Partial<EmbeddingConfig> & { clearApiKey?: boolean } = {},
    signal?: AbortSignal,
  ) {
    return this.engine.testEmbeddingSettings(draft, signal)
  }

  reindexProjectEmbeddings(projectId: string, signal?: AbortSignal) {
    return this.engine.reindexProjectEmbeddings(projectId, signal)
  }

  drainVectorJobs(signal?: AbortSignal) {
    return this.engine.drainVectorJobs(signal)
  }

  // ── Project & Workspace Operations ──────────────────────────────────────────

  resolveAndRegisterProject(cwd: string) {
    return this.engine.resolveAndRegisterProject(cwd)
  }

  upsertProject(projectId: string, displayName: string, canonicalRoot: string) {
    return this.engine.upsertProject(projectId, displayName, canonicalRoot)
  }

  getProject(projectId: string) {
    return this.engine.getProject(projectId)
  }

  listProjects() {
    return this.engine.listProjects()
  }

  upsertWorkspace(
    id: string,
    name: string,
    memberProjectIds: readonly string[],
    shareCategories: readonly ProjectMemoryCategory[] = ['CONSTRAINTS'],
  ) {
    return this.engine.upsertWorkspace(id, name, memberProjectIds, shareCategories)
  }

  // ── Memory CRUD & Deduplication ─────────────────────────────────────────────

  writeMemory(input: WriteMemoryInput) {
    return this.engine.writeMemory({
      ...input,
      sourceHarness: input.sourceHarness ?? 'dsh',
    })
  }

  getMemory(id: number) {
    return this.engine.getMemory(id)
  }

  listMemories(options: {
    projectId: string
    scope?: 'project' | 'global' | 'all'
    status?: MemoryStatus | 'all'
    category?: MemoryCategory
    limit?: number
  }) {
    return this.engine.listMemories(options)
  }

  getBaselineMemories(projectId: string) {
    return this.engine.getBaselineMemories(projectId)
  }

  getDeltaSinceWatermark(projectId: string, afterMemoryId: number, afterMutationId: number) {
    return this.engine.getDeltaSinceWatermark(projectId, afterMemoryId, afterMutationId)
  }

  updateMemory(input: UpdateMemoryInput) {
    return this.engine.updateMemory(input)
  }

  archiveMemory(id: number, projectId: string, reason = 'archived', allowGlobalMutation = false) {
    return this.engine.archiveMemory(id, projectId, reason, allowGlobalMutation)
  }

  restoreMemory(id: number, projectId: string, allowGlobalMutation = false) {
    return this.engine.restoreMemory(id, projectId, allowGlobalMutation)
  }

  mergeMemories(input: MergeMemoriesInput) {
    return this.engine.mergeMemories(input)
  }

  updateMemoryMetadata(
    id: number,
    patch: {
      backingFiles?: readonly string[]
      mappingOrigin?: MappingOrigin
      verificationState?: VerificationState
      lastVerifiedAt?: number
      importance?: number
      shareable?: boolean
    },
  ) {
    return this.engine.updateMemoryMetadata(id, patch)
  }

  // ── Unified Search ──────────────────────────────────────────────────────────

  search(req: UnifiedSearchRequest, signal?: AbortSignal) {
    return this.engine.search(req, signal)
  }

  // ── Episodes, Notes, Highlights & User Observations ─────────────────────────

  recordEpisode(input: {
    sessionId: string
    projectId: string
    sourceHarness?: HarnessId
    status?: EpisodeStatus
    startSeq: number
    endSeq: number
    episodeType?: string
    importance?: number
    title: string
    summary: string
    keyDecisions?: readonly string[]
    createdAt?: number
  }) {
    return this.engine.recordEpisode({
      ...input,
      sourceHarness: input.sourceHarness ?? 'dsh',
    })
  }

  listEpisodes(projectId: string, limit = 40) {
    return this.engine.listEpisodes(projectId, limit)
  }

  ageEpisodes(projectId?: string, now?: number) {
    return this.engine.ageEpisodes(projectId, now)
  }

  addNote(input: {
    projectId: string
    sessionId?: string | null
    title: string
    content: string
    conditionExpr?: string | null
  }) {
    return this.engine.addNote(input)
  }

  getNote(id: number) {
    return this.engine.getNote(id)
  }

  listNotes(projectId: string, includeDismissed = false) {
    return this.engine.listNotes(projectId, includeDismissed)
  }

  dismissNote(id: number, projectId: string) {
    return this.engine.dismissNote(id, projectId)
  }

  recordSessionHighlight(
    sessionId: string,
    projectId: string,
    seq: number,
    role: 'user' | 'assistant',
    content: string,
    sourceHarness: HarnessId = 'dsh',
  ): void {
    this.engine.recordSessionHighlight(sessionId, projectId, seq, role, content, sourceHarness)
  }

  recordUserObservation(observation: string, sessionId: string) {
    return this.engine.recordUserObservation(observation, sessionId)
  }

  listPendingUserObservations() {
    return this.engine.listPendingUserObservations()
  }

  // ── Session Telemetry State ─────────────────────────────────────────────────

  getSessionState(sessionId: string) {
    return this.engine.getSessionState(sessionId)
  }

  ensureSessionState(
    sessionId: string,
    projectId: string,
    isSubagent: boolean,
    sourceHarness: HarnessId = 'dsh',
  ) {
    return this.engine.ensureSessionState(sessionId, projectId, isSubagent, sourceHarness)
  }

  updateSessionState(
    sessionId: string,
    projectId: string,
    isSubagent: boolean,
    patch: Parameters<MemoryEngine['updateSessionState']>[3],
  ) {
    return this.engine.updateSessionState(sessionId, projectId, isSubagent, {
      sourceHarness: 'dsh',
      ...patch,
    })
  }

  requestManualSync(sessionId: string, projectId: string): void {
    this.engine.requestManualSync(sessionId, projectId)
  }

  // ── Background Trigger Proxies ──────────────────────────────────────────────

  triggerExtract(sessionId: string, signal?: AbortSignal) {
    return this.engine.triggerExtract(sessionId, signal)
  }

  triggerDream(
    projectId: string,
    taskName?: Parameters<MemoryEngine['triggerDream']>[1],
    signal?: AbortSignal,
  ) {
    return this.engine.triggerDream(projectId, taskName, signal)
  }

  triggerProcessQueue(force = false, signal?: AbortSignal) {
    return this.engine.triggerProcessQueue(force, signal)
  }

  // ── Overview, Dreamer Status, Export & Doctor ───────────────────────────────

  getDreamTaskStatuses(projectId: string) {
    return this.engine.getDreamTaskStatuses(projectId)
  }

  computeTaskBacklog(
    projectId: string,
    taskName: Parameters<MemoryEngine['computeTaskBacklog']>[1],
    cfg?: ResolvedConfig,
  ) {
    return this.engine.computeTaskBacklog(projectId, taskName, cfg)
  }

  listRecentDreamRuns(projectId: string, limit = 20) {
    return this.engine.listRecentDreamRuns(projectId, limit)
  }

  getOverview(projectId: string, sessionId?: string) {
    return this.engine.getOverview(projectId, sessionId)
  }

  exportSnapshot(projectId: string, format: 'json' | 'markdown' = 'markdown') {
    return this.engine.exportSnapshot(projectId, format)
  }

  runDoctor() {
    return this.engine.runDoctor()
  }

  rebuildMemoryFts(): void {
    this.engine.rebuildMemoryFts()
  }

  flushPendingEmbeddings(): Promise<void> {
    return this.engine.flushPendingEmbeddings()
  }
}
