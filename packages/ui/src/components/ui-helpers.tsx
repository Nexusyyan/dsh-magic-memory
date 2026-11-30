import React from 'react'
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

export function getCategoryLabel(t: TranslateFn, category: MemoryCategory): string {
  return t(`cat.${category}` as MagicMemoryLocaleKey)
}

export function getVerificationLabel(t: TranslateFn, state: string): string {
  if (state === 'verified') return t('verify.verified')
  if (state === 'stale') return t('verify.stale')
  if (state === 'conflict') return t('verify.conflict')
  if (state === 'unverified') return t('verify.unverified')
  return state
}

export function getSourceKindLabel(t: TranslateFn, sourceKind: string): string {
  if (sourceKind === 'manual' || sourceKind === 'user') return t('source.user')
  if (sourceKind === 'auto_extracted' || sourceKind === 'extractor') return t('source.extractor')
  if (sourceKind === 'dreamer_promoted' || sourceKind === 'dreamer') return t('source.dreamer')
  if (sourceKind === 'tool' || sourceKind === 'agent') return t('source.agent')
  if (sourceKind === 'imported') return t('source.imported')
  return sourceKind
}

export function getHarnessLabel(t: TranslateFn, harness: HarnessId | string): string {
  if (harness === 'dsh') return t('harness.dsh')
  if (harness === 'agy') return t('harness.agy')
  if (harness === 'mcp') return t('harness.mcp')
  if (harness === 'cli') return t('harness.cli')
  if (harness === 'pi') return t('harness.pi')
  if (harness === 'unknown') return t('harness.unknown')
  return String(harness).toUpperCase()
}

export function getEpisodeStatusLabel(t: TranslateFn, status: EpisodeStatus | string): string {
  if (status === 'active') return t('episode.status.active')
  if (status === 'cooling') return t('episode.status.cooling')
  if (status === 'historic') return t('episode.status.historic')
  if (status === 'resolved') return t('episode.status.resolved')
  return status
}

export function HarnessBadge({
  harness,
  t,
}: {
  harness?: HarnessId | string | null
  t: TranslateFn
}): React.ReactElement | null {
  if (!harness) return null
  const label = getHarnessLabel(t, harness)
  return (
    <span
      className="dmm-harness-badge"
      data-harness={harness}
      title={`Source: ${label}`}
    >
      {label}
    </span>
  )
}

export function CategoryDot({ category }: { category: MemoryCategory }): React.ReactElement {
  return (
    <span
      className="dmm-dot"
      style={{ backgroundColor: CATEGORY_COLORS[category] ?? '#6b7280' }}
      aria-hidden="true"
    />
  )
}

export function RefreshIcon({ size = 14, spinning = false }: { size?: number; spinning?: boolean }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={spinning ? 'dmm-spin' : undefined}
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  )
}

export function SearchIcon({ size = 14 }: { size?: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

export function LayersEmptyIcon({ size = 20 }: { size?: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </svg>
  )
}

export function NoteEmptyIcon({ size = 18 }: { size?: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8M8 17h5" />
    </svg>
  )
}

export function HistoryEmptyIcon({ size = 18 }: { size?: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

export function ActivityEmptyIcon({ size = 18 }: { size?: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12h4l3-7 4 14 3-7h4" />
    </svg>
  )
}

export function SettingsIcon({ size = 14 }: { size?: number }): React.ReactElement {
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
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

export function CheckMiniIcon({ size = 12 }: { size?: number }): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}

export function FolderMiniIcon({ size = 13 }: { size?: number }): React.ReactElement {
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
      aria-hidden="true"
    >
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  )
}
