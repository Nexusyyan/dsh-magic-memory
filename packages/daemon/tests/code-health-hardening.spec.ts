import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine } from '@magic-memory/core'
import {
  HookSocketServer,
  readDaemonStateFile,
  removeOwnedDaemonState,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'mm-hardening-'): string {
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

function sendRawSocketFrame(socketPath: string, raw: Buffer): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const client = netConnect(socketPath)
    let out = ''
    client.on('data', chunk => { out += chunk.toString('utf8') })
    client.on('error', rejectPromise)
    client.on('end', () => resolvePromise(out))
    client.end(raw)
  })
}

describe('Daemon state recovery and HookSocketServer frame validation', () => {
  it('backs up corrupt daemon.json on readDaemonStateFile and removeOwnedDaemonState with stderr warning', () => {
    const dir = makeTempDir()
    const statePath = join(dir, 'daemon.json')
    writeFileSync(statePath, '{corrupt daemon state', 'utf8')

    let stderrOut = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrOut += String(chunk)
      return true
    })

    expect(readDaemonStateFile(statePath)).toBeNull()
    expect(stderrOut).toContain('corrupt daemon.json')
    expect(existsSync(statePath)).toBe(false)
    const backups1 = readdirSync(dir).filter(f => f.startsWith('daemon.json.corrupt.'))
    expect(backups1).toHaveLength(1)
    expect(readFileSync(join(dir, backups1[0]!), 'utf8')).toBe('{corrupt daemon state')

    // Also verify removeOwnedDaemonState backs up non-object daemon.json
    writeFileSync(statePath, '[1,2,3]', 'utf8')
    expect(removeOwnedDaemonState(statePath, process.pid)).toBe(false)
    expect(existsSync(statePath)).toBe(false)
    const backups2 = readdirSync(dir).filter(f => f.startsWith('daemon.json.corrupt.'))
    expect(backups2.length).toBeGreaterThanOrEqual(2)
  })

  it('rejects V1/V2 hook frames with injected extra tabs, CR, or NUL bytes in header', async () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('mm-hs-')
    const sockPath = join('/tmp', `mm-hs-${process.pid}-${Date.now()}.sock`)
    const engine = new MemoryEngine({ dbPath: join(dir, 'memory.db') })
    let handlerCalls = 0
    const server = new HookSocketServer({
      engine,
      socketPath: sockPath,
      hookHandler: async () => {
        handlerCalls += 1
        return { injectSteps: [] }
      },
    })

    try {
      const bound = await server.start()
      expect(bound).toBe(sockPath)

      const payload = JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'conv-1' })

      // Extra tab in V1 header
      const badV1Tabs = await sendRawSocketFrame(
        sockPath,
        Buffer.from(`V1\t/plugin\t/spoof\t/extra\n${payload}`, 'utf8'),
      )
      expect(badV1Tabs.trim()).toBe('{}')

      // CR byte in V1 header
      const badV1Cr = await sendRawSocketFrame(
        sockPath,
        Buffer.from(`V1\t/plugin\r\t\n${payload}`, 'utf8'),
      )
      expect(badV1Cr.trim()).toBe('{}')

      // NUL byte in V2 header
      const bodyBuf = Buffer.from(payload, 'utf8')
      const badV2Nul = await sendRawSocketFrame(
        sockPath,
        Buffer.concat([Buffer.from(`V2\t${bodyBuf.byteLength}\t/plugin\x00/x\t\n`, 'utf8'), bodyBuf]),
      )
      expect(badV2Nul.trim()).toBe('{}')
      expect(handlerCalls).toBe(0)

      // Valid V1 header succeeds
      const goodV1 = await sendRawSocketFrame(
        sockPath,
        Buffer.from(`V1\t/plugin\t\n${payload}`, 'utf8'),
      )
      expect(JSON.parse(goodV1.trim())).toEqual({ injectSteps: [] })
      expect(handlerCalls).toBe(1)
    } finally {
      await server.stop()
      engine.dispose()
      try { if (existsSync(sockPath)) rmSync(sockPath, { force: true }) } catch { /* ignore */ }
    }
  })
})
