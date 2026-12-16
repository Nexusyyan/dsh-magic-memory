/**
 * Declarative runtime settings store, LLM/Embedding connectivity testing,
 * model discovery, and SQL-backed project embedding reindexing (`@magic-memory/core`).
 *
 * Tolerates unknown legacy keys in `plugin_settings.runtime_override` and `config.json`
 * without throwing, while normalizing persisted updates to the clean Route-B schema.
 */

import {
  DEFAULT_AUTO_SEARCH,
  DEFAULT_DECISION,
  DEFAULT_DREAMER,
  DEFAULT_EMBEDDING,
  DEFAULT_EXTRACTOR,
  DEFAULT_LLM,
  isDecisionMode,
  isEmbeddingProviderMode,
  isSubagentMemoryMode,
  normalizeSharedLlmConfig,
  readConfigSnapshot,
  type DecisionConfig,
  type EmbeddingConfig,
  type MagicMemoryConfigInput,
  type ResolvedConfig,
} from '../config.js'
import type { AuxiliaryLlmAdapter } from '../llm/adapter.js'
import { AGY_ACP_PROVIDER_ID, AgyAcpLlmAdapter, fetchAgyAcpModels } from '../llm/agy-acp-adapter.js'
import { HttpOpenAiLlmAdapter, fetchHttpModels, resolveLlmApiKey } from '../llm/http-adapter.js'
import { resolveDecisionConnection, type DecisionClient } from '../search/decision.js'
import {
  providerModelKey,
  resolveEmbeddingApiKey,
  type EmbeddingService,
  type FetchLike,
} from '../search/embedding.js'
import { computeContentHash } from '../search/tokenizer.js'
import type {
  AuxiliaryRoute,
  MagicMemorySettingsPatch,
  PublicSettings,
  SettingsGetResponse,
  SettingsListHttpModelsResponse,
  SettingsReindexEmbeddingsResponse,
  SettingsTestDecisionResponse,
  SettingsTestEmbeddingResponse,
  SettingsTestLlmResponse,
  SharedLlmConfig,
} from '../shared/types.js'
import type { MemoryDatabase } from '../storage/database.js'

const RUNTIME_SETTINGS_KEY = 'runtime_override'
const SETTINGS_REFRESH_TTL_MS = 2_000

export interface SettingsServiceDeps {
  readonly storage: MemoryDatabase
  readonly embeddings: EmbeddingService
  readonly decisions: DecisionClient
  readonly rawConfig: Partial<MagicMemoryConfigInput>
  readonly fetchImpl?: FetchLike
  readonly getLlmAdapter: () => AuxiliaryLlmAdapter
  readonly getLifecycleSignal: () => AbortSignal
}

const clampInt = (val: unknown, min: number, max: number, fallback: number): number =>
  Number.isFinite(Number(val)) ? Math.max(min, Math.min(max, Math.round(Number(val)))) : fallback

const clampFloat = (val: unknown, min: number, max: number, fallback: number): number =>
  Number.isFinite(Number(val)) ? Math.max(min, Math.min(max, Number(val))) : fallback

const asObj = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function maskSecret(raw: string | undefined): { hasApiKey: boolean; apiKeyPreview: string } {
  const t = (raw ?? '').trim()
  if (!t) return { hasApiKey: false, apiKeyPreview: '' }
  return { hasApiKey: true, apiKeyPreview: t.length <= 8 ? '\u2022\u2022\u2022\u2022' : `${t.slice(0, 4)}\u2022\u2022\u2022\u2022${t.slice(-4)}` }
}

function mergeSecretKey(current: string | undefined, draft?: { readonly apiKey?: string; readonly clearApiKey?: boolean }): string {
  if (draft?.clearApiKey === true) return ''
  return typeof draft?.apiKey === 'string' && draft.apiKey.trim().length > 0 ? draft.apiKey.trim() : (current ?? '')
}

export class SettingsService {
  private readonly configListeners = new Set<() => void>()
  private settingsOverride: Record<string, unknown> = {}
  private settingsOverrideUpdatedAt = 0
  private lastRefreshCheckAt = 0

  constructor(private readonly deps: SettingsServiceDeps) {
    const loaded = this.loadSettingsOverrideWithMeta()
    this.settingsOverride = loaded.override
    this.settingsOverrideUpdatedAt = loaded.updatedAt
    this.lastRefreshCheckAt = Date.now()
  }

  onConfigChange(listener: () => void): () => void {
    this.configListeners.add(listener)
    return () => { this.configListeners.delete(listener) }
  }

