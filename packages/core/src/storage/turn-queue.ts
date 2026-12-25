/**
 * Calm-Memory asynchronous turn queue (`turn_queue`).
 *
 * - Head+tail truncation at 20,000 chars preserving final conclusions/verdicts.
 * - `ON CONFLICT(content_hash)` exact deduplication.
 * - Calm-Memory debounce: 300s idle since newest turn OR 900s max wait since oldest turn.
 * - Partitioned atomic claiming by `(source_harness, project_id, session_id)` ordered by `attempt_count ASC, id ASC`.
 * - Poison-pill protection: once `attempt_count >= RETRY_SPLIT_AFTER` (3), isolates to `LIMIT 1`.
 * - Strictly read-only `shouldProcessQueue()` and `getQueueStats()`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { redactSecrets } from '../search/tokenizer.js'
import type { BatchClaim, HarnessId, TurnQueueItem, TurnQueueStats, TurnQueueStatus } from '../shared/types.js'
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

/** Truncate large turn text preserving opening context (head) and final resolution (tail) within `maxChars`. */
export function truncateHeadTail(text: string, maxChars: number = MAX_TURN_FIELD_CHARS): string {
  if (text.length <= maxChars) return text
  const marker = `\n\n...[truncated ${text.length - maxChars} chars]...\n\n`
  const budget = Math.max(0, maxChars - marker.length)
  if (budget <= 0) return text.slice(0, maxChars)
  const headLen = Math.floor(budget * 0.6)
  return text.slice(0, headLen) + marker + text.slice(text.length - (budget - headLen))
}

function computeTurnHash(harness: HarnessId, projectId: string, sessionId: string, prompt: string, reply: string, tools: string): string {
  return createHash('sha256').update(`${harness}\0${projectId}\0${sessionId}\0${prompt}\0${reply}\0${tools}`).digest('hex')
}

export class TurnQueueManager {
  constructor(private readonly storage: MemoryDatabase) {}

