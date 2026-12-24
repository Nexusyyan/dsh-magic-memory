#!/usr/bin/env node
/**
 * Monorepo local installation & status helper for Magic Memory plugins (`agy`, `dsh-local`, `status`).
 * - Copies ONLY runtime plugin assets for AGY (`dist/`, `plugin.json`, `hooks.json`,
 *   `mcp_config.json`, `rules/`, `skills/`, `assets/`) -- never `src/` or `tsconfig.json`.
 * - Deploys scripts and native binaries atomically (copy to `.tmp.<pid>` in the target
 *   directory followed by `renameSync`) so concurrent hooks never observe partial files.
 * - Detects running daemons after installation and emits clear restart reminders without
 *   ever killing or mutating the user's LaunchAgent or daemon process.
 *
 * Usage:
 *   node scripts/install-local.mjs agy [--dry-run] [--source <dir>] [--target <dir>]
 *   node scripts/install-local.mjs dsh-local [--dry-run] [--profile <path>] [--source <dir>]
 *   node scripts/install-local.mjs status [--agy-target <dir>] [--dsh-profile <path>]
 */

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  resolveSharedConfigPath,
  resolveSharedDbPath,
  resolveSharedHomeDir,
} from '../packages/core/dist/index.js'

export const AGY_RUNTIME_ASSETS = [
  'dist',
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'rules',
  'skills',
  'assets',
]

const LAUNCHD_PLIST_FILENAME = 'local.magic-memory.daemon.plist'
let atomicSeq = 0

