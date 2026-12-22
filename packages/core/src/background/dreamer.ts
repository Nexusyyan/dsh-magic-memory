/**
 * Host-agnostic process-wide Dreamer scheduler with conflict-domain leases,
 * cheap backlog gates, hot retries (up to 3x on failure), and heartbeat renewal.
 *
 * 3-task Dreamer:
 * - `housekeep`: pure-SQL maintenance (0 LLM calls, every 6h).
 * - `curate`: Phase A SQL housekeep + per-category watermark + chunked LLM curation across all projects & global profile (every 12h).
 * - `audit`: periodic & on-demand full per-memory deep audit using a dedicated smarter/higher-effort model route (every 24h on due items).
 */

import { getDreamTaskIntervalMinutes, INTERNAL_CONFIG } from '../config.js'
import type { MemoryEngine } from '../engine/memory-engine.js'
import type { AuxiliaryLlmAdapter } from '../llm/adapter.js'
import {
  ALL_PROJECTS_SCOPE,
  DREAM_TASK_NAMES,
  type DreamRunRecord,
  type DreamTaskName,
} from '../shared/types.js'
import { DEFAULT_LEASE_HEARTBEAT_MS, DEFAULT_LEASE_TTL_MS, startLeaseHeartbeat } from '../storage/leases.js'
import { executeDreamTask } from './dreamer-tasks.js'

const MAX_TASK_RETRIES = 3
export const PRE_DREAMER_SNAPSHOT_TAG = 'pre-dreamer'
export const PRE_DREAMER_SNAPSHOT_WINDOW_MS = 6 * 3_600_000
export const PRE_DREAMER_SNAPSHOT_MAX_KEEP = 20

export interface DreamerLogger {
  warn?(message: string, ...args: unknown[]): void
}

