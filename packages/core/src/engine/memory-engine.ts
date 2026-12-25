/**
 * Thin composition facade for `@magic-memory/core`.
 * Composes `MemoryDatabase`, `MemoryStore`, `SettingsService`, `MaintenanceService`,
 * `UnifiedSearchEngine`, `EmbeddingService`, `TurnQueueManager`, `SnapshotManager`,
 * `LeaseManager`, `ProjectIdentityResolver`, and `AuxiliaryLlmAdapter`.
 */

import { readConfigSnapshot, type MagicMemoryConfigInput, type ResolvedConfig } from '../config.js'
import type { AuxiliaryLlmAdapter } from '../llm/adapter.js'
import { createDefaultLlmAdapter } from '../llm/agy-acp-adapter.js'
import { DecisionClient } from '../search/decision.js'
import { EmbeddingService, type EmbeddingTargetKind, type FetchLike, type VectorDrainResult } from '../search/embedding.js'
import { UnifiedSearchEngine } from '../search/unified-search.js'
import type {
  DreamRunRecord,
  DreamTaskName,
  ExtractRunResult,
  HarnessId,
  QueueProcessResult,
  UnifiedSearchRequest,
  UnifiedSearchResponse,
} from '../shared/types.js'
import { MemoryDatabase } from '../storage/database.js'
import { LeaseManager } from '../storage/leases.js'
import { ProjectIdentityResolver } from '../storage/project-identity.js'
import { SnapshotManager } from '../storage/snapshots.js'
import { TurnQueueManager } from '../storage/turn-queue.js'
import { MaintenanceService } from './maintenance-service.js'
import { MemoryStore } from './memory-store.js'
import { SettingsService } from './settings-service.js'

export {
  DREAMER_LEXICAL_DEDUP_THRESHOLD,
  DREAMER_SEMANTIC_DEDUP_THRESHOLD,
  EPISODE_COOLING_AGE_DAYS,
  EPISODE_HISTORIC_AGE_DAYS,
  resolveDefaultMemoryImportance,
} from './memory-store.js'

export interface MemoryEngineDeps {
  readonly fetchImpl?: FetchLike
  readonly llmAdapter?: AuxiliaryLlmAdapter
  readonly snapshotsDir?: string
  readonly readOnly?: boolean
  readonly busyTimeoutMs?: number
  readonly defaultHarness?: HarnessId
}

export type ExtractCallback = (sessionId: string, signal?: AbortSignal) => Promise<ExtractRunResult>
export type DreamCallback = (projectId: string, taskName?: DreamTaskName, signal?: AbortSignal) => Promise<DreamRunRecord[]>
export type ProcessQueueCallback = (force?: boolean, signal?: AbortSignal) => Promise<QueueProcessResult>

export class MemoryEngine {
  readonly storage: MemoryDatabase
  readonly leases: LeaseManager
  readonly embeddings: EmbeddingService
  readonly decisions: DecisionClient
  readonly searchEngine: UnifiedSearchEngine
  readonly projectResolver: ProjectIdentityResolver
  readonly turnQueue: TurnQueueManager
  readonly snapshots: SnapshotManager
  readonly store: MemoryStore
  readonly settings: SettingsService
  readonly maintenance: MaintenanceService
  readonly defaultHarness: HarnessId

  private readonly lifecycleAbort = new AbortController()
  private readonly pendingEmbedTasks = new Set<Promise<void>>()
  private llmAdapter: AuxiliaryLlmAdapter
  private extractHandler?: ExtractCallback
  private dreamHandler?: DreamCallback
  private processQueueHandler?: ProcessQueueCallback

