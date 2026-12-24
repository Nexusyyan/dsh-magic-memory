/**
 * Unified AI-First runtime `doctor` and `status` diagnostics for `@magic-memory/daemon`.
 * All outputs are strictly read-only (unless `repair: true`) and secret-redacted.
 */

import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  GLOBAL_PROJECT_ID,
  normalizeCanonicalPath,
  readLastStructuredError,
  redactSensitiveValue,
  resolveEngineLogsDir,
  resolveSharedConfigPath,
  resolveSharedHomeDir,
  type DoctorCheckItem,
  type DoctorCheckResult,
  type MemoryEngine,
  type PublicSettings,
  type StructuredLogEntry,
  type TurnQueueStats,
} from '@magic-memory/core'
import { probeLocalDaemon, readDaemonStateFile } from '../client/daemon-client.js'
import {
  CORE_VERSION,
  DAEMON_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  evaluateDaemonWorkerHealth,
  resolveDaemonStatePath,
  resolveDaemonTokenPath,
} from '../server/daemon-server.js'
import { resolveDaemonHookSocketPath } from '../server/hook-socket-server.js'

export interface FullDoctorOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly repair?: boolean
  readonly host?: string
  readonly port?: number
  readonly tokenPath?: string
}

export interface RuntimeStatusSnapshot {
  readonly version: string
  readonly coreVersion: string
  readonly profileDir: string
  readonly dbPath: string
  readonly configPath: string
  readonly logsDir: string
  readonly hookSocketPath: string
  readonly config: PublicSettings
  readonly storage: {
    readonly schemaVersion: number
    readonly journalMode: string
    readonly dbSizeBytes: number
    readonly projectsCount: number
    readonly activeMemories: number
    readonly globalProfileCount: number
    readonly episodesCount: number
  }
  readonly queue: TurnQueueStats
  readonly daemon: {
    readonly running: boolean
    readonly url: string | null
    readonly pid: number | null
    readonly dbMatches: boolean
    readonly workerHealthy: boolean | null
    readonly workerWarnings: readonly string[]
    readonly hookSocketPath: string | null
    readonly reason: string
  }
  readonly lastError: StructuredLogEntry | null
}

