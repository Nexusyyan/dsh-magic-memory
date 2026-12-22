// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, dispatchMagicMemoryAction } from '@magic-memory/core'
import type {
  ConflictResolutionAction,
  DecisionTelemetrySummary,
  DreamRunRecord,
  DreamTaskScheduleState,
  MagicMemoryOverview,
  MagicMemorySettingsPatch,
  MagicMemorySettingsPayload,
  MemoryHistoryResponse,
  MemoryRecord,
  MemoryRevisionRecord,
  ProjectRecord,
  SessionEpisodeRecord,
  SettingsGetResponse,
  SnapshotInfo,
  TurnQueueItem,
  TurnQueueStats,
  UnifiedSearchResponse,
} from '@magic-memory/core/types'
import {
  MAGIC_MEMORY_CSS,
  MagicMemoryApi,
  MemoryPanel,
  createFallbackTranslator,
  createFetchTransport,
  createMcpAppTransport,
  ensureMagicMemoryStyles,
  type MagicMemoryTransport,
  type McpAppLike,
} from '../src/index.js'
import { computeTokenDiff } from '../src/components/MemoryHistoryModal.js'
import { formatShortTime } from '../src/components/ui-helpers.js'

afterEach(() => {
  cleanup()
  const styleEl = document.getElementById('magic-memory-styles')
  if (styleEl) styleEl.remove()
  vi.restoreAllMocks()
})