  constructor(config: Partial<MagicMemoryConfigInput> = {}, deps: MemoryEngineDeps = {}) {
    this.defaultHarness = deps.defaultHarness ?? 'unknown'
    const snap = readConfigSnapshot(config)
    this.storage = new MemoryDatabase(snap.dbPath, {
      readOnly: deps.readOnly,
      busyTimeoutMs: deps.busyTimeoutMs,
    })
    this.leases = new LeaseManager(this.storage)
    this.embeddings = new EmbeddingService(this.storage, deps.fetchImpl)
    this.decisions = new DecisionClient(deps.fetchImpl)
    this.searchEngine = new UnifiedSearchEngine(this.storage, this.embeddings)
    this.projectResolver = new ProjectIdentityResolver()
    this.turnQueue = new TurnQueueManager(this.storage)
    this.snapshots = new SnapshotManager(this.storage, deps.snapshotsDir, this.leases)

    this.settings = new SettingsService({
      storage: this.storage,
      embeddings: this.embeddings,
      decisions: this.decisions,
      rawConfig: config,
      fetchImpl: deps.fetchImpl,
      getLlmAdapter: () => this.llmAdapter,
      getLifecycleSignal: () => this.lifecycleAbort.signal,
    })

    this.llmAdapter =
      deps.llmAdapter
      ?? createDefaultLlmAdapter(
        () => this.settings.getConfig().llm,
        { fetchImpl: deps.fetchImpl as unknown as typeof fetch },
      )

    this.store = new MemoryStore({
      storage: this.storage,
      embeddings: this.embeddings,
      projectResolver: this.projectResolver,
      defaultHarness: this.defaultHarness,
      getConfig: () => this.settings.getConfig(),
      scheduleEmbedding: (kind, id, text, contentHash, title) =>
        this.scheduleEmbedding(kind, id, text, contentHash, title),
    })

    this.maintenance = new MaintenanceService({
      storage: this.storage,
      leases: this.leases,
      embeddings: this.embeddings,
      turnQueue: this.turnQueue,
      snapshots: this.snapshots,
      store: this.store,
      settings: this.settings,
    })
  }

  dispose(): void {
    if (!this.lifecycleAbort.signal.aborted) {
      this.lifecycleAbort.abort(new Error('Magic Memory engine disposed'))
    }
    try { this.llmAdapter.dispose?.() } catch { /* ignore adapter disposal failure */ }
    this.storage.close()
  }

  getLlmAdapter(): AuxiliaryLlmAdapter { return this.llmAdapter }
  setLlmAdapter(adapter: AuxiliaryLlmAdapter): void { this.llmAdapter = adapter }
  getLifecycleSignal(): AbortSignal { return this.lifecycleAbort.signal }

  registerBackgroundHandlers(handlers: {
    extract?: ExtractCallback
    dream?: DreamCallback
    processQueue?: ProcessQueueCallback
  }): void {
    if (handlers.extract) this.extractHandler = handlers.extract
    if (handlers.dream) this.dreamHandler = handlers.dream
    if (handlers.processQueue) this.processQueueHandler = handlers.processQueue
  }

  // --- Settings Facade ------------------------------------------------------

  getConfig(): ResolvedConfig { return this.settings.getConfig() }
  onConfigChange(listener: () => void) { return this.settings.onConfigChange(listener) }
  getPublicSettings() { return this.settings.getPublicSettings() }
  getSettingsState() { return this.settings.getSettingsState() }
  updateSettings(...args: Parameters<SettingsService['updateSettings']>) { return this.settings.updateSettings(...args) }
  listHttpModels(...args: Parameters<SettingsService['listHttpModels']>) { return this.settings.listHttpModels(...args) }
  testLlmRoute(...args: Parameters<SettingsService['testLlmRoute']>) { return this.settings.testLlmRoute(...args) }
  testEmbeddingSettings(...args: Parameters<SettingsService['testEmbeddingSettings']>) { return this.settings.testEmbeddingSettings(...args) }
  testDecisionSettings(...args: Parameters<SettingsService['testDecisionSettings']>) { return this.settings.testDecisionSettings(...args) }
  reindexProjectEmbeddings(...args: Parameters<SettingsService['reindexProjectEmbeddings']>) { return this.settings.reindexProjectEmbeddings(...args) }

  // --- Store Facade ---------------------------------------------------------

