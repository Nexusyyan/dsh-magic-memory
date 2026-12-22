import React, { useEffect, useRef, useState } from 'react'
import type {
  ConflictResolutionAction,
  MemoryRecord,
  MemoryRevisionRecord,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CategoryDot,
  CloseIcon,
  HarnessBadge,
  HistoryEmptyIcon,
  UndoIcon,
  formatShortTime,
  getCategoryLabel,
  getRevisionOpBadgeClass,
  getRevisionOpLabel,
  getSourceKindLabel,
  useAsyncData,
} from './ui-helpers.js'

export interface DiffSegment {
  readonly type: 'same' | 'del' | 'add'
  readonly text: string
}

interface TaggedSegment {
  readonly type: 'same' | 'del' | 'add' | 'ws-del' | 'ws-add'
  readonly text: string
}

interface MetadataDelta {
  readonly key: string
  readonly label: string
  readonly prev: string
  readonly next: string
}

const TOKEN_SPLIT_RE =
  /(\r?\n|\s+|[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]|[^\s\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]+)/g
const MAX_LCS_CELLS = 120_000
const WS_ONLY_RE = /^\s+$/
const EDGE_WS_RE = /^(\s*)([\s\S]*?)(\s*)$/

function tokenizeForDiff(text: string): string[] {
  if (!text) return []
  return text.match(TOKEN_SPLIT_RE) ?? [text]
}

function tokenizeLines(text: string): string[] {
  if (!text) return []
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [text]
}

function mergeSegments(segments: readonly DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = []
  for (const seg of segments) {
    if (!seg.text) continue
    const prev = out[out.length - 1]
    if (prev && prev.type === seg.type) {
      out[out.length - 1] = { type: prev.type, text: prev.text + seg.text }
    } else {
      out.push(seg)
    }
  }
  return out
}

function normalizeDiffWhitespace(segments: readonly DiffSegment[]): DiffSegment[] {
  const merged = mergeSegments(segments)
  const tagged: TaggedSegment[] = []

  for (const seg of merged) {
    if (!seg.text) continue
    if (seg.type === 'same') {
      tagged.push({ type: 'same', text: seg.text })
      continue
    }
    const wsTag = seg.type === 'del' ? 'ws-del' : 'ws-add'
    if (WS_ONLY_RE.test(seg.text)) {
      tagged.push({ type: wsTag, text: seg.text })
      continue
    }
    const match = EDGE_WS_RE.exec(seg.text)
    if (!match) {
      tagged.push({ type: seg.type, text: seg.text })
      continue
    }
    const leading = match[1] ?? ''
    const core = match[2] ?? ''
    const trailing = match[3] ?? ''
    if (leading) tagged.push({ type: wsTag, text: leading })
    if (core) tagged.push({ type: seg.type, text: core })
    if (trailing) tagged.push({ type: wsTag, text: trailing })
  }

  const normalized: DiffSegment[] = []
  for (let i = 0; i < tagged.length; i += 1) {
    const cur = tagged[i]!
    const next = tagged[i + 1]
    if (cur.type === 'ws-del' && next?.type === 'ws-add') {
      normalized.push({ type: 'same', text: next.text })
      i += 1
      continue
    }
    if (cur.type === 'ws-add' && next?.type === 'ws-del') {
      normalized.push({ type: 'same', text: cur.text })
      i += 1
      continue
    }
    if (cur.type === 'ws-del' || cur.type === 'ws-add') {
      normalized.push({ type: 'same', text: cur.text })
      continue
    }
    normalized.push({ type: cur.type, text: cur.text })
  }

  return mergeSegments(normalized)
}

