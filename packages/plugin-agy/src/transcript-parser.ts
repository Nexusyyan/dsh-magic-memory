/**
 * AGY transcript parser grounded in real Antigravity `transcript.jsonl` /
 * `transcript_full.jsonl` format auditing.
 *
 * Key invariants:
 * - Prefers sibling `transcript_full.jsonl` over `transcript.jsonl` to avoid
 *   `truncated_fields` middle-truncation and double-encoded `tool_calls[].args`.
 * - Tracks incremental progress strictly by 0-based JSONL `line_index` (NEVER
 *   `step_index`, which rewinds or repeats on retries/reverts).
 * - Distinguishes real Compaction Checkpoints (`# Resuming from a compaction` +
 *   numeric `input_tokens`) from Browser Session Checkpoints (`# Browser Session Checkpoint`).
 * - Strips `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, and `<SYSTEM_MESSAGE>`,
 *   unwraps `<USER_REQUEST>...</USER_REQUEST>`, compacts `GENERIC` tool output to <=600 chars,
 *   and filters self-injected Magic Memory tags to eliminate feedback loops.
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
  /** 0-based JSONL line index (strictly monotonic watermark). */
  readonly lineIndex: number
  /** Raw `step_index` from AGY (informational only; may repeat or rewind). */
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
  readonly compactions: readonly CompactionCheckpoint[]
  readonly hasCompaction: boolean
  readonly latestCompactionLine: number | null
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
    /** 1-based monotonic sequence derived from JSONL `lineIndex + 1`. */
    readonly seq: number
    readonly role: 'user' | 'assistant'
    readonly content: string
  }[]
}

/**
 * Resolve the preferred AGY transcript file:
 * checks sibling `transcript_full.jsonl` first, falling back to `transcriptPath`.
 */
export function resolveTranscriptFile(transcriptPath: string | undefined | null): string | null {
  const raw = transcriptPath?.trim()
  if (!raw) return null

  const fullCandidate = join(dirname(raw), 'transcript_full.jsonl')
  if (isReadableFile(fullCandidate)) {
    return fullCandidate
  }
  if (isReadableFile(raw)) {
    return raw
  }
  return null
}

function isReadableFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** Split raw JSONL file text into logical lines, tracking whether the file ends cleanly with a newline. */
function splitJsonlLines(raw: string): { readonly lines: string[]; readonly endsWithNewline: boolean } {
  if (raw.length === 0) {
    return { lines: [], endsWithNewline: true }
  }
  const endsWithNewline = raw.endsWith('\n')
  const parts = raw.split(/\r?\n/)
  if (endsWithNewline && parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
  }
  return { lines: parts, endsWithNewline }
}

/** Count complete JSONL lines in the resolved transcript file (0 if absent/unreadable). */
export function countTranscriptLines(transcriptPath: string | undefined | null): number {
  const resolved = resolveTranscriptFile(transcriptPath)
  if (!resolved) return 0
  try {
    const raw = readFileSync(resolved, 'utf8')
    return splitJsonlLines(raw).lines.length
  } catch {
    return 0
  }
}

/**
 * O(1) peek at the opening lines of an AGY transcript to distinguish interactive main
 * sessions (`step 0 = USER_INPUT`) from subagent sessions (`SYSTEM_MESSAGE` with
 * `[Message] timestamp=... sender=<parentId>` and no opening `USER_INPUT`).
 */
export function inspectTranscriptSessionKind(
  transcriptPath: string | undefined | null,
): TranscriptSessionKind {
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
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }

  const lines = chunk.split(/\r?\n/)
  let checked = 0
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    checked += 1
    const obj = parseLineAsRecord(trimmed)
    if (obj) {
      const stepType = obj['type']
      if (stepType === 'USER_INPUT') {
        return 'main'
      }
      if (stepType === 'SYSTEM_MESSAGE') {
        const content = typeof obj['content'] === 'string' ? obj['content'] : ''
        if (SUBAGENT_MESSAGE_RE.test(content)) {
          return 'subagent'
        }
      }
    }
    if (checked >= 3) break
  }

  return 'empty'
}

/** Return true if text contains any self-injected Magic Memory XML envelope. */
export function isSelfInjectedMemoryText(text: string): boolean {
  return SELF_INJECTED_TAG_RE.test(text)
}

/**
 * Unwrap `<USER_REQUEST>...</USER_REQUEST>` and strip `<ADDITIONAL_METADATA>`,
 * `<USER_SETTINGS_CHANGE>`, and `<SYSTEM_MESSAGE>` blocks from AGY user inputs.
 */
export function cleanUserInput(raw: string): string {
  if (!raw || raw.trim().length === 0) return ''

  // Extract explicit <USER_REQUEST> blocks when present — this isolates the genuine user prompt
  // cleanly from surrounding <ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>, or <SYSTEM_MESSAGE>.
  const requestBlocks: string[] = []
  const reqRe = /<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST>/gi
  let match: RegExpExecArray | null
  while ((match = reqRe.exec(raw)) !== null) {
    const inner = stripUserWrapperNoise(match[1] ?? '').trim()
    if (inner.length > 0) {
      requestBlocks.push(inner)
    }
  }
  if (requestBlocks.length > 0) {
    return requestBlocks.join('\n\n').trim()
  }

  return stripUserWrapperNoise(raw).trim()
}

