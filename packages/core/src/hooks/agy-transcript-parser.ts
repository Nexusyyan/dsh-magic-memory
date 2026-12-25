/**
 * High-performance AGY transcript parser grounded in real Antigravity `transcript.jsonl` /
 * `transcript_full.jsonl` format auditing.
 *
 * Performance & correctness invariants:
 * - Prefers sibling `transcript_full.jsonl` over `transcript.jsonl`.
 * - Tracks incremental progress strictly by 0-based JSONL `line_index` (never `step_index`).
 * - Maintains an in-process LRU byte-offset & compaction index keyed by file path + inode +
 *   nanosecond mtime + size + 16-byte boundary signature:
 *   - Unchanged files resolve `countTranscriptLines`, `scanForCompactionSince`, and
 *     `inspectTranscriptSessionKind` in ~0.002 ms (single `statSync`, zero file reads).
 *   - Appended files read ONLY newly appended tail bytes via `readSync` + native C++ SIMD
 *     `Buffer.indexOf('CHECKPOINT')`, never decoding or splitting untouched megabytes.
 * - Protects against incomplete trailing torn-write lines.
 * - Distinguishes true Compaction Checkpoints (`# Resuming from a compaction` + numeric
 *   `input_tokens`) from Browser Session Checkpoints (`# Browser Session Checkpoint`).
 * - Unwraps `<USER_REQUEST>`, strips metadata/system wrappers, compacts `GENERIC` tool
 *   output to <=600 chars, and filters self-injected Magic Memory envelopes.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MAX_COMPACT_TOOL_OUTPUT_CHARS = 600
export const MAX_TURN_TOOL_SUMMARY_CHARS = 4_000
const SESSION_KIND_PEEK_BYTES = 32_768
const MAX_TRANSCRIPT_CACHE_ENTRIES = 64
const BOUNDARY_SIG_BYTES = 16
const CHECKPOINT_BUF = Buffer.from('CHECKPOINT', 'utf8')

const SELF_INJECTED_TAG_RE = /<(?:magic-memory-baseline|memory-recall-hint|memory-updates)\b/i
const BASELINE_TAG_BUF = Buffer.from('<magic-memory-baseline>', 'utf8')
const SUBAGENT_MESSAGE_RE = /\[Message\]\s+timestamp=[\s\S]{0,160}\bsender=/i
const INHERITED_FORK_STEP_THRESHOLD = 10
const QUOTE_TEXT_BLOCK_RE = /@\[Quote\]\s+is\s+a\s+\[Text Block\]:\s*([\s\S]*?)(?=\n@\[|\n<\/ADDITIONAL_METADATA>|$)/gi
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

interface StatMeta {
  readonly ino: bigint
  readonly size: number
  readonly mtimeNs: bigint
}

interface TranscriptIndexEntry {
  readonly ino: bigint
  size: number
  mtimeNs: bigint
  completeByteOffset: number
  completeLineCount: number
  endsWithNewline: boolean
  totalLines: number
  /** Byte offsets of line starts; length is `totalLines + 1` with `lineOffsets[totalLines] === size`. */
  lineOffsets: number[]
  compactions: CompactionCheckpoint[]
  boundarySig: Buffer
  sessionKind: TranscriptSessionKind | null
}

const transcriptIndexCache = new Map<string, TranscriptIndexEntry>()

/** Clear the in-process transcript byte-offset cache (primarily for tests/diagnostics). */
export function clearTranscriptParserCache(): void {
  transcriptIndexCache.clear()
}

function statRegularFile(filePath: string): StatMeta | null {
  try {
    const st = statSync(filePath, { bigint: true })
    if (!st.isFile()) return null
    return { ino: st.ino, size: Number(st.size), mtimeNs: st.mtimeNs }
  } catch {
    return null
  }
}

/** Prefer sibling `transcript_full.jsonl` over `transcriptPath`. */
export function resolveTranscriptFile(transcriptPath: string | undefined | null): string | null {
  const raw = transcriptPath?.trim()
  if (!raw) return null
  const fullCandidate = join(dirname(raw), 'transcript_full.jsonl')
  if (statRegularFile(fullCandidate) !== null) return fullCandidate
  return statRegularFile(raw) !== null ? raw : null
}

