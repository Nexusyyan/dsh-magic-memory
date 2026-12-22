---
name: memory-ops
description: Operational runbook for Magic Memory in Antigravity (AGY) -- inspecting SQLite v6 memory health and revision history, searching cross-agent history, forcing Calm-Memory turn-queue extraction, running 3-task Dreamer maintenance, configuring HTTP/ACP/Embedding/Decision 2 routes, and managing WAL snapshots.
---

# Magic Memory Operations (`memory-ops`)

Use this skill when the user asks to audit, repair, verify, snapshot, restore, configure, or troubleshoot Magic Memory across AGY, DSH, and Pi.

## 1. Visual Dashboard & Quick Status

- Call `open_magic_memory` (with optional `cwd`, `project_id`, `session_id`, `tab`, or `view`) to open the native 4-tab MCP App dashboard in the side pane (`aux_pane`) or global sidebar:
  - **Memories**: Browse, hybrid-search, create, edit, pin, archive, restore, inspect revision history (`memory_revisions`) with rollback/unmerge, and resolve flagged conflicts for project and global profile memories.
  - **Episodes**: Inspect extracted cross-session episodes and trigger **Extract Current Session** when an active session is attached.
  - **Ops**: Monitor KV-cache defer summary, **Dreamer Maintenance** (`housekeep`, `curate`, `audit`), **Async Turn Queue** status/actions, **Decision 2 Telemetry (24h)**, **WAL Snapshots**, and **Storage, Diagnostics & Export** (**Run Doctor**, **Export Markdown**, **Export JSON**).
  - **Settings**: Configure **Background LLM** (`Host / HTTP`, `AGY ACP`, `HTTP Only`, plus Deep Audit model & effort), **Automation & Auto-Search**, **Embedding Model** (`Off (Offline FTS5)`, `OpenAI-Compatible API`, `Gemini Native`), and **Decision Model (Gemini Decision 2)** (`Off`, `Shadow`, `Active`).
- Call `ctx_status` (runs Doctor by default; pass `runDoctor: false` to skip) to inspect:
  - Active shared SQLite database path (`~/.magic-memory/memory.db`, overridable via `MAGIC_MEMORY_DB` or `~/.magic-memory/config.json#dbPath`), WAL mode, and schema version (`v6`, with trigger-maintained `data_revision`/`db_epoch`, `memory_tombstones`, and atomic `memory_revisions` ledger).
  - Memory counts across the 5 project categories (`PROJECT_RULES`, `ARCHITECTURE`, `CONSTRAINTS`, `CONFIG_VALUES`, `NAMING`), global `USER_PROFILE`, archived memories, and extracted `session_episodes`.
  - Calm-Memory turn queue counters (`pending`, `claimed`, `processed`, `failed`).
  - FTS5 index consistency and active/stale SQLite lease cleanup.

## 2. Searching & Managing Durable Memories

- **Recall (`ctx_search`)**: Query with concise natural-language terms, file paths, or code identifiers.
  - Default `sources`: `["memory", "episode"]` (project memories, global profile, and extracted session episodes).
  - Explicitly pass `sources: ["session"]` only when you need raw prior conversation highlights / verbatim quotes.
  - Optional filters: `categories`, `from`, `to`, `limit` (default `10`), `min_score` (default `0.34`; pass `0` to disable floor), `include_visible: true` (to include memories already in the baseline), and `all_projects: true` (or `project_id: "*"`) for cross-project search.
  - Retrieval combines offline CJK + code BM25/lexical scoring with optional remote vector embeddings (OpenAI-compatible or Gemini Native) and optional fail-open **Gemini Decision 2** (`gemini-decision-2`) semantic gating/reranking.
- **Write / Maintain (`ctx_memory`)**:
  - `write`: Store a durable fact (`category`, `content`, `importance`, `scope: "project" | "global"`, `pinned`, `backingFiles`). Writes pass through hard secret rejection (never bypassable), ephemeral noise and near-duplicate guards, and (when active) the Gemini Decision 2 write/conflict gate (`force: true` overrides soft noise/duplicate checks only).
  - `update`: Revise `content`, `category`, `importance`, or `pinned` of an existing memory by `id`.
  - `merge`: Consolidate duplicate/overlapping memories (`id` or `targetId`, `source_ids` or `sourceIds`, `content` or `mergedContent`) within the same category.
  - `archive` / `restore`: Retire obsolete memories (single `id` or batch `ids` up to 50, with optional `reason`) or restore archived entries.
  - `get` / `list`: Inspect exact records (filterable by `scope`, `status`, `category`, `limit`).
  - `history` / `revert`: Inspect the `memory_revisions` timeline (`id`, optional `limit`) with actor attribution and roll back a memory (`id`, `revision_id`, optional `revert_target: "before" | "after"`).
- **Safety Rule**: Never write credentials, API keys, tokens, or passwords into `ctx_memory`. Secret patterns are rejected before any database write or external Decision API call.

## 3. Forcing Turn-Queue Extraction (`ctx_extract`)

