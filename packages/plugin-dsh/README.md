# dsh-magic-memory

[![Node >=24.9](https://img.shields.io/badge/node-%3E%3D24.9.0-brightgreen)](https://nodejs.org/)
[![DSH >=0.2.0-rc.1](https://img.shields.io/badge/DSH-%3E%3D0.2.0--rc.1-4d6bfe)](https://github.com/deepseek-ai/deepseek-harness)
[![Zero Native Deps](https://img.shields.io/badge/native%20addons-0-success)](#multi-end-compatibility)

A closed-loop cross-session memory plugin for **DeepSeek Harness (DSH)** inspired by `cortexkit/magic-context`. Built on Node.js built-in `node:sqlite` + FTS5 (**schema v6** with trigger-maintained `data_revision`/`db_epoch`, `memory_tombstones`, and atomic `memory_revisions` history & rollback, zero native compilation), strict prompt KV-cache preservation, out-of-band session extraction, **3-task Dreamer** self-maintenance (`housekeep`, `curate`, `audit`), optional **Gemini Native Embedding** and **Gemini Decision 2** semantic gating, and a native **4-tab** Web/Desktop UI.

---

## Features

- **Lightweight Memory Enhancement Mode**: Never rewrites, truncates, or conflicts with DSH's native compaction (`compaction-basic` / `tool-result-pruner`) or session event schema.
- **Structured Schema v6 Memory Model**:
  - 5 project categories: `PROJECT_RULES`, `ARCHITECTURE`, `CONSTRAINTS`, `CONFIG_VALUES`, `NAMING`
  - Global cross-project `USER_PROFILE` (`__global__`)
  - Atomic revision ledger (`memory_revisions`) tracking create/update/merge/archive/restore/revert/unmerge/conflict-resolution with actor attribution and one-click rollback
  - Searchable **Session Episodes** (`session_episodes`) and raw **Session Highlights** (`session_highlights`)
  - Shared local SQLite WAL truth (`~/.magic-memory/memory.db` or `$DSH_HOME/magic-memory/memory.db`) with `source_harness` provenance across DSH, AGY, Pi, and MCP clients
- **KV-Cache-Stable Context Loop**:
  - Step 1 deterministic Baseline Snapshot (`form: 'snapshot'`)
  - Steady-state **Defer** (zero prefix modifications between turns)
  - **Post-Compaction Re-Anchor** immediately after DSH emits `compaction/summary`
  - Manual `/ctx-sync` baseline re-anchor on demand
  - Tail-only **Auto-Search** recall hints (`form: 'recall'`)
- **CJK-Aware Offline-First Hybrid Search & Gemini Decision 2 Gate**:
  - Default offline mode: CJK bigram/unigram + Latin/camelCase/snake_case BM25 + lexical overlap + importance/recency boost
  - Optional remote embeddings: **OpenAI-compatible** (`/v1/embeddings`) or **Gemini Native** (`embedContent` / `batchEmbedContents`, e.g. `gemini-embedding-2`) backed by `Float32Array` BLOB storage and the `vector_index_jobs` outbox
  - Optional **Gemini Decision 2** (`gemini-decision-2`, `off` / `shadow` / `active`): fail-open semantic gate for Auto-Search reranking, `ctx_memory` write/conflict checks, and background Extractor/Dreamer pre-gating
- **Out-of-Band Background Loop & Structured Auxiliary LLM Routing**:
  - **Auxiliary LLM Modes**: Reuses host `ctx.llm.stream()` (`host-or-http`), official OpenAI-compatible HTTP endpoints (`http-only`), or the structured local **`agy acp`** (Agent Client Protocol) stdio adapter (`agy-acp`) -- never wrapping consumer CLI print commands or scraping browser sessions
  - **Session Extractor**: Incremental `turn/end` extraction + pre-compaction fact rescue (fail-closed XML parser)
  - **3-Task Dreamer Scheduler**:
    - `housekeep` (pure SQL, 0 LLM calls): ages episodes (`active` -> `cooling` -> `historic`), prunes old highlights & turn-queue rows, and cleans stale leases
    - `curate` (routine LLM task): runs `housekeep` + chunked per-category deduplication/consolidation across all 5 project categories and `USER_PROFILE` under claim-safety guardrails
    - `audit` (deep per-memory review): reviews active memories item-by-item using an optional dedicated audit model / reasoning effort (`low` / `medium` / `high` / `xhigh`), updating `verification_state` (`verified` / `stale` / `conflict`)
- **Native 4-Tab Web & Desktop UI (Light & Dark Theme Parity)**:
  - Mounted across 3 DSH surfaces: **Left Sidebar Main Page**, **Conversation Header Quick-Open Button**, and **Right Sidebar Tab**
  - **4 tabs**:
    - **Memories**: category/scope/status filters, hybrid search, CRUD modal, Pin/Archive/Restore
    - **Episodes**: extracted session summaries & key decisions + manual **Extract Current Session**
    - **Ops**: KV-cache defer ratio, 3-task Dreamer controls & recent runs, Async Turn Queue counters/drain/requeue, 24h Decision 2 telemetry, online WAL snapshots (create/restore), Doctor diagnostics, and Markdown/JSON export
    - **Settings**: Background LLM (`Host / HTTP`, `AGY ACP`, `HTTP Only`) & Deep Audit effort, Automation & Auto-Search switches, OpenAI-compatible & Gemini Native Embedding config + connectivity test + project vector reindex, and Gemini Decision 2 gating config
  - Live settings persist to SQLite (`plugin_settings`) and take effect immediately without restarting DSH

---

## Installation in DSH

### Option 1: Install from npm (Recommended -- enables automatic update notifications in DSH)

In DSH Desktop / Web **Plugins -> Install Plugin**, enter:

```text
dsh-magic-memory
```

Or via CLI / profile `package.json`:

```bash
dsh plugin add dsh-magic-memory
```

### Option 2: Install directly from GitHub

```bash
dsh plugin add github:Nexusyyan/dsh-magic-memory
```

### Option 3: Install from a local checkout (Development)

```bash
git clone https://github.com/Nexusyyan/dsh-magic-memory.git
cd dsh-magic-memory
pnpm install
pnpm run build

# Link into your DSH installation
dsh plugin add /path/to/dsh-magic-memory/packages/plugin-dsh
```

### Option 4: Custom Cordis / SDK host

```ts
import * as magicMemory from 'dsh-magic-memory'

ctx.plugin(magicMemory, {
  dbPath: '/path/to/memory.db',
})
```

---

## Multi-End Compatibility

| DSH Runtime / Profile | Host Engine (`tools`, `hooks`, `extractor`, `dreamer`) | Slash Commands | 4-Tab UI |
| --- | :---: | :---: | :---: |
| **Web (`dsh start`)** | Yes | Yes | Yes (HTTP `/api` RPC) |
| **Desktop Electron** (`standard` / `ptc` / `minimal` / `cordis`) | Yes | Yes | Yes (Desktop IPC `/api` RPC) |
| **Headless CLI** | Yes | Optional | Dormant (zero browser load) |
| **ACP Server** | Yes | Optional | Dormant |
| **Embedded SDK** | Yes | Optional | Dormant |

OS support: **macOS**, **Windows**, **Linux** (requires Node.js `>=24.9.0`, zero `node-gyp` or native SQLite binaries).

---

## Model Tools & Slash Commands

### Tools (`ctx.tools`)

- `ctx_memory`: `write` | `update` | `archive` (single `id` or batch `ids`) | `restore` | `merge` | `get` | `list` | `history` | `revert`
- `ctx_search`: Hybrid search defaulting to `sources: ["memory", "episode"]` (explicitly pass `sources: ["session"]` for raw prior session highlights; suppresses already-visible baseline memories by default; set `include_visible: true` to show all; pass `all_projects: true` or `project_id: "*"` for cross-project search)

### Slash Commands (`ctx.commands`, when available)

- `/ctx-status`: Overview of project memories, schema v6 DB stats, KV-cache Defer ratio, and Dreamer health
- `/ctx-extract`: Force immediate background extraction of the active session
- `/ctx-dream [housekeep|curate|audit] [all]`: Run one or all 3 Dreamer maintenance tasks (optionally across all projects)
- `/ctx-sync`: Schedule a fresh `<magic-memory-baseline>` re-anchor for the next model step
- `/ctx-memory <search <query>|export [json|markdown]|doctor>`: Quick search, snapshot export, or SQLite Doctor diagnostics

---

## Configuration Reference

All runtime knobs below (except `dbPath`) are `.volatile()` in [`packages/plugin-dsh/src/config.ts`](src/config.ts) and take effect immediately when edited in DSH's Plugins Settings page or the **Settings** tab:

| Option | Default | Description |
| --- | --- | --- |
| `dbPath` | `''` | Absolute SQLite WAL DB path (when empty, resolves `MAGIC_MEMORY_DB` -> `~/.magic-memory/config.json#dbPath` -> existing `~/.magic-memory/memory.db` -> `$DSH_HOME/magic-memory/memory.db`; `:memory:` supported for tests) |
| `enabled` | `true` | Master switch for injection, tools, extraction, and Dreamer maintenance |
| `injectOnStart` | `true` | Inject deterministic baseline project memories and user profile on step 1 |
| `reanchorAfterCompaction` | `true` | Re-anchor baseline memories once after native DSH compaction finishes |
| `subagentPolicy` | `'search-only'` | Delegated subagent access policy: `'search-only'` \| `'full'` \| `'off'` (legacy `includeSubagents` alias tolerated) |
| `baselineBudgetTokens` | `1000` | Approximate token budget (200-32000) for the frozen baseline project-memory snapshot |
| `userProfileBudgetTokens` | `600` | Approximate token budget (100-8000) for cross-project `USER_PROFILE` memories |
| `autoSearch.enabled` | `true` | Enable tail-only Auto-Search recall hints attached to new user turns |
| `autoSearch.scoreThreshold` | `0.5` | Minimum hybrid score (0.05-1.0) to inject a recall hint |
| `autoSearch.maxHints` | `4` | Max recall hints (1-10) appended to a user turn |
| `autoSearch.minPromptChars` | `13` | Minimum user prompt character length (4-200) before Auto-Search runs |
| `embedding.provider` | `'off'` | Embedding mode: `'off'` (offline FTS5 + N-gram) \| `'openai-compatible'` \| `'gemini'` (Gemini Native) |
| `embedding.endpoint` | `''` | Remote embeddings base URL (OpenAI-compatible `/v1` or Gemini API host) |
| `embedding.model` | `'text-embedding-3-small'` | Embedding model ID (e.g. `'gemini-embedding-2'` for Gemini Native) |
| `embedding.apiKey` | `''` | API key (`.role('secret')`; falls back to `embedding.apiKeyEnv`) |
| `embedding.apiKeyEnv` | `'OPENAI_API_KEY'` | Fallback environment variable name for embedding API key |
| `embedding.timeoutMs` | `15000` | Embedding request timeout in milliseconds (1000-120000) |
| `decision.mode` | `'off'` | Gemini Decision 2 semantic gate mode: `'off'` \| `'shadow'` \| `'active'` |
| `decision.endpoint` | `''` | Decision API base URL (when blank and `embedding.provider === 'gemini'`, inherits Gemini Embedding endpoint & key) |
| `decision.model` | `'gemini-decision-2'` | Decision model identifier |
| `decision.apiKey` | `''` | Decision API key (`.role('secret')`; falls back to `decision.apiKeyEnv`) |
| `decision.apiKeyEnv` | `'GEMINI_API_KEY'` | Fallback environment variable name for Decision API key |
| `decision.timeoutMs` | `2000` | Foreground Decision gate timeout in milliseconds (300-15000; fail-open) |
| `decision.autoSearchThreshold` | `0.5` | Relevance probability threshold (0.05-0.99) for Auto-Search gating |
| `decision.autoSearchGate` | `true` | Enable Decision 2 semantic gating & reranking on Auto-Search hints |
| `decision.backgroundGate` | `true` | Enable Decision 2 pre-gating on background extraction & Dreamer curation |
| `llm.mode` | `'host-or-http'` | Auxiliary LLM routing mode: `'host-or-http'` \| `'http-only'` \| `'agy-acp'` |
| `llm.endpoint` | `''` | Official OpenAI-compatible HTTP LLM base URL |
| `llm.model` | `''` | HTTP LLM model ID |
| `llm.apiKey` | `''` | HTTP LLM API key (`.role('secret')`; falls back to `llm.apiKeyEnv`) |
| `llm.apiKeyEnv` | `'OPENAI_API_KEY'` | Fallback environment variable name for HTTP LLM API key |
| `llm.timeoutMs` | `90000` | Auxiliary LLM request timeout in milliseconds (5000-300000) |
| `llm.acpBinaryPath` | `''` | Optional explicit path to local unmodified `agy` binary for `agy-acp` mode (local config only) |
| `llm.acpModel` | `'gemini-helium-low'` | Default model ID used when `llm.mode` is `'agy-acp'` |
| `extractor.enabled` | `true` | Enable out-of-band `turn/end` & pre-compaction session extraction |
| `extractor.provider` | `''` | Optional host LLM provider override for Extractor (empty = follow active route) |
| `extractor.model` | `''` | Optional host LLM model override for Extractor (empty = follow active route) |
| `dreamer.enabled` | `true` | Enable scheduled background 3-task Dreamer maintenance loop |
| `dreamer.provider` | `''` | Optional host LLM provider override for Dreamer `curate` (empty = follow active route) |
| `dreamer.model` | `''` | Optional host LLM model override for Dreamer `curate` (empty = follow active route) |
| `dreamer.auditEnabled` | `true` | Enable periodic per-memory deep `audit` task |
| `dreamer.auditProvider` | `''` | Optional dedicated provider override for Dreamer `audit` |
| `dreamer.auditModel` | `''` | Optional dedicated model override for Dreamer `audit` (blank auto-upgrades effort on `agy-acp`) |
| `dreamer.auditEffort` | `'high'` | Reasoning effort tier for Dreamer `audit`: `'low'` \| `'medium'` \| `'high'` \| `'xhigh'` |

---

## Development & Testing

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run pack:check
```
