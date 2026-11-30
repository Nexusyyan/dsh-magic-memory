/**
 * `@magic-memory/daemon` public programmatic exports.
 */

export {
  QueueWorker,
  createDaemonLlmAdapter,
  type DrainOptions,
  type QueueWorkerLogger,
  type QueueWorkerOptions,
  type WorkerTickResult,
} from './worker/queue-worker.js'

export {
  registerMemoryMcpTools,
  type RegisterMcpToolsOptions,
} from './mcp/tools.js'

export {
  DAEMON_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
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
  getInstallStatus,
  installAgyPlugin,
  installDshLocal,
  installLaunchdAgent,
  migrateDshDatabase,
  renderLaunchdPlist,
  runCli,
  uninstallLaunchdAgent,
  type CliIo,
  type InstallActionResult,
  type LaunchdInstallResult,
  type LaunchdRenderOptions,
  type MigrateDshDbOptions,
  type MigrateDshDbResult,
} from './cli/index.js'
