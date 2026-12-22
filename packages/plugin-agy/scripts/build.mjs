#!/usr/bin/env node
/**
 * Build pipeline for `@magic-memory/plugin-agy`:
 * 1. `dist/hook-agy.mjs`  -- ultra-fast standalone ESM bundle (only `node:*` externalized)
 * 2. `dist/mcp-agy.mjs`   -- standalone Stdio MCP Server + background runner bundle
 * 3. `dist/mcp-app.html`  -- single self-contained HTML5 MCP App bundle (< 5 MiB, zero external links)
 * 4. `dist/hook-agy-fast` -- zero-dependency POSIX C thin client for Daemon Unix socket hooks
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const distDir = resolve(pkgRoot, 'dist')

const MAX_HTML_BYTES = 5 * 1024 * 1024 // 5 MiB budget (well under AGY's 10 MiB hard limit)

mkdirSync(distDir, { recursive: true })

async function buildHook() {
  const outfile = resolve(distDir, 'hook-agy.mjs')
  await esbuild.build({
    entryPoints: [resolve(pkgRoot, 'src/hook-agy.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile,
    external: ['node:*'],
    minify: true,
    treeShaking: true,
    banner: {
      js: '#!/usr/bin/env node',
    },
  })
  chmodSync(outfile, 0o755)
  return { file: outfile, bytes: statSync(outfile).size }
}

async function buildMcpServer() {
  const outfile = resolve(distDir, 'mcp-agy.mjs')
  await esbuild.build({
    entryPoints: [resolve(pkgRoot, 'src/mcp-agy.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile,
    external: ['node:*'],
    minify: false,
    treeShaking: true,
    banner: {
      js: [
        '#!/usr/bin/env node',
        'import { createRequire as __mmCreateRequire } from "node:module";',
        'const require = __mmCreateRequire(import.meta.url);',
      ].join('\n'),
    },
  })
  chmodSync(outfile, 0o755)
  return { file: outfile, bytes: statSync(outfile).size }
}

function escapeInlineScript(jsCode) {
  return jsCode
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--')
}

async function buildMcpAppHtml() {
  const result = await esbuild.build({
    entryPoints: [resolve(pkgRoot, 'src/app/index.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2022', 'chrome120'],
    jsx: 'transform',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    minify: true,
    treeShaking: true,
    write: false,
  })

  const jsFile = result.outputFiles?.find(f => f.path.endsWith('.js')) ?? result.outputFiles?.[0]
  if (!jsFile) {
    throw new Error('esbuild produced no JavaScript output for src/app/index.tsx')
  }

  const inlineJs = escapeInlineScript(jsFile.text)

  const html = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '  <title>Magic Memory</title>',
    '  <style>',
    '    *, *::before, *::after { box-sizing: border-box; }',
    '    html, body, #root {',
    '      margin: 0;',
    '      padding: 0;',
    '      width: 100%;',
    '      height: 100%;',
    '      background: var(--color-background-primary, #ffffff);',
    '      color: var(--color-text-primary, #1f1f1f);',
    '      font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);',
    '      -webkit-font-smoothing: antialiased;',
    '    }',
    '    :root[data-theme="dark"], html.dark {',
    '      background: var(--color-background-primary, #0f172a);',
    '      color: var(--color-text-primary, #e2e8f0);',
    '    }',
    '  </style>',
    '</head>',
    '<body>',
    '  <div id="root"></div>',
    `  <script>${inlineJs}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')

  // Build-time self-contained HTML compliance assertions
  const htmlBytes = Buffer.byteLength(html, 'utf8')
  if (htmlBytes >= MAX_HTML_BYTES) {
    throw new Error(
      `dist/mcp-app.html size (${htmlBytes} bytes) exceeds 5 MiB safety cap (${MAX_HTML_BYTES} bytes)`,
    )
  }
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    throw new Error('dist/mcp-app.html must not contain external <script src=...> tags')
  }
  if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html) || /<link\b[^>]*\bhref\s*=/i.test(html)) {
    throw new Error('dist/mcp-app.html must not contain external <link> stylesheet/href tags')
  }

  const outfile = resolve(distDir, 'mcp-app.html')
  writeFileSync(outfile, html, 'utf8')
  return { file: outfile, bytes: htmlBytes }
}

function formatExecError(err) {
  if (!err || typeof err !== 'object') return String(err)
  const e = /** @type {{ code?: unknown; status?: unknown; stderr?: unknown; stdout?: unknown; message?: unknown }} */ (err)
  const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8').trim() : typeof e.stderr === 'string' ? e.stderr.trim() : ''
  const stdout = Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8').trim() : typeof e.stdout === 'string' ? e.stdout.trim() : ''
  const detail = stderr || stdout || (typeof e.message === 'string' ? e.message : String(err))
  const statusPart = typeof e.status === 'number' ? `exit ${e.status}` : typeof e.code === 'string' ? e.code : 'failed'
  return `${statusPart}: ${detail}`
}

