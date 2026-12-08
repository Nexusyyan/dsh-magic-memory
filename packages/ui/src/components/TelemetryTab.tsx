import React, { useCallback, useEffect, useState } from 'react'
import {
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DoctorCheckResult,
  type MagicMemoryOverview,
  type SnapshotInfo,
  type TurnQueueStats,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import { ActivityEmptyIcon, CategoryDot, getCategoryLabel } from './ui-helpers.js'

export interface TelemetryTabProps {
  api: MagicMemoryApi
  projectId: string
  sessionId?: string
  overview: MagicMemoryOverview
  t: TranslateFn
  refreshToken?: number
  onMutated?: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatSnapshotTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return String(ts)
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to legacy textarea selection copy for sandboxed iframes
    }
  }
  if (typeof document === 'undefined' || !document.body) return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let ok = false
  try {
    ok = typeof document.execCommand === 'function' && document.execCommand('copy')
  } catch {
    ok = false
  } finally {
    document.body.removeChild(textarea)
  }
  return ok
}

function isSandboxedDownloadBlocked(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return true
  // Opaque-origin iframes (e.g. AGY MCP App sandbox without allow-downloads) report origin === 'null'
  if (window.origin === 'null') return true
  return false
}

export function TelemetryTab({
  api,
  projectId,
  sessionId,
  overview,
  t,
  refreshToken = 0,
  onMutated,
  onError,
  onNotice,
}: TelemetryTabProps): React.ReactElement {
  const [doctor, setDoctor] = useState<DoctorCheckResult | null>(null)
  const [runningDoctor, setRunningDoctor] = useState(false)
  const [exportPreview, setExportPreview] = useState<{ format: 'markdown' | 'json'; content: string } | null>(null)
  const [exportModalOpen, setExportModalOpen] = useState(false)
  const [copied, setCopied] = useState(false)

  const [queueStats, setQueueStats] = useState<TurnQueueStats | null>(overview.queueStats ?? null)
  const [processingQueue, setProcessingQueue] = useState(false)
  const [requeuingFailed, setRequeuingFailed] = useState(false)

  const [snapshots, setSnapshots] = useState<SnapshotInfo[]>([])
  const [creatingSnapshot, setCreatingSnapshot] = useState(false)
  const [confirmRestoreFilename, setConfirmRestoreFilename] = useState<string | null>(null)
  const [restoringSnapshot, setRestoringSnapshot] = useState(false)

  const loadQueueAndSnapshots = useCallback(
    (signal?: AbortSignal) => {
      Promise.allSettled([
        api.getQueueStatus({ limit: 10 }, signal),
        api.listSnapshots(signal),
      ]).then(([qRes, sRes]) => {
        if (signal?.aborted) return
        if (qRes.status === 'fulfilled') {
          setQueueStats(qRes.value.stats)
        } else if (overview.queueStats) {
          setQueueStats(overview.queueStats)
        }
        if (sRes.status === 'fulfilled') {
          setSnapshots(sRes.value.snapshots)
        }
      })
    },
    [api, overview.queueStats],
  )

  useEffect(() => {
    const controller = new AbortController()
    loadQueueAndSnapshots(controller.signal)
    return () => controller.abort()
  }, [loadQueueAndSnapshots, refreshToken])

  useEffect(() => {
    if (!exportModalOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportModalOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [exportModalOpen])

  const sess = overview.session
  const deferRatio = sess && sess.totalSteps > 0 ? Math.round((sess.deferSteps / sess.totalSteps) * 100) : 100
  const effectiveQueue = queueStats ?? overview.queueStats ?? {
    pending: 0,
    claimed: 0,
    processed: 0,
    failed: 0,
    total: 0,
    oldestPendingAt: null,
    newestPendingAt: null,
    shouldProcess: false,
    shouldProcessReason: '',
  }

  const handleQueueSync = async () => {
    if (!sessionId) return
    try {
      await api.requestSync({ projectId, sessionId })
      onNotice(t('telemetry.syncQueued'))
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleProcessQueue = async () => {
    setProcessingQueue(true)
    try {
      const res = await api.processQueue(true)
      onNotice(
        t('telemetry.queueProcessedNotice', {
          processed: res.turnsProcessed,
          failed: res.turnsFailed,
        }),
      )
      loadQueueAndSnapshots()
      onMutated?.()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setProcessingQueue(false)
    }
  }

  const handleRequeueFailed = async () => {
    setRequeuingFailed(true)
    try {
      const res = await api.requeueFailedTurns()
      onNotice(t('telemetry.queueRequeuedNotice', { count: res.requeued }))
      loadQueueAndSnapshots()
      onMutated?.()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setRequeuingFailed(false)
    }
  }

  const handleCreateSnapshot = async () => {
    setCreatingSnapshot(true)
    try {
      const res = await api.createSnapshot('manual')
      onNotice(t('telemetry.snapshotCreated', { filename: res.snapshot.filename }))
      loadQueueAndSnapshots()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreatingSnapshot(false)
    }
  }

  const handleConfirmRestore = async (filename: string) => {
    setRestoringSnapshot(true)
    try {
      const res = await api.restoreSnapshot(filename)
      setConfirmRestoreFilename(null)
      onNotice(t('telemetry.snapshotRestored', { filename: res.restoredFrom }))
      loadQueueAndSnapshots()
      onMutated?.()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setRestoringSnapshot(false)
    }
  }

  const handleDoctor = async () => {
    setRunningDoctor(true)
    try {
      const res = await api.runDoctor()
      setDoctor(res)
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunningDoctor(false)
    }
  }

  const handleExport = async (format: 'markdown' | 'json') => {
    try {
      const res = await api.exportSnapshot({ projectId, format })
      setExportPreview(res)
      setCopied(false)
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCopy = async () => {
    if (!exportPreview) return
    const ok = await copyTextWithFallback(exportPreview.content)
    if (ok) {
      setCopied(true)
    } else {
      setExportModalOpen(true)
      onError('Clipboard access unavailable in this browser context')
    }
  }

  const handleDownload = () => {
    if (!exportPreview) return
    if (isSandboxedDownloadBlocked()) {
      setExportModalOpen(true)
      onNotice(t('telemetry.downloadFallback'))
      return
    }
    try {
      const ext = exportPreview.format === 'json' ? 'json' : 'md'
      const mime = exportPreview.format === 'json' ? 'application/json' : 'text/markdown'
      const blob = new Blob([exportPreview.content], { type: mime })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `magic-memory-${overview.project?.displayName ?? 'export'}.${ext}`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      setExportModalOpen(true)
      onNotice(t('telemetry.downloadFallback'))
    }
  }

  return (
    <div className="dmm-stack">
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('telemetry.cacheTitle')}</h3>
        {sessionId && (
          <button type="button" className="dmm-btn" onClick={() => void handleQueueSync()}>
            {t('telemetry.queueSync')}
          </button>
        )}
      </div>

      {sess ? (
        <>
          <div className="dmm-stat-card">
            <div className="dmm-row-between">
              <span className="dmm-stat-label">{t('telemetry.deferRatio')}</span>
              <span className="dmm-badge dmm-badge-ok">{deferRatio}%</span>
            </div>
            <div className="dmm-progress" aria-label={t('telemetry.deferRatio')}>
              <div className="dmm-progress-fill" style={{ width: `${deferRatio}%` }} />
            </div>
          </div>

          <div className="dmm-stat-grid">
            <div className="dmm-stat-card">
              <div className="dmm-stat-label">{t('telemetry.totalSteps')}</div>
              <div className="dmm-stat-value">
                {sess.totalSteps} / {sess.deferSteps}
              </div>
            </div>
            <div className="dmm-stat-card">
              <div className="dmm-stat-label">{t('telemetry.reanchors')}</div>
              <div className="dmm-stat-value">{sess.reanchorCount}</div>
            </div>
            <div className="dmm-stat-card">
              <div className="dmm-stat-label">{t('telemetry.autoSearch')}</div>
              <div className="dmm-stat-value">{sess.autoSearchHits}</div>
            </div>
            <div className="dmm-stat-card">
              <div className="dmm-stat-label">{t('telemetry.injectedIds')}</div>
              <div className="dmm-stat-value">{sess.injectedMemoryIds.length}</div>
            </div>
          </div>
        </>
      ) : (
        <div className="dmm-empty">
          <div className="dmm-empty-icon">
            <ActivityEmptyIcon size={18} />
          </div>
          <p className="dmm-empty-desc">{t('telemetry.noSessionState')}</p>
        </div>
      )}

      {/* ── Turn Queue Summary Card ── */}
      <div className="dmm-section-head" style={{ marginTop: 4 }}>
        <h3 className="dmm-section-title">{t('telemetry.queueTitle')}</h3>
        <div className="dmm-row">
          <button
            type="button"
            className="dmm-btn dmm-btn-sm"
            disabled={requeuingFailed || effectiveQueue.failed === 0}
            onClick={() => void handleRequeueFailed()}
          >
            {t('telemetry.queueRequeueFailed')}
          </button>
          <button
            type="button"
            className="dmm-btn dmm-btn-sm dmm-btn-primary"
            disabled={processingQueue}
            onClick={() => void handleProcessQueue()}
          >
            {processingQueue ? t('telemetry.queueProcessing') : t('telemetry.queueProcessNow')}
          </button>
        </div>
      </div>

      <div className="dmm-stat-grid" data-testid="magic-memory-queue-card">
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.queuePending')}</div>
          <div className="dmm-stat-value">{effectiveQueue.pending}</div>
        </div>
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.queueClaimed')}</div>
          <div className="dmm-stat-value">{effectiveQueue.claimed}</div>
        </div>
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.queueFailed')}</div>
          <div className="dmm-stat-value">{effectiveQueue.failed}</div>
        </div>
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.queueDone')}</div>
          <div className="dmm-stat-value">{effectiveQueue.processed}</div>
        </div>
      </div>

      {/* ── WAL Snapshots Section ── */}
      <div className="dmm-section-head" style={{ marginTop: 4 }}>
        <h3 className="dmm-section-title">{t('telemetry.snapshotsTitle')}</h3>
        <button
          type="button"
          className="dmm-btn dmm-btn-sm"
          disabled={creatingSnapshot}
          onClick={() => void handleCreateSnapshot()}
        >
          {creatingSnapshot ? t('telemetry.snapshotCreating') : t('telemetry.snapshotCreate')}
        </button>
      </div>

      <div className="dmm-card" data-testid="magic-memory-snapshots-card">
        {snapshots.length === 0 ? (
          <div className="dmm-meta">{t('telemetry.snapshotEmpty')}</div>
        ) : (
          <div className="dmm-snapshot-list">
            {snapshots.map(snap => (
              <div key={snap.filename} className="dmm-stack" style={{ gap: 6 }}>
                <div className="dmm-snapshot-row">
                  <div className="dmm-row" style={{ gap: 8 }}>
                    <span className="dmm-meta-files">{snap.filename}</span>
                    <span className="dmm-badge">{snap.tag}</span>
                    {snap.schemaVersion !== null && (
                      <span className="dmm-badge dmm-badge-mono">v{snap.schemaVersion}</span>
                    )}
                    <span className="dmm-meta">{formatBytes(snap.sizeBytes)}</span>
                    <span className="dmm-meta">{formatSnapshotTime(snap.createdAt)}</span>
                  </div>
                  <button
                    type="button"
                    className="dmm-btn dmm-btn-sm"
                    disabled={restoringSnapshot}
                    onClick={() =>
                      setConfirmRestoreFilename(cur => (cur === snap.filename ? null : snap.filename))
                    }
                  >
                    {t('telemetry.snapshotRestore')}
                  </button>
                </div>

                {confirmRestoreFilename === snap.filename && (
                  <div className="dmm-confirm-bar" role="alert">
                    <span>{t('telemetry.snapshotConfirmPrompt', { filename: snap.filename })}</span>
                    <div className="dmm-row">
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm"
                        disabled={restoringSnapshot}
                        onClick={() => setConfirmRestoreFilename(null)}
                      >
                        {t('modal.cancel')}
                      </button>
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm dmm-btn-danger"
                        disabled={restoringSnapshot}
                        onClick={() => void handleConfirmRestore(snap.filename)}
                      >
                        {restoringSnapshot ? t('telemetry.snapshotRestoring') : t('telemetry.snapshotConfirmAction')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="dmm-section-head" style={{ marginTop: 4 }}>
        <h3 className="dmm-section-title">{t('telemetry.storageTitle')}</h3>
      </div>

      <div className="dmm-stat-grid">
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.dbSize')}</div>
          <div className="dmm-stat-value">{formatBytes(overview.dbSizeBytes)}</div>
        </div>
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.schemaVersion')}</div>
          <div className="dmm-stat-value">v{overview.schemaVersion}</div>
        </div>
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.embeddingMode')}</div>
          <div className="dmm-stat-value" style={{ fontSize: 13.5, wordBreak: 'break-word' }}>
            {overview.embeddingProvider}
          </div>
        </div>
        <div className="dmm-stat-card">
          <div className="dmm-stat-label">{t('telemetry.embeddingCoverage')}</div>
          <div className="dmm-stat-value">
            {overview.embeddedMemoryCount} /{' '}
            {projectId === GLOBAL_PROJECT_ID ? overview.globalProfileCount : overview.activeMemoryCount}
          </div>
        </div>
      </div>

      <div className="dmm-section-head" style={{ marginTop: 4 }}>
        <h3 className="dmm-section-title">{t('telemetry.categoriesTitle')}</h3>
      </div>

      <div className="dmm-card">
        <div className="dmm-dist-grid">
          {MEMORY_CATEGORIES.map(cat => (
            <div key={cat} className="dmm-dist-item" title={cat}>
              <span className="dmm-row" style={{ gap: 6 }}>
                <CategoryDot category={cat} />
                <span>{getCategoryLabel(t, cat)}</span>
              </span>
              <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{overview.countsByCategory[cat] ?? 0}</strong>
            </div>
          ))}
        </div>
        <div className="dmm-meta" style={{ wordBreak: 'break-all' }}>
          <span className="dmm-meta-files">{overview.dbPath}</span>
        </div>
      </div>

      <div className="dmm-section-head" style={{ marginTop: 4 }}>
        <h3 className="dmm-section-title">{t('telemetry.toolsTitle')}</h3>
      </div>

      <div className="dmm-row">
        <button type="button" className="dmm-btn" disabled={runningDoctor} onClick={() => void handleDoctor()}>
          {t('telemetry.doctor')}
        </button>
        <button type="button" className="dmm-btn" onClick={() => void handleExport('markdown')}>
          {t('telemetry.exportMd')}
        </button>
        <button type="button" className="dmm-btn" onClick={() => void handleExport('json')}>
          {t('telemetry.exportJson')}
        </button>
      </div>

      {doctor && (
        <div className="dmm-card">
          <div className="dmm-row-between">
            <span className="dmm-card-title">{doctor.ok ? t('telemetry.doctorOk') : t('telemetry.doctorWarn')}</span>
            <span className={doctor.ok ? 'dmm-badge dmm-badge-ok' : 'dmm-badge dmm-badge-warn'}>
              {doctor.journalMode.toUpperCase()}
            </span>
          </div>
          <div className="dmm-meta">
            <span>FTS5: {doctor.ftsConsistent ? 'OK' : 'Rebuilt'}</span>
            <span>Active leases: {doctor.activeLeases}</span>
            <span>Stale cleaned: {doctor.staleLeasesCleaned}</span>
          </div>
          {doctor.warnings.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 16, color: 'var(--dmm-warn)', fontSize: 12 }}>
              {doctor.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {exportPreview && (
        <div className="dmm-card">
          <div className="dmm-row-between">
            <span className="dmm-card-title">Export ({exportPreview.format})</span>
            <div className="dmm-row">
              <button type="button" className="dmm-btn dmm-btn-sm" onClick={() => void handleCopy()}>
                {copied ? t('telemetry.copied') : t('telemetry.copy')}
              </button>
              <button type="button" className="dmm-btn dmm-btn-sm" onClick={handleDownload}>
                {t('telemetry.download')}
              </button>
              <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setExportPreview(null)}>
                {t('telemetry.close')}
              </button>
            </div>
          </div>
          <pre className="dmm-pre">{exportPreview.content}</pre>
        </div>
      )}

      {exportPreview && exportModalOpen && (
        <div
          className="dmm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Export (${exportPreview.format})`}
          onClick={e => {
            if (e.target === e.currentTarget) setExportModalOpen(false)
          }}
        >
          <div className="dmm-modal">
            <div className="dmm-row-between">
              <span className="dmm-modal-title">Export ({exportPreview.format})</span>
              <button
                type="button"
                className="dmm-btn dmm-btn-ghost"
                onClick={() => setExportModalOpen(false)}
                aria-label={t('telemetry.close')}
              >
                ✕
              </button>
            </div>
            <p className="dmm-section-desc">{t('telemetry.downloadFallback')}</p>
            <textarea
              className="dmm-textarea dmm-pre"
              rows={10}
              readOnly
              value={exportPreview.content}
              onFocus={e => e.currentTarget.select()}
            />
            <div className="dmm-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="dmm-btn dmm-btn-primary" onClick={() => void handleCopy()}>
                {copied ? t('telemetry.copied') : t('telemetry.copy')}
              </button>
              <button type="button" className="dmm-btn" onClick={() => setExportModalOpen(false)}>
                {t('telemetry.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
