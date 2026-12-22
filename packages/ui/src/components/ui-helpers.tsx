import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DecisionTelemetryStage,
  DreamFailureClass,
  DreamTaskName,
  EpisodeStatus,
  HarnessId,
  MemoryCategory,
  MemoryRevisionOp,
  SearchSource,
  TurnQueueStatus,
} from '@magic-memory/core/types'
import type { MagicMemoryLocaleKey, TranslateFn } from '../locales.js'

export const CATEGORY_COLORS: Record<MemoryCategory, string> = {
  PROJECT_RULES: '#4176e6',
  ARCHITECTURE: '#8b5cf6',
  CONSTRAINTS: '#f59e0b',
  CONFIG_VALUES: '#14b8a6',
  NAMING: '#ec4899',
  USER_PROFILE: '#22c55e',
}

const VERIFY_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  verified: 'verify.verified', stale: 'verify.stale', conflict: 'verify.conflict', unverified: 'verify.unverified',
}
const SOURCE_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  user: 'source.user', manual: 'source.user', extractor: 'source.extractor', auto_extracted: 'source.extractor',
  dreamer: 'source.dreamer', dreamer_promoted: 'source.dreamer', agent: 'source.agent', tool: 'source.agent',
}
const HARNESS_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  dsh: 'harness.dsh', agy: 'harness.agy', mcp: 'harness.mcp', cli: 'harness.cli', pi: 'harness.pi', unknown: 'harness.unknown',
}
const EPISODE_STATUS_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  active: 'episode.status.active', cooling: 'episode.status.cooling', historic: 'episode.status.historic', resolved: 'episode.status.resolved',
}
const EPISODE_TYPE_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  work: 'episode.type.work',
  feature: 'episode.type.feature',
  debugging: 'episode.type.debugging',
  debug: 'episode.type.debug',
  bugfix: 'episode.type.bugfix',
  design: 'episode.type.design',
  review: 'episode.type.review',
  refactor: 'episode.type.refactor',
  ops: 'episode.type.ops',
  research: 'episode.type.research',
  planning: 'episode.type.planning',
  discussion: 'episode.type.discussion',
  testing: 'episode.type.testing',
  config: 'episode.type.config',
  docs: 'episode.type.docs',
}
const SEARCH_SOURCE_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  memory: 'search.source.memory',
  episode: 'search.source.episode',
  session: 'search.source.session',
}
const DREAM_TASK_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  housekeep: 'dreamer.task.housekeep',
  curate: 'dreamer.task.curate',
  audit: 'dreamer.task.audit',
}
const DREAM_FAILURE_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  provider_timeout: 'dreamer.failure.provider_timeout',
  provider_error: 'dreamer.failure.provider_error',
  empty_completion: 'dreamer.failure.empty_completion',
  no_models: 'dreamer.failure.no_models',
  aborted: 'dreamer.failure.aborted',
  parse_failed: 'dreamer.failure.parse_failed',
  lease_lost: 'dreamer.failure.lease_lost',
  unknown: 'dreamer.failure.unknown',
}
const QUEUE_STATUS_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  pending: 'ops.queueStatus.pending',
  claimed: 'ops.queueStatus.claimed',
  processed: 'ops.queueStatus.processed',
  failed: 'ops.queueStatus.failed',
}
const DECISION_STAGE_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  'auto-search': 'ops.decisionStage.auto-search',
  'extract-pre': 'ops.decisionStage.extract-pre',
  'extract-post': 'ops.decisionStage.extract-post',
  'dream-curate-pre': 'ops.decisionStage.dream-curate-pre',
  'memory-write': 'ops.decisionStage.memory-write',
  'conflict-check': 'ops.decisionStage.conflict-check',
}
const REVISION_OP_KEYS: Readonly<Record<string, MagicMemoryLocaleKey>> = {
  create: 'rev.op.create',
  update: 'rev.op.update',
  merge: 'rev.op.merge',
  archive: 'rev.op.archive',
  restore: 'rev.op.restore',
  revert: 'rev.op.revert',
  unmerge: 'rev.op.unmerge',
  resolve_conflict: 'rev.op.resolve_conflict',
}

