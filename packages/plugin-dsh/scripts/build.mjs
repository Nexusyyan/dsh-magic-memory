#!/usr/bin/env node
/**
 * Build script for `dsh-magic-memory` (`packages/plugin-dsh`):
 * 1. Bundles Host ESM (`dist/index.js`) with `@magic-memory/core` inlined and
 *    ONLY `node:*` and `@deepseek-ai/*` externalized.
 * 2. Emits TypeScript declarations (`dist/index.d.ts`) via `tsc --emitDeclarationOnly`.
 * 3. Bundles Browser/Desktop Client (`dist/client.js`) with `@magic-memory/ui` inlined,
 *    wrapped in DSH's exact `window.__ModuleLoader__.load({ id: 'dsh-magic-memory', factory(require) { ... } })`
 *    contract with ONLY `require('react')` externalized and zero forbidden internal UI or Node imports.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const DIST = resolve(ROOT, 'dist')

const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
const PLUGIN_ID = pkg.name
const req = createRequire(import.meta.url)

function cleanDist() {
  rmSync(DIST, { recursive: true, force: true })
  mkdirSync(DIST, { recursive: true })
}

async function buildHost() {
  await esbuild.build({
    entryPoints: [resolve(ROOT, 'src/index.ts')],
    outfile: resolve(DIST, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    external: ['node:*', '@deepseek-ai/*'],
    logLevel: 'info',
  })

  // Audit bundled Host ESM: ensure zero leaked workspace package imports remain unbundled
  const hostCode = readFileSync(resolve(DIST, 'index.js'), 'utf8')
  const leakedWorkspaceImports = Array.from(
    hostCode.matchAll(/(?:from|import)\s*["'](@magic-memory\/[^"']+)["']/g),
  ).map(m => m[1])
  if (leakedWorkspaceImports.length > 0) {
    throw new Error(
      `Host bundle contains unbundled workspace imports: ${Array.from(new Set(leakedWorkspaceImports)).join(', ')}`,
    )
  }

  // Emit declaration files for Host entry and services (works in monorepo and standalone layouts)
  const tscScript = req.resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tscScript, '-p', resolve(ROOT, 'tsconfig.json'), '--emitDeclarationOnly'], {
    cwd: ROOT,
    stdio: 'inherit',
  })
}

async function buildClient() {
  const result = await esbuild.build({
    entryPoints: [resolve(ROOT, 'src/client/index.tsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    external: ['react'],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    minifySyntax: true,
    logLevel: 'info',
  })

  const output = result.outputFiles?.[0]
  if (!output) {
    throw new Error('esbuild produced no output for client bundle')
  }

  const cjsCode = output.text

  // Audit every require(...) in the compiled browser bundle:
  // ONLY `react` is permitted -- zero internal DSH UI package imports, zero react/jsx-runtime, zero node:* builtins.
  const requireMatches = Array.from(cjsCode.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)).map(m => m[1])
  const disallowed = requireMatches.filter(spec => spec !== 'react')
  if (disallowed.length > 0) {
    throw new Error(
      `Client bundle contains disallowed require() specifiers: ${Array.from(new Set(disallowed)).join(', ')}`,
    )
  }
  if (cjsCode.includes('@deepseek-ai/dsh-client-ui-primitives')) {
    throw new Error('Client bundle must not reference @deepseek-ai/dsh-client-ui-primitives')
  }
  if (cjsCode.includes('react/jsx-runtime')) {
    throw new Error('Client bundle must not reference react/jsx-runtime')
  }
  if (/\bnode:[a-z0-9_-]+/i.test(cjsCode)) {
    throw new Error('Client bundle must not reference node:* builtins')
  }

  const wrapped = [
    `/* ${PLUGIN_ID}@${pkg.version} -- DSH browser client bundle */`,
    `window.__ModuleLoader__.load({`,
    `  id: ${JSON.stringify(PLUGIN_ID)},`,
    `  factory: function(require) {`,
    `    var module = { exports: {} };`,
    `    var exports = module.exports;`,
    cjsCode,
    `    return module.exports;`,
    `  }`,
    `});`,
    '',
  ].join('\n')

  writeFileSync(resolve(DIST, 'client.js'), wrapped, 'utf8')
}

async function main() {
  cleanDist()
  await buildHost()
  await buildClient()
  console.log(`[build] Built ${PLUGIN_ID}@${pkg.version} -> dist/index.js, dist/index.d.ts, dist/client.js`)
}

main().catch(err => {
  console.error('[build] Failed:', err)
  process.exit(1)
})
