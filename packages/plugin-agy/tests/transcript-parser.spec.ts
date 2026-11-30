import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_COMPACT_TOOL_OUTPUT_CHARS,
  cleanUserInput,
  compactToolOutput,
  countTranscriptLines,
  extractTurnFromSteps,
  isCompactionCheckpointRecord,
  isSelfInjectedMemoryText,
  parseTranscriptIncremental,
  resolveTranscriptFile,
  scanForCompactionSince,
} from '../src/transcript-parser.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mm-agy-parser-'))
  tempDirs.push(dir)
  return dir
}

function writeJsonl(filePath: string, records: readonly unknown[], trailingNewline = true): void {
  const body = records.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')
  writeFileSync(filePath, trailingNewline ? `${body}\n` : body, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('AGY transcript-parser', () => {
  it('prefers sibling transcript_full.jsonl over transcript.jsonl and falls back cleanly', () => {
    const dir = makeTempDir()
    const compactPath = join(dir, 'transcript.jsonl')
    const fullPath = join(dir, 'transcript_full.jsonl')

    writeJsonl(compactPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        truncated_fields: ['content'],
        content: '<USER_REQUEST>truncated middle...</USER_REQUEST>',
      },
    ])

    // Without transcript_full.jsonl, falls back to transcript.jsonl
    expect(resolveTranscriptFile(compactPath)).toBe(compactPath)
    const fallbackRes = parseTranscriptIncremental(compactPath, 0)
    expect(fallbackRes.resolvedPath).toBe(compactPath)
    expect(fallbackRes.entries[0]?.text).toBe('truncated middle...')

    // Once sibling transcript_full.jsonl exists, prefers it automatically
    writeJsonl(fullPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>Complete un-truncated user instruction</USER_REQUEST>',
      },
    ])

    expect(resolveTranscriptFile(compactPath)).toBe(fullPath)
    const fullRes = parseTranscriptIncremental(compactPath, 0)
    expect(fullRes.resolvedPath).toBe(fullPath)
    expect(fullRes.entries).toHaveLength(1)
    expect(fullRes.entries[0]?.text).toBe('Complete un-truncated user instruction')
    expect(countTranscriptLines(compactPath)).toBe(1)
  })

  it('tracks incremental watermark strictly by 0-based line_index even when step_index rewinds or repeats', () => {
    const dir = makeTempDir()
    const fullPath = join(dir, 'transcript_full.jsonl')

    // Real AGY retries/reverts can repeat or rewind step_index (0, 1, 2, 1, 2, 0)
    writeJsonl(fullPath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Turn 1 question</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', thinking: 'thinking only', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Turn 1 answer' },
      { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>Turn 2 retry question</USER_REQUEST>' },
      { step_index: 2, type: 'GENERIC', content: 'Created At: 2026-11-24T02:00:00+08:00\nCompleted At: 2026-11-24T02:00:01+08:00\nTests passed: 12/12' },
      { step_index: 0, type: 'PLANNER_RESPONSE', content: 'Turn 2 answer after rewind' },
    ])

    // First slice: lines [0, 3)
    const first = parseTranscriptIncremental(fullPath, 0)
    expect(first.totalLines).toBe(6)
    expect(first.nextLineIndex).toBe(6)
    // Line 1 was thinking/tool_calls only (empty content) -> skipped; 5 remaining entries
    expect(first.entries.map(e => e.lineIndex)).toEqual([0, 2, 3, 4, 5])
    expect(first.entries.map(e => e.stepIndex)).toEqual([0, 2, 1, 2, 0])

    // Incremental resume from line 3: ignores earlier lines regardless of lower step_index values!
    const second = parseTranscriptIncremental(fullPath, 3)
    expect(second.startLineIndex).toBe(3)
    expect(second.nextLineIndex).toBe(6)
    expect(second.entries.map(e => ({ line: e.lineIndex, role: e.role, text: e.text }))).toEqual([
      { line: 3, role: 'user', text: 'Turn 2 retry question' },
      { line: 4, role: 'tool_result', text: 'Tests passed: 12/12' },
      { line: 5, role: 'assistant', text: 'Turn 2 answer after rewind' },
    ])

    const turn = extractTurnFromSteps(second.entries)
    expect(turn.hasAssistantResponse).toBe(true)
    expect(turn.userPrompt).toBe('Turn 2 retry question')
    expect(turn.assistantResponse).toBe('Turn 2 answer after rewind')
    expect(turn.toolSummary).toBe('Tests passed: 12/12')
    // Highlight seqs are 1-based monotonic line numbers (4, 6), never rewound step_index (1, 0)
    expect(turn.highlights).toEqual([
      { seq: 4, role: 'user', content: 'Turn 2 retry question' },
      { seq: 6, role: 'assistant', content: 'Turn 2 answer after rewind' },
    ])
  })

  it('unwraps USER_REQUEST, strips ADDITIONAL_METADATA / USER_SETTINGS_CHANGE, and compacts GENERIC tool output <= 600 chars', () => {
    const rawUser = [
      '<SYSTEM_MESSAGE><magic-memory-baseline>injected baseline</magic-memory-baseline></SYSTEM_MESSAGE>',
      '<USER_REQUEST>',
      'Fix the WAL snapshot restore fence and add tests.',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>The current local time is: 2026-11-24T02:00:00+08:00</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>{"effort":"high"}</USER_SETTINGS_CHANGE>',
    ].join('\n')

    expect(cleanUserInput(rawUser)).toBe('Fix the WAL snapshot restore fence and add tests.')

    const rawPlainWithMeta =
      'Check auth flow\n<ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>mode=auto</USER_SETTINGS_CHANGE>'
    expect(cleanUserInput(rawPlainWithMeta)).toBe('Check auth flow')

    const longGeneric =
      'Created At: 2026-11-24T02:00:00+08:00\nCompleted At: 2026-11-24T02:00:02+08:00\n' +
      'A'.repeat(1200)
    const compacted = compactToolOutput(longGeneric)
    expect(compacted.length).toBeLessThanOrEqual(MAX_COMPACT_TOOL_OUTPUT_CHARS)
    expect(compacted).not.toContain('Created At:')
    expect(compacted.endsWith('...')).toBe(true)
  })

  it('distinguishes Compaction CHECKPOINT from Browser Session CHECKPOINT and missing input_tokens', () => {
    const dir = makeTempDir()
    const fullPath = join(dir, 'transcript_full.jsonl')

    const browserCheckpoint = {
      step_index: 38,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-11-22T11:30:18Z',
      content: '# Browser Session Checkpoint\n\n# Parent Agent Messages\nNavigate to dashboard...',
    }
    const malformedCompactionNoTokens = {
      step_index: 40,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      content: '# Resuming from a compaction\n\nMissing numeric input_tokens field',
    }
    const realCompaction = {
      step_index: 507,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-11-23T14:54:38Z',
      input_tokens: 2465,
      cache_read_tokens: 511573,
      output_tokens: 5533,
      content: '# Resuming from a compaction\n\nYou are continuing work on the task described above...',
    }

    expect(isCompactionCheckpointRecord(browserCheckpoint)).toBe(false)
    expect(isCompactionCheckpointRecord(malformedCompactionNoTokens)).toBe(false)
    expect(isCompactionCheckpointRecord(realCompaction)).toBe(true)

    writeJsonl(fullPath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Initial prompt</USER_REQUEST>' },
      browserCheckpoint,
      malformedCompactionNoTokens,
      realCompaction,
      { step_index: 508, type: 'USER_INPUT', content: '<USER_REQUEST>Continue after compact</USER_REQUEST>' },
    ])

    // Scan from 0: detects ONLY line 3 (realCompaction)
    const scan0 = scanForCompactionSince(fullPath, 0)
    expect(scan0.hasCompaction).toBe(true)
    expect(scan0.compactions).toHaveLength(1)
    expect(scan0.latestCompactionLine).toBe(3)
    expect(scan0.compactions[0]?.inputTokens).toBe(2465)

    // Scan from line 4 (after compaction): detects NO new compaction
    const scan4 = scanForCompactionSince(fullPath, 4)
    expect(scan4.hasCompaction).toBe(false)
    expect(scan4.latestCompactionLine).toBeNull()

    // Full incremental parse also records the exact compaction line
    const inc = parseTranscriptIncremental(fullPath, 0)
    expect(inc.hasCompaction).toBe(true)
    expect(inc.latestCompactionLine).toBe(3)
    expect(inc.entries.map(e => e.text)).toEqual(['Initial prompt', 'Continue after compact'])
  })

  it('filters out self-injected magic-memory envelopes to prevent feedback loops', () => {
    const dir = makeTempDir()
    const fullPath = join(dir, 'transcript_full.jsonl')

    expect(isSelfInjectedMemoryText('<magic-memory-baseline>\n...\n</magic-memory-baseline>')).toBe(true)
    expect(isSelfInjectedMemoryText('<memory-recall-hint>hit</memory-recall-hint>')).toBe(true)
    expect(isSelfInjectedMemoryText('<memory-updates>- [NEW]</memory-updates>')).toBe(true)
    expect(isSelfInjectedMemoryText('Normal engineering message')).toBe(false)

    writeJsonl(fullPath, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        content: '<magic-memory-baseline>\n<project-memory>Rule 1</project-memory>\n</magic-memory-baseline>',
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        content: '<memory-recall-hint>\n- (memory #4, score=0.81) ...\n</memory-recall-hint>',
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        content: '<memory-updates>\n- [NEW PROJECT_RULES #9] Use pnpm\n</memory-updates>',
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Implement the MCP server</USER_REQUEST>',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'Implemented the MCP server with all tools.',
      },
    ])

    const parsed = parseTranscriptIncremental(fullPath, 0)
    expect(parsed.entries).toHaveLength(2)
    expect(parsed.entries[0]?.text).toBe('Implement the MCP server')
    expect(parsed.entries[1]?.text).toBe('Implemented the MCP server with all tools.')
  })

  it('handles an incomplete torn last line gracefully without losing it on the next read', () => {
    const dir = makeTempDir()
    const fullPath = join(dir, 'transcript_full.jsonl')

    const line0 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Hello</USER_REQUEST>' })
    const partialLine1 = '{"step_index":1,"type":"PLANNER_RESPONSE","content":"Still writ'
    writeFileSync(fullPath, `${line0}\n${partialLine1}`, 'utf8')

    const first = parseTranscriptIncremental(fullPath, 0)
    expect(first.entries).toHaveLength(1)
    expect(first.nextLineIndex).toBe(1) // stopped before incomplete line 1

    const completeLine1 = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Still writing done!' })
    writeFileSync(fullPath, `${line0}\n${completeLine1}\n`, 'utf8')

    const second = parseTranscriptIncremental(fullPath, first.nextLineIndex)
    expect(second.entries).toHaveLength(1)
    expect(second.entries[0]?.text).toBe('Still writing done!')
    expect(second.nextLineIndex).toBe(2)
  })
})
