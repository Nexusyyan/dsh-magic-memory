/**
 * Sole canonical Zod + `McpServer.registerTool` registrar for Magic Memory.
 * Shared by Daemon HTTP `/mcp`, `magic-memory mcp-stdio`, and AGY Stdio MCP.
 * Delegates all tool execution to `@magic-memory/core`'s `memory-tools.ts`.
 */

import {
  DEFAULT_SEARCH_MIN_SCORE,
  DREAM_TASK_NAMES,
  MEMORY_CATEGORIES,
  executeCtxBootstrap,
  executeCtxDream,
  executeCtxExtract,
  executeCtxMemory,
  executeCtxSearch,
  executeCtxStatus,
  resolveMcpMinScore,
  type HarnessId,
  type MemoryEngine,
  type ToolExecutionOptions,
  type ToolExecutionResult,
} from '@magic-memory/core'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

export const DEFAULT_MCP_SEARCH_MIN_SCORE = DEFAULT_SEARCH_MIN_SCORE
export { resolveMcpMinScore }

export interface RegisterMcpToolsOptions {
  readonly defaultCwd?: string
  readonly sourceHarness?: HarnessId
  readonly includeBootstrap?: boolean
  readonly isIgnoredDir?: (dirPath: string) => boolean
  readonly fallbackHarnessSession?: HarnessId
  readonly preferLatestProject?: boolean
  readonly formatMode?: 'json' | 'summary'
}

const MEMORY_CATEGORY_ENUM = z.enum(MEMORY_CATEGORIES)
const SEARCH_SOURCE_ENUM = z.enum(['memory', 'episode', 'session'])
const DREAM_TASK_ENUM = z.enum(DREAM_TASK_NAMES)

function formatToolResponse(res: ToolExecutionResult, mode: 'json' | 'summary') {
  const text = mode === 'summary' ? res.text : JSON.stringify(res.data, null, 2)
  return {
    content: [{ type: 'text' as const, text }],
    ...(mode === 'summary' ? { structuredContent: res.data } : {}),
    ...(res.isError ? { isError: true } : {}),
  }
}

/**
 * Register canonical Magic Memory MCP tools onto an `McpServer` instance:
 * `ctx_memory`, `ctx_search`, optional `ctx_bootstrap`, `ctx_status`, `ctx_extract`, `ctx_dream`.
 */
