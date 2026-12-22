import React from 'react'
import type { TurnQueueItem, TurnQueueStats } from '@magic-memory/core/types'
import type { TranslateFn } from '../locales.js'
import { HarnessBadge, formatShortTime, getQueueStatusLabel } from './ui-helpers.js'

const QUEUE_STATUS_BADGE: Readonly<Record<string, string>> = {
  processed: 'dmm-badge dmm-badge-ok',
  failed: 'dmm-badge dmm-badge-danger',
  pending: 'dmm-badge dmm-badge-warn',
  claimed: 'dmm-badge dmm-badge-accent',
}

export interface OpsQueueSectionProps {
  stats: TurnQueueStats
  recent: readonly TurnQueueItem[]
  error: string | null
  processing: boolean
  requeueing: boolean
  t: TranslateFn
  onProcessQueue: () => void
  onRequeueFailed: () => void
  onRetry: () => void
}

export function OpsQueueSection({
  stats,
  recent,
  error,
  processing,
  requeueing,
  t,
  onProcessQueue,
  onRequeueFailed,
  onRetry,
}: OpsQueueSectionProps): React.ReactElement {
  return (
    <>
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.queueTitle')}</h3>
        <div className="dmm-row">
          <button type="button" className="dmm-btn dmm-btn-sm" disabled={requeueing || stats.failed === 0} onClick={onRequeueFailed}>
            {t('ops.queueRequeueFailed')}
          </button>
          <button type="button" className="dmm-btn dmm-btn-sm dmm-btn-primary" disabled={processing} onClick={onProcessQueue}>
            {processing ? t('ops.queueProcessing') : t('ops.queueProcessNow')}
          </button>
        </div>
      </div>

      {error && (
        <div className="dmm-banner dmm-banner-error" role="alert" style={{ margin: 0 }} data-testid="queue-status-error">
          <span>{t('ops.queueLoadError', { error })}</span>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={onRetry}>{t('common.retry')}</button>
        </div>
      )}

      <div className="dmm-stat-grid" data-testid="magic-memory-queue-card">
        {([
          ['ops.queuePending', stats.pending],
          ['ops.queueClaimed', stats.claimed],
          ['ops.queueFailed', stats.failed],
          ['ops.queueDone', stats.processed],
        ] as const).map(([key, val]) => (
          <div key={key} className="dmm-stat-card">
            <div className="dmm-stat-label">{t(key)}</div>
            <div className="dmm-stat-value">{val}</div>
          </div>
        ))}
      </div>

      {recent.length > 0 && (
        <div className="dmm-card" data-testid="ops-queue-recent-list">
          <span className="dmm-label">{t('ops.queueRecentTitle')}</span>
          <div className="dmm-feed-list">
            {recent.slice(0, 10).map(item => (
              <div key={item.id} className="dmm-feed-item" data-testid={`queue-recent-item-${item.id}`}>
                <div className="dmm-row-between">
                  <div className="dmm-row" style={{ gap: 6 }}>
                    <span className={QUEUE_STATUS_BADGE[item.status] ?? 'dmm-badge'}>
                      {getQueueStatusLabel(t, item.status)}
                    </span>
                    <HarnessBadge harness={item.sourceHarness} t={t} />
                    <span className="dmm-meta-files" title={item.sessionId}>
                      {t('episodes.sessionTag', { id: item.sessionId.slice(0, 8) })}
                    </span>
                    {item.attemptCount > 1 && (
                      <span className="dmm-badge dmm-badge-mono">{t('ops.queueAttempts', { count: item.attemptCount })}</span>
                    )}
                  </div>
                  <span className="dmm-id-tag">{formatShortTime(item.processedAt ?? item.createdAt, t)}</span>
                </div>
                {item.error && (
                  <div className="dmm-error-text" data-testid={`queue-item-error-${item.id}`}>{item.error}</div>
                )}
                {item.extractedSummary && (
                  <div className="dmm-rev-reason" data-testid={`queue-item-summary-${item.id}`}>{item.extractedSummary}</div>
                )}
                {!item.error && !item.extractedSummary && item.userPrompt && (
                  <div className="dmm-audit-preview">{item.userPrompt}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