function mapNodeArchToGoArch(nodeArch) {
  if (nodeArch === 'arm64') return 'arm64'
  if (nodeArch === 'x64') return 'amd64'
  if (nodeArch === 'ia32') return '386'
  return 'amd64'
}

function resolveWindowsGoArch() {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]
    if (arg && arg.startsWith('--goarch=')) {
      const val = arg.slice('--goarch='.length).trim()
      if (val) return val
    }
    if (arg === '--goarch' && process.argv[i + 1]?.trim()) {
      return process.argv[i + 1].trim()
    }
  }
  const fromEnv = process.env['GOARCH']?.trim() || process.env['WIN_HOOK_ARCH']?.trim()
  if (fromEnv) return fromEnv
  return mapNodeArchToGoArch(process.arch)
}

async function buildNativeHookClient() {
  if (process.platform === 'win32') return null
  const srcFile = resolve(pkgRoot, 'native/hook-agy-fast.c')
  if (!existsSync(srcFile)) return null
  const outfile = resolve(distDir, 'hook-agy-fast')
  rmSync(outfile, { force: true })

  const compilers = ['cc', 'clang', 'gcc']
  const requireNative = process.env['REQUIRE_NATIVE_HOOK'] === '1'
  for (const compiler of compilers) {
    try {
      execFileSync(compiler, ['-O3', '-Wall', '-Wextra', '-o', outfile, srcFile], {
        stdio: 'pipe',
      })
      chmodSync(outfile, 0o755)
      return { file: outfile, bytes: statSync(outfile).size, compiler }
    } catch (err) {
      rmSync(outfile, { force: true })
      const code = err && typeof err === 'object' ? /** @type {{ code?: unknown }} */ (err).code : undefined
      if (code === 'ENOENT') {
        continue
      }
      const msg = `[plugin-agy] native C hook build failed with ${compiler} (${formatExecError(err)})`
      console.error(msg)
      throw new Error(msg)
    }
  }

  const missingMsg =
    '[plugin-agy] warning: no POSIX C compiler (cc/clang/gcc) found; removed stale dist/hook-agy-fast (hooks will fall back to Node.js)'
  if (requireNative) {
    throw new Error(`${missingMsg} (REQUIRE_NATIVE_HOOK=1)`)
  }
  console.warn(missingMsg)
  return null
}

async function buildWindowsNativeHookClient() {
  const explicitlyRequested = process.env['BUILD_WIN_HOOK'] === '1'
  const requireNative = process.env['REQUIRE_NATIVE_HOOK'] === '1'
  if (process.platform !== 'win32' && !explicitlyRequested) return null

  const nativeDir = resolve(pkgRoot, 'native')
  const srcFile = resolve(nativeDir, 'hook-agy-fast-win.go')
  if (!existsSync(srcFile)) return null

  const outfile = resolve(distDir, 'hook-agy-fast.exe')
  rmSync(outfile, { force: true })

  const goarch = resolveWindowsGoArch()
  try {
    execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', outfile, './hook-agy-fast-win.go'], {
      cwd: nativeDir,
      stdio: 'pipe',
      env: { ...process.env, GOOS: 'windows', GOARCH: goarch, CGO_ENABLED: '0' },
    })
    return { file: outfile, bytes: statSync(outfile).size, goarch }
  } catch (err) {
    rmSync(outfile, { force: true })
    const code = err && typeof err === 'object' ? /** @type {{ code?: unknown }} */ (err).code : undefined
    if (code === 'ENOENT') {
      const missingMsg =
        `[plugin-agy] warning: go compiler not found for windows/${goarch}; removed stale dist/hook-agy-fast.exe (hooks will fall back to Node.js)`
      if (explicitlyRequested || requireNative) {
        throw new Error(`${missingMsg} (explicitly requested)`)
      }
      console.warn(missingMsg)
      return null
    }
    const msg = `[plugin-agy] Windows Go hook build failed for windows/${goarch} (${formatExecError(err)})`
    console.error(msg)
    throw new Error(msg)
  }
}

async function main() {
  const [hookRes, mcpRes, appRes, nativeRes, winRes] = await Promise.all([
    buildHook(),
    buildMcpServer(),
    buildMcpAppHtml(),
    buildNativeHookClient(),
    buildWindowsNativeHookClient(),
  ])

  const kb = bytes => `${(bytes / 1024).toFixed(1)} KiB`
  const nativeLine = nativeRes
    ? `\n  - dist/hook-agy-fast (${kb(nativeRes.bytes)}, ${nativeRes.compiler})`
    : '\n  - dist/hook-agy-fast (skipped: no POSIX C compiler found; hooks fall back to Node.js)'
  const winLine = winRes
    ? `\n  - dist/hook-agy-fast.exe (${kb(winRes.bytes)}, go windows/${winRes.goarch})`
    : ''
  console.log(
    `[plugin-agy] built:\n` +
      `  - dist/hook-agy.mjs  (${kb(hookRes.bytes)})\n` +
      `  - dist/mcp-agy.mjs   (${kb(mcpRes.bytes)})\n` +
      `  - dist/mcp-app.html  (${kb(appRes.bytes)})${nativeLine}${winLine}`,
  )
}

await main()
