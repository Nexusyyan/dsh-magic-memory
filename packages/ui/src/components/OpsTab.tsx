import React, { useCallback, useEffect, useState } from 'react'
import {
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DecisionTelemetrySummary,
  type DoctorCheckResult,
  type DreamTaskName,
  type MagicMemoryOverview,
  type SnapshotInfo,
  type TurnQueueStats,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { MagicMemoryLocaleKey, TranslateFn } from '../locales.js'
import { CategoryDot, formatShortTime, getCategoryLabel, useAsyncAction } from './ui-helpers.js'

export interface OpsTabProps {
  api: MagicMemoryApi
  projectId: string
  overview: MagicMemoryOverview
  t: TranslateFn
  refreshToken?: number
  onMutated?: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

const STATUS_BADGE: Readonly<Record<string, string>> = {
  success: 'dmm-badge dmm-badge-ok',
  failed: 'dmm-badge dmm-badge-danger',
  skipped: 'dmm-badge dmm-badge-warn',
}

const EMPTY_QUEUE: TurnQueueStats = {
  pending: 0, claimed: 0, processed: 0, failed: 0, total: 0,
  oldestPendingAt: null, newestPendingAt: null, shouldProcess: false, shouldProcessReason: '',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatLatencyMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return value.toLocaleString()
}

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

export function OpsTab({
  api, projectId, overview, t, refreshToken = 0, onMutated, onError, onNotice,
}: OpsTabProps): React.ReactElement {
  const [runningTask, setRunningTask] = useState<string | null>(null)
  const [queueStats, setQueueStats] = useState<TurnQueueStats | null>(overview.queueStats ?? null)
  const [decisionStats, setDecisionStats] = useState<DecisionTelemetrySummary | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotInfo[]>([])
  const [confirmRestoreFilename, setConfirmRestoreFilename] = useState<string | null>(null)
  const [doctor, setDoctor] = useState<DoctorCheckResult | null>(null)
  const [exportPreview, setExportPreview] = useState<{ format: 'markdown' | 'json'; content: string } | null>(null)
  const [copied, setCopied] = useState(false)

  const loadAux = useCallback((signal?: AbortSignal) => {
    Promise.allSettled([
      api.getQueueStatus({ limit: 10 }, signal),
      api.listSnapshots(signal),
      api.getDecisionStats({ windowHours: 24 }, signal),
    ]).then(([qRes, sRes, dRes]) => {
      if (signal?.aborted) return
      if (qRes.status === 'fulfilled') setQueueStats(qRes.value.stats)
      else if (overview.queueStats) setQueueStats(overview.queueStats)
      if (sRes.status === 'fulfilled') setSnapshots(sRes.value.snapshots)
      if (dRes.status === 'fulfilled') setDecisionStats(dRes.value)
    })
  }, [api, overview.queueStats])

  useEffect(() => {
    const controller = new AbortController()
    loadAux(controller.signal)
    return () => controller.abort()
  }, [loadAux, refreshToken])

  const runDream = async (taskName?: DreamTaskName) => {
    setRunningTask(taskName ?? 'ALL')
    try {
      const res = await api.runDreamer({ projectId, taskName })
      const ok = res.runs.filter(r => r.status === 'success').length
      const failed = res.runs.filter(r => r.status === 'failed').length
      onNotice(t('dreamer.finishedNotice', { task: taskName ?? t('dreamer.allTasks'), ok, skipped: res.runs.length - ok - failed, failed }))
      onMutated?.()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunningTask(null)
    }
  }

  const processQueue = useAsyncAction(async () => {
    const res = await api.processQueue(true)
    onNotice(t('ops.queueProcessedNotice', { processed: res.turnsProcessed, failed: res.turnsFailed }))
    loadAux(); onMutated?.()
  }, { onError })

  const requeueFailed = useAsyncAction(async () => {
    const res = await api.requeueFailedTurns()
    onNotice(t('ops.queueRequeuedNotice', { count: res.requeued }))
    loadAux(); onMutated?.()
  }, { onError })

  const createSnapshot = useAsyncAction(async () => {
    const res = await api.createSnapshot('manual')
    onNotice(t('ops.snapshotCreated', { filename: res.snapshot.filename }))
    loadAux()
  }, { onError })

  const restoreSnapshot = useAsyncAction(async (filename: string) => {
    const res = await api.restoreSnapshot(filename)
    setConfirmRestoreFilename(null)
    onNotice(t('ops.snapshotRestored', { filename: res.restoredFrom }))
    loadAux(); onMutated?.()
  }, { onError })

  const doctorAction = useAsyncAction(async () => setDoctor(await api.runDoctor()), { onError })

  const handleExport = async (format: 'markdown' | 'json') => {
    try { setExportPreview(await api.exportSnapshot({ projectId, format })); setCopied(false) }
    catch (err) { onError(err instanceof Error ? err.message : String(err)) }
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
      URL.revokeObjectURL(url)
    } catch {
      onNotice(t('ops.downloadFallback'))
    }
  }

  const effectiveQueue = queueStats ?? overview.queueStats ?? EMPTY_QUEUE
  const showDecisionTelemetry = Boolean(decisionStats && (decisionStats.mode !== 'off' || decisionStats.totalCalls > 0))
  const sess = overview.session
  const deferRatio = sess && sess.totalSteps > 0 ? Math.round((sess.deferSteps / sess.totalSteps) * 100) : 100
  const memTotal = projectId === GLOBAL_PROJECT_ID ? overview.globalProfileCount : overview.activeMemoryCount

  return (
    <div className="dmm-stack">
      {sess && (
        <div className="dmm-card dmm-card-muted">
          <div className="dmm-row-between">
            <span className="dmm-meta">
              {t('ops.cacheSummary', {
                ratio: deferRatio, defer: sess.deferSteps, total: sess.totalSteps,
                reanchors: sess.reanchorCount, hits: sess.autoSearchHits, injected: sess.injectedMemoryIds.length,
              })}
            </span>
            <span className="dmm-badge dmm-badge-ok">{deferRatio}%</span>
          </div>
        </div>
      )}

      {/* Dreamer Maintenance */}
      <div className="dmm-section-head">
        <div className="dmm-row">
          <h3 className="dmm-section-title">{t('dreamer.title')}</h3>
          <span className={overview.dreamerEnabled ? 'dmm-badge dmm-badge-ok' : 'dmm-badge dmm-badge-warn'}>
            {overview.dreamerEnabled ? t('dreamer.enabled') : t('dreamer.disabled')}
          </span>
        </div>
        <button type="button" className="dmm-btn dmm-btn-sm dmm-btn-primary" disabled={runningTask !== null} onClick={() => void runDream()}>
          {runningTask === 'ALL' ? t('dreamer.running') : t('dreamer.runAll')}
        </button>
      </div>

      <div className="dmm-dreamer-grid">
        {overview.dreamerTasks.map(task => (
          <div key={task.taskName} className="dmm-card">
            <div className="dmm-row-between">
              <div className="dmm-row">
                <span className="dmm-card-title">{t(`dreamer.task.${task.taskName}` as MagicMemoryLocaleKey)}</span>
                <span className="dmm-badge dmm-badge-mono">{task.taskName}</span>
              </div>
              <button type="button" className="dmm-btn dmm-btn-sm" disabled={runningTask !== null} onClick={() => void runDream(task.taskName)}>
                {runningTask === task.taskName ? t('dreamer.running') : t('dreamer.runOne')}
              </button>
            </div>
            <div className="dmm-meta">
              <span>{t('dreamer.backlog', { count: task.backlogCount })}</span>
              <span>{task.intervalMinutes > 0 ? t('dreamer.interval', { minutes: task.intervalMinutes }) : t('dreamer.intervalOff')}</span>
              <span>{t('dreamer.lastRun', { time: task.lastRunAt ? formatShortTime(task.lastRunAt) : t('dreamer.never') })}</span>
              <span className={STATUS_BADGE[task.lastStatus] ?? 'dmm-badge'}>{t(`dreamer.status.${task.lastStatus}` as MagicMemoryLocaleKey)}</span>
              {task.consecutiveFailures > 0 && <span className="dmm-badge dmm-badge-danger">{t('dreamer.failures', { count: task.consecutiveFailures })}</span>}
            </div>
            {task.lastError && <div style={{ fontSize: 12, color: 'var(--dmm-danger)' }}>{task.lastError}</div>}
          </div>
        ))}
      </div>

      {overview.recentDreamRuns.length > 0 && (
        <div className="dmm-stack" style={{ gap: 8 }}>
          <h4 className="dmm-label" style={{ margin: 0 }}>{t('dreamer.recentRuns')}</h4>
          {overview.recentDreamRuns.slice(0, 5).map(run => (
            <div key={run.id} className="dmm-card dmm-card-muted">
              <div className="dmm-row-between">
                <div className="dmm-row">
                  <span className="dmm-badge dmm-badge-mono">{run.taskName}</span>
                  <span className={STATUS_BADGE[run.status] ?? 'dmm-badge'}>{t(`dreamer.status.${run.status}` as MagicMemoryLocaleKey)}</span>
                  <span className="dmm-badge">{t(`dreamer.trigger.${run.trigger}` as MagicMemoryLocaleKey)}</span>
                </div>
                <span className="dmm-meta">{run.durationMs}ms</span>
              </div>
              <div className="dmm-card-content">{run.errorMessage ?? run.summary}</div>
              <div className="dmm-meta">
                <span>{t('dreamer.runStats', { processed: run.itemsProcessed, mutations: run.mutationsApplied })}</span>
                {run.modelUsed && <span className="dmm-meta-files">{run.modelUsed}</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Async Turn Queue */}
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.queueTitle')}</h3>
        <div className="dmm-row">
          <button type="button" className="dmm-btn dmm-btn-sm" disabled={requeueFailed.busy || effectiveQueue.failed === 0} onClick={() => void requeueFailed.run()}>
            {t('ops.queueRequeueFailed')}
          </button>
          <button type="button" className="dmm-btn dmm-btn-sm dmm-btn-primary" disabled={processQueue.busy} onClick={() => void processQueue.run()}>
            {processQueue.busy ? t('ops.queueProcessing') : t('ops.queueProcessNow')}
          </button>
        </div>
      </div>

      <div className="dmm-stat-grid" data-testid="magic-memory-queue-card">
        {([['ops.queuePending', effectiveQueue.pending], ['ops.queueClaimed', effectiveQueue.claimed], ['ops.queueFailed', effectiveQueue.failed], ['ops.queueDone', effectiveQueue.processed]] as const).map(([key, val]) => (
          <div key={key} className="dmm-stat-card">
            <div className="dmm-stat-label">{t(key)}</div>
            <div className="dmm-stat-value">{val}</div>
          </div>
        ))}
      </div>

      {/* Decision 2 Telemetry (24h) */}
      {showDecisionTelemetry && decisionStats && (
        <>
          <div className="dmm-section-head">
            <div className="dmm-row">
              <h3 className="dmm-section-title">{t('ops.decisionTitle')}</h3>
              <span
                className={
                  decisionStats.mode === 'active'
                    ? 'dmm-badge dmm-badge-ok'
                    : decisionStats.mode === 'shadow'
                      ? 'dmm-badge dmm-badge-accent'
                      : 'dmm-badge'
                }
              >
                {t(`ops.decisionMode.${decisionStats.mode}` as MagicMemoryLocaleKey)}
              </span>
            </div>
            {decisionStats.totalCalls > 0 && (
              <span className="dmm-meta">
                {t('ops.decisionMeta', {
                  tokens: formatCompactCount(decisionStats.totalInputTokens),
                  fallbacks: decisionStats.fallbackCalls,
                  drops: decisionStats.extractPostDropped,
                })}
              </span>
            )}
          </div>

          {decisionStats.totalCalls === 0 ? (
            <div className="dmm-card dmm-card-muted" data-testid="magic-memory-decision-stats-card">
              <div className="dmm-meta">{t('ops.decisionEmpty')}</div>
            </div>
          ) : (
            <div className="dmm-stat-grid" data-testid="magic-memory-decision-stats-card">
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionCalls')}</div>
                <div className="dmm-stat-value">
                  {decisionStats.totalCalls} / {Math.round((decisionStats.okCalls / decisionStats.totalCalls) * 100)}%
                </div>
              </div>
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionHints')}</div>
                <div className="dmm-stat-value">
                  {decisionStats.autoSearchSuppressedHints} / {decisionStats.autoSearchPromotedHints}
                </div>
              </div>
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionBgSkips')}</div>
                <div className="dmm-stat-value">
                  {decisionStats.extractPreSkipped + decisionStats.dreamPreSkipped}
                </div>
              </div>
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionLatency')}</div>
                <div className="dmm-stat-value">
                  {formatLatencyMs(decisionStats.avgLatencyMs)} / {formatLatencyMs(decisionStats.p95LatencyMs)}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* WAL Snapshots */}
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.snapshotsTitle')}</h3>
        <button type="button" className="dmm-btn dmm-btn-sm" disabled={createSnapshot.busy} onClick={() => void createSnapshot.run()}>
          {createSnapshot.busy ? t('ops.snapshotCreating') : t('ops.snapshotCreate')}
        </button>
      </div>

      <div className="dmm-card" data-testid="magic-memory-snapshots-card">
        {snapshots.length === 0 ? (
          <div className="dmm-meta">{t('ops.snapshotEmpty')}</div>
        ) : (
          <div className="dmm-snapshot-list">
            {snapshots.map(snap => (
              <div key={snap.filename} className="dmm-stack" style={{ gap: 6 }}>
                <div className="dmm-snapshot-row">
                  <div className="dmm-row" style={{ gap: 8 }}>
                    <span className="dmm-meta-files">{snap.filename}</span>
                    <span className="dmm-badge">{snap.tag}</span>
                    {snap.schemaVersion !== null && <span className="dmm-badge dmm-badge-mono">v{snap.schemaVersion}</span>}
                    <span className="dmm-meta">{formatBytes(snap.sizeBytes)}</span>
                    <span className="dmm-meta">{formatShortTime(snap.createdAt)}</span>
                  </div>
                  <button type="button" className="dmm-btn dmm-btn-sm" disabled={restoreSnapshot.busy} onClick={() => setConfirmRestoreFilename(cur => (cur === snap.filename ? null : snap.filename))}>
                    {t('ops.snapshotRestore')}
                  </button>
                </div>
                {confirmRestoreFilename === snap.filename && (
                  <div className="dmm-confirm-bar" role="alert">
                    <span>{t('ops.snapshotConfirmPrompt', { filename: snap.filename })}</span>
                    <div className="dmm-row">
                      <button type="button" className="dmm-btn dmm-btn-sm" disabled={restoreSnapshot.busy} onClick={() => setConfirmRestoreFilename(null)}>{t('modal.cancel')}</button>
                      <button type="button" className="dmm-btn dmm-btn-sm dmm-btn-danger" disabled={restoreSnapshot.busy} onClick={() => void restoreSnapshot.run(snap.filename)}>
                        {restoreSnapshot.busy ? t('ops.snapshotRestoring') : t('ops.snapshotConfirmAction')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Compact Storage Summary, Diagnostics & Inline Export */}
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.toolsTitle')}</h3>
        <div className="dmm-row">
          <button type="button" className="dmm-btn dmm-btn-sm" disabled={doctorAction.busy} onClick={() => void doctorAction.run()}>{t('ops.doctor')}</button>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={() => void handleExport('markdown')}>{t('ops.exportMd')}</button>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={() => void handleExport('json')}>{t('ops.exportJson')}</button>
        </div>
      </div>

      <div className="dmm-card dmm-card-muted">
        <div className="dmm-meta">
          <span>{t('ops.storageSummary', { size: formatBytes(overview.dbSizeBytes), version: overview.schemaVersion, provider: overview.embeddingProvider, embedded: overview.embeddedMemoryCount, total: memTotal })}</span>
          <span className="dmm-meta-files">{overview.dbPath}</span>
        </div>
        <div className="dmm-meta">
          {MEMORY_CATEGORIES.map(cat => (
            <span key={cat} className="dmm-row" style={{ gap: 4 }} title={cat}>
              <CategoryDot category={cat} />
              <span>{getCategoryLabel(t, cat)} {overview.countsByCategory[cat] ?? 0}</span>
            </span>
          ))}
        </div>
      </div>

      {doctor && (
        <div className="dmm-card">
          <div className="dmm-row-between">
            <span className="dmm-card-title">{doctor.ok ? t('ops.doctorOk') : t('ops.doctorWarn')}</span>
            <span className={doctor.ok ? 'dmm-badge dmm-badge-ok' : 'dmm-badge dmm-badge-warn'}>{doctor.journalMode.toUpperCase()}</span>
          </div>
          <div className="dmm-meta">
            <span>{doctor.ftsConsistent ? t('ops.doctorFtsOk') : t('ops.doctorFtsRebuilt')}</span>
            <span>{t('ops.doctorActiveLeases', { count: doctor.activeLeases })}</span>
            <span>{t('ops.doctorStaleCleaned', { count: doctor.staleLeasesCleaned })}</span>
          </div>
          {doctor.warnings.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 16, color: 'var(--dmm-warn)', fontSize: 12 }}>
              {doctor.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
        </div>
      )}

      {exportPreview && (
        <div className="dmm-card">
          <div className="dmm-row-between">
            <span className="dmm-card-title">{t('ops.exportTitle', { format: exportPreview.format })}</span>
            <div className="dmm-row">
              <button type="button" className="dmm-btn dmm-btn-sm" onClick={() => void handleCopy()}>{copied ? t('ops.copied') : t('ops.copy')}</button>
              <button type="button" className="dmm-btn dmm-btn-sm" onClick={handleDownload}>{t('ops.download')}</button>
              <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setExportPreview(null)}>{t('common.close')}</button>
            </div>
          </div>
          <textarea className="dmm-textarea dmm-pre" rows={8} readOnly value={exportPreview.content} onFocus={e => e.currentTarget.select()} />
        </div>
      )}
    </div>
  )
}
