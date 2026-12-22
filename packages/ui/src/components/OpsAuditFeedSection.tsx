import React from 'react'
import type { MemoryRevisionRecord } from '@magic-memory/core/types'
import type { TranslateFn } from '../locales.js'
import {
  HarnessBadge,
  Segmented,
  formatShortTime,
  getRevisionOpBadgeClass,
  getRevisionOpLabel,
  getSourceKindLabel,
} from './ui-helpers.js'

export type AuditFeedScope = 'project' | 'all'

export interface OpsAuditFeedSectionProps {
  revisions: readonly MemoryRevisionRecord[]
  loading: boolean
  error: string | null
  scope: AuditFeedScope
  projectNamesById: ReadonlyMap<string, string>
  t: TranslateFn
  onScopeChange: (scope: AuditFeedScope) => void
  onSelectRevision: (rev: MemoryRevisionRecord) => void
  onRetry: () => void
}

export function OpsAuditFeedSection({
  revisions,
  loading,
  error,
  scope,
  projectNamesById,
  t,
  onScopeChange,
  onSelectRevision,
  onRetry,
}: OpsAuditFeedSectionProps): React.ReactElement {
  return (
    <>
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('ops.auditFeedTitle')}</h3>
        <Segmented
          ariaLabel={t('memories.searchScopeAria')}
          testId="audit-feed-scope-toggle"
          value={scope}
          options={[
            { value: 'project', label: t('memories.searchScopeProject') },
            { value: 'all', label: t('memories.searchScopeAll') },
          ]}
          onChange={onScopeChange}
        />
      </div>

      {error && (
        <div className="dmm-banner dmm-banner-error" role="alert" style={{ margin: 0 }} data-testid="audit-feed-error">
          <span>{t('ops.auditFeedLoadError', { error })}</span>
          <button type="button" className="dmm-btn dmm-btn-sm" onClick={onRetry}>{t('common.retry')}</button>
        </div>
      )}

      <div className="dmm-card" data-testid="ops-audit-feed-card">
        {loading && revisions.length === 0 ? (
          <div className="dmm-meta">{t('header.loading')}</div>
        ) : revisions.length === 0 ? (
          <div className="dmm-meta">{t('ops.auditFeedEmpty')}</div>
        ) : (
          <div className="dmm-feed-list" data-testid="ops-audit-feed-list">
            {revisions.map(rev => {
              const projectLabel = projectNamesById.get(rev.projectId) ?? rev.projectId
              const previewText = rev.reason || rev.nextContent || rev.prevContent || ''
              return (
                <button
                  key={rev.id}
                  type="button"
                  className="dmm-audit-row"
                  data-testid={`audit-feed-item-${rev.id}`}
                  aria-label={t('ops.auditFeedInspectAria', { id: rev.memoryId })}
                  onClick={() => onSelectRevision(rev)}
                >
                  <div className="dmm-row-between" style={{ width: '100%' }}>
                    <div className="dmm-row" style={{ gap: 6 }}>
                      <span className={getRevisionOpBadgeClass(rev.op)}>{getRevisionOpLabel(t, rev.op)}</span>
                      <span className="dmm-id-tag">#{rev.memoryId}</span>
                      <span className="dmm-badge dmm-badge-mono">v{rev.version}</span>
                      <span className="dmm-badge">{getSourceKindLabel(t, rev.actorKind)}</span>
                      <HarnessBadge harness={rev.actorHarness} t={t} />
                      {rev.actorModel && (
                        <span className="dmm-badge dmm-badge-mono dmm-actor-model">{rev.actorModel}</span>
                      )}
                      {scope === 'all' && (
                        <span className="dmm-badge">{projectLabel}</span>
                      )}
                    </div>
                    <span className="dmm-id-tag">{formatShortTime(rev.createdAt, t)}</span>
                  </div>
                  {previewText && <div className="dmm-audit-preview">{previewText}</div>}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </>
  )
}
