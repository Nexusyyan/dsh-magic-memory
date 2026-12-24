/**
 * Overview, export, doctor diagnostics, FTS5 rebuild, 30-day highlight pruning,
 * WAL snapshot orchestration, and Route-B Dreamer schedule/run helpers (`@magic-memory/core`).
 */

import { countDirtyCurateMemories, countDueAuditMemories } from '../background/dreamer-tasks.js'
import { INTERNAL_CONFIG, getDreamTaskIntervalMinutes } from '../config.js'
import type { EmbeddingService } from '../search/embedding.js'
import { tokenizeForSearch } from '../search/tokenizer.js'
import {
  DREAM_TASK_NAMES,
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DoctorCheckItem,
  type DoctorCheckResult,
  type DreamRunRecord,
  type DreamTaskName,
  type DreamTaskScheduleState,
  type MagicMemoryOverview,
  type MemoryCategory,
  type SnapshotInfo,
  type SnapshotRestoreResult,
} from '../shared/types.js'
import type { MemoryDatabase } from '../storage/database.js'
import { isPidDefinitelyDead, type LeaseManager } from '../storage/leases.js'
import type { SnapshotManager } from '../storage/snapshots.js'
import type { TurnQueueManager } from '../storage/turn-queue.js'
import {
  EPISODE_COOLING_AGE_DAYS,
  EPISODE_HISTORIC_AGE_DAYS,
  type MemoryStore,
} from './memory-store.js'
import type { SettingsService } from './settings-service.js'

export interface MaintenanceServiceDeps {
  readonly storage: MemoryDatabase
  readonly leases: LeaseManager
  readonly embeddings: EmbeddingService
  readonly turnQueue: TurnQueueManager
  readonly snapshots: SnapshotManager
  readonly store: MemoryStore
  readonly settings: SettingsService
}

export interface RunDoctorOptions {
  /** When `true` on a writable DB, rebuilds mismatched `memory_fts` and cleans stale leases. Defaults to `false` (strictly read-only check). */
  readonly repair?: boolean
}

export class MaintenanceService {
  constructor(private readonly deps: MaintenanceServiceDeps) {}

  private get storage(): MemoryDatabase {
    return this.deps.storage
  }

  getOverview(projectId: string, sessionId?: string): MagicMemoryOverview {
    const cfg = this.deps.settings.getConfig()
    const countsByCategory: Record<MemoryCategory, number> = {
      PROJECT_RULES: 0,
      ARCHITECTURE: 0,
      CONSTRAINTS: 0,
      CONFIG_VALUES: 0,
      NAMING: 0,
      USER_PROFILE: 0,
    }

    let activeMemoryCount = 0
    if (projectId !== GLOBAL_PROJECT_ID) {
      const activeRows = this.storage.db
        .prepare("SELECT category, COUNT(*) AS cnt FROM memories WHERE project_id = ? AND status = 'active' GROUP BY category")
        .all(projectId) as { category: string; cnt: number }[]
      for (const r of activeRows) {
        if (r.category in countsByCategory) {
          countsByCategory[r.category as MemoryCategory] = Number(r.cnt)
          activeMemoryCount += Number(r.cnt)
        }
      }
    }

    const globalProfileCount = this.countQuery(
      "SELECT COUNT(*) AS cnt FROM memories WHERE project_id = ? AND status = 'active'",
      GLOBAL_PROJECT_ID,
    )
    countsByCategory.USER_PROFILE = globalProfileCount

    return {
      project: this.deps.store.getProject(projectId),
      countsByCategory,
      activeMemoryCount,
      archivedMemoryCount: this.countQuery(
        "SELECT COUNT(*) AS cnt FROM memories WHERE project_id = ? AND status != 'active'",
        projectId,
      ),
      globalProfileCount,
      episodeCount: this.countQuery('SELECT COUNT(*) AS cnt FROM session_episodes WHERE project_id = ?', projectId),
      embeddingProvider: cfg.embedding.provider,
      embeddedMemoryCount: this.deps.embeddings.countEmbeddedMemories(projectId),
      dbPath: this.storage.path,
      dbSizeBytes: this.storage.getFileSizeBytes(),
      schemaVersion: this.storage.schemaVersion,
      session: sessionId ? this.deps.store.getSessionState(sessionId) : null,
      dreamerEnabled: cfg.dreamer.enabled,
      dreamerTasks: this.getDreamTaskStatuses(projectId),
      recentDreamRuns: this.listRecentDreamRuns(projectId, 15),
      queueStats: this.deps.turnQueue.getQueueStats(),
    }
  }

