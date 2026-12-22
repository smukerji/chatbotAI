/**
 * Offline tests for the hybrid retriever: fusion, rerank pool, intent
 * coverage, caching, time budgets and fallbacks. Fake search/embedding
 * clients, so no network and the same result every run.
 *
 *   node --experimental-strip-types --test scripts/hybrid-retriever.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ensureIntentCoverage,
  fuseRankedLists,
  parseQueryVariations,
  matchingQaChunks,
  qaMatchScore,
  qaQuestion,
  questionTerms,
  selectRerankPool,
  toKnowledgeChunk,
  type IntentRule,
  type KnowledgeChunk,
  type Match,
} from "../src/app/_helpers/server/rag/fusion.ts";
import { TtlCache } from "../src/app/_helpers/server/rag/ttl-cache.ts";
import {
  invalidateRetrievalCache,
  retrieveKnowledge,
  type RetrieverDeps,
} from "../src/app/_helpers/server/rag/hybrid-retriever.ts";

const m = (content: string, score: number, extra: Record<string, unknown> = {}): Match => ({
  score,
  metadata: { content, source: "file", ...extra },
});

const chunk = (content: string, extra: Partial<KnowledgeChunk> = {}): KnowledgeChunk => ({
  ...toKnowledgeChunk({ key: content, match: m(content, 0), rawScore: 0, fusedScore: 0 }),
  ...extra,
});

let uniq = 0;
/** Each test uses its own bot id so the module-level cache never leaks between tests. */
const input = (query: string) => ({ query, chatbotId: `bot-${++uniq}`, namespace: "ns" });

function fakeDeps(overrides: Partial<RetrieverDeps> = {}) {
  const calls = { dense: 0, sparse: 0, hybrid: [] as Array<Record<string, unknown>>, legacy: 0, rerank: 0 };
  const deps: RetrieverDeps = {
    embedDense: async (t) => {
      calls.dense++;
      return [t.length];
    },
    embedSparse: async () => {
      calls.sparse++;
      return { indices: [1], values: [1] };
    },
    queryHybrid: async (args) => {
      calls.hybrid.push(args.filter);
      const type = (args.filter.chunk_type as { $eq?: string } | undefined)?.$eq;
      if (type === "site_fact") return [m("Phone: 5631 8018", 0.2, { chunk_type: "site_fact" })];
      if (type === "doc_fact") return [];
      return [m("page about pricing", 0.9), m("page about hours", 0.8), m("page about staff", 0.7)];
    },
    queryLegacyDense: async () => {
      calls.legacy++;
      return [m("legacy chunk", 0.5)];
    },
    rerank: async (_q, docs, topN) => {
      calls.rerank++;
      return [...docs].reverse().slice(0, topN);
    },
    ...overrides,
  };
  return { deps, calls };
}

test("RRF rewards chunks found by several lists over one high raw score", () => {
  const fused = fuseRankedLists([
    [m("A", 0.99), m("B", 0.5)],
    [m("B", 0.4), m("C", 0.3)],
    [m("B", 0.1)],
  ]);
  assert.equal(fused[0].match.metadata?.content, "B");
  assert.equal(fused[0].rawScore, 0.5, "keeps the best raw score seen");
  assert.deepEqual(fused.map((f) => f.match.metadata?.content), ["B", "A", "C"]);
});

test("fusion drops empty chunks and those keepMatch rejects, and dedupes within a list", () => {
  const fused = fuseRankedLists(
    [[m("A", 1), m("A", 0.9), m("", 0.8), m("bad", 0.7)]],
    { keep: (x) => x.metadata?.content !== "bad" }
  );
  assert.deepEqual(fused.map((f) => f.match.metadata?.content), ["A"]);
  assert.ok(Math.abs(fused[0].fusedScore - 1 / 61) < 1e-12, "a duplicate in one list counts once");
});

test("the same passage from two uploads takes one slot, not two", () => {
  const fused = fuseRankedLists([[m("Refunds take 5-7 days.", 0.9, { filename: "a.pdf" }), m("Refunds  take 5-7 days.\n", 0.8, { filename: "b.pdf" })]]);
  assert.equal(fused.length, 1);
});