function lcsTokenDiff(a: readonly string[], b: readonly string[]): DiffSegment[] {
  let start = 0
  let endA = a.length
  let endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start += 1
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const prefixText = start > 0 ? a.slice(0, start).join('') : ''
  const suffixText = endA < a.length ? a.slice(endA).join('') : ''
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const m = midA.length
  const n = midB.length

  const out: DiffSegment[] = []
  if (prefixText) out.push({ type: 'same', text: prefixText })

  if (m === 0 && n > 0) {
    out.push({ type: 'add', text: midB.join('') })
  } else if (n === 0 && m > 0) {
    out.push({ type: 'del', text: midA.join('') })
  } else if (m > 0 && n > 0) {
    if (m * n > MAX_LCS_CELLS) {
      out.push({ type: 'del', text: midA.join('') })
      out.push({ type: 'add', text: midB.join('') })
    } else {
      const cols = n + 1
      const dp = new Uint32Array((m + 1) * cols)
      for (let i = m - 1; i >= 0; i -= 1) {
        const rowOffset = i * cols
        const nextRowOffset = (i + 1) * cols
        const tokA = midA[i]
        for (let j = n - 1; j >= 0; j -= 1) {
          if (tokA === midB[j]) {
            dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1
          } else {
            const down = dp[nextRowOffset + j]!
            const right = dp[rowOffset + j + 1]!
            dp[rowOffset + j] = down >= right ? down : right
          }
        }
      }

      let i = 0
      let j = 0
      while (i < m && j < n) {
        if (midA[i] === midB[j]) {
          out.push({ type: 'same', text: midA[i]! })
          i += 1
          j += 1
        } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
          out.push({ type: 'del', text: midA[i]! })
          i += 1
        } else {
          out.push({ type: 'add', text: midB[j]! })
          j += 1
        }
      }
      while (i < m) {
        out.push({ type: 'del', text: midA[i]! })
        i += 1
      }
      while (j < n) {
        out.push({ type: 'add', text: midB[j]! })
        j += 1
      }
    }
  }

  if (suffixText) out.push({ type: 'same', text: suffixText })
  return normalizeDiffWhitespace(out)
}

export function computeTokenDiff(before: string, after: string): DiffSegment[] {
  if (before === after) return after ? [{ type: 'same', text: after }] : []
  if (!before) return normalizeDiffWhitespace([{ type: 'add', text: after }])
  if (!after) return normalizeDiffWhitespace([{ type: 'del', text: before }])
  const aTokens = tokenizeForDiff(before)
  const bTokens = tokenizeForDiff(after)
  if (aTokens.length * bTokens.length > MAX_LCS_CELLS) {
    const aLines = tokenizeLines(before)
    const bLines = tokenizeLines(after)
    return lcsTokenDiff(aLines, bLines)
  }
  return lcsTokenDiff(aTokens, bTokens)
}

function getStatusBadgeClass(status: MemoryRecord['status']): string {
  if (status === 'active') return 'dmm-badge dmm-badge-ok'
  if (status === 'superseded') return 'dmm-badge dmm-badge-warn'
  return 'dmm-badge'
}

function getStatusLabel(t: TranslateFn, status: MemoryRecord['status']): string {
  if (status === 'active') return t('memories.statusActive')
  if (status === 'superseded') return t('memories.statusSuperseded')
  return t('memories.statusArchived')
}

