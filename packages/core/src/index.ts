/**
 * `@magic-memory/core` — zero-host-dependency shared memory engine barrel export.
 */

export * from './shared/types.js'
export * from './config.js'
export * from './storage/migrations.js'
export * from './storage/database.js'
export * from './storage/leases.js'
export * from './storage/project-identity.js'
export * from './storage/turn-queue.js'
export * from './storage/snapshots.js'
export * from './search/tokenizer.js'
export * from './search/embedding.js'
export * from './search/unified-search.js'
export * from './llm/adapter.js'
export * from './llm/http-adapter.js'
export * from './llm/agy-acp-adapter.js'
export * from './prompt/builder.js'
export * from './background/extractor.js'
export * from './background/dreamer-tasks.js'
export * from './background/dreamer.js'
export * from './engine/memory-engine.js'
export * from './engine/rpc-dispatcher.js'
