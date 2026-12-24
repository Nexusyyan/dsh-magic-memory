# Magic Memory -- Repository Agent Guide

Cross-agent, KV-cache-stable persistent memory monorepo (AGY plugin + DSH plugin + local `magic-memoryd` daemon + CLI + embedded 4-tab React Web/MCP App UI) backed by Node.js built-in `node:sqlite` (WAL + FTS5 schema v6, zero native Node addons).

## Stack & Layout

- **Stack**: TypeScript + Node.js (`>=24.9.0`, built-in `node:sqlite`) + `pnpm` 5-package workspace + React 18 + Vitest + esbuild + zero-dependency POSIX C / Windows Go native hook clients
- **Key paths**:
  - `packages/core/` -- `@magic-memory/core`: SQLite schema v6 engine, hybrid CJK + code FTS5/vector search, Gemini Decision 2 gate, Calm-Memory turn queue, WAL snapshots, 3-task Dreamer (`housekeep`, `curate`, `audit`), structured errors (`errors.ts`), daily rolling JSONL logs & audit trail (`logging.ts`)
  - `packages/ui/` -- `@magic-memory/ui`: shared 4-tab React 18 dashboard (`Memories`, `Episodes`, `Ops`, `Settings`), 3-host Light/Dark CSS tokens (`src/styles.ts`), UTF-8 JSON locales (`src/locales/{en,zh-CN}.json`)
  - `packages/daemon/` -- `@magic-memory/daemon`: unified `magic-memory` CLI (`dist/cli.mjs`), `magic-memoryd` HTTP + Streamable HTTP MCP + SSE + `HookSocketServer`, single-file Web UI (`dist/web-ui.html`), `doctor`/`status`/`logs`/`debug-bundle`
  - `packages/plugin-dsh/` -- `dsh-magic-memory`: npm-publishable DeepSeek Harness plugin (`dist/index.js`, `dist/client.js`, zero `workspace:*` runtime deps)
  - `packages/plugin-agy/` -- `@magic-memory/plugin-agy`: native Antigravity plugin (`plugin.json`, `hooks.json`, `mcp_config.json`, `dist/hook-agy.mjs`, `dist/mcp-agy.mjs`, `dist/mcp-app.html`, native `native/hook-agy-fast.c` & `native/hook-agy-fast-win.go`)
  - `DESIGN.md` -- Canonical embedded Web/MCP App UI design system and token specification
  - `scripts/check-ascii.mjs` -- Pure 7-bit ASCII source file gate
  - `.github/workflows/ci.yml` -- Automated CI (ASCII, frozen lockfile, build, typecheck, tests, Go hook tests, isolated CLI smoke)
  - `.github/dependabot.yml` -- Monthly grouped dependency updates (`npm`, `gomod`, `github-actions`)

## Agent Interfaces

- **CLI**: `node packages/daemon/dist/cli.mjs <command> --json` (or `magic-memory <command> --json`) -> single stdout JSON envelope `{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message","hint"}}`; exit codes: `0` success, `1` domain/runtime error, `2` usage/invalid argument error.
  - Core memory commands: `memory list`, `memory get <id>`, `memory write --content ... [--dry-run]`, `memory archive <id> [--dry-run]`, `search <query>`.
  - Runtime & maintenance commands: `status`, `doctor [--repair]`, `logs --lines N`, `debug-bundle --out <zip>`, `daemon start|status|stop|install-launchd|uninstall-launchd`, `queue status|drain|requeue`, `snapshot create|list|restore`, `project list|merge`, `dream status|run`.
- **MCP**: `magic-memory mcp` (stdio; `mcp-stdio` kept as alias) and `POST /mcp` (Streamable HTTP on `127.0.0.1:19456` with Bearer auth). Print client config: `magic-memory mcp --print-config`.
  - Tools: `ctx_memory`, `ctx_search`, `ctx_bootstrap`, `ctx_status`, `ctx_extract`, `ctx_dream`, `tail_logs` (plus AGY MCP App `open_magic_memory`, `magic_memory_rpc`).
  - All tools carry explicit MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), server `instructions` direct agents to call `ctx_status(runDoctor: true)` + `tail_logs` on failure, mutating tools accept `dry_run: true`, and destructive operations (bulk archive >=5 items, wildcard cross-project `ctx_dream`) require explicit `confirm: true`.