test("toKnowledgeChunk keeps the response shape /api/pinecone always returned", () => {
  const c = toKnowledgeChunk({
    key: "k",
    match: m("hello", 0.4, { link: "https://x.test", image_path: "i.png", dimensions: { w: 1 }, type: "table" }),
    rawScore: 0.4,
    fusedScore: 0.01,
  });
  assert.equal(c.content, "hello<img src=i.png />");
  assert.equal(c.source_url, "https://x.test");
  assert.equal(c.dimensions, '{"w":1}');
  assert.equal(c.element_type, "table");
  assert.equal(c.score, 0.4);
});

test("rerank pool reserves fact slots even when pages fill the candidate limit", () => {
  const ranked = [
    ...Array.from({ length: 10 }, (_, i) => chunk(`page ${i}`)),
    chunk("site fact", { chunk_type: "site_fact" }),
    chunk("doc fact", { chunk_type: "doc_fact" }),
  ];
  const pool = selectRerankPool(ranked, { poolSize: 5, siteFactReserve: 1, docFactReserve: 1 });
  assert.equal(pool.length, 5);
  assert.ok(pool.some((c) => c.content === "site fact"));
  assert.ok(pool.some((c) => c.content === "doc fact"));
  assert.equal(pool.filter((c) => c.content.startsWith("page")).length, 3);
});

test("intent coverage injects a matching chunk the reranker dropped", () => {
  const rule: IntentRule = {
    name: "escalation",
    matchesQuery: (q) => /escalat/i.test(q),
    matchesChunk: (c) => /Escalates to/.test(c.content),
    max: 2,
  };
  const pool = [chunk("a"), chunk("b"), chunk("Escalates to: Duty Manager")];
  const { chunks, injected } = ensureIntentCoverage([pool[0], pool[1]], pool, [rule], 2);
  assert.equal(chunks[0].content, "Escalates to: Duty Manager");
  assert.equal(chunks.length, 2);
  assert.deepEqual(injected, { escalation: 1 });
});

test("query variations: parsed, numbered lines cleaned, original and duplicates removed", () => {
  const out = parseQueryVariations(
    "<questions>\n1. What time is check-in?\n- what time is check-in\nCheck in hours?\n\n</questions>",
    "What time is check-in",
    5
  );
  assert.deepEqual(out, ["Check in hours?"]);
  assert.deepEqual(parseQueryVariations("no tags", "q", 3), []);
});

test("TtlCache expires entries and evicts the least recently used", () => {
  let now = 0;
  const cache = new TtlCache<number>(100, 2, () => now);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.get("a");
  cache.set("c", 3);
  assert.equal(cache.get("b"), undefined, "b was least recently used");
  assert.equal(cache.get("a"), 1);
  now = 150;
  assert.equal(cache.get("a"), undefined, "expired");
});

test("one embedding feeds the main, site-fact and doc-fact searches in parallel", async () => {
  const { deps, calls } = fakeDeps();
  const r = await retrieveKnowledge(input("opening hours"), deps, { finalK: 3, cacheTtlMs: 0 });
  assert.equal(calls.dense, 1);
  assert.equal(calls.sparse, 1);
  // dense + keyword page searches, site facts, doc facts, Q&A
  assert.equal(calls.hybrid.length, 5);
  assert.equal(calls.legacy, 0);
  assert.equal(r.stats.reranked, true);
  assert.equal(r.chunks.length, 3);
  assert.ok(calls.hybrid.every((f) => (f.chatbotId as { $eq: string }).$eq.startsWith("bot-")), "always filtered by bot");
});

test("rrf runs page search as separate dense (alpha 1) and keyword (alpha 0) lists; convex as one", async () => {
  const alphas: number[] = [];
  const { deps } = fakeDeps();
  const record: RetrieverDeps["queryHybrid"] = async (args) => {
    if (!args.filter.chunk_type && !args.filter.source) alphas.push(args.alpha);
    return deps.queryHybrid(args);
  };
  await retrieveKnowledge(input("q"), { ...deps, queryHybrid: record }, { cacheTtlMs: 0 });
  assert.deepEqual([...alphas].sort(), [0, 1]);
  alphas.length = 0;
  await retrieveKnowledge(input("q"), { ...deps, queryHybrid: record }, { cacheTtlMs: 0, fusion: "convex", alpha: 0.3 });
  assert.deepEqual(alphas, [0.3]);
});

