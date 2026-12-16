import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { EpisodeStatus, HarnessId, MemoryCategory } from '@magic-memory/core/types'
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

export const getCategoryLabel = (t: TranslateFn, category: MemoryCategory): string => t(`cat.${category}` as MagicMemoryLocaleKey)
export const getVerificationLabel = (t: TranslateFn, state: string): string => (VERIFY_KEYS[state] ? t(VERIFY_KEYS[state]) : state)
export const getSourceKindLabel = (t: TranslateFn, kind: string): string => (SOURCE_KEYS[kind] ? t(SOURCE_KEYS[kind]) : kind)
export const getHarnessLabel = (t: TranslateFn, h: HarnessId | string): string => (HARNESS_KEYS[h] ? t(HARNESS_KEYS[h]) : String(h).toUpperCase())
export const getEpisodeStatusLabel = (t: TranslateFn, s: EpisodeStatus | string): string => (EPISODE_STATUS_KEYS[s] ? t(EPISODE_STATUS_KEYS[s]) : s)

export function formatShortTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    return String(ts)
  }
}

export function useAsyncData<T>(loader: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[], onError?: (msg: string) => void) {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(false)
  const refs = useRef({ loader, onError })
  refs.current = { loader, onError }

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    refs.current.loader(controller.signal)
      .then(res => { if (!controller.signal.aborted) setData(res) })
      .catch(err => { if (!controller.signal.aborted) refs.current.onError?.(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, deps)

  return { data, setData, loading }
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
  onChange,
}: {
  ariaLabel: string
  value: T
  options: readonly { readonly value: T; readonly label: string }[]
  onChange: (next: T) => void
}) {
  return (
    <div className="dmm-segmented" role="group" aria-label={ariaLabel}>
      {options.map(opt => (
        <button key={opt.value} type="button" className="dmm-seg-btn" data-active={value === opt.value} aria-pressed={value === opt.value} onClick={() => onChange(opt.value)}>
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
