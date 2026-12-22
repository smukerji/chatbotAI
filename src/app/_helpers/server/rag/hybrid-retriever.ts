/**
 * Hybrid retrieval for a bot's knowledge base, in one pass:
 *
 *   1. embed the question once: dense (OpenAI) and sparse (Pinecone) together
 *   2. search the hybrid index with those vectors three ways at once: page
 *      chunks, site facts, document facts
 *   3. (optional) LLM query variations, started in step 1 and capped by a
 *      time budget, so they never hold the answer up for long
 *   4. if the hybrid index has nothing for this bot, a dense-only search of
 *      the legacy index, reusing the vector from step 1
 *   5. merge every list with reciprocal rank fusion
 *   6. cross-encoder rerank, capped by a time budget, falling back to the
 *      fused order
 *
 * Network calls come in through `deps`, so the steps are tested offline.
 */
import {
  ensureIntentCoverage,
  fuseRankedLists,
  matchingQaChunks,
  normalizeQuery,
  selectRerankPool,
  toKnowledgeChunk,
  type IntentRule,
  type KnowledgeChunk,
  type Match,
} from "./fusion.ts";
import { TtlCache } from "./ttl-cache.ts";

export type SparseVector = { indices: number[]; values: number[] };

export type RetrieverDeps = {
  embedDense: (text: string) => Promise<number[]>;
  embedSparse: (text: string) => Promise<SparseVector>;
  queryHybrid: (args: {
    namespace: string;
    dense: number[];
    sparse: SparseVector;
    alpha: number;
    topK: number;
    filter: Record<string, unknown>;
  }) => Promise<Match[]>;
  /** Dense-only search of the pre-hybrid index, for bots never re-indexed. */
  queryLegacyDense?: (args: {
    namespace: string;
    dense: number[];
    topK: number;
    filter: Record<string, unknown>;
  }) => Promise<Match[]>;
  rerank?: (query: string, docs: KnowledgeChunk[], topN: number) => Promise<KnowledgeChunk[]>;
  expandQuery?: (query: string, history: unknown) => Promise<string[]>;
  intents?: IntentRule[];
  /** Drop fact chunks whose text is unusable (e.g. bad doc-fact extraction). */
  keepMatch?: (match: Match) => boolean;
  log?: (step: string, data?: Record<string, unknown>) => void;
};

export type RetrieverConfig = {
  /** "rrf": separate dense and keyword searches merged by rank; "convex": one alpha-weighted query. */
  fusion: "rrf" | "convex";
  /** Weight for the convex query and the fact-pool searches. */
  alpha: number;
  candidateK: number;
  siteFactK: number;
  docFactK: number;
  /** Q&A answers fetched on their own, so a long page cannot push them out. */
  qaK: number;
  poolSize: number;
  finalK: number;
  rerank: boolean;
  rerankTimeoutMs: number;
  expansion: boolean;
  expansionTimeoutMs: number;
  maxExpandedQueries: number;
  cacheTtlMs: number;
};

export const DEFAULT_RETRIEVER_CONFIG: RetrieverConfig = {
  fusion: "rrf",
  alpha: 0.5,
  candidateK: 30,
  siteFactK: 10,
  docFactK: 8,
  qaK: 6,
  poolSize: 30,
  finalK: 5,
  rerank: true,
  rerankTimeoutMs: 3000,
  expansion: false,
  expansionTimeoutMs: 1500,
  maxExpandedQueries: 2,
  cacheTtlMs: 120_000,
};

export type RetrievalInput = {
  query: string;
  chatbotId: string;
  namespace: string;
  history?: unknown;
  /**
   * The customer's own message, when query is a model's rewrite of it. Used to
   * find the business's Q&A pair written for that question.
   */
  customerQuery?: string;
};