- AGY's `Stop` hook captures turns incrementally into `turn_queue` with zero blocking LLM latency, and the background worker drains queued turns automatically after Calm-Memory debounce (300s idle / 900s max wait) with poison-pill isolation after 3 retries.
- To drain queued turns immediately without waiting for the debounce timer, call `ctx_extract` (`force: true`), or open the **Ops** tab in `open_magic_memory` and click **Process Queue Now**.
- If turns failed due to transient LLM errors, open the **Ops** tab and click **Requeue Failed**, or run `magic-memory queue requeue` (followed by `magic-memory queue drain --force` if needed).

## 4. Running & Troubleshooting 3-Task Dreamer (`ctx_dream`)

- Call `ctx_dream` (optionally passing a single `task`, and `all_projects: true` or `project_id: "*"` to cover all registered projects plus global `USER_PROFILE`):
  - `housekeep` (pure SQL, 0 LLM calls): Ages episodes (`active` -> `cooling` at 30d -> `historic` at 90d), prunes 30d+ `session_highlights` (+ FTS), cleans 14d+ processed `turn_queue` rows (preserving `failed` rows in the dead-letter queue for inspection/requeue), and sweeps stale leases.
  - `curate` (routine LLM task): Runs `housekeep` first, tracks per-category watermarks across all 5 project categories and global `USER_PROFILE`, processes large categories in 50-item chunks, and merges/updates redundancies under claim-safety guardrails (never auto-archives `PROJECT_RULES` or `pinned` memories; refuses >50% shrink without consolidation).
  - `audit` (deep per-memory review): Uses a dedicated audit model or higher reasoning effort (`low` / `medium` / `high` / `xhigh`; auto-upgrades effort-suffixed `agy-acp` models when unset) to review active memories item-by-item against the cross-category project catalog, recent episodes, and sibling project names, updating `verification_state` (`verified` / `stale` / `conflict`) and `last_verified_at`.
- In the **Ops** tab, use **Run** on any single task card, **Run All Tasks** for the selected project, or **Audit All Projects** for a full cross-project audit.

## 5. Configuring Background LLM, Embeddings & Gemini Decision 2

- If extraction or Dreamer reports `no_models` or `provider_error`, open the **Settings** tab in `open_magic_memory`:
  - **Background LLM**: Choose `Host / HTTP`, `AGY ACP`, or `HTTP Only`.
    - For official OpenAI-compatible HTTP endpoints (Gemini API, DeepSeek, OpenAI, or local Ollama), fill endpoint/model/key (or env var) and click **Fetch Models** / **Test LLM**.
    - For local structured ACP inference via the unmodified `agy acp` stdio JSON-RPC 2.0 server (with hooks disabled and tool permissions denied fail-closed), select **AGY ACP**, set the model (default `gemini-helium-low`), and click **Fetch ACP Models** / **Test AGY ACP**.
    - Optionally configure **Deep Audit Model & Effort** (`auditModel` / `auditEffort`) for `audit` runs.
  - **Embedding Model**: Switch between **Off (Offline FTS5)**, **OpenAI-Compatible API**, and **Gemini Native** (e.g. `gemini-embedding-2` via native `embedContent`/`batchEmbedContents`), then verify with **Test Embedding** and backfill vectors via **Reindex Project Memories**.
  - **Decision Model (Gemini Decision 2)**: Choose **Off**, **Shadow** (logs comparison diffs to `~/.magic-memory/logs/decision-events.jsonl` without altering behavior), or **Active** (fail-open semantic gate for Auto-Search reranking, write-gate quality/conflict detection, and Extractor/Dreamer pre-filtering; inherits Gemini Native Embedding route/key automatically when endpoint is left blank). Verify with **Test Decision** and inspect 24h metrics in **Ops**.
  - Click **Save Settings** to persist and apply changes immediately.

## 6. WAL Snapshots & Rollback

- Before bulk curation, audit, or manual migrations, create an online WAL snapshot (`VACUUM INTO` + `PRAGMA integrity_check`) from the **Ops** tab (**Create Snapshot**) or via CLI (`magic-memory snapshot create`).
- To roll back, click **Restore** -> **Confirm Restore** in the **Ops** tab (or run `magic-memory snapshot restore <filename>`). Restore acquires the exclusive `maintenance:restore` lease, validates snapshot integrity and the schema version fence (`<= v6`), automatically saves a `pre_restore` safety backup first, atomically swaps the SQLite file, cleans `-wal`/`-shm`, reopens the database, and bumps `db_epoch`. Because the SQLite database is shared, restoring a snapshot rolls back all projects together.

## 7. Cross-Repo & Cross-Harness Project Identity

- Projects are keyed deterministically by `git:<root_commit_sha_hash>` (worktree-safe) or `dir:<canonical_path_hash>` outside git, while cross-project preferences live in `__global__` (`USER_PROFILE`), so AGY, DSH, Pi, and MCP clients share one local truth with `source_harness` provenance.
- Use `ctx_search` with `all_projects: true` (or `project_id: "*"`) to search across sibling repositories and global preferences.
- If a repository was registered under two project IDs (for example before and after `git init`), inspect IDs with `magic-memory project list` and consolidate them via `magic-memory project merge <from-id> <to-id>`.
