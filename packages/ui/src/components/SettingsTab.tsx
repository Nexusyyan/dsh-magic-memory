import React, { useMemo, useState } from 'react'
import type {
  AvailableModelInfo,
  DecisionMode,
  EmbeddingProviderMode,
  MagicMemorySettingsPatch,
  MagicMemorySettingsPayload,
  SettingsGetResponse,
  SettingsListHttpModelsResponse,
  SettingsTestDecisionResponse,
  SettingsTestEmbeddingResponse,
  SettingsTestLlmResponse,
  SharedLlmMode,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import { CheckMiniIcon, Segmented, useAsyncAction, useAsyncData } from './ui-helpers.js'

export interface SettingsTabProps {
  api: MagicMemoryApi
  projectId: string
  t: TranslateFn
  refreshToken: number
  onMutated: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

interface DraftState {
  enabled: boolean
  extractorEnabled: boolean
  dreamerEnabled: boolean
  autoSearchEnabled: boolean
  autoSearchScoreThreshold: string
  autoSearchMaxHints: string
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

const AUTO_VALUE = '__auto__'
const CUSTOM_VALUE = '__custom__'

const HTTP_LLM_PRESETS = [
  { label: 'Gemini API', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash', env: 'GEMINI_API_KEY' },
  { label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', env: 'DEEPSEEK_API_KEY' },
  { label: 'OpenAI', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', env: 'OPENAI_API_KEY' },
  { label: 'Ollama (Local)', endpoint: 'http://localhost:11434/v1', model: 'qwen2.5:7b', env: '' },
] as const

const EMBEDDING_PRESETS: readonly { readonly label: string; readonly provider: EmbeddingProviderMode; readonly endpoint: string; readonly model: string; readonly env: string }[] = [
  { label: 'Gemini Native', provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com', model: 'gemini-embedding-2', env: 'GEMINI_API_KEY' },
  { label: 'OpenAI', provider: 'openai-compatible', endpoint: 'https://api.openai.com/v1', model: 'text-embedding-3-small', env: 'OPENAI_API_KEY' },
  { label: 'SiliconFlow', provider: 'openai-compatible', endpoint: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', env: 'SILICONFLOW_API_KEY' },
  { label: 'Ollama (Local)', provider: 'openai-compatible', endpoint: 'http://localhost:11434/v1', model: 'nomic-embed-text', env: '' },
]

const encodeModelKey = (provider: string, model: string): string => `${provider}::${model}`
const decodeModelKey = (val: string) => {
  const idx = val.indexOf('::')
  return idx < 0 ? { provider: '', model: '' } : { provider: val.slice(0, idx), model: val.slice(idx + 2) }
}
const isRouteInCatalog = (p: string, m: string, catalog: readonly AvailableModelInfo[]): boolean =>
  (p.length > 0 || m.length > 0) && catalog.some(item => item.provider === p && item.id === m)

function buildDraft(s: MagicMemorySettingsPayload, catalog: readonly AvailableModelInfo[]): DraftState {
  const p = s.extractor.provider.trim()
  const m = s.extractor.model.trim()
  return {
    enabled: s.enabled,
    extractorEnabled: s.extractor.enabled,
    dreamerEnabled: s.dreamer.enabled,
    autoSearchEnabled: s.autoSearch.enabled,
    autoSearchScoreThreshold: String(s.autoSearch.scoreThreshold),
    autoSearchMaxHints: String(s.autoSearch.maxHints),
    routeProvider: p,
    routeModel: m,
    routeCustomMode: (p.length > 0 || m.length > 0) && !isRouteInCatalog(p, m, catalog),
    llmMode: s.llm?.mode ?? 'host-or-http',
    llmEndpoint: s.llm?.endpoint ?? '',
    llmModel: s.llm?.model ?? '',
    llmApiKeyInput: '',
    llmClearApiKey: false,
    llmApiKeyEnv: s.llm?.apiKeyEnv ?? 'OPENAI_API_KEY',
    acpModel: s.llm?.acpModel ?? 'gemini-4-hydrogen-low',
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
    decisionAutoSearchThreshold: String(s.decision?.autoSearchThreshold ?? 0.55),
    decisionAutoSearchGate: s.decision?.autoSearchGate ?? true,
    decisionBackgroundGate: s.decision?.backgroundGate ?? true,
  }
}

const buildSecretPatch = (input: string, clear: boolean) =>
  clear ? { clearApiKey: true } : input.trim().length > 0 ? { apiKey: input.trim() } : {}

const buildDecisionDraft = (d: DraftState): NonNullable<MagicMemorySettingsPatch['decision']> => {
  const timeoutMs = Number.parseInt(d.decisionTimeoutMs, 10)
  const autoSearchThreshold = Number.parseFloat(d.decisionAutoSearchThreshold)
  return {
    mode: d.decisionMode,
    endpoint: d.decisionEndpoint.trim(),
    model: d.decisionModel.trim() || 'gemini-decision-2',
    apiKeyEnv: d.decisionApiKeyEnv.trim(),
    ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    ...(Number.isFinite(autoSearchThreshold) ? { autoSearchThreshold } : {}),
    autoSearchGate: d.decisionAutoSearchGate,
    backgroundGate: d.decisionBackgroundGate,
    ...buildSecretPatch(d.decisionApiKeyInput, d.decisionClearApiKey),
  }
}

const buildLlmDraft = (d: DraftState): NonNullable<MagicMemorySettingsPatch['llm']> => ({
  mode: d.llmMode,
  endpoint: d.llmEndpoint.trim(),
  model: d.llmModel.trim(),
  apiKeyEnv: d.llmApiKeyEnv.trim(),
  acpModel: d.acpModel.trim(),
  ...buildSecretPatch(d.llmApiKeyInput, d.llmClearApiKey),
})

const hasLlmDraftChanged = (d: DraftState, b: DraftState | null): boolean =>
  Boolean(b && (d.llmMode !== b.llmMode || d.llmEndpoint !== b.llmEndpoint || d.llmModel !== b.llmModel ||
    d.llmApiKeyInput !== b.llmApiKeyInput || d.llmClearApiKey !== b.llmClearApiKey ||
    d.llmApiKeyEnv !== b.llmApiKeyEnv || d.acpModel !== b.acpModel))

function ActionResultBanner({ ok, message }: { ok: boolean; message: string }) {
  return <div className={`dmm-test-result ${ok ? 'dmm-badge-ok' : 'dmm-badge-danger'}`}>{ok && <CheckMiniIcon size={13} />}<span>{message}</span></div>
}

function TextField({ id, label, type = 'text', value, placeholder, list, min, max, step, onChange }: {
  id: string; label: string; type?: string; value: string; placeholder?: string; list?: string; min?: number; max?: number; step?: number; onChange: (val: string) => void
}) {
  return (
    <div className="dmm-field">
      <label className="dmm-label" htmlFor={id}>{label}</label>
      <input id={id} type={type} list={list} min={min} max={max} step={step} className="dmm-input" placeholder={placeholder} value={value} onChange={e => onChange(e.target.value)} />
    </div>
  )
}

function SecretAndEnvFields({ idPrefix, apiKeyLabel, envLabel, hasSaved, preview, hasEnv, apiKey, cleared, env, t, onKey, onClear, onEnv }: {
  idPrefix: string; apiKeyLabel: string; envLabel: string; hasSaved: boolean; preview: string; hasEnv: boolean
  apiKey: string; cleared: boolean; env: string; t: TranslateFn
  onKey: (v: string) => void; onClear: () => void; onEnv: (v: string) => void
}) {
  return (
    <div className="dmm-field-row">
      <div className="dmm-field">
        <div className="dmm-row-between">
          <label className="dmm-label" htmlFor={`${idPrefix}-key`}>{apiKeyLabel}</label>
          {hasSaved && !cleared && (
            <button type="button" className="dmm-btn dmm-btn-ghost dmm-btn-danger" style={{ height: 20, fontSize: 11, padding: '0 6px' }} onClick={onClear}>
              {t('settings.clearKey')}
            </button>
          )}
        </div>
        <input
          id={`${idPrefix}-key`} type="password" className="dmm-input" autoComplete="off" value={apiKey}
          placeholder={hasSaved && !cleared ? t('settings.apiKeySavedPlaceholder', { preview }) : t('settings.apiKeyPlaceholder')}
          onChange={e => onKey(e.target.value)}
        />
      </div>
      <div className="dmm-field">
        <div className="dmm-row-between">
          <label className="dmm-label" htmlFor={`${idPrefix}-env`}>{envLabel}</label>
          {hasEnv && <span className="dmm-status-inline"><CheckMiniIcon size={11} /><span>{t('settings.envDetected')}</span></span>}
        </div>
        <input id={`${idPrefix}-env`} type="text" className="dmm-input" placeholder="OPENAI_API_KEY" value={env} onChange={e => onEnv(e.target.value)} />
      </div>
    </div>
  )
}

export function SettingsTab({ api, projectId, t, refreshToken, onMutated, onError, onNotice }: SettingsTabProps): React.ReactElement {
  const [serverState, setServerState] = useState<SettingsGetResponse | null>(null)
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [baseline, setBaseline] = useState<DraftState | null>(null)
  const [fetchedModels, setFetchedModels] = useState<readonly AvailableModelInfo[] | null>(null)

  const applyServerState = (res: SettingsGetResponse) => {
    setServerState(res)
    setFetchedModels(null)
    const next = buildDraft(res.settings, res.availableModels)
    setDraft(next)
    setBaseline(next)
  }

  const { loading } = useAsyncData(
    async signal => {
      const res = await api.getSettings(signal)
      if (!signal.aborted) applyServerState(res)
      return res
    },
    [api, refreshToken],
    onError,
  )

  const patchDraft = (partial: Partial<DraftState>) => setDraft(d => (d ? { ...d, ...partial } : d))
  const isDirty = useMemo(() => Boolean(draft && baseline && JSON.stringify(draft) !== JSON.stringify(baseline)), [draft, baseline])

  const catalog = useMemo<readonly AvailableModelInfo[]>(() => {
    const base = serverState?.availableModels ?? []
    if (!fetchedModels?.length) return base
    const fetchedProviders = new Set(fetchedModels.map(m => m.provider))
    return [...base.filter(m => !fetchedProviders.has(m.provider)), ...fetchedModels]
  }, [serverState?.availableModels, fetchedModels])

  const groupedCatalog = useMemo(() => {
    const groups = new Map<string, AvailableModelInfo[]>()
    for (const m of catalog) {
      const key = m.providerName || m.provider
      groups.set(key, [...(groups.get(key) ?? []), m])
    }
    return Array.from(groups.entries())
  }, [catalog])

  const saveAction = useAsyncAction(async () => {
    if (!draft || !serverState) return
    const threshold = Number.parseFloat(draft.autoSearchScoreThreshold)
    const maxHints = Number.parseInt(draft.autoSearchMaxHints, 10)
    const routeP = draft.routeProvider.trim()
    const routeM = draft.routeModel.trim()
    const patch: MagicMemorySettingsPatch = {
      enabled: draft.enabled,
      autoSearch: {
        enabled: draft.autoSearchEnabled,
        ...(Number.isFinite(threshold) ? { scoreThreshold: threshold } : {}),
        ...(Number.isFinite(maxHints) ? { maxHints } : {}),
      },
      extractor: { enabled: draft.extractorEnabled, provider: routeP, model: routeM },
      dreamer: { enabled: draft.dreamerEnabled, provider: routeP, model: routeM },
      ...(serverState.settings.llm !== undefined || hasLlmDraftChanged(draft, baseline) ? { llm: buildLlmDraft(draft) } : {}),
      embedding: {
        provider: draft.embeddingProvider,
        endpoint: draft.embeddingEndpoint.trim(),
        model: draft.embeddingModel.trim(),
        apiKeyEnv: draft.embeddingApiKeyEnv.trim(),
        ...buildSecretPatch(draft.embeddingApiKeyInput, draft.embeddingClearApiKey),
      },
      decision: buildDecisionDraft(draft),
    }
    applyServerState(await api.updateSettings(patch))
    onNotice(t('settings.savedNotice'))
    onMutated()
  }, { onError })

  const llmTest = useAsyncAction<[], SettingsTestLlmResponse>(async () => {
    if (!draft) throw new Error('Settings not loaded')
    const llm = buildLlmDraft(draft)
    if (draft.llmMode === 'agy-acp') return api.testLlm({ provider: 'agy-acp', model: draft.acpModel.trim(), llm })
    if (draft.llmMode === 'host-or-http' && (draft.routeProvider.trim() || draft.routeModel.trim())) {
      return api.testLlm({ provider: draft.routeProvider.trim(), model: draft.routeModel.trim(), llm })
    }
    return api.testLlm({ llm })
  }, { fallback: message => ({ ok: false, latencyMs: 0, route: null, message }) })

  const fetchModelsAction = useAsyncAction<[], SettingsListHttpModelsResponse>(async () => {
    if (!draft || !serverState) throw new Error('Settings not loaded')
    const res = await api.listHttpModels({ llm: buildLlmDraft(draft) })
    if (res.ok && res.models.length > 0) {
      setFetchedModels(res.models)
      setDraft(d => d ? {
        ...d,
        llmModel: d.llmMode !== 'agy-acp' && !d.llmModel.trim() ? res.models[0]!.id : d.llmModel,
        acpModel: d.llmMode === 'agy-acp' && !d.acpModel.trim() ? res.models[0]!.id : d.acpModel,
        routeCustomMode: (d.routeProvider.length > 0 || d.routeModel.length > 0) &&
          !isRouteInCatalog(d.routeProvider, d.routeModel, res.models) &&
          !isRouteInCatalog(d.routeProvider, d.routeModel, serverState.availableModels),
      } : d)
    }
    return res
  }, { fallback: message => ({ ok: false, latencyMs: 0, endpoint: draft?.llmEndpoint ?? '', models: [], message }) })

  const embTest = useAsyncAction<[], SettingsTestEmbeddingResponse>(async () => {
    if (!draft) throw new Error('Settings not loaded')
    return api.testEmbedding({
      provider: draft.embeddingProvider, endpoint: draft.embeddingEndpoint.trim(), model: draft.embeddingModel.trim(),
      apiKey: draft.embeddingApiKeyInput.trim() || undefined, clearApiKey: draft.embeddingClearApiKey, apiKeyEnv: draft.embeddingApiKeyEnv.trim(),
    })
  }, { fallback: message => ({ ok: false, latencyMs: 0, message }) })

  const decTest = useAsyncAction<[], SettingsTestDecisionResponse>(async () => {
    if (!draft) throw new Error('Settings not loaded')
    return api.testDecision({
      decision: buildDecisionDraft(draft),
      embedding: {
        provider: draft.embeddingProvider,
        endpoint: draft.embeddingEndpoint.trim(),
        model: draft.embeddingModel.trim(),
        apiKeyEnv: draft.embeddingApiKeyEnv.trim(),
        ...buildSecretPatch(draft.embeddingApiKeyInput, draft.embeddingClearApiKey),
      },
    })
  }, { fallback: message => ({ ok: false, latencyMs: 0, message }) })

  const reindexAction = useAsyncAction(async () => {
    const res = await api.reindexEmbeddings({ projectId })
    onMutated()
    return res
  }, { onError })

  if (!draft || !serverState) {
    return <div className="dmm-empty"><p className="dmm-empty-desc">{loading ? t('header.loading') : t('settings.subtitle')}</p></div>
  }

  const activeRouteLabel = serverState.resolvedExtractorRoute
    ? `${serverState.resolvedExtractorRoute.provider} / ${serverState.resolvedExtractorRoute.model}`
    : t('settings.routeUnresolved')
  const routeSelectValue = draft.routeCustomMode ? CUSTOM_VALUE : draft.routeProvider && draft.routeModel ? encodeModelKey(draft.routeProvider, draft.routeModel) : AUTO_VALUE
  const httpModelOptions = catalog.filter(m => m.provider === 'http')
  const acpModelOptions = catalog.filter(m => m.provider === 'agy-acp')
  const decisionInheritsEmbedding =
    draft.decisionEndpoint.trim().length === 0
    && draft.embeddingProvider === 'gemini'
    && draft.embeddingEndpoint.trim().length > 0
  const showDecisionSecrets =
    !decisionInheritsEmbedding
    || Boolean(serverState.settings.decision?.hasApiKey)
    || draft.decisionApiKeyInput.length > 0

  return (
    <div className="dmm-stack" data-testid="magic-memory-settings">
      {/* Background LLM */}
      <section className="dmm-card dmm-settings-card" data-testid="magic-memory-http-llm-settings">
        <div className="dmm-settings-head">
          <div>
            <div className="dmm-row">
              <h3 className="dmm-section-title">{t('settings.llmSection')}</h3>
              <span className="dmm-badge dmm-badge-mono">{t('settings.activeRoute', { route: activeRouteLabel })}</span>
            </div>
            <p className="dmm-section-desc">{t('settings.llmDesc')}</p>
          </div>
          <Segmented
            ariaLabel={t('settings.llmSection')}
            value={draft.llmMode}
            options={[
              { value: 'host-or-http', label: t('settings.llmModeHostOrHttp') },
              { value: 'agy-acp', label: t('settings.llmModeAgyAcp') },
              { value: 'http-only', label: t('settings.llmModeHttpOnly') },
            ]}
            onChange={mode => { fetchModelsAction.setResult(null); llmTest.setResult(null); patchDraft({ llmMode: mode }) }}
          />
        </div>

        <div className="dmm-settings-body">
          {draft.llmMode === 'host-or-http' && (
            <div className="dmm-field">
              <label className="dmm-label" htmlFor="dmm-host-model">{t('settings.hostModelLabel')}</label>
              <select
                id="dmm-host-model"
                name="hostModel"
                className="dmm-select"
                value={routeSelectValue}
                onChange={e => {
                  const v = e.target.value
                  if (v === AUTO_VALUE) patchDraft({ routeProvider: '', routeModel: '', routeCustomMode: false })
                  else if (v === CUSTOM_VALUE) patchDraft({ routeCustomMode: true })
                  else { const p = decodeModelKey(v); patchDraft({ routeProvider: p.provider, routeModel: p.model, routeCustomMode: false }) }
                }}
              >
                <option value={AUTO_VALUE}>{t('settings.routeAuto')}</option>
                {groupedCatalog.map(([group, models]) => (
                  <optgroup key={group} label={group}>
                    {models.map(m => (
                      <option key={encodeModelKey(m.provider, m.id)} value={encodeModelKey(m.provider, m.id)}>
                        {m.name === m.id ? m.id : `${m.name} (${m.id})`}
                      </option>
                    ))}
                  </optgroup>
                ))}
                <option value={CUSTOM_VALUE}>{t('settings.routeCustom')}</option>
              </select>
              {draft.routeCustomMode && (
                <div className="dmm-field-row" style={{ marginTop: 4 }}>
                  <input type="text" className="dmm-input" placeholder={t('settings.providerPlaceholder')} value={draft.routeProvider} onChange={e => patchDraft({ routeProvider: e.target.value })} />
                  <input type="text" className="dmm-input" placeholder={t('settings.modelPlaceholder')} value={draft.routeModel} onChange={e => patchDraft({ routeModel: e.target.value })} />
                </div>
              )}
            </div>
          )}

          {draft.llmMode === 'agy-acp' ? (
            <>
              <TextField id="dmm-acp-model" label={t('settings.acpModelLabel')} list="dmm-acp-models-list" placeholder={t('settings.acpModelPlaceholder')} value={draft.acpModel} onChange={acpModel => patchDraft({ acpModel })} />
              {acpModelOptions.length > 0 && <datalist id="dmm-acp-models-list">{acpModelOptions.map(m => <option key={m.id} value={m.id} />)}</datalist>}
              <p className="dmm-section-desc" style={{ margin: 0 }}>{t('settings.acpHint')}</p>
              <div className="dmm-row">
                <button type="button" className="dmm-btn dmm-btn-sm" disabled={fetchModelsAction.busy} onClick={() => void fetchModelsAction.run()}>
                  {fetchModelsAction.busy ? t('settings.httpLlmFetchingModels') : t('settings.acpFetchModels')}
                </button>
                <button type="button" className="dmm-btn dmm-btn-sm" disabled={llmTest.busy} onClick={() => void llmTest.run()}>
                  {llmTest.busy ? t('settings.testing') : t('settings.acpTest')}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="dmm-row">
                <span className="dmm-label">{t('settings.presets')}:</span>
                {HTTP_LLM_PRESETS.map(p => (
                  <button key={p.label} type="button" className="dmm-preset-btn" onClick={() => patchDraft({ llmEndpoint: p.endpoint, llmModel: p.model, llmApiKeyEnv: p.env })}>{p.label}</button>
                ))}
              </div>
              <div className="dmm-field-row">
                <TextField id="dmm-http-llm-endpoint" label={t('settings.httpLlmEndpointLabel')} type="url" placeholder={t('settings.httpLlmEndpointPlaceholder')} value={draft.llmEndpoint} onChange={llmEndpoint => patchDraft({ llmEndpoint })} />
                <TextField id="dmm-http-llm-model" label={t('settings.httpLlmModelLabel')} list="dmm-http-llm-models-list" placeholder={t('settings.httpLlmModelPlaceholder')} value={draft.llmModel} onChange={llmModel => patchDraft({ llmModel })} />
                {httpModelOptions.length > 0 && <datalist id="dmm-http-llm-models-list">{httpModelOptions.map(m => <option key={m.id} value={m.id} />)}</datalist>}
              </div>
              <SecretAndEnvFields
                idPrefix="dmm-http-llm" apiKeyLabel={t('settings.httpLlmApiKeyLabel')} envLabel={t('settings.httpLlmApiKeyEnvLabel')}
                hasSaved={Boolean(serverState.settings.llm?.hasApiKey)} preview={serverState.settings.llm?.apiKeyPreview ?? ''}
                hasEnv={Boolean(serverState.hasEnvLlmKey)} apiKey={draft.llmApiKeyInput} cleared={draft.llmClearApiKey} env={draft.llmApiKeyEnv} t={t}
                onKey={v => patchDraft({ llmApiKeyInput: v, llmClearApiKey: false })} onClear={() => patchDraft({ llmClearApiKey: true, llmApiKeyInput: '' })} onEnv={llmApiKeyEnv => patchDraft({ llmApiKeyEnv })}
              />
              <div className="dmm-row">
                <button type="button" className="dmm-btn dmm-btn-sm" disabled={fetchModelsAction.busy || !draft.llmEndpoint.trim()} onClick={() => void fetchModelsAction.run()}>
                  {fetchModelsAction.busy ? t('settings.httpLlmFetchingModels') : t('settings.httpLlmFetchModels')}
                </button>
                <button type="button" className="dmm-btn dmm-btn-sm" disabled={llmTest.busy} onClick={() => void llmTest.run()}>
                  {llmTest.busy ? t('settings.testing') : t('settings.httpLlmTest')}
                </button>
              </div>
            </>
          )}

          {fetchModelsAction.result && <ActionResultBanner ok={fetchModelsAction.result.ok} message={fetchModelsAction.result.message} />}
          {llmTest.result && <ActionResultBanner ok={llmTest.result.ok} message={llmTest.result.message} />}
        </div>
      </section>

      {/* Automation & Auto-Search */}
      <section className="dmm-card dmm-settings-card">
        <div className="dmm-settings-head"><h3 className="dmm-section-title">{t('settings.automationSection')}</h3></div>
        <div className="dmm-settings-body">
          <div>
            {([
              ['enabled', 'settings.enabledLabel', 'settings.enabledHint'],
              ['extractorEnabled', 'settings.extractorEnabledLabel', 'settings.extractorEnabledHint'],
              ['dreamerEnabled', 'settings.dreamerEnabledLabel', 'settings.dreamerEnabledHint'],
              ['autoSearchEnabled', 'settings.autoSearchLabel', undefined],
            ] as const).map(([field, titleKey, hintKey]) => (
              <div key={field} className="dmm-settings-row">
                <div className="dmm-settings-row-info">
                  <span className="dmm-settings-row-title">{t(titleKey)}</span>
                  {hintKey && <span className="dmm-settings-row-hint">{t(hintKey)}</span>}
                </div>
                <button type="button" role="switch" aria-checked={draft[field]} aria-label={t(titleKey)} className="dmm-switch" onClick={() => patchDraft({ [field]: !draft[field] } as Partial<DraftState>)} />
              </div>
            ))}
          </div>
          {draft.autoSearchEnabled && (
            <div className="dmm-field-row">
              <TextField id="dmm-autosearch-threshold" label={t('settings.autoSearchThresholdLabel')} type="number" min={0.05} max={1} step={0.05} value={draft.autoSearchScoreThreshold} onChange={autoSearchScoreThreshold => patchDraft({ autoSearchScoreThreshold })} />
              <TextField id="dmm-autosearch-max-hints" label={t('settings.autoSearchMaxHintsLabel')} type="number" min={1} max={10} step={1} value={draft.autoSearchMaxHints} onChange={autoSearchMaxHints => patchDraft({ autoSearchMaxHints })} />
            </div>
          )}
        </div>
      </section>

      {/* Embedding Model */}
      <section className="dmm-card dmm-settings-card">
        <div className="dmm-settings-head">
          <div>
            <h3 className="dmm-section-title">{t('settings.embeddingSection')}</h3>
            <p className="dmm-section-desc">{t('settings.embeddingDesc')}</p>
          </div>
          <Segmented
            ariaLabel={t('settings.embeddingSection')}
            value={draft.embeddingProvider}
            options={[
              { value: 'off', label: t('settings.embModeOff') },
              { value: 'openai-compatible', label: t('settings.embModeOpenai') },
              { value: 'gemini', label: t('settings.embModeGemini') },
            ]}
            onChange={embeddingProvider => patchDraft({ embeddingProvider })}
          />
        </div>

        {draft.embeddingProvider !== 'off' && (
          <div className="dmm-settings-body">
            <div className="dmm-row">
              <span className="dmm-label">{t('settings.presets')}:</span>
              {EMBEDDING_PRESETS.map(p => (
                <button key={p.label} type="button" className="dmm-preset-btn" onClick={() => patchDraft({ embeddingProvider: p.provider, embeddingEndpoint: p.endpoint, embeddingModel: p.model, embeddingApiKeyEnv: p.env })}>{p.label}</button>
              ))}
            </div>
            <div className="dmm-field-row">
              <TextField id="dmm-emb-endpoint" label={t('settings.embEndpointLabel')} type="url" placeholder={draft.embeddingProvider === 'gemini' ? t('settings.embEndpointPlaceholderGemini') : t('settings.embEndpointPlaceholder')} value={draft.embeddingEndpoint} onChange={embeddingEndpoint => patchDraft({ embeddingEndpoint })} />
              <TextField id="dmm-emb-model" label={t('settings.embModelLabel')} placeholder={draft.embeddingProvider === 'gemini' ? t('settings.embModelPlaceholderGemini') : t('settings.embModelPlaceholder')} value={draft.embeddingModel} onChange={embeddingModel => patchDraft({ embeddingModel })} />
            </div>
            <SecretAndEnvFields
              idPrefix="dmm-emb" apiKeyLabel={t('settings.embApiKeyLabel')} envLabel={t('settings.embApiKeyEnvLabel')}
              hasSaved={serverState.settings.embedding.hasApiKey} preview={serverState.settings.embedding.apiKeyPreview}
              hasEnv={serverState.hasEnvEmbeddingKey} apiKey={draft.embeddingApiKeyInput} cleared={draft.embeddingClearApiKey} env={draft.embeddingApiKeyEnv} t={t}
              onKey={v => patchDraft({ embeddingApiKeyInput: v, embeddingClearApiKey: false })} onClear={() => patchDraft({ embeddingClearApiKey: true, embeddingApiKeyInput: '' })} onEnv={embeddingApiKeyEnv => patchDraft({ embeddingApiKeyEnv })}
            />
            <div className="dmm-row">
              <button type="button" className="dmm-btn dmm-btn-sm" disabled={embTest.busy} onClick={() => void embTest.run()}>
                {embTest.busy ? t('settings.testing') : t('settings.embTest')}
              </button>
              <button type="button" className="dmm-btn dmm-btn-sm" disabled={reindexAction.busy || isDirty} onClick={() => void reindexAction.run()}>
                {reindexAction.busy ? t('settings.embReindexing') : t('settings.embReindex')}
              </button>
            </div>
            {embTest.result && <ActionResultBanner ok={embTest.result.ok} message={embTest.result.message} />}
            {reindexAction.result && <ActionResultBanner ok={reindexAction.result.failed === 0} message={reindexAction.result.message} />}
          </div>
        )}
      </section>

      {/* Decision Model */}
      <section className="dmm-card dmm-settings-card" data-testid="magic-memory-decision-settings">
        <div className="dmm-settings-head">
          <div>
            <h3 className="dmm-section-title">{t('settings.decisionSection')}</h3>
            <p className="dmm-section-desc">{t('settings.decisionDesc')}</p>
          </div>
          <Segmented
            ariaLabel={t('settings.decisionSection')}
            value={draft.decisionMode}
            options={[
              { value: 'off', label: t('settings.decisionModeOff') },
              { value: 'shadow', label: t('settings.decisionModeShadow') },
              { value: 'active', label: t('settings.decisionModeActive') },
            ]}
            onChange={decisionMode => { decTest.setResult(null); patchDraft({ decisionMode }) }}
          />
        </div>

        {draft.decisionMode !== 'off' && (
          <div className="dmm-settings-body">
            {draft.decisionMode === 'shadow' && (
              <p className="dmm-section-desc" style={{ margin: 0 }}>{t('settings.decisionShadowHint')}</p>
            )}
            {decisionInheritsEmbedding && (
              <div className="dmm-row">
                <span className="dmm-status-inline">
                  <CheckMiniIcon size={11} />
                  <span>{t('settings.decisionInheritingHint', { endpoint: draft.embeddingEndpoint.trim() })}</span>
                </span>
              </div>
            )}
            <div className="dmm-row">
              <span className="dmm-label">{t('settings.presets')}:</span>
              {draft.embeddingProvider === 'gemini' && draft.embeddingEndpoint.trim().length > 0 && (
                <button
                  type="button"
                  className="dmm-preset-btn"
                  onClick={() => patchDraft({ decisionEndpoint: '', decisionModel: 'gemini-decision-2', decisionApiKeyInput: '', decisionClearApiKey: false })}
                >
                  {t('settings.decisionPresetInherit')}
                </button>
              )}
              <button
                type="button"
                className="dmm-preset-btn"
                onClick={() => patchDraft({ decisionEndpoint: 'https://generativelanguage.googleapis.com', decisionModel: 'gemini-decision-2', decisionApiKeyEnv: 'GEMINI_API_KEY' })}
              >
                {t('settings.decisionPresetGemini')}
              </button>
            </div>
            <div>
              {([
                ['decisionAutoSearchGate', 'settings.decisionAutoSearchGateLabel', 'settings.decisionAutoSearchGateHint'],
                ['decisionBackgroundGate', 'settings.decisionBackgroundGateLabel', 'settings.decisionBackgroundGateHint'],
              ] as const).map(([field, titleKey, hintKey]) => (
                <div key={field} className="dmm-settings-row">
                  <div className="dmm-settings-row-info">
                    <span className="dmm-settings-row-title">{t(titleKey)}</span>
                    <span className="dmm-settings-row-hint">{t(hintKey)}</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draft[field]}
                    aria-label={t(titleKey)}
                    className="dmm-switch"
                    onClick={() => patchDraft({ [field]: !draft[field] } as Partial<DraftState>)}
                  />
                </div>
              ))}
            </div>
            <div className="dmm-field-row">
              <TextField
                id="dmm-decision-threshold"
                label={t('settings.decisionThresholdLabel')}
                type="number"
                min={0.05}
                max={0.99}
                step={0.05}
                value={draft.decisionAutoSearchThreshold}
                onChange={decisionAutoSearchThreshold => patchDraft({ decisionAutoSearchThreshold })}
              />
              <TextField
                id="dmm-decision-timeout"
                label={t('settings.decisionTimeoutLabel')}
                type="number"
                min={300}
                max={15000}
                step={100}
                value={draft.decisionTimeoutMs}
                onChange={decisionTimeoutMs => patchDraft({ decisionTimeoutMs })}
              />
            </div>
            <div className="dmm-field-row">
              <TextField
                id="dmm-decision-endpoint"
                label={t('settings.decisionEndpointLabel')}
                type="url"
                placeholder={
                  decisionInheritsEmbedding
                    ? t('settings.decisionEndpointPlaceholderInherit', { endpoint: draft.embeddingEndpoint.trim() })
                    : t('settings.decisionEndpointPlaceholder')
                }
                value={draft.decisionEndpoint}
                onChange={decisionEndpoint => patchDraft({ decisionEndpoint })}
              />
              <TextField
                id="dmm-decision-model"
                label={t('settings.decisionModelLabel')}
                placeholder={t('settings.decisionModelPlaceholder')}
                value={draft.decisionModel}
                onChange={decisionModel => patchDraft({ decisionModel })}
              />
            </div>
            {showDecisionSecrets && (
              <SecretAndEnvFields
                idPrefix="dmm-decision"
                apiKeyLabel={t('settings.decisionApiKeyLabel')}
                envLabel={t('settings.decisionApiKeyEnvLabel')}
                hasSaved={Boolean(serverState.settings.decision?.hasApiKey)}
                preview={serverState.settings.decision?.apiKeyPreview ?? ''}
                hasEnv={Boolean(serverState.hasEnvDecisionKey)}
                apiKey={draft.decisionApiKeyInput}
                cleared={draft.decisionClearApiKey}
                env={draft.decisionApiKeyEnv}
                t={t}
                onKey={v => patchDraft({ decisionApiKeyInput: v, decisionClearApiKey: false })}
                onClear={() => patchDraft({ decisionClearApiKey: true, decisionApiKeyInput: '' })}
                onEnv={decisionApiKeyEnv => patchDraft({ decisionApiKeyEnv })}
              />
            )}
            <div className="dmm-row">
              <button type="button" className="dmm-btn dmm-btn-sm" disabled={decTest.busy} onClick={() => void decTest.run()}>
                {decTest.busy ? t('settings.testing') : t('settings.decisionTest')}
              </button>
            </div>
            {decTest.result && <ActionResultBanner ok={decTest.result.ok} message={decTest.result.message} />}
          </div>
        )}
      </section>

      <div className="dmm-save-bar" data-dirty={isDirty}>
        <span className="dmm-meta">{isDirty ? t('settings.unsaved') : serverState.dbPath}</span>
        <div className="dmm-row">
          <button type="button" className="dmm-btn" disabled={!isDirty || saveAction.busy} onClick={() => baseline && setDraft({ ...baseline })}>{t('settings.reset')}</button>
          <button type="button" className="dmm-btn dmm-btn-primary" disabled={!isDirty || saveAction.busy} onClick={() => void saveAction.run()}>
            {saveAction.busy ? t('settings.saving') : t('settings.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
