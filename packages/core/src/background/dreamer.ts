/**
 * Host-agnostic process-wide Dreamer scheduler with conflict-domain leases,
 * cheap backlog gates, hot retries (up to 3x on failure), and heartbeat renewal.
 *
 * Route-B simplification: schedules ONLY `curate` (which bundles pure-SQL `housekeep`
 * as Phase A and incremental category-rotating curation as Phase B). Legacy task names
 * passed manually return a graceful `skipped` run until Wave 2 narrows `DreamTaskName`.
 */

import { getDreamTaskIntervalMinutes } from '../config.js'
import type { MemoryEngine } from '../engine/memory-engine.js'
import type { AuxiliaryLlmAdapter } from '../llm/adapter.js'
import {
  GLOBAL_PROJECT_ID,
  type DreamRunRecord,
  type DreamTaskName,
} from '../shared/types.js'
import { DEFAULT_LEASE_HEARTBEAT_MS, DEFAULT_LEASE_TTL_MS } from '../storage/leases.js'
import { executeDreamTask } from './dreamer-tasks.js'

const MAX_TASK_RETRIES = 3
const ACTIVE_SCHEDULED_TASKS: readonly DreamTaskName[] = ['curate']

export interface DreamerLogger {
  warn?(message: string, ...args: unknown[]): void
}

export function leaseKeyForDreamTask(projectId: string, taskName: DreamTaskName): string {
  if (taskName === 'review-user-memories') return 'dream:user-memories'
  return `dream:memory:${projectId}`
}

export class DreamerScheduler {
  private ticking = false
  private stopTimer: (() => void) | null = null

  constructor(
    private readonly engine: MemoryEngine,
    private readonly explicitLlmAdapter?: AuxiliaryLlmAdapter,
    private readonly logger?: DreamerLogger,
  ) {}

  private getLlmAdapter(): AuxiliaryLlmAdapter {
    return this.explicitLlmAdapter ?? this.engine.getLlmAdapter()
  }

  /** Start the periodic Dreamer timer (reschedules automatically on config changes). */
  start(): () => void {
    this.stop()
    let timer: ReturnType<typeof setInterval> | null = null
    let activeIntervalMs = -1

    const arm = () => {
      const cfg = this.engine.getConfig()
      const intervalMs = Math.max(60_000, cfg.dreamer.tickIntervalMinutes * 60_000)
      if (timer && intervalMs === activeIntervalMs) return
      if (timer) clearInterval(timer)
      activeIntervalMs = intervalMs
      timer = setInterval(() => {
        void this.tick().catch(err => {
          this.logger?.warn?.('[magic-memory] dreamer tick failed:', err)
        })
      }, intervalMs)
      timer.unref?.()
    }

    arm()
    const unsub = this.engine.onConfigChange(arm)
    const cleanup = () => {
      unsub()
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      if (this.stopTimer === cleanup) this.stopTimer = null
    }
    this.stopTimer = cleanup
    return cleanup
  }

  stop(): void {
    this.stopTimer?.()
  }

  /** Run due `curate` (+ built-in SQL `housekeep`) across recently active projects. */
  async tick(signal?: AbortSignal): Promise<DreamRunRecord[]> {
    const cfg = this.engine.getConfig()
    if (!cfg.enabled || !cfg.dreamer.enabled || this.ticking || this.engine.storage.isClosed()) {
      return []
    }
    this.ticking = true
    const runs: DreamRunRecord[] = []
    try {
      for (const proj of this.engine.listProjects().slice(0, 10)) {
        if (signal?.aborted || this.engine.getLifecycleSignal().aborted) break
        for (const taskName of ACTIVE_SCHEDULED_TASKS) {
          if (signal?.aborted || this.engine.getLifecycleSignal().aborted) break
          if (!this.isTaskDue(proj.projectId, taskName)) continue
          const rec = await this.runSingleTask(proj.projectId, taskName, 'scheduled', signal)
          if (rec) runs.push(rec)
        }
      }
      return runs
    } finally {
      this.ticking = false
    }
  }

  /** Manual execution (`/ctx-dream [task]`, MCP tool, or Dashboard button). */
  async runManual(
    projectId: string,
    taskName?: DreamTaskName,
    signal?: AbortSignal,
  ): Promise<DreamRunRecord[]> {
    const isGlobalOnly = projectId === GLOBAL_PROJECT_ID
    const tasks: readonly DreamTaskName[] = isGlobalOnly
      ? (!taskName || taskName === 'review-user-memories' ? ['review-user-memories'] : [])
      : (taskName ? [taskName] : ACTIVE_SCHEDULED_TASKS)
    const results: DreamRunRecord[] = []
    for (const t of tasks) {
      if (signal?.aborted) break
      const targetProject = t === 'review-user-memories' ? GLOBAL_PROJECT_ID : projectId
      const rec = await this.runSingleTask(targetProject, t, 'manual', signal)
      if (rec) results.push(rec)
    }
    return results
  }

