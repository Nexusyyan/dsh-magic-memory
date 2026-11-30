/**
 * Thin Cordis-managed wrapper over `@magic-memory/core`'s `DreamerScheduler`.
 * Preserves the legacy `(ctx, service)` constructor signature and binds timer
 * teardown to `ctx.effect()` so Cordis disposal stops background intervals cleanly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { DreamerScheduler as CoreDreamerScheduler } from '@magic-memory/core'
import type { MagicMemoryService } from '../service/memory-service.js'

export class DreamerScheduler extends CoreDreamerScheduler {
  constructor(
    private readonly ctx: Context,
    memoryService: MagicMemoryService,
  ) {
    super(memoryService.engine, undefined, ctx.logger)
  }

  override start(): () => void {
    const stop = super.start()
    this.ctx.effect(() => () => {
      stop()
    })
    return stop
  }
}