  enqueueTurn(input: EnqueueTurnInput): EnqueueTurnResult {
    const userPrompt = truncateHeadTail(redactSecrets(input.userPrompt.trim()), MAX_TURN_FIELD_CHARS)
    const assistantResponse = truncateHeadTail(redactSecrets(input.assistantResponse.trim()), MAX_TURN_FIELD_CHARS)
    const toolSummary = truncateHeadTail(redactSecrets((input.toolSummary ?? '').trim()), MAX_TURN_FIELD_CHARS)
    const eventId = input.eventId?.trim() || null
    const now = input.createdAt ?? Date.now()
    const contentHash = computeTurnHash(input.sourceHarness, input.projectId, input.sessionId, userPrompt, assistantResponse, toolSummary)

    return this.storage.transaction(() => {
      const res = this.storage.db.prepare(
        `INSERT OR IGNORE INTO turn_queue (
           content_hash, source_harness, project_id, session_id, event_id,
           user_prompt, assistant_response, tool_summary, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(contentHash, input.sourceHarness, input.projectId, input.sessionId, eventId, userPrompt, assistantResponse, toolSummary, now)

      if (Number(res.changes) === 0) {
        const existing = this.storage.db.prepare('SELECT * FROM turn_queue WHERE content_hash = ?').get(contentHash) as Record<string, unknown>
        return { action: 'deduplicated' as const, item: mapTurnQueueRow(existing) }
      }
      const inserted = this.storage.db.prepare('SELECT * FROM turn_queue WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>
      return { action: 'enqueued' as const, item: mapTurnQueueRow(inserted) }
    })
  }

  reclaimExpiredLeases(now: number = Date.now()): number {
    return this.storage.transaction(() => this.reclaimExpiredLeasesInTx(now))
  }

  private reclaimExpiredLeasesInTx(now: number): number {
    const res = this.storage.db.prepare(
      `UPDATE turn_queue
       SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL
       WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
    ).run(now)
    return Number(res.changes)
  }

  /** Strictly read-only Calm-Memory debounce gate counting expired claimed leases as pending. */
  shouldProcessQueue(options: { readonly now?: number; readonly idleSeconds?: number; readonly maxWaitSeconds?: number; readonly force?: boolean } = {}): ShouldProcessDecision {
    const now = options.now ?? Date.now()
    const idleMs = Math.max(0, (options.idleSeconds ?? DEFAULT_IDLE_DEBOUNCE_SECONDS) * 1000)
    const maxWaitMs = Math.max(0, (options.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS) * 1000)

    const agg = this.storage.db.prepare(
      `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest, MAX(created_at) AS newest
       FROM turn_queue
       WHERE status = 'pending' OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)`,
    ).get(now) as { cnt: number; oldest: number | null; newest: number | null }

    const pendingCount = Number(agg?.cnt ?? 0)
    const oldestPendingAt = agg?.oldest ?? null
    const newestPendingAt = agg?.newest ?? null
    if (pendingCount === 0 || oldestPendingAt === null || newestPendingAt === null) {
      return { shouldProcess: false, reason: 'queue_empty', pendingCount: 0, oldestPendingAt: null, newestPendingAt: null }
    }
    if (options.force) return { shouldProcess: true, reason: 'forced', pendingCount, oldestPendingAt, newestPendingAt }
    if (now - newestPendingAt >= idleMs) return { shouldProcess: true, reason: 'idle_debounce_reached', pendingCount, oldestPendingAt, newestPendingAt }
    if (now - oldestPendingAt >= maxWaitMs) return { shouldProcess: true, reason: 'max_wait_reached', pendingCount, oldestPendingAt, newestPendingAt }
    return { shouldProcess: false, reason: 'debouncing', pendingCount, oldestPendingAt, newestPendingAt }
  }

  /** Atomically claim one partition-scoped batch ordered by `attempt_count ASC, id ASC`, isolating poison pills (`attempt_count >= 3`) to `LIMIT 1`. */
  claimBatch(options: {
    readonly batchSize?: number
    readonly leaseMs?: number
    readonly now?: number
    readonly excludeSessionIds?: readonly string[]
  } = {}): BatchClaim | null {
    const now = options.now ?? Date.now()
    const batchSize = Math.max(1, Math.min(100, options.batchSize ?? DEFAULT_BATCH_SIZE))
    const leaseMs = Math.max(10_000, options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS)
    const excluded = options.excludeSessionIds?.filter(s => s.length > 0) ?? []

    return this.storage.transaction(() => {
      this.reclaimExpiredLeasesInTx(now)
      const excludeClause = excluded.length > 0
        ? ` AND session_id NOT IN (${excluded.map(() => '?').join(', ')})`
        : ''
      const seed = this.storage.db
        .prepare(`SELECT * FROM turn_queue WHERE status = 'pending'${excludeClause} ORDER BY attempt_count ASC, id ASC LIMIT 1`)
        .get(...excluded) as Record<string, unknown> | undefined
      if (!seed) return null

      const isolateSingle = Number(seed['attempt_count'] ?? 0) >= RETRY_SPLIT_AFTER
      const rows = (isolateSingle
        ? [seed]
        : this.storage.db.prepare(
            `SELECT * FROM turn_queue
             WHERE status = 'pending' AND attempt_count < ? AND source_harness = ? AND project_id = ? AND session_id = ?
             ORDER BY attempt_count ASC, id ASC LIMIT ?`,
          ).all(RETRY_SPLIT_AFTER, String(seed['source_harness']), String(seed['project_id']), String(seed['session_id']), batchSize)) as Record<string, unknown>[]
      if (rows.length === 0) return null

      const batchId = `batch_${randomUUID()}`
      const leaseToken = randomUUID()
      const leaseExpiresAt = now + leaseMs
      const ids = rows.map(r => Number(r['id']))
      const ph = ids.map(() => '?').join(', ')

      this.storage.db
        .prepare(`UPDATE turn_queue SET status = 'claimed', batch_id = ?, lease_token = ?, lease_expires_at = ?, attempt_count = attempt_count + 1 WHERE id IN (${ph})`)
        .run(batchId, leaseToken, leaseExpiresAt, ...ids)

      const claimed = this.storage.db.prepare(`SELECT * FROM turn_queue WHERE id IN (${ph}) ORDER BY id ASC`).all(...ids) as Record<string, unknown>[]
      return {
        batchId,
        leaseToken,
        leaseExpiresAt,
        sourceHarness: String(seed['source_harness']) as HarnessId,
        projectId: String(seed['project_id']),
        sessionId: String(seed['session_id']),
        items: claimed.map(mapTurnQueueRow),
      }
    })
  }

  acknowledgeBatch(batchId: string, leaseToken: string, extractedSummary?: string, now: number = Date.now()): number {
    return this.storage.transaction(() => Number(
      this.storage.db.prepare(
        `UPDATE turn_queue
         SET status = 'processed', lease_token = NULL, lease_expires_at = NULL, error = NULL, extracted_summary = ?, processed_at = ?
         WHERE batch_id = ? AND lease_token = ? AND status = 'claimed'`,
      ).run(extractedSummary ?? null, now, batchId, leaseToken).changes,
    ))
  }

  /**
   * Acknowledge only `includedTurnIds` as `processed` and cleanly release any remaining
   * claimed turns in the batch back to `pending` (restoring `attempt_count` since they
   * were deferred by prompt budget rather than failed).
   */
  acknowledgePartialBatch(
    batchId: string,
    leaseToken: string,
    includedTurnIds: readonly number[],
    extractedSummary?: string,
    now: number = Date.now(),
  ): { readonly acknowledged: number; readonly deferredToPending: number } {
    return this.storage.transaction(() => {
      const uniqueIds = Array.from(new Set(includedTurnIds.filter(id => Number.isInteger(id) && id > 0)))
      let acknowledged = 0
      if (uniqueIds.length > 0) {
        const ph = uniqueIds.map(() => '?').join(', ')
        acknowledged = Number(
          this.storage.db.prepare(
            `UPDATE turn_queue
             SET status = 'processed', lease_token = NULL, lease_expires_at = NULL, error = NULL, extracted_summary = ?, processed_at = ?
             WHERE batch_id = ? AND lease_token = ? AND status = 'claimed' AND id IN (${ph})`,
          ).run(extractedSummary ?? null, now, batchId, leaseToken, ...uniqueIds).changes,
        )
      }
      const deferredToPending = Number(
        this.storage.db.prepare(
          `UPDATE turn_queue
           SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL,
               attempt_count = MAX(0, attempt_count - 1)
           WHERE batch_id = ? AND lease_token = ? AND status = 'claimed'`,
        ).run(batchId, leaseToken).changes,
      )
      return { acknowledged, deferredToPending }
    })
  }

  /**
   * Release a claimed batch cleanly back to `pending` without counting it as a failure
   * (restoring `attempt_count`), e.g. when the owning session is still actively executing tools.
   */
  deferBatch(batchId: string, leaseToken: string): number {
    return this.storage.transaction(() => Number(
      this.storage.db.prepare(
        `UPDATE turn_queue
         SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL,
             attempt_count = MAX(0, attempt_count - 1)
         WHERE batch_id = ? AND lease_token = ? AND status = 'claimed'`,
      ).run(batchId, leaseToken).changes,
    ))
  }

  releaseBatch(batchId: string, leaseToken: string, errorMessage: string, maxAttempts: number = MAX_TURN_ATTEMPTS): { releasedToPending: number; markedFailed: number } {
    return this.storage.transaction(() => {
      const rows = this.storage.db
        .prepare("SELECT id, attempt_count FROM turn_queue WHERE batch_id = ? AND lease_token = ? AND status = 'claimed'")
        .all(batchId, leaseToken) as { id: number; attempt_count: number }[]
      const failStmt = this.storage.db.prepare("UPDATE turn_queue SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, error = ? WHERE id = ?")
      const pendingStmt = this.storage.db.prepare("UPDATE turn_queue SET status = 'pending', batch_id = NULL, lease_token = NULL, lease_expires_at = NULL, error = ? WHERE id = ?")
      let releasedToPending = 0
      let markedFailed = 0
      for (const row of rows) {
        if (row.attempt_count >= maxAttempts) { failStmt.run(errorMessage, row.id); markedFailed += 1 }
        else { pendingStmt.run(errorMessage, row.id); releasedToPending += 1 }
      }
      return { releasedToPending, markedFailed }
    })
  }

  requeueFailedTurns(projectId?: string): number {
    return this.storage.transaction(() => {
      const where = projectId ? "WHERE status = 'failed' AND project_id = ?" : "WHERE status = 'failed'"
      const params = projectId ? [projectId] : []
      return Number(
        this.storage.db.prepare(
          `UPDATE turn_queue SET status = 'pending', attempt_count = 0, batch_id = NULL, lease_token = NULL, lease_expires_at = NULL, error = NULL ${where}`,
        ).run(...params).changes,
      )
    })
  }

  pruneProcessedTurns(olderThanDays = 14, now: number = Date.now()): number {
    const cutoff = now - Math.max(0, olderThanDays) * 86_400_000
    return this.storage.transaction(() =>
      Number(this.storage.db.prepare("DELETE FROM turn_queue WHERE status = 'processed' AND processed_at IS NOT NULL AND processed_at < ?").run(cutoff).changes),
    )
  }

  /** Strictly read-only queue summary counting expired claimed leases as pending without writing. */
  getQueueStats(now: number = Date.now()): TurnQueueStats {
    const gate = this.shouldProcessQueue({ now })
    const rows = this.storage.db.prepare(
      `SELECT CASE WHEN status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? THEN 'pending' ELSE status END AS effective_status,
              COUNT(*) AS cnt
       FROM turn_queue GROUP BY effective_status`,
    ).all(now) as { effective_status: string; cnt: number }[]
    const counts: Record<TurnQueueStatus, number> = { pending: 0, claimed: 0, processed: 0, failed: 0 }
    for (const r of rows) {
      if (r.effective_status in counts) counts[r.effective_status as TurnQueueStatus] = Number(r.cnt)
    }
    return {
      ...counts,
      total: counts.pending + counts.claimed + counts.processed + counts.failed,
      oldestPendingAt: gate.oldestPendingAt,
      newestPendingAt: gate.newestPendingAt,
      shouldProcess: gate.shouldProcess,
      shouldProcessReason: gate.reason,
    }
  }

  getRecentTurns(limit = 30, projectId?: string): TurnQueueItem[] {
    const capped = Math.max(1, Math.min(200, limit))
    const rows = (projectId
      ? this.storage.db.prepare('SELECT * FROM turn_queue WHERE project_id = ? ORDER BY id DESC LIMIT ?').all(projectId, capped)
      : this.storage.db.prepare('SELECT * FROM turn_queue ORDER BY id DESC LIMIT ?').all(capped)) as Record<string, unknown>[]
    return rows.map(mapTurnQueueRow)
  }
}

function mapTurnQueueRow(r: Record<string, unknown>): TurnQueueItem {
  return {
    id: Number(r['id']),
    contentHash: String(r['content_hash']),
    sourceHarness: String(r['source_harness'] || 'unknown') as HarnessId,
    projectId: String(r['project_id']),
    sessionId: String(r['session_id']),
    eventId: (r['event_id'] as string | null) ?? null,
    userPrompt: String(r['user_prompt']),
    assistantResponse: String(r['assistant_response']),
    toolSummary: String(r['tool_summary'] ?? ''),
    status: r['status'] as TurnQueueStatus,
    batchId: (r['batch_id'] as string | null) ?? null,
    leaseToken: (r['lease_token'] as string | null) ?? null,
    leaseExpiresAt: r['lease_expires_at'] === null || r['lease_expires_at'] === undefined ? null : Number(r['lease_expires_at']),
    attemptCount: Number(r['attempt_count'] ?? 0),
    error: (r['error'] as string | null) ?? null,
    extractedSummary: (r['extracted_summary'] as string | null) ?? null,
    createdAt: Number(r['created_at']),
    processedAt: r['processed_at'] === null || r['processed_at'] === undefined ? null : Number(r['processed_at']),
  }
}
