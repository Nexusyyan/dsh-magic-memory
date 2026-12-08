import React, { useCallback, useEffect, useState } from 'react'
import { GLOBAL_PROJECT_ID, type MagicMemoryOverview, type ProjectRecord } from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import { createFallbackTranslator, type TranslateFn } from '../locales.js'
import { ensureMagicMemoryStyles } from '../styles.js'
import { DreamerTab } from './DreamerTab.js'
import { EpisodesNotesTab } from './EpisodesNotesTab.js'
import { MemoriesTab } from './MemoriesTab.js'
import { SelectMenu } from './SelectMenu.js'
import { SettingsTab } from './SettingsTab.js'
import { TelemetryTab } from './TelemetryTab.js'
import { FolderMiniIcon, RefreshIcon, SettingsIcon } from './ui-helpers.js'

export type PanelTabKey = 'memories' | 'episodes' | 'dreamer' | 'telemetry' | 'settings'

export interface MemoryPanelProps {
  api: MagicMemoryApi
  sessionId?: string
  initialProjectId?: string
  t?: TranslateFn
  variant?: 'sidebar' | 'page'
  theme?: 'light' | 'dark'
  styleTarget?: Document | ShadowRoot
  bindRefreshCommand?: (refresh: () => void) => () => void
}

export function MagicMemoryIcon({ size = 16, className }: { size?: number; className?: string }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 3.8L20 7.8L12 11.8L4 7.8L12 3.8Z" fill="currentColor" fillOpacity={0.18} />
      <path d="M4 12.1L12 16.1L20 12.1" />
      <path d="M4 16.2L12 20.2L20 16.2" />
    </svg>
  )
}

const DEFAULT_T = createFallbackTranslator('en')

