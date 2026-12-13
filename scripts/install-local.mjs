#!/usr/bin/env node
/**
 * Monorepo local installation & status helper for Magic Memory plugins (`agy`, `dsh-local`, `status`).
 * Copies ONLY runtime plugin assets for AGY (`dist/`, `plugin.json`, `hooks.json`,
 * `mcp_config.json`, `rules/`, `skills/`, `assets/`) -- never `src/` or `tsconfig.json`.
 *
 * Usage:
 *   node scripts/install-local.mjs agy [--dry-run] [--source <dir>] [--target <dir>]
 *   node scripts/install-local.mjs dsh-local [--dry-run] [--profile <path>] [--source <dir>]
 *   node scripts/install-local.mjs status [--agy-target <dir>] [--dsh-profile <path>]
 */

import {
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
import { basename, dirname, join, resolve } from 'node:path'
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

export function shouldCopyPluginEntry(srcPath) {
  const name = basename(srcPath)
  return name !== '.DS_Store' && !name.startsWith('._')
}

export function installAgyPlugin(options = {}) {
  const dryRun = options.dryRun === true
  const sourcePath = resolve(options.sourceDir?.trim() || join(resolveRepoRoot(), 'packages', 'plugin-agy'))
  const destinationPath = resolve(options.targetDir?.trim() || join(homedir(), '.gemini', 'config', 'plugins', 'magic-memory'))
  const backupsDir = resolve(options.backupsDir?.trim() || join(resolveSharedHomeDir(), 'backups'))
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
  actions.push(`Copy runtime AGY plugin assets [${presentAssets.join(', ')}] from ${sourcePath} -> ${destinationPath}`)

  if (!dryRun) {
    if (backupPath) {
      mkdirSync(backupsDir, { recursive: true })
      cpSync(destinationPath, backupPath, { recursive: true })
      rmSync(destinationPath, { recursive: true, force: true })
    }
    mkdirSync(destinationPath, { recursive: true })
    for (const asset of presentAssets) {
      cpSync(join(sourcePath, asset), join(destinationPath, asset), {
        recursive: true,
        filter: shouldCopyPluginEntry,
      })
    }
  }

  return { target: 'agy', dryRun, sourcePath, destinationPath, backupPath, assets: presentAssets, actions }
}

export function installDshLocal(options = {}) {
  const dryRun = options.dryRun === true
  const sourcePath = resolve(options.sourceDir?.trim() || join(resolveRepoRoot(), 'packages', 'plugin-dsh'))
  const destinationPath = resolve(options.profilePath?.trim() || join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'))
  const backupsDir = resolve(options.backupsDir?.trim() || join(resolveSharedHomeDir(), 'backups'))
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
  actions.push(`Set dependencies["dsh-magic-memory"] = "${depSpec}" in ${destinationPath}`)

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
    writeFileSync(destinationPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  }

  return { target: 'dsh-local', dryRun, sourcePath, destinationPath, backupPath, actions }
}

export function getInstallStatus(options = {}) {
  const sharedHome = resolveSharedHomeDir()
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
    process.stdout.write(`${JSON.stringify(installAgyPlugin({ dryRun: Boolean(values['dry-run']), sourceDir: str('source'), targetDir: str('target'), backupsDir: str('backups-dir') }), null, 2)}\n`)
  } else if (sub === 'dsh-local') {
    process.stdout.write(`${JSON.stringify(installDshLocal({ dryRun: Boolean(values['dry-run']), profilePath: str('profile'), sourceDir: str('source'), backupsDir: str('backups-dir') }), null, 2)}\n`)
  } else if (sub === 'status') {
    process.stdout.write(`${JSON.stringify(getInstallStatus({ agyTargetDir: str('agy-target'), dshProfilePath: str('dsh-profile') }), null, 2)}\n`)
  } else {
    process.stderr.write('Usage: node scripts/install-local.mjs <agy|dsh-local|status> [options]\n')
    process.exitCode = 1
  }
}
