/**
 * Native Antigravity (AGY) MCP App UI entrypoint (`ui://magic-memory/app.html`).
 *
 * - First import MUST remain `./zod-jitless.js` (prevents Zod v4 `new Function` CSP violation).
 * - Zero browser storage or raw network calls; all RPC goes through `magic_memory_rpc`.
 * - Registers `ontoolinput`, `ontoolresult`, and `onhostcontextchanged` BEFORE `await app.connect()`.
 */

import './zod-jitless.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from '@modelcontextprotocol/ext-apps'
import {
  DEFAULT_MCP_APP_RPC_TOOL,
  MagicMemoryApi,
  MemoryPanel,
  createFallbackTranslator,
  createMcpAppTransport,
  ensureMagicMemoryStyles,
  type McpAppLike,
  type PanelTabKey,
} from '@magic-memory/ui'

type UiTheme = 'light' | 'dark'
type UiLocale = 'en' | 'zh'
type PanelVariant = 'sidebar' | 'page'

const PAGE_BREAKPOINT_PX = 820

function readStr(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return undefined
}

function normalizePanelTab(raw: string | undefined): PanelTabKey | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'memories' || lower === 'episodes' || lower === 'ops' || lower === 'settings') return lower
  if (lower === 'dreamer' || lower === 'telemetry') return 'ops'
  return undefined
}

function detectInitialTheme(): UiTheme {
  const attr = typeof document !== 'undefined' ? document.documentElement.getAttribute('data-theme') : null
  if (attr === 'dark' || attr === 'light') return attr
  try {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark'
  } catch { /* ignore */ }
  return 'light'
}

const detectInitialLocale = (): UiLocale =>
  typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'

const detectViewportVariant = (): PanelVariant =>
  typeof window !== 'undefined' && window.innerWidth >= PAGE_BREAKPOINT_PX ? 'page' : 'sidebar'

export function MagicMemoryMcpApp(): React.ReactElement {
  const [api, setApi] = useState<MagicMemoryApi | null>(null)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [theme, setTheme] = useState<UiTheme>(detectInitialTheme)
  const [locale, setLocale] = useState<UiLocale>(detectInitialLocale)
  const [viewportVariant, setViewportVariant] = useState<PanelVariant>(detectViewportVariant)
  const [explicitView, setExplicitView] = useState<PanelVariant | undefined>(undefined)
  const [initialTab, setInitialTab] = useState<PanelTabKey | undefined>(undefined)
  const [projectId, setProjectId] = useState<string | undefined>(undefined)
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)
  const refreshFnRef = useRef<(() => void) | null>(null)

  const bindRefreshCommand = useCallback((refresh: () => void) => {
    refreshFnRef.current = refresh
    return () => { if (refreshFnRef.current === refresh) refreshFnRef.current = null }
  }, [])

  useEffect(() => { ensureMagicMemoryStyles(document) }, [])

  useEffect(() => {
    const onResize = () => setViewportVariant(detectViewportVariant())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    let cancelled = false

    const applyHostCtx = (ctx: McpUiHostContext | undefined) => {
      if (!ctx || cancelled) return
      if (ctx.theme === 'dark' || ctx.theme === 'light') {
        document.documentElement.setAttribute('data-theme', ctx.theme)
        applyDocumentTheme(ctx.theme)
        setTheme(ctx.theme)
      }
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
      if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts)
      if (typeof ctx.locale === 'string' && ctx.locale.trim().length > 0) {
        setLocale(ctx.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en')
      }
    }

    const applyToolPayload = (raw: unknown) => {
      if (cancelled || !raw || typeof raw !== 'object') return
      const obj = raw as Record<string, unknown>
      const nextProj = readStr(obj, ['projectId', 'project_id'])
      const nextSess = readStr(obj, ['sessionId', 'session_id'])
      const nextView = readStr(obj, ['view', 'variant'])
      const nextTab = normalizePanelTab(readStr(obj, ['tab', 'initialTab', 'initial_tab']))
      if (nextProj) setProjectId(nextProj)
      if (nextSess) setSessionId(nextSess)
      if (nextView === 'sidebar' || nextView === 'page') setExplicitView(nextView)
      if (nextTab) setInitialTab(nextTab)
    }

    const app = new App({ name: 'Magic Memory', version: '0.3.0' }, {})

    // Register ALL handlers BEFORE app.connect() so no initial notification is ever missed
    app.ontoolinput = params => applyToolPayload(params?.arguments)
    app.ontoolresult = result => { applyToolPayload(result?.structuredContent); refreshFnRef.current?.() }
    app.onhostcontextchanged = applyHostCtx

    void (async () => {
      try {
        await app.connect()
        if (cancelled) return
        applyHostCtx(app.getHostContext())
        setApi(new MagicMemoryApi(createMcpAppTransport(app as unknown as McpAppLike, DEFAULT_MCP_APP_RPC_TOOL)))
        setConnectError(null)
      } catch (err: unknown) {
        if (!cancelled) setConnectError(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => { cancelled = true }
  }, [])

  const translator = useMemo(() => createFallbackTranslator(locale), [locale])

  if (connectError) {
    return (
      <div className="dmm-root" data-dmm-theme={theme} style={{ padding: 16 }}>
        <div className="dmm-banner dmm-banner-error" role="alert">
          <span>{translator('app.connectError', { error: connectError })}</span>
        </div>
      </div>
    )
  }

  if (!api) {
    return (
      <div className="dmm-root" data-dmm-theme={theme} style={{ padding: 20 }}>
        <div className="dmm-empty"><p className="dmm-empty-desc">{translator('header.loading')}</p></div>
      </div>
    )
  }

  return (
    <MemoryPanel
      api={api}
      initialProjectId={projectId}
      initialTab={initialTab}
      sessionId={sessionId}
      t={translator}
      variant={explicitView ?? viewportVariant}
      theme={theme}
      bindRefreshCommand={bindRefreshCommand}
    />
  )
}

if (typeof document !== 'undefined') {
  const rootEl = document.getElementById('root')
  if (rootEl) createRoot(rootEl).render(React.createElement(MagicMemoryMcpApp))
}
