# Magic Memory

[![Node >=24.9](https://img.shields.io/badge/node-%3E%3D24.9.0-brightgreen)](https://nodejs.org/)
[![DSH 0.2.2-rc.5](https://img.shields.io/badge/DSH-0.2.2--rc.5%20%7C%200.2.3--alpha-4d6bfe)](https://github.com/deepseek-ai/deepseek-harness)
[![AGY App & CLI](https://img.shields.io/badge/AGY-Native%20Plugin%20%2B%20MCP%20App-0f9d58)](https://antigravity.google/)
[![Zero Native Deps](https://img.shields.io/badge/native%20addons-0-success)](#architecture)

Cross-agent, KV-cache-stable persistent memory monorepo shared seamlessly between **Antigravity (AGY App & CLI)**, **DeepSeek Harness (DSH)**, and any MCP client.

Built on Node.js built-in **`node:sqlite`** (WAL + FTS5 + zero native addons) with a single shared local database at **`~/.magic-memory/memory.db`** (`MAGIC_MEMORY_DB` or `~/.magic-memory/config.json#dbPath`).

---

## Architecture (5-Package pnpm Monorepo)

| Package | Directory | Role |
| :--- | :--- | :--- |
| **`@magic-memory/core`** | [`packages/core`](packages/core) | Zero-host-dependency engine: `node:sqlite` WAL schema v3 (lossless `v2 → v3`), CJK+code FTS5 hybrid search, episode status weighting, `vector_index_jobs` outbox, Calm-Memory `turn_queue` + `batch_receipts`, online `VACUUM INTO` WAL snapshots, tool-free HTTP OpenAI-compatible LLM adapter with `GET /models` discovery, 6-task Dreamer + episode aging, and host-agnostic RPC dispatcher. |
| **`@magic-memory/ui`** | [`packages/ui`](packages/ui) | Shared React 18 5-tab dashboard (Memories, Episodes & Notes, Dreamer, Telemetry + Turn Queue & Snapshots, Settings + HTTP OpenAI-Compatible LLM with Gemini API / DeepSeek / OpenAI / Ollama presets and live `/models` discovery) with 3-host Light/Dark CSS tokens (DSH `--dsw-alias-*`, AGY MCP App `--color-*`, Standalone Web UI) and `createFetchTransport` / max-3 concurrency `createMcpAppTransport`. |
| **`@magic-memory/daemon`** | [`packages/daemon`](packages/daemon) | Unified `magic-memory` CLI + `magic-memoryd` (`127.0.0.1:19456`): Streamable HTTP & Stdio MCP server, Bearer-authenticated single-file Web UI, Calm-Memory queue/vector/Dreamer worker (`HttpOpenAiLlmAdapter`), `migrate-dsh-db`, and opt-in macOS LaunchAgent generator. |
| **`dsh-magic-memory`** | [`packages/plugin-dsh`](packages/plugin-dsh) | Backward-compatible npm-publishable DSH plugin (`>=0.2.0-rc.1`, aligned with `0.2.2-rc.5` and compatible with `0.2.3-alpha.*`; retains package name `dsh-magic-memory` for DSH compatibility). Bundles `@magic-memory/core` and `@magic-memory/ui` into standalone `dist/index.js` and `dist/client.js` (zero `workspace:*` runtime deps; `require('react')`-only client bundle). |
| **`@magic-memory/plugin-agy`** | [`packages/plugin-agy`](packages/plugin-agy) | Native Antigravity plugin (`plugin.json`, root `hooks.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/memory-ops/SKILL.md`): `<15ms` fail-open `SessionStart`/`PreInvocation`/`Stop` hooks (`transcript_full.jsonl` line-indexed, compaction `CHECKPOINT` re-anchor), MCP server, and single-file native **MCP App** (`aux_pane` + `global`). |

---

## Core Guarantees

- **Shared Local Truth**: Project identity uses `git:<root_sha>` (worktree-safe) or `dir:<path_hash>` stored in `~/.magic-memory/memory.db` (`schema v3`) with `source_harness` provenance (`dsh` / `agy` / `mcp` / `cli`) and SQLite PID-checked leases so concurrent processes never conflict.
- **KV-Cache Stability**: Static system prompt guidance + deterministic Step 1 Baseline + steady-state Defer (zero prefix mutation) + Post-Compaction Re-Anchor + tail-only offline Auto-Search recall hints.
- **Calm-Memory Reliability**: Debounced `turn_queue` (300s idle / 900s max wait), partitioned claiming, poison-pill isolation after 3 retries, `batch_receipts` crash-replay idempotency, and online `VACUUM INTO` WAL snapshots with `PRAGMA integrity_check` and `pre_restore` safety backups.
- **Compliant Background Inference**: DSH reuses host `ctx.llm.stream()` (or optional HTTP override); AGY & Daemon exclusively use official OpenAI-compatible HTTP endpoints (e.g. Gemini API via `GEMINI_API_KEY`, DeepSeek, OpenAI, or local Ollama) with automatic `GET /models` discovery — never wrapping or piggybacking consumer CLI/OAuth logins.

---

## Quick Start

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
pnpm run pack:check
```

### Migrating an Existing DSH Database & Installing Locally

```bash
# 1. Preview or apply lossless v2 -> v3 migration (~/.dsh/magic-memory/memory.db -> ~/.magic-memory/memory.db)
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
