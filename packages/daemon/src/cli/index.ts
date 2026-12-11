#!/usr/bin/env node
/**
 * Unified `magic-memory` CLI for daemon management, MCP Stdio server,
 * Calm-Memory turn queue control, online WAL snapshots, diagnostics,
 * DSH DB migration, and cross-agent installation helpers.
 *
 * Safety invariants:
 * - `daemon install-launchd` / `uninstall-launchd` default to dry-run (render plist &
 *   exact `launchctl` command) and NEVER invoke `launchctl` unless `--apply` is explicitly passed.
 * - `migrate-dsh-db`, `install agy`, and `install dsh-local` support `--dry-run` and always
 *   take timestamped backups before mutating existing files.
 */

import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  LATEST_SUPPORTED_VERSION,
  MemoryDatabase,
  MemoryEngine,
  readSchemaVersion,
  readSharedConfigFile,
  resolveSharedConfigPath,
  resolveSharedDbPath,
  resolveSharedHomeDir,
  writeSharedConfigFile,
} from '@magic-memory/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { registerMemoryMcpTools } from '../mcp/tools.js'
import {
  DAEMON_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DaemonServer,
  loadOrCreateDaemonToken,
  resolveDaemonStatePath,
  resolveDaemonTokenPath,
} from '../server/daemon-server.js'
import { QueueWorker } from '../worker/queue-worker.js'

export const LAUNCHD_LABEL = 'local.magic-memory.daemon'
export const LAUNCHD_PLIST_FILENAME = `${LAUNCHD_LABEL}.plist`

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

export interface MigrateDshDbOptions {
  readonly dryRun?: boolean
  readonly sourcePath?: string
  readonly targetPath?: string
  readonly configPath?: string
  readonly backupsDir?: string
}

export interface MigrateDshDbResult {
  readonly dryRun: boolean
  readonly sourcePath: string
  readonly sourceExists: boolean
  readonly sourceSchemaVersion: number | null
  readonly targetPath: string
  readonly targetAlreadyExists: boolean
  readonly configPath: string
  readonly backupPath: string | null
  readonly upgradedSchemaVersion: number | null
  readonly rowCounts: {
    readonly projects: number
    readonly memories: number
    readonly episodes: number
    readonly highlights: number
  } | null
  readonly actions: readonly string[]
}

export interface InstallActionResult {
  readonly target: 'agy' | 'dsh-local'
  readonly dryRun: boolean
  readonly sourcePath: string
  readonly destinationPath: string
  readonly backupPath: string | null
  readonly actions: readonly string[]
}

