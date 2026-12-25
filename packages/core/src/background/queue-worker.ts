/**
 * Canonical Calm-Memory turn queue consumer, vector outbox drainer, and Dreamer coordinator.
 *
 * - Consumes `engine.turnQueue` respecting Calm-Memory debounce (300s idle / 900s max wait / `force`).
 * - Claims partition-scoped batches (<= 25 turns, automatic poison-pill isolation at >= 3 retries).
 * - Coordinates queue draining across Daemon, MCP server, and host runtimes via one canonical
 *   SQLite lease key (`worker:turn_queue`) with periodic heartbeat renewal.
 */

import type { MemoryEngine } from '../engine/memory-engine.js'
import type { AuxiliaryLlmAdapter } from '../llm/adapter.js'
import { createDefaultLlmAdapter } from '../llm/agy-acp-adapter.js'
import type { HttpFetchLike } from '../llm/http-adapter.js'
import type { VectorDrainResult } from '../search/embedding.js'
import type {
  DreamRunRecord,
  DreamTaskName,
  ExtractRunResult,
  HarnessId,
  QueueProcessResult,
  TranscriptEntry,
} from '../shared/types.js'
import { DEFAULT_LEASE_HEARTBEAT_MS, startLeaseHeartbeat } from '../storage/leases.js'
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_IDLE_DEBOUNCE_SECONDS,
  DEFAULT_MAX_WAIT_SECONDS,
} from '../storage/turn-queue.js'
import { DreamerScheduler } from './dreamer.js'
import { SessionExtractor, turnsToTranscriptEntries } from './extractor.js'

export const QUEUE_WORKER_LEASE_KEY = 'worker:turn_queue'
const QUEUE_WORKER_LEASE_TTL_MS = 180_000
const DEFAULT_TICK_INTERVAL_MS = 60_000
const PRUNE_INTERVAL_MS = 60 * 60_000

export interface QueueWorkerLogger {
  info?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
}

export interface QueueWorkerOptions {
  readonly llmAdapter?: AuxiliaryLlmAdapter
  readonly fetchImpl?: HttpFetchLike
  readonly attachToEngine?: boolean
  readonly tickIntervalMs?: number
  readonly idleSeconds?: number
  readonly maxWaitSeconds?: number
  readonly batchSize?: number
  readonly maxBatchesPerDrain?: number
  readonly logger?: QueueWorkerLogger
}

export interface DrainOptions {
  readonly force?: boolean
  readonly idleSeconds?: number
  readonly maxWaitSeconds?: number
  readonly batchSize?: number
  readonly maxBatches?: number
  readonly maxTranscriptChars?: number
  readonly now?: number
}

export interface WorkerTickResult {
  readonly queue: QueueProcessResult
  readonly vectors: VectorDrainResult | null
  readonly dreamRuns: readonly DreamRunRecord[]
}

/** Build the default worker LLM adapter combining Antigravity ACP and HTTP endpoints. */
export function createWorkerLlmAdapter(
  engine: MemoryEngine,
  deps: { readonly fetchImpl?: HttpFetchLike } = {},
): AuxiliaryLlmAdapter {
  return createDefaultLlmAdapter(() => engine.getConfig().llm, { fetchImpl: deps.fetchImpl })
}

export class QueueWorker {
  readonly llmAdapter: AuxiliaryLlmAdapter
  readonly extractor: SessionExtractor
  readonly dreamer: DreamerScheduler

  private readonly tickIntervalMs: number
  private readonly defaultIdleSeconds: number
  private readonly defaultMaxWaitSeconds: number
  private readonly defaultBatchSize: number
  private readonly defaultMaxBatches: number
  private readonly logger?: QueueWorkerLogger

  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private lastPrunedAt = 0

