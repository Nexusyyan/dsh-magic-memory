/**
 * Thin DSH `session/event` observer driving the closed-loop background memory pipeline:
 * 1. Indexes genuine user/assistant highlights into `session_highlights` (`sourceHarness: 'dsh'`).
 * 2. Detects native DSH `compaction/summary` events to trigger pre-loss fact rescue extraction.
 * 3. Triggers asynchronous incremental extraction at `turn/end` once token threshold is reached.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { extractTextContent, isEffectiveContainerDir } from '@magic-memory/core'
import type { SessionExtractor } from '../background/extractor.js'
import type { MagicMemoryService } from '../service/memory-service.js'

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

  const scheduleExtraction = (
    session: Session,
    options: { readonly explicitRange?: { readonly startSeq: number; readonly endSeq: number }; readonly force: boolean },
  ): void => {
    const task = (async () => {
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
    })().catch(err => {
      ctx.logger?.warn?.('[dsh-magic-memory] background observer task failed: %o', err)
    })
    inflight.add(task)
    void task.finally(() => inflight.delete(task))
  }

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    const cfg = service.getConfig()
    if (!cfg.enabled || service.storage.isClosed() || session.header.origin === 'subagent') return

    const sessionId = String(session.id)
    const cwd = session.header.cwd ?? process.cwd()

    if (event.type === 'user/message') {
      if ((event.data.source as { kind?: string } | undefined)?.kind !== 'user') return
      const text = extractTextContent(event.data.content)
      if (text.trim().length < 8) return
      const syncIdentity = service.projectResolver.resolveSync(cwd)
      const syncProj = service.getSessionState(sessionId)?.projectId ?? syncIdentity.projectId
      if (!service.getProject(syncProj)) service.upsertProject(syncProj, syncIdentity.displayName, syncIdentity.canonicalRoot)
      service.recordSessionHighlight(sessionId, syncProj, event.seq, 'user', text, 'dsh')
      return
    }

    if (event.type === 'assistant/message') {
      const text = extractTextContent(event.data.message.content)
      if (text.trim().length < 16) return
      const syncProj = service.getSessionState(sessionId)?.projectId ?? service.projectResolver.resolveSync(cwd).projectId
      service.recordSessionHighlight(sessionId, syncProj, event.seq, 'assistant', text, 'dsh')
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
      scheduleExtraction(session, { force: false })
    }
  })
}
