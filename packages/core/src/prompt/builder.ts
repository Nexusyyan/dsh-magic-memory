/**
 * Host-agnostic, deterministic KV-cache-stable prompt rendering helpers.
 * Shared across DSH, AGY, and MCP Daemon for baseline snapshots and Auto-Search hints.
 */

import { DEDUP_THRESHOLDS } from '../config.js'
import {
  CJK_CHAR_RE,
  estimateTokens,
  extractCharNgrams,
  extractFtsQueryTerms,
  setJaccard,
} from '../search/tokenizer.js'
import {
  CATEGORY_PRIORITY,
  type MemoryRecord,
  type ProjectMemoryCategory,
  type UnifiedSearchHit,
} from '../shared/types.js'

export interface PromptSection {
  readonly name: string
  readonly text: string
}

export const BASELINE_CATEGORY_ORDER: readonly ProjectMemoryCategory[] = [
  'PROJECT_RULES',
  'CONSTRAINTS',
  'ARCHITECTURE',
  'CONFIG_VALUES',
  'NAMING',
]

const MIN_RULE_IMP = 70
const MIN_ARCH_IMP = 82
const MAX_ARCH_ITEMS = 3
const MIN_CONSTRAINTS_FLOOR = 3
const MIN_ARCH_FLOOR = 2
const MAX_PROJECT_ITEMS = 12
const MAX_ITEM_CHARS = 420
const MAX_SMALL_PROJECT_ITEM_CHARS = 650
const SMALL_PROJECT_ITEM_THRESHOLD = 4
const MAX_AUTO_SEARCH_MEMORY_SNIPPET_CHARS = 320
const MAX_AUTO_SEARCH_EPISODE_SNIPPET_CHARS = 240

const BASELINE_FOOTER =
  '<!-- Only high-priority rules/constraints are preloaded above. Call `ctx_search` for architecture, config, or historical details. If any `[#id]` memory above is outdated, wrong, or duplicated, immediately call `ctx_memory` (`action: "update" | "archive" | "merge"`). -->'
const GLOBAL_ONLY_BASELINE_FOOTER =
  '<!-- No active workspace detected (global-only mode): only global user profile is preloaded. Call `ctx_search` with `all_projects: true` (or `project_id: "*"`) to search memories/episodes across all projects, or pass `cwd` for a specific workspace; use `project_id: "__global__"` and `scope: "global"` when writing cross-session user preferences. -->'
const CONTAINER_DIR_BASELINE_FOOTER =
  '<!-- Multi-repo container workspace detected: project-scoped memories are omitted to avoid cross-repo bleed. Call `ctx_search` with `all_projects: true` (or `project_id: "*"`), or pass `cwd` for a specific child repository, to retrieve project memories and episodes. -->'

const MAX_AUTO_SEARCH_QUERY_CHARS = 500
const AUTO_SEARCH_HEAD_CHARS = 300
const AUTO_SEARCH_TAIL_CHARS = 195