export function leaseKeyForDreamTask(projectId: string, _taskName: DreamTaskName): string {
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

  /** Start the periodic Dreamer timer (15-minute internal tick cadence). */
  start(): () => void {
    this.stop()
    const intervalMs = Math.max(60_000, INTERNAL_CONFIG.dreamerTickIntervalMinutes * 60_000)
    const timer = setInterval(() => {
      void this.tick().catch(err => {
        this.logger?.warn?.('[magic-memory] dreamer tick failed:', err)
      })
    }, intervalMs)
    timer.unref?.()

    const cleanup = () => {
      clearInterval(timer)
      if (this.stopTimer === cleanup) this.stopTimer = null
    }
    this.stopTimer = cleanup
    return cleanup
  }

  stop(): void {
    this.stopTimer?.()
  }

  /** Run due `housekeep`, `curate`, and `audit` tasks fairly across ALL registered projects + global profile. */
  async tick(signal?: AbortSignal): Promise<DreamRunRecord[]> {
    const cfg = this.engine.getConfig()
    if (!cfg.enabled || !cfg.dreamer.enabled || this.ticking || this.engine.storage.isClosed()) {
      return []
    }
    this.ticking = true
    const runs: DreamRunRecord[] = []
    try {
      const allProjects = this.engine.listProjects({ includeGlobal: true })
      const schedRows = this.engine.storage.db
        .prepare('SELECT project_id, MAX(COALESCE(last_run_at, 0)) AS latest_run FROM dream_task_schedule GROUP BY project_id')
        .all() as { project_id: string; latest_run: number }[]
      const latestRunByProj = new Map(schedRows.map(r => [r.project_id, Number(r.latest_run ?? 0)]))

      // Fair round-robin: never-maintained and least-recently-maintained projects first
      const orderedProjects = [...allProjects].sort(
        (a, b) => (latestRunByProj.get(a.projectId) ?? 0) - (latestRunByProj.get(b.projectId) ?? 0) || b.lastActiveAt - a.lastActiveAt,
      )

      let llmTasksExecuted = 0
      for (const proj of orderedProjects) {
        if (signal?.aborted || this.engine.getLifecycleSignal().aborted) break
        for (const taskName of DREAM_TASK_NAMES) {
          if (signal?.aborted || this.engine.getLifecycleSignal().aborted) break
          if (taskName === 'audit' && !cfg.dreamer.auditEnabled) continue
          if (taskName !== 'housekeep' && llmTasksExecuted >= INTERNAL_CONFIG.dreamerMaxLlmTasksPerTick) continue
          if (!this.isTaskDue(proj.projectId, taskName)) continue
          const rec = await this.runSingleTask(proj.projectId, taskName, 'scheduled', signal)
          if (rec) {
            runs.push(rec)
            if (taskName !== 'housekeep' && rec.modelUsed !== null) {
              llmTasksExecuted += 1
            }
          }
        }
      }
      return runs
    } finally {
      this.ticking = false
    }
  }

  /** Manual execution (`/ctx-dream [task]`, MCP tool, CLI, or Dashboard button). Supports `projectId === '*'` for all projects + global. */
  async runManual(
    projectId: string,
    taskName?: DreamTaskName,
    signal?: AbortSignal,
  ): Promise<DreamRunRecord[]> {
    if (projectId === ALL_PROJECTS_SCOPE) {
      const targetTask: DreamTaskName = taskName ?? 'curate'
      const results: DreamRunRecord[] = []
      for (const proj of this.engine.listProjects({ includeGlobal: true })) {
        if (signal?.aborted || this.engine.getLifecycleSignal().aborted) break
        const rec = await this.runSingleTask(proj.projectId, targetTask, 'manual', signal)
        if (rec) results.push(rec)
      }
      return results
    }

    const tasks: readonly DreamTaskName[] = taskName ? [taskName] : ['curate']
    const results: DreamRunRecord[] = []
    for (const t of tasks) {
      if (signal?.aborted) break
      const rec = await this.runSingleTask(projectId, t, 'manual', signal)
      if (rec) results.push(rec)
    }
    return results
  }

  private isTaskDue(projectId: string, taskName: DreamTaskName): boolean {
    if (taskName === 'audit' && !this.engine.getConfig().dreamer.auditEnabled) return false
    const intervalMinutes = getDreamTaskIntervalMinutes(taskName)
    if (intervalMinutes <= 0) return false
    if (this.engine.computeTaskBacklog(projectId, taskName) <= 0) return false

    const row = this.engine.storage.db
      .prepare('SELECT next_due_at, consecutive_failures FROM dream_task_schedule WHERE project_id = ? AND task_name = ?')
      .get(projectId, taskName) as { next_due_at: number | null; consecutive_failures: number } | undefined
    if (!row) return true
    if (row.consecutive_failures > 0 && row.consecutive_failures < MAX_TASK_RETRIES) return true
    return row.next_due_at === null || row.next_due_at <= Date.now()
  }

  private ensurePreDreamerSnapshot(): void {
    if (this.engine.storage.path === ':memory:' || this.engine.storage.readOnly || !this.engine.snapshots.snapshotsDir) {
      return
    }
    try {
      const now = Date.now()
      const hasRecent = this.engine.snapshots.listSnapshots().some(
        snap =>
          (snap.tag === PRE_DREAMER_SNAPSHOT_TAG || snap.tag.startsWith(`${PRE_DREAMER_SNAPSHOT_TAG}-`))
          && now - snap.createdAt < PRE_DREAMER_SNAPSHOT_WINDOW_MS,
      )
      if (!hasRecent) {
        this.engine.snapshots.createSnapshot(PRE_DREAMER_SNAPSHOT_TAG, PRE_DREAMER_SNAPSHOT_MAX_KEEP)
      }
    } catch (err) {
      this.logger?.warn?.('[magic-memory] pre-dreamer snapshot failed:', err)
    }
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
    const stopHeartbeat = startLeaseHeartbeat(lease, DEFAULT_LEASE_HEARTBEAT_MS, DEFAULT_LEASE_TTL_MS)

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
        trigger,
        lease,
        onBeforeLlmCall: taskName === 'curate' || taskName === 'audit'
          ? () => this.ensurePreDreamerSnapshot()
          : undefined,
        signal: combinedSignal,
      })

      const finishedAt = Date.now()
      const intervalMs = Math.max(60_000, getDreamTaskIntervalMinutes(taskName) * 60_000)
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
      stopHeartbeat()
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
