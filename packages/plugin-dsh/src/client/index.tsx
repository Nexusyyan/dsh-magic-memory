/**
 * Thin DSH Browser / Desktop Electron Client Plugin entry for `dsh-magic-memory`.
 *
 * Mounts three native DSH UI surfaces using `@magic-memory/ui`:
 * 1. Left Sidebar Navigation entry (`sidebar.panellist`) + full-page Dashboard (`main`, key `dsh-magic-memory`)
 * 2. Right-Sidebar Tab type + Guide capsule (`sidebarRightTabs` + `sidebar.right.pane.tab`)
 * 3. Conversation Top Header quick-open button (`conversation.session.header.actions`)
 */

import React, { useCallback, useRef } from 'react'
import {
  EN_DICT,
  MAGIC_MEMORY_NS,
  MagicMemoryApi,
  MagicMemoryIcon,
  MemoryPanel,
  ZH_DICT,
  createFallbackTranslator,
  createFetchTransport,
  ensureMagicMemoryStyles,
  type MagicMemoryLocaleKey,
  type TranslateFn,
} from '@magic-memory/ui'

export const name = 'dsh-magic-memory'
export const inject = ['slots', 'locale'] as const
export const TAB_ID = 'dsh-magic-memory'
export const TAB_KIND = 'magic-memory'

type TabInfoLike = { tab?: { actions?: { bindCommands?: (cmds: { refresh?: () => void }) => () => void } } }

interface SlotProps {
  sessionId?: string
  size?: number
  active?: boolean
  t?: (key: string, params?: Record<string, unknown>) => string
  api?: MagicMemoryApi
  useTabInfo?: () => TabInfoLike
  hooks?: { tabInfo?: () => TabInfoLike }
}

interface SlotsLike {
  register(
    opts: { name: string; key?: string; id?: string; order?: number; locale?: string; label?: () => string; inject?: (...args: unknown[]) => Record<string, unknown> },
    component: React.ComponentType<SlotProps>,
  ): () => void
  inject?: (slotName: string, factory: () => () => void) => () => void
}

interface ClientContextLike {
  slots: SlotsLike
  sidebarRightTabs?: {
    register(def: {
      readonly id: string; readonly kind: string; readonly priority?: 'extension' | 'builtin' | 'fallback'; readonly keepMounted?: boolean
      readonly title: (address: string) => string
      readonly guide?: readonly { readonly id: string; readonly order: number; readonly title: () => string; readonly description?: () => string; readonly icon?: React.ComponentType<{ size?: number; className?: string }> }[]
    }): () => void
  }
  sidebarRight?: { openTab(kind: string, options?: Record<string, unknown>): void }
  locale?: {
    register(ns: string, dictsOrLocale: Record<string, Record<string, string>> | string, dict?: Record<string, string>): () => void
    bind(ns: string): (key: string, params?: Record<string, unknown>) => string
  }
  effect(fn: () => (() => void) | void, label?: string): void
  inject?: (deps: readonly string[], callback: (childCtx: ClientContextLike) => void) => void
}

const registerSlot = (slots: SlotsLike, slotName: string, fn: () => () => void): (() => void) =>
  typeof slots.inject === 'function' ? slots.inject(slotName, fn) : fn()

const resolveTranslate = (slotT: SlotProps['t'], fallback: TranslateFn): TranslateFn =>
  slotT ? (key, params) => slotT(key, params) : fallback

