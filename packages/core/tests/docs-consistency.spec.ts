import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DREAM_TASK_NAMES } from '../src/shared/types.js'
import { LATEST_SUPPORTED_VERSION } from '../src/storage/migrations.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../..')

const PRIMARY_DOCS = [
  'README.md',
  'packages/plugin-agy/skills/memory-ops/SKILL.md',
  'packages/plugin-dsh/README.md',
] as const

const ALL_SYNCED_DOCS = [
  ...PRIMARY_DOCS,
  'packages/plugin-dsh/docs/DETAIL.md',
  'packages/plugin-agy/rules/AGENTS.md',
] as const

const RETIRED_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'ctx_note', pattern: /\bctx_note\b/i },
  { label: 'classify-memories', pattern: /\bclassify-memories\b/i },
  { label: 'map-memories', pattern: /\bmap-memories\b/i },
  { label: 'review-user-memories', pattern: /\breview-user-memories\b/i },
  { label: '6-task Dreamer', pattern: /6-task\s+dreamer|dreamer\s+6-task/i },
  { label: '5-tab', pattern: /\b5-tab\b|\b5\s+tabs\b/i },
]

function readRepoDoc(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
}

describe('Documentation consistency with core runtime contracts', () => {
  it('removes retired symbols across all synced documentation files', () => {
    for (const relPath of ALL_SYNCED_DOCS) {
      const content = readRepoDoc(relPath)
      for (const { label, pattern } of RETIRED_PATTERNS) {
        expect(content, `${relPath} must not contain retired symbol "${label}"`).not.toMatch(pattern)
      }
    }
  })

  it('documents LATEST_SUPPORTED_VERSION and all DREAM_TASK_NAMES in primary docs and DETAIL.md', () => {
    const expectedVersionTag = new RegExp(`\\bv${LATEST_SUPPORTED_VERSION}\\b`)
    const docsWithArchitecture = [...PRIMARY_DOCS, 'packages/plugin-dsh/docs/DETAIL.md'] as const

    for (const relPath of docsWithArchitecture) {
      const content = readRepoDoc(relPath)
      expect(content, `${relPath} must reference schema v${LATEST_SUPPORTED_VERSION}`).toMatch(expectedVersionTag)
      for (const taskName of DREAM_TASK_NAMES) {
        expect(content, `${relPath} must document Dreamer task "${taskName}"`).toContain(taskName)
      }
    }
  })

  it('keeps SKILL.md aligned with 4-tab UI, default search sources, Decision 2, Gemini Native Embedding, and ACP', () => {
    const skill = readRepoDoc('packages/plugin-agy/skills/memory-ops/SKILL.md')

    expect(skill.startsWith('---')).toBe(true)
    expect(skill).toContain('name: memory-ops')
    expect(skill).not.toMatch(/\bTelemetry\b\s+tab/i)
    expect(skill).not.toMatch(/\bschema\s+v[345]\b|\(`v[345]`/i)
    expect(skill).not.toMatch(/\bretrospective\b/i)
    expect(skill).toContain('memory_revisions')
    expect(skill).toContain('["memory", "episode"]')
    expect(skill).toContain('["session"]')
    expect(skill).toContain('Memories')
    expect(skill).toContain('Episodes')
    expect(skill).toContain('Ops')
    expect(skill).toContain('Settings')
    expect(skill).toContain('Decision 2')
    expect(skill).toContain('Gemini Native')
    expect(skill).toContain('agy acp')
  })

  it('keeps README.md aligned on 4-tab UI, Decision 2, Gemini Native Embedding, and compliant ACP framing', () => {
    const readme = readRepoDoc('README.md')

    expect(readme).toContain('4-tab')
    expect(readme).toContain('Memories')
    expect(readme).toContain('Episodes')
    expect(readme).toContain('Ops')
    expect(readme).toContain('Settings')
    expect(readme).toContain('Gemini Decision 2')
    expect(readme).toContain('Gemini Native')
    expect(readme).toContain('agy acp')
    expect(readme).toContain('agy --print')
    expect(readme).not.toContain('never wrapping or piggybacking consumer CLI/OAuth')
  })

  it('keeps packages/plugin-dsh/README.md free of removed config options and aligned with current config keys', () => {
    const dshReadme = readRepoDoc('packages/plugin-dsh/README.md')

    for (const removedKey of ['tickIntervalMinutes', 'userMemoriesEnabled', 'userPromoteThreshold', 'deltaBudgetTokens']) {
      expect(dshReadme, `packages/plugin-dsh/README.md must not document removed key "${removedKey}"`).not.toContain(removedKey)
    }

    for (const activeKey of [
      'subagentPolicy',
      'embedding.provider',
      'decision.mode',
      'llm.mode',
      'llm.acpModel',
      'dreamer.auditEnabled',
      'dreamer.auditEffort',
    ]) {
      expect(dshReadme, `packages/plugin-dsh/README.md must document active key "${activeKey}"`).toContain(activeKey)
    }
  })

  it('keeps packages/plugin-agy/rules/AGENTS.md accurate about UI turn queue capabilities', () => {
    const agents = readRepoDoc('packages/plugin-agy/rules/AGENTS.md')

    expect(agents.startsWith('---')).toBe(false)
    expect(agents).toContain('ctx_memory')
    expect(agents).not.toContain('turn queue items')
    expect(agents).toContain('turn queue status')
  })
})
