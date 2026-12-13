import React, { useCallback, useEffect, useState } from 'react'
import { GLOBAL_PROJECT_ID, type MagicMemoryOverview, type ProjectRecord } from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import { createFallbackTranslator, type MagicMemoryLocaleKey, type TranslateFn } from '../locales.js'
import { ensureMagicMemoryStyles } from '../styles.js'
import { EpisodesTab } from './EpisodesTab.js'
import { MemoriesTab } from './MemoriesTab.js'
import { OpsTab } from './OpsTab.js'
import { SettingsTab } from './SettingsTab.js'
import { CloseIcon, RefreshIcon, SettingsIcon, SvgIcon } from './ui-helpers.js'

export type PanelTabKey = 'memories' | 'episodes' | 'ops' | 'settings'

export interface MemoryPanelProps {
  api: MagicMemoryApi
  sessionId?: string
  initialProjectId?: string
  t?: TranslateFn
  variant?: 'sidebar' | 'page'
  theme?: 'light' | 'dark'
  styleTarget?: Document | ShadowRoot
  headerActions?: React.ReactNode
  bindRefreshCommand?: (refresh: () => void) => () => void
}

export function MagicMemoryIcon({ size = 16, className }: { size?: number; className?: string }): React.ReactElement {
  return (
    <SvgIcon size={size} className={className}>
      <path d="M12 3.8L20 7.8L12 11.8L4 7.8L12 3.8Z" fill="currentColor" fillOpacity={0.18} />
      <path d="M4 12.1L12 16.1L20 12.1" />
      <path d="M4 16.2L12 20.2L20 16.2" />
    </SvgIcon>
  )
}

const DEFAULT_T = createFallbackTranslator('en')

const TABS: readonly {
  readonly key: PanelTabKey
  readonly labelKey: MagicMemoryLocaleKey
  readonly icon?: React.ReactNode
  readonly count?: (ov: MagicMemoryOverview) => number | undefined
}[] = [
  { key: 'memories', labelKey: 'nav.memories', count: ov => ov.activeMemoryCount + ov.globalProfileCount },
  { key: 'episodes', labelKey: 'nav.episodes', count: ov => ov.episodeCount },
  {
    key: 'ops',
    labelKey: 'nav.ops',
    count: ov => {
      const n = ov.dreamerTasks.reduce((sum, task) => sum + task.backlogCount, 0) + (ov.queueStats?.pending ?? 0)
      return n > 0 ? n : undefined
    },
  },
  { key: 'settings', labelKey: 'nav.settings', icon: <SettingsIcon size={13} /> },
]

export function MemoryPanel({
  api,
  sessionId,
  initialProjectId,
  t = DEFAULT_T,
  variant = 'sidebar',
  theme,
  styleTarget,
  headerActions,
  bindRefreshCommand,
}: MemoryPanelProps): React.ReactElement {
  const [activeTab, setActiveTab] = useState<PanelTabKey>('memories')
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(initialProjectId)
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [overview, setOverview] = useState<MagicMemoryOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshToken, setRefreshToken] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => { ensureMagicMemoryStyles(styleTarget) }, [styleTarget])
  useEffect(() => { if (initialProjectId) setSelectedProjectId(initialProjectId) }, [initialProjectId])

  const triggerRefresh = useCallback(() => setRefreshToken(n => n + 1), [])
  useEffect(() => (bindRefreshCommand ? bindRefreshCommand(triggerRefresh) : undefined), [bindRefreshCommand, triggerRefresh])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    api.getOverview({ projectId: selectedProjectId, sessionId }, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        setOverview(res.overview)
        setProjects(res.projects)
        setError(null)
        if (!selectedProjectId && res.overview.project?.projectId) setSelectedProjectId(res.overview.project.projectId)
      })
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [api, selectedProjectId, sessionId, refreshToken])

  const handleError = useCallback((msg: string) => setError(msg), [])
  const handleNotice = useCallback((msg: string) => { setNotice(msg); setError(null) }, [])
  const activeProjectId = selectedProjectId ?? overview?.project?.projectId ?? ''
  const shared = { api, projectId: activeProjectId, t, refreshToken, onMutated: triggerRefresh, onError: handleError, onNotice: handleNotice }

  const panel = (
    <div className="dmm-root" data-testid="magic-memory-panel" data-variant={variant} data-dmm-theme={theme}>
      <header className="dmm-header">
        <div className="dmm-title-block">
          <div className="dmm-title-group">
            <span className="dmm-title-icon"><MagicMemoryIcon size={variant === 'page' ? 17 : 15} /></span>
            <span className="dmm-title">{t('tab.title')}</span>
          </div>
          {variant === 'page' && <p className="dmm-subtitle">{t('header.subtitle')}</p>}
        </div>

        <div className="dmm-header-controls">
          {projects.length > 0 && (
            <select
              name="project"
              className="dmm-select dmm-select-compact"
              aria-label={t('header.project')}
              value={activeProjectId}
              onChange={e => setSelectedProjectId(e.target.value)}
            >
              {projects.map(p => (
                <option
                  key={p.projectId}
                  value={p.projectId}
                  title={p.projectId === GLOBAL_PROJECT_ID ? t('header.globalProjectSublabel') : p.canonicalRoot || undefined}
                >
                  {p.displayName}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="dmm-btn" disabled={loading} onClick={triggerRefresh}>
            <RefreshIcon size={13} spinning={loading} />
            <span>{loading ? t('header.loading') : t('header.refresh')}</span>
          </button>
          {headerActions}
        </div>
      </header>

      <nav className="dmm-tabs" role="tablist" aria-label={t('nav.ariaLabel')}>
        {TABS.map(tab => {
          const badge = overview && tab.count ? tab.count(overview) : undefined
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              className="dmm-tab"
              aria-selected={activeTab === tab.key}
              onClick={() => setActiveTab(tab.key)}
            >
              {tab.icon}
              <span>{t(tab.labelKey)}</span>
              {badge !== undefined && <span className="dmm-tab-count">{badge}</span>}
            </button>
          )
        })}
      </nav>

      {error && (
        <div className="dmm-banner dmm-banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setError(null)} aria-label={t('common.dismiss')}>
            <CloseIcon size={13} />
          </button>
        </div>
      )}

      {notice && !error && (
        <div className="dmm-banner dmm-banner-info" role="status">
          <span>{notice}</span>
          <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setNotice(null)} aria-label={t('common.dismiss')}>
            <CloseIcon size={13} />
          </button>
        </div>
      )}

      <main className="dmm-body">
        {!overview && loading ? (
          <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
        ) : activeTab === 'memories' ? (
          <MemoriesTab {...shared} sessionId={sessionId} />
        ) : activeTab === 'episodes' ? (
          <EpisodesTab {...shared} sessionId={sessionId} />
        ) : activeTab === 'settings' ? (
          <SettingsTab {...shared} />
        ) : overview ? (
          <OpsTab {...shared} overview={overview} />
        ) : (
          <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
        )}
      </main>
    </div>
  )

  return variant === 'page' ? <div className="dmm-page" data-dmm-theme={theme}>{panel}</div> : panel
}