const LEADING_SLASH_CMD_RE = /^\/[a-z][a-z0-9_-]{0,24}\s+/i
const QUOTE_MENTION_RE = /@\[Quote\]/gi
const CONVERSATION_MENTION_RE = /@\[conversation:"([^"]+)"\]/gi
const GENERIC_MENTION_RE = /@\[(?:file|item):[^\]]+\]/gi
const SHELL_PROMPT_PREFIX_RE =
  /^(?:[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\s+[^\n\r]{0,80}?[~$#>]\s+|PS\s+[A-Za-z]:\\[^\n\r>]*>\s+|~\/[^\n\r]{0,80}?\u276f\s+|[A-Za-z]:\\Users\\[^\n\r>]*>\s+)/i

const ATTACHMENT_EXT = '(?:png|jpe?g|webp|gif|mp4|mov|zip|7z|rar|db|log)'
const LOCAL_PREFIX = '(?:[A-Za-z]:[\\\\/]|~\\/|\\/(?!\\/)|\\\\\\\\|\\.\\.?[\\\\/])'
const BARE_BOUNDARY = '(?:^|(?<=[\\s(\\[,;\\uff1a\\uff0c\\u3001]))'
const QUOTED_ATTACHMENT_RE = new RegExp(
  `(?:"${LOCAL_PREFIX}[^"\\r\\n]+?\\.${ATTACHMENT_EXT}"|'${LOCAL_PREFIX}[^'\\r\\n]+?\\.${ATTACHMENT_EXT}')`,
  'gi',
)
const BARE_ATTACHMENT_RE = new RegExp(
  `${BARE_BOUNDARY}${LOCAL_PREFIX}[^\\s'"<>|]+?\\.${ATTACHMENT_EXT}(?![A-Za-z0-9_])`,
  'gi',
)

// Strip only explicit Downloads / temp directories (never ~/Desktop or source trees)
function buildTempOrDownloadsRe(quote?: '"' | "'"): RegExp {
  const seg = quote ? `[^${quote}\\r\\n\\\\/]` : `[^\\s'"<>|\\\\/]`
  const anyChar = quote ? `[^${quote}\\r\\n]` : `[^\\s'"<>|]`
  const body =
    `(?:(?:[A-Za-z]:[\\\\/]|~\\/|\\/(?!\\/))${anyChar}*[\\\\/]Downloads[\\\\/]|\\/(?:private\\/)?tmp\\/|[A-Za-z]:[\\\\/](?:Users[\\\\/]${seg}+[\\\\/]AppData[\\\\/]Local[\\\\/])?Temp[\\\\/])${anyChar}+`
  return quote ? new RegExp(`${quote}${body}${quote}`, 'gi') : new RegExp(`${BARE_BOUNDARY}${body}`, 'gi')
}
const DQ_TEMP_OR_DOWNLOADS_RE = buildTempOrDownloadsRe('"')
const SQ_TEMP_OR_DOWNLOADS_RE = buildTempOrDownloadsRe("'")
const BARE_TEMP_OR_DOWNLOADS_RE = buildTempOrDownloadsRe()

const BANNER_LINE_RE = /={3,}[^\r\n]*={3,}/g
const BRACKET_BLOCK_RE = /\{[^{}]*\}|\[[^\[\]]*\]/g
const KV_TOKEN_RE = /\b[A-Za-z_][A-Za-z0-9_.-]*=[^\s|,;)\]}>]+/g
const IDENT_LABEL_RE = /\b[A-Za-z_][A-Za-z0-9_.-]*:/g
const PROSE_WORD_RE = /[A-Za-z]{2,}/g
const PROMPT_BOUNDARY_TAG_RE =
  /<(\/?\s*(?:magic-memory-baseline|project-memory|user-profile|memory-recall-hint|memory-updates)\b[^>]*)>/gi
const DANGLING_BOUNDARY_TAG_RE =
  /<(\/?\s*(?:magic-memory-baseline|project-memory|user-profile|memory-recall-hint|memory-updates)\b)/gi

/** Neutralize XML tags that could prematurely close or spoof Magic Memory prompt envelopes. */
export function sanitizePromptEnvelopeText(raw: string): string {
  return raw
    .replace(PROMPT_BOUNDARY_TAG_RE, '&lt;$1&gt;')
    .replace(DANGLING_BOUNDARY_TAG_RE, '&lt;$1')
}

