import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DecisionTelemetrySummary,
  DoctorCheckResult,
  DreamTaskName,
  MagicMemoryOverview,
  MemoryRevisionRecord,
  ProjectRecord,
  SnapshotInfo,
  TurnQueueItem,
  TurnQueueStats,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import { MemoryHistoryModal } from './MemoryHistoryModal.js'
import { OpsAuditFeedSection, type AuditFeedScope } from './OpsAuditFeedSection.js'
import { OpsDecisionSection } from './OpsDecisionSection.js'
import { OpsDreamerSection } from './OpsDreamerSection.js'
import { OpsQueueSection } from './OpsQueueSection.js'
import { OpsStorageToolsSection } from './OpsStorageToolsSection.js'
import { getDreamTaskLabel, useAsyncAction } from './ui-helpers.js'

export interface OpsTabProps {
  api: MagicMemoryApi
  projectId: string
  overview: MagicMemoryOverview
  projects?: readonly ProjectRecord[]
  t: TranslateFn
  refreshToken?: number
  onMutated?: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

const EMPTY_QUEUE: TurnQueueStats = {
  pending: 0, claimed: 0, processed: 0, failed: 0, total: 0,
  oldestPendingAt: null, newestPendingAt: null, shouldProcess: false, shouldProcessReason: '',
}

const DOWNLOAD_REVOKE_DELAY_MS = 1000

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true } catch { /* fallback below */ }
  }
  if (typeof document === 'undefined' || !document.body) return false
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;opacity:0'
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try { ok = typeof document.execCommand === 'function' && document.execCommand('copy') } catch { ok = false } finally { document.body.removeChild(ta) }
  return ok
}

const isSandboxedDownloadBlocked = (): boolean =>
  typeof window === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || window.origin === 'null'

const errorToMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function OpsTab({
  api,
  projectId,
  overview,
  projects = [],
  t,
  refreshToken = 0,
  onMutated,
  onError,
  onNotice,
}: OpsTabProps): React.ReactElement {
  const [runningTask, setRunningTask] = useState<string | null>(null)
  const [queueStats, setQueueStats] = useState<TurnQueueStats | null>(overview.queueStats ?? null)
  const [recentTurns, setRecentTurns] = useState<TurnQueueItem[]>([])
  const [queueError, setQueueError] = useState<string | null>(null)
  const [decisionStats, setDecisionStats] = useState<DecisionTelemetrySummary | null>(null)
  const [decisionError, setDecisionError] = useState<string | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotInfo[]>([])
  const [snapshotsError, setSnapshotsError] = useState<string | null>(null)
  const [auditScope, setAuditScope] = useState<AuditFeedScope>('project')
  const [recentRevisions, setRecentRevisions] = useState<MemoryRevisionRecord[]>([])
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditError, setAuditError] = useState<string | null>(null)
  const [historyTarget, setHistoryTarget] = useState<{ id: number; projectId: string } | null>(null)
  const [confirmRestoreFilename, setConfirmRestoreFilename] = useState<string | null>(null)
  const [doctor, setDoctor] = useState<DoctorCheckResult | null>(null)
  const [exportPreview, setExportPreview] = useState<{ format: 'markdown' | 'json'; content: string } | null>(null)
  const [copied, setCopied] = useState(false)

  const fallbackQueueRef = useRef<TurnQueueStats | undefined>(overview.queueStats)
  fallbackQueueRef.current = overview.queueStats

  const projectNamesById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of projects) map.set(p.projectId, p.displayName)
    if (overview.project) map.set(overview.project.projectId, overview.project.displayName)
    return map
  }, [projects, overview.project])

  const loadQueue = useCallback((signal?: AbortSignal) => {
    return api.getQueueStatus({ limit: 12 }, signal)
      .then(res => {
        if (signal?.aborted) return
        setQueueStats(res.stats)
        setRecentTurns([...res.recent])
        setQueueError(null)
      })
      .catch(err => {
        if (signal?.aborted) return
        if (fallbackQueueRef.current) setQueueStats(fallbackQueueRef.current)
        setQueueError(errorToMessage(err))
      })
  }, [api])

  const loadSnapshots = useCallback((signal?: AbortSignal) => {
    return api.listSnapshots(signal)
      .then(res => {
        if (signal?.aborted) return
        setSnapshots([...res.snapshots])
        setSnapshotsError(null)
      })
      .catch(err => {
        if (signal?.aborted) return
        setSnapshotsError(errorToMessage(err))
      })
  }, [api])

  const loadDecision = useCallback((signal?: AbortSignal) => {
    return api.getDecisionStats({ windowHours: 24 }, signal)
      .then(res => {
        if (signal?.aborted) return
        setDecisionStats(res)
        setDecisionError(null)
      })
      .catch(err => {
        if (signal?.aborted) return
        setDecisionError(errorToMessage(err))
      })
  }, [api])

  const loadAuditFeed = useCallback((signal?: AbortSignal) => {
    if (!projectId && auditScope === 'project') return Promise.resolve()
    setAuditLoading(true)
    return api.listRecentRevisions(
      { projectId: projectId || undefined, allProjects: auditScope === 'all', limit: 20 },
      signal,
    )
      .then(res => {
        if (signal?.aborted) return
        setRecentRevisions([...res.revisions])
        setAuditError(null)
      })
      .catch(err => {
        if (signal?.aborted) return
        setAuditError(errorToMessage(err))
      })
      .finally(() => {
        if (!signal?.aborted) setAuditLoading(false)
      })
  }, [api, projectId, auditScope])

  useEffect(() => {
    const controller = new AbortController()
    let settled = false
    void Promise.all([
      loadQueue(controller.signal),
      loadSnapshots(controller.signal),
      loadDecision(controller.signal),
    ]).finally(() => { settled = true })
    return () => {
      if (!settled) controller.abort()
    }
  }, [loadQueue, loadSnapshots, loadDecision, refreshToken])

  useEffect(() => {
    const controller = new AbortController()
    let settled = false
    void loadAuditFeed(controller.signal).finally(() => { settled = true })
    return () => {
      if (!settled) controller.abort()
    }
  }, [loadAuditFeed, refreshToken])

  const runDream = async (taskName?: DreamTaskName, allProjects = false) => {
    setRunningTask(allProjects ? 'AUDIT_ALL' : (taskName ?? 'ALL'))
    try {
      const res = await api.runDreamer(allProjects ? { allProjects: true, taskName: taskName ?? 'audit' } : { projectId, taskName })
      const ok = res.runs.filter(r => r.status === 'success').length
      const failed = res.runs.filter(r => r.status === 'failed').length
      onNotice(t('dreamer.finishedNotice', {
        task: allProjects ? t('dreamer.auditAll') : (taskName ? getDreamTaskLabel(t, taskName) : t('dreamer.allTasks')),
        ok,
        skipped: res.runs.length - ok - failed,
        failed,
      }))
      onMutated?.()
    } catch (err) {
      onError(errorToMessage(err))
    } finally {
      setRunningTask(null)
    }
  }

  const processQueue = useAsyncAction(async () => {
    const res = await api.processQueue(true)
    onNotice(t('ops.queueProcessedNotice', { processed: res.turnsProcessed, failed: res.turnsFailed }))
    loadQueue()
    onMutated?.()
  }, { onError })

  const requeueFailed = useAsyncAction(async () => {
    const res = await api.requeueFailedTurns()
    onNotice(t('ops.queueRequeuedNotice', { count: res.requeued }))
    loadQueue()
    onMutated?.()
  }, { onError })

  const createSnapshot = useAsyncAction(async () => {
    const res = await api.createSnapshot('manual')
    onNotice(t('ops.snapshotCreated', { filename: res.snapshot.filename }))
    loadSnapshots()
  }, { onError })

  const restoreSnapshot = useAsyncAction(async (filename: string) => {
    const res = await api.restoreSnapshot(filename)
    setConfirmRestoreFilename(null)
    onNotice(t('ops.snapshotRestored', { filename: res.restoredFrom }))
    loadSnapshots()
    onMutated?.()
  }, { onError })

  const doctorAction = useAsyncAction(async () => setDoctor(await api.runDoctor()), { onError })

  const handleExport = async (format: 'markdown' | 'json') => {
    try { setExportPreview(await api.exportSnapshot({ projectId, format })); setCopied(false) }
    catch (err) { onError(errorToMessage(err)) }
  }

  const handleCopy = async () => {
    if (!exportPreview) return
    if (await copyTextWithFallback(exportPreview.content)) setCopied(true)
    else onError(t('ops.clipboardError'))
  }

  const handleDownload = () => {
    if (!exportPreview) return
    if (isSandboxedDownloadBlocked()) { onNotice(t('ops.downloadFallback')); return }
    try {
      const ext = exportPreview.format === 'json' ? 'json' : 'md'
      const mime = exportPreview.format === 'json' ? 'application/json' : 'text/markdown'
      const url = URL.createObjectURL(new Blob([exportPreview.content], { type: mime }))
      const a = document.createElement('a')
      a.href = url
      a.download = `magic-memory-${overview.project?.displayName ?? 'export'}.${ext}`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_REVOKE_DELAY_MS)
    } catch {
      onNotice(t('ops.downloadFallback'))
    }
  }

  const effectiveQueue = queueStats ?? overview.queueStats ?? EMPTY_QUEUE
  const sess = overview.session
  const deferRatio = sess && sess.totalSteps > 0 ? Math.round((sess.deferSteps / sess.totalSteps) * 100) : null
  const deferLabel = deferRatio !== null ? `${deferRatio}%` : t('common.emptyDash')

  return (
    <div className="dmm-stack">
      {sess && (
        <div className="dmm-card dmm-card-muted" data-testid="ops-kv-cache-card">
          <div className="dmm-row-between">
            <span className="dmm-meta">
              {t('ops.cacheSummary', {
                ratio: deferLabel,
                defer: sess.deferSteps,
                total: sess.totalSteps,
                reanchors: sess.reanchorCount,
                hits: sess.autoSearchHits,
                injected: sess.injectedMemoryIds.length,
              })}
            </span>
            <span className={deferRatio !== null ? 'dmm-badge dmm-badge-ok' : 'dmm-badge'} data-testid="ops-defer-ratio-badge">
              {deferLabel}
            </span>
          </div>
        </div>
      )}

      <OpsDreamerSection
        overview={overview}
        projectNamesById={projectNamesById}
        runningTask={runningTask}
        t={t}
        onRunDream={(taskName, allProjects) => void runDream(taskName, allProjects)}
      />

      <OpsQueueSection
        stats={effectiveQueue}
        recent={recentTurns}
        error={queueError}
        processing={processQueue.busy}
        requeueing={requeueFailed.busy}
        t={t}
        onProcessQueue={() => void processQueue.run()}
        onRequeueFailed={() => void requeueFailed.run()}
        onRetry={() => loadQueue()}
      />

      <OpsDecisionSection
        stats={decisionStats}
        error={decisionError}
        t={t}
        onRetry={() => loadDecision()}
      />

      <OpsAuditFeedSection
        revisions={recentRevisions}
        loading={auditLoading}
        error={auditError}
        scope={auditScope}
        projectNamesById={projectNamesById}
        t={t}
        onScopeChange={setAuditScope}
        onSelectRevision={rev => setHistoryTarget({ id: rev.memoryId, projectId: rev.projectId || projectId })}
        onRetry={() => loadAuditFeed()}
      />

      <OpsStorageToolsSection
        projectId={projectId}
        overview={overview}
        snapshots={snapshots}
        snapshotsError={snapshotsError}
        confirmRestoreFilename={confirmRestoreFilename}
        creatingSnapshot={createSnapshot.busy}
        restoringSnapshot={restoreSnapshot.busy}
        doctorBusy={doctorAction.busy}
        doctor={doctor}
        exportPreview={exportPreview}
        copied={copied}
        t={t}
        onCreateSnapshot={() => void createSnapshot.run()}
        onToggleConfirmRestore={setConfirmRestoreFilename}
        onConfirmRestore={filename => void restoreSnapshot.run(filename)}
        onRetrySnapshots={() => loadSnapshots()}
        onRunDoctor={() => void doctorAction.run()}
        onExport={fmt => void handleExport(fmt)}
        onCopyExport={() => void handleCopy()}
        onDownloadExport={handleDownload}
        onCloseExport={() => setExportPreview(null)}
      />

      {historyTarget !== null && (
        <MemoryHistoryModal
          api={api}
          memoryId={historyTarget.id}
          projectId={historyTarget.projectId}
          t={t}
          onClose={() => setHistoryTarget(null)}
          onMutated={() => {
            loadAuditFeed()
            onMutated?.()
          }}
          onError={onError}
          onNotice={onNotice}
        />
      )}
    </div>
  )
}
