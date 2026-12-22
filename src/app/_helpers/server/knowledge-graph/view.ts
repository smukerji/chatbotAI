/**
 * Read-only views of a bot's knowledge graph for the owner's "Knowledge graph"
 * page: a summary, the network around one item, and the most-linked items.
 *
 * Only names become dots. Numbers ("€212.40", "18,400") and long phrases stay
 * as facts on their item, otherwise every price would be a dot of its own and
 * the picture would be noise.
 *
 * Each dot gets a group so the page can colour like with like without knowing
 * the business: an item that heads table rows takes its table ("8 Lane
 * Tariffs"); a value takes the column it fills ("Destination"). Pure over an
 * edge list, like graph.ts.
 */
import { entityKey, type KgEdge, type KgSourceType } from "./graph.ts";

export type GraphNode = {
  id: string;
  label: string;
  group: string;
  links: number;
  /** 0 = the item in the middle, 1 = linked to it, 2 = one step further. */
  hop?: number;
};
export type GraphLink = { source: string; target: string; relation: string; sourceType: KgSourceType };
export type GraphFact = {
  subject: string;
  relation: string;
  object: string;
  sourceType: KgSourceType;
  context?: string;
  filename: string;
};
export type GraphSummary = {
  total: number;
  bySource: Record<KgSourceType, number>;
  files: { filename: string; links: number }[];
  items: number;
  suggestions: string[];
};
export type GraphView = {
  focus: GraphNode | null;
  nodes: GraphNode[];
  links: GraphLink[];
  facts: GraphFact[];
  groups: { group: string; count: number }[];
  truncated: boolean;
};

const MAX_LABEL = 48;

/** Whether an object is a name worth a dot of its own. */
export function isEntityValue(e: KgEdge): boolean {
  if (e.valueNum !== null && e.valueNum !== undefined) return false;
  const o = e.object.trim();
  if (!o || o.length > MAX_LABEL) return false;
  if (/^\d/.test(o) && !/^[A-Za-z]{1,4}-\d/.test(o)) return false;
  if (/[=:;]/.test(o) || o.split(/\s+/).length > 6) return false;
  return true;
}

type Index = {
  label: Map<string, string>;
  out: Map<string, KgEdge[]>;
  inc: Map<string, KgEdge[]>;
  group: Map<string, string>;
};

function push(m: Map<string, KgEdge[]>, k: string, e: KgEdge) {
  const a = m.get(k);
  if (a) a.push(e);
  else m.set(k, [e]);
}

function mostCommon(values: string[]): string | undefined {
  const c = new Map<string, number>();
  for (const v of values) if (v) c.set(v, (c.get(v) ?? 0) + 1);
  let best: string | undefined;
  let n = 0;
  for (const [v, k] of Array.from(c)) if (k > n) (best = v), (n = k);
  return best;
}

/**
 * Relations that hold the same kind of value share a name: "Origin" and
 * "Destination" both hold cities, so a city is coloured the same whichever
 * one points at it. Two relations join when they share two or more values.
 */
function relationFamilies(edges: KgEdge[]): Map<string, string> {
  const values = new Map<string, Set<string>>();
  const name = new Map<string, string>();
  const uses = new Map<string, number>();
  for (const e of edges) {
    if (!isEntityValue(e)) continue;
    if (!values.has(e.relationKey)) values.set(e.relationKey, new Set());
    values.get(e.relationKey)!.add(e.objectKey);
    if (!name.has(e.relationKey)) name.set(e.relationKey, e.relation);
    uses.set(e.relationKey, (uses.get(e.relationKey) ?? 0) + 1);
  }
  const parent = new Map<string, string>(Array.from(values.keys()).map((k) => [k, k]));
  const find = (k: string): string => (parent.get(k) === k ? k : find(parent.get(k)!));
  const keys = Array.from(values.keys());
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const a = values.get(keys[i])!;
      const b = values.get(keys[j])!;
      let shared = 0;
      for (const v of Array.from(a)) if (b.has(v) && ++shared >= 2) break;
      if (shared >= 2) parent.set(find(keys[i]), find(keys[j]));
    }
  }
  const members = new Map<string, string[]>();
  for (const k of keys) {
    const r = find(k);
    if (!members.has(r)) members.set(r, []);
    members.get(r)!.push(k);
  }
  const out = new Map<string, string>();
  for (const ms of Array.from(members.values())) {
    const top = ms.sort((a, b) => (uses.get(b) ?? 0) - (uses.get(a) ?? 0)).slice(0, 2).map((k) => name.get(k)!);
    for (const k of ms) out.set(k, top.join(" / "));
  }
  return out;
}

