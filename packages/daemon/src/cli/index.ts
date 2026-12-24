#!/usr/bin/env node
/**
 * Unified `magic-memory` runtime CLI for daemon management, MCP Stdio server,
 * Calm-Memory turn queue control, online WAL snapshots, project management, and diagnostics.
 *
 * Safety invariants:
 * - `daemon install-launchd` / `uninstall-launchd` default to dry-run (render plist &
 *   exact `launchctl` command) and NEVER invoke `launchctl` unless `--apply` is passed.
 * - LaunchAgent stages self-contained runtime artifacts under `~/.magic-memory/runtime/`
 *   via atomic temp-file + rename so macOS launchd never hits Desktop/Documents TCC EPERM.
 * - `daemon start` verifies HTTP port bindability before starting background workers and
 *   never overwrites or removes another live daemon's `daemon.json`.
 */

import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  ALL_PROJECTS_SCOPE,
  DREAM_TASK_NAMES,
  MEMORY_CATEGORIES,
  MemoryEngine,
  QueueWorker,
  backupCorruptFile,
  classifyError,
  createAppError,
  defaultHintForCode,
  emitAuditEvent,
  executeCtxMemory,
  executeCtxSearch,
  formatCliErrorEnvelope,
  formatCliSuccessEnvelope,
  readRecentStructuredLogs,
  readSharedConfigFile,
  resolveEngineLogsDir,
  resolveSharedConfigPath,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  writeStructuredLog,
  type AppErrorCode,
  type DreamTaskName,
  type HarnessId,
  type LogLevel,
  type MemoryCategory,
} from '@magic-memory/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { MAGIC_MEMORY_MCP_INSTRUCTIONS, registerMemoryMcpTools } from '../mcp/tools.js'
import {
  CORE_VERSION,
  DAEMON_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DaemonServer,
  loadOrCreateDaemonToken,
  resolveDaemonStatePath,
  resolveDaemonTokenPath,
} from '../server/daemon-server.js'
import { createDebugBundle } from './debug-bundle.js'
import { collectRuntimeStatus, runFullDoctor } from './diagnostics.js'

export const LAUNCHD_LABEL = 'local.magic-memory.daemon'
export const LAUNCHD_PLIST_FILENAME = `${LAUNCHD_LABEL}.plist`
const LAUNCHCTL_TIMEOUT_MS = 15_000
const LAUNCHCTL_POLL_TIMEOUT_MS = 5_000

export interface LaunchdRenderOptions {
  readonly nodeBinary?: string
  readonly cliScriptPath?: string
  readonly host?: string
  readonly port?: number
  readonly dbPath?: string
  readonly homeDir?: string
  readonly logsDir?: string
}

export interface LaunchdInstallResult {
  readonly applied: boolean
  readonly label: string
  readonly plistPath: string
  readonly plistXml: string
  readonly bootstrapCommand: string
  readonly bootoutCommand: string
}