function stripUserWrapperNoise(text: string): string {
  return text
    .replace(/<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '')
    .replace(/<USER_SETTINGS_CHANGE\b[^>]*>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/gi, '')
    .replace(/<SYSTEM_MESSAGE\b[^>]*>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/gi, '')
    .replace(/<\/?USER_REQUEST\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
}

/**
 * Compact AGY `GENERIC` tool output:
 * - strips repeated `Created At:` / `Completed At:` timestamp preambles
 * - collapses excessive whitespace
 * - truncates strictly to `<= maxChars` (default 600 chars)
 */
export function compactToolOutput(raw: string, maxChars: number = MAX_COMPACT_TOOL_OUTPUT_CHARS): string {
  if (!raw) return ''
  const stripped = raw
    .split(/\r?\n/)
    .filter(line => !/^(?:Created At|Completed At):\s+/i.test(line.trim()))
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (stripped.length === 0) return ''
  if (stripped.length <= maxChars) return stripped
  const keep = Math.max(0, maxChars - 3)
  return `${stripped.slice(0, keep).trimEnd()}...`
}

/**
 * Identify a real AGY Context Compaction checkpoint while rejecting
 * Browser Session Checkpoints and non-compaction checkpoint records.
 */
export function isCompactionCheckpointRecord(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'CHECKPOINT') return false
  const content = obj['content']
  if (typeof content !== 'string') return false
  if (content.startsWith(BROWSER_CHECKPOINT_PREFIX)) return false
  if (!content.startsWith(COMPACTION_PREFIX)) return false
  return typeof obj['input_tokens'] === 'number' && Number.isFinite(obj['input_tokens'])
}