export function buildIndex(edges: KgEdge[]): Index {
  const label = new Map<string, string>();
  const out = new Map<string, KgEdge[]>();
  const inc = new Map<string, KgEdge[]>();
  for (const e of edges) {
    if (!label.has(e.subjectKey)) label.set(e.subjectKey, e.subject);
    push(out, e.subjectKey, e);
    if (isEntityValue(e)) {
      if (!label.has(e.objectKey)) label.set(e.objectKey, e.object);
      push(inc, e.objectKey, e);
    }
  }
  const family = relationFamilies(edges);
  const group = new Map<string, string>();
  for (const k of Array.from(label.keys())) {
    const o = out.get(k) ?? [];
    const tableCtx = mostCommon(o.filter((e) => e.sourceType === "table").map((e) => e.context ?? ""));
    const asValue = mostCommon((inc.get(k) ?? []).map((e) => family.get(e.relationKey) ?? e.relation));
    const tableRows = o.filter((e) => e.sourceType === "table");
    // A table row's item takes its table's name; without one (some extractions
    // send tables with no heading), the table's first column names the group.
    const g =
      tableRows.length >= 2
        ? tableCtx
          ? tableCtx.replace(/^\d+(\.\d+)*\s+/, "")
          : `Rows with ${tableRows[0].relation}`
        : asValue ?? (o[0]?.sourceType === "picture" ? "From pictures" : "Other");
    group.set(k, g);
  }
  return { label, out, inc, group };
}

function linkCount(ix: Index, k: string): number {
  return (ix.out.get(k)?.filter(isEntityValue).length ?? 0) + (ix.inc.get(k)?.length ?? 0);
}

/**
 * Links weighted by how exact they are: from tables and pictures in full, from
 * prose a quarter. Prose links are looser ("shared lessons from"), so a busy
 * paragraph topic should not be what an owner sees first.
 */
function solidLinks(ix: Index, k: string): number {
  return [...(ix.out.get(k) ?? []).filter(isEntityValue), ...(ix.inc.get(k) ?? [])].reduce(
    (n, e) => n + (e.sourceType === "text" ? 0.25 : 1),
    0
  );
}

function node(ix: Index, k: string, hop?: number): GraphNode {
  return { id: k, label: ix.label.get(k) ?? k, group: ix.group.get(k) ?? "Other", links: linkCount(ix, k), hop };
}

function toFact(e: KgEdge): GraphFact {
  return {
    subject: e.subject,
    relation: e.relation,
    object: e.object,
    sourceType: e.sourceType,
    context: e.context,
    filename: e.filename,
  };
}

function groupsOf(nodes: GraphNode[]) {
  const c = new Map<string, number>();
  for (const n of nodes) c.set(n.group, (c.get(n.group) ?? 0) + 1);
  return Array.from(c).map(([group, count]) => ({ group, count })).sort((a, b) => b.count - a.count);
}

/**
 * Table and picture facts only. Facts read from sentences are looser, so the
 * graph view hides them until the owner asks for them.
 */
export function withoutProse(edges: KgEdge[]): KgEdge[] {
  return edges.filter((e) => e.sourceType !== "text");
}

export function onlyFile(edges: KgEdge[], filename?: string | null): KgEdge[] {
  return filename ? edges.filter((e) => e.filename === filename) : edges;
}

export function graphSummary(edges: KgEdge[]): GraphSummary {
  const bySource: Record<KgSourceType, number> = { table: 0, text: 0, picture: 0 };
  const files = new Map<string, number>();
  for (const e of edges) {
    bySource[e.sourceType] = (bySource[e.sourceType] ?? 0) + 1;
    files.set(e.filename, (files.get(e.filename) ?? 0) + 1);
  }
  const ix = buildIndex(edges);
  const ranked = Array.from(ix.label.keys()).sort((a, b) => solidLinks(ix, b) - solidLinks(ix, a));
  return {
    total: edges.length,
    bySource,
    files: Array.from(files).map(([filename, links]) => ({ filename, links })).sort((a, b) => b.links - a.links),
    items: ix.label.size,
    suggestions: ranked.slice(0, 6).map((k) => ix.label.get(k)!),
  };
}

