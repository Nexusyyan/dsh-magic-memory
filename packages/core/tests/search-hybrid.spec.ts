import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { dispatchMagicMemoryAction } from '../src/engine/rpc-dispatcher.js'
import {
  renderBaselinePayload,
  sanitizeAutoSearchPrompt,
} from '../src/prompt/builder.js'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  type UnifiedSearchResponse,
} from '../src/shared/types.js'
import {
  cosineSimilarity,
  resolveGeminiEmbedEndpoint,
  type FetchLike,
} from '../src/search/embedding.js'
import { unitNormalizeVector } from '../src/search/vector-index.js'
import {
  DEFAULT_SEARCH_SOURCES,
  calibrateVectorScore,
  computeContinuousIdfScale,
  computeNoisyOrScore,
  computeOfflineLexicalScore,
  computeTermIdf,
  evaluateAutoSearchGate,
} from '../src/search/unified-search.js'
import {
  compileQueryNgramMatcher,
  computeContentHash,
  computeNearDuplicateSimilarity,
  containsSecretPattern,
  extractCharNgrams,
  extractFtsQueryTerms,
  extractLatinSubtokens,
  normalizeForHash,
  queryLexicalOverlap,
  setJaccard,
  tokenizeForSearch,
} from '../src/search/tokenizer.js'

const engines: MemoryEngine[] = []