- **Diagnostics**: `magic-memory doctor --json`, `magic-memory status --json`, `magic-memory logs --lines 100 --json`, `magic-memory debug-bundle --out <path.zip> --json`.
- **Logs**: `<profile>/logs/app.jsonl.YYYY-MM-DD` (daily rolling JSONL, 14-day retention, secret-redacted, `MAGIC_MEMORY_LOG` env level filter; human WARN+ to `stderr`, NEVER to `stdout`). Every mutation emits an `audit` target event with `source=cli|mcp|gui`.
- **Isolation**: ALWAYS pass `--profile <TEMP_DIR>` (or set `MAGIC_MEMORY_PROFILE=<TEMP_DIR>`) when testing or verifying; never touch the live `~/.magic-memory/` daemon, database, LaunchAgent, or live `~/.gemini/config/plugins/magic-memory/`.

## Verification Commands

```bash
# 1. Pure 7-bit ASCII source check & DESIGN.md token lint
node scripts/check-ascii.mjs --root "."
npx -p @google/design.md designmd lint DESIGN.md

# 2. Full monorepo build, typecheck, tests (incl. real-process CLI & MCP contract tests), and npm pack audit
pnpm run build
pnpm run typecheck
pnpm test
pnpm run pack:check

# 3. Native Windows Go hook client unit tests & cross-compile check
(cd packages/plugin-agy/native && go test -v ./... && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o /tmp/mm-hook-check.exe . && rm -f /tmp/mm-hook-check.exe)

# 4. Isolated agent-interface smoke run in a temporary profile
TMP_PROFILE="$(mktemp -d)"
node packages/daemon/dist/cli.mjs --profile "$TMP_PROFILE" doctor --json
node packages/daemon/dist/cli.mjs --profile "$TMP_PROFILE" status --json
node packages/daemon/dist/cli.mjs --profile "$TMP_PROFILE" mcp --print-config --json
rm -rf "$TMP_PROFILE"
```

## Project-Specific Constraints

- Keep all `*.ts`, `*.tsx`, `*.js`, `*.jsx`, `*.mjs`, `*.cjs`, `*.c`, `*.h`, `*.go`, `*.sh`, `*.ps1`, `*.yml`, and `*.yaml` source files 100% pure 7-bit ASCII English; keep Simplified Chinese UI copy strictly inside UTF-8 JSON locale files (`packages/ui/src/locales/zh-CN.json`, `packages/plugin-dsh/locale/zh.json`).
- Keep root `DESIGN.md` synced whenever `@magic-memory/ui` CSS tokens, palettes, spacing, or component surfaces change.
- Build (`pnpm run build`) before running `pnpm run typecheck` when adding exports to `@magic-memory/core` or `@magic-memory/ui`, because downstream workspace packages typecheck against emitted `dist/*.d.ts` declarations.
- Maintain zero native Node addons (SQLite uses Node.js built-in `node:sqlite`) and zero `workspace:*` runtime dependencies in `dsh-magic-memory`'s published bundle (`packages/plugin-dsh/dist/client.js` may only call `require('react')`).
- Never wrap consumer CLI text-print commands (e.g. `agy --print`) or scrape browser cookies/sessions; auxiliary inference uses only Host LLM routing, official OpenAI-compatible HTTP endpoints, or unmodified local `agy acp` stdio JSON-RPC 2.0.
- Never silently swallow corrupt `config.json`, `daemon.json`, or `plugin_settings` errors: always back up corrupt state to `.corrupt.<ts>` and log a warning to `stderr` + JSONL logs.
