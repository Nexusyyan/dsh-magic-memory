/**
 * Zero-dependency CJK + Latin/Code dual tokenizer, n-gram similarity scorer,
 * token estimator, and fail-closed secret detector.
 */

import { createHash } from 'node:crypto'

export const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const LATIN_WORD_RE = /[A-Za-z0-9_./:-]+/g
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g

/** Ultra-common CJK grammatical particles that create noisy cross-word bigrams in FTS queries. */
const CJK_PARTICLE_CHARS = new Set([
  '\u7684', '\u4e86', '\u5417', '\u5462', '\u5427', '\u554a', '\u5440', '\u561b', '\u4e48', '\u7740', '\u8fc7', '\u5730', '\u5f97',
])

/** Common CJK function/filler characters used to filter low-signal unigrams and pure-filler bigrams. */
const CJK_STOP_CHARS = new Set([
  ...CJK_PARTICLE_CHARS,
  '\u662f', '\u5728', '\u6211', '\u4f60', '\u4ed6', '\u5979', '\u5b83', '\u4eec', '\u8fd9', '\u90a3', '\u4e2a', '\u548c', '\u4e0e', '\u6216',
  '\u4e5f', '\u90fd', '\u5c31', '\u624d', '\u8fd8', '\u628a', '\u88ab', '\u8ba9', '\u7ed9', '\u4ece', '\u5230', '\u5bf9', '\u7528', '\u4ee5',
  '\u4e3a', '\u6709', '\u6ca1', '\u4e0d', '\u5f88', '\u592a', '\u66f4', '\u6700', '\u4ec0', '\u600e', '\u54ea', '\u8c01', '\u51e0', '\u5565',
  '\u4e0b', '\u4e0a', '\u91cc', '\u4e2d', '\u6765', '\u53bb', '\u770b', '\u505a', '\u641e', '\u5f04', '\u8981', '\u4f1a', '\u80fd', '\u60f3',
  '\u8bf4', '\u8bf7', '\u5e2e', '\u95ee', '\u67e5', '\u5199', '\u6539', '\u8d70', '\u8dd1', '\u5f00', '\u5173', '\u5e26', '\u6309', '\u7167',
  '\u7ecf', '\u5df2', '\u4e00', '\u4e8c', '\u4e24', '\u4e09', '\u4e9b', '\u79cd', '\u6837', '\u70b9', '\u6b21', '\u4ef6', '\u6761', '\u9879', '\u53f7',
])

/** High-frequency conversational CJK bigrams that cause cross-topic false positives in OR queries. */
const CJK_STOP_BIGRAMS = new Set([
  '\u4ec0\u4e48', '\u662f\u4ec0', '\u4e3a\u4ec0', '\u600e\u4e48', '\u600e\u6837', '\u54ea\u513f', '\u54ea\u91cc', '\u54ea\u4e2a', '\u54ea\u4e9b',
  '\u770b\u4e0b', '\u770b\u770b', '\u4e00\u4e0b', '\u4e00\u4e2a', '\u4e00\u4e9b', '\u4e00\u8d77', '\u4e00\u76f4', '\u4e00\u822c', '\u53ef\u4ee5',
  '\u53ef\u80fd', '\u9700\u8981', '\u5e94\u8be5', '\u51c6\u5907', '\u6253\u7b97', '\u8ba1\u5212', '\u65b9\u6848', '\u95ee\u9898', '\u539f\u56e0',
  '\u60c5\u51b5', '\u4e1c\u897f', '\u5185\u5bb9', '\u76f8\u5173', '\u5177\u4f53', '\u89c9\u5f97', '\u8ba4\u4e3a', '\u77e5\u9053', '\u5e0c\u671b',
  '\u9ebb\u70e6', '\u5e2e\u5fd9', '\u5e2e\u6211', '\u7ed9\u6211', '\u8ba9\u6211', '\u67e5\u4e0b', '\u641e\u5b9a', '\u5904\u7406', '\u89e3\u51b3',
  '\u8fdb\u884c', '\u4f7f\u7528', '\u901a\u8fc7', '\u5173\u4e8e', '\u6309\u7167', '\u6839\u636e', '\u5982\u679c', '\u4f46\u662f', '\u4e0d\u8fc7',
  '\u56e0\u4e3a', '\u6240\u4ee5', '\u7136\u540e', '\u4e4b\u540e', '\u4e4b\u524d', '\u5df2\u7ecf', '\u73b0\u5728', '\u76ee\u524d', '\u6700\u8fd1',
  '\u4eca\u5929', '\u521a\u624d', '\u8fd8\u662f', '\u6216\u8005', '\u4ee5\u53ca', '\u8fd8\u6709', '\u6ca1\u6709', '\u4e0d\u662f', '\u4e0d\u8981',
  '\u4e0d\u80fd', '\u6ca1\u6cd5', '\u65e0\u6cd5', '\u987a\u4fbf', '\u7a0d\u5fae', '\u5927\u6982', '\u5de6\u53f3', '\u76f4\u63a5', '\u7b80\u5355',
  '\u5b8c\u6574', '\u8be6\u7ec6', '\u7ed9\u51fa', '\u8f93\u51fa', '\u4ea7\u51fa', '\u60f3\u8981', '\u5982\u4f55', '\u662f\u5426', '\u80fd\u5426',
])

