/**
 * Human slash commands registered optionally via `ctx.commands`:
 * - `/ctx-status`  -- project identity, memory counts, cache preservation ratio, Dreamer health
 * - `/ctx-extract` -- manually extract episode & durable facts from the current session
 * - `/ctx-dream`   -- manually run Route-B Dreamer maintenance (`housekeep` | `curate`)
 * - `/ctx-sync`    -- schedule a fresh baseline re-anchor for the next model step
 * - `/ctx-memory`  -- quick search / export / doctor diagnostics
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import {
  DREAM_TASK_NAMES,
  executeCtxDream,
  executeCtxSearch,
  executeCtxStatus,
  type DreamTaskName,
  type MagicMemoryOverview,
} from '@magic-memory/core'
import { requestBaselineReanchor, resolveAgentCwd } from '../hooks/context-injector.js'
import type { MagicMemoryService } from '../service/memory-service.js'

const VALID_DREAM_TASKS = new Set<string>(DREAM_TASK_NAMES)

const formatBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(2)} MiB`

async function resolveCommandScope(
  ctx: Context,
  service: MagicMemoryService,
  inv: CommandInvocation,
): Promise<{ projectId: string; sessionId: string }> {
  const resolved = await service.resolveAndRegisterProject(await resolveAgentCwd(ctx, inv.agent, inv.signal))
  return { projectId: resolved.projectId, sessionId: String(inv.agent.session.id) }
}

export function registerMagicMemoryCommands(ctx: Context, service: MagicMemoryService): void {
  ctx.inject(['commands'], (cmdCtx: Context) => {
    const commands = cmdCtx.commands
    const disposers: (() => void)[] = []
    const reg = (def: Parameters<typeof commands.register>[0]): void => {
      const dispose = commands.register(def)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    cmdCtx.effect(() => () => { for (const d of disposers.splice(0)) d() })

    reg({
      name: 'ctx-status',
      description: 'Show Magic Memory status, cache-stability metrics, and Dreamer health.',
      async handler(inv): Promise<CommandResult> {
        const { projectId, sessionId } = await resolveCommandScope(ctx, service, inv)
        const res = await executeCtxStatus(service.engine, { project_id: projectId, session_id: sessionId, runDoctor: false }, { sourceHarness: 'dsh' })
        if (!res.ok) return { kind: 'error', text: res.text }
        const ov = res.data['overview'] as MagicMemoryOverview
        const deferRate = ov.session && ov.session.totalSteps > 0
          ? `${Math.round((ov.session.deferSteps / ov.session.totalSteps) * 100)}% (${ov.session.deferSteps}/${ov.session.totalSteps})`
          : 'n/a'
        return {
          kind: 'success',
          text: [
            res.text,
            `- Session Cache: defer ${deferRate} | re-anchors=${ov.session?.reanchorCount ?? 0} | auto-search=${ov.session?.autoSearchHits ?? 0}`,
            `- Dreamer: ${ov.dreamerEnabled ? 'enabled' : 'disabled'} (${ov.dreamerTasks.map(t => `${t.taskName}:${t.lastStatus}`).join(', ')})`,
          ].join('\n'),
        }
      },
    })

    reg({
      name: 'ctx-extract',
      description: 'Extract durable facts and episode summary from the current session.',
      async handler(inv): Promise<CommandResult> {
        const { sessionId } = await resolveCommandScope(ctx, service, inv)
        const res = await service.triggerExtract(sessionId, inv.signal)
        if (res.status === 'failed') return { kind: 'error', text: `Extraction failed: ${res.reason ?? 'unknown error'}` }
        if (res.status === 'skipped' || res.status === 'busy') return { kind: 'success', text: `Extraction ${res.status}: ${res.reason ?? ''}`.trim() }
        return {
          kind: 'success',
          text: [
            `Extracted session slice [${res.range?.startSeq ?? '?'}..${res.range?.endSeq ?? '?'}]:`,
            `- Episode: ${res.episode ? `**${res.episode.title}**` : '(none)'}`,
            `- Facts promoted: ${res.factsPromoted} (deduplicated: ${res.factsDeduplicated})`,
          ].join('\n'),
        }
      },
    })

    reg({
      name: 'ctx-dream',
      description: 'Run Dreamer background maintenance now (optional task: housekeep | curate | audit, optional scope: all).',
      input: { hint: '[housekeep|curate|audit] [all]' },
      async handler(inv): Promise<CommandResult> {
        const { projectId } = await resolveCommandScope(ctx, service, inv)
        const parts = inv.rawInput.trim().split(/\s+/).filter(Boolean)
        const arg = parts[0] ?? ''
        const allFlag = parts[1] === 'all' || parts[1] === '*'
        if (arg && !VALID_DREAM_TASKS.has(arg)) {
          return { kind: 'error', text: `Unknown Dreamer task "${arg}". Valid tasks: ${DREAM_TASK_NAMES.join(', ')}` }
        }
        const res = await executeCtxDream(
          service.engine,
          {
            project_id: allFlag ? '*' : projectId,
            ...(allFlag ? { all_projects: true } : {}),
            task: arg ? (arg as DreamTaskName) : undefined,
          },
          { sourceHarness: 'dsh' },
          inv.signal,
        )
        return { kind: res.ok ? 'success' : 'error', text: res.text }
      },
    })

    reg({
      name: 'ctx-sync',
      description: 'Schedule a fresh baseline memory re-anchor for the next agent step.',
      async handler(inv): Promise<CommandResult> {
        const { sessionId } = await resolveCommandScope(ctx, service, inv)
        requestBaselineReanchor(sessionId)
        return { kind: 'success', text: 'Scheduled a fresh `<magic-memory-baseline>` re-anchor for the next model step.' }
      },
    })

    reg({
      name: 'ctx-memory',
      description: 'Inspect Magic Memory: `search <query>`, `export [json|markdown]`, or `doctor`.',
      input: { hint: 'search <query> | export [json|markdown] | doctor' },
      async handler(inv): Promise<CommandResult> {
        const { projectId, sessionId } = await resolveCommandScope(ctx, service, inv)
        const [sub = 'doctor', ...rest] = inv.rawInput.trim().split(/\s+/)
        const arg = rest.join(' ').trim()

        if (sub === 'doctor') {
          const doc = service.runDoctor()
          return {
            kind: 'success',
            text: [
              `### Magic Memory Doctor (${doc.ok ? 'HEALTHY' : 'WARNINGS'})`,
              `- DB: \`${doc.dbPath}\` (${formatBytes(doc.dbSizeBytes)}, mode=\`${doc.journalMode}\`, schema=v${doc.schemaVersion})`,
              `- FTS5 Consistent: ${doc.ftsConsistent ? 'yes' : 'no'} | Leases: ${doc.activeLeases} active, ${doc.staleLeasesCleaned} stale cleaned`,
              ...(doc.warnings.length > 0 ? doc.warnings.map(w => `- Warning: ${w}`) : ['- No issues detected.']),
            ].join('\n'),
          }
        }
        if (sub === 'export') return { kind: 'success', text: service.exportSnapshot(projectId, arg.toLowerCase() === 'json' ? 'json' : 'markdown') }
        if (sub === 'search') {
          if (!arg) return { kind: 'error', text: 'Usage: `/ctx-memory search <query>`' }
          const res = await executeCtxSearch(service.engine, { query: arg, project_id: projectId, session_id: sessionId, limit: 8, include_visible: true }, { sourceHarness: 'dsh' }, inv.signal)
          return { kind: res.ok ? 'success' : 'error', text: res.text }
        }
        return { kind: 'error', text: `Unknown subcommand "${sub}". Use: \`search <query>\`, \`export [json|markdown]\`, or \`doctor\`.` }
      },
    })
  })
}
