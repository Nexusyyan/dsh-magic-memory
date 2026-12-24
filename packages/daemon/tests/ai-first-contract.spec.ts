import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI_BUNDLE = resolve(__dirname, '../dist/cli.mjs')

const tempDirs: string[] = []
const disposers: Array<() => Promise<void>> = []

function makeTempDir(prefix = 'mm-ai-contract-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runBuiltCli(
  args: readonly string[],
  envOverrides: Record<string, string | undefined> = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['MAGIC_MEMORY_PROFILE']
  delete env['MAGIC_MEMORY_HOME']
  delete env['MAGIC_MEMORY_DB']
  delete env['MAGIC_MEMORY_HOOK_SOCK']
  delete env['MAGIC_MEMORY_LOG']
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  const res = spawnSync(process.execPath, [CLI_BUNDLE, ...args], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

/** Minimal PKZIP reader to verify real compressed entries in debug-bundle ZIP archives. */
function readZipEntries(zipPath: string): Map<string, string> {
  const buf = readFileSync(zipPath)
  const out = new Map<string, string>()
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compressionMethod = buf.readUInt16LE(offset + 8)
    const compressedSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    const rawData = buf.subarray(dataStart, dataStart + compressedSize)
    const decoded = compressionMethod === 8 ? inflateRawSync(rawData).toString('utf8') : rawData.toString('utf8')
    out.set(name, decoded)
    offset = dataStart + compressedSize
  }
  return out
}

afterEach(async () => {
  while (disposers.length > 0) {
    const fn = disposers.pop()
    if (fn) await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('AI-First Real-Process CLI & MCP Contract (dist/cli.mjs)', () => {
  it('enforces --profile isolation, --json envelopes, exit codes 0/1/2, JSONL logs, audit events, and redacted debug-bundle', () => {
    expect(existsSync(CLI_BUNDLE), 'dist/cli.mjs must be built before running contract tests').toBe(true)

    const profileDir = makeTempDir('mm-profile-')
    const workspaceDir = makeTempDir('mm-work-')

    // Seed a config.json containing a synthetic secret to verify redaction in status/debug-bundle
    const fakeSecret = 'sk-testsecretvalue1234567890abcdef'
    writeFileSync(
      join(profileDir, 'config.json'),
      JSON.stringify({
        llm: {
          mode: 'http-only',
          endpoint: 'http://127.0.0.1:11434/v1',
          model: 'test-model',
          apiKey: fakeSecret,
        },
      }, null, 2),
      'utf8',
    )

    // 1. doctor --json in isolated profile -> exit 0, structured checks + healthy + version
    const docRes = runBuiltCli(['--profile', profileDir, 'doctor', '--json'])
    expect(docRes.status).toBe(0)
    const docEnv = JSON.parse(docRes.stdout) as {
      ok: boolean
      data: {
        healthy: boolean
        version: string
        dbPath: string
        checks: Array<{ id: string; ok: boolean; detail: string; hint: string }>
      }
    }
    expect(docEnv.ok).toBe(true)
    expect(docEnv.data.healthy).toBe(true)
    expect(docEnv.data.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(docEnv.data.dbPath).toBe(join(profileDir, 'memory.db'))
    expect(docEnv.data.checks.map(c => c.id)).toEqual(
      expect.arrayContaining([
        'storage.sqlite',
        'storage.fts5',
        'storage.leases',
        'config.shared',
        'config.embedding',
        'config.llm',
        'daemon.connectivity',
        'logs.directory',
      ]),
    )

    // 2. status --json -> redacted config, isolated paths, zero secret leaks
    const statusRes = runBuiltCli(['--profile', profileDir, 'status', '--json'])
    expect(statusRes.status).toBe(0)
    expect(statusRes.stdout).not.toContain(fakeSecret)
    const statusEnv = JSON.parse(statusRes.stdout) as {
      ok: boolean
      data: {
        profileDir: string
        dbPath: string
        logsDir: string
        config: {
          baselineBudgetTokens: number
          llm?: { hasApiKey: boolean; apiKeyEnv: string }
        }
        storage: { schemaVersion: number; activeMemories: number }
        daemon: { running: boolean }
      }
    }
    expect(statusEnv.ok).toBe(true)
    expect(statusEnv.data.profileDir).toBe(profileDir)
    expect(statusEnv.data.dbPath).toBe(join(profileDir, 'memory.db'))
    expect(statusEnv.data.logsDir).toBe(join(profileDir, 'logs'))
    expect(statusEnv.data.config.baselineBudgetTokens).toBe(1000)
    expect(statusEnv.data.config.llm?.hasApiKey).toBe(true)
    expect(statusEnv.data.config.llm?.apiKeyEnv).toBe('OPENAI_API_KEY')
    expect(statusEnv.data.daemon.running).toBe(false)

    // 3. mcp --print-config (raw & --json)
    const cfgRaw = runBuiltCli(['mcp', '--print-config', '--profile', profileDir])
    expect(cfgRaw.status).toBe(0)
    const parsedRaw = JSON.parse(cfgRaw.stdout) as {
      mcpServers: { 'magic-memory': { command: string; args: string[] } }
    }
    expect([process.execPath, '/opt/homebrew/bin/node', '/usr/local/bin/node']).toContain(
      parsedRaw.mcpServers['magic-memory'].command,
    )
    expect(parsedRaw.mcpServers['magic-memory'].args).toContain('mcp')
    expect(parsedRaw.mcpServers['magic-memory'].args).toContain(profileDir)

    const cfgEnvRes = runBuiltCli(['mcp', '--print-config', '--profile', profileDir, '--json'])
    expect(cfgEnvRes.status).toBe(0)
    const cfgEnv = JSON.parse(cfgEnvRes.stdout) as { ok: boolean; data: { mcpServers: Record<string, unknown> } }
    expect(cfgEnv.ok).toBe(true)
    expect(cfgEnv.data.mcpServers['magic-memory']).toBeDefined()

    // 4. Usage errors return exit code 2 with INVALID_ARGUMENT envelope
    const badFlag = runBuiltCli(['--profile', profileDir, '--definitely-unknown-flag', 'status', '--json'])
    expect(badFlag.status).toBe(2)
    const badFlagEnv = JSON.parse(badFlag.stdout) as { ok: boolean; error: { code: string; message: string; hint: string } }
    expect(badFlagEnv.ok).toBe(false)
    expect(badFlagEnv.error.code).toBe('INVALID_ARGUMENT')
    expect(badFlagEnv.error.hint.length).toBeGreaterThan(0)

    const badCmd = runBuiltCli(['--profile', profileDir, 'nonexistent-command', '--json'])
    expect(badCmd.status).toBe(2)
    expect((JSON.parse(badCmd.stdout) as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT')

    // 5. Domain error returns exit code 1 with NOT_FOUND envelope (--json) and stderr error/hint (human)
    const notFoundJson = runBuiltCli(['--profile', profileDir, 'memory', 'get', '99999', '--json'])
    expect(notFoundJson.status).toBe(1)
    const notFoundEnv = JSON.parse(notFoundJson.stdout) as { ok: boolean; error: { code: string; hint: string } }
    expect(notFoundEnv.ok).toBe(false)
    expect(notFoundEnv.error.code).toBe('NOT_FOUND')
    expect(notFoundEnv.error.hint.length).toBeGreaterThan(0)

    const notFoundHuman = runBuiltCli(['--profile', profileDir, 'memory', 'get', '99999'])
    expect(notFoundHuman.status).toBe(1)
    expect(notFoundHuman.stdout).toBe('')
    expect(notFoundHuman.stderr).toContain('error [NOT_FOUND]:')
    expect(notFoundHuman.stderr).toContain('hint:')

    // 6. CLI memory dry-run + real write + search + audit log verification
    const dryWrite = runBuiltCli([
      '--profile', profileDir,
      'memory', 'write',
      '--cwd', workspaceDir,
      '--category', 'PROJECT_RULES',
      '--content', 'Always run pure ASCII checks before committing.',
      '--dry-run',
      '--json',
    ])
    expect(dryWrite.status).toBe(0)
    expect((JSON.parse(dryWrite.stdout) as { ok: boolean; data: { dryRun: boolean } }).data.dryRun).toBe(true)

    const listAfterDry = runBuiltCli(['--profile', profileDir, 'memory', 'list', '--cwd', workspaceDir, '--json'])
    expect((JSON.parse(listAfterDry.stdout) as { data: { count: number } }).data.count).toBe(0)

    const realWrite = runBuiltCli([
      '--profile', profileDir,
      'memory', 'write',
      '--cwd', workspaceDir,
      '--category', 'PROJECT_RULES',
      '--content', 'Always run pure ASCII checks before committing.',
      '--json',
    ])
    expect(realWrite.status).toBe(0)
    const writtenId = (JSON.parse(realWrite.stdout) as { data: { memory: { id: number } } }).data.memory.id
    expect(writtenId).toBeGreaterThan(0)

    const searchRes = runBuiltCli([
      '--profile', profileDir,
      'search', 'ASCII checks',
      '--cwd', workspaceDir,
      '--json',
    ])
    expect(searchRes.status).toBe(0)
    const searchHits = (JSON.parse(searchRes.stdout) as { data: { hits: Array<{ id: number }> } }).data.hits
    expect(searchHits.some(h => h.id === writtenId)).toBe(true)

    // 7. Rolling JSONL log file exists under <profile>/logs/app.jsonl.YYYY-MM-DD and logs --json reads audit event
    const logFiles = readdirSync(join(profileDir, 'logs')).filter(f => /^app\.jsonl\.\d{4}-\d{2}-\d{2}$/.test(f))
    expect(logFiles.length).toBeGreaterThanOrEqual(1)

    const logsRes = runBuiltCli(['--profile', profileDir, 'logs', '--lines', '50', '--target', 'audit', '--json'])
    expect(logsRes.status).toBe(0)
    const logsEnv = JSON.parse(logsRes.stdout) as {
      ok: boolean
      data: { count: number; lines: Array<{ target: string; action?: string; source?: string }> }
    }
    expect(logsEnv.ok).toBe(true)
    expect(logsEnv.data.count).toBeGreaterThanOrEqual(1)
    expect(logsEnv.data.lines.some(l => l.target === 'audit' && l.source === 'cli' && l.action === 'memory.created')).toBe(true)

    // 8. debug-bundle creates a valid ZIP with redacted contents (zero raw secret values)
    const bundlePath = join(profileDir, 'out', 'debug.zip')
    const bundleRes = runBuiltCli(['--profile', profileDir, 'debug-bundle', '--out', bundlePath, '--json'])
    expect(bundleRes.status).toBe(0)
    const bundleEnv = JSON.parse(bundleRes.stdout) as {
      ok: boolean
      data: { outPath: string; sizeBytes: number; entries: string[] }
    }
    expect(bundleEnv.ok).toBe(true)
    expect(existsSync(bundlePath)).toBe(true)
    expect(bundleEnv.data.sizeBytes).toBeGreaterThan(100)

    const zipEntries = readZipEntries(bundlePath)
    expect(Array.from(zipEntries.keys())).toEqual(
      expect.arrayContaining(['meta.json', 'status.json', 'doctor.json', 'config-redacted.json', 'logs/recent.jsonl']),
    )
    for (const [entryName, content] of zipEntries.entries()) {
      expect(content, `debug-bundle entry ${entryName} must not leak raw API keys`).not.toContain(fakeSecret)
    }
    expect(JSON.parse(zipEntries.get('doctor.json')!).healthy).toBe(true)
  })

  it('spawns built dist/cli.mjs mcp over stdio with instructions, tool annotations, dry_run/confirm guards, tail_logs, and zero stdout noise', async () => {
    const profileDir = makeTempDir('mm-mcp-profile-')
    const workspaceDir = makeTempDir('mm-mcp-work-')

    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v
    }
    delete env['MAGIC_MEMORY_HOME']
    delete env['MAGIC_MEMORY_DB']
    delete env['MAGIC_MEMORY_HOOK_SOCK']
    env['MAGIC_MEMORY_PROFILE'] = profileDir

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_BUNDLE, 'mcp', '--profile', profileDir, '--cwd', workspaceDir],
      env,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'ai-first-contract-client', version: '1.0.0' })
    await client.connect(transport)
    disposers.push(async () => {
      await client.close()
    })

    // 1. Server instructions guide troubleshooting via ctx_status / doctor / tail_logs
    const instructions = client.getInstructions() ?? ''
    expect(instructions).toContain('ctx_status')
    expect(instructions).toContain('tail_logs')

    // 2. tools/list returns all canonical tools with explicit annotations
    const toolsRes = await client.listTools()
    const byName = new Map(toolsRes.tools.map(t => [t.name, t]))
    const expectedTools = [
      'ctx_memory',
      'ctx_search',
      'ctx_bootstrap',
      'ctx_status',
      'ctx_extract',
      'ctx_dream',
      'tail_logs',
    ]
    for (const name of expectedTools) {
      const tool = byName.get(name)
      expect(tool, `missing MCP tool ${name}`).toBeDefined()
      expect(tool?.annotations, `missing annotations on ${name}`).toBeDefined()
      expect(typeof tool?.annotations?.readOnlyHint).toBe('boolean')
      expect(typeof tool?.annotations?.destructiveHint).toBe('boolean')
      expect(typeof tool?.annotations?.idempotentHint).toBe('boolean')
    }
    expect(byName.get('ctx_search')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('ctx_status')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('tail_logs')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('ctx_memory')?.annotations?.readOnlyHint).toBe(false)
    expect(byName.get('ctx_memory')?.annotations?.destructiveHint).toBe(true)
    expect(byName.get('ctx_dream')?.annotations?.destructiveHint).toBe(true)

    // 3. Dry-run write previews without persisting
    const dryRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: workspaceDir,
        category: 'ARCHITECTURE',
        content: 'Contract dry-run preview must not be written to SQLite.',
        dry_run: true,
      },
    })
    expect(dryRes.isError).not.toBe(true)
    const dryJson = JSON.parse((dryRes.content as Array<{ text: string }>)[0]!.text) as { ok: boolean; dryRun: boolean }
    expect(dryJson.ok).toBe(true)
    expect(dryJson.dryRun).toBe(true)

    // 4. Write 5 distinct memories so we can verify bulk archive confirm: true guard
    const createdIds: number[] = []
    for (let i = 1; i <= 5; i++) {
      const w = await client.callTool({
        name: 'ctx_memory',
        arguments: {
          action: 'write',
          cwd: workspaceDir,
          category: 'CONFIG_VALUES',
          content: `Unique contract service node-${i} listens on port ${4100 + i} using protocol rev-${i}.`,
          force: true,
        },
      })
      expect(w.isError).not.toBe(true)
      const wJson = JSON.parse((w.content as Array<{ text: string }>)[0]!.text) as { memory: { id: number } }
      createdIds.push(wJson.memory.id)
    }

    // 5. Destructive bulk archive (>=5 ids) refuses without confirm: true, returns structured error envelope
    const bulkRefused = await client.callTool({
      name: 'ctx_memory',
      arguments: { action: 'archive', cwd: workspaceDir, ids: createdIds },
    })
    expect(bulkRefused.isError).toBe(true)
    const bulkRefusedJson = JSON.parse((bulkRefused.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      error: { code: string; message: string; hint: string }
    }
    expect(bulkRefusedJson.ok).toBe(false)
    expect(bulkRefusedJson.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(bulkRefusedJson.error.hint).toContain('confirm: true')

    // Bulk archive succeeds once confirm: true is explicitly provided
    const bulkConfirmed = await client.callTool({
      name: 'ctx_memory',
      arguments: { action: 'archive', cwd: workspaceDir, ids: createdIds, confirm: true },
    })
    expect(bulkConfirmed.isError).not.toBe(true)

    // 6. Wildcard ctx_dream refuses without confirm: true, previews cleanly with dry_run: true
    const dreamDry = await client.callTool({
      name: 'ctx_dream',
      arguments: { all_projects: true, task: 'housekeep', dry_run: true },
    })
    expect(dreamDry.isError).not.toBe(true)
    expect((JSON.parse((dreamDry.content as Array<{ text: string }>)[0]!.text) as { dryRun: boolean }).dryRun).toBe(true)

    const dreamRefused = await client.callTool({
      name: 'ctx_dream',
      arguments: { all_projects: true, task: 'housekeep' },
    })
    expect(dreamRefused.isError).toBe(true)
    const dreamRefusedJson = JSON.parse((dreamRefused.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string }
    }
    expect(dreamRefusedJson.error.code).toBe('CONFIRMATION_REQUIRED')

    // 7. Read-only tools (ctx_search, ctx_bootstrap, ctx_status, ctx_extract dry_run, tail_logs) all succeed
    const statusRes = await client.callTool({ name: 'ctx_status', arguments: { cwd: workspaceDir, runDoctor: true } })
    expect(statusRes.isError).not.toBe(true)
    const statusJson = JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text) as {
      doctor: { healthy: boolean; checks: unknown[] }
    }
    expect(statusJson.doctor.healthy).toBe(true)
    expect(statusJson.doctor.checks.length).toBeGreaterThan(0)

    const extractDry = await client.callTool({ name: 'ctx_extract', arguments: { cwd: workspaceDir, dry_run: true } })
    expect(extractDry.isError).not.toBe(true)

    const logsRes = await client.callTool({ name: 'tail_logs', arguments: { lines: 20, target: 'audit' } })
    expect(logsRes.isError).not.toBe(true)
    const logsJson = JSON.parse((logsRes.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      count: number
      lines: Array<{ target: string; source?: string; action?: string }>
    }
    expect(logsJson.ok).toBe(true)
    expect(logsJson.count).toBeGreaterThanOrEqual(5)
    expect(logsJson.lines.some(l => l.target === 'audit' && l.source === 'mcp' && l.action === 'memory.archive')).toBe(true)
  })
})
