/**
 * Pure ranking steps of the hybrid retriever: merge ranked lists with
 * reciprocal rank fusion, pick the pool the reranker sees, and keep chunks a
 * question type needs. No network, no SDKs, so it is tested offline.
 */

export type Match = {
  id?: string;
  score?: number;
  metadata?: Record<string, unknown>;
};

/** One chunk as /api/pinecone has always returned it to callers. */
export type KnowledgeChunk = {
  content: string;
  source: string;
  filename: string;
  score: number;
  source_url: string;
  dimensions: string | Record<string, never>;
  image_path: string;
  chunk_type: string;
  fact_type: string;
  section_role: string;
  heading_path: string;
  element_type: string;
  rerankScore?: number;
  fusedScore?: number;
};

export type FusedCandidate = {
  key: string;
  match: Match;
  /** Highest raw Pinecone score seen for this chunk in any list. */
  rawScore: number;
  /** Sum of 1 / (k + rank) over every list the chunk appeared in. */
  fusedScore: number;
};

/** A question type that must keep certain chunks in the answer context. */
export type IntentRule = {
  name: string;
  matchesQuery: (query: string) => boolean;
  matchesChunk: (chunk: KnowledgeChunk) => boolean;
  /** How many matching chunks to reserve for the reranker and to inject. */
  max: number;
};

export const RRF_K = 60;

function text(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

export function matchContent(match: Match): string {
  return text(match.metadata?.content);
}

/**
 * Same text means same chunk, whatever file it came from: a document uploaded
 * twice used to fill two of the five context slots with one passage.
 */
export function dedupeKey(match: Match): string {
  return matchContent(match).replace(/\s+/g, " ").trim() + "\u0000" + text(match.metadata?.image_path);
}

/**
 * Reciprocal rank fusion over several ranked lists (main hybrid search, fact
 * pools, query variations, legacy index). Ranks are comparable across lists
 * where raw scores are not: a short fact vector and a long page chunk score on
 * different scales, and so do dense-only and hybrid queries.
 */
export function fuseRankedLists(
  lists: Match[][],
  options: { k?: number; keep?: (match: Match) => boolean } = {}
): FusedCandidate[] {
  const k = options.k ?? RRF_K;
  const byKey = new Map<string, FusedCandidate>();
  for (const list of lists) {
    const seenInList = new Set<string>();
    list.forEach((match, rank) => {
      if (!matchContent(match).trim()) return;
      if (options.keep && !options.keep(match)) return;
      const key = dedupeKey(match);
      // A chunk listed twice in one list counts once, at its best rank.
      if (seenInList.has(key)) return;
      seenInList.add(key);
      const score = typeof match.score === "number" ? match.score : 0;
      const contribution = 1 / (k + rank + 1);
      const existing = byKey.get(key);
      if (existing) {
        existing.fusedScore += contribution;
        if (score > existing.rawScore) {
          existing.rawScore = score;
          existing.match = match;
        }
      } else {
        byKey.set(key, { key, match, rawScore: score, fusedScore: contribution });
      }
    });
  }
  return Array.from(byKey.values()).sort(
    (a, b) => b.fusedScore - a.fusedScore || b.rawScore - a.rawScore
  );
}

export function toKnowledgeChunk(candidate: FusedCandidate): KnowledgeChunk {
  const m = candidate.match.metadata ?? {};
  let content = text(m.content);
  if (m.image_path) content += `<img src=${m.image_path} />`;
  return {
    content,
    source: text(m.source),
    filename: text(m.filename),
    score: candidate.rawScore,
    source_url: text(m.source_url || m.link),
    dimensions: m.dimensions ? JSON.stringify(m.dimensions) : {},
    image_path: text(m.image_path),
    chunk_type: text(m.chunk_type),
    fact_type: text(m.fact_type),
    section_role: text(m.section_role),
    heading_path: text(m.heading_path),
    element_type: text(m.element_type || m.type),
    fusedScore: candidate.fusedScore,
  };
}

/**
 * The pool sent to the reranker: the best page chunks plus reserved slots for
 * short fact chunks (site facts, document facts) and for chunks an active
 * intent needs. Without the reserve, facts lose to long page chunks on score
 * and the reranker never sees them.
 */
export function selectRerankPool(
  ranked: KnowledgeChunk[],
  options: {
    poolSize: number;
    siteFactReserve: number;
    docFactReserve: number;
    /** Slots kept for the business's own Q&A answers. */
    qaReserve?: number;
    activeIntents?: IntentRule[];
  }
): KnowledgeChunk[] {
  const reserved: KnowledgeChunk[] = [];
  const taken = new Set<KnowledgeChunk>();
  const reserve = (chunks: KnowledgeChunk[], limit: number) => {
    let added = 0;
    for (const chunk of chunks) {
      if (added >= limit) break;
      if (taken.has(chunk)) continue;
      taken.add(chunk);
      reserved.push(chunk);
      added++;
    }
  };

  for (const intent of options.activeIntents ?? []) {
    reserve(ranked.filter(intent.matchesChunk), intent.max * 2);
  }
  reserve(ranked.filter((c) => c.chunk_type === "doc_fact"), options.docFactReserve);
  reserve(ranked.filter((c) => c.chunk_type === "site_fact"), options.siteFactReserve);
  reserve(ranked.filter((c) => c.source === "qa"), options.qaReserve ?? 0);

  const pageSlots = Math.max(1, options.poolSize - reserved.length);
  const pages = ranked.filter((c) => !taken.has(c)).slice(0, pageSlots);
  return [...pages, ...reserved];
}

/**
 * After reranking, make sure each active intent still has at least one of
 * its chunks in the final context; if not, put the best few in front.
 */
export function ensureIntentCoverage(
  finalChunks: KnowledgeChunk[],
  pool: KnowledgeChunk[],
  activeIntents: IntentRule[],
  finalK: number
): { chunks: KnowledgeChunk[]; injected: Record<string, number> } {
  let chunks = finalChunks;
  const injected: Record<string, number> = {};
  for (const intent of activeIntents) {
    if (chunks.some(intent.matchesChunk)) continue;
    const inject = pool.filter((c) => intent.matchesChunk(c) && !chunks.includes(c)).slice(0, intent.max);
    if (!inject.length) continue;
    chunks = [...inject, ...chunks].slice(0, finalK);
    injected[intent.name] = inject.length;
  }
  return { chunks, injected };
}

export function normalizeQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, " ").replace(/[?.!]+$/, "").trim();
}