function xmlEscape(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function formatBackupTimestamp(now: number = Date.now()): string {
  const d = new Date(now)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

function resolveCurrentCliScriptPath(): string {
  const here = fileURLToPath(import.meta.url)
  const dir = dirname(here)
  if (here.endsWith('cli.mjs') && existsSync(here)) return here
  const distCli = resolve(dir, '../../dist/cli.mjs')
  if (existsSync(distCli)) return distCli
  return here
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
    copyFileSync(sourceCli, targetCli)
    if (process.platform !== 'win32') {
      chmodSync(targetCli, 0o755)
    }
  }

  let targetWebUi: string | null = null
  const webUiCandidates = [
    join(sourceDir, 'web-ui.html'),
    resolve(sourceDir, '../../dist/web-ui.html'),
  ]
  const sourceWebUi = webUiCandidates.find(cand => existsSync(cand))
  if (sourceWebUi) {
    targetWebUi = join(runtimeDir, 'web-ui.html')
    if (resolve(sourceWebUi) !== resolve(targetWebUi)) {
      copyFileSync(sourceWebUi, targetWebUi)
      if (process.platform !== 'win32') {
        chmodSync(targetWebUi, 0o644)
      }
    }
  }

  return { cliPath: targetCli, webUiPath: targetWebUi }
}

function resolveMonorepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  // From dist/cli.mjs -> ../.. -> packages/daemon -> ../.. -> repo root
  // From src/cli/index.ts -> ../../.. -> packages -> .. -> repo root
  const candidates = [
    resolve(here, '../../..'),
    resolve(here, '../../../..'),
    process.cwd(),
  ]
  for (const cand of candidates) {
    if (existsSync(join(cand, 'pnpm-workspace.yaml'))) {
      return cand
    }
  }
  return process.cwd()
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
 * over versioned Cellar paths (`/opt/homebrew/Cellar/node/<ver>/bin/node`) so LaunchAgents
 * survive `brew upgrade node`.
 */
export function resolveStableNodeBinary(): string {
  if (process.platform === 'darwin') {
    if (isExecutableFile('/opt/homebrew/bin/node')) {
      return '/opt/homebrew/bin/node'
    }
    if (process.execPath.includes('/Cellar/node/') && isExecutableFile('/usr/local/bin/node')) {
      return '/usr/local/bin/node'
    }
  }
  return process.execPath
}

/**
 * Render a valid macOS LaunchAgent property list XML for `magic-memory daemon start`.
 */
export function renderLaunchdPlist(options: LaunchdRenderOptions = {}): string {
  const nodeBinary = options.nodeBinary ?? resolveStableNodeBinary()
  const sharedHome = options.homeDir ?? resolveSharedHomeDir()
  // Default to ~/.magic-memory/runtime/cli.mjs so launchd never fails with EPERM under macOS Desktop/Documents TCC.
  const cliScriptPath = options.cliScriptPath ?? resolveStagedLaunchdCliPath(sharedHome)
  const host = options.host?.trim() || DEFAULT_DAEMON_HOST
  const port = options.port ?? DEFAULT_DAEMON_PORT
  const logsDir = options.logsDir ?? join(sharedHome, 'logs')
  const dbPath = options.dbPath?.trim()

  const programArgs = [
    nodeBinary,
    cliScriptPath,
    'daemon',
    'start',
    '--host',
    host,
    '--port',
    String(port),
  ]
  if (dbPath && dbPath.length > 0) {
    programArgs.push('--db', resolve(dbPath))
  }

  const argLines = programArgs
    .map(arg => `    <string>${xmlEscape(arg)}</string>`)
    .join('\n')

  const localBinDir = join(homedir(), '.local', 'bin')
  const envEntries: Record<string, string> = {
    PATH: `${localBinDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    MAGIC_MEMORY_HOME: sharedHome,
    MAGIC_MEMORY_HEADLESS_DAEMON: '1',
  }
  if (dbPath && dbPath.length > 0) {
    envEntries['MAGIC_MEMORY_DB'] = resolve(dbPath)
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

/**
 * Render (dry-run default) or install & bootstrap the macOS LaunchAgent (`--apply`).
 */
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
    if (!options.cliScriptPath) {
      stageLaunchdRuntime(sharedHome)
    }
    writeFileSync(plistPath, plistXml, { encoding: 'utf8', mode: 0o644 })

    const runLaunchctl = options.execLaunchctl ?? (args => {
      execFileSync('launchctl', [...args], { stdio: 'inherit' })
    })
    let bootedOut = false
    try {
      runLaunchctl(['bootout', `gui/${uid}/${LAUNCHD_LABEL}`])
      bootedOut = true
    } catch {
      // Not previously loaded
    }
    if (bootedOut && !options.execLaunchctl) {
      // macOS `launchctl bootout` tears down the service asynchronously; wait briefly so `bootstrap` does not race with EIO (5).
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        try {
          execFileSync('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: 'ignore' })
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
        } catch {
          break
        }
      }
    }
    runLaunchctl(['bootstrap', `gui/${uid}`, plistPath])
  } else if (options.outputDir?.trim()) {
    // When caller explicitly provides an --output-dir in dry-run, render plist to that dir without running launchctl
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(plistPath, plistXml, { encoding: 'utf8', mode: 0o644 })
  }

  return {
    applied: apply,
    label: LAUNCHD_LABEL,
    plistPath,
    plistXml,
    bootstrapCommand,
    bootoutCommand,
  }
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
    const runLaunchctl = options.execLaunchctl ?? (args => {
      execFileSync('launchctl', [...args], { stdio: 'inherit' })
    })
    try {
      runLaunchctl(['bootout', `gui/${uid}/${LAUNCHD_LABEL}`])
    } catch {
      // Service may not be loaded
    }
    if (existsSync(plistPath)) {
      rmSync(plistPath, { force: true })
    }
  }

  return { applied: apply, plistPath, bootoutCommand }
}

function inspectSqliteSummary(dbPath: string): {
  schemaVersion: number | null
  rowCounts: { projects: number; memories: number; episodes: number; highlights: number }
} {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const schemaVersion = readSchemaVersion(db)
    const countTable = (table: string): number => {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined
        return Number(row?.cnt ?? 0)
      } catch {
        return 0
      }
    }
    return {
      schemaVersion: schemaVersion > 0 ? schemaVersion : null,
      rowCounts: {
        projects: countTable('projects'),
        memories: countTable('memories'),
        episodes: countTable('session_episodes'),
        highlights: countTable('session_highlights'),
      },
    }
  } finally {
    db.close()
  }
}

/**
 * Safely migrate legacy `~/.dsh/magic-memory/memory.db` to `~/.magic-memory/memory.db`:
 * - Always supports `--dry-run` (read-only inspection, zero writes).
 * - In apply mode: takes timestamped backup, consolidates WAL cleanly via `VACUUM INTO`
 *   (falling back to direct copy), upgrades schema to v3, and updates `config.json`.
 */
export function migrateDshDatabase(options: MigrateDshDbOptions = {}): MigrateDshDbResult {
  const dryRun = options.dryRun === true
  const sourcePath = resolve(options.sourcePath?.trim() || join(homedir(), '.dsh', 'magic-memory', 'memory.db'))
  const sharedHome = resolveSharedHomeDir()
  const targetPath = resolve(options.targetPath?.trim() || join(sharedHome, 'memory.db'))
  const configPath = resolve(options.configPath?.trim() || resolveSharedConfigPath())
  const backupsDir = resolve(options.backupsDir?.trim() || join(dirname(targetPath), 'backups'))

  const sourceExists = existsSync(sourcePath)
  const targetAlreadyExists = existsSync(targetPath)
  const actions: string[] = []

  if (!sourceExists) {
    actions.push(`Source database not found at ${sourcePath}; nothing to migrate.`)
    return {
      dryRun,
      sourcePath,
      sourceExists: false,
      sourceSchemaVersion: null,
      targetPath,
      targetAlreadyExists,
      configPath,
      backupPath: null,
      upgradedSchemaVersion: null,
      rowCounts: null,
      actions,
    }
  }

  const summary = inspectSqliteSummary(sourcePath)
  const ts = formatBackupTimestamp()
  const backupPath = join(backupsDir, `dsh-memory-backup-${ts}.db`)

  actions.push(`Backup source database ${sourcePath} -> ${backupPath}`)
  if (targetAlreadyExists) {
    actions.push(`Existing target ${targetPath} will also be backed up before replacement`)
  }
  actions.push(`Copy consolidated SQLite database ${sourcePath} -> ${targetPath}`)
  actions.push(`Upgrade schema v${summary.schemaVersion ?? '?'} -> v${LATEST_SUPPORTED_VERSION}`)
  actions.push(`Write shared runtime config ${configPath} with dbPath=${targetPath}`)

  if (dryRun) {
    return {
      dryRun: true,
      sourcePath,
      sourceExists: true,
      sourceSchemaVersion: summary.schemaVersion,
      targetPath,
      targetAlreadyExists,
      configPath,
      backupPath,
      upgradedSchemaVersion: LATEST_SUPPORTED_VERSION,
      rowCounts: summary.rowCounts,
      actions,
    }
  }

  mkdirSync(backupsDir, { recursive: true })
  mkdirSync(dirname(targetPath), { recursive: true })

  // 1. Backup source (+ WAL/SHM sidecars if present)
  copyFileSync(sourcePath, backupPath)
  if (existsSync(`${sourcePath}-wal`)) copyFileSync(`${sourcePath}-wal`, `${backupPath}-wal`)
  if (existsSync(`${sourcePath}-shm`)) copyFileSync(`${sourcePath}-shm`, `${backupPath}-shm`)

  // 2. If target already exists, preserve a pre-migration backup of target too
  if (targetAlreadyExists && targetPath !== sourcePath) {
    const targetBackup = join(backupsDir, `target-pre-migrate-${ts}.db`)
    copyFileSync(targetPath, targetBackup)
  }

  // 3. Copy source cleanly into staged file using VACUUM INTO (consolidates WAL frames)
  const stagedTarget = `${targetPath}.migrate.${process.pid}.${Date.now()}.tmp`
  try {
    const srcDb = new DatabaseSync(sourcePath)
    try {
      srcDb.exec('PRAGMA busy_timeout = 5000')
      const escaped = stagedTarget.replace(/'/g, "''")
      srcDb.exec(`VACUUM INTO '${escaped}'`)
    } finally {
      srcDb.close()
    }
  } catch {
    copyFileSync(sourcePath, stagedTarget)
  }

  // Replace target atomically and clear stale WAL/SHM sidecars
  if (existsSync(targetPath)) {
    rmSync(`${targetPath}-wal`, { force: true })
    rmSync(`${targetPath}-shm`, { force: true })
  }
  copyFileSync(stagedTarget, targetPath)
  rmSync(stagedTarget, { force: true })
  if (process.platform !== 'win32') {
    try {
      chmodSync(targetPath, 0o600)
    } catch {
      // Non-fatal
    }
  }

  // 4. Open target via MemoryDatabase to run lossless v2 -> v3 migration + integrity check
  const migratedDb = new MemoryDatabase(targetPath)
  let upgradedSchemaVersion: number
  try {
    const check = migratedDb.db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    if (check?.integrity_check !== 'ok') {
      throw new Error(`Migrated database failed integrity_check: ${check?.integrity_check ?? 'unknown'}`)
    }
    upgradedSchemaVersion = migratedDb.getCurrentSchemaVersion()
  } finally {
    migratedDb.close()
  }

  // 5. Update shared ~/.magic-memory/config.json preserving existing keys
  const existingCfg = readSharedConfigFile(configPath)
  writeSharedConfigFile({ ...existingCfg, dbPath: targetPath }, configPath)

  return {
    dryRun: false,
    sourcePath,
    sourceExists: true,
    sourceSchemaVersion: summary.schemaVersion,
    targetPath,
    targetAlreadyExists,
    configPath,
    backupPath,
    upgradedSchemaVersion,
    rowCounts: summary.rowCounts,
    actions,
  }
}

export function installAgyPlugin(options: {
  readonly dryRun?: boolean
  readonly sourceDir?: string
  readonly targetDir?: string
  readonly backupsDir?: string
} = {}): InstallActionResult {
  const dryRun = options.dryRun === true
  const repoRoot = resolveMonorepoRoot()
  const sourcePath = resolve(options.sourceDir?.trim() || join(repoRoot, 'packages', 'plugin-agy'))
  const destinationPath = resolve(options.targetDir?.trim() || join(homedir(), '.gemini', 'config', 'plugins', 'magic-memory'))
  const backupsDir = resolve(options.backupsDir?.trim() || join(resolveSharedHomeDir(), 'backups'))
  const actions: string[] = []

  if (!existsSync(sourcePath)) {
    throw new Error(`AGY plugin source directory not found: ${sourcePath}`)
  }

  let backupPath: string | null = null
  if (existsSync(destinationPath)) {
    backupPath = join(backupsDir, `agy-plugin-backup-${formatBackupTimestamp()}`)
    actions.push(`Backup existing AGY plugin ${destinationPath} -> ${backupPath}`)
  }
  actions.push(`Copy AGY plugin files from ${sourcePath} -> ${destinationPath}`)

  if (!dryRun) {
    if (backupPath) {
      mkdirSync(backupsDir, { recursive: true })
      cpSync(destinationPath, backupPath, { recursive: true })
      rmSync(destinationPath, { recursive: true, force: true })
    }
    mkdirSync(dirname(destinationPath), { recursive: true })
    cpSync(sourcePath, destinationPath, {
      recursive: true,
      filter: src => !src.includes(`${join('plugin-agy', 'node_modules')}`) && !src.includes(`${join('plugin-agy', 'tests')}`),
    })
  }

  return {
    target: 'agy',
    dryRun,
    sourcePath,
    destinationPath,
    backupPath,
    actions,
  }
}

export function installDshLocal(options: {
  readonly dryRun?: boolean
  readonly profilePath?: string
  readonly sourceDir?: string
  readonly backupsDir?: string
} = {}): InstallActionResult {
  const dryRun = options.dryRun === true
  const repoRoot = resolveMonorepoRoot()
  const sourcePath = resolve(options.sourceDir?.trim() || join(repoRoot, 'packages', 'plugin-dsh'))
  const destinationPath = resolve(
    options.profilePath?.trim() || join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'),
  )
  const backupsDir = resolve(options.backupsDir?.trim() || join(resolveSharedHomeDir(), 'backups'))
  const actions: string[] = []

  if (!existsSync(sourcePath)) {
    throw new Error(`DSH plugin source directory not found: ${sourcePath}`)
  }

  const depSpec = `file:${sourcePath}`
  let backupPath: string | null = null
  if (existsSync(destinationPath)) {
    backupPath = join(backupsDir, `dsh-profile-package-${formatBackupTimestamp()}.json`)
    actions.push(`Backup existing DSH profile ${destinationPath} -> ${backupPath}`)
  }
  actions.push(`Set dependencies["dsh-magic-memory"] = "${depSpec}" in ${destinationPath}`)

  if (!dryRun) {
    let pkg: Record<string, unknown> = { name: 'dsh-desktop-profile', private: true, dependencies: {} }
    if (existsSync(destinationPath)) {
      if (backupPath) {
        mkdirSync(backupsDir, { recursive: true })
        copyFileSync(destinationPath, backupPath)
      }
      pkg = JSON.parse(readFileSync(destinationPath, 'utf8')) as Record<string, unknown>
    } else {
      mkdirSync(dirname(destinationPath), { recursive: true })
    }
    const deps =
      typeof pkg['dependencies'] === 'object' && pkg['dependencies'] !== null && !Array.isArray(pkg['dependencies'])
        ? { ...(pkg['dependencies'] as Record<string, string>) }
        : {}
    deps['dsh-magic-memory'] = depSpec
    pkg['dependencies'] = deps
    writeFileSync(destinationPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  }

  return {
    target: 'dsh-local',
    dryRun,
    sourcePath,
    destinationPath,
    backupPath,
    actions,
  }
}

export function getInstallStatus(options: {
  readonly agyTargetDir?: string
  readonly dshProfilePath?: string
  readonly launchdDir?: string
} = {}) {
  const sharedHome = resolveSharedHomeDir()
  const dbPath = resolveSharedDbPath()
  const configPath = resolveSharedConfigPath()
  const agyDir = resolve(options.agyTargetDir?.trim() || join(homedir(), '.gemini', 'config', 'plugins', 'magic-memory'))
  const dshProfile = resolve(
    options.dshProfilePath?.trim() || join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'),
  )
  const plistPath = join(
    resolve(options.launchdDir?.trim() || join(homedir(), 'Library', 'LaunchAgents')),
    LAUNCHD_PLIST_FILENAME,
  )

  let dshSpec: string | null = null
  if (existsSync(dshProfile)) {
    try {
      const pkg = JSON.parse(readFileSync(dshProfile, 'utf8')) as { dependencies?: Record<string, string> }
      dshSpec = pkg.dependencies?.['dsh-magic-memory'] ?? null
    } catch {
      dshSpec = null
    }
  }

  return {
    sharedHome,
    dbPath,
    dbExists: existsSync(dbPath),
    configPath,
    configExists: existsSync(configPath),
    daemonTokenExists: existsSync(resolveDaemonTokenPath()),
    launchdPlistPath: plistPath,
    launchdPlistExists: existsSync(plistPath),
    agyPluginPath: agyDir,
    agyPluginInstalled: existsSync(join(agyDir, 'plugin.json')) || existsSync(join(agyDir, 'hooks.json')),
    dshProfilePath: dshProfile,
    dshMagicMemorySpec: dshSpec,
  }
}

// ── CLI Argument Parser & Command Dispatcher ──────────────────────────────────

interface ParsedArgs {
  readonly positionals: string[]
  readonly flags: Map<string, string | boolean>
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 2) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1))
      continue
    }
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--') && !isBooleanFlag(key)) {
      flags.set(key, next)
      i += 1
    } else {
      flags.set(key, true)
    }
  }

  return { positionals, flags }
}

function isBooleanFlag(flag: string): boolean {
  return flag === 'dry-run' || flag === 'apply' || flag === 'force' || flag === 'help' || flag === 'json'
}

function flagString(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key)
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function flagNumber(flags: Map<string, string | boolean>, key: string, fallback: number): number {
  const v = flags.get(key)
  if (typeof v !== 'string') return fallback
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function flagBool(flags: Map<string, string | boolean>, key: string): boolean {
  const v = flags.get(key)
  return v === true || v === 'true' || v === '1'
}

function printHelp(writeOut: (s: string) => void): void {
  writeOut(
    [
      `magic-memory v${DAEMON_VERSION} — Cross-Agent Shared Memory Daemon & CLI`,
      '',
      'Usage:',
      '  magic-memory daemon start [--host 127.0.0.1] [--port 19456] [--db <path>]',
      '  magic-memory daemon status [--host 127.0.0.1] [--port 19456]',
      '  magic-memory daemon stop [--host 127.0.0.1] [--port 19456]',
      '  magic-memory daemon install-launchd [--apply] [--output-dir <dir>] [--host <h>] [--port <p>] [--db <path>]',
      '  magic-memory daemon uninstall-launchd [--apply] [--output-dir <dir>]',
      '  magic-memory mcp-stdio [--db <path>] [--cwd <dir>]',
      '  magic-memory queue status [--db <path>]',
      '  magic-memory queue drain [--force] [--db <path>]',
      '  magic-memory queue requeue [--db <path>] [--project <id>]',
      '  magic-memory snapshot create [tag] [--db <path>]',
      '  magic-memory snapshot list [--db <path>]',
      '  magic-memory snapshot restore <filename> [--db <path>]',
      '  magic-memory project list [--db <path>]',
      '  magic-memory project merge <from-id> <to-id> [--db <path>]',
      '  magic-memory doctor [--db <path>]',
      '  magic-memory migrate-dsh-db [--dry-run] [--source <path>] [--target <path>]',
      '  magic-memory install agy [--dry-run] [--source <dir>] [--target <dir>]',
      '  magic-memory install dsh-local [--dry-run] [--profile <path>] [--source <dir>]',
      '  magic-memory install status',
      '',
    ].join('\n'),
  )
}

export interface CliIo {
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const writeOut = io.stdout ?? (s => process.stdout.write(s))
  const writeErr = io.stderr ?? (s => process.stderr.write(s))
  const { positionals, flags } = parseCliArgs(argv)

  if (positionals.length === 0 || flagBool(flags, 'help') || positionals[0] === 'help') {
    printHelp(writeOut)
    return 0
  }

  const cmd = positionals[0]
  const sub = positionals[1]
  const dbPath = flagString(flags, 'db')

  try {
    // ── daemon ────────────────────────────────────────────────────────────────
    if (cmd === 'daemon') {
      const host = flagString(flags, 'host') ?? DEFAULT_DAEMON_HOST
      const port = flagNumber(flags, 'port', DEFAULT_DAEMON_PORT)

      if (sub === 'start') {
        const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'cli' })
        const worker = new QueueWorker(engine)
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath()
        let stopping = false
        const server = new DaemonServer({
          engine,
          worker,
          host,
          port,
          tokenPath,
          onShutdownRequested: () => {
            void shutdown('api')
          },
        })

        const statePath = resolveDaemonStatePath()
        const addr = await server.start()
        worker.start()

        try {
          mkdirSync(dirname(statePath), { recursive: true })
          writeFileSync(
            statePath,
            `${JSON.stringify({ pid: process.pid, host: addr.host, port: addr.port, dbPath: engine.storage.path, startedAt: Date.now() }, null, 2)}\n`,
            { encoding: 'utf8', mode: 0o600 },
          )
        } catch {
          // Non-fatal state write failure
        }

        writeOut(
          `${JSON.stringify({
            ok: true,
            url: addr.url,
            mcpUrl: `${addr.url}/mcp`,
            healthUrl: `${addr.url}/health`,
            dbPath: engine.storage.path,
            tokenPath: server.tokenPath,
            pid: process.pid,
          }, null, 2)}\n`,
        )

        const shutdown = async (_reason: string) => {
          if (stopping) return
          stopping = true
          worker.stop()
          await server.stop()
          engine.dispose()
          try {
            if (existsSync(statePath)) rmSync(statePath, { force: true })
          } catch {
            // Ignore cleanup failure
          }
          process.exit(0)
        }

        process.once('SIGINT', () => void shutdown('SIGINT'))
        process.once('SIGTERM', () => void shutdown('SIGTERM'))

        // Keep running until shutdown signal
        await new Promise<void>(() => {
          // Intentionally unresolved until process exits on SIGINT/SIGTERM/shutdown
        })
        return 0
      }

      if (sub === 'status') {
        const url = `http://${host}:${port}/health`
        try {
          const resp = await fetch(url, { signal: AbortSignal.timeout(3000) })
          const body = await resp.json()
          writeOut(`${JSON.stringify({ running: resp.ok, url, health: body }, null, 2)}\n`)
          return resp.ok ? 0 : 1
        } catch (err: unknown) {
          writeOut(
            `${JSON.stringify({
              running: false,
              url,
              error: err instanceof Error ? err.message : String(err),
            }, null, 2)}\n`,
          )
          return 1
        }
      }

      if (sub === 'stop') {
        const tokenPath = flagString(flags, 'token-file') ?? resolveDaemonTokenPath()
        if (!existsSync(tokenPath)) {
          writeErr(`Daemon token not found at ${tokenPath}; cannot authenticate shutdown request.\n`)
          return 1
        }
        const token = loadOrCreateDaemonToken(tokenPath)
        const url = `http://${host}:${port}/admin/shutdown`
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
          })
          const body = await resp.json()
          writeOut(`${JSON.stringify(body, null, 2)}\n`)
          return resp.ok ? 0 : 1
        } catch (err: unknown) {
          writeErr(`Failed to stop daemon at ${url}: ${err instanceof Error ? err.message : String(err)}\n`)
          return 1
        }
      }

      if (sub === 'install-launchd') {
        const apply = flagBool(flags, 'apply')
        const outputDir = flagString(flags, 'output-dir')
        const res = installLaunchdAgent({ apply, outputDir, host, port, dbPath })
        writeOut(
          `${JSON.stringify({
            applied: res.applied,
            label: res.label,
            plistPath: res.plistPath,
            bootstrapCommand: res.bootstrapCommand,
            bootoutCommand: res.bootoutCommand,
            plistXml: res.plistXml,
          }, null, 2)}\n`,
        )
        return 0
      }

      if (sub === 'uninstall-launchd') {
        const apply = flagBool(flags, 'apply')
        const outputDir = flagString(flags, 'output-dir')
        const res = uninstallLaunchdAgent({ apply, outputDir })
        writeOut(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }

      writeErr(`Unknown daemon subcommand: ${String(sub)}\n`)
      return 1
    }

    // ── mcp-stdio ─────────────────────────────────────────────────────────────
    if (cmd === 'mcp-stdio') {
      const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'mcp' })
      const worker = new QueueWorker(engine)
      const mcpServer = new McpServer({
        name: 'magic-memory-mcp',
        version: DAEMON_VERSION,
      })
      registerMemoryMcpTools(mcpServer, engine, worker, {
        defaultCwd: flagString(flags, 'cwd') ?? process.cwd(),
        sourceHarness: 'mcp',
      })
      const transport = new StdioServerTransport()
      await mcpServer.connect(transport)

      const cleanup = async () => {
        worker.stop()
        try {
          await mcpServer.close()
        } catch {
          // Ignore
        }
        engine.dispose()
      }
      process.once('SIGINT', () => void cleanup().finally(() => process.exit(0)))
      process.once('SIGTERM', () => void cleanup().finally(() => process.exit(0)))
      return 0
    }

    // ── queue ─────────────────────────────────────────────────────────────────
    if (cmd === 'queue') {
      const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'cli' })
      try {
        if (sub === 'status') {
          const limit = flagNumber(flags, 'limit', 20)
          const projectId = flagString(flags, 'project')
          writeOut(
            `${JSON.stringify({
              stats: engine.turnQueue.getQueueStats(),
              recent: engine.turnQueue.getRecentTurns(limit, projectId),
            }, null, 2)}\n`,
          )
          return 0
        }
        if (sub === 'drain') {
          const worker = new QueueWorker(engine)
          const force = flagBool(flags, 'force')
          const result = await worker.drain({ force })
          writeOut(`${JSON.stringify(result, null, 2)}\n`)
          return result.errors.length > 0 && result.turnsProcessed === 0 ? 1 : 0
        }
        if (sub === 'requeue') {
          const projectId = flagString(flags, 'project')
          const requeued = engine.turnQueue.requeueFailedTurns(projectId)
          writeOut(`${JSON.stringify({ requeued }, null, 2)}\n`)
          return 0
        }
        writeErr(`Unknown queue subcommand: ${String(sub)}\n`)
        return 1
      } finally {
        engine.dispose()
      }
    }

    // ── snapshot ──────────────────────────────────────────────────────────────
    if (cmd === 'snapshot') {
      const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'cli' })
      try {
        if (sub === 'create') {
          const tag = positionals[2] ?? 'manual'
          const snapshot = engine.snapshots.createSnapshot(tag)
          writeOut(`${JSON.stringify({ snapshot }, null, 2)}\n`)
          return 0
        }
        if (sub === 'list') {
          const snapshots = engine.snapshots.listSnapshots()
          writeOut(`${JSON.stringify({ snapshots }, null, 2)}\n`)
          return 0
        }
        if (sub === 'restore') {
          const filename = positionals[2]
          if (!filename) {
            writeErr('Usage: magic-memory snapshot restore <filename> [--db <path>]\n')
            return 1
          }
          const restored = engine.snapshots.restoreSnapshot(filename)
          writeOut(`${JSON.stringify(restored, null, 2)}\n`)
          return 0
        }
        writeErr(`Unknown snapshot subcommand: ${String(sub)}\n`)
        return 1
      } finally {
        engine.dispose()
      }
    }

    // -- project ---------------------------------------------------------------
    if (cmd === 'project') {
      const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'cli' })
      try {
        if (sub === 'list') {
          const projects = engine.listProjects({ includeGlobal: true })
          writeOut(`${JSON.stringify({ projects }, null, 2)}\n`)
          return 0
        }
        if (sub === 'merge') {
          const fromId = positionals[2]
          const toId = positionals[3]
          if (!fromId || !toId) {
            writeErr('Usage: magic-memory project merge <from-id> <to-id> [--db <path>]\n')
            return 1
          }
          const result = engine.mergeProject(fromId, toId)
          writeOut(`${JSON.stringify(result, null, 2)}\n`)
          return result.merged ? 0 : 1
        }
        writeErr(`Unknown project subcommand: ${String(sub)}\n`)
        return 1
      } finally {
        engine.dispose()
      }
    }

    // ── doctor ────────────────────────────────────────────────────────────────
    if (cmd === 'doctor') {
      const engine = new MemoryEngine(dbPath ? { dbPath } : {}, { defaultHarness: 'cli' })
      try {
        const result = engine.runDoctor()
        writeOut(`${JSON.stringify(result, null, 2)}\n`)
        return result.ok ? 0 : 1
      } finally {
        engine.dispose()
      }
    }

    // ── migrate-dsh-db ────────────────────────────────────────────────────────
    if (cmd === 'migrate-dsh-db') {
      const res = migrateDshDatabase({
        dryRun: flagBool(flags, 'dry-run'),
        sourcePath: flagString(flags, 'source'),
        targetPath: flagString(flags, 'target'),
        configPath: flagString(flags, 'config-path'),
        backupsDir: flagString(flags, 'backups-dir'),
      })
      writeOut(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    }

    // ── install ───────────────────────────────────────────────────────────────
    if (cmd === 'install') {
      if (sub === 'agy') {
        const res = installAgyPlugin({
          dryRun: flagBool(flags, 'dry-run'),
          sourceDir: flagString(flags, 'source'),
          targetDir: flagString(flags, 'target'),
        })
        writeOut(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
      if (sub === 'dsh-local') {
        const res = installDshLocal({
          dryRun: flagBool(flags, 'dry-run'),
          profilePath: flagString(flags, 'profile'),
          sourceDir: flagString(flags, 'source'),
        })
        writeOut(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
      if (sub === 'status') {
        const res = getInstallStatus({
          agyTargetDir: flagString(flags, 'agy-target'),
          dshProfilePath: flagString(flags, 'dsh-profile'),
        })
        writeOut(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
      writeErr(`Unknown install subcommand: ${String(sub)}\n`)
      return 1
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
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(argv1))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  void runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code
  })
}