  getConfig(): ResolvedConfig {
    this.maybeRefreshSettingsOverride()
    const base = readConfigSnapshot(this.deps.rawConfig)
    const ov = this.settingsOverride
    return readConfigSnapshot({
      dbPath: base.dbPath,
      enabled: typeof ov['enabled'] === 'boolean' ? ov['enabled'] : base.enabled,
      injectOnStart: typeof ov['injectOnStart'] === 'boolean' ? ov['injectOnStart'] : base.injectOnStart,
      reanchorAfterCompaction: typeof ov['reanchorAfterCompaction'] === 'boolean' ? ov['reanchorAfterCompaction'] : base.reanchorAfterCompaction,
      subagentPolicy: ov['subagentPolicy'] ?? ov['includeSubagents'] ?? base.subagentPolicy,
      baselineBudgetTokens: typeof ov['baselineBudgetTokens'] === 'number' ? ov['baselineBudgetTokens'] : base.baselineBudgetTokens,
      userProfileBudgetTokens: typeof ov['userProfileBudgetTokens'] === 'number' ? ov['userProfileBudgetTokens'] : base.userProfileBudgetTokens,
      autoSearch: { ...DEFAULT_AUTO_SEARCH, ...base.autoSearch, ...asObj(ov['autoSearch']) },
      embedding: { ...DEFAULT_EMBEDDING, ...base.embedding, ...asObj(ov['embedding']) },
      decision: { ...DEFAULT_DECISION, ...base.decision, ...asObj(ov['decision']) },
      extractor: { ...DEFAULT_EXTRACTOR, ...base.extractor, ...asObj(ov['extractor']) },
      dreamer: { ...DEFAULT_DREAMER, ...base.dreamer, ...asObj(ov['dreamer']) },
      llm: { ...DEFAULT_LLM, ...base.llm, ...asObj(ov['llm']) },
    })
  }

  getPublicSettings(): PublicSettings {
    const cfg = this.getConfig()
    const { apiKey: embKey, ...embPublic } = cfg.embedding
    const { apiKey: decKey, ...decPublic } = cfg.decision
    const { apiKey: llmKey, ...llmPublic } = cfg.llm
    return {
      enabled: cfg.enabled,
      injectOnStart: cfg.injectOnStart,
      reanchorAfterCompaction: cfg.reanchorAfterCompaction,
      subagentPolicy: cfg.subagentPolicy,
      baselineBudgetTokens: cfg.baselineBudgetTokens,
      userProfileBudgetTokens: cfg.userProfileBudgetTokens,
      autoSearch: { ...cfg.autoSearch },
      extractor: { ...cfg.extractor },
      dreamer: { ...cfg.dreamer },
      embedding: { ...embPublic, ...maskSecret(embKey) },
      decision: { ...decPublic, ...maskSecret(decKey) },
      llm: { ...llmPublic, acpBinaryPath: llmPublic.acpBinaryPath ?? '', acpModel: llmPublic.acpModel ?? DEFAULT_LLM.acpModel, ...maskSecret(llmKey) },
    }
  }

  async getSettingsState(): Promise<SettingsGetResponse> {
    const cfg = this.getConfig()
    const adapter = this.deps.getLlmAdapter()
    const [availableModels, resolvedExtractorRoute, resolvedDreamerRoute] = await Promise.all([
      adapter.listAvailableModels ? adapter.listAvailableModels() : Promise.resolve([]),
      adapter.resolveRoute({ provider: cfg.extractor.provider, model: cfg.extractor.model }),
      adapter.resolveRoute({ provider: cfg.dreamer.provider, model: cfg.dreamer.model }),
    ])
    const hasEnv = (envVar: string) => envVar.trim().length > 0 && (process.env[envVar.trim()] ?? '').trim().length > 0
    const decConn = resolveDecisionConnection(cfg)
    return {
      settings: this.getPublicSettings(),
      availableModels,
      resolvedExtractorRoute,
      resolvedDreamerRoute,
      hasEnvEmbeddingKey: hasEnv(cfg.embedding.apiKeyEnv),
      hasEnvDecisionKey: hasEnv(cfg.decision.apiKeyEnv),
      decisionInheritsEmbedding: decConn.inheritedEmbedding,
      hasEnvLlmKey: hasEnv(cfg.llm.apiKeyEnv),
      dbPath: this.deps.storage.path,
    }
  }