test("a chunk only the dense search finds still reaches the reranker", async () => {
  let pool: KnowledgeChunk[] = [];
  const { deps } = fakeDeps({
    queryHybrid: async (args) => {
      if (args.filter.chunk_type || args.filter.source) return [];
      if (args.alpha === 1) return [m("refunds take 5-7 business days", 0.8)];
      return Array.from({ length: 40 }, (_, i) => m(`keyword page ${i}`, 9 - i * 0.1));
    },
    rerank: async (_q, docs, topN) => {
      pool = docs;
      return docs.filter((d) => d.content.startsWith("refunds")).concat(docs).slice(0, topN);
    },
  });
  const r = await retrieveKnowledge(input("how long do refunds take"), deps, { cacheTtlMs: 0, poolSize: 10 });
  assert.ok(pool.some((d) => d.content.startsWith("refunds")), "dense rank 1 makes the pool");
  assert.equal(r.chunks[0].content, "refunds take 5-7 business days");
});

test("the legacy index is searched only when the hybrid index has nothing for the bot", async () => {
  const { deps, calls } = fakeDeps({ queryHybrid: async () => [] });
  const r = await retrieveKnowledge(input("anything"), deps, { cacheTtlMs: 0 });
  assert.equal(calls.legacy, 1);
  assert.equal(calls.dense, 1, "legacy search reuses the dense vector");
  assert.equal(r.stats.usedLegacyIndex, true);
  assert.equal(r.chunks[0].content, "legacy chunk");
});

test("a slow reranker falls back to fused order within the time budget", async () => {
  const { deps } = fakeDeps({ rerank: () => new Promise((resolve) => setTimeout(() => resolve([]), 2000)) });
  const started = Date.now();
  const r = await retrieveKnowledge(input("pricing"), deps, { rerankTimeoutMs: 50, finalK: 2, cacheTtlMs: 0 });
  assert.ok(Date.now() - started < 1000);
  assert.equal(r.stats.reranked, false);
  assert.match(r.stats.rerankFallbackReason ?? "", /exceeded/);
  assert.equal(r.chunks[0].content, "page about pricing");
});

test("reranker down: fact chunks do not get a second vote from their own fact search", async () => {
  // Found once by the main search (rank 3) and again by the fact search: in
  // the fused order that double vote lifts it above the page that answers.
  const fact = m("Relation: inquiry next step is booking", 0.8, { chunk_type: "doc_fact" });
  const { deps } = fakeDeps({
    queryHybrid: async (args) => {
      const type = (args.filter.chunk_type as { $eq?: string } | undefined)?.$eq;
      if (type === "doc_fact") return [fact];
      if (type === "site_fact") return [];
      return [m("Check-in time is 3:00 PM", 0.9), m("page about hours", 0.85), fact];
    },
    rerank: async () => {
      throw new Error("Pinecone rerank failed (404)");
    },
  });
  const r = await retrieveKnowledge(input("check-in"), deps, { finalK: 2, cacheTtlMs: 0 });
  assert.equal(r.stats.reranked, false);
  assert.deepEqual(
    r.chunks.map((c) => c.content),
    ["Check-in time is 3:00 PM", "page about hours"]
  );
});

test("keyword embedding down: the question is still answered from the meaning search alone", async () => {
  const alphas: number[] = [];
  const { deps } = fakeDeps({
    embedSparse: async () => {
      throw new Error("sparse model unavailable");
    },
  });
  const record: RetrieverDeps["queryHybrid"] = async (args) => {
    alphas.push(args.alpha);
    assert.equal(args.sparse.indices.length, 0);
    return deps.queryHybrid(args);
  };
  // Fresh text: the embedding cache would otherwise skip the failing embedder.
  const r = await retrieveKnowledge(input("sparse-down question"), { ...deps, queryHybrid: record }, { cacheTtlMs: 0 });
  assert.equal(r.stats.denseOnly, true);
  assert.ok(alphas.every((a) => a === 1), "every search uses the dense side only");
  assert.equal(alphas.length, 4, "one dense page search plus the two fact pools and the Q&A pool");
  assert.ok(r.chunks.length > 0);
});

