import { describe, expect, it } from 'vitest'
import type {
  AvailableModelInfo,
  MagicMemorySettingsPayload,
  SettingsGetResponse,
} from '@magic-memory/core/types'
import {
  buildDecisionDraft,
  buildEmbeddingDraft,
  buildLlmDraft,
  buildSettingsDraft,
  buildSettingsPatch,
  computeDecisionInheritsEmbedding,
  decodeModelKey,
  encodeModelKey,
  getAuditCatalogForMode,
  groupModelsByProvider,
  hasLlmDraftChanged,
  isRouteInCatalog,
  isSettingsDraftDirty,
  parseStrictNumber,
  resolveAuditProviderForSave,
  resolveCatalogProvider,
  validateSettingsDraft,
} from '../src/components/settings-form.js'

function makeBaseSettings(): MagicMemorySettingsPayload {
  return {
    enabled: true,
    injectOnStart: true,
    reanchorAfterCompaction: true,
    subagentPolicy: 'search-only',
    baselineBudgetTokens: 1000,
    userProfileBudgetTokens: 600,
    autoSearch: { enabled: true, scoreThreshold: 0.5, maxHints: 4, minPromptChars: 13 },
    extractor: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' },
    dreamer: {
      enabled: true,
      provider: 'anthropic',
      model: 'claude-3-5-haiku',
      auditEnabled: true,
      auditProvider: '',
      auditModel: '',
      auditEffort: 'high',
    },
    llm: {
      mode: 'host-or-http',
      endpoint: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      timeoutMs: 90000,
      acpBinaryPath: '/usr/local/bin/agy',
      acpModel: 'gemini-helium-low',
    },
    embedding: {
      provider: 'gemini',
      endpoint: 'https://generativelanguage.googleapis.com',
      model: 'gemini-embedding-2',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutMs: 15000,
    },
    decision: {
      mode: 'shadow',
      endpoint: '',
      model: 'gemini-decision-2',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutMs: 2000,
      autoSearchThreshold: 0.5,
      autoSearchGate: true,
      backgroundGate: true,
    },
  }
}