function formatBackupTimestamp(now = Date.now()) {
  const d = new Date(now)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

function resolveRepoRoot() {
  const here = dirname(fileURLToPath(import.meta.url))
  const parent = resolve(here, '..')
  return existsSync(join(parent, 'pnpm-workspace.yaml')) ? parent : process.cwd()
}

function readPackageVersion(pkgJsonPath) {
  try {
    if (!existsSync(pkgJsonPath)) return null
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null
  } catch {
    return null
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM')
  }
}

function nextTempSiblingPath(destPath) {
  atomicSeq += 1
  return join(dirname(destPath), `.${basename(destPath)}.tmp.${process.pid}.${atomicSeq}`)
}

export function atomicCopyFile(srcPath, destPath, mode) {
  mkdirSync(dirname(destPath), { recursive: true })
  const tmpPath = nextTempSiblingPath(destPath)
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

export function atomicWriteFile(destPath, content, mode) {
  mkdirSync(dirname(destPath), { recursive: true })
  const tmpPath = nextTempSiblingPath(destPath)
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', ...(typeof mode === 'number' ? { mode } : {}) })
    if (process.platform !== 'win32' && typeof mode === 'number') {
      chmodSync(tmpPath, mode)
    }
    renameSync(tmpPath, destPath)
  } catch (err) {
    try { if (existsSync(tmpPath)) rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

export function shouldCopyPluginEntry(srcPath) {
  const name = basename(srcPath)
  return name !== '.DS_Store' && !name.startsWith('._') && name !== 'hook-agy-fast' && name !== 'hook-agy-fast.exe'
}

function deployAssetsAtomically(sourcePath, destinationPath, presentAssets) {
  mkdirSync(destinationPath, { recursive: true })
  const deployedFiles = new Set()
  const deployedDirs = new Set([''])

  const copyEntry = (srcEntry, dstEntry) => {
    if (!shouldCopyPluginEntry(srcEntry)) return
    const st = statSync(srcEntry)
    const rel = relative(destinationPath, dstEntry)
    if (st.isDirectory()) {
      mkdirSync(dstEntry, { recursive: true })
      deployedDirs.add(rel)
      for (const child of readdirSync(srcEntry)) {
        copyEntry(join(srcEntry, child), join(dstEntry, child))
      }
      return
    }
    const mode = process.platform !== 'win32' ? (st.mode & 0o777) : undefined
    atomicCopyFile(srcEntry, dstEntry, mode)
    deployedFiles.add(rel)
  }

  for (const asset of presentAssets) {
    copyEntry(join(sourcePath, asset), join(destinationPath, asset))
  }

  // Prune obsolete files/directories only AFTER all new runtime assets are atomically in place.
  const pruneStale = currentDir => {
    for (const entry of readdirSync(currentDir)) {
      const fullPath = join(currentDir, entry)
      const rel = relative(destinationPath, fullPath)
      const st = statSync(fullPath)
      if (st.isDirectory()) {
        if (!deployedDirs.has(rel)) {
          rmSync(fullPath, { recursive: true, force: true })
        } else {
          pruneStale(fullPath)
        }
      } else if (!deployedFiles.has(rel)) {
        rmSync(fullPath, { force: true })
      }
    }
  }
  pruneStale(destinationPath)
}

/**
 * Inspect whether a live Magic Memory daemon is running (read-only) and return
 * clear restart reminders without killing or modifying any running process or LaunchAgent.
 */
export function inspectRunningDaemonReminders(options = {}) {
  const sharedHome = options.sharedHome?.trim() ? resolve(options.sharedHome.trim()) : resolveSharedHomeDir()
  const statePath = options.daemonStatePath?.trim()
    ? resolve(options.daemonStatePath.trim())
    : join(sharedHome, 'daemon.json')
  const expectedVersion =
    options.expectedVersion?.trim()
    || readPackageVersion(join(resolveRepoRoot(), 'packages', 'daemon', 'package.json'))
    || '0.3.0'

  if (!existsSync(statePath)) {
    return { runningDaemon: null, restartRequired: false, restartReminders: [] }
  }

  let parsed = null
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return { runningDaemon: null, restartRequired: false, restartReminders: [] }
  }

  const pid = typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : 0
  if (!isPidAlive(pid)) {
    return { runningDaemon: null, restartRequired: false, restartReminders: [] }
  }

  const daemonVersion = typeof parsed.version === 'string' ? parsed.version : null
  const coreVersion = typeof parsed.coreVersion === 'string' ? parsed.coreVersion : null
  const startedAt = typeof parsed.startedAt === 'number' ? parsed.startedAt : null
  const versionMismatch = Boolean(daemonVersion && expectedVersion && daemonVersion !== expectedVersion)

  const runningDaemon = {
    pid,
    host: typeof parsed.host === 'string' ? parsed.host : '',
    port: typeof parsed.port === 'number' ? parsed.port : 0,
    version: daemonVersion,
    coreVersion,
    startedAt,
    versionMismatch,
    statePath,
  }

  const startedLabel = startedAt ? new Date(startedAt).toISOString() : 'unknown'
  const versionLabel = daemonVersion ?? 'unknown'
  const restartReminders = [
    `Running Magic Memory daemon detected (pid=${pid}, version=${versionLabel}, startedAt=${startedLabel}${versionMismatch ? `, installed=${expectedVersion}` : ''}). `
      + 'Restart it manually to load the newly deployed runtime (e.g. "magic-memory daemon stop" or "launchctl kickstart -k gui/$(id -u)/local.magic-memory.daemon").',
    'If Antigravity or DSH already has an open MCP session, reload/restart the host MCP server so it loads the updated plugin bundle.',
  ]

  return { runningDaemon, restartRequired: true, restartReminders }
}

export function installAgyPlugin(options = {}) {
  const dryRun = options.dryRun === true
  const sourcePath = resolve(options.sourceDir?.trim() || join(resolveRepoRoot(), 'packages', 'plugin-agy'))
  const destinationPath = resolve(options.targetDir?.trim() || join(homedir(), '.gemini', 'config', 'plugins', 'magic-memory'))
  const sharedHome = options.sharedHome?.trim() ? resolve(options.sharedHome.trim()) : resolveSharedHomeDir()
  const backupsDir = resolve(options.backupsDir?.trim() || join(sharedHome, 'backups'))
  const runtimeDir = resolve(options.runtimeDir?.trim() || join(sharedHome, 'runtime'))
  const actions = []

  if (!existsSync(sourcePath)) {
    throw new Error(`AGY plugin source directory not found: ${sourcePath}`)
  }

  const presentAssets = AGY_RUNTIME_ASSETS.filter(name => existsSync(join(sourcePath, name)))
  let backupPath = null
  if (existsSync(destinationPath)) {
    backupPath = join(backupsDir, `agy-plugin-backup-${formatBackupTimestamp()}`)
    actions.push(`Backup existing AGY plugin ${destinationPath} -> ${backupPath}`)
  }
  actions.push(`Atomically deploy runtime AGY plugin assets [${presentAssets.join(', ')}] from ${sourcePath} -> ${destinationPath}`)

  const nativeBinName = process.platform === 'win32' ? 'hook-agy-fast.exe' : 'hook-agy-fast'
  const nativeBinSrc = join(sourcePath, 'dist', nativeBinName)
  const nativeBinDest = existsSync(nativeBinSrc) ? join(runtimeDir, nativeBinName) : null
  if (nativeBinDest) {
    actions.push(`Atomically stage native AGY hook thin client ${nativeBinSrc} -> ${nativeBinDest}`)
  }

  if (!dryRun) {
    if (backupPath) {
      mkdirSync(backupsDir, { recursive: true })
      cpSync(destinationPath, backupPath, { recursive: true })
    }
    deployAssetsAtomically(sourcePath, destinationPath, presentAssets)

    if (nativeBinDest) {
      atomicCopyFile(nativeBinSrc, nativeBinDest, 0o755)
      if (process.platform === 'win32') {
        const installedHooksPath = join(destinationPath, 'hooks.json')
        if (existsSync(installedHooksPath)) {
          try {
            const hooksObj = JSON.parse(readFileSync(installedHooksPath, 'utf8'))
            const mm = hooksObj?.['magic-memory']
            const winCmd = '%USERPROFILE%\\.magic-memory\\runtime\\hook-agy-fast.exe || node ./dist/hook-agy.mjs'
            if (mm && typeof mm === 'object') {
              for (const ev of ['SessionStart', 'PreInvocation', 'Stop']) {
                if (Array.isArray(mm[ev])) {
                  for (const h of mm[ev]) {
                    if (h && typeof h === 'object' && typeof h.command === 'string') h.command = winCmd
                  }
                }
              }
              atomicWriteFile(installedHooksPath, `${JSON.stringify(hooksObj, null, 2)}\n`)
            }
          } catch {
            // Keep copied hooks.json as-is if parsing fails
          }
        }
      }
    }
  }

  const expectedVersion = readPackageVersion(join(sourcePath, 'package.json')) ?? readPackageVersion(join(sourcePath, 'plugin.json'))
  const reminderInfo = inspectRunningDaemonReminders({
    sharedHome,
    daemonStatePath: options.daemonStatePath,
    expectedVersion: expectedVersion ?? undefined,
  })

  return {
    target: 'agy',
    dryRun,
    sourcePath,
    destinationPath,
    backupPath,
    nativeHookBinaryPath: nativeBinDest,
    assets: presentAssets,
    actions,
    ...reminderInfo,
  }
}

export function installDshLocal(options = {}) {
  const dryRun = options.dryRun === true
  const sourcePath = resolve(options.sourceDir?.trim() || join(resolveRepoRoot(), 'packages', 'plugin-dsh'))
  const destinationPath = resolve(options.profilePath?.trim() || join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'))
  const sharedHome = options.sharedHome?.trim() ? resolve(options.sharedHome.trim()) : resolveSharedHomeDir()
  const backupsDir = resolve(options.backupsDir?.trim() || join(sharedHome, 'backups'))
  const actions = []

  if (!existsSync(sourcePath)) {
    throw new Error(`DSH plugin source directory not found: ${sourcePath}`)
  }

  const depSpec = `file:${sourcePath}`
  let backupPath = null
  if (existsSync(destinationPath)) {
    backupPath = join(backupsDir, `dsh-profile-package-${formatBackupTimestamp()}.json`)
    actions.push(`Backup existing DSH profile ${destinationPath} -> ${backupPath}`)
  }
  actions.push(`Atomically update dependencies["dsh-magic-memory"] = "${depSpec}" in ${destinationPath}`)

  if (!dryRun) {
    let pkg = { name: 'dsh-desktop-profile', private: true, dependencies: {} }
    if (existsSync(destinationPath)) {
      if (backupPath) {
        mkdirSync(backupsDir, { recursive: true })
        copyFileSync(destinationPath, backupPath)
      }
      pkg = JSON.parse(readFileSync(destinationPath, 'utf8'))
    } else {
      mkdirSync(dirname(destinationPath), { recursive: true })
    }
    const deps = typeof pkg.dependencies === 'object' && pkg.dependencies !== null && !Array.isArray(pkg.dependencies)
      ? { ...pkg.dependencies }
      : {}
    deps['dsh-magic-memory'] = depSpec
    pkg.dependencies = deps
    atomicWriteFile(destinationPath, `${JSON.stringify(pkg, null, 2)}\n`)
  }

  const expectedVersion = readPackageVersion(join(sourcePath, 'package.json'))
  const reminderInfo = inspectRunningDaemonReminders({
    sharedHome,
    daemonStatePath: options.daemonStatePath,
    expectedVersion: expectedVersion ?? undefined,
  })

  return {
    target: 'dsh-local',
    dryRun,
    sourcePath,
    destinationPath,
    backupPath,
    actions,
    ...reminderInfo,
  }
}

export function getInstallStatus(options = {}) {
  const sharedHome = options.sharedHome?.trim() ? resolve(options.sharedHome.trim()) : resolveSharedHomeDir()
  const dbPath = resolveSharedDbPath()
  const configPath = resolveSharedConfigPath()
  const agyDir = resolve(options.agyTargetDir?.trim() || join(homedir(), '.gemini', 'config', 'plugins', 'magic-memory'))
  const dshProfile = resolve(options.dshProfilePath?.trim() || join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'))
  const plistPath = join(resolve(options.launchdDir?.trim() || join(homedir(), 'Library', 'LaunchAgents')), LAUNCHD_PLIST_FILENAME)

  let dshSpec = null
  if (existsSync(dshProfile)) {
    try {
      const pkg = JSON.parse(readFileSync(dshProfile, 'utf8'))
      dshSpec = pkg?.dependencies?.['dsh-magic-memory'] ?? null
    } catch {
      dshSpec = null
    }
  }

  const reminderInfo = inspectRunningDaemonReminders({
    sharedHome,
    daemonStatePath: options.daemonStatePath,
  })

  return {
    sharedHome,
    dbPath,
    dbExists: existsSync(dbPath),
    configPath,
    configExists: existsSync(configPath),
    daemonTokenExists: existsSync(join(sharedHome, 'daemon.token')),
    launchdPlistPath: plistPath,
    launchdPlistExists: existsSync(plistPath),
    agyPluginPath: agyDir,
    agyPluginInstalled: existsSync(join(agyDir, 'plugin.json')) || existsSync(join(agyDir, 'hooks.json')),
    dshProfilePath: dshProfile,
    dshMagicMemorySpec: dshSpec,
    ...reminderInfo,
  }
}

function isDirectExecution() {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(argv1))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
      source: { type: 'string' },
      target: { type: 'string' },
      profile: { type: 'string' },
      'backups-dir': { type: 'string' },
      'agy-target': { type: 'string' },
      'dsh-profile': { type: 'string' },
    },
    allowPositionals: true,
    strict: false,
  })
  const sub = positionals[0]
  const str = k => (typeof values[k] === 'string' && values[k].trim() ? values[k].trim() : undefined)
  if (sub === 'agy') {
    const res = installAgyPlugin({ dryRun: Boolean(values['dry-run']), sourceDir: str('source'), targetDir: str('target'), backupsDir: str('backups-dir') })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    for (const line of res.restartReminders) process.stderr.write(`[install-local] REMINDER: ${line}\n`)
  } else if (sub === 'dsh-local') {
    const res = installDshLocal({ dryRun: Boolean(values['dry-run']), profilePath: str('profile'), sourceDir: str('source'), backupsDir: str('backups-dir') })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    for (const line of res.restartReminders) process.stderr.write(`[install-local] REMINDER: ${line}\n`)
  } else if (sub === 'status') {
    process.stdout.write(`${JSON.stringify(getInstallStatus({ agyTargetDir: str('agy-target'), dshProfilePath: str('dsh-profile') }), null, 2)}\n`)
  } else {
    process.stderr.write('Usage: node scripts/install-local.mjs <agy|dsh-local|status> [options]\n')
    process.exitCode = 1
  }
}
