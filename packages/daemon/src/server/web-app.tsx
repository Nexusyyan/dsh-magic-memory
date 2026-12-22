/**
 * Standalone browser Web UI entry bundled into `dist/web-ui.html`.
 *
 * - Mounts `@magic-memory/ui` `<MemoryPanel variant="page" />` backed by `/api/magic-memory`.
 * - Bootstraps `?token=` -> `localStorage` -> `history.replaceState` URL stripping (no-referrer safe).
 * - Injects EN/ZH language, Light/Dark theme, and Sign Out controls via `MemoryPanel`'s `headerActions`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  MagicMemoryApi,
  MagicMemoryIcon,
  MemoryPanel,
  createFallbackTranslator,
  createFetchTransport,
  ensureMagicMemoryStyles,
} from '@magic-memory/ui'

const TOKEN_KEY = 'magic-memory:daemon-token'
const THEME_KEY = 'magic-memory:theme'
const LANG_KEY = 'magic-memory:lang'
const DAEMON_API_ROUTE = '/api/magic-memory'
const DAEMON_EVENTS_ROUTE = '/api/magic-memory/events'
const SSE_CHANGE_DEBOUNCE_MS = 250
const SSE_INITIAL_RETRY_MS = 2_000
const SSE_MAX_RETRY_MS = 30_000
const SSE_MAX_CONSECUTIVE_FAILURES = 6

type ThemeMode = 'light' | 'dark'
type LangMode = 'en' | 'zh'

const readStore = (k: string): string | null => { try { return window.localStorage.getItem(k) } catch { return null } }
const writeStore = (k: string, v: string | null): void => {
  try { if (v === null) window.localStorage.removeItem(k); else window.localStorage.setItem(k, v) } catch { /* ignore */ }
}

function bootstrapTokenFromUrl(): string {
  try {
    const url = new URL(window.location.href)
    const queryToken = url.searchParams.get('token')?.trim()
    if (queryToken) {
      writeStore(TOKEN_KEY, queryToken)
      url.searchParams.delete('token')
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
      return queryToken
    }
    return readStore(TOKEN_KEY)?.trim() ?? ''
  } catch {
    return ''
  }
}

function readInitialTheme(): ThemeMode {
  const saved = readStore(THEME_KEY)
  if (saved === 'light' || saved === 'dark') return saved
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function readInitialLang(): LangMode {
  const saved = readStore(LANG_KEY)
  if (saved === 'en' || saved === 'zh') return saved
  return typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function ThemeIcon({ dark }: { dark: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dark ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
        </>
      ) : (
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
      )}
    </svg>
  )
}