  resolveAndRegisterProject(...args: Parameters<MemoryStore['resolveAndRegisterProject']>) { return this.store.resolveAndRegisterProject(...args) }
  findRegisteredGitProjectByPath(...args: Parameters<MemoryStore['findRegisteredGitProjectByPath']>) { return this.store.findRegisteredGitProjectByPath(...args) }
  upsertProject(...args: Parameters<MemoryStore['upsertProject']>) { return this.store.upsertProject(...args) }
  getProject(...args: Parameters<MemoryStore['getProject']>) { return this.store.getProject(...args) }
  listProjects(...args: Parameters<MemoryStore['listProjects']>) { return this.store.listProjects(...args) }
  mergeProject(...args: Parameters<MemoryStore['mergeProject']>) { return this.store.mergeProject(...args) }
  writeMemory(...args: Parameters<MemoryStore['writeMemory']>) { return this.store.writeMemory(...args) }
  findNearDuplicate(...args: Parameters<MemoryStore['findNearDuplicate']>) { return this.store.findNearDuplicate(...args) }
  getMemory(...args: Parameters<MemoryStore['getMemory']>) { return this.store.getMemory(...args) }
  listMemories(...args: Parameters<MemoryStore['listMemories']>) { return this.store.listMemories(...args) }
  listMemoryRevisions(...args: Parameters<MemoryStore['listMemoryRevisions']>) { return this.store.listMemoryRevisions(...args) }
  listRecentRevisions(...args: Parameters<MemoryStore['listRecentRevisions']>) { return this.store.listRecentRevisions(...args) }
  listTombstones(...args: Parameters<MemoryStore['listTombstones']>) { return this.store.listTombstones(...args) }
  getMemoryHistory(...args: Parameters<MemoryStore['getMemoryHistory']>) { return this.store.getMemoryHistory(...args) }
  getBaselineMemories(...args: Parameters<MemoryStore['getBaselineMemories']>) { return this.store.getBaselineMemories(...args) }
  updateMemory(...args: Parameters<MemoryStore['updateMemory']>) { return this.store.updateMemory(...args) }
  archiveMemory(...args: Parameters<MemoryStore['archiveMemory']>) { return this.store.archiveMemory(...args) }
  restoreMemory(...args: Parameters<MemoryStore['restoreMemory']>) { return this.store.restoreMemory(...args) }
  mergeMemories(...args: Parameters<MemoryStore['mergeMemories']>) { return this.store.mergeMemories(...args) }
  revertMemory(...args: Parameters<MemoryStore['revertMemory']>) { return this.store.revertMemory(...args) }
  unmergeMemory(...args: Parameters<MemoryStore['unmergeMemory']>) { return this.store.unmergeMemory(...args) }
  resolveConflict(...args: Parameters<MemoryStore['resolveConflict']>) { return this.store.resolveConflict(...args) }
  supersedeMemory(...args: Parameters<MemoryStore['supersedeMemory']>) { return this.store.supersedeMemory(...args) }
  updateMemoryMetadata(...args: Parameters<MemoryStore['updateMemoryMetadata']>) { return this.store.updateMemoryMetadata(...args) }
  recordEpisode(...args: Parameters<MemoryStore['recordEpisode']>) { return this.store.recordEpisode(...args) }
  listEpisodes(...args: Parameters<MemoryStore['listEpisodes']>) { return this.store.listEpisodes(...args) }
  ageEpisodes(...args: Parameters<MemoryStore['ageEpisodes']>) { return this.store.ageEpisodes(...args) }
  recordSessionHighlight(...args: Parameters<MemoryStore['recordSessionHighlight']>) { this.store.recordSessionHighlight(...args) }
  getSessionState(...args: Parameters<MemoryStore['getSessionState']>) { return this.store.getSessionState(...args) }
  getLatestSessionState(...args: Parameters<MemoryStore['getLatestSessionState']>) { return this.store.getLatestSessionState(...args) }
  listRecentSessionStates(...args: Parameters<MemoryStore['listRecentSessionStates']>) { return this.store.listRecentSessionStates(...args) }
  addInjectedMemoryIds(...args: Parameters<MemoryStore['addInjectedMemoryIds']>) { return this.store.addInjectedMemoryIds(...args) }
  ensureSessionState(...args: Parameters<MemoryStore['ensureSessionState']>) { return this.store.ensureSessionState(...args) }
  updateSessionState(...args: Parameters<MemoryStore['updateSessionState']>) { return this.store.updateSessionState(...args) }

  // --- Search & Maintenance Facade ------------------------------------------

