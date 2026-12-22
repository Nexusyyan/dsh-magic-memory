import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_AUTO_SEARCH } from '../src/config.js'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { runAutoSearchRecall } from '../src/hooks/injection-coordinator.js'
import type { FetchLike } from '../src/search/embedding.js'
import { computeNoisyOrScore, computeOfflineLexicalScore } from '../src/search/unified-search.js'
import type { MemoryCategory } from '../src/shared/types.js'
import { DEFAULT_SEARCH_MIN_SCORE } from '../src/tools/memory-tools.js'

const engines: MemoryEngine[] = []

function createEvalEngine(config: Record<string, unknown> = {}, fetchImpl?: FetchLike): MemoryEngine {
  const engine = new MemoryEngine(
    { dbPath: ':memory:', ...config },
    { fetchImpl, defaultHarness: 'agy' },
  )
  engines.push(engine)
  return engine
}

afterEach(() => {
  while (engines.length > 0) {
    engines.pop()!.dispose()
  }
})

type EvalBucket =
  | 'zh_tech'
  | 'en_arch'
  | 'code_ident'
  | 'synonym'
  | 'negative'
  | 'state_demotion'

interface CorpusSeed {
  readonly key: string
  readonly category: MemoryCategory
  readonly content: string
  readonly importance: number
  readonly verificationState?: 'verified' | 'stale' | 'conflict'
  readonly conflictReason?: string
}

interface EvalCase {
  readonly id: string
  readonly bucket: EvalBucket
  readonly query: string
  /** Expected primary memory key (`null` for negative samples). */
  readonly expectedKey: string | null
  /** Optional demoted counterpart key expected to rank strictly lower. */
  readonly demotedKey?: string
  /** Whether a strong offline lexical hit is expected to clear default Auto-Search threshold (0.50). */
  readonly expectAutoSearchPass?: boolean
}