export type RetrievalResult = {
  chunks: KnowledgeChunk[];
  cached: boolean;
  timings: Record<string, number>;
  stats: {
    lists: number;
    rawMatches: number;
    fused: number;
    pool: number;
    expandedQueries: number;
    usedLegacyIndex: boolean;
    /** The keyword embedding failed, so only the meaning search ran. */
    denseOnly: boolean;
    reranked: boolean;
    rerankFallbackReason?: string;
    injected?: Record<string, number>;
    /** Q&A pairs put first because their question matched. */
    qaMatched?: number;
  };
};

const resultCache = new TtlCache<RetrievalResult>(DEFAULT_RETRIEVER_CONFIG.cacheTtlMs, 500);
const denseCache = new TtlCache<number[]>(10 * 60_000, 1000);
const sparseCache = new TtlCache<SparseVector>(10 * 60_000, 1000);

/** Forget cached answers for a bot, e.g. after its sources change. */
export function invalidateRetrievalCache(chatbotId?: string): number {
  if (!chatbotId) return resultCache.deleteWhere(() => true);
  return resultCache.deleteWhere((key) => key.startsWith(chatbotId + "|"));
}

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${label} exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function cached<V>(cache: TtlCache<V>, key: string, load: () => Promise<V>): Promise<V> {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const value = await load();
  cache.set(key, value);
  return value;
}

