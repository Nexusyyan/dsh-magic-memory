/**
 * Thin DSH `session/event` observer driving the closed-loop background memory pipeline:
 * 1. Indexes genuine user/assistant highlights asynchronously via isolated microtasks (`sourceHarness: 'dsh'`).
 * 2. Detects native DSH `compaction/summary` events to trigger pre-loss fact rescue extraction.
 * 3. Enqueues completed turns into Calm-Memory `turn_queue` at `turn/end`, delegating to a healthy
 *    local daemon when online or falling back to local incremental extraction when offline.
 * 4. Strictly fail-open across the entire `session/event` path (never disrupts the host loop).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { extractTextContent, isEffectiveContainerDir } from '@magic-memory/core'
import { dshSessionEventsToTranscriptEntries, type SessionExtractor } from '../background/extractor.js'
import type { MagicMemoryService } from '../service/memory-service.js'

function extractLatestTurnFromSession(session: Session): {
  readonly userPrompt: string
  readonly assistantResponse: string
  readonly toolSummary: string
  readonly eventId: string
} | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const entries = dshSessionEventsToTranscriptEntries(session.snapshotEvents())
    let lastUserIdx = -1
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.role === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx < 0) return null
    const userEntry = entries[lastUserIdx]!
    const assistantParts: string[] = []
    const toolParts: string[] = []
    let lastSeq = userEntry.seq
    for (let i = lastUserIdx + 1; i < entries.length; i++) {
      const entry = entries[i]!
      if (entry.role === 'assistant') {
        assistantParts.push(entry.text)
        lastSeq = entry.seq
      } else if (entry.role === 'tool_result') {
        toolParts.push(entry.text.slice(0, 400))
      }
    }
    const userPrompt = userEntry.text.trim()
    const assistantResponse = assistantParts.join('\n\n').trim()
    if (!userPrompt || !assistantResponse) return null
    return {
      userPrompt,
      assistantResponse,
      toolSummary: toolParts.slice(0, 8).join('\n').trim(),
      eventId: `dsh:${String(session.id)}:${userEntry.seq}-${lastSeq}`,
    }
  } catch {
    return null
  }
}

export function registerSessionObserver(ctx: Context, service: MagicMemoryService, extractor: SessionExtractor): void {
  const inflight = new Set<Promise<void>>()

  const resolveProjectForSession = async (session: Session): Promise<{ readonly projectId: string; readonly isContainerDir: boolean }> => {
    const cwd = session.header.cwd ?? process.cwd()
    const existing = service.getSessionState(String(session.id))
    if (existing?.projectId) {
      const proj = service.getProject(existing.projectId)
      if (!proj) return { projectId: existing.projectId, isContainerDir: false }
      const isContainerDir =
        proj.projectId.startsWith('dir:') && service.projectResolver.resolveSync(proj.canonicalRoot || cwd).isContainerDir
      return { projectId: proj.projectId, isContainerDir }
    }
    const resolved = await service.resolveAndRegisterProject(cwd)
    return { projectId: resolved.projectId, isContainerDir: resolved.isContainerDir }
  }

  const trackAsyncTask = (fn: () => Promise<void>): void => {
    const task = fn().catch(err => {
      ctx.logger?.warn?.('[dsh-magic-memory] background observer task failed: %o', err)
    })
    inflight.add(task)
    void task.finally(() => inflight.delete(task))
  }

  const scheduleExtraction = (
    session: Session,
    options: { readonly explicitRange?: { readonly startSeq: number; readonly endSeq: number }; readonly force: boolean },
  ): void => {
    trackAsyncTask(async () => {
      if (service.storage.isClosed()) return
      const project = await resolveProjectForSession(session)
      if (isEffectiveContainerDir(service.engine, project)) return
      const agents = ctx.get('agents') as { get?: (id: Session['id']) => Agent | undefined } | undefined
      await extractor.extractSession({
        session,
        agent: agents?.get?.(session.id),
        projectId: project.projectId,
        explicitRange: options.explicitRange,
        force: options.force,
        signal: service.getLifecycleSignal(),
      })
    })
  }

  const scheduleTurnEnd = (session: Session): void => {
    trackAsyncTask(async () => {
      if (service.storage.isClosed()) return
      const project = await resolveProjectForSession(session)
      if (isEffectiveContainerDir(service.engine, project)) return

      const sessionId = String(session.id)
      const latestTurn = extractLatestTurnFromSession(session)
      if (latestTurn && !service.storage.isClosed()) {
        try {
          service.turnQueue.enqueueTurn({
            sourceHarness: 'dsh',
            projectId: project.projectId,
            sessionId,
            eventId: latestTurn.eventId,
            userPrompt: latestTurn.userPrompt,
            assistantResponse: latestTurn.assistantResponse,
            toolSummary: latestTurn.toolSummary,
          })
        } catch (err: unknown) {
          ctx.logger?.warn?.('[dsh-magic-memory] turn_queue enqueue failed open: %o', err)
        }
      }

      if (service.isDaemonProxyEnabled?.()) {
        try {
          const probe = await service.probeLocalDaemon()
          if (probe.online && probe.sameDb && probe.workerHealthy) {
            return
          }
        } catch {
          // Proceed to local fallback extraction when daemon probe fails
        }
      }

      if (service.storage.isClosed()) return
      const agents = ctx.get('agents') as { get?: (id: Session['id']) => Agent | undefined } | undefined
      const outcome = await extractor.extractSession({
        session,
        agent: agents?.get?.(session.id),
        projectId: project.projectId,
        force: false,
        signal: service.getLifecycleSignal(),
      })
      if (outcome.status === 'extracted' && !service.storage.isClosed()) {
        try {
          service.storage.db
            .prepare(
              "UPDATE turn_queue SET status = 'processed', processed_at = ? WHERE source_harness = 'dsh' AND session_id = ? AND status = 'pending'",
            )
            .run(Date.now(), sessionId)
        } catch {
          // Best-effort cleanup to prevent duplicate extraction
        }
      }
    })
  }

  const scheduleHighlightRecord = (
    sessionId: string,
    cwd: string,
    seq: number,
    role: 'user' | 'assistant',
    text: string,
    ensureProject: boolean,
  ): void => {
    queueMicrotask(() => {
      try {
        if (service.storage.isClosed()) return
        const syncIdentity = service.projectResolver.resolveSync(cwd)
        const syncProj = service.getSessionState(sessionId)?.projectId ?? syncIdentity.projectId
        if (ensureProject && !service.getProject(syncProj)) {
          service.upsertProject(syncProj, syncIdentity.displayName, syncIdentity.canonicalRoot)
        }
        service.recordSessionHighlight(sessionId, syncProj, seq, role, text, 'dsh')
      } catch (err: unknown) {
        ctx.logger?.warn?.('[dsh-magic-memory] highlight recording failed open: %o', err)
      }
    })
  }

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    try {
      const cfg = service.getConfig()
      if (!cfg.enabled || service.storage.isClosed() || session.header.origin === 'subagent') return

      const sessionId = String(session.id)
      const cwd = session.header.cwd ?? process.cwd()

      if (event.type === 'user/message') {
        if ((event.data.source as { kind?: string } | undefined)?.kind !== 'user') return
        const text = extractTextContent(event.data.content)
        if (text.trim().length < 8) return
        scheduleHighlightRecord(sessionId, cwd, event.seq, 'user', text, true)
        return
      }

      if (event.type === 'assistant/message') {
        const text = extractTextContent(event.data.message.content)
        if (text.trim().length < 16) return
        scheduleHighlightRecord(sessionId, cwd, event.seq, 'assistant', text, false)
        return
      }

      if (event.type === 'compaction/summary' && cfg.extractor.enabled) {
        const range = (event.data as { shadowedRange?: { start: number; end: number } }).shadowedRange
        scheduleExtraction(session, {
          explicitRange: range ? { startSeq: Math.min(range.start, range.end), endSeq: Math.max(range.start, range.end) } : undefined,
          force: true,
        })
        return
      }

      if (event.type === 'turn/end' && cfg.extractor.enabled) {
        scheduleTurnEnd(session)
      }
    } catch (err: unknown) {
      ctx.logger?.warn?.('[dsh-magic-memory] session/event handler failed open: %o', err)
    }
  })
}
