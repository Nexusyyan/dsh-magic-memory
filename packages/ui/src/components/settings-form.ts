import type {
  AvailableModelInfo,
  DecisionMode,
  EmbeddingProviderMode,
  MagicMemorySettingsPatch,
  MagicMemorySettingsPayload,
  ReasoningEffort,
  SettingsGetResponse,
  SharedLlmMode,
  SubagentMemoryMode,
} from '@magic-memory/core/types'
import type { MagicMemoryLocaleKey } from '../locales.js'

export interface SettingsDraftState {
  enabled: boolean
  injectOnStart: boolean
  reanchorAfterCompaction: boolean
  subagentPolicy: SubagentMemoryMode
  baselineBudgetTokens: string
  userProfileBudgetTokens: string
  extractorEnabled: boolean
  dreamerEnabled: boolean
  auditEnabled: boolean
  auditProvider: string
  auditModel: string
  auditCustomMode: boolean
  auditEffort: ReasoningEffort
  autoSearchEnabled: boolean
  autoSearchScoreThreshold: string
  autoSearchMaxHints: string
  autoSearchMinPromptChars: string
  routeProvider: string
  routeModel: string
  routeCustomMode: boolean
  llmMode: SharedLlmMode
  llmEndpoint: string
  llmModel: string
  llmApiKeyInput: string
  llmClearApiKey: boolean
  llmApiKeyEnv: string
  acpModel: string
  embeddingProvider: EmbeddingProviderMode
  embeddingEndpoint: string
  embeddingModel: string
  embeddingApiKeyInput: string
  embeddingClearApiKey: boolean
  embeddingApiKeyEnv: string
  decisionMode: DecisionMode
  decisionEndpoint: string
  decisionModel: string
  decisionApiKeyInput: string
  decisionClearApiKey: boolean
  decisionApiKeyEnv: string
  decisionTimeoutMs: string
  decisionAutoSearchThreshold: string
  decisionAutoSearchGate: boolean
  decisionBackgroundGate: boolean
}

export interface SettingsValidationError {
  readonly fieldKey: MagicMemoryLocaleKey
  readonly min: number
  readonly max: number
  readonly integer: boolean
}

export interface ValidatedSettingsNumbers {
  readonly baselineBudgetTokens?: number
  readonly userProfileBudgetTokens?: number
  readonly autoSearchScoreThreshold?: number
  readonly autoSearchMaxHints?: number
  readonly autoSearchMinPromptChars?: number
  readonly decisionAutoSearchThreshold?: number
  readonly decisionTimeoutMs?: number
}

export type SettingsValidationResult =
  | { readonly ok: true; readonly values: ValidatedSettingsNumbers }
  | { readonly ok: false; readonly error: SettingsValidationError }

export const AUTO_ROUTE_VALUE = '__auto__'
export const CUSTOM_ROUTE_VALUE = '__custom__'

export interface HttpLlmPreset {
  readonly id: string
  readonly label?: string
  readonly labelKey?: MagicMemoryLocaleKey
  readonly endpoint: string
  readonly model: string
  readonly env: string
}

export interface EmbeddingPreset {
  readonly id: string
  readonly label?: string
  readonly labelKey?: MagicMemoryLocaleKey
  readonly provider: EmbeddingProviderMode
  readonly endpoint: string
  readonly model: string
  readonly env: string
}