function checkSharedConfigReadOnly(configPath: string): DoctorCheckItem {
  if (!existsSync(configPath)) {
    return {
      id: 'config.shared',
      ok: true,
      detail: `No config.json at ${configPath} (using built-in defaults)`,
      hint: '',
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        id: 'config.shared',
        ok: false,
        detail: `config.json at ${configPath} is not a JSON object`,
        hint: 'Inspect or replace config.json with a valid JSON object (corrupt copies are backed up to .corrupt.<ts>).',
      }
    }
    return {
      id: 'config.shared',
      ok: true,
      detail: `Valid config.json at ${configPath}`,
      hint: '',
    }
  } catch (err: unknown) {
    return {
      id: 'config.shared',
      ok: false,
      detail: `Malformed config.json at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'Fix JSON syntax in config.json or remove it to regenerate defaults.',
    }
  }
}

function checkLlmConfiguration(engine: MemoryEngine, env: NodeJS.ProcessEnv): DoctorCheckItem {
  const cfg = engine.getConfig()
  const workerDiag = evaluateDaemonWorkerHealth(engine, undefined, env)
  const isDefaultHostDelegated =
    cfg.llm.mode === 'host-or-http'
    && cfg.llm.endpoint.trim().length === 0
    && cfg.llm.model.trim().length === 0
    && cfg.extractor.provider !== 'agy-acp'
    && cfg.dreamer.provider !== 'agy-acp'

  if (workerDiag.workerHealthy) {
    return {
      id: 'config.llm',
      ok: true,
      detail: `Background LLM mode="${cfg.llm.mode}" ready`,
      hint: '',
    }
  }
  if (isDefaultHostDelegated) {
    return {
      id: 'config.llm',
      ok: true,
      detail: 'Background LLM mode="host-or-http" (host-delegated default; no standalone HTTP endpoint configured yet)',
      hint: 'Optional: configure HTTP endpoint/model or llm.mode="agy-acp" for headless daemon extraction.',
    }
  }
  return {
    id: 'config.llm',
    ok: false,
    detail: workerDiag.workerWarnings.join(' '),
    hint: 'Update LLM endpoint, model, API key / env var, or agy binary path in settings.',
  }
}

function canonicalDbEqual(a: string | undefined, b: string | undefined): boolean {
  const ta = a?.trim() ?? ''
  const tb = b?.trim() ?? ''
  if (!ta || !tb || ta === ':memory:' || tb === ':memory:') return false
  const na = normalizeCanonicalPath(ta)
  const nb = normalizeCanonicalPath(tb)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

async function checkDaemonConnectivity(
  engine: MemoryEngine,
  env: NodeJS.ProcessEnv,
  options: { readonly tokenPath?: string },
): Promise<DoctorCheckItem> {
  const statePath = resolveDaemonStatePath(env)
  if (!existsSync(statePath)) {
    return {
      id: 'daemon.connectivity',
      ok: true,
      detail: 'Daemon is not running in this profile (optional for standalone CLI/MCP)',
      hint: 'Start the background daemon with `magic-memory daemon start` when needed.',
    }
  }
  const state = readDaemonStateFile(statePath, env)
  if (state?.dbPath && !canonicalDbEqual(state.dbPath, engine.storage.path)) {
    return {
      id: 'daemon.connectivity',
      ok: true,
      detail: `Shared-home daemon targets another database (${state.dbPath}); standalone DB runs independently`,
      hint: 'Pass --profile <dir> to isolate daemon state alongside this database.',
    }
  }
  const probe = await probeLocalDaemon({
    env,
    statePath,
    tokenPath: options.tokenPath ?? resolveDaemonTokenPath(env),
    expectedDbPath: engine.storage.path,
    timeoutMs: 800,
  })
  if (probe.ok) {
    return {
      id: 'daemon.connectivity',
      ok: probe.dbMatches,
      detail: probe.dbMatches
        ? `Daemon online at ${probe.url} (pid=${probe.health.pid ?? probe.state?.pid ?? 'unknown'}, hookSocket=${probe.health.hookSocketPath ?? 'off'})`
        : `Daemon online at ${probe.url} but bound to a different DB (${probe.health.dbPath ?? 'unknown'})`,
      hint: probe.dbMatches ? '' : 'Pass matching --profile or restart the daemon against the target database.',
    }
  }
  return {
    id: 'daemon.connectivity',
    ok: false,
    detail: `Daemon state file exists at ${statePath} but probe failed (${probe.reason})`,
    hint: 'Run `magic-memory daemon start` or remove the stale daemon.json file.',
  }
}

function checkNativeHookClient(env: NodeJS.ProcessEnv): DoctorCheckItem {
  const sharedHome = resolveSharedHomeDir(env)
  const binName = process.platform === 'win32' ? 'hook-agy-fast.exe' : 'hook-agy-fast'
  const stagedPath = join(sharedHome, 'runtime', binName)
  if (existsSync(stagedPath)) {
    try {
      accessSync(stagedPath, process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK)
      return {
        id: 'native.hook_client',
        ok: true,
        detail: `Native hook client staged at ${stagedPath}`,
        hint: '',
      }
    } catch {
      return {
        id: 'native.hook_client',
        ok: false,
        detail: `Native hook client at ${stagedPath} is not executable`,
        hint: `Run \`chmod +x ${stagedPath}\` or reinstall via \`pnpm run install:agy\`.`,
      }
    }
  }
  return {
    id: 'native.hook_client',
    ok: true,
    detail: 'Native hook client not staged in this profile (hooks fall back to Node.js)',
    hint: 'Optional: stage native hook client via `pnpm run install:agy`.',
  }
}