function buildMetadataDeltas(rev: MemoryRevisionRecord, t: TranslateFn): MetadataDelta[] {
  const emptyDash = t('common.emptyDash')
  const deltas: MetadataDelta[] = []
  if (rev.prevCategory !== rev.nextCategory && (rev.prevCategory !== null || rev.nextCategory !== null)) {
    deltas.push({
      key: 'category',
      label: t('history.fieldCategory'),
      prev: rev.prevCategory ? getCategoryLabel(t, rev.prevCategory) : emptyDash,
      next: rev.nextCategory ? getCategoryLabel(t, rev.nextCategory) : emptyDash,
    })
  }
  if (rev.prevImportance !== rev.nextImportance && (rev.prevImportance !== null || rev.nextImportance !== null)) {
    deltas.push({
      key: 'importance',
      label: t('history.fieldImportance'),
      prev: rev.prevImportance !== null ? String(rev.prevImportance) : emptyDash,
      next: rev.nextImportance !== null ? String(rev.nextImportance) : emptyDash,
    })
  }
  if (rev.prevPinned !== rev.nextPinned && (rev.prevPinned !== null || rev.nextPinned !== null)) {
    const fmt = (v: boolean | null) => (v === null ? emptyDash : v ? t('history.yes') : t('history.no'))
    deltas.push({
      key: 'pinned',
      label: t('history.fieldPinned'),
      prev: fmt(rev.prevPinned),
      next: fmt(rev.nextPinned),
    })
  }
  if (rev.prevStatus !== rev.nextStatus && (rev.prevStatus !== null || rev.nextStatus !== null)) {
    const fmt = (v: MemoryRecord['status'] | null) => (v ? getStatusLabel(t, v) : emptyDash)
    deltas.push({
      key: 'status',
      label: t('history.fieldStatus'),
      prev: fmt(rev.prevStatus),
      next: fmt(rev.nextStatus),
    })
  }
  return deltas
}

