/**
 * Host-agnostic, deterministic KV-cache-stable prompt rendering helpers.
 * Shared across DSH, AGY, and MCP Daemon so baseline snapshots, manual `/ctx-sync`
 * deltas, and tail-only Auto-Search hints use identical formatting & token budgeting.
 */

import {
  estimateTokens,
  extractFtsQueryTerms,
  ngramJaccardSimilarity,
} from '../search/tokenizer.js'
import {
  CATEGORY_PRIORITY,
  type MemoryMutationRecord,
  type MemoryRecord,
  type NoteRecord,
  type ProjectMemoryCategory,
  type UnifiedSearchHit,
} from '../shared/types.js'

export interface PromptSection {
  readonly name: string
  readonly text: string
}

/**
 * Deterministic rendering order matching `CATEGORY_PRIORITY` so high-value
 * rules and constraints are always budgeted ahead of architecture/config details.
 */
export const BASELINE_CATEGORY_ORDER: readonly ProjectMemoryCategory[] = [
  'PROJECT_RULES',
  'CONSTRAINTS',
  'ARCHITECTURE',
  'CONFIG_VALUES',
  'NAMING',
]

export interface BaselineSelectionPolicy {
  readonly minRuleConstraintImportance?: number
  readonly minArchitectureImportance?: number
  readonly maxArchitectureItems?: number
  readonly minConstraintFloor?: number
  readonly minArchitectureFloor?: number
  readonly dedupJaccardThreshold?: number
  readonly includeConfigAndNamingUnpinned?: boolean
  readonly maxProjectItems?: number
  readonly maxItemChars?: number
}