test("dense embedding down: the error surfaces instead of an empty answer", async () => {
  const { deps } = fakeDeps({
    embedDense: async () => {
      throw new Error("openai down");
    },
  });
  await assert.rejects(retrieveKnowledge(input("dense-down question"), deps, { cacheTtlMs: 0 }), /openai down/);
});

test("a failing fact search does not sink the request", async () => {
  const { deps } = fakeDeps({
    queryHybrid: async (args) => {
      if (args.filter.chunk_type) throw new Error("boom");
      return [m("page", 0.5)];
    },
  });
  const r = await retrieveKnowledge(input("q"), deps, { cacheTtlMs: 0 });
  assert.equal(r.chunks.length, 1);
});

test("query expansion slower than its budget is skipped, not waited for", async () => {
  const { deps, calls } = fakeDeps({
    expandQuery: () => new Promise((resolve) => setTimeout(() => resolve(["late"]), 2000)),
  });
  const started = Date.now();
  const r = await retrieveKnowledge(input("q"), deps, { expansion: true, expansionTimeoutMs: 50 });
  assert.ok(Date.now() - started < 1000);
  assert.equal(r.stats.expandedQueries, 0);
  assert.equal(calls.hybrid.length, 5);
});

test("expanded queries add searches whose results are fused in", async () => {
  const { deps, calls } = fakeDeps({ expandQuery: async () => ["v1", "v2", "v3"] });
  const r = await retrieveKnowledge(input("q"), deps, { expansion: true, maxExpandedQueries: 2 });
  assert.equal(r.stats.expandedQueries, 2);
  // 5 for the question, then dense + keyword for each of 2 variations
  assert.equal(calls.hybrid.length, 9);
});

test("repeat questions are served from cache until invalidated; empty answers are never cached", async () => {
  const { deps, calls } = fakeDeps();
  const i = input("What are your hours?");
  await retrieveKnowledge(i, deps);
  const second = await retrieveKnowledge({ ...i, query: "what are your hours" }, deps);
  assert.equal(second.cached, true, "normalized question hits the cache");
  assert.equal(calls.dense, 1);
  invalidateRetrievalCache(i.chatbotId);
  const third = await retrieveKnowledge(i, deps);
  assert.equal(third.cached, false);

  const empty = fakeDeps({ queryHybrid: async () => [], queryLegacyDense: undefined });
  const e = input("nothing");
  await retrieveKnowledge(e, empty.deps);
  const again = await retrieveKnowledge(e, empty.deps);
  assert.equal(again.cached, false);
});

test("a stalled Pinecone request is cut off and retried on a fresh attempt", async () => {
  const { retryingFetch } = await import("../src/app/_helpers/server/rag/retrying-fetch.ts");
  let calls = 0;
  const fetchFn = (async (_input: unknown, init: { signal: AbortSignal }) => {
    calls++;
    if (calls === 1) {
      // Hangs until aborted, like the 27s queries seen in the e2e run.
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    return new Response("ok");
  }) as unknown as typeof fetch;
  const started = Date.now();
  const r = await retryingFetch({ attemptTimeoutMs: 50, backoffMs: 1, fetchFn })("https://x", {});
  assert.equal(await r.text(), "ok");
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 1000);
});

test("a request the caller cancelled is not retried", async () => {
  const { retryingFetch } = await import("../src/app/_helpers/server/rag/retrying-fetch.ts");
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    throw new Error("aborted by caller");
  }) as unknown as typeof fetch;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(retryingFetch({ fetchFn })("https://x", { signal: controller.signal }));
  assert.equal(calls, 1);
});

// --- Q&A question match ---

const qa = (question: string, answer: string) => JSON.stringify({ question, answer });

