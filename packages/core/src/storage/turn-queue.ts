/**
 * Calm-Memory asynchronous turn queue (`turn_queue` + `batch_receipts`).
 *
 * Key reliability properties:
 * - Head+tail truncation at 20,000 chars preserving final conclusions/verdicts.
 * - `event_id` idempotency with `:revN` continuation suffixes when a turn grows.
 * - `ON CONFLICT(content_hash)` exact deduplication.
 * - Calm-Memory debounce: process after 300s idle since newest turn OR 900s max wait since oldest turn.
 * - Partitioned atomic claiming by `(source_harness, project_id, session_id)`.
 * - Interleaved fresh/retry batch scheduling to prevent starvation.
 * - Poison-pill protection: after `RETRY_SPLIT_AFTER` (3) failed attempts, splits batch to single-item isolation.
 * - Crash-replay idempotency via deterministic `batch_id` + `batch_receipts`.
 */

import { createHash, randomUUID } from 'node:crypto'
import type {
  BatchClaim,
  HarnessId,
  TurnQueueItem,
  TurnQueueStats,
  TurnQueueStatus,
} from '../shared/types.js'
import type { MemoryDatabase } from './database.js'

export const MAX_TURN_FIELD_CHARS = 20_000
export const DEFAULT_IDLE_DEBOUNCE_SECONDS = 300
export const DEFAULT_MAX_WAIT_SECONDS = 900
export const DEFAULT_BATCH_SIZE = 25
export const DEFAULT_CLAIM_LEASE_MS = 300_000
export const RETRY_SPLIT_AFTER = 3
export const MAX_TURN_ATTEMPTS = 6

export interface EnqueueTurnInput {
  readonly sourceHarness: HarnessId
  readonly projectId: string
  readonly sessionId: string
  readonly eventId?: string | null
  readonly userPrompt: string
  readonly assistantResponse: string
  readonly toolSummary?: string
  readonly createdAt?: number
}

export interface EnqueueTurnResult {
  readonly action: 'enqueued' | 'deduplicated'
  readonly item: TurnQueueItem
}

export interface ShouldProcessDecision {
  readonly shouldProcess: boolean
  readonly reason: string
  readonly pendingCount: number
  readonly oldestPendingAt: number | null
  readonly newestPendingAt: number | null
}

export interface BatchReceiptRecord {
  readonly batchId: string
  readonly result: unknown
  readonly committedAt: number
}

/**
 * Truncate large turn text preserving both the opening context (head) and
 * the final resolution/conclusion (tail) within `maxChars`.
 */
export function truncateHeadTail(text: string, maxChars: number = MAX_TURN_FIELD_CHARS): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  const marker = `\n\n...[truncated ${omitted} chars]...\n\n`
  const budget = Math.max(0, maxChars - marker.length)
  if (budget <= 0) return text.slice(0, maxChars)
  const headLen = Math.floor(budget * 0.6)
  const tailLen = budget - headLen
  return text.slice(0, headLen) + marker + text.slice(text.length - tailLen)
}

function computeTurnContentHash(
  sourceHarness: HarnessId,
  projectId: string,
  sessionId: string,
  userPrompt: string,
  assistantResponse: string,
  toolSummary: string,
): string {
  return createHash('sha256')
    .update(`${sourceHarness}\0${projectId}\0${sessionId}\0${userPrompt}\0${assistantResponse}\0${toolSummary}`)
    .digest('hex')
}

function deriveDeterministicBatchId(
  sourceHarness: HarnessId,
  projectId: string,
  sessionId: string,
  items: readonly TurnQueueItem[],
): string {
  const sig = items.map(item => `${item.id}:${item.contentHash}`).join(',')
  const digest = createHash('sha256')
    .update(`${sourceHarness}\0${projectId}\0${sessionId}\0${sig}`)
    .digest('hex')
    .slice(0, 24)
  return `batch_${digest}`
}

export class TurnQueueManager {
  private preferRetryNext = false

  constructor(private readonly storage: MemoryDatabase) {}

