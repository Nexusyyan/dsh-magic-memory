/**
 * Bilingual (`en` & `zh`) UI copy for `@magic-memory/ui` (DSH, AGY MCP App, and Standalone Daemon Web UI).
 * Locale strings live in UTF-8 JSON files (`./locales/en.json`, `./locales/zh-CN.json`) so all TypeScript
 * source files remain 100% pure 7-bit ASCII.
 */

import enDictJson from './locales/en.json' with { type: 'json' }
import zhDictJson from './locales/zh-CN.json' with { type: 'json' }

export const MAGIC_MEMORY_NS = 'magicMemory' as const

export type MagicMemoryLocaleKey = keyof typeof enDictJson

export const EN_DICT: Readonly<Record<MagicMemoryLocaleKey, string>> = enDictJson
export const ZH_DICT: Readonly<Record<MagicMemoryLocaleKey, string>> = zhDictJson

export type TranslateFn = (key: MagicMemoryLocaleKey, params?: Record<string, unknown>) => string

export function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, k: string) => (params[k] !== undefined ? String(params[k]) : `{${k}}`))
}

export function createFallbackTranslator(lang: 'en' | 'zh' = 'en'): TranslateFn {
  const dict = lang === 'zh' ? ZH_DICT : EN_DICT
  return (key, params) => interpolate(dict[key] ?? EN_DICT[key] ?? key, params)
}
