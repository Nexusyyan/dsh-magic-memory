/**
 * Model-facing DSH tools registered on `ctx.tools` via `defineTool`:
 * - `ctx_memory` -- write / update / archive / restore / merge / get / list durable memories
 * - `ctx_search` -- unified hybrid search across memories, episodes, and session highlights
 *
 * Delegates all execution, `cfg.enabled`, `subagentPolicy`, `min_score=0.34`, `display_name`
 * fallback, and `resolveMutationProjectId` to `@magic-memory/core`'s `memory-tools.ts`.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolCallView, type ToolResultView } from '@deepseek-ai/dsh-tools'
import {
  MEMORY_CATEGORIES,
  executeCtxMemory,
  executeCtxSearch,
  type MemoryCategory,
  type SearchSource,
} from '@magic-memory/core'
import { resolveAgentCwd } from '../hooks/context-injector.js'
import type { MagicMemoryService } from '../service/memory-service.js'

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const toJsonValue = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue

const JSON_OUTPUT = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
}

async function buildExecContext(
  ctx: Context,
  exec: { agent?: Parameters<typeof resolveAgentCwd>[1]; signal: AbortSignal },
): Promise<{ defaultCwd: string; sessionId: string | undefined; isSubagent: boolean }> {
  return {
    defaultCwd: exec.agent ? await resolveAgentCwd(ctx, exec.agent, exec.signal) : process.cwd(),
    sessionId: exec.agent ? String(exec.agent.session.id) : undefined,
    isSubagent: exec.agent?.session.header.origin === 'subagent',
  }
}

export function registerMagicMemoryTools(ctx: Context, service: MagicMemoryService): void {
  ctx.tools.register(
    defineTool({
      name: 'ctx_memory',
      description: [
        'Manage durable cross-session project memories and global user profile.',
        'Actions: write, update, archive (single id or batch ids), restore, merge, get, list.',
        'Categories: PROJECT_RULES, ARCHITECTURE, CONSTRAINTS, CONFIG_VALUES, NAMING, USER_PROFILE.',
        'Proactively update, archive, or merge whenever code changes invalidate an existing [#id] memory or you spot stale, duplicate, cross-project, or ephemeral entries.',
        'Store only durable, high-signal facts (never secrets or temporary debug output).',
      ].join(' '),
      parameters: {
        action: { type: 'string', required: true, enum: ['write', 'update', 'archive', 'restore', 'merge', 'get', 'list'] as const, description: 'Operation to perform on the memory store.' },
        id: { type: 'integer', description: 'Memory id (for get, update, archive, restore, or merge target).' },
        ids: { type: 'array', items: { type: 'integer' }, description: 'Batch memory ids to retire in one call when action is "archive".' },
        source_ids: { type: 'array', items: { type: 'integer' }, description: 'Source memory ids to fold into `id` when action is "merge".' },
        category: { type: 'string', enum: [...MEMORY_CATEGORIES], description: 'Memory category (required for write; optional filter for list/update).' },
        content: { type: 'string', description: 'Concise factual memory statement (required for write and merge; optional for update).' },
        scope: { type: 'string', enum: ['project', 'global', 'all'] as const, description: 'Scope: "project" (default), "global" (user profile), or "all" (for list).' },
        status: { type: 'string', enum: ['active', 'archived', 'superseded', 'all'] as const, description: 'Optional status filter for action "list" (default "active").' },
        importance: { type: 'integer', description: 'Importance score 1-100 (default 55). Higher scores survive tight budgets.' },
        pinned: { type: 'boolean', description: 'Pin high-priority memory so it is prioritized in baseline injection and protected from auto-archive.' },
        reason: { type: 'string', description: 'Optional reason when archiving a memory.' },
        limit: { type: 'integer', description: 'Maximum rows to return for action "list" (default 50).' },
        project_id: { type: 'string', description: 'Optional project id, path, or display name override.' },
        cwd: { type: 'string', description: 'Optional workspace directory override.' },
      },
      output: JSON_OUTPUT,
      isConcurrencySafe: args => {
        const a = (args as { action?: string } | undefined)?.action
        return a === 'get' || a === 'list'
      },
      presentCall: (args): ToolCallView => {
        const a = args as { action?: string; category?: string; id?: number }
        const detail = a.id !== undefined ? ` #${a.id}` : a.category ? ` [${a.category}]` : ''
        return { card: 'generic', title: `Memory: ${a.action ?? 'op'}${detail}`, kind: a.action === 'get' || a.action === 'list' ? 'read' : 'edit' }
      },
      presentResult: (args, result): ToolResultView => ({
        card: 'generic',
        title: result.isError
          ? `Memory ${(args as { action?: string }).action ?? ''} failed`
          : `Memory ${(args as { action?: string }).action ?? ''} completed`,
        content: result.content,
      }),
      async execute(args, exec): Promise<JsonValue> {
        const { defaultCwd, sessionId, isSubagent } = await buildExecContext(ctx, exec)
        const res = await executeCtxMemory(
          service.engine,
          { ...args, category: args.category as MemoryCategory | undefined, session_id: sessionId },
          { defaultCwd, sourceHarness: 'dsh', isSubagent },
        )
        return toJsonValue(res.data)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ctx_search',
      description: [
        'Unified CJK-aware hybrid search across cross-session project memories, global user profile, and extracted session episodes (default sources: ["memory", "episode"]).',
        'Use proactively whenever you need architecture, config, naming, or historical details not preloaded in baseline.',
        'Explicitly pass sources: ["session"] to search raw prior session highlights / verbatim quotes.',
        'By default suppresses memories already visible in your current baseline context (set include_visible=true to show all).',
      ].join(' '),
      parameters: {
        query: { type: 'string', required: true, description: 'Search query (Chinese, English, code identifiers, file paths, or concepts).' },
        sources: { type: 'array', items: { type: 'string', enum: ['memory', 'episode', 'session'] as const }, description: 'Subset of sources (default: ["memory", "episode"]). Pass ["session"] for raw prior highlights.' },
        categories: { type: 'array', items: { type: 'string', enum: [...MEMORY_CATEGORIES] }, description: 'Optional memory category filter.' },
        from: { type: 'string', description: 'Optional inclusive lower date bound (YYYY-MM-DD or ISO timestamp).' },
        to: { type: 'string', description: 'Optional inclusive upper date bound (YYYY-MM-DD or ISO timestamp).' },
        limit: { type: 'integer', description: 'Maximum results to return (1-50, default 10).' },
        min_score: { type: 'number', description: 'Optional minimum relevance score 0-1 (default 0.34; pass 0 to disable threshold).' },
        include_visible: { type: 'boolean', description: 'If true, include memories already present in the active session baseline.' },
        all_projects: { type: 'boolean', description: 'If true, search across all registered projects and global user profile.' },
        project_id: { type: 'string', description: 'Optional project id, path, display name, or "*" for all projects.' },
        cwd: { type: 'string', description: 'Optional workspace directory override.' },
      },
      output: JSON_OUTPUT,
      isConcurrencySafe: () => true,
      presentCall: (args): ToolCallView => ({
        card: 'generic',
        title: `Search memory: ${(args as { query?: string }).query?.slice(0, 60) ?? ''}`,
        kind: 'search',
      }),
      async execute(args, exec): Promise<JsonValue> {
        const { defaultCwd, sessionId, isSubagent } = await buildExecContext(ctx, exec)
        const res = await executeCtxSearch(
          service.engine,
          {
            ...args,
            sources: args.sources as SearchSource[] | undefined,
            categories: args.categories as MemoryCategory[] | undefined,
            session_id: sessionId,
          },
          { defaultCwd, sourceHarness: 'dsh', isSubagent },
          exec.signal,
        )
        return toJsonValue(res.data)
      },
    }),
  )
}
