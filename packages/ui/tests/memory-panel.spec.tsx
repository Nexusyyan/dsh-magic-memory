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
  NoteRecord,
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
    memoryEpoch: 1,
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
      shareable: false,
      expiresAt: null,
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
      summary: 'Implemented 5-tab React panel with DSH/AGY/Daemon theming.',
      keyDecisions: ['Use 3-tier --dmm-* CSS variables'],
      createdAt: Date.now() - 5000,
    },
  ]

  let nextNoteId = 1
  const notes: NoteRecord[] = []

  const dreamerTasks: DreamTaskScheduleState[] = [
    'map-memories',
    'verify',
    'curate',
    'classify-memories',
    'retrospective',
    'review-user-memories',
  ].map(taskName => ({
    projectId: project.projectId,
    taskName: taskName as DreamTaskScheduleState['taskName'],
    enabled: true,
    intervalMinutes: 60,
    backlogCount: taskName === 'verify' ? 1 : 0,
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
      schemaVersion: 3,
    },
  ]

  let settings: MagicMemorySettingsPayload = {
    enabled: true,
    injectOnStart: true,
    reanchorAfterCompaction: true,
    includeSubagents: 'search-only',
    baselineBudgetTokens: 3200,
    userProfileBudgetTokens: 600,
    deltaBudgetTokens: 800,
    maxMemoryChars: 600,
    autoSearch: { enabled: true, scoreThreshold: 0.45, maxHints: 3, minPromptChars: 12 },
    extractor: {
      enabled: true,
      triggerTokens: 12000,
      onCompaction: true,
      cooldownSeconds: 60,
      provider: '',
      model: '',
      maxOutputTokens: 1600,
      autoPromote: true,
    },
    dreamer: {
      enabled: true,
      tickIntervalMinutes: 15,
      separateModel: false,
      provider: '',
      model: '',
      maxOutputTokens: 2000,
      timeoutMs: 30000,
      recencyDays: 30,
      userMemoriesEnabled: true,
      userPromoteThreshold: 3,
      taskIntervalsMinutes: {
        'map-memories': 60,
        verify: 180,
        curate: 360,
        'classify-memories': 720,
        retrospective: 1440,
        'review-user-memories': 1440,
      },
    },
    llm: {
      mode: 'host-or-http',
      endpoint: '',
      model: '',
      hasApiKey: false,
      apiKeyPreview: '',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 90000,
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
  }

  let savedEmbeddingApiKey = ''
  let savedHttpLlmApiKey = ''
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = []

  const maskKey = (raw: string): string => {
    if (raw.length <= 8) return '••••'
    return `${raw.slice(0, 4)}••••${raw.slice(-4)}`
  }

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
    activeNoteCount: notes.filter(n => n.status === 'active').length,
    pendingObservationCount: 0,
    embeddingProvider: settings.embedding.provider,
    embeddedMemoryCount: 0,
    dbPath: '/tmp/.magic-memory/memory.db',
    dbSizeBytes: 98304,
    schemaVersion: 3,
    session: {
      sessionId: 'sess-ui-1',
      projectId: project.projectId,
      sourceHarness: 'agy',
      isSubagent: false,
      baselineInjectedAt: Date.now() - 30_000,
      baselineMaxMemoryId: 1,
      baselineMaxMutationId: 0,
      baselineProfileVersion: 1,
      injectedMemoryIds: [1],
      lastCompactionSeq: 0,
      lastExtractedSeq: 6,
      lastUserInputHash: null,
      lastTranscriptLine: 12,
      pendingSyncRequested: false,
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
          shareable: false,
          expiresAt: null,
          supersededById: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        memories.push(created)
        return { ok: true, value: { action: 'created', memory: created, nearDuplicates: [] } }
      }
      case 'episodes.list':
        return { ok: true, value: { projectId: project.projectId, episodes: [...episodes] } }
      case 'notes.list':
        return { ok: true, value: { projectId: project.projectId, notes: [...notes] } }
      case 'notes.create': {
        const note: NoteRecord = {
          id: nextNoteId++,
          projectId: project.projectId,
          sessionId: payload['sessionOnly'] ? 'sess-ui-1' : null,
          title: String(payload['title'] ?? ''),
          content: String(payload['content'] ?? ''),
          conditionExpr: null,
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        notes.push(note)
        return { ok: true, value: { note } }
      }
      case 'doctor':
        return {
          ok: true,
          value: {
            ok: true,
            schemaVersion: 3,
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
            observationsRecorded: 1,
            errors: [],
          },
        }
      case 'queue.requeue': {
        const requeued = queueStats.failed
        queueStats = { ...queueStats, pending: queueStats.pending + requeued, failed: 0 }
        return { ok: true, value: { requeued } }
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
          schemaVersion: 3,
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
          schemaVersion: 3,
        }
        snapshots.unshift(safetyBackup)
        return {
          ok: true,
          value: {
            restoredFrom: String(payload['filename'] ?? ''),
            safetyBackup,
            generation: 2,
          },
        }
      }
      case 'settings.get':
        return { ok: true, value: buildSettingsResponse() }
      case 'settings.update': {
        const patch = (payload['patch'] ?? {}) as MagicMemorySettingsPatch
        if (patch.embedding?.clearApiKey) savedEmbeddingApiKey = ''
        else if (patch.embedding?.apiKey) savedEmbeddingApiKey = patch.embedding.apiKey

        if (patch.llm?.clearApiKey) savedHttpLlmApiKey = ''
        else if (patch.llm?.apiKey) savedHttpLlmApiKey = patch.llm.apiKey

        settings = {
          ...settings,
          enabled: patch.enabled ?? settings.enabled,
          dreamer: {
            ...settings.dreamer,
            separateModel: patch.dreamer?.separateModel ?? settings.dreamer.separateModel,
          },
          llm: {
            ...(settings.llm!),
            ...(patch.llm?.mode ? { mode: patch.llm.mode } : {}),
            ...(patch.llm?.endpoint !== undefined ? { endpoint: patch.llm.endpoint } : {}),
            ...(patch.llm?.model !== undefined ? { model: patch.llm.model } : {}),
            ...(patch.llm?.apiKeyEnv !== undefined ? { apiKeyEnv: patch.llm.apiKeyEnv } : {}),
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
        }
        return { ok: true, value: buildSettingsResponse() }
      }
      case 'settings.listHttpModels': {
        return {
          ok: true,
          value: {
            ok: true,
            latencyMs: 42,
            endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
            models: [
              {
                provider: 'http',
                providerName: 'Gemini API (HTTP)',
                id: 'gemini-3.8-flash',
                name: 'gemini-3.8-flash',
              },
              {
                provider: 'http',
                providerName: 'Gemini API (HTTP)',
                id: 'gemini-4-hydrogen',
                name: 'gemini-4-hydrogen',
              },
            ],
            message: 'Fetched 2 model(s) from Gemini API (HTTP) (42ms)',
          },
        }
      }
      default:
        return { ok: false, error: { code: 'unknown', message: `Unhandled op ${op}` } }
    }
  }

  return {
    api: new MagicMemoryApi(transport),
    calls,
    memories,
    notes,
    getSettings: () => settings,
    getSavedKeys: () => ({ embedding: savedEmbeddingApiKey, llm: savedHttpLlmApiKey }),
  }
}