export function apply(ctx: ClientContextLike): void {
  ensureMagicMemoryStyles()
  const api = new MagicMemoryApi(createFetchTransport())

  let boundTranslate: TranslateFn = createFallbackTranslator('en')
  if (ctx.locale) {
    ctx.effect(() => {
      try {
        return ctx.locale!.register(MAGIC_MEMORY_NS, { en: { ...EN_DICT }, zh: { ...ZH_DICT } })
      } catch {
        const disposeEn = ctx.locale!.register(MAGIC_MEMORY_NS, 'en', { ...EN_DICT })
        const disposeZh = ctx.locale!.register(MAGIC_MEMORY_NS, 'zh', { ...ZH_DICT })
        return () => { disposeZh(); disposeEn() }
      }
    }, 'dsh-magic-memory: locales')

    const rawBind = ctx.locale.bind(MAGIC_MEMORY_NS)
    boundTranslate = (key: MagicMemoryLocaleKey, params?: Record<string, unknown>) => rawBind(key, params)
  }

  // Surface 1: Left Navigation Sidebar (`sidebar.panellist`) + Full-Page Dashboard (`main`)
  const SidebarNavIcon: React.FC<SlotProps> = ({ size = 16 }) => <MagicMemoryIcon size={size} />
  const MainDashboardPage: React.FC<SlotProps> = props => (
    <MemoryPanel api={props.api ?? api} sessionId={props.sessionId} t={resolveTranslate(props.t, boundTranslate)} variant="page" />
  )

  ctx.effect(() => {
    const disposeMain = registerSlot(ctx.slots, 'main', () =>
      ctx.slots.register({ name: 'main', key: TAB_ID, locale: MAGIC_MEMORY_NS, inject: () => ({ api }) }, MainDashboardPage),
    )
    const disposeNav = registerSlot(ctx.slots, 'sidebar.panellist', () =>
      ctx.slots.register({ name: 'sidebar.panellist', id: TAB_ID, order: 35, locale: MAGIC_MEMORY_NS, label: () => boundTranslate('nav.panelLabel') }, SidebarNavIcon),
    )
    return () => { disposeNav(); disposeMain() }
  }, 'dsh-magic-memory: left sidebar panel')

  // Surface 2: Right-Sidebar Tab + Guide Capsule (`sidebarRightTabs` + `sidebar.right.pane.tab`)
  const RightSidebarTabBody: React.FC<SlotProps> = props => {
    const readTabInfo = props.useTabInfo ?? props.hooks?.tabInfo
    const tabInfo = readTabInfo ? readTabInfo() : undefined
    const tabActions = tabInfo?.tab?.actions
    const bindCommands = tabActions?.bindCommands
    const actionsRef = useRef(tabActions)
    actionsRef.current = tabActions
    const bindRefreshCommand = useCallback(
      (refresh: () => void) => {
        if (!bindCommands) return () => {}
        return bindCommands.call(actionsRef.current, { refresh }) ?? (() => {})
      },
      [bindCommands],
    )
    return (
      <MemoryPanel
        api={props.api ?? api}
        sessionId={props.sessionId}
        t={resolveTranslate(props.t, boundTranslate)}
        variant="sidebar"
        bindRefreshCommand={bindRefreshCommand}
      />
    )
  }

  const mountRightSidebar = (srCtx: ClientContextLike): void => {
    if (!srCtx.sidebarRightTabs) return
    srCtx.effect(() => {
      const disposeType = srCtx.sidebarRightTabs!.register({
        id: TAB_ID, kind: TAB_KIND, priority: 'extension', keepMounted: false,
        title: () => boundTranslate('tab.title'),
        guide: [{ id: 'magic-memory', order: 35, title: () => boundTranslate('guide.title'), description: () => boundTranslate('guide.description'), icon: MagicMemoryIcon }],
      })
      const disposeBody = registerSlot(srCtx.slots, 'sidebar.right.pane.tab', () =>
        srCtx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, locale: MAGIC_MEMORY_NS, inject: () => ({ api }) }, RightSidebarTabBody),
      )
      return () => { disposeBody(); disposeType() }
    }, 'dsh-magic-memory: right sidebar tab')
  }

  if (typeof ctx.inject === 'function') ctx.inject(['sidebarRightTabs'], mountRightSidebar)
  else if (ctx.sidebarRightTabs) mountRightSidebar(ctx)

  // Surface 3: Conversation Top Header Quick-Open Button (`conversation.session.header.actions`)
  const mountHeaderAction = (hdrCtx: ClientContextLike): void => {
    if (!hdrCtx.sidebarRight) return
    const HeaderActionButton: React.FC<SlotProps> = props => {
      const translate = resolveTranslate(props.t, boundTranslate)
      const label = translate('header.openSidebar')
      return (
        <button type="button" className="dmm-header-action-btn" title={label} aria-label={label} onClick={() => hdrCtx.sidebarRight?.openTab(TAB_KIND)}>
          <MagicMemoryIcon size={15} />
          <span>{translate('tab.title')}</span>
        </button>
      )
    }

    hdrCtx.effect(
      () => registerSlot(hdrCtx.slots, 'conversation.session.header.actions', () =>
        hdrCtx.slots.register({ name: 'conversation.session.header.actions', id: TAB_ID, order: 45, locale: MAGIC_MEMORY_NS }, HeaderActionButton),
      ),
      'dsh-magic-memory: conversation header button',
    )
  }

  if (typeof ctx.inject === 'function') ctx.inject(['sidebarRight'], mountHeaderAction)
  else if (ctx.sidebarRight) mountHeaderAction(ctx)
}

export { MagicMemoryApi, MemoryPanel, MagicMemoryIcon, EN_DICT, ZH_DICT, MAGIC_MEMORY_NS }
