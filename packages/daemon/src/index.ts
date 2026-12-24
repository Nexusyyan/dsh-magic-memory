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
  MAGIC_MEMORY_MCP_INSTRUCTIONS,
  registerMemoryMcpTools,
  resolveMcpMinScore,
  type RegisterMcpToolsOptions,
} from './mcp/tools.js'

export {
  CORE_VERSION,
  DAEMON_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_MCP_SESSION_IDLE_TTL_MS,
  DEFAULT_SSE_HEARTBEAT_INTERVAL_MS,
  DEFAULT_SSE_POLL_INTERVAL_MS,
  DaemonServer,
  MAX_MCP_SESSIONS,
  MAX_SSE_CONNECTIONS,
  UI_SESSION_COOKIE_NAME,
  constantTimeTokenEqual,
  createDaemonServer,
  deriveUiSessionCookieValue,
  evaluateDaemonWorkerHealth,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  loadOrCreateDaemonToken,
  resolveDaemonStatePath,
  resolveDaemonTokenPath,
  type DaemonAddress,
  type DaemonProxyToolName,
  type DaemonServerOptions,
  type WorkerHealthDiagnostics,
} from './server/daemon-server.js'

export {
  DEFAULT_HOOK_REQUEST_TIMEOUT_MS,
  HOOK_SOCKET_CORE_VERSION,
  HookSocketServer,
  MAX_UNIX_SUN_PATH_BYTES,
  computePosixSocketHash8,
  resolveDaemonHookSocketPath,
  type HookEventHandler,
  type HookSocketLogger,
  type HookSocketServerOptions,
  type HookSocketServerStatus,
} from './server/hook-socket-server.js'

export {
  callDaemonRpc,
  callDaemonTool,
  isProcessAlive,
  probeLocalDaemon,
  readDaemonStateFile,
  type CallDaemonRpcOptions,
  type CallDaemonToolRequest,
  type DaemonConnectionTarget,
  type DaemonHealthResponse,
  type DaemonProbeResult,
  type DaemonStateFile,
  type ProbeLocalDaemonOptions,
} from './client/daemon-client.js'

export {
  LAUNCHD_LABEL,
  LAUNCHD_PLIST_FILENAME,
  installLaunchdAgent,
  removeOwnedDaemonState,
  renderLaunchdPlist,
  resolveStableNodeBinary,
  runCli,
  uninstallLaunchdAgent,
  type CliIo,
  type LaunchdInstallResult,
  type LaunchdRenderOptions,
} from './cli/index.js'

export {
  collectRuntimeStatus,
  runFullDoctor,
  type FullDoctorOptions,
  type RuntimeStatusSnapshot,
} from './cli/diagnostics.js'

export {
  buildZipBuffer,
  createDebugBundle,
  type DebugBundleResult,
  type ZipEntryInput,
} from './cli/debug-bundle.js'
