#!/usr/bin/env node
/**
 * Build script for `@magic-memory/daemon`:
 * 1. Bundles `src/server/web-app.tsx` (React 18 + `@magic-memory/ui`) into single-file
 *    self-contained `dist/web-ui.html`.
 * 2. Bundles `src/index.ts` -> `dist/index.js` (ESM) and emits `dist/index.d.ts` via `tsc`.
 * 3. Bundles `src/cli/index.ts` -> executable `dist/cli.mjs` (`0755`).
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const DIST = resolve(PKG_ROOT, 'dist')

const pkg = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8'))

function resolveTscScript() {
  const candidates = [
    resolve(PKG_ROOT, 'node_modules/typescript/bin/tsc'),
    resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc'),
  ]
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  throw new Error('Could not locate typescript/bin/tsc')
}

function cleanDist() {
  rmSync(DIST, { recursive: true, force: true })
  mkdirSync(DIST, { recursive: true })
}

async function buildWebUiHtml() {
  const result = await esbuild.build({
    entryPoints: [resolve(PKG_ROOT, 'src/server/web-app.tsx')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    minify: true,
    logLevel: 'info',
  })

  const output = result.outputFiles?.[0]
  if (!output) {
    throw new Error('esbuild produced no output for web-ui.html bundle')
  }

  const safeScript = output.text.replace(/<\/script>/gi, '<\\/script>')

  const logoSvgPath = resolve(REPO_ROOT, 'packages/plugin-dsh/icon.svg')
  const faviconSvg = encodeURIComponent(
    readFileSync(logoSvgPath, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/>\s+</g, '><')
      .trim(),
  )

  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <meta name="referrer" content="no-referrer" />',
    '  <title>Magic Memory Daemon Console</title>',
    `  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${faviconSvg}" />`,
    '  <script>',
    '    (function(){try{var t=localStorage.getItem("magic-memory:theme");if(t!=="light"&&t!=="dark"){t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.setAttribute("data-theme",t);document.documentElement.style.colorScheme=t;}catch(e){}})();',
    '  </script>',
    '</head>',
    '<body>',
    '  <div id="root"></div>',
    `  <script>${safeScript}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')

  writeFileSync(resolve(DIST, 'web-ui.html'), html, 'utf8')
}

async function buildLibraryAndTypes() {
  await esbuild.build({
    entryPoints: [resolve(PKG_ROOT, 'src/index.ts')],
    outfile: resolve(DIST, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    external: [
      'node:*',
      '@magic-memory/core',
      '@magic-memory/core/*',
      '@magic-memory/ui',
      '@modelcontextprotocol/sdk',
      '@modelcontextprotocol/sdk/*',
      'zod',
    ],
    logLevel: 'info',
  })

  const tscScript = resolveTscScript()
  execFileSync(process.execPath, [tscScript, '-p', resolve(PKG_ROOT, 'tsconfig.json'), '--emitDeclarationOnly'], {
    cwd: PKG_ROOT,
    stdio: 'inherit',
  })
}

async function buildCli() {
  const cliOut = resolve(DIST, 'cli.mjs')
  await esbuild.build({
    entryPoints: [resolve(PKG_ROOT, 'src/cli/index.ts')],
    outfile: cliOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    // Keep CLI 100% self-contained (zero node_modules lookups) so it runs from ~/.magic-memory/runtime/ under macOS launchd TCC.
    external: ['node:*'],
    banner: {
      js: [
        'import { createRequire as __mmCreateRequire } from "node:module";',
        'const require = __mmCreateRequire(import.meta.url);',
      ].join('\n'),
    },
    logLevel: 'info',
  })

  const content = readFileSync(cliOut, 'utf8')
  if (!content.startsWith('#!')) {
    writeFileSync(cliOut, `#!/usr/bin/env node\n${content}`, 'utf8')
  }
  if (process.platform !== 'win32') {
    chmodSync(cliOut, 0o755)
  }
}

async function main() {
  cleanDist()
  await buildWebUiHtml()
  await buildLibraryAndTypes()
  await buildCli()
  console.log(`[build] Built ${pkg.name}@${pkg.version} -> dist/index.js, dist/index.d.ts, dist/cli.mjs, dist/web-ui.html`)
}

main().catch(err => {
  console.error('[build] Failed:', err)
  process.exit(1)
})