  enqueueTurn(input: EnqueueTurnInput): EnqueueTurnResult {
    const userPrompt = truncateHeadTail(input.userPrompt.trim(), MAX_TURN_FIELD_CHARS)
    const assistantResponse = truncateHeadTail(input.assistantResponse.trim(), MAX_TURN_FIELD_CHARS)
    const toolSummary = truncateHeadTail((input.toolSummary ?? '').trim(), MAX_TURN_FIELD_CHARS)
    const now = input.createdAt ?? Date.now()
    const contentHash = computeTurnContentHash(
      input.sourceHarness,
      input.projectId,
      input.sessionId,
      userPrompt,
      assistantResponse,
      toolSummary,
    )

    return this.storage.transaction(() => {
      const existing = this.storage.db
        .prepare('SELECT * FROM turn_queue WHERE content_hash = ?')
        .get(contentHash) as TurnQueueRow | undefined
      if (existing) {
        return { action: 'deduplicated' as const, item: mapTurnQueueRow(existing) }
      }

      let resolvedEventId: string | null = null
      const rawEventId = input.eventId?.trim() ?? ''
      if (rawEventId.length > 0) {
        const baseEventId = rawEventId.replace(/:rev\d+$/, '')
        const related = this.storage.db
          .prepare(
            `SELECT event_id FROM turn_queue
             WHERE source_harness = ? AND project_id = ? AND session_id = ?
               AND (event_id = ? OR event_id LIKE ?)`,
          )
          .all(
            input.sourceHarness,
            input.projectId,
            input.sessionId,
            baseEventId,
            `${baseEventId}:rev%`,
          ) as { event_id: string | null }[]

        if (related.length === 0) {
          resolvedEventId = baseEventId
        } else {
          let maxRev = 1
          for (const r of related) {
            if (!r.event_id) continue
            const m = /:rev(\d+)$/.exec(r.event_id)
            if (m) {
              const rev = Number(m[1])
              if (Number.isFinite(rev) && rev > maxRev) maxRev = rev
            }
          }
          resolvedEventId = `${baseEventId}:rev${maxRev + 1}`
        }
      }

      const res = this.storage.db
        .prepare(
          `INSERT OR IGNORE INTO turn_queue (
             content_hash, source_harness, project_id, session_id, event_id,
             user_prompt, assistant_response, tool_summary, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          contentHash,
          input.sourceHarness,
          input.projectId,
          input.sessionId,
          resolvedEventId,
          userPrompt,
          assistantResponse,
          toolSummary,
          now,
        )

      if (Number(res.changes) === 0) {
        const dedup = this.storage.db
          .prepare('SELECT * FROM turn_queue WHERE content_hash = ?')
          .get(contentHash) as unknown as TurnQueueRow
        return { action: 'deduplicated' as const, item: mapTurnQueueRow(dedup) }
      }

      const inserted = this.storage.db
        .prepare('SELECT * FROM turn_queue WHERE id = ?')
        .get(Number(res.lastInsertRowid)) as unknown as TurnQueueRow
      return { action: 'enqueued' as const, item: mapTurnQueueRow(inserted) }
    })
  }

  /** Reclaim expired `claimed` turns back to `pending` so crashed workers never stall the queue. */
  reclaimExpiredLeases(now: number = Date.now()): number {
    return this.storage.transaction(() => {
      const res = this.storage.db
        .prepare(
          `UPDATE turn_queue
           SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL
           WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        )
        .run(now)
      return Number(res.changes)
    })
  }

