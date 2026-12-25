/**
 * AGY project-context helpers for distinguishing real workspace directories from
 * no-project (global-only) invocations where AGY omits `cwd`/`workspacePaths` or
 * falls back to the plugin install root (`PLUGIN_ROOT`).
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeCanonicalPath } from '../storage/project-identity.js'

export const GLOBAL_DISPLAY_NAME = 'Global User Profile'

export interface HookWorkspaceHint {
  readonly cwd?: string
  readonly workspacePaths?: readonly string[]
}

function isInsideGitRepoDir(dirPath: string): boolean {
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
  entryFileUrl?: string,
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

  if (entryFileUrl) {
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
  }

  return false
}

const AGY_EPHEMERAL_SCRATCH_RE = /(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+\/scratch(?:\/|$)/i

/**
 * Return true when `candidatePath` points to an AGY per-conversation ephemeral scratch
 * directory (`~/.gemini/antigravity/brain/<conversation-id>/scratch`) allocated for
 * no-workspace / playground / side-question sessions. Treating these paths as regular
 * `dir:*` projects creates disposable ghost buckets, disables cross-project recall, and
 * triggers `skip_wrong_project` extraction drops.
 */
export function isEphemeralWorkspaceDir(candidatePath: string): boolean {
  const trimmed = candidatePath.trim()
  if (trimmed.length === 0) return false
  const norm = normalizeCanonicalPath(trimmed)
  if (!norm) return false
  return AGY_EPHEMERAL_SCRATCH_RE.test(norm)
}

/**
 * Return true when `candidatePath` should be ignored as a project workspace directory
 * (plugin install root or AGY ephemeral per-conversation scratch directory).
 */
export function isIgnoredHookWorkspaceDir(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
  entryFileUrl?: string,
): boolean {
  return isPluginInstallRoot(candidatePath, env, entryFileUrl) || isEphemeralWorkspaceDir(candidatePath)
}

/**
 * Resolve the target workspace directory from an AGY hook payload.
 * Returns `null` when no workspace is open (`cwd` and `workspacePaths` are empty
 * or only point to ignored plugin/ephemeral scratch roots), intentionally avoiding `process.cwd()`.
 */
export function resolveHookProjectDir(
  payload: HookWorkspaceHint,
  env: NodeJS.ProcessEnv = process.env,
  entryFileUrl?: string,
): string | null {
  const fromCwd = payload.cwd?.trim()
  if (fromCwd && fromCwd.length > 0 && !isIgnoredHookWorkspaceDir(fromCwd, env, entryFileUrl)) {
    return fromCwd
  }

  if (Array.isArray(payload.workspacePaths)) {
    for (const rawPath of payload.workspacePaths) {
      if (typeof rawPath !== 'string') continue
      const candidate = rawPath.trim()
      if (candidate.length > 0 && !isIgnoredHookWorkspaceDir(candidate, env, entryFileUrl)) {
        return candidate
      }
    }
  }

  return null
}