/** Parse the multi-query prompt's <questions> block into extra queries. */
export function parseQueryVariations(response: string, original: string, max: number): string[] {
  const block = response.match(/<questions>(.*?)<\/questions>/s);
  if (!block) return [];
  const seen = new Set([normalizeQuery(original)]);
  const out: string[] = [];
  for (const line of block[1].split("\n")) {
    const q = line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim();
    if (!q) continue;
    const norm = normalizeQuery(q);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(q);
    if (out.length >= max) break;
  }
  return out;
}

// --- Q&A question match -----------------------------------------------------
//
// A business's Q&A pairs are its own wording of an answer. When the customer
// asks nearly the question a pair was written for, that pair is the answer, but
// on score it can lose to a longer page that shares more words with the
// question (seen on the EPT copy: "How much is the osteopathy treatment?" was
// answered from the Q&A "How much is Osteopathy?" only one time in three).

const QUESTION_STOPWORDS = new Set(
  (
    "a an the is are am was were be been do does did can could would should will shall may might i you your yours " +
    "we our us my me it its this that these those to of in on at for with about and or there any some what when " +
    "where who whom which why how have has had just please per get tell know want like"
  ).split(" ")
);
const PRICE_WORDS = new Set(["cost", "costs", "price", "prices", "pricing", "much", "fee", "fees", "charge", "charges", "rate", "rates"]);

/** The meaningful words of a question: lower case, plural "s" dropped, price words as one. */
export function questionTerms(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/\b([a-z])\.(?=[a-z]\.?)/g, "$1") // F.I.R.E -> fire
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const terms = new Set<string>();
  for (const w of words) {
    if (QUESTION_STOPWORDS.has(w)) continue;
    if (PRICE_WORDS.has(w)) {
      terms.add("price");
      continue;
    }
    terms.add(w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  }
  return terms;
}

/** The question of a stored Q&A chunk ({"question":"...","answer":"..."}); null for a later piece of a long answer. */
export function qaQuestion(content: string): string | null {
  const m = content.match(/^\s*\{\s*"question"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1];
  }
}

/**
 * How closely a Q&A question matches what was asked, 0 to 1. A match needs
 * nearly every word of the stored question in the asked one (0.8) and most of
 * the asked words in the stored question (0.6), so a general stored question
 * ("What are your Holiday camps?") does not claim a specific one ("What are the
 * dates of the October holiday camp?").
 */
export function qaMatchScore(storedQuestion: string, asked: string): number {
  const q = questionTerms(storedQuestion);
  const a = questionTerms(asked);
  if (!q.size || !a.size) return 0;
  let shared = 0;
  q.forEach((t) => {
    if (a.has(t)) shared++;
  });
  if (shared < Math.min(2, q.size, a.size)) return 0;
  const ofStored = shared / q.size;
  const ofAsked = shared / a.size;
  return ofStored >= 0.8 && ofAsked >= 0.6 ? (ofStored + ofAsked) / 2 : 0;
}

/** Q&A chunks whose question closely matches any of the asked texts, best first. */
export function matchingQaChunks(candidates: KnowledgeChunk[], askedTexts: string[], max: number): KnowledgeChunk[] {
  const asked = askedTexts.map((t) => t.trim()).filter(Boolean);
  const scored: Array<{ chunk: KnowledgeChunk; score: number }> = [];
  for (const chunk of candidates) {
    if (chunk.source !== "qa") continue;
    const question = qaQuestion(chunk.content);
    if (!question) continue;
    // A pair may hold several phrasings, one per line.
    const phrasings = question.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const score = Math.max(0, ...phrasings.flatMap((p) => asked.map((a) => qaMatchScore(p, a))));
    if (score > 0) scored.push({ chunk, score });
  }
  return scored.sort((x, y) => y.score - x.score).slice(0, max).map((s) => s.chunk);
}