  /**
   * Calm-Memory debounce gate:
   * - Processes once the newest pending turn has been idle for `idleSeconds` (default 300s), OR
   * - Once the oldest pending turn has waited at least `maxWaitSeconds` (default 900s), OR
   * - Immediately when `force: true`.
   */
  shouldProcessQueue(options: {
    readonly now?: number
    readonly idleSeconds?: number
    readonly maxWaitSeconds?: number
    readonly force?: boolean
  } = {}): ShouldProcessDecision {
    const now = options.now ?? Date.now()
    const idleMs = Math.max(0, (options.idleSeconds ?? DEFAULT_IDLE_DEBOUNCE_SECONDS) * 1000)
    const maxWaitMs = Math.max(0, (options.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS) * 1000)

    if (!this.storage.readOnly) {
      this.reclaimExpiredLeases(now)
    }

    const agg = this.storage.db
      .prepare(
        `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest, MAX(created_at) AS newest
         FROM turn_queue
         WHERE status = 'pending'`,
      )
      .get() as { cnt: number; oldest: number | null; newest: number | null }

    const pendingCount = Number(agg?.cnt ?? 0)
    const oldestPendingAt = agg?.oldest ?? null
    const newestPendingAt = agg?.newest ?? null

    if (pendingCount === 0 || oldestPendingAt === null || newestPendingAt === null) {
      return {
        shouldProcess: false,
        reason: 'queue_empty',
        pendingCount: 0,
        oldestPendingAt: null,
        newestPendingAt: null,
      }
    }

    if (options.force) {
      return {
        shouldProcess: true,
        reason: 'forced',
        pendingCount,
        oldestPendingAt,
        newestPendingAt,
      }
    }

    if (now - newestPendingAt >= idleMs) {
      return {
        shouldProcess: true,
        reason: 'idle_debounce_reached',
        pendingCount,
        oldestPendingAt,
        newestPendingAt,
      }
    }

    if (now - oldestPendingAt >= maxWaitMs) {
      return {
        shouldProcess: true,
        reason: 'max_wait_reached',
        pendingCount,
        oldestPendingAt,
        newestPendingAt,
      }
    }

    return {
      shouldProcess: false,
      reason: 'debouncing',
      pendingCount,
      oldestPendingAt,
      newestPendingAt,
    }
  }

