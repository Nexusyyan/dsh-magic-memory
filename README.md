# Magic Memory

[![Node >=24.9](https://img.shields.io/badge/node-%3E%3D24.9.0-brightgreen)](https://nodejs.org/)
[![DSH 0.2.2-rc.5](https://img.shields.io/badge/DSH-0.2.2--rc.5%20%7C%200.2.3--alpha-4d6bfe)](https://github.com/deepseek-ai/deepseek-harness)
[![AGY App & CLI](https://img.shields.io/badge/AGY-Native%20Plugin%20%2B%20MCP%20App-0f9d58)](https://antigravity.google/)
[![Zero Native Deps](https://img.shields.io/badge/native%20addons-0-success)](#architecture-5-package-pnpm-monorepo)

Cross-agent, KV-cache-stable persistent memory monorepo shared seamlessly between **Antigravity (AGY App & CLI)**, **DeepSeek Harness (DSH)**, and any MCP client.

Built on Node.js built-in **`node:sqlite`** (WAL + FTS5 + zero native addons) with a single shared local database at **`~/.magic-memory/memory.db`** (`MAGIC_MEMORY_DB` or `~/.magic-memory/config.json#dbPath`).

---

## Architecture (5-Package pnpm Monorepo)

| Package | Directory | Role |
| :--- | :--- | :--- |
| **`@magic-memory/core`** | [`packages/core`](packages/core) | Zero-host-dependency engine: `node:sqlite` WAL **schema v6** (canonical DDL with lossless upgrade from v1-v5, monotonic `db_runtime_meta` `data_revision`/`db_epoch` triggers, `memory_tombstones` anti-resurrection store, `memory_revisions` revision ledger with history/revert/unmerge/conflict resolution), CJK + code BM25/lexical hybrid search, OpenAI-compatible & **Gemini Native Embedding** (`embedContent` / `batchEmbedContents`) with `vector_index_jobs` outbox, fail-open **Gemini Decision 2** (`gemini-decision-2`) semantic gate (`off` / `shadow` / `active`), Calm-Memory `turn_queue`, online `VACUUM INTO` WAL snapshots, official HTTP OpenAI-compatible + local **`agy acp`** (Agent Client Protocol) LLM adapters, **3-task Dreamer** (`housekeep`, `curate`, `audit`), and host-agnostic RPC dispatcher. |
| **`@magic-memory/ui`** | [`packages/ui`](packages/ui) | Shared React 18 **4-tab** dashboard (**Memories**, **Episodes**, **Ops**, **Settings**): memories CRUD & hybrid search, extracted session episodes, unified **Ops** console (3-task Dreamer, Async Turn Queue status/requeue/drain, 24h Decision 2 telemetry, WAL snapshots, Doctor & Markdown/JSON export), and **Settings** (Background LLM with `Host / HTTP`, `AGY ACP`, and `HTTP Only` modes + Deep Audit effort, Automation & Auto-Search, OpenAI-compatible & Gemini Native Embeddings, and Gemini Decision 2 gating) with 3-host Light/Dark CSS tokens (DSH `--dsw-alias-*`, AGY MCP App `--color-*`, Standalone Web UI). |
| **`@magic-memory/daemon`** | [`packages/daemon`](packages/daemon) | Unified `magic-memory` CLI + `magic-memoryd` (`127.0.0.1:19456`): Streamable HTTP & Stdio MCP server, persistent `HookSocketServer` (Unix socket / Windows Named Pipe fast path for AGY hooks), Bearer-authenticated single-file Web UI, Calm-Memory queue/vector/Dreamer worker, `migrate-dsh-db`, and opt-in macOS LaunchAgent generator. |
| **`dsh-magic-memory`** | [`packages/plugin-dsh`](packages/plugin-dsh) | Backward-compatible npm-publishable DSH plugin (`>=0.2.0-rc.1`, aligned with `0.2.2-rc.5` and compatible with `0.2.3-alpha.*`; retains package name `dsh-magic-memory` for DSH compatibility). Bundles `@magic-memory/core` and `@magic-memory/ui` into standalone `dist/index.js` and `dist/client.js` (zero `workspace:*` runtime deps; `require('react')`-only client bundle). |
| **`@magic-memory/plugin-agy`** | [`packages/plugin-agy`](packages/plugin-agy) | Native Antigravity plugin (`plugin.json`, root `hooks.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/memory-ops/SKILL.md`): fail-open `SessionStart`/`PreInvocation`/`Stop` hooks (`hook-agy-fast` native client + Node fallback, O(1) incremental transcript scanning, compaction `CHECKPOINT` re-anchor), MCP server (`ctx_memory`, `ctx_search`, `ctx_status`, `ctx_extract`, `ctx_dream`), and single-file native **MCP App** (`aux_pane` + `global`). |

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
