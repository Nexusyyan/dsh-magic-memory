/**
 * Native Antigravity (AGY) MCP Server & MCP App host (`@magic-memory/plugin-agy`).
 *
 * - Reuses the single canonical `registerMemoryMcpTools` registrar from `@magic-memory/daemon`.
 * - Adds AGY MCP App registrations (`open_magic_memory`, `magic_memory_rpc`, `ui://magic-memory/app.html`).
 * - Direct SQLite WAL `MemoryEngine` access (zero daemon dependency for tool calls).
 * - Route-B single-responsibility background boundary: backs off redundant polling while a live
 *   local daemon (`~/.magic-memory/daemon.json` PID liveness) is online, and seamlessly takes over
 *   fallback draining via the single canonical `QueueWorker` (`worker:turn_queue`) if daemon stops.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  DEFAULT_SEARCH_MIN_SCORE,
  GLOBAL_PROJECT_ID,
  MemoryEngine,
  QueueWorker,
  dispatchMagicMemoryAction,
  resolveMcpMinScore,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  resolveToolProjectContext,
  type AuxiliaryLlmAdapter,
} from '@magic-memory/core'
import { registerMemoryMcpTools } from '@magic-memory/daemon'
import { isPluginInstallRoot } from './project-context.js'

export const DEFAULT_MCP_SEARCH_MIN_SCORE = DEFAULT_SEARCH_MIN_SCORE
export { resolveMcpMinScore }

export const MAGIC_MEMORY_APP_URI = 'ui://magic-memory/app.html'
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'
export const MAGIC_MEMORY_SERVER_NAME = 'magic-memory'
export const MAGIC_MEMORY_SERVER_VERSION = '0.2.0'
const DEFAULT_BG_TICK_INTERVAL_MS = 60_000

export interface CreateMcpServerOptions {
  readonly dbPath?: string
  readonly engine?: MemoryEngine
  readonly llmAdapter?: AuxiliaryLlmAdapter
  readonly appHtmlPath?: string
  readonly appHtmlContent?: string
  readonly enableBackgroundLoop?: boolean
  readonly bgTickIntervalMs?: number
  readonly daemonStatePath?: string
  readonly isDaemonRunning?: () => boolean
  readonly defaultCwd?: string
  readonly env?: NodeJS.ProcessEnv
}

export interface MagicMemoryMcpHandle {
  readonly server: McpServer
  readonly engine: MemoryEngine
  readonly worker: QueueWorker
  readonly isDaemonBackedOff: () => boolean
  readonly dispose: () => Promise<void>
}

/** Check whether a live local `magic-memory` daemon owns `~/.magic-memory/daemon.json`. */
export function isLocalDaemonRunning(
  env: NodeJS.ProcessEnv = process.env,
  statePath: string = join(resolveSharedHomeDir(env), 'daemon.json'),
): boolean {
  try {
    if (!existsSync(statePath)) return false
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { pid?: unknown }
    const pid = parsed?.pid
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      return false
    }
    try {
      process.kill(pid, 0)
      return true
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException | null)?.code === 'EPERM'
    }
  } catch {
    return false
  }
}

function loadAppHtml(options: CreateMcpServerOptions): string {
  if (typeof options.appHtmlContent === 'string' && options.appHtmlContent.length > 0) {
    return options.appHtmlContent
  }
  const envOverride = (options.env ?? process.env)['MAGIC_MEMORY_APP_HTML']?.trim()
  if (envOverride && existsSync(envOverride)) return readFileSync(envOverride, 'utf8')

  const here = dirname(fileURLToPath(import.meta.url))
  const defaultPath = options.appHtmlPath ?? resolve(here, 'mcp-app.html')
  if (existsSync(defaultPath)) return readFileSync(defaultPath, 'utf8')

  const siblingDistPath = resolve(here, '..', 'dist', 'mcp-app.html')
  if (existsSync(siblingDistPath)) return readFileSync(siblingDistPath, 'utf8')

  throw new Error(
    `Magic Memory MCP App HTML bundle not found at ${defaultPath}. Run "pnpm --filter @magic-memory/plugin-agy build" first.`,
  )
}

