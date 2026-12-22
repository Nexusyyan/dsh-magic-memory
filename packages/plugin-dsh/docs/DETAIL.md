# Magic Memory (`dsh-magic-memory`)

A closed-loop, cross-session memory plugin for **DeepSeek Harness (DSH)** inspired by `cortexkit/magic-context`, engineered for native multi-end DSH compatibility without modifying DSH's core compaction or session persistence schema.

## Core Architecture

1. **Zero-Native Cross-Platform SQLite Engine (Schema v6)**: Uses Node.js >=24.9 built-in `node:sqlite` + FTS5 in WAL mode (`~/.magic-memory/memory.db` or `$DSH_HOME/magic-memory/memory.db`) with schema version v6 fencing, trigger-maintained `data_revision`/`db_epoch` runtime metadata, `memory_tombstones` anti-resurrection, atomic `memory_revisions` history/rollback & conflict linkage, Git-root / worktree project identity resolution, multi-process lease coordination (`pid` liveness takeover + write guards), and online `VACUUM INTO` WAL snapshots.
2. **KV-Cache-Stable Context Injection**:
   - **Static System Guidance**: Byte-identical across turns.
   - **Step 1 Baseline Snapshot (`form: 'snapshot'`)**: Injects global `USER_PROFILE` and 5 structured project categories (`PROJECT_RULES`, `ARCHITECTURE`, `CONSTRAINTS`, `CONFIG_VALUES`, `NAMING`) in deterministic order.
   - **Steady-State Defer**: Zero prefix mutations during ordinary turns -- preserving provider prompt KV cache.
   - **Post-Compaction Re-Anchoring**: Automatically detects DSH `compaction/summary` events to rescue facts before loss and re-anchor a fresh baseline snapshot after compaction rebuilds the prefix (also triggerable manually via `/ctx-sync`).
   - **Tail-Only Auto-Search (`form: 'recall'`)**: Appends compact recall hints strictly alongside the newest user message when a non-visible memory or episode scores above threshold.
3. **Out-of-Band Background Extractor & Structured Auxiliary LLM Routing**: Reads raw session events at `turn/end` and compaction boundaries, uses DSH's host `ctx.llm.stream()` (or optional OpenAI-compatible HTTP / local `agy acp` stdio adapter) to produce fail-closed XML manifests, records searchable `session_episodes`, and promotes durable facts.
4. **3-Task Dreamer Self-Maintenance**: Leased background tasks covering `housekeep` (pure-SQL episode aging, highlight/queue pruning, stale-lease cleanup), `curate` (chunked per-category LLM consolidation across all 5 project categories and global `USER_PROFILE` with claim-safety guardrails that never auto-archive `PROJECT_RULES` or `pinned` items), and `audit` (deep per-memory review with optional dedicated model/effort routing and `verification_state` updates).
5. **Hybrid CJK + Vector Search & Gemini Decision 2 Gate**: Offline default combines CJK bigram/unigram + camelCase/snake_case BM25 with lexical overlap; optional **OpenAI-compatible** or **Gemini Native** (`embedContent` / `batchEmbedContents`) remote embeddings add cosine similarity via the `vector_index_jobs` outbox; optional fail-open **Gemini Decision 2** (`gemini-decision-2`, `off` / `shadow` / `active`) provides semantic gating for Auto-Search reranking, write-gate quality/conflict checks, and background Extractor/Dreamer pre-filtering.
6. **Multi-End Native Integration**:
   - Works identically across **Web**, **Electron Desktop** (`standard` / `ptc` / `minimal` / `cordis`), **Headless CLI**, **ACP**, and **SDK**.
   - Includes a native **4-tab** Web/Desktop dashboard (**Memories**, **Episodes**, **Ops**, **Settings**) mounted across DSH's Left Sidebar, Right Sidebar, and Conversation Header, with hot-reloadable Settings via Schemastery `.volatile()`.
