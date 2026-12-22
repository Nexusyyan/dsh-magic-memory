import React from 'react'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import {
  HarnessBadge,
  HistoryEmptyIcon,
  formatShortTime,
  getEpisodeStatusLabel,
  getEpisodeTypeLabel,
  useAsyncAction,
  useAsyncData,
} from './ui-helpers.js'

export interface EpisodesTabProps {
  api: MagicMemoryApi
  projectId: string
  sessionId?: string
  t: TranslateFn
  refreshToken: number
  onMutated: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

export function EpisodesTab({
  api,
  projectId,
  sessionId,
  t,
  refreshToken,
  onMutated,
  onError,
  onNotice,
}: EpisodesTabProps): React.ReactElement {
  const { data, loading } = useAsyncData(
    signal => api.listEpisodes({ projectId, limit: 40 }, signal),
    [api, projectId, refreshToken],
    { enabled: projectId.length > 0, onError },
  )
  const episodes = data?.episodes ?? []

  const extractAction = useAsyncAction(
    async () => {
      if (!sessionId) {
        onNotice(t('episodes.noSession'))
        return
      }
      const res = await api.extractNow({ projectId, sessionId })
      if (res.status === 'extracted') {
        onNotice(
          t('episodes.extractedNotice', {
            title: res.episode?.title ?? '',
            promoted: res.factsPromoted,
            deduped: res.factsDeduplicated,
          }),
        )
        onMutated()
      } else {
        onNotice(res.reason ?? t('episodes.extractStatusNotice', { status: res.status }))
      }
    },
    { onError },
  )

  return (
    <div className="dmm-stack">
      <div className="dmm-section-head">
        <h3 className="dmm-section-title">{t('episodes.title')}</h3>
        <button
          type="button"
          className="dmm-btn dmm-btn-primary"
          disabled={extractAction.busy || !sessionId}
          title={!sessionId ? t('episodes.noSession') : undefined}
          onClick={() => void extractAction.run()}
        >
          {extractAction.busy ? t('episodes.extracting') : t('episodes.extractNow')}
        </button>
      </div>

      {episodes.length === 0 ? (
        <div className="dmm-empty">
          <div className="dmm-empty-icon">
            <HistoryEmptyIcon size={18} />
          </div>
          <h4 className="dmm-empty-title">{loading ? t('header.loading') : t('episodes.empty')}</h4>
          {!loading && <p className="dmm-empty-desc">{t('episodes.emptyHint')}</p>}
        </div>
      ) : (
        <div className="dmm-stack">
          {episodes.map(ep => (
            <article key={ep.id} className="dmm-card" data-episode-id={ep.id}>
              <div className="dmm-row-between">
                <div className="dmm-row" style={{ gap: 8 }}>
                  <span className="dmm-card-title">{ep.title}</span>
                  <HarnessBadge harness={ep.sourceHarness} t={t} />
                </div>
                <div className="dmm-row">
                  {ep.status && ep.status !== 'active' && (
                    <span className={ep.status === 'cooling' ? 'dmm-badge dmm-badge-warn' : 'dmm-badge'}>
                      {getEpisodeStatusLabel(t, ep.status)}
                    </span>
                  )}
                  <span className="dmm-badge dmm-badge-accent">{getEpisodeTypeLabel(t, ep.episodeType)}</span>
                  <span className="dmm-badge dmm-badge-mono">
                    {t('episodes.importanceTag', { value: ep.importance })}
                  </span>
                </div>
              </div>
              <div className="dmm-card-content">{ep.summary}</div>
              {ep.keyDecisions.length > 0 && (
                <div className="dmm-decisions">
                  <div className="dmm-decisions-title">{t('episodes.decisions')}</div>
                  <ul>
                    {ep.keyDecisions.map((d, idx) => (
                      <li key={idx}>{d}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="dmm-meta">
                <span className="dmm-meta-files">{t('episodes.sessionTag', { id: ep.sessionId.slice(0, 8) })}</span>
                <span>{t('episodes.seqRange', { start: ep.startSeq, end: ep.endSeq })}</span>
                <span>{formatShortTime(ep.createdAt, t)}</span>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  )
}