export const getCategoryLabel = (t: TranslateFn, category: MemoryCategory): string => t(`cat.${category}` as MagicMemoryLocaleKey)
export const getVerificationLabel = (t: TranslateFn, state: string): string => (VERIFY_KEYS[state] ? t(VERIFY_KEYS[state]) : state)
export const getSourceKindLabel = (t: TranslateFn, kind: string): string => (SOURCE_KEYS[kind] ? t(SOURCE_KEYS[kind]) : kind)
export const getHarnessLabel = (t: TranslateFn, h: HarnessId | string): string => (HARNESS_KEYS[h] ? t(HARNESS_KEYS[h]) : String(h).toUpperCase())
export const getEpisodeStatusLabel = (t: TranslateFn, s: EpisodeStatus | string): string => (EPISODE_STATUS_KEYS[s] ? t(EPISODE_STATUS_KEYS[s]) : s)
export const getEpisodeTypeLabel = (t: TranslateFn, kind: string): string => {
  const key = EPISODE_TYPE_KEYS[kind.trim().toLowerCase()]
  return key ? t(key) : kind
}
export const getSearchSourceLabel = (t: TranslateFn, source: SearchSource | string): string =>
  (SEARCH_SOURCE_KEYS[source] ? t(SEARCH_SOURCE_KEYS[source]) : source)
export const getDreamTaskLabel = (t: TranslateFn, taskName: DreamTaskName | string): string =>
  (DREAM_TASK_KEYS[taskName] ? t(DREAM_TASK_KEYS[taskName]) : taskName)
export const getDreamFailureClassLabel = (t: TranslateFn, cls: DreamFailureClass | string): string =>
  (DREAM_FAILURE_KEYS[cls] ? t(DREAM_FAILURE_KEYS[cls]) : cls)
export const getQueueStatusLabel = (t: TranslateFn, status: TurnQueueStatus | string): string =>
  (QUEUE_STATUS_KEYS[status] ? t(QUEUE_STATUS_KEYS[status]) : status)
export const getDecisionStageLabel = (t: TranslateFn, stage: DecisionTelemetryStage | string): string =>
  (DECISION_STAGE_KEYS[stage] ? t(DECISION_STAGE_KEYS[stage]) : stage)
export const getRevisionOpLabel = (t: TranslateFn, op: MemoryRevisionOp | string): string => (REVISION_OP_KEYS[op] ? t(REVISION_OP_KEYS[op]) : op)

export function getRevisionOpBadgeClass(op: MemoryRevisionOp | string): string {
  if (op === 'create' || op === 'restore' || op === 'resolve_conflict') return 'dmm-badge dmm-badge-ok'
  if (op === 'archive' || op === 'revert') return 'dmm-badge dmm-badge-warn'
  return 'dmm-badge dmm-badge-accent'
}

export function resolveUiLocale(localeOrT?: string | TranslateFn): string {
  if (typeof localeOrT === 'function') {
    const raw = localeOrT('meta.locale')
    if (raw && raw !== 'meta.locale') {
      return raw.toLowerCase().startsWith('zh') ? 'zh-CN' : raw
    }
    const nav = localeOrT('nav.memories')
    return /[^\x00-\x7f]/.test(nav) ? 'zh-CN' : 'en-US'
  }
  if (typeof localeOrT === 'string' && localeOrT.trim().length > 0) {
    const trimmed = localeOrT.trim()
    if (trimmed.toLowerCase() === 'zh' || trimmed.toLowerCase().startsWith('zh-')) return 'zh-CN'
    if (trimmed.toLowerCase() === 'en' || trimmed.toLowerCase().startsWith('en-')) return 'en-US'
    return trimmed
  }
  return 'en-US'
}

export function formatShortTime(ts: number, localeOrT?: string | TranslateFn): string {
  if (!Number.isFinite(ts)) return String(ts)
  const locale = resolveUiLocale(localeOrT)
  try {
    return new Date(ts).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    return String(ts)
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatLatencyMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatCompactCount(value: number, localeOrT?: string | TranslateFn): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return value.toLocaleString(resolveUiLocale(localeOrT))
}

export interface UseAsyncDataOptions {
  readonly enabled?: boolean
  readonly onError?: (msg: string) => void
}

export function useAsyncData<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  onErrorOrOptions?: ((msg: string) => void) | UseAsyncDataOptions,
) {
  const enabled = typeof onErrorOrOptions === 'object' && onErrorOrOptions !== null
    ? onErrorOrOptions.enabled !== false
    : true
  const onError = typeof onErrorOrOptions === 'function' ? onErrorOrOptions : onErrorOrOptions?.onError

  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const refs = useRef({ loader, onError })
  refs.current = { loader, onError }

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let settled = false
    setLoading(true)
    refs.current.loader(controller.signal)
      .then(res => {
        if (!controller.signal.aborted) {
          setData(res)
          setError(null)
        }
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err)
          setError(msg)
          refs.current.onError?.(msg)
        }
      })
      .finally(() => {
        settled = true
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => {
      if (!settled) controller.abort()
    }
  }, [enabled, ...deps])

  return { data, setData, loading, error }
}