  async updateSettings(patch: MagicMemorySettingsPatch): Promise<SettingsGetResponse> {
    const cur = this.getConfig()
    const rawPatch = asObj(patch)
    const next: Record<string, unknown> = { ...this.settingsOverride }

    if (typeof patch.enabled === 'boolean') next['enabled'] = patch.enabled
    if (typeof patch.injectOnStart === 'boolean') next['injectOnStart'] = patch.injectOnStart
    if (typeof patch.reanchorAfterCompaction === 'boolean') next['reanchorAfterCompaction'] = patch.reanchorAfterCompaction
    const subCandidate = patch.subagentPolicy ?? rawPatch['includeSubagents']
    if (isSubagentMemoryMode(subCandidate)) {
      next['subagentPolicy'] = subCandidate
      delete next['includeSubagents']
    }
    if (patch.baselineBudgetTokens !== undefined) next['baselineBudgetTokens'] = clampInt(patch.baselineBudgetTokens, 200, 32_000, cur.baselineBudgetTokens)
    if (patch.userProfileBudgetTokens !== undefined) next['userProfileBudgetTokens'] = clampInt(patch.userProfileBudgetTokens, 100, 8_000, cur.userProfileBudgetTokens)

    if (patch.autoSearch) {
      next['autoSearch'] = {
        ...cur.autoSearch,
        ...(typeof patch.autoSearch.enabled === 'boolean' ? { enabled: patch.autoSearch.enabled } : {}),
        ...(patch.autoSearch.scoreThreshold !== undefined ? { scoreThreshold: clampFloat(patch.autoSearch.scoreThreshold, 0.05, 1, cur.autoSearch.scoreThreshold) } : {}),
        ...(patch.autoSearch.maxHints !== undefined ? { maxHints: clampInt(patch.autoSearch.maxHints, 1, 10, cur.autoSearch.maxHints) } : {}),
        ...(patch.autoSearch.minPromptChars !== undefined ? { minPromptChars: clampInt(patch.autoSearch.minPromptChars, 4, 200, cur.autoSearch.minPromptChars) } : {}),
      }
    }
    if (patch.extractor) {
      next['extractor'] = {
        ...cur.extractor,
        ...(typeof patch.extractor.enabled === 'boolean' ? { enabled: patch.extractor.enabled } : {}),
        ...(typeof patch.extractor.provider === 'string' ? { provider: patch.extractor.provider.trim() } : {}),
        ...(typeof patch.extractor.model === 'string' ? { model: patch.extractor.model.trim() } : {}),
      }
    }
    if (patch.dreamer) {
      next['dreamer'] = {
        ...cur.dreamer,
        ...(typeof patch.dreamer.enabled === 'boolean' ? { enabled: patch.dreamer.enabled } : {}),
        ...(typeof patch.dreamer.provider === 'string' ? { provider: patch.dreamer.provider.trim() } : {}),
        ...(typeof patch.dreamer.model === 'string' ? { model: patch.dreamer.model.trim() } : {}),
      }
    }
    if (patch.embedding) next['embedding'] = this.mergeEmbeddingDraft(cur.embedding, patch.embedding)
    if (patch.decision) next['decision'] = this.mergeDecisionDraft(cur.decision, patch.decision)
    if (patch.llm) next['llm'] = this.mergeLlmDraft(cur.llm, patch.llm)

    this.settingsOverride = next
    this.settingsOverrideUpdatedAt = this.saveSettingsOverride(next)
    this.lastRefreshCheckAt = Date.now()
    for (const listener of this.configListeners) {
      try { listener() } catch { /* ignore listener error */ }
    }
    return this.getSettingsState()
  }

  async listHttpModels(
    draft?: Partial<SharedLlmConfig> & { clearApiKey?: boolean },
    signal?: AbortSignal,
  ): Promise<SettingsListHttpModelsResponse> {
    const effective = this.mergeLlmDraft(this.getConfig().llm, draft)
    if (effective.mode === 'agy-acp') return fetchAgyAcpModels(effective)
    return fetchHttpModels(effective, (this.deps.fetchImpl ?? globalThis.fetch) as unknown as typeof fetch, signal)
  }