  async search(req: UnifiedSearchRequest, signal?: AbortSignal): Promise<UnifiedSearchResponse> {
    const cfg = this.settings.getConfig()
    const sessState = req.sessionId ? this.store.getSessionState(req.sessionId) : null
    const injected = new Set(sessState?.injectedMemoryIds ?? [])
    const sessionVisibleSinceMs =
      req.sessionVisibleSinceMs !== undefined
        ? req.sessionVisibleSinceMs
        : sessState && sessState.reanchorCount > 0 && sessState.baselineInjectedAt !== null
          ? sessState.baselineInjectedAt
          : undefined
    return this.searchEngine.search(
      sessionVisibleSinceMs !== undefined ? { ...req, sessionVisibleSinceMs } : req,
      cfg,
      injected,
      signal,
    )
  }

  getDreamTaskStatuses(...args: Parameters<MaintenanceService['getDreamTaskStatuses']>) { return this.maintenance.getDreamTaskStatuses(...args) }
  computeTaskBacklog(...args: Parameters<MaintenanceService['computeTaskBacklog']>) { return this.maintenance.computeTaskBacklog(...args) }
  listRecentDreamRuns(...args: Parameters<MaintenanceService['listRecentDreamRuns']>) { return this.maintenance.listRecentDreamRuns(...args) }
  getOverview(...args: Parameters<MaintenanceService['getOverview']>) { return this.maintenance.getOverview(...args) }
  exportSnapshot(...args: Parameters<MaintenanceService['exportSnapshot']>) { return this.maintenance.exportSnapshot(...args) }
  runDoctor(...args: Parameters<MaintenanceService['runDoctor']>) { return this.maintenance.runDoctor(...args) }
  rebuildMemoryFts() { this.maintenance.rebuildMemoryFts() }
  pruneOldHighlights(...args: Parameters<MaintenanceService['pruneOldHighlights']>) { return this.maintenance.pruneOldHighlights(...args) }

  // --- Background Triggers & Async Vector Outbox ----------------------------

  async triggerExtract(sessionId: string, signal?: AbortSignal): Promise<ExtractRunResult> {
    return this.extractHandler
      ? this.extractHandler(sessionId, signal)
      : { status: 'skipped', reason: 'Background extractor is not initialized in this runtime', factsPromoted: 0, factsDeduplicated: 0 }
  }

  async triggerDream(projectId: string, taskName?: DreamTaskName, signal?: AbortSignal): Promise<DreamRunRecord[]> {
    return this.dreamHandler ? this.dreamHandler(projectId, taskName, signal) : []
  }

  async triggerProcessQueue(force = false, signal?: AbortSignal): Promise<QueueProcessResult> {
    return this.processQueueHandler
      ? this.processQueueHandler(force, signal)
      : { batchesProcessed: 0, turnsProcessed: 0, turnsFailed: 0, factsPromoted: 0, factsDeduplicated: 0, skippedReason: 'Turn queue processor is not initialized in this runtime', errors: [] }
  }

  async drainVectorJobs(signal?: AbortSignal): Promise<VectorDrainResult> {
    return this.embeddings.drainVectorJobs(this.settings.getConfig().embedding, {
      signal: signal ?? this.lifecycleAbort.signal,
    })
  }

  async flushPendingEmbeddings(): Promise<void> {
    if (this.pendingEmbedTasks.size === 0) return
    await Promise.allSettled(Array.from(this.pendingEmbedTasks))
  }

  private scheduleEmbedding(kind: EmbeddingTargetKind, id: number, text: string, contentHash: string, title?: string): void {
    const cfg = this.settings.getConfig()
    if (!this.embeddings.isConfigured(cfg.embedding)) return

    const task = (async () => {
      try {
        const vectors = await this.embeddings.embedItems([{ text, title }], cfg.embedding, {
          purpose: 'document',
          signal: this.lifecycleAbort.signal,
        })
        const vec = vectors?.[0]
        if (vec && !this.storage.isClosed()) {
          if (this.embeddings.saveEmbeddingIfHashMatches(kind, id, contentHash, cfg.embedding, vec)) {
            this.embeddings.removeVectorJob(kind, id, contentHash)
          }
        }
      } catch {
        // Leave vector_index_jobs entry intact for durable background retry
      }
    })()

    this.pendingEmbedTasks.add(task)
    void task.finally(() => this.pendingEmbedTasks.delete(task))
  }
}
