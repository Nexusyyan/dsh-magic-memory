/**
 * Native Antigravity (AGY) lifecycle hook entrypoint (`SessionStart`, `PreInvocation`, `Stop`).
 *
 * Design guarantees:
 * - Instant recursion guard (`AGY_INTERNAL_INVOCATION=1` / `MAGIC_MEMORY_INTERNAL=1`).
 * - Strict fail-open outer boundary: never crashes or blocks AGY; always outputs valid JSON (`{}`).
 * - Delegates baseline rendering, container-dir override, and bounded-latency Auto-Search recall
 *   to `@magic-memory/core`'s canonical `injection-coordinator.ts`.
 * - 100% KV-cache preservation: SHA-256 `lastUserInput` dedup defers tool-call loops with `{}`.
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  GLOBAL_PROJECT_ID,
  MemoryEngine,
  buildAndCommitBaseline,
  isEffectiveContainerDir,
  isMultiRepoContainerDir,
  normalizeCanonicalPath,
  resolveSharedDbPath,
  runAutoSearchRecall,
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
  readonly systemMessage: { readonly systemMessage: string }
}

export interface AgyHookOutput {
  readonly injectSteps?: readonly AgyInjectStep[]
}

export interface HandleHookOptions {
  readonly dbPath?: string
  readonly engine?: MemoryEngine
  readonly env?: NodeJS.ProcessEnv
}

interface ResolvedHookProject {
  readonly projectId: string
  readonly displayName: string
  readonly canonicalRoot: string
  readonly isContainerDir: boolean
  readonly isGlobalOnly: boolean
}

export function isInternalInvocationEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['AGY_INTERNAL_INVOCATION'] === '1' || env['MAGIC_MEMORY_INTERNAL'] === '1'
}

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex')
const toInjectStep = (text: string): AgyInjectStep => ({ systemMessage: { systemMessage: text } })

function resolveSessionId(payload: AgyHookPayload): string {
  const id = payload.conversationId?.trim()
  return id && id.length > 0 ? id : 'agy-default-session'
}

function toHookProject(
  engine: MemoryEngine,
  projectId: string,
  displayName: string,
  canonicalRoot: string,
  rawContainerDir: boolean,
): ResolvedHookProject {
  return {
    projectId,
    displayName,
    canonicalRoot,
    isContainerDir: isEffectiveContainerDir(engine, { projectId, isContainerDir: rawContainerDir }),
    isGlobalOnly: false,
  }
}

async function resolveProjectFast(
  engine: MemoryEngine,
  sessionId: string,
  projectDir: string | null,
  forceGitProbe: boolean,
): Promise<ResolvedHookProject> {
  if (projectDir === null) {
    const existingSession = engine.getSessionState(sessionId)
    if (existingSession?.projectId && existingSession.projectId !== GLOBAL_PROJECT_ID) {
      const existingProj = engine.getProject(existingSession.projectId)
      if (existingProj) {
        const rawContainer = existingProj.projectId.startsWith('dir:') ? isMultiRepoContainerDir(existingProj.canonicalRoot) : false
        return toHookProject(engine, existingProj.projectId, existingProj.displayName, existingProj.canonicalRoot, rawContainer)
      }
    }
    return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, canonicalRoot: '', isContainerDir: false, isGlobalOnly: true }
  }

  if (!forceGitProbe) {
    const normDir = normalizeCanonicalPath(projectDir)
    const existingSession = engine.getSessionState(sessionId)
    if (existingSession?.projectId) {
      const existingProj = engine.getProject(existingSession.projectId)
      if (existingProj?.canonicalRoot && (normDir === existingProj.canonicalRoot || normDir.startsWith(`${existingProj.canonicalRoot}/`))) {
        const rawContainer = existingProj.projectId.startsWith('dir:') ? isMultiRepoContainerDir(existingProj.canonicalRoot) : false
        return toHookProject(engine, existingProj.projectId, existingProj.displayName, existingProj.canonicalRoot, rawContainer)
      }
    }

    for (const proj of engine.listProjects()) {
      if (proj.canonicalRoot && normDir === proj.canonicalRoot) {
        const rawContainer = proj.projectId.startsWith('dir:') ? isMultiRepoContainerDir(proj.canonicalRoot) : false
        return toHookProject(engine, proj.projectId, proj.displayName, proj.canonicalRoot, rawContainer)
      }
    }
  }

  const resolved = await engine.resolveAndRegisterProject(projectDir)
  return toHookProject(engine, resolved.projectId, resolved.displayName, resolved.canonicalRoot, resolved.isContainerDir)
}

export async function handleHookEvent(
  payload: AgyHookPayload,
  options: HandleHookOptions = {},
): Promise<AgyHookOutput> {
  const env = options.env ?? process.env
  if (isInternalInvocationEnv(env)) return {}

  const eventName = payload.hookEventName?.trim()
  if (eventName !== 'SessionStart' && eventName !== 'PreInvocation' && eventName !== 'Stop') return {}

  const ownsEngine = !options.engine
  const engine = options.engine ?? new MemoryEngine({ dbPath: options.dbPath ?? resolveSharedDbPath(env) }, { defaultHarness: 'agy' })

  try {
    const cfg = engine.getConfig()
    if (!cfg.enabled) return {}

    const sessionId = resolveSessionId(payload)
    const projectDir = resolveHookProjectDir(payload, env, import.meta.url)

    // -- 1. SessionStart ------------------------------------------------------
    if (eventName === 'SessionStart') {
      const project = await resolveProjectFast(engine, sessionId, projectDir, true)
      const currentLineCount = countTranscriptLines(payload.transcriptPath)
      const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
      const cleanedStartInput = cleanUserInput(payload.lastUserInput ?? '')

      // Main sessions write step 0 (USER_INPUT) before SessionStart, while subagents fire
      // SessionStart on an empty transcript with empty lastUserInput. Defer when isolated.
      const deferForSubagentCheck =
        cfg.subagentPolicy !== 'full'
        && (transcriptKind === 'subagent' || (transcriptKind === 'empty' && cleanedStartInput.length === 0))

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

      const baseline = buildAndCommitBaseline(engine, {
        sessionId,
        projectId: project.projectId,
        displayName: project.displayName,
        sourceHarness: 'agy',
        isSubagent,
        isContainerDir: project.isContainerDir,
        isGlobalOnly: project.isGlobalOnly,
        lastTranscriptLine: currentLineCount,
        incTotalSteps: 1,
      })
      return baseline.rendered ? { injectSteps: [toInjectStep(baseline.rendered.text)] } : {}
    }

    // -- 2. PreInvocation -----------------------------------------------------
    if (eventName === 'PreInvocation') {
      const project = await resolveProjectFast(engine, sessionId, projectDir, false)
      const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
      const cleanedInput = cleanUserInput(payload.lastUserInput ?? '')
      const state = engine.ensureSessionState(sessionId, project.projectId, transcriptKind === 'subagent', 'agy')

      const isSubagent =
        transcriptKind === 'subagent'
          ? true
          : transcriptKind === 'main' || cleanedInput.length > 0
            ? false
            : state.isSubagent

      if (isSubagent && cfg.subagentPolicy !== 'full') {
        engine.updateSessionState(sessionId, project.projectId, true, {
          sourceHarness: 'agy',
          incTotalSteps: 1,
          incDeferSteps: 1,
        })
        return {}
      }

      const injectSteps: AgyInjectStep[] = []
      let didInitialBaseline = false

      // 0. Lazy fallback baseline for main sessions whose SessionStart fired on an empty transcript
      if (cfg.injectOnStart && state.baselineInjectedAt === null) {
        const baseline = buildAndCommitBaseline(engine, {
          sessionId,
          projectId: project.projectId,
          displayName: project.displayName,
          sourceHarness: 'agy',
          isSubagent,
          isContainerDir: project.isContainerDir,
          isGlobalOnly: project.isGlobalOnly,
        })
        if (baseline.rendered) injectSteps.push(toInjectStep(baseline.rendered.text))
        didInitialBaseline = true
      }

      // 1. Incremental check for a new Compaction CHECKPOINT (ignoring Browser checkpoints)
      if (!didInitialBaseline && cfg.reanchorAfterCompaction && payload.transcriptPath) {
        const scan = scanForCompactionSince(payload.transcriptPath, state.lastTranscriptLine)
        if (scan.hasCompaction && scan.latestCompactionLine !== null) {
          const compactionWatermark = scan.latestCompactionLine + 1
          const isNewCompaction = compactionWatermark > state.lastCompactionSeq || scan.totalLines < state.lastTranscriptLine
          if (isNewCompaction) {
            const nextTranscriptLine = scan.totalLines < state.lastTranscriptLine
              ? compactionWatermark
              : Math.max(state.lastTranscriptLine, compactionWatermark)
            const baseline = buildAndCommitBaseline(engine, {
              sessionId,
              projectId: project.projectId,
              displayName: project.displayName,
              sourceHarness: 'agy',
              isSubagent,
              isContainerDir: project.isContainerDir,
              isGlobalOnly: project.isGlobalOnly,
              isReanchor: true,
              lastCompactionSeq: compactionWatermark,
              lastTranscriptLine: nextTranscriptLine,
            })
            if (baseline.rendered) injectSteps.push(toInjectStep(baseline.rendered.text))
          }
        }
      }

      // 2. Deduplicate lastUserInput by SHA-256 to preserve 100% KV-cache during tool-call loops
      const inputHash = cleanedInput.length > 0 ? sha256Hex(cleanedInput) : null
      if (!inputHash || inputHash === state.lastUserInputHash) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          incTotalSteps: 1,
          incDeferSteps: injectSteps.length === 0 ? 1 : 0,
        })
        return injectSteps.length > 0 ? { injectSteps } : {}
      }

      // 3. Genuine new user input: run bounded-latency Auto-Search recall via InjectionCoordinator
      const recall = await runAutoSearchRecall(engine, {
        sessionId,
        projectId: project.projectId,
        sourceHarness: 'agy',
        rawPrompt: cleanedInput,
        isSubagent,
        isContainerDir: project.isContainerDir,
        isGlobalOnly: project.isGlobalOnly,
      })
      if (recall) injectSteps.push(toInjectStep(recall.hint.text))

      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness: 'agy',
        lastUserInputHash: inputHash,
        incTotalSteps: 1,
        incDeferSteps: injectSteps.length === 0 ? 1 : 0,
      })
      return injectSteps.length > 0 ? { injectSteps } : {}
    }

    // -- 3. Stop --------------------------------------------------------------
    if (!payload.transcriptPath) return {}

    const project = await resolveProjectFast(engine, sessionId, projectDir, false)
    const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
    const state = engine.ensureSessionState(sessionId, project.projectId, transcriptKind === 'subagent', 'agy')
    const isSubagent = state.isSubagent || transcriptKind === 'subagent'

    if (
      (isSubagent && cfg.subagentPolicy !== 'full')
      || project.isContainerDir
      || (project.isGlobalOnly && !cfg.extractor.enabled)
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
    if (parsed.nextLineIndex === state.lastTranscriptLine && parsed.entries.length === 0) return {}

    const turn = extractTurnFromSteps(parsed.entries, payload.lastUserInput)
    if (!turn.hasAssistantResponse) {
      if (payload.terminationReason === 'USER_CANCELED' && parsed.nextLineIndex !== state.lastTranscriptLine) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          lastTranscriptLine: parsed.nextLineIndex,
        })
      }
      return {}
    }

    for (const hl of turn.highlights) {
      engine.recordSessionHighlight(sessionId, project.projectId, hl.seq, hl.role, hl.content, 'agy')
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
    if (ownsEngine) engine.dispose()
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
    if (!raw) {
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
    process.stderr.write(`[magic-memory:hook-agy] fail-open error: ${err instanceof Error ? err.message : String(err)}\n`)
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