function createMockBackend() {
  const project: ProjectRecord = {
    projectId: 'proj-ui',
    displayName: 'UI Demo Repo',
    canonicalRoot: '/ui-demo',
    lastActiveAt: Date.now(),
    createdAt: Date.now(),
  }

  let nextMemoryId = 2
  const memories: MemoryRecord[] = [
    {
      id: 1,
      projectId: project.projectId,
      category: 'ARCHITECTURE',
      content: 'Sidebar dashboard talks to Host via pluggable MagicMemoryTransport.',
      contentHash: 'hash-1',
      importance: 85,
      scope: 'project',
      status: 'active',
      sourceKind: 'agent',
      sourceSessionId: 'sess-ui-1',
      sourceHarness: 'agy',
      backingFiles: ['packages/ui/src/api.ts'],
      mappingOrigin: 'dreamer',
      verificationState: 'verified',
      lastVerifiedAt: Date.now(),
      retrievalCount: 3,
      pinned: true,
      supersededById: null,
      createdAt: Date.now() - 10000,
      updatedAt: Date.now() - 10000,
    },
  ]

  const episodes: SessionEpisodeRecord[] = [
    {
      id: 1,
      sessionId: 'sess-ui-1',
      projectId: project.projectId,
      sourceHarness: 'dsh',
      status: 'cooling',
      startSeq: 1,
      endSeq: 6,
      episodeType: 'feature',
      importance: 78,
      title: 'Added Shared Multi-Host Memory Panel',
      summary: 'Implemented 4-tab React panel with DSH/AGY/Daemon theming.',
      keyDecisions: ['Use 3-tier --dmm-* CSS variables'],
      createdAt: Date.now() - 5000,
    },
  ]

  const dreamerTasks: DreamTaskScheduleState[] = (['housekeep', 'curate', 'audit'] as const).map(taskName => ({
    projectId: project.projectId,
    taskName,
    enabled: true,
    intervalMinutes: taskName === 'housekeep' ? 360 : taskName === 'curate' ? 720 : 1440,
    backlogCount: taskName === 'curate' ? 2 : taskName === 'audit' ? 1 : 0,
    lastRunAt: null,
    nextDueAt: null,
    consecutiveFailures: 0,
    lastStatus: 'never',
    lastError: null,
  }))

  let queueStats: TurnQueueStats = {
    pending: 4,
    claimed: 1,
    processed: 12,
    failed: 2,
    total: 19,
    oldestPendingAt: Date.now() - 120_000,
    newestPendingAt: Date.now() - 10_000,
    shouldProcess: true,
    shouldProcessReason: 'idle_window',
  }

  const snapshots: SnapshotInfo[] = [
    {
      filename: 'snapshot-20261124-020000-manual.db',
      path: '/tmp/.magic-memory/snapshots/snapshot-20261124-020000-manual.db',
      tag: 'manual',
      sizeBytes: 65536,
      createdAt: Date.now() - 60_000,
      schemaVersion: 4,
    },
  ]

  let settings: MagicMemorySettingsPayload = {
    enabled: true,
    injectOnStart: true,
    reanchorAfterCompaction: true,
    subagentPolicy: 'search-only',
    baselineBudgetTokens: 1000,
    userProfileBudgetTokens: 600,
    autoSearch: { enabled: true, scoreThreshold: 0.5, maxHints: 4, minPromptChars: 13 },
    extractor: { enabled: true, provider: '', model: '' },
    dreamer: { enabled: true, provider: '', model: '', auditEnabled: true, auditProvider: '', auditModel: '', auditEffort: 'high' },
    llm: {
      mode: 'host-or-http',
      endpoint: '',
      model: '',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 90000,
      acpBinaryPath: '/custom/agy',
      acpModel: 'gemini-4-hydrogen-low',
    },
    embedding: {
      provider: 'off',
      endpoint: '',
      model: '',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 15000,
    },
    decision: {
      mode: 'off',
      endpoint: '',
      model: 'gemini-decision-2',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutMs: 1500,
      autoSearchThreshold: 0.65,
      autoSearchGate: true,
      backgroundGate: true,
    },
  }

  let savedEmbeddingApiKey = ''
  let savedDecisionApiKey = ''
  let savedHttpLlmApiKey = ''
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = []

  const maskKey = (raw: string): string =>
    raw.length <= 8 ? '\u2022\u2022\u2022\u2022' : `${raw.slice(0, 4)}\u2022\u2022\u2022\u2022${raw.slice(-4)}`

  const getOverview = (): MagicMemoryOverview => ({
    project,
    countsByCategory: {
      PROJECT_RULES: memories.filter(m => m.category === 'PROJECT_RULES' && m.status === 'active').length,
      ARCHITECTURE: memories.filter(m => m.category === 'ARCHITECTURE' && m.status === 'active').length,
      CONSTRAINTS: 0,
      CONFIG_VALUES: 0,
      NAMING: 0,
      USER_PROFILE: 0,
    },
    activeMemoryCount: memories.filter(m => m.status === 'active' && m.scope === 'project').length,
    archivedMemoryCount: memories.filter(m => m.status === 'archived').length,
    globalProfileCount: memories.filter(m => m.scope === 'global' && m.status === 'active').length,
    episodeCount: episodes.length,
    embeddingProvider: settings.embedding.provider,
    embeddedMemoryCount: 0,
    dbPath: '/tmp/.magic-memory/memory.db',
    dbSizeBytes: 98304,
    schemaVersion: 4,
    session: {
      sessionId: 'sess-ui-1',
      projectId: project.projectId,
      sourceHarness: 'agy',
      isSubagent: false,
      baselineInjectedAt: Date.now() - 30_000,
      baselineMaxMemoryId: 1,
      injectedMemoryIds: [1],
      hintedKeys: [],
      lastCompactionSeq: 0,
      lastExtractedSeq: 6,
      lastUserInputHash: null,
      lastTranscriptLine: 12,
      totalSteps: 10,
      deferSteps: 9,
      reanchorCount: 1,
      autoSearchHits: 2,
      updatedAt: Date.now(),
    },
    dreamerEnabled: settings.dreamer.enabled,
    dreamerTasks,
    recentDreamRuns: [],
    queueStats,
  })

  const buildSettingsResponse = (): SettingsGetResponse => ({
    settings,
    availableModels: [
      { provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-chat', name: 'DeepSeek Chat' },
    ],
    resolvedExtractorRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    resolvedDreamerRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    hasEnvEmbeddingKey: false,
    hasEnvDecisionKey: false,
    decisionInheritsEmbedding: settings.embedding.provider === 'gemini' && settings.embedding.endpoint.length > 0 && !(settings.decision?.endpoint ?? ''),
    hasEnvLlmKey: false,
    dbPath: '/tmp/.magic-memory/memory.db',
  })

  const transport: MagicMemoryTransport = async (op, payload) => {
    calls.push({ op, payload })
    switch (op) {
      case 'overview':
        return { ok: true, value: { overview: getOverview(), projects: [project] } }
      case 'memories.list':
        return { ok: true, value: { projectId: project.projectId, memories: [...memories] } }
      case 'memories.create': {
        const created: MemoryRecord = {
          id: nextMemoryId++,
          projectId: project.projectId,
          category: (payload['category'] as MemoryRecord['category']) ?? 'PROJECT_RULES',
          content: String(payload['content'] ?? ''),
          contentHash: `hash-${nextMemoryId}`,
          importance: Number(payload['importance'] ?? 65),
          scope: (payload['scope'] as MemoryRecord['scope']) ?? 'project',
          status: 'active',
          sourceKind: 'user',
          sourceSessionId: 'sess-ui-1',
          sourceHarness: 'mcp',
          backingFiles: [],
          mappingOrigin: 'unmapped',
          verificationState: 'unverified',
          lastVerifiedAt: null,
          retrievalCount: 0,
          pinned: Boolean(payload['pinned']),
          supersededById: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        memories.push(created)
        return { ok: true, value: { action: 'created', memory: created, nearDuplicates: [] } }
      }
      case 'episodes.list':
        return { ok: true, value: { projectId: project.projectId, episodes: [...episodes] } }
      case 'doctor':
        return {
          ok: true,
          value: {
            ok: true,
            schemaVersion: 4,
            journalMode: 'wal',
            dbPath: '/tmp/.magic-memory/memory.db',
            dbSizeBytes: 98304,
            activeLeases: 1,
            staleLeasesCleaned: 0,
            ftsConsistent: true,
            warnings: [],
          },
        }
      case 'export':
        return {
          ok: true,
          value: {
            format: payload['format'] === 'json' ? 'json' : 'markdown',
            content: '# Magic Memory Export\n\n- Memory #1',
          },
        }
      case 'queue.status':
        return { ok: true, value: { stats: queueStats, recent: [] } }
      case 'queue.process':
        queueStats = { ...queueStats, pending: 0, processed: queueStats.processed + 4 }
        return {
          ok: true,
          value: {
            batchesProcessed: 1,
            turnsProcessed: 4,
            turnsFailed: 0,
            factsPromoted: 2,
            factsDeduplicated: 0,
            errors: [],
          },
        }
      case 'queue.requeue': {
        const requeued = queueStats.failed
        queueStats = { ...queueStats, pending: queueStats.pending + requeued, failed: 0 }
        return { ok: true, value: { requeued } }
      }
      case 'decision.stats':
        return {
          ok: true,
          value: {
            mode: settings.decision?.mode ?? 'off',
            windowHours: Number(payload['windowHours'] ?? 24),
            logPath: '/tmp/.magic-memory/logs/decision-events.jsonl',
            totalCalls: settings.decision?.mode === 'off' ? 0 : 12,
            okCalls: settings.decision?.mode === 'off' ? 0 : 11,
            failedCalls: settings.decision?.mode === 'off' ? 0 : 1,
            fallbackCalls: settings.decision?.mode === 'off' ? 0 : 1,
            avgLatencyMs: settings.decision?.mode === 'off' ? 0 : 520,
            p95LatencyMs: settings.decision?.mode === 'off' ? 0 : 1100,
            totalInputTokens: settings.decision?.mode === 'off' ? 0 : 18400,
            autoSearchCalls: settings.decision?.mode === 'off' ? 0 : 8,
            autoSearchSuppressedHints: settings.decision?.mode === 'off' ? 0 : 4,
            autoSearchPromotedHints: settings.decision?.mode === 'off' ? 0 : 2,
            autoSearchEmptyAfterGate: settings.decision?.mode === 'off' ? 0 : 1,
            extractPreCalls: settings.decision?.mode === 'off' ? 0 : 2,
            extractPreSkipped: settings.decision?.mode === 'off' ? 0 : 2,
            extractPostCalls: settings.decision?.mode === 'off' ? 0 : 1,
            extractPostDropped: settings.decision?.mode === 'off' ? 0 : 3,
            extractPostDeduplicated: settings.decision?.mode === 'off' ? 0 : 1,
            dreamPreCalls: settings.decision?.mode === 'off' ? 0 : 1,
            dreamPreSkipped: settings.decision?.mode === 'off' ? 0 : 1,
            recentEvents: [],
          },
        }
      case 'snapshots.list':
        return { ok: true, value: { snapshots: [...snapshots] } }
      case 'snapshots.create': {
        const snap: SnapshotInfo = {
          filename: `snapshot-20261124-023000-${String(payload['tag'] ?? 'manual')}.db`,
          path: '/tmp/.magic-memory/snapshots/snapshot-20261124-023000-manual.db',
          tag: String(payload['tag'] ?? 'manual'),
          sizeBytes: 73728,
          createdAt: Date.now(),
          schemaVersion: 4,
        }
        snapshots.unshift(snap)
        return { ok: true, value: { snapshot: snap } }
      }
      case 'snapshots.restore': {
        const safetyBackup: SnapshotInfo = {
          filename: 'snapshot-20261124-023100-pre_restore.db',
          path: '/tmp/.magic-memory/snapshots/snapshot-20261124-023100-pre_restore.db',
          tag: 'pre_restore',
          sizeBytes: 73728,
          createdAt: Date.now(),
          schemaVersion: 4,
        }
        snapshots.unshift(safetyBackup)
        return { ok: true, value: { restoredFrom: String(payload['filename'] ?? ''), safetyBackup } }
      }
      case 'revisions.recent':
        return { ok: true, value: { revisions: [] } }
      case 'settings.get':
        return { ok: true, value: buildSettingsResponse() }
      case 'settings.update': {
        const patch = (payload['patch'] ?? {}) as MagicMemorySettingsPatch
        if (patch.embedding?.clearApiKey) savedEmbeddingApiKey = ''
        else if (patch.embedding?.apiKey) savedEmbeddingApiKey = patch.embedding.apiKey

        if (patch.decision?.clearApiKey) savedDecisionApiKey = ''
        else if (patch.decision?.apiKey) savedDecisionApiKey = patch.decision.apiKey

        if (patch.llm?.clearApiKey) savedHttpLlmApiKey = ''
        else if (patch.llm?.apiKey) savedHttpLlmApiKey = patch.llm.apiKey

        settings = {
          ...settings,
          enabled: patch.enabled ?? settings.enabled,
          injectOnStart: patch.injectOnStart ?? settings.injectOnStart,
          reanchorAfterCompaction: patch.reanchorAfterCompaction ?? settings.reanchorAfterCompaction,
          subagentPolicy: patch.subagentPolicy ?? settings.subagentPolicy,
          baselineBudgetTokens: patch.baselineBudgetTokens ?? settings.baselineBudgetTokens,
          userProfileBudgetTokens: patch.userProfileBudgetTokens ?? settings.userProfileBudgetTokens,
          autoSearch: { ...settings.autoSearch, ...(patch.autoSearch ?? {}) },
          extractor: { ...settings.extractor, ...(patch.extractor ?? {}) },
          dreamer: { ...settings.dreamer, ...(patch.dreamer ?? {}) },
          llm: {
            ...settings.llm!,
            ...(patch.llm?.mode ? { mode: patch.llm.mode } : {}),
            ...(patch.llm?.endpoint !== undefined ? { endpoint: patch.llm.endpoint } : {}),
            ...(patch.llm?.model !== undefined ? { model: patch.llm.model } : {}),
            ...(patch.llm?.apiKeyEnv !== undefined ? { apiKeyEnv: patch.llm.apiKeyEnv } : {}),
            ...(patch.llm?.acpModel !== undefined ? { acpModel: patch.llm.acpModel } : {}),
            hasApiKey: savedHttpLlmApiKey.length > 0,
            apiKeyPreview: savedHttpLlmApiKey ? maskKey(savedHttpLlmApiKey) : '',
          },
          embedding: {
            ...settings.embedding,
            ...(patch.embedding?.provider ? { provider: patch.embedding.provider } : {}),
            ...(patch.embedding?.endpoint !== undefined ? { endpoint: patch.embedding.endpoint } : {}),
            ...(patch.embedding?.model !== undefined ? { model: patch.embedding.model } : {}),
            ...(patch.embedding?.apiKeyEnv !== undefined ? { apiKeyEnv: patch.embedding.apiKeyEnv } : {}),
            hasApiKey: savedEmbeddingApiKey.length > 0,
            apiKeyPreview: savedEmbeddingApiKey ? maskKey(savedEmbeddingApiKey) : '',
          },
          decision: {
            ...settings.decision!,
            ...(patch.decision?.mode ? { mode: patch.decision.mode } : {}),
            ...(patch.decision?.endpoint !== undefined ? { endpoint: patch.decision.endpoint } : {}),
            ...(patch.decision?.model !== undefined ? { model: patch.decision.model } : {}),
            ...(patch.decision?.apiKeyEnv !== undefined ? { apiKeyEnv: patch.decision.apiKeyEnv } : {}),
            ...(patch.decision?.timeoutMs !== undefined ? { timeoutMs: patch.decision.timeoutMs } : {}),
            ...(patch.decision?.autoSearchThreshold !== undefined ? { autoSearchThreshold: patch.decision.autoSearchThreshold } : {}),
            ...(patch.decision?.autoSearchGate !== undefined ? { autoSearchGate: patch.decision.autoSearchGate } : {}),
            ...(patch.decision?.backgroundGate !== undefined ? { backgroundGate: patch.decision.backgroundGate } : {}),
            hasApiKey: savedDecisionApiKey.length > 0,
            apiKeyPreview: savedDecisionApiKey ? maskKey(savedDecisionApiKey) : '',
          },
        }
        return { ok: true, value: buildSettingsResponse() }
      }
      case 'settings.testDecision':
        return {
          ok: true,
          value: {
            ok: true,
            latencyMs: 386,
            endpoint: 'https://gemini-proxy.example.com/v1beta/decisions',
            model: 'gemini-decision-2',
            probability: 0.996,
            inheritedEmbedding: true,
            message: 'Connected (inherited Gemini route, gemini-decision-2, p=0.996 in 386ms)',
          },
        }
      case 'settings.listHttpModels':
        return {
          ok: true,
          value: {
            ok: true,
            latencyMs: 42,
            endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
            models: [
              { provider: 'http', providerName: 'Gemini API (HTTP)', id: 'gemini-3.8-flash', name: 'gemini-3.8-flash' },
              { provider: 'http', providerName: 'Gemini API (HTTP)', id: 'gemini-4-hydrogen', name: 'gemini-4-hydrogen' },
            ],
            message: 'Fetched 2 model(s) from Gemini API (HTTP) (42ms)',
          },
        }
      default:
        return { ok: false, error: { code: 'unknown', message: `Unhandled op ${op}` } }
    }
  }

  return {
    api: new MagicMemoryApi(transport),
    calls,
    memories,
    getSettings: () => settings,
  }
}

describe('@magic-memory/ui - MemoryPanel 4-Tab Flow, Transports & Multi-Host Theme', () => {
  it('drives all 4 tabs interactively including native select, Ops (Dreamer+Queue+Snapshots+Export), and slimmed Settings', async () => {
    const backend = createMockBackend()

    render(
      React.createElement(MemoryPanel, {
        api: backend.api,
        sessionId: 'sess-ui-1',
        variant: 'sidebar',
        headerActions: React.createElement('button', { type: 'button', 'data-testid': 'injected-action' }, 'Extra'),
      }),
    )

    // Verify 4 tabs and headerActions injection
    expect(screen.getAllByRole('tab')).toHaveLength(4)
    expect(screen.getByTestId('injected-action')).toBeTruthy()

    // Tab 1: Memories loads existing memory with AGY harness badge, uses native <select>, creates new memory
    await waitFor(() => {
      expect(screen.getByText(/pluggable MagicMemoryTransport/)).toBeTruthy()
    })
    expect(screen.getByText('AGY')).toBeTruthy()

    const projectSelect = screen.getByRole('combobox', { name: 'Project' }) as HTMLSelectElement
    expect(projectSelect.tagName).toBe('SELECT')
    fireEvent.change(projectSelect, { target: { value: 'proj-ui' } })

    fireEvent.click(screen.getByRole('button', { name: /\+ New Memory/i }))
    const categorySelect = screen.getByLabelText('Category') as HTMLSelectElement
    expect(categorySelect.tagName).toBe('SELECT')
    fireEvent.change(categorySelect, { target: { value: 'CONSTRAINTS' } })
    fireEvent.change(screen.getByLabelText('Content'), {
      target: { value: 'Always run pnpm run build before packaging.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(screen.getByText('Always run pnpm run build before packaging.')).toBeTruthy()
    })
    expect(backend.memories).toHaveLength(2)
    expect(backend.memories[1]?.category).toBe('CONSTRAINTS')

    // Tab 2: Episodes with DSH harness badge and cooling episode status (no Notes)
    fireEvent.click(screen.getByRole('tab', { name: /Episodes/i }))
    await waitFor(() => {
      expect(screen.getByText('Added Shared Multi-Host Memory Panel')).toBeTruthy()
    })
    expect(screen.getByText('DSH')).toBeTruthy()
    expect(screen.getByText('Cooling')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Add Note/i })).toBeNull()

    // Tab 3: Ops (merged Dreamer + Queue + WAL Snapshots + Doctor + Inline Export)
    fireEvent.click(screen.getByRole('tab', { name: /Ops/i }))
    await waitFor(() => {
      expect(screen.getByText('housekeep')).toBeTruthy()
      expect(screen.getByText('curate')).toBeTruthy()
      expect(screen.getByTestId('magic-memory-queue-card')).toBeTruthy()
      expect(screen.getByText('snapshot-20261124-020000-manual.db')).toBeTruthy()
    })
    expect(screen.getByText(/KV Cache 90% defer/i)).toBeTruthy()

    // Decision 2 Telemetry card stays hidden when mode='off' and 0 events
    expect(screen.queryByTestId('magic-memory-decision-stats-card')).toBeNull()

    // Requeue failed turns
    fireEvent.click(screen.getByRole('button', { name: 'Requeue Failed' }))
    await waitFor(() => {
      expect(screen.getByText(/Requeued 2 failed turn/i)).toBeTruthy()
    })

    // Process queue now
    fireEvent.click(screen.getByRole('button', { name: 'Process Queue Now' }))
    await waitFor(() => {
      expect(screen.getByText(/Queue processed \(4 processed, 0 failed\)/i)).toBeTruthy()
    })
    expect(backend.calls.some(c => c.op === 'queue.process' && c.payload['force'] === true)).toBe(true)

    // Create WAL snapshot
    fireEvent.click(screen.getByRole('button', { name: 'Create Snapshot' }))
    await waitFor(() => {
      expect(screen.getByText(/Created WAL snapshot snapshot-20261124-023000-manual\.db/i)).toBeTruthy()
    })

    // Guarded 2-step restore confirmation: clicking Restore must NOT immediately call snapshots.restore
    const restoreButtons = screen.getAllByRole('button', { name: 'Restore' })
    fireEvent.click(restoreButtons[0]!)
    expect(backend.calls.some(c => c.op === 'snapshots.restore')).toBe(false)
    expect(screen.getByText(/pre_restore safety backup/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))
    await waitFor(() => {
      expect(screen.getByText(/Restored snapshot/i)).toBeTruthy()
    })
    expect(backend.calls.some(c => c.op === 'snapshots.restore')).toBe(true)

    // Doctor + Inline Export Markdown + Sandboxed download graceful degradation
    fireEvent.click(screen.getByRole('button', { name: 'Run Doctor' }))
    await waitFor(() => {
      expect(screen.getByText(/Database healthy/i)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Export Markdown' }))
    await waitFor(() => {
      expect(screen.getByDisplayValue(/# Magic Memory Export/)).toBeTruthy()
    })

    // In jsdom URL.createObjectURL is unavailable, so Download shows the sandbox fallback notice inline
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => {
      expect(screen.getByText(/Direct download is blocked/i)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    // Tab 4: Settings - unified Background LLM + Automation + Embedding (no cockpit knobs!)
    fireEvent.click(screen.getByRole('tab', { name: /Settings/i }))
    await waitFor(() => {
      expect(screen.getByTestId('magic-memory-settings')).toBeTruthy()
      expect(screen.getByTestId('magic-memory-http-llm-settings')).toBeTruthy()
    })

    // Legacy cockpit knobs are gone; core token budgets are top-level while low-level tuning stays inside <details>
    expect(screen.queryByLabelText(/separate model for Dreamer/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Hydrogen/i })).toBeNull()
    const coreBudgets = screen.getByTestId('settings-core-budgets')
    expect(coreBudgets.querySelector('#dmm-baseline-budget')).not.toBeNull()
    expect(coreBudgets.querySelector('#dmm-user-profile-budget')).not.toBeNull()
    const advancedAutomation = screen.getByTestId('settings-advanced-automation') as HTMLDetailsElement
    expect(advancedAutomation.open).toBe(false)
    expect(advancedAutomation.querySelector('#dmm-baseline-budget')).toBeNull()
    expect(advancedAutomation.querySelector('#dmm-autosearch-threshold')).not.toBeNull()

    // Native <select> with <optgroup> for Host model route
    const hostModelSelect = screen.getByLabelText('Host Model Route') as HTMLSelectElement
    expect(hostModelSelect.tagName).toBe('SELECT')
    expect(hostModelSelect.querySelector('optgroup[label="DeepSeek"]')).not.toBeNull()

    // Configure HTTP LLM preset + Fetch Models + HTTP Only
    fireEvent.click(screen.getByRole('button', { name: 'Gemini API' }))
    expect((screen.getByLabelText('HTTP LLM Base URL / Endpoint') as HTMLInputElement).value).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    )
    expect((screen.getByLabelText('HTTP LLM Env Variable') as HTMLInputElement).value).toBe('GEMINI_API_KEY')

    fireEvent.click(screen.getByRole('button', { name: 'Fetch Models' }))
    await waitFor(() => {
      expect(screen.getByText(/Fetched 2 model\(s\)/i)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'HTTP Only' }))
    fireEvent.change(screen.getByLabelText('HTTP LLM Base URL / Endpoint'), {
      target: { value: 'https://api.deepseek.com/v1' },
    })
    fireEvent.change(screen.getByLabelText('HTTP LLM Model'), {
      target: { value: 'deepseek-chat' },
    })
    fireEvent.change(screen.getByLabelText('HTTP LLM API Key'), {
      target: { value: 'sk-llm-secret-1234' },
    })
    fireEvent.change(screen.getByLabelText('HTTP LLM Env Variable'), {
      target: { value: 'DEEPSEEK_API_KEY' },
    })

    // Auto-search threshold & max hints
    fireEvent.change(screen.getByLabelText(/Score Threshold/i), { target: { value: '0.65' } })
    fireEvent.change(screen.getByLabelText(/Max Recall Hints/i), { target: { value: '5' } })

    // Configure Embedding
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI-Compatible API' }))
    fireEvent.change(screen.getByLabelText('API Base URL / Endpoint'), {
      target: { value: 'https://api.example.com/v1' },
    })
    fireEvent.change(screen.getByLabelText('Embedding Model'), {
      target: { value: 'BAAI/bge-m3' },
    })
    fireEvent.change(screen.getByLabelText('API Key'), {
      target: { value: 'sk-test-secret-9876' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => {
      expect(screen.getByText(/Magic Memory settings saved/i)).toBeTruthy()
    })

    // Verify save sends ONLY managed fields (never clobbering unshown config fields!)
    const updateCall = backend.calls.filter(c => c.op === 'settings.update').pop()
    const sentPatch = updateCall?.payload['patch'] as Record<string, unknown>
    expect(sentPatch['injectOnStart']).toBeUndefined()
    expect(sentPatch['baselineBudgetTokens']).toBeUndefined()
    expect((sentPatch['llm'] as Record<string, unknown>)['timeoutMs']).toBeUndefined()
    expect((sentPatch['llm'] as Record<string, unknown>)['acpBinaryPath']).toBeUndefined()
    expect((sentPatch['embedding'] as Record<string, unknown>)['timeoutMs']).toBeUndefined()

    const savedSettings = backend.getSettings()
    expect(savedSettings.autoSearch.scoreThreshold).toBe(0.65)
    expect(savedSettings.autoSearch.maxHints).toBe(5)
    expect(savedSettings.llm?.mode).toBe('http-only')
    expect(savedSettings.llm?.endpoint).toBe('https://api.deepseek.com/v1')
    expect(savedSettings.llm?.model).toBe('deepseek-chat')
    expect(savedSettings.llm?.apiKeyEnv).toBe('DEEPSEEK_API_KEY')
    expect(savedSettings.llm?.hasApiKey).toBe(true)
    expect(savedSettings.llm?.apiKeyPreview).toBe('sk-l\u2022\u2022\u2022\u20221234')
    expect(savedSettings.llm?.acpBinaryPath).toBe('/custom/agy')

    expect(savedSettings.embedding.provider).toBe('openai-compatible')
    expect(savedSettings.embedding.endpoint).toBe('https://api.example.com/v1')
    expect(savedSettings.embedding.model).toBe('BAAI/bge-m3')
    expect(savedSettings.embedding.hasApiKey).toBe(true)
    expect(savedSettings.embedding.apiKeyPreview).toBe('sk-t\u2022\u2022\u2022\u20229876')

    // Configure Decision 2 card: switch to Shadow, test connectivity, and save
    expect(screen.getByTestId('magic-memory-decision-settings')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Shadow' }))
    expect(screen.getByText(/decision-events\.jsonl/i)).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/Relevance Threshold/i), { target: { value: '0.7' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test Decision' }))
    await waitFor(() => {
      expect(screen.getByText(/p=0\.996 in 386ms/i)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => {
      expect(backend.getSettings().decision?.mode).toBe('shadow')
    })
    expect(backend.getSettings().decision?.autoSearchThreshold).toBe(0.7)

    // Switch back to Ops tab: Decision 2 Telemetry card is now visible with 24h counters
    fireEvent.click(screen.getByRole('tab', { name: /Ops/i }))
    await waitFor(() => {
      expect(screen.getByTestId('magic-memory-decision-stats-card')).toBeTruthy()
    })
    expect(screen.getByText('12 / 92%')).toBeTruthy()
    expect(screen.getByText('4 / 2')).toBeTruthy()
    expect(screen.getByText('520ms / 1.1s')).toBeTruthy()
    expect(screen.getByText(/18\.4k input tokens/i)).toBeTruthy()
  })

  it('syncs initialProjectId changes via useEffect without unmounting or losing active tab state', async () => {
    const backend = createMockBackend()
    const { rerender } = render(
      React.createElement(MemoryPanel, { api: backend.api, initialProjectId: 'proj-ui', variant: 'sidebar' }),
    )
    await waitFor(() => expect(screen.getByText(/pluggable MagicMemoryTransport/)).toBeTruthy())

    fireEvent.click(screen.getByRole('tab', { name: /Ops/i }))
    await waitFor(() => expect(screen.getByTestId('magic-memory-queue-card')).toBeTruthy())

    rerender(React.createElement(MemoryPanel, { api: backend.api, initialProjectId: 'proj-next', variant: 'sidebar' }))
    await waitFor(() => {
      expect(backend.calls.some(c => c.op === 'overview' && c.payload['projectId'] === 'proj-next')).toBe(true)
    })
    // Active tab stayed on Ops (no remount reset to Memories)
    expect(screen.getByRole('tab', { name: /Ops/i }).getAttribute('aria-selected')).toBe('true')
  })

  it('enforces max-3 in-flight concurrency queue and abort handling in createMcpAppTransport', async () => {
    let activeCalls = 0
    let maxObservedActive = 0
    const deferredResolvers: Array<{ op: string; resolve: () => void }> = []

    const mockApp: McpAppLike = {
      callServerTool: ({ name, arguments: args }) => {
        expect(name).toBe('magic_memory_rpc')
        activeCalls += 1
        maxObservedActive = Math.max(maxObservedActive, activeCalls)
        const op = String(args?.['op'] ?? '')
        return new Promise(resolve => {
          deferredResolvers.push({
            op,
            resolve: () => {
              activeCalls -= 1
              if (op === 'op-2') {
                resolve({ content: [{ type: 'text', text: JSON.stringify({ ok: true, value: { op } }) }] })
              } else {
                resolve({ structuredContent: { ok: true, value: { op } } })
              }
            },
          })
        })
      },
    }

    const transport = createMcpAppTransport(mockApp)
    const queuedAbort = new AbortController()
    const promises = [
      transport('op-1', {}),
      transport('op-2', {}),
      transport('op-3', {}),
      transport('op-4', {}, queuedAbort.signal),
      transport('op-5', {}),
      transport('op-6', {}),
    ]

    await Promise.resolve()
    expect(activeCalls).toBe(3)
    expect(maxObservedActive).toBe(3)
    expect(deferredResolvers).toHaveLength(3)

    queuedAbort.abort()
    await expect(promises[3]).rejects.toThrow()

    while (deferredResolvers.length > 0) {
      deferredResolvers.shift()!.resolve()
      await new Promise(r => setTimeout(r, 0))
    }

    const results = await Promise.all([promises[0], promises[1], promises[2], promises[4], promises[5]])
    expect(maxObservedActive).toBe(3)
    expect(results.every(r => r.ok)).toBe(true)
    expect(results.map(r => (r.ok ? (r.value as { op: string }).op : null))).toEqual([
      'op-1',
      'op-2',
      'op-3',
      'op-5',
      'op-6',
    ])
  })

  it('sends optional Bearer token header in createFetchTransport only when provided', async () => {
    const recordedHeaders: Array<Record<string, string>> = []
    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      recordedHeaders.push((init?.headers ?? {}) as Record<string, string>)
      return new Response(JSON.stringify({ ok: true, value: { ping: true } }), { status: 200 })
    }) as typeof fetch

    const dshTransport = createFetchTransport(mockFetch, './api/dsh-magic-memory')
    const daemonTransport = createFetchTransport(mockFetch, '/api/magic-memory', 'secret-daemon-token')

    await dshTransport('doctor', {})
    await daemonTransport('doctor', {})

    expect(recordedHeaders[0]).toEqual({ 'content-type': 'application/json' })
    expect(recordedHeaders[1]).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer secret-daemon-token',
    })
  })

  it('parses server JSON error.message and triggers onUnauthorized on HTTP 401 in createFetchTransport', async () => {
    const onUnauthorized = vi.fn()
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'unauth') {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'auth/unauthorized', message: 'Unauthorized: valid Bearer token required' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      }
      if (body.op === 'bad-json') {
        return new Response('Gateway Timeout', { status: 504 })
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'magic-memory/forbidden', message: 'Admin RPC disabled' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const transport = createFetchTransport(mockFetch, '/api/magic-memory', 'expired-tok', onUnauthorized)

    const unauthRes = await transport('unauth', {})
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(unauthRes).toEqual({
      ok: false,
      error: { code: 'auth/unauthorized', message: 'Unauthorized: valid Bearer token required' },
    })

    const forbiddenRes = await transport('forbidden', {})
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(forbiddenRes).toEqual({
      ok: false,
      error: { code: 'magic-memory/forbidden', message: 'Admin RPC disabled' },
    })

    const nonJsonRes = await transport('bad-json', {})
    expect(nonJsonRes.ok).toBe(false)
    if (!nonJsonRes.ok) {
      expect(nonJsonRes.error.code).toBe('http/504')
      expect(nonJsonRes.error.message).toContain('HTTP 504')
    }
  })

  it('supports History modal with actor model tag, red/green diff, revert, superseded unmerge, and conflict resolution', async () => {
    const now = Date.now()
    const project: ProjectRecord = {
      projectId: 'proj-trust',
      displayName: 'Trust Repo',
      canonicalRoot: '/trust-repo',
      lastActiveAt: now,
      createdAt: now - 100_000,
    }

    const memories: MemoryRecord[] = [
      {
        id: 10,
        projectId: project.projectId,
        category: 'CONFIG_VALUES',
        content: 'Default API port is 9090 in production.',
        contentHash: 'h-10',
        importance: 80,
        scope: 'project',
        status: 'active',
        sourceKind: 'dreamer',
        sourceSessionId: 'sess-t1',
        sourceHarness: 'agy',
        backingFiles: ['src/config.ts'],
        mappingOrigin: 'dreamer',
        verificationState: 'conflict',
        lastVerifiedAt: now - 5_000,
        retrievalCount: 4,
        pinned: false,
        supersededById: null,
        conflictWithId: 11,
        conflictReason: 'Contradicts port 8080 configured in #11',
        createdAt: now - 80_000,
        updatedAt: now - 2_000,
      },
      {
        id: 11,
        projectId: project.projectId,
        category: 'CONFIG_VALUES',
        content: 'Default API port is 8080 in production.',
        contentHash: 'h-11',
        importance: 75,
        scope: 'project',
        status: 'active',
        sourceKind: 'user',
        sourceSessionId: 'sess-t1',
        sourceHarness: 'dsh',
        backingFiles: [],
        mappingOrigin: 'unmapped',
        verificationState: 'verified',
        lastVerifiedAt: now - 10_000,
        retrievalCount: 2,
        pinned: false,
        supersededById: null,
        conflictWithId: null,
        conflictReason: null,
        createdAt: now - 90_000,
        updatedAt: now - 10_000,
      },
      {
        id: 12,
        projectId: project.projectId,
        category: 'PROJECT_RULES',
        content: 'Legacy rule merged into #10.',
        contentHash: 'h-12',
        importance: 60,
        scope: 'project',
        status: 'superseded',
        sourceKind: 'agent',
        sourceSessionId: 'sess-t1',
        sourceHarness: 'mcp',
        backingFiles: [],
        mappingOrigin: 'unmapped',
        verificationState: 'verified',
        lastVerifiedAt: now - 30_000,
        retrievalCount: 1,
        pinned: false,
        supersededById: 10,
        conflictWithId: null,
        conflictReason: null,
        createdAt: now - 95_000,
        updatedAt: now - 15_000,
      },
    ]

    const revisionsByMem = new Map<number, MemoryRevisionRecord[]>([
      [
        10,
        [
          {
            id: 202,
            memoryId: 10,
            projectId: project.projectId,
            version: 2,
            op: 'update',
            prevContent: 'Default API port is 8080 in production.',
            nextContent: 'Default API port is 9090 in production.',
            prevCategory: 'CONFIG_VALUES',
            nextCategory: 'CONFIG_VALUES',
            prevImportance: 70,
            nextImportance: 80,
            prevPinned: false,
            nextPinned: false,
            prevStatus: 'active',
            nextStatus: 'active',
            actorKind: 'dreamer',
            actorHarness: 'agy',
            actorModel: 'agy-acp/gemini-helium-high',
            sessionId: null,
            dreamRunId: 7,
            sourceIds: [12],
            reason: 'Dreamer audit updated port after reading config diff',
            createdAt: now - 2_000,
          },
          {
            id: 201,
            memoryId: 10,
            projectId: project.projectId,
            version: 1,
            op: 'create',
            prevContent: null,
            nextContent: 'Default API port is 8080 in production.',
            prevCategory: null,
            nextCategory: 'CONFIG_VALUES',
            prevImportance: null,
            nextImportance: 70,
            prevPinned: null,
            nextPinned: false,
            prevStatus: null,
            nextStatus: 'active',
            actorKind: 'user',
            actorHarness: 'dsh',
            actorModel: null,
            sessionId: 'sess-t1',
            dreamRunId: null,
            sourceIds: [],
            reason: 'Initial rule creation',
            createdAt: now - 80_000,
          },
        ],
      ],
    ])

    const calls: Array<{ op: string; payload: Record<string, unknown> }> = []
    let nextRevisionId = 203

    const transport: MagicMemoryTransport = async (op, payload) => {
      calls.push({ op, payload })
      switch (op) {
        case 'overview':
          return {
            ok: true,
            value: {
              overview: {
                project,
                countsByCategory: {
                  PROJECT_RULES: 0,
                  ARCHITECTURE: 0,
                  CONSTRAINTS: 0,
                  CONFIG_VALUES: 2,
                  NAMING: 0,
                  USER_PROFILE: 0,
                },
                activeMemoryCount: memories.filter(m => m.status === 'active').length,
                archivedMemoryCount: memories.filter(m => m.status === 'archived').length,
                globalProfileCount: 0,
                episodeCount: 0,
                embeddingProvider: 'off',
                embeddedMemoryCount: 0,
                dbPath: '/tmp/trust.db',
                dbSizeBytes: 32768,
                schemaVersion: 5,
                session: null,
                dreamerEnabled: true,
                dreamerTasks: [],
                recentDreamRuns: [],
              } satisfies MagicMemoryOverview,
              projects: [project],
            },
          }
        case 'memories.list': {
          const statusFilter = payload['status'] as string | undefined
          const verifyFilter = payload['verificationState'] as string | undefined
          const filtered = memories.filter(m => {
            if (statusFilter && statusFilter !== 'all' && m.status !== statusFilter) return false
            if (verifyFilter === 'needs_review') {
              return m.verificationState === 'conflict' || m.verificationState === 'stale'
            }
            if (verifyFilter && m.verificationState !== verifyFilter) return false
            return true
          })
          return { ok: true, value: { projectId: project.projectId, memories: filtered } }
        }
        case 'memories.history': {
          const id = Number(payload['id'])
          const mem = memories.find(m => m.id === id)
          if (!mem) return { ok: false, error: { code: 'not_found', message: 'Not found' } }
          const resp: MemoryHistoryResponse = {
            memory: mem,
            revisions: revisionsByMem.get(id) ?? [],
            supersededSources: memories.filter(m => m.supersededById === id),
            supersededBy: mem.supersededById ? (memories.find(m => m.id === mem.supersededById) ?? null) : null,
            conflictCounterpart: mem.conflictWithId ? (memories.find(m => m.id === mem.conflictWithId) ?? null) : null,
          }
          return { ok: true, value: resp }
        }
        case 'memories.revert': {
          const id = Number(payload['id'])
          const revId = Number(payload['revisionId'])
          const target = payload['target'] === 'before' ? 'before' : 'after'
          const idx = memories.findIndex(m => m.id === id)
          const rev = (revisionsByMem.get(id) ?? []).find(r => r.id === revId)
          if (idx < 0 || !rev) return { ok: false, error: { code: 'not_found', message: 'Revision not found' } }
          const restoredContent = target === 'before' ? (rev.prevContent ?? memories[idx]!.content) : (rev.nextContent ?? memories[idx]!.content)
          const updated: MemoryRecord = { ...memories[idx]!, content: restoredContent, updatedAt: Date.now() }
          memories[idx] = updated
          const existingRevs = revisionsByMem.get(id) ?? []
          revisionsByMem.set(id, [
            {
              id: nextRevisionId++,
              memoryId: id,
              projectId: project.projectId,
              version: existingRevs.length + 1,
              op: 'revert',
              prevContent: rev.nextContent,
              nextContent: restoredContent,
              prevCategory: updated.category,
              nextCategory: updated.category,
              prevImportance: updated.importance,
              nextImportance: updated.importance,
              prevPinned: updated.pinned,
              nextPinned: updated.pinned,
              prevStatus: updated.status,
              nextStatus: updated.status,
              actorKind: 'user',
              actorHarness: 'mcp',
              actorModel: null,
              sessionId: null,
              dreamRunId: null,
              sourceIds: [],
              reason: `Reverted to v${rev.version}`,
              createdAt: Date.now(),
            },
            ...existingRevs,
          ])
          return { ok: true, value: { memory: updated } }
        }
        case 'memories.unmerge': {
          const id = Number(payload['id'])
          const idx = memories.findIndex(m => m.id === id)
          if (idx < 0) return { ok: false, error: { code: 'not_found', message: 'Not found' } }
          const updated: MemoryRecord = { ...memories[idx]!, status: 'active', supersededById: null, updatedAt: Date.now() }
          memories[idx] = updated
          return { ok: true, value: { memory: updated } }
        }
        case 'memories.resolveConflict': {
          const id = Number(payload['id'])
          const resolution = payload['resolution'] as ConflictResolutionAction
          const idx = memories.findIndex(m => m.id === id)
          if (idx < 0) return { ok: false, error: { code: 'not_found', message: 'Not found' } }
          const cur = memories[idx]!
          const counterpartIdx = cur.conflictWithId ? memories.findIndex(m => m.id === cur.conflictWithId) : -1
          const nextCur: MemoryRecord = {
            ...cur,
            status: resolution === 'archive_current' || resolution === 'keep_counterpart' ? 'archived' : 'active',
            verificationState: 'verified',
            conflictWithId: null,
            conflictReason: null,
          }
          memories[idx] = nextCur
          let counterpart: MemoryRecord | null = null
          if (counterpartIdx >= 0) {
            const cp = memories[counterpartIdx]!
            counterpart = {
              ...cp,
              status: resolution === 'keep_current' ? 'archived' : cp.status,
              verificationState: 'verified',
              conflictWithId: null,
              conflictReason: null,
            }
            memories[counterpartIdx] = counterpart
          }
          return { ok: true, value: { memory: nextCur, counterpart } }
        }
        default:
          return { ok: false, error: { code: 'unknown', message: `Unhandled op ${op}` } }
      }
    }

    render(React.createElement(MemoryPanel, { api: new MagicMemoryApi(transport), variant: 'page' }))

    // Needs Review toggle displays count badge = 1 and filters down to conflict memory #10
    await waitFor(() => {
      expect(screen.getByTestId('needs-review-count').textContent).toBe('1')
      expect(screen.getByTestId('memory-conflict-bar-10')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('needs-review-toggle'))
    await waitFor(() => {
      expect(calls.some(c => c.op === 'memories.list' && c.payload['verificationState'] === 'needs_review')).toBe(true)
      expect(screen.queryByText(/Default API port is 8080/)).toBeNull()
    })
    expect(screen.getByText(/Contradicts port 8080 configured in #11/)).toBeTruthy()

    // Open History modal and verify actor model tag, red/green diff, side-by-side conflict compare, and Undo revert
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    await waitFor(() => {
      expect(screen.getByTestId('memory-history-modal')).toBeTruthy()
      expect(screen.getByTestId('revision-actor-model').textContent).toBe('agy-acp/gemini-helium-high')
      expect(screen.getByTestId('history-conflict-compare')).toBeTruthy()
    })

    const modal = screen.getByTestId('memory-history-modal')
    expect(modal.querySelector('del.dmm-diff-del')?.textContent).toContain('8080')
    expect(modal.querySelector('ins.dmm-diff-add')?.textContent).toContain('9090')

    // Click Undo This Change (target='before') on v2 revision
    fireEvent.click(screen.getByRole('button', { name: /Undo This Change/i }))
    await waitFor(() => {
      expect(
        calls.some(
          c => c.op === 'memories.revert' && c.payload['id'] === 10 && c.payload['revisionId'] === 202 && c.payload['target'] === 'before',
        ),
      ).toBe(true)
      expect(screen.getByTestId('memory-revision-v3')).toBeTruthy()
    })

    // Click Restore This Version (target='after') on v1 revision
    const v1Card = screen.getByTestId('memory-revision-v1')
    const restoreBtn = Array.from(v1Card.querySelectorAll('button')).find(b => /Restore This Version/i.test(b.textContent ?? ''))
    expect(restoreBtn).toBeTruthy()
    fireEvent.click(restoreBtn!)
    await waitFor(() => {
      expect(
        calls.some(
          c => c.op === 'memories.revert' && c.payload['id'] === 10 && c.payload['revisionId'] === 201 && c.payload['target'] === 'after',
        ),
      ).toBe(true)
    })

    // Close modal with Escape key
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('memory-history-modal')).toBeNull()
    })

    // Resolve conflict directly from the card alert bar with Keep This (keep_current)
    fireEvent.click(screen.getByRole('button', { name: 'Keep This' }))
    await waitFor(() => {
      expect(
        calls.some(
          c => c.op === 'memories.resolveConflict' && c.payload['id'] === 10 && c.payload['resolution'] === 'keep_current',
        ),
      ).toBe(true)
      expect(screen.getByTestId('needs-review-count').textContent).toBe('0')
    })

    // Switch status Segmented to Superseded and unmerge #12
    fireEvent.click(screen.getByRole('button', { name: 'Superseded' }))
    await waitFor(() => {
      expect(screen.getByText('Legacy rule merged into #10.')).toBeTruthy()
      expect(screen.getByText('Superseded by #10')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Unmerge' }))
    await waitFor(() => {
      expect(calls.some(c => c.op === 'memories.unmerge' && c.payload['id'] === 12)).toBe(true)
      expect(screen.getByText(/Unmerged memory #12 back to active/i)).toBeTruthy()
    })
  })

  it('protects unsaved SettingsTab draft from refreshToken overwrite, preserves independent Dreamer/Audit provider routes, and validates numeric inputs', async () => {
    const project: ProjectRecord = {
      projectId: 'proj-settings',
      displayName: 'Settings Repo',
      canonicalRoot: '/settings-repo',
      lastActiveAt: Date.now(),
      createdAt: Date.now(),
    }

    let settings: MagicMemorySettingsPayload = {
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
        acpBinaryPath: '',
        acpModel: 'gemini-helium-low',
      },
      embedding: {
        provider: 'gemini',
        endpoint: '',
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
        timeoutMs: 1500,
        autoSearchThreshold: 0.65,
        autoSearchGate: true,
        backgroundGate: true,
      },
    }

    const calls: Array<{ op: string; payload: Record<string, unknown> }> = []
    let nextRevisionId = 203
    let settingsGetCount = 0

    const buildSettings = (): SettingsGetResponse => ({
      settings,
      availableModels: [
        { provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { provider: 'openai', providerName: 'OpenAI', id: 'o3-mini', name: 'OpenAI o3-mini' },
        { provider: 'agy-acp', providerName: 'Antigravity ACP', id: 'gemini-helium-high', name: 'Gemini Helium High' },
      ],
      resolvedExtractorRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      resolvedDreamerRoute: { provider: 'anthropic', model: 'claude-3-5-haiku' },
      resolvedAuditRoute: settings.dreamer.auditModel
        ? { provider: settings.dreamer.auditProvider || 'deepseek', model: settings.dreamer.auditModel }
        : { provider: 'anthropic', model: 'claude-3-5-haiku' },
      hasEnvEmbeddingKey: true,
      hasEnvDecisionKey: false,
      decisionInheritsEmbedding: true,
      hasEnvLlmKey: false,
      dbPath: '/tmp/settings.db',
    })

    const transport: MagicMemoryTransport = async (op, payload) => {
      calls.push({ op, payload })
      switch (op) {
        case 'overview':
          return {
            ok: true,
            value: {
              overview: {
                project,
                countsByCategory: {
                  PROJECT_RULES: 0, ARCHITECTURE: 0, CONSTRAINTS: 0, CONFIG_VALUES: 0, NAMING: 0, USER_PROFILE: 0,
                },
                activeMemoryCount: 0,
                archivedMemoryCount: 0,
                globalProfileCount: 0,
                episodeCount: 0,
                embeddingProvider: settings.embedding.provider,
                embeddedMemoryCount: 0,
                dbPath: '/tmp/settings.db',
                dbSizeBytes: 32768,
                schemaVersion: 5,
                session: null,
                dreamerEnabled: true,
                dreamerTasks: [],
                recentDreamRuns: [],
              } satisfies MagicMemoryOverview,
              projects: [project],
            },
          }
        case 'memories.list':
          return { ok: true, value: { projectId: project.projectId, memories: [] } }
        case 'settings.get':
          settingsGetCount += 1
          return { ok: true, value: buildSettings() }
        case 'settings.update': {
          const patch = (payload['patch'] ?? {}) as MagicMemorySettingsPatch
          settings = {
            ...settings,
            enabled: patch.enabled ?? settings.enabled,
            autoSearch: { ...settings.autoSearch, ...(patch.autoSearch ?? {}) },
            extractor: { ...settings.extractor, ...(patch.extractor ?? {}) },
            dreamer: { ...settings.dreamer, ...(patch.dreamer ?? {}) },
            llm: { ...settings.llm!, ...(patch.llm ?? {}) },
            embedding: { ...settings.embedding, ...(patch.embedding ?? {}) },
            decision: { ...settings.decision!, ...(patch.decision ?? {}) },
          }
          return { ok: true, value: buildSettings() }
        }
        default:
          return { ok: false, error: { code: 'unknown', message: `Unhandled op ${op}` } }
      }
    }

    render(React.createElement(MemoryPanel, { api: new MagicMemoryApi(transport), variant: 'page' }))

    fireEvent.click(screen.getByRole('tab', { name: /Settings/i }))
    await waitFor(() => {
      expect(screen.getByTestId('magic-memory-settings')).toBeTruthy()
    })

    // Server-provided decisionInheritsEmbedding=true is honored even when embeddingEndpoint is empty
    expect(screen.getByText(/Inheriting Gemini Embedding route and key/i)).toBeTruthy()

    // Edit HTTP LLM model (making draft dirty), then simulate concurrent server update + Refresh click
    const llmModelInput = screen.getByLabelText('HTTP LLM Model') as HTMLInputElement
    fireEvent.change(llmModelInput, { target: { value: 'my-unsaved-draft-model' } })
    expect(llmModelInput.value).toBe('my-unsaved-draft-model')

    settings = { ...settings, llm: { ...settings.llm!, model: 'server-changed-model' } }
    const countBeforeRefresh = settingsGetCount
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(settingsGetCount).toBeGreaterThan(countBeforeRefresh)
      expect(screen.getByTestId('settings-server-changed-banner')).toBeTruthy()
    })
    // User draft MUST NOT be silently overwritten!
    expect((screen.getByLabelText('HTTP LLM Model') as HTMLInputElement).value).toBe('my-unsaved-draft-model')

    // Numeric validation blocks save when invalid/out-of-range value is entered
    const hintsInput = screen.getByLabelText(/Max Recall Hints/i) as HTMLInputElement
    fireEvent.change(hintsInput, { target: { value: '99' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => {
      expect(screen.getByTestId('settings-validation-error')).toBeTruthy()
    })
    expect(calls.some(c => c.op === 'settings.update')).toBe(false)

    // Restore valid numeric input, pick cross-provider Audit model (openai::o3-mini), and save
    fireEvent.change(hintsInput, { target: { value: '6' } })
    const auditSelect = screen.getByLabelText(/Audit Model Override/i) as HTMLSelectElement
    expect(auditSelect.tagName).toBe('SELECT')
    fireEvent.change(auditSelect, { target: { value: 'openai::o3-mini' } })

    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => {
      expect(screen.getByText(/Magic Memory settings saved/i)).toBeTruthy()
    })

    const updateCall = calls.filter(c => c.op === 'settings.update').pop()
    const sentPatch = updateCall?.payload['patch'] as MagicMemorySettingsPatch
    // Audit provider accurately resolves to 'openai' (NOT extractor's 'deepseek')
    expect(sentPatch.dreamer?.auditProvider).toBe('openai')
    expect(sentPatch.dreamer?.auditModel).toBe('o3-mini')
    // Dreamer's independent provider/model is NOT clobbered by extractor's route
    expect(sentPatch.dreamer?.provider).toBeUndefined()
    expect(sentPatch.dreamer?.model).toBeUndefined()
    expect(settings.dreamer.provider).toBe('anthropic')
    expect(settings.dreamer.model).toBe('claude-3-5-haiku')
    expect(settings.dreamer.auditProvider).toBe('openai')
    expect(settings.dreamer.auditModel).toBe('o3-mini')
    expect(settings.autoSearch.maxHints).toBe(6)
    expect(screen.queryByTestId('settings-server-changed-banner')).toBeNull()

    // Verify manual Reload Server Settings button applies latest server values when user opts in
    fireEvent.change(screen.getByLabelText('HTTP LLM Model'), { target: { value: 'another-dirty-draft' } })
    settings = { ...settings, llm: { ...settings.llm!, model: 'reloaded-from-server-model' } }
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(screen.getByTestId('settings-server-changed-banner')).toBeTruthy()
    })
    expect((screen.getByLabelText('HTTP LLM Model') as HTMLInputElement).value).toBe('another-dirty-draft')
    const reloadButtons = screen.getAllByRole('button', { name: 'Reload Server Settings' })
    fireEvent.click(reloadButtons[0]!)
    await waitFor(() => {
      expect((screen.getByLabelText('HTTP LLM Model') as HTMLInputElement).value).toBe('reloaded-from-server-model')
      expect(screen.queryByTestId('settings-server-changed-banner')).toBeNull()
    })
  })

  it('injects 3-host light/dark CSS tokens cleanly into Document and ShadowRoot with zero unaliased --dsw-* usages', () => {
    ensureMagicMemoryStyles()
    const headStyle = document.getElementById('magic-memory-styles')
    expect(headStyle).not.toBeNull()
    expect(headStyle?.getAttribute('data-plugin')).toBe('magic-memory')

    // ShadowRoot injection support
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    ensureMagicMemoryStyles(shadow)
    const shadowStyle = shadow.querySelector('#magic-memory-styles')
    expect(shadowStyle).not.toBeNull()
    expect(shadowStyle?.getAttribute('data-plugin')).toBe('magic-memory')

    // All 4 host dark-mode selectors exist
    expect(MAGIC_MEMORY_CSS).toContain('body[data-ds-dark-theme]')
    expect(MAGIC_MEMORY_CSS).toContain(':root[data-theme="dark"]')
    expect(MAGIC_MEMORY_CSS).toContain('html.dark')
    expect(MAGIC_MEMORY_CSS).toContain('[data-dmm-theme="dark"]')

    // AGY MCP App host variables mapped in the 3-tier cascade
    for (const hostVar of [
      '--color-background-primary',
      '--color-background-secondary',
      '--color-background-tertiary',
      '--color-text-primary',
      '--color-text-secondary',
      '--color-text-tertiary',
      '--color-border-primary',
      '--color-border-secondary',
      '--color-ring-primary',
      '--font-sans',
    ]) {
      expect(MAGIC_MEMORY_CSS).toContain(hostVar)
    }

    // Dark-theme tokens include all required --dmm-* overrides
    const darkBlockStart = MAGIC_MEMORY_CSS.indexOf(':is(body[data-ds-dark-theme]')
    const darkBlockEnd = MAGIC_MEMORY_CSS.indexOf('color-scheme: dark;', darkBlockStart)
    expect(darkBlockStart).toBeGreaterThan(-1)
    expect(darkBlockEnd).toBeGreaterThan(darkBlockStart)
    const darkBlock = MAGIC_MEMORY_CSS.slice(darkBlockStart, darkBlockEnd)
    for (const token of [
      '--dmm-bg:',
      '--dmm-surface:',
      '--dmm-surface-2:',
      '--dmm-surface-hover:',
      '--dmm-border:',
      '--dmm-border-2:',
      '--dmm-fg:',
      '--dmm-fg-muted:',
      '--dmm-primary:',
      '--dmm-mask:',
      '--dmm-switch-thumb:',
      '--dmm-scrollbar-bg:',
      '--dmm-scrollbar-hover:',
    ]) {
      expect(darkBlock).toContain(token)
    }

    // Collapsed Settings card header removes redundant bottom border
    expect(MAGIC_MEMORY_CSS).toContain('.dmm-settings-head:last-child')
    expect(MAGIC_MEMORY_CSS).toMatch(/\.dmm-settings-head:last-child\s*\{[^}]*border-bottom:\s*none;/)

    // ZERO raw --dsw-* usages outside `--dmm-*: var(--dsw-...)` declarations
    const lines = MAGIC_MEMORY_CSS.split('\n')
    const rawDswLines = lines.filter(line => line.includes('--dsw-') && !/^\s*--dmm-[a-z0-9-]+:/.test(line))
    expect(rawDswLines).toEqual([])
  })

  it('integrates end-to-end with real @magic-memory/core MemoryEngine + dispatchMagicMemoryAction', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'magic-memory-ui-e2e-'))
    const dbPath = join(tempDir, 'memory.db')
    const engine = new MemoryEngine({ dbPath })
    try {
      const proj = engine.upsertProject('proj-live', 'Live Core Repo', tempDir)
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Shared SQLite WAL engine powers DSH, AGY, and Daemon UIs.',
        importance: 88,
        sourceHarness: 'agy',
      })
      engine.turnQueue.enqueueTurn({
        sourceHarness: 'agy',
        projectId: proj.projectId,
        sessionId: 'sess-live-1',
        userPrompt: 'Remember our monorepo layout.',
        assistantResponse: 'Recorded.',
      })

      const liveTransport: MagicMemoryTransport = (op, payload, signal) =>
        dispatchMagicMemoryAction(engine, op, payload, signal ?? new AbortController().signal, {
          defaultHarness: 'mcp',
        })
      const liveApi = new MagicMemoryApi(liveTransport)

      render(React.createElement(MemoryPanel, { api: liveApi, variant: 'page', theme: 'dark' }))

      await waitFor(() => {
        expect(screen.getByText(/Shared SQLite WAL engine powers DSH, AGY, and Daemon UIs/)).toBeTruthy()
      })
      expect(screen.getByText('AGY')).toBeTruthy()
      expect(screen.getByTestId('magic-memory-panel').getAttribute('data-dmm-theme')).toBe('dark')

      // Switch to Ops and verify live WAL snapshot creation & queue pending count
      fireEvent.click(screen.getByRole('tab', { name: /Ops/i }))
      await waitFor(() => {
        expect(screen.getByTestId('magic-memory-queue-card')).toBeTruthy()
      })

      fireEvent.click(screen.getByRole('button', { name: 'Create Snapshot' }))
      await waitFor(() => {
        expect(screen.getByText(/Created WAL snapshot/i)).toBeTruthy()
      })
      expect(engine.snapshots.listSnapshots()).toHaveLength(1)

      // Switch to Settings and persist live Standalone HTTP LLM + Gemini Embedding settings
      fireEvent.click(screen.getByRole('tab', { name: /Settings/i }))
      await waitFor(() => {
        expect(screen.getByTestId('magic-memory-http-llm-settings')).toBeTruthy()
      })
      fireEvent.change(screen.getByLabelText('HTTP LLM Base URL / Endpoint'), {
        target: { value: 'https://api.deepseek.com/v1' },
      })
      fireEvent.change(screen.getByLabelText('HTTP LLM Model'), {
        target: { value: 'deepseek-chat' },
      })

      const embGroup = screen.getByRole('group', { name: 'Embedding Model (Hybrid Semantic Search)' })
      const geminiModeBtn = Array.from(embGroup.querySelectorAll('button')).find(b =>
        /Gemini Native/i.test(b.textContent ?? ''),
      )
      expect(geminiModeBtn).toBeTruthy()
      fireEvent.click(geminiModeBtn!)
      const embPresetBtns = screen.getAllByRole('button', { name: 'Gemini Native' })
      fireEvent.click(embPresetBtns[embPresetBtns.length - 1]!)

      fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
      await waitFor(() => {
        expect(screen.getByText(/Magic Memory settings saved/i)).toBeTruthy()
      })
      expect(engine.getConfig().llm.endpoint).toBe('https://api.deepseek.com/v1')
      expect(engine.getConfig().llm.model).toBe('deepseek-chat')
      expect(engine.getConfig().embedding.provider).toBe('gemini')
      expect(engine.getConfig().embedding.endpoint).toBe('https://generativelanguage.googleapis.com')
      expect(engine.getConfig().embedding.model).toBe('gemini-embedding-2')
    } finally {
      engine.dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('exposes Global User Profile (__global__) in native project selector with global episodes and cross-project search', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'magic-memory-ui-global-'))
    const dbPath = join(tempDir, 'memory.db')
    const engine = new MemoryEngine({ dbPath })
    try {
      const proj = engine.upsertProject('proj-lab', 'ComputeLab', tempDir)
      engine.writeMemory({
        projectId: '__global__',
        scope: 'global',
        category: 'USER_PROFILE',
        content: 'Global rule: keep responses concise and verify before delivery.',
        importance: 90,
        sourceHarness: 'agy',
      })
      engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONSTRAINTS',
        content: 'Batch GPU runner probes fast-fail with GPU_ASSIGN_RETRIES=1.',
        importance: 85,
        sourceHarness: 'agy',
      })
      engine.recordEpisode({
        sessionId: 'sess-global-ep',
        projectId: '__global__',
        sourceHarness: 'agy',
        startSeq: 0,
        endSeq: 2,
        title: 'Weekly environment version audit',
        summary: 'Audited toolchain versions across test workstations in no-project mode.',
        importance: 80,
      })

      const liveTransport: MagicMemoryTransport = (op, payload, signal) =>
        dispatchMagicMemoryAction(engine, op, payload, signal ?? new AbortController().signal, {
          defaultHarness: 'agy',
        })
      const liveApi = new MagicMemoryApi(liveTransport)

      render(React.createElement(MemoryPanel, { api: liveApi, variant: 'page' }))

      await waitFor(() => {
        expect(screen.getByText(/Batch GPU runner probes fast-fail/)).toBeTruthy()
      })

      // Switch native project <select> to Global User Profile (__global__)
      const projectSelect = screen.getByRole('combobox', { name: 'Project' }) as HTMLSelectElement
      fireEvent.change(projectSelect, { target: { value: '__global__' } })

      // Memories tab shows global profile count without double-counting (1, not 2)
      await waitFor(() => {
        const memTab = screen.getByRole('tab', { name: /Memories/i })
        expect(memTab.textContent).toContain('1')
        expect(memTab.textContent).not.toContain('2')
      })

      // Searching while on Global User Profile stays scoped to current project unless All Projects is explicitly selected
      const searchInput = screen.getByLabelText('Search')
      fireEvent.change(searchInput, { target: { value: 'Batch GPU runner' } })
      fireEvent.submit(searchInput.closest('form')!)

      await waitFor(() => {
        expect(screen.queryByTestId('search-all-projects-badge')).toBeNull()
      })

      // Explicitly toggle search scope to All Projects to search across every project and show project badge
      const searchScopeGroup = screen.getByTestId('search-scope-toggle')
      const allProjectsBtn = Array.from(searchScopeGroup.querySelectorAll('button')).find(b =>
        /All Projects/i.test(b.textContent ?? ''),
      )
      expect(allProjectsBtn).toBeTruthy()
      fireEvent.click(allProjectsBtn!)

      await waitFor(() => {
        expect(screen.getByTestId('search-all-projects-badge')).toBeTruthy()
        expect(screen.getByText('ComputeLab', { selector: '.dmm-badge' })).toBeTruthy()
        expect(screen.getByText(/Batch GPU runner probes fast-fail/)).toBeTruthy()
      })

      // Episodes tab shows __global__ episodes
      fireEvent.click(screen.getByRole('tab', { name: /Episodes/i }))
      await waitFor(() => {
        expect(screen.getByText('Weekly environment version audit')).toBeTruthy()
      })

      // Ops tab shows all 3 Dreamer tasks (housekeep, curate, audit) for __global__ as well
      fireEvent.click(screen.getByRole('tab', { name: /Ops/i }))
      await waitFor(() => {
        expect(screen.getByText('housekeep')).toBeTruthy()
        expect(screen.getByText('curate')).toBeTruthy()
        expect(screen.getByText('audit')).toBeTruthy()
      })
      expect(screen.getByRole('button', { name: /Audit All Projects/i })).toBeTruthy()

      // Settings tab exposes Deep Audit Model & Effort controls and uses Gemini Helium default
      fireEvent.click(screen.getByRole('tab', { name: /Settings/i }))
      await waitFor(() => {
        expect(screen.getByTestId('magic-memory-audit-model-settings')).toBeTruthy()
      })
      expect(screen.getByLabelText(/Audit Model Override/i)).toBeTruthy()
      expect(screen.getByRole('switch', { name: /Periodic full per-memory audit/i })).toBeTruthy()

      // Switch to agy-acp and verify default acpModel is gemini-helium-low and saving clears hidden route overrides
      await engine.updateSettings({
        extractor: { provider: 'agy-acp', model: 'gemini-4-hydrogen-low' },
        dreamer: { provider: 'agy-acp', model: 'gemini-4-hydrogen-low' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'AGY ACP' }))
      const acpInput = screen.getByLabelText(/ACP Model/i) as HTMLInputElement
      expect(acpInput.value).toBe('gemini-helium-low')
      expect(acpInput.placeholder).toBe('gemini-helium-low')
      fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
      await waitFor(() => {
        const latest = engine.getConfig()
        expect(latest.llm.mode).toBe('agy-acp')
        expect(latest.llm.acpModel).toBe('gemini-helium-low')
        expect(latest.extractor.model).toBe('')
        expect(latest.dreamer.model).toBe('')
      })
    } finally {
      engine.dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('completes initial mount and manual refresh with zero aborted client requests', async () => {
    const backend = createMockBackend()
    let abortedSignals = 0
    const recordedOps: string[] = []

    const spyTransport: MagicMemoryTransport = async (op, payload, signal) => {
      recordedOps.push(op)
      if (signal) {
        signal.addEventListener('abort', () => { abortedSignals += 1 }, { once: true })
      }
      await new Promise(resolve => setTimeout(resolve, 10))
      return (backend.api as unknown as { transport: MagicMemoryTransport }).transport(op, payload, signal)
    }

    render(React.createElement(MemoryPanel, { api: new MagicMemoryApi(spyTransport), variant: 'page' }))

    await waitFor(() => {
      expect(screen.getByText(/pluggable MagicMemoryTransport/)).toBeTruthy()
    })
    expect(abortedSignals).toBe(0)
    expect(recordedOps.filter(op => op === 'overview')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(recordedOps.filter(op => op === 'overview')).toHaveLength(2)
    })
    expect(abortedSignals).toBe(0)
  })

  it('formats short timestamps by UI locale, strips whitespace noise from computeTokenDiff, and hides conflict bar on archived memories', async () => {
    const sampleTs = Date.UTC(2026, 11, 22, 10, 30)
    const enT = createFallbackTranslator('en')
    const zhT = createFallbackTranslator('zh')
    const enTime = formatShortTime(sampleTs, enT)
    const zhTime = formatShortTime(sampleTs, zhT)
    expect(enTime).not.toMatch(/[\u4e00-\u9fff]/)
    expect(zhTime).toMatch(/[\u4e00-\u9fff]|12/)

    // computeTokenDiff keeps pure/leading/trailing whitespace neutral
    const leadingTrimDiff = computeTokenDiff('Use port 8080 for dev', 'Use port 8080')
    expect(leadingTrimDiff.filter(s => s.type === 'del').map(s => s.text)).toEqual(['for dev'])
    expect(leadingTrimDiff.some(s => s.type !== 'same' && (/^\s|\s$/.test(s.text) || /^\s+$/.test(s.text)))).toBe(false)

    const wsOnlyDiff = computeTokenDiff('  hello  world  ', 'hello world')
    expect(wsOnlyDiff.every(s => s.type === 'same')).toBe(true)

    // Archived memory with verificationState='conflict' must NOT render conflict action bar
    const now = Date.now()
    const project: ProjectRecord = {
      projectId: 'proj-arch',
      displayName: 'Archive Repo',
      canonicalRoot: '/archive',
      lastActiveAt: now,
      createdAt: now,
    }
    const archivedConflictMem: MemoryRecord = {
      id: 41,
      projectId: project.projectId,
      category: 'CONSTRAINTS',
      content: 'Old archived memory that used to conflict.',
      contentHash: 'h-41',
      importance: 70,
      scope: 'project',
      status: 'archived',
      sourceKind: 'dreamer',
      sourceSessionId: null,
      sourceHarness: 'agy',
      backingFiles: [],
      mappingOrigin: 'unmapped',
      verificationState: 'conflict',
      lastVerifiedAt: now,
      retrievalCount: 0,
      pinned: false,
      supersededById: null,
      conflictWithId: 42,
      conflictReason: 'Old conflict reason',
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    }
    const transport: MagicMemoryTransport = async (op, payload) => {
      if (op === 'overview') {
        return {
          ok: true,
          value: {
            overview: {
              project,
              countsByCategory: { PROJECT_RULES: 0, ARCHITECTURE: 0, CONSTRAINTS: 0, CONFIG_VALUES: 0, NAMING: 0, USER_PROFILE: 0 },
              activeMemoryCount: 0,
              archivedMemoryCount: 1,
              globalProfileCount: 0,
              episodeCount: 0,
              embeddingProvider: 'off',
              embeddedMemoryCount: 0,
              dbPath: '/tmp/arch.db',
              dbSizeBytes: 8192,
              schemaVersion: 5,
              session: null,
              dreamerEnabled: true,
              dreamerTasks: [],
              recentDreamRuns: [],
            } satisfies MagicMemoryOverview,
            projects: [project],
          },
        }
      }
      if (op === 'memories.list') {
        return {
          ok: true,
          value: {
            projectId: project.projectId,
            memories: payload['status'] === 'archived' ? [archivedConflictMem] : [],
          },
        }
      }
      return { ok: true, value: {} }
    }

    render(React.createElement(MemoryPanel, { api: new MagicMemoryApi(transport), variant: 'page' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Archived' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }))
    await waitFor(() => {
      expect(screen.getByText('Old archived memory that used to conflict.')).toBeTruthy()
    })
    expect(screen.queryByTestId('memory-conflict-bar-41')).toBeNull()
  })

  it('supports explainable and actionable search hits with score breakdown, history, edit, archive, and explicit scope toggle', async () => {
    const now = Date.now()
    const project: ProjectRecord = {
      projectId: 'proj-s',
      displayName: 'Search Repo',
      canonicalRoot: '/search',
      lastActiveAt: now,
      createdAt: now,
    }
    const memory: MemoryRecord = {
      id: 77,
      projectId: project.projectId,
      category: 'ARCHITECTURE',
      content: 'Use single-writer SQLite WAL daemon for all memory mutations.',
      contentHash: 'h-77',
      importance: 88,
      scope: 'project',
      status: 'active',
      sourceKind: 'user',
      sourceSessionId: 'sess-s',
      sourceHarness: 'agy',
      backingFiles: [],
      mappingOrigin: 'unmapped',
      verificationState: 'verified',
      lastVerifiedAt: now,
      retrievalCount: 5,
      pinned: true,
      supersededById: null,
      createdAt: now - 5000,
      updatedAt: now - 1000,
    }
    const calls: Array<{ op: string; payload: Record<string, unknown> }> = []
    let archived = false

    const transport: MagicMemoryTransport = async (op, payload) => {
      calls.push({ op, payload })
      if (op === 'overview') {
        return {
          ok: true,
          value: {
            overview: {
              project,
              countsByCategory: { PROJECT_RULES: 0, ARCHITECTURE: 1, CONSTRAINTS: 0, CONFIG_VALUES: 0, NAMING: 0, USER_PROFILE: 0 },
              activeMemoryCount: archived ? 0 : 1,
              archivedMemoryCount: archived ? 1 : 0,
              globalProfileCount: 0,
              episodeCount: 0,
              embeddingProvider: 'gemini',
              embeddedMemoryCount: 1,
              dbPath: '/tmp/s.db',
              dbSizeBytes: 16384,
              schemaVersion: 5,
              session: null,
              dreamerEnabled: true,
              dreamerTasks: [],
              recentDreamRuns: [],
            } satisfies MagicMemoryOverview,
            projects: [project],
          },
        }
      }
      if (op === 'memories.list') {
        return { ok: true, value: { projectId: project.projectId, memories: archived ? [] : [memory] } }
      }
      if (op === 'memories.search') {
        const res: UnifiedSearchResponse = {
          hits: archived ? [] : [
            {
              source: 'memory',
              id: 77,
              score: 0.91,
              bm25Score: 0.812,
              lexicalScore: 0.745,
              vectorScore: 0.934,
              decisionScore: 0.96,
              title: 'Architecture',
              content: memory.content,
              category: 'ARCHITECTURE',
              scope: 'project',
              projectId: project.projectId,
              projectName: project.displayName,
              sourceHarness: 'agy',
              verificationState: 'verified',
              createdAt: memory.createdAt,
              updatedAt: memory.updatedAt,
            },
          ],
          usedVectorSearch: true,
          totalCandidates: 14,
          suppressedCount: 3,
        }
        return { ok: true, value: res }
      }
      if (op === 'memories.history') {
        const hist: MemoryHistoryResponse = {
          memory,
          revisions: [
            {
              id: 501,
              memoryId: 77,
              projectId: project.projectId,
              version: 1,
              op: 'create',
              prevContent: null,
              nextContent: memory.content,
              prevCategory: null,
              nextCategory: 'ARCHITECTURE',
              prevImportance: null,
              nextImportance: 88,
              prevPinned: null,
              nextPinned: true,
              prevStatus: null,
              nextStatus: 'active',
              actorKind: 'user',
              actorHarness: 'agy',
              actorModel: null,
              sessionId: 'sess-s',
              dreamRunId: null,
              sourceIds: [],
              reason: 'Created manually',
              createdAt: now - 5000,
            },
          ],
          supersededSources: [],
          supersededBy: null,
          conflictCounterpart: null,
        }
        return { ok: true, value: hist }
      }
      if (op === 'memories.archive') {
        archived = true
        return { ok: true, value: { memory: { ...memory, status: 'archived' } } }
      }
      return { ok: true, value: {} }
    }

    render(React.createElement(MemoryPanel, { api: new MagicMemoryApi(transport), variant: 'page' }))
    await waitFor(() => expect(screen.getByText(/single-writer SQLite WAL/i)).toBeTruthy())

    const searchInput = screen.getByLabelText('Search')
    fireEvent.change(searchInput, { target: { value: 'SQLite WAL' } })
    fireEvent.submit(searchInput.closest('form')!)

    await waitFor(() => {
      expect(screen.getByTestId('search-hit-memory-77')).toBeTruthy()
    })
    const hitCard = screen.getByTestId('search-hit-memory-77')
    expect(hitCard.textContent).toContain('#77')
    expect(hitCard.textContent).toContain('Memory')

    // Score breakdown details display BM25, Lexical, Vector, Decision, Candidates, Suppressed
    const breakdown = screen.getByTestId('search-hit-breakdown-memory-77')
    expect(breakdown.textContent).toContain('BM25 0.812')
    expect(breakdown.textContent).toContain('Lexical 0.745')
    expect(breakdown.textContent).toContain('Vector 0.934')
    expect(breakdown.textContent).toContain('Decision 0.960')
    expect(breakdown.textContent).toContain('Candidates 14 (suppressed 3)')

    // Open History modal directly from search hit and verify SVG arrow delta without bare '- ->'
    const historyBtn = Array.from(hitCard.querySelectorAll('button')).find(b => b.textContent === 'History')
    expect(historyBtn).toBeTruthy()
    fireEvent.click(historyBtn!)
    await waitFor(() => {
      expect(screen.getByTestId('memory-history-modal')).toBeTruthy()
    })
    const deltaCategory = screen.getByTestId('revision-delta-category')
    expect(deltaCategory.textContent).not.toContain('->')
    expect(deltaCategory.querySelector('svg.dmm-delta-arrow')).not.toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('memory-history-modal')).toBeNull())

    // Archive directly from search hit
    const archiveBtn = Array.from(hitCard.querySelectorAll('button')).find(b => b.textContent === 'Archive')
    expect(archiveBtn).toBeTruthy()
    fireEvent.click(archiveBtn!)
    await waitFor(() => {
      expect(calls.some(c => c.op === 'memories.archive' && c.payload['id'] === 77)).toBe(true)
      expect(screen.queryByTestId('search-hit-memory-77')).toBeNull()
    })
  })

  it('renders deep Ops observability (neutral empty deferRatio, Dreamer failureClass/nextDueAt, Queue recent errors, Decision events/errors, Audit Feed -> History modal, delayed export revoke)', async () => {
    const now = Date.now()
    const project: ProjectRecord = {
      projectId: 'proj-ops',
      displayName: 'Ops Repo',
      canonicalRoot: '/ops',
      lastActiveAt: now,
      createdAt: now,
    }
    const dreamRuns: DreamRunRecord[] = [
      {
        id: 88,
        projectId: project.projectId,
        taskName: 'curate',
        status: 'failed',
        trigger: 'scheduled',
        summary: 'Curate run failed',
        itemsProcessed: 5,
        mutationsApplied: 0,
        modelUsed: 'agy-acp/gemini-helium-low',
        failureClass: 'provider_timeout',
        errorMessage: 'Upstream provider timed out after 90s',
        durationMs: 90120,
        startedAt: now - 120_000,
        finishedAt: now - 30_000,
      },
    ]
    const recentTurns: TurnQueueItem[] = [
      {
        id: 301,
        contentHash: 'q-301',
        sourceHarness: 'agy',
        projectId: project.projectId,
        sessionId: 'sess-ops-9999',
        eventId: 'ev-1',
        userPrompt: 'Update build script',
        assistantResponse: 'Done',
        toolSummary: '',
        status: 'failed',
        batchId: 'b-1',
        leaseToken: null,
        leaseExpiresAt: null,
        attemptCount: 3,
        error: 'LLM request rejected with HTTP 429',
        extractedSummary: null,
        createdAt: now - 60_000,
        processedAt: now - 40_000,
      },
      {
        id: 302,
        contentHash: 'q-302',
        sourceHarness: 'dsh',
        projectId: project.projectId,
        sessionId: 'sess-ops-8888',
        eventId: 'ev-2',
        userPrompt: 'Refactor queue worker',
        assistantResponse: 'Refactored',
        toolSummary: '',
        status: 'processed',
        batchId: 'b-2',
        leaseToken: null,
        leaseExpiresAt: null,
        attemptCount: 1,
        error: null,
        extractedSummary: 'Captured 2 architecture rules from refactor discussion.',
        createdAt: now - 30_000,
        processedAt: now - 15_000,
      },
    ]
    const recentRevs: MemoryRevisionRecord[] = [
      {
        id: 901,
        memoryId: 55,
        projectId: project.projectId,
        version: 2,
        op: 'update',
        prevContent: 'Old rule',
        nextContent: 'Updated durable rule',
        prevCategory: 'PROJECT_RULES',
        nextCategory: 'PROJECT_RULES',
        prevImportance: 60,
        nextImportance: 80,
        prevPinned: false,
        nextPinned: true,
        prevStatus: 'active',
        nextStatus: 'active',
        actorKind: 'dreamer',
        actorHarness: 'agy',
        actorModel: 'agy-acp/gemini-helium-high',
        sessionId: null,
        dreamRunId: 88,
        sourceIds: [],
        reason: 'Consolidated duplicate project rule',
        createdAt: now - 25_000,
      },
    ]
    const sampleMemory: MemoryRecord = {
      id: 55,
      projectId: project.projectId,
      category: 'PROJECT_RULES',
      content: 'Updated durable rule',
      contentHash: 'h-55',
      importance: 80,
      scope: 'project',
      status: 'active',
      sourceKind: 'dreamer',
      sourceSessionId: null,
      sourceHarness: 'agy',
      backingFiles: [],
      mappingOrigin: 'dreamer',
      verificationState: 'verified',
      lastVerifiedAt: now,
      retrievalCount: 1,
      pinned: true,
      supersededById: null,
      createdAt: now - 90_000,
      updatedAt: now - 25_000,
    }

    let failDecisionStats = true
    const decisionSummary: DecisionTelemetrySummary = {
      mode: 'active',
      windowHours: 24,
      logPath: '/tmp/decision.jsonl',
      totalCalls: 5,
      okCalls: 4,
      failedCalls: 1,
      fallbackCalls: 1,
      avgLatencyMs: 420,
      p95LatencyMs: 850,
      totalInputTokens: 6400,
      autoSearchCalls: 3,
      autoSearchSuppressedHints: 2,
      autoSearchPromotedHints: 1,
      autoSearchEmptyAfterGate: 0,
      extractPreCalls: 1,
      extractPreSkipped: 1,
      extractPostCalls: 0,
      extractPostDropped: 0,
      extractPostDeduplicated: 0,
      dreamPreCalls: 0,
      dreamPreSkipped: 0,
      memoryWriteConflicts: 2,
      conflictMarkedCount: 1,
      recentEvents: [
        {
          ts: new Date(now - 5_000).toISOString(),
          stage: 'conflict-check',
          mode: 'active',
          ok: true,
          fallbackUsed: false,
          latencyMs: 390,
          inputTokens: 1200,
          summary: 'Flagged port conflict between #55 and #56',
        },
      ],
    }

    const transport: MagicMemoryTransport = async (op) => {
      if (op === 'overview') {
        return {
          ok: true,
          value: {
            overview: {
              project,
              countsByCategory: { PROJECT_RULES: 1, ARCHITECTURE: 0, CONSTRAINTS: 0, CONFIG_VALUES: 0, NAMING: 0, USER_PROFILE: 0 },
              activeMemoryCount: 1,
              archivedMemoryCount: 0,
              globalProfileCount: 0,
              episodeCount: 0,
              embeddingProvider: 'off',
              embeddedMemoryCount: 0,
              dbPath: '/tmp/ops.db',
              dbSizeBytes: 32768,
              schemaVersion: 5,
              session: {
                sessionId: 'sess-zero',
                projectId: project.projectId,
                sourceHarness: 'agy',
                isSubagent: false,
                baselineInjectedAt: null,
                baselineMaxMemoryId: 0,
                injectedMemoryIds: [],
                hintedKeys: [],
                lastCompactionSeq: 0,
                lastExtractedSeq: 0,
                lastUserInputHash: null,
                lastTranscriptLine: 0,
                totalSteps: 0,
                deferSteps: 0,
                reanchorCount: 0,
                autoSearchHits: 0,
                updatedAt: now,
              },
              dreamerEnabled: true,
              dreamerTasks: [
                {
                  projectId: project.projectId,
                  taskName: 'curate',
                  enabled: true,
                  intervalMinutes: 720,
                  backlogCount: 3,
                  lastRunAt: now - 120_000,
                  nextDueAt: now + 3_600_000,
                  consecutiveFailures: 1,
                  lastStatus: 'failed',
                  lastError: 'Timeout',
                },
              ],
              recentDreamRuns: dreamRuns,
            } satisfies MagicMemoryOverview,
            projects: [project],
          },
        }
      }
      if (op === 'queue.status') {
        return {
          ok: true,
          value: {
            stats: { pending: 0, claimed: 0, processed: 1, failed: 1, total: 2, oldestPendingAt: null, newestPendingAt: null, shouldProcess: false, shouldProcessReason: '' },
            recent: recentTurns,
          },
        }
      }
      if (op === 'decision.stats') {
        if (failDecisionStats) return { ok: false, error: { code: 'io/error', message: 'Decision log unreadable' } }
        return { ok: true, value: decisionSummary }
      }
      if (op === 'revisions.recent') {
        return { ok: true, value: { revisions: recentRevs } }
      }
      if (op === 'memories.history') {
        return {
          ok: true,
          value: {
            memory: sampleMemory,
            revisions: recentRevs,
            supersededSources: [],
            supersededBy: null,
            conflictCounterpart: null,
          } satisfies MemoryHistoryResponse,
        }
      }
      if (op === 'snapshots.list') {
        return {
          ok: true,
          value: {
            snapshots: [{
              filename: 'snap-all.db',
              path: '/tmp/snap-all.db',
              tag: 'manual',
              sizeBytes: 4096,
              createdAt: now - 10_000,
              schemaVersion: 5,
            }],
          },
        }
      }
      if (op === 'doctor') {
        return {
          ok: true,
          value: {
            ok: false,
            schemaVersion: 5,
            journalMode: 'wal',
            dbPath: '/tmp/ops.db',
            dbSizeBytes: 32768,
            activeLeases: 0,
            staleLeasesCleaned: 0,
            ftsConsistent: false,
            warnings: ['memory_fts index mismatch (1 vs 2); run doctor with repair=true to rebuild.'],
          },
        }
      }
      if (op === 'export') {
        return { ok: true, value: { format: 'markdown', content: '# Export' } }
      }
      return { ok: true, value: {} }
    }

    render(React.createElement(MemoryPanel, { api: new MagicMemoryApi(transport), initialTab: 'ops', variant: 'page' }))

    await waitFor(() => {
      expect(screen.getByTestId('ops-defer-ratio-badge')).toBeTruthy()
      expect(screen.getByTestId('decision-stats-error')).toBeTruthy()
      expect(screen.getByTestId('ops-queue-recent-list')).toBeTruthy()
      expect(screen.getByTestId('ops-audit-feed-list')).toBeTruthy()
    })

    // Zero-step session shows neutral em-dash instead of green 100%
    const ratioBadge = screen.getByTestId('ops-defer-ratio-badge')
    expect(ratioBadge.textContent).toBe('\u2014')
    expect(ratioBadge.className).not.toContain('dmm-badge-ok')

    // Dreamer nextDueAt, startedAt, project displayName, failureClass
    expect(screen.getByTestId('dreamer-next-due-curate')).toBeTruthy()
    expect(screen.getByTestId('dreamer-failure-class').textContent).toBe('Timeout')
    expect(screen.getByTestId('dreamer-run-project').textContent).toBe('Ops Repo')
    expect(screen.getByTestId('dreamer-run-started')).toBeTruthy()

    // Turn queue recent items show failed error & processed extractedSummary
    expect(screen.getByTestId('queue-item-error-301').textContent).toContain('HTTP 429')
    expect(screen.getByTestId('queue-item-summary-302').textContent).toContain('Captured 2 architecture rules')

    // Decision stats error is surfaced (not silently swallowed), and Retry loads events + conflict counts
    expect(screen.getByTestId('decision-stats-error').textContent).toContain('Decision log unreadable')
    failDecisionStats = false
    const retryBtn = screen.getByTestId('decision-stats-error').querySelector('button')!
    fireEvent.click(retryBtn)
    await waitFor(() => {
      expect(screen.queryByTestId('decision-stats-error')).toBeNull()
      expect(screen.getByTestId('decision-conflicts-meta').textContent).toContain('Write conflicts 2 | Marked conflicts 1')
      expect(screen.getByTestId('decision-recent-events').textContent).toContain('Flagged port conflict between #55 and #56')
    })

    // Snapshot restore confirmation explicitly warns ALL projects will be rolled back
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(screen.getByText(/roll back the database for ALL projects/i)).toBeTruthy()

    // Read-only Doctor FTS5 mismatch displays Mismatch warning badge (never misleading Rebuilt copy)
    fireEvent.click(screen.getByRole('button', { name: 'Run Doctor' }))
    await waitFor(() => {
      expect(screen.getByTestId('ops-doctor-fts-status').textContent).toBe('FTS5: Mismatch')
    })
    expect(screen.queryByText(/FTS5: Rebuilt/i)).toBeNull()
    expect(screen.getByText(/run doctor with repair=true to rebuild/i)).toBeTruthy()

    // Clicking an Audit Feed item opens MemoryHistoryModal directly
    fireEvent.click(screen.getByTestId('audit-feed-item-901'))
    await waitFor(() => {
      expect(screen.getByTestId('memory-history-modal')).toBeTruthy()
      expect(screen.getByTestId('memory-history-modal').textContent).toContain('Memory #55 History')
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('memory-history-modal')).toBeNull())

    // Export download delays URL.revokeObjectURL by 1000ms instead of revoking synchronously
    const createObjUrl = vi.fn(() => 'blob:mock-export')
    const revokeObjUrl = vi.fn()
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(URL, 'createObjectURL', { value: createObjUrl, configurable: true, writable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjUrl, configurable: true, writable: true })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Export Markdown' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: 'Download' }))
      expect(createObjUrl).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjUrl).not.toHaveBeenCalled()
      await new Promise(r => setTimeout(r, 1050))
      expect(revokeObjUrl).toHaveBeenCalledWith('blob:mock-export')
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { value: origCreate, configurable: true, writable: true })
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevoke, configurable: true, writable: true })
    }
  })

  it('exposes core injection settings with parent-disabled hierarchy, supports keyboard a11y tabs, externalRefreshToken, and Chinese i18n', async () => {
    const backend = createMockBackend()
    const { rerender } = render(
      React.createElement(MemoryPanel, {
        api: backend.api,
        initialTab: 'memories',
        externalRefreshToken: 0,
        variant: 'page',
      }),
    )

    await waitFor(() => expect(screen.getByText(/pluggable MagicMemoryTransport/)).toBeTruthy())

    // Verify tablist aria-controls, tabpanel role, category chip aria-pressed, and ArrowRight keyboard navigation
    const memTab = screen.getByRole('tab', { name: /Memories/i })
    expect(memTab.getAttribute('aria-controls')).toBe('dmm-tabpanel-memories')
    const panel = screen.getByRole('tabpanel')
    expect(panel.id).toBe('dmm-tabpanel-memories')

    const allCatsChip = screen.getByRole('button', { name: 'All Categories' })
    expect(allCatsChip.getAttribute('aria-pressed')).toBe('true')
    const archChip = screen.getByRole('button', { name: 'Architecture' })
    expect(archChip.getAttribute('aria-pressed')).toBe('false')

    // Keyboard ArrowRight switches to Episodes, ArrowLeft back to Memories, End jumps to Settings
    fireEvent.keyDown(memTab, { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: /Episodes/i }).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(screen.getByRole('tab', { name: /Episodes/i }), { key: 'End' })
    await waitFor(() => expect(screen.getByTestId('magic-memory-settings')).toBeTruthy())

    // Core injection switches & parent-disabled hierarchy
    const masterSwitch = screen.getByRole('switch', { name: 'Enable Magic Memory' }) as HTMLButtonElement
    const injectStartSwitch = screen.getByRole('switch', { name: /Inject baseline on session start/i }) as HTMLButtonElement
    const reanchorSwitch = screen.getByRole('switch', { name: /Re-anchor memories after compaction/i }) as HTMLButtonElement
    const dreamerSwitch = screen.getByRole('switch', { name: /Dreamer scheduled maintenance/i }) as HTMLButtonElement
    const auditSwitch = screen.getByRole('switch', { name: /Periodic full per-memory audit/i }) as HTMLButtonElement

    expect(injectStartSwitch.disabled).toBe(false)
    expect(auditSwitch.disabled).toBe(false)

    // Disabling Dreamer disables child Audit switch
    fireEvent.click(dreamerSwitch)
    expect(auditSwitch.disabled).toBe(true)
    fireEvent.click(dreamerSwitch)
    expect(auditSwitch.disabled).toBe(false)

    // Disabling Master disables all child switches & subagentPolicy segmented control
    fireEvent.click(masterSwitch)
    expect(injectStartSwitch.disabled).toBe(true)
    expect(reanchorSwitch.disabled).toBe(true)
    const subagentButtons = Array.from(screen.getByTestId('subagent-policy-segmented').querySelectorAll('button'))
    expect(subagentButtons.every(b => b.disabled)).toBe(true)
    fireEvent.click(masterSwitch)

    // Toggle injection switches, subagent policy, and edit advanced token budgets, then Save
    fireEvent.click(injectStartSwitch)
    fireEvent.click(reanchorSwitch)
    fireEvent.click(screen.getByRole('button', { name: 'Full Baseline' }))
    fireEvent.change(screen.getByLabelText(/Baseline Budget Tokens/i), { target: { value: '1800' } })
    fireEvent.change(screen.getByLabelText(/User Profile Budget Tokens/i), { target: { value: '750' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => expect(screen.getByText(/Magic Memory settings saved/i)).toBeTruthy())

    const updated = backend.getSettings()
    expect(updated.injectOnStart).toBe(false)
    expect(updated.reanchorAfterCompaction).toBe(false)
    expect(updated.subagentPolicy).toBe('full')
    expect(updated.baselineBudgetTokens).toBe(1800)
    expect(updated.userProfileBudgetTokens).toBe(750)

    // Incrementing externalRefreshToken triggers a silent refresh without resetting active tab
    const overviewCallsBefore = backend.calls.filter(c => c.op === 'overview').length
    rerender(
      React.createElement(MemoryPanel, {
        api: backend.api,
        initialTab: 'memories',
        externalRefreshToken: 1,
        t: createFallbackTranslator('zh'),
        variant: 'page',
      }),
    )
    await waitFor(() => {
      expect(backend.calls.filter(c => c.op === 'overview').length).toBeGreaterThan(overviewCallsBefore)
    })
    expect(screen.getByRole('tab', { selected: true }).id).toBe('dmm-tab-settings')

    // Mobile 390px responsive search layout rules prevent flex-column horizontal wrapping overflow
    expect(MAGIC_MEMORY_CSS).toContain('.dmm-search-actions')
    expect(MAGIC_MEMORY_CSS).toMatch(/@media \(max-width: 520px\)[\s\S]*\.dmm-search-bar\s*\{\s*flex-direction:\s*column;\s*flex-wrap:\s*nowrap;/)
    expect(MAGIC_MEMORY_CSS).toMatch(/@media \(max-width: 520px\)[\s\S]*\.dmm-search-wrap\s*\{\s*flex:\s*0 0 auto;\s*width:\s*100%;/)
  })

  it('initializes focus on modals, translates episodeType in Chinese UI, and polls Ops every 25s only when document is visible', async () => {
    const backend = createMockBackend()
    const zhT = createFallbackTranslator('zh')
    render(React.createElement(MemoryPanel, { api: backend.api, t: zhT, variant: 'page' }))

    await waitFor(() => expect(screen.getByText(/pluggable MagicMemoryTransport/)).toBeTruthy())

    // Opening create memory modal focuses the content textarea
    fireEvent.click(screen.getByRole('button', { name: /\+ \u65b0\u5efa\u8bb0\u5fc6/ }))
    const contentEl = document.getElementById('dmm-content')
    expect(document.activeElement).toBe(contentEl)
    fireEvent.keyDown(window, { key: 'Escape' })

    // Episodes tab translates episodeType ('feature' -> Chinese translation)
    fireEvent.click(screen.getByRole('tab', { name: /\u6458\u8981/ }))
    await waitFor(() => {
      expect(screen.getByText('Added Shared Multi-Host Memory Panel')).toBeTruthy()
      expect(screen.getByText('\u65b0\u529f\u80fd')).toBeTruthy()
    })

    // Ops tab polls every 25s only while document.visibilityState === 'visible'
    vi.useFakeTimers()
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    try {
      fireEvent.click(screen.getByRole('tab', { name: /\u8fd0\u7ef4/ }))
      await vi.advanceTimersByTimeAsync(50)
      const countAtOpsMount = backend.calls.filter(c => c.op === 'overview').length

      // Advance 25s while visible -> polls once
      await vi.advanceTimersByTimeAsync(25_000)
      expect(backend.calls.filter(c => c.op === 'overview').length).toBeGreaterThan(countAtOpsMount)

      // Hide document and advance 60s -> polling pauses completely
      visibility = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      const countWhileHidden = backend.calls.filter(c => c.op === 'overview').length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(backend.calls.filter(c => c.op === 'overview').length).toBe(countWhileHidden)

      // Show document again -> polling resumes after 25s
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(25_000)
      expect(backend.calls.filter(c => c.op === 'overview').length).toBeGreaterThan(countWhileHidden)
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete (document as unknown as Record<string, unknown>)['visibilityState']
      vi.useRealTimers()
    }
  })
})