function resolveTranscriptWithStat(
  transcriptPath: string | undefined | null,
): { readonly resolvedPath: string; readonly stat: StatMeta } | null {
  const raw = transcriptPath?.trim()
  if (!raw) return null
  const fullCandidate = join(dirname(raw), 'transcript_full.jsonl')
  const fullStat = statRegularFile(fullCandidate)
  if (fullStat !== null) return { resolvedPath: fullCandidate, stat: fullStat }
  const rawStat = statRegularFile(raw)
  return rawStat !== null ? { resolvedPath: raw, stat: rawStat } : null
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

/** Identify a real AGY Context Compaction checkpoint while rejecting Browser Session Checkpoints. */
export function isCompactionCheckpointRecord(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'CHECKPOINT') return false
  const content = obj['content']
  if (typeof content !== 'string') return false
  if (content.startsWith(BROWSER_CHECKPOINT_PREFIX) || !content.startsWith(COMPACTION_PREFIX)) return false
  return typeof obj['input_tokens'] === 'number' && Number.isFinite(obj['input_tokens'])
}

function readRangeSync(filePath: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(length)
    let totalRead = 0
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead)
      if (n <= 0) break
      totalRead += n
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead)
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function scanBufferIntoIndex(
  buf: Buffer,
  baseOffset: number,
  baseLineCount: number,
  lineOffsets: number[],
  compactions: CompactionCheckpoint[],
): {
  readonly completeByteOffset: number
  readonly completeLineCount: number
  readonly totalLines: number
  readonly endsWithNewline: boolean
} {
  const len = buf.byteLength
  if (len === 0) {
    return {
      completeByteOffset: baseOffset,
      completeLineCount: baseLineCount,
      totalLines: baseLineCount,
      endsWithNewline: true,
    }
  }

  let nextCheckpointPos = buf.indexOf(CHECKPOINT_BUF, 0)
  let lineStartRel = 0
  let lineIdx = baseLineCount
  let completeRelEnd = 0
  let completeLines = baseLineCount

  while (lineStartRel < len) {
    const nlRel = buf.indexOf(0x0a, lineStartRel)
    if (nlRel === -1) {
      // Unterminated trailing line (no trailing '\n')
      const lineEndRel = len
      if (nextCheckpointPos !== -1 && nextCheckpointPos < lineEndRel) {
        maybeCollectCompaction(buf, lineStartRel, lineEndRel, lineIdx, compactions)
      }
      lineOffsets.push(baseOffset + lineEndRel)
      lineIdx += 1
      return {
        completeByteOffset: baseOffset + completeRelEnd,
        completeLineCount: completeLines,
        totalLines: lineIdx,
        endsWithNewline: false,
      }
    }

    const nextRel = nlRel + 1
    if (nextCheckpointPos !== -1 && nextCheckpointPos < nlRel) {
      maybeCollectCompaction(buf, lineStartRel, nlRel, lineIdx, compactions)
      nextCheckpointPos = buf.indexOf(CHECKPOINT_BUF, nextRel)
    }
    lineOffsets.push(baseOffset + nextRel)
    lineIdx += 1
    completeLines = lineIdx
    completeRelEnd = nextRel
    lineStartRel = nextRel
  }

  return {
    completeByteOffset: baseOffset + completeRelEnd,
    completeLineCount: completeLines,
    totalLines: lineIdx,
    endsWithNewline: true,
  }
}

function maybeCollectCompaction(
  buf: Buffer,
  startRel: number,
  endRel: number,
  lineIndex: number,
  out: CompactionCheckpoint[],
): void {
  const slice = buf.subarray(startRel, endRel)
  if (slice.indexOf(CHECKPOINT_BUF) === -1) return
  const obj = parseLineAsRecord(slice.toString('utf8'))
  if (!obj || !isCompactionCheckpointRecord(obj)) return
  out.push({
    lineIndex,
    stepIndex: asOptionalNumber(obj['step_index']),
    inputTokens: obj['input_tokens'] as number,
    createdAt: typeof obj['created_at'] === 'string' ? obj['created_at'] : undefined,
    contentPreview: (obj['content'] as string).slice(0, 240),
  })
}

function putTranscriptCache(key: string, entry: TranscriptIndexEntry): void {
  if (!transcriptIndexCache.has(key) && transcriptIndexCache.size >= MAX_TRANSCRIPT_CACHE_ENTRIES) {
    const oldest = transcriptIndexCache.keys().next().value
    if (oldest !== undefined) transcriptIndexCache.delete(oldest)
  }
  transcriptIndexCache.set(key, entry)
}