/** Common English function words & prompt boilerplate filtered from FTS OR queries. */
const LATIN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had',
  'are', 'was', 'were', 'been', 'being', 'will', 'would', 'could', 'should',
  'can', 'may', 'might', 'must', 'how', 'what', 'why', 'when', 'where', 'who',
  'which', 'did', 'does', 'doing', 'done', 'not', 'but', 'you', 'your', 'our',
  'their', 'its', 'his', 'her', 'they', 'them', 'she', 'him', 'all', 'any',
  'some', 'into', 'onto', 'about', 'over', 'under', 'after', 'before', 'between',
  'than', 'then', 'also', 'just', 'only', 'very', 'more', 'most', 'such', 'like',
  'make', 'made', 'use', 'used', 'using', 'get', 'got', 'set', 'see', 'look',
  'check', 'help', 'please', 'want', 'need', 'plan', 'quote', 'or', 'of', 'to',
  'in', 'on', 'at', 'by', 'as', 'is', 'be', 'it', 'we', 'my', 'me', 'no', 'so',
  'if', 'up', 'an', 'do', 'during', 'through', 'against', 'because', 'since',
  'until', 'within', 'without', 'these', 'those', 'there', 'here', 'each',
  'every', 'both', 'other', 'another',
])

const MAX_FTS_QUERY_TERMS = 24
const MAX_LATIN_RESERVED_TERMS = 12

const NON_ASCII_RE = /[^\x00-\x7f]/
const MULTI_WS_RE = /\s+/g

/**
 * Normalize text for exact-deduplication hashing (collapses whitespace, trims,
 * lowercases ASCII while keeping CJK verbatim).
 */
export function normalizeForHash(text: string): string {
  const base = NON_ASCII_RE.test(text) ? text.normalize('NFKC') : text
  return base
    .replace(/\r\n/g, '\n')
    .replace(MULTI_WS_RE, ' ')
    .trim()
    .toLowerCase()
}

export function computeContentHash(text: string): string {
  return createHash('sha256').update(normalizeForHash(text)).digest('hex')
}

/**
 * Extract full lowercase token plus camelCase/path/delimiter sub-tokens (>= 2 chars)
 * from a single matched Latin/code identifier.
 */
export function extractLatinSubtokens(raw: string): string[] {
  const out: string[] = []
  const lower = raw.toLowerCase()
  if (lower.length >= 2) out.push(lower)

  const parts = raw
    .replace(CAMEL_SPLIT_RE, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
  for (const part of parts) {
    const p = part.toLowerCase()
    if (p.length >= 2 && p !== lower) {
      out.push(p)
    }
  }
  return out
}

/**
 * Tokenize mixed Chinese/Japanese/Korean + English + code identifiers into a
 * space-delimited FTS5 token stream.
 *
 * - CJK runs emit bigrams + unigrams so both multi-char phrases and single-char
 *   concepts match reliably in SQLite FTS5 `unicode61`.
 * - Code identifiers emit both full token and split sub-tokens (`camelCase`,
 *   `snake_case`, `kebab-case`, file path segments).
 */
export function tokenizeForSearch(input: string): string {
  const normalized = input.normalize('NFKC')
  const tokens: string[] = []

  // 1. CJK runs: bigrams + unigrams
  for (const match of normalized.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0])
    if (chars.length === 1) {
      tokens.push(chars[0]!)
      continue
    }
    for (let i = 0; i < chars.length; i++) {
      tokens.push(chars[i]!)
      if (i + 1 < chars.length) {
        tokens.push(chars[i]! + chars[i + 1]!)
      }
    }
  }

  // 2. Latin / code identifiers / paths / numbers
  for (const match of normalized.matchAll(LATIN_WORD_RE)) {
    for (const sub of extractLatinSubtokens(match[0])) {
      tokens.push(sub)
    }
  }

  return tokens.join(' ')
}