export function registerMemoryMcpTools(
  mcpServer: McpServer,
  engine: MemoryEngine,
  options: RegisterMcpToolsOptions = {},
): void {
  const formatMode = options.formatMode ?? 'json'
  const execOpts: ToolExecutionOptions = {
    defaultCwd: options.defaultCwd,
    sourceHarness: options.sourceHarness ?? 'mcp',
    isIgnoredDir: options.isIgnoredDir,
    fallbackHarnessSession: options.fallbackHarnessSession,
    preferLatestProject: options.preferLatestProject,
  }

  // -- 1. ctx_memory -----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_memory',
    {
      title: 'Manage Magic Memory',
      description: [
        'Manage durable cross-session project memories and global user profile.',
        'Actions: write, update, archive (single id or batch ids), restore, merge, get, list, history, revert.',
        'Categories: PROJECT_RULES, ARCHITECTURE, CONSTRAINTS, CONFIG_VALUES, NAMING, USER_PROFILE.',
        'Proactively call update, archive, or merge whenever code changes invalidate an existing [#id] memory or you spot stale, duplicate, cross-project, or ephemeral entries.',
        'Use history and revert to inspect revision lineage and roll back unintended edits.',
        'Store only durable, high-signal facts (never secrets or temporary debug output).',
        'Writes pass through duplicate/noise/secret/conflict gates automatically (pass force=true to override soft quality/duplicate checks).',
      ].join(' '),
      inputSchema: {
        action: z.enum(['write', 'update', 'archive', 'restore', 'merge', 'get', 'list', 'history', 'revert']),
        id: z.number().int().positive().optional(),
        ids: z.array(z.number().int().positive()).max(50).optional().describe('Batch memory ids for action="archive" (up to 50).'),
        targetId: z.number().int().positive().optional(),
        source_ids: z.array(z.number().int().positive()).optional(),
        sourceIds: z.array(z.number().int().positive()).optional(),
        revision_id: z.number().int().positive().optional().describe('Revision id to restore for action="revert".'),
        revisionId: z.number().int().positive().optional().describe('Alias for revision_id on action="revert".'),
        revert_target: z.enum(['before', 'after']).optional().describe('Restore state "before" or "after" the specified revision on action="revert" (default "after").'),
        category: MEMORY_CATEGORY_ENUM.optional(),
        content: z.string().optional(),
        mergedContent: z.string().optional(),
        scope: z.enum(['project', 'global', 'all']).optional(),
        status: z.enum(['active', 'archived', 'superseded', 'all']).optional(),
        importance: z.number().min(1).max(100).optional(),
        pinned: z.boolean().optional(),
        reason: z.string().optional(),
        backingFiles: z.array(z.string()).optional(),
        force: z.boolean().optional().describe('Bypass soft write-gate noise/duplicate checks on action="write" (never bypasses hard secret redaction).'),
        cross_project: z.boolean().optional().describe('Explicitly authorize mutating (update/archive/restore/merge/revert) a memory owned by a different project than the active workspace context.'),
        limit: z.number().int().min(1).max(500).optional(),
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async (args, extra) => formatToolResponse(await executeCtxMemory(engine, args, execOpts, extra.signal), formatMode),
  )

  // -- 2. ctx_search -----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_search',
    {
      title: 'Search Magic Memory',
      description: [
        'Unified CJK-aware hybrid search across cross-session project memories, global user profile,',
        'and extracted session episodes (default sources: ["memory", "episode"]).',
        'Use proactively whenever you need architecture, config, naming, or historical details not preloaded in baseline.',
        'Pass all_projects: true (or project_id: "*") to search across all registered projects and global profile.',
        'Explicitly pass sources: ["session"] (or include "session") to search raw prior session highlights / verbatim quotes.',
      ].join(' '),
      inputSchema: {
        query: z.string(),
        sources: z.array(SEARCH_SOURCE_ENUM).optional().describe(
          'Sources to query. Defaults to ["memory", "episode"]. Explicitly pass ["session"] when searching raw prior conversation highlights.',
        ),
        categories: z.array(MEMORY_CATEGORY_ENUM).optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        min_score: z.number().min(0).max(1).optional().describe(
          'Minimum relevance score floor (0..1). Defaults to 0.34 to filter low-confidence tail noise; pass 0 to disable.',
        ),
        include_visible: z.boolean().optional(),
        includeVisible: z.boolean().optional(),
        all_projects: z.boolean().optional().describe(
          'When true (or when project_id is "*"), search memories and episodes across all registered projects and global user profile.',
        ),
        cwd: z.string().optional(),
        project_id: z.string().optional().describe(
          'Project ID (e.g. git:...), registered project display name (case-insensitive), filesystem path, "__global__", or "*" for all projects.',
        ),
        session_id: z.string().optional(),
      },
    },
    async (args, extra) => formatToolResponse(await executeCtxSearch(engine, args, execOpts, extra.signal), formatMode),
  )

  // -- 3. ctx_bootstrap (optional; enabled for Daemon HTTP/Stdio MCP) ----------
  if (options.includeBootstrap !== false) {
    mcpServer.registerTool(
      'ctx_bootstrap',
      {
        title: 'Bootstrap Session Memory Baseline',
        description:
          'Retrieve deterministic KV-cache-stable baseline project memories and global user profile for session start or re-anchoring.',
        inputSchema: {
          cwd: z.string().optional(),
          project_id: z.string().optional(),
          session_id: z.string().optional(),
        },
      },
      async args => formatToolResponse(await executeCtxBootstrap(engine, args, execOpts), formatMode),
    )
  }

  // -- 4. ctx_status -----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_status',
    {
      title: 'Magic Memory Status & Diagnostics',
      description: 'Inspect memory counts, turn queue status, Dreamer schedule, and SQLite health diagnostics.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
        runDoctor: z.boolean().optional(),
      },
    },
    async args => formatToolResponse(await executeCtxStatus(engine, args, execOpts), formatMode),
  )

  // -- 5. ctx_extract ----------------------------------------------------------
  mcpServer.registerTool(
    'ctx_extract',
    {
      title: 'Run Memory Extraction / Drain Turn Queue',
      description:
        'Drain pending Calm-Memory turns (with optional force override) and/or extract durable memories from a specific session.',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        session_id: z.string().optional(),
        force: z.boolean().optional(),
      },
    },
    async (args, extra) => formatToolResponse(await executeCtxExtract(engine, args, execOpts, extra.signal), formatMode),
  )

  // -- 6. ctx_dream ------------------------------------------------------------
  mcpServer.registerTool(
    'ctx_dream',
    {
      title: 'Run Dreamer Self-Maintenance',
      description: 'Run Dreamer maintenance tasks (`housekeep`, `curate`, `audit`) for a project or across all projects + global profile (`all_projects: true` or `project_id: "*"`).',
      inputSchema: {
        cwd: z.string().optional(),
        project_id: z.string().optional(),
        all_projects: z.boolean().optional().describe('Run the task across all registered projects and the global user profile.'),
        task: DREAM_TASK_ENUM.optional(),
      },
    },
    async (args, extra) => formatToolResponse(await executeCtxDream(engine, args, execOpts, extra.signal), formatMode),
  )
}
