/**
 * Canonical Antigravity (AGY) lifecycle hook handler (`SessionStart`, `PreInvocation`, `Stop`)
 * shared between the persistent `magic-memoryd` Unix-socket hook server and the standalone
 * `plugin-agy` CLI fallback entrypoint.
 *
 * Performance & reliability guarantees:
 * - Instant recursion guard (`AGY_INTERNAL_INVOCATION=1` / `MAGIC_MEMORY_INTERNAL=1`).
 * - Zero-fork `git:*` fast path on `SessionStart` when a registered git project already matches
 *   `canonical_root` with `.git` present on disk.
 * - O(1) incremental byte-offset transcript scanning (`agy-transcript-parser.ts`).
 * - Optional coalesced telemetry buffering (`DeferredTelemetryBuffer`) in persistent daemon mode
 *   so steady-state `PreInvocation` tool loops perform zero SQLite write transactions.
 * - 100% KV-cache preservation: SHA-256 `lastUserInput` dedup defers tool-call loops with `{}`.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveSharedDbPath } from '../config.js'
import { MemoryEngine } from '../engine/memory-engine.js'
import { redactSecrets } from '../search/tokenizer.js'
import { GLOBAL_PROJECT_ID } from '../shared/types.js'
import { isMultiRepoContainerDir, normalizeCanonicalPath } from '../storage/project-identity.js'
import { GLOBAL_DISPLAY_NAME, isEphemeralWorkspaceDir, resolveHookProjectDir } from './agy-project-context.js'
import {
  cleanUserInput,
  countTranscriptLines,
  extractLatestQuotedContext,
  extractTurnFromSteps,
  inspectTranscriptBaselinePresence,
  inspectTranscriptSessionKind,
  parseTranscriptIncremental,
  scanForCompactionSince,
} from './agy-transcript-parser.js'
import {
  buildAndCommitBaseline,
  isEffectiveContainerDir,
  runAutoSearchRecall,
} from './injection-coordinator.js'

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

interface PendingDeferDelta {
  projectId: string
  isSubagent: boolean
  totalSteps: number
  deferSteps: number
}

/**
 * Coalesces steady-state `PreInvocation` tool-loop defer counter increments in memory for
 * persistent daemon runtimes, eliminating per-tool-call SQLite write transactions while
 * flushing deterministically before non-defer writes, on debounce timer, and on shutdown.
 */
export class DeferredTelemetryBuffer {
  private readonly pending = new Map<string, PendingDeferDelta>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private readonly flushIntervalMs: number

  constructor(
    private readonly engine: MemoryEngine,
    flushIntervalMs = 1_500,
  ) {
    this.flushIntervalMs = Math.max(50, flushIntervalMs)
  }

  recordDefer(sessionId: string, projectId: string, isSubagent: boolean): void {
    const existing = this.pending.get(sessionId)
    if (existing) {
      existing.projectId = projectId
      existing.isSubagent = isSubagent
      existing.totalSteps += 1
      existing.deferSteps += 1
    } else {
      this.pending.set(sessionId, { projectId, isSubagent, totalSteps: 1, deferSteps: 1 })
    }
    this.scheduleFlush()
  }

  flushSession(sessionId: string): void {
    const delta = this.pending.get(sessionId)
    if (!delta) return
    this.pending.delete(sessionId)
    if (this.engine.storage.isClosed()) return
    try {
      this.engine.updateSessionState(sessionId, delta.projectId, delta.isSubagent, {
        sourceHarness: 'agy',
        incTotalSteps: delta.totalSteps,
        incDeferSteps: delta.deferSteps,
      })
    } catch {
      // Fail-open on telemetry flush errors
    }
  }