function isStopCjkBigram(a: string, b: string): boolean {
  if (CJK_PARTICLE_CHARS.has(a) || CJK_PARTICLE_CHARS.has(b)) return true
  if (CJK_STOP_CHARS.has(a) && CJK_STOP_CHARS.has(b)) return true
  return CJK_STOP_BIGRAMS.has(a + b)
}

function isStopLatinTerm(term: string): boolean {
  const stripped = term.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (stripped.length < 2) return true
  return LATIN_STOPWORDS.has(stripped)
}

/**
 * Extract bounded, deduplicated FTS5 query terms with CJK + English stopword filtering.
 * Balances high-signal Latin/code identifiers with CJK bigrams so long prompts do not
 * truncate technical keywords before the SQLite FTS5 expression width cap.
 * Falls back to unfiltered terms when a query consists solely of stopwords.
 */
export function extractFtsQueryTerms(query: string): string[] {
  const normalized = query.normalize('NFKC').trim()
  if (normalized.length === 0) return []

  const strongLatin = new Set<string>()
  const strongCjk = new Set<string>()
  const fallbackTerms = new Set<string>()

  for (const match of normalized.matchAll(LATIN_WORD_RE)) {
    for (const token of extractLatinSubtokens(match[0])) {
      fallbackTerms.add(token)
      if (!isStopLatinTerm(token)) {
        strongLatin.add(token)
      }
    }
  }

  for (const match of normalized.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0])
    if (chars.length === 1) {
      const ch = chars[0]!
      fallbackTerms.add(ch)
      if (!CJK_STOP_CHARS.has(ch)) {
        strongCjk.add(ch)
      }
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        const a = chars[i]!
        const b = chars[i + 1]!
        const bi = a + b
        fallbackTerms.add(bi)
        if (!isStopCjkBigram(a, b)) {
          strongCjk.add(bi)
        }
      }
    }
  }

  if (strongLatin.size === 0 && strongCjk.size === 0) {
    return Array.from(fallbackTerms).slice(0, MAX_FTS_QUERY_TERMS)
  }

  const latinList = Array.from(strongLatin)
  const cjkList = Array.from(strongCjk)
  const latinQuota = cjkList.length === 0
    ? MAX_FTS_QUERY_TERMS
    : Math.min(latinList.length, Math.max(MAX_LATIN_RESERVED_TERMS, MAX_FTS_QUERY_TERMS - cjkList.length))
  const cjkQuota = MAX_FTS_QUERY_TERMS - latinQuota

  return [...latinList.slice(0, latinQuota), ...cjkList.slice(0, cjkQuota)]
}

/** Extract normalized character bigrams/trigrams for language-agnostic lexical reranking & near-dedupe. */
export function extractCharNgrams(text: string): Set<string> {
  const chars = Array.from(normalizeForHash(text))
  const grams = new Set<string>()
  if (chars.length < 2) {
    if (chars.length === 1) grams.add(chars[0]!)
    return grams
  }
  for (let i = 0; i < chars.length - 1; i++) {
    const bi = chars[i]! + chars[i + 1]!
    if (bi.trim().length > 0) grams.add(bi)
    if (i + 2 < chars.length) {
      const tri = bi + chars[i + 2]!
      if (tri.trim().length > 0) grams.add(tri)
    }
  }
  return grams
}

/** Symmetric Jaccard similarity over two sets in [0, 1]. */
export function setJaccard<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of smaller) {
    if (larger.has(item)) intersection += 1
  }
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

/** Jaccard similarity over character n-grams in [0, 1]. */
export function ngramJaccardSimilarity(a: string, b: string): number {
  return setJaccard(extractCharNgrams(a), extractCharNgrams(b))
}

/** Jaccard similarity reusing a precomputed n-gram set for the left-hand string. */
export function ngramJaccardWithPrecomputed(precomputedA: ReadonlySet<string>, b: string): number {
  return setJaccard(precomputedA, extractCharNgrams(b))
}

/**
 * Language-agnostic near-duplicate similarity in [0, 1], combining normalized
 * character bigram/trigram Jaccard with stopword-filtered search-term Jaccard
 * (when both inputs carry >= 3 distinct query terms) to catch reordered rephrasings.
 */
export function computeNearDuplicateSimilarity(a: string, b: string): number {
  const ngramSim = ngramJaccardSimilarity(a, b)
  const termsA = new Set(extractFtsQueryTerms(a))
  const termsB = new Set(extractFtsQueryTerms(b))
  if (termsA.size < 3 || termsB.size < 3) {
    return ngramSim
  }
  return Math.max(ngramSim, setJaccard(termsA, termsB))
}

export type CompiledQueryNgramScorer = (normalizedCandidate: string) => number