function parseLineAsRecord(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function asOptionalNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

/**
 * Incrementally parse AGY transcript lines starting at 0-based `startLineIndex`.
 * Never relies on `step_index` for ordering or watermarks.
 */
export function parseTranscriptIncremental(
  transcriptPath: string | undefined | null,
  startLineIndex = 0,
): IncrementalTranscriptResult {
  const resolvedPath = resolveTranscriptFile(transcriptPath)
  const normalizedStart = Math.max(0, Math.floor(startLineIndex))
  if (!resolvedPath) {
    return {
      resolvedPath: null,
      startLineIndex: normalizedStart,
      nextLineIndex: normalizedStart,
      totalLines: 0,
      entries: [],
      compactions: [],
      hasCompaction: false,
      latestCompactionLine: null,
    }
  }

  let raw: string
  try {
    raw = readFileSync(resolvedPath, 'utf8')
  } catch {
    return {
      resolvedPath,
      startLineIndex: normalizedStart,
      nextLineIndex: normalizedStart,
      totalLines: 0,
      entries: [],
      compactions: [],
      hasCompaction: false,
      latestCompactionLine: null,
    }
  }

  const { lines, endsWithNewline } = splitJsonlLines(raw)
  const totalLines = lines.length
  // If file was truncated/recreated smaller than previous watermark, reset to 0
  const effectiveStart = normalizedStart > totalLines ? 0 : normalizedStart

  const entries: ParsedTranscriptStep[] = []
  const compactions: CompactionCheckpoint[] = []
  let nextLineIndex = effectiveStart

  for (let lineIndex = effectiveStart; lineIndex < totalLines; lineIndex++) {
    const line = lines[lineIndex] ?? ''
    if (line.trim().length === 0) {
      nextLineIndex = lineIndex + 1
      continue
    }

    const obj = parseLineAsRecord(line)
    if (!obj) {
      // If the very last line has no trailing newline and fails JSON.parse, treat as torn write
      // and leave watermark before it so the next incremental pass picks it up once flushed.
      if (!endsWithNewline && lineIndex === totalLines - 1) {
        break
      }
      nextLineIndex = lineIndex + 1
      continue
    }

    nextLineIndex = lineIndex + 1
    const stepType = obj['type']
    const stepIndex = asOptionalNumber(obj['step_index'])
    const createdAt = typeof obj['created_at'] === 'string' ? obj['created_at'] : undefined

    if (stepType === 'CHECKPOINT') {
      if (isCompactionCheckpointRecord(obj)) {
        const content = obj['content'] as string
        compactions.push({
          lineIndex,
          stepIndex,
          inputTokens: obj['input_tokens'] as number,
          createdAt,
          contentPreview: content.slice(0, 240),
        })
      }
      continue
    }

    const rawContent = typeof obj['content'] === 'string' ? obj['content'] : ''
    if (rawContent.trim().length === 0) continue

    if (stepType === 'USER_INPUT') {
      const cleaned = cleanUserInput(rawContent)
      if (cleaned.length === 0 || isSelfInjectedMemoryText(cleaned)) continue
      entries.push({
        lineIndex,
        stepIndex,
        role: 'user',
        stepType: 'USER_INPUT',
        text: cleaned,
        createdAt,
      })
      continue
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const text = rawContent.trim()
      if (text.length === 0 || isSelfInjectedMemoryText(text)) continue
      entries.push({
        lineIndex,
        stepIndex,
        role: 'assistant',
        stepType: 'PLANNER_RESPONSE',
        text,
        createdAt,
      })
      continue
    }

    if (stepType === 'GENERIC') {
      if (isSelfInjectedMemoryText(rawContent)) continue
      const compact = compactToolOutput(rawContent, MAX_COMPACT_TOOL_OUTPUT_CHARS)
      if (compact.length === 0 || isSelfInjectedMemoryText(compact)) continue
      entries.push({
        lineIndex,
        stepIndex,
        role: 'tool_result',
        stepType: 'GENERIC',
        text: compact,
        createdAt,
      })
    }
  }

  const latestCompactionLine =
    compactions.length > 0 ? compactions[compactions.length - 1]!.lineIndex : null

  return {
    resolvedPath,
    startLineIndex: effectiveStart,
    nextLineIndex,
    totalLines,
    entries,
    compactions,
    hasCompaction: compactions.length > 0,
    latestCompactionLine,
  }
}

/**
 * Lightweight scan from `fromLineIndex` specifically looking for new Compaction `CHECKPOINT`
 * lines. Skips `JSON.parse` on lines that do not mention `"CHECKPOINT"` so PreInvocation stays <5ms.
 */
export function scanForCompactionSince(
  transcriptPath: string | undefined | null,
  fromLineIndex = 0,
): CompactionScanResult {
  const resolvedPath = resolveTranscriptFile(transcriptPath)
  if (!resolvedPath) {
    return {
      resolvedPath: null,
      totalLines: 0,
      compactions: [],
      hasCompaction: false,
      latestCompactionLine: null,
    }
  }

  let raw: string
  try {
    raw = readFileSync(resolvedPath, 'utf8')
  } catch {
    return {
      resolvedPath,
      totalLines: 0,
      compactions: [],
      hasCompaction: false,
      latestCompactionLine: null,
    }
  }

  const { lines } = splitJsonlLines(raw)
  const totalLines = lines.length
  const normalizedStart = Math.max(0, Math.floor(fromLineIndex))
  const effectiveStart = normalizedStart > totalLines ? 0 : normalizedStart
  const compactions: CompactionCheckpoint[] = []

  for (let lineIndex = effectiveStart; lineIndex < totalLines; lineIndex++) {
    const line = lines[lineIndex] ?? ''
    if (!line.includes('CHECKPOINT')) continue
    const obj = parseLineAsRecord(line)
    if (!obj) continue
    if (!isCompactionCheckpointRecord(obj)) continue
    compactions.push({
      lineIndex,
      stepIndex: asOptionalNumber(obj['step_index']),
      inputTokens: obj['input_tokens'] as number,
      createdAt: typeof obj['created_at'] === 'string' ? obj['created_at'] : undefined,
      contentPreview: (obj['content'] as string).slice(0, 240),
    })
  }

  const latestCompactionLine =
    compactions.length > 0 ? compactions[compactions.length - 1]!.lineIndex : null

  return {
    resolvedPath,
    totalLines,
    compactions,
    hasCompaction: compactions.length > 0,
    latestCompactionLine,
  }
}

/**
 * Collapse parsed incremental steps from a turn into structured fields suitable for
 * `session_highlights` and `TurnQueueManager.enqueueTurn()`.
 */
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
      highlights.push({
        seq: step.lineIndex + 1,
        role: 'user',
        content: step.text,
      })
    } else if (step.role === 'assistant') {
      assistantParts.push(step.text)
      highlights.push({
        seq: step.lineIndex + 1,
        role: 'assistant',
        content: step.text,
      })
    } else if (step.role === 'tool_result') {
      toolParts.push(step.text)
    }
  }

  let userPrompt = userParts.join('\n\n').trim()
  if (userPrompt.length === 0 && fallbackUserInput) {
    const cleanedFallback = cleanUserInput(fallbackUserInput)
    if (cleanedFallback.length > 0 && !isSelfInjectedMemoryText(cleanedFallback)) {
      userPrompt = cleanedFallback
    }
  }

  const assistantResponse = assistantParts.join('\n\n').trim()
  let toolSummary = toolParts.join('\n---\n').trim()
  if (toolSummary.length > MAX_TURN_TOOL_SUMMARY_CHARS) {
    toolSummary = `${toolSummary.slice(0, MAX_TURN_TOOL_SUMMARY_CHARS - 3).trimEnd()}...`
  }

  return {
    userPrompt,
    assistantResponse,
    toolSummary,
    hasAssistantResponse: assistantResponse.length > 0,
    highlights,
  }
}