export function MemoryPanel({
  api,
  sessionId,
  initialProjectId,
  t = DEFAULT_T,
  variant = 'sidebar',
  theme,
  styleTarget,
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

  useEffect(() => {
    ensureMagicMemoryStyles(styleTarget)
  }, [styleTarget])

  const triggerRefresh = useCallback(() => {
    setRefreshToken(n => n + 1)
  }, [])

  useEffect(() => {
    if (!bindRefreshCommand) return
    return bindRefreshCommand(triggerRefresh)
  }, [bindRefreshCommand, triggerRefresh])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    api
      .getOverview({ projectId: selectedProjectId, sessionId }, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        setOverview(res.overview)
        setProjects(res.projects)
        setError(null)
        if (!selectedProjectId && res.overview.project?.projectId) {
          setSelectedProjectId(res.overview.project.projectId)
        }
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [api, selectedProjectId, sessionId, refreshToken])

  const handleError = useCallback((msg: string) => {
    setError(msg)
  }, [])

  const handleNotice = useCallback((msg: string) => {
    setNotice(msg)
    setError(null)
  }, [])

  const activeProjectId = selectedProjectId ?? overview?.project?.projectId ?? ''

  const panel = (
    <div
      className="dmm-root"
      data-testid="magic-memory-panel"
      data-variant={variant}
      data-dmm-theme={theme}
    >
      <header className="dmm-header">
        <div className="dmm-title-block">
          <div className="dmm-title-group">
            <span className="dmm-title-icon">
              <MagicMemoryIcon size={variant === 'page' ? 17 : 15} />
            </span>
            <span className="dmm-title">{t('tab.title')}</span>
          </div>
          {variant === 'page' && <p className="dmm-subtitle">{t('header.subtitle')}</p>}
        </div>

        <div className="dmm-header-controls">
          {projects.length > 0 && (
            <SelectMenu
              ariaLabel={t('header.project')}
              value={activeProjectId}
              compact
              align="right"
              leadingIcon={<FolderMiniIcon size={13} />}
              options={projects.map(p => ({
                value: p.projectId,
                label: p.displayName,
                sublabel:
                  p.projectId === GLOBAL_PROJECT_ID
                    ? t('header.globalProjectSublabel')
                    : p.canonicalRoot || undefined,
              }))}
              onChange={val => setSelectedProjectId(val)}
            />
          )}
          <button
            type="button"
            className="dmm-btn"
            disabled={loading}
            onClick={triggerRefresh}
          >
            <RefreshIcon size={13} spinning={loading} />
            <span>{loading ? t('header.loading') : t('header.refresh')}</span>
          </button>
        </div>
      </header>

      <nav className="dmm-tabs" role="tablist" aria-label="Magic Memory sections">
        <button
          type="button"
          role="tab"
          className="dmm-tab"
          aria-selected={activeTab === 'memories'}
          onClick={() => setActiveTab('memories')}
        >
          <span>{t('nav.memories')}</span>
          {overview && <span className="dmm-tab-count">{overview.activeMemoryCount + overview.globalProfileCount}</span>}
        </button>

        <button
          type="button"
          role="tab"
          className="dmm-tab"
          aria-selected={activeTab === 'episodes'}
          onClick={() => setActiveTab('episodes')}
        >
          <span>{t('nav.episodesNotes')}</span>
          {overview && <span className="dmm-tab-count">{overview.episodeCount + overview.activeNoteCount}</span>}
        </button>

        <button
          type="button"
          role="tab"
          className="dmm-tab"
          aria-selected={activeTab === 'dreamer'}
          onClick={() => setActiveTab('dreamer')}
        >
          <span>{t('nav.dreamer')}</span>
          {overview && (
            <span className="dmm-tab-count">
              {overview.dreamerTasks.reduce((acc, task) => acc + task.backlogCount, 0)}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          className="dmm-tab"
          aria-selected={activeTab === 'telemetry'}
          onClick={() => setActiveTab('telemetry')}
        >
          <span>{t('nav.telemetry')}</span>
        </button>

        <button
          type="button"
          role="tab"
          className="dmm-tab"
          aria-selected={activeTab === 'settings'}
          onClick={() => setActiveTab('settings')}
        >
          <SettingsIcon size={13} />
          <span>{t('nav.settings')}</span>
        </button>
      </nav>

      {error && (
        <div className="dmm-banner dmm-banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setError(null)} aria-label="Dismiss error">
            ✕
          </button>
        </div>
      )}

      {notice && !error && (
        <div className="dmm-banner dmm-banner-info" role="status">
          <span>{notice}</span>
          <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setNotice(null)} aria-label="Dismiss notice">
            ✕
          </button>
        </div>
      )}

      <main className="dmm-body">
        {!overview && loading ? (
          <div className="dmm-empty">
            <p className="dmm-empty-desc">{t('header.loading')}</p>
          </div>
        ) : activeTab === 'memories' ? (
          <MemoriesTab
            api={api}
            projectId={activeProjectId}
            sessionId={sessionId}
            t={t}
            refreshToken={refreshToken}
            onMutated={triggerRefresh}
            onError={handleError}
            onNotice={handleNotice}
          />
        ) : activeTab === 'episodes' ? (
          <EpisodesNotesTab
            api={api}
            projectId={activeProjectId}
            sessionId={sessionId}
            t={t}
            refreshToken={refreshToken}
            onMutated={triggerRefresh}
            onError={handleError}
            onNotice={handleNotice}
          />
        ) : activeTab === 'dreamer' ? (
          <DreamerTab
            api={api}
            projectId={activeProjectId}
            enabled={overview?.dreamerEnabled ?? false}
            tasks={overview?.dreamerTasks ?? []}
            recentRuns={overview?.recentDreamRuns ?? []}
            t={t}
            onMutated={triggerRefresh}
            onError={handleError}
            onNotice={handleNotice}
          />
        ) : activeTab === 'settings' ? (
          <SettingsTab
            api={api}
            projectId={activeProjectId}
            t={t}
            refreshToken={refreshToken}
            onMutated={triggerRefresh}
            onError={handleError}
            onNotice={handleNotice}
          />
        ) : overview ? (
          <TelemetryTab
            api={api}
            projectId={activeProjectId}
            sessionId={sessionId}
            overview={overview}
            t={t}
            refreshToken={refreshToken}
            onMutated={triggerRefresh}
            onError={handleError}
            onNotice={handleNotice}
          />
        ) : (
          <div className="dmm-empty">
            <p className="dmm-empty-desc">{t('header.loading')}</p>
          </div>
        )}
      </main>
    </div>
  )

  return variant === 'page' ? (
    <div className="dmm-page" data-dmm-theme={theme}>
      {panel}
    </div>
  ) : (
    panel
  )
}