  flushAll(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.pending.size === 0 || this.engine.storage.isClosed()) {
      this.pending.clear()
      return
    }
    const entries = Array.from(this.pending.entries())
    this.pending.clear()
    try {
      this.engine.storage.transaction(() => {
        for (const [sessionId, delta] of entries) {
          this.engine.updateSessionState(sessionId, delta.projectId, delta.isSubagent, {
            sourceHarness: 'agy',
            incTotalSteps: delta.totalSteps,
            incDeferSteps: delta.deferSteps,
          })
        }
      })
    } catch {
      // Fail-open on telemetry flush errors
    }
  }

  dispose(): void {
    this.flushAll()
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flushAll()
    }, this.flushIntervalMs)
    this.flushTimer.unref?.()
  }
}

export const HOOK_RESPONSE_CACHE_TTL_MS = 30_000
const MAX_HOOK_RESPONSE_CACHE_ENTRIES = 256
const HOOK_RESP_META_PREFIX = 'hook_resp:'

interface CachedHookResponseEntry {
  readonly output: AgyHookOutput
  readonly invocationMarker: string
  readonly expiresAt: number
}

/**
 * Short-lived idempotent response cache keyed by `(sessionId, hookEvent, promptHash)`.
 * Prevents "commit-then-dropped-response" loss when a hook times out on the socket and
 * replays or falls back to standalone Node, while preserving KV-cache defer whenever
 * `invocationNum`/`executionNum`/`initialNumSteps` advances in a tool-call loop.
 */
export class HookResponseCache {
  private readonly entries = new Map<string, CachedHookResponseEntry>()

  static makeKey(sessionId: string, hookEvent: string, promptHash: string): string {
    return `${sessionId}\0${hookEvent}\0${promptHash}`
  }

  get(
    sessionId: string,
    hookEvent: string,
    promptHash: string,
    invocationMarker: string,
    now: number = Date.now(),
  ): AgyHookOutput | null {
    const key = HookResponseCache.makeKey(sessionId, hookEvent, promptHash)
    const entry = this.entries.get(key)
    if (!entry) return null
    if (entry.expiresAt <= now) {
      this.entries.delete(key)
      return null
    }
    if (entry.invocationMarker !== invocationMarker) return null
    return entry.output
  }