  private isTaskDue(projectId: string, taskName: DreamTaskName): boolean {
    const cfg = this.engine.getConfig()
    const intervalMinutes = getDreamTaskIntervalMinutes(cfg, taskName)
    if (intervalMinutes <= 0) return false
    if (this.engine.computeTaskBacklog(projectId, taskName, cfg) <= 0) return false

    const row = this.engine.storage.db
      .prepare('SELECT next_due_at, consecutive_failures FROM dream_task_schedule WHERE project_id = ? AND task_name = ?')
      .get(projectId, taskName) as { next_due_at: number | null; consecutive_failures: number } | undefined
    if (!row) return true
    if (row.consecutive_failures > 0 && row.consecutive_failures < MAX_TASK_RETRIES) return true
    return row.next_due_at === null || row.next_due_at <= Date.now()
  }

  private async runSingleTask(
    projectId: string,
    taskName: DreamTaskName,
    trigger: 'scheduled' | 'manual',
    signal?: AbortSignal,
  ): Promise<DreamRunRecord | null> {
    const cfg = this.engine.getConfig()
    const leaseKey = leaseKeyForDreamTask(projectId, taskName)
    let lease = this.engine.leases.acquire(leaseKey, DEFAULT_LEASE_TTL_MS)
    if (!lease && trigger === 'manual') {
      const deadline = Date.now() + 10_000
      while (!lease && Date.now() < deadline && !signal?.aborted) {
        await new Promise(resolve => setTimeout(resolve, 250))
        lease = this.engine.leases.acquire(leaseKey, DEFAULT_LEASE_TTL_MS)
      }
    }
    if (!lease) return null

    const startedAt = Date.now()
    const heartbeat = setInterval(() => lease.renew(DEFAULT_LEASE_TTL_MS), DEFAULT_LEASE_HEARTBEAT_MS)
    heartbeat.unref?.()

    try {
      const combinedSignal = signal
        ? AbortSignal.any([signal, this.engine.getLifecycleSignal()])
        : this.engine.getLifecycleSignal()

      const outcome = await executeDreamTask({
        engine: this.engine,
        llmAdapter: this.getLlmAdapter(),
        config: cfg,
        projectId,
        taskName,
        lease,
        signal: combinedSignal,
      })

      const finishedAt = Date.now()
      const intervalMs = Math.max(60_000, getDreamTaskIntervalMinutes(cfg, taskName) * 60_000)
      return this.recordRunAndSchedule({
        projectId,
        taskName,
        trigger,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        intervalMs,
        outcome,
      })
    } finally {
      clearInterval(heartbeat)
      lease.release()
    }
  }

  private recordRunAndSchedule(input: {
    readonly projectId: string
    readonly taskName: DreamTaskName
    readonly trigger: 'scheduled' | 'manual'
    readonly startedAt: number
    readonly finishedAt: number
    readonly durationMs: number
    readonly intervalMs: number
    readonly outcome: Awaited<ReturnType<typeof executeDreamTask>>
  }): DreamRunRecord {
    const { projectId, taskName, trigger, startedAt, finishedAt, durationMs, intervalMs, outcome } = input
    return this.engine.storage.transaction(() => {
      const res = this.engine.storage.db
        .prepare(
          `INSERT INTO dream_runs
             (project_id, task_name, status, trigger, summary, items_processed, mutations_applied,
              model_used, failure_class, error_message, duration_ms, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          taskName,
          outcome.status,
          trigger,
          outcome.summary,
          outcome.itemsProcessed,
          outcome.mutationsApplied,
          outcome.modelUsed,
          outcome.failureClass,
          outcome.errorMessage,
          durationMs,
          startedAt,
          finishedAt,
        )

      const existing = this.engine.storage.db
        .prepare('SELECT last_run_at, consecutive_failures FROM dream_task_schedule WHERE project_id = ? AND task_name = ?')
        .get(projectId, taskName) as { last_run_at: number | null; consecutive_failures: number } | undefined

      const nextFailures = outcome.status === 'failed' ? (existing?.consecutive_failures ?? 0) + 1 : 0
      const nextLastRunAt = outcome.status === 'failed' ? (existing?.last_run_at ?? null) : startedAt
      const nextDueAt = outcome.status === 'failed' && nextFailures < MAX_TASK_RETRIES
        ? finishedAt + 60_000
        : startedAt + intervalMs

      this.engine.storage.db
        .prepare(
          `INSERT INTO dream_task_schedule
             (project_id, task_name, last_run_at, next_due_at, consecutive_failures, last_status, last_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, task_name) DO UPDATE SET
             last_run_at = excluded.last_run_at,
             next_due_at = excluded.next_due_at,
             consecutive_failures = excluded.consecutive_failures,
             last_status = excluded.last_status,
             last_error = excluded.last_error,
             updated_at = excluded.updated_at`,
        )
        .run(projectId, taskName, nextLastRunAt, nextDueAt, nextFailures, outcome.status, outcome.errorMessage, finishedAt)

      return {
        id: Number(res.lastInsertRowid),
        projectId,
        taskName,
        status: outcome.status,
        trigger,
        summary: outcome.summary,
        itemsProcessed: outcome.itemsProcessed,
        mutationsApplied: outcome.mutationsApplied,
        modelUsed: outcome.modelUsed,
        failureClass: outcome.failureClass,
        errorMessage: outcome.errorMessage,
        durationMs,
        startedAt,
        finishedAt,
      }
    })
  }
}
