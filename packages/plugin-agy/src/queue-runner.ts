/**
 * Lightweight unref'd background loop & queue runner for the AGY MCP Server.
 *
 * Uses SQLite leases (`queue:drain` and Dreamer conflict-domain leases) so AGY works
 * autonomously even when `magic-memoryd` isn't running, while never double-processing
 * turns or Dreamer tasks when both are online concurrently.
 */

import {
  DreamerScheduler,
  SessionExtractor,
  turnsToTranscriptEntries,
  type ExtractRunResult,
  type MemoryEngine,
  type QueueProcessResult,
} from '@magic-memory/core'

export const DEFAULT_BG_TICK_INTERVAL_MS = 60_000
const QUEUE_DRAIN_LEASE_KEY = 'queue:drain'
const QUEUE_DRAIN_LEASE_TTL_MS = 180_000

export interface BackgroundRunnerLogger {
  warn?(message: string, ...args: unknown[]): void
}

export interface ProcessQueueOptions {
  readonly force?: boolean
  readonly maxBatches?: number
  readonly signal?: AbortSignal
}

export class AgyBackgroundRunner {
  readonly extractor: SessionExtractor
  readonly dreamer: DreamerScheduler

  private timer: ReturnType<typeof setInterval> | null = null
  private tickInFlight = false
  private stopped = false

  constructor(
    private readonly engine: MemoryEngine,
    private readonly options: {
      readonly tickIntervalMs?: number
      readonly logger?: BackgroundRunnerLogger
    } = {},
  ) {
    this.extractor = new SessionExtractor(engine)
    this.dreamer = new DreamerScheduler(engine, undefined, options.logger)

    this.engine.registerBackgroundHandlers({
      extract: async (_sessionId, signal) => this.extractViaQueue(signal),
      dream: async (projectId, taskName, signal) =>
        this.dreamer.runManual(projectId, taskName, signal),
      processQueue: async (force, signal) =>
        this.processTurnQueue({ force: force === true, signal }),
    })
  }

  /**
   * Start an unref'd periodic loop that drains `turn_queue`, flushes `vector_index_jobs`,
   * and executes due Dreamer tasks under SQLite leases.
   */
  start(): () => void {
    this.stop()
    this.stopped = false
    const intervalMs = Math.max(5_000, this.options.tickIntervalMs ?? DEFAULT_BG_TICK_INTERVAL_MS)
    this.timer = setInterval(() => {
      void this.tick().catch(err => {
        this.options.logger?.warn?.('[magic-memory:mcp-agy] background tick failed:', err)
      })
    }, intervalMs)
    this.timer.unref?.()
    return () => this.stop()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.dreamer.stop()
  }

  async tick(signal?: AbortSignal): Promise<void> {
    if (this.stopped || this.tickInFlight || this.engine.storage.isClosed()) {
      return
    }
    const cfg = this.engine.getConfig()
    if (!cfg.enabled) return

    this.tickInFlight = true
    try {
      await this.processTurnQueue({ force: false, signal })
      if (!this.stopped && !signal?.aborted && !this.engine.storage.isClosed()) {
        await this.engine.drainVectorJobs(signal)
      }
      if (!this.stopped && !signal?.aborted && !this.engine.storage.isClosed()) {
        await this.dreamer.tick(signal)
      }
    } finally {
      this.tickInFlight = false
    }
  }

