---
name: memory-ops
description: Operational runbook for Magic Memory in Antigravity (AGY) — inspecting memory health, searching cross-agent history, forcing turn-queue extraction, running Dreamer verification, managing WAL snapshots, and troubleshooting cross-repo memory sharing.
---

# Magic Memory Operations (`memory-ops`)

Use this skill when the user asks to audit, repair, verify, snapshot, restore, or troubleshoot Magic Memory across AGY, DSH, and Pi.

## 1. Visual Dashboard & Quick Status

- Call `open_magic_memory` (with optional `cwd`, `project_id`, or `tab`) to open the native MCP App dashboard in the side pane (`aux_pane`) or global sidebar.
- Call `ctx_status` (optionally with `runDoctor: true`) to check:
  - Active shared SQLite database path (`~/.magic-memory/memory.db` or `MAGIC_MEMORY_DB`) and schema version (`v3`, WAL mode).
  - Memory counts by category (`PROJECT_RULES`, `ARCHITECTURE`, `CONSTRAINTS`, `CONFIG_VALUES`, `NAMING`, `USER_PROFILE`), episodes, and active notes.
  - Calm-Memory turn queue backlog (`pending`, `claimed`, `processed`, `failed`).
  - FTS5 index consistency and stale lease cleanup.

## 2. Managing Durable Memories & Notes

- **Recall**: Call `ctx_search` with a concise natural-language or identifier query (default `sources`: `["memory", "episode", "note"]`; explicitly pass `sources: ["session"]` to search raw prior conversation highlights; optional `categories`, `from`, `to`, `includeVisible`).
- **Write / Maintain**: Call `ctx_memory` with `action`:
  - `write`: Store a new durable fact (`category`, `content`, `importance`, `scope: "project" | "global"`, `pinned`, `backingFiles`).
  - `update`: Revise content, category, importance, or pin state of an existing memory by `id`.
  - `merge`: Consolidate duplicate/overlapping memories (`targetId`, `sourceIds`, `mergedContent`) within the same category.
  - `archive` / `restore`: Retire obsolete memories or bring them back.
  - `get` / `list`: Inspect exact records.
- **Temporary Notes**: Call `ctx_note` (`add`, `list`, `read`, `dismiss`) for short-lived reminders that should not pollute durable project rules.
- **Safety Rule**: Never write credentials, API keys, or private tokens into `ctx_memory`. Any record matching secret patterns is automatically marked non-shareable across workspaces.

## 3. Forcing Turn-Queue Extraction (`ctx_extract`)

- AGY's `Stop` hook captures turns incrementally into `turn_queue` with zero blocking LLM latency, and the background loop processes queued turns automatically after Calm-Memory debounce (5 min idle / 15 min max wait).
- To drain queued turns immediately without waiting for the debounce timer, call `ctx_extract` (`force: true`).
- If turns failed due to transient LLM errors, open the **Telemetry** tab in `open_magic_memory` and click **Requeue Failed**, or run `magic-memory queue requeue`.

## 4. Running & Troubleshooting Dreamer (`ctx_dream`)

- Call `ctx_dream` (optionally passing a single `task`):
  - `map-memories`: Links unmapped memories to backing source files in the repository.
  - `verify`: Checks mapped memories against current code to flag `stale` or `conflict` entries.
  - `curate`: Ages old episodes (`active` -> `cooling` at 30d -> `historic` at 90d), expires TTL records, and merges redundancies under claim-safety guardrails (never auto-archives `PROJECT_RULES` or `pinned` items).
  - `classify-memories`: Refines importance and shareability metadata.
  - `retrospective`: Synthesizes recent user highlights into higher-level learnings.
  - `review-user-memories`: Reviews repeated cross-session user observations for promotion to `USER_PROFILE`.
- If Dreamer reports `no_models` or `provider_error`, open the **Settings** tab in `open_magic_memory` to configure an OpenAI-compatible HTTP LLM endpoint (e.g. Gemini API, DeepSeek, OpenAI, or Ollama) and click **Fetch Models** / **Test HTTP LLM**.

## 5. WAL Snapshots & Rollback

- Before bulk curation or manual migrations, create a consistent online WAL snapshot (`VACUUM INTO` + `PRAGMA integrity_check`) from the **Telemetry** tab in `open_magic_memory` (or via `magic-memory snapshot create`).
- Restoring a snapshot automatically creates a `pre_restore` safety backup first and advances the `meta_generation` fence.

## 6. Cross-Repo Workspace Sharing

- Projects are keyed deterministically by `git:<root_commit_sha_hash>` (or `dir:<canonical_path_hash>` outside git) so DSH, AGY, and Pi automatically share the same project identity across git worktrees.
- Sibling repositories linked in a workspace only surface non-secret (`shareable = 1`) memories in the workspace's configured `shareCategories` (default: `CONSTRAINTS`).