/**
 * Compile a zero-allocation, single-pass Bloom-accelerated scorer equivalent to
 * `queryLexicalOverlap(query, candidate, qGrams)` when given pre-normalized candidate text.
 */
export function compileQueryNgramMatcher(qGrams: ReadonlySet<string>): CompiledQueryNgramScorer {
  const total = qGrams.size
  if (total === 0) return () => 0

  const bloom = new Uint32Array(32)
  const biId = new Map<number, number>()
  const triByBi = new Map<number, number[]>()
  const astral: string[] = []
  let idx = 0

  for (const g of qGrams) {
    if (g.length === 1 || (g.length === 2 && (g.codePointAt(0) ?? 0) > 0xffff)) {
      astral.push(g)
      continue
    }
    const c0 = g.charCodeAt(0)
    const c1 = g.charCodeAt(1)
    const isSurrogate = (c0 >= 0xd800 && c0 <= 0xdfff) || (c1 >= 0xd800 && c1 <= 0xdfff)
    if (g.length === 2 && !isSurrogate) {
      const key = (c0 << 16) | c1
      const h = ((c0 * 31) ^ c1) & 1023
      bloom[h >>> 5] = (bloom[h >>> 5] ?? 0) | (1 << (h & 31))
      biId.set(key, idx++)
    } else if (
      g.length === 3
      && !isSurrogate
      && !(g.charCodeAt(2) >= 0xd800 && g.charCodeAt(2) <= 0xdfff)
    ) {
      const c2 = g.charCodeAt(2)
      const key = (c0 << 16) | c1
      const h = ((c0 * 31) ^ c1) & 1023
      bloom[h >>> 5] = (bloom[h >>> 5] ?? 0) | (1 << (h & 31))
      let list = triByBi.get(key)
      if (!list) {
        list = []
        triByBi.set(key, list)
      }
      list.push(c2, idx++)
    } else {
      astral.push(g)
    }
  }

  const seen = new Uint32Array(idx)
  let gen = 0

  return (normCand: string): number => {
    const len = normCand.length
    if (len === 0) return 0
    const candSingleCp = len === 1 || (len === 2 && (normCand.codePointAt(0) ?? 0) > 0xffff)
    if (candSingleCp) return qGrams.has(normCand) ? 1 / total : 0

    gen += 1
    if (gen === 0xffffffff) {
      seen.fill(0)
      gen = 1
    }
    let hits = 0
    const limit = len - 1
    let c0 = normCand.charCodeAt(0)
    for (let i = 0; i < limit; i++) {
      const c1 = normCand.charCodeAt(i + 1)
      const h = ((c0 * 31) ^ c1) & 1023
      if (((bloom[h >>> 5] ?? 0) & (1 << (h & 31))) !== 0) {
        const key = (c0 << 16) | c1
        const bIdx = biId.get(key)
        if (bIdx !== undefined && seen[bIdx] !== gen) {
          seen[bIdx] = gen
          hits += 1
        }
        const tList = triByBi.get(key)
        if (tList !== undefined && i + 2 < len) {
          const c2 = normCand.charCodeAt(i + 2)
          for (let j = 0; j < tList.length; j += 2) {
            if (tList[j] === c2) {
              const tIdx = tList[j + 1]!
              if (seen[tIdx] !== gen) {
                seen[tIdx] = gen
                hits += 1
              }
            }
          }
        }
      }
      c0 = c1
    }
    if (astral.length > 0) {
      for (let a = 0; a < astral.length; a++) {
        const g = astral[a]!
        if (g.length === 1 || (g.length === 2 && (g.codePointAt(0) ?? 0) > 0xffff)) continue
        if (normCand.includes(g)) hits += 1
      }
    }
    return hits / total
  }
}

/**
 * Overlap ratio of query n-grams found in candidate text, in [0, 1].
 * Better than symmetric Jaccard for short queries against longer memories.
 * Uses zero-allocation substring scanning on normalized candidate text.
 */
export function queryLexicalOverlap(
  query: string,
  candidate: string,
  precomputedQueryNgrams?: ReadonlySet<string>,
): number {
  const qGrams = precomputedQueryNgrams ?? extractCharNgrams(query)
  if (qGrams.size === 0) return 0
  const normCand = normalizeForHash(candidate)
  if (normCand.length === 0) return 0
  // Single-codepoint candidate emits only a 1-codepoint gram; >=2 codepoints emit only 2/3-codepoint grams.
  const candSingleCp =
    normCand.length === 1 || (normCand.length === 2 && (normCand.codePointAt(0) ?? 0) > 0xffff)
  if (candSingleCp) {
    return qGrams.has(normCand) ? 1 / qGrams.size : 0
  }
  let hits = 0
  for (const g of qGrams) {
    // Skip 1-codepoint grams against multi-codepoint candidates (matches extractCharNgrams semantics)
    if (g.length === 1 || (g.length === 2 && (g.codePointAt(0) ?? 0) > 0xffff)) continue
    if (normCand.includes(g)) hits += 1
  }
  return hits / qGrams.size
}

