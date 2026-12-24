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
  MemoryEngine,
  QueueWorker,
  backupCorruptFile,
  resolveSharedHomeDir,
  type DreamTaskName,
  type HarnessId,
} from '@magic-memory/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { registerMemoryMcpTools } from '../mcp/tools.js'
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
  db: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  'token-file': { type: 'string' },
  'output-dir': { type: 'string' },
  cwd: { type: 'string' },
  limit: { type: 'string' },
  project: { type: 'string' },
  task: { type: 'string' },
  apply: { type: 'boolean', default: false },
  force: { type: 'boolean', default: false },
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

async function withEngine<T>(
  dbPath: string | undefined,
  fn: (engine: MemoryEngine) => Promise<T> | T,
  defaultHarness: HarnessId = 'cli',
): Promise<T> {
  const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness })
  try {
    return await fn(engine)
  } finally {
    engine.dispose()
  }
}

function printHelp(writeOut: (s: string) => void): void {
  writeOut(
    [
      `magic-memory v${DAEMON_VERSION} -- Cross-Agent Shared Memory Daemon & CLI`,
      '',
      'Usage:',
      '  magic-memory daemon start [--host 127.0.0.1] [--port 19456] [--db <path>]',
      '  magic-memory daemon status [--host 127.0.0.1] [--port 19456]',
      '  magic-memory daemon stop [--host 127.0.0.1] [--port 19456]',
      '  magic-memory daemon install-launchd [--apply] [--output-dir <dir>] [--host <h>] [--port <p>] [--db <path>]',
      '  magic-memory daemon uninstall-launchd [--apply] [--output-dir <dir>]',
      '  magic-memory mcp-stdio [--db <path>] [--cwd <dir>]',
      '  magic-memory queue status [--db <path>] [--limit <n>] [--project <id>]',
      '  magic-memory queue drain [--force] [--db <path>]',
      '  magic-memory queue requeue [--db <path>] [--project <id>]',
      '  magic-memory snapshot create [tag] [--db <path>]',
      '  magic-memory snapshot list [--db <path>]',
      '  magic-memory snapshot restore <filename> [--db <path>]',
      '  magic-memory project list [--db <path>]',
      '  magic-memory project merge <from-id> <to-id> [--db <path>]',
      '  magic-memory dream status [--project <id>] [--db <path>]',
      '  magic-memory dream run [--task housekeep|curate|audit] [--project <id>|*] [--db <path>]',
      '  magic-memory doctor [--db <path>]',
      '',
    ].join('\n'),
  )
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const writeOut = io.stdout ?? (s => process.stdout.write(s))
  const writeErr = io.stderr ?? (s => process.stderr.write(s))
  const writeJson = (obj: unknown) => writeOut(`${JSON.stringify(obj, null, 2)}\n`)

  const { positionals, values } = parseArgs({
    args: [...argv],
    options: CLI_PARSE_OPTIONS,
    allowPositionals: true,
    strict: false,
  })
  const flags = values as CliFlagValues

  if (positionals.length === 0 || flagBool(flags, 'help') || positionals[0] === 'help') {
    printHelp(writeOut)
    return 0
  }

  const [cmd, sub, arg2, arg3] = positionals
  const dbPath = flagString(flags, 'db')

  try {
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
            writeErr(
              `Error: Port ${host}:${port} is already in use (another magic-memory daemon may be running). `
              + 'Existing daemon.json left untouched.\n',
            )
            return 1
          }
          throw bindErr
        }

        const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'cli' })
        const worker = new QueueWorker(engine)
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath()
        let stopping = false
        const statePath = resolveDaemonStatePath()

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
          logger: {
            warn: msg => writeErr(`${msg}\n`),
            info: msg => writeErr(`${msg}\n`),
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
            writeErr(
              `Error: Port ${host}:${port} is already in use (another magic-memory daemon may be running). `
              + 'Existing daemon.json left untouched.\n',
            )
            return 1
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

        writeJson({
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
        })

        process.once('SIGINT', () => void shutdown(0))
        process.once('SIGTERM', () => void shutdown(0))
        await new Promise<void>(() => { /* runs until shutdown */ })
        return 0
      }

      if (sub === 'status') {
        const url = `http://${host}:${port}/health`
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath()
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
          writeJson({ running: resp.ok, url, health: await resp.json() })
          return resp.ok ? 0 : 1
        } catch (err: unknown) {
          writeJson({ running: false, url, error: err instanceof Error ? err.message : String(err) })
          return 1
        }
      }

      if (sub === 'stop') {
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath()
        if (!existsSync(tokenPath)) {
          writeErr(`Daemon token not found at ${tokenPath}; cannot authenticate shutdown request.\n`)
          return 1
        }
        const url = `http://${host}:${port}/admin/shutdown`
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${loadOrCreateDaemonToken(tokenPath)}` },
            signal: AbortSignal.timeout(5000),
          })
          writeJson(await resp.json())
          return resp.ok ? 0 : 1
        } catch (err: unknown) {
          writeErr(`Failed to stop daemon at ${url}: ${err instanceof Error ? err.message : String(err)}\n`)
          return 1
        }
      }

      if (sub === 'install-launchd') {
        const res = installLaunchdAgent({
          apply: flagBool(flags, 'apply'),
          outputDir: flagString(flags, 'output-dir'),
          host,
          port,
          dbPath,
        })
        writeJson(res)
        return 0
      }

      if (sub === 'uninstall-launchd') {
        writeJson(uninstallLaunchdAgent({ apply: flagBool(flags, 'apply'), outputDir: flagString(flags, 'output-dir') }))
        return 0
      }

      writeErr(`Unknown daemon subcommand: ${String(sub)}\n`)
      return 1
    }

    if (cmd === 'mcp-stdio') {
      const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'mcp' })
      const mcpServer = new McpServer({ name: 'magic-memory-mcp', version: DAEMON_VERSION })
      registerMemoryMcpTools(mcpServer, engine, {
        defaultCwd: flagString(flags, 'cwd') ?? process.cwd(),
        sourceHarness: 'mcp',
        includeBootstrap: true,
        formatMode: 'json',
      })
      await mcpServer.connect(new StdioServerTransport())

      const cleanup = async () => {
        try { await mcpServer.close() } catch { /* ignore */ }
        engine.dispose()
      }
      process.once('SIGINT', () => void cleanup().finally(() => process.exit(0)))
      process.once('SIGTERM', () => void cleanup().finally(() => process.exit(0)))
      return 0
    }

    if (cmd === 'queue') {
      return withEngine(dbPath, async engine => {
        if (sub === 'status') {
          writeJson({
            stats: engine.turnQueue.getQueueStats(),
            recent: engine.turnQueue.getRecentTurns(flagNumber(flags, 'limit', 20), flagString(flags, 'project')),
          })
          return 0
        }
        if (sub === 'drain') {
          const result = await new QueueWorker(engine).drain({ force: flagBool(flags, 'force') })
          writeJson(result)
          return result.errors.length > 0 && result.turnsProcessed === 0 ? 1 : 0
        }
        if (sub === 'requeue') {
          writeJson({ requeued: engine.turnQueue.requeueFailedTurns(flagString(flags, 'project')) })
          return 0
        }
        writeErr(`Unknown queue subcommand: ${String(sub)}\n`)
        return 1
      })
    }

    if (cmd === 'snapshot') {
      return withEngine(dbPath, engine => {
        if (sub === 'create') {
          writeJson({ snapshot: engine.snapshots.createSnapshot(arg2 ?? 'manual') })
          return 0
        }
        if (sub === 'list') {
          writeJson({ snapshots: engine.snapshots.listSnapshots() })
          return 0
        }
        if (sub === 'restore') {
          if (!arg2) {
            writeErr('Usage: magic-memory snapshot restore <filename> [--db <path>]\n')
            return 1
          }
          writeJson(engine.snapshots.restoreSnapshot(arg2))
          return 0
        }
        writeErr(`Unknown snapshot subcommand: ${String(sub)}\n`)
        return 1
      })
    }

    if (cmd === 'project') {
      return withEngine(dbPath, engine => {
        if (sub === 'list') {
          writeJson({ projects: engine.listProjects({ includeGlobal: true }) })
          return 0
        }
        if (sub === 'merge') {
          if (!arg2 || !arg3) {
            writeErr('Usage: magic-memory project merge <from-id> <to-id> [--db <path>]\n')
            return 1
          }
          const result = engine.mergeProject(arg2, arg3)
          writeJson(result)
          return result.merged ? 0 : 1
        }
        writeErr(`Unknown project subcommand: ${String(sub)}\n`)
        return 1
      })
    }

    if (cmd === 'dream') {
      return withEngine(dbPath, async engine => {
        const rawProj = flagString(flags, 'project')
        if (sub === 'status') {
          const targets = !rawProj || rawProj === ALL_PROJECTS_SCOPE
            ? engine.listProjects({ includeGlobal: true }).map(p => p.projectId)
            : [rawProj]
          const tasksByProject = targets.map(pid => ({
            projectId: pid,
            tasks: engine.getDreamTaskStatuses(pid),
          }))
          writeJson({ projects: tasksByProject })
          return 0
        }
        if (sub === 'run') {
          const rawTask = flagString(flags, 'task') ?? arg2
          if (rawTask && !DREAM_TASK_NAMES.includes(rawTask as DreamTaskName)) {
            writeErr(`Unknown dream task "${rawTask}". Valid tasks: ${DREAM_TASK_NAMES.join(', ')}\n`)
            return 1
          }
          const worker = new QueueWorker(engine)
          try {
            const targetProject = rawProj ?? ALL_PROJECTS_SCOPE
            const runs = await worker.runDream(targetProject, rawTask as DreamTaskName | undefined)
            writeJson({ projectId: targetProject, task: rawTask ?? 'curate', runs })
            return runs.some(r => r.status === 'failed') ? 1 : 0
          } finally {
            worker.stop()
          }
        }
        writeErr(`Unknown dream subcommand: ${String(sub)}\n`)
        return 1
      })
    }

    if (cmd === 'doctor') {
      return withEngine(dbPath, engine => {
        const result = engine.runDoctor()
        writeJson(result)
        return result.ok ? 0 : 1
      })
    }

    writeErr(`Unknown command: ${String(cmd)}\n`)
    printHelp(writeErr)
    return 1
  } catch (err: unknown) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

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
