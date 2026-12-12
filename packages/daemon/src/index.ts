/**
 * `@magic-memory/daemon` public programmatic exports.
 */

export {
  QUEUE_WORKER_LEASE_KEY,
  QueueWorker,
  createWorkerLlmAdapter,
  createWorkerLlmAdapter as createDaemonLlmAdapter,
  type DrainOptions,
  type QueueWorkerLogger,
  type QueueWorkerOptions,
  type WorkerTickResult,
} from '@magic-memory/core'

export {
  DEFAULT_MCP_SEARCH_MIN_SCORE,
  registerMemoryMcpTools,
  resolveMcpMinScore,
  type RegisterMcpToolsOptions,
} from './mcp/tools.js'

export {
  DAEMON_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_MCP_SESSION_IDLE_TTL_MS,
  DaemonServer,
  UI_SESSION_COOKIE_NAME,
  constantTimeTokenEqual,
  createDaemonServer,
  deriveUiSessionCookieValue,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  loadOrCreateDaemonToken,
  resolveDaemonStatePath,
  resolveDaemonTokenPath,
  type DaemonAddress,
  type DaemonServerOptions,
} from './server/daemon-server.js'

export {
  LAUNCHD_LABEL,
  LAUNCHD_PLIST_FILENAME,
  installLaunchdAgent,
  renderLaunchdPlist,
  resolveStableNodeBinary,
  runCli,
  uninstallLaunchdAgent,
  type CliIo,
  type LaunchdInstallResult,
  type LaunchdRenderOptions,
} from './cli/index.js'