describe('@magic-memory/ui — MemoryPanel 5-Tab Flow, Transports & Multi-Host Theme', () => {
  it('drives all 5 tabs interactively including Harness badges, Turn Queue, WAL Snapshots, Export fallback, and Standalone HTTP LLM settings', async () => {
    const backend = createMockBackend()

    render(React.createElement(MemoryPanel, { api: backend.api, sessionId: 'sess-ui-1', variant: 'sidebar' }))

    // Tab 1: Memories loads existing memory with AGY harness badge, opens SelectMenu, creates new memory
    await waitFor(() => {
      expect(screen.getByText(/pluggable MagicMemoryTransport/)).toBeTruthy()
    })
    expect(screen.getByText('AGY')).toBeTruthy()

    fireEvent.click(screen.getByRole('combobox', { name: 'Project' }))
    expect(screen.getByRole('listbox', { name: 'Project' })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: /UI Demo Repo/i }))

    fireEvent.click(screen.getByRole('button', { name: /\+ New Memory/i }))
    fireEvent.change(screen.getByLabelText('Content'), {
      target: { value: 'Always run pnpm run build before packaging.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(screen.getByText('Always run pnpm run build before packaging.')).toBeTruthy()
    })
    expect(backend.memories).toHaveLength(2)

    // Tab 2: Episodes & Notes with DSH harness badge and cooling episode status
    fireEvent.click(screen.getByRole('tab', { name: /Episodes & Notes/i }))
    await waitFor(() => {
      expect(screen.getByText('Added Shared Multi-Host Memory Panel')).toBeTruthy()
    })
    expect(screen.getByText('DSH')).toBeTruthy()
    expect(screen.getByText('Cooling')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /\+ Add Note/i }))
    fireEvent.change(screen.getByPlaceholderText('Note title…'), { target: { value: 'Release Checklist' } })
    fireEvent.change(screen.getByPlaceholderText('Short working note or reminder…'), {
      target: { value: 'Verify pack:check output.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save Note' }))
    await waitFor(() => {
      expect(screen.getByText(/Release Checklist/)).toBeTruthy()
    })
    expect(backend.notes).toHaveLength(1)

    // Tab 3: Dreamer
    fireEvent.click(screen.getByRole('tab', { name: /Dreamer/i }))
    await waitFor(() => {
      expect(screen.getByText('map-memories')).toBeTruthy()
      expect(screen.getByText('review-user-memories')).toBeTruthy()
    })

    // Tab 4: Telemetry — Queue controls, WAL Snapshots (create + guarded restore), Doctor, Export sandboxed fallback
    fireEvent.click(screen.getByRole('tab', { name: /Telemetry/i }))
    await waitFor(() => {
      expect(screen.getByTestId('magic-memory-queue-card')).toBeTruthy()
      expect(screen.getByText('snapshot-20261124-020000-manual.db')).toBeTruthy()
    })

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

    // Guarded restore confirmation: clicking Restore must NOT immediately call snapshots.restore
    const restoreButtons = screen.getAllByRole('button', { name: 'Restore' })
    fireEvent.click(restoreButtons[0]!)
    expect(backend.calls.some(c => c.op === 'snapshots.restore')).toBe(false)
    expect(screen.getByText(/pre_restore safety backup/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))
    await waitFor(() => {
      expect(screen.getByText(/Restored snapshot/i)).toBeTruthy()
    })
    expect(backend.calls.some(c => c.op === 'snapshots.restore')).toBe(true)

    // Doctor + Export Markdown + Sandboxed download graceful degradation
    fireEvent.click(screen.getByRole('button', { name: 'Run Doctor' }))
    await waitFor(() => {
      expect(screen.getByText(/Database healthy/i)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Export Markdown' }))
    await waitFor(() => {
      expect(screen.getByText(/# Magic Memory Export/)).toBeTruthy()
    })

    // In jsdom URL.createObjectURL is unavailable (mirroring sandboxed iframe restrictions),
    // so clicking Download gracefully opens the copyable Export modal instead of failing.
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: /Export \(markdown\)/i })).toBeTruthy()
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!)

    // Tab 5: Settings — DSH model picker + Separate Dreamer + Standalone HTTP LLM + Embedding config
    fireEvent.click(screen.getByRole('tab', { name: /Settings/i }))
    await waitFor(() => {
      expect(screen.getByTestId('magic-memory-settings')).toBeTruthy()
      expect(screen.getByTestId('magic-memory-http-llm-settings')).toBeTruthy()
    })

    const separateCheckbox = screen.getByLabelText('Use a separate model for Dreamer maintenance') as HTMLInputElement
    expect(separateCheckbox.checked).toBe(false)
    fireEvent.click(separateCheckbox)
    expect(separateCheckbox.checked).toBe(true)

    // Configure HTTP OpenAI-Compatible LLM (with Gemini API preset + live Fetch Models, zero CLI fallback)
    expect(screen.queryByRole('button', { name: 'HTTP + CLI Fallback' })).toBeNull()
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

    // Configure Embedding (existing labels remain intact & unambiguous)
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

    const savedSettings = backend.getSettings()
    expect(savedSettings.dreamer.separateModel).toBe(true)
    expect(savedSettings.llm?.mode).toBe('http-only')
    expect(savedSettings.llm?.endpoint).toBe('https://api.deepseek.com/v1')
    expect(savedSettings.llm?.model).toBe('deepseek-chat')
    expect(savedSettings.llm?.apiKeyEnv).toBe('DEEPSEEK_API_KEY')
    expect(savedSettings.llm?.hasApiKey).toBe(true)
    expect(savedSettings.llm?.apiKeyPreview).toBe('sk-l••••1234')

    expect(savedSettings.embedding.provider).toBe('openai-compatible')
    expect(savedSettings.embedding.endpoint).toBe('https://api.example.com/v1')
    expect(savedSettings.embedding.model).toBe('BAAI/bge-m3')
    expect(savedSettings.embedding.hasApiKey).toBe(true)
    expect(savedSettings.embedding.apiKeyPreview).toBe('sk-t••••9876')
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
              // Mix structuredContent and JSON text content formats
              if (op === 'op-2') {
                resolve({
                  content: [{ type: 'text', text: JSON.stringify({ ok: true, value: { op } }) }],
                })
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

    // Immediately after firing 6 concurrent calls, at most 3 are in flight
    await Promise.resolve()
    expect(activeCalls).toBe(3)
    expect(maxObservedActive).toBe(3)
    expect(deferredResolvers).toHaveLength(3)

    // Abort op-4 while it is still waiting in the queue — it should never reach callServerTool
    queuedAbort.abort()
    await expect(promises[3]).rejects.toThrow()

    // Drain the remaining deferred calls one wave at a time
    while (deferredResolvers.length > 0) {
      const next = deferredResolvers.shift()!
      next.resolve()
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

    // Also works with ShadowRoot
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    ensureMagicMemoryStyles(shadow)
    const shadowStyle = shadow.querySelector('#magic-memory-styles')
    expect(shadowStyle).not.toBeNull()
    expect(shadowStyle?.getAttribute('data-plugin')).toBe('magic-memory')

    // Verify all 4 host dark-mode selectors exist
    expect(MAGIC_MEMORY_CSS).toContain('body[data-ds-dark-theme]')
    expect(MAGIC_MEMORY_CSS).toContain(':root[data-theme="dark"]')
    expect(MAGIC_MEMORY_CSS).toContain('html.dark')
    expect(MAGIC_MEMORY_CSS).toContain('[data-dmm-theme="dark"]')

    // Verify AGY MCP App host variables are mapped in the 3-tier cascade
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

    // Verify dark-theme tokens include all required --dmm-* overrides
    const darkBlockStart = MAGIC_MEMORY_CSS.indexOf('body[data-ds-dark-theme] .dmm-page')
    const darkBlockEnd = MAGIC_MEMORY_CSS.indexOf('color-scheme: dark;', darkBlockStart)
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
      '--dmm-fg-subtle:',
      '--dmm-primary:',
      '--dmm-mask:',
      '--dmm-switch-thumb:',
      '--dmm-scrollbar-bg:',
      '--dmm-scrollbar-hover:',
    ]) {
      expect(darkBlock).toContain(token)
    }

    // Verify collapsed Settings card header removes redundant bottom border
    expect(MAGIC_MEMORY_CSS).toContain('.dmm-settings-head:last-child')
    expect(MAGIC_MEMORY_CSS).toMatch(/\.dmm-settings-head:last-child\s*\{[^}]*border-bottom:\s*none;/)

    // Verify ZERO raw --dsw-* usages outside `--dmm-*: var(--dsw-...)` declarations
    const lines = MAGIC_MEMORY_CSS.split('\n')
    const rawDswLines = lines.filter(line => line.includes('--dsw-') && !/^\s*--dmm-[a-z0-9-]+:/.test(line))
    expect(rawDswLines).toEqual([])
  })

  it('integrates end-to-end with real @magic-memory/core MemoryEngine + dispatchMagicMemoryAction (CRUD, snapshots, queue, settings)', async () => {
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

      // Switch to Telemetry and verify live WAL snapshot creation & queue pending count
      fireEvent.click(screen.getByRole('tab', { name: /Telemetry/i }))
      await waitFor(() => {
        expect(screen.getByTestId('magic-memory-queue-card')).toBeTruthy()
      })

      fireEvent.click(screen.getByRole('button', { name: 'Create Snapshot' }))
      await waitFor(() => {
        expect(screen.getByText(/Created WAL snapshot/i)).toBeTruthy()
      })
      expect(engine.snapshots.listSnapshots()).toHaveLength(1)

      // Switch to Settings and persist live Standalone HTTP LLM settings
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

      // Switch embedding provider to Gemini Native via segmented control + preset and persist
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

  it('exposes Global User Profile (__global__) in the project selector with global episodes and cross-project search', async () => {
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

      // Open project selector and switch to Global User Profile (__global__)
      fireEvent.click(screen.getByRole('combobox', { name: 'Project' }))
      const globalOpt = screen.getByRole('option', { name: /Global User Profile/i })
      expect(globalOpt).toBeTruthy()
      fireEvent.click(globalOpt)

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
        expect(screen.getByText('ComputeLab')).toBeTruthy()
        expect(screen.getByText(/Batch GPU runner probes fast-fail/)).toBeTruthy()
      })

      // Episodes & Notes tab shows __global__ episodes
      fireEvent.click(screen.getByRole('tab', { name: /Episodes & Notes/i }))
      await waitFor(() => {
        expect(screen.getByText('Weekly environment version audit')).toBeTruthy()
      })

      // Dreamer tab shows only review-user-memories for __global__
      fireEvent.click(screen.getByRole('tab', { name: /Dreamer/i }))
      await waitFor(() => {
        expect(screen.getByText('review-user-memories')).toBeTruthy()
      })
      expect(screen.queryByText('map-memories')).toBeNull()
    } finally {
      engine.dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