function createTestEngine(
  config: Record<string, unknown> = {},
  fetchImpl?: FetchLike,
): MemoryEngine {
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

describe('CJK + Code Tokenizer & FTS5 query safety', () => {
  it('tokenizes Chinese bigrams/unigrams and splits camelCase / snake_case identifiers', () => {
    const tokens = tokenizeForSearch(
      '\u6570\u636e\u5e93\u8bfb\u5199\u5206\u79bb\u914d\u7f6e useAuthTokenRefresh max_pool_size',
    )
    expect(tokens).toContain('\u6570\u636e')
    expect(tokens).toContain('\u636e\u5e93')
    expect(tokens).toContain('\u8bfb\u5199')
    expect(tokens).toContain('\u5206\u79bb')
    expect(tokens).toContain('useauthtokenrefresh')
    expect(tokens).toContain('auth')
    expect(tokens).toContain('token')
    expect(tokens).toContain('refresh')
    expect(tokens).toContain('pool')
  })

  it('extracts safe FTS5 terms, latin subtokens, setJaccard, and precomputed n-gram overlap cleanly', () => {
    const terms = extractFtsQueryTerms('foo:bar (baz) * -AND NOT OR "quoted" [a/b]')
    expect(terms.length).toBeGreaterThan(0)
    expect(terms).toContain('foo')
    expect(terms).toContain('bar')
    expect(terms).toContain('baz')
    expect(terms).toContain('quoted')

    expect(extractLatinSubtokens('useAuthToken_v2')).toEqual([
      'useauthtoken_v2',
      'use',
      'auth',
      'token',
      'v2',
    ])
    expect(setJaccard(new Set(['a', 'b', 'c']), new Set(['b', 'c', 'd']))).toBeCloseTo(0.5, 5)
    expect(
      computeNearDuplicateSimilarity(
        'Always bump package.json and Cargo.toml before tagging a release',
        'Before tagging a release always bump Cargo.toml and package.json',
      ),
    ).toBeGreaterThanOrEqual(0.75)

    const qGrams = extractCharNgrams('SQLite WAL checkpoint')
    expect(
      queryLexicalOverlap('SQLite WAL checkpoint', 'SQLite WAL checkpoint mode', qGrams),
    ).toBeCloseTo(
      queryLexicalOverlap('SQLite WAL checkpoint', 'SQLite WAL checkpoint mode'),
      6,
    )
  })

  it('filters conversational CJK/English stopwords and retains technical identifiers in long prompts', () => {
    const terms = extractFtsQueryTerms(
      '\u770b\u4e0bV2 Cache\u7684\u6765\u6e90\u662f\u4ec0\u4e48\uff0c\u51c6\u5907\u5e26\u6570\u636e\u4e00\u8d77\u6e05\u7406\u4e86',
    )
    expect(terms).toContain('v2')
    expect(terms).toContain('cache')
    expect(terms).toContain('\u6765\u6e90')
    expect(terms).toContain('\u6e05\u7406')
    expect(terms).not.toContain('\u770b\u4e0b')
    expect(terms).not.toContain('\u770b')
    expect(terms).not.toContain('\u4e0b')
    expect(terms).not.toContain('\u4ec0\u4e48')
    expect(terms).not.toContain('\u662f\u4ec0')
    expect(terms).not.toContain('\u51c6\u5907')

    // Long Chinese prompt with technical tokens at the tail must not drop Latin identifiers past 24-term cap
    const longTerms = extractFtsQueryTerms(
      '\u6700\u8fd1\u56e2\u961f\u4e00\u76f4\u5728\u6574\u7406\u5206\u5e03\u5f0f\u7f13\u5b58\u4e00\u81f4\u6027\u4e0e\u8de8\u533a\u57df\u7d22\u5f15\u540c\u6b65\u7684\u67b6\u6784\u8fc1\u79fb\u65b9\u6848\uff0c\u4e3a\u4e86\u63d0\u5347\u6574\u4f53\u6784\u5efa\u9a8c\u8bc1\u6548\u7387\uff0c\u9700\u8981\u7f16\u5199\u4e00\u4e2a\u9002\u7528\u4e8etaskrunner\u7684\u81ea\u52a8\u5316\u914d\u7f6e\u6821\u9a8c\u811a\u672c\uff0c\u811a\u672c\u8f93\u5165\u5c31\u662f\u5bfc\u51fa\u7684\u6307\u6807\u62a5\u8868Parquet',
    )
    expect(longTerms.length).toBeLessThanOrEqual(24)
    expect(longTerms).toContain('taskrunner')
    expect(longTerms).toContain('parquet')
    expect(longTerms).not.toContain('\u65b9\u6848')
    expect(longTerms).not.toContain('\u9700\u8981')

    // Stopword-only queries fall back cleanly instead of returning empty
    const fallbackTerms = extractFtsQueryTerms('\u65b9\u6848')
    expect(fallbackTerms).toEqual(['\u65b9\u6848'])
  })

  it('detects secret patterns fail-closed', () => {
    expect(containsSecretPattern('API_KEY=sk-1234567890abcdefghij')).toBe(true)
    expect(containsSecretPattern('Use pnpm test --run to execute Vitest')).toBe(false)
  })
})

describe('UnifiedSearchEngine (CJK FTS5, episode status weighting, vector outbox, workspaces, suppression)', () => {
  it('ranks Chinese, English, and code-identifier queries accurately offline with sourceHarness provenance', async () => {
    const engine = createTestEngine()
    const pid = 'proj-cjk'
    engine.upsertProject(pid, 'Demo', '/demo')

    const m1 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content:
        '\u8ba2\u5355\u670d\u52a1\u91c7\u7528\u6570\u636e\u5e93\u8bfb\u5199\u5206\u79bb\u914d\u7f6e\uff0c\u4e3b\u5e93\u8d1f\u8d23\u5199\u5165\uff0c\u53ea\u8bfb\u526f\u672c\u627f\u62c5\u62a5\u8868\u67e5\u8be2\u3002',
      importance: 85,
      sourceHarness: 'dsh',
    }).memory
    engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Frontend Vite dev server listens on port 5173 with strictPort enabled.',
      importance: 70,
    })
    const m3 = engine.writeMemory({
      projectId: pid,
      category: 'NAMING',
      content: 'Auth hook must be named useAuthTokenRefresh and export a typed refreshPromise.',
      importance: 80,
      sourceHarness: 'agy',
    }).memory

    const zhRes = await engine.search({
      query: '\u8bfb\u5199\u5206\u79bb',
      projectId: pid,
      sources: ['memory'],
    })
    expect(zhRes.usedVectorSearch).toBe(false)
    expect(zhRes.hits[0]?.id).toBe(m1.id)
    expect(zhRes.hits[0]?.sourceHarness).toBe('dsh')

    const codeRes = await engine.search({
      query: 'AuthTokenRefresh',
      projectId: pid,
      sources: ['memory'],
    })
    expect(codeRes.hits[0]?.id).toBe(m3.id)
    expect(codeRes.hits[0]?.sourceHarness).toBe('agy')

    const safeRes = await engine.search({
      query: 'NOT (port:5173) * "foo"',
      projectId: pid,
      sources: ['memory'],
    })
    expect(Array.isArray(safeRes.hits)).toBe(true)
  })

  it('weights episode search scores by status (active > cooling > historic/resolved)', async () => {
    const engine = createTestEngine()
    const pid = 'proj-ep-weight'
    const now = Date.now()
    engine.upsertProject(pid, 'EpWeight', '/ep')

    const epHistoric = engine.recordEpisode({
      sessionId: 's-hist',
      projectId: pid,
      sourceHarness: 'dsh',
      status: 'historic',
      startSeq: 1,
      endSeq: 2,
      importance: 75,
      title: 'Redis cluster failover tuning',
      summary: 'Configured Redis cluster failover timeouts and retry backoff.',
      createdAt: now,
    })
    const epCooling = engine.recordEpisode({
      sessionId: 's-cool',
      projectId: pid,
      sourceHarness: 'agy',
      status: 'cooling',
      startSeq: 1,
      endSeq: 2,
      importance: 75,
      title: 'Redis cluster failover tuning',
      summary: 'Configured Redis cluster failover timeouts and retry backoff.',
      createdAt: now,
    })
    const epActive = engine.recordEpisode({
      sessionId: 's-act',
      projectId: pid,
      sourceHarness: 'agy',
      status: 'active',
      startSeq: 1,
      endSeq: 2,
      importance: 75,
      title: 'Redis cluster failover tuning',
      summary: 'Configured Redis cluster failover timeouts and retry backoff.',
      createdAt: now,
    })

    const res = await engine.search({
      query: 'Redis cluster failover',
      projectId: pid,
      sources: ['episode'],
      limit: 10,
    })

    expect(res.hits.map(h => h.id)).toEqual([epActive.id, epCooling.id, epHistoric.id])
    expect(res.hits[0]!.score).toBeGreaterThan(res.hits[1]!.score)
    expect(res.hits[1]!.score).toBeGreaterThan(res.hits[2]!.score)
    expect(res.hits[0]!.episodeStatus).toBe('active')
    expect(res.hits[1]!.episodeStatus).toBe('cooling')
    expect(res.hits[2]!.episodeStatus).toBe('historic')
  })

  it('fuses embeddings, guards stale hashes, and drains vector_index_jobs outbox with retry + delete', async () => {
    let failEmbedOnce = true
    const mockFetch: FetchLike = async (_url, init) => {
      if (failEmbedOnce) {
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          json: async () => ({}),
          text: async () => 'upstream busy',
        }
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        let vec = [0, 0, 1]
        if (lower.includes('canary') || lower.includes('progressive traffic')) {
          vec = [1, 0, 0]
        } else if (lower.includes('database')) {
          vec = [0, 1, 0]
        }
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'mock-embed-3d',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    const pid = 'proj-vec'
    engine.upsertProject(pid, 'Vec', '/vec')
    const rolloutMem = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Always use progressive traffic shifting starting at 5 percent for production releases.',
      importance: 90,
    }).memory
    const dbMem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Local database port is 5432.',
      importance: 60,
    }).memory

    // Initial fire-and-forget fails -> outbox jobs MUST stay pending!
    await engine.flushPendingEmbeddings()
    expect(engine.embeddings.countPendingVectorJobs()).toBe(2)

    // First drain while failing -> schedules retry with backoff
    const failedDrain = await engine.drainVectorJobs()
    expect(failedDrain.failed).toBe(2)
    expect(engine.embeddings.countPendingVectorJobs()).toBe(2)

    // Recover endpoint & drain after backoff window
    failEmbedOnce = false
    const okDrain = await engine.embeddings.drainVectorJobs(engine.getConfig().embedding, {
      now: Date.now() + 60_000,
    })
    expect(okDrain.succeeded).toBe(2)
    expect(engine.embeddings.countPendingVectorJobs()).toBe(0)

    // Query with ZERO lexical overlap ("canary") recalls rolloutMem via cosine similarity!
    const res = await engine.search({
      query: 'canary',
      projectId: pid,
      sources: ['memory'],
    })
    expect(res.usedVectorSearch).toBe(true)
    expect(res.hits[0]?.id).toBe(rolloutMem.id)
    expect(res.hits[0]?.vectorScore).toBeCloseTo(1.0, 4)

    // Stale hash guard
    const staleSaved = engine.embeddings.saveEmbeddingIfHashMatches(
      'memory',
      rolloutMem.id,
      computeContentHash('completely different stale text'),
      engine.getConfig().embedding,
      new Float32Array([0, 0, 1]),
    )
    expect(staleSaved).toBe(false)

    // Archiving enqueues a delete vector job and drain removes the stored embedding
    engine.archiveMemory(dbMem.id, pid, 'no longer needed')
    expect(engine.embeddings.countPendingVectorJobs()).toBe(1)
    const delDrain = await engine.drainVectorJobs()
    expect(delDrain.deleted).toBe(1)
    expect(engine.embeddings.countEmbeddedMemories(pid)).toBe(1)
  })

  it('isolates single-project search from sibling projects and rejects secret-containing memories fail-closed', async () => {
    const engine = createTestEngine()
    engine.upsertProject('repo-api', 'API Service', '/repo-api')
    engine.upsertProject('repo-web', 'Web App', '/repo-web')

    const sharedConstraint = engine.writeMemory({
      projectId: 'repo-api',
      category: 'CONSTRAINTS',
      content: 'All public REST endpoints require X-Tenant-Id header in UUIDv4 format.',
      importance: 90,
    }).memory

    engine.writeMemory({
      projectId: 'repo-api',
      category: 'PROJECT_RULES',
      content: 'Internal API service lint rule: disable default exports.',
      importance: 80,
    })

    expect(() =>
      engine.writeMemory({
        projectId: 'repo-api',
        category: 'CONSTRAINTS',
        content: 'Staging token header uses sk-prodsecret1234567890abcdef for smoke tests.',
        importance: 95,
      }),
    ).toThrow(/secret|credential/i)

    // Scoped search on repo-web stays strictly isolated
    const scopedSearch = await engine.search({
      query: 'Tenant-Id header',
      projectId: 'repo-web',
      sources: ['memory'],
    })
    expect(scopedSearch.hits.some(h => h.id === sharedConstraint.id)).toBe(false)

    // Cross-project search via allProjects=true still finds repo-api constraints cleanly
    const crossSearch = await engine.search({
      query: 'Tenant-Id header',
      projectId: 'repo-web',
      allProjects: true,
      sources: ['memory'],
    })
    expect(crossSearch.hits.some(h => h.id === sharedConstraint.id && h.projectName === 'API Service')).toBe(true)
  })

  it('suppresses context-visible memories by default and increments retrieval_count only when recordRetrieval=true', async () => {
    const engine = createTestEngine()
    const pid = 'proj-suppress'
    const sid = 'sess-1'
    engine.upsertProject(pid, 'Suppress', '/suppress')

    const m = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Never run database migrations automatically during Docker container startup.',
      importance: 85,
    }).memory

    engine.updateSessionState(sid, pid, false, { injectedMemoryIds: [m.id] })

    const suppressed = await engine.search({
      query: 'Docker container migrations',
      projectId: pid,
      sessionId: sid,
      sources: ['memory'],
    })
    expect(suppressed.hits.length).toBe(0)
    expect(suppressed.suppressedCount).toBe(1)

    const uiBrowse = await engine.search({
      query: 'Docker container migrations',
      projectId: pid,
      sessionId: sid,
      sources: ['memory'],
      includeVisible: true,
      recordRetrieval: false,
    })
    expect(uiBrowse.hits[0]?.id).toBe(m.id)
    expect(engine.getMemory(m.id)?.retrievalCount).toBe(0)

    const toolSearch = await engine.search({
      query: 'Docker container migrations',
      projectId: pid,
      sessionId: sid,
      sources: ['memory'],
      includeVisible: true,
      recordRetrieval: true,
    })
    expect(toolSearch.hits[0]?.id).toBe(m.id)
    expect(engine.getMemory(m.id)?.retrievalCount).toBe(1)
  })

  it('calibrates anisotropic high-floor embeddings (e.g. Gemini) to suppress unrelated noise while recalling true semantic matches', async () => {
    // Build unit vectors clustered in a narrow cone (all unrelated pairs ~0.55 cosine, true match ~0.85)
    function makeConeVec(baseWeight: number, topicIndex: number): number[] {
      const vec = new Array<number>(16).fill(0)
      vec[0] = baseWeight
      vec[1 + (topicIndex % 15)] = Math.sqrt(Math.max(0, 1 - baseWeight * baseWeight))
      return vec
    }

    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        let vec = makeConeVec(0.74, index + 2)
        if (lower.includes('secrets vault') || lower.includes('vault service') || lower.includes('\u5bc6\u94a5\u7ba1\u7406')) {
          vec = makeConeVec(0.74, 1) // Same topic direction (cosine ~1.0 with topic 1, ~0.55 with others)
        } else if (lower.includes('\u665a\u996d\u5403\u4ec0\u4e48')) {
          vec = makeConeVec(0.74, 14) // Distinct topic direction (~0.55 with all stored items)
        } else {
          const m = /topic-(\d+)/.exec(lower)
          if (m) vec = makeConeVec(0.74, Number(m[1]) + 2)
        }
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.gemini.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'gemini-embedding-2',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    const pid = 'proj-anisotropic'
    engine.upsertProject(pid, 'Anisotropic', '/anisotropic')

    // Seed 10 unrelated episodes + 1 Secrets Vault episode so corpus >= 8 activates adaptive calibration
    for (let i = 0; i < 10; i++) {
      engine.recordEpisode({
        sessionId: `s-unrel-${i}`,
        projectId: pid,
        sourceHarness: 'agy',
        startSeq: 1,
        endSeq: 2,
        importance: 70,
        title: `Unrelated topic-${i} maintenance task`,
        summary: `Routine maintenance summary for topic-${i} without overlap.`,
      })
    }
    const targetEp = engine.recordEpisode({
      sessionId: 's-vault',
      projectId: pid,
      sourceHarness: 'agy',
      startSeq: 1,
      endSeq: 4,
      importance: 80,
      title: 'Deploy self-hosted Secrets Vault',
      summary: 'Configured Secrets Vault on vault-host with vault-cli wrapper.',
    })

    const drain = await engine.drainVectorJobs()
    expect(drain.succeeded).toBe(11)

    // 1. Completely unrelated query: even though raw cosine is ~0.55 across all episodes,
    //    adaptive calibration suppresses every noise hit well below threshold!
    const unrelRes = await engine.search({
      query: '\u4eca\u5929\u665a\u996d\u5403\u4ec0\u4e48\u597d\uff0c\u63a8\u8350\u4e24\u4e2a\u5bb6\u5e38\u83dc',
      projectId: pid,
      sources: ['episode'],
      limit: 3,
    })
    expect(unrelRes.usedVectorSearch).toBe(true)
    expect(unrelRes.hits.every(h => h.score < 0.42)).toBe(true)

    // 2. Cross-lingual semantic query with ZERO lexical overlap recalls Secrets Vault episode cleanly!
    const relRes = await engine.search({
      query: '\u600e\u4e48\u628a\u51ed\u8bc1\u653e\u8fdb\u5bc6\u94a5\u7ba1\u7406\u5de5\u5177\u91cc',
      projectId: pid,
      sources: ['episode'],
      limit: 3,
    })
    expect(relRes.usedVectorSearch).toBe(true)
    expect(relRes.hits[0]?.id).toBe(targetEp.id)
    expect(relRes.hits[0]!.score).toBeGreaterThanOrEqual(0.42)
    expect(relRes.hits[0]!.vectorScore).toBeGreaterThan(0.9)
  })

  it('supports native Gemini embedding protocol (:embedContent / :batchEmbedContents, x-goog-api-key, task prefixes & reindex)', async () => {
    // Endpoint resolution handles bare host, /v1, /v1/embeddings, /v1beta, and models/ prefix
    expect(resolveGeminiEmbedEndpoint('https://generativelanguage.googleapis.com', 'gemini-embedding-2', false)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent',
    )
    expect(resolveGeminiEmbedEndpoint('http://198.51.100.10:8080/v1', 'models/gemini-embedding-2', true)).toBe(
      'http://198.51.100.10:8080/v1beta/models/gemini-embedding-2:batchEmbedContents',
    )
    expect(resolveGeminiEmbedEndpoint('http://198.51.100.10:8080/v1/embeddings', 'gemini-embedding-001', false)).toBe(
      'http://198.51.100.10:8080/v1beta/models/gemini-embedding-001:embedContent',
    )

    const recordedCalls: Array<{ url: string; apiKeyHeader: string | undefined; body: Record<string, unknown> }> = []
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      recordedCalls.push({ url, apiKeyHeader: headers['x-goog-api-key'], body })

      if (url.endsWith(':batchEmbedContents')) {
        const reqs = (body['requests'] as Array<{ content: { parts: Array<{ text: string }> } }>) ?? []
        const embeddings = reqs.map(r => {
          const t = r.content.parts[0]!.text.toLowerCase()
          const values = t.includes('vault service') || t.includes('secrets') ? [1, 0, 0] : [0, 1, 0]
          return { values }
        })
        return {
          ok: true,
          status: 200,
          json: async () => ({ embeddings }),
          text: async () => JSON.stringify({ embeddings }),
        }
      }

      const text = ((body['content'] as { parts: Array<{ text: string }> })?.parts?.[0]?.text ?? '').toLowerCase()
      const values = text.includes('vault') || text.includes('secrets') ? [1, 0, 0] : [0, 0, 1]
      return {
        ok: true,
        status: 200,
        json: async () => ({ embedding: { values } }),
        text: async () => JSON.stringify({ embedding: { values } }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'gemini',
          endpoint: 'http://mock-gemini.local:8080/v1',
          apiKey: 'gem-secret-test',
          model: 'gemini-embedding-2',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    // 1. Connectivity test uses :embedContent + x-goog-api-key + Gemini 2 query task prefix
    const conn = await engine.testEmbeddingSettings()
    expect(conn.ok).toBe(true)
    expect(conn.dims).toBe(3)
    expect(conn.message).toContain('Gemini native + task prefix')
    expect(recordedCalls[0]?.url).toBe(
      'http://mock-gemini.local:8080/v1beta/models/gemini-embedding-2:embedContent',
    )
    expect(recordedCalls[0]?.apiKeyHeader).toBe('gem-secret-test')
    expect(recordedCalls[0]?.body['taskType']).toBe('RETRIEVAL_QUERY')
    expect(
      ((recordedCalls[0]?.body['content'] as { parts: Array<{ text: string }> }).parts[0]!.text),
    ).toContain('task: search result | query:')

    // 2. Reindex covers memory + episode in a single :batchEmbedContents call with title/text prefixes
    const pid = 'proj-gem'
    engine.upsertProject(pid, 'Gem', '/gem')
    await engine.updateSettings({ embedding: { provider: 'off' } })
    engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Primary gateway runs on port 8080.',
      importance: 75,
    })
    const ep = engine.recordEpisode({
      sessionId: 'sess-gem',
      projectId: pid,
      sourceHarness: 'agy',
      startSeq: 1,
      endSeq: 2,
      title: 'Vault Service deployment',
      summary: 'Deployed self-hosted secrets manager on vault-host.',
      importance: 85,
    })
    await engine.updateSettings({
      embedding: {
        provider: 'gemini',
        endpoint: 'http://mock-gemini.local:8080/v1',
        apiKey: 'gem-secret-test',
        model: 'gemini-embedding-2',
      },
    })

    recordedCalls.length = 0
    const reindex = await engine.reindexProjectEmbeddings(pid)
    expect(reindex.total).toBe(2)
    expect(reindex.embedded).toBe(2)
    expect(reindex.failed).toBe(0)
    expect(recordedCalls).toHaveLength(1)
    expect(recordedCalls[0]?.url).toBe(
      'http://mock-gemini.local:8080/v1beta/models/gemini-embedding-2:batchEmbedContents',
    )
    const batchReqs = recordedCalls[0]?.body['requests'] as Array<{
      taskType: string
      title?: string
      content: { parts: Array<{ text: string }> }
    }>
    expect(batchReqs).toHaveLength(2)
    expect(batchReqs.every(r => r.taskType === 'RETRIEVAL_DOCUMENT')).toBe(true)
    expect(batchReqs[0]?.content.parts[0]!.text).toMatch(/^title: CONFIG_VALUES \| text: /)
    expect(batchReqs[1]?.content.parts[0]!.text).toMatch(/^title: Vault Service deployment \| text: /)

    // 3. Asymmetric search uses :embedContent + task: search result | query: and recalls Vault Service episode!
    recordedCalls.length = 0
    const search = await engine.search({
      query: 'secrets vault setup',
      projectId: pid,
      sources: ['memory', 'episode'],
    })
    expect(search.usedVectorSearch).toBe(true)
    expect(search.hits[0]?.source).toBe('episode')
    expect(search.hits[0]?.id).toBe(ep.id)
    expect(recordedCalls[0]?.url).toBe(
      'http://mock-gemini.local:8080/v1beta/models/gemini-embedding-2:embedContent',
    )
    expect(
      ((recordedCalls[0]?.body['content'] as { parts: Array<{ text: string }> }).parts[0]!.text),
    ).toBe('task: search result | query: secrets vault setup')

    // 4. Legacy gemini-embedding-001 uses native JSON title + taskType WITHOUT Gemini 2 text prefix
    recordedCalls.length = 0
    await engine.embeddings.embedItems(
      [{ text: 'Legacy doc body', title: 'Legacy Title' }],
      {
        provider: 'gemini',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-embedding-001',
        apiKey: 'gem-legacy-key',
        apiKeyEnv: 'GEMINI_API_KEY',
        timeoutMs: 3000,
      },
      { purpose: 'document' },
    )
    expect(recordedCalls[0]?.body['taskType']).toBe('RETRIEVAL_DOCUMENT')
    expect(recordedCalls[0]?.body['title']).toBe('Legacy Title')
    expect(
      ((recordedCalls[0]?.body['content'] as { parts: Array<{ text: string }> }).parts[0]!.text),
    ).toBe('Legacy doc body')
  })

  it('defaults to memory + episode sources and only searches session_highlights when explicitly requested', async () => {
    expect(DEFAULT_SEARCH_SOURCES).toEqual(['memory', 'episode'])
    const engine = createTestEngine()
    const pid = 'proj-default-sources'
    engine.upsertProject(pid, 'DefaultSources', '/default-sources')

    const mem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Relay gateway port 8080 forwards embedding calls to Gemini v1beta.',
      importance: 85,
    }).memory
    const ep = engine.recordEpisode({
      sessionId: 'sess-prev',
      projectId: pid,
      sourceHarness: 'agy',
      startSeq: 1,
      endSeq: 2,
      title: 'Relay gateway 8080 setup',
      summary: 'Configured relay gateway port 8080 for embedding calls.',
      importance: 80,
    })
    engine.recordSessionHighlight(
      'sess-prev',
      pid,
      1,
      'assistant',
      'Verbatim reply: relay gateway port 8080 relay gateway port 8080 tested and confirmed working with curl.',
      'agy',
    )

    // 1. Default search (sources omitted) queries memory + episode, excluding session_highlights
    const defaultRes = await engine.search({
      query: 'relay gateway port 8080',
      projectId: pid,
      sessionId: 'sess-current',
      limit: 10,
    })
    expect(defaultRes.hits.some(h => h.source === 'memory' && h.id === mem.id)).toBe(true)
    expect(defaultRes.hits.some(h => h.source === 'episode' && h.id === ep.id)).toBe(true)
    expect(defaultRes.hits.some(h => h.source === 'session')).toBe(false)

    // 2. Explicit sources: ['session'] recalls verbatim session_highlights
    const sessionOnlyRes = await engine.search({
      query: 'relay gateway port 8080',
      projectId: pid,
      sessionId: 'sess-current',
      sources: ['session'],
      limit: 10,
    })
    expect(sessionOnlyRes.hits.length).toBeGreaterThan(0)
    expect(sessionOnlyRes.hits.every(h => h.source === 'session')).toBe(true)
    expect(sessionOnlyRes.hits[0]?.content).toContain('Verbatim reply: relay gateway port 8080')

    // 3. Explicit combined sources: ['memory', 'session'] returns both
    const combinedRes = await engine.search({
      query: 'relay gateway port 8080',
      projectId: pid,
      sessionId: 'sess-current',
      sources: ['memory', 'session'],
      limit: 10,
    })
    expect(combinedRes.hits.some(h => h.source === 'memory' && h.id === mem.id)).toBe(true)
    expect(combinedRes.hits.some(h => h.source === 'session')).toBe(true)
  })

  it('supports cross-project search via allProjects=true and projectId="*" with projectName provenance', async () => {
    const engine = createTestEngine()
    engine.upsertProject('proj-alpha', 'AlphaLab', '/alpha')
    engine.upsertProject('proj-beta', 'BetaTools', '/beta')

    const globalMem = engine.writeMemory({
      projectId: GLOBAL_PROJECT_ID,
      scope: 'global',
      category: 'USER_PROFILE',
      content: 'Always keep GPU quota checks fast-fail before provisioning.',
      importance: 90,
    }).memory
    const alphaMem = engine.writeMemory({
      projectId: 'proj-alpha',
      category: 'CONSTRAINTS',
      content: 'Remote GPU runner uses fast-fail probing with GPU_ASSIGN_RETRIES=1.',
      importance: 85,
    }).memory
    const betaEp = engine.recordEpisode({
      sessionId: 'sess-beta',
      projectId: 'proj-beta',
      sourceHarness: 'agy',
      startSeq: 0,
      endSeq: 2,
      title: 'Remote GPU runner quota benchmark',
      summary: 'Benchmarked remote GPU runner allocation latency across compute tiers.',
      importance: 80,
    })
    engine.recordSessionHighlight(
      'sess-beta',
      'proj-beta',
      1,
      'assistant',
      'Confirmed remote GPU runner binary works from local PATH.',
      'agy',
    )

    // Global-only search without allProjects only sees __global__
    const scopedGlobal = await engine.search({
      query: 'Remote GPU runner',
      projectId: GLOBAL_PROJECT_ID,
      sources: ['memory', 'episode'],
    })
    expect(scopedGlobal.hits.some(h => h.source === 'memory' && h.id === alphaMem.id)).toBe(false)
    expect(scopedGlobal.hits.some(h => h.source === 'episode' && h.id === betaEp.id)).toBe(false)

    // Cross-project search via allProjects: true finds memories & episodes across projects
    const crossRes = await engine.search({
      query: 'Remote GPU runner',
      projectId: GLOBAL_PROJECT_ID,
      allProjects: true,
      sources: ['memory', 'episode'],
      limit: 10,
    })
    const memHit = crossRes.hits.find(h => h.source === 'memory' && h.id === alphaMem.id)
    const epHit = crossRes.hits.find(h => h.source === 'episode' && h.id === betaEp.id)
    expect(memHit?.projectName).toBe('AlphaLab')
    expect(epHit?.projectName).toBe('BetaTools')

    // Wildcard projectId: "*" also activates cross-project search (including session highlights when requested)
    const wildcardRes = await engine.search({
      query: 'Remote GPU runner',
      projectId: ALL_PROJECTS_SCOPE,
      sources: ['memory', 'session'],
      limit: 10,
    })
    expect(wildcardRes.hits.some(h => h.source === 'memory' && h.id === alphaMem.id)).toBe(true)
    expect(wildcardRes.hits.some(h => h.source === 'session' && h.projectName === 'BetaTools')).toBe(true)

    // Context-visible global memory stays suppressed when includeVisible=false
    engine.updateSessionState('sess-global-check', GLOBAL_PROJECT_ID, false, {
      injectedMemoryIds: [globalMem.id],
    })
    const suppressedCross = await engine.search({
      query: 'GPU quota fast-fail',
      projectId: GLOBAL_PROJECT_ID,
      allProjects: true,
      sessionId: 'sess-global-check',
      sources: ['memory'],
    })
    expect(suppressedCross.hits.some(h => h.id === globalMem.id)).toBe(false)
    expect(suppressedCross.suppressedCount).toBe(1)
  })

  it('suppresses same-session self-echo memories/episodes and excludeKeys while allowing post-compaction or includeVisible recall', async () => {
    const engine = createTestEngine()
    const pid = 'proj-echo'
    engine.upsertProject(pid, 'EchoProj', '/echo')

    const priorMem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Quantum telemetry router uses ring buffer size 4096 in prior session.',
      importance: 85,
      sourceSessionId: 'sess-old',
    }).memory
    const sameMem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Quantum telemetry router buffer audit discovered live spike in current session.',
      importance: 90,
      sourceSessionId: 'sess-live',
    }).memory
    const priorEp = engine.recordEpisode({
      sessionId: 'sess-old',
      projectId: pid,
      startSeq: 0,
      endSeq: 2,
      importance: 80,
      title: 'Prior quantum telemetry router tuning',
      summary: 'Tuned quantum telemetry router ring buffer defaults.',
    })
    const sameEp = engine.recordEpisode({
      sessionId: 'sess-live',
      projectId: pid,
      startSeq: 0,
      endSeq: 2,
      importance: 90,
      title: 'Live quantum telemetry router audit',
      summary: 'Audited quantum telemetry router in current session.',
    })

    // 1. Normal session suppresses same-session memory & episode self-echoes
    const res = await engine.search({
      query: 'quantum telemetry router',
      projectId: pid,
      sessionId: 'sess-live',
      sources: ['memory', 'episode'],
      includeVisible: false,
      limit: 10,
    })
    expect(res.hits.some(h => h.source === 'memory' && h.id === sameMem.id)).toBe(false)
    expect(res.hits.some(h => h.source === 'episode' && h.id === sameEp.id)).toBe(false)
    expect(res.hits.some(h => h.source === 'memory' && h.id === priorMem.id)).toBe(true)
    expect(res.hits.some(h => h.source === 'episode' && h.id === priorEp.id)).toBe(true)
    expect(res.suppressedCount).toBe(2)

    // 2. excludeKeys suppresses previously hinted items without blocking normal ctx_search
    const dedupRes = await engine.search({
      query: 'quantum telemetry router',
      projectId: pid,
      sessionId: 'sess-live',
      sources: ['memory', 'episode'],
      includeVisible: false,
      excludeKeys: [`memory:${priorMem.id}`, `episode:${priorEp.id}`],
      limit: 10,
    })
    expect(dedupRes.hits).toHaveLength(0)
    expect(dedupRes.suppressedCount).toBe(4)

    // 3. Post-compaction (sessionVisibleSinceMs in the future) re-enables pre-compaction same-session records
    const postCompactionRes = await engine.search({
      query: 'quantum telemetry router',
      projectId: pid,
      sessionId: 'sess-live',
      sources: ['memory', 'episode'],
      includeVisible: false,
      sessionVisibleSinceMs: Date.now() + 60_000,
      limit: 10,
    })
    expect(postCompactionRes.hits.some(h => h.source === 'memory' && h.id === sameMem.id)).toBe(true)
    expect(postCompactionRes.hits.some(h => h.source === 'episode' && h.id === sameEp.id)).toBe(true)

    // 4. Explicit includeVisible: true returns same-session and excluded keys
    const visibleRes = await engine.search({
      query: 'quantum telemetry router',
      projectId: pid,
      sessionId: 'sess-live',
      sources: ['memory', 'episode'],
      includeVisible: true,
      excludeKeys: [`memory:${priorMem.id}`],
      limit: 10,
    })
    expect(visibleRes.hits.some(h => h.source === 'memory' && h.id === sameMem.id)).toBe(true)
    expect(visibleRes.hits.some(h => h.source === 'memory' && h.id === priorMem.id)).toBe(true)
  })

  it('sanitizes attachment/temp/Downloads paths, UI mentions, shell prompts, and pure JSON dumps while preserving Desktop source paths', () => {
    expect(sanitizeAutoSearchPrompt('/Users/demo/Downloads/proxy-2026-12-08-130836.db')).toBe('')
    expect(
      sanitizeAutoSearchPrompt(
        '/Users/demo/Downloads/incident-flow.jpg /plan Build an alert bot for incident milestones',
      ),
    ).toBe('Build an alert bot for incident milestones')
    expect(
      sanitizeAutoSearchPrompt(
        '@[Quote] @[conversation:"Memory Usage Audit"] Why is AppShell memory footprint high?',
      ),
    ).toBe('Memory Usage Audit Why is AppShell memory footprint high?')
    expect(
      sanitizeAutoSearchPrompt(
        'user@HOST-01 ~ python C:\\Users\\Admin\\AppData\\Local\\Temp\\trace.py burst',
      ),
    ).toBe('python burst')
    // Desktop source code paths MUST NEVER be stripped (user codebases live in ~/Desktop/dev/...)
    expect(
      sanitizeAutoSearchPrompt('Fix null check in /Users/demo/Desktop/dev/app/src/main.ts'),
    ).toBe('Fix null check in /Users/demo/Desktop/dev/app/src/main.ts')
    expect(
      sanitizeAutoSearchPrompt('Inspect ~/Desktop/dev/magic-memory/packages/core/src/search/unified-search.ts'),
    ).toContain('~/Desktop/dev/magic-memory/packages/core/src/search/unified-search.ts')
    // Attachments (.png/.zip/.log) and /tmp/ paths ARE stripped
    expect(
      sanitizeAutoSearchPrompt('See /Users/demo/Desktop/dev/app/shot.png and /tmp/run.txt why did auth fail?'),
    ).toBe('See and why did auth fail?')
    expect(sanitizeAutoSearchPrompt('/private/tmp/bundle.zip')).toBe('')
    // Pure JSON / structured dumps are skipped, while real questions pasting a JSON snippet or diff stay intact
    expect(sanitizeAutoSearchPrompt('{"timeout": 5000, "retries": [1, 2, 3]}')).toBe('')
    expect(sanitizeAutoSearchPrompt('[{"id": 1, "ok": true}, {"id": 2, "ok": false}]')).toBe('')
    expect(
      sanitizeAutoSearchPrompt('Why does {"timeout": 5000} fail in /Users/demo/Desktop/dev/app/src/main.ts?'),
    ).toBe('Why does {"timeout": 5000} fail in /Users/demo/Desktop/dev/app/src/main.ts?')
    // Non-home domain paths (e.g., D:\MediaLab\...) are preserved for domain recall
    expect(
      sanitizeAutoSearchPrompt('Render D:\\MediaLab\\RenderEngine\\scenes\\project.blend with Blender'),
    ).toContain('D:\\MediaLab\\RenderEngine\\scenes\\project.blend')
    // Long pasted outputs are capped to <= 500 chars
    expect(sanitizeAutoSearchPrompt(`Inspect error ${'x'.repeat(1200)}`).length).toBeLessThanOrEqual(500)
  })

  it('rebalances cross-lingual vector fusion above 0.50 without lifting anisotropic noise', async () => {
    // Construct unit vectors in a realistic narrow cone (unrelated cosine ~0.55):
    // base = [0.7416, 0, ...], orthogonal topic axes occupy dims 1..15 (weight = 0.6708).
    // For target query along axis 1 + small orthogonal component on axis 2:
    //   cos(query, target)   ~ 0.55 + 0.45 * 0.384 = 0.723 (mirrors live Gemini defect)
    //   cos(query, distractor) ~ 0.55 + 0.45 * 0.17 = 0.626 (weak anisotropic noise)
    //   cos(query, unrelated)  ~ 0.55
    const base = Math.sqrt(0.55)
    const orth = Math.sqrt(1 - 0.55)
    function makeAxisVec(axis: number): number[] {
      const vec = new Array<number>(16).fill(0)
      vec[0] = base
      vec[1 + (axis % 15)] = orth
      return vec
    }
    function makeBlendedVec(primaryAxis: number, secondaryAxis: number, cosineOnPrimaryOrth: number): number[] {
      const vec = new Array<number>(16).fill(0)
      vec[0] = base
      vec[1 + (primaryAxis % 15)] = orth * cosineOnPrimaryOrth
      vec[1 + (secondaryAxis % 15)] = orth * Math.sqrt(Math.max(0, 1 - cosineOnPrimaryOrth * cosineOnPrimaryOrth))
      return vec
    }

    const queryText = '\u6765\u4e00\u4e2a\u6d4b\u4e0a\u4f20\u4e0b\u8f7d\u901f\u5ea6\u7684\u529f\u80fd\u3002\u7ed9\u4e00\u4e2a\u65b9\u6848'
    const unrelatedQuery = '\u4eca\u5929\u5929\u6c14\u600e\u4e48\u6837\u9002\u5408\u53bb\u6563\u6b65\u5417'

    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        let vec = makeAxisVec(index + 3)
        if (text === queryText) {
          vec = makeAxisVec(0)
        } else if (text === unrelatedQuery) {
          vec = makeAxisVec(14)
        } else if (lower.includes('bandwidth probe')) {
          // Exact ~0.723 raw cosine with queryText (0.55 + 0.45 * 0.3844 = 0.723)
          vec = makeBlendedVec(0, 1, 0.3844)
        } else if (lower.includes('weak anisotropic distractor')) {
          // Weak ~0.625 raw cosine with queryText (just above floor -> low calibratedVector)
          vec = makeBlendedVec(0, 2, 0.167)
        } else {
          const m = /filler-item-(\d+)/.exec(lower)
          if (m) vec = makeAxisVec(3 + (Number(m[1]) % 10))
        }
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'mock-anisotropic-16d',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    const pid = 'proj-xlingual'
    engine.upsertProject(pid, 'XLingual', '/xlingual')

    for (let i = 0; i < 9; i++) {
      engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: `Unrelated repository note filler-item-${i} describing packaging pipeline.`,
        importance: 75,
      })
    }
    const targetMem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Bandwidth probe measures HTTP upload and download throughput across relay nodes.',
      importance: 80,
    }).memory
    const weakDistractor = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Weak anisotropic distractor about unrelated TLS handshake buffering.',
      importance: 80,
    }).memory

    const drain = await engine.drainVectorJobs()
    expect(drain.succeeded).toBe(11)

    // 1. Cross-lingual CJK query against English doc with vec~0.723 & bm25=0 clears 0.50 cleanly
    const res = await engine.search({
      query: queryText,
      projectId: pid,
      sources: ['memory'],
      limit: 5,
    })
    expect(res.usedVectorSearch).toBe(true)
    expect(res.hits[0]?.id).toBe(targetMem.id)
    expect(res.hits[0]!.bm25Score).toBe(0)
    expect(res.hits[0]!.lexicalScore).toBeLessThan(0.05)
    expect(res.hits[0]!.vectorScore!).toBeCloseTo(0.723, 2)
    expect(res.hits[0]!.score).toBeGreaterThanOrEqual(0.55)

    // Weak anisotropic distractor must remain well below 0.50
    const weakHit = res.hits.find(h => h.id === weakDistractor.id)
    if (weakHit) {
      expect(weakHit.score).toBeLessThan(0.40)
    }

    // 2. Unrelated CJK query must still yield zero noise hits >= 0.42
    const noiseRes = await engine.search({
      query: unrelatedQuery,
      projectId: pid,
      sources: ['memory'],
      limit: 5,
    })
    expect(noiseRes.hits.every(h => h.score < 0.42)).toBe(true)
  })

  it('dampens low-IDF platform-token and sparse-Latin collisions so stronger semantic hits rank #1', async () => {
    const base = Math.sqrt(0.55)
    const orth = Math.sqrt(1 - 0.55)
    function makeAxisVec(axis: number): number[] {
      const vec = new Array<number>(16).fill(0)
      vec[0] = base
      vec[1 + (axis % 15)] = orth
      return vec
    }
    function makeBlendedVec(primaryAxis: number, secondaryAxis: number, cosineOnPrimaryOrth: number): number[] {
      const vec = new Array<number>(16).fill(0)
      vec[0] = base
      vec[1 + (primaryAxis % 15)] = orth * cosineOnPrimaryOrth
      vec[1 + (secondaryAxis % 15)] = orth * Math.sqrt(Math.max(0, 1 - cosineOnPrimaryOrth * cosineOnPrimaryOrth))
      return vec
    }

    const mixedQuery = 'Mac->Windows\u80fd\u770b\u5230\u4fe9\u9f20\u6807'
    const ubiqQuery = 'Windows Mac'

    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        let vec = makeAxisVec(index + 4)
        if (text === mixedQuery || text === ubiqQuery) {
          vec = makeAxisVec(0)
        } else if (lower.includes('dxgi cursor plane')) {
          // Stronger semantic hit (~0.715 raw cosine -> cal ~0.65)
          vec = makeBlendedVec(0, 1, 0.367)
        } else if (lower.includes('windows-habit mode')) {
          // Off-topic shortcut collision (~0.660 raw cosine -> weak cal ~0.31)
          vec = makeBlendedVec(0, 2, 0.244)
        } else if (lower.includes('zero-vector mac windows')) {
          // Unrelated vector (~0.55 raw cosine -> cal = 0) despite matching both platform tokens
          vec = makeAxisVec(12)
        } else {
          const m = /platform-filler-(\d+)/.exec(lower)
          if (m) vec = makeAxisVec(3 + (Number(m[1]) % 9))
        }
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'mock-idf-16d',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    const pid = 'proj-idf'
    engine.upsertProject(pid, 'DesktopBridge', '/desktop-bridge')

    // Seed 8 project docs where 4+ mention Mac & Windows (>30% DF ubiquitous tokens)
    for (let i = 0; i < 4; i++) {
      engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: `Platform-filler-${i}: Mac and Windows tray build uses Cargo release profiles.`,
        importance: 75,
      })
    }
    for (let i = 4; i < 8; i++) {
      engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: `Platform-filler-${i}: Generic audio codec resampling runs at 48kHz.`,
        importance: 70,
      })
    }

    const offTopicShortcut = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'In Windows-habit mode, Left Ctrl maps to Mac Cmd while Mac and Windows keep Right Ctrl.',
      importance: 80,
    }).memory
    const trueCursorHit = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Windows DXGI cursor plane polling avoids duplicate pointer rendering across displays.',
      importance: 80,
    }).memory
    const weakCollision = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Zero-vector Mac Windows packaging checklist verifies Mac and Windows zip checksums.',
      importance: 80,
    }).memory

    const drain = await engine.drainVectorJobs()
    expect(drain.succeeded).toBe(11)

    // 1. Mixed CJK + <=2 Latin query ("Mac->Windows..."): cursor hit beats off-topic shortcut hit!
    const mixedRes = await engine.search({
      query: mixedQuery,
      projectId: pid,
      sources: ['memory'],
      limit: 10,
    })
    expect(mixedRes.usedVectorSearch).toBe(true)
    expect(mixedRes.hits[0]?.id).toBe(trueCursorHit.id)
    expect(mixedRes.hits[0]!.score).toBeGreaterThanOrEqual(0.50)

    const offTopicHit = mixedRes.hits.find(h => h.id === offTopicShortcut.id)
    expect(offTopicHit).toBeDefined()
    expect(offTopicHit!.bm25Score).toBeGreaterThan(mixedRes.hits[0]!.bm25Score)
    expect(offTopicHit!.score).toBeLessThan(0.50)
    expect(offTopicHit!.score).toBeLessThan(mixedRes.hits[0]!.score)

    const zeroVecHit = mixedRes.hits.find(h => h.id === weakCollision.id)
    if (zeroVecHit) {
      expect(zeroVecHit.score).toBeLessThan(0.30)
    }

    // 2. Pure-Latin ubiquitous-token query ("Windows Mac", both >30% DF): weak-vector collisions stay < 0.50
    const ubiqRes = await engine.search({
      query: ubiqQuery,
      projectId: pid,
      sources: ['memory'],
      limit: 10,
    })
    expect(ubiqRes.hits[0]?.id).toBe(trueCursorHit.id)
    const ubiqWeak = ubiqRes.hits.find(h => h.id === weakCollision.id)
    if (ubiqWeak) {
      expect(ubiqWeak.score).toBeLessThan(0.30)
    }
  })

  it('suppresses semantic baseline near-duplicates (>= 0.88 cosine in same project + category) using local SQLite embeddings', async () => {
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const lower = text.toLowerCase()
        let vec = [0, 0, 1, 0]
        if (lower.includes('canonical release checklist') || lower.includes('release checklist')) {
          vec = [1, 0, 0, 0]
        } else if (lower.includes('duplicate release workflow')) {
          // Cosine with [1, 0, 0, 0] = 0.92 >= 0.88
          vec = [0.92, Math.sqrt(1 - 0.92 * 0.92), 0, 0]
        } else if (lower.includes('constraint release rule')) {
          // High cosine 0.95 but different category (CONSTRAINTS) -> must NOT be suppressed
          vec = [0.95, 0, Math.sqrt(1 - 0.95 * 0.95), 0]
        } else if (lower.includes('distinct release notes')) {
          // Cosine with [1, 0, 0, 0] = 0.70 < 0.88 -> must NOT be suppressed
          vec = [0.70, 0, 0, Math.sqrt(1 - 0.70 * 0.70)]
        }
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'mock-dedup-4d',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    const pid = 'proj-sem-dedup'
    const sid = 'sess-sem-dedup'
    engine.upsertProject(pid, 'SemDedup', '/sem-dedup')

    const baselineRule = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Canonical release checklist: run cargo clippy, cargo test, and ASCII scan before tagging.',
      importance: 90,
    }).memory
    const nearDupRule = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Duplicate release workflow: always execute cargo test, clippy, and pure ASCII audit prior to tag.',
      importance: 85,
    }).memory
    const otherCategoryRule = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Constraint release rule: signing certificate must remain local and never committed.',
      importance: 85,
    }).memory
    const distinctRule = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Distinct release notes format groups breaking changes at the top of CHANGELOG.md.',
      importance: 80,
    }).memory

    const drain = await engine.drainVectorJobs()
    expect(drain.succeeded).toBe(4)

    engine.updateSessionState(sid, pid, false, { injectedMemoryIds: [baselineRule.id] })

    // 1. Online vector search with includeVisible=false suppresses both exact baseline ID and >=0.88 semantic duplicate
    const onlineRes = await engine.search({
      query: 'release checklist cargo test',
      projectId: pid,
      sessionId: sid,
      sources: ['memory'],
      includeVisible: false,
      limit: 10,
    })
    expect(onlineRes.hits.some(h => h.id === baselineRule.id)).toBe(false)
    expect(onlineRes.hits.some(h => h.id === nearDupRule.id)).toBe(false)
    expect(onlineRes.hits.some(h => h.id === otherCategoryRule.id)).toBe(true)
    expect(onlineRes.hits.some(h => h.id === distinctRule.id)).toBe(true)
    expect(onlineRes.suppressedCount).toBe(2)

    // 2. includeVisible=true returns baseline and near-duplicate normally
    const visibleRes = await engine.search({
      query: 'release checklist cargo test',
      projectId: pid,
      sessionId: sid,
      sources: ['memory'],
      includeVisible: true,
      limit: 10,
    })
    expect(visibleRes.hits.some(h => h.id === baselineRule.id)).toBe(true)
    expect(visibleRes.hits.some(h => h.id === nearDupRule.id)).toBe(true)

    // 3. Offline fallback (provider=off, zero network calls) STILL suppresses near-duplicate from local memory_embeddings
    await engine.updateSettings({ embedding: { provider: 'off' } })
    const offlineRes = await engine.search({
      query: 'release checklist cargo test',
      projectId: pid,
      sessionId: sid,
      sources: ['memory'],
      includeVisible: false,
      limit: 10,
    })
    expect(offlineRes.usedVectorSearch).toBe(false)
    expect(offlineRes.hits.some(h => h.id === baselineRule.id)).toBe(false)
    expect(offlineRes.hits.some(h => h.id === nearDupRule.id)).toBe(false)
    expect(offlineRes.hits.some(h => h.id === otherCategoryRule.id)).toBe(true)
    expect(offlineRes.hits.some(h => h.id === distinctRule.id)).toBe(true)
    expect(offlineRes.suppressedCount).toBe(2)
  })

  it('applies post-compaction sameSessionBeforeVisiblePenalty and throttles/deduplicates episodes per session', async () => {
    const engine = createTestEngine()
    const pid = 'proj-post-compact'
    const now = Date.now()
    const visibleSinceMs = now + 60_000
    engine.upsertProject(pid, 'PostCompact', '/post-compact')

    const priorMem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Hyperion scheduler ring buffer uses lock-free atomic cursor.',
      importance: 85,
      sourceSessionId: 'sess-prior',
    }).memory
    const samePreMem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Hyperion scheduler ring buffer uses lock-free atomic cursor in pre-compaction turn.',
      importance: 85,
      sourceSessionId: 'sess-current',
    }).memory

    const priorEp = engine.recordEpisode({
      sessionId: 'sess-prior',
      projectId: pid,
      startSeq: 1,
      endSeq: 2,
      importance: 80,
      title: 'Hyperion scheduler benchmark analysis',
      summary: 'Measured Hyperion scheduler ring buffer throughput under load.',
      createdAt: now,
    })
    const samePreEp1 = engine.recordEpisode({
      sessionId: 'sess-current',
      projectId: pid,
      startSeq: 1,
      endSeq: 2,
      importance: 80,
      title: 'Hyperion scheduler lock-free audit',
      summary: 'Audited Hyperion scheduler ring buffer throughput under load.',
      createdAt: now,
    })
    const samePreEp2 = engine.recordEpisode({
      sessionId: 'sess-current',
      projectId: pid,
      startSeq: 3,
      endSeq: 4,
      importance: 78,
      title: 'Hyperion scheduler memory fence review',
      summary: 'Reviewed Hyperion scheduler ring buffer memory barriers.',
      createdAt: now + 1000,
    })
    const samePreEp3 = engine.recordEpisode({
      sessionId: 'sess-current',
      projectId: pid,
      startSeq: 5,
      endSeq: 6,
      importance: 76,
      title: 'Hyperion scheduler batch drain tuning',
      summary: 'Tuned Hyperion scheduler ring buffer batch drain size.',
      createdAt: now + 2000,
    })
    const consecutiveDupTitleEp = engine.recordEpisode({
      sessionId: 'sess-adjacent',
      projectId: pid,
      startSeq: 1,
      endSeq: 2,
      importance: 79,
      title: 'Hyperion scheduler benchmark analysis (part 2)',
      summary: 'Continued Hyperion scheduler ring buffer throughput benchmark.',
      createdAt: now + 3000,
    })
    const distinctOtherEp = engine.recordEpisode({
      sessionId: 'sess-other',
      projectId: pid,
      startSeq: 1,
      endSeq: 2,
      importance: 74,
      title: 'Hyperion scheduler backpressure alerts',
      summary: 'Added Hyperion scheduler ring buffer alert thresholds.',
      createdAt: now + 4000,
    })

    // 1. Without penalty: pre-compaction same-session items retain full score
    const unpenalized = await engine.search({
      query: 'Hyperion scheduler ring buffer',
      projectId: pid,
      sessionId: 'sess-current',
      sessionVisibleSinceMs: visibleSinceMs,
      includeVisible: false,
      sources: ['memory', 'episode'],
      limit: 15,
    })
    const unpenMem = unpenalized.hits.find(h => h.source === 'memory' && h.id === samePreMem.id)!
    const unpenEp = unpenalized.hits.find(h => h.source === 'episode' && h.id === samePreEp1.id)!
    const priorMemScore = unpenalized.hits.find(h => h.source === 'memory' && h.id === priorMem.id)!.score
    const priorEpScore = unpenalized.hits.find(h => h.source === 'episode' && h.id === priorEp.id)!.score

    // 2. With sameSessionBeforeVisiblePenalty=0.15: same-session pre-compaction items drop by 0.15 while prior-session stays untouched
    const penalized = await engine.search({
      query: 'Hyperion scheduler ring buffer',
      projectId: pid,
      sessionId: 'sess-current',
      sessionVisibleSinceMs: visibleSinceMs,
      sameSessionBeforeVisiblePenalty: 0.15,
      includeVisible: false,
      sources: ['memory', 'episode'],
      limit: 15,
    })
    const penMem = penalized.hits.find(h => h.source === 'memory' && h.id === samePreMem.id)!
    const penEp = penalized.hits.find(h => h.source === 'episode' && h.id === samePreEp1.id)!
    const penPriorMem = penalized.hits.find(h => h.source === 'memory' && h.id === priorMem.id)!
    const penPriorEp = penalized.hits.find(h => h.source === 'episode' && h.id === priorEp.id)!
    expect(penMem.score).toBeCloseTo(Math.max(0, unpenMem.score - 0.15), 5)
    expect(penEp.score).toBeCloseTo(Math.max(0, unpenEp.score - 0.15), 5)
    expect(penPriorMem.score).toBeCloseTo(priorMemScore, 5)
    expect(penPriorEp.score).toBeCloseTo(priorEpScore, 5)

    // 3. Large penalty clamps cleanly to 0 (never negative)
    const clamped = await engine.search({
      query: 'Hyperion scheduler ring buffer',
      projectId: pid,
      sessionId: 'sess-current',
      sessionVisibleSinceMs: visibleSinceMs,
      sameSessionBeforeVisiblePenalty: 5.0,
      includeVisible: false,
      sources: ['memory', 'episode'],
      limit: 15,
    })
    expect(clamped.hits.find(h => h.source === 'memory' && h.id === samePreMem.id)!.score).toBe(0)
    expect(clamped.hits.find(h => h.source === 'episode' && h.id === samePreEp1.id)!.score).toBe(0)

    // 4. maxEpisodesPerSession=1 caps episodes per session AND deduplicates consecutive near-identical titles before slicing to limit
    const throttled = await engine.search({
      query: 'Hyperion scheduler ring buffer',
      projectId: pid,
      sessionId: 'sess-current',
      sessionVisibleSinceMs: visibleSinceMs,
      maxEpisodesPerSession: 1,
      includeVisible: false,
      sources: ['memory', 'episode'],
      limit: 5,
    })
    const currentSessEps = throttled.hits.filter(
      h => h.source === 'episode' && h.sessionId === 'sess-current',
    )
    expect(currentSessEps.length).toBeLessThanOrEqual(1)
    expect(
      [samePreEp1.id, samePreEp2.id, samePreEp3.id].filter(id =>
        throttled.hits.some(h => h.source === 'episode' && h.id === id),
      ).length,
    ).toBeLessThanOrEqual(1)
    // Consecutive near-identical title episode from adjacent session is deduplicated in favor of higher-ranked priorEp
    expect(throttled.hits.some(h => h.source === 'episode' && h.id === priorEp.id)).toBe(true)
    expect(throttled.hits.some(h => h.source === 'episode' && h.id === consecutiveDupTitleEp.id)).toBe(false)
    // Distinct other-session episode still gets a slot after throttling frees up limit capacity
    expect(throttled.hits.some(h => h.source === 'episode' && h.id === distinctOtherEp.id)).toBe(true)
  })

  it('enforces minScore floor before limit slicing and forwards new search fields through RPC dispatcher', async () => {
    const engine = createTestEngine()
    const pid = 'proj-min-score'
    const now = Date.now()
    engine.upsertProject(pid, 'MinScore', '/min-score')

    const strongMem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Zephyr telemetry collector listens on port 9411 with gzip batch compression.',
      importance: 90,
    }).memory
    const weakMem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Unrelated backup script also mentions gzip once in an archival comment.',
      importance: 30,
    }).memory

    // Seed two episodes in the same session to verify RPC forwarding of maxEpisodesPerSession
    engine.recordEpisode({
      sessionId: 'sess-rpc',
      projectId: pid,
      startSeq: 1,
      endSeq: 2,
      importance: 85,
      title: 'Zephyr telemetry collector setup',
      summary: 'Configured Zephyr telemetry collector on port 9411 with gzip batching.',
      createdAt: now,
    })
    engine.recordEpisode({
      sessionId: 'sess-rpc',
      projectId: pid,
      startSeq: 3,
      endSeq: 4,
      importance: 82,
      title: 'Zephyr telemetry collector TLS checks',
      summary: 'Verified Zephyr telemetry collector port 9411 gzip health probe.',
      createdAt: now + 1000,
    })

    // 1. Omitting minScore preserves backward-compatible recall (returns both strong and weak matches)
    const unfiltered = await engine.search({
      query: 'Zephyr telemetry collector port 9411 gzip',
      projectId: pid,
      sources: ['memory'],
      limit: 10,
    })
    expect(unfiltered.hits.some(h => h.id === strongMem.id)).toBe(true)
    expect(unfiltered.hits.some(h => h.id === weakMem.id)).toBe(true)
    const strongScore = unfiltered.hits.find(h => h.id === strongMem.id)!.score
    const weakScore = unfiltered.hits.find(h => h.id === weakMem.id)!.score
    expect(strongScore).toBeGreaterThan(weakScore + 0.15)

    // 2. Setting minScore filters out tail noise before slicing to limit
    const cutoff = (strongScore + weakScore) / 2
    const filtered = await engine.search({
      query: 'Zephyr telemetry collector port 9411 gzip',
      projectId: pid,
      sources: ['memory'],
      minScore: cutoff,
      limit: 10,
    })
    expect(filtered.hits.map(h => h.id)).toEqual([strongMem.id])
    expect(filtered.totalCandidates).toBe(1)

    // 3. RPC dispatcher forwards minScore, maxEpisodesPerSession, and sameSessionBeforeVisiblePenalty
    const ac = new AbortController()
    const rpcRes = await dispatchMagicMemoryAction(
      engine,
      'magic-memory/memories.search',
      {
        query: 'Zephyr telemetry collector port 9411 gzip',
        projectId: pid,
        sources: ['memory', 'episode'],
        minScore: cutoff,
        maxEpisodesPerSession: 1,
        sameSessionBeforeVisiblePenalty: 0.05,
        limit: 10,
      },
      ac.signal,
    )
    expect(rpcRes.ok).toBe(true)
    if (rpcRes.ok) {
      const val = rpcRes.value as UnifiedSearchResponse
      expect(val.hits.every(h => h.score >= cutoff)).toBe(true)
      expect(val.hits.some(h => h.source === 'memory' && h.id === weakMem.id)).toBe(false)
      expect(val.hits.filter(h => h.source === 'episode' && h.sessionId === 'sess-rpc')).toHaveLength(1)
    }
  })

  it('satisfies strict Noisy-OR monotonicity across the full (v, t) grid and smooth small-corpus calibration', () => {
    const grid: number[] = []
    for (let i = 0; i <= 20; i++) grid.push(i / 20)

    for (const boost of [0, 0.5, 0.7, 1.0]) {
      for (const v of grid) {
        let prev = -1
        for (const t of grid) {
          const score = computeNoisyOrScore(t, v, boost)
          expect(score).toBeGreaterThanOrEqual(prev - 1e-12)
          expect(score).toBeGreaterThanOrEqual(0)
          expect(score).toBeLessThanOrEqual(1)
          prev = score
        }
      }
      for (const t of grid) {
        let prev = -1
        for (const v of grid) {
          const score = computeNoisyOrScore(t, v, boost)
          expect(score).toBeGreaterThanOrEqual(prev - 1e-12)
          prev = score
        }
      }
    }

    // Offline lexical calibration is strictly monotonic across the full (t, boost) grid
    for (const boost of [0, 0.5, 0.7, 1.0]) {
      let prev = -1
      for (const t of grid) {
        const score = computeOfflineLexicalScore(t, boost)
        expect(score).toBeGreaterThanOrEqual(prev - 1e-12)
        expect(score).toBeGreaterThanOrEqual(0)
        expect(score).toBeLessThanOrEqual(1)
        prev = score
      }
    }
    expect(computeOfflineLexicalScore(0.30, 0.70)).toBeCloseTo(computeNoisyOrScore(0.30, 0, 0.70), 6)
    expect(computeOfflineLexicalScore(0.65, 0.75)).toBeGreaterThan(computeNoisyOrScore(0.65, 0, 0.75) + 0.08)

    // Key analytical operating points: strong cross-lingual passes cleanly, weak anisotropic stays silent
    expect(computeNoisyOrScore(0, 0.70, 0.70)).toBeCloseTo(0.665, 4)
    expect(computeNoisyOrScore(0, 0.70, 0.70)).toBeGreaterThanOrEqual(0.50)
    expect(computeNoisyOrScore(0, 0.18, 0.70)).toBeCloseTo(0.223, 4)
    expect(computeNoisyOrScore(0, 0.18, 0.70)).toBeLessThan(0.40)

    // Smooth small-corpus vector calibration eliminates the 0.219 -> 0.220 jump
    const smallCal = { floor: 0.22, span: 0.78 }
    expect(calibrateVectorScore(0.219, smallCal)).toBe(0)
    expect(calibrateVectorScore(0.220, smallCal)).toBe(0)
    expect(calibrateVectorScore(0.221, smallCal)).toBeLessThan(0.01)
    expect(calibrateVectorScore(1.0, smallCal)).toBeCloseTo(1.0, 6)
  })

  it('applies continuous within-project IDF smoothly in both offline and online modes and separates Auto-Search gate', async () => {
    // Unit-level monotonicity of continuous IDF
    const idfRare = computeTermIdf(1, 50)
    const idfMid = computeTermIdf(10, 50)
    const idfUbiq = computeTermIdf(30, 50)
    expect(idfRare).toBeGreaterThan(idfMid)
    expect(idfMid).toBeGreaterThan(idfUbiq)
    expect(computeContinuousIdfScale([idfRare])).toBeGreaterThan(0.8)
    expect(computeContinuousIdfScale([idfUbiq, idfUbiq])).toBeLessThan(0.30)

    // Offline end-to-end: ubiquitous Mac/Windows tokens decay smoothly while rare DXGI/SQLITE_BUSY stay high
    const engine = createTestEngine()
    const pid = 'proj-offline-idf'
    engine.upsertProject(pid, 'OfflineIdf', '/offline-idf')

    for (let i = 0; i < 6; i++) {
      engine.writeMemory({
        projectId: pid,
        category: 'ARCHITECTURE',
        content: `Cross-platform note ${i}: Mac and Windows tray build uses Cargo release profiles.`,
        importance: 75,
      })
    }
    const rareDxgi = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Windows DXGI cursor plane polling prevents SQLITE_BUSY contention during frame capture.',
      importance: 75,
    }).memory
    const ubiqOnly = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Mac and Windows installer packaging signs Mac and Windows binaries cleanly.',
      importance: 75,
    }).memory

    const ubiqSearch = await engine.search({
      query: 'Mac Windows',
      projectId: pid,
      sources: ['memory'],
      limit: 10,
    })
    expect(ubiqSearch.usedVectorSearch).toBe(false)
    const ubiqHit = ubiqSearch.hits.find(h => h.id === ubiqOnly.id)!
    expect(ubiqHit).toBeDefined()
    expect(ubiqHit.score).toBeLessThan(0.35)

    const rareSearch = await engine.search({
      query: 'DXGI SQLITE_BUSY',
      projectId: pid,
      sources: ['memory'],
      limit: 10,
    })
    expect(rareSearch.hits[0]?.id).toBe(rareDxgi.id)
    expect(rareSearch.hits[0]!.score).toBeGreaterThan(ubiqHit.score + 0.30)

    // evaluateAutoSearchGate separates recall from threshold, session throttling, maxHints, and rerank hook
    const gatedSilent = evaluateAutoSearchGate(ubiqSearch.hits, { scoreThreshold: 0.50, maxHints: 2 })
    expect(gatedSilent.shouldInject).toBe(false)
    expect(gatedSilent.qualifiedHits).toHaveLength(0)

    const gatedPass = evaluateAutoSearchGate(rareSearch.hits, {
      scoreThreshold: 0.50,
      maxHints: 1,
      rerank: list => [...list].reverse(),
    })
    expect(gatedPass.shouldInject).toBe(true)
    expect(gatedPass.qualifiedHits).toHaveLength(1)
  })

  it('prevents drainVectorJobs concurrency race from deleting newly queued jobs after concurrent edit or archive', async () => {
    let onFirstEmbedInFlight: (() => void) | null = null
    let failFireAndForgetCall = false
    let callCount = 0
    const mockFetch: FetchLike = async (_url, init) => {
      callCount += 1
      if (callCount === 1 && onFirstEmbedInFlight) {
        failFireAndForgetCall = true
        onFirstEmbedInFlight()
      } else if (failFireAndForgetCall) {
        // Simulate fire-and-forget embed failing transiently so the newer v2 job stays queued in outbox
        failFireAndForgetCall = false
        return {
          ok: false,
          status: 503,
          statusText: 'Transient Busy',
          json: async () => ({}),
          text: async () => 'busy',
        }
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
      const data = body.input.map((text, index) => {
        const vec = text.toLowerCase().includes('version-two') ? [0, 1, 0] : [1, 0, 0]
        return { index, embedding: vec }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const engine = createTestEngine(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://mock.embed/v1/embeddings',
          apiKey: 'test-key',
          model: 'mock-race-3d',
          timeoutMs: 3000,
        },
      },
      mockFetch,
    )

    const pid = 'proj-race'
    engine.upsertProject(pid, 'RaceProj', '/race')
    await engine.updateSettings({ embedding: { provider: 'off' } })
    const mem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Version-one architecture notes before concurrent update.',
      importance: 80,
    }).memory
    await engine.updateSettings({
      embedding: {
        provider: 'openai-compatible',
        endpoint: 'https://mock.embed/v1/embeddings',
        apiKey: 'test-key',
        model: 'mock-race-3d',
      },
    })
    expect(engine.embeddings.countPendingVectorJobs()).toBe(1)

    // Mutate memory content while the first drain's HTTP request is in flight!
    onFirstEmbedInFlight = () => {
      engine.updateMemory({
        id: mem.id,
        projectId: pid,
        content: 'Version-two architecture notes after concurrent update.',
      })
    }

    const firstDrain = await engine.drainVectorJobs()
    await engine.flushPendingEmbeddings()
    expect(firstDrain.processed).toBe(1)
    expect(firstDrain.succeeded).toBe(0)
    // Newer hash_v2 job MUST survive in vector_index_jobs and stale vector v1 MUST NOT be stored!
    expect(engine.embeddings.countPendingVectorJobs()).toBe(1)
    expect(engine.embeddings.countEmbeddedMemories(pid)).toBe(0)

    // Second drain indexes version-two cleanly
    onFirstEmbedInFlight = null
    const secondDrain = await engine.drainVectorJobs()
    expect(secondDrain.succeeded).toBe(1)
    expect(engine.embeddings.countPendingVectorJobs()).toBe(0)
    expect(engine.embeddings.countEmbeddedMemories(pid)).toBe(1)

    const stored = engine.embeddings.loadEmbeddingsByIds('memory', [mem.id]).get(mem.id)
    expect(stored?.vector[1]).toBeCloseTo(1.0, 5)

    // Also verify concurrent archive (op='delete' with SAME content_hash) during upsert flight is never lost
    await engine.updateSettings({ embedding: { provider: 'off' } })
    const mem2 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Memory archived mid-flight during vector drain.',
      importance: 80,
    }).memory
    await engine.updateSettings({
      embedding: {
        provider: 'openai-compatible',
        endpoint: 'https://mock.embed/v1/embeddings',
        apiKey: 'test-key',
        model: 'mock-race-3d',
      },
    })
    callCount = 0
    onFirstEmbedInFlight = () => {
      engine.archiveMemory(mem2.id, pid, 'archived while embedding in flight')
      failFireAndForgetCall = false
    }
    const archiveRaceDrain = await engine.drainVectorJobs()
    expect(archiveRaceDrain.succeeded).toBe(0)
    expect(engine.embeddings.countPendingVectorJobs()).toBe(1)
    const cleanupDrain = await engine.drainVectorJobs()
    expect(cleanupDrain.deleted).toBe(1)
    expect(engine.embeddings.countPendingVectorJobs()).toBe(0)
    expect(engine.embeddings.loadEmbeddingsByIds('memory', [mem2.id]).size).toBe(0)
  })

  it('preserves CONSTRAINTS and ARCHITECTURE baseline floor quotas even under tight token budgets', () => {
    const engine = createTestEngine()
    const pid = 'proj-tight-budget'
    engine.upsertProject(pid, 'TightBudget', '/tight')

    for (let i = 0; i < 7; i++) {
      engine.writeMemory({
        projectId: pid,
        category: 'PROJECT_RULES',
        content: `Project rule #${i}: ${'verbose coding standard guideline detail '.repeat(6)}`,
        importance: 95 - i,
      })
    }
    const c1 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Constraint 1: zero native C++ addons allowed.',
      importance: 88,
    }).memory
    const c2 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Constraint 2: pure 7-bit ASCII across all TS files.',
      importance: 86,
    }).memory
    const c3 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Constraint 3: never touch production DB in tests.',
      importance: 84,
    }).memory
    const a1 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Architecture 1: SQLite WAL + FTS5 hybrid search core.',
      importance: 92,
    }).memory
    const a2 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Architecture 2: loopback Bearer RPC daemon bridge.',
      importance: 88,
    }).memory

    // Tight budget (220 tokens): big enough for floor items + 1-2 rules, NOT all 7 verbose rules!
    const rendered = renderBaselinePayload({
      displayName: 'TightBudget',
      userProfile: [],
      projectMemories: engine.getBaselineMemories(pid).projectMemories,
      userProfileBudgetTokens: 200,
      baselineBudgetTokens: 220,
    })
    expect(rendered).not.toBeNull()
    for (const floorMem of [c1, c2, c3, a1, a2]) {
      expect(rendered!.includedIds).toContain(floorMem.id)
    }
    // Canonical BASELINE_CATEGORY_ORDER is preserved in rendered text
    const constraintsIdx = rendered!.text.indexOf('### CONSTRAINTS')
    const archIdx = rendered!.text.indexOf('### ARCHITECTURE')
    expect(constraintsIdx).toBeGreaterThan(-1)
    expect(archIdx).toBeGreaterThan(constraintsIdx)
  })

  it('matches scalar cosineSimilarity bit-accurately in WASM SIMD vector slabs across non-16-aligned dims and bloom lexical scorer', () => {
    const engine = createTestEngine()
    const projA = 'proj-simd-a'
    const projB = 'proj-simd-b'
    engine.upsertProject(projA, 'SimdA', '/simd-a')
    engine.upsertProject(projB, 'SimdB', '/simd-b')

    const embCfg = {
      provider: 'openai-compatible' as const,
      endpoint: 'https://mock.embed/v1/embeddings',
      model: 'simd-test-37d',
      apiKey: 'k',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 3000,
    }

    // 37 dims tests both the 16-wide SIMD loop (32 floats) and the 5-float scalar tail
    const dims = 37
    const makeVec = (seed: number): Float32Array => {
      const v = new Float32Array(dims)
      for (let i = 0; i < dims; i++) v[i] = Math.sin(seed * 13.7 + i * 0.41) + 0.25
      return v
    }

    const mA1 = engine.writeMemory({ projectId: projA, category: 'ARCHITECTURE', content: 'WASM SIMD slab item A1' }).memory
    const mA2 = engine.writeMemory({ projectId: projA, category: 'ARCHITECTURE', content: 'WASM SIMD slab item A2' }).memory
    const mB1 = engine.writeMemory({ projectId: projB, category: 'ARCHITECTURE', content: 'WASM SIMD slab item B1' }).memory

    const vA1 = makeVec(1)
    const vA2 = makeVec(2)
    const vB1 = makeVec(3)
    const qVec = makeVec(1.1)

    engine.embeddings.saveEmbeddingIfHashMatches('memory', mA1.id, mA1.contentHash, embCfg, vA1)
    engine.embeddings.saveEmbeddingIfHashMatches('memory', mA2.id, mA2.contentHash, embCfg, vA2)
    engine.embeddings.saveEmbeddingIfHashMatches('memory', mB1.id, mB1.contentHash, embCfg, vB1)

    const slab = engine.embeddings.vectorIndex.getSlab('memory', 'openai-compatible:simd-test-37d')
    expect(slab.count).toBe(3)
    expect(slab.dims).toBe(dims)

    const qUnit = unitNormalizeVector(qVec)
    const allScores = slab.scoreAll(qUnit)
    expect(allScores[slab.idToSlot.get(mA1.id)!]).toBeCloseTo(cosineSimilarity(qVec, vA1), 5)
    expect(allScores[slab.idToSlot.get(mA2.id)!]).toBeCloseTo(cosineSimilarity(qVec, vA2), 5)
    expect(allScores[slab.idToSlot.get(mB1.id)!]).toBeCloseTo(cosineSimilarity(qVec, vB1), 5)

    const slotsA = slab.collectSlotsForProjects([projA])
    expect(slotsA.length).toBe(2)
    const scopedScores = slab.scoreSlots(qUnit, slotsA)
    for (let i = 0; i < slotsA.length; i++) {
      expect(scopedScores[i]).toBeCloseTo(allScores[slotsA[i]!]!, 6)
    }

    // Bloom-accelerated compiled matcher matches queryLexicalOverlap exactly on CJK, Latin, and emoji
    const queries = ['SQLite WAL checkpoint', '\u6570\u636e\u5e93\u8bfb\u5199\u5206\u79bb', 'a', 'LaunchAgent TCC Desktop']
    const candidates = [
      'SQLite WAL checkpoint mode and busy_timeout=5000',
      '\u8ba2\u5355\u670d\u52a1\u91c7\u7528\u6570\u636e\u5e93\u8bfb\u5199\u5206\u79bb\u914d\u7f6e',
      'a',
      'ab',
      'macOS LaunchAgent cannot access TCC Desktop paths',
    ]
    for (const q of queries) {
      const qGrams = extractCharNgrams(q)
      const compiled = compileQueryNgramMatcher(qGrams)
      for (const c of candidates) {
        expect(compiled(normalizeForHash(c))).toBeCloseTo(queryLexicalOverlap(q, c, qGrams), 10)
      }
    }
  })
})