  constructor(
    private readonly engine: MemoryEngine,
    options: QueueWorkerOptions = {},
  ) {
    this.llmAdapter = options.llmAdapter ?? createWorkerLlmAdapter(engine, { fetchImpl: options.fetchImpl })
    if (options.attachToEngine !== false) {
      this.engine.setLlmAdapter(this.llmAdapter)
    }

    this.extractor = new SessionExtractor(engine, this.llmAdapter)
    this.dreamer = new DreamerScheduler(engine, this.llmAdapter, options.logger)
    this.tickIntervalMs = Math.max(1_000, options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS)
    this.defaultIdleSeconds = options.idleSeconds ?? DEFAULT_IDLE_DEBOUNCE_SECONDS
    this.defaultMaxWaitSeconds = options.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS
    this.defaultBatchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.defaultMaxBatches = Math.max(1, options.maxBatchesPerDrain ?? 50)
    this.logger = options.logger

    this.engine.registerBackgroundHandlers({
      processQueue: (force, signal) => this.drain({ force }, signal),
      dream: (projectId, taskName, signal) => this.runDream(projectId, taskName, signal),
      extract: (sessionId, signal) => this.extractSession(sessionId, signal),
    })
  }

  /** Start the periodic background queue + vector + Dreamer tick loop (`unref`'d). */
  start(): () => void {
    this.stop()
    this.timer = setInterval(() => {
      void this.tick().catch(err => {
        this.logger?.warn?.('[magic-memory] worker tick failed:', err)
      })
    }, this.tickIntervalMs)
    this.timer.unref?.()
    return () => this.stop()
  }

  /** Stop the periodic worker timer and Dreamer timer cleanly. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.dreamer.stop()
  }

  /**
   * Run one coordinated background maintenance tick:
   * 1. Drain `turn_queue` if Calm-Memory debounce thresholds are satisfied.
   * 2. Drain pending `vector_index_jobs` outbox entries.
   * 3. Tick `DreamerScheduler` under SQLite conflict-domain leases.
   * 4. Periodically prune old processed turns (> 14 days).
   */
  async tick(signal?: AbortSignal): Promise<WorkerTickResult> {
    if (this.ticking || this.engine.storage.isClosed()) {
      return {
        queue: {
          batchesProcessed: 0,
          turnsProcessed: 0,
          turnsFailed: 0,
          factsPromoted: 0,
          factsDeduplicated: 0,
          skippedReason: this.ticking ? 'tick_in_progress' : 'database_closed',
          errors: [],
        },
        vectors: null,
        dreamRuns: [],
      }
    }

    this.ticking = true
    try {
      const queue = await this.drain({ force: false }, signal)
      let vectors: VectorDrainResult | null = null
      try {
        vectors = await this.engine.drainVectorJobs(signal)
      } catch (err) {
        this.logger?.warn?.('[magic-memory] vector job drain failed:', err)
      }

      let dreamRuns: DreamRunRecord[] = []
      try {
        dreamRuns = await this.dreamer.tick(signal)
      } catch (err) {
        this.logger?.warn?.('[magic-memory] dreamer tick failed:', err)
      }

      const now = Date.now()
      if (now - this.lastPrunedAt >= PRUNE_INTERVAL_MS && !this.engine.storage.isClosed()) {
        this.lastPrunedAt = now
        try {
          this.engine.turnQueue.pruneProcessedTurns(14, now)
        } catch {
          // Best-effort cleanup
        }
      }

      return { queue, vectors, dreamRuns }
    } finally {
      this.ticking = false
    }
  }