export function useAsyncAction<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  opts?: { onError?: (msg: string) => void; fallback?: (msg: string) => TResult },
) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<TResult | null>(null)
  const refs = useRef({ fn, opts })
  refs.current = { fn, opts }

  const run = useCallback(async (...args: TArgs): Promise<TResult | undefined> => {
    setBusy(true)
    try {
      const res = await refs.current.fn(...args)
      setResult(res)
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (refs.current.opts?.fallback) {
        const fb = refs.current.opts.fallback(msg)
        setResult(fb)
        return fb
      }
      refs.current.opts?.onError?.(msg)
      return undefined
    } finally {
      setBusy(false)
    }
  }, [])

  return { busy, result, setResult, run }
}

export function Segmented<T extends string>({
  ariaLabel,
  value,
  options,
  disabled = false,
  testId,
  onChange,
}: {
  ariaLabel: string
  value: T
  options: readonly { readonly value: T; readonly label: string }[]
  disabled?: boolean
  testId?: string
  onChange: (next: T) => void
}) {
  return (
    <div className="dmm-segmented" role="group" aria-label={ariaLabel} data-testid={testId} data-disabled={disabled || undefined}>
      {options.map(opt => (
        <button
          key={opt.value}
          type="button"
          className="dmm-seg-btn"
          data-active={value === opt.value}
          aria-pressed={value === opt.value}
          disabled={disabled}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export function SvgIcon({ size = 14, strokeWidth = 1.8, className, children }: { size?: number; strokeWidth?: number; className?: string; children: React.ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      {children}
    </svg>
  )
}

export function HarnessBadge({ harness, t }: { harness?: HarnessId | string | null; t: TranslateFn }) {
  if (!harness) return null
  const label = getHarnessLabel(t, harness)
  return <span className="dmm-harness-badge" data-harness={harness} title={t('harness.sourceTitle', { label })}>{label}</span>
}

export const CategoryDot = ({ category }: { category: MemoryCategory }) => (
  <span className="dmm-dot" style={{ backgroundColor: CATEGORY_COLORS[category] ?? '#6b7280' }} aria-hidden="true" />
)

export const RefreshIcon = ({ size = 14, spinning = false }: { size?: number; spinning?: boolean }) => (
  <SvgIcon size={size} strokeWidth={1.85} className={spinning ? 'dmm-spin' : undefined}>
    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" />
    <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" /><path d="M16 16h5v5" />
  </SvgIcon>
)
export const SearchIcon = ({ size = 14 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={1.85}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></SvgIcon>
)
export const LayersEmptyIcon = ({ size = 20 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={1.65}><path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" /><path d="m3 12 9 4.5 9-4.5" /><path d="m3 16.5 9 4.5 9-4.5" /></SvgIcon>
)
export const HistoryEmptyIcon = ({ size = 18 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={1.65}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></SvgIcon>
)
export const SettingsIcon = ({ size = 14 }: { size?: number }) => (
  <SvgIcon size={size}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></SvgIcon>
)
export const CheckMiniIcon = ({ size = 12 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={2.2}><path d="M20 6 9 17l-5-5" /></SvgIcon>
)
export const CloseIcon = ({ size = 13 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={2}><path d="M18 6 6 18M6 6l12 12" /></SvgIcon>
)
export const ArrowRightIcon = ({ size = 11, className }: { size?: number; className?: string }) => (
  <SvgIcon size={size} strokeWidth={2} className={className}>
    <path d="M5 12h14" />
    <path d="m13 6 6 6-6 6" />
  </SvgIcon>
)
export const AlertTriangleIcon = ({ size = 14 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={1.9}>
    <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </SvgIcon>
)
export const UndoIcon = ({ size = 13 }: { size?: number }) => (
  <SvgIcon size={size} strokeWidth={1.9}>
    <path d="M3 7v6h6" />
    <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
  </SvgIcon>
)
