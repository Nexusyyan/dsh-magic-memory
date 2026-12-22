import React from 'react'
import type { DecisionTelemetrySummary } from '@magic-memory/core/types'
import type { MagicMemoryLocaleKey, TranslateFn } from '../locales.js'
import {
  formatCompactCount,
  formatLatencyMs,
  formatShortTime,
  getDecisionStageLabel,
} from './ui-helpers.js'

export interface OpsDecisionSectionProps {
  stats: DecisionTelemetrySummary | null
  error: string | null
  t: TranslateFn
  onRetry: () => void
}

function formatEventTimestamp(ts: string, t: TranslateFn): string {
  const parsed = Date.parse(ts)
  return Number.isFinite(parsed) ? formatShortTime(parsed, t) : ts
}

export function OpsDecisionSection({
  stats,
  error,
  t,
  onRetry,
}: OpsDecisionSectionProps): React.ReactElement | null {
  const showTelemetry = Boolean(stats && (stats.mode !== 'off' || stats.totalCalls > 0))
  if (!error && !showTelemetry) return null

  return (
    <>
      <div className="dmm-section-head">
        <div className="dmm-row">
          <h3 className="dmm-section-title">{t('ops.decisionTitle')}</h3>
          {stats && (
            <span
              className={
                stats.mode === 'active'
                  ? 'dmm-badge dmm-badge-ok'
                  : stats.mode === 'shadow'
                    ? 'dmm-badge dmm-badge-accent'
                    : 'dmm-badge'
              }
            >
              {t(`ops.decisionMode.${stats.mode}` as MagicMemoryLocaleKey)}
            </span>
          )}
        </div>
        {stats && stats.totalCalls > 0 && (
          <span className="dmm-meta">
            {t('ops.decisionMeta', {
              tokens: formatCompactCount(stats.totalInputTokens, t),
              fallbacks: stats.fallbackCalls,
              drops: stats.extractPostDropped + (stats.memoryWriteDropped ?? 0),
            })}
          </span>
        )}
      </div>

      {error && (
        <div className="dmm-banner dmm-banner-error" role="alert" style={{ margin: 0 }} data-testid="decision-stats-error">
          <span>{t('ops.decisionLoadError', { error })}</span>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={onRetry}>{t('common.retry')}</button>
        </div>
      )}

      {stats && showTelemetry && (
        stats.totalCalls === 0 ? (
          <div className="dmm-card dmm-card-muted" data-testid="magic-memory-decision-stats-card">
            <div className="dmm-meta">{t('ops.decisionEmpty')}</div>
          </div>
        ) : (
          <div className="dmm-stack" style={{ gap: 10 }}>
            <div className="dmm-stat-grid" data-testid="magic-memory-decision-stats-card">
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionCalls')}</div>
                <div className="dmm-stat-value">
                  {stats.totalCalls} / {Math.round((stats.okCalls / stats.totalCalls) * 100)}%
                </div>
              </div>
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionHints')}</div>
                <div className="dmm-stat-value">
                  {stats.autoSearchSuppressedHints} / {stats.autoSearchPromotedHints}
                </div>
              </div>
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionBgSkips')}</div>
                <div className="dmm-stat-value">
                  {stats.extractPreSkipped + stats.dreamPreSkipped}
                </div>
              </div>
              <div className="dmm-stat-card">
                <div className="dmm-stat-label">{t('ops.decisionLatency')}</div>
                <div className="dmm-stat-value">
                  {formatLatencyMs(stats.avgLatencyMs)} / {formatLatencyMs(stats.p95LatencyMs)}
                </div>
              </div>
            </div>

            <div className="dmm-card dmm-card-muted" data-testid="decision-conflicts-meta">
              <div className="dmm-meta">
                <span>
                  {t('ops.decisionConflictsMeta', {
                    writeConflicts: stats.memoryWriteConflicts ?? 0,
                    marked: stats.conflictMarkedCount ?? 0,
                  })}
                </span>
              </div>
            </div>

            {stats.recentEvents.length > 0 && (
              <div className="dmm-card" data-testid="decision-recent-events">
                <span className="dmm-label">{t('ops.decisionRecentTitle')}</span>
                <div className="dmm-feed-list">
                  {stats.recentEvents.slice(0, 8).map((ev, idx) => (
                    <div key={`${ev.ts}-${ev.stage}-${idx}`} className="dmm-feed-item" data-testid={`decision-event-${idx}`}>
                      <div className="dmm-row-between">
                        <div className="dmm-row" style={{ gap: 6 }}>
                          <span className="dmm-badge dmm-badge-accent">{getDecisionStageLabel(t, ev.stage)}</span>
                          <span className="dmm-badge">{t(`ops.decisionMode.${ev.mode}` as MagicMemoryLocaleKey)}</span>
                          <span className={!ev.ok ? 'dmm-badge dmm-badge-danger' : ev.fallbackUsed ? 'dmm-badge dmm-badge-warn' : 'dmm-badge dmm-badge-ok'}>
                            {!ev.ok
                              ? t('ops.decisionEventFailed')
                              : ev.fallbackUsed
                                ? t('ops.decisionEventFallback')
                                : t('ops.decisionEventOk')}
                          </span>
                        </div>
                        <div className="dmm-meta">
                          <span>{formatLatencyMs(ev.latencyMs)}</span>
                          <span>{t('ops.decisionTokens', { tokens: formatCompactCount(ev.inputTokens, t) })}</span>
                          <span>{formatEventTimestamp(ev.ts, t)}</span>
                        </div>
                      </div>
                      {ev.summary && <div className="dmm-rev-reason">{ev.summary}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )
      )}
    </>
  )
}