  /**
   * Drain `engine.turnQueue` honoring Calm-Memory debounce, poison-pill isolation,
   * and the single canonical SQLite lease (`worker:turn_queue`).
   */
  async drain(options: DrainOptions = {}, signal?: AbortSignal): Promise<QueueProcessResult> {
    const empty = (skippedReason?: string): QueueProcessResult => ({
      batchesProcessed: 0,
      turnsProcessed: 0,
      turnsFailed: 0,
      factsPromoted: 0,
      factsDeduplicated: 0,
      ...(skippedReason ? { skippedReason } : {}),
      errors: [],
    })

    if (this.engine.storage.isClosed()) return empty('database_closed')
    const cfg = this.engine.getConfig()
    if (!cfg.enabled) return empty('magic_memory_disabled')
    if (!cfg.extractor.enabled) return empty('extractor_disabled')

    const decision = this.engine.turnQueue.shouldProcessQueue({
      now: options.now,
      idleSeconds: options.idleSeconds ?? this.defaultIdleSeconds,
      maxWaitSeconds: options.maxWaitSeconds ?? this.defaultMaxWaitSeconds,
      force: options.force === true,
    })
    if (!decision.shouldProcess) return empty(decision.reason)

    const lease = this.engine.leases.acquire(QUEUE_WORKER_LEASE_KEY, QUEUE_WORKER_LEASE_TTL_MS)
    if (!lease) return empty('worker_busy')

    const stopHeartbeat = startLeaseHeartbeat(lease, DEFAULT_LEASE_HEARTBEAT_MS, QUEUE_WORKER_LEASE_TTL_MS)

    const combinedSignal = signal
      ? AbortSignal.any([signal, this.engine.getLifecycleSignal()])
      : this.engine.getLifecycleSignal()
    const maxBatches = Math.max(1, options.maxBatches ?? this.defaultMaxBatches)
    const batchSize = options.batchSize ?? this.defaultBatchSize
    const effectiveIdleMs = Math.max(0, (options.idleSeconds ?? this.defaultIdleSeconds) * 1000)
    const effectiveMaxWaitMs = Math.max(0, (options.maxWaitSeconds ?? this.defaultMaxWaitSeconds) * 1000)
    const deferredSessions: string[] = []
    const maxLoopIterations = maxBatches + 20

    let batchesProcessed = 0
    let turnsProcessed = 0
    let turnsFailed = 0
    let factsPromoted = 0
    let factsDeduplicated = 0
    const errors: string[] = []

    try {
      for (let iter = 0; iter < maxLoopIterations && batchesProcessed < maxBatches; iter++) {
        if (combinedSignal.aborted || this.engine.storage.isClosed()) break

        const claim = this.engine.turnQueue.claimBatch({
          batchSize,
          now: options.now,
          excludeSessionIds: deferredSessions,
        })
        if (!claim) break

        // Active-session guard: when draining automatically (`!force`), avoid extracting mid-task
        // turns from a session that is still actively running tools (`session_memory_state.updated_at`
        // bumped within `idleSeconds`) unless the batch has already reached `maxWaitSeconds`.
        if (options.force !== true && effectiveIdleMs > 0) {
          const checkNow = options.now ?? Date.now()
          const oldestInBatch = claim.items.reduce((min, item) => Math.min(min, item.createdAt), Number.POSITIVE_INFINITY)
          const sessState = this.engine.getSessionState(claim.sessionId)
          if (
            sessState
            && sessState.updatedAt > 0
            && checkNow >= sessState.updatedAt
            && checkNow - sessState.updatedAt < effectiveIdleMs
            && checkNow - oldestInBatch < effectiveMaxWaitMs
          ) {
            this.engine.turnQueue.deferBatch(claim.batchId, claim.leaseToken)
            deferredSessions.push(claim.sessionId)
            continue
          }
        }

        const entries = turnsToTranscriptEntries(claim.items)
        if (entries.length < 2) {
          const summary = 'Skipped trivial turn batch (< 2 transcript entries)'
          this.engine.turnQueue.acknowledgeBatch(claim.batchId, claim.leaseToken, summary, options.now)
          batchesProcessed += 1
          turnsProcessed += claim.items.length
          continue
        }

        let outcome: ExtractRunResult
        try {
          outcome = await this.extractor.extractTranscript({
            sessionId: claim.sessionId,
            projectId: claim.projectId,
            entries,
            sourceHarness: claim.sourceHarness,
            force: true,
            advanceWatermark: false,
            ...(options.maxTranscriptChars !== undefined ? { maxTranscriptChars: options.maxTranscriptChars } : {}),
            signal: combinedSignal,
          })
        } catch (err: unknown) {
          outcome = {
            status: 'failed',
            reason: err instanceof Error ? err.message : String(err),
            factsPromoted: 0,
            factsDeduplicated: 0,
          }
        }

        if (outcome.status === 'extracted') {
          const summary = outcome.episode?.title ?? `Extracted ${outcome.factsPromoted} facts`
          const includedIds = outcome.includedTurnIds && outcome.includedTurnIds.length > 0
            ? outcome.includedTurnIds
            : null
          if (includedIds && includedIds.length < claim.items.length) {
            const partial = this.engine.turnQueue.acknowledgePartialBatch(
              claim.batchId,
              claim.leaseToken,
              includedIds,
              summary,
              options.now,
            )
            batchesProcessed += 1
            turnsProcessed += partial.acknowledged
          } else {
            this.engine.turnQueue.acknowledgeBatch(claim.batchId, claim.leaseToken, summary, options.now)
            batchesProcessed += 1
            turnsProcessed += claim.items.length
          }
          factsPromoted += outcome.factsPromoted
          factsDeduplicated += outcome.factsDeduplicated
          continue
        }

        if (outcome.status === 'skipped') {
          const reason = outcome.reason ?? 'skipped'
          if (reason.includes('disabled')) {
            this.engine.turnQueue.releaseBatch(claim.batchId, claim.leaseToken, reason)
            break
          }
          const summary = `Skipped batch: ${reason}`
          const includedIds = outcome.includedTurnIds && outcome.includedTurnIds.length > 0
            ? outcome.includedTurnIds
            : null
          if (includedIds && includedIds.length < claim.items.length) {
            const partial = this.engine.turnQueue.acknowledgePartialBatch(
              claim.batchId,
              claim.leaseToken,
              includedIds,
              summary,
              options.now,
            )
            batchesProcessed += 1
            turnsProcessed += partial.acknowledged
          } else {
            this.engine.turnQueue.acknowledgeBatch(claim.batchId, claim.leaseToken, summary, options.now)
            batchesProcessed += 1
            turnsProcessed += claim.items.length
          }
          continue
        }

        if (outcome.status === 'busy') {
          const reason = outcome.reason ?? 'extractor busy'
          this.engine.turnQueue.releaseBatch(claim.batchId, claim.leaseToken, reason)
          errors.push(reason)
          break
        }

        // Extraction failed: release back to pending (or mark failed at max attempts)
        const errMsg = outcome.reason ?? 'extraction failed'
        const released = this.engine.turnQueue.releaseBatch(claim.batchId, claim.leaseToken, errMsg)
        turnsFailed += released.markedFailed
        errors.push(errMsg)

        if (!this.hasFreshPendingTurns()) break
      }

      if (!combinedSignal.aborted && !this.engine.storage.isClosed()) {
        try {
          await this.engine.drainVectorJobs(combinedSignal)
        } catch {
          // Non-fatal
        }
      }

      return {
        batchesProcessed,
        turnsProcessed,
        turnsFailed,
        factsPromoted,
        factsDeduplicated,
        errors,
      }
    } finally {
      stopHeartbeat()
      lease.release()
    }
  }