function escapeXmlAttr(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Baseline admission safety gate:
 * - Strictly excludes `conflict` and `stale` memories from session baseline injection.
 * - Excludes unverified `extractor` memories until audited/verified or confirmed.
 */
export function isBaselineEligibleMemory(memory: MemoryRecord): boolean {
  if (memory.verificationState === 'conflict' || memory.verificationState === 'stale') {
    return false
  }
  if (memory.sourceKind === 'extractor' && memory.verificationState === 'unverified') {
    return false
  }
  return true
}

/**
 * General structural-dump detector: strips banners, bracketed JSON/dict blocks, and dense
 * key=value rows on a scratch copy and skips only when negligible prose tokens remain.
 */
function isStructuredDump(rawText: string): boolean {
  const trimmed = rawText.trim()
  if (!trimmed || !/[{[\]=]/.test(trimmed)) return false

  let residual = trimmed
  const bannerCount = residual.match(BANNER_LINE_RE)?.length ?? 0
  if (bannerCount > 0) residual = residual.replace(BANNER_LINE_RE, ' ')
  for (let pass = 0; pass < 3; pass++) {
    const next = residual.replace(BRACKET_BLOCK_RE, ' ')
    if (next === residual) break
    residual = next
  }
  if ((residual.match(KV_TOKEN_RE)?.length ?? 0) >= 2) {
    residual = residual.replace(KV_TOKEN_RE, ' ')
  }

  const origNonWs = trimmed.replace(/\s+/g, '').length
  const afterStructNonWs = residual.replace(/\s+/g, '').length
  if (afterStructNonWs === origNonWs) return false

  residual = residual.replace(IDENT_LABEL_RE, ' ')
  for (const ch of residual) if (CJK_CHAR_RE.test(ch)) return false

  const proseWords = residual.match(PROSE_WORD_RE)?.length ?? 0
  if (proseWords === 0) return true
  const strippedRatio = origNonWs > 0 ? (origNonWs - afterStructNonWs) / origNonWs : 0
  return bannerCount >= 2 && proseWords <= 4 && strippedRatio >= 0.55
}

/** CJK-weighted prompt length for PreInvocation Auto-Search gating (CJK=1.4, other=1.0). */
export function effectiveAutoSearchPromptLength(text: string): number {
  let weighted = 0
  for (const ch of text.trim()) {
    if (/\s/.test(ch)) continue
    weighted += CJK_CHAR_RE.test(ch) ? 1.4 : 1.0
  }
  return Math.round(weighted)
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g
const STACK_TRACE_LINE_RE = /^\s*(?:Traceback \(most recent call last\):|File "[^"]+", line \d+|at\s+[^\n]+\([^)\n]+:\d+:\d+\)|SyntaxError:|TypeError:|ReferenceError:|Error:)/i

function stripPastedLogsAndMinifiedCode(raw: string): string {
  let working = raw
  // If fenced code blocks exist alongside natural-language prose, drop the code blocks so
  // pasted logs/JSON/snippets do not hijack Auto-Search keywords.
  if (working.includes('```')) {
    const withoutFences = working.replace(FENCED_CODE_BLOCK_RE, ' ').trim()
    if (effectiveAutoSearchPromptLength(withoutFences) >= 10) {
      working = withoutFences
    }
  }
  const lines = working.split(/\r?\n/)
  if (lines.length <= 1) {
    const single = lines[0]?.trim() ?? ''
    if (single.length >= 240) {
      const wsCount = (single.match(/\s/g) ?? []).length
      if (wsCount / single.length < 0.03) return ''
    }
    return working
  }
  const kept: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (STACK_TRACE_LINE_RE.test(trimmed)) continue
    if (trimmed.length >= 240) {
      const wsCount = (trimmed.match(/\s/g) ?? []).length
      if (wsCount / trimmed.length < 0.03) continue
    }
    kept.push(trimmed)
  }
  return kept.length > 0 ? kept.join(' ') : working
}

/**
 * Strip UI mentions, shell prefixes, pure structural dumps, pasted code/logs, attachment paths,
 * and explicit temp/Downloads paths before Auto-Search, preserving head + tail on long prompts.
 */
export function sanitizeAutoSearchPrompt(rawPrompt: string): string {
  let text = rawPrompt.trim()
  if (!text || isStructuredDump(text)) return ''

  text = stripPastedLogsAndMinifiedCode(text)
    .replace(QUOTE_MENTION_RE, ' ')
    .replace(CONVERSATION_MENTION_RE, ' $1 ')
    .replace(GENERIC_MENTION_RE, ' ')
    .replace(DQ_TEMP_OR_DOWNLOADS_RE, ' ')
    .replace(SQ_TEMP_OR_DOWNLOADS_RE, ' ')
    .replace(BARE_TEMP_OR_DOWNLOADS_RE, ' ')
    .replace(QUOTED_ATTACHMENT_RE, ' ')
    .replace(BARE_ATTACHMENT_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SHELL_PROMPT_PREFIX_RE, '')
    .trim()
    .replace(LEADING_SLASH_CMD_RE, '')
    .trim()
  if (!text || isStructuredDump(text)) return ''

  if (text.length > MAX_AUTO_SEARCH_QUERY_CHARS) {
    text = `${text.slice(0, AUTO_SEARCH_HEAD_CHARS).trimEnd()} ... ${text.slice(-AUTO_SEARCH_TAIL_CHARS).trimStart()}`
  }
  return text
}

export const STATIC_MEMORY_SYSTEM_PROMPT = [
  '## Cross-Session Magic Memory',
  'You have durable cross-session memory backed by `ctx_memory` and `ctx_search`:',
  '- High-priority project rules/constraints and user preferences are preloaded at session start (and re-anchored after compaction). Detailed architecture, config values, and naming conventions live in the index and are retrieved on demand.',
  '- Before modifying unfamiliar modules or relying on prior decisions/configs, call `ctx_search` (especially when a `<memory-recall-hint>` appears). By default `ctx_search` queries `memory` and `episode`; explicitly pass `sources: ["session"]` when you need verbatim prior conversation logs.',
  '- Actively keep memory clean: when you fix a bug, refactor, rename, or spot an injected/recalled `[#id]` memory that is outdated, wrong, duplicated, or ephemeral, immediately call `ctx_memory` with `action: "update"`, `"archive"` (supports single `id` or batch `ids`), or `"merge"` rather than leaving stale records behind.',
  '- When you discover a durable project rule, architectural decision, hard constraint, exact config value, or naming convention -- or when the user asks you to remember something -- call `ctx_memory` (`action: "write"`, concise <= 260 chars).',
  '- Never store secrets, API keys, passwords, global AGENTS.md boilerplate, or transient run metrics (test counts, CI run IDs, PIDs, temporary paths) in `ctx_memory`.',
].join('\n')

function compareByBaselinePriority(a: MemoryRecord, b: MemoryRecord): number {
  return (CATEGORY_PRIORITY[a.category] ?? 99) - (CATEGORY_PRIORITY[b.category] ?? 99)
    || Number(b.pinned) - Number(a.pinned)
    || b.importance - a.importance
    || a.id - b.id
}

function compareForDedup(a: MemoryRecord, b: MemoryRecord): number {
  return Number(b.pinned) - Number(a.pinned)
    || b.importance - a.importance
    || b.updatedAt - a.updatedAt
    || b.id - a.id
}

function formatBudgetedContent(memory: MemoryRecord, maxItemChars: number): string {
  const text = sanitizePromptEnvelopeText(memory.content.trim())
  if (maxItemChars <= 0 || text.length <= maxItemChars) return text
  const suffix = `... [ctx_memory get #${memory.id}]`
  return `${text.slice(0, Math.max(40, maxItemChars - suffix.length)).trimEnd()}${suffix}`
}

function selectFloorProtectedIds(memories: readonly MemoryRecord[]): Set<number> {
  const ids = new Set<number>(memories.filter(m => m.pinned).map(m => m.id))
  const reserve = (cat: ProjectMemoryCategory, floor: number) => {
    let count = memories.filter(m => m.category === cat && ids.has(m.id)).length
    for (const m of memories) {
      if (count >= floor) break
      if (m.category === cat && !ids.has(m.id)) {
        ids.add(m.id)
        count += 1
      }
    }
  }
  reserve('CONSTRAINTS', MIN_CONSTRAINTS_FLOOR)
  reserve('ARCHITECTURE', Math.min(MIN_ARCH_FLOOR, MAX_ARCH_ITEMS))
  return ids
}

/**
 * Filter project/workspace memories for `SessionStart` baseline: deduplicates within category
 * and reserves floor quotas (`CONSTRAINTS >= 3`, `ARCHITECTURE >= 2`) before filling remaining slots.
 */
export function selectBaselineProjectMemories(memories: readonly MemoryRecord[]): MemoryRecord[] {
  const byCategory = new Map<string, MemoryRecord[]>()
  for (const m of memories) {
    if (!isBaselineEligibleMemory(m)) continue
    const ok = m.pinned
      || ((m.category === 'PROJECT_RULES' || m.category === 'CONSTRAINTS') && m.importance >= MIN_RULE_IMP)
      || (m.category === 'ARCHITECTURE' && m.importance >= MIN_ARCH_IMP)
    if (!ok) continue
    const list = byCategory.get(m.category)
    if (list) list.push(m)
    else byCategory.set(m.category, [m])
  }

  const deduped: MemoryRecord[] = []
  for (const [cat, group] of byCategory) {
    const kept: Array<{ readonly mem: MemoryRecord; ngrams?: Set<string>; terms?: Set<string> }> = []
    for (const cand of [...group].sort(compareForDedup)) {
      if (cand.pinned) {
        kept.push({ mem: cand })
        continue
      }
      const candGrams = extractCharNgrams(cand.content)
      const candTerms = new Set(extractFtsQueryTerms(cand.content))
      let isDup = false
      for (const entry of kept) {
        if (!entry.ngrams) entry.ngrams = extractCharNgrams(entry.mem.content)
        const ngramSim = setJaccard(candGrams, entry.ngrams)
        if (ngramSim >= DEDUP_THRESHOLDS.baselinePromptLexical) {
          isDup = true
          break
        }
        if (candTerms.size >= 3) {
          if (!entry.terms) entry.terms = new Set(extractFtsQueryTerms(entry.mem.content))
          if (entry.terms.size >= 3 && setJaccard(candTerms, entry.terms) >= DEDUP_THRESHOLDS.baselinePromptLexical) {
            isDup = true
            break
          }
        }
      }
      if (!isDup) {
        kept.push({ mem: cand, ngrams: candGrams, terms: candTerms })
      }
    }
    const keptMems = kept.map(k => k.mem)
    if (cat === 'ARCHITECTURE') {
      deduped.push(
        ...keptMems.filter(m => m.pinned),
        ...keptMems.filter(m => !m.pinned).sort(compareByBaselinePriority).slice(0, MAX_ARCH_ITEMS),
      )
    } else {
      deduped.push(...keptMems)
    }
  }

  deduped.sort(compareByBaselinePriority)
  if (deduped.length <= MAX_PROJECT_ITEMS) return deduped

  const protectedIds = selectFloorProtectedIds(deduped)
  const chosen = deduped.filter(m => protectedIds.has(m.id))
  for (const m of deduped) {
    if (chosen.length >= MAX_PROJECT_ITEMS) break
    if (!protectedIds.has(m.id)) chosen.push(m)
  }
  return chosen.sort(compareByBaselinePriority)
}

function renderBudgetedLines<T>(
  items: readonly T[],
  budgetTokens: number,
  formatLine: (item: T) => string,
): { text: string; included: T[] } {
  if (items.length === 0 || budgetTokens <= 0) return { text: '', included: [] }
  const lines: string[] = []
  const included: T[] = []
  let used = 0
  for (const item of items) {
    const line = formatLine(item)
    const cost = estimateTokens(line)
    if (used + cost > budgetTokens && lines.length > 0) break
    lines.push(line)
    included.push(item)
    used += cost
  }
  return { text: lines.join('\n'), included }
}

/** Admit pinned and category floor items first against token budget, then render in canonical order. */
function renderCategorizedProjectMemories(
  memories: readonly MemoryRecord[],
  budgetTokens: number,
  maxItemChars: number,
): { text: string; includedIds: number[] } {
  if (memories.length === 0 || budgetTokens <= 0) return { text: '', includedIds: [] }
  const protectedIds = selectFloorProtectedIds(memories)
  const ordered = [...memories.filter(m => protectedIds.has(m.id)), ...memories.filter(m => !protectedIds.has(m.id))]
  const byCat = new Map<ProjectMemoryCategory, { id: number; line: string }[]>()
  let used = 0
  let total = 0

  for (const m of ordered) {
    const cat = m.category as ProjectMemoryCategory
    const line = `- [#${m.id}] ${formatBudgetedContent(m, maxItemChars)}`
    const bucket = byCat.get(cat)
    const cost = (bucket ? 0 : estimateTokens(`### ${cat}`)) + estimateTokens(line)
    if (used + cost > budgetTokens && total > 0) continue
    if (bucket) bucket.push({ id: m.id, line })
    else byCat.set(cat, [{ id: m.id, line }])
    used += cost
    total += 1
  }

  const sections: string[] = []
  const includedIds: number[] = []
  for (const cat of BASELINE_CATEGORY_ORDER) {
    const entries = byCat.get(cat)
    if (!entries?.length) continue
    sections.push(`### ${cat}\n${entries.map(e => e.line).join('\n')}`)
    for (const e of entries) includedIds.push(e.id)
  }
  return { text: sections.join('\n\n'), includedIds }
}

export interface RenderedBaselinePayload {
  readonly text: string
  readonly sections: readonly PromptSection[]
  readonly includedIds: readonly number[]
}

export function renderBaselinePayload(params: {
  readonly displayName: string
  readonly userProfile: readonly MemoryRecord[]
  readonly projectMemories: readonly MemoryRecord[]
  readonly userProfileBudgetTokens: number
  readonly baselineBudgetTokens: number
  readonly globalOnly?: boolean
  readonly containerDir?: boolean
}): RenderedBaselinePayload | null {
  const sections: PromptSection[] = []
  const includedIds: number[] = []
  const globalOnly = params.globalOnly === true
  const containerDir = params.containerDir === true && !globalOnly

  const eligibleProfile = params.userProfile.filter(isBaselineEligibleMemory)
  const profile = renderBudgetedLines(
    eligibleProfile,
    params.userProfileBudgetTokens,
    m => `- [#${m.id}] ${sanitizePromptEnvelopeText(m.content.trim())}`,
  )
  if (profile.text) {
    sections.push({ name: 'user-profile', text: `<user-profile>\n${profile.text}\n</user-profile>` })
    for (const m of profile.included) includedIds.push(m.id)
  }

  if (!globalOnly && !containerDir) {
    const selected = selectBaselineProjectMemories(params.projectMemories)
    const effectiveMaxItemChars =
      selected.length <= SMALL_PROJECT_ITEM_THRESHOLD ? MAX_SMALL_PROJECT_ITEM_CHARS : MAX_ITEM_CHARS
    const proj = renderCategorizedProjectMemories(selected, params.baselineBudgetTokens, effectiveMaxItemChars)
    if (proj.text) {
      sections.push({
        name: 'project-memory',
        text: `<project-memory project="${escapeXmlAttr(params.displayName)}">\n${proj.text}\n</project-memory>`,
      })
      includedIds.push(...proj.includedIds)
    }
  }

  if (sections.length === 0) return null
  const footer = globalOnly ? GLOBAL_ONLY_BASELINE_FOOTER : containerDir ? CONTAINER_DIR_BASELINE_FOOTER : BASELINE_FOOTER
  const text = ['<magic-memory-baseline>', ...sections.map(s => s.text), footer, '</magic-memory-baseline>'].join('\n\n')
  return { text, sections, includedIds }
}

export interface RenderedAutoSearchHint {
  readonly text: string
  readonly hitCount: number
  readonly qualifiedHits: readonly UnifiedSearchHit[]
}

export function renderAutoSearchHint(hits: readonly UnifiedSearchHit[], scoreThreshold: number): RenderedAutoSearchHint | null {
  const qualified = hits.filter(
    h => h.verificationState !== 'conflict' && (h.decisionScore ?? h.score) >= scoreThreshold,
  )
  if (qualified.length === 0) return null
  const hasCross = qualified.some(h => Boolean(h.projectName))
  const hintLines = qualified.map(h => {
    const normalized = h.content.replace(/\s+/g, ' ').trim()
    const cap = h.source === 'memory' ? MAX_AUTO_SEARCH_MEMORY_SNIPPET_CHARS : MAX_AUTO_SEARCH_EPISODE_SNIPPET_CHARS
    const clipped = normalized.length <= cap ? normalized : `${normalized.slice(0, cap - 3).trimEnd()}...`
    const snippet = sanitizePromptEnvelopeText(clipped)
    const title = sanitizePromptEnvelopeText(h.title)
    const projectTag = h.projectName ? `, project=${escapeXmlAttr(h.projectName)}` : ''
    const relTag = h.decisionScore !== undefined ? `, rel=${h.decisionScore.toFixed(2)}` : ''
    const staleTag = h.verificationState === 'stale' ? ' [STALE]' : ''
    return `- (${h.source} #${h.id}${projectTag}, score=${h.score.toFixed(2)}${relTag})${staleTag} ${title}: ${snippet}`
  })
  const guidance = hasCross
    ? 'Potentially relevant historical memories/episodes found (not yet in context). Call `ctx_search` (pass `all_projects: true` for cross-project items) for full details, or `ctx_memory` (`action: "update" | "archive"`) if any recalled `#id` is outdated:'
    : 'Potentially relevant historical memories/episodes found (not yet in context). Call `ctx_search` for full details, or `ctx_memory` (`action: "update" | "archive"`) if any recalled `#id` is outdated:'
  const text = ['<memory-recall-hint>', guidance, ...hintLines, '</memory-recall-hint>'].join('\n')
  return { text, hitCount: qualified.length, qualifiedHits: qualified }
}