  /**
   * Atomically claim one partition-scoped `(source_harness, project_id, session_id)` batch.
   * Interleaves fresh (`attempt_count = 0`) and retry (`attempt_count > 0`) turns so neither
   * starves the other, and splits poison-pill retries (`attempt_count >= RETRY_SPLIT_AFTER`)
   * down to single-turn batches.
   */
  claimBatch(options: {
    readonly batchSize?: number
    readonly leaseMs?: number
    readonly now?: number
    readonly preferRetry?: boolean
  } = {}): BatchClaim | null {
    const now = options.now ?? Date.now()
    const batchSize = Math.max(1, Math.min(100, options.batchSize ?? DEFAULT_BATCH_SIZE))
    const leaseMs = Math.max(10_000, options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS)
    const preferRetry = options.preferRetry ?? this.preferRetryNext

    return this.storage.transaction(() => {
      this.storage.db
        .prepare(
          `UPDATE turn_queue
           SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL
           WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        )
        .run(now)

      const findFirst = (retryPool: boolean): TurnQueueRow | undefined => {
        const cmp = retryPool ? 'attempt_count > 0' : 'attempt_count = 0'
        return this.storage.db
          .prepare(`SELECT * FROM turn_queue WHERE status = 'pending' AND ${cmp} ORDER BY id ASC LIMIT 1`)
          .get() as TurnQueueRow | undefined
      }

      let seed = findFirst(preferRetry)
      let isRetryBatch = preferRetry
      if (!seed) {
        seed = findFirst(!preferRetry)
        isRetryBatch = !preferRetry
      }
      if (!seed) return null

      // Alternate next claim preference to prevent fresh vs retry starvation
      this.preferRetryNext = !isRetryBatch

      const singleItemSplit = isRetryBatch && seed.attempt_count >= RETRY_SPLIT_AFTER
      const effectiveLimit = singleItemSplit ? 1 : batchSize
      const poolClause = isRetryBatch ? 'attempt_count > 0' : 'attempt_count = 0'

      const rows = this.storage.db
        .prepare(
          `SELECT * FROM turn_queue
           WHERE status = 'pending'
             AND ${poolClause}
             AND source_harness = ?
             AND project_id = ?
             AND session_id = ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(seed.source_harness, seed.project_id, seed.session_id, effectiveLimit) as unknown as TurnQueueRow[]

      if (rows.length === 0) return null

      // If any item in a retry batch has reached RETRY_SPLIT_AFTER, isolate just the seed turn
      const selectedRows =
        isRetryBatch && rows.some(r => r.attempt_count >= RETRY_SPLIT_AFTER)
          ? [rows[0]!]
          : rows
      const actualSingleSplit = isRetryBatch && selectedRows.length === 1 && selectedRows[0]!.attempt_count >= RETRY_SPLIT_AFTER

      const itemsPreClaim = selectedRows.map(mapTurnQueueRow)
      const batchId = deriveDeterministicBatchId(
        seed.source_harness as HarnessId,
        seed.project_id,
        seed.session_id,
        itemsPreClaim,
      )
      const leaseToken = randomUUID()
      const leaseExpiresAt = now + leaseMs

      const ids = selectedRows.map(r => r.id)
      const placeholders = ids.map(() => '?').join(', ')
      this.storage.db
        .prepare(
          `UPDATE turn_queue
           SET status = 'claimed',
               batch_id = ?,
               lease_token = ?,
               lease_expires_at = ?,
               attempt_count = attempt_count + 1
           WHERE id IN (${placeholders})`,
        )
        .run(batchId, leaseToken, leaseExpiresAt, ...ids)

      const claimedRows = this.storage.db
        .prepare(`SELECT * FROM turn_queue WHERE id IN (${placeholders}) ORDER BY id ASC`)
        .all(...ids) as unknown as TurnQueueRow[]

      return {
        batchId,
        leaseToken,
        leaseExpiresAt,
        sourceHarness: seed.source_harness as HarnessId,
        projectId: seed.project_id,
        sessionId: seed.session_id,
        items: claimedRows.map(mapTurnQueueRow),
        isRetryBatch,
        singleItemSplit: actualSingleSplit,
      }
    })
  }

  acknowledgeBatch(
    batchId: string,
    leaseToken: string,
    extractedSummary?: string,
    now: number = Date.now(),
  ): number {
    return this.storage.transaction(() => {
      const res = this.storage.db
        .prepare(
          `UPDATE turn_queue
           SET status = 'processed',
               lease_token = NULL,
               lease_expires_at = NULL,
               error = NULL,
               extracted_summary = ?,
               processed_at = ?
           WHERE batch_id = ? AND lease_token = ? AND status = 'claimed'`,
        )
        .run(extractedSummary ?? null, now, batchId, leaseToken)
      return Number(res.changes)
    })
  }

  releaseBatch(
    batchId: string,
    leaseToken: string,
    errorMessage: string,
    maxAttempts: number = MAX_TURN_ATTEMPTS,
  ): { releasedToPending: number; markedFailed: number } {
    return this.storage.transaction(() => {
      const rows = this.storage.db
        .prepare(
          `SELECT id, attempt_count FROM turn_queue
           WHERE batch_id = ? AND lease_token = ? AND status = 'claimed'`,
        )
        .all(batchId, leaseToken) as { id: number; attempt_count: number }[]

      let releasedToPending = 0
      let markedFailed = 0
      const failStmt = this.storage.db.prepare(
        `UPDATE turn_queue
         SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, error = ?
         WHERE id = ?`,
      )
      const pendingStmt = this.storage.db.prepare(
        `UPDATE turn_queue
         SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL, error = ?
         WHERE id = ?`,
      )

      for (const row of rows) {
        if (row.attempt_count >= maxAttempts) {
          failStmt.run(errorMessage, row.id)
          markedFailed += 1
        } else {
          pendingStmt.run(errorMessage, row.id)
          releasedToPending += 1
        }
      }
      return { releasedToPending, markedFailed }
    })
  }

  requeueFailedTurns(projectId?: string): number {
    return this.storage.transaction(() => {
      if (projectId) {
        const res = this.storage.db
          .prepare(
            `UPDATE turn_queue
             SET status = 'pending', attempt_count = 0, batch_id = NULL,
                 lease_token = NULL, lease_expires_at = NULL, error = NULL
             WHERE status = 'failed' AND project_id = ?`,
          )
          .run(projectId)
        return Number(res.changes)
      }
      const res = this.storage.db
        .prepare(
          `UPDATE turn_queue
           SET status = 'pending', attempt_count = 0, batch_id = NULL,
               lease_token = NULL, lease_expires_at = NULL, error = NULL
           WHERE status = 'failed'`,
        )
        .run()
      return Number(res.changes)
    })
  }

  pruneProcessedTurns(olderThanDays = 14, now: number = Date.now()): number {
    const cutoff = now - Math.max(0, olderThanDays) * 86_400_000
    return this.storage.transaction(() => {
      const turnsRes = this.storage.db
        .prepare("DELETE FROM turn_queue WHERE status = 'processed' AND processed_at IS NOT NULL AND processed_at < ?")
        .run(cutoff)
      this.storage.db
        .prepare('DELETE FROM batch_receipts WHERE committed_at < ?')
        .run(cutoff)
      return Number(turnsRes.changes)
    })
  }

  getQueueStats(now: number = Date.now()): TurnQueueStats {
    const gate = this.shouldProcessQueue({ now })
    const rows = this.storage.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM turn_queue GROUP BY status')
      .all() as { status: string; cnt: number }[]

    let pending = 0
    let claimed = 0
    let processed = 0
    let failed = 0
    for (const r of rows) {
      const cnt = Number(r.cnt)
      if (r.status === 'pending') pending = cnt
      else if (r.status === 'claimed') claimed = cnt
      else if (r.status === 'processed') processed = cnt
      else if (r.status === 'failed') failed = cnt
    }

    return {
      pending,
      claimed,
      processed,
      failed,
      total: pending + claimed + processed + failed,
      oldestPendingAt: gate.oldestPendingAt,
      newestPendingAt: gate.newestPendingAt,
      shouldProcess: gate.shouldProcess,
      shouldProcessReason: gate.reason,
    }
  }

  getRecentTurns(limit = 30, projectId?: string): TurnQueueItem[] {
    const capped = Math.max(1, Math.min(200, limit))
    const rows = projectId
      ? (this.storage.db
          .prepare('SELECT * FROM turn_queue WHERE project_id = ? ORDER BY id DESC LIMIT ?')
          .all(projectId, capped) as unknown as TurnQueueRow[])
      : (this.storage.db
          .prepare('SELECT * FROM turn_queue ORDER BY id DESC LIMIT ?')
          .all(capped) as unknown as TurnQueueRow[])
    return rows.map(mapTurnQueueRow)
  }

  checkBatchReceipt(batchId: string): BatchReceiptRecord | null {
    const row = this.storage.db
      .prepare('SELECT batch_id, result_json, committed_at FROM batch_receipts WHERE batch_id = ?')
      .get(batchId) as { batch_id: string; result_json: string; committed_at: number } | undefined
    if (!row) return null
    let result: unknown = null
    try {
      result = JSON.parse(row.result_json)
    } catch {
      result = null
    }
    return {
      batchId: row.batch_id,
      result,
      committedAt: row.committed_at,
    }
  }

  recordBatchReceipt(batchId: string, result: unknown, now: number = Date.now()): void {
    this.storage.transaction(() => {
      this.storage.db
        .prepare(
          `INSERT INTO batch_receipts (batch_id, result_json, committed_at)
           VALUES (?, ?, ?)
           ON CONFLICT(batch_id) DO UPDATE SET
             result_json = excluded.result_json,
             committed_at = excluded.committed_at`,
        )
        .run(batchId, JSON.stringify(result), now)
    })
  }
}

interface TurnQueueRow {
  id: number
  content_hash: string
  source_harness: string
  project_id: string
  session_id: string
  event_id: string | null
  user_prompt: string
  assistant_response: string
  tool_summary: string
  status: string
  batch_id: string | null
  lease_token: string | null
  lease_expires_at: number | null
  attempt_count: number
  error: string | null
  extracted_summary: string | null
  created_at: number
  processed_at: number | null
}

function mapTurnQueueRow(row: TurnQueueRow): TurnQueueItem {
  return {
    id: row.id,
    contentHash: row.content_hash,
    sourceHarness: (row.source_harness || 'unknown') as HarnessId,
    projectId: row.project_id,
    sessionId: row.session_id,
    eventId: row.event_id,
    userPrompt: row.user_prompt,
    assistantResponse: row.assistant_response,
    toolSummary: row.tool_summary,
    status: row.status as TurnQueueStatus,
    batchId: row.batch_id,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at,
    attemptCount: row.attempt_count,
    error: row.error,
    extractedSummary: row.extracted_summary,
    createdAt: row.created_at,
    processedAt: row.processed_at,
  }
}
