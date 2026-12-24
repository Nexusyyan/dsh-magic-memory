import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, readSharedConfigFile, writeSharedConfigFile } from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'mm-recovery-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Corrupt config.json and plugin_settings recovery', () => {
  it('backs up corrupt config.json to .corrupt.<ts> and logs a warning instead of silently swallowing errors', () => {
    const dir = makeTempDir()
    const cfgPath = join(dir, 'config.json')
    const corruptRaw = '{ "dbPath": "/tmp/broken", invalid json '
    writeFileSync(cfgPath, corruptRaw, 'utf8')

    let stderrOut = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrOut += String(chunk)
      return true
    })

    const cfg = readSharedConfigFile(cfgPath)
    expect(cfg).toEqual({})
    expect(stderrOut).toContain('corrupt config.json')
    expect(stderrOut).toContain('.corrupt.')

    const backups = readdirSync(dir).filter(f => f.startsWith('config.json.corrupt.'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(corruptRaw)
    expect(existsSync(cfgPath)).toBe(false)
  })

  it('backs up non-object config.json before writeSharedConfigFile overwrites it', () => {
    const dir = makeTempDir()
    const cfgPath = join(dir, 'config.json')
    writeFileSync(cfgPath, '["not", "an", "object"]', 'utf8')

    let stderrOut = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrOut += String(chunk)
      return true
    })

    writeSharedConfigFile({ dbPath: join(dir, 'memory.db') }, cfgPath)
    expect(stderrOut).toContain('corrupt config.json')
    const backups = readdirSync(dir).filter(f => f.startsWith('config.json.corrupt.'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe('["not", "an", "object"]')
    expect(JSON.parse(readFileSync(cfgPath, 'utf8'))).toEqual({ dbPath: join(dir, 'memory.db') })
  })

  it('backs up corrupt plugin_settings row in SQLite and warns on stderr before falling back to defaults', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'memory.db')

    const initEngine = new MemoryEngine({ dbPath })
    initEngine.dispose()

    const corruptPayload = '{"enabled": tru'
    const raw = new DatabaseSync(dbPath)
    raw.prepare('INSERT OR REPLACE INTO plugin_settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'runtime_override',
      corruptPayload,
      Date.now(),
    )
    raw.close()

    let stderrOut = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrOut += String(chunk)
      return true
    })

    const engine = new MemoryEngine({ dbPath })
    try {
      expect(engine.getConfig().enabled).toBe(true)
      expect(stderrOut).toContain('corrupt plugin_settings row')
      expect(stderrOut).toContain('runtime_override.corrupt.')

      const rows = engine.storage.db
        .prepare("SELECT key, value_json FROM plugin_settings WHERE key LIKE 'runtime_override.corrupt.%'")
        .all() as Array<{ key: string; value_json: string }>
      expect(rows).toHaveLength(1)
      expect(rows[0]?.value_json).toBe(corruptPayload)

      const resetRow = engine.storage.db
        .prepare("SELECT value_json FROM plugin_settings WHERE key = 'runtime_override'")
        .get() as { value_json: string } | undefined
      expect(resetRow?.value_json).toBe('{}')
    } finally {
      engine.dispose()
    }
  })
})