/** Items whose name contains the search, best first. */
export function searchItems(edges: KgEdge[], q: string, limit = 8): string[] {
  const key = entityKey(q);
  if (!key) return [];
  const ix = buildIndex(edges);
  const hits: { k: string; score: number }[] = [];
  for (const k of Array.from(ix.label.keys())) {
    if (!k.includes(key)) continue;
    const wordStart = (" " + k).includes(" " + key) || k.includes("-" + key);
    const score = (k === key ? 1000 : k.startsWith(key) ? 500 : wordStart ? 200 : 0) + linkCount(ix, k);
    hits.push({ k, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit).map((h) => ix.label.get(h.k)!);
}

/**
 * The item and everything one step from it, plus a second step from the
 * neighbours that have few links (a warehouse's manager, not every lane's
 * origin), capped so the picture stays readable.
 */
export function focusView(edges: KgEdge[], name: string, maxNodes = 40): GraphView {
  const ix = buildIndex(edges);
  let key = entityKey(name);
  if (!ix.label.has(key)) {
    const hit = searchItems(edges, name, 1)[0];
    if (!hit) return { focus: null, nodes: [], links: [], facts: [], groups: [], truncated: false };
    key = entityKey(hit);
  }
  const hop = new Map<string, number>([[key, 0]]);
  const links: GraphLink[] = [];
  const seen = new Set<string>();
  let truncated = false;
  const addLink = (e: KgEdge) => {
    const id = `${e.subjectKey}|${e.relationKey}|${e.objectKey}`;
    if (seen.has(id)) return;
    seen.add(id);
    links.push({ source: e.subjectKey, target: e.objectKey, relation: e.relation, sourceType: e.sourceType });
  };
  const around = (k: string) => [...(ix.out.get(k) ?? []).filter(isEntityValue), ...(ix.inc.get(k) ?? [])];
  const other = (e: KgEdge, k: string) => (e.subjectKey === k ? e.objectKey : e.subjectKey);

  for (const e of around(key)) {
    const n = other(e, key);
    if (n === key) continue;
    if (!hop.has(n)) {
      if (hop.size >= maxNodes) {
        truncated = true;
        continue;
      }
      hop.set(n, 1);
    }
    addLink(e);
  }
  const firstRing = Array.from(hop).filter(([, h]) => h === 1).map(([k]) => k);
  const room = Math.max(0, Math.min(12, maxNodes - hop.size));
  let added = 0;
  for (const k of firstRing.sort((a, b) => linkCount(ix, a) - linkCount(ix, b))) {
    if (linkCount(ix, k) > 8) continue;
    for (const e of around(k)) {
      const n = other(e, k);
      if (hop.has(n)) {
        if (hop.get(n)! >= 1 && n !== k) addLink(e);
        continue;
      }
      if (added >= room) {
        truncated = true;
        break;
      }
      hop.set(n, 2);
      added++;
      addLink(e);
    }
  }
  const nodes = Array.from(hop).map(([k, h]) => node(ix, k, h));
  const facts = [...(ix.out.get(key) ?? []), ...(ix.inc.get(key) ?? [])].map(toFact);
  return { focus: node(ix, key, 0), nodes, links, facts, groups: groupsOf(nodes), truncated };
}

/** The most-linked items and the links between them: the "whole graph" view. */
export function overview(edges: KgEdge[], maxNodes = 60): GraphView {
  const ix = buildIndex(edges);
  const keep = new Set(
    Array.from(ix.label.keys()).sort((a, b) => solidLinks(ix, b) - solidLinks(ix, a)).slice(0, maxNodes)
  );
  const links: GraphLink[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    if (!isEntityValue(e) || !keep.has(e.subjectKey) || !keep.has(e.objectKey) || e.subjectKey === e.objectKey) continue;
    const id = `${e.subjectKey}|${e.relationKey}|${e.objectKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    links.push({ source: e.subjectKey, target: e.objectKey, relation: e.relation, sourceType: e.sourceType });
  }
  const linked = new Set(links.flatMap((l) => [l.source, l.target]));
  const nodes = Array.from(keep).filter((k) => linked.has(k)).map((k) => node(ix, k));
  return { focus: null, nodes, links, facts: [], groups: groupsOf(nodes), truncated: ix.label.size > keep.size };
}
