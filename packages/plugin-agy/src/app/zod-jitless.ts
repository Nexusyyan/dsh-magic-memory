/**
 * Side-effect pre-initialization module imported FIRST by `src/app/index.tsx`.
 *
 * `@modelcontextprotocol/ext-apps` defines top-level `z.object(...)` schemas at module
 * evaluation time, BEFORE `new App(...)` can call `z.config({ jitless: true })`.
 * Setting `jitless: true` here prevents Zod v4 from probing `new Function("")` on load,
 * eliminating strict CSP `script-src` (`eval`) violations inside AGY MCP App iframes.
 */
import { z } from 'zod/v4'

z.config({ jitless: true })