/**
 * Fast, deterministic token count estimator aware of CJK vs ASCII density.
 * CJK characters average ~1.5 tokens/char across modern BPE tokenizers;
 * ASCII averages ~4 chars/token.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjkChars = 0
  for (const match of text.matchAll(CJK_RUN_RE)) {
    cjkChars += Array.from(match[0]).length
  }
  const nonCjkChars = Math.max(0, text.length - cjkChars)
  return Math.ceil(cjkChars * 1.5 + nonCjkChars / 4)
}

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]'

interface SecretPatternSpec {
  readonly pattern: RegExp
  readonly replacement: string
}

const SECRET_PATTERN_SPECS: readonly SecretPatternSpec[] = [
  // 1. PEM private key blocks (complete multi-line block first, then truncated/header-only fallback)
  {
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
    replacement: REDACTED_SECRET_PLACEHOLDER,
  },
  {
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----(?:(?:[\r\n]|\\r|\\n)+[A-Za-z0-9+/=]{16,}(?=$|[\r\n]|\\r|\\n|['"]))*(?:(?:[\r\n]|\\r|\\n)+[A-Za-z0-9+/=]{1,63}=+(?=$|[\r\n]|\\r|\\n|['"]))?/,
    replacement: REDACTED_SECRET_PLACEHOLDER,
  },
  // 2. Database and HTTP/FTP URLs carrying embedded user:password credentials
  {
    pattern: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver|clickhouse|ftp|ftps|https?):\/\/)([^/\s:@'"<>]*:[^/\s@'"<>]+)@/i,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}@`,
  },
  // 3. JSON Web Tokens (three base64url segments starting with JSON header `eyJ`)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    replacement: REDACTED_SECRET_PLACEHOLDER,
  },
  // 4. Provider API keys and personal access tokens
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bglpat-[A-Za-z0-9_-]{16,}/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bhf_[A-Za-z0-9]{20,}\b/, replacement: REDACTED_SECRET_PLACEHOLDER },
  { pattern: /\bnpm_[A-Za-z0-9]{20,}\b/, replacement: REDACTED_SECRET_PLACEHOLDER },
  // 5. Authorization headers and standalone Bearer tokens
  {
    pattern: /\b(authorization['"]?\s*[:=]\s*['"]?(?:bearer|basic|token)\s+)([A-Za-z0-9._~+/=-]{8,})(['"]?)/i,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}$3`,
  },
  {
    pattern: /\b(bearer\s+)(?:(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{12,}|[A-Za-z0-9._~+/=-]{20,})/i,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}`,
  },
  // 6. Key-value credential assignments (including JSON/env/YAML key-value pairs)
  {
    pattern: /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|bearer)['"]?\s*[:=]\s*['"]?)([^\s'"`,;()[\]{}<>]{12,})(['"]?)/i,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}$3`,
  },
]

const SECRET_PATTERNS: readonly RegExp[] = SECRET_PATTERN_SPECS.map(spec => spec.pattern)

const SECRET_REDACTION_RULES: readonly SecretPatternSpec[] = SECRET_PATTERN_SPECS.map(spec => ({
  pattern: new RegExp(
    spec.pattern.source,
    spec.pattern.flags.includes('g') ? spec.pattern.flags : `${spec.pattern.flags}g`,
  ),
  replacement: spec.replacement,
}))

/** Fail-closed check for credential-like substrings (used by write guards and shareability checks). */
export function containsSecretPattern(text: string): boolean {
  if (!text) return false
  return SECRET_PATTERNS.some(re => re.test(text))
}

/**
 * Redact credential-like substrings with `[REDACTED]`, sharing the exact pattern
 * definitions of `containsSecretPattern()` while keeping non-sensitive text intact.
 */
export function redactSecrets(text: string): string {
  if (!text || !containsSecretPattern(text)) return text
  let redacted = text
  for (const rule of SECRET_REDACTION_RULES) {
    redacted = redacted.replace(rule.pattern, rule.replacement)
  }
  return redacted
}

/** Extract plain text from ContentBlock arrays or strings without coupling to host internals. */
export function extractTextContent(
  content: readonly { readonly type?: string; readonly text?: string }[] | string | null | undefined,
): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  const parts: string[] = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}