const SAMPLE_CATALOG: readonly AvailableModelInfo[] = [
  { provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-chat', name: 'DeepSeek Chat' },
  { provider: 'openai', providerName: 'OpenAI', id: 'o3-mini', name: 'OpenAI o3-mini' },
  { provider: 'http', providerName: 'HTTP Endpoint', id: 'gemini-3.8-flash', name: 'gemini-3.8-flash' },
  { provider: 'agy-acp', providerName: 'Antigravity ACP', id: 'gemini-helium-high', name: 'Gemini Helium High' },
]

function makeServerState(settings: MagicMemorySettingsPayload = makeBaseSettings()): SettingsGetResponse {
  return {
    settings,
    availableModels: SAMPLE_CATALOG,
    resolvedExtractorRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    resolvedDreamerRoute: { provider: 'anthropic', model: 'claude-3-5-haiku' },
    resolvedAuditRoute: { provider: 'anthropic', model: 'claude-3-5-haiku' },
    hasEnvEmbeddingKey: true,
    hasEnvDecisionKey: false,
    decisionInheritsEmbedding: true,
    hasEnvLlmKey: false,
    dbPath: '/tmp/test.db',
  }
}

describe('settings-form pure module', () => {
  it('encodes/decodes model keys, groups catalog, and resolves providers across modes', () => {
    expect(encodeModelKey('openai', 'o3-mini')).toBe('openai::o3-mini')
    expect(decodeModelKey('openai::o3-mini')).toEqual({ provider: 'openai', model: 'o3-mini' })
    expect(decodeModelKey('invalid-key')).toEqual({ provider: '', model: '' })

    expect(isRouteInCatalog('openai', 'o3-mini', SAMPLE_CATALOG)).toBe(true)
    expect(isRouteInCatalog('openai', 'missing', SAMPLE_CATALOG)).toBe(false)
    expect(isRouteInCatalog('', '', SAMPLE_CATALOG)).toBe(false)

    expect(getAuditCatalogForMode('agy-acp', SAMPLE_CATALOG).map(m => m.id)).toEqual(['gemini-helium-high'])
    expect(getAuditCatalogForMode('http-only', SAMPLE_CATALOG).map(m => m.id)).toEqual(['gemini-3.8-flash'])
    expect(getAuditCatalogForMode('host-or-http', SAMPLE_CATALOG)).toHaveLength(4)

    expect(resolveCatalogProvider('o3-mini', '', SAMPLE_CATALOG)).toBe('openai')
    expect(resolveCatalogProvider('o3-mini', 'openai', SAMPLE_CATALOG)).toBe('openai')
    expect(resolveCatalogProvider('custom-model', 'custom-prov', SAMPLE_CATALOG)).toBe('custom-prov')
    expect(resolveCatalogProvider('', 'openai', SAMPLE_CATALOG)).toBe('')

    const grouped = groupModelsByProvider(SAMPLE_CATALOG)
    expect(grouped.map(([group]) => group)).toEqual(['DeepSeek', 'OpenAI', 'HTTP Endpoint', 'Antigravity ACP'])
  })

  it('builds draft with all core injection fields and tracks dirty state accurately', () => {
    const settings = makeBaseSettings()
    const baseline = buildSettingsDraft(settings, SAMPLE_CATALOG)

    expect(baseline.injectOnStart).toBe(true)
    expect(baseline.reanchorAfterCompaction).toBe(true)
    expect(baseline.subagentPolicy).toBe('search-only')
    expect(baseline.baselineBudgetTokens).toBe('1000')
    expect(baseline.userProfileBudgetTokens).toBe('600')
    expect(baseline.autoSearchMinPromptChars).toBe('13')
    expect(baseline.routeCustomMode).toBe(false)
    expect(baseline.auditCustomMode).toBe(false)
    expect(isSettingsDraftDirty(baseline, baseline)).toBe(false)
    expect(isSettingsDraftDirty(null, baseline)).toBe(false)

    const edited = { ...baseline, subagentPolicy: 'full' as const }
    expect(isSettingsDraftDirty(edited, baseline)).toBe(true)
    expect(hasLlmDraftChanged(edited, baseline)).toBe(false)
    expect(hasLlmDraftChanged({ ...baseline, llmModel: 'gpt-4o-mini' }, baseline)).toBe(true)
  })

  it('validates numeric bounds strictly for budgets, auto-search, and decision fields', () => {
    expect(parseStrictNumber('1000', { min: 200, max: 32000, integer: true })).toBe(1000)
    expect(parseStrictNumber('1000.5', { min: 200, max: 32000, integer: true })).toBeNull()
    expect(parseStrictNumber('199', { min: 200, max: 32000, integer: true })).toBeNull()
    expect(parseStrictNumber('', { min: 0, max: 10 })).toBeNull()
    expect(parseStrictNumber('NaN', { min: 0, max: 10 })).toBeNull()

    const baseline = buildSettingsDraft(makeBaseSettings(), SAMPLE_CATALOG)
    expect(validateSettingsDraft(baseline, baseline).ok).toBe(true)

    const badBaselineBudget = validateSettingsDraft({ ...baseline, baselineBudgetTokens: '50' }, baseline)
    expect(badBaselineBudget.ok).toBe(false)
    if (!badBaselineBudget.ok) {
      expect(badBaselineBudget.error.fieldKey).toBe('settings.baselineBudgetLabel')
      expect(badBaselineBudget.error.integer).toBe(true)
    }

    const badUserBudget = validateSettingsDraft({ ...baseline, userProfileBudgetTokens: '99999' }, baseline)
    expect(badUserBudget.ok).toBe(false)
    if (!badUserBudget.ok) {
      expect(badUserBudget.error.fieldKey).toBe('settings.userProfileBudgetLabel')
    }

    const badMinChars = validateSettingsDraft({ ...baseline, autoSearchMinPromptChars: '2' }, baseline)
    expect(badMinChars.ok).toBe(false)
    if (!badMinChars.ok) {
      expect(badMinChars.error.fieldKey).toBe('settings.autoSearchMinPromptCharsLabel')
    }

    const badDecisionTimeout = validateSettingsDraft({ ...baseline, decisionTimeoutMs: '100' }, baseline)
    expect(badDecisionTimeout.ok).toBe(false)
    if (!badDecisionTimeout.ok) {
      expect(badDecisionTimeout.error.fieldKey).toBe('settings.decisionTimeoutLabel')
    }

    const validEdited = validateSettingsDraft(
      {
        ...baseline,
        baselineBudgetTokens: '2048',
        userProfileBudgetTokens: '800',
        autoSearchMinPromptChars: '20',
        decisionTimeoutMs: '3500',
      },
      baseline,
    )
    expect(validEdited.ok).toBe(true)
    if (validEdited.ok) {
      expect(validEdited.values.baselineBudgetTokens).toBe(2048)
      expect(validEdited.values.userProfileBudgetTokens).toBe(800)
      expect(validEdited.values.autoSearchMinPromptChars).toBe(20)
      expect(validEdited.values.decisionTimeoutMs).toBe(3500)
    }
  })

  it('constructs minimal safe patches, resolves audit providers, and detects decision inheritance', () => {
    const serverState = makeServerState()
    const baseline = buildSettingsDraft(serverState.settings, SAMPLE_CATALOG)

    // Editing only LLM model leaves untouched injection fields out of patch and never sends unmanaged fields
    const llmOnlyDraft = { ...baseline, llmModel: 'deepseek-reasoner' }
    const val1 = validateSettingsDraft(llmOnlyDraft, baseline)
    expect(val1.ok).toBe(true)
    if (val1.ok) {
      const patch = buildSettingsPatch(llmOnlyDraft, baseline, serverState, val1.values, SAMPLE_CATALOG, SAMPLE_CATALOG)
      expect(patch.injectOnStart).toBeUndefined()
      expect(patch.reanchorAfterCompaction).toBeUndefined()
      expect(patch.subagentPolicy).toBeUndefined()
      expect(patch.baselineBudgetTokens).toBeUndefined()
      expect(patch.userProfileBudgetTokens).toBeUndefined()
      expect(patch.dreamer?.provider).toBeUndefined()
      expect(patch.llm?.model).toBe('deepseek-reasoner')
      expect((patch.llm as Record<string, unknown>)['timeoutMs']).toBeUndefined()
      expect((patch.llm as Record<string, unknown>)['acpBinaryPath']).toBeUndefined()
      expect((patch.embedding as Record<string, unknown>)['timeoutMs']).toBeUndefined()
    }

    // Editing core injection fields includes them in patch
    const injDraft = {
      ...baseline,
      injectOnStart: false,
      reanchorAfterCompaction: false,
      subagentPolicy: 'off' as const,
      baselineBudgetTokens: '2400',
      userProfileBudgetTokens: '900',
      auditModel: 'o3-mini',
      auditProvider: '',
    }
    const val2 = validateSettingsDraft(injDraft, baseline)
    expect(val2.ok).toBe(true)
    if (val2.ok) {
      const patch = buildSettingsPatch(injDraft, baseline, serverState, val2.values, SAMPLE_CATALOG, SAMPLE_CATALOG)
      expect(patch.injectOnStart).toBe(false)
      expect(patch.reanchorAfterCompaction).toBe(false)
      expect(patch.subagentPolicy).toBe('off')
      expect(patch.baselineBudgetTokens).toBe(2400)
      expect(patch.userProfileBudgetTokens).toBe(900)
      expect(patch.dreamer?.auditProvider).toBe('openai')
      expect(patch.dreamer?.auditModel).toBe('o3-mini')
    }

    // Mode-based fallback for custom audit model when not in catalog
    expect(
      resolveAuditProviderForSave(
        { ...baseline, llmMode: 'agy-acp', auditModel: 'gemini-custom-high', auditProvider: '' },
        [],
        [],
      ),
    ).toBe('agy-acp')
    expect(
      resolveAuditProviderForSave(
        { ...baseline, llmMode: 'http-only', auditModel: 'custom-http-model', auditProvider: '' },
        [],
        [],
      ),
    ).toBe('http')

    // Decision inheritance detection
    expect(computeDecisionInheritsEmbedding(baseline, baseline, serverState)).toBe(true)
    expect(
      computeDecisionInheritsEmbedding(
        { ...baseline, decisionEndpoint: 'https://custom.example.com' },
        baseline,
        serverState,
      ),
    ).toBe(false)

    // Secret patches in buildLlmDraft / buildEmbeddingDraft / buildDecisionDraft
    expect(buildLlmDraft({ ...baseline, llmApiKeyInput: 'sk-123' }).apiKey).toBe('sk-123')
    expect(buildEmbeddingDraft({ ...baseline, embeddingClearApiKey: true }).clearApiKey).toBe(true)
    expect(buildDecisionDraft({ ...baseline, decisionApiKeyInput: 'AIza-test' }).apiKey).toBe('AIza-test')
  })
})
