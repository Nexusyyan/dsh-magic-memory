/**
 * Zero-dependency CJK + Latin/Code dual tokenizer, n-gram similarity scorer,
 * token estimator, and fail-closed secret detector.
 */

import { createHash } from 'node:crypto'

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const LATIN_WORD_RE = /[A-Za-z0-9_./:-]+/g
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g

/** Ultra-common CJK grammatical particles that create noisy cross-word bigrams in FTS queries. */
const CJK_PARTICLE_CHARS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '嘛', '么', '着', '过', '地', '得',
])

/** Common CJK function/filler characters used to filter low-signal unigrams and pure-filler bigrams. */
const CJK_STOP_CHARS = new Set([
  ...CJK_PARTICLE_CHARS,
  '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '个', '和', '与', '或',
  '也', '都', '就', '才', '还', '把', '被', '让', '给', '从', '到', '对', '用', '以',
  '为', '有', '没', '不', '很', '太', '更', '最', '什', '怎', '哪', '谁', '几', '啥',
  '下', '上', '里', '中', '来', '去', '看', '做', '搞', '弄', '要', '会', '能', '想',
  '说', '请', '帮', '问', '查', '写', '改', '走', '跑', '开', '关', '带', '按', '照',
  '经', '已', '一', '二', '两', '三', '些', '种', '样', '点', '次', '件', '条', '项', '号',
])

/** High-frequency conversational CJK bigrams that cause cross-topic false positives in OR queries. */
const CJK_STOP_BIGRAMS = new Set([
  '什么', '是什', '为什', '怎么', '怎样', '哪儿', '哪里', '哪个', '哪些',
  '看下', '看看', '一下', '一个', '一些', '一起', '一直', '一般', '可以',
  '可能', '需要', '应该', '准备', '打算', '计划', '方案', '问题', '原因',
  '情况', '东西', '内容', '相关', '具体', '觉得', '认为', '知道', '希望',
  '麻烦', '帮忙', '帮我', '给我', '让我', '查下', '搞定', '处理', '解决',
  '进行', '使用', '通过', '关于', '按照', '根据', '如果', '但是', '不过',
  '因为', '所以', '然后', '之后', '之前', '已经', '现在', '目前', '最近',
  '今天', '刚才', '还是', '或者', '以及', '还有', '没有', '不是', '不要',
  '不能', '没法', '无法', '顺便', '稍微', '大概', '左右', '直接', '简单',
  '完整', '详细', '给出', '输出', '产出', '想要', '如何', '是否', '能否',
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
  'if', 'up', 'an',
])

const MAX_FTS_QUERY_TERMS = 24
const MAX_LATIN_RESERVED_TERMS = 12

/**
 * Normalize text for exact-deduplication hashing (collapses whitespace, trims,
 * lowercases ASCII while keeping CJK verbatim).
 */
export function normalizeForHash(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function computeContentHash(text: string): string {
  return createHash('sha256').update(normalizeForHash(text)).digest('hex')
}

/**
 * Tokenize mixed Chinese/Japanese/Korean + English + code identifiers into a
 * space-delimited FTS5 token stream.
 *
 * - CJK runs emit bigrams + unigrams so both multi-char phrases ("数据库连接池")
 *   and single-char concepts ("锁", "端") match reliably in SQLite FTS5 `unicode61`.
 * - Code identifiers emit both full token and split sub-tokens (`camelCase`,
 *   `snake_case`, `kebab-case`, file path segments).
 */
export function tokenizeForSearch(input: string): string {
  const normalized = input.normalize('NFKC')
  const tokens: string[] = []

  // 1. CJK runs: bigrams + unigrams
  for (const match of normalized.matchAll(CJK_RUN_RE)) {
    const run = match[0]
    const chars = Array.from(run)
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
    const raw = match[0]
    const lower = raw.toLowerCase()
    if (lower.length >= 2) tokens.push(lower)

    // Split path/delimiter/camelCase sub-identifiers
    const parts = raw
      .replace(CAMEL_SPLIT_RE, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .map(part => part.toLowerCase())
      .filter(part => part.length >= 2)

    for (const part of parts) {
      if (part !== lower) tokens.push(part)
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
    const raw = match[0]
    const lower = raw.toLowerCase()
    if (lower.length >= 2) {
      fallbackTerms.add(lower)
      if (!isStopLatinTerm(lower)) {
        strongLatin.add(lower)
      }
    }
    const parts = raw
      .replace(CAMEL_SPLIT_RE, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .map(p => p.toLowerCase())
      .filter(p => p.length >= 2)
    for (const part of parts) {
      fallbackTerms.add(part)
      if (!isStopLatinTerm(part)) {
        strongLatin.add(part)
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

/**
 * Build a safe FTS5 MATCH expression from an arbitrary user/agent query.
 * Uses quoted literals joined by OR so punctuation or FTS operators can never throw syntax errors.
 */
export function buildSafeFtsQuery(query: string): string | null {
  const terms = extractFtsQueryTerms(query)
  if (terms.length === 0) return null
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
}

/** Extract normalized character bigrams/trigrams for language-agnostic lexical reranking & near-dedupe. */
export function extractCharNgrams(text: string): Set<string> {
  const clean = normalizeForHash(text).replace(/\s+/g, ' ')
  const chars = Array.from(clean)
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

/** Jaccard similarity over character n-grams in [0, 1]. */
export function ngramJaccardSimilarity(a: string, b: string): number {
  const setA = extractCharNgrams(a)
  const setB = extractCharNgrams(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA]
  for (const gram of smaller) {
    if (larger.has(gram)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : intersection / union
}

/**
 * Overlap ratio of query n-grams found in candidate text, in [0, 1].
 * Better than symmetric Jaccard for short queries against longer memories.
 */
export function queryLexicalOverlap(query: string, candidate: string): number {
  const qGrams = extractCharNgrams(query)
  if (qGrams.size === 0) return 0
  const cGrams = extractCharNgrams(candidate)
  if (cGrams.size === 0) return 0
  let hits = 0
  for (const g of qGrams) {
    if (cGrams.has(g)) hits += 1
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

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-proj-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd|bearer)\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{12,}['"]?/i,
]

/** Fail-closed check for credential-like substrings (used by shareability classifier). */
export function containsSecretPattern(text: string): boolean {
  return SECRET_PATTERNS.some(re => re.test(text))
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
