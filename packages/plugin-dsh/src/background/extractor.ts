/**
 * Thin DSH adapter around `@magic-memory/core`'s `SessionExtractor`.
 * Converts DSH `SessionEvent[]` into normalized `TranscriptEntry[]` (excluding
 * synthetic memory injections) and tags extracted knowledge with `sourceHarness: 'dsh'`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  SessionExtractor as CoreSessionExtractor,
  extractTextContent,
  parseExtractionManifest,
  type ExtractRunResult,
  type ParsedExtractionManifest,
  type TranscriptEntry,
} from '@magic-memory/core'
import type { MagicMemoryService } from '../service/memory-service.js'

export { parseExtractionManifest }
export type { ParsedExtractionManifest }

/**
 * Convert DSH raw `SessionEvent[]` into normalized `TranscriptEntry[]` while
 * filtering out synthetic `magic-memory`, `runtime-context`, and `agent-instructions`
 * messages to prevent self-feedback loops.
 */
export function dshSessionEventsToTranscriptEntries(events: readonly SessionEvent[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []

  for (const event of events) {
    if (event.type === 'user/message') {
      const kind = (event.data.source as { kind?: string } | undefined)?.kind
      if (kind === 'magic-memory' || kind === 'runtime-context' || kind === 'agent-instructions') {
        continue
      }
      const text = extractTextContent(event.data.content).trim()
      if (text.length === 0) continue
      entries.push({
        seq: event.seq,
        role: 'user',
        text,
        ...(kind && kind !== 'user' ? { label: kind } : {}),
      })
    } else if (event.type === 'assistant/message') {
      const text = extractTextContent(event.data.message.content).trim()
      if (text.length === 0) continue
      entries.push({
        seq: event.seq,
        role: 'assistant',
        text,
      })
    } else if (event.type === 'tool/result') {
      const text = extractTextContent(event.data.message.content).trim()
      if (text.length === 0) continue
      entries.push({
        seq: event.seq,
        role: 'tool_result',
        label: event.data.message.toolCallId,
        text,
      })
    }
  }

  return entries
}

export class SessionExtractor {
  private readonly core: CoreSessionExtractor

  constructor(
    _ctx: Context,
    memoryService: MagicMemoryService,
  ) {
    this.core = new CoreSessionExtractor(memoryService.engine)
  }

  /**
   * Extract durable episode, facts, and user observations from an unextracted slice
   * of a DSH `Session` (or an explicit sequence window during compaction rescue).
   */
  async extractSession(params: {
    readonly session: Session
    readonly agent?: Agent
    readonly projectId: string
    readonly explicitRange?: { readonly startSeq: number; readonly endSeq: number }
    readonly force?: boolean
    readonly signal?: AbortSignal
  }): Promise<ExtractRunResult> {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const allEvents = params.session.snapshotEvents()
    const entries = dshSessionEventsToTranscriptEntries(allEvents)

    return this.core.extractTranscript({
      sessionId: String(params.session.id),
      projectId: params.projectId,
      entries,
      isSubagent: params.session.header.origin === 'subagent',
      sourceHarness: 'dsh',
      explicitRange: params.explicitRange,
      force: params.force,
      llmContext: {
        session: params.session,
        agent: params.agent,
      },
      signal: params.signal,
    })
  }
}
