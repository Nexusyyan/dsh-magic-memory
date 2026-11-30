/**
 * Standalone browser Web UI entry bundled into `dist/web-ui.html`.
 *
 * Features:
 * - Mounts `@magic-memory/ui` `<MemoryPanel variant="page" />` backed by `/api/magic-memory`.
 * - Token bootstrap: reads `?token=` query param -> persists to `localStorage` -> strips
 *   the query param via `history.replaceState` so tokens never linger in browser history.
 * - Clean top bar with Light/Dark theme toggle persisted in `localStorage` and applied
 *   via `document.documentElement.setAttribute('data-theme', theme)`.
 * - Bilingual EN/ZH toggle persisted in `localStorage`.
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

const TOKEN_STORAGE_KEY = 'magic-memory:daemon-token'
const THEME_STORAGE_KEY = 'magic-memory:theme'
const LANG_STORAGE_KEY = 'magic-memory:lang'
const DAEMON_API_ROUTE = '/api/magic-memory'

type ThemeMode = 'light' | 'dark'
type LangMode = 'en' | 'zh'

function bootstrapTokenFromUrl(): string {
  try {
    const url = new URL(window.location.href)
    const queryToken = url.searchParams.get('token')?.trim()
    if (queryToken && queryToken.length > 0) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, queryToken)
      url.searchParams.delete('token')
      const cleanPath = `${url.pathname}${url.search}${url.hash}`
      window.history.replaceState(null, '', cleanPath)
      return queryToken
    }
    return window.localStorage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? ''
  } catch {
    return ''
  }
}

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // Ignore storage access failures
  }
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark'
  }
  return 'light'
}

function readInitialLang(): LangMode {
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY)
    if (saved === 'en' || saved === 'zh') return saved
  } catch {
    // Ignore storage access failures
  }
  if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}

function SunIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  )
}

function MoonIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  )
}

const SHELL_STYLES = `
*, *::before, *::after { box-sizing: border-box; }
html, body, #root {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--dmm-bg-base, #ffffff);
  color: var(--dmm-text-primary, #111827);
  font-family: var(--dmm-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
  -webkit-font-smoothing: antialiased;
}
:root[data-theme="dark"], :root[data-theme="dark"] body, :root[data-theme="dark"] #root {
  background: #14171c;
  color: #edf1f7;
}
.dmm-daemon-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}
.dmm-daemon-topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--dmm-border, rgba(17, 24, 39, 0.1));
  background: var(--dmm-bg-elevated, rgba(255, 255, 255, 0.92));
  backdrop-filter: blur(8px);
}
:root[data-theme="dark"] .dmm-daemon-topbar {
  background: rgba(20, 23, 28, 0.92);
  border-bottom-color: rgba(255, 255, 255, 0.1);
}
.dmm-daemon-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.dmm-daemon-brand-name {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.dmm-daemon-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: rgba(59, 130, 246, 0.12);
  color: #2563eb;
  white-space: nowrap;
}
:root[data-theme="dark"] .dmm-daemon-pill {
  background: rgba(96, 165, 250, 0.18);
  color: #93c5fd;
}
.dmm-daemon-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.dmm-daemon-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dmm-border, rgba(17, 24, 39, 0.14));
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}
.dmm-daemon-btn:hover {
  background: rgba(128, 128, 128, 0.1);
}
:root[data-theme="dark"] .dmm-daemon-btn {
  border-color: rgba(255, 255, 255, 0.14);
}
.dmm-daemon-main {
  flex: 1;
  width: 100%;
}
.dmm-daemon-auth-wrap {
  max-width: 440px;
  margin: 64px auto;
  padding: 24px;
  border-radius: 12px;
  border: 1px solid var(--dmm-border, rgba(17, 24, 39, 0.12));
  background: var(--dmm-bg-surface, #f9fafb);
}
:root[data-theme="dark"] .dmm-daemon-auth-wrap {
  background: #1c2028;
  border-color: rgba(255, 255, 255, 0.12);
}
.dmm-daemon-auth-title {
  margin: 0 0 8px 0;
  font-size: 16px;
  font-weight: 600;
}
.dmm-daemon-auth-desc {
  margin: 0 0 16px 0;
  font-size: 13px;
  line-height: 1.5;
  opacity: 0.78;
}
.dmm-daemon-auth-input {
  width: 100%;
  height: 36px;
  padding: 0 10px;
  margin-bottom: 12px;
  border-radius: 8px;
  border: 1px solid var(--dmm-border, rgba(17, 24, 39, 0.18));
  background: transparent;
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}
:root[data-theme="dark"] .dmm-daemon-auth-input {
  border-color: rgba(255, 255, 255, 0.2);
}
.dmm-daemon-auth-submit {
  width: 100%;
  height: 36px;
  border: none;
  border-radius: 8px;
  background: #2563eb;
  color: #ffffff;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.dmm-daemon-auth-submit:hover {
  background: #1d4ed8;
}
@media (max-width: 520px) {
  .dmm-daemon-topbar {
    padding: 8px 12px;
  }
  .dmm-daemon-pill {
    display: none;
  }
}
`

function ensureShellStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById('magic-memory-daemon-shell-styles')) return
  const style = document.createElement('style')
  style.id = 'magic-memory-daemon-shell-styles'
  style.textContent = SHELL_STYLES
  document.head.appendChild(style)
}

export function DaemonWebApp(): React.ReactElement {
  const [token, setToken] = useState<string>(() => bootstrapTokenFromUrl())
  const [tokenDraft, setTokenDraft] = useState<string>('')
  const [theme, setTheme] = useState<ThemeMode>(() => readInitialTheme())
  const [lang, setLang] = useState<LangMode>(() => readInitialLang())

  useEffect(() => {
    ensureMagicMemoryStyles()
    ensureShellStyles()
  }, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      // Ignore storage failures
    }
  }, [theme])

  useEffect(() => {
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, lang)
    } catch {
      // Ignore storage failures
    }
  }, [lang])

  const toggleTheme = useCallback(() => {
    setTheme(prev => (prev === 'dark' ? 'light' : 'dark'))
  }, [])

  const toggleLang = useCallback(() => {
    setLang(prev => (prev === 'zh' ? 'en' : 'zh'))
  }, [])

  const handleTokenSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault()
      const cleaned = tokenDraft.trim()
      if (!cleaned) return
      try {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, cleaned)
      } catch {
        // Ignore storage failures
      }
      setToken(cleaned)
      setTokenDraft('')
    },
    [tokenDraft],
  )

  const handleClearToken = useCallback(() => {
    try {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY)
    } catch {
      // Ignore storage failures
    }
    setToken('')
  }, [])

  const t = useMemo(() => createFallbackTranslator(lang), [lang])

  const api = useMemo(() => {
    if (!token) return null
    const transport = createFetchTransport(window.fetch.bind(window), DAEMON_API_ROUTE, token)
    return new MagicMemoryApi(transport)
  }, [token])

  return (
    <div className="dmm-daemon-shell" data-theme={theme}>
      <header className="dmm-daemon-topbar">
        <div className="dmm-daemon-brand">
          <MagicMemoryIcon size={18} />
          <span className="dmm-daemon-brand-name">Magic Memory</span>
          <span className="dmm-daemon-pill">Daemon Console</span>
        </div>

        <div className="dmm-daemon-actions">
          <button
            type="button"
            className="dmm-daemon-btn"
            onClick={toggleLang}
            aria-label={lang === 'zh' ? 'Switch to English' : '切换为中文'}
          >
            {lang === 'zh' ? 'EN' : '中文'}
          </button>

          <button
            type="button"
            className="dmm-daemon-btn"
            data-testid="theme-toggle"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
            <span>{theme === 'dark' ? (lang === 'zh' ? '浅色' : 'Light') : (lang === 'zh' ? '深色' : 'Dark')}</span>
          </button>

          {token && (
            <button
              type="button"
              className="dmm-daemon-btn"
              onClick={handleClearToken}
              title="Clear stored daemon bearer token"
            >
              {lang === 'zh' ? '清除令牌' : 'Sign Out'}
            </button>
          )}
        </div>
      </header>

      <div className="dmm-daemon-main">
        {api ? (
          <MemoryPanel api={api} variant="page" theme={theme} t={t} />
        ) : (
          <div className="dmm-daemon-auth-wrap">
            <h1 className="dmm-daemon-auth-title">
              {lang === 'zh' ? '需要 Daemon Bearer Token' : 'Daemon Bearer Token Required'}
            </h1>
            <p className="dmm-daemon-auth-desc">
              {lang === 'zh'
                ? '请粘贴 ~/.magic-memory/daemon.token 中的令牌，或使用带 ?token=... 的完整控制台 URL 打开。'
                : 'Paste the bearer token from ~/.magic-memory/daemon.token, or open the console URL with ?token=...'}
            </p>
            <form onSubmit={handleTokenSubmit}>
              <input
                type="password"
                className="dmm-daemon-auth-input"
                value={tokenDraft}
                onChange={e => setTokenDraft(e.target.value)}
                placeholder="Paste 64-char hex bearer token"
                autoComplete="off"
                spellCheck={false}
              />
              <button type="submit" className="dmm-daemon-auth-submit">
                {lang === 'zh' ? '连接控制台' : 'Connect Console'}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  )
}

if (typeof document !== 'undefined') {
  const rootEl = document.getElementById('root')
  if (rootEl) {
    createRoot(rootEl).render(<DaemonWebApp />)
  }
}