export const DEFAULT_BASELINE_SELECTION_POLICY: Required<BaselineSelectionPolicy> = {
  minRuleConstraintImportance: 70,
  minArchitectureImportance: 82,
  maxArchitectureItems: 3,
  minConstraintFloor: 3,
  minArchitectureFloor: 2,
  dedupJaccardThreshold: 0.65,
  includeConfigAndNamingUnpinned: false,
  maxProjectItems: 12,
  maxItemChars: 360,
}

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
const GENERIC_POSIX_PATH_RE =
  /(?:"(?:\/Users\/[^/\r\n"]+\/(?:Downloads|Desktop|Documents|Library|\.gemini)\/[^"\r\n]+|\/private\/tmp\/[^"\r\n]+)"|'(?:\/Users\/[^/\r\n']+\/(?:Downloads|Desktop|Documents|Library|\.gemini)\/[^'\r\n]+|\/private\/tmp\/[^'\r\n]+)'|(?:\/Users\/[^/\s'"]+\/(?:Downloads|Desktop|Documents|Library|\.gemini)\/[^\s'"]+|\/private\/tmp\/[^\s'"]+))/gi
const GENERIC_WIN_PATH_RE =
  /(?:"[A-Za-z]:[\\/](?:Users[\\/][^\\/\r\n"]+[\\/](?:Downloads|Desktop|Documents|AppData|\.gemini)|(?:Backup[\\/])?(?:Downloads|Archives|Temp)|(?:[^\\/\r\n"]+[\\/])*ComfyUI[\\/]output)[\\/][^"\r\n]+"|'[A-Za-z]:[\\/](?:Users[\\/][^\\/\r\n']+[\\/](?:Downloads|Desktop|Documents|AppData|\.gemini)|(?:Backup[\\/])?(?:Downloads|Archives|Temp)|(?:[^\\/\r\n']+[\\/])*ComfyUI[\\/]output)[\\/][^'\r\n]+'|[A-Za-z]:[\\/](?:Users[\\/][^\\/\s'"]+[\\/](?:Downloads|Desktop|Documents|AppData|\.gemini)|(?:Backup[\\/])?(?:Downloads|Archives|Temp)|(?:[^\\/\s'"]+[\\/])*ComfyUI[\\/]output)[\\/][^\s'"]+)/gi
const MEDIA_ARCHIVE_EXT = '(?:png|jpe?g|webp|gif|mp4|mov|zip|7z|rar)'
const QUOTED_LOCAL_MEDIA_PATH_RE = new RegExp(
  `(?:"(?:[A-Za-z]:[\\\\/]|~\\/|\\/(?!\\/)|\\\\\\\\|\\.\\.?[\\\\/])[^"\\r\\n]+?\\.${MEDIA_ARCHIVE_EXT}"|'(?:[A-Za-z]:[\\\\/]|~\\/|\\/(?!\\/)|\\\\\\\\|\\.\\.?[\\\\/])[^'\\r\\n]+?\\.${MEDIA_ARCHIVE_EXT}')`,
  'gi',
)
const BARE_LOCAL_MEDIA_PATH_RE = new RegExp(
  `(?:^|(?<=[\\s(\\[,;\\uff1a\\uff0c\\u3001]))(?:[A-Za-z]:[\\\\/]|~\\/|\\/(?!\\/)|\\\\\\\\|\\.\\.?[\\\\/])[^\\s'"<>|]+?\\.${MEDIA_ARCHIVE_EXT}(?![A-Za-z0-9_])`,
  'gi',
)
const EXPLICIT_PROBE_BANNER_RE =
  /={3,}\s*[^=\n\r]{0,80}\b(?:SANITIZED\s+JSON\s+PROBE|JSON\s+PROBE|SCHEMA\s+PROBE)\b[^=\n\r]{0,80}={3,}/i
const SECTION_HEADER_RE = /={3,}\s*[^=\n\r]{2,100}?\s*={3,}/g
const SCHEMA_TYPE_UNIQ_RE = /\btype\s*=\s*[A-Za-z0-9_|,<>[\]().-]+\s*\|\s*uniq\s*=\s*\d+/gi
const SCHEMA_PRESENT_RE = /\bpresent\s*=\s*\d+\s*\/\s*\d+/gi
const QUOTED_KV_PAIR_RE =
  /['"][^'"\n\r]{1,64}['"]\s*:\s*(?:-?\d+(?:\.\d+)?|true|false|null|none|['"\[{])/gi
const STRUCT_PUNCT_CHAR_RE = /[{}:'[\]"]/g
const CJK_HAN_CHAR_RE = /[\u3400-\u9fff]/
const WHITESPACE_CHAR_RE = /\s/

function isMachineProbeOrStructuredDump(rawText: string): boolean {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) return false

  if (EXPLICIT_PROBE_BANNER_RE.test(trimmed)) return true

  const sectionHeaders = trimmed.match(SECTION_HEADER_RE)
  if (sectionHeaders && sectionHeaders.length >= 2) return true

  const typeUniqHits = trimmed.match(SCHEMA_TYPE_UNIQ_RE)?.length ?? 0
  const presentHits = trimmed.match(SCHEMA_PRESENT_RE)?.length ?? 0
  if (typeUniqHits >= 1 || presentHits >= 2) return true
  if (presentHits >= 1 && (trimmed.includes('===') || trimmed.includes('{') || trimmed.includes('|'))) {
    return true
  }

  const nonWs = trimmed.replace(/\s+/g, '')
  if (nonWs.length === 0) return false
  const kvHits = trimmed.match(QUOTED_KV_PAIR_RE)?.length ?? 0
  const structPunctHits = nonWs.match(STRUCT_PUNCT_CHAR_RE)?.length ?? 0
  const structDensity = structPunctHits / nonWs.length

  const isBracketWrapped =
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'))
  if (isBracketWrapped && nonWs.length >= 24 && (kvHits >= 2 || structDensity >= 0.14)) {
    return true
  }

  if (kvHits >= 4 && structDensity >= 0.12) return true
  if (nonWs.length >= 100 && structDensity >= 0.2) return true

  return false
}

/**
 * Compute effective prompt length for PreInvocation Auto-Search gating.
 * Weights CJK/Han ideographs (`\u3400-\u9fff`) at 1.4 and other non-whitespace
 * characters at 1.0 (rounded), so dense 10-11 char Chinese questions clear
 * `minPromptChars` (default 13) while short 3-6 char chitchat stays suppressed.
 */
export function effectiveAutoSearchPromptLength(text: string): number {
  let weighted = 0
  for (const ch of text.trim()) {
    if (WHITESPACE_CHAR_RE.test(ch)) continue
    weighted += CJK_HAN_CHAR_RE.test(ch) ? 1.4 : 1.0
  }
  return Math.round(weighted)
}

/**
 * Strip UI mention tags, shell prompt prefixes, machine probe/structured dumps,
 * generic local temp/download/archive/output paths, and local media/archive attachments
 * before running PreInvocation Auto-Search, preserving head + tail on long prompts.
 */
export function sanitizeAutoSearchPrompt(rawPrompt: string): string {
  let text = rawPrompt.trim()
  if (text.length === 0) return ''
  if (isMachineProbeOrStructuredDump(text)) return ''

  text = text
    .replace(QUOTE_MENTION_RE, ' ')
    .replace(CONVERSATION_MENTION_RE, ' $1 ')
    .replace(GENERIC_MENTION_RE, ' ')
    .replace(GENERIC_POSIX_PATH_RE, ' ')
    .replace(GENERIC_WIN_PATH_RE, ' ')
    .replace(QUOTED_LOCAL_MEDIA_PATH_RE, ' ')
    .replace(BARE_LOCAL_MEDIA_PATH_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  text = text.replace(SHELL_PROMPT_PREFIX_RE, '').trim()
  text = text.replace(LEADING_SLASH_CMD_RE, '').trim()
  if (text.length === 0) return ''

  if (text.length > MAX_AUTO_SEARCH_QUERY_CHARS) {
    const head = text.slice(0, AUTO_SEARCH_HEAD_CHARS).trimEnd()
    const tail = text.slice(-AUTO_SEARCH_TAIL_CHARS).trimStart()
    text = `${head} ... ${tail}`
  }
  return text
}

export const STATIC_MEMORY_SYSTEM_PROMPT = [
  '## Cross-Session Magic Memory',
  'You have durable cross-session memory backed by `ctx_memory`, `ctx_search`, and `ctx_note`:',
  '- High-priority project rules/constraints and user preferences are preloaded at session start (and re-anchored after compaction). Detailed architecture, config values, and naming conventions live in the index and are retrieved on demand.',
  '- Before modifying unfamiliar modules or relying on prior decisions/configs, call `ctx_search` (especially when a `<memory-recall-hint>` appears). By default `ctx_search` queries `memory`, `episode`, and `note`; explicitly pass `sources: ["session"]` when you need verbatim prior conversation logs.',
  '- Actively keep memory clean: when you fix a bug, refactor, rename, or spot an injected/recalled `[#id]` memory that is outdated, wrong, duplicated, or ephemeral, immediately call `ctx_memory` with `action: "update"`, `"archive"` (supports single `id` or batch `ids`), or `"merge"` rather than leaving stale records behind.',
  '- When you discover a durable project rule, architectural decision, hard constraint, exact config value, or naming convention -- or when the user asks you to remember something -- call `ctx_memory` (`action: "write"`, concise <= 260 chars).',
  '- Use `ctx_note` for temporary working notes or reminders that should stay separate from permanent project rules.',
  '- Never store secrets, API keys, passwords, global AGENTS.md boilerplate, or transient run metrics (test counts, CI run IDs, PIDs, temporary paths) in `ctx_memory`.',
].join('\n')

function compareByBaselinePriority(a: MemoryRecord, b: MemoryRecord): number {
  const catDiff = (CATEGORY_PRIORITY[a.category] ?? 99) - (CATEGORY_PRIORITY[b.category] ?? 99)
  if (catDiff !== 0) return catDiff
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  if (a.importance !== b.importance) return b.importance - a.importance
  return a.id - b.id
}

function compareForDedupPreference(a: MemoryRecord, b: MemoryRecord): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  if (a.importance !== b.importance) return b.importance - a.importance
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  return b.id - a.id
}

/**
 * Language-agnostic near-duplicate similarity in [0, 1], combining normalized
 * character bigram/trigram Jaccard with stopword-filtered search-term Jaccard
 * (when both inputs carry >= 3 distinct query terms) to catch reordered rephrasings.
 */
export function computeNearDuplicateSimilarity(a: string, b: string): number {
  const ngramSim = ngramJaccardSimilarity(a, b)
  const termsA = new Set(extractFtsQueryTerms(a))
  const termsB = new Set(extractFtsQueryTerms(b))
  if (termsA.size < 3 || termsB.size < 3) {
    return ngramSim
  }
  let intersection = 0
  const [smaller, larger] = termsA.size <= termsB.size ? [termsA, termsB] : [termsB, termsA]
  for (const term of smaller) {
    if (larger.has(term)) intersection += 1
  }
  const union = termsA.size + termsB.size - intersection
  const tokenSim = union === 0 ? 0 : intersection / union
  return Math.max(ngramSim, tokenSim)
}

function formatBudgetedContent(memory: MemoryRecord, maxItemChars: number): string {
  const text = memory.content.trim()
  if (maxItemChars <= 0 || text.length <= maxItemChars) return text
  const suffix = `... [ctx_memory get #${memory.id}]`
  const keep = Math.max(40, maxItemChars - suffix.length)
  return `${text.slice(0, keep).trimEnd()}${suffix}`
}

/**
 * Filter project/workspace memories eligible for `SessionStart` baseline injection.
 * Deduplicates near-identical candidates within each category, reserves floor quotas
 * for `CONSTRAINTS` and `ARCHITECTURE` so `PROJECT_RULES` cannot starve them at
 * `maxProjectItems`, and fills remaining capacity in deterministic priority order.
 */
export function selectBaselineProjectMemories(
  memories: readonly MemoryRecord[],
  policy: BaselineSelectionPolicy = {},
): MemoryRecord[] {
  const cfg: Required<BaselineSelectionPolicy> = {
    ...DEFAULT_BASELINE_SELECTION_POLICY,
    ...policy,
  }

  const eligible: MemoryRecord[] = []
  for (const m of memories) {
    if (m.pinned) {
      eligible.push(m)
      continue
    }

    if (m.category === 'PROJECT_RULES' || m.category === 'CONSTRAINTS') {
      if (m.importance >= cfg.minRuleConstraintImportance) {
        eligible.push(m)
      }
      continue
    }

    if (m.category === 'ARCHITECTURE') {
      if (m.importance >= cfg.minArchitectureImportance) {
        eligible.push(m)
      }
      continue
    }

    if (m.category === 'CONFIG_VALUES' || m.category === 'NAMING') {
      if (cfg.includeConfigAndNamingUnpinned && m.importance >= cfg.minRuleConstraintImportance) {
        eligible.push(m)
      }
    }
  }

  // Within-category near-duplicate deduplication: prefer pinned > higher importance > newer.
  const byCategory = new Map<string, MemoryRecord[]>()
  for (const m of eligible) {
    const list = byCategory.get(m.category)
    if (list) list.push(m)
    else byCategory.set(m.category, [m])
  }

  const deduped: MemoryRecord[] = []
  for (const [category, group] of byCategory) {
    const ordered = [...group].sort(compareForDedupPreference)
    const kept: MemoryRecord[] = []
    for (const candidate of ordered) {
      if (candidate.pinned) {
        kept.push(candidate)
        continue
      }
      const isNearDup =
        cfg.dedupJaccardThreshold > 0
        && cfg.dedupJaccardThreshold <= 1
        && kept.some(
          existing =>
            computeNearDuplicateSimilarity(candidate.content, existing.content)
            >= cfg.dedupJaccardThreshold,
        )
      if (!isNearDup) {
        kept.push(candidate)
      }
    }

    if (category === 'ARCHITECTURE') {
      const pinnedArch = kept.filter(m => m.pinned)
      const unpinnedArch = kept
        .filter(m => !m.pinned)
        .sort(compareByBaselinePriority)
        .slice(0, Math.max(0, cfg.maxArchitectureItems))
      deduped.push(...pinnedArch, ...unpinnedArch)
    } else {
      deduped.push(...kept)
    }
  }

  deduped.sort(compareByBaselinePriority)

  if (cfg.maxProjectItems <= 0 || deduped.length <= cfg.maxProjectItems) {
    return deduped
  }

  // Never drop pinned items; reserve category floor slots before filling remaining capacity.
  const pinned = deduped.filter(m => m.pinned)
  const chosen: MemoryRecord[] = [...pinned]
  const chosenIds = new Set<number>(pinned.map(m => m.id))
  let remaining = Math.max(0, cfg.maxProjectItems - chosen.length)

  if (remaining > 0) {
    const unpinned = deduped.filter(m => !m.pinned)

    const reserveFloor = (category: ProjectMemoryCategory, floor: number): void => {
      if (remaining <= 0 || floor <= 0) return
      const alreadySelected = chosen.filter(m => m.category === category).length
      const needed = Math.max(0, floor - alreadySelected)
      if (needed <= 0) return
      let taken = 0
      for (const m of unpinned) {
        if (taken >= needed || remaining <= 0) break
        if (m.category !== category || chosenIds.has(m.id)) continue
        chosen.push(m)
        chosenIds.add(m.id)
        taken += 1
        remaining -= 1
      }
    }

    reserveFloor('CONSTRAINTS', cfg.minConstraintFloor)
    reserveFloor(
      'ARCHITECTURE',
      Math.min(cfg.minArchitectureFloor, Math.max(0, cfg.maxArchitectureItems)),
    )

    for (const m of unpinned) {
      if (remaining <= 0) break
      if (chosenIds.has(m.id)) continue
      chosen.push(m)
      chosenIds.add(m.id)
      remaining -= 1
    }
  }

  return chosen.sort(compareByBaselinePriority)
}

function renderBudgetedMemories(
  memories: readonly MemoryRecord[],
  budgetTokens: number,
  includeCategoryHeader: boolean,
  maxItemChars = 0,
): { text: string; includedIds: number[] } {
  if (memories.length === 0 || budgetTokens <= 0) {
    return { text: '', includedIds: [] }
  }

  const includedIds: number[] = []
  const sections: string[] = []
  let usedTokens = 0

  if (!includeCategoryHeader) {
    const lines: string[] = []
    for (const m of memories) {
      const line = `- [#${m.id}] ${formatBudgetedContent(m, maxItemChars)}`
      const cost = estimateTokens(line)
      if (usedTokens + cost > budgetTokens && lines.length > 0) break
      lines.push(line)
      includedIds.push(m.id)
      usedTokens += cost
    }
    return { text: lines.join('\n'), includedIds }
  }

  let budgetExhausted = false
  for (const cat of BASELINE_CATEGORY_ORDER) {
    if (budgetExhausted) break
    const group = memories.filter(m => m.category === cat)
    if (group.length === 0) continue
    const header = `### ${cat}`
    const headerCost = estimateTokens(header)
    const groupLines: string[] = []

    for (const m of group) {
      const prefix = m.workspaceLabel ? `[${m.workspaceLabel} #${m.id}]` : `[#${m.id}]`
      const line = `- ${prefix} ${formatBudgetedContent(m, maxItemChars)}`
      const cost = estimateTokens(line)
      const projected = usedTokens + (groupLines.length === 0 ? headerCost : 0) + cost
      if (projected > budgetTokens && includedIds.length > 0) {
        budgetExhausted = true
        break
      }
      if (groupLines.length === 0) {
        usedTokens += headerCost
      }
      groupLines.push(line)
      includedIds.push(m.id)
      usedTokens += cost
    }

    if (groupLines.length > 0) {
      sections.push(`${header}\n${groupLines.join('\n')}`)
    }
  }

  return { text: sections.join('\n\n'), includedIds }
}

function renderActiveNotes(notes: readonly NoteRecord[], budgetTokens: number): string {
  if (notes.length === 0 || budgetTokens <= 0) return ''
  const lines: string[] = []
  let used = 0
  for (const note of notes.slice(0, 10)) {
    const line = `- [Note #${note.id}] ${note.title}: ${note.content.slice(0, 240)}`
    const cost = estimateTokens(line)
    if (used + cost > budgetTokens && lines.length > 0) break
    lines.push(line)
    used += cost
  }
  return lines.join('\n')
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
  readonly workspaceMemories: readonly MemoryRecord[]
  readonly activeNotes: readonly NoteRecord[]
  readonly userProfileBudgetTokens: number
  readonly baselineBudgetTokens: number
  readonly selectionPolicy?: BaselineSelectionPolicy
  readonly globalOnly?: boolean
  readonly containerDir?: boolean
}): RenderedBaselinePayload | null {
  const sections: PromptSection[] = []
  const includedIds: number[] = []
  const globalOnly = params.globalOnly === true
  const containerDir = params.containerDir === true && !globalOnly
  const skipProjectSection = globalOnly || containerDir
  const policy: Required<BaselineSelectionPolicy> = {
    ...DEFAULT_BASELINE_SELECTION_POLICY,
    ...(params.selectionPolicy ?? {}),
  }

  const profileRendered = renderBudgetedMemories(
    params.userProfile,
    params.userProfileBudgetTokens,
    false,
  )
  if (profileRendered.text.length > 0) {
    sections.push({
      name: 'user-profile',
      text: `<user-profile>\n${profileRendered.text}\n</user-profile>`,
    })
    includedIds.push(...profileRendered.includedIds)
  }

  if (!skipProjectSection) {
    const combinedProject = selectBaselineProjectMemories(
      [...params.projectMemories, ...params.workspaceMemories],
      policy,
    )
    const projRendered = renderBudgetedMemories(
      combinedProject,
      params.baselineBudgetTokens,
      true,
      policy.maxItemChars,
    )
    if (projRendered.text.length > 0) {
      sections.push({
        name: 'project-memory',
        text: `<project-memory project="${params.displayName}">\n${projRendered.text}\n</project-memory>`,
      })
      includedIds.push(...projRendered.includedIds)
    }

    const notesText = renderActiveNotes(params.activeNotes, 400)
    if (notesText.length > 0) {
      sections.push({
        name: 'active-notes',
        text: `<active-notes>\n${notesText}\n</active-notes>`,
      })
    }
  }

  if (sections.length === 0) return null

  const footer = globalOnly
    ? GLOBAL_ONLY_BASELINE_FOOTER
    : containerDir
      ? CONTAINER_DIR_BASELINE_FOOTER
      : BASELINE_FOOTER

  const text = [
    '<magic-memory-baseline>',
    ...sections.map(s => s.text),
    footer,
    '</magic-memory-baseline>',
  ].join('\n\n')

  return { text, sections, includedIds }
}

export interface RenderedDeltaPayload {
  readonly text: string
  readonly sections: readonly PromptSection[]
  readonly includedIds: readonly number[]
}

export function renderDeltaPayload(params: {
  readonly newMemories: readonly MemoryRecord[]
  readonly mutations: readonly MemoryMutationRecord[]
  readonly budgetTokens: number
}): RenderedDeltaPayload | null {
  const lines: string[] = []
  const includedIds: number[] = []
  let used = 0

  for (const m of params.newMemories) {
    const line = `- [NEW ${m.category} #${m.id}] ${m.content}`
    const cost = estimateTokens(line)
    if (used + cost > params.budgetTokens && lines.length > 0) break
    lines.push(line)
    includedIds.push(m.id)
    used += cost
  }

  for (const mut of params.mutations) {
    const line = `- [${mut.op.toUpperCase()} #${mut.memoryId}] ${mut.summary}`
    const cost = estimateTokens(line)
    if (used + cost > params.budgetTokens && lines.length > 0) break
    lines.push(line)
    used += cost
  }

  if (lines.length === 0) return null
  const text = `<memory-updates>\n${lines.join('\n')}\n</memory-updates>`
  return {
    text,
    sections: [{ name: 'memory-updates', text }],
    includedIds,
  }
}

export interface RenderedAutoSearchHint {
  readonly text: string
  readonly hitCount: number
  readonly qualifiedHits: readonly UnifiedSearchHit[]
}

export function renderAutoSearchHint(
  hits: readonly UnifiedSearchHit[],
  scoreThreshold: number,
): RenderedAutoSearchHint | null {
  const qualified = hits.filter(h => h.score >= scoreThreshold)
  if (qualified.length === 0) return null

  const hasCrossProject = qualified.some(h => Boolean(h.projectName))
  const hintLines = qualified.map(h => {
    const snippet = h.content.replace(/\s+/g, ' ').slice(0, 120)
    const projectTag = h.projectName ? `, project=${h.projectName}` : ''
    return `- (${h.source} #${h.id}${projectTag}, score=${h.score.toFixed(2)}) ${h.title}: ${snippet}`
  })

  const guidance = hasCrossProject
    ? 'Potentially relevant historical memories/episodes found (not yet in context). Call `ctx_search` (pass `all_projects: true` for cross-project items) for full details, or `ctx_memory` (`action: "update" | "archive"`) if any recalled `#id` is outdated:'
    : 'Potentially relevant historical memories/episodes found (not yet in context). Call `ctx_search` for full details, or `ctx_memory` (`action: "update" | "archive"`) if any recalled `#id` is outdated:'

  const text = [
    '<memory-recall-hint>',
    guidance,
    ...hintLines,
    '</memory-recall-hint>',
  ].join('\n')

  return { text, hitCount: qualified.length, qualifiedHits: qualified }
}
