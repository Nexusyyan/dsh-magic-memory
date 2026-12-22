import React, { useMemo, useRef, useState } from 'react'
import type {
  AvailableModelInfo,
  SettingsGetResponse,
  SettingsListHttpModelsResponse,
  SettingsTestDecisionResponse,
  SettingsTestEmbeddingResponse,
  SettingsTestLlmResponse,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import {
  AUTO_ROUTE_VALUE,
  CUSTOM_ROUTE_VALUE,
  EMBEDDING_PRESETS,
  HTTP_LLM_PRESETS,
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
  isRouteInCatalog,
  isSettingsDraftDirty,
  resolveCatalogProvider,
  validateSettingsDraft,
  type SettingsDraftState,
} from './settings-form.js'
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

function ActionResultBanner({ ok, message }: { ok: boolean; message: string }) {
  return <div className={`dmm-test-result ${ok ? 'dmm-badge-ok' : 'dmm-badge-danger'}`}>{ok && <CheckMiniIcon size={13} />}<span>{message}</span></div>
}

function TextField({ id, label, type = 'text', value, placeholder, list, min, max, step, disabled = false, onChange }: {
  id: string; label: string; type?: string; value: string; placeholder?: string; list?: string
  min?: number; max?: number; step?: number; disabled?: boolean; onChange: (val: string) => void
}) {
  return (
    <div className="dmm-field">
      <label className="dmm-label" htmlFor={id}>{label}</label>
      <input
        id={id}
        type={type}
        list={list}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        className="dmm-input"
        placeholder={placeholder}
        value={value}
        onChange={e => onChange(e.target.value)}
      />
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

function SwitchRow({
  title,
  hint,
  checked,
  disabled = false,
  nested = false,
  onToggle,
}: {
  title: string
  hint?: string
  checked: boolean
  disabled?: boolean
  nested?: boolean
  onToggle: () => void
}) {
  return (
    <div
      className={`dmm-settings-row${nested ? ' dmm-settings-row-nested' : ''}`}
      data-disabled={disabled || undefined}
    >
      <div className="dmm-settings-row-info">
        <span className="dmm-settings-row-title">{title}</span>
        {hint && <span className="dmm-settings-row-hint">{hint}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        disabled={disabled}
        className="dmm-switch"
        onClick={onToggle}
      />
    </div>
  )
}

export function SettingsTab({ api, projectId, t, refreshToken, onMutated, onError, onNotice }: SettingsTabProps): React.ReactElement {
  const [serverState, setServerState] = useState<SettingsGetResponse | null>(null)
  const [pendingServerState, setPendingServerState] = useState<SettingsGetResponse | null>(null)
  const [draft, setDraft] = useState<SettingsDraftState | null>(null)
  const [baseline, setBaseline] = useState<SettingsDraftState | null>(null)
  const [fetchedModels, setFetchedModels] = useState<readonly AvailableModelInfo[] | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  const isDirty = useMemo(() => isSettingsDraftDirty(draft, baseline), [draft, baseline])
  const dirtyStateRef = useRef({ hasDraft: false, isDirty: false })
  dirtyStateRef.current = { hasDraft: draft !== null, isDirty }

  const applyServerState = (res: SettingsGetResponse) => {
    setServerState(res)
    setPendingServerState(null)
    setFetchedModels(null)
    setValidationError(null)
    const next = buildSettingsDraft(res.settings, res.availableModels)
    dirtyStateRef.current = { hasDraft: true, isDirty: false }
    setDraft(next)
    setBaseline(next)
  }

  const { loading } = useAsyncData(
    async signal => {
      const res = await api.getSettings(signal)
      if (!signal.aborted) {
        if (!dirtyStateRef.current.hasDraft || !dirtyStateRef.current.isDirty) {
          applyServerState(res)
        } else {
          setPendingServerState(res)
        }
      }
      return res
    },
    [api, refreshToken],
    onError,
  )

  const patchDraft = (partial: Partial<SettingsDraftState>) => {
    setValidationError(null)
    setDraft(d => (d ? { ...d, ...partial } : d))
  }

  const catalog = useMemo<readonly AvailableModelInfo[]>(() => {
    const base = serverState?.availableModels ?? []
    if (!fetchedModels?.length) return base
    const fetchedProviders = new Set(fetchedModels.map(m => m.provider))
    return [...base.filter(m => !fetchedProviders.has(m.provider)), ...fetchedModels]
  }, [serverState?.availableModels, fetchedModels])

  const groupedCatalog = useMemo(() => groupModelsByProvider(catalog), [catalog])
  const auditModelOptions = useMemo(
    () => (draft ? getAuditCatalogForMode(draft.llmMode, catalog) : catalog),
    [draft, catalog],
  )
  const groupedAuditCatalog = useMemo(() => groupModelsByProvider(auditModelOptions), [auditModelOptions])

  const saveAction = useAsyncAction(async () => {
    if (!draft || !serverState) return
    const validation = validateSettingsDraft(draft, baseline)
    if (!validation.ok) {
      const { fieldKey, min, max, integer } = validation.error
      setValidationError(
        t(integer ? 'settings.validationIntegerRange' : 'settings.validationNumberRange', {
          field: t(fieldKey),
          min,
          max,
        }),
      )
      return
    }
    setValidationError(null)
    const patch = buildSettingsPatch(draft, baseline, serverState, validation.values, auditModelOptions, catalog)
    applyServerState(await api.updateSettings(patch))
    onNotice(t('settings.savedNotice'))
    onMutated()
  }, { onError })

  const llmTest = useAsyncAction<[], SettingsTestLlmResponse>(async () => {
    if (!draft) throw new Error(t('settings.notLoaded'))
    const llm = buildLlmDraft(draft)
    if (draft.llmMode === 'agy-acp') return api.testLlm({ provider: 'agy-acp', model: draft.acpModel.trim(), llm })
    if (draft.llmMode === 'host-or-http' && (draft.routeProvider.trim() || draft.routeModel.trim())) {
      return api.testLlm({ provider: draft.routeProvider.trim(), model: draft.routeModel.trim(), llm })
    }
    return api.testLlm({ llm })
  }, { fallback: message => ({ ok: false, latencyMs: 0, route: null, message }) })

  const fetchModelsAction = useAsyncAction<[], SettingsListHttpModelsResponse>(async () => {
    if (!draft || !serverState) throw new Error(t('settings.notLoaded'))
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
        auditCustomMode: (d.auditProvider.length > 0 || d.auditModel.length > 0) &&
          !isRouteInCatalog(d.auditProvider, d.auditModel, getAuditCatalogForMode(d.llmMode, res.models)) &&
          !isRouteInCatalog(d.auditProvider, d.auditModel, getAuditCatalogForMode(d.llmMode, serverState.availableModels)),
      } : d)
    }
    return res
  }, { fallback: message => ({ ok: false, latencyMs: 0, endpoint: draft?.llmEndpoint ?? '', models: [], message }) })

  const embTest = useAsyncAction<[], SettingsTestEmbeddingResponse>(async () => {
    if (!draft) throw new Error(t('settings.notLoaded'))
    return api.testEmbedding(buildEmbeddingDraft(draft))
  }, { fallback: message => ({ ok: false, latencyMs: 0, message }) })

  const decTest = useAsyncAction<[], SettingsTestDecisionResponse>(async () => {
    if (!draft) throw new Error(t('settings.notLoaded'))
    return api.testDecision({
      decision: buildDecisionDraft(draft),
      embedding: buildEmbeddingDraft(draft),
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
  const auditRouteLabel = serverState.resolvedAuditRoute
    ? `${serverState.resolvedAuditRoute.provider} / ${serverState.resolvedAuditRoute.model}`
    : activeRouteLabel
  const routeSelectValue = draft.routeCustomMode
    ? CUSTOM_ROUTE_VALUE
    : draft.routeProvider && draft.routeModel
      ? encodeModelKey(draft.routeProvider, draft.routeModel)
      : AUTO_ROUTE_VALUE
  const httpModelOptions = catalog.filter(m => m.provider === 'http')
  const acpModelOptions = catalog.filter(m => m.provider === 'agy-acp')
  const auditSelectValue = draft.auditCustomMode
    ? CUSTOM_ROUTE_VALUE
    : draft.auditProvider && draft.auditModel && isRouteInCatalog(draft.auditProvider, draft.auditModel, auditModelOptions)
      ? encodeModelKey(draft.auditProvider, draft.auditModel)
      : !draft.auditModel && !draft.auditProvider
        ? AUTO_ROUTE_VALUE
        : CUSTOM_ROUTE_VALUE
  const decisionInheritsEmbedding = computeDecisionInheritsEmbedding(draft, baseline, serverState)
  const inheritedEmbeddingLabel = draft.embeddingEndpoint.trim() || serverState.settings.embedding.endpoint || t('settings.embModeGemini')
  const showDecisionSecrets =
    !decisionInheritsEmbedding
    || Boolean(serverState.settings.decision?.hasApiKey)
    || draft.decisionApiKeyInput.length > 0

  const masterDisabled = !draft.enabled
  const auditSwitchDisabled = masterDisabled || !draft.dreamerEnabled
  const budgetsDisabled = masterDisabled || !draft.injectOnStart
  const autoSearchTuningDisabled = masterDisabled || !draft.autoSearchEnabled

  return (
    <div className="dmm-stack" data-testid="magic-memory-settings">
      {pendingServerState && isDirty && (
        <div className="dmm-confirm-bar" role="status" data-testid="settings-server-changed-banner">
          <span>{t('settings.serverChangedNotice')}</span>
          <div className="dmm-row">
            <button
              type="button"
              className="dmm-btn dmm-btn-sm"
              onClick={() => applyServerState(pendingServerState)}
            >
              {t('settings.reloadServer')}
            </button>
          </div>
        </div>
      )}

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
            onChange={mode => {
              fetchModelsAction.setResult(null)
              llmTest.setResult(null)
              const nextAuditCatalog = getAuditCatalogForMode(mode, catalog)
              patchDraft({
                llmMode: mode,
                auditCustomMode:
                  (draft.auditProvider.length > 0 || draft.auditModel.length > 0)
                  && !isRouteInCatalog(draft.auditProvider, draft.auditModel, nextAuditCatalog),
              })
            }}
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
                  if (v === AUTO_ROUTE_VALUE) patchDraft({ routeProvider: '', routeModel: '', routeCustomMode: false })
                  else if (v === CUSTOM_ROUTE_VALUE) patchDraft({ routeCustomMode: true })
                  else { const p = decodeModelKey(v); patchDraft({ routeProvider: p.provider, routeModel: p.model, routeCustomMode: false }) }
                }}
              >
                <option value={AUTO_ROUTE_VALUE}>{t('settings.routeAuto')}</option>
                {groupedCatalog.map(([group, models]) => (
                  <optgroup key={group} label={group}>
                    {models.map(m => (
                      <option key={encodeModelKey(m.provider, m.id)} value={encodeModelKey(m.provider, m.id)}>
                        {m.name === m.id ? m.id : `${m.name} (${m.id})`}
                      </option>
                    ))}
                  </optgroup>
                ))}
                <option value={CUSTOM_ROUTE_VALUE}>{t('settings.routeCustom')}</option>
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
                  <button
                    key={p.id}
                    type="button"
                    className="dmm-preset-btn"
                    onClick={() => patchDraft({ llmEndpoint: p.endpoint, llmModel: p.model, llmApiKeyEnv: p.env })}
                  >
                    {p.labelKey ? t(p.labelKey) : p.label}
                  </button>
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

          <div className="dmm-settings-subblock" data-testid="magic-memory-audit-model-settings">
            <div className="dmm-row-between">
              <span className="dmm-label">{t('settings.auditTitle')}</span>
              <span className="dmm-badge dmm-badge-mono">{t('settings.auditActiveRoute', { route: auditRouteLabel })}</span>
            </div>
            <div className="dmm-field-row">
              {auditModelOptions.length > 0 ? (
                <div className="dmm-field">
                  <label className="dmm-label" htmlFor="dmm-audit-model">{t('settings.auditModelLabel')}</label>
                  <select
                    id="dmm-audit-model"
                    name="auditModel"
                    className="dmm-select"
                    value={auditSelectValue}
                    onChange={e => {
                      const v = e.target.value
                      if (v === AUTO_ROUTE_VALUE) patchDraft({ auditProvider: '', auditModel: '', auditCustomMode: false })
                      else if (v === CUSTOM_ROUTE_VALUE) patchDraft({ auditCustomMode: true })
                      else {
                        const parsed = decodeModelKey(v)
                        patchDraft({ auditProvider: parsed.provider, auditModel: parsed.model, auditCustomMode: false })
                      }
                    }}
                  >
                    <option value={AUTO_ROUTE_VALUE}>{t('settings.auditRouteAuto')}</option>
                    {groupedAuditCatalog.map(([group, models]) => (
                      <optgroup key={group} label={group}>
                        {models.map(m => (
                          <option key={encodeModelKey(m.provider, m.id)} value={encodeModelKey(m.provider, m.id)}>
                            {m.name === m.id ? m.id : `${m.name} (${m.id})`}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    <option value={CUSTOM_ROUTE_VALUE}>{t('settings.routeCustom')}</option>
                  </select>
                  {draft.auditCustomMode && (
                    <div className="dmm-field-row" style={{ marginTop: 4 }}>
                      <input
                        type="text"
                        className="dmm-input"
                        placeholder={t('settings.providerPlaceholder')}
                        value={draft.auditProvider}
                        onChange={e => patchDraft({ auditProvider: e.target.value })}
                      />
                      <input
                        type="text"
                        className="dmm-input"
                        placeholder={t('settings.auditModelPlaceholder')}
                        value={draft.auditModel}
                        onChange={e => patchDraft({ auditModel: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <TextField
                  id="dmm-audit-model"
                  label={t('settings.auditModelLabel')}
                  placeholder={t('settings.auditModelPlaceholder')}
                  value={draft.auditModel}
                  onChange={rawVal => {
                    const trimmed = rawVal.trim()
                    if (trimmed.includes('::')) {
                      const parsed = decodeModelKey(trimmed)
                      patchDraft({ auditProvider: parsed.provider, auditModel: parsed.model, auditCustomMode: false })
                    } else {
                      const matchedProvider = resolveCatalogProvider(trimmed, '', catalog)
                      patchDraft({
                        auditModel: rawVal,
                        auditProvider: trimmed
                          ? (matchedProvider || (draft.llmMode === 'agy-acp' ? 'agy-acp' : draft.llmMode === 'http-only' ? 'http' : draft.auditProvider))
                          : '',
                      })
                    }
                  }}
                />
              )}
              <div className="dmm-field">
                <span className="dmm-label">{t('settings.auditEffortLabel')}</span>
                <Segmented
                  ariaLabel={t('settings.auditEffortLabel')}
                  value={draft.auditEffort}
                  options={[
                    { value: 'low', label: t('settings.effort.low') },
                    { value: 'medium', label: t('settings.effort.medium') },
                    { value: 'high', label: t('settings.effort.high') },
                    { value: 'xhigh', label: t('settings.effort.xhigh') },
                  ]}
                  onChange={auditEffort => patchDraft({ auditEffort })}
                />
              </div>
            </div>
            <p className="dmm-section-desc" style={{ margin: 0 }}>{t('settings.auditHint')}</p>
          </div>
        </div>
      </section>

      {/* Context Injection, Automation & Auto-Search */}
      <section className="dmm-card dmm-settings-card" data-testid="magic-memory-automation-settings">
        <div className="dmm-settings-head"><h3 className="dmm-section-title">{t('settings.automationSection')}</h3></div>
        <div className="dmm-settings-body">
          <div>
            <SwitchRow
              title={t('settings.enabledLabel')}
              hint={t('settings.enabledHint')}
              checked={draft.enabled}
              onToggle={() => patchDraft({ enabled: !draft.enabled })}
            />
            <SwitchRow
              title={t('settings.injectOnStartLabel')}
              hint={t('settings.injectOnStartHint')}
              checked={draft.injectOnStart}
              disabled={masterDisabled}
              nested
              onToggle={() => patchDraft({ injectOnStart: !draft.injectOnStart })}
            />
            <SwitchRow
              title={t('settings.reanchorAfterCompactionLabel')}
              hint={t('settings.reanchorAfterCompactionHint')}
              checked={draft.reanchorAfterCompaction}
              disabled={masterDisabled}
              nested
              onToggle={() => patchDraft({ reanchorAfterCompaction: !draft.reanchorAfterCompaction })}
            />
            <div className="dmm-settings-row dmm-settings-row-nested" data-disabled={masterDisabled || undefined}>
              <div className="dmm-settings-row-info">
                <span className="dmm-settings-row-title">{t('settings.subagentPolicyLabel')}</span>
                <span className="dmm-settings-row-hint">{t('settings.subagentPolicyHint')}</span>
              </div>
              <Segmented
                ariaLabel={t('settings.subagentPolicyLabel')}
                testId="subagent-policy-segmented"
                value={draft.subagentPolicy}
                disabled={masterDisabled}
                options={[
                  { value: 'search-only', label: t('settings.subagentPolicy.search-only') },
                  { value: 'full', label: t('settings.subagentPolicy.full') },
                  { value: 'off', label: t('settings.subagentPolicy.off') },
                ]}
                onChange={subagentPolicy => patchDraft({ subagentPolicy })}
              />
            </div>
            <div className="dmm-field-row dmm-settings-budgets" data-testid="settings-core-budgets" data-disabled={budgetsDisabled || undefined}>
              <TextField
                id="dmm-baseline-budget"
                label={t('settings.baselineBudgetLabel')}
                type="number"
                min={200}
                max={32000}
                step={100}
                disabled={budgetsDisabled}
                value={draft.baselineBudgetTokens}
                onChange={baselineBudgetTokens => patchDraft({ baselineBudgetTokens })}
              />
              <TextField
                id="dmm-user-profile-budget"
                label={t('settings.userProfileBudgetLabel')}
                type="number"
                min={100}
                max={8000}
                step={100}
                disabled={budgetsDisabled}
                value={draft.userProfileBudgetTokens}
                onChange={userProfileBudgetTokens => patchDraft({ userProfileBudgetTokens })}
              />
            </div>
            <SwitchRow
              title={t('settings.extractorEnabledLabel')}
              hint={t('settings.extractorEnabledHint')}
              checked={draft.extractorEnabled}
              disabled={masterDisabled}
              nested
              onToggle={() => patchDraft({ extractorEnabled: !draft.extractorEnabled })}
            />
            <SwitchRow
              title={t('settings.dreamerEnabledLabel')}
              hint={t('settings.dreamerEnabledHint')}
              checked={draft.dreamerEnabled}
              disabled={masterDisabled}
              nested
              onToggle={() => patchDraft({ dreamerEnabled: !draft.dreamerEnabled })}
            />
            <SwitchRow
              title={t('settings.auditEnabledLabel')}
              hint={t('settings.auditEnabledHint')}
              checked={draft.auditEnabled}
              disabled={auditSwitchDisabled}
              nested
              onToggle={() => patchDraft({ auditEnabled: !draft.auditEnabled })}
            />
            <SwitchRow
              title={t('settings.autoSearchLabel')}
              checked={draft.autoSearchEnabled}
              disabled={masterDisabled}
              nested
              onToggle={() => patchDraft({ autoSearchEnabled: !draft.autoSearchEnabled })}
            />
          </div>

          <details className="dmm-advanced-details" data-testid="settings-advanced-automation">
            <summary className="dmm-advanced-summary">{t('settings.advancedSection')}</summary>
            <div className="dmm-advanced-body">
              <div className="dmm-field-row">
                <TextField
                  id="dmm-autosearch-threshold"
                  label={t('settings.autoSearchThresholdLabel')}
                  type="number"
                  min={0.05}
                  max={1}
                  step={0.05}
                  disabled={autoSearchTuningDisabled}
                  value={draft.autoSearchScoreThreshold}
                  onChange={autoSearchScoreThreshold => patchDraft({ autoSearchScoreThreshold })}
                />
                <TextField
                  id="dmm-autosearch-max-hints"
                  label={t('settings.autoSearchMaxHintsLabel')}
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  disabled={autoSearchTuningDisabled}
                  value={draft.autoSearchMaxHints}
                  onChange={autoSearchMaxHints => patchDraft({ autoSearchMaxHints })}
                />
              </div>
              <TextField
                id="dmm-autosearch-min-chars"
                label={t('settings.autoSearchMinPromptCharsLabel')}
                type="number"
                min={4}
                max={200}
                step={1}
                disabled={autoSearchTuningDisabled}
                value={draft.autoSearchMinPromptChars}
                onChange={autoSearchMinPromptChars => patchDraft({ autoSearchMinPromptChars })}
              />
            </div>
          </details>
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
                <button
                  key={p.id}
                  type="button"
                  className="dmm-preset-btn"
                  onClick={() => patchDraft({ embeddingProvider: p.provider, embeddingEndpoint: p.endpoint, embeddingModel: p.model, embeddingApiKeyEnv: p.env })}
                >
                  {p.labelKey ? t(p.labelKey) : p.label}
                </button>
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
                  <span>{t('settings.decisionInheritingHint', { endpoint: inheritedEmbeddingLabel })}</span>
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
              <SwitchRow
                title={t('settings.decisionAutoSearchGateLabel')}
                hint={t('settings.decisionAutoSearchGateHint')}
                checked={draft.decisionAutoSearchGate}
                disabled={masterDisabled}
                onToggle={() => patchDraft({ decisionAutoSearchGate: !draft.decisionAutoSearchGate })}
              />
              <SwitchRow
                title={t('settings.decisionBackgroundGateLabel')}
                hint={t('settings.decisionBackgroundGateHint')}
                checked={draft.decisionBackgroundGate}
                disabled={masterDisabled}
                onToggle={() => patchDraft({ decisionBackgroundGate: !draft.decisionBackgroundGate })}
              />
            </div>
            <div className="dmm-field-row">
              <TextField
                id="dmm-decision-endpoint"
                label={t('settings.decisionEndpointLabel')}
                type="url"
                placeholder={
                  decisionInheritsEmbedding
                    ? t('settings.decisionEndpointPlaceholderInherit', { endpoint: inheritedEmbeddingLabel })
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
            <details className="dmm-advanced-details" data-testid="settings-advanced-decision">
              <summary className="dmm-advanced-summary">{t('settings.advancedSection')}</summary>
              <div className="dmm-advanced-body">
                <div className="dmm-field-row">
                  <TextField
                    id="dmm-decision-threshold"
                    label={t('settings.decisionThresholdLabel')}
                    type="number"
                    min={0.05}
                    max={0.99}
                    step={0.05}
                    disabled={masterDisabled}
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
                    disabled={masterDisabled}
                    value={draft.decisionTimeoutMs}
                    onChange={decisionTimeoutMs => patchDraft({ decisionTimeoutMs })}
                  />
                </div>
              </div>
            </details>
            <div className="dmm-row">
              <button type="button" className="dmm-btn dmm-btn-sm" disabled={decTest.busy} onClick={() => void decTest.run()}>
                {decTest.busy ? t('settings.testing') : t('settings.decisionTest')}
              </button>
            </div>
            {decTest.result && <ActionResultBanner ok={decTest.result.ok} message={decTest.result.message} />}
          </div>
        )}
      </section>

      {validationError && (
        <div className="dmm-banner dmm-banner-error" role="alert" style={{ margin: 0 }} data-testid="settings-validation-error">
          <span>{validationError}</span>
        </div>
      )}

      <div className="dmm-save-bar" data-dirty={isDirty}>
        <span className="dmm-meta">
          {pendingServerState && isDirty
            ? t('settings.serverChangedNotice')
            : isDirty
              ? t('settings.unsaved')
              : serverState.dbPath}
        </span>
        <div className="dmm-row">
          {pendingServerState && isDirty && (
            <button
              type="button"
              className="dmm-btn"
              disabled={saveAction.busy}
              onClick={() => applyServerState(pendingServerState)}
            >
              {t('settings.reloadServer')}
            </button>
          )}
          <button
            type="button"
            className="dmm-btn"
            disabled={!isDirty || saveAction.busy}
            onClick={() => {
              setValidationError(null)
              if (baseline) setDraft({ ...baseline })
            }}
          >
            {t('settings.reset')}
          </button>
          <button type="button" className="dmm-btn dmm-btn-primary" disabled={!isDirty || saveAction.busy} onClick={() => void saveAction.run()}>
            {saveAction.busy ? t('settings.saving') : t('settings.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