export async function retrieveKnowledge(
  input: RetrievalInput,
  deps: RetrieverDeps,
  overrides: Partial<RetrieverConfig> = {}
): Promise<RetrievalResult> {
  const config = { ...DEFAULT_RETRIEVER_CONFIG, ...overrides };
  const log = deps.log ?? (() => {});
  const startedAt = Date.now();
  const timings: Record<string, number> = {};
  const mark = (name: string) => (timings[name] = Date.now() - startedAt);

  const query = input.query.trim();
  const customerQuery = input.customerQuery?.trim() || "";
  const ownWords = customerQuery && normalizeQuery(customerQuery) !== normalizeQuery(query) ? customerQuery : "";
  const cacheKey = `${input.chatbotId}|${input.namespace}|${normalizeQuery(query)}|${normalizeQuery(ownWords)}`;
  // History changes what expanded queries mean, so only cache plain lookups.
  const cacheable = config.cacheTtlMs > 0 && !config.expansion;
  if (cacheable) {
    const hit = resultCache.get(cacheKey);
    if (hit) {
      log("cache.hit", { chunks: hit.chunks.length });
      return { ...hit, cached: true, timings: { total: Date.now() - startedAt } };
    }
  }

  const baseFilter = { chatbotId: { $eq: input.chatbotId } };
  const embedDense = (text: string) => cached(denseCache, text, () => deps.embedDense(text));
  const embedSparse = (text: string) => cached(sparseCache, text, () => deps.embedSparse(text));
  const safe = async (label: string, run: () => Promise<Match[]>): Promise<Match[]> => {
    try {
      return await run();
    } catch (error) {
      log(`${label}.failed`, { message: (error as Error)?.message });
      return [];
    }
  };

  // 3. Variations run alongside the main search instead of before it.
  const expansionPromise: Promise<string[]> =
    config.expansion && deps.expandQuery
      ? withTimeout(deps.expandQuery(query, input.history), config.expansionTimeoutMs, "expansion")
          .then((qs) => qs.slice(0, config.maxExpandedQueries))
          .catch((error) => {
            log("expansion.skipped", { message: (error as Error)?.message });
            return [];
          })
      : Promise.resolve([]);

  // 1. Embed once. The keyword (sparse) embedding is a separate Pinecone
  // service: if it fails, search on meaning alone instead of failing the
  // question. The dense embedding has no substitute, so its error stands.
  let sparseFailed: string | undefined;
  const [dense, sparseOrNull] = await Promise.all([
    embedDense(query),
    embedSparse(query).catch((error) => {
      sparseFailed = (error as Error)?.message || "unknown";
      log("embed.sparse.failed", { message: sparseFailed });
      return null;
    }),
  ]);
  const sparse: SparseVector = sparseOrNull ?? { indices: [], values: [] };
  const denseOnly = sparseOrNull === null;
  mark("embed");

  // 2. One embedding, every search at once.
  const search = (
    vectors: { dense: number[]; sparse: SparseVector },
    alpha: number,
    topK: number,
    extraFilter?: Record<string, unknown>
  ) =>
    deps.queryHybrid({
      namespace: input.namespace,
      dense: vectors.dense,
      sparse: vectors.sparse,
      alpha,
      topK,
      filter: { ...baseFilter, ...(extraFilter ?? {}) },
    });
  /// Page chunks: in "rrf" mode the dense and the keyword search run as two
  /// lists and are merged by rank. A single weighted query ("convex") adds
  /// raw scores, and sparse scores run several times larger than dense
  /// cosine scores, so at alpha 0.5 the keyword side decided alone: measured
  /// on the hotel manual, the refund-time answer was dense rank 1 and not in
  /// the weighted top 50.
  const mainSearches = (vectors: { dense: number[]; sparse: SparseVector }, label: string) =>
    denseOnly
      ? [safe(`${label}.dense`, () => search(vectors, 1, config.candidateK))]
      : config.fusion === "rrf"
      ? [
          safe(`${label}.dense`, () => search(vectors, 1, config.candidateK)),
          safe(`${label}.sparse`, () => search(vectors, 0, config.candidateK)),
        ]
      : [safe(label, () => search(vectors, config.alpha, config.candidateK))];
  const vectors = { dense, sparse };
  const factAlpha = denseOnly ? 1 : config.alpha;
  const qaFilter = { source: { $eq: "qa" } };
  // The customer's own words find the Q&A pair written for them; the rewrite
  // tends to add words ("pricing details and package information") that
  // favour long pages.
  const ownVectorsPromise = ownWords && config.qaK > 0
    ? Promise.all([embedDense(ownWords), denseOnly ? Promise.resolve(sparse) : embedSparse(ownWords)])
        .then(([d, s]) => ({ dense: d, sparse: denseOnly ? { indices: [], values: [] } : s }))
        .catch((error) => {
          log("embed.own-words.failed", { message: (error as Error)?.message });
          return null;
        })
    : Promise.resolve(null);
  const [siteFacts, docFacts, qaOwn, qaMain, ...main] = await Promise.all([
    config.siteFactK > 0
      ? safe("search.site-facts", () =>
          search(vectors, factAlpha, config.siteFactK, { chunk_type: { $eq: "site_fact" } })
        )
      : Promise.resolve([]),
    config.docFactK > 0
      ? safe("search.doc-facts", () =>
          search(vectors, factAlpha, config.docFactK, { chunk_type: { $eq: "doc_fact" } })
        )
      : Promise.resolve([]),
    ownVectorsPromise.then((own) =>
      own ? safe("search.qa.own-words", () => search(own, factAlpha, config.qaK, qaFilter)) : []
    ),
    config.qaK > 0 ? safe("search.qa", () => search(vectors, factAlpha, config.qaK, qaFilter)) : Promise.resolve([]),
    ...mainSearches(vectors, "search.main"),
  ]);
  mark("search");
  const lists: Match[][] = [...main, siteFacts, docFacts, qaOwn, qaMain];
  // Lists that rank the whole knowledge base. The fact searches are filtered
  // to one chunk type, so they only top up the rerank pool: in the fallback
  // order (no rerank) they would give fact chunks a second vote each.
  const rankingLists: Match[][] = [...main];

  const expanded = await expansionPromise;
  if (expanded.length) {
    const extra = await Promise.all(
      expanded.map(async (q) => {
        try {
          const [d, s] = await Promise.all([embedDense(q), embedSparse(q)]);
          return Promise.all(mainSearches({ dense: d, sparse: s }, "search.expanded"));
        } catch (error) {
          log("search.expanded.failed", { message: (error as Error)?.message });
          return [];
        }
      })
    );
    for (const group of extra) {
      lists.push(...group);
      rankingLists.push(...group);
    }
    mark("expansion");
  }

  // 4. Bots indexed before hybrid search only exist in the legacy index.
  let usedLegacyIndex = false;
  if (lists.every((l) => l.length === 0) && deps.queryLegacyDense) {
    const legacy = await safe("search.legacy", () =>
      deps.queryLegacyDense!({
        namespace: input.namespace,
        dense,
        topK: config.candidateK,
        filter: baseFilter,
      })
    );
    usedLegacyIndex = legacy.length > 0;
    lists.push(legacy);
    rankingLists.push(legacy);
    mark("legacy");
  }

  // 5. Fuse.
  const rawMatches = lists.reduce((n, l) => n + l.length, 0);
  const fused = fuseRankedLists(lists, { keep: deps.keepMatch }).map(toKnowledgeChunk);
  const activeIntents = (deps.intents ?? []).filter((i) => i.matchesQuery(query));
  const pool = selectRerankPool(fused, {
    poolSize: config.poolSize,
    siteFactReserve: Math.min(8, config.siteFactK),
    docFactReserve: Math.min(6, config.docFactK),
    qaReserve: Math.min(4, config.qaK),
    activeIntents,
  });
  mark("fuse");

  // Order used when there is no rerank: main searches only, then any fact
  // chunks they did not find.
  const fallbackOrder = (): KnowledgeChunk[] => {
    const ranked = fuseRankedLists(rankingLists, { keep: deps.keepMatch }).map(toKnowledgeChunk);
    const seen = new Set(ranked.map((c) => c.content));
    return [...ranked, ...fused.filter((c) => !seen.has(c.content))].slice(0, config.finalK);
  };

  // 6. Rerank.
  let chunks: KnowledgeChunk[];
  let reranked = false;
  let rerankFallbackReason: string | undefined;
  if (config.rerank && deps.rerank && pool.length > 1) {
    try {
      chunks = await withTimeout(deps.rerank(query, pool, config.finalK), config.rerankTimeoutMs, "rerank");
      reranked = chunks.length > 0;
      if (!reranked) {
        rerankFallbackReason = "empty";
        chunks = fallbackOrder();
      }
    } catch (error) {
      rerankFallbackReason = (error as Error)?.message || "unknown";
      chunks = fallbackOrder();
    }
    mark("rerank");
  } else {
    chunks = fallbackOrder();
  }

  // 7. A Q&A pair written for this very question goes first, whatever the
  // reranker made of it.
  const qaFirst = matchingQaChunks(fused, [ownWords, query], 2);
  if (qaFirst.length) {
    const first = new Set(qaFirst.map((c) => c.content));
    chunks = [...qaFirst, ...chunks.filter((c) => !first.has(c.content))];
  }
  const coverage = ensureIntentCoverage(chunks.slice(0, config.finalK), pool, activeIntents, config.finalK);
  timings.total = Date.now() - startedAt;

  const result: RetrievalResult = {
    chunks: coverage.chunks,
    cached: false,
    timings,
    stats: {
      lists: lists.length,
      rawMatches,
      fused: fused.length,
      pool: pool.length,
      expandedQueries: expanded.length,
      usedLegacyIndex,
      denseOnly,
      reranked,
      ...(rerankFallbackReason ? { rerankFallbackReason } : {}),
      ...(Object.keys(coverage.injected).length ? { injected: coverage.injected } : {}),
      ...(qaFirst.length ? { qaMatched: qaFirst.length } : {}),
    },
  };
  log("done", { ...result.stats, timings });
  // Never cache an empty answer: it is usually a transient failure.
  if (cacheable && result.chunks.length > 0) resultCache.set(cacheKey, result, config.cacheTtlMs);
  return result;
}
