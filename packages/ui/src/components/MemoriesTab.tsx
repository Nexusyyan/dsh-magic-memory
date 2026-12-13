import React, { useEffect, useState } from 'react'
import {
  GLOBAL_PROJECT_ID,
  MEMORY_CATEGORIES,
  PROJECT_MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStatus,
  type UnifiedSearchHit,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import {
  CategoryDot,
  CheckMiniIcon,
  CloseIcon,
  HarnessBadge,
  LayersEmptyIcon,
  SearchIcon,
  Segmented,
  getCategoryLabel,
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
  scope: MemoryScope
  category: MemoryCategory
  importance: number
  pinned: boolean
  content: string
}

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
  const [query, setQuery] = useState('')
  const [searchHits, setSearchHits] = useState<UnifiedSearchHit[] | null>(null)
  const [searchUsedVector, setSearchUsedVector] = useState(false)
  const [searching, setSearching] = useState(false)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [saving, setSaving] = useState(false)

  const isGlobalProject = projectId === GLOBAL_PROJECT_ID
  const hasActiveFilter = scope !== 'all' || status !== 'active' || category !== 'ALL'

  useEffect(() => { setSearchHits(null) }, [projectId])

  const { data: listData, loading } = useAsyncData(
    signal => api.listMemories({ projectId, scope, status, category: category === 'ALL' ? undefined : category, limit: 200 }, signal),
    [api, projectId, scope, status, category, refreshToken],
    onError,
  )
  const memories = listData?.memories ?? []

  useEffect(() => {
    if (!editor) return
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setEditor(null) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editor])

  const resetFilters = () => { setScope('all'); setStatus('active'); setCategory('ALL') }

  const runSearch = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const trimmed = query.trim()
    if (!trimmed) { setSearchHits(null); return }
    setSearching(true)
    try {
      const res = await api.searchMemories({
        projectId, allProjects: isGlobalProject, sessionId, query: trimmed,
        categories: category === 'ALL' ? undefined : [category], limit: 25,
      })
      setSearchHits([...res.hits])
      setSearchUsedVector(res.usedVectorSearch)
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setSearching(false)
    }
  }

  const openCreateModal = () => {
    const defaultGlobal = isGlobalProject || scope === 'global'
    setEditor({
      mode: 'create',
      scope: defaultGlobal ? 'global' : 'project',
      category: defaultGlobal ? 'USER_PROFILE' : category === 'ALL' || category === 'USER_PROFILE' ? 'PROJECT_RULES' : category,
      importance: 65,
      pinned: false,
      content: '',
    })
  }

  const openEditModal = (mem: MemoryRecord) =>
    setEditor({ mode: 'edit', id: mem.id, scope: mem.scope, category: mem.category, importance: mem.importance, pinned: mem.pinned, content: mem.content })

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    const text = editor?.content.trim()
    if (!editor || !text) return
    setSaving(true)
    try {
      const targetCategory = editor.scope === 'global' ? 'USER_PROFILE' : editor.category
      if (editor.mode === 'create') {
        const res = await api.createMemory({
          projectId, sessionId, scope: editor.scope, category: targetCategory,
          importance: editor.importance, pinned: editor.pinned, content: text,
        })
        onNotice(res.action === 'deduplicated' ? t('memories.dedupedNotice', { id: res.memory.id }) : t('memories.savedNotice', { id: res.memory.id }))
      } else if (editor.id !== undefined) {
        await api.updateMemory({ projectId, id: editor.id, category: targetCategory, importance: editor.importance, pinned: editor.pinned, content: text })
        onNotice(t('memories.updatedNotice', { id: editor.id }))
      }
      setEditor(null)
      onMutated()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const mutate = async (fn: () => Promise<void>) => {
    try { await fn(); onMutated() } catch (err) { onError(err instanceof Error ? err.message : String(err)) }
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
              placeholder={isGlobalProject ? t('memories.searchAllProjectsPlaceholder') : t('memories.searchPlaceholder')}
              value={query}
              onChange={e => { setQuery(e.target.value); if (!e.target.value.trim()) setSearchHits(null) }}
            />
            <button type="submit" className="dmm-search-submit" disabled={searching}>{t('memories.search')}</button>
          </div>
          {searchHits !== null && (
            <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => { setQuery(''); setSearchHits(null) }}>
              {t('memories.clear')}
            </button>
          )}
          <button type="button" className="dmm-btn dmm-btn-primary" onClick={openCreateModal}>+ {t('memories.add')}</button>
        </form>

        <div className="dmm-filter-strip">
          <div className="dmm-chips" role="group" aria-label={t('memories.categoryFilter')}>
            <button type="button" className="dmm-chip" data-active={category === 'ALL'} onClick={() => setCategory('ALL')}>
              {t('memories.allCategories')}
            </button>
            {MEMORY_CATEGORIES.map(cat => (
              <button key={cat} type="button" className="dmm-chip" data-active={category === cat} title={cat} onClick={() => setCategory(cat)}>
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
              ]}
              onChange={setStatus}
            />
          </div>
        </div>
      </div>

      {searchHits !== null ? (
        <div className="dmm-stack">
          <div className="dmm-section-head">
            <h3 className="dmm-section-title">{t('memories.searchResults', { count: searchHits.length })}</h3>
            <div className="dmm-row">
              {isGlobalProject && <span className="dmm-badge dmm-badge-accent">{t('memories.allProjectsBadge')}</span>}
              <span className="dmm-badge">{searchUsedVector ? t('memories.vectorActive') : t('memories.ftsOnly')}</span>
            </div>
          </div>
          {searchHits.length === 0 ? (
            <div className="dmm-empty">
              <div className="dmm-empty-icon"><SearchIcon size={18} /></div>
              <p className="dmm-empty-desc">{t('memories.emptyFiltered')}</p>
            </div>
          ) : (
            searchHits.map(hit => (
              <div key={`${hit.source}-${hit.id}`} className="dmm-card">
                <div className="dmm-row-between">
                  <div className="dmm-row">
                    <span className="dmm-badge dmm-badge-accent">{hit.source.toUpperCase()}</span>
                    {hit.category && (
                      <span className="dmm-cat-tag" title={hit.category}>
                        <CategoryDot category={hit.category} />
                        <span>{getCategoryLabel(t, hit.category)}</span>
                      </span>
                    )}
                    <HarnessBadge harness={hit.sourceHarness} t={t} />
                    {hit.projectName && <span className="dmm-badge">{hit.projectName}</span>}
                  </div>
                  <span className="dmm-id-tag">{t('memories.score', { score: hit.score.toFixed(2) })}</span>
                </div>
                <div className="dmm-card-content">{hit.content}</div>
              </div>
            ))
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
          {memories.map(mem => (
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
                  {renderVerificationStatus(mem.verificationState, t)}
                </div>
                <div className="dmm-card-actions">
                  <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => openEditModal(mem)}>{t('memories.edit')}</button>
                  <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => void mutate(async () => { await api.updateMemory({ projectId, id: mem.id, pinned: !mem.pinned }) })}>
                    {mem.pinned ? t('memories.unpin') : t('memories.pin')}
                  </button>
                  <button
                    type="button"
                    className={`dmm-btn dmm-btn-ghost ${mem.status === 'active' ? 'dmm-btn-danger' : ''}`}
                    onClick={() => void mutate(async () => {
                      if (mem.status === 'active') {
                        await api.archiveMemory({ projectId, id: mem.id })
                        onNotice(t('memories.archivedNotice', { id: mem.id }))
                      } else {
                        await api.restoreMemory({ projectId, id: mem.id })
                        onNotice(t('memories.restoredNotice', { id: mem.id }))
                      }
                    })}
                  >
                    {mem.status === 'active' ? t('memories.archive') : t('memories.restore')}
                  </button>
                </div>
              </div>
              <div className="dmm-card-content">{mem.content}</div>
              <div className="dmm-meta">
                <span>{t('memories.importance', { value: mem.importance })}</span>
                <span>{t('memories.retrievals', { count: mem.retrievalCount })}</span>
                <span>{getSourceKindLabel(t, mem.sourceKind)}</span>
                {mem.backingFiles.slice(0, 4).map(file => <span key={file} className="dmm-meta-files">{file}</span>)}
              </div>
            </article>
          ))}
        </div>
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
              <textarea id="dmm-content" className="dmm-textarea" rows={4} required placeholder={t('modal.contentPlaceholder')} value={editor.content} onChange={e => setEditor({ ...editor, content: e.target.value })} />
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
