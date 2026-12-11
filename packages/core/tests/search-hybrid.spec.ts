import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { sanitizeAutoSearchPrompt } from '../src/prompt/builder.js'
import { ALL_PROJECTS_SCOPE, GLOBAL_PROJECT_ID } from '../src/shared/types.js'
import {
  resolveGeminiEmbedEndpoint,
  type FetchLike,
} from '../src/search/embedding.js'
import {
  buildSafeFtsQuery,
  computeContentHash,
  containsSecretPattern,
  extractFtsQueryTerms,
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
    const tokens = tokenizeForSearch('数据库读写分离配置 useAuthTokenRefresh max_pool_size')
    expect(tokens).toContain('数据')
    expect(tokens).toContain('据库')
    expect(tokens).toContain('读写')
    expect(tokens).toContain('分离')
    expect(tokens).toContain('useauthtokenrefresh')
    expect(tokens).toContain('auth')
    expect(tokens).toContain('token')
    expect(tokens).toContain('refresh')
    expect(tokens).toContain('pool')
  })

  it('escapes FTS5 operators & punctuation safely without throwing syntax errors', () => {
    const expr = buildSafeFtsQuery('foo:bar (baz) * -AND NOT OR "quoted" [a/b]')
    expect(expr).toBeTruthy()
    expect(expr).not.toContain(':*')
  })

  it('filters conversational CJK/English stopwords and retains technical identifiers in long prompts', () => {
    const terms = extractFtsQueryTerms('看下V2 Cache的来源是什么，准备带数据一起清理了')
    expect(terms).toContain('v2')
    expect(terms).toContain('cache')
    expect(terms).toContain('来源')
    expect(terms).toContain('清理')
    expect(terms).not.toContain('看下')
    expect(terms).not.toContain('看')
    expect(terms).not.toContain('下')
    expect(terms).not.toContain('什么')
    expect(terms).not.toContain('是什')
    expect(terms).not.toContain('准备')

    // Long Chinese prompt with technical tokens at the tail must not drop Latin identifiers past 24-term cap
    const longTerms = extractFtsQueryTerms(
      '最近团队一直在整理分布式缓存一致性与跨区域索引同步的架构迁移方案，为了提升整体构建验证效率，需要编写一个适用于taskrunner的自动化配置校验脚本，脚本输入就是导出的指标报表Parquet',
    )
    expect(longTerms.length).toBeLessThanOrEqual(24)
    expect(longTerms).toContain('taskrunner')
    expect(longTerms).toContain('parquet')
    expect(longTerms).not.toContain('方案')
    expect(longTerms).not.toContain('需要')

    // Stopword-only queries fall back cleanly instead of returning empty
    const fallbackTerms = extractFtsQueryTerms('方案')
    expect(fallbackTerms).toEqual(['方案'])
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
      content: '订单服务采用数据库读写分离配置，主库负责写入，只读副本承担报表查询。',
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
      query: '读写分离',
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

  it('enforces read-only workspace category sharing and blocks secret-containing sibling memories', async () => {
    const engine = createTestEngine()
    engine.upsertProject('repo-api', 'API Service', '/repo-api')
    engine.upsertProject('repo-web', 'Web App', '/repo-web')
    engine.upsertWorkspace('ws-prod', 'Monorepo Suite', ['repo-api', 'repo-web'], ['CONSTRAINTS'])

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

    const secretMem = engine.writeMemory({
      projectId: 'repo-api',
      category: 'CONSTRAINTS',
      content: 'Staging token header uses sk-prodsecret1234567890abcdef for smoke tests.',
      importance: 95,
    }).memory
    expect(secretMem.shareable).toBe(false)

    const baseline = engine.getBaselineMemories('repo-web')
    expect(baseline.workspaceMemories.map(m => m.id)).toEqual([sharedConstraint.id])
    expect(baseline.workspaceMemories[0]?.workspaceLabel).toBe('API Service')

    const search = await engine.search({
      query: 'Tenant-Id header',
      projectId: 'repo-web',
      sources: ['memory'],
    })
    expect(search.hits.some(h => h.id === sharedConstraint.id && h.workspaceLabel === 'API Service')).toBe(true)

    const secretSearch = await engine.search({
      query: 'smoke tests token',
      projectId: 'repo-web',
      sources: ['memory'],
    })
    expect(secretSearch.hits.some(h => h.id === secretMem.id)).toBe(false)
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
        if (lower.includes('secrets vault') || lower.includes('vault service') || lower.includes('密钥管理')) {
          vec = makeConeVec(0.74, 1) // Same topic direction (cosine ~1.0 with topic 1, ~0.55 with others)
        } else if (lower.includes('晚饭吃什么')) {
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
      query: '今天晚饭吃什么好，推荐两个家常菜',
      projectId: pid,
      sources: ['episode'],
      limit: 3,
    })
    expect(unrelRes.usedVectorSearch).toBe(true)
    expect(unrelRes.hits.every(h => h.score < 0.42)).toBe(true)

    // 2. Cross-lingual semantic query with ZERO lexical overlap recalls Secrets Vault episode cleanly!
    const relRes = await engine.search({
      query: '怎么把凭证放进密钥管理工具里',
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

    // 2. Reindex covers memory + episode + note in a single :batchEmbedContents call with title/text prefixes
    const pid = 'proj-gem'
    engine.upsertProject(pid, 'Gem', '/gem')
    // Seed records while provider is temporarily off so reindexProjectEmbeddings has stale work to do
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
    engine.addNote({
      projectId: pid,
      title: 'Backup checklist',
      content: 'Verify nightly pg_dump output.',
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
    expect(reindex.total).toBe(3)
    expect(reindex.embedded).toBe(3)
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
    expect(batchReqs).toHaveLength(3)
    expect(batchReqs.every(r => r.taskType === 'RETRIEVAL_DOCUMENT')).toBe(true)
    expect(batchReqs[0]?.content.parts[0]!.text).toMatch(/^title: CONFIG_VALUES \| text: /)
    expect(batchReqs[1]?.content.parts[0]!.text).toMatch(/^title: Vault Service deployment \| text: /)
    expect(batchReqs[2]?.content.parts[0]!.text).toMatch(/^title: Backup checklist \| text: /)

    // 3. Asymmetric search uses :embedContent + task: search result | query: and recalls Vault Service episode!
    recordedCalls.length = 0
    const search = await engine.search({
      query: 'secrets vault setup',
      projectId: pid,
      sources: ['memory', 'episode', 'note'],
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

  it('defaults to structured sources (memory/episode/note) and only searches raw session_highlights when explicitly requested', async () => {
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
    const note = engine.addNote({
      projectId: pid,
      title: 'Relay gateway 8080 note',
      content: 'Double-check relay gateway port 8080 latency after restart.',
    })
    engine.recordSessionHighlight(
      'sess-prev',
      pid,
      1,
      'assistant',
      'Verbatim reply: relay gateway port 8080 relay gateway port 8080 tested and confirmed working with curl.',
      'agy',
    )

    // 1. Default search (sources omitted) MUST exclude raw session_highlights
    const defaultRes = await engine.search({
      query: 'relay gateway port 8080',
      projectId: pid,
      sessionId: 'sess-current',
      limit: 10,
    })
    expect(defaultRes.hits.some(h => h.source === 'memory' && h.id === mem.id)).toBe(true)
    expect(defaultRes.hits.some(h => h.source === 'episode' && h.id === ep.id)).toBe(true)
    expect(defaultRes.hits.some(h => h.source === 'note' && h.id === note.id)).toBe(true)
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
    const alphaNote = engine.addNote({
      projectId: 'proj-alpha',
      title: 'Remote GPU runner reminder',
      content: 'Check remote GPU runner compute unit balance before running long jobs.',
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
      sources: ['memory', 'episode', 'note'],
    })
    expect(scopedGlobal.hits.some(h => h.source === 'memory' && h.id === alphaMem.id)).toBe(false)
    expect(scopedGlobal.hits.some(h => h.source === 'episode' && h.id === betaEp.id)).toBe(false)

    // Cross-project search via allProjects: true finds memories, episodes, notes across projects
    const crossRes = await engine.search({
      query: 'Remote GPU runner',
      projectId: GLOBAL_PROJECT_ID,
      allProjects: true,
      sources: ['memory', 'episode', 'note'],
      limit: 10,
    })
    const memHit = crossRes.hits.find(h => h.source === 'memory' && h.id === alphaMem.id)
    const epHit = crossRes.hits.find(h => h.source === 'episode' && h.id === betaEp.id)
    const noteHit = crossRes.hits.find(h => h.source === 'note' && h.id === alphaNote.id)
    expect(memHit?.projectName).toBe('AlphaLab')
    expect(epHit?.projectName).toBe('BetaTools')
    expect(noteHit?.projectName).toBe('AlphaLab')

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

  it('sanitizes local download paths, UI mentions, shell prompts, and long dumps for Auto-Search', () => {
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
        'user@HOST-01 ~ python C:\\Users\\Admin\\.gemini\\antigravity\\brain\\abc\\scratch\\trace.py burst',
      ),
    ).toBe('python burst')
    // Non-home domain paths (e.g., D:\MediaLab\...) are preserved for domain recall
    expect(
      sanitizeAutoSearchPrompt('Render D:\\MediaLab\\RenderEngine\\output\\scene\\sample.png with Blender'),
    ).toContain('D:\\MediaLab\\RenderEngine\\output\\scene\\sample.png')
    // Long pasted outputs are capped to <= 500 chars
    expect(sanitizeAutoSearchPrompt(`Inspect error ${'x'.repeat(1200)}`).length).toBeLessThanOrEqual(500)
  })
})