function renderDiffSegments(segments: readonly DiffSegment[]): React.ReactElement {
  return (
    <div className="dmm-diff-box" data-testid="memory-revision-diff">
      {segments.map((seg, idx) =>
        seg.type === 'del' ? (
          <del key={idx} className="dmm-diff-del">{seg.text}</del>
        ) : seg.type === 'add' ? (
          <ins key={idx} className="dmm-diff-add">{seg.text}</ins>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </div>
  )
}

function renderRevisionDiff(rev: MemoryRevisionRecord): React.ReactElement | null {
  if (rev.prevContent !== null && rev.nextContent !== null && rev.prevContent !== rev.nextContent) {
    return renderDiffSegments(computeTokenDiff(rev.prevContent, rev.nextContent))
  }
  if (rev.prevContent === null && rev.nextContent !== null) {
    return renderDiffSegments(computeTokenDiff('', rev.nextContent))
  }
  if (rev.prevContent !== null && rev.nextContent === null) {
    return renderDiffSegments(computeTokenDiff(rev.prevContent, ''))
  }
  return null
}

export interface MemoryHistoryModalProps {
  api: MagicMemoryApi
  memoryId: number
  projectId: string
  t: TranslateFn
  onClose: () => void
  onMutated: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

export function MemoryHistoryModal({
  api,
  memoryId,
  projectId,
  t,
  onClose,
  onMutated,
  onError,
  onNotice,
}: MemoryHistoryModalProps): React.ReactElement {
  const [activeId, setActiveId] = useState(memoryId)
  const [reloadTick, setReloadTick] = useState(0)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => { setActiveId(memoryId) }, [memoryId])

  useEffect(() => {
    const previouslyFocused = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
    closeBtnRef.current?.focus()
    return () => {
      if (previouslyFocused && typeof previouslyFocused.focus === 'function' && previouslyFocused.isConnected) {
        previouslyFocused.focus()
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const { data: history, loading } = useAsyncData(
    signal => api.getMemoryHistory({ id: activeId, limit: 50 }, signal),
    [api, activeId, reloadTick],
    onError,
  )

  const effectiveProjectId = history?.memory.projectId || projectId

  const runAction = async (actionKey: string, fn: () => Promise<void>) => {
    setBusyAction(actionKey)
    try {
      await fn()
      setReloadTick(n => n + 1)
      onMutated()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleRevert = (rev: MemoryRevisionRecord, target: 'before' | 'after') => {
    if (!history) return
    void runAction(`revert-${rev.id}-${target}`, async () => {
      await api.revertMemory({ id: history.memory.id, revisionId: rev.id, target, projectId: effectiveProjectId })
      onNotice(t('history.revertedNotice', { id: history.memory.id, version: rev.version }))
    })
  }

  const handleUnmerge = (sourceId: number) => {
    void runAction(`unmerge-${sourceId}`, async () => {
      await api.unmergeMemory({ id: sourceId, projectId: effectiveProjectId })
      onNotice(t('memories.unmergedNotice', { id: sourceId }))
    })
  }

  const handleResolveConflict = (resolution: ConflictResolutionAction) => {
    if (!history) return
    void runAction(`conflict-${resolution}`, async () => {
      await api.resolveConflict({ id: history.memory.id, resolution, projectId: effectiveProjectId })
      onNotice(t('memories.conflictResolvedNotice', { id: history.memory.id }))
    })
  }

  const latestVersion = history?.revisions.reduce((max, rev) => Math.max(max, rev.version), 0) ?? 0
  const showConflictCompare = Boolean(
    history
    && history.memory.status === 'active'
    && (history.conflictCounterpart !== null || history.memory.verificationState === 'conflict'),
  )
  const counterpartId = history?.conflictCounterpart?.id ?? history?.memory.conflictWithId ?? null

  return (
    <div
      className="dmm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dmm-history-modal-title"
      data-testid="memory-history-modal"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dmm-modal dmm-modal-wide">
        <div className="dmm-modal-head">
          <div className="dmm-stack" style={{ gap: 6, flex: 1 }}>
            <div className="dmm-row" style={{ gap: 8 }}>
              <span id="dmm-history-modal-title" className="dmm-modal-title">
                {t('history.title', { id: activeId })}
              </span>
              {history && (
                <>
                  <span className={getStatusBadgeClass(history.memory.status)}>
                    {getStatusLabel(t, history.memory.status)}
                  </span>
                  <span className="dmm-badge dmm-badge-mono">
                    {t('history.versionCount', { count: history.revisions.length })}
                  </span>
                </>
              )}
            </div>
            {history && (
              <div className="dmm-row" style={{ gap: 8 }}>
                <span className="dmm-cat-tag">
                  <CategoryDot category={history.memory.category} />
                  <span>{getCategoryLabel(t, history.memory.category)}</span>
                </span>
                <HarnessBadge harness={history.memory.sourceHarness} t={t} />
                <span className="dmm-meta">
                  {t('memories.updatedAt', { time: formatShortTime(history.memory.updatedAt, t) })}
                </span>
                {activeId !== memoryId && (
                  <button
                    type="button"
                    className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                    onClick={() => setActiveId(memoryId)}
                  >
                    {t('history.backTo', { id: memoryId })}
                  </button>
                )}
              </div>
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="dmm-btn dmm-btn-ghost"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <div className="dmm-history-body">
          {loading && !history ? (
            <div className="dmm-empty"><p className="dmm-empty-desc">{t('history.loading')}</p></div>
          ) : !history ? (
            <div className="dmm-empty">
              <div className="dmm-empty-icon"><HistoryEmptyIcon size={18} /></div>
              <p className="dmm-empty-desc">{t('history.empty')}</p>
            </div>
          ) : (
            <>
              {showConflictCompare && (
                <section className="dmm-compare-panel" data-testid="history-conflict-compare">
                  <div className="dmm-row-between">
                    <span className="dmm-conflict-title">
                      <AlertTriangleIcon size={14} />
                      <span>{t('history.conflictCompareTitle')}</span>
                    </span>
                    {history.conflictCounterpart && (
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                        onClick={() => setActiveId(history.conflictCounterpart!.id)}
                      >
                        {t('history.inspectCounterpart', { id: history.conflictCounterpart.id })}
                      </button>
                    )}
                  </div>
                  {history.memory.conflictReason && (
                    <div className="dmm-conflict-reason">{history.memory.conflictReason}</div>
                  )}
                  <div className="dmm-compare-grid">
                    <div className="dmm-compare-col">
                      <div className="dmm-row-between">
                        <span className="dmm-label">{t('history.currentMemoryLabel', { id: history.memory.id })}</span>
                        <span className="dmm-id-tag">{t('memories.importance', { value: history.memory.importance })}</span>
                      </div>
                      <div className="dmm-compare-content">{history.memory.content}</div>
                      <span className="dmm-meta">{t('memories.updatedAt', { time: formatShortTime(history.memory.updatedAt, t) })}</span>
                    </div>
                    {history.conflictCounterpart && (
                      <div className="dmm-compare-col">
                        <div className="dmm-row-between">
                          <span className="dmm-label">
                            {t('history.counterpartMemoryLabel', { id: history.conflictCounterpart.id })}
                          </span>
                          <span className="dmm-id-tag">
                            {t('memories.importance', { value: history.conflictCounterpart.importance })}
                          </span>
                        </div>
                        <div className="dmm-compare-content">{history.conflictCounterpart.content}</div>
                        <span className="dmm-meta">
                          {t('memories.updatedAt', { time: formatShortTime(history.conflictCounterpart.updatedAt, t) })}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="dmm-conflict-actions">
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-sm dmm-btn-primary"
                      disabled={busyAction !== null}
                      onClick={() => handleResolveConflict('keep_current')}
                    >
                      {t('memories.conflictKeepCurrent')}
                    </button>
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-sm dmm-btn-danger"
                      disabled={busyAction !== null}
                      onClick={() => handleResolveConflict('archive_current')}
                    >
                      {t('memories.conflictArchiveCurrent')}
                    </button>
                    {counterpartId !== null && (
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm"
                        disabled={busyAction !== null}
                        onClick={() => handleResolveConflict('keep_counterpart')}
                      >
                        {t('memories.conflictKeepCounterpart', { id: counterpartId })}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-sm"
                      disabled={busyAction !== null}
                      onClick={() => handleResolveConflict('mark_verified')}
                    >
                      {t('memories.conflictMarkVerified')}
                    </button>
                  </div>
                </section>
              )}

              {history.supersededBy && (
                <section className="dmm-lineage-box" data-testid="history-superseded-by">
                  <div className="dmm-row-between">
                    <span className="dmm-badge dmm-badge-warn">
                      {t('history.supersededByBanner', { id: history.supersededBy.id })}
                    </span>
                    <div className="dmm-row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm"
                        onClick={() => setActiveId(history.supersededBy!.id)}
                      >
                        {t('history.viewTarget', { id: history.supersededBy.id })}
                      </button>
                      {history.memory.status === 'superseded' && (
                        <button
                          type="button"
                          className="dmm-btn dmm-btn-sm dmm-btn-primary"
                          disabled={busyAction !== null}
                          onClick={() => handleUnmerge(history.memory.id)}
                        >
                          <UndoIcon size={12} />
                          <span>{t('memories.unmerge')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="dmm-compare-content">{history.supersededBy.content}</div>
                </section>
              )}

              {history.supersededSources.length > 0 && (
                <section className="dmm-lineage-box" data-testid="history-superseded-sources">
                  <span className="dmm-label">
                    {t('history.supersededSourcesTitle', { count: history.supersededSources.length })}
                  </span>
                  {history.supersededSources.map(src => (
                    <div key={src.id} className="dmm-lineage-row">
                      <div className="dmm-stack" style={{ gap: 3, flex: 1 }}>
                        <div className="dmm-row" style={{ gap: 6 }}>
                          <span className="dmm-id-tag">#{src.id}</span>
                          <span className={getStatusBadgeClass(src.status)}>{getStatusLabel(t, src.status)}</span>
                        </div>
                        <div className="dmm-compare-content">{src.content}</div>
                      </div>
                      <div className="dmm-row" style={{ gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                          onClick={() => setActiveId(src.id)}
                        >
                          {t('history.viewTarget', { id: src.id })}
                        </button>
                        {src.status === 'superseded' && (
                          <button
                            type="button"
                            className="dmm-btn dmm-btn-sm"
                            disabled={busyAction !== null}
                            onClick={() => handleUnmerge(src.id)}
                          >
                            {t('memories.unmerge')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </section>
              )}

              {history.revisions.length === 0 ? (
                <div className="dmm-empty">
                  <div className="dmm-empty-icon"><HistoryEmptyIcon size={18} /></div>
                  <p className="dmm-empty-desc">{t('history.empty')}</p>
                </div>
              ) : (
                <div className="dmm-timeline" data-testid="memory-revision-timeline">
                  {history.revisions.map(rev => {
                    const diffEl = renderRevisionDiff(rev)
                    const deltas = buildMetadataDeltas(rev, t)
                    const canUndoBefore = rev.prevContent !== null
                    const canRestoreAfter =
                      rev.nextContent !== null
                      && (
                        rev.version < latestVersion
                        || rev.nextContent !== history.memory.content
                        || (rev.nextStatus !== null && rev.nextStatus !== history.memory.status)
                      )

                    return (
                      <article key={rev.id} className="dmm-rev-item" data-testid={`memory-revision-v${rev.version}`}>
                        <div className="dmm-row-between">
                          <div className="dmm-row" style={{ gap: 6 }}>
                            <span className="dmm-badge dmm-badge-mono">v{rev.version}</span>
                            <span className={getRevisionOpBadgeClass(rev.op)}>{getRevisionOpLabel(t, rev.op)}</span>
                            {rev.dreamRunId !== null && (
                              <span className="dmm-badge dmm-badge-mono">
                                {t('history.dreamRunTag', { id: rev.dreamRunId })}
                              </span>
                            )}
                          </div>
                          <span className="dmm-id-tag">{formatShortTime(rev.createdAt, t)}</span>
                        </div>

                        <div className="dmm-row" style={{ gap: 6 }}>
                          <span className="dmm-badge">{getSourceKindLabel(t, rev.actorKind)}</span>
                          <HarnessBadge harness={rev.actorHarness} t={t} />
                          {rev.actorModel && (
                            <span className="dmm-badge dmm-badge-mono dmm-actor-model" data-testid="revision-actor-model">
                              {rev.actorModel}
                            </span>
                          )}
                          {rev.sourceIds.length > 0 && (
                            <span className="dmm-badge dmm-badge-mono">
                              {t('history.mergedFrom', { ids: rev.sourceIds.map(id => `#${id}`).join(', ') })}
                            </span>
                          )}
                        </div>

                        {rev.reason && <div className="dmm-rev-reason">{rev.reason}</div>}

                        {diffEl}

                        {deltas.length > 0 && (
                          <div className="dmm-row" style={{ gap: 6 }}>
                            {deltas.map(delta => (
                              <span key={delta.key} className="dmm-badge dmm-badge-mono dmm-delta-badge" data-testid={`revision-delta-${delta.key}`}>
                                <span>{delta.label}:</span>
                                <span>{delta.prev}</span>
                                <ArrowRightIcon size={11} className="dmm-delta-arrow" />
                                <span>{delta.next}</span>
                              </span>
                            ))}
                          </div>
                        )}

                        {!diffEl && deltas.length === 0 && (
                          <span className="dmm-meta">{t('history.noContentChange')}</span>
                        )}

                        {(canUndoBefore || canRestoreAfter) && (
                          <div className="dmm-rev-footer">
                            {canUndoBefore && (
                              <button
                                type="button"
                                className="dmm-btn dmm-btn-sm"
                                disabled={busyAction !== null}
                                onClick={() => handleRevert(rev, 'before')}
                              >
                                <UndoIcon size={12} />
                                <span>{t('history.undoChange')}</span>
                              </button>
                            )}
                            {canRestoreAfter && (
                              <button
                                type="button"
                                className="dmm-btn dmm-btn-sm"
                                disabled={busyAction !== null}
                                onClick={() => handleRevert(rev, 'after')}
                              >
                                {t('history.restoreVersion')}
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
