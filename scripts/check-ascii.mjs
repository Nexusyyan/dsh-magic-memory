#!/usr/bin/env node
/**
 * Pure 7-bit ASCII source file audit for Magic Memory CI and local verification.
 * Checks all source, script, native, and YAML files while allowing UTF-8 Markdown
 * documentation and UTF-8 JSON locale files.
 */

import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_INCLUDE = [
  '*.rs',
  '*.ts',
  '*.tsx',
  '*.js',
  '*.jsx',
  '*.mjs',
  '*.cjs',
  '*.py',
  '*.go',
  '*.sh',
  '*.c',
  '*.h',
  '*.ps1',
  '*.yml',
  '*.yaml',
]

const DEFAULT_EXCLUDE_DIRS = [
  'target',
  'node_modules',
  'dist',
  '.git',
  'dist-release',
  'release-artifacts',
  'release-stage',
  '.venv',
  '__pycache__',
  'coverage',
]

function parseArgs(argv) {
  let root = '.'
  let include = [...DEFAULT_INCLUDE]
  let excludeDirs = [...DEFAULT_EXCLUDE_DIRS]

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--root' || arg === '-r') {
      root = argv[++i] ?? '.'
    } else if (arg === '--include') {
      include = (argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean)
    } else if (arg === '--exclude-dirs') {
      excludeDirs = (argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean)
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-ascii.mjs [--root <dir>] [--include <globs>] [--exclude-dirs <dirs>]')
      process.exit(0)
    } else if (!arg.startsWith('-')) {
      root = arg
    }
  }
  return { root, include, excludeDirs }
}

function globToRegex(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const pattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${pattern}$`, 'i')
}

function walkFiles(dir, excludeSet, includeRegexes, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (excludeSet.has(entry.name)) continue
      walkFiles(path.join(dir, entry.name), excludeSet, includeRegexes, out)
    } else if (entry.isFile()) {
      if (includeRegexes.some(re => re.test(entry.name))) {
        out.push(path.join(dir, entry.name))
      }
    }
  }
}

function main() {
  const { root, include, excludeDirs } = parseArgs(process.argv.slice(2))
  const resolvedRoot = path.resolve(root)
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    console.error(`ERROR: Root directory not found: ${resolvedRoot}`)
    process.exit(2)
  }

  const excludeSet = new Set(excludeDirs)
  const includeRegexes = include.map(globToRegex)
  const files = []
  walkFiles(resolvedRoot, excludeSet, includeRegexes, files)
  files.sort((a, b) => a.localeCompare(b))

  const violations = []
  for (const fullPath of files) {
    const buf = fs.readFileSync(fullPath)
    const badPositions = []
    let line = 1
    let col = 1

    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]
      if (b > 127 && badPositions.length < 5) {
        badPositions.push(`L${line}:C${col}(0x${b.toString(16).toUpperCase().padStart(2, '0')})`)
      }
      if (b === 10) {
        line++
        col = 1
      } else {
        col++
      }
    }

    if (badPositions.length > 0) {
      const rel = path.relative(resolvedRoot, fullPath).split(path.sep).join('/')
      violations.push({ file: rel, locations: badPositions.join(', ') })
    }
  }

  if (violations.length > 0) {
    console.log(`FAIL: non-ASCII bytes detected in ${violations.length} file(s):`)
    for (const v of violations) {
      console.log(`  - ${v.file}: ${v.locations}`)
    }
    process.exit(1)
  }

  console.log(`OK: checked ${files.length} file(s) under '${resolvedRoot}', all pure 7-bit ASCII.`)
  process.exit(0)
}

main()
