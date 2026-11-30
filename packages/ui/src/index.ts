/**
 * Shared React 18 UI surface (`@magic-memory/ui`) for DSH, AGY MCP App, and Standalone Daemon Web UI.
 * Strictly browser-safe: zero Node built-in imports and classic JSX (`React.createElement`).
 */

export {
  DEFAULT_MCP_APP_RPC_TOOL,
  MAGIC_MEMORY_CLIENT_ROUTE,
  MCP_APP_MAX_CONCURRENCY,
  MagicMemoryApi,
  createFetchTransport,
  createMcpAppTransport,
  type ApiResponseEnvelope,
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

export {
  MagicMemoryIcon,
  MemoryPanel,
  type MemoryPanelProps,
  type PanelTabKey,
} from './components/MemoryPanel.js'

export { MemoriesTab, type MemoriesTabProps } from './components/MemoriesTab.js'
export { EpisodesNotesTab, type EpisodesNotesTabProps } from './components/EpisodesNotesTab.js'
export { DreamerTab, type DreamerTabProps } from './components/DreamerTab.js'
export { TelemetryTab, type TelemetryTabProps } from './components/TelemetryTab.js'
export { SettingsTab, type SettingsTabProps } from './components/SettingsTab.js'
export { SelectMenu, type SelectMenuProps, type SelectOption } from './components/SelectMenu.js'
export {
  CATEGORY_COLORS,
  CategoryDot,
  HarnessBadge,
  getCategoryLabel,
  getEpisodeStatusLabel,
  getHarnessLabel,
  getSourceKindLabel,
  getVerificationLabel,
} from './components/ui-helpers.js'
