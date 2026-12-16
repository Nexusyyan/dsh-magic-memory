// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, dispatchMagicMemoryAction } from '@magic-memory/core'
import type {
  DreamTaskScheduleState,
  MagicMemoryOverview,
  MagicMemorySettingsPatch,
  MagicMemorySettingsPayload,
  MemoryRecord,
  ProjectRecord,
  SessionEpisodeRecord,
  SettingsGetResponse,
  SnapshotInfo,
  TurnQueueStats,
} from '@magic-memory/core/types'
import {
  MAGIC_MEMORY_CSS,
  MagicMemoryApi,
  MemoryPanel,
  createFetchTransport,
  createMcpAppTransport,
  ensureMagicMemoryStyles,
  type MagicMemoryTransport,
  type McpAppLike,
} from '../src/index.js'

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

  const dreamerTasks: DreamTaskScheduleState[] = (['housekeep', 'curate'] as const).map(taskName => ({
    projectId: project.projectId,
    taskName,
    enabled: true,
    intervalMinutes: taskName === 'housekeep' ? 360 : 720,
    backlogCount: taskName === 'curate' ? 2 : 0,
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
    dreamer: { enabled: true, provider: '', model: '' },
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

    // Cockpit knobs are gone
    expect(screen.queryByLabelText(/separate model for Dreamer/i)).toBeNull()
    expect(screen.queryByLabelText(/Baseline Budget/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Hydrogen/i })).toBeNull()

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

      // Searching while on Global User Profile searches across all projects and shows project badge
      const searchInput = screen.getByLabelText('Search')
      fireEvent.change(searchInput, { target: { value: 'Batch GPU runner' } })
      fireEvent.submit(searchInput.closest('form')!)

      await waitFor(() => {
        expect(screen.getByText('All Projects')).toBeTruthy()
        expect(screen.getByText('ComputeLab', { selector: '.dmm-badge' })).toBeTruthy()
        expect(screen.getByText(/Batch GPU runner probes fast-fail/)).toBeTruthy()
      })

      // Episodes tab shows __global__ episodes
      fireEvent.click(screen.getByRole('tab', { name: /Episodes/i }))
      await waitFor(() => {
        expect(screen.getByText('Weekly environment version audit')).toBeTruthy()
      })

      // Ops tab shows only housekeep for __global__ (curate is project-scoped)
      fireEvent.click(screen.getByRole('tab', { name: /Ops/i }))
      await waitFor(() => {
        expect(screen.getByText('housekeep')).toBeTruthy()
      })
      expect(screen.queryByText('curate')).toBeNull()
    } finally {
      engine.dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
