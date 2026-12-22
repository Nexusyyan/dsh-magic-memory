import React from 'react'
import {
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  type DoctorCheckResult,
  type MagicMemoryOverview,
  type SnapshotInfo,
} from '@magic-memory/core/types'
import type { TranslateFn } from '../locales.js'
import { CategoryDot, formatBytes, formatShortTime, getCategoryLabel } from './ui-helpers.js'

export interface OpsStorageToolsSectionProps {
  projectId: string
  overview: MagicMemoryOverview
  snapshots: readonly SnapshotInfo[]
  snapshotsError: string | null
  confirmRestoreFilename: string | null
  creatingSnapshot: boolean
  restoringSnapshot: boolean
  doctorBusy: boolean
  doctor: DoctorCheckResult | null
  exportPreview: { format: 'markdown' | 'json'; content: string } | null
  copied: boolean
  t: TranslateFn
  onCreateSnapshot: () => void
  onToggleConfirmRestore: (filename: string | null) => void
  onConfirmRestore: (filename: string) => void
  onRetrySnapshots: () => void
  onRunDoctor: () => void
  onExport: (format: 'markdown' | 'json') => void
  onCopyExport: () => void
  onDownloadExport: () => void
  onCloseExport: () => void
}

export function OpsStorageToolsSection({
  projectId,
  overview,
  snapshots,
  snapshotsError,
  confirmRestoreFilename,
  creatingSnapshot,
  restoringSnapshot,
  doctorBusy,
  doctor,
  exportPreview,
  copied,
  t,
  onCreateSnapshot,
  onToggleConfirmRestore,
  onConfirmRestore,
  onRetrySnapshots,
  onRunDoctor,
  onExport,
  onCopyExport,
  onDownloadExport,
  onCloseExport,
}: OpsStorageToolsSectionProps): React.ReactElement {
  const memTotal = projectId === GLOBAL_PROJECT_ID ? overview.globalProfileCount : overview.activeMemoryCount

  return (
    <>
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.snapshotsTitle')}</h3>
        <button type="button" className="dmm-btn dmm-btn-sm" disabled={creatingSnapshot} onClick={onCreateSnapshot}>
          {creatingSnapshot ? t('ops.snapshotCreating') : t('ops.snapshotCreate')}
        </button>
      </div>

      {snapshotsError && (
        <div className="dmm-banner dmm-banner-error" role="alert" style={{ margin: 0 }} data-testid="snapshots-load-error">
          <span>{t('ops.snapshotLoadError', { error: snapshotsError })}</span>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={onRetrySnapshots}>{t('common.retry')}</button>
        </div>
      )}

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
                    <span className="dmm-meta">{formatShortTime(snap.createdAt, t)}</span>
                  </div>
                  <button
                    type="button"
                    className="dmm-btn dmm-btn-sm"
                    disabled={restoringSnapshot}
                    onClick={() => onToggleConfirmRestore(confirmRestoreFilename === snap.filename ? null : snap.filename)}
                  >
                    {t('ops.snapshotRestore')}
                  </button>
                </div>
                {confirmRestoreFilename === snap.filename && (
                  <div className="dmm-confirm-bar" role="alert">
                    <span>{t('ops.snapshotConfirmPrompt', { filename: snap.filename })}</span>
                    <div className="dmm-row">
                      <button type="button" className="dmm-btn dmm-btn-sm" disabled={restoringSnapshot} onClick={() => onToggleConfirmRestore(null)}>
                        {t('modal.cancel')}
                      </button>
                      <button type="button" className="dmm-btn dmm-btn-sm dmm-btn-danger" disabled={restoringSnapshot} onClick={() => onConfirmRestore(snap.filename)}>
                        {restoringSnapshot ? t('ops.snapshotRestoring') : t('ops.snapshotConfirmAction')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.toolsTitle')}</h3>
        <div className="dmm-row">
          <button type="button" className="dmm-btn dmm-btn-sm" disabled={doctorBusy} onClick={onRunDoctor}>{t('ops.doctor')}</button>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={() => onExport('markdown')}>{t('ops.exportMd')}</button>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={() => onExport('json')}>{t('ops.exportJson')}</button>
        </div>
      </div>

      <div className="dmm-card dmm-card-muted">
        <div className="dmm-meta">
          <span>
            {t('ops.storageSummary', {
              size: formatBytes(overview.dbSizeBytes),
              version: overview.schemaVersion,
              provider: overview.embeddingProvider,
              embedded: overview.embeddedMemoryCount,
              total: memTotal,
            })}
          </span>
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
            <span
              className={doctor.ftsConsistent ? undefined : 'dmm-badge dmm-badge-warn'}
              data-testid="ops-doctor-fts-status"
            >
              {doctor.ftsConsistent ? t('ops.doctorFtsOk') : t('ops.doctorFtsMismatch')}
            </span>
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
            <span className="dmm-card-title">
              {t('ops.exportTitle', { format: exportPreview.format === 'json' ? 'JSON' : 'Markdown' })}
            </span>
            <div className="dmm-row">
              <button type="button" className="dmm-btn dmm-btn-sm" onClick={onCopyExport}>{copied ? t('ops.copied') : t('ops.copy')}</button>
              <button type="button" className="dmm-btn dmm-btn-sm" onClick={onDownloadExport}>{t('ops.download')}</button>
              <button type="button" className="dmm-btn dmm-btn-ghost" onClick={onCloseExport}>{t('common.close')}</button>
            </div>
          </div>
          <textarea className="dmm-textarea dmm-pre" rows={8} readOnly value={exportPreview.content} onFocus={e => e.currentTarget.select()} />
        </div>
      )}
    </>
  )
}
