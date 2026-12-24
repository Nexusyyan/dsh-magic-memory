/**
 * Shared React 18 UI surface (`@magic-memory/ui`) for DSH, AGY MCP App, and Standalone Daemon Web UI.
 * Strictly browser-safe: zero Node built-in imports and classic JSX (`React.createElement`).
 */

export {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_MCP_APP_RPC_TOOL,
  LONG_FETCH_TIMEOUT_MS,
  MAGIC_MEMORY_CLIENT_ROUTE,
  MCP_APP_MAX_CONCURRENCY,
  MagicMemoryApi,
  createFetchTransport,
  createMcpAppTransport,
  type ApiResponseEnvelope,
  type FetchTransportOptions,
  type MagicMemoryTransport,
  type McpAppLike,
  type McpAppToolResultLike,
} from './api.js'

export {
  EN_DICT,
  MAGIC_MEMORY_NS,
  ZH_DICT,
  createFallbackTranslator,
  interpolate,
  type MagicMemoryLocaleKey,
  type TranslateFn,
} from './locales.js'

export { MAGIC_MEMORY_CSS, ensureMagicMemoryStyles } from './styles.js'

export { MagicMemoryIcon, MemoryPanel, type MemoryPanelProps, type PanelTabKey } from './components/MemoryPanel.js'
