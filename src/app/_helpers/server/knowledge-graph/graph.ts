/**
 * Knowledge graph layer: facts as subject -> relation -> object edges, built at
 * ingest from uploaded documents, queried by the agent beside hybrid search.
 *
 * Search finds passages that look like the question. It cannot follow a chain
 * of facts that sit in different places (the lane's destination -> that city's
 * warehouse -> its manager -> the manager's boss), and it cannot count or rank
 * the rows of a long table, because it only ever returns 5 passages. The graph
 * answers both: it walks edges, and it filters and sorts every row it holds.
 *
 * Everything here is pure over an edge list, so the MongoDB store and the
 * offline evaluation share one implementation.
 */

export type KgSourceType = "table" | "text" | "picture";

export type KgEdge = {
  chatbotId: string;
  subject: string;
  subjectKey: string;
  relation: string;
  relationKey: string;
  object: string;
  objectKey: string;
  /** The object read as a number (prices, counts, years), for sorting. */
  valueNum: number | null;
  filename: string;
  sourceType: KgSourceType;
  /** Section heading or table caption the fact came from. */
  context?: string;
};

export type KgTriple = {
  subject: string;
  relation: string;
  object: string;
  sourceType: KgSourceType;
  context?: string;
};

/** Lower-case, accents and punctuation folded, so "Ines Varga" == "ines  varga". */
export function entityKey(s: string): string {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[^a-z0-9€$£%.\- ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "€1,500" -> 1500, "212.40" -> 212.4, "18,400 pallets" -> 18400; not "LN-073" or "WH-07". */
export function parseNumber(s: string): number | null {
  const t = String(s ?? "").trim();
  if (!t || /^[A-Za-z]{1,4}-\d/.test(t)) return null;
  const c = t.replace(/(?<=\d),(?=\d{3}\b)/g, "");
  // A low–high range ("$1,080 – $1,260") sorts by its low end.
  const range = c.match(/^\s*(?:[a-z]{0,3}[$€£¥]\s?)?(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(?:[a-z]{0,3}[$€£¥]\s?)?\d+(?:\.\d+)?\s*([\s\S]*)$/i);
  if (range && parseNumber(`${range[1]} ${range[2]}`) !== null) return Number(range[1]);
  const m = c.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  // Only when the number is the value itself, not a figure inside a sentence.
  // "per session", "/month", "from" and currency codes describe the figure; they do not make it prose.
  const rest = c
    .replace(m[0], "")
    .replace(/\bper\s+[a-z]+|\/\s*[a-z]+|\b(from|each|only|approx\.?)\b|\b(hkd|usd|eur|gbp)\b/gi, "")
    .replace(/[\s€$£¥%,]|per|pallets?|days?|hours?|eur|usd|million|mn|m\b/gi, "");
  return rest.length <= 3 ? Number(m[0]) : null;
}

export function toEdge(t: KgTriple, chatbotId: string, filename: string): KgEdge | null {
  const subject = String(t.subject ?? "").trim();
  const relation = String(t.relation ?? "").trim();
  const object = String(t.object ?? "").trim();
  if (!subject || !relation || !object) return null;
  if (subject.length > 120 || object.length > 200 || relation.length > 80) return null;
  return {
    chatbotId,
    subject,
    subjectKey: entityKey(subject),
    relation,
    relationKey: entityKey(relation),
    object,
    objectKey: entityKey(object),
    valueNum: parseNumber(object),
    filename,
    sourceType: t.sourceType,
    ...(t.context ? { context: t.context } : {}),
  };
}

export function dedupeEdges(edges: KgEdge[]): KgEdge[] {
  const seen = new Set<string>();
  return edges.filter((e) => {
    const k = `${e.subjectKey}|${e.relationKey}|${e.objectKey}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Keys of every entity that matches a name: exact first, else containment. */
export function matchEntities(edges: KgEdge[], name: string): string[] {
  const key = entityKey(name);
  if (!key) return [];
  const all = new Set<string>();
  for (const e of edges) {
    all.add(e.subjectKey);
    all.add(e.objectKey);
  }
  if (all.has(key)) return [key];
  const partial = Array.from(all).filter((k) => k.length <= 120 && (k.includes(key) || (key.includes(k) && k.length >= 4)));
  return partial.sort((a, b) => a.length - b.length).slice(0, 5);
}

const STOP = new Set(["per", "the", "and", "for", "with", "from", "date", "time", "value", "number", "amount", "total"]);
/** Word stems of a relation name: "Opening Date" -> ["open"], "Transit days" -> ["tran", "days"]. */
const stems = (key: string) =>
  key
    .split(/[\s\-]+/)
    .filter((w) => w.length >= 4 && !STOP.has(w))
    .map((w) => w.slice(0, 4));

/**
 * The agent names a column from the question's wording ("Transit Time",
 * "Opening Date"), not the table's ("Transit days", "Opened"), so a shared word
 * stem counts as a match, not just the exact name.
 */
export function relationScore(edge: KgEdge, relation: string): number {
  const r = entityKey(relation);
  if (!r) return 2;
  if (edge.relationKey === r) return 3;
  if (edge.relationKey.includes(r) || r.includes(edge.relationKey)) return 2;
  const want = stems(r);
  if (!want.length) return 0;
  const have = new Set(stems(edge.relationKey));
  return want.some((s) => have.has(s)) ? 1 : 0;
}

/**
 * Edges for a relation name, best tier only: an exact or contained name wins,
 * and shared word stems count only when nothing better exists ("Rate per
 * pallet" must not also pick "Maximum cover per pallet").
 */
export function bestRelationKeys(edges: KgEdge[], relation: string): Set<string> {
  let best = 0;
  const byScore = new Map<number, Set<string>>();
  for (const e of edges) {
    const s = relationScore(e, relation);
    if (!s) continue;
    best = Math.max(best, s);
    (byScore.get(s) ?? byScore.set(s, new Set()).get(s)!).add(e.relationKey);
  }
  if (!best) return new Set();
  // Exact and contained names are one tier: "Destination" and "destination city" both count.
  const keys = new Set(byScore.get(best));
  if (best === 3) Array.from(byScore.get(2) ?? []).forEach((k) => keys.add(k));
  return keys;
}

export function relationMatches(edge: KgEdge, relation: string): boolean {
  return relationScore(edge, relation) > 0;
}

/** The most common relation names, so a query that matched nothing can be retried with real ones. */
export function relationNames(edges: KgEdge[], limit = 40): string[] {
  const counts = new Map<string, { name: string; n: number }>();
  for (const e of edges) {
    const c = counts.get(e.relationKey) ?? { name: e.relation, n: 0 };
    c.n++;
    counts.set(e.relationKey, c);
  }
  return Array.from(counts.values())
    .sort((a, b) => b.n - a.n)
    .slice(0, limit)
    .map((c) => c.name);
}

export type NeighborResult = { start: string[]; edges: KgEdge[]; truncated: boolean };

/**
 * Edges within `depth` steps of an entity, both directions: a "reports to"
 * edge read backwards answers "who reports to X". Entities with more than
 * `fanout` edges (a city every lane passes through) are reported but not
 * walked through, so one hub does not pull in the whole graph.
 */
export function neighbors(
  edges: KgEdge[],
  entity: string,
  depth = 2,
  opts: { limit?: number; fanout?: number } = {}
): NeighborResult {
  const limit = opts.limit ?? 60;
  const fanout = opts.fanout ?? 25;
  const start = matchEntities(edges, entity);
  const bySubject = new Map<string, KgEdge[]>();
  const byObject = new Map<string, KgEdge[]>();
  for (const e of edges) {
    (bySubject.get(e.subjectKey) ?? bySubject.set(e.subjectKey, []).get(e.subjectKey)!).push(e);
    (byObject.get(e.objectKey) ?? byObject.set(e.objectKey, []).get(e.objectKey)!).push(e);
  }
  const out: KgEdge[] = [];
  const seenEdge = new Set<KgEdge>();
  const visited = new Set<string>(start);
  let frontier = [...start];
  let truncated = false;
  for (let d = 0; d < Math.max(1, Math.min(depth, 4)) && frontier.length; d++) {
    const next: string[] = [];
    for (const key of frontier) {
      const touching = [...(bySubject.get(key) ?? []), ...(byObject.get(key) ?? [])];
      const isHub = d > 0 && touching.length > fanout;
      for (const e of isHub ? touching.slice(0, 3) : touching) {
        if (seenEdge.has(e)) continue;
        if (out.length >= limit) {
          truncated = true;
          break;
        }
        seenEdge.add(e);
        out.push(e);
        for (const k of [e.subjectKey, e.objectKey]) {
          if (!visited.has(k)) {
            visited.add(k);
            if (!isHub) next.push(k);
          }
        }
      }
      if (isHub) truncated = true;
    }
    frontier = next;
  }
  return { start, edges: out, truncated };
}

/** op compares numbers (under €100 = lt 100); without op the value must match. */
export type FilterCondition = { relation: string; value: string; op?: "eq" | "lt" | "lte" | "gt" | "gte" };

function conditionHolds(e: KgEdge, c: FilterCondition, wanted: string, wantedNum: number | null): boolean {
  const op = c.op ?? "eq";
  if (op === "eq" || wantedNum === null) return e.objectKey === wanted || (wanted.length >= 3 && e.objectKey.includes(wanted));
  if (e.valueNum === null) return false;
  if (op === "lt") return e.valueNum < wantedNum;
  if (op === "lte") return e.valueNum <= wantedNum;
  if (op === "gt") return e.valueNum > wantedNum;
  return e.valueNum >= wantedNum;
}
export type FilterResult = {
  total: number;
  rows: Array<{ entity: string; values: Record<string, string> }>;
};

/**
 * Entities whose edges satisfy every condition, optionally sorted by a numeric
 * relation: "lanes with Destination = Lyon" (count), "Origin = Rotterdam,
 * sorted by Rate per pallet ascending" (cheapest).
 */
export function filterEntities(
  edges: KgEdge[],
  where: FilterCondition[],
  sort?: { relation: string; order?: "asc" | "desc" },
  limit = 10
): FilterResult {
  const bySubject = new Map<string, KgEdge[]>();
  for (const e of edges) (bySubject.get(e.subjectKey) ?? bySubject.set(e.subjectKey, []).get(e.subjectKey)!).push(e);

  const whereKeys = where.map((c) => bestRelationKeys(edges, c.relation));
  const sortKeys = sort ? bestRelationKeys(edges, sort.relation) : new Set<string>();
  const matching: Array<{ subject: string; own: KgEdge[] }> = [];
  for (const own of Array.from(bySubject.values())) {
    const ok = where.every((c, i) => {
      const v = entityKey(c.value);
      const n = parseNumber(c.value);
      return own.some((e) => whereKeys[i].has(e.relationKey) && conditionHolds(e, c, v, n));
    });
    if (ok && where.length) matching.push({ subject: own[0].subject, own });
  }

  const sortValue = (own: KgEdge[]) => {
    if (!sort) return null;
    const e = own.find((x) => sortKeys.has(x.relationKey) && x.valueNum !== null);
    return e ? e.valueNum : null;
  };
  let rows = matching;
  if (sort) {
    const dir = sort.order === "desc" ? -1 : 1;
    rows = matching
      .filter((m) => sortValue(m.own) !== null)
      .sort((a, b) => dir * (sortValue(a.own)! - sortValue(b.own)!));
  }
  return {
    total: matching.length,
    rows: rows.slice(0, Math.max(1, Math.min(limit, 50))).map((m) => ({
      entity: m.subject,
      values: Object.fromEntries(m.own.map((e) => [e.relation, e.object])),
    })),
  };
}

/** Rank every entity that has a numeric relation, without a condition ("highest rate"). */
export function rankByRelation(edges: KgEdge[], relation: string, order: "asc" | "desc" = "desc", limit = 5) {
  const keys = bestRelationKeys(edges.filter((e) => e.valueNum !== null), relation);
  const withValue = edges.filter((e) => keys.has(e.relationKey) && e.valueNum !== null);
  const dir = order === "desc" ? -1 : 1;
  const top = withValue.sort((a, b) => dir * (a.valueNum! - b.valueNum!)).slice(0, limit);
  const bySubject = new Map<string, KgEdge[]>();
  for (const e of edges) (bySubject.get(e.subjectKey) ?? bySubject.set(e.subjectKey, []).get(e.subjectKey)!).push(e);
  return {
    total: withValue.length,
    rows: top.map((e) => ({
      entity: e.subject,
      values: Object.fromEntries((bySubject.get(e.subjectKey) ?? [e]).map((x) => [x.relation, x.object])),
    })),
  };
}

/** Text the agent reads back from a graph query. */
export function formatEdges(result: NeighborResult): string {
  if (!result.start.length) return "No matching entity in the knowledge graph.";
  const lines = result.edges.map(
    (e) => `- ${e.subject} -> ${e.relation} -> ${e.object}  (${e.filename}${e.context ? ` · ${e.context}` : ""})`
  );
  return [
    `Facts linked to ${result.start.join(", ")}${result.truncated ? " (some links left out: ask about a narrower entity)" : ""}:`,
    ...lines,
  ].join("\n");
}

export function formatRows(result: FilterResult, what: string): string {
  if (!result.total) return `No entities in the knowledge graph match ${what}.`;
  const lines = result.rows.map(
    (r) => `- ${r.entity}: ${Object.entries(r.values).map(([k, v]) => `${k} = ${v}`).join("; ")}`
  );
  const shown = result.rows.length < result.total ? ` (showing ${result.rows.length})` : "";
  return [`${result.total} match ${what}${shown}:`, ...lines].join("\n");
}