test("Q&A question is read from the stored JSON; a later piece of a long answer has none", () => {
  assert.equal(qaQuestion(qa("How much is Osteopathy?", "$800/30min")), "How much is Osteopathy?");
  assert.equal(qaQuestion('and never boring. You will learn"'), null);
});

test("question terms drop filler words, merge price words and read F.I.R.E as fire", () => {
  assert.deepEqual(Array.from(questionTerms("How much does F.I.R.E training cost?")).sort(), ["fire", "price", "training"]);
});

test("a close rewording of a stored question matches; a shared topic word alone does not", () => {
  assert.ok(qaMatchScore("How much is Osteopathy?", "How much is the osteopathy treatment?") > 0);
  assert.ok(qaMatchScore("How much does Small Group Personal Training cost?", "How much is F.I.R.E small group training per session?") > 0);
  assert.equal(qaMatchScore("What are your Holiday camps?", "What are the dates of the October holiday camp?"), 0);
  assert.equal(qaMatchScore("How much is youth fire?", "How much is F.I.R.E small group training per session?"), 0);
  assert.equal(qaMatchScore("What is youth fire?", "What are the dates of the October youth fire holiday camp?"), 0);
  assert.equal(qaMatchScore("Do you offer a trial sessions?", "Can I book a free trial session first?"), 0);
});

test("matching Q&A chunks: only Q&A, best first, any phrasing line counts", () => {
  const chunks = [
    chunk(qa("What is your address?", "Unit C"), { source: "qa" }),
    chunk("What is your address? page text", { source: "crawling" }),
    chunk(qa("Where are you?\nWhat is your exact studio address?", "Unit C, 11/F"), { source: "qa" }),
  ];
  // "What is your address?" shares only one of the three asked words: no match.
  const found = matchingQaChunks(chunks, ["What is your exact studio address?"], 2);
  assert.equal(found.length, 1);
  assert.equal(qaQuestion(found[0].content), "Where are you?\nWhat is your exact studio address?");
});

test("rerank pool reserves Q&A slots", () => {
  const ranked = [...Array.from({ length: 10 }, (_, i) => chunk(`page ${i}`)), chunk(qa("q", "a"), { source: "qa" })];
  const pool = selectRerankPool(ranked, { poolSize: 5, siteFactReserve: 0, docFactReserve: 0, qaReserve: 1 });
  assert.ok(pool.some((c) => c.source === "qa"));
});

test("a Q&A pair for the customer's own question goes first, even when the rewrite and the reranker miss it", async () => {
  const osteo = m(qa("How much is Osteopathy?", "$800/30min or $1200/60min"), 0.3, { source: "qa" });
  const queries: string[] = [];
  const { deps } = fakeDeps({
    embedDense: async (t) => {
      queries.push(t);
      return [t.length];
    },
    queryHybrid: async (args) => {
      if ((args.filter.source as { $eq?: string } | undefined)?.$eq === "qa") return [osteo];
      if (args.filter.chunk_type) return [];
      return [m("Holistic therapy packages page", 0.9), m("Rehab page", 0.8), m("Team page", 0.7)];
    },
    // The reranker prefers the long pages.
    rerank: async (_q, docs, topN) => docs.filter((d) => d.source !== "qa").slice(0, topN),
  });
  const r = await retrieveKnowledge(
    {
      ...input("Please provide current pricing details and package information for osteopathy services"),
      customerQuery: "How much is the osteopathy treatment?",
    },
    deps,
    { finalK: 3, cacheTtlMs: 0 }
  );
  assert.ok(queries.includes("How much is the osteopathy treatment?"), "the customer's own words are searched");
  assert.equal(qaQuestion(r.chunks[0].content), "How much is Osteopathy?");
  assert.equal(r.chunks.length, 3);
  assert.equal(r.stats.qaMatched, 1);
});

test("no Q&A match: the reranked order is left alone", async () => {
  const { deps } = fakeDeps();
  const r = await retrieveKnowledge(input("opening hours"), deps, { finalK: 3, cacheTtlMs: 0 });
  assert.equal(r.stats.qaMatched, undefined);
});
