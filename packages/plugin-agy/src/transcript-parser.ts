/**
 * AGY transcript parser grounded in real Antigravity `transcript.jsonl` /
 * `transcript_full.jsonl` format auditing.
 *
 * Key invariants:
 * - Prefers sibling `transcript_full.jsonl` over `transcript.jsonl`.
 * - Tracks incremental progress strictly by 0-based JSONL `line_index` (never `step_index`).
 * - Protects against incomplete trailing torn-write lines.
 * - Distinguishes true Compaction Checkpoints (`# Resuming from a compaction` + numeric
 *   `input_tokens`) from Browser Session Checkpoints (`# Browser Session Checkpoint`).
 * - Unwraps `<USER_REQUEST>`, strips metadata/system wrappers, compacts `GENERIC` tool
 *   output to <=600 chars, and filters self-injected Magic Memory envelopes.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MAX_COMPACT_TOOL_OUTPUT_CHARS = 600
export const MAX_TURN_TOOL_SUMMARY_CHARS = 4_000
const SESSION_KIND_PEEK_BYTES = 32_768

const SELF_INJECTED_TAG_RE = /<(?:magic-memory-baseline|memory-recall-hint|memory-updates)\b/i
const SUBAGENT_MESSAGE_RE = /\[Message\]\s+timestamp=[\s\S]{0,160}\bsender=/i
const COMPACTION_PREFIX = '# Resuming from a compaction'
const BROWSER_CHECKPOINT_PREFIX = '# Browser Session Checkpoint'

export type TranscriptSessionKind = 'main' | 'subagent' | 'empty'

export interface ParsedTranscriptStep {
  readonly lineIndex: number
  readonly stepIndex: number | null
  readonly role: 'user' | 'assistant' | 'tool_result'
  readonly stepType: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'GENERIC'
  readonly text: string
  readonly createdAt?: string
}

export interface CompactionCheckpoint {
  readonly lineIndex: number
  readonly stepIndex: number | null
  readonly inputTokens: number
  readonly createdAt?: string
  readonly contentPreview: string
}

export interface IncrementalTranscriptResult {
  readonly resolvedPath: string | null
  readonly startLineIndex: number
  readonly nextLineIndex: number
  readonly totalLines: number
  readonly entries: readonly ParsedTranscriptStep[]
}

export interface CompactionScanResult {
  readonly resolvedPath: string | null
  readonly totalLines: number
  readonly compactions: readonly CompactionCheckpoint[]
  readonly hasCompaction: boolean
  readonly latestCompactionLine: number | null
}

export interface ExtractedTurnSummary {
  readonly userPrompt: string
  readonly assistantResponse: string
  readonly toolSummary: string
  readonly hasAssistantResponse: boolean
  readonly highlights: readonly {
    readonly seq: number
    readonly role: 'user' | 'assistant'
    readonly content: string
  }[]
}

interface TranscriptLinesSlice {
  readonly resolvedPath: string | null
  readonly lines: readonly string[]
  readonly totalLines: number
  readonly effectiveStart: number
  readonly endsWithNewline: boolean
}

function isReadableFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** Prefer sibling `transcript_full.jsonl` over `transcriptPath`. */
export function resolveTranscriptFile(transcriptPath: string | undefined | null): string | null {
  const raw = transcriptPath?.trim()
  if (!raw) return null
  const fullCandidate = join(dirname(raw), 'transcript_full.jsonl')
  if (isReadableFile(fullCandidate)) return fullCandidate
  return isReadableFile(raw) ? raw : null
}