// Pure 7-bit ASCII source: CJK fixtures use explicit \uXXXX escapes.
const CORPUS_SEEDS: readonly CorpusSeed[] = [
  // Chinese technical corpus
  {
    key: 'zh_rw_split',
    category: 'ARCHITECTURE',
    content:
      '\u8ba2\u5355\u670d\u52a1\u91c7\u7528\u6570\u636e\u5e93\u8bfb\u5199\u5206\u79bb\u914d\u7f6e\uff0c\u4e3b\u5e93\u8d1f\u8d23\u5199\u5165\uff0c\u53ea\u8bfb\u526f\u672c\u627f\u62c5\u62a5\u8868\u67e5\u8be2\u3002',
    importance: 85,
  },
  {
    key: 'zh_canary_rollback',
    category: 'PROJECT_RULES',
    content:
      '\u751f\u4ea7\u73af\u5883\u7070\u5ea6\u53d1\u5e03\u5f02\u5e38\u65f6\u5fc5\u987b\u5728\u4e94\u5206\u949f\u5185\u89e6\u53d1\u6d41\u91cf\u56de\u6eda\u6d41\u7a0b\u5e76\u51bb\u7ed3\u65b0\u7248\u672c\u955c\u50cf\u3002',
    importance: 82,
  },
  {
    key: 'zh_cache_consistency',
    category: 'ARCHITECTURE',
    content:
      '\u5206\u5e03\u5f0f\u7f13\u5b58\u66f4\u65b0\u91c7\u7528\u5ef6\u8fdf\u53cc\u5220\u7b56\u7565\u914d\u5408\u7248\u672c\u53f7\u6821\u9a8c\uff0c\u9632\u6b62\u5e76\u53d1\u8bfb\u5199\u5bfc\u81f4\u810f\u6570\u636e\u3002',
    importance: 84,
  },
  {
    key: 'zh_secret_redaction',
    category: 'CONSTRAINTS',
    content:
      '\u65e5\u5fd7\u4e0e\u4e8b\u4ef6\u6d41\u8f93\u51fa\u524d\u5fc5\u987b\u7ecf\u8fc7\u7edf\u4e00\u654f\u611f\u51ed\u636e\u8131\u654f\u89c4\u5219\uff0c\u81ea\u52a8\u66ff\u6362\u5bc6\u94a5\u4e0e\u4ee4\u724c\u3002',
    importance: 86,
  },
  {
    key: 'zh_schema_migration',
    category: 'CONSTRAINTS',
    content:
      '\u6570\u636e\u5e93\u8868\u7ed3\u6784\u8fc1\u79fb\u89c4\u8303\u8981\u6c42\u6240\u6709\u65b0\u589e\u5b57\u6bb5\u4fdd\u6301\u5411\u540e\u517c\u5bb9\uff0c\u7981\u6b62\u5728\u7ebf\u76f4\u63a5\u5220\u5217\u3002',
    importance: 80,
  },
  {
    key: 'zh_frontend_bundle',
    category: 'CONFIG_VALUES',
    content:
      '\u524d\u7aef\u6784\u5efa\u4ea7\u7269\u542f\u7528\u6309\u8def\u7531\u5206\u5305\u538b\u7f29\u7b56\u7565\uff0c\u5355\u5305\u4f53\u79ef\u4e0a\u9650\u63a7\u5236\u5728\u4e09\u767e\u5343\u5b57\u8282\u4ee5\u5185\u3002',
    importance: 75,
  },

  // English architecture & operations corpus
  {
    key: 'en_sqlite_wal',
    category: 'ARCHITECTURE',
    content:
      'SQLite persistence enforces WAL journal mode with busy_timeout=5000ms and BEGIN IMMEDIATE write transactions.',
    importance: 86,
  },
  {
    key: 'en_launchagent_tcc',
    category: 'CONSTRAINTS',
    content:
      'macOS LaunchAgent daemons cannot read TCC-protected Desktop paths; install runtime binaries under ~/.magic-memory/runtime.',
    importance: 88,
  },
  {
    key: 'en_daemon_rpc',
    category: 'CONFIG_VALUES',
    content:
      'Standalone daemon HTTP RPC binds strictly to loopback 127.0.0.1 on default port 19732 with Bearer token auth.',
    importance: 80,
  },
  {
    key: 'en_wal_snapshot',
    category: 'ARCHITECTURE',
    content:
      'WAL snapshot backups use atomic VACUUM INTO with PRAGMA integrity_check verification before rotation.',
    importance: 82,
  },
  {
    key: 'en_redis_failover',
    category: 'CONFIG_VALUES',
    content:
      'Redis cluster failover uses exponential retry backoff starting at 200ms with 5s sentinel quorum timeout.',
    importance: 76,
  },
  {
    key: 'en_vite_port',
    category: 'CONFIG_VALUES',
    content:
      'Frontend Vite dev server listens on port 5173 with strictPort enabled to prevent silent port drift.',
    importance: 74,
  },
  {
    key: 'en_release_versions',
    category: 'PROJECT_RULES',
    content:
      'Always synchronize package.json, tauri.conf.json, and Cargo.toml version manifests before tagging a release.',
    importance: 84,
  },
  {
    key: 'en_docker_migrations',
    category: 'CONSTRAINTS',
    content:
      'Never run database schema migrations automatically during Docker container startup; execute them in a dedicated job.',
    importance: 82,
  },

  // Exact code identifiers & endpoints corpus
  {
    key: 'code_auth_hook',
    category: 'NAMING',
    content:
      'Auth hook must be named useAuthTokenRefresh and export a typed refreshPromise to coalesce concurrent token renewals.',
    importance: 82,
  },
  {
    key: 'code_schema_fence',
    category: 'ARCHITECTURE',
    content:
      'Database open checks LATEST_SUPPORTED_VERSION and throws SchemaFenceError when opening a newer schema version.',
    importance: 84,
  },
  {
    key: 'code_copyfile_disable',
    category: 'PROJECT_RULES',
    content:
      'macOS tarball packaging must export COPYFILE_DISABLE=1 so AppleDouble ._ metadata files are omitted from archives.',
    importance: 80,
  },
  {
    key: 'code_dxgi_cursor',
    category: 'ARCHITECTURE',
    content:
      'Windows DXGI cursor plane polling prevents duplicate pointer rendering and avoids SQLITE_BUSY frame stalls.',
    importance: 82,
  },
  {
    key: 'code_sse_events',
    category: 'ARCHITECTURE',
    content:
      'Daemon broadcasts database revision updates over SSE GET /api/magic-memory/events with connected and change frames.',
    importance: 80,
  },
  {
    key: 'code_revisions_recent',
    category: 'ARCHITECTURE',
    content:
      'Global audit timeline calls read-only RPC revisions.recent returning memory_revisions entries capped at limit 100.',
    importance: 78,
  },

  // Additional realistic project distractors for realistic within-project IDF distribution
  {
    key: 'dist_ascii_rule',
    category: 'PROJECT_RULES',
    content:
      'All TypeScript source files except UI locales must remain strictly pure 7-bit ASCII with English comments.',
    importance: 82,
  },
  {
    key: 'dist_jwt_ed25519',
    category: 'ARCHITECTURE',
    content:
      'Gateway verifies Ed25519 JWT bearer signatures using rotating JWKS public keys cached for 15 minutes.',
    importance: 78,
  },
  {
    key: 'dist_worker_pool',
    category: 'CONFIG_VALUES',
    content:
      'Background turn queue drains in batches of up to 8 items using multi-process SQLite lease heartbeats.',
    importance: 75,
  },
  {
    key: 'dist_sidebar_a11y',
    category: 'PROJECT_RULES',
    content:
      'Console tab bar exposes ARIA tablist controls and arrow-key keyboard navigation across all four panels.',
    importance: 74,
  },

  // Stale & conflict demotion pairs (shared topic tokens, differing verificationState)
  {
    key: 'state_gateway_verified',
    category: 'CONFIG_VALUES',
    content:
      'Staging telemetry relay endpoint is staging-v2.internal:8443 using mutual TLS client certificates.',
    importance: 80,
    verificationState: 'verified',
  },
  {
    key: 'state_gateway_stale',
    category: 'CONFIG_VALUES',
    content:
      'Staging telemetry relay endpoint is legacy-staging.internal:8080 using mutual TLS client certificates.',
    importance: 80,
    verificationState: 'stale',
  },
  {
    key: 'state_webhook_verified',
    category: 'CONSTRAINTS',
    content:
      'Billing webhook signature header must be verified with HMAC-SHA256 digest before enqueuing delivery jobs.',
    importance: 82,
    verificationState: 'verified',
  },
  {
    key: 'state_webhook_conflict',
    category: 'CONSTRAINTS',
    content:
      'Billing webhook signature header uses legacy HMAC-SHA1 digest before enqueuing delivery jobs.',
    importance: 82,
    verificationState: 'conflict',
    conflictReason: 'contradicts verified HMAC-SHA256 rule',
  },
]

