/**
 * AGY project-context helpers for distinguishing real workspace directories from
 * no-project (global-only) invocations where AGY omits `cwd`/`workspacePaths` or
 * falls back to the plugin install root (`PLUGIN_ROOT`).
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeCanonicalPath } from '@magic-memory/core'

export const GLOBAL_DISPLAY_NAME = 'Global User Profile'

export interface HookWorkspaceHint {
  readonly cwd?: string
  readonly workspacePaths?: readonly string[]
}

function isInsideGitRepoDir(dirPath: string): boolean {
  // Check the directory itself plus two ancestors (covers monorepo packages/plugin-agy)
  let current = resolve(dirPath)
  for (let depth = 0; depth < 3; depth++) {
    if (existsSync(join(current, '.git'))) {
      return true
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

/**
 * Return true when `candidatePath` points to the installed AGY plugin directory
 * (either matching `env.PLUGIN_ROOT` or matching the bundled script's non-git plugin root).
 */
export function isPluginInstallRoot(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
  entryFileUrl: string = import.meta.url,
): boolean {
  const trimmed = candidatePath.trim()
  if (trimmed.length === 0) return false
  const normCandidate = normalizeCanonicalPath(trimmed)
  if (!normCandidate) return false

  const pluginRootEnv = env['PLUGIN_ROOT']?.trim()
  if (pluginRootEnv && pluginRootEnv.length > 0) {
    const normPluginRoot = normalizeCanonicalPath(pluginRootEnv)
    if (
      normPluginRoot &&
      (normCandidate === normPluginRoot || normCandidate === `${normPluginRoot}/dist`)
    ) {
      return true
    }
  }

  try {
    const scriptDir = dirname(fileURLToPath(entryFileUrl))
    const scriptPluginRoot = resolve(scriptDir, '..')
    if (
      existsSync(join(scriptPluginRoot, 'plugin.json')) &&
      !isInsideGitRepoDir(scriptPluginRoot)
    ) {
      const normScriptRoot = normalizeCanonicalPath(scriptPluginRoot)
      if (
        normScriptRoot &&
        (normCandidate === normScriptRoot || normCandidate === `${normScriptRoot}/dist`)
      ) {
        return true
      }
    }
  } catch {
    // Ignore non-file URLs in synthetic runtimes
  }

  return false
}

/**
 * Resolve the target workspace directory from an AGY hook payload.
 * Returns `null` when no workspace is open (`cwd` and `workspacePaths` are empty
 * or only point to the plugin install root), intentionally avoiding `process.cwd()`.
 */
export function resolveHookProjectDir(
  payload: HookWorkspaceHint,
  env: NodeJS.ProcessEnv = process.env,
  entryFileUrl: string = import.meta.url,
): string | null {
  const fromCwd = payload.cwd?.trim()
  if (fromCwd && fromCwd.length > 0 && !isPluginInstallRoot(fromCwd, env, entryFileUrl)) {
    return fromCwd
  }

  if (Array.isArray(payload.workspacePaths)) {
    for (const rawPath of payload.workspacePaths) {
      if (typeof rawPath !== 'string') continue
      const candidate = rawPath.trim()
      if (candidate.length > 0 && !isPluginInstallRoot(candidate, env, entryFileUrl)) {
        return candidate
      }
    }
  }

  return null
}