  async testLlmRoute(
    override: { provider?: string; model?: string; llm?: Partial<SharedLlmConfig> & { clearApiKey?: boolean } } = {},
    signal?: AbortSignal,
  ): Promise<SettingsTestLlmResponse> {
    const startedAt = Date.now()
    const draft = this.buildDraftAdapter(override)
    try {
      const route = await draft.adapter.resolveRoute(draft.routeOverride)
      if (!route) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          route: null,
          message: 'No active LLM provider/model found. Configure a host model or standalone HTTP LLM endpoint.',
        }
      }
      return await this.pingAdapter(draft.adapter, route, draft.timeoutMs, startedAt, draft.httpConfig, signal)
    } finally {
      if (draft.disposeAfter) {
        try { draft.adapter.dispose?.() } catch { /* ignore */ }
      }
    }
  }

  async testEmbeddingSettings(
    draft: Partial<EmbeddingConfig> & { clearApiKey?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<SettingsTestEmbeddingResponse> {
    const effective = this.mergeEmbeddingDraft(this.getConfig().embedding, draft)
    const res = await this.deps.embeddings.testConnectivity(effective, signal)
    if (!res.ok && !resolveEmbeddingApiKey(effective) && res.message.includes('401')) {
      return { ...res, message: `${res.message} (no API key configured and env ${effective.apiKeyEnv || 'unset'} is empty)` }
    }
    return res
  }

  async testDecisionSettings(
    draft: Partial<DecisionConfig> & { clearApiKey?: boolean } = {},
    signal?: AbortSignal,
    embeddingDraft?: Partial<EmbeddingConfig> & { clearApiKey?: boolean },
  ): Promise<SettingsTestDecisionResponse> {
    const cur = this.getConfig()
    const effectiveDecision = this.mergeDecisionDraft(cur.decision, draft)
    const effectiveEmbedding = embeddingDraft ? this.mergeEmbeddingDraft(cur.embedding, embeddingDraft) : cur.embedding
    return this.deps.decisions.testConnectivity(
      { decision: effectiveDecision, embedding: effectiveEmbedding },
      signal,
    )
  }

  /** Enqueue stale active memories & episodes into `vector_index_jobs` via SQL and drain via `EmbeddingService`. */
  async reindexProjectEmbeddings(projectId: string, signal?: AbortSignal): Promise<SettingsReindexEmbeddingsResponse> {
    const cfg = this.getConfig().embedding
    if (!this.deps.embeddings.isConfigured(cfg)) {
      return { total: 0, embedded: 0, skipped: 0, failed: 0, message: 'Embedding provider is disabled or missing endpoint/model.' }
    }

    const modelKey = providerModelKey(cfg)
    const now = Date.now()
    const { total, staleCount } = this.deps.storage.transaction(() => {
      const db = this.deps.storage.db
      const totalMems = Number(
        (db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active' AND (project_id = ? OR scope = 'global')").get(projectId) as { cnt: number })?.cnt ?? 0,
      )
      const memEnqueued = Number(
        db.prepare(
          `INSERT INTO vector_index_jobs (target_kind, target_id, op, content_hash, status, attempts, next_attempt_at, last_error, updated_at)
           SELECT 'memory', m.id, 'upsert', m.content_hash, 'pending', 0, ?, NULL, ?
           FROM memories m LEFT JOIN memory_embeddings e ON e.target_kind = 'memory' AND e.target_id = m.id
           WHERE m.status = 'active' AND (m.project_id = ? OR m.scope = 'global')
             AND (e.target_id IS NULL OR e.provider_model != ? OR e.content_hash != m.content_hash)
           ON CONFLICT(target_kind, target_id) DO UPDATE SET
             op = 'upsert', content_hash = excluded.content_hash, status = 'pending',
             attempts = 0, next_attempt_at = excluded.next_attempt_at, last_error = NULL, updated_at = excluded.updated_at`,
        ).run(now, now, projectId, modelKey).changes,
      )
      const epRows = db
        .prepare(
          `SELECT ep.id, ep.summary, e.provider_model AS emb_model, e.content_hash AS emb_hash
           FROM session_episodes ep LEFT JOIN memory_embeddings e ON e.target_kind = 'episode' AND e.target_id = ep.id
           WHERE ep.project_id = ? ORDER BY ep.id ASC`,
        )
        .all(projectId) as { id: number; summary: string; emb_model: string | null; emb_hash: string | null }[]
      let epEnqueued = 0
      for (const ep of epRows) {
        const hash = computeContentHash(ep.summary)
        if (ep.emb_model !== modelKey || ep.emb_hash !== hash) {
          this.deps.embeddings.enqueueVectorJob('episode', ep.id, hash, 'upsert', now + 1)
          epEnqueued += 1
        }
      }
      return { total: totalMems + epRows.length, staleCount: memEnqueued + epEnqueued }
    })

    const skipped = Math.max(0, total - staleCount)
    let embedded = 0
    let failed = 0
    const drainSignal = signal ?? this.deps.getLifecycleSignal()
    while (staleCount > 0 && !drainSignal.aborted && !this.deps.storage.isClosed()) {
      const res = await this.deps.embeddings.drainVectorJobs(cfg, { batchSize: 16, maxJobs: 256, now: now + 1, signal: drainSignal })
      embedded += res.succeeded
      failed += res.failed
      if (res.processed === 0 || res.skipped) break
    }
    return {
      total,
      embedded,
      skipped,
      failed,
      message: failed > 0
        ? `Indexed ${embedded}/${total} (${skipped} up-to-date, ${failed} failed)`
        : `Indexed ${embedded} new embeddings (${skipped} already up-to-date, total ${total})`,
    }
  }

  private mergeEmbeddingDraft(cur: Readonly<EmbeddingConfig>, draft?: Partial<EmbeddingConfig> & { clearApiKey?: boolean }): EmbeddingConfig {
    if (!draft) return { ...cur }
    return {
      ...cur,
      ...(isEmbeddingProviderMode(draft.provider) ? { provider: draft.provider } : {}),
      ...(typeof draft.endpoint === 'string' ? { endpoint: draft.endpoint.trim() } : {}),
      ...(typeof draft.model === 'string' ? { model: draft.model.trim() } : {}),
      ...(typeof draft.apiKeyEnv === 'string' ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
      ...(draft.timeoutMs !== undefined ? { timeoutMs: clampInt(draft.timeoutMs, 1000, 120_000, cur.timeoutMs) } : {}),
      apiKey: mergeSecretKey(cur.apiKey, draft),
    }
  }

  private mergeDecisionDraft(cur: Readonly<DecisionConfig>, draft?: Partial<DecisionConfig> & { clearApiKey?: boolean }): DecisionConfig {
    if (!draft) return { ...cur }
    return {
      ...cur,
      ...(isDecisionMode(draft.mode) ? { mode: draft.mode } : {}),
      ...(typeof draft.endpoint === 'string' ? { endpoint: draft.endpoint.trim() } : {}),
      ...(typeof draft.model === 'string' ? { model: draft.model.trim() || DEFAULT_DECISION.model } : {}),
      ...(typeof draft.apiKeyEnv === 'string' ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
      ...(draft.timeoutMs !== undefined ? { timeoutMs: clampInt(draft.timeoutMs, 300, 15_000, cur.timeoutMs) } : {}),
      ...(draft.autoSearchThreshold !== undefined
        ? { autoSearchThreshold: clampFloat(draft.autoSearchThreshold, 0.05, 0.99, cur.autoSearchThreshold) }
        : {}),
      ...(typeof draft.autoSearchGate === 'boolean' ? { autoSearchGate: draft.autoSearchGate } : {}),
      ...(typeof draft.backgroundGate === 'boolean' ? { backgroundGate: draft.backgroundGate } : {}),
      apiKey: mergeSecretKey(cur.apiKey, draft),
    }
  }

  private mergeLlmDraft(cur: Readonly<SharedLlmConfig>, draft?: Partial<SharedLlmConfig> & { clearApiKey?: boolean }): SharedLlmConfig {
    if (!draft) return { ...cur }
    return normalizeSharedLlmConfig({
      ...cur,
      ...(draft.mode === 'host-or-http' || draft.mode === 'http-only' || draft.mode === 'agy-acp' ? { mode: draft.mode } : {}),
      ...(typeof draft.endpoint === 'string' ? { endpoint: draft.endpoint.trim() } : {}),
      ...(typeof draft.model === 'string' ? { model: draft.model.trim() } : {}),
      ...(typeof draft.apiKeyEnv === 'string' ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
      ...(typeof draft.acpBinaryPath === 'string' ? { acpBinaryPath: draft.acpBinaryPath.trim() } : {}),
      ...(typeof draft.acpModel === 'string' ? { acpModel: draft.acpModel.trim() } : {}),
      ...(draft.timeoutMs !== undefined ? { timeoutMs: clampInt(draft.timeoutMs, 5000, 300_000, cur.timeoutMs) } : {}),
      apiKey: mergeSecretKey(cur.apiKey, draft),
    })
  }

  private buildDraftAdapter(override: { provider?: string; model?: string; llm?: Partial<SharedLlmConfig> & { clearApiKey?: boolean } }): {
    readonly adapter: AuxiliaryLlmAdapter
    readonly routeOverride?: { readonly provider?: string; readonly model?: string }
    readonly timeoutMs: number
    readonly disposeAfter: boolean
    readonly httpConfig?: SharedLlmConfig
  } {
    const current = this.getConfig().llm
    if (override.llm?.mode === 'agy-acp') {
      const effective = this.mergeLlmDraft(current, { ...override.llm, mode: 'agy-acp' })
      return {
        adapter: new AgyAcpLlmAdapter(() => effective, { idleTimeoutMs: 5_000 }),
        routeOverride: { provider: AGY_ACP_PROVIDER_ID, model: override.model?.trim() || effective.acpModel },
        timeoutMs: Math.min(35_000, effective.timeoutMs),
        disposeAfter: true,
        httpConfig: undefined as SharedLlmConfig | undefined,
      }
    }
    if (override.llm && (override.llm.endpoint || override.llm.model || override.llm.apiKey || override.llm.apiKeyEnv)) {
      const effective = this.mergeLlmDraft(current, override.llm)
      return {
        adapter: new HttpOpenAiLlmAdapter(() => effective, this.deps.fetchImpl as unknown as typeof fetch),
        routeOverride: undefined,
        timeoutMs: Math.min(25_000, effective.timeoutMs),
        disposeAfter: false,
        httpConfig: effective,
      }
    }
    return {
      adapter: this.deps.getLlmAdapter(),
      routeOverride: { provider: override.provider, model: override.model },
      timeoutMs: 25_000,
      disposeAfter: false,
      httpConfig: undefined as SharedLlmConfig | undefined,
    }
  }

  private async pingAdapter(
    adapter: AuxiliaryLlmAdapter,
    route: AuxiliaryRoute,
    timeoutMs: number,
    startedAt: number,
    httpConfig?: SharedLlmConfig,
    signal?: AbortSignal,
  ): Promise<SettingsTestLlmResponse> {
    const outcome = await adapter.complete({
      route,
      systemPrompt: 'You are a connectivity test endpoint. Reply with exactly: OK',
      userPrompt: 'Ping',
      maxTokens: 16,
      timeoutMs,
      purpose: 'magic-memory-settings-test',
      signal,
    })
    const latencyMs = Date.now() - startedAt
    if (outcome.ok) {
      return { ok: true, latencyMs, route: outcome.route, message: `Connected to ${outcome.route.provider}/${outcome.route.model} (${latencyMs}ms)` }
    }
    const suffix = httpConfig && !resolveLlmApiKey(httpConfig) && outcome.message.includes('401')
      ? ` (no API key configured and env ${httpConfig.apiKeyEnv || 'unset'} is empty)`
      : ''
    return { ok: false, latencyMs, route: outcome.route, message: `${outcome.message}${suffix}` }
  }

  private loadSettingsOverrideWithMeta(): { readonly override: Record<string, unknown>; readonly updatedAt: number } {
    try {
      const row = this.deps.storage.db
        .prepare('SELECT value_json, updated_at FROM plugin_settings WHERE key = ?')
        .get(RUNTIME_SETTINGS_KEY) as { value_json?: string; updated_at?: number } | undefined
      if (!row?.value_json) return { override: {}, updatedAt: 0 }
      const parsed = JSON.parse(row.value_json) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return { override: parsed as Record<string, unknown>, updatedAt: Number(row.updated_at ?? 0) }
      }
    } catch { /* ignore malformed settings row */ }
    return { override: {}, updatedAt: 0 }
  }

  private maybeRefreshSettingsOverride(): void {
    if (this.deps.storage.isClosed()) return
    const now = Date.now()
    if (now - this.lastRefreshCheckAt < SETTINGS_REFRESH_TTL_MS) return
    this.lastRefreshCheckAt = now
    try {
      const row = this.deps.storage.db.prepare('SELECT updated_at FROM plugin_settings WHERE key = ?').get(RUNTIME_SETTINGS_KEY) as { updated_at?: number } | undefined
      if (Number(row?.updated_at ?? 0) === this.settingsOverrideUpdatedAt) return
      const loaded = this.loadSettingsOverrideWithMeta()
      this.settingsOverride = loaded.override
      this.settingsOverrideUpdatedAt = loaded.updatedAt
    } catch { /* ignore transient read failure */ }
  }

  private saveSettingsOverride(override: Record<string, unknown>): number {
    const now = Date.now()
    this.deps.storage.transaction(() => {
      this.deps.storage.db
        .prepare(
          `INSERT INTO plugin_settings (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(RUNTIME_SETTINGS_KEY, JSON.stringify(override), now)
    })
    return now
  }
}