  set(
    sessionId: string,
    hookEvent: string,
    promptHash: string,
    invocationMarker: string,
    output: AgyHookOutput,
    ttlMs: number = HOOK_RESPONSE_CACHE_TTL_MS,
    now: number = Date.now(),
  ): void {
    const key = HookResponseCache.makeKey(sessionId, hookEvent, promptHash)
    this.entries.delete(key)
    this.entries.set(key, {
      output,
      invocationMarker,
      expiresAt: now + Math.max(100, Math.round(ttlMs)),
    })
    while (this.entries.size > MAX_HOOK_RESPONSE_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}

const hookResponseCacheByEngine = new WeakMap<MemoryEngine, HookResponseCache>()

export function getHookResponseCache(engine: MemoryEngine): HookResponseCache {
  let cache = hookResponseCacheByEngine.get(engine)
  if (!cache) {
    cache = new HookResponseCache()
    hookResponseCacheByEngine.set(engine, cache)
  }
  return cache
}

function formatInvocationMarker(payload: AgyHookPayload): string {
  return `${payload.invocationNum ?? ''}:${payload.executionNum ?? ''}:${payload.initialNumSteps ?? ''}`
}

function dbHookResponseMetaKey(sessionId: string, hookEvent: string, promptHash: string): string {
  const digest = sha256Hex(`${sessionId}\0${hookEvent}\0${promptHash}`).slice(0, 32)
  return `${HOOK_RESP_META_PREFIX}${digest}`
}

function readCachedHookResponse(
  engine: MemoryEngine,
  cache: HookResponseCache,
  sessionId: string,
  hookEvent: string,
  promptHash: string,
  invocationMarker: string,
  now: number,
): AgyHookOutput | null {
  const memHit = cache.get(sessionId, hookEvent, promptHash, invocationMarker, now)
  if (memHit) return memHit

  if (engine.storage.schemaVersion < 6) return null
  try {
    const metaKey = dbHookResponseMetaKey(sessionId, hookEvent, promptHash)
    const row = engine.storage
      .prepareCached('SELECT value FROM db_runtime_meta WHERE key = ?')
      .get(metaKey) as { value?: string } | undefined
    if (!row?.value) return null
    const parsed = JSON.parse(row.value) as Partial<CachedHookResponseEntry>
    if (
      typeof parsed.expiresAt !== 'number'
      || parsed.expiresAt <= now
      || parsed.invocationMarker !== invocationMarker
      || !parsed.output
      || typeof parsed.output !== 'object'
    ) {
      return null
    }
    cache.set(sessionId, hookEvent, promptHash, invocationMarker, parsed.output, parsed.expiresAt - now, now)
    return parsed.output
  } catch {
    return null
  }
}

function writeCachedHookResponse(
  engine: MemoryEngine,
  cache: HookResponseCache,
  sessionId: string,
  hookEvent: string,
  promptHash: string,
  invocationMarker: string,
  output: AgyHookOutput,
  ttlMs: number,
  now: number,
): void {
  if (!output.injectSteps || output.injectSteps.length === 0) return
  const effectiveTtl = Math.max(100, Math.round(ttlMs))
  cache.set(sessionId, hookEvent, promptHash, invocationMarker, output, effectiveTtl, now)
  if (engine.storage.readOnly || engine.storage.schemaVersion < 6) return
  try {
    const metaKey = dbHookResponseMetaKey(sessionId, hookEvent, promptHash)
    const serialized = JSON.stringify({
      output,
      invocationMarker,
      expiresAt: now + effectiveTtl,
    })
    engine.storage.transaction(() => {
      engine.storage.db
        .prepare(
          `INSERT INTO db_runtime_meta (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(metaKey, serialized, now)
      engine.storage.db
        .prepare("DELETE FROM db_runtime_meta WHERE key LIKE 'hook_resp:%' AND updated_at < ?")
        .run(now - Math.max(effectiveTtl, HOOK_RESPONSE_CACHE_TTL_MS))
    })
  } catch {
    // Fail-open: in-memory cache still preserves idempotency
  }
}

export interface HandleAgyHookOptions {
  readonly dbPath?: string
  readonly engine?: MemoryEngine
  readonly env?: NodeJS.ProcessEnv
  readonly entryFileUrl?: string
  /** Optional SQLite busy_timeout override when creating a standalone fallback engine. */
  readonly busyTimeoutMs?: number
  /** Optional persistent-daemon telemetry coalescer for zero-SQL tool-loop defers. */
  readonly telemetryBuffer?: DeferredTelemetryBuffer
  /** Enable cross-session Decision-2 LRU cache (safe for persistent daemon). */
  readonly enableDecisionCache?: boolean
  /** Optional hot-path abort signal (e.g. from HookSocketServer timeout budget). */
  readonly signal?: AbortSignal
  /** Optional Auto-Search total latency budget override in ms (default 1500ms). */
  readonly maxLatencyMs?: number
  /** Optional custom idempotent response cache instance. */
  readonly responseCache?: HookResponseCache
  /** Optional idempotent response cache TTL override in ms (default 30000ms). */
  readonly responseCacheTtlMs?: number
  /** Optional clock override for deterministic TTL testing. */
  readonly now?: () => number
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
      if (existingProj && !isEphemeralWorkspaceDir(existingProj.canonicalRoot)) {
        const rawContainer = existingProj.projectId.startsWith('dir:') ? isMultiRepoContainerDir(existingProj.canonicalRoot) : false
        return toHookProject(engine, existingProj.projectId, existingProj.displayName, existingProj.canonicalRoot, rawContainer)
      }
    }
    return { projectId: GLOBAL_PROJECT_ID, displayName: GLOBAL_DISPLAY_NAME, canonicalRoot: '', isContainerDir: false, isGlobalOnly: true }
  }

  // 1. Warm in-process ProjectIdentityResolver cache (10-min TTL in persistent daemon)
  const cachedIdentity = engine.projectResolver.getCached(projectDir)
  if (cachedIdentity) {
    const existingProj = engine.getProject(cachedIdentity.projectId)
    if (existingProj) {
      return toHookProject(
        engine,
        existingProj.projectId,
        existingProj.displayName,
        existingProj.canonicalRoot,
        cachedIdentity.isContainerDir,
      )
    }
  }

  const normDir = normalizeCanonicalPath(projectDir)

  // 2. Fast DB lookup by session or exact canonical_root match
  const existingSession = engine.getSessionState(sessionId)
  if (!forceGitProbe && existingSession?.projectId) {
    const existingProj = engine.getProject(existingSession.projectId)
    if (existingProj?.canonicalRoot && (normDir === existingProj.canonicalRoot || normDir.startsWith(`${existingProj.canonicalRoot}/`))) {
      const rawContainer = existingProj.projectId.startsWith('dir:') ? isMultiRepoContainerDir(existingProj.canonicalRoot) : false
      return toHookProject(engine, existingProj.projectId, existingProj.displayName, existingProj.canonicalRoot, rawContainer)
    }
  }

  for (const proj of engine.listProjects()) {
    if (!proj.canonicalRoot || normDir !== proj.canonicalRoot) continue
    // On SessionStart (`forceGitProbe=true`), reuse an already-registered `git:*` root
    // without spawning two `git` subprocesses whenever `.git` is still present on disk.
    if (proj.projectId.startsWith('git:') && existsSync(join(proj.canonicalRoot, '.git'))) {
      return toHookProject(engine, proj.projectId, proj.displayName, proj.canonicalRoot, false)
    }
    if (!forceGitProbe) {
      const rawContainer = proj.projectId.startsWith('dir:') ? isMultiRepoContainerDir(proj.canonicalRoot) : false
      return toHookProject(engine, proj.projectId, proj.displayName, proj.canonicalRoot, rawContainer)
    }
  }

  const resolved = await engine.resolveAndRegisterProject(projectDir)
  return toHookProject(engine, resolved.projectId, resolved.displayName, resolved.canonicalRoot, resolved.isContainerDir)
}

export async function handleAgyHookEvent(
  payload: AgyHookPayload,
  options: HandleAgyHookOptions = {},
): Promise<AgyHookOutput> {
  const env = options.env ?? process.env
  if (isInternalInvocationEnv(env)) return {}

  const eventName = payload.hookEventName?.trim()
  if (eventName !== 'SessionStart' && eventName !== 'PreInvocation' && eventName !== 'Stop') return {}

  const ownsEngine = !options.engine
  const engine = options.engine ?? new MemoryEngine(
    { dbPath: options.dbPath ?? resolveSharedDbPath(env) },
    { defaultHarness: 'agy', busyTimeoutMs: options.busyTimeoutMs },
  )

  try {
    const cfg = engine.getConfig()
    if (!cfg.enabled) return {}

    const sessionId = resolveSessionId(payload)
    const projectDir = resolveHookProjectDir(payload, env, options.entryFileUrl)
    const telemetryBuffer = options.telemetryBuffer
    const responseCache = options.responseCache ?? getHookResponseCache(engine)
    const responseCacheTtlMs = options.responseCacheTtlMs ?? HOOK_RESPONSE_CACHE_TTL_MS
    const now = options.now ? options.now() : Date.now()
    const invocationMarker = formatInvocationMarker(payload)

    // -- 1. SessionStart ------------------------------------------------------
    if (eventName === 'SessionStart') {
      const cleanedStartInput = cleanUserInput(payload.lastUserInput ?? '')
      const startPromptHash = cleanedStartInput.length > 0 ? sha256Hex(cleanedStartInput) : 'empty'
      const cachedStart = readCachedHookResponse(
        engine,
        responseCache,
        sessionId,
        'SessionStart',
        startPromptHash,
        invocationMarker,
        now,
      )
      if (cachedStart) return cachedStart

      telemetryBuffer?.flushSession(sessionId)
      const project = await resolveProjectFast(engine, sessionId, projectDir, true)
      const currentLineCount = countTranscriptLines(payload.transcriptPath)
      const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)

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
      const output: AgyHookOutput = baseline.rendered ? { injectSteps: [toInjectStep(baseline.rendered.text)] } : {}
      writeCachedHookResponse(
        engine,
        responseCache,
        sessionId,
        'SessionStart',
        startPromptHash,
        invocationMarker,
        output,
        responseCacheTtlMs,
        now,
      )
      return output
    }

    // -- 2. PreInvocation -----------------------------------------------------
    if (eventName === 'PreInvocation') {
      const project = await resolveProjectFast(engine, sessionId, projectDir, false)
      const transcriptKind = inspectTranscriptSessionKind(payload.transcriptPath)
      const cleanedInput = cleanUserInput(payload.lastUserInput ?? '')
      const existingState = engine.getSessionState(sessionId)
      const state = existingState ?? engine.ensureSessionState(sessionId, project.projectId, transcriptKind === 'subagent', 'agy')

      const isSubagent =
        transcriptKind === 'subagent'
          ? true
          : transcriptKind === 'main' || cleanedInput.length > 0
            ? false
            : state.isSubagent

      if (isSubagent && cfg.subagentPolicy !== 'full') {
        if (telemetryBuffer && existingState) {
          telemetryBuffer.recordDefer(sessionId, project.projectId, true)
        } else {
          engine.updateSessionState(sessionId, project.projectId, true, {
            sourceHarness: 'agy',
            incTotalSteps: 1,
            incDeferSteps: 1,
          })
        }
        return {}
      }

      // 2a. Idempotent replay check: if an identical invocation already committed this promptHash
      //     within TTL (e.g. client socket timed out and fell back to Node), return the cached injection!
      const inputHash = cleanedInput.length > 0 ? sha256Hex(cleanedInput) : null
      if (inputHash && inputHash === state.lastUserInputHash) {
        const replayed = readCachedHookResponse(
          engine,
          responseCache,
          sessionId,
          'PreInvocation',
          inputHash,
          invocationMarker,
          now,
        )
        if (replayed) return replayed
      }

      const injectSteps: AgyInjectStep[] = []
      let didInitialBaseline = false

      // 0. Lazy fallback baseline for main sessions whose SessionStart fired on an empty transcript.
      //    Skip injecting a duplicate baseline when the transcript already carries one (forked session)
      //    or starts at an inherited parent step_index (AGY Side-Question), while still committing
      //    session state and includedIds so Auto-Search deduplicates against inherited memories.
      if (cfg.injectOnStart && state.baselineInjectedAt === null) {
        telemetryBuffer?.flushSession(sessionId)
        const alreadyHasBaseline = inspectTranscriptBaselinePresence(payload.transcriptPath)
        const existingCompaction = alreadyHasBaseline && payload.transcriptPath
          ? scanForCompactionSince(payload.transcriptPath, 0)
          : null
        const baseline = buildAndCommitBaseline(engine, {
          sessionId,
          projectId: project.projectId,
          displayName: project.displayName,
          sourceHarness: 'agy',
          isSubagent,
          isContainerDir: project.isContainerDir,
          isGlobalOnly: project.isGlobalOnly,
          ...(existingCompaction?.latestCompactionLine !== null && existingCompaction?.latestCompactionLine !== undefined
            ? { lastCompactionSeq: existingCompaction.latestCompactionLine + 1 }
            : {}),
        })
        if (!alreadyHasBaseline && baseline.rendered) {
          injectSteps.push(toInjectStep(baseline.rendered.text))
        }
        didInitialBaseline = true
      }

      // 1. Incremental check for a new Compaction CHECKPOINT (ignoring Browser checkpoints)
      if (!didInitialBaseline && cfg.reanchorAfterCompaction && payload.transcriptPath) {
        const scan = scanForCompactionSince(payload.transcriptPath, state.lastTranscriptLine)
        if (scan.hasCompaction && scan.latestCompactionLine !== null) {
          const compactionWatermark = scan.latestCompactionLine + 1
          const isNewCompaction = compactionWatermark > state.lastCompactionSeq || scan.totalLines < state.lastTranscriptLine
          if (isNewCompaction) {
            telemetryBuffer?.flushSession(sessionId)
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
      if (!inputHash || inputHash === state.lastUserInputHash) {
        if (injectSteps.length === 0 && telemetryBuffer && existingState) {
          telemetryBuffer.recordDefer(sessionId, project.projectId, isSubagent)
          return {}
        }
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness: 'agy',
          incTotalSteps: 1,
          incDeferSteps: injectSteps.length === 0 ? 1 : 0,
        })
        const output: AgyHookOutput = injectSteps.length > 0 ? { injectSteps } : {}
        if (inputHash && injectSteps.length > 0) {
          writeCachedHookResponse(
            engine,
            responseCache,
            sessionId,
            'PreInvocation',
            inputHash,
            invocationMarker,
            output,
            responseCacheTtlMs,
            now,
          )
        }
        return output
      }

      // 3. Genuine new user input: run bounded-latency Auto-Search recall via InjectionCoordinator
      telemetryBuffer?.flushSession(sessionId)
      let recallPrompt = cleanedInput
      if (/@\[Quote\]/i.test(cleanedInput) && payload.transcriptPath) {
        const quoted = extractLatestQuotedContext(payload.transcriptPath)
        if (quoted) {
          recallPrompt = `${cleanedInput}\n${quoted}`
        }
      }
      const recall = await runAutoSearchRecall(engine, {
        sessionId,
        projectId: project.projectId,
        sourceHarness: 'agy',
        rawPrompt: redactSecrets(recallPrompt),
        isSubagent,
        isContainerDir: project.isContainerDir,
        isGlobalOnly: project.isGlobalOnly,
        enableDecisionCache: options.enableDecisionCache === true,
        signal: options.signal,
        ...(options.maxLatencyMs !== undefined ? { maxLatencyMs: options.maxLatencyMs } : {}),
      })
      if (options.signal?.aborted) {
        // Caller timed out before commit; leave lastUserInputHash uncommitted so fallback runs fresh.
        return {}
      }
      if (recall) injectSteps.push(toInjectStep(recall.hint.text))

      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness: 'agy',
        lastUserInputHash: inputHash,
        incTotalSteps: 1,
        incDeferSteps: injectSteps.length === 0 ? 1 : 0,
      })
      const output: AgyHookOutput = injectSteps.length > 0 ? { injectSteps } : {}
      writeCachedHookResponse(
        engine,
        responseCache,
        sessionId,
        'PreInvocation',
        inputHash,
        invocationMarker,
        output,
        responseCacheTtlMs,
        now,
      )
      return output
    }

    // -- 3. Stop --------------------------------------------------------------
    telemetryBuffer?.flushSession(sessionId)
    if (!payload.transcriptPath) return {}

    // Mid-turn continuation pause (e.g. waiting on a background command, subagent, or Swarm
    // callback): defer enqueueing and leave `lastTranscriptLine` unadvanced so the complete turn
    // (including its final answer) is captured atomically once the turn finishes.
    if (payload.continuationActive === true) return {}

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
      engine.recordSessionHighlight(sessionId, project.projectId, hl.seq, hl.role, redactSecrets(hl.content), 'agy')
    }
    engine.turnQueue.enqueueTurn({
      sourceHarness: 'agy',
      projectId: project.projectId,
      sessionId,
      eventId: `agy:${sessionId}:L${parsed.startLineIndex}-${parsed.nextLineIndex}`,
      userPrompt: redactSecrets(turn.userPrompt),
      assistantResponse: redactSecrets(turn.assistantResponse),
      toolSummary: redactSecrets(turn.toolSummary),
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