export const HTTP_LLM_PRESETS: readonly HttpLlmPreset[] = [
  { id: 'gemini', label: 'Gemini API', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash', env: 'GEMINI_API_KEY' },
  { id: 'deepseek', label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', env: 'DEEPSEEK_API_KEY' },
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', env: 'OPENAI_API_KEY' },
  { id: 'ollama', labelKey: 'settings.presetOllamaLocal', endpoint: 'http://localhost:11434/v1', model: 'qwen2.5:7b', env: '' },
]

export const EMBEDDING_PRESETS: readonly EmbeddingPreset[] = [
  { id: 'gemini', labelKey: 'settings.embModeGemini', provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com', model: 'gemini-embedding-2', env: 'GEMINI_API_KEY' },
  { id: 'openai', label: 'OpenAI', provider: 'openai-compatible', endpoint: 'https://api.openai.com/v1', model: 'text-embedding-3-small', env: 'OPENAI_API_KEY' },
  { id: 'siliconflow', label: 'SiliconFlow', provider: 'openai-compatible', endpoint: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', env: 'SILICONFLOW_API_KEY' },
  { id: 'ollama', labelKey: 'settings.presetOllamaLocal', provider: 'openai-compatible', endpoint: 'http://localhost:11434/v1', model: 'nomic-embed-text', env: '' },
]

export const encodeModelKey = (provider: string, model: string): string => `${provider}::${model}`

export const decodeModelKey = (val: string): { readonly provider: string; readonly model: string } => {
  const idx = val.indexOf('::')
  return idx < 0 ? { provider: '', model: '' } : { provider: val.slice(0, idx), model: val.slice(idx + 2) }
}

export const isRouteInCatalog = (provider: string, model: string, catalog: readonly AvailableModelInfo[]): boolean =>
  (provider.length > 0 || model.length > 0) && catalog.some(item => item.provider === provider && item.id === model)

export function getAuditCatalogForMode(
  mode: SharedLlmMode,
  catalog: readonly AvailableModelInfo[],
): readonly AvailableModelInfo[] {
  if (mode === 'agy-acp') return catalog.filter(m => m.provider === 'agy-acp')
  if (mode === 'http-only') return catalog.filter(m => m.provider === 'http')
  return catalog
}

export function groupModelsByProvider(catalog: readonly AvailableModelInfo[]): [string, AvailableModelInfo[]][] {
  const groups = new Map<string, AvailableModelInfo[]>()
  for (const m of catalog) {
    const key = m.providerName || m.provider
    const existing = groups.get(key)
    if (existing) existing.push(m)
    else groups.set(key, [m])
  }
  return Array.from(groups.entries())
}

export function resolveCatalogProvider(
  modelId: string,
  preferredProvider: string,
  catalog: readonly AvailableModelInfo[],
): string {
  const trimmedModel = modelId.trim()
  const trimmedProvider = preferredProvider.trim()
  if (!trimmedModel) return ''
  if (trimmedProvider && catalog.some(m => m.provider === trimmedProvider && m.id === trimmedModel)) {
    return trimmedProvider
  }
  const matches = catalog.filter(m => m.id === trimmedModel)
  if (matches.length === 1) return matches[0]!.provider
  if (trimmedProvider) return trimmedProvider
  return matches[0]?.provider ?? ''
}

export function parseStrictNumber(
  raw: string,
  opts: { readonly min: number; readonly max: number; readonly integer?: boolean },
): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return null
  if (opts.integer && !Number.isInteger(num)) return null
  if (num < opts.min || num > opts.max) return null
  return num
}

export function buildSettingsDraft(
  s: MagicMemorySettingsPayload,
  catalog: readonly AvailableModelInfo[],
): SettingsDraftState {
  const p = s.extractor.provider.trim()
  const m = s.extractor.model.trim()
  const llmMode: SharedLlmMode = s.llm?.mode ?? 'host-or-http'
  const auditCatalog = getAuditCatalogForMode(llmMode, catalog)
  const rawAuditModel = (s.dreamer.auditModel ?? '').trim()
  const rawAuditProvider = (s.dreamer.auditProvider ?? '').trim()
  const auditProvider = rawAuditModel
    ? (resolveCatalogProvider(rawAuditModel, rawAuditProvider, auditCatalog) || rawAuditProvider)
    : ''
  const auditCustomMode =
    (auditProvider.length > 0 || rawAuditModel.length > 0)
    && !isRouteInCatalog(auditProvider, rawAuditModel, auditCatalog)

  return {
    enabled: s.enabled,
    injectOnStart: s.injectOnStart,
    reanchorAfterCompaction: s.reanchorAfterCompaction,
    subagentPolicy: s.subagentPolicy,
    baselineBudgetTokens: String(s.baselineBudgetTokens),
    userProfileBudgetTokens: String(s.userProfileBudgetTokens),
    extractorEnabled: s.extractor.enabled,
    dreamerEnabled: s.dreamer.enabled,
    auditEnabled: s.dreamer.auditEnabled ?? true,
    auditProvider,
    auditModel: rawAuditModel,
    auditCustomMode,
    auditEffort: s.dreamer.auditEffort ?? 'high',
    autoSearchEnabled: s.autoSearch.enabled,
    autoSearchScoreThreshold: String(s.autoSearch.scoreThreshold),
    autoSearchMaxHints: String(s.autoSearch.maxHints),
    autoSearchMinPromptChars: String(s.autoSearch.minPromptChars),
    routeProvider: p,
    routeModel: m,
    routeCustomMode: (p.length > 0 || m.length > 0) && !isRouteInCatalog(p, m, catalog),
    llmMode,
    llmEndpoint: s.llm?.endpoint ?? '',
    llmModel: s.llm?.model ?? '',
    llmApiKeyInput: '',
    llmClearApiKey: false,
    llmApiKeyEnv: s.llm?.apiKeyEnv ?? 'OPENAI_API_KEY',
    acpModel: s.llm?.acpModel ?? 'gemini-helium-low',
    embeddingProvider: s.embedding.provider,
    embeddingEndpoint: s.embedding.endpoint,
    embeddingModel: s.embedding.model,
    embeddingApiKeyInput: '',
    embeddingClearApiKey: false,
    embeddingApiKeyEnv: s.embedding.apiKeyEnv,
    decisionMode: s.decision?.mode ?? 'off',
    decisionEndpoint: s.decision?.endpoint ?? '',
    decisionModel: s.decision?.model ?? 'gemini-decision-2',
    decisionApiKeyInput: '',
    decisionClearApiKey: false,
    decisionApiKeyEnv: s.decision?.apiKeyEnv ?? 'GEMINI_API_KEY',
    decisionTimeoutMs: String(s.decision?.timeoutMs ?? 2000),
    decisionAutoSearchThreshold: String(s.decision?.autoSearchThreshold ?? 0.5),
    decisionAutoSearchGate: s.decision?.autoSearchGate ?? true,
    decisionBackgroundGate: s.decision?.backgroundGate ?? true,
  }
}

export function isSettingsDraftDirty(
  draft: SettingsDraftState | null,
  baseline: SettingsDraftState | null,
): boolean {
  if (!draft || !baseline) return false
  const keys = Object.keys(baseline) as (keyof SettingsDraftState)[]
  for (const key of keys) {
    if (draft[key] !== baseline[key]) return true
  }
  return false
}

export const buildSecretPatch = (input: string, clear: boolean): { readonly clearApiKey?: boolean; readonly apiKey?: string } =>
  clear ? { clearApiKey: true } : input.trim().length > 0 ? { apiKey: input.trim() } : {}

export function buildLlmDraft(d: SettingsDraftState): NonNullable<MagicMemorySettingsPatch['llm']> {
  return {
    mode: d.llmMode,
    endpoint: d.llmEndpoint.trim(),
    model: d.llmModel.trim(),
    apiKeyEnv: d.llmApiKeyEnv.trim(),
    acpModel: d.acpModel.trim(),
    ...buildSecretPatch(d.llmApiKeyInput, d.llmClearApiKey),
  }
}

export function buildEmbeddingDraft(d: SettingsDraftState): NonNullable<MagicMemorySettingsPatch['embedding']> {
  return {
    provider: d.embeddingProvider,
    endpoint: d.embeddingEndpoint.trim(),
    model: d.embeddingModel.trim(),
    apiKeyEnv: d.embeddingApiKeyEnv.trim(),
    ...buildSecretPatch(d.embeddingApiKeyInput, d.embeddingClearApiKey),
  }
}

export function buildDecisionDraft(
  d: SettingsDraftState,
  validated?: { readonly timeoutMs?: number; readonly autoSearchThreshold?: number },
): NonNullable<MagicMemorySettingsPatch['decision']> {
  const timeoutMs = validated?.timeoutMs ?? parseStrictNumber(d.decisionTimeoutMs, { min: 300, max: 15000, integer: true })
  const autoSearchThreshold =
    validated?.autoSearchThreshold ?? parseStrictNumber(d.decisionAutoSearchThreshold, { min: 0.05, max: 0.99 })
  return {
    mode: d.decisionMode,
    endpoint: d.decisionEndpoint.trim(),
    model: d.decisionModel.trim() || 'gemini-decision-2',
    apiKeyEnv: d.decisionApiKeyEnv.trim(),
    ...(timeoutMs !== null ? { timeoutMs } : {}),
    ...(autoSearchThreshold !== null ? { autoSearchThreshold } : {}),
    autoSearchGate: d.decisionAutoSearchGate,
    backgroundGate: d.decisionBackgroundGate,
    ...buildSecretPatch(d.decisionApiKeyInput, d.decisionClearApiKey),
  }
}

export function hasLlmDraftChanged(d: SettingsDraftState, b: SettingsDraftState | null): boolean {
  return Boolean(
    b && (
      d.llmMode !== b.llmMode
      || d.llmEndpoint !== b.llmEndpoint
      || d.llmModel !== b.llmModel
      || d.llmApiKeyInput !== b.llmApiKeyInput
      || d.llmClearApiKey !== b.llmClearApiKey
      || d.llmApiKeyEnv !== b.llmApiKeyEnv
      || d.acpModel !== b.acpModel
    ),
  )
}

export function validateSettingsDraft(
  draft: SettingsDraftState,
  baseline: SettingsDraftState | null,
): SettingsValidationResult {
  const values: {
    baselineBudgetTokens?: number
    userProfileBudgetTokens?: number
    autoSearchScoreThreshold?: number
    autoSearchMaxHints?: number
    autoSearchMinPromptChars?: number
    decisionAutoSearchThreshold?: number
    decisionTimeoutMs?: number
  } = {}

  if (!baseline || draft.baselineBudgetTokens !== baseline.baselineBudgetTokens) {
    const parsed = parseStrictNumber(draft.baselineBudgetTokens, { min: 200, max: 32000, integer: true })
    if (parsed === null) {
      return { ok: false, error: { fieldKey: 'settings.baselineBudgetLabel', min: 200, max: 32000, integer: true } }
    }
    values.baselineBudgetTokens = parsed
  }

  if (!baseline || draft.userProfileBudgetTokens !== baseline.userProfileBudgetTokens) {
    const parsed = parseStrictNumber(draft.userProfileBudgetTokens, { min: 100, max: 8000, integer: true })
    if (parsed === null) {
      return { ok: false, error: { fieldKey: 'settings.userProfileBudgetLabel', min: 100, max: 8000, integer: true } }
    }
    values.userProfileBudgetTokens = parsed
  }

  const autoSearchDirty =
    draft.autoSearchEnabled
    || draft.autoSearchScoreThreshold !== baseline?.autoSearchScoreThreshold
    || draft.autoSearchMaxHints !== baseline?.autoSearchMaxHints
  if (autoSearchDirty) {
    const parsedThreshold = parseStrictNumber(draft.autoSearchScoreThreshold, { min: 0.05, max: 1 })
    if (parsedThreshold === null) {
      return { ok: false, error: { fieldKey: 'settings.autoSearchThresholdLabel', min: 0.05, max: 1, integer: false } }
    }
    const parsedHints = parseStrictNumber(draft.autoSearchMaxHints, { min: 1, max: 10, integer: true })
    if (parsedHints === null) {
      return { ok: false, error: { fieldKey: 'settings.autoSearchMaxHintsLabel', min: 1, max: 10, integer: true } }
    }
    values.autoSearchScoreThreshold = parsedThreshold
    values.autoSearchMaxHints = parsedHints
  }

  if (!baseline || draft.autoSearchMinPromptChars !== baseline.autoSearchMinPromptChars) {
    const parsedMinChars = parseStrictNumber(draft.autoSearchMinPromptChars, { min: 4, max: 200, integer: true })
    if (parsedMinChars === null) {
      return { ok: false, error: { fieldKey: 'settings.autoSearchMinPromptCharsLabel', min: 4, max: 200, integer: true } }
    }
    values.autoSearchMinPromptChars = parsedMinChars
  }

  const decisionActiveOrDirty =
    draft.decisionMode !== 'off'
    || draft.decisionAutoSearchThreshold !== baseline?.decisionAutoSearchThreshold
    || draft.decisionTimeoutMs !== baseline?.decisionTimeoutMs
  if (decisionActiveOrDirty) {
    const parsedDecThreshold = parseStrictNumber(draft.decisionAutoSearchThreshold, { min: 0.05, max: 0.99 })
    if (parsedDecThreshold === null) {
      return { ok: false, error: { fieldKey: 'settings.decisionThresholdLabel', min: 0.05, max: 0.99, integer: false } }
    }
    const parsedDecTimeout = parseStrictNumber(draft.decisionTimeoutMs, { min: 300, max: 15000, integer: true })
    if (parsedDecTimeout === null) {
      return { ok: false, error: { fieldKey: 'settings.decisionTimeoutLabel', min: 300, max: 15000, integer: true } }
    }
    values.decisionAutoSearchThreshold = parsedDecThreshold
    values.decisionTimeoutMs = parsedDecTimeout
  }

  return { ok: true, values }
}

export function resolveAuditProviderForSave(
  draft: SettingsDraftState,
  auditCatalog: readonly AvailableModelInfo[],
  fullCatalog: readonly AvailableModelInfo[],
): string {
  const trimmedAuditModel = draft.auditModel.trim()
  if (!trimmedAuditModel) return ''
  if (draft.auditProvider.trim()) return draft.auditProvider.trim()
  const catalogMatch =
    resolveCatalogProvider(trimmedAuditModel, '', auditCatalog)
    || resolveCatalogProvider(trimmedAuditModel, '', fullCatalog)
  if (catalogMatch) return catalogMatch
  if (draft.llmMode === 'agy-acp') return 'agy-acp'
  if (draft.llmMode === 'http-only') return 'http'
  return ''
}

export function buildSettingsPatch(
  draft: SettingsDraftState,
  baseline: SettingsDraftState | null,
  serverState: SettingsGetResponse,
  validated: ValidatedSettingsNumbers,
  auditCatalog: readonly AvailableModelInfo[],
  fullCatalog: readonly AvailableModelInfo[],
): MagicMemorySettingsPatch {
  const routeP = draft.llmMode === 'host-or-http' ? draft.routeProvider.trim() : ''
  const routeM = draft.llmMode === 'host-or-http' ? draft.routeModel.trim() : ''
  const switchedAwayFromHost = draft.llmMode !== 'host-or-http' && draft.llmMode !== baseline?.llmMode
  const trimmedAuditModel = draft.auditModel.trim()
  const resolvedAuditProvider = resolveAuditProviderForSave(draft, auditCatalog, fullCatalog)

  return {
    enabled: draft.enabled,
    ...(!baseline || draft.injectOnStart !== baseline.injectOnStart ? { injectOnStart: draft.injectOnStart } : {}),
    ...(!baseline || draft.reanchorAfterCompaction !== baseline.reanchorAfterCompaction
      ? { reanchorAfterCompaction: draft.reanchorAfterCompaction }
      : {}),
    ...(!baseline || draft.subagentPolicy !== baseline.subagentPolicy ? { subagentPolicy: draft.subagentPolicy } : {}),
    ...(validated.baselineBudgetTokens !== undefined ? { baselineBudgetTokens: validated.baselineBudgetTokens } : {}),
    ...(validated.userProfileBudgetTokens !== undefined ? { userProfileBudgetTokens: validated.userProfileBudgetTokens } : {}),
    autoSearch: {
      enabled: draft.autoSearchEnabled,
      ...(validated.autoSearchScoreThreshold !== undefined ? { scoreThreshold: validated.autoSearchScoreThreshold } : {}),
      ...(validated.autoSearchMaxHints !== undefined ? { maxHints: validated.autoSearchMaxHints } : {}),
      ...(validated.autoSearchMinPromptChars !== undefined ? { minPromptChars: validated.autoSearchMinPromptChars } : {}),
    },
    extractor: { enabled: draft.extractorEnabled, provider: routeP, model: routeM },
    dreamer: {
      enabled: draft.dreamerEnabled,
      ...(switchedAwayFromHost ? { provider: '', model: '' } : {}),
      auditEnabled: draft.auditEnabled,
      auditProvider: resolvedAuditProvider,
      auditModel: trimmedAuditModel,
      auditEffort: draft.auditEffort,
    },
    ...(serverState.settings.llm !== undefined || hasLlmDraftChanged(draft, baseline) ? { llm: buildLlmDraft(draft) } : {}),
    embedding: buildEmbeddingDraft(draft),
    decision: buildDecisionDraft(
      draft,
      validated.decisionTimeoutMs !== undefined && validated.decisionAutoSearchThreshold !== undefined
        ? { timeoutMs: validated.decisionTimeoutMs, autoSearchThreshold: validated.decisionAutoSearchThreshold }
        : undefined,
    ),
  }
}

export function computeDecisionInheritsEmbedding(
  draft: SettingsDraftState,
  baseline: SettingsDraftState | null,
  serverState: SettingsGetResponse,
): boolean {
  const decisionRouteDirty = Boolean(
    baseline && (
      draft.decisionEndpoint.trim() !== baseline.decisionEndpoint.trim()
      || draft.embeddingProvider !== baseline.embeddingProvider
      || draft.embeddingEndpoint.trim() !== baseline.embeddingEndpoint.trim()
    ),
  )
  const computed =
    draft.decisionEndpoint.trim().length === 0
    && draft.embeddingProvider === 'gemini'
    && draft.embeddingEndpoint.trim().length > 0
  return !decisionRouteDirty && typeof serverState.decisionInheritsEmbedding === 'boolean'
    ? serverState.decisionInheritsEmbedding
    : computed
}