export interface CliIo {
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

function xmlEscape(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function atomicCopyFile(srcPath: string, destPath: string, mode?: number): void {
  const parent = dirname(destPath)
  mkdirSync(parent, { recursive: true })
  const tmpPath = join(parent, `.${basename(destPath)}.tmp.${process.pid}.${Date.now()}`)
  try {
    copyFileSync(srcPath, tmpPath)
    if (process.platform !== 'win32' && typeof mode === 'number') {
      chmodSync(tmpPath, mode)
    }
    renameSync(tmpPath, destPath)
  } catch (err) {
    try { if (existsSync(tmpPath)) rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

function atomicWriteJson(filePath: string, payload: unknown, mode = 0o600): void {
  const parent = dirname(filePath)
  mkdirSync(parent, { recursive: true })
  const tmpPath = join(parent, `.${basename(filePath)}.tmp.${process.pid}.${Date.now()}`)
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode })
    if (process.platform !== 'win32') {
      try { chmodSync(tmpPath, mode) } catch { /* non-fatal */ }
    }
    renameSync(tmpPath, filePath)
  } catch (err) {
    try { if (existsSync(tmpPath)) rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/**
 * Remove `daemon.json` ONLY when its recorded `pid` matches `expectedPid`,
 * preventing a dying or duplicate daemon from deleting another live daemon's state file.
 */
export function removeOwnedDaemonState(statePath: string, expectedPid: number = process.pid): boolean {
  if (!existsSync(statePath)) return false
  let rawText: string
  try {
    rawText = readFileSync(statePath, 'utf8')
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory] warning: failed to read daemon.json at "${statePath}": ${msg}\n`)
    return false
  }
  let parsed: { pid?: unknown } | null
  try {
    parsed = JSON.parse(rawText) as { pid?: unknown } | null
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    backupCorruptFile(statePath, `invalid JSON during shutdown cleanup: ${msg}`, 'daemon.json')
    return false
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    backupCorruptFile(statePath, 'expected a JSON object during shutdown cleanup', 'daemon.json')
    return false
  }
  if (parsed.pid !== expectedPid) {
    return false
  }
  try {
    rmSync(statePath, { force: true })
    return true
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory] warning: failed to remove daemon.json at "${statePath}": ${msg}\n`)
    return false
  }
}

async function checkPortBindable(host: string, port: number): Promise<void> {
  if (port === 0) return
  await new Promise<void>((resolveBind, rejectBind) => {
    const probe = createNetServer()
    probe.once('error', err => {
      try { probe.close() } catch { /* ignore */ }
      rejectBind(err)
    })
    probe.listen(port, host, () => {
      probe.close(closeErr => {
        if (closeErr) rejectBind(closeErr)
        else resolveBind()
      })
    })
  })
}

function resolveCurrentCliScriptPath(): string {
  const here = fileURLToPath(import.meta.url)
  const dir = dirname(here)
  if (here.endsWith('cli.mjs') && existsSync(here)) return here
  const distCli = resolve(dir, '../../dist/cli.mjs')
  return existsSync(distCli) ? distCli : here
}

function resolveStagedLaunchdCliPath(sharedHome: string): string {
  return join(sharedHome, 'runtime', 'cli.mjs')
}

function stageLaunchdRuntime(sharedHome: string): { cliPath: string; webUiPath: string | null } {
  const sourceCli = resolveCurrentCliScriptPath()
  const sourceDir = dirname(sourceCli)
  const runtimeDir = join(sharedHome, 'runtime')
  mkdirSync(runtimeDir, { recursive: true })

  const targetCli = resolveStagedLaunchdCliPath(sharedHome)
  if (resolve(sourceCli) !== resolve(targetCli)) {
    atomicCopyFile(sourceCli, targetCli, 0o755)
  }

  let targetWebUi: string | null = null
  const sourceWebUi = [join(sourceDir, 'web-ui.html'), resolve(sourceDir, '../../dist/web-ui.html')].find(existsSync)
  if (sourceWebUi) {
    targetWebUi = join(runtimeDir, 'web-ui.html')
    if (resolve(sourceWebUi) !== resolve(targetWebUi)) {
      atomicCopyFile(sourceWebUi, targetWebUi, 0o644)
    }
  }

  return { cliPath: targetCli, webUiPath: targetWebUi }
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Prefer a stable Homebrew symlink (`/opt/homebrew/bin/node` or `/usr/local/bin/node`)
 * over versioned Cellar paths so LaunchAgents survive `brew upgrade node`.
 */
export function resolveStableNodeBinary(): string {
  if (process.platform === 'darwin') {
    if (isExecutableFile('/opt/homebrew/bin/node')) return '/opt/homebrew/bin/node'
    if (process.execPath.includes('/Cellar/node/') && isExecutableFile('/usr/local/bin/node')) {
      return '/usr/local/bin/node'
    }
  }
  return process.execPath
}

/** Render a valid macOS LaunchAgent property list XML for `magic-memory daemon start`. */
export function renderLaunchdPlist(options: LaunchdRenderOptions = {}): string {
  const nodeBinary = options.nodeBinary ?? resolveStableNodeBinary()
  const sharedHome = options.homeDir ?? resolveSharedHomeDir()
  const cliScriptPath = options.cliScriptPath ?? resolveStagedLaunchdCliPath(sharedHome)
  const host = options.host?.trim() || DEFAULT_DAEMON_HOST
  const port = options.port ?? DEFAULT_DAEMON_PORT
  const logsDir = options.logsDir ?? join(sharedHome, 'logs')
  const dbPath = options.dbPath?.trim()

  const programArgs = [nodeBinary, cliScriptPath, 'daemon', 'start', '--host', host, '--port', String(port)]
  if (dbPath) programArgs.push('--db', resolve(dbPath))

  const argLines = programArgs.map(arg => `    <string>${xmlEscape(arg)}</string>`).join('\n')
  const localBinDir = join(homedir(), '.local', 'bin')
  const envEntries: Record<string, string> = {
    PATH: `${localBinDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    MAGIC_MEMORY_HOME: sharedHome,
    MAGIC_MEMORY_HEADLESS_DAEMON: '1',
    ...(dbPath ? { MAGIC_MEMORY_DB: resolve(dbPath) } : {}),
  }
  const envLines = Object.entries(envEntries)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argLines,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(sharedHome)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envLines,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(join(logsDir, 'daemon.stdout.log'))}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(join(logsDir, 'daemon.stderr.log'))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/** Render (dry-run default) or install & bootstrap the macOS LaunchAgent (`--apply`). */
export function installLaunchdAgent(
  options: LaunchdRenderOptions & {
    readonly apply?: boolean
    readonly outputDir?: string
    readonly execLaunchctl?: (args: readonly string[]) => void
  } = {},
): LaunchdInstallResult {
  const apply = options.apply === true
  const targetDir = options.outputDir?.trim()
    ? resolve(options.outputDir.trim())
    : join(homedir(), 'Library', 'LaunchAgents')
  const plistPath = join(targetDir, LAUNCHD_PLIST_FILENAME)
  const plistXml = renderLaunchdPlist(options)
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '$(id -u)'
  const bootstrapCommand = `launchctl bootstrap gui/${uid} ${JSON.stringify(plistPath)}`
  const bootoutCommand = `launchctl bootout gui/${uid}/${LAUNCHD_LABEL}`

  if (apply) {
    const sharedHome = options.homeDir ?? resolveSharedHomeDir()
    const logsDir = options.logsDir ?? join(sharedHome, 'logs')
    mkdirSync(logsDir, { recursive: true })
    mkdirSync(targetDir, { recursive: true })
    if (!options.cliScriptPath) stageLaunchdRuntime(sharedHome)
    writeFileSync(plistPath, plistXml, { encoding: 'utf8', mode: 0o644 })

    const runLaunchctl = options.execLaunchctl ?? (args => execFileSync('launchctl', [...args], { stdio: 'inherit', timeout: LAUNCHCTL_TIMEOUT_MS }))
    let bootedOut = false
    try {
      runLaunchctl(['bootout', `gui/${uid}/${LAUNCHD_LABEL}`])
      bootedOut = true
    } catch {
      // Not previously loaded
    }
    if (bootedOut && !options.execLaunchctl) {
      // macOS launchctl bootout tears down asynchronously; wait briefly to avoid EIO (5) race on bootstrap.
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        try {
          execFileSync('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: 'ignore', timeout: LAUNCHCTL_POLL_TIMEOUT_MS })
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
        } catch {
          break
        }
      }
    }
    runLaunchctl(['bootstrap', `gui/${uid}`, plistPath])
  } else if (options.outputDir?.trim()) {
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(plistPath, plistXml, { encoding: 'utf8', mode: 0o644 })
  }

  return { applied: apply, label: LAUNCHD_LABEL, plistPath, plistXml, bootstrapCommand, bootoutCommand }
}

export function uninstallLaunchdAgent(options: {
  readonly apply?: boolean
  readonly outputDir?: string
  readonly execLaunchctl?: (args: readonly string[]) => void
} = {}): { readonly applied: boolean; readonly plistPath: string; readonly bootoutCommand: string } {
  const apply = options.apply === true
  const targetDir = options.outputDir?.trim()
    ? resolve(options.outputDir.trim())
    : join(homedir(), 'Library', 'LaunchAgents')
  const plistPath = join(targetDir, LAUNCHD_PLIST_FILENAME)
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '$(id -u)'
  const bootoutCommand = `launchctl bootout gui/${uid}/${LAUNCHD_LABEL}`

  if (apply) {
    const runLaunchctl = options.execLaunchctl ?? (args => execFileSync('launchctl', [...args], { stdio: 'inherit', timeout: LAUNCHCTL_TIMEOUT_MS }))
    try { runLaunchctl(['bootout', `gui/${uid}/${LAUNCHD_LABEL}`]) } catch { /* not loaded */ }
    if (existsSync(plistPath)) rmSync(plistPath, { force: true })
  }

  return { applied: apply, plistPath, bootoutCommand }
}

// -- CLI Argument Parsing & Command Dispatcher --------------------------------

const CLI_PARSE_OPTIONS = {
  profile: { type: 'string' },
  db: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  'token-file': { type: 'string' },
  'output-dir': { type: 'string' },
  out: { type: 'string' },
  cwd: { type: 'string' },
  limit: { type: 'string' },
  lines: { type: 'string' },
  level: { type: 'string' },
  target: { type: 'string' },
  project: { type: 'string' },
  task: { type: 'string' },
  category: { type: 'string' },
  scope: { type: 'string' },
  status: { type: 'string' },
  content: { type: 'string' },
  importance: { type: 'string' },
  reason: { type: 'string' },
  apply: { type: 'boolean', default: false },
  force: { type: 'boolean', default: false },
  repair: { type: 'boolean', default: false },
  pinned: { type: 'boolean', default: false },
  'all-projects': { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  confirm: { type: 'boolean', default: false },
  'print-config': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  json: { type: 'boolean', default: false },
} as const

type CliFlagValues = Record<string, string | boolean | undefined>

function flagString(values: CliFlagValues, key: string): string | undefined {
  const v = values[key]
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function flagNumber(values: CliFlagValues, key: string, fallback: number): number {
  const v = values[key]
  if (typeof v !== 'string') return fallback
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function flagBool(values: CliFlagValues, key: string): boolean {
  const v = values[key]
  return v === true || v === 'true' || v === '1'
}

function buildIsolatedCliEnv(profileFlag: string | undefined, dbFlag: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const profileDir = profileFlag?.trim()
  if (profileDir) {
    const resolvedProfile = resolve(profileDir)
    env['MAGIC_MEMORY_PROFILE'] = resolvedProfile
    env['MAGIC_MEMORY_HOME'] = resolvedProfile
    if (!dbFlag) {
      delete env['MAGIC_MEMORY_DB']
    }
    delete env['MAGIC_MEMORY_HOOK_SOCK']
  } else if (env['MAGIC_MEMORY_PROFILE']?.trim()) {
    const resolvedProfile = resolve(env['MAGIC_MEMORY_PROFILE'].trim())
    env['MAGIC_MEMORY_PROFILE'] = resolvedProfile
    env['MAGIC_MEMORY_HOME'] = resolvedProfile
  }
  return env
}

function resolveEffectiveDbPath(dbFlag: string | undefined, cliEnv: NodeJS.ProcessEnv): string {
  if (dbFlag && dbFlag.trim().length > 0) {
    return dbFlag.trim() === ':memory:' ? ':memory:' : resolve(dbFlag.trim())
  }
  return resolveSharedDbPath(cliEnv)
}

function readProfileConfigReadOnly(cliEnv: NodeJS.ProcessEnv): Record<string, unknown> {
  const cfgPath = resolveSharedConfigPath(cliEnv)
  if (!existsSync(cfgPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

async function withEngine<T>(
  dbPath: string,
  cliEnv: NodeJS.ProcessEnv,
  fn: (engine: MemoryEngine) => Promise<T> | T,
  options: { readonly defaultHarness?: HarnessId; readonly readOnlyConfig?: boolean } = {},
): Promise<T> {
  const sharedCfg = options.readOnlyConfig
    ? readProfileConfigReadOnly(cliEnv)
    : readSharedConfigFile(resolveSharedConfigPath(cliEnv))
  const engine = new MemoryEngine(
    { ...sharedCfg, dbPath },
    { defaultHarness: options.defaultHarness ?? 'cli' },
  )
  try {
    return await fn(engine)
  } finally {
    engine.dispose()
  }
}

function formatHumanError(code: AppErrorCode, message: string, hint: string): string {
  return `error [${code}]: ${message}\nhint: ${hint}\n`
}

function printHelp(writeOut: (s: string) => void): void {
  writeOut(
    [
      `magic-memory v${DAEMON_VERSION} -- Cross-Agent Shared Memory Daemon & CLI`,
      '',
      'Global options:',
      '  --profile <dir>     Isolate DB, config, token, daemon.json, logs, and hook socket in <dir>',
      '                      (also honors MAGIC_MEMORY_PROFILE env var)',
      '  --db <path>         Explicit SQLite DB path override',
      '  --json              Emit a single structured JSON envelope on stdout',
      '                      ({"ok":true,"data":...} or {"ok":false,"error":{"code","message","hint"}})',
      '',
      'Usage:',
      '  magic-memory status [--profile <dir>] [--host <h>] [--port <p>] [--json]',
      '  magic-memory doctor [--profile <dir>] [--repair] [--json]',
      '  magic-memory logs [--lines <n>] [--level trace|debug|info|warn|error] [--target <name>] [--profile <dir>] [--json]',
      '  magic-memory debug-bundle --out <path.zip> [--lines <n>] [--profile <dir>] [--json]',
      '  magic-memory mcp [--print-config] [--profile <dir>] [--cwd <dir>] [--json]',
      '  magic-memory mcp-stdio [--profile <dir>] [--db <path>] [--cwd <dir>]',
      '  magic-memory memory list [--project <id>] [--scope project|global|all] [--status active|archived|superseded|all] [--category <cat>] [--limit <n>] [--json]',
      '  magic-memory memory get <id> [--json]',
      '  magic-memory memory write --content <text> [--category <cat>] [--scope project|global] [--project <id>] [--cwd <dir>] [--importance <n>] [--pinned] [--dry-run] [--json]',
      '  magic-memory memory archive <id> [--reason <text>] [--dry-run] [--json]',
      '  magic-memory search <query> [--project <id>] [--cwd <dir>] [--all-projects] [--limit <n>] [--json]',
      '  magic-memory daemon start [--host 127.0.0.1] [--port 19456] [--profile <dir>] [--db <path>]',
      '  magic-memory daemon status [--host 127.0.0.1] [--port 19456] [--profile <dir>] [--json]',
      '  magic-memory daemon stop [--host 127.0.0.1] [--port 19456] [--profile <dir>] [--json]',
      '  magic-memory daemon install-launchd [--apply] [--output-dir <dir>] [--host <h>] [--port <p>] [--db <path>] [--json]',
      '  magic-memory daemon uninstall-launchd [--apply] [--output-dir <dir>] [--json]',
      '  magic-memory queue status [--limit <n>] [--project <id>] [--json]',
      '  magic-memory queue drain [--force] [--json]',
      '  magic-memory queue requeue [--project <id>] [--json]',
      '  magic-memory snapshot create [tag] [--json]',
      '  magic-memory snapshot list [--json]',
      '  magic-memory snapshot restore <filename> [--dry-run] [--json]',
      '  magic-memory project list [--json]',
      '  magic-memory project merge <from-id> <to-id> [--dry-run] [--json]',
      '  magic-memory dream status [--project <id>] [--json]',
      '  magic-memory dream run [--task housekeep|curate|audit] [--project <id>|*] [--dry-run] [--json]',
      '',
    ].join('\n'),
  )
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const writeOut = io.stdout ?? (s => process.stdout.write(s))
  const writeErr = io.stderr ?? (s => process.stderr.write(s))
  const requestedJsonEarly = argv.includes('--json')

  const emitSuccess = (data: unknown, humanText?: string): void => {
    if (jsonMode) {
      writeOut(`${JSON.stringify(formatCliSuccessEnvelope(data))}\n`)
    } else if (humanText !== undefined) {
      writeOut(humanText.endsWith('\n') ? humanText : `${humanText}\n`)
    } else {
      writeOut(`${JSON.stringify(data, null, 2)}\n`)
    }
  }

  const emitError = (
    code: AppErrorCode,
    message: string,
    hint: string = defaultHintForCode(code),
    exitCode: 1 | 2 = code === 'INVALID_ARGUMENT' ? 2 : 1,
    logEnv?: NodeJS.ProcessEnv,
    logDbPath?: string,
  ): number => {
    if (logEnv && logDbPath) {
      const logsDir = resolveEngineLogsDir(logDbPath, logEnv)
      if (logsDir) {
        writeStructuredLog(
          { level: 'error', component: 'cli', target: 'cli', message, code, hint },
          { env: logEnv, logsDir, emitStderr: false },
        )
      }
    }
    if (jsonMode) {
      writeOut(`${JSON.stringify(formatCliErrorEnvelope({ code, message, hint }))}\n`)
    } else {
      writeErr(formatHumanError(code, message, hint))
    }
    return exitCode
  }

  let jsonMode = requestedJsonEarly
  let positionals: string[]
  let flags: CliFlagValues

  try {
    const parsed = parseArgs({
      args: [...argv],
      options: CLI_PARSE_OPTIONS,
      allowPositionals: true,
      strict: true,
    })
    positionals = parsed.positionals
    flags = parsed.values as CliFlagValues
    jsonMode = flagBool(flags, 'json')
  } catch (parseErr: unknown) {
    const classified = classifyError(parseErr)
    return emitError('INVALID_ARGUMENT', classified.message, classified.hint, 2)
  }

  if (positionals.length === 0 || flagBool(flags, 'help') || positionals[0] === 'help') {
    if (jsonMode) {
      emitSuccess({
        version: DAEMON_VERSION,
        commands: [
          'status', 'doctor', 'logs', 'debug-bundle', 'mcp', 'mcp-stdio',
          'memory', 'search', 'daemon', 'queue', 'snapshot', 'project', 'dream',
        ],
      })
    } else {
      printHelp(writeOut)
    }
    return 0
  }

  const [cmd, sub, arg2, arg3] = positionals
  const profileFlag = flagString(flags, 'profile')
  const dbFlag = flagString(flags, 'db')
  const cliEnv = buildIsolatedCliEnv(profileFlag, dbFlag)
  const effectiveDbPath = resolveEffectiveDbPath(dbFlag, cliEnv)

  try {
    if (cmd === 'status') {
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        const snapshot = await collectRuntimeStatus(engine, {
          env: cliEnv,
          host: flagString(flags, 'host'),
          port: flags['port'] !== undefined ? flagNumber(flags, 'port', DEFAULT_DAEMON_PORT) : undefined,
          tokenPath: flagString(flags, 'token-file'),
        })
        const human = [
          `Magic Memory v${snapshot.version} (core v${snapshot.coreVersion})`,
          `  Profile:  ${snapshot.profileDir}`,
          `  Database: ${snapshot.dbPath} (schema v${snapshot.storage.schemaVersion}, ${snapshot.storage.dbSizeBytes} bytes)`,
          `  Data:     ${snapshot.storage.projectsCount} projects, ${snapshot.storage.activeMemories} memories, ${snapshot.storage.globalProfileCount} global, ${snapshot.storage.episodesCount} episodes`,
          `  Queue:    pending=${snapshot.queue.pending}, claimed=${snapshot.queue.claimed}, processed=${snapshot.queue.processed}, failed=${snapshot.queue.failed}`,
          `  Daemon:   ${snapshot.daemon.running ? `running (${snapshot.daemon.url}, pid=${snapshot.daemon.pid})` : `offline (${snapshot.daemon.reason})`}`,
          `  Logs:     ${snapshot.logsDir}`,
          snapshot.lastError ? `  LastErr:  [${snapshot.lastError.ts}] ${snapshot.lastError.message}` : null,
        ].filter(Boolean).join('\n')
        emitSuccess(snapshot, human)
        return 0
      })
    }

    if (cmd === 'doctor') {
      const repair = flagBool(flags, 'repair')
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        const result = await runFullDoctor(engine, {
          env: cliEnv,
          repair,
          tokenPath: flagString(flags, 'token-file'),
        })
        if (repair) {
          emitAuditEvent({
            source: 'cli',
            action: 'doctor.repair',
            objectId: engine.storage.path,
            detail: { healthy: result.healthy, staleLeasesCleaned: result.staleLeasesCleaned },
            env: cliEnv,
            dbPath: engine.storage.path,
          })
        }
        emitSuccess(result)
        return result.healthy ? 0 : 1
      }, { readOnlyConfig: !repair })
    }

    if (cmd === 'logs') {
      const rawLevel = flagString(flags, 'level')?.toLowerCase()
      const validLevels = new Set<string>(['trace', 'debug', 'info', 'warn', 'error'])
      if (rawLevel && !validLevels.has(rawLevel)) {
        return emitError(
          'INVALID_ARGUMENT',
          `Invalid log level "${rawLevel}". Expected one of: trace, debug, info, warn, error.`,
          'Example: magic-memory logs --lines 50 --level warn --json',
          2,
        )
      }
      const linesCount = flagNumber(flags, 'lines', flagNumber(flags, 'limit', 100))
      const logsDir = resolveEngineLogsDir(effectiveDbPath, cliEnv) ?? undefined
      const logResult = readRecentStructuredLogs({
        lines: Math.max(1, linesCount),
        level: rawLevel as LogLevel | undefined,
        target: flagString(flags, 'target'),
        env: cliEnv,
        logsDir,
      })
      const human = logResult.count === 0
        ? `No structured log entries in ${logResult.logDir}.`
        : logResult.lines
            .map(l => `[${l.ts}] ${l.level.toUpperCase()} (${l.target}): ${l.message}`)
            .join('\n')
      emitSuccess(logResult, human)
      return 0
    }

    if (cmd === 'debug-bundle') {
      const outPath = flagString(flags, 'out') ?? sub
      if (!outPath) {
        return emitError(
          'INVALID_ARGUMENT',
          'Missing required output zip path (--out <path.zip>).',
          'Usage: magic-memory debug-bundle --out /tmp/magic-memory-debug.zip [--profile <dir>] [--json]',
          2,
        )
      }
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        const bundle = await createDebugBundle(engine, {
          outPath,
          env: cliEnv,
          lines: flagNumber(flags, 'lines', 200),
          host: flagString(flags, 'host'),
          port: flags['port'] !== undefined ? flagNumber(flags, 'port', DEFAULT_DAEMON_PORT) : undefined,
          tokenPath: flagString(flags, 'token-file'),
        })
        emitSuccess(bundle, `Wrote debug bundle to ${bundle.outPath} (${bundle.sizeBytes} bytes, ${bundle.entries.length} entries).`)
        return 0
      }, { readOnlyConfig: true })
    }

    if (cmd === 'mcp' || cmd === 'mcp-stdio') {
      if (flagBool(flags, 'print-config')) {
        const cliScript = resolveCurrentCliScriptPath()
        const mcpArgs = [cliScript, 'mcp']
        if (profileFlag) mcpArgs.push('--profile', resolve(profileFlag))
        else if (dbFlag) mcpArgs.push('--db', resolve(dbFlag))
        const configSnippet = {
          mcpServers: {
            'magic-memory': {
              command: resolveStableNodeBinary(),
              args: mcpArgs,
            },
          },
        }
        emitSuccess(configSnippet)
        return 0
      }

      const sharedCfg = readSharedConfigFile(resolveSharedConfigPath(cliEnv))
      const engine = new MemoryEngine({ ...sharedCfg, dbPath: effectiveDbPath }, { defaultHarness: 'mcp' })
      const mcpServer = new McpServer(
        { name: 'magic-memory-mcp', version: DAEMON_VERSION },
        { instructions: MAGIC_MEMORY_MCP_INSTRUCTIONS },
      )
      registerMemoryMcpTools(mcpServer, engine, {
        defaultCwd: flagString(flags, 'cwd') ?? process.cwd(),
        sourceHarness: 'mcp',
        includeBootstrap: true,
        formatMode: 'json',
        env: cliEnv,
      })
      await mcpServer.connect(new StdioServerTransport())

      let cleaned = false
      const cleanup = async () => {
        if (cleaned) return
        cleaned = true
        try { await mcpServer.close() } catch { /* ignore */ }
        engine.dispose()
      }
      process.once('SIGINT', () => void cleanup().finally(() => process.exit(0)))
      process.once('SIGTERM', () => void cleanup().finally(() => process.exit(0)))
      process.stdin.once('close', () => void cleanup().finally(() => process.exit(0)))
      return 0
    }

    if (cmd === 'memory') {
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        const execOpts = {
          defaultCwd: flagString(flags, 'cwd') ?? process.cwd(),
          sourceHarness: 'cli' as const,
          env: cliEnv,
          auditSource: 'cli' as const,
        }
        if (sub === 'list') {
          const category = flagString(flags, 'category') as MemoryCategory | undefined
          if (category && !MEMORY_CATEGORIES.includes(category)) {
            return emitError(
              'INVALID_ARGUMENT',
              `Invalid category "${category}". Expected one of: ${MEMORY_CATEGORIES.join(', ')}`,
              defaultHintForCode('INVALID_ARGUMENT'),
              2,
            )
          }
          const res = await executeCtxMemory(engine, {
            action: 'list',
            project_id: flagString(flags, 'project'),
            cwd: flagString(flags, 'cwd'),
            scope: (flagString(flags, 'scope') as 'project' | 'global' | 'all' | undefined) ?? 'all',
            status: (flagString(flags, 'status') as 'active' | 'archived' | 'superseded' | 'all' | undefined) ?? 'active',
            category,
            limit: flagNumber(flags, 'limit', 50),
          }, execOpts)
          if (!res.ok) {
            const errObj = res.data['error'] as { code?: AppErrorCode; message?: string; hint?: string } | undefined
            return emitError(errObj?.code ?? 'INTERNAL_ERROR', errObj?.message ?? res.text, errObj?.hint, 1, cliEnv, effectiveDbPath)
          }
          emitSuccess(res.data, res.text)
          return 0
        }
        if (sub === 'get') {
          const id = Number(arg2)
          if (!Number.isInteger(id) || id <= 0) {
            return emitError('INVALID_ARGUMENT', 'Usage: magic-memory memory get <id> [--json]', defaultHintForCode('INVALID_ARGUMENT'), 2)
          }
          const res = await executeCtxMemory(engine, { action: 'get', id }, execOpts)
          if (!res.ok) {
            const errObj = res.data['error'] as { code?: AppErrorCode; message?: string; hint?: string } | undefined
            return emitError(errObj?.code ?? 'NOT_FOUND', errObj?.message ?? res.text, errObj?.hint, 1, cliEnv, effectiveDbPath)
          }
          emitSuccess(res.data, res.text)
          return 0
        }
        if (sub === 'write') {
          const content = flagString(flags, 'content') ?? arg2
          if (!content) {
            return emitError(
              'INVALID_ARGUMENT',
              'Content is required for `memory write`. Pass `--content <text>` or a positional argument.',
              'Example: magic-memory memory write --content "Use strict TS" --category PROJECT_RULES --json',
              2,
            )
          }
          const category = flagString(flags, 'category') as MemoryCategory | undefined
          if (category && !MEMORY_CATEGORIES.includes(category)) {
            return emitError(
              'INVALID_ARGUMENT',
              `Invalid category "${category}". Expected one of: ${MEMORY_CATEGORIES.join(', ')}`,
              defaultHintForCode('INVALID_ARGUMENT'),
              2,
            )
          }
          const res = await executeCtxMemory(engine, {
            action: 'write',
            content,
            category,
            scope: (flagString(flags, 'scope') as 'project' | 'global' | undefined),
            project_id: flagString(flags, 'project'),
            cwd: flagString(flags, 'cwd'),
            importance: flags['importance'] !== undefined ? flagNumber(flags, 'importance', 60) : undefined,
            pinned: flagBool(flags, 'pinned'),
            force: flagBool(flags, 'force'),
            dry_run: flagBool(flags, 'dry-run'),
          }, execOpts)
          if (!res.ok) {
            const errObj = res.data['error'] as { code?: AppErrorCode; message?: string; hint?: string } | undefined
            return emitError(errObj?.code ?? 'INTERNAL_ERROR', errObj?.message ?? res.text, errObj?.hint, 1, cliEnv, effectiveDbPath)
          }
          emitSuccess(res.data, res.text)
          return 0
        }
        if (sub === 'archive') {
          const id = Number(arg2)
          if (!Number.isInteger(id) || id <= 0) {
            return emitError('INVALID_ARGUMENT', 'Usage: magic-memory memory archive <id> [--reason <text>] [--dry-run] [--json]', defaultHintForCode('INVALID_ARGUMENT'), 2)
          }
          const res = await executeCtxMemory(engine, {
            action: 'archive',
            id,
            project_id: flagString(flags, 'project'),
            cwd: flagString(flags, 'cwd'),
            reason: flagString(flags, 'reason'),
            dry_run: flagBool(flags, 'dry-run'),
            confirm: flagBool(flags, 'confirm') ? true : undefined,
            cross_project: flagBool(flags, 'force'),
          }, execOpts)
          if (!res.ok) {
            const errObj = res.data['error'] as { code?: AppErrorCode; message?: string; hint?: string } | undefined
            return emitError(errObj?.code ?? 'INTERNAL_ERROR', errObj?.message ?? res.text, errObj?.hint, 1, cliEnv, effectiveDbPath)
          }
          emitSuccess(res.data, res.text)
          return 0
        }
        return emitError(
          'INVALID_ARGUMENT',
          `Unknown memory subcommand: ${String(sub ?? '(none)')}`,
          'Valid subcommands: list, get, write, archive.',
          2,
        )
      })
    }

    if (cmd === 'search') {
      const query = sub
      if (!query) {
        return emitError(
          'INVALID_ARGUMENT',
          'Missing required search query.',
          'Usage: magic-memory search <query> [--project <id>] [--all-projects] [--limit <n>] [--json]',
          2,
        )
      }
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        const res = await executeCtxSearch(
          engine,
          {
            query,
            project_id: flagString(flags, 'project'),
            cwd: flagString(flags, 'cwd'),
            all_projects: flagBool(flags, 'all-projects'),
            limit: flagNumber(flags, 'limit', 10),
          },
          {
            defaultCwd: flagString(flags, 'cwd') ?? process.cwd(),
            sourceHarness: 'cli',
            env: cliEnv,
            auditSource: 'cli',
          },
        )
        if (!res.ok) {
          const errObj = res.data['error'] as { code?: AppErrorCode; message?: string; hint?: string } | undefined
          return emitError(errObj?.code ?? 'INTERNAL_ERROR', errObj?.message ?? res.text, errObj?.hint, 1, cliEnv, effectiveDbPath)
        }
        emitSuccess(res.data, res.text)
        return 0
      })
    }

    if (cmd === 'daemon') {
      const host = flagString(flags, 'host') ?? DEFAULT_DAEMON_HOST
      const port = flagNumber(flags, 'port', DEFAULT_DAEMON_PORT)

      if (sub === 'start') {
        // Verify port bindability before opening DB/worker so a duplicate daemon never touches live daemon.json.
        try {
          await checkPortBindable(host, port)
        } catch (bindErr: unknown) {
          const code = typeof bindErr === 'object' && bindErr !== null ? (bindErr as { code?: unknown }).code : undefined
          if (code === 'EADDRINUSE') {
            return emitError(
              'PORT_IN_USE',
              `Port ${host}:${port} is already in use (another magic-memory daemon may be running). Existing daemon.json left untouched.`,
              defaultHintForCode('PORT_IN_USE'),
              1,
              cliEnv,
              effectiveDbPath,
            )
          }
          throw bindErr
        }

        const sharedCfg = readSharedConfigFile(resolveSharedConfigPath(cliEnv))
        const engine = new MemoryEngine({ ...sharedCfg, dbPath: effectiveDbPath }, { defaultHarness: 'cli' })
        const worker = new QueueWorker(engine)
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath(cliEnv)
        let stopping = false
        const statePath = resolveDaemonStatePath(cliEnv)
        const logsDir = resolveEngineLogsDir(engine.storage.path, cliEnv) ?? undefined

        let server!: DaemonServer
        const shutdown = async (exitCode = 0) => {
          if (stopping) return
          stopping = true
          try {
            try {
              worker.stop()
            } catch (err: unknown) {
              writeErr(`[magic-memory] worker stop error: ${err instanceof Error ? err.message : String(err)}\n`)
            }
            try {
              await server.stop()
            } catch (err: unknown) {
              writeErr(`[magic-memory] server stop error: ${err instanceof Error ? err.message : String(err)}\n`)
            }
            try {
              engine.dispose()
            } catch (err: unknown) {
              writeErr(`[magic-memory] engine dispose error: ${err instanceof Error ? err.message : String(err)}\n`)
            }
          } finally {
            removeOwnedDaemonState(statePath, process.pid)
            process.exit(exitCode)
          }
        }

        server = new DaemonServer({
          engine,
          worker,
          host,
          port,
          tokenPath,
          enableHookSocket: true,
          env: cliEnv,
          logger: {
            warn: msg => {
              if (logsDir) {
                writeStructuredLog({ level: 'warn', component: 'daemon', target: 'daemon', message: msg }, { env: cliEnv, logsDir, emitStderr: false })
              }
              writeErr(`${msg}\n`)
            },
            info: msg => {
              if (logsDir) {
                writeStructuredLog({ level: 'info', component: 'daemon', target: 'daemon', message: msg }, { env: cliEnv, logsDir, emitStderr: false })
              }
              writeErr(`${msg}\n`)
            },
          },
          onShutdownRequested: () => { void shutdown(0) },
        })

        let addr: { host: string; port: number; url: string }
        try {
          addr = await server.start()
        } catch (startErr: unknown) {
          try { worker.stop() } catch { /* ignore */ }
          try { await server.stop() } catch { /* ignore */ }
          try { engine.dispose() } catch { /* ignore */ }
          const code = typeof startErr === 'object' && startErr !== null ? (startErr as { code?: unknown }).code : undefined
          if (code === 'EADDRINUSE') {
            return emitError(
              'PORT_IN_USE',
              `Port ${host}:${port} is already in use (another magic-memory daemon may be running). Existing daemon.json left untouched.`,
              defaultHintForCode('PORT_IN_USE'),
              1,
              cliEnv,
              effectiveDbPath,
            )
          }
          throw startErr
        }

        // Start background worker only AFTER HTTP server successfully bound its port.
        worker.start()

        const workerHealth = server.getWorkerHealth()
        if (!workerHealth.workerHealthy || workerHealth.workerWarnings.length > 0) {
          for (const warning of workerHealth.workerWarnings) {
            writeErr(`[magic-memory] worker health warning: ${warning}\n`)
          }
        }

        try {
          atomicWriteJson(
            statePath,
            {
              pid: process.pid,
              host: addr.host,
              port: addr.port,
              dbPath: engine.storage.path,
              hookSocketPath: server.hookSocketPath,
              version: DAEMON_VERSION,
              coreVersion: CORE_VERSION,
              startedAt: Date.now(),
            },
            0o600,
          )
        } catch (stateErr: unknown) {
          const msg = stateErr instanceof Error ? stateErr.message : String(stateErr)
          writeErr(
            `[magic-memory] warning: failed to write daemon state file "${statePath}": ${msg}. `
            + 'Hook clients and Route-A proxy discovery may not find this daemon.\n',
          )
        }

        if (logsDir) {
          writeStructuredLog(
            {
              level: 'info',
              component: 'daemon',
              target: 'daemon',
              message: `Daemon started at ${addr.url}`,
              data: { pid: process.pid, host: addr.host, port: addr.port, dbPath: engine.storage.path },
            },
            { env: cliEnv, logsDir, emitStderr: false },
          )
        }

        const startPayload = {
          ok: true,
          url: addr.url,
          mcpUrl: `${addr.url}/mcp`,
          healthUrl: `${addr.url}/health`,
          hookSocketPath: server.hookSocketPath,
          hookSocketError: server.hookSocketError,
          dbPath: engine.storage.path,
          tokenPath: server.tokenPath,
          pid: process.pid,
          version: DAEMON_VERSION,
          coreVersion: CORE_VERSION,
          workerHealthy: workerHealth.workerHealthy,
          workerWarnings: workerHealth.workerWarnings,
        }
        emitSuccess(startPayload)

        process.once('SIGINT', () => void shutdown(0))
        process.once('SIGTERM', () => void shutdown(0))
        await new Promise<void>(() => { /* runs until shutdown */ })
        return 0
      }

      if (sub === 'status') {
        const url = `http://${host}:${port}/health`
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath(cliEnv)
        const headers: Record<string, string> = {}
        if (existsSync(tokenPath)) {
          try {
            const token = readFileSync(tokenPath, 'utf8').trim()
            if (token.length >= 16) headers['authorization'] = `Bearer ${token}`
          } catch {
            // Fall back to unauthenticated health probe
          }
        }
        try {
          const resp = await fetch(url, { headers, signal: AbortSignal.timeout(3000) })
          const health = await resp.json()
          if (resp.ok) {
            emitSuccess({ running: true, url, health })
            return 0
          }
          if (jsonMode) {
            return emitError('DAEMON_UNAVAILABLE', `Daemon health check returned HTTP ${resp.status}`, defaultHintForCode('DAEMON_UNAVAILABLE'), 1)
          }
          emitSuccess({ running: false, url, health })
          return 1
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err)
          if (jsonMode) {
            return emitError('DAEMON_UNAVAILABLE', `Daemon at ${url} is unreachable: ${msg}`, defaultHintForCode('DAEMON_UNAVAILABLE'), 1)
          }
          emitSuccess({ running: false, url, error: msg })
          return 1
        }
      }

      if (sub === 'stop') {
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath(cliEnv)
        if (!existsSync(tokenPath)) {
          return emitError(
            'NOT_FOUND',
            `Daemon token not found at ${tokenPath}; cannot authenticate shutdown request.`,
            'Verify the active --profile or start the daemon first.',
            1,
          )
        }
        const url = `http://${host}:${port}/admin/shutdown`
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${loadOrCreateDaemonToken(tokenPath)}` },
            signal: AbortSignal.timeout(5000),
          })
          const body = await resp.json()
          if (resp.ok) {
            emitAuditEvent({ source: 'cli', action: 'daemon.stop', objectId: url, env: cliEnv, dbPath: effectiveDbPath })
            emitSuccess(body)
            return 0
          }
          return emitError('DAEMON_UNAVAILABLE', `Failed to stop daemon at ${url} (HTTP ${resp.status})`, defaultHintForCode('DAEMON_UNAVAILABLE'), 1)
        } catch (err: unknown) {
          return emitError(
            'DAEMON_UNAVAILABLE',
            `Failed to stop daemon at ${url}: ${err instanceof Error ? err.message : String(err)}`,
            defaultHintForCode('DAEMON_UNAVAILABLE'),
            1,
          )
        }
      }

      if (sub === 'install-launchd') {
        const res = installLaunchdAgent({
          apply: flagBool(flags, 'apply'),
          outputDir: flagString(flags, 'output-dir'),
          host,
          port,
          dbPath: dbFlag,
          homeDir: profileFlag ? resolveSharedHomeDir(cliEnv) : undefined,
        })
        if (res.applied) {
          emitAuditEvent({ source: 'cli', action: 'daemon.install-launchd', objectId: res.plistPath, env: cliEnv, dbPath: effectiveDbPath })
        }
        emitSuccess(res)
        return 0
      }

      if (sub === 'uninstall-launchd') {
        const res = uninstallLaunchdAgent({ apply: flagBool(flags, 'apply'), outputDir: flagString(flags, 'output-dir') })
        if (res.applied) {
          emitAuditEvent({ source: 'cli', action: 'daemon.uninstall-launchd', objectId: res.plistPath, env: cliEnv, dbPath: effectiveDbPath })
        }
        emitSuccess(res)
        return 0
      }

      return emitError(
        'INVALID_ARGUMENT',
        `Unknown daemon subcommand: ${String(sub ?? '(none)')}`,
        'Valid subcommands: start, status, stop, install-launchd, uninstall-launchd.',
        2,
      )
    }

    if (cmd === 'queue') {
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        if (sub === 'status') {
          emitSuccess({
            stats: engine.turnQueue.getQueueStats(),
            recent: engine.turnQueue.getRecentTurns(flagNumber(flags, 'limit', 20), flagString(flags, 'project')),
          })
          return 0
        }
        if (sub === 'drain') {
          if (flagBool(flags, 'dry-run')) {
            emitSuccess({ dryRun: true, stats: engine.turnQueue.getQueueStats() })
            return 0
          }
          const result = await new QueueWorker(engine).drain({ force: flagBool(flags, 'force') })
          emitAuditEvent({
            source: 'cli',
            action: 'queue.drain',
            detail: { turnsProcessed: result.turnsProcessed, turnsFailed: result.turnsFailed },
            env: cliEnv,
            dbPath: engine.storage.path,
          })
          emitSuccess(result)
          return result.errors.length > 0 && result.turnsProcessed === 0 ? 1 : 0
        }
        if (sub === 'requeue') {
          const requeued = engine.turnQueue.requeueFailedTurns(flagString(flags, 'project'))
          emitAuditEvent({
            source: 'cli',
            action: 'queue.requeue',
            detail: { requeued, project: flagString(flags, 'project') ?? null },
            env: cliEnv,
            dbPath: engine.storage.path,
          })
          emitSuccess({ requeued })
          return 0
        }
        return emitError('INVALID_ARGUMENT', `Unknown queue subcommand: ${String(sub ?? '(none)')}`, 'Valid subcommands: status, drain, requeue.', 2)
      })
    }

    if (cmd === 'snapshot') {
      return await withEngine(effectiveDbPath, cliEnv, engine => {
        if (sub === 'create') {
          const tag = arg2 ?? 'manual'
          const snapshot = engine.snapshots.createSnapshot(tag)
          emitAuditEvent({
            source: 'cli',
            action: 'snapshot.create',
            objectId: snapshot.filename,
            detail: { tag },
            env: cliEnv,
            dbPath: engine.storage.path,
          })
          emitSuccess({ snapshot })
          return 0
        }
        if (sub === 'list') {
          emitSuccess({ snapshots: engine.snapshots.listSnapshots() })
          return 0
        }
        if (sub === 'restore') {
          if (!arg2) {
            return emitError(
              'INVALID_ARGUMENT',
              'Missing required snapshot filename.',
              'Usage: magic-memory snapshot restore <filename> [--dry-run] [--json]',
              2,
            )
          }
          if (flagBool(flags, 'dry-run')) {
            const match = engine.snapshots.listSnapshots().find(s => s.filename === arg2)
            if (!match) {
              return emitError('NOT_FOUND', `Snapshot "${arg2}" not found.`, 'Run `magic-memory snapshot list --json` to view available snapshots.', 1)
            }
            emitSuccess({ dryRun: true, targetSnapshot: match })
            return 0
          }
          const restored = engine.snapshots.restoreSnapshot(arg2)
          emitAuditEvent({
            source: 'cli',
            action: 'snapshot.restore',
            objectId: arg2,
            detail: { safetyBackup: restored.safetyBackup.filename },
            env: cliEnv,
            dbPath: engine.storage.path,
          })
          emitSuccess(restored)
          return 0
        }
        return emitError('INVALID_ARGUMENT', `Unknown snapshot subcommand: ${String(sub ?? '(none)')}`, 'Valid subcommands: create, list, restore.', 2)
      })
    }

    if (cmd === 'project') {
      return await withEngine(effectiveDbPath, cliEnv, engine => {
        if (sub === 'list') {
          emitSuccess({ projects: engine.listProjects({ includeGlobal: true }) })
          return 0
        }
        if (sub === 'merge') {
          if (!arg2 || !arg3) {
            return emitError(
              'INVALID_ARGUMENT',
              'Missing required source and target project IDs.',
              'Usage: magic-memory project merge <from-id> <to-id> [--dry-run] [--json]',
              2,
            )
          }
          if (flagBool(flags, 'dry-run')) {
            emitSuccess({
              dryRun: true,
              fromProjectId: arg2,
              toProjectId: arg3,
              fromExists: Boolean(engine.getProject(arg2)),
              toExists: Boolean(engine.getProject(arg3)),
            })
            return 0
          }
          const result = engine.mergeProject(arg2, arg3)
          if (result.merged) {
            emitAuditEvent({
              source: 'cli',
              action: 'project.merge',
              objectId: `${arg2}->${arg3}`,
              detail: { memoriesMoved: result.memoriesMoved, episodesMoved: result.episodesMoved },
              env: cliEnv,
              dbPath: engine.storage.path,
            })
          }
          emitSuccess(result)
          return result.merged ? 0 : 1
        }
        return emitError('INVALID_ARGUMENT', `Unknown project subcommand: ${String(sub ?? '(none)')}`, 'Valid subcommands: list, merge.', 2)
      })
    }

    if (cmd === 'dream') {
      return await withEngine(effectiveDbPath, cliEnv, async engine => {
        const rawProj = flagString(flags, 'project')
        if (sub === 'status') {
          const targets = !rawProj || rawProj === ALL_PROJECTS_SCOPE
            ? engine.listProjects({ includeGlobal: true }).map(p => p.projectId)
            : [rawProj]
          const tasksByProject = targets.map(pid => ({
            projectId: pid,
            tasks: engine.getDreamTaskStatuses(pid),
          }))
          emitSuccess({ projects: tasksByProject })
          return 0
        }
        if (sub === 'run') {
          const rawTask = flagString(flags, 'task') ?? arg2
          if (rawTask && !DREAM_TASK_NAMES.includes(rawTask as DreamTaskName)) {
            return emitError(
              'INVALID_ARGUMENT',
              `Unknown dream task "${rawTask}". Valid tasks: ${DREAM_TASK_NAMES.join(', ')}`,
              'Example: magic-memory dream run --task housekeep --json',
              2,
            )
          }
          const taskName = (rawTask as DreamTaskName | undefined) ?? 'curate'
          const targetProject = rawProj ?? ALL_PROJECTS_SCOPE
          if (flagBool(flags, 'dry-run')) {
            const targets = targetProject === ALL_PROJECTS_SCOPE
              ? engine.listProjects({ includeGlobal: true }).map(p => p.projectId)
              : [targetProject]
            emitSuccess({
              dryRun: true,
              projectId: targetProject,
              task: taskName,
              plan: targets.map(pid => ({ projectId: pid, backlogCount: engine.computeTaskBacklog(pid, taskName) })),
            })
            return 0
          }
          const worker = new QueueWorker(engine)
          try {
            const runs = await worker.runDream(targetProject, rawTask as DreamTaskName | undefined)
            emitAuditEvent({
              source: 'cli',
              action: 'dream.run',
              objectId: targetProject,
              detail: { task: taskName, runCount: runs.length },
              env: cliEnv,
              dbPath: engine.storage.path,
            })
            emitSuccess({ projectId: targetProject, task: taskName, runs })
            return runs.some(r => r.status === 'failed') ? 1 : 0
          } finally {
            worker.stop()
          }
        }
        return emitError('INVALID_ARGUMENT', `Unknown dream subcommand: ${String(sub ?? '(none)')}`, 'Valid subcommands: status, run.', 2)
      })
    }

    return emitError(
      'INVALID_ARGUMENT',
      `Unknown command: ${String(cmd)}`,
      'Run `magic-memory --help` to list valid commands.',
      2,
    )
  } catch (err: unknown) {
    const classified = classifyError(err)
    return emitError(classified.code, classified.message, classified.hint, classified.exitCode, cliEnv, effectiveDbPath)
  }
}

export { createAppError }

function isDirectExecution(): boolean {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const entryPath = realpathSync(resolve(argv1))
    const base = basename(selfPath)
    return selfPath === entryPath && (base === 'cli.mjs' || base === 'index.ts')
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  void runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code
  })
}
