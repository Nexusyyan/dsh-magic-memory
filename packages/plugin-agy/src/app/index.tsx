/**
 * Native Antigravity (AGY) MCP App UI entrypoint (`ui://magic-memory/app.html`).
 *
 * Strictly complies with AGY MCP Apps sandbox & CSP rules:
 * - Bundled into a single self-contained HTML file (zero external scripts/styles/fetches).
 * - Zero `localStorage` / `sessionStorage` usage; all persistence goes through `magic_memory_rpc`.
 * - Registers `ontoolinput`, `ontoolresult`, and `onhostcontextchanged` BEFORE `await app.connect()`.
 * - Syncs `hostContext.theme` (`data-theme` + `applyDocumentTheme`) and `hostContext.styles.variables`
 *   (`applyHostStyleVariables`) cleanly across light and dark modes.
 * - Renders `@magic-memory/ui`'s `<MemoryPanel />` smoothly in both `aux_pane` (`variant="sidebar"`)
 *   and `global` (`variant="page"`).
 */

import './zod-jitless.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps'
import {
  DEFAULT_MCP_APP_RPC_TOOL,
  MagicMemoryApi,
  MemoryPanel,
  createFallbackTranslator,
  createMcpAppTransport,
  ensureMagicMemoryStyles,
  type McpAppLike,
} from '@magic-memory/ui'

type UiTheme = 'light' | 'dark'
type UiLocale = 'en' | 'zh'
type PanelVariant = 'sidebar' | 'page'

const PAGE_BREAKPOINT_PX = 820

function readStringField(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

function readVariantField(obj: Record<string, unknown> | undefined): PanelVariant | undefined {
  const raw = readStringField(obj, ['view', 'variant'])
  if (raw === 'sidebar' || raw === 'page') return raw
  return undefined
}

function detectInitialTheme(): UiTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme')
    if (attr === 'dark' || attr === 'light') return attr
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'
    } catch {
      // Ignore matchMedia failures in restricted environments
    }
  }
  return 'light'
}

function detectInitialLocale(): UiLocale {
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    if (navigator.language.toLowerCase().startsWith('zh')) return 'zh'
  }
  return 'en'
}

function detectViewportVariant(): PanelVariant {
  if (typeof window === 'undefined') return 'sidebar'
  return window.innerWidth >= PAGE_BREAKPOINT_PX ? 'page' : 'sidebar'
}

export function MagicMemoryMcpApp(): React.ReactElement {
  const [api, setApi] = useState<MagicMemoryApi | null>(null)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [theme, setTheme] = useState<UiTheme>(detectInitialTheme)
  const [locale, setLocale] = useState<UiLocale>(detectInitialLocale)
  const [viewportVariant, setViewportVariant] = useState<PanelVariant>(detectViewportVariant)
  const [explicitView, setExplicitView] = useState<PanelVariant | undefined>(undefined)
  const [projectId, setProjectId] = useState<string | undefined>(undefined)
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)

  const refreshFnRef = useRef<(() => void) | null>(null)

  const bindRefreshCommand = useCallback((refresh: () => void) => {
    refreshFnRef.current = refresh
    return () => {
      if (refreshFnRef.current === refresh) {
        refreshFnRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    ensureMagicMemoryStyles(document)
  }, [])

  useEffect(() => {
    const handleResize = () => {
      setViewportVariant(detectViewportVariant())
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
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
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables)
      }
      if (ctx.styles?.css?.fonts) {
        applyHostFonts(ctx.styles.css.fonts)
      }
      if (typeof ctx.locale === 'string' && ctx.locale.trim().length > 0) {
        setLocale(ctx.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en')
      }
    }

    const app = new App({ name: 'Magic Memory', version: '0.2.0' }, {})

    // Register ALL handlers BEFORE app.connect() so no initial notification is ever missed
    app.ontoolinput = params => {
      if (cancelled) return
      const args =
        params?.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : undefined
      const nextProj = readStringField(args, ['projectId', 'project_id'])
      const nextSess = readStringField(args, ['sessionId', 'session_id'])
      const nextView = readVariantField(args)
      if (nextProj) setProjectId(nextProj)
      if (nextSess) setSessionId(nextSess)
      if (nextView) setExplicitView(nextView)
    }

    app.ontoolresult = result => {
      if (cancelled) return
      const sc =
        result?.structuredContent && typeof result.structuredContent === 'object'
          ? (result.structuredContent as Record<string, unknown>)
          : undefined
      const nextProj = readStringField(sc, ['projectId', 'project_id'])
      const nextSess = readStringField(sc, ['sessionId', 'session_id'])
      const nextView = readVariantField(sc)
      if (nextProj) setProjectId(nextProj)
      if (nextSess) setSessionId(nextSess)
      if (nextView) setExplicitView(nextView)
      refreshFnRef.current?.()
    }

    app.onhostcontextchanged = ctx => {
      applyHostCtx(ctx)
    }

    const connectAndInit = async () => {
      try {
        await app.connect()
        if (cancelled) return
        const ctx = app.getHostContext()
        applyHostCtx(ctx)

        // Wrap connected App with concurrency-limited MCP App transport (max 3 in-flight)
        const transport = createMcpAppTransport(
          app as unknown as McpAppLike,
          DEFAULT_MCP_APP_RPC_TOOL,
        )
        setApi(new MagicMemoryApi(transport))
        setConnectError(null)
      } catch (err: unknown) {
        if (cancelled) return
        setConnectError(err instanceof Error ? err.message : String(err))
      }
    }

    void connectAndInit()

    return () => {
      cancelled = true
    }
  }, [])

  const translator = useMemo(() => createFallbackTranslator(locale), [locale])
  const effectiveVariant: PanelVariant = explicitView ?? viewportVariant

  if (connectError) {
    return (
      <div className="dmm-root" data-dmm-theme={theme} style={{ padding: 16 }}>
        <div className="dmm-banner dmm-banner-error" role="alert">
          <span>Failed to connect Magic Memory MCP App: {connectError}</span>
        </div>
      </div>
    )
  }

  if (!api) {
    return (
      <div className="dmm-root" data-dmm-theme={theme} style={{ padding: 20 }}>
        <div className="dmm-empty">
          <p className="dmm-empty-desc">{translator('header.loading')}</p>
        </div>
      </div>
    )
  }

  return (
    <MemoryPanel
      key={projectId ?? 'default'}
      api={api}
      initialProjectId={projectId}
      sessionId={sessionId}
      t={translator}
      variant={effectiveVariant}
      theme={theme}
      bindRefreshCommand={bindRefreshCommand}
    />
  )
}

function mountApp(): void {
  if (typeof document === 'undefined') return
  const rootEl = document.getElementById('root')
  if (!rootEl) return
  const root = createRoot(rootEl)
  root.render(React.createElement(MagicMemoryMcpApp))
}

mountApp()
