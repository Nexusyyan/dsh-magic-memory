/**
 * Native Antigravity (AGY) lifecycle hook entrypoint (`SessionStart`, `PreInvocation`, `Stop`).
 *
 * Design guarantees:
 * - Instant recursion guard (`AGY_INTERNAL_INVOCATION=1` / `MAGIC_MEMORY_INTERNAL=1`).
 * - Strict fail-open outer boundary: never crashes or blocks AGY; always outputs valid JSON (`{}` on fallback).
 * - Fast execution: reuses cached session project identity, runs structured Auto-Search
 *   (`memory`, `episode`, `note` only -- excluding raw `session` chat highlights) with bounded-latency
 *   remote embeddings (automatic fail-open fallback to offline CJK+FTS5), and zero blocking LLM calls in `Stop`.
 * - 100% KV-cache preservation: SHA-256 `lastUserInput` dedup defers tool-call loops with `{}`.
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  GLOBAL_PROJECT_ID,
  MemoryEngine,
  effectiveAutoSearchPromptLength,
  isMultiRepoContainerDir,
  normalizeCanonicalPath,
  renderAutoSearchHint,
  renderBaselinePayload,
  renderDeltaPayload,
  resolveSharedDbPath,
  sanitizeAutoSearchPrompt,
  type ResolvedConfig,
} from '@magic-memory/core'
import { GLOBAL_DISPLAY_NAME, resolveHookProjectDir } from './project-context.js'
import {
  cleanUserInput,
  countTranscriptLines,
  extractTurnFromSteps,
  inspectTranscriptSessionKind,
  parseTranscriptIncremental,
  scanForCompactionSince,
} from './transcript-parser.js'

export interface AgyHookPayload {
  readonly hookEventName?: string
  readonly conversationId?: string
  readonly workspacePaths?: readonly string[]
  readonly cwd?: string
  readonly transcriptPath?: string
  readonly artifactDirectoryPath?: string
  readonly modelName?: string
  readonly lastUserInput?: string
  readonly invocationNum?: number
  readonly initialNumSteps?: number
  readonly executionNum?: number
  readonly terminationReason?: string
  readonly continuationActive?: boolean
  readonly error?: string
}

export interface AgyInjectStep {
  readonly systemMessage: {
    readonly systemMessage: string
  }
}

export interface AgyHookOutput {
  readonly injectSteps?: readonly AgyInjectStep[]
}

export interface HandleHookOptions {
  readonly dbPath?: string
  readonly engine?: MemoryEngine
  readonly env?: NodeJS.ProcessEnv
}

export function isInternalInvocationEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['AGY_INTERNAL_INVOCATION'] === '1' || env['MAGIC_MEMORY_INTERNAL'] === '1'
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function resolveSessionId(payload: AgyHookPayload): string {
  const id = payload.conversationId?.trim()
  return id && id.length > 0 ? id : 'agy-default-session'
}

interface ResolvedHookProject {
  readonly projectId: string
  readonly displayName: string
  readonly canonicalRoot: string
  readonly isContainerDir: boolean
  readonly isGlobalOnly: boolean
}

function resolveEffectiveContainerDir(
  engine: MemoryEngine,
  projectId: string,
  isContainerDir: boolean,
): boolean {
  if (!isContainerDir || projectId === GLOBAL_PROJECT_ID) {
    return false
  }
  return (
    engine.listMemories({
      projectId,
      scope: 'project',
      status: 'active',
      limit: 1,
    }).length === 0
  )
}

async function resolveProjectFast(
  engine: MemoryEngine,
  sessionId: string,
  projectDir: string | null,
  forceGitProbe: boolean,
): Promise<ResolvedHookProject> {
  if (projectDir === null) {
    // If an already-active project session omits cwd on a later hook, keep its bound project.
    const existingSession = engine.getSessionState(sessionId)
    if (existingSession?.projectId && existingSession.projectId !== GLOBAL_PROJECT_ID) {
      const existingProj = engine.getProject(existingSession.projectId)
      if (existingProj) {
        const rawContainerDir = existingProj.projectId.startsWith('dir:')
          ? isMultiRepoContainerDir(existingProj.canonicalRoot)
          : false
        return {
          projectId: existingProj.projectId,
          displayName: existingProj.displayName,
          canonicalRoot: existingProj.canonicalRoot,
          isContainerDir: resolveEffectiveContainerDir(
            engine,
            existingProj.projectId,
            rawContainerDir,
          ),
          isGlobalOnly: false,
        }
      }
    }
    return {
      projectId: GLOBAL_PROJECT_ID,
      displayName: GLOBAL_DISPLAY_NAME,
      canonicalRoot: '',
      isContainerDir: false,
      isGlobalOnly: true,
    }
  }

  if (!forceGitProbe) {
    const normDir = normalizeCanonicalPath(projectDir)
    const existingSession = engine.getSessionState(sessionId)
    if (existingSession?.projectId) {
      const existingProj = engine.getProject(existingSession.projectId)
      if (
        existingProj &&
        existingProj.canonicalRoot &&
        (normDir === existingProj.canonicalRoot || normDir.startsWith(`${existingProj.canonicalRoot}/`))
      ) {
        const rawContainerDir = existingProj.projectId.startsWith('dir:')
          ? isMultiRepoContainerDir(existingProj.canonicalRoot)
          : false
        return {
          projectId: existingProj.projectId,
          displayName: existingProj.displayName,
          canonicalRoot: existingProj.canonicalRoot,
          isContainerDir: resolveEffectiveContainerDir(
            engine,
            existingProj.projectId,
            rawContainerDir,
          ),
          isGlobalOnly: false,
        }
      }
    }

    // Exact canonicalRoot match from previously registered projects avoids spawning `git`
    for (const proj of engine.listProjects()) {
      if (proj.canonicalRoot && normDir === proj.canonicalRoot) {
        const rawContainerDir = proj.projectId.startsWith('dir:')
          ? isMultiRepoContainerDir(proj.canonicalRoot)
          : false
        return {
          projectId: proj.projectId,
          displayName: proj.displayName,
          canonicalRoot: proj.canonicalRoot,
          isContainerDir: resolveEffectiveContainerDir(
            engine,
            proj.projectId,
            rawContainerDir,
          ),
          isGlobalOnly: false,
        }
      }
    }
  }

  const resolved = await engine.resolveAndRegisterProject(projectDir)
  return {
    projectId: resolved.projectId,
    displayName: resolved.displayName,
    canonicalRoot: resolved.canonicalRoot,
    isContainerDir: resolveEffectiveContainerDir(
      engine,
      resolved.projectId,
      resolved.isContainerDir,
    ),
    isGlobalOnly: false,
  }
}

function buildBaselineStep(
  engine: MemoryEngine,
  projectId: string,
  displayName: string,
  cfg: ResolvedConfig,
  skipProjectMemory = false,
  globalOnly = false,
): {
  readonly step: AgyInjectStep | null
  readonly includedIds: readonly number[]
  readonly maxMemoryId: number
  readonly maxMutationId: number
  readonly profileVersion: number
} {
  const effectiveSkipProject = skipProjectMemory || globalOnly
  const baseline = engine.getBaselineMemories(projectId)
  const notes = effectiveSkipProject ? [] : engine.listNotes(projectId, false)
  const rendered = renderBaselinePayload({
    displayName,
    userProfile: baseline.userProfile,
    projectMemories: effectiveSkipProject ? [] : baseline.projectMemories,
    workspaceMemories: effectiveSkipProject ? [] : baseline.workspaceMemories,
    activeNotes: notes,
    userProfileBudgetTokens: cfg.userProfileBudgetTokens,
    baselineBudgetTokens: cfg.baselineBudgetTokens,
    globalOnly,
    containerDir: skipProjectMemory && !globalOnly,
  })

  return {
    step: rendered ? { systemMessage: { systemMessage: rendered.text } } : null,
    includedIds: rendered ? rendered.includedIds : [],
    maxMemoryId: baseline.maxMemoryId,
    maxMutationId: baseline.maxMutationId,
    profileVersion: baseline.profileVersion,
  }
}

export async function handleHookEvent(
  payload: AgyHookPayload,
  options: HandleHookOptions = {},
): Promise<AgyHookOutput> {
  const env = options.env ?? process.env
  if (isInternalInvocationEnv(env)) {
    return {}
  }

  const eventName = payload.hookEventName?.trim()
  if (eventName !== 'SessionStart' && eventName !== 'PreInvocation' && eventName !== 'Stop') {
    return {}
  }

  const ownsEngine = !options.engine
  const engine =
    options.engine ??
    new MemoryEngine(
      { dbPath: options.dbPath ?? resolveSharedDbPath(env) },
      { defaultHarness: 'agy' },
    )

  try {
    const cfg = engine.getConfig()
    if (!cfg.enabled) {
      return {}
    }

    const sessionId = resolveSessionId(payload)
    const projectDir = resolveHookProjectDir(payload, env, import.meta.url)

    if (eventName === 'SessionStart') {
      const project = await resolveProjectFast(engine, sessionId, projectDir, true)
      const currentLineCount = countTranscriptLines(payload.transcriptPath)
      const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
      const cleanedStartInput = cleanUserInput(payload.lastUserInput ?? '')

      // In AGY, main sessions write step 0 (USER_INPUT) before SessionStart fires, while
      // subagents fire SessionStart on an empty transcript with empty lastUserInput.
      // Defer injection when subagent isolation is active; PreInvocation confirms or falls back.
      const deferForSubagentCheck =
        cfg.includeSubagents !== 'full' &&
        (transcriptKind === 'subagent' ||
          (transcriptKind === 'empty' && cleanedStartInput.length === 0))

      if (deferForSubagentCheck) {
        engine.updateSessionState(sessionId, project.projectId, true, {
          sourceHarness: 'agy',
          lastTranscriptLine: currentLineCount,
          incTotalSteps: 1,
        })
        return {}
      }

      const isSubagent = transcriptKind === 'subagent'
      if (!cfg.injectOnStart) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          lastTranscriptLine: currentLineCount,
          incTotalSteps: 1,
        })
        return {}
      }

      const built = buildBaselineStep(
        engine,
        project.projectId,
        project.displayName,
        cfg,
        project.isContainerDir,
        project.isGlobalOnly,
      )
      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness: 'agy',
        baselineInjectedAt: Date.now(),
        baselineMaxMemoryId: built.maxMemoryId,
        baselineMaxMutationId: built.maxMutationId,
        baselineProfileVersion: built.profileVersion,
        injectedMemoryIds: built.includedIds,
        hintedKeys: [],
        lastTranscriptLine: currentLineCount,
        incTotalSteps: 1,
      })

      return built.step ? { injectSteps: [built.step] } : {}
    }

    if (eventName === 'PreInvocation') {
      const project = await resolveProjectFast(engine, sessionId, projectDir, false)
      const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
      const cleanedInput = cleanUserInput(payload.lastUserInput ?? '')
      const state = engine.ensureSessionState(
        sessionId,
        project.projectId,
        transcriptKind === 'subagent',
        'agy',
      )

      const isSubagent =
        transcriptKind === 'subagent'
          ? true
          : transcriptKind === 'main' || cleanedInput.length > 0
            ? false
            : state.isSubagent

      if (isSubagent && cfg.includeSubagents !== 'full') {
        engine.updateSessionState(sessionId, project.projectId, true, {
          sourceHarness: 'agy',
          incTotalSteps: 1,
          incDeferSteps: 1,
        })
        return {}
      }

      const injectSteps: AgyInjectStep[] = []

      let activeInjectedIds: readonly number[] = state.injectedMemoryIds
      let activeHintedKeys: readonly string[] = state.hintedKeys
      let didInitialBaseline = false
      let didReanchor = false
      let nextLastTranscriptLine = state.lastTranscriptLine
      let nextLastCompactionSeq = state.lastCompactionSeq
      let nextBaselineAt = state.baselineInjectedAt ?? undefined
      let nextMaxMemoryId = state.baselineMaxMemoryId
      let nextMaxMutationId = state.baselineMaxMutationId
      let nextProfileVersion = state.baselineProfileVersion
      let nextPendingSync = state.pendingSyncRequested

      // 0. Lazy fallback baseline for main sessions whose SessionStart fired before line 0 existed
      if (cfg.injectOnStart && state.baselineInjectedAt === null) {
        const built = buildBaselineStep(
          engine,
          project.projectId,
          project.displayName,
          cfg,
          project.isContainerDir,
          project.isGlobalOnly,
        )
        if (built.step) {
          injectSteps.push(built.step)
        }
        didInitialBaseline = true
        activeInjectedIds = built.includedIds
        activeHintedKeys = []
        nextBaselineAt = Date.now()
        nextMaxMemoryId = built.maxMemoryId
        nextMaxMutationId = built.maxMutationId
        nextProfileVersion = built.profileVersion
        nextPendingSync = false
      }

      // 1. Check incrementally for a new Compaction CHECKPOINT (ignoring Browser checkpoints)
      if (!didInitialBaseline && cfg.reanchorAfterCompaction && payload.transcriptPath) {
        const scan = scanForCompactionSince(payload.transcriptPath, state.lastTranscriptLine)
        if (scan.hasCompaction && scan.latestCompactionLine !== null) {
          const compactionWatermark = scan.latestCompactionLine + 1
          const isNewCompaction =
            compactionWatermark > state.lastCompactionSeq || scan.totalLines < state.lastTranscriptLine
          if (isNewCompaction) {
            const built = buildBaselineStep(
              engine,
              project.projectId,
              project.displayName,
              cfg,
              project.isContainerDir,
              project.isGlobalOnly,
            )
            if (built.step) {
              injectSteps.push(built.step)
            }
            didReanchor = true
            activeInjectedIds = built.includedIds
            activeHintedKeys = []
            nextBaselineAt = Date.now()
            nextMaxMemoryId = built.maxMemoryId
            nextMaxMutationId = built.maxMutationId
            nextProfileVersion = built.profileVersion
            nextLastCompactionSeq = compactionWatermark
            // Advance strictly past the CHECKPOINT line so Stop still captures any USER_INPUT after it
            nextLastTranscriptLine =
              scan.totalLines < state.lastTranscriptLine
                ? compactionWatermark
                : Math.max(state.lastTranscriptLine, compactionWatermark)
            nextPendingSync = false
          }
        }
      }

      // 2. Honor pending manual sync delta if requested from UI and not just anchored
      if (!didInitialBaseline && !didReanchor && state.pendingSyncRequested) {
        const delta = engine.getDeltaSinceWatermark(
          project.projectId,
          state.baselineMaxMemoryId,
          state.baselineMaxMutationId,
        )
        const renderedDelta = renderDeltaPayload({
          newMemories: delta.newMemories,
          mutations: delta.mutations,
          budgetTokens: cfg.deltaBudgetTokens,
        })
        if (renderedDelta) {
          injectSteps.push({ systemMessage: { systemMessage: renderedDelta.text } })
          activeInjectedIds = Array.from(new Set([...activeInjectedIds, ...renderedDelta.includedIds]))
        }
        nextMaxMemoryId = delta.maxMemoryId
        nextMaxMutationId = delta.maxMutationId
        nextPendingSync = false
      }

      // 3. Deduplicate lastUserInput by SHA-256 to preserve 100% KV-cache during tool-call loops
      const inputHash = cleanedInput.length > 0 ? sha256Hex(cleanedInput) : null
      const isUnchangedInput = !inputHash || inputHash === state.lastUserInputHash

      if (isUnchangedInput) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          baselineInjectedAt: nextBaselineAt,
          baselineMaxMemoryId: nextMaxMemoryId,
          baselineMaxMutationId: nextMaxMutationId,
          baselineProfileVersion: nextProfileVersion,
          injectedMemoryIds: activeInjectedIds,
          hintedKeys: activeHintedKeys,
          lastCompactionSeq: nextLastCompactionSeq,
          lastTranscriptLine: nextLastTranscriptLine,
          pendingSyncRequested: nextPendingSync,
          incTotalSteps: 1,
          incDeferSteps: injectSteps.length === 0 ? 1 : 0,
          incReanchorCount: didReanchor ? 1 : 0,
        })
        return injectSteps.length > 0 ? { injectSteps } : {}
      }

      // 4. Genuine new user input: run structured Auto-Search (`memory`, `episode`, `note` only --
      //    matching DSH and excluding noisy raw `session` highlights). Sanitizes paths/mentions,
      //    suppresses same-session self-echoes and already-hinted items, and runs cross-project
      //    with a stricter threshold in global-only and multi-repo container directories.
      let autoSearchHitsInc = 0
      const autoSearchQuery = sanitizeAutoSearchPrompt(cleanedInput)
      if (
        cfg.autoSearch.enabled
        && effectiveAutoSearchPromptLength(autoSearchQuery) >= cfg.autoSearch.minPromptChars
      ) {
        const HOOK_EMBEDDING_TIMEOUT_MS = 4_000
        const hookSearchConfig: ResolvedConfig = cfg.embedding.provider !== 'off'
          ? {
              ...cfg,
              embedding: {
                ...cfg.embedding,
                timeoutMs: Math.min(cfg.embedding.timeoutMs, HOOK_EMBEDDING_TIMEOUT_MS),
              },
            }
          : cfg
        const useCrossProjectSearch = project.isGlobalOnly || project.isContainerDir
        const effectiveReanchorCount = state.reanchorCount + (didReanchor ? 1 : 0)
        const sessionVisibleSinceMs =
          effectiveReanchorCount > 0 && nextBaselineAt !== undefined
            ? nextBaselineAt
            : undefined
        const searchRes = await engine.searchEngine.search(
          {
            query: autoSearchQuery,
            projectId: project.projectId,
            allProjects: useCrossProjectSearch,
            sessionId,
            sources: ['memory', 'episode', 'note'],
            limit: cfg.autoSearch.maxHints,
            includeVisible: false,
            excludeKeys: activeHintedKeys,
            maxEpisodesPerSession: 1,
            sameSessionBeforeVisiblePenalty: 0.07,
            ...(sessionVisibleSinceMs !== undefined ? { sessionVisibleSinceMs } : {}),
            recordRetrieval: false,
          },
          hookSearchConfig,
          new Set(activeInjectedIds),
        )
        const effectiveThreshold = useCrossProjectSearch
          ? Math.min(0.64, cfg.autoSearch.scoreThreshold + 0.04)
          : cfg.autoSearch.scoreThreshold
        const hint = renderAutoSearchHint(searchRes.hits, effectiveThreshold)
        if (hint) {
          injectSteps.push({ systemMessage: { systemMessage: hint.text } })
          autoSearchHitsInc = hint.hitCount
          const newKeys = hint.qualifiedHits.map(h => `${h.source}:${h.id}`)
          activeHintedKeys = Array.from(new Set([...activeHintedKeys, ...newKeys]))
        }
      }

      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness: 'agy',
        baselineInjectedAt: nextBaselineAt,
        baselineMaxMemoryId: nextMaxMemoryId,
        baselineMaxMutationId: nextMaxMutationId,
        baselineProfileVersion: nextProfileVersion,
        injectedMemoryIds: activeInjectedIds,
        hintedKeys: activeHintedKeys,
        lastCompactionSeq: nextLastCompactionSeq,
        lastUserInputHash: inputHash,
        lastTranscriptLine: nextLastTranscriptLine,
        pendingSyncRequested: nextPendingSync,
        incTotalSteps: 1,
        incDeferSteps: injectSteps.length === 0 ? 1 : 0,
        incReanchorCount: didReanchor ? 1 : 0,
        incAutoSearchHits: autoSearchHitsInc,
      })

      return injectSteps.length > 0 ? { injectSteps } : {}
    }

    // Event: Stop
    if (!payload.transcriptPath) {
      return {}
    }

    const project = await resolveProjectFast(engine, sessionId, projectDir, false)
    const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
    const state = engine.ensureSessionState(
      sessionId,
      project.projectId,
      transcriptKind === 'subagent',
      'agy',
    )
    const isSubagent = state.isSubagent || transcriptKind === 'subagent'

    if (
      (isSubagent && cfg.includeSubagents !== 'full') ||
      project.isContainerDir ||
      (project.isGlobalOnly && !cfg.extractor.enabled && !cfg.dreamer.userMemoriesEnabled)
    ) {
      const currentLines = countTranscriptLines(payload.transcriptPath)
      if (currentLines !== state.lastTranscriptLine || isSubagent !== state.isSubagent) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          lastTranscriptLine: currentLines,
        })
      }
      return {}
    }

    const parsed = parseTranscriptIncremental(payload.transcriptPath, state.lastTranscriptLine)

    if (parsed.nextLineIndex === state.lastTranscriptLine && parsed.entries.length === 0) {
      return {}
    }

    const turn = extractTurnFromSteps(parsed.entries, payload.lastUserInput)

    // Skip empty or canceled turns with no new assistant response
    if (!turn.hasAssistantResponse) {
      if (
        payload.terminationReason === 'USER_CANCELED' &&
        parsed.nextLineIndex !== state.lastTranscriptLine
      ) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          lastTranscriptLine: parsed.nextLineIndex,
        })
      }
      return {}
    }

    for (const highlight of turn.highlights) {
      engine.recordSessionHighlight(
        sessionId,
        project.projectId,
        highlight.seq,
        highlight.role,
        highlight.content,
        'agy',
      )
    }

    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: project.projectId,
      sessionId,
      eventId: `agy:${sessionId}:L${parsed.startLineIndex}-${parsed.nextLineIndex}`,
      userPrompt: turn.userPrompt,
      assistantResponse: turn.assistantResponse,
      toolSummary: turn.toolSummary,
    })

    engine.updateSessionState(sessionId, project.projectId, isSubagent, {
      sourceHarness: 'agy',
      lastTranscriptLine: parsed.nextLineIndex,
    })

    return {}
  } finally {
    if (ownsEngine) {
      engine.dispose()
    }
  }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function runHookCli(): Promise<void> {
  if (isInternalInvocationEnv(process.env)) {
    process.stdout.write('{}\n')
    return
  }

  try {
    const raw = (await readStdinText()).trim()
    if (raw.length === 0) {
      process.stdout.write('{}\n')
      return
    }
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      process.stdout.write('{}\n')
      return
    }
    const result = await handleHookEvent(parsed as AgyHookPayload)
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory:hook-agy] fail-open error: ${msg}\n`)
    process.stdout.write('{}\n')
  }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isExecutedDirectly()) {
  void runHookCli().finally(() => {
    process.exitCode = 0
  })
}
