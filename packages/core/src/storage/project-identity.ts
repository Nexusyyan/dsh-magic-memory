/**
 * Cross-platform project identity resolution (`git:<root_sha>` or `dir:<path_hash>`).
 * Stable across git worktrees, macOS/Linux/Windows path conventions, and transient git errors.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface ResolvedProjectIdentity {
  readonly projectId: string
  readonly displayName: string
  readonly canonicalRoot: string
  readonly isGitRepo: boolean
  /** True when a non-git directory directly hosts multiple child git repositories (e.g., `~/Desktop/dev`). */
  readonly isContainerDir: boolean
}

const CONTAINER_SCAN_MAX_ENTRIES = 64

function hasGitMarkerUpwards(startDir: string): boolean {
  let current = resolve(startDir)
  for (let depth = 0; depth < 64; depth++) {
    if (existsSync(join(current, '.git'))) return true
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}
const CONTAINER_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.git', '.venv', 'vendor'])
const MACOS_TCC_PROTECTED_SUBDIRS = ['Desktop', 'Documents', 'Downloads'] as const

function isHeadlessTccGuardedDir(dirPath: string): boolean {
  if (process.platform !== 'darwin' || process.env['MAGIC_MEMORY_HEADLESS_DAEMON'] !== '1') {
    return false
  }
  const normalizedTarget = resolve(dirPath).toLowerCase()
  const home = homedir()
  for (const subdir of MACOS_TCC_PROTECTED_SUBDIRS) {
    const protectedRoot = resolve(home, subdir).toLowerCase()
    if (normalizedTarget === protectedRoot || normalizedTarget.startsWith(`${protectedRoot}${sep}`)) {
      return true
    }
  }
  return false
}

/**
 * Return true when a non-git directory directly contains `>= 2` child git repositories.
 * Bounded to 64 entries and fails open on filesystem or permission errors.
 */
export function isMultiRepoContainerDir(dirPath: string): boolean {
  const target = dirPath.trim()
  if (target.length === 0 || isHeadlessTccGuardedDir(target)) return false
  try {
    const entries = readdirSync(target, { withFileTypes: true })
    let scanned = 0
    let gitChildCount = 0
    for (const entry of entries) {
      if (scanned >= CONTAINER_SCAN_MAX_ENTRIES) break
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || CONTAINER_SKIP_DIRS.has(entry.name)) continue
      scanned += 1
      if (existsSync(join(target, entry.name, '.git'))) {
        gitChildCount += 1
        if (gitChildCount >= 2) return true
      }
    }
    return false
  } catch {
    return false
  }
}

interface IdentityCacheEntry {
  readonly identity: ResolvedProjectIdentity
  readonly expiresAt: number
}

const GIT_SUCCESS_TTL_MS = 10 * 60_000
const GIT_ERROR_COOLDOWN_MS = 5 * 60_000
const GIT_TIMEOUT_MS = 2000

/**
 * Normalize a filesystem path into a cross-platform canonical POSIX-like key:
 * - resolves symlinks when the path exists on disk
 * - converts Windows backslashes to `/`
 * - lowercases Windows drive letters (`C:/Foo` -> `c:/Foo`)
 * - strips trailing slashes (except root `/`)
 */
export function normalizeCanonicalPath(inputPath: string): string {
  let target = inputPath.trim()
  if (target.length === 0) return ''

  const isWindowsStyle = /^[A-Za-z]:[\\/]/.test(target)
  if (!isWindowsStyle) {
    target = resolve(target)
    try {
      target = realpathSync(target)
    } catch {
      // Path may not exist yet or be remote/synthetic
    }
  }

  let normalized = target.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1)
  }
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[a-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

export function deriveDirectoryProjectId(canonicalPath: string): string {
  const hash = createHash('sha256').update(canonicalPath).digest('hex').slice(0, 16)
  return `dir:${hash}`
}

export function deriveGitProjectId(rootCommitSha: string): string {
  const hash = createHash('sha256').update(rootCommitSha.trim().toLowerCase()).digest('hex').slice(0, 16)
  return `git:${hash}`
}

function buildDirectoryFallback(canonical: string): ResolvedProjectIdentity {
  const dirName = basename(canonical.replace(/^[a-z]:\//, '/')) || 'workspace'
  return {
    projectId: deriveDirectoryProjectId(canonical),
    displayName: dirName,
    canonicalRoot: canonical,
    isGitRepo: false,
    isContainerDir: isMultiRepoContainerDir(canonical),
  }
}

export class ProjectIdentityResolver {
  private readonly cache = new Map<string, IdentityCacheEntry>()
  private readonly gitCooldownUntil = new Map<string, number>()

  async resolve(cwd: string): Promise<ResolvedProjectIdentity> {
    const canonical = normalizeCanonicalPath(cwd || process.cwd())
    const now = Date.now()
    const cached = this.cache.get(canonical)
    if (cached && cached.expiresAt > now) {
      return cached.identity
    }

    const cooldownUntil = this.gitCooldownUntil.get(canonical) ?? 0
    if (cooldownUntil <= now) {
      const gitInfo = await this.probeGit(cwd)
      if (gitInfo !== null) {
        const identity: ResolvedProjectIdentity = {
          projectId: deriveGitProjectId(gitInfo.rootCommit),
          displayName: basename(gitInfo.topLevel) || 'git-project',
          canonicalRoot: normalizeCanonicalPath(gitInfo.topLevel),
          isGitRepo: true,
          isContainerDir: false,
        }
        this.cache.set(canonical, { identity, expiresAt: now + GIT_SUCCESS_TTL_MS })
        return identity
      }
      this.gitCooldownUntil.set(canonical, now + GIT_ERROR_COOLDOWN_MS)
    }

    const fallback = buildDirectoryFallback(canonical)
    this.cache.set(canonical, { identity: fallback, expiresAt: now + GIT_ERROR_COOLDOWN_MS })
    return fallback
  }

  /** Return a live cached identity without spawning git or scanning disk, or null on miss. */
  getCached(cwd: string): ResolvedProjectIdentity | null {
    const canonical = normalizeCanonicalPath(cwd || process.cwd())
    const cached = this.cache.get(canonical)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.identity
    }
    return null
  }

  /** Synchronous deterministic fallback (uses cached identity if present, else `dir:<hash>`). */
  resolveSync(cwd: string): ResolvedProjectIdentity {
    const canonical = normalizeCanonicalPath(cwd || process.cwd())
    return this.cache.get(canonical)?.identity ?? buildDirectoryFallback(canonical)
  }

  clearCache(): void {
    this.cache.clear()
    this.gitCooldownUntil.clear()
  }

  private async probeGit(cwd: string): Promise<{ rootCommit: string; topLevel: string } | null> {
    if (!hasGitMarkerUpwards(cwd)) return null
    try {
      const opts = { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true }
      const [rootRes, topRes] = await Promise.all([
        execFileAsync('git', ['rev-list', '--max-parents=0', 'HEAD'], opts),
        execFileAsync('git', ['rev-parse', '--show-toplevel'], opts),
      ])
      const roots = rootRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => /^[0-9a-f]{40}$/i.test(line))
        .sort()
      const rootCommit = roots[0]
      const topLevel = topRes.stdout.trim()
      if (!rootCommit || !topLevel) return null
      return { rootCommit, topLevel }
    } catch {
      return null
    }
  }
}
