# Magic Memory

English | [简体中文](README.zh-CN.md) | [Design System](DESIGN.md) | [Agent Guide](AGENTS.md)

[![CI](https://img.shields.io/github/actions/workflow/status/Nexusyyan/dsh-magic-memory/ci.yml?branch=main&style=flat-square&label=CI&color=222222)](https://github.com/Nexusyyan/dsh-magic-memory/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Nexusyyan/dsh-magic-memory?style=flat-square&label=Release&color=222222)](https://github.com/Nexusyyan/dsh-magic-memory/releases)
[![Node >=24.9](https://img.shields.io/badge/Node-%3E%3D24.9.0-222222?style=flat-square)](https://nodejs.org/)
[![Zero Native Addons](https://img.shields.io/badge/Native%20Addons-0-222222?style=flat-square)](#architecture-5-package-pnpm-monorepo)
[![License: MIT](https://img.shields.io/badge/License-MIT-222222?style=flat-square)](LICENSE)

Cross-agent, KV-cache-stable persistent memory monorepo shared seamlessly between **Antigravity (AGY App & CLI)**, **DeepSeek Harness (DSH)**, **Claude Code**, **Codex**, and any MCP client.

Built on Node.js built-in **`node:sqlite`** (WAL + FTS5 + zero native addons) with a single shared local database at **`~/.magic-memory/memory.db`** (`--profile <dir>`, `MAGIC_MEMORY_PROFILE`, `MAGIC_MEMORY_DB`, or `~/.magic-memory/config.json#dbPath`).

---

## Architecture (5-Package pnpm Monorepo)

| Package | Directory | Role |
| :--- | :--- | :--- |
| **`@magic-memory/core`** | [`packages/core`](packages/core) | Zero-host-dependency engine: `node:sqlite` WAL **schema v6** (canonical DDL with lossless upgrade from v1-v5, monotonic `db_runtime_meta` `data_revision`/`db_epoch` triggers, `memory_tombstones` anti-resurrection store, `memory_revisions` revision ledger with history/revert/unmerge/conflict resolution), CJK + code BM25/lexical hybrid search, OpenAI-compatible & **Gemini Native Embedding** (`embedContent` / `batchEmbedContents`) with `vector_index_jobs` outbox, fail-open **Gemini Decision 2** (`gemini-decision-2`) semantic gate (`off` / `shadow` / `active`), Calm-Memory `turn_queue`, online `VACUUM INTO` WAL snapshots, official HTTP OpenAI-compatible + local **`agy acp`** (Agent Client Protocol) LLM adapters, **3-task Dreamer** (`housekeep`, `curate`, `audit`), structured error codes, daily rolling JSONL logs & audit trail, and host-agnostic RPC dispatcher. |
| **`@magic-memory/ui`** | [`packages/ui`](packages/ui) | Shared React 18 **4-tab** dashboard (**Memories**, **Episodes**, **Ops**, **Settings**): memories CRUD & hybrid search, extracted session episodes, unified **Ops** console (3-task Dreamer, Async Turn Queue status/requeue/drain, 24h Decision 2 telemetry, WAL snapshots, Doctor & Markdown/JSON export), and **Settings** (Background LLM with `Host / HTTP`, `AGY ACP`, and `HTTP Only` modes + Deep Audit effort, Automation & Auto-Search, OpenAI-compatible & Gemini Native Embeddings, and Gemini Decision 2 gating) with 3-host Light/Dark CSS tokens (DSH `--dsw-alias-*`, AGY MCP App `--color-*`, Standalone Web UI) and UTF-8 JSON locales (`en`, `zh-CN`). |
| **`@magic-memory/daemon`** | [`packages/daemon`](packages/daemon) | Unified `magic-memory` CLI + `magic-memoryd` (`127.0.0.1:19456`): Streamable HTTP & Stdio MCP server (`mcp` / `mcp-stdio` + `--print-config`), persistent `HookSocketServer` (Unix socket / Windows Named Pipe fast path for AGY hooks), Bearer-authenticated single-file Web UI, Calm-Memory queue/vector/Dreamer worker, `status`/`doctor`/`logs`/`debug-bundle`, `migrate-dsh-db`, and opt-in macOS LaunchAgent generator. |
| **`dsh-magic-memory`** | [`packages/plugin-dsh`](packages/plugin-dsh) | Backward-compatible npm-publishable DSH plugin (`>=0.2.0-rc.1`, aligned with `0.2.2-rc.5` and compatible with `0.2.3-alpha.*`; retains package name `dsh-magic-memory` for DSH compatibility). Bundles `@magic-memory/core` and `@magic-memory/ui` into standalone `dist/index.js` and `dist/client.js` (zero `workspace:*` runtime deps; `require('react')`-only client bundle). |
| **`@magic-memory/plugin-agy`** | [`packages/plugin-agy`](packages/plugin-agy) | Native Antigravity plugin (`plugin.json`, root `hooks.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/memory-ops/SKILL.md`): fail-open `SessionStart`/`PreInvocation`/`Stop` hooks (`hook-agy-fast` native C/Go client + Node fallback, O(1) incremental transcript scanning, compaction `CHECKPOINT` re-anchor), MCP server (`ctx_memory`, `ctx_search`, `ctx_status`, `ctx_extract`, `ctx_dream`, `tail_logs`), and single-file native **MCP App** (`aux_pane` + `global`). |

---

## Core Guarantees

- **Shared Local Truth (Schema v6)**: Project identity uses `git:<root_sha>` (worktree-safe) or `dir:<path_hash>` stored in `~/.magic-memory/memory.db` (**schema v6**, lossless migration from v1-v5) with `source_harness` provenance (`dsh` / `agy` / `pi` / `mcp` / `cli`), trigger-maintained `data_revision` / `db_epoch`, `memory_tombstones` anti-resurrection, atomic `memory_revisions` history/rollback & conflict linkage, and SQLite PID-checked leases so concurrent processes never conflict.
- **KV-Cache Stability**: Static system prompt guidance + deterministic Step 1 Baseline + steady-state Defer (zero prefix mutation) + Post-Compaction Re-Anchor + tail-only Auto-Search recall hints (default `ctx_search` sources: `["memory", "episode"]`; pass `["session"]` on demand for raw highlights).
- **Hybrid Semantic Retrieval & Gemini Decision 2 Gate**: Works offline out-of-the-box with CJK + code lexical/BM25 ranking, scales up with optional **OpenAI-compatible** or **Gemini Native** (`gemini-embedding-2`) embeddings via the `vector_index_jobs` outbox, and optionally adds the fail-open **Gemini Decision 2** (`gemini-decision-2`) semantic gate (`off` / `shadow` / `active`) for Auto-Search reranking, `ctx_memory` write/conflict checks, and Extractor/Dreamer pre-gating.
- **3-Task Dreamer & Calm-Memory Reliability**:
  - **Calm-Memory `turn_queue`**: Content-hash deduplicated (`ON CONFLICT(content_hash)`), debounced (300s idle / 900s max wait), partitioned claiming, poison-pill isolation after 3 retries, and online `VACUUM INTO` WAL snapshots with `PRAGMA integrity_check` and `pre_restore` safety backups.
  - **3-Task Dreamer**: `housekeep` (pure SQL episode aging, highlight/queue pruning, stale-lease cleanup), `curate` (chunked per-category LLM consolidation with claim-safety guardrails), and `audit` (deep per-memory review across categories and episodes with dedicated model/effort routing and `verification_state` updates).
- **Structured & Compliant Background Inference**: Magic Memory **never** wraps consumer CLI text-print commands (such as `agy --print`) or scrapes browser login sessions/cookies. Background auxiliary LLM inference exclusively uses:
  1. Host-provided LLM routing (DSH `ctx.llm.stream()`),
  2. Official **OpenAI-compatible HTTP endpoints** (e.g., Gemini API via `GEMINI_API_KEY`, DeepSeek, OpenAI, or local Ollama with automatic `GET /models` discovery), and
  3. The structured local **`agy acp` (Agent Client Protocol)** stdio JSON-RPC 2.0 adapter, invoking the unmodified local `agy acp` server with recursion guards, isolated `--app-data-dir`, hooks disabled, and fail-closed tool permission denial.

---

## AI Integration

Magic Memory is designed to be **agent-operable and agent-debuggable** over both structured CLI `--json` envelopes and MCP (Stdio & Streamable HTTP).

### CLI `--json` Contract & Diagnostics

Every command accepts `--json` (emitting a single stdout envelope `{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message","hint"}}` with exit codes `0` ok, `1` domain error, `2` usage error) and `--profile <dir>` (or `MAGIC_MEMORY_PROFILE`) for complete isolation of DB, config, token, `daemon.json`, logs, and hook socket:

```bash
# Health check, runtime status, recent JSONL logs, and redacted offline debug bundle
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" doctor --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" status --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" logs --lines 50 --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" debug-bundle --out /tmp/mm-debug.zip --json

# Operate memories directly via CLI
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" memory write --cwd . --category PROJECT_RULES --content "Use strict TS" --dry-run --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" search "strict TS" --cwd . --json

# Generate ready-to-paste MCP client configuration
node packages/daemon/dist/cli.mjs mcp --print-config
```

Structured daily JSONL logs are written to `<profile>/logs/app.jsonl.YYYY-MM-DD` (controlled via `MAGIC_MEMORY_LOG=trace|debug|info|warn|error|off`, retaining 14 days, with automatic secret redaction and `audit` events on every mutation; human WARN+ logs go only to `stderr`, never `stdout`).

### MCP Server Tools & Client Configuration

`magic-memory mcp` (Stdio) and `http://127.0.0.1:19456/mcp` (Streamable HTTP) expose annotated tools (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and server `instructions`:

- **Reads**: `ctx_search`, `ctx_bootstrap`, `ctx_status` (with `runDoctor: true`), `tail_logs`, `ctx_memory(action="get"|"list"|"history")`
- **Mutations & Safety**: `ctx_memory(action="write"|"update"|"archive"|"restore"|"merge"|"revert")`, `ctx_extract`, `ctx_dream` -- all accept `dry_run: true` for preview; destructive bulk archive (>=5 items) and wildcard cross-project `ctx_dream` require explicit `confirm: true`.

**AGY (`~/.gemini/config/mcp_config.json`) / Claude Code (`.mcp.json`)**:

```json
{
  "mcpServers": {
    "magic-memory": {
      "command": "node",
      "args": ["/path/to/magic-memory/packages/daemon/dist/cli.mjs", "mcp"]
    }
  }
}
```

**Claude Code CLI**:

```bash
claude mcp add magic-memory -- node /path/to/magic-memory/packages/daemon/dist/cli.mjs mcp
```

**Codex (`~/.codex/config.toml`)**:

```toml
[mcp_servers.magic-memory]
command = "node"
args = ["/path/to/magic-memory/packages/daemon/dist/cli.mjs", "mcp"]
```

---

## Quick Start

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm test
pnpm run pack:check
```

### Migrating an Existing DSH Database & Installing Locally

```bash
# 1. Preview or apply lossless migration to shared schema v6 (~/.dsh/magic-memory/memory.db -> ~/.magic-memory/memory.db)
pnpm run migrate:dsh-db -- --dry-run
pnpm run migrate:dsh-db

# 2. Install native AGY plugin (hooks + MCP Server + MCP App)
pnpm run install:agy -- --dry-run
pnpm run install:agy

# 3. Link local dsh-magic-memory build into DSH Desktop profile
pnpm run install:dsh-local -- --dry-run
pnpm run install:dsh-local
```

### Running the Daemon & Opt-In macOS LaunchAgent

```bash
# Run on demand (Streamable HTTP MCP + Web UI at http://127.0.0.1:19456)
pnpm run daemon:start

# Preview macOS LaunchAgent plist & exact launchctl command (dry-run by default; never loads automatically)
pnpm run daemon:install-launchd

# Opt-in apply (only when you explicitly want launchd persistence)
pnpm run daemon:install-launchd -- --apply
```

For DSH-specific plugin documentation, see [`packages/plugin-dsh/README.md`](packages/plugin-dsh/README.md) and [`packages/plugin-dsh/docs/DETAIL.md`](packages/plugin-dsh/docs/DETAIL.md).

---

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Nexusyyan.