const EVAL_CASES: readonly EvalCase[] = [
  // Bucket 1: Chinese technical queries (6 cases - natural developer questions)
  {
    id: 'zh-1-rw-split',
    bucket: 'zh_tech',
    query: '\u6570\u636e\u5e93\u8bfb\u5199\u5206\u79bb\u662f\u600e\u4e48\u914d\u7f6e\u7684',
    expectedKey: 'zh_rw_split',
    expectAutoSearchPass: true,
  },
  {
    id: 'zh-2-canary-rollback',
    bucket: 'zh_tech',
    query: '\u7070\u5ea6\u53d1\u5e03\u51fa\u95ee\u9898\u600e\u4e48\u56de\u6eda',
    expectedKey: 'zh_canary_rollback',
    expectAutoSearchPass: true,
  },
  {
    id: 'zh-3-cache-double-delete',
    bucket: 'zh_tech',
    query: '\u7f13\u5b58\u53cc\u5220\u600e\u4e48\u9632\u6b62\u810f\u6570\u636e',
    expectedKey: 'zh_cache_consistency',
    expectAutoSearchPass: true,
  },
  {
    id: 'zh-4-secret-redaction',
    bucket: 'zh_tech',
    query: '\u65e5\u5fd7\u8f93\u51fa\u524d\u5bc6\u94a5\u8131\u654f\u6709\u4ec0\u4e48\u89c4\u5219',
    expectedKey: 'zh_secret_redaction',
    expectAutoSearchPass: true,
  },
  {
    id: 'zh-5-schema-migration',
    bucket: 'zh_tech',
    query: '\u7ebf\u4e0a\u6539\u8868\u7ed3\u6784\u5141\u8bb8\u76f4\u63a5\u5220\u5217\u5417',
    expectedKey: 'zh_schema_migration',
    expectAutoSearchPass: true,
  },
  {
    id: 'zh-6-frontend-bundle',
    bucket: 'zh_tech',
    query: '\u524d\u7aef\u6784\u5efa\u5355\u5305\u4f53\u79ef\u4e0a\u9650\u662f\u591a\u5c11',
    expectedKey: 'zh_frontend_bundle',
    expectAutoSearchPass: true,
  },

  // Bucket 2: English architecture & operations queries (6 cases)
  {
    id: 'en-1-sqlite-wal',
    bucket: 'en_arch',
    query: 'What SQLite WAL timeout and transaction mode do we use?',
    expectedKey: 'en_sqlite_wal',
    expectAutoSearchPass: true,
  },
  {
    id: 'en-2-launchagent-tcc',
    bucket: 'en_arch',
    query: 'Why does macOS LaunchAgent fail on Desktop paths?',
    expectedKey: 'en_launchagent_tcc',
    expectAutoSearchPass: true,
  },
  {
    id: 'en-3-daemon-rpc-port',
    bucket: 'en_arch',
    query: 'What default port does the daemon HTTP RPC bind to?',
    expectedKey: 'en_daemon_rpc',
    expectAutoSearchPass: true,
  },
  {
    id: 'en-4-wal-snapshot',
    bucket: 'en_arch',
    query: 'How are WAL snapshot backups verified before rotation?',
    expectedKey: 'en_wal_snapshot',
    expectAutoSearchPass: true,
  },
  {
    id: 'en-5-redis-failover',
    bucket: 'en_arch',
    query: 'What is our Redis cluster failover backoff policy?',
    expectedKey: 'en_redis_failover',
    expectAutoSearchPass: true,
  },
  {
    id: 'en-6-vite-port',
    bucket: 'en_arch',
    query: 'Which port does the Vite dev server listen on?',
    expectedKey: 'en_vite_port',
    expectAutoSearchPass: true,
  },

  // Bucket 3: Exact code identifier queries (6 cases)
  {
    id: 'code-1-auth-hook',
    bucket: 'code_ident',
    query: 'How does useAuthTokenRefresh work?',
    expectedKey: 'code_auth_hook',
    expectAutoSearchPass: true,
  },
  {
    id: 'code-2-schema-fence',
    bucket: 'code_ident',
    query: 'What triggers SchemaFenceError?',
    expectedKey: 'code_schema_fence',
    expectAutoSearchPass: true,
  },
  {
    id: 'code-3-copyfile-disable',
    bucket: 'code_ident',
    query: 'Why do we need COPYFILE_DISABLE on macOS?',
    expectedKey: 'code_copyfile_disable',
    expectAutoSearchPass: true,
  },
  {
    id: 'code-4-dxgi-sqlite-busy',
    bucket: 'code_ident',
    query: 'How does DXGI polling prevent SQLITE_BUSY?',
    expectedKey: 'code_dxgi_cursor',
    expectAutoSearchPass: true,
  },
  {
    id: 'code-5-sse-endpoint',
    bucket: 'code_ident',
    query: 'What frames does /api/magic-memory/events emit?',
    expectedKey: 'code_sse_events',
    expectAutoSearchPass: true,
  },
  {
    id: 'code-6-revisions-recent',
    bucket: 'code_ident',
    query: 'What is the cap on revisions.recent?',
    expectedKey: 'code_revisions_recent',
    expectAutoSearchPass: true,
  },

  // Bucket 4: Synonym / paraphrase / mixed-language queries (4 cases)
  {
    id: 'syn-1-release-manifests',
    bucket: 'synonym',
    query: 'Which manifest files must be bumped before tagging a release?',
    expectedKey: 'en_release_versions',
    expectAutoSearchPass: true,
  },
  {
    id: 'syn-2-docker-migration',
    bucket: 'synonym',
    query: 'Can Docker container startup run schema migrations automatically?',
    expectedKey: 'en_docker_migrations',
    expectAutoSearchPass: true,
  },
  {
    id: 'syn-3-zh-mixed-sqlite',
    bucket: 'synonym',
    query: 'SQLite \u6301\u4e45\u5316\u5f00\u542f WAL \u548c\u8d85\u65f6\u600e\u4e48\u914d',
    expectedKey: 'en_sqlite_wal',
  },
  {
    id: 'syn-4-zh-mixed-launchagent',
    bucket: 'synonym',
    query: '\u4e3a\u4ec0\u4e48 macOS LaunchAgent \u8bfb\u4e0d\u4e86 Desktop',
    expectedKey: 'en_launchagent_tcc',
    expectAutoSearchPass: true,
  },

  // Bucket 5: Clearly unrelated negative samples (6 cases)
  {
    id: 'neg-1-zh-dinner',
    bucket: 'negative',
    query: '\u4eca\u5929\u665a\u996d\u5403\u4ec0\u4e48\u597d\uff0c\u63a8\u8350\u4e24\u4e2a\u7b80\u5355\u7684\u5bb6\u5e38\u83dc\u8c31',
    expectedKey: null,
  },
  {
    id: 'neg-2-zh-hiking',
    bucket: 'negative',
    query: '\u5468\u672b\u53bb\u5c71\u91cc\u5f92\u6b65\u9732\u8425\u9700\u8981\u51c6\u5907\u54ea\u4e9b\u8f7b\u91cf\u5316\u6237\u5916\u88c5\u5907',
    expectedKey: null,
  },
  {
    id: 'neg-3-zh-poem',
    bucket: 'negative',
    query: '\u5e2e\u6211\u5199\u4e00\u9996\u63cf\u5199\u6c5f\u5357\u79cb\u5929\u843d\u53f6\u4e0e\u5c0f\u6865\u6d41\u6c34\u7684\u4e03\u8a00\u7edd\u53e5',
    expectedKey: null,
  },
  {
    id: 'neg-4-en-coffee',
    bucket: 'negative',
    query: 'What is the best espresso grind size for a dark roast latte?',
    expectedKey: null,
  },
  {
    id: 'neg-5-en-kyoto',
    bucket: 'negative',
    query: 'Suggest a three day travel itinerary for Kyoto in spring with shrines.',
    expectedKey: null,
  },
  {
    id: 'neg-6-en-garden',
    bucket: 'negative',
    query: 'How do I prune tomato plants during summer heat waves in the backyard?',
    expectedKey: null,
  },

  // Bucket 6: Stale and conflict verification-state demotion (2 cases)
  {
    id: 'state-1-stale-demotion',
    bucket: 'state_demotion',
    query: 'What is the staging telemetry relay endpoint?',
    expectedKey: 'state_gateway_verified',
    demotedKey: 'state_gateway_stale',
    expectAutoSearchPass: true,
  },
  {
    id: 'state-2-conflict-demotion',
    bucket: 'state_demotion',
    query: 'How do we verify the billing webhook signature header?',
    expectedKey: 'state_webhook_verified',
    demotedKey: 'state_webhook_conflict',
    expectAutoSearchPass: true,
  },
]