export function createMagicMemoryMcpServer(options: CreateMcpServerOptions = {}): MagicMemoryMcpHandle {
  const env = options.env ?? process.env
  const defaultCwd = options.defaultCwd ?? process.cwd()
  const ownsEngine = !options.engine
  const isIgnoredDir = (dir: string) => isPluginInstallRoot(dir, env, import.meta.url)

  const engine = options.engine ?? new MemoryEngine(
    { dbPath: options.dbPath ?? resolveSharedDbPath(env) },
    { defaultHarness: 'agy', llmAdapter: options.llmAdapter },
  )

  const worker = new QueueWorker(engine, {
    llmAdapter: options.llmAdapter,
    attachToEngine: true,
    tickIntervalMs: options.bgTickIntervalMs,
    logger: {
      warn: (msg, ...args) => {
        process.stderr.write(`${msg} ${args.map(String).join(' ')}\n`)
      },
    },
  })

  const checkDaemonRunning = options.isDaemonRunning ?? (() => isLocalDaemonRunning(env, options.daemonStatePath))
  let daemonBackedOff = false
  let bgTimer: ReturnType<typeof setInterval> | null = null

  if (options.enableBackgroundLoop) {
    daemonBackedOff = checkDaemonRunning()
    const intervalMs = Math.max(50, options.bgTickIntervalMs ?? DEFAULT_BG_TICK_INTERVAL_MS)
    bgTimer = setInterval(() => {
      if (checkDaemonRunning()) {
        daemonBackedOff = true
        return
      }
      daemonBackedOff = false
      void worker.tick().catch(err => {
        process.stderr.write(`[magic-memory:mcp-agy] background tick failed: ${String(err)}\n`)
      })
    }, intervalMs)
    bgTimer.unref?.()
  }

  const server = new McpServer(
    { name: MAGIC_MEMORY_SERVER_NAME, version: MAGIC_MEMORY_SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  )

  const toolProjectOpts = {
    defaultCwd,
    isIgnoredDir,
    fallbackHarnessSession: 'agy' as const,
    preferLatestProject: !options.defaultCwd,
  }

  // Register unified model tools (`ctx_memory`, `ctx_search`, `ctx_status`, `ctx_extract`, `ctx_dream`)
  registerMemoryMcpTools(server, engine, {
    ...toolProjectOpts,
    sourceHarness: 'agy',
    includeBootstrap: false,
    formatMode: 'summary',
  })

  // -- AGY MCP App Entrypoint Tool: open_magic_memory --------------------------
  server.registerTool(
    'open_magic_memory',
    {
      title: 'Magic Memory',
      description:
        'Open the interactive Magic Memory MCP App dashboard in the side pane or global sidebar to inspect and manage memories, episodes, Dreamer tasks, turn queue, WAL snapshots, and settings.',
      inputSchema: {
        project_id: z.string().optional(),
        cwd: z.string().optional(),
        session_id: z.string().optional(),
        tab: z.enum(['memories', 'episodes', 'ops', 'dreamer', 'telemetry', 'settings']).optional(),
        view: z.enum(['sidebar', 'page']).optional(),
      },
      _meta: {
        ui: { resourceUri: MAGIC_MEMORY_APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Magic Memory' },
            { type: 'global', title: 'Magic Memory' },
          ],
        },
      },
    },
    async args => {
      try {
        const { projectId, displayName, sessionId } = await resolveToolProjectContext(engine, args ?? {}, {
          ...toolProjectOpts,
          createIfMissing: false,
        })
        const overview = engine.getOverview(projectId, sessionId)
        const summary = `Opened Magic Memory for ${displayName} (${overview.activeMemoryCount} project memories, ${overview.globalProfileCount} global profile items, ${overview.episodeCount} episodes).`
        const data = {
          projectId,
          projectName: displayName,
          ...(sessionId ? { sessionId } : {}),
          ...(args?.tab ? { initialTab: args.tab } : {}),
          ...(args?.view ? { view: args.view } : {}),
          activeMemoryCount: overview.activeMemoryCount,
          globalProfileCount: overview.globalProfileCount,
          episodeCount: overview.episodeCount,
          pendingQueueCount: overview.queueStats?.pending ?? 0,
        }
        return { content: [{ type: 'text' as const, text: summary }], structuredContent: data }
      } catch (err: unknown) {
        return {
          content: [{ type: 'text' as const, text: `open_magic_memory error: ${err instanceof Error ? err.message : String(err)}` }],
          structuredContent: { ok: false },
          isError: true,
        }
      }
    },
  )

  // -- AGY App-Only RPC Tool: magic_memory_rpc ---------------------------------
  server.registerTool(
    'magic_memory_rpc',
    {
      title: 'Magic Memory UI RPC',
      description: 'Internal app-only JSON RPC endpoint used by the Magic Memory MCP App UI.',
      inputSchema: {
        op: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra) => {
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      extra.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const envelope = await dispatchMagicMemoryAction(engine, args.op, args.payload ?? {}, controller.signal, {
          defaultHarness: 'agy',
          fallbackProjectId: isIgnoredDir(defaultCwd) ? GLOBAL_PROJECT_ID : undefined,
          isIgnoredProjectDir: isIgnoredDir,
        })
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(envelope) }],
          structuredContent: envelope as unknown as Record<string, unknown>,
        }
      } finally {
        extra.signal?.removeEventListener('abort', onAbort)
      }
    },
  )

  // -- AGY UI Resource: ui://magic-memory/app.html -----------------------------
  server.registerResource(
    'magic-memory-app',
    MAGIC_MEMORY_APP_URI,
    {
      title: 'Magic Memory Dashboard',
      description: 'Single-file self-contained MCP App HTML console for Magic Memory (Memories, Episodes, Ops, Settings).',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async uri => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: MCP_APP_MIME_TYPE,
          _meta: { ui: { prefersBorder: false } },
          text: loadAppHtml(options),
        },
      ],
    }),
  )

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    if (bgTimer) {
      clearInterval(bgTimer)
      bgTimer = null
    }
    worker.stop()
    try { await server.close() } catch { /* ignore */ }
    if (ownsEngine) engine.dispose()
  }

  return { server, engine, worker, isDaemonBackedOff: () => daemonBackedOff, dispose }
}

async function runStdioServer(): Promise<void> {
  const handle = createMagicMemoryMcpServer({ enableBackgroundLoop: true })
  await handle.server.connect(new StdioServerTransport())
  const shutdown = () => { void handle.dispose().finally(() => process.exit(0)) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.stdin.on('close', shutdown)
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isExecutedDirectly()) {
  void runStdioServer().catch(err => {
    process.stderr.write(`[magic-memory:mcp-agy] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
    process.exit(1)
  })
}
