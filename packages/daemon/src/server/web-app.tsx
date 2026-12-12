/**
 * Standalone browser Web UI entry bundled into `dist/web-ui.html`.
 *
 * - Mounts `@magic-memory/ui` `<MemoryPanel variant="page" />` backed by `/api/magic-memory`.
 * - Bootstraps `?token=` -> `localStorage` -> `history.replaceState` URL stripping (no-referrer safe).
 * - Injects EN/ZH language, Light/Dark theme, and Sign Out controls via `MemoryPanel`'s `headerActions`.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme)
  const [lang, setLang] = useState<LangMode>(readInitialLang)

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

  const handleTokenSubmit = useCallback((e: React.FormEvent) => {
    e.preventDefault()
    const cleaned = tokenDraft.trim()
    if (!cleaned) return
    writeStore(TOKEN_KEY, cleaned)
    setToken(cleaned)
    setTokenDraft('')
  }, [tokenDraft])

  const handleClearToken = useCallback(() => { writeStore(TOKEN_KEY, null); setToken('') }, [])
  const t = useMemo(() => createFallbackTranslator(lang), [lang])
  const api = useMemo(
    () => (token ? new MagicMemoryApi(createFetchTransport(window.fetch.bind(window), DAEMON_API_ROUTE, token)) : null),
    [token],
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

  if (api) return <MemoryPanel api={api} variant="page" theme={theme} t={t} headerActions={shellActions} />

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