function checkLogsDirectory(logsDir: string): DoctorCheckItem {
  if (!existsSync(logsDir)) {
    return {
      id: 'logs.directory',
      ok: true,
      detail: `Logs directory ${logsDir} will be created on first log write`,
      hint: '',
    }
  }
  try {
    accessSync(logsDir, fsConstants.R_OK | fsConstants.W_OK)
    return {
      id: 'logs.directory',
      ok: true,
      detail: `Structured JSONL logs directory writable at ${logsDir}`,
      hint: '',
    }
  } catch (err: unknown) {
    return {
      id: 'logs.directory',
      ok: false,
      detail: `Logs directory ${logsDir} is not writable: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'Check directory permissions or set MAGIC_MEMORY_PROFILE to a writable directory.',
    }
  }
}

export async function runFullDoctor(
  engine: MemoryEngine,
  options: FullDoctorOptions = {},
): Promise<DoctorCheckResult> {
  const env = options.env ?? process.env
  const base = engine.maintenance.runDoctor({ repair: options.repair === true })
  const configPath = resolveSharedConfigPath(env)
  const logsDir = resolveEngineLogsDir(engine.storage.path, env) ?? join(resolveSharedHomeDir(env), 'logs')

  const extraChecks: DoctorCheckItem[] = [
    checkSharedConfigReadOnly(configPath),
    checkLlmConfiguration(engine, env),
    await checkDaemonConnectivity(engine, env, { tokenPath: options.tokenPath }),
    checkNativeHookClient(env),
    checkLogsDirectory(logsDir),
  ]

  const checks: DoctorCheckItem[] = [...base.checks, ...extraChecks]
  const warnings: string[] = [
    ...base.warnings,
    ...extraChecks.filter(c => !c.ok).map(c => `${c.id}: ${c.detail}`),
  ]
  const healthy = checks.every(c => c.ok)

  return {
    ...base,
    ok: healthy,
    healthy,
    version: DAEMON_VERSION,
    checks,
    warnings,
  }
}

export async function collectRuntimeStatus(
  engine: MemoryEngine,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly host?: string
    readonly port?: number
    readonly tokenPath?: string
  } = {},
): Promise<RuntimeStatusSnapshot> {
  const env = options.env ?? process.env
  const profileDir = resolveSharedHomeDir(env)
  const configPath = resolveSharedConfigPath(env)
  const logsDir = resolveEngineLogsDir(engine.storage.path, env) ?? join(profileDir, 'logs')
  const hookSocketPath = resolveDaemonHookSocketPath(env)
  const statePath = resolveDaemonStatePath(env)
  const tokenPath = options.tokenPath ?? resolveDaemonTokenPath(env)

  const state = existsSync(statePath) ? readDaemonStateFile(statePath, env) : null
  const explicitUrl = options.host || options.port
    ? `http://${options.host ?? DEFAULT_DAEMON_HOST}:${options.port ?? DEFAULT_DAEMON_PORT}`
    : undefined

  let daemonInfo: RuntimeStatusSnapshot['daemon']
  if (!state && !explicitUrl) {
    daemonInfo = {
      running: false,
      url: null,
      pid: null,
      dbMatches: false,
      workerHealthy: null,
      workerWarnings: [],
      hookSocketPath: null,
      reason: 'not_running',
    }
  } else {
    const probe = await probeLocalDaemon({
      env,
      statePath,
      tokenPath,
      url: explicitUrl,
      expectedDbPath: engine.storage.path,
      timeoutMs: 800,
    })
    if (probe.ok) {
      daemonInfo = {
        running: true,
        url: probe.url,
        pid: probe.health.pid ?? probe.state?.pid ?? null,
        dbMatches: probe.dbMatches,
        workerHealthy: typeof probe.health.workerHealthy === 'boolean' ? probe.health.workerHealthy : null,
        workerWarnings: probe.health.workerWarnings ?? [],
        hookSocketPath: probe.health.hookSocketPath ?? probe.state?.hookSocketPath ?? null,
        reason: 'ok',
      }
    } else {
      daemonInfo = {
        running: false,
        url: probe.url ?? null,
        pid: probe.state?.pid ?? null,
        dbMatches: false,
        workerHealthy: null,
        workerWarnings: [],
        hookSocketPath: probe.state?.hookSocketPath ?? null,
        reason: probe.reason,
      }
    }
  }

  const projects = engine.listProjects({ includeGlobal: false })
  const activeMemories = Number(
    (
      engine.storage.db
        .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active' AND project_id != ?")
        .get(GLOBAL_PROJECT_ID) as { cnt?: number } | undefined
    )?.cnt ?? 0,
  )
  const globalProfileCount = Number(
    (
      engine.storage.db
        .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active' AND project_id = ?")
        .get(GLOBAL_PROJECT_ID) as { cnt?: number } | undefined
    )?.cnt ?? 0,
  )
  const episodesCount = Number(
    (engine.storage.db.prepare('SELECT COUNT(*) AS cnt FROM session_episodes').get() as { cnt?: number } | undefined)
      ?.cnt ?? 0,
  )

  return {
    version: DAEMON_VERSION,
    coreVersion: CORE_VERSION,
    profileDir,
    dbPath: engine.storage.path,
    configPath,
    logsDir,
    hookSocketPath,
    config: redactSensitiveValue(engine.getPublicSettings()) as PublicSettings,
    storage: {
      schemaVersion: engine.storage.getCurrentSchemaVersion(),
      journalMode: engine.storage.getJournalMode(),
      dbSizeBytes: engine.storage.getFileSizeBytes(),
      projectsCount: projects.length,
      activeMemories,
      globalProfileCount,
      episodesCount,
    },
    queue: engine.turnQueue.getQueueStats(),
    daemon: daemonInfo,
    lastError: readLastStructuredError({ env, logsDir }),
  }
}
