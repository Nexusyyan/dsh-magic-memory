/**
 * `@magic-memory/core` -- zero-host-dependency shared memory engine barrel export.
 */

export * from './shared/types.js'
export * from './errors.js'
export * from './config.js'
export * from './logging.js'
export * from './storage/migrations.js'
export * from './storage/database.js'
export * from './storage/leases.js'
export * from './storage/project-identity.js'
export * from './storage/turn-queue.js'
export * from './storage/snapshots.js'
export * from './search/tokenizer.js'
export * from './search/vector-index.js'
export * from './search/embedding.js'
export * from './search/decision.js'
export * from './search/unified-search.js'
export * from './llm/adapter.js'
export * from './llm/http-adapter.js'
export * from './llm/agy-acp-adapter.js'
export * from './prompt/builder.js'
export * from './background/extractor.js'
export * from './background/dreamer-tasks.js'
export * from './background/dreamer.js'
export * from './background/queue-worker.js'
export * from './engine/memory-store.js'
export * from './engine/settings-service.js'
export * from './engine/maintenance-service.js'
export * from './engine/memory-engine.js'
export * from './engine/rpc-dispatcher.js'
export * from './tools/memory-tools.js'
export * from './hooks/injection-coordinator.js'
export * from './hooks/agy-transcript-parser.js'
export {
  isEphemeralWorkspaceDir,
  isIgnoredHookWorkspaceDir,
  isPluginInstallRoot,
  resolveHookProjectDir,
  type HookWorkspaceHint,
} from './hooks/agy-project-context.js'
export * from './hooks/agy-hook-handler.js'