export function DaemonWebApp(): React.ReactElement {
  const [token, setToken] = useState<string>(bootstrapTokenFromUrl)
  const [tokenDraft, setTokenDraft] = useState('')
  const [authExpired, setAuthExpired] = useState(false)
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme)
  const [lang, setLang] = useState<LangMode>(readInitialLang)
  const [externalRefreshToken, setExternalRefreshToken] = useState(0)
  const lastRevisionRef = useRef<number | null>(null)

  useEffect(() => {
    ensureMagicMemoryStyles()
    if (typeof document === 'undefined') return
    document.documentElement.style.height = '100%'
    document.body.style.margin = '0'
    document.body.style.height = '100%'
    const rootEl = document.getElementById('root')
    if (rootEl) rootEl.style.height = '100%'
  }, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    writeStore(THEME_KEY, theme)
  }, [theme])

  useEffect(() => { writeStore(LANG_KEY, lang) }, [lang])

  useEffect(() => {
    if (!token || typeof EventSource === 'undefined') return
    let disposed = false
    let source: EventSource | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let retryDelayMs = SSE_INITIAL_RETRY_MS
    let consecutiveFailures = 0

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
    }

    const closeSource = () => {
      if (source) {
        source.close()
        source = null
      }
    }

    const scheduleRefresh = (rawData?: string) => {
      if (disposed) return
      if (rawData) {
        try {
          const parsed = JSON.parse(rawData) as { revision?: unknown }
          if (typeof parsed.revision === 'number') {
            if (lastRevisionRef.current !== null && parsed.revision <= lastRevisionRef.current) return
            lastRevisionRef.current = parsed.revision
          }
        } catch {
          // Non-JSON payload; still trigger refresh
        }
      }
      if (debounceTimer !== null) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        if (!disposed) setExternalRefreshToken(n => n + 1)
      }, SSE_CHANGE_DEBOUNCE_MS)
    }

    const connect = () => {
      if (disposed || source) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const es = new EventSource(DAEMON_EVENTS_ROUTE)
      source = es

      const onConnectedPayload = (ev: MessageEvent) => {
        consecutiveFailures = 0
        retryDelayMs = SSE_INITIAL_RETRY_MS
        if (typeof ev.data !== 'string') return
        try {
          const parsed = JSON.parse(ev.data) as { type?: unknown; revision?: unknown }
          if (typeof parsed.revision === 'number') {
            if (parsed.type === 'change') {
              scheduleRefresh(ev.data)
            } else if (lastRevisionRef.current !== null && parsed.revision > lastRevisionRef.current) {
              scheduleRefresh(ev.data)
            } else {
              lastRevisionRef.current = parsed.revision
            }
          }
        } catch {
          // Ignore malformed heartbeat/connected frame
        }
      }

      es.addEventListener('open', () => {
        consecutiveFailures = 0
        retryDelayMs = SSE_INITIAL_RETRY_MS
      })
      es.addEventListener('message', onConnectedPayload)
      es.addEventListener('change', (ev: Event) => {
        consecutiveFailures = 0
        retryDelayMs = SSE_INITIAL_RETRY_MS
        scheduleRefresh((ev as MessageEvent).data)
      })
      es.addEventListener('error', () => {
        if (disposed) return
        if (es.readyState !== EventSource.CLOSED) return
        closeSource()
        consecutiveFailures += 1
        if (consecutiveFailures > SSE_MAX_CONSECUTIVE_FAILURES) return
        const delay = retryDelayMs
        retryDelayMs = Math.min(SSE_MAX_RETRY_MS, retryDelayMs * 2)
        if (reconnectTimer !== null) clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          connect()
        }, delay)
      })
    }

    const onVisibilityChange = () => {
      if (disposed) return
      if (document.visibilityState === 'visible') {
        consecutiveFailures = 0
        retryDelayMs = SSE_INITIAL_RETRY_MS
        if (!source) connect()
      }
    }

    connect()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      disposed = true
      clearTimers()
      closeSource()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [token])

  const handleTokenSubmit = useCallback((e: React.FormEvent) => {
    e.preventDefault()
    const cleaned = tokenDraft.trim()
    if (!cleaned) return
    writeStore(TOKEN_KEY, cleaned)
    setAuthExpired(false)
    setToken(cleaned)
    setTokenDraft('')
  }, [tokenDraft])

  const handleClearToken = useCallback(() => {
    writeStore(TOKEN_KEY, null)
    setAuthExpired(false)
    setToken('')
  }, [])

  const handleUnauthorized = useCallback(() => {
    writeStore(TOKEN_KEY, null)
    setAuthExpired(true)
    setToken('')
  }, [])

  const t = useMemo(() => createFallbackTranslator(lang), [lang])
  const api = useMemo(
    () => (token ? new MagicMemoryApi(createFetchTransport(window.fetch.bind(window), DAEMON_API_ROUTE, token, handleUnauthorized)) : null),
    [token, handleUnauthorized],
  )

  const shellActions = (
    <>
      <button type="button" className="dmm-btn" onClick={() => setLang(p => (p === 'zh' ? 'en' : 'zh'))} aria-label={t('daemon.langToggleAria')}>
        {t('daemon.langToggle')}
      </button>
      <button
        type="button"
        className="dmm-btn"
        data-testid="theme-toggle"
        onClick={() => setTheme(p => (p === 'dark' ? 'light' : 'dark'))}
        aria-label={theme === 'dark' ? t('daemon.themeToLightAria') : t('daemon.themeToDarkAria')}
      >
        <ThemeIcon dark={theme === 'dark'} />
        <span>{theme === 'dark' ? t('daemon.themeLight') : t('daemon.themeDark')}</span>
      </button>
      {token && <button type="button" className="dmm-btn" onClick={handleClearToken} title={t('daemon.signOutTitle')}>{t('daemon.signOut')}</button>}
    </>
  )

  if (api) {
    return (
      <MemoryPanel
        api={api}
        variant="page"
        theme={theme}
        t={t}
        externalRefreshToken={externalRefreshToken}
        headerActions={shellActions}
      />
    )
  }

  return (
    <div className="dmm-page" data-dmm-theme={theme}>
      <div className="dmm-root" style={{ justifyContent: 'center', alignItems: 'center', padding: 24 }}>
        <div className="dmm-card" style={{ width: 'min(440px, 100%)', padding: 22, gap: 14 }}>
          <div className="dmm-row-between">
            <div className="dmm-title-group">
              <span className="dmm-title-icon"><MagicMemoryIcon size={17} /></span>
              <span className="dmm-title">{t('tab.title')}</span>
            </div>
            <div className="dmm-row">{shellActions}</div>
          </div>
          <h1 className="dmm-section-title">{t('daemon.authTitle')}</h1>
          <p className="dmm-section-desc" style={{ margin: 0 }}>{t('daemon.authDesc')}</p>
          {authExpired && (
            <div className="dmm-banner dmm-banner-error" role="alert" style={{ margin: 0 }} data-testid="daemon-auth-expired">
              <span>{t('daemon.authExpired')}</span>
            </div>
          )}
          <form className="dmm-stack" onSubmit={handleTokenSubmit}>
            <input type="password" className="dmm-input" value={tokenDraft} onChange={e => setTokenDraft(e.target.value)} placeholder={t('daemon.authPlaceholder')} autoComplete="off" spellCheck={false} />
            <button type="submit" className="dmm-btn dmm-btn-primary">{t('daemon.authSubmit')}</button>
          </form>
        </div>
      </div>
    </div>
  )
}

if (typeof document !== 'undefined') {
  const rootEl = document.getElementById('root')
  if (rootEl) createRoot(rootEl).render(<DaemonWebApp />)
}