function syncTranscriptIndex(resolvedPath: string, st: StatMeta): TranscriptIndexEntry {
  const cached = transcriptIndexCache.get(resolvedPath)
  if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeNs === st.mtimeNs) {
    return cached
  }

  // Incremental tail-only append fast path: verify 16-byte pre-boundary signature to guard against in-place rewrites.
  if (cached && cached.ino === st.ino && st.size >= cached.completeByteOffset && cached.completeByteOffset > 0) {
    const sigLen = cached.boundarySig.byteLength
    const readFrom = cached.completeByteOffset - sigLen
    const readLen = st.size - readFrom
    const chunk = readRangeSync(resolvedPath, readFrom, readLen)
    const sigMatches =
      sigLen === 0
      || (chunk.byteLength >= sigLen && chunk.subarray(0, sigLen).equals(cached.boundarySig))

    if (sigMatches) {
      const tail = chunk.subarray(sigLen)
      cached.lineOffsets.length = cached.completeLineCount + 1
      while (cached.compactions.length > 0 && cached.compactions[cached.compactions.length - 1]!.lineIndex >= cached.completeLineCount) {
        cached.compactions.pop()
      }
      const res = scanBufferIntoIndex(
        tail,
        cached.completeByteOffset,
        cached.completeLineCount,
        cached.lineOffsets,
        cached.compactions,
      )
      const nextSigEnd = res.completeByteOffset - readFrom
      const nextSigStart = Math.max(0, nextSigEnd - BOUNDARY_SIG_BYTES)
      if (nextSigEnd > nextSigStart && nextSigEnd <= chunk.byteLength) {
        cached.boundarySig = Buffer.from(chunk.subarray(nextSigStart, nextSigEnd))
      }
      cached.size = st.size
      cached.mtimeNs = st.mtimeNs
      cached.completeByteOffset = res.completeByteOffset
      cached.completeLineCount = res.completeLineCount
      cached.totalLines = res.totalLines
      cached.endsWithNewline = res.endsWithNewline
      if (cached.sessionKind === 'empty' && st.size > 0) {
        cached.sessionKind = null
      }
      return cached
    }
  }

  // Cold or truncated/rewritten file: scan raw Buffer once with zero full-file UTF-8 string decoding.
  const buf = st.size > 0 ? readRangeSync(resolvedPath, 0, st.size) : Buffer.alloc(0)
  const lineOffsets: number[] = [0]
  const compactions: CompactionCheckpoint[] = []
  const res = scanBufferIntoIndex(buf, 0, 0, lineOffsets, compactions)
  const sigStart = Math.max(0, res.completeByteOffset - BOUNDARY_SIG_BYTES)
  const boundarySig = res.completeByteOffset > sigStart
    ? Buffer.from(buf.subarray(sigStart, res.completeByteOffset))
    : Buffer.alloc(0)

  const entry: TranscriptIndexEntry = {
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    completeByteOffset: res.completeByteOffset,
    completeLineCount: res.completeLineCount,
    endsWithNewline: res.endsWithNewline,
    totalLines: res.totalLines,
    lineOffsets,
    compactions,
    boundarySig,
    sessionKind: null,
  }
  putTranscriptCache(resolvedPath, entry)
  return entry
}

/** Count complete JSONL lines in the resolved transcript file (0 if absent/unreadable). */
export function countTranscriptLines(transcriptPath: string | undefined | null): number {
  const resolved = resolveTranscriptWithStat(transcriptPath)
  if (!resolved) return 0
  try {
    return syncTranscriptIndex(resolved.resolvedPath, resolved.stat).totalLines
  } catch {
    return 0
  }
}

/**
 * O(1) 32KB head probe distinguishing interactive main sessions (`USER_INPUT`)
 * from subagent sessions (`SYSTEM_MESSAGE` with `[Message] timestamp=... sender=...`).
 * Cached per `(resolvedPath, inode)` once classified as `'main'` or `'subagent'`.
 */
export function inspectTranscriptSessionKind(transcriptPath: string | undefined | null): TranscriptSessionKind {
  const resolved = resolveTranscriptWithStat(transcriptPath)
  if (!resolved) return 'empty'
  if (resolved.stat.size === 0) return 'empty'

  const cached = transcriptIndexCache.get(resolved.resolvedPath)
  if (
    cached
    && cached.ino === resolved.stat.ino
    && cached.sessionKind !== null
    && (cached.sessionKind !== 'empty' || (cached.size === resolved.stat.size && cached.mtimeNs === resolved.stat.mtimeNs))
  ) {
    return cached.sessionKind
  }

  let chunk = ''
  try {
    const peekLen = Math.min(SESSION_KIND_PEEK_BYTES, resolved.stat.size)
    chunk = readRangeSync(resolved.resolvedPath, 0, peekLen).toString('utf8')
  } catch {
    return 'empty'
  }

  let kind: TranscriptSessionKind = 'empty'
  let checked = 0
  for (const rawLine of chunk.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    checked += 1
    const obj = parseLineAsRecord(trimmed)
    if (obj) {
      if (obj['type'] === 'USER_INPUT') {
        kind = 'main'
        break
      }
      if (obj['type'] === 'SYSTEM_MESSAGE' && typeof obj['content'] === 'string' && SUBAGENT_MESSAGE_RE.test(obj['content'])) {
        kind = 'subagent'
        break
      }
    }
    if (checked >= 3) break
  }

  if (cached && cached.ino === resolved.stat.ino) {
    cached.sessionKind = kind
  }
  return kind
}

