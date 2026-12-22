import React, { useEffect, useRef, useState } from 'react'
import {
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  PROJECT_MEMORY_CATEGORIES,
  type ConflictResolutionAction,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStatus,
  type UnifiedSearchHit,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import { MemoryHistoryModal } from './MemoryHistoryModal.js'
import {
  AlertTriangleIcon,
  CategoryDot,
  CheckMiniIcon,
  CloseIcon,
  HarnessBadge,
  LayersEmptyIcon,
  SearchIcon,
  Segmented,
  formatShortTime,
  getCategoryLabel,
  getSearchSourceLabel,
  getSourceKindLabel,
  getVerificationLabel,
  useAsyncData,
} from './ui-helpers.js'

export interface MemoriesTabProps {
  api: MagicMemoryApi
  projectId: string
  sessionId?: string
  t: TranslateFn
  refreshToken: number
  onMutated: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

interface EditorState {
  mode: 'create' | 'edit'
  id?: number
  projectId?: string
  scope: MemoryScope
  category: MemoryCategory
  importance: number
  pinned: boolean
  content: string
}

interface SearchResultState {
  readonly hits: readonly UnifiedSearchHit[]
  readonly usedVectorSearch: boolean
  readonly totalCandidates: number
  readonly suppressedCount: number
  readonly allProjects: boolean
}

type SearchScopeMode = 'project' | 'all'

function renderVerificationStatus(state: string, t: TranslateFn): React.ReactElement {
  const label = getVerificationLabel(t, state)
  if (state === 'verified') return <span className="dmm-status-inline"><CheckMiniIcon size={12} /><span>{label}</span></span>
  if (state === 'stale') return <span className="dmm-badge dmm-badge-warn">{label}</span>
  if (state === 'conflict') return <span className="dmm-badge dmm-badge-danger">{label}</span>
  return <span className="dmm-id-tag">{label}</span>
}

export function MemoriesTab({
  api, projectId, sessionId, t, refreshToken, onMutated, onError, onNotice,
}: MemoriesTabProps): React.ReactElement {
  const [scope, setScope] = useState<'all' | 'project' | 'global'>('all')
  const [status, setStatus] = useState<MemoryStatus>('active')
  const [category, setCategory] = useState<MemoryCategory | 'ALL'>('ALL')
  const [needsReviewOnly, setNeedsReviewOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [searchScope, setSearchScope] = useState<SearchScopeMode>('project')
  const [searchResult, setSearchResult] = useState<SearchResultState | null>(null)
  const [searching, setSearching] = useState(false)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [historyTarget, setHistoryTarget] = useState<{ id: number; projectId: string } | null>(null)
  const [busyMemoryId, setBusyMemoryId] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const contentRef = useRef<HTMLTextAreaElement | null>(null)
  const editorRestoreFocusRef = useRef<HTMLElement | null>(null)
  const editorWasOpenRef = useRef(false)

  const isGlobalProject = projectId === GLOBAL_PROJECT_ID
  const hasActiveFilter = scope !== 'all' || status !== 'active' || category !== 'ALL' || needsReviewOnly
  const canQuery = projectId.length > 0

  useEffect(() => { setSearchResult(null) }, [projectId])

  const { data: listData, loading } = useAsyncData(
    signal => api.listMemories({
      projectId,
      scope,
      status,
      category: category === 'ALL' ? undefined : category,
      verificationState: needsReviewOnly ? 'needs_review' : undefined,
      limit: 200,
    }, signal),
    [api, projectId, scope, status, category, needsReviewOnly, refreshToken],
    { enabled: canQuery, onError },
  )
  const memories = listData?.memories ?? []

  const { data: reviewListData } = useAsyncData(
    signal => api.listMemories({
      projectId,
      scope: 'all',
      status: 'active',
      verificationState: 'needs_review',
      limit: 200,
    }, signal),
    [api, projectId, refreshToken],
    { enabled: canQuery },
  )
  const reviewItems = (reviewListData?.memories ?? []).filter(
    m => m.status === 'active' && (m.verificationState === 'conflict' || m.verificationState === 'stale'),
  )
  const needsReviewCount = reviewItems.length
  const hasConflictReview = reviewItems.some(m => m.verificationState === 'conflict')

  useEffect(() => {
    const isOpen = editor !== null
    if (isOpen && !editorWasOpenRef.current) {
      editorRestoreFocusRef.current = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
      contentRef.current?.focus()
    } else if (!isOpen && editorWasOpenRef.current) {
      const target = editorRestoreFocusRef.current
      editorRestoreFocusRef.current = null
      if (target && typeof target.focus === 'function' && target.isConnected) {
        target.focus()
      }
    }
    editorWasOpenRef.current = isOpen
  }, [editor])

  useEffect(() => {
    if (!editor) return
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setEditor(null) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editor])

  const resetFilters = () => {
    setScope('all')
    setStatus('active')
    setCategory('ALL')
    setNeedsReviewOnly(false)
  }

  const runSearch = async (e?: React.FormEvent, scopeOverride?: SearchScopeMode) => {
    e?.preventDefault()
    const trimmed = query.trim()
    if (!trimmed) { setSearchResult(null); return }
    const effectiveScope = scopeOverride ?? searchScope
    const effectiveAllProjects = effectiveScope === 'all'
    setSearching(true)
    try {
      const res = await api.searchMemories({
        projectId,
        allProjects: effectiveAllProjects,
        sessionId,
        query: trimmed,
        categories: category === 'ALL' ? undefined : [category],
        limit: 25,
      })
      setSearchResult({
        hits: [...res.hits],
        usedVectorSearch: res.usedVectorSearch,
        totalCandidates: res.totalCandidates,
        suppressedCount: res.suppressedCount,
        allProjects: effectiveAllProjects,
      })
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setSearching(false)
    }
  }

  const handleSearchScopeChange = (nextScope: SearchScopeMode) => {
    setSearchScope(nextScope)
    if (searchResult !== null && query.trim().length > 0) {
      void runSearch(undefined, nextScope)
    }
  }

  const openCreateModal = () => {
    const defaultGlobal = isGlobalProject || scope === 'global'
    setEditor({
      mode: 'create',
      projectId,
      scope: defaultGlobal ? 'global' : 'project',
      category: defaultGlobal ? 'USER_PROFILE' : category === 'ALL' || category === 'USER_PROFILE' ? 'PROJECT_RULES' : category,
      importance: 65,
      pinned: false,
      content: '',
    })
  }

  const openEditModal = (mem: MemoryRecord) =>
    setEditor({
      mode: 'edit',
      id: mem.id,
      projectId: mem.projectId,
      scope: mem.scope,
      category: mem.category,
      importance: mem.importance,
      pinned: mem.pinned,
      content: mem.content,
    })

  const openEditFromHit = async (hit: UnifiedSearchHit) => {
    const cached = memories.find(m => m.id === hit.id)
    if (cached) {
      openEditModal(cached)
      return
    }
    setBusyMemoryId(hit.id)
    try {
      const res = await api.getMemoryHistory({ id: hit.id, limit: 1 })
      openEditModal(res.memory)
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    const text = editor?.content.trim()
    if (!editor || !text) return
    setSaving(true)
    try {
      const targetCategory = editor.scope === 'global' ? 'USER_PROFILE' : editor.category
      const targetProjectId = editor.projectId || projectId
      if (editor.mode === 'create') {
        const res = await api.createMemory({
          projectId: targetProjectId, sessionId, scope: editor.scope, category: targetCategory,
          importance: editor.importance, pinned: editor.pinned, content: text,
        })
        onNotice(res.action === 'deduplicated' ? t('memories.dedupedNotice', { id: res.memory.id }) : t('memories.savedNotice', { id: res.memory.id }))
      } else if (editor.id !== undefined) {
        await api.updateMemory({
          projectId: targetProjectId,
          id: editor.id,
          category: targetCategory,
          importance: editor.importance,
          pinned: editor.pinned,
          content: text,
        })
        onNotice(t('memories.updatedNotice', { id: editor.id }))
      }
      setEditor(null)
      onMutated()
      if (searchResult !== null && query.trim().length > 0) {
        void runSearch()
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const mutate = async (fn: () => Promise<void>, memId?: number) => {
    if (memId !== undefined) setBusyMemoryId(memId)
    try {
      await fn()
      onMutated()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      if (memId !== undefined) setBusyMemoryId(null)
    }
  }

  const handleArchiveHit = (hit: UnifiedSearchHit) => {
    void mutate(async () => {
      await api.archiveMemory({ projectId: hit.projectId || projectId, id: hit.id })
      onNotice(t('memories.archivedNotice', { id: hit.id }))
      setSearchResult(cur => (cur ? { ...cur, hits: cur.hits.filter(h => !(h.source === 'memory' && h.id === hit.id)) } : cur))
    }, hit.id)
  }

  const handleResolveConflict = (mem: MemoryRecord, resolution: ConflictResolutionAction) => {
    void mutate(async () => {
      await api.resolveConflict({ id: mem.id, resolution, projectId })
      onNotice(t('memories.conflictResolvedNotice', { id: mem.id }))
    }, mem.id)
  }

  const modalScopeOptions: readonly { value: MemoryScope; label: string }[] = isGlobalProject
    ? [{ value: 'global', label: t('memories.scopeGlobal') }]
    : [{ value: 'project', label: t('memories.scopeProject') }, { value: 'global', label: t('memories.scopeGlobal') }]

  return (
    <div className="dmm-stack">
      <div className="dmm-filter-bar">
        <form className="dmm-search-bar" onSubmit={e => void runSearch(e)}>
          <div className="dmm-search-wrap">
            <span className="dmm-search-icon"><SearchIcon size={15} /></span>
            <input
              type="search"
              className="dmm-input"
              aria-label={t('memories.search')}
              placeholder={searchScope === 'all' ? t('memories.searchAllProjectsPlaceholder') : t('memories.searchPlaceholder')}
              value={query}
              onChange={e => { setQuery(e.target.value); if (!e.target.value.trim()) setSearchResult(null) }}
            />
            <button type="submit" className="dmm-search-submit" disabled={searching}>{t('memories.search')}</button>
          </div>
          <div className="dmm-search-actions">
            <Segmented
              ariaLabel={t('memories.searchScopeAria')}
              testId="search-scope-toggle"
              value={searchScope}
              options={[
                { value: 'project', label: t('memories.searchScopeProject') },
                { value: 'all', label: t('memories.searchScopeAll') },
              ]}
              onChange={handleSearchScopeChange}
            />
            {searchResult !== null && (
              <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => { setQuery(''); setSearchResult(null) }}>
                {t('memories.clear')}
              </button>
            )}
            <button type="button" className="dmm-btn dmm-btn-primary" onClick={openCreateModal}>+ {t('memories.add')}</button>
          </div>
        </form>

        <div className="dmm-filter-strip">
          <div className="dmm-chips" role="group" aria-label={t('memories.categoryFilter')}>
            <button
              type="button"
              className="dmm-chip"
              data-active={category === 'ALL'}
              aria-pressed={category === 'ALL'}
              onClick={() => setCategory('ALL')}
            >
              {t('memories.allCategories')}
            </button>
            {MEMORY_CATEGORIES.map(cat => (
              <button
                key={cat}
                type="button"
                className="dmm-chip"
                data-active={category === cat}
                aria-pressed={category === cat}
                title={cat}
                onClick={() => setCategory(cat)}
              >
                <CategoryDot category={cat} />
                <span>{getCategoryLabel(t, cat)}</span>
              </button>
            ))}
          </div>

          <div className="dmm-row" style={{ gap: 6 }}>
            <Segmented
              ariaLabel={t('memories.scopeFilter')}
              value={scope}
              options={[
                { value: 'all', label: t('memories.scopeAll') },
                { value: 'project', label: t('memories.scopeProject') },
                { value: 'global', label: t('memories.scopeGlobal') },
              ]}
              onChange={setScope}
            />
            <Segmented
              ariaLabel={t('memories.statusFilter')}
              value={status}
              options={[
                { value: 'active', label: t('memories.statusActive') },
                { value: 'archived', label: t('memories.statusArchived') },
                { value: 'superseded', label: t('memories.statusSuperseded') },
              ]}
              onChange={next => {
                setStatus(next)
                if (next !== 'active') setNeedsReviewOnly(false)
              }}
            />
            <button
              type="button"
              className="dmm-review-toggle"
              data-testid="needs-review-toggle"
              data-active={needsReviewOnly}
              data-severity={hasConflictReview ? 'conflict' : needsReviewCount > 0 ? 'stale' : 'none'}
              aria-pressed={needsReviewOnly}
              aria-label={t('memories.needsReviewAria')}
              onClick={() => {
                const next = !needsReviewOnly
                setNeedsReviewOnly(next)
                if (next && status !== 'active') setStatus('active')
              }}
            >
              <span>{t('memories.needsReview')}</span>
              <span className="dmm-review-count" data-testid="needs-review-count">{needsReviewCount}</span>
            </button>
          </div>
        </div>
      </div>

      {searchResult !== null ? (
        <div className="dmm-stack" data-testid="search-results-section">
          <div className="dmm-section-head">
            <h3 className="dmm-section-title">{t('memories.searchResults', { count: searchResult.hits.length })}</h3>
            <div className="dmm-row">
              {searchResult.allProjects && (
                <span className="dmm-badge dmm-badge-accent" data-testid="search-all-projects-badge">
                  {t('memories.allProjectsBadge')}
                </span>
              )}
              <span className="dmm-badge">{searchResult.usedVectorSearch ? t('memories.vectorActive') : t('memories.ftsOnly')}</span>
            </div>
          </div>
          {searchResult.hits.length === 0 ? (
            <div className="dmm-empty">
              <div className="dmm-empty-icon"><SearchIcon size={18} /></div>
              <p className="dmm-empty-desc">{t('memories.emptyFiltered')}</p>
            </div>
          ) : (
            searchResult.hits.map(hit => {
              const isBusy = hit.source === 'memory' && busyMemoryId === hit.id
              return (
                <article key={`${hit.source}-${hit.id}`} className="dmm-card" data-testid={`search-hit-${hit.source}-${hit.id}`}>
                  <div className="dmm-row-between">
                    <div className="dmm-row">
                      <span className="dmm-badge dmm-badge-accent">{getSearchSourceLabel(t, hit.source)}</span>
                      <span className="dmm-id-tag">#{hit.id}</span>
                      {hit.category && (
                        <span className="dmm-cat-tag" title={hit.category}>
                          <CategoryDot category={hit.category} />
                          <span>{getCategoryLabel(t, hit.category)}</span>
                        </span>
                      )}
                      <HarnessBadge harness={hit.sourceHarness} t={t} />
                      {hit.projectName && <span className="dmm-badge">{hit.projectName}</span>}
                      {hit.verificationState && renderVerificationStatus(hit.verificationState, t)}
                    </div>
                    <div className="dmm-row" style={{ gap: 6 }}>
                      <span className="dmm-id-tag">{t('memories.score', { score: hit.score.toFixed(2) })}</span>
                      {hit.source === 'memory' && (
                        <div className="dmm-card-actions">
                          <button
                            type="button"
                            className="dmm-btn dmm-btn-ghost"
                            disabled={isBusy}
                            onClick={() => setHistoryTarget({ id: hit.id, projectId: hit.projectId || projectId })}
                          >
                            {t('memories.history')}
                          </button>
                          <button
                            type="button"
                            className="dmm-btn dmm-btn-ghost"
                            disabled={isBusy}
                            onClick={() => void openEditFromHit(hit)}
                          >
                            {t('memories.edit')}
                          </button>
                          <button
                            type="button"
                            className="dmm-btn dmm-btn-ghost dmm-btn-danger"
                            disabled={isBusy}
                            onClick={() => handleArchiveHit(hit)}
                          >
                            {t('memories.archive')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="dmm-card-content">{hit.content}</div>
                  <details className="dmm-score-details" data-testid={`search-hit-breakdown-${hit.source}-${hit.id}`}>
                    <summary className="dmm-score-summary">{t('memories.whyMatched')}</summary>
                    <div className="dmm-score-grid">
                      <span className="dmm-badge dmm-badge-mono">{t('memories.breakdownBm25', { score: hit.bm25Score.toFixed(3) })}</span>
                      <span className="dmm-badge dmm-badge-mono">{t('memories.breakdownLexical', { score: hit.lexicalScore.toFixed(3) })}</span>
                      <span className="dmm-badge dmm-badge-mono">
                        {t('memories.breakdownVector', { score: hit.vectorScore !== null ? hit.vectorScore.toFixed(3) : t('common.emptyDash') })}
                      </span>
                      <span className="dmm-badge dmm-badge-mono">
                        {t('memories.breakdownDecision', { score: hit.decisionScore !== undefined ? hit.decisionScore.toFixed(3) : t('common.emptyDash') })}
                      </span>
                      <span className="dmm-badge dmm-badge-mono">
                        {t('memories.breakdownCandidates', {
                          total: searchResult.totalCandidates,
                          suppressed: searchResult.suppressedCount,
                        })}
                      </span>
                    </div>
                  </details>
                </article>
              )
            })
          )}
        </div>
      ) : loading && memories.length === 0 ? (
        <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
      ) : memories.length === 0 ? (
        <div className="dmm-empty">
          <div className="dmm-empty-icon"><LayersEmptyIcon size={20} /></div>
          <h3 className="dmm-empty-title">{hasActiveFilter ? t('memories.emptyFiltered') : t('memories.emptyTitle')}</h3>
          {!hasActiveFilter && <p className="dmm-empty-desc">{t('memories.empty')}</p>}
          <button type="button" className="dmm-btn" onClick={hasActiveFilter ? resetFilters : openCreateModal}>
            {hasActiveFilter ? t('memories.resetFilters') : t('memories.add')}
          </button>
        </div>
      ) : (
        <div className="dmm-stack">
          {memories.map(mem => {
            const isSuperseded = mem.status === 'superseded' || mem.supersededById !== null
            const isBusy = busyMemoryId === mem.id
            return (
              <article key={mem.id} className="dmm-card" data-memory-id={mem.id}>
                <div className="dmm-row-between">
                  <div className="dmm-row" style={{ gap: 8 }}>
                    <span className="dmm-cat-tag" title={mem.category}>
                      <CategoryDot category={mem.category} />
                      <span>{getCategoryLabel(t, mem.category)}</span>
                    </span>
                    <span className="dmm-id-tag">#{mem.id}</span>
                    <HarnessBadge harness={mem.sourceHarness} t={t} />
                    {mem.pinned && <span className="dmm-badge dmm-badge-accent">{t('memories.pinnedBadge')}</span>}
                    {mem.supersededById !== null && (
                      <span className="dmm-badge dmm-badge-warn">
                        {t('memories.supersededByBadge', { id: mem.supersededById })}
                      </span>
                    )}
                    {renderVerificationStatus(mem.verificationState, t)}
                  </div>
                  <div className="dmm-card-actions">
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-ghost"
                      onClick={() => setHistoryTarget({ id: mem.id, projectId: mem.projectId || projectId })}
                    >
                      {t('memories.history')}
                    </button>
                    {!isSuperseded && (
                      <>
                        <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => openEditModal(mem)}>{t('memories.edit')}</button>
                        <button
                          type="button"
                          className="dmm-btn dmm-btn-ghost"
                          disabled={isBusy}
                          onClick={() => void mutate(async () => { await api.updateMemory({ projectId, id: mem.id, pinned: !mem.pinned }) }, mem.id)}
                        >
                          {mem.pinned ? t('memories.unpin') : t('memories.pin')}
                        </button>
                      </>
                    )}
                    {isSuperseded ? (
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-ghost"
                        disabled={isBusy}
                        onClick={() => void mutate(async () => {
                          await api.unmergeMemory({ id: mem.id, projectId })
                          onNotice(t('memories.unmergedNotice', { id: mem.id }))
                        }, mem.id)}
                      >
                        {t('memories.unmerge')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`dmm-btn dmm-btn-ghost ${mem.status === 'active' ? 'dmm-btn-danger' : ''}`}
                        disabled={isBusy}
                        onClick={() => void mutate(async () => {
                          if (mem.status === 'active') {
                            await api.archiveMemory({ projectId, id: mem.id })
                            onNotice(t('memories.archivedNotice', { id: mem.id }))
                          } else {
                            await api.restoreMemory({ projectId, id: mem.id })
                            onNotice(t('memories.restoredNotice', { id: mem.id }))
                          }
                        }, mem.id)}
                      >
                        {mem.status === 'active' ? t('memories.archive') : t('memories.restore')}
                      </button>
                    )}
                  </div>
                </div>
                <div className="dmm-card-content">{mem.content}</div>
                <div className="dmm-meta">
                  <span>{t('memories.importance', { value: mem.importance })}</span>
                  <span>{t('memories.retrievals', { count: mem.retrievalCount })}</span>
                  <span>{getSourceKindLabel(t, mem.sourceKind)}</span>
                  <span>{t('memories.updatedAt', { time: formatShortTime(mem.updatedAt, t) })}</span>
                  {mem.backingFiles.slice(0, 4).map(file => <span key={file} className="dmm-meta-files">{file}</span>)}
                </div>
                {mem.status === 'active' && mem.verificationState === 'conflict' && (
                  <div className="dmm-conflict-bar" data-testid={`memory-conflict-bar-${mem.id}`}>
                    <div className="dmm-row-between">
                      <span className="dmm-conflict-title">
                        <AlertTriangleIcon size={13} />
                        <span>
                          {mem.conflictWithId != null
                            ? t('memories.conflictWithTitle', { id: mem.conflictWithId })
                            : t('memories.conflictTitle')}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                        onClick={() => setHistoryTarget({ id: mem.id, projectId: mem.projectId || projectId })}
                      >
                        {t('memories.compareHistory')}
                      </button>
                    </div>
                    {mem.conflictReason && <div className="dmm-conflict-reason">{mem.conflictReason}</div>}
                    <div className="dmm-conflict-actions">
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm dmm-btn-primary"
                        disabled={isBusy}
                        onClick={() => handleResolveConflict(mem, 'keep_current')}
                      >
                        {t('memories.conflictKeepCurrent')}
                      </button>
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm dmm-btn-danger"
                        disabled={isBusy}
                        onClick={() => handleResolveConflict(mem, 'archive_current')}
                      >
                        {t('memories.conflictArchiveCurrent')}
                      </button>
                      {mem.conflictWithId != null && (
                        <button
                          type="button"
                          className="dmm-btn dmm-btn-sm"
                          disabled={isBusy}
                          onClick={() => handleResolveConflict(mem, 'keep_counterpart')}
                        >
                          {t('memories.conflictKeepCounterpart', { id: mem.conflictWithId })}
                        </button>
                      )}
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm"
                        disabled={isBusy}
                        onClick={() => handleResolveConflict(mem, 'mark_verified')}
                      >
                        {t('memories.conflictMarkVerified')}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}

      {historyTarget !== null && (
        <MemoryHistoryModal
          api={api}
          memoryId={historyTarget.id}
          projectId={historyTarget.projectId}
          t={t}
          onClose={() => setHistoryTarget(null)}
          onMutated={() => {
            onMutated()
            if (searchResult !== null && query.trim().length > 0) void runSearch()
          }}
          onError={onError}
          onNotice={onNotice}
        />
      )}

      {editor && (
        <div
          className="dmm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={editor.mode === 'create' ? t('modal.createTitle') : t('modal.editTitle', { id: editor.id })}
          onClick={e => { if (e.target === e.currentTarget) setEditor(null) }}
        >
          <form className="dmm-modal" onSubmit={e => void handleSave(e)}>
            <div className="dmm-row-between">
              <span className="dmm-modal-title">
                {editor.mode === 'create' ? t('modal.createTitle') : t('modal.editTitle', { id: editor.id })}
              </span>
              <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setEditor(null)} aria-label={t('common.close')}>
                <CloseIcon size={14} />
              </button>
            </div>

            <div className="dmm-field-row">
              {editor.mode === 'create' && (
                <div className="dmm-field">
                  <span className="dmm-label">{t('modal.scope')}</span>
                  <Segmented
                    ariaLabel={t('modal.scope')}
                    value={editor.scope}
                    options={modalScopeOptions}
                    onChange={opt => setEditor({ ...editor, scope: opt, category: opt === 'global' ? 'USER_PROFILE' : 'PROJECT_RULES' })}
                  />
                </div>
              )}
              {editor.scope !== 'global' && (
                <div className="dmm-field">
                  <label className="dmm-label" htmlFor="dmm-category">{t('modal.category')}</label>
                  <select id="dmm-category" name="category" className="dmm-select" value={editor.category} onChange={e => setEditor({ ...editor, category: e.target.value as MemoryCategory })}>
                    {PROJECT_MEMORY_CATEGORIES.map(cat => <option key={cat} value={cat}>{getCategoryLabel(t, cat)}</option>)}
                  </select>
                </div>
              )}
            </div>

            <div className="dmm-field">
              <div className="dmm-row-between">
                <label className="dmm-label" htmlFor="dmm-importance">{t('modal.importance')}</label>
                <span className="dmm-badge dmm-badge-mono">{editor.importance}</span>
              </div>
              <input id="dmm-importance" className="dmm-range" type="range" min={1} max={100} value={editor.importance} onChange={e => setEditor({ ...editor, importance: Number(e.target.value) })} />
            </div>

            <label className="dmm-checkbox">
              <input type="checkbox" checked={editor.pinned} onChange={e => setEditor({ ...editor, pinned: e.target.checked })} />
              <span>{t('modal.pinLabel')}</span>
            </label>

            <div className="dmm-field">
              <label className="dmm-label" htmlFor="dmm-content">{t('modal.content')}</label>
              <textarea
                ref={contentRef}
                id="dmm-content"
                className="dmm-textarea"
                rows={4}
                required
                placeholder={t('modal.contentPlaceholder')}
                value={editor.content}
                onChange={e => setEditor({ ...editor, content: e.target.value })}
              />
            </div>

            <div className="dmm-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="dmm-btn" onClick={() => setEditor(null)}>{t('modal.cancel')}</button>
              <button type="submit" className="dmm-btn dmm-btn-primary" disabled={saving || !editor.content.trim()}>{t('modal.save')}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