describe('Retrieval Evaluation Benchmark (CJK / English / Code / Negative / Stale-Conflict)', () => {
  it('validates offline Recall@3, MRR, calibrated score distribution, and negative FPR across 30 annotated cases', async () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(25)

    const engine = createEvalEngine({
      embedding: { provider: 'off' },
      decision: { mode: 'off' },
    })
    const pid = 'proj-eval-bench'
    engine.upsertProject(pid, 'EvalBench', '/eval-bench')

    const idByKey = new Map<string, number>()
    for (const seed of CORPUS_SEEDS) {
      const mem = engine.writeMemory({
        projectId: pid,
        category: seed.category,
        content: seed.content,
        importance: seed.importance,
        sourceKind: 'agent',
      }).memory
      idByKey.set(seed.key, mem.id)
      if (seed.verificationState) {
        engine.updateMemoryMetadata(mem.id, {
          verificationState: seed.verificationState,
          lastVerifiedAt: seed.verificationState === 'verified' ? Date.now() : null,
          ...(seed.conflictReason ? { conflictReason: seed.conflictReason } : {}),
        })
      }
    }

    const positiveCases = EVAL_CASES.filter(c => c.expectedKey !== null)
    const negativeCases = EVAL_CASES.filter(c => c.expectedKey === null)

    let recall3Hits = 0
    let mrrSum = 0
    let strongPassCount = 0
    let strongTotal = 0
    const strongScores: number[] = []
    let negFpAutoSearch = 0
    let negFpMcp = 0

    for (const tc of positiveCases) {
      const expectedId = idByKey.get(tc.expectedKey!)!
      const res = await engine.search({
        query: tc.query,
        projectId: pid,
        sources: ['memory'],
        limit: 10,
      })
      expect(res.usedVectorSearch).toBe(false)

      const rankIdx = res.hits.findIndex(h => h.id === expectedId)
      const rank = rankIdx >= 0 ? rankIdx + 1 : 0
      const targetHit = rankIdx >= 0 ? res.hits[rankIdx] : undefined

      if (rank >= 1 && rank <= 3) recall3Hits += 1
      if (rank >= 1) mrrSum += 1 / rank

      if (tc.expectAutoSearchPass) {
        strongTotal += 1
        if (targetHit) {
          strongScores.push(targetHit.score)
          if (targetHit.score >= DEFAULT_AUTO_SEARCH.scoreThreshold) {
            strongPassCount += 1
          }
        }
      }

      if (tc.demotedKey) {
        const demotedId = idByKey.get(tc.demotedKey)!
        const demotedHit = res.hits.find(h => h.id === demotedId)
        expect(targetHit).toBeDefined()
        expect(demotedHit).toBeDefined()
        expect(res.hits[0]?.id).toBe(expectedId)
        expect(targetHit!.score).toBeGreaterThan(demotedHit!.score * 1.35)
      }
    }

    for (const tc of negativeCases) {
      const res = await engine.search({
        query: tc.query,
        projectId: pid,
        sources: ['memory'],
        limit: 5,
      })
      expect(res.usedVectorSearch).toBe(false)
      const topScore = res.hits[0]?.score ?? 0
      if (topScore >= DEFAULT_AUTO_SEARCH.scoreThreshold) negFpAutoSearch += 1
      if (topScore >= DEFAULT_SEARCH_MIN_SCORE) negFpMcp += 1
    }

    const recallAt3 = recall3Hits / positiveCases.length
    const mrr = mrrSum / positiveCases.length
    const fprAutoSearch = negFpAutoSearch / negativeCases.length
    const fprMcp = negFpMcp / negativeCases.length
    const avgStrong = strongScores.reduce((a, b) => a + b, 0) / Math.max(1, strongScores.length)
    const minStrong = Math.min(...strongScores)
    const maxStrong = Math.max(...strongScores)

    // Verify conflict exclusion during Auto-Search recall
    const conflictRecall = await runAutoSearchRecall(engine, {
      sessionId: 'sess-eval-conflict',
      projectId: pid,
      sourceHarness: 'agy',
      rawPrompt: 'How do we verify the billing webhook signature header?',
      commitState: false,
    })
    expect(conflictRecall).not.toBeNull()
    expect(conflictRecall!.hint.qualifiedHits.some(h => h.id === idByKey.get('state_webhook_verified'))).toBe(true)
    expect(conflictRecall!.hint.qualifiedHits.some(h => h.id === idByKey.get('state_webhook_conflict'))).toBe(false)

    // Quantitative benchmark gates
    expect(recallAt3).toBeGreaterThanOrEqual(0.95)
    expect(mrr).toBeGreaterThanOrEqual(0.90)
    expect(strongPassCount).toBe(strongTotal)
    expect(minStrong).toBeGreaterThanOrEqual(DEFAULT_AUTO_SEARCH.scoreThreshold)
    expect(avgStrong).toBeGreaterThanOrEqual(0.65)
    expect(avgStrong).toBeLessThanOrEqual(0.90)
    expect(maxStrong).toBeLessThanOrEqual(0.98)
    expect(fprAutoSearch).toBe(0)
    expect(fprMcp).toBe(0)
  })

  it('calibrates offline lexical scoring above 0.50 without lifting noise or altering online hybrid mode', async () => {
    // 1. Offline score renormalization fixes the ~0.49 depression on solid lexical hits (t=0.50)
    //    while keeping low-band noise (t <= 0.44) identical to the unboosted 0.80 weight.
    const lowNoiseOnline = computeNoisyOrScore(0.15, 0, 0.70)
    const lowNoiseOffline = computeOfflineLexicalScore(0.15, 0.70)
    expect(lowNoiseOffline).toBeCloseTo(lowNoiseOnline, 6)
    expect(lowNoiseOffline).toBeLessThan(0.30)

    const solidOffline = computeOfflineLexicalScore(0.50, 0.65)
    const oldUnboosted = computeNoisyOrScore(0.50, 0, 0.65)
    expect(oldUnboosted).toBeCloseTo(0.465, 3)
    expect(solidOffline).toBeGreaterThanOrEqual(DEFAULT_AUTO_SEARCH.scoreThreshold)

    const strongOffline = computeOfflineLexicalScore(0.70, 0.80)
    expect(strongOffline).toBeGreaterThanOrEqual(0.70)
    expect(strongOffline).toBeLessThanOrEqual(0.90)

    // 2. Online hybrid mode (usedVectorSearch === true) preserves exact Noisy-OR fusion without offline lift
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        const vec = lower.includes('canary') || lower.includes('progressive') ? [1, 0, 0] : [0, 1, 0]
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const onlineEngine = createEvalEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'eval-key',
          model: 'mock-embed-3d',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )
    const pid = 'proj-eval-online'
    onlineEngine.upsertProject(pid, 'EvalOnline', '/eval-online')
    const target = onlineEngine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Progressive traffic rollout shifts production traffic in 5 percent increments.',
      importance: 85,
    }).memory
    onlineEngine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Local Postgres container binds on port 5432.',
      importance: 70,
    })
    await onlineEngine.drainVectorJobs()

    const onlineRes = await onlineEngine.search({
      query: 'canary',
      projectId: pid,
      sources: ['memory'],
    })
    expect(onlineRes.usedVectorSearch).toBe(true)
    expect(onlineRes.hits[0]?.id).toBe(target.id)
    expect(onlineRes.hits[0]!.score).toBeGreaterThanOrEqual(0.85)
  })
})