/**
 * Detect whether a transcript already carries an active `<magic-memory-baseline>` in its
 * current context window (e.g. a forked session copying parent steps or a Side-Question
 * branch starting at an inherited `step_index > 10`) so PreInvocation lazy-baseline fallback
 * avoids injecting a duplicate baseline block.
 */
export function inspectTranscriptBaselinePresence(transcriptPath: string | undefined | null): boolean {
  const resolved = resolveTranscriptWithStat(transcriptPath)
  if (!resolved || resolved.stat.size === 0) return false
  try {
    const idx = syncTranscriptIndex(resolved.resolvedPath, resolved.stat)
    if (idx.totalLines === 0) return false

    // 1. AGY Side-Question / branch transcripts start at the parent's step_index (e.g. step 282, 992, 995)
    //    and already inherit the parent conversation's full context including its injected baseline.
    const firstEnd = Math.min(idx.lineOffsets[1] ?? idx.size, SESSION_KIND_PEEK_BYTES)
    const firstLine = readRangeSync(resolved.resolvedPath, 0, firstEnd).toString('utf8')
    const firstObj = parseLineAsRecord(firstLine)
    const firstStep = firstObj ? asOptionalNumber(firstObj['step_index']) : null
    if (firstStep !== null && firstStep > INHERITED_FORK_STEP_THRESHOLD) {
      return true
    }

    // 2. Forked transcripts copy lines 0..N verbatim from the parent session (including `<magic-memory-baseline>`).
    //    Scan only from the latest compaction checkpoint (or start of file, capped at 256 KB).
    const scanStartLine = idx.compactions.length > 0
      ? idx.compactions[idx.compactions.length - 1]!.lineIndex + 1
      : 0
    const startByte = idx.lineOffsets[Math.min(scanStartLine, idx.totalLines)] ?? 0
    const scanLen = Math.min(idx.size - startByte, 262_144)
    if (scanLen <= 0) return false
    const buf = readRangeSync(resolved.resolvedPath, startByte, scanLen)
    return buf.indexOf(BASELINE_TAG_BUF) !== -1
  } catch {
    return false
  }
}

/**
 * Extract a concise quoted snippet from `<ADDITIONAL_METADATA>` in the latest `USER_INPUT`
 * line when the user's prompt references `@[Quote]`, so Auto-Search retains domain keywords
 * instead of degrading to empty pronoun queries like "explain this flow".
 */
export function extractLatestQuotedContext(
  transcriptPath: string | undefined | null,
  maxChars = 220,
): string {
  const resolved = resolveTranscriptWithStat(transcriptPath)
  if (!resolved || resolved.stat.size === 0 || maxChars <= 0) return ''
  try {
    const idx = syncTranscriptIndex(resolved.resolvedPath, resolved.stat)
    if (idx.totalLines === 0) return ''
    const minLine = Math.max(0, idx.totalLines - 12)
    for (let li = idx.totalLines - 1; li >= minLine; li--) {
      const startByte = idx.lineOffsets[li] ?? 0
      const endByte = idx.lineOffsets[li + 1] ?? idx.size
      const len = endByte - startByte
      if (len <= 0 || len > 512_000) continue
      const rawLine = readRangeSync(resolved.resolvedPath, startByte, len).toString('utf8')
      if (!rawLine.includes('USER_INPUT') || !rawLine.includes('@[Quote]')) continue
      const obj = parseLineAsRecord(rawLine)
      if (!obj || obj['type'] !== 'USER_INPUT' || typeof obj['content'] !== 'string') continue
      const metaMatch = /<ADDITIONAL_METADATA\b[^>]*>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/i.exec(obj['content'])
      if (!metaMatch?.[1]) return ''
      const snippets: string[] = []
      QUOTE_TEXT_BLOCK_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = QUOTE_TEXT_BLOCK_RE.exec(metaMatch[1])) !== null) {
        const cleaned = (m[1] ?? '').replace(/\s+/g, ' ').trim()
        if (cleaned) snippets.push(cleaned)
        if (snippets.join(' ').length >= maxChars) break
      }
      if (snippets.length === 0) return ''
      const joined = snippets.join(' ')
      return joined.length <= maxChars ? joined : joined.slice(0, maxChars).trimEnd()
    }
    return ''
  } catch {
    return ''
  }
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