  async processTurnQueue(options: ProcessQueueOptions = {}): Promise<QueueProcessResult> {
    const emptyBase = (skippedReason?: string): QueueProcessResult => ({
      batchesProcessed: 0,
      turnsProcessed: 0,
      turnsFailed: 0,
      factsPromoted: 0,
      factsDeduplicated: 0,
      observationsRecorded: 0,
      skippedReason,
      errors: [],
    })

    if (this.engine.storage.isClosed()) {
      return emptyBase('database_closed')
    }

    const cfg = this.engine.getConfig()
    if (!cfg.enabled || !cfg.extractor.enabled) {
      return emptyBase('extractor_disabled')
    }

    const decision = this.engine.turnQueue.shouldProcessQueue({ force: options.force })
    if (!decision.shouldProcess) {
      return emptyBase(decision.reason)
    }

    const lease = this.engine.leases.acquire(QUEUE_DRAIN_LEASE_KEY, QUEUE_DRAIN_LEASE_TTL_MS)
    if (!lease) {
      return emptyBase('queue_lease_busy')
    }

    let batchesProcessed = 0
    let turnsProcessed = 0
    let turnsFailed = 0
    let factsPromoted = 0
    let factsDeduplicated = 0
    let observationsRecorded = 0
    const errors: string[] = []
    const maxBatches = Math.max(1, Math.min(50, options.maxBatches ?? 10))

    try {
      for (let i = 0; i < maxBatches; i++) {
        if (this.stopped || options.signal?.aborted || this.engine.getLifecycleSignal().aborted) {
          break
        }
        lease.renew(QUEUE_DRAIN_LEASE_TTL_MS)

        const batch = this.engine.turnQueue.claimBatch()
        if (!batch) break

        // Crash-replay idempotency: if this deterministic batchId already committed, ack immediately
        const existingReceipt = this.engine.turnQueue.checkBatchReceipt(batch.batchId)
        if (existingReceipt) {
          this.engine.turnQueue.acknowledgeBatch(
            batch.batchId,
            batch.leaseToken,
            'replayed from batch_receipts',
          )
          batchesProcessed += 1
          turnsProcessed += batch.items.length
          continue
        }

        const entries = turnsToTranscriptEntries(batch.items)
        const extractRes = await this.extractor.extractTranscript({
          sessionId: batch.sessionId,
          projectId: batch.projectId,
          entries,
          sourceHarness: batch.sourceHarness,
          force: true,
          advanceWatermark: false,
          signal: options.signal,
        })

        if (extractRes.status === 'extracted' || extractRes.status === 'skipped') {
          this.engine.turnQueue.recordBatchReceipt(batch.batchId, {
            status: extractRes.status,
            episodeId: extractRes.episode?.id ?? null,
            factsPromoted: extractRes.factsPromoted,
            factsDeduplicated: extractRes.factsDeduplicated,
            observationsRecorded: extractRes.observationsRecorded,
          })
          this.engine.turnQueue.acknowledgeBatch(
            batch.batchId,
            batch.leaseToken,
            extractRes.episode?.title ?? extractRes.reason ?? 'extracted',
          )
          batchesProcessed += 1
          turnsProcessed += batch.items.length
          factsPromoted += extractRes.factsPromoted
          factsDeduplicated += extractRes.factsDeduplicated
          observationsRecorded += extractRes.observationsRecorded
        } else {
          const reason = extractRes.reason ?? 'extraction failed'
          this.engine.turnQueue.releaseBatch(batch.batchId, batch.leaseToken, reason)
          turnsFailed += batch.items.length
          errors.push(`${batch.batchId}: ${reason}`)
          if (reason.startsWith('no_models') || reason.startsWith('aborted')) {
            break
          }
        }
      }

      return {
        batchesProcessed,
        turnsProcessed,
        turnsFailed,
        factsPromoted,
        factsDeduplicated,
        observationsRecorded,
        errors,
      }
    } finally {
      lease.release()
    }
  }

  private async extractViaQueue(signal?: AbortSignal): Promise<ExtractRunResult> {
    const res = await this.processTurnQueue({ force: true, signal })
    if (res.skippedReason && res.batchesProcessed === 0 && res.turnsFailed === 0) {
      return {
        status: 'skipped',
        reason: res.skippedReason,
        factsPromoted: 0,
        factsDeduplicated: 0,
        observationsRecorded: 0,
      }
    }
    if (res.turnsFailed > 0 && res.batchesProcessed === 0) {
      return {
        status: 'failed',
        reason: res.errors[0] ?? 'turn queue extraction failed',
        factsPromoted: res.factsPromoted,
        factsDeduplicated: res.factsDeduplicated,
        observationsRecorded: res.observationsRecorded,
      }
    }
    return {
      status: 'extracted',
      reason: `processed ${res.turnsProcessed} turn(s) across ${res.batchesProcessed} batch(es)`,
      factsPromoted: res.factsPromoted,
      factsDeduplicated: res.factsDeduplicated,
      observationsRecorded: res.observationsRecorded,
    }
  }
}