  /** Manually run Dreamer maintenance for a project. */
  runDream(projectId: string, taskName?: DreamTaskName, signal?: AbortSignal): Promise<DreamRunRecord[]> {
    return this.dreamer.runManual(projectId, taskName, signal)
  }

  /** Extract durable knowledge from stored `session_highlights` for a specific session. */
  async extractSession(sessionId: string, signal?: AbortSignal): Promise<ExtractRunResult> {
    const state = this.engine.getSessionState(sessionId)
    const rows = this.engine.storage.db
      .prepare(
        `SELECT seq, role, content, project_id, source_harness
         FROM session_highlights
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as {
      seq: number
      role: string
      content: string
      project_id: string
      source_harness: string
    }[]

    if (rows.length < 2) {
      return {
        status: 'skipped',
        reason: 'not enough recorded session highlights for extraction',
        factsPromoted: 0,
        factsDeduplicated: 0,
      }
    }

    const projectId = state?.projectId ?? rows[0]!.project_id
    const entries: TranscriptEntry[] = rows.map(r => ({
      seq: r.seq,
      role: r.role === 'user' ? 'user' : 'assistant',
      text: r.content,
    }))

    return this.extractor.extractTranscript({
      sessionId,
      projectId,
      entries,
      sourceHarness: state?.sourceHarness ?? (rows[0]!.source_harness as HarnessId),
      force: true,
      skipDecisionGate: true,
      signal,
    })
  }

  private hasFreshPendingTurns(): boolean {
    const row = this.engine.storage.db
      .prepare("SELECT COUNT(*) AS cnt FROM turn_queue WHERE status = 'pending' AND attempt_count = 0")
      .get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0) > 0
  }
}