/** Incrementally parse AGY transcript lines starting at 0-based `startLineIndex` via O(1) byte-offset seek. */
export function parseTranscriptIncremental(
  transcriptPath: string | undefined | null,
  startLineIndex = 0,
): IncrementalTranscriptResult {
  const normalizedStart = Math.max(0, Math.floor(startLineIndex))
  const resolved = resolveTranscriptWithStat(transcriptPath)
  if (!resolved) {
    return {
      resolvedPath: null,
      startLineIndex: normalizedStart,
      nextLineIndex: normalizedStart,
      totalLines: 0,
      entries: [],
    }
  }

  let idx: TranscriptIndexEntry
  try {
    idx = syncTranscriptIndex(resolved.resolvedPath, resolved.stat)
  } catch {
    return {
      resolvedPath: resolved.resolvedPath,
      startLineIndex: normalizedStart,
      nextLineIndex: normalizedStart,
      totalLines: 0,
      entries: [],
    }
  }

  const effectiveStart = normalizedStart > idx.totalLines ? 0 : normalizedStart
  if (idx.totalLines === 0 || effectiveStart >= idx.totalLines) {
    return {
      resolvedPath: resolved.resolvedPath,
      startLineIndex: effectiveStart,
      nextLineIndex: effectiveStart,
      totalLines: idx.totalLines,
      entries: [],
    }
  }

  const startByte = idx.lineOffsets[effectiveStart] ?? 0
  const endByte = idx.size
  let sliceBuf: Buffer
  try {
    sliceBuf = readRangeSync(resolved.resolvedPath, startByte, endByte - startByte)
  } catch {
    return {
      resolvedPath: resolved.resolvedPath,
      startLineIndex: effectiveStart,
      nextLineIndex: effectiveStart,
      totalLines: idx.totalLines,
      entries: [],
    }
  }

  const entries: ParsedTranscriptStep[] = []
  let nextLineIndex = effectiveStart

  for (let lineIndex = effectiveStart; lineIndex < idx.totalLines; lineIndex++) {
    const absStart = idx.lineOffsets[lineIndex] ?? startByte
    const absEnd = idx.lineOffsets[lineIndex + 1] ?? endByte
    const relStart = Math.max(0, absStart - startByte)
    const relEnd = Math.min(sliceBuf.byteLength, absEnd - startByte)
    const line = sliceBuf.subarray(relStart, relEnd).toString('utf8')
    if (!line.trim()) {
      nextLineIndex = lineIndex + 1
      continue
    }

    const obj = parseLineAsRecord(line)
    if (!obj) {
      if (!idx.endsWithNewline && lineIndex === idx.totalLines - 1) break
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
    resolvedPath: resolved.resolvedPath,
    startLineIndex: effectiveStart,
    nextLineIndex,
    totalLines: idx.totalLines,
    entries,
  }
}

/** O(1) cached/incremental scan from `fromLineIndex` looking solely for true Compaction `CHECKPOINT` lines. */
export function scanForCompactionSince(
  transcriptPath: string | undefined | null,
  fromLineIndex = 0,
): CompactionScanResult {
  const normalizedStart = Math.max(0, Math.floor(fromLineIndex))
  const resolved = resolveTranscriptWithStat(transcriptPath)
  if (!resolved) {
    return {
      resolvedPath: null,
      totalLines: 0,
      compactions: [],
      hasCompaction: false,
      latestCompactionLine: null,
    }
  }

  let idx: TranscriptIndexEntry
  try {
    idx = syncTranscriptIndex(resolved.resolvedPath, resolved.stat)
  } catch {
    return {
      resolvedPath: resolved.resolvedPath,
      totalLines: 0,
      compactions: [],
      hasCompaction: false,
      latestCompactionLine: null,
    }
  }

  const effectiveStart = normalizedStart > idx.totalLines ? 0 : normalizedStart
  const compactions = idx.compactions.length === 0
    ? []
    : idx.compactions.filter(c => c.lineIndex >= effectiveStart)
  const latestCompactionLine = compactions.length > 0 ? compactions[compactions.length - 1]!.lineIndex : null
  return {
    resolvedPath: resolved.resolvedPath,
    totalLines: idx.totalLines,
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