  exportSnapshot(projectId: string, format: 'json' | 'markdown' = 'markdown'): string {
    const project = this.deps.store.getProject(projectId)
    const memories = this.deps.store.listMemories({ projectId, scope: 'all', status: 'active', limit: 500 })
    const episodes = this.deps.store.listEpisodes(projectId, 50)

    if (format === 'json') {
      return JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          schemaVersion: this.storage.schemaVersion,
          project,
          memories,
          episodes,
        },
        null,
        2,
      )
    }

    const lines: string[] = [
      `# Magic Memory Export \u2014 ${project?.displayName ?? projectId}`,
      '',
      `- Project ID: \`${projectId}\``,
      `- Exported At: ${new Date().toISOString()}`,
      `- Active Memories: ${memories.length} | Episodes: ${episodes.length}`,
      '',
    ]

    for (const cat of MEMORY_CATEGORIES) {
      const group = memories.filter(m => m.category === cat)
      if (group.length === 0) continue
      lines.push(`## ${cat}`, '')
      for (const m of group) {
        const pin = m.pinned ? ' [PINNED]' : ''
        lines.push(`- **#${m.id}** (imp=${m.importance}, ${m.verificationState}, ${m.sourceHarness}${pin}): ${m.content}`)
      }
      lines.push('')
    }

    if (episodes.length > 0) {
      lines.push('## Recent Session Episodes', '')
      for (const ep of episodes) {
        lines.push(`- **${ep.title}** (session \`${ep.sessionId.slice(0, 8)}\`, ${ep.status}, imp=${ep.importance}): ${ep.summary}`)
      }
      lines.push('')
    }

    return lines.join('\n')
  }

  runDoctor(options: RunDoctorOptions = {}): DoctorCheckResult {
    const repair = options.repair === true && !this.storage.readOnly
    const warnings: string[] = []
    const checks: DoctorCheckItem[] = []
    let active = 0
    let cleaned = 0
    let staleCount = 0

    const schemaVersion = this.storage.getCurrentSchemaVersion()
    const journalMode = this.storage.getJournalMode()
    const dbSizeBytes = this.storage.getFileSizeBytes()
    checks.push({
      id: 'storage.sqlite',
      ok: !this.storage.isClosed() && schemaVersion > 0,
      detail: `SQLite schema v${schemaVersion}, journal=${journalMode}, size=${dbSizeBytes} bytes`,
      hint: 'Ensure the database file is readable and not locked by an incompatible SQLite build.',
    })

    if (repair) {
      const leaseRes = this.deps.leases.cleanupStaleLeases()
      active = leaseRes.active
      cleaned = leaseRes.cleaned
    } else {
      const now = Date.now()
      const leaseRows = this.storage.db
        .prepare('SELECT lease_key, owner_pid, expires_at FROM leases')
        .all() as { lease_key: string; owner_pid: number; expires_at: number }[]
      for (const row of leaseRows) {
        if (row.expires_at <= now || isPidDefinitelyDead(row.owner_pid)) {
          staleCount += 1
        } else {
          active += 1
        }
      }
      if (staleCount > 0) {
        warnings.push(`Found ${staleCount} stale lease(s) (read-only check; run doctor with repair=true to clean up).`)
      }
    }
    checks.push({
      id: 'storage.leases',
      ok: staleCount === 0,
      detail: staleCount > 0
        ? `${staleCount} stale lease(s) detected (${active} active)`
        : `${active} active lease(s), 0 stale${cleaned > 0 ? ` (${cleaned} cleaned)` : ''}`,
      hint: staleCount > 0 ? 'Run `magic-memory doctor --repair` to release expired leases.' : '',
    })

    const activeMemCount = this.countQuery("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active'")
    const ftsCount = this.countQuery('SELECT COUNT(*) AS cnt FROM memory_fts')

    let ftsConsistent = activeMemCount === ftsCount
    if (!ftsConsistent) {
      if (repair) {
        this.rebuildMemoryFts()
        warnings.push(`Rebuilt memory_fts index (was ${ftsCount} rows, expected ${activeMemCount}).`)
        ftsConsistent = true
      } else {
        warnings.push(
          `memory_fts index mismatch (found ${ftsCount} rows, expected ${activeMemCount}); run doctor with repair=true to rebuild.`,
        )
      }
    }
    checks.push({
      id: 'storage.fts5',
      ok: ftsConsistent,
      detail: ftsConsistent
        ? `memory_fts synced (${activeMemCount} active memories indexed)`
        : `memory_fts mismatch (indexed ${ftsCount}, expected ${activeMemCount})`,
      hint: ftsConsistent ? '' : 'Run `magic-memory doctor --repair` to rebuild the FTS5 index.',
    })

    const cfg = this.deps.settings.getConfig()
    const embeddingOk = cfg.embedding.provider === 'off' || this.deps.embeddings.isConfigured(cfg.embedding)
    if (!embeddingOk) {
      warnings.push(`Embedding provider is set to ${cfg.embedding.provider} but endpoint or model is empty.`)
    }
    checks.push({
      id: 'config.embedding',
      ok: embeddingOk,
      detail: cfg.embedding.provider === 'off'
        ? 'Offline FTS5 + N-gram mode (remote embedding disabled)'
        : embeddingOk
          ? `Provider "${cfg.embedding.provider}" configured (model=${cfg.embedding.model})`
          : `Provider "${cfg.embedding.provider}" missing endpoint or model`,
      hint: embeddingOk ? '' : 'Configure embedding endpoint and model in settings or switch provider to "off".',
    })

    const healthy = warnings.length === 0
    return {
      ok: healthy,
      healthy,
      version: '0.2.0',
      checks,
      schemaVersion,
      journalMode,
      dbPath: this.storage.path,
      dbSizeBytes,
      activeLeases: active,
      staleLeasesCleaned: cleaned,
      ftsConsistent,
      warnings,
    }
  }

  rebuildMemoryFts(): void {
    this.storage.transaction(() => {
      this.storage.db.prepare('DELETE FROM memory_fts').run()
      const rows = this.storage.db
        .prepare("SELECT id, project_id, category, content FROM memories WHERE status = 'active'")
        .all() as { id: number; project_id: string; category: string; content: string }[]
      const ins = this.storage.db.prepare(
        'INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (?, ?, ?, ?)',
      )
      const upd = this.storage.db.prepare('UPDATE memories SET search_tokens = ? WHERE id = ?')
      for (const row of rows) {
        const tokens = tokenizeForSearch(row.content)
        upd.run(tokens, row.id)
        ins.run(row.id, tokens, row.category, row.project_id)
      }
    })
  }

  /** Prune `session_highlights` (and matching `session_highlights_fts` rows) older than `days` (default 30). */
  pruneOldHighlights(days: number = INTERNAL_CONFIG.highlightRetentionDays, projectId?: string, now: number = Date.now()): number {
    const cutoff = now - Math.max(0, days) * 86_400_000
    const where = projectId ? 'project_id = ? AND created_at < ?' : 'created_at < ?'
    const params: (string | number)[] = projectId ? [projectId, cutoff] : [cutoff]

    return this.storage.transaction(() => {
      const oldRows = this.storage.db
        .prepare(`SELECT id FROM session_highlights WHERE ${where}`)
        .all(...params) as { id: number }[]
      if (oldRows.length === 0) return 0
      const delFts = this.storage.db.prepare('DELETE FROM session_highlights_fts WHERE rowid = ?')
      for (const row of oldRows) delFts.run(row.id)
      return Number(this.storage.db.prepare(`DELETE FROM session_highlights WHERE ${where}`).run(...params).changes)
    })
  }

  // --- Dreamer Schedule & Run Helpers (3-Task: housekeep + curate + audit) --

  getDreamTaskStatuses(projectId: string): DreamTaskScheduleState[] {
    const cfg = this.deps.settings.getConfig()
    const schedRows = this.storage.db
      .prepare('SELECT * FROM dream_task_schedule WHERE project_id = ?')
      .all(projectId) as Record<string, unknown>[]
    const byTask = new Map(schedRows.map(r => [String(r['task_name']), r]))

    return DREAM_TASK_NAMES.map(taskName => {
      const row = byTask.get(taskName)
      const intervalMinutes = getDreamTaskIntervalMinutes(taskName)
      const taskEnabled = taskName === 'audit'
        ? cfg.dreamer.enabled && cfg.dreamer.auditEnabled && intervalMinutes > 0
        : cfg.dreamer.enabled && intervalMinutes > 0
      return {
        projectId,
        taskName,
        enabled: taskEnabled,
        intervalMinutes,
        backlogCount: this.computeTaskBacklog(projectId, taskName),
        lastRunAt: row?.['last_run_at'] !== undefined && row['last_run_at'] !== null ? Number(row['last_run_at']) : null,
        nextDueAt: row?.['next_due_at'] !== undefined && row['next_due_at'] !== null ? Number(row['next_due_at']) : null,
        consecutiveFailures: Number(row?.['consecutive_failures'] ?? 0),
        lastStatus: (row?.['last_status'] as DreamTaskScheduleState['lastStatus']) ?? 'never',
        lastError: (row?.['last_error'] as string | null) ?? null,
      }
    })
  }

  computeTaskBacklog(projectId: string, taskName: DreamTaskName, now: number = Date.now()): number {
    if (taskName === 'housekeep') {
      const coolingCutoff = now - EPISODE_COOLING_AGE_DAYS * 86_400_000
      const historicCutoff = now - EPISODE_HISTORIC_AGE_DAYS * 86_400_000
      const highlightCutoff = now - INTERNAL_CONFIG.highlightRetentionDays * 86_400_000
      const turnCutoff = now - INTERNAL_CONFIG.turnQueueRetentionDays * 86_400_000

      const ageableEpisodes = this.countQuery(
        `SELECT COUNT(*) AS cnt FROM session_episodes
         WHERE project_id = ? AND ((status = 'active' AND created_at <= ?) OR (status = 'cooling' AND created_at <= ?))`,
        projectId,
        coolingCutoff,
        historicCutoff,
      )
      const oldHighlights = this.countQuery(
        'SELECT COUNT(*) AS cnt FROM session_highlights WHERE project_id = ? AND created_at < ?',
        projectId,
        highlightCutoff,
      )
      const oldTurns = this.countQuery(
        `SELECT COUNT(*) AS cnt FROM turn_queue
         WHERE status = 'processed' AND processed_at IS NOT NULL AND processed_at < ?`,
        turnCutoff,
      )
      return ageableEpisodes + oldHighlights + oldTurns
    }

    if (taskName === 'audit') {
      return countDueAuditMemories(this.storage.db, projectId, now)
    }

    return countDirtyCurateMemories(this.storage.db, projectId)
  }

  listRecentDreamRuns(projectId: string, limit = 20): DreamRunRecord[] {
    const rows = this.storage.db
      .prepare(
        `SELECT * FROM dream_runs
         WHERE project_id IN (?, ?) AND task_name IN ('housekeep', 'curate', 'audit')
         ORDER BY started_at DESC LIMIT ?`,
      )
      .all(projectId, GLOBAL_PROJECT_ID, Math.max(1, Math.min(100, limit))) as Record<string, unknown>[]
    return rows.map(r => ({
      id: Number(r['id']),
      projectId: String(r['project_id']),
      taskName: r['task_name'] as DreamTaskName,
      status: r['status'] as DreamRunRecord['status'],
      trigger: r['trigger'] as DreamRunRecord['trigger'],
      summary: String(r['summary']),
      itemsProcessed: Number(r['items_processed'] ?? 0),
      mutationsApplied: Number(r['mutations_applied'] ?? 0),
      modelUsed: (r['model_used'] as string | null) ?? null,
      failureClass: (r['failure_class'] as DreamRunRecord['failureClass']) ?? null,
      errorMessage: (r['error_message'] as string | null) ?? null,
      durationMs: Number(r['duration_ms'] ?? 0),
      startedAt: Number(r['started_at']),
      finishedAt: Number(r['finished_at']),
    }))
  }

  // --- Snapshot Orchestration -----------------------------------------------

  createSnapshot(tag = 'manual', maxKeep?: number): SnapshotInfo {
    return this.deps.snapshots.createSnapshot(tag, maxKeep)
  }

  listSnapshots(): SnapshotInfo[] {
    return this.deps.snapshots.listSnapshots()
  }

  restoreSnapshot(filename: string): SnapshotRestoreResult {
    return this.deps.snapshots.restoreSnapshot(filename)
  }

  private countQuery(sql: string, ...params: (string | number)[]): number {
    const row = this.storage.db.prepare(sql).get(...params) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }
}
