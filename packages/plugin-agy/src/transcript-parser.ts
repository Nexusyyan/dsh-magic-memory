/**
 * Re-export canonical high-performance AGY transcript parser from `@magic-memory/core`.
 */
export {
  MAX_COMPACT_TOOL_OUTPUT_CHARS,
  MAX_TURN_TOOL_SUMMARY_CHARS,
  cleanUserInput,
  clearTranscriptParserCache,
  compactToolOutput,
  countTranscriptLines,
  extractTurnFromSteps,
  inspectTranscriptSessionKind,
  isCompactionCheckpointRecord,
  isSelfInjectedMemoryText,
  parseTranscriptIncremental,
  resolveTranscriptFile,
  scanForCompactionSince,
  type CompactionCheckpoint,
  type CompactionScanResult,
  type ExtractedTurnSummary,
  type IncrementalTranscriptResult,
  type ParsedTranscriptStep,
  type TranscriptSessionKind,
} from '@magic-memory/core'
