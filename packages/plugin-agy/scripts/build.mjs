#!/usr/bin/env node
/**
 * Build pipeline for `@magic-memory/plugin-agy`:
 * 1. `dist/hook-agy.mjs`  — ultra-fast standalone ESM bundle (only `node:*` externalized)
 * 2. `dist/mcp-agy.mjs`   — standalone Stdio MCP Server + background runner bundle
 * 3. `dist/mcp-app.html`  — single self-contained HTML5 MCP App bundle (< 5 MiB, zero external links)
 */

import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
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

async function main() {
  const [hookRes, mcpRes, appRes] = await Promise.all([
    buildHook(),
    buildMcpServer(),
    buildMcpAppHtml(),
  ])

  const kb = bytes => `${(bytes / 1024).toFixed(1)} KiB`
  console.log(
    `[plugin-agy] built:\n` +
      `  - dist/hook-agy.mjs  (${kb(hookRes.bytes)})\n` +
      `  - dist/mcp-agy.mjs   (${kb(mcpRes.bytes)})\n` +
      `  - dist/mcp-app.html  (${kb(appRes.bytes)})`,
  )
}

await main()