function splitJsonlLines(raw: string): { readonly lines: string[]; readonly endsWithNewline: boolean } {
  if (raw.length === 0) return { lines: [], endsWithNewline: true }
  const endsWithNewline = raw.endsWith('\n')
  const parts = raw.split(/\r?\n/)
  if (endsWithNewline && parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return { lines: parts, endsWithNewline }
}

/** Shared reader resolving the preferred transcript file and computing a safe 0-based line slice. */
function readTranscriptLinesSlice(
  transcriptPath: string | undefined | null,
  startLineIndex = 0,
): TranscriptLinesSlice {
  const normalizedStart = Math.max(0, Math.floor(startLineIndex))
  const resolvedPath = resolveTranscriptFile(transcriptPath)
  if (!resolvedPath) {
    return { resolvedPath: null, lines: [], totalLines: 0, effectiveStart: normalizedStart, endsWithNewline: true }
  }
  try {
    const raw = readFileSync(resolvedPath, 'utf8')
    const { lines, endsWithNewline } = splitJsonlLines(raw)
    const totalLines = lines.length
    const effectiveStart = normalizedStart > totalLines ? 0 : normalizedStart
    return { resolvedPath, lines, totalLines, effectiveStart, endsWithNewline }
  } catch {
    return { resolvedPath, lines: [], totalLines: 0, effectiveStart: normalizedStart, endsWithNewline: true }
  }
}

/** Count complete JSONL lines in the resolved transcript file (0 if absent/unreadable). */
export function countTranscriptLines(transcriptPath: string | undefined | null): number {
  return readTranscriptLinesSlice(transcriptPath, 0).totalLines
}

function parseLineAsRecord(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

const asOptionalNumber = (val: unknown): number | null => (typeof val === 'number' && Number.isFinite(val) ? val : null)

/**
 * O(1) 32KB head probe distinguishing interactive main sessions (`USER_INPUT`)
 * from subagent sessions (`SYSTEM_MESSAGE` with `[Message] timestamp=... sender=...`).
 */
export function inspectTranscriptSessionKind(transcriptPath: string | undefined | null): TranscriptSessionKind {
  const resolved = resolveTranscriptFile(transcriptPath)
  if (!resolved) return 'empty'

  let chunk = ''
  let fd: number | null = null
  try {
    fd = openSync(resolved, 'r')
    const buf = Buffer.alloc(SESSION_KIND_PEEK_BYTES)
    const bytesRead = readSync(fd, buf, 0, SESSION_KIND_PEEK_BYTES, 0)
    if (bytesRead <= 0) return 'empty'
    chunk = buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return 'empty'
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }

  let checked = 0
  for (const rawLine of chunk.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    checked += 1
    const obj = parseLineAsRecord(trimmed)
    if (obj) {
      if (obj['type'] === 'USER_INPUT') return 'main'
      if (obj['type'] === 'SYSTEM_MESSAGE' && typeof obj['content'] === 'string' && SUBAGENT_MESSAGE_RE.test(obj['content'])) {
        return 'subagent'
      }
    }
    if (checked >= 3) break
  }
  return 'empty'
}

export function isSelfInjectedMemoryText(text: string): boolean {
  return SELF_INJECTED_TAG_RE.test(text)
}

function stripUserWrapperNoise(text: string): string {
  return text
    .replace(/<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '')
    .replace(/<USER_SETTINGS_CHANGE\b[^>]*>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/gi, '')
    .replace(/<SYSTEM_MESSAGE\b[^>]*>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/gi, '')
    .replace(/<\/?USER_REQUEST\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
}

/** Unwrap `<USER_REQUEST>` blocks and strip AGY metadata/system wrappers from user input. */
export function cleanUserInput(raw: string): string {
  if (!raw || !raw.trim()) return ''
  const requestBlocks: string[] = []
  const reqRe = /<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST>/gi
  let match: RegExpExecArray | null
  while ((match = reqRe.exec(raw)) !== null) {
    const inner = stripUserWrapperNoise(match[1] ?? '').trim()
    if (inner) requestBlocks.push(inner)
  }
  return requestBlocks.length > 0 ? requestBlocks.join('\n\n').trim() : stripUserWrapperNoise(raw).trim()
}

/** Strip timestamp preambles and truncate `GENERIC` tool output strictly to `<= maxChars`. */
export function compactToolOutput(raw: string, maxChars: number = MAX_COMPACT_TOOL_OUTPUT_CHARS): string {
  if (!raw) return ''
  const stripped = raw
    .split(/\r?\n/)
    .filter(line => !/^(?:Created At|Completed At):\s+/i.test(line.trim()))
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!stripped || stripped.length <= maxChars) return stripped
  return `${stripped.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`
}

/** Identify a real AGY Context Compaction checkpoint while rejecting Browser Session Checkpoints. */
export function isCompactionCheckpointRecord(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'CHECKPOINT') return false
  const content = obj['content']
  if (typeof content !== 'string') return false
  if (content.startsWith(BROWSER_CHECKPOINT_PREFIX) || !content.startsWith(COMPACTION_PREFIX)) return false
  return typeof obj['input_tokens'] === 'number' && Number.isFinite(obj['input_tokens'])
}

/** Incrementally parse AGY transcript lines starting at 0-based `startLineIndex`. */
export function parseTranscriptIncremental(
  transcriptPath: string | undefined | null,
  startLineIndex = 0,
): IncrementalTranscriptResult {
  const slice = readTranscriptLinesSlice(transcriptPath, startLineIndex)
  if (!slice.resolvedPath || slice.totalLines === 0) {
    return {
      resolvedPath: slice.resolvedPath,
      startLineIndex: slice.effectiveStart,
      nextLineIndex: slice.effectiveStart,
      totalLines: slice.totalLines,
      entries: [],
    }
  }

  const entries: ParsedTranscriptStep[] = []
  let nextLineIndex = slice.effectiveStart

  for (let lineIndex = slice.effectiveStart; lineIndex < slice.totalLines; lineIndex++) {
    const line = slice.lines[lineIndex] ?? ''
    if (!line.trim()) {
      nextLineIndex = lineIndex + 1
      continue
    }

    const obj = parseLineAsRecord(line)
    if (!obj) {
      if (!slice.endsWithNewline && lineIndex === slice.totalLines - 1) break
      nextLineIndex = lineIndex + 1
      continue
    }

    nextLineIndex = lineIndex + 1
    const stepType = obj['type']
    if (stepType === 'CHECKPOINT') continue

    const rawContent = typeof obj['content'] === 'string' ? obj['content'] : ''
    if (!rawContent.trim()) continue

    const stepIndex = asOptionalNumber(obj['step_index'])
    const createdAt = typeof obj['created_at'] === 'string' ? obj['created_at'] : undefined

    if (stepType === 'USER_INPUT') {
      const cleaned = cleanUserInput(rawContent)
      if (!cleaned || isSelfInjectedMemoryText(cleaned)) continue
      entries.push({ lineIndex, stepIndex, role: 'user', stepType: 'USER_INPUT', text: cleaned, createdAt })
    } else if (stepType === 'PLANNER_RESPONSE') {
      const text = rawContent.trim()
      if (!text || isSelfInjectedMemoryText(text)) continue
      entries.push({ lineIndex, stepIndex, role: 'assistant', stepType: 'PLANNER_RESPONSE', text, createdAt })
    } else if (stepType === 'GENERIC') {
      if (isSelfInjectedMemoryText(rawContent)) continue
      const compact = compactToolOutput(rawContent, MAX_COMPACT_TOOL_OUTPUT_CHARS)
      if (!compact || isSelfInjectedMemoryText(compact)) continue
      entries.push({ lineIndex, stepIndex, role: 'tool_result', stepType: 'GENERIC', text: compact, createdAt })
    }
  }

  return {
    resolvedPath: slice.resolvedPath,
    startLineIndex: slice.effectiveStart,
    nextLineIndex,
    totalLines: slice.totalLines,
    entries,
  }
}

/** Lightweight scan from `fromLineIndex` looking solely for true Compaction `CHECKPOINT` lines. */
export function scanForCompactionSince(
  transcriptPath: string | undefined | null,
  fromLineIndex = 0,
): CompactionScanResult {
  const slice = readTranscriptLinesSlice(transcriptPath, fromLineIndex)
  const compactions: CompactionCheckpoint[] = []

  for (let lineIndex = slice.effectiveStart; lineIndex < slice.totalLines; lineIndex++) {
    const line = slice.lines[lineIndex] ?? ''
    if (!line.includes('CHECKPOINT')) continue
    const obj = parseLineAsRecord(line)
    if (!obj || !isCompactionCheckpointRecord(obj)) continue
    compactions.push({
      lineIndex,
      stepIndex: asOptionalNumber(obj['step_index']),
      inputTokens: obj['input_tokens'] as number,
      createdAt: typeof obj['created_at'] === 'string' ? obj['created_at'] : undefined,
      contentPreview: (obj['content'] as string).slice(0, 240),
    })
  }

  const latestCompactionLine = compactions.length > 0 ? compactions[compactions.length - 1]!.lineIndex : null
  return {
    resolvedPath: slice.resolvedPath,
    totalLines: slice.totalLines,
    compactions,
    hasCompaction: compactions.length > 0,
    latestCompactionLine,
  }
}

/** Collapse parsed incremental steps into fields for `session_highlights` and `turn_queue`. */
export function extractTurnFromSteps(
  steps: readonly ParsedTranscriptStep[],
  fallbackUserInput?: string,
): ExtractedTurnSummary {
  const userParts: string[] = []
  const assistantParts: string[] = []
  const toolParts: string[] = []
  const highlights: Array<{ seq: number; role: 'user' | 'assistant'; content: string }> = []

  for (const step of steps) {
    if (step.role === 'user') {
      userParts.push(step.text)
      highlights.push({ seq: step.lineIndex + 1, role: 'user', content: step.text })
    } else if (step.role === 'assistant') {
      assistantParts.push(step.text)
      highlights.push({ seq: step.lineIndex + 1, role: 'assistant', content: step.text })
    } else if (step.role === 'tool_result') {
      toolParts.push(step.text)
    }
  }

  let userPrompt = userParts.join('\n\n').trim()
  if (!userPrompt && fallbackUserInput) {
    const cleanedFallback = cleanUserInput(fallbackUserInput)
    if (cleanedFallback && !isSelfInjectedMemoryText(cleanedFallback)) userPrompt = cleanedFallback
  }

  const assistantResponse = assistantParts.join('\n\n').trim()
  let toolSummary = toolParts.join('\n---\n').trim()
  if (toolSummary.length > MAX_TURN_TOOL_SUMMARY_CHARS) {
    toolSummary = `${toolSummary.slice(0, MAX_TURN_TOOL_SUMMARY_CHARS - 3).trimEnd()}...`
  }

  return { userPrompt, assistantResponse, toolSummary, hasAssistantResponse: assistantResponse.length > 0, highlights }
}
