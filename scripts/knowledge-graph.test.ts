/**
 * Offline tests for the knowledge-graph layer: table parsing, traversal,
 * filters and ranking.
 *
 *   node --experimental-strip-types --test scripts/knowledge-graph.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dedupeEdges,
  entityKey,
  filterEntities,
  neighbors,
  parseNumber,
  rankByRelation,
  toEdge,
  type KgEdge,
  type KgTriple,
} from "../src/app/_helpers/server/knowledge-graph/graph.ts";
import { parseMarkdownTable, resolveHeader, tablesToTriples } from "../src/app/_helpers/server/knowledge-graph/table-triples.ts";
import { graphSearchHint, runGraphQuery } from "../src/app/_helpers/server/knowledge-graph/query.ts";
import { autoGraphAnswer, needsGraph } from "../src/app/_helpers/server/knowledge-graph/auto-graph.ts";
import { focusView, graphSummary, isEntityValue, overview, searchItems, withoutProse } from "../src/app/_helpers/server/knowledge-graph/view.ts";
import { cleanProseTriples, isPhrase, relationKey } from "../src/app/_helpers/server/knowledge-graph/prose-cleanup.ts";
import { graphStepFrom } from "../src/agents/graph-step.ts";

const edgesOf = (triples: KgTriple[]): KgEdge[] =>
  dedupeEdges(triples.flatMap((t) => toEdge(t, "bot", "doc.pdf") ?? []));

// Shapes copied from the extraction backend's output for the test report.
const warehouses = `|    | Site code   | City      | Capacity (pallets)   | Site manager    | Opened   |
|---:|:------------|:----------|:---------------------|:----------------|:---------|
|  0 | WH-01       | Rotterdam | 42,000               | Joost van Dalen | 2009     |
|  1 | WH-07       | Lyon      | 18,400               | Ines Varga      | 2018     |`;
const lanes1 = `|    | Lane   | Origin   | Destination   |   Transit days | Rate per pallet   |
|---:|:-------|:---------|:--------------|---------------:|:------------------|
|  0 | LN-040 | Milan    | Lyon          |              3 | €120.00           |`;
const lanes2 = `|    | LN-073   | Warsaw    | Lyon   |   4 | €212.40   |
|---:|:---------|:----------|:-------|----:|:----------|
|  0 | LN-074   | Rotterdam | Milan  |   2 | €99.10    |`;
const insurance = `|    | 0               | 1                        | 2                        |
|---:|:----------------|:-------------------------|:-------------------------|
|  0 | Cargo class     | Maximum cover per pallet | Maximum cover per pallet |
|  1 |                 | Standard plan            | Premium plan             |
|  2 | Pharmaceuticals | €2,000                   | €6,500                   |`;

test("numbers are read from values, not from codes", () => {
  assert.equal(parseNumber("€1,500"), 1500);
  assert.equal(parseNumber("212.40"), 212.4);
  assert.equal(parseNumber("52.1 EUR million"), 52.1);
  assert.equal(parseNumber("LN-073"), null);
  assert.equal(parseNumber("Ines Varga"), null);
  assert.equal(entityKey("  Ines   VARGA "), "ines varga");
});

test("table rows become facts, index column dropped", () => {
  const triples = tablesToTriples([{ content: warehouses, headings: ["2 Warehouse Network"] }]);
  assert.ok(triples.some((t) => t.subject === "WH-07" && t.relation === "Site manager" && t.object === "Ines Varga"));
  assert.equal(triples.filter((t) => t.subject === "WH-07").length, 4);
  assert.equal(triples[0].context, "2 Warehouse Network");
});

test("a table continued on the next page keeps the first part's header", () => {
  const triples = tablesToTriples([{ content: lanes1 }, { content: lanes2 }]);
  assert.ok(triples.some((t) => t.subject === "LN-073" && t.relation === "Destination" && t.object === "Lyon"));
  assert.ok(triples.some((t) => t.subject === "LN-074" && t.relation === "Rate per pallet" && t.object === "€99.10"));
});

test("rows shifted by a column on a later page are put back", () => {
  const shifted = `|    | LN-085   | Vienna   |   Lyon | 3       | €210.37   |
|---:|:---------|:---------|-------:|:--------|:----------|
|  0 | Vienna   | Lyon     |      2 | €233.60 | LN-086    |`;
  const triples = tablesToTriples([{ content: lanes1 }, { content: lanes2 }, { content: shifted }]);
  assert.ok(triples.some((t) => t.subject === "LN-086" && t.relation === "Destination" && t.object === "Lyon"));
  assert.ok(triples.some((t) => t.subject === "LN-085" && t.relation === "Rate per pallet" && t.object === "€210.37"));
  assert.ok(!triples.some((t) => t.subject === "Vienna"));
});

test("an ID column shifted to the end of a first page is moved back", () => {
  const shiftedWh = `|    | Site code   | City   | Capacity (pallets)   | Site manager      | Opened   |
|---:|:------------|:-------|:---------------------|:------------------|:---------|
|  0 | Rotterdam   | 42,000 | Joost van Dalen      | 2009              | WH-01    |
|  1 | Lyon        | 18,400 | Ines Varga           | 2018              | WH-07    |`;
  const triples = tablesToTriples([{ content: shiftedWh }]);
  assert.ok(triples.some((t) => t.subject === "WH-07" && t.relation === "Site manager" && t.object === "Ines Varga"));
  assert.ok(triples.some((t) => t.subject === "WH-01" && t.relation === "City" && t.object === "Rotterdam"));
  // Two merged cells are split back into manager and year.
  const merged = shiftedWh + "\n|  2 | Madrid      | 20,300 |                      | Lucia Ortega 2023 | WH-12    |";
  const m = tablesToTriples([{ content: merged }]);
  assert.ok(m.some((t) => t.subject === "WH-12" && t.relation === "Opened" && t.object === "2023"));
  assert.ok(m.some((t) => t.subject === "WH-12" && t.relation === "Site manager" && t.object === "Lucia Ortega"));
  assert.ok(m.some((t) => t.subject === "WH-01" && t.object === "Joost van Dalen"));
  // A correct table is left alone.
  assert.ok(tablesToTriples([{ content: warehouses }]).some((t) => t.subject === "WH-07" && t.object === "Lyon"));
});

test("merged header cells are rebuilt from the header rows", () => {
  const resolved = resolveHeader(parseMarkdownTable(insurance)!);
  assert.deepEqual(resolved.header, ["Cargo class", "Maximum cover per pallet Standard plan", "Maximum cover per pallet Premium plan"]);
  assert.equal(resolved.rows.length, 1);
});

const org: KgTriple[] = [
  { subject: "Ines Varga", relation: "reports to", object: "Daniel Mbeki", sourceType: "picture" },
  { subject: "Noah Fischer", relation: "reports to", object: "Amara Diallo", sourceType: "picture" },
  { subject: "Amara Diallo", relation: "reports to", object: "Daniel Mbeki", sourceType: "picture" },
];

test("neighbors follows a chain across a table and a chart", () => {
  const edges = edgesOf([...tablesToTriples([{ content: lanes1 }, { content: lanes2 }, { content: warehouses }]), ...org]);
  // LN-073 -> Lyon -> WH-07 -> Ines Varga -> Daniel Mbeki: four steps.
  const found = neighbors(edges, "LN-073", 4).edges;
  assert.ok(found.some((e) => e.subject === "Ines Varga" && e.object === "Daniel Mbeki"));
});

test("filter counts and sorts the rows of a whole table", () => {
  const edges = edgesOf(tablesToTriples([{ content: lanes1 }, { content: lanes2 }]));
  assert.equal(filterEntities(edges, [{ relation: "Destination", value: "Lyon" }]).total, 2);
  const fastest = filterEntities(edges, [{ relation: "Destination", value: "Lyon" }], { relation: "Transit time", order: "asc" }, 1);
  assert.equal(fastest.rows[0].entity, "LN-040");
});

test("rank prefers the exact column over one sharing a word", () => {
  const edges = edgesOf(tablesToTriples([{ content: lanes1 }, { content: lanes2 }, { content: insurance }]));
  const top = rankByRelation(edges, "Rate per pallet", "desc", 1);
  assert.equal(top.rows[0].entity, "LN-073");
});

test("a query that matches nothing lists real relation names; a missing op is inferred", () => {
  const edges = edgesOf(tablesToTriples([{ content: lanes1 }]));
  const miss = runGraphQuery(edges, { op: "filter", where: [{ relation: "Departure", value: "Rotterdam" }] });
  assert.match(miss, /Relations in the graph: .*Origin/);
  assert.match(miss, /search_knowledge_base/);
  const inferred = runGraphQuery(edges, { entity: "LN-040" } as any);
  assert.match(inferred, /LN-040 -> Destination -> Lyon/);
});

test("search hint asks for the graph only on count, rank and chain questions", () => {
  const edges = edgesOf([
    { subject: "LN-001", relation: "Destination", object: "Lyon", sourceType: "table" },
    { subject: "LN-001", relation: "Rate per pallet", object: "€120", sourceType: "table" },
  ]);
  for (const q of ["How many lanes go to Lyon?", "Which lane is cheapest?", "Who manages the Lyon warehouse?"])
    assert.match(graphSearchHint(q, edges), /GRAPH CHECK REQUIRED.*Destination/, q);
  assert.equal(graphSearchHint("What are your opening hours?", edges), "");
  assert.equal(graphSearchHint("How many lanes go to Lyon?", []), "");
});

test("auto graph runs the planned query only for count/rank/chain questions", async () => {
  const edges = edgesOf([
    { subject: "LN-001", relation: "Destination", object: "Lyon", sourceType: "table" },
    { subject: "LN-002", relation: "Destination", object: "Lyon", sourceType: "table" },
    { subject: "LN-003", relation: "Destination", object: "Paris", sourceType: "table" },
  ]);
  let planned = 0;
  const plan = async () => {
    planned++;
    return [{ op: "filter" as const, where: [{ relation: "Destination", value: "Lyon" }] }];
  };
  const hit = await autoGraphAnswer("How many lanes go to Lyon?", edges, plan);
  assert.match(hit.text, /KNOWLEDGE GRAPH RESULT[\s\S]*2 match/);
  const miss = await autoGraphAnswer("What are your opening hours?", edges, plan, async () => false);
  assert.equal(miss.text, "");
  assert.equal(miss.needed, false);
  assert.equal(planned, 1);
  const none = await autoGraphAnswer("How many lanes go to Rome?", edges, async () => [
    { op: "filter", where: [{ relation: "Destination", value: "Rome" }] },
  ]);
  assert.equal(none.text, "");
});

test("the small model catches graph questions the word list misses, in any language", async () => {
  const edges = edgesOf([
    { subject: "LN-001", relation: "Destination", object: "Lyon", sourceType: "table" },
    { subject: "LN-002", relation: "Destination", object: "Lyon", sourceType: "table" },
  ]);
  const plan = async () => [{ op: "filter" as const, where: [{ relation: "Destination", value: "Lyon" }] }];
  const asked: string[] = [];
  const classify = async (q: string) => {
    asked.push(q);
    return q.includes("里昂") || q.includes("cheaper than");
  };
  // Not in the English word list, so the model decides.
  const chinese = await autoGraphAnswer("有幾多條路線去里昂?", edges, plan, classify);
  assert.equal(chinese.needed, true);
  assert.match(chinese.text, /KNOWLEDGE GRAPH RESULT[\s\S]*2 match/);
  // The word list matches: the model is not asked.
  await autoGraphAnswer("How many lanes go to Lyon?", edges, plan, classify);
  assert.deepEqual(asked, ["有幾多條路線去里昂?"]);
  // A single-fact question the model says no to stays a plain search.
  const one = await autoGraphAnswer("What is the rate for LN-001?", edges, plan, classify);
  assert.equal(one.needed, false);
  assert.equal(one.text, "");
  // No graph for this bot: nothing is asked at all.
  assert.equal(await needsGraph("which is cheaper than LN-001?", [], classify), false);
  assert.equal(asked.length, 2);
  // A needed question whose rows miss still gets the "call the graph" hint.
  assert.match(graphSearchHint("有幾多條路線去羅馬?", edges, true), /GRAPH CHECK REQUIRED/);
});

test("auto graph drops a stray condition that makes the filter miss", async () => {
  const edges = edgesOf([
    { subject: "LN-041", relation: "Origin", object: "Rotterdam", sourceType: "table" },
    { subject: "LN-041", relation: "Rate per pallet", object: "€95.04", sourceType: "table" },
    { subject: "LN-007", relation: "Origin", object: "Rotterdam", sourceType: "table" },
    { subject: "LN-007", relation: "Rate per pallet", object: "€103.18", sourceType: "table" },
    { subject: "LN-041", relation: "Destination", object: "Antwerp", sourceType: "table" },
  ]);
  const sortNoise = await autoGraphAnswer("Which lane from Rotterdam is cheapest?", edges, async () => [
    { op: "filter", where: [{ relation: "Origin", value: "Rotterdam" }, { relation: "Rate per pallet", value: "dmeo" }], sort_by: "Rate per pallet", order: "asc" },
  ]);
  assert.match(sortNoise.text, /LN-041[\s\S]*LN-007/);
  const otherNoise = await autoGraphAnswer("How many lanes from Rotterdam?", edges, async () => [
    { op: "filter", where: [{ relation: "Origin", value: "Rotterdam" }, { relation: "Destination", value: "dmeo" }] },
  ]);
  assert.match(otherNoise.text, /2 match/);
});

test("filter compares numbers with lt/gt and an empty sorted filter ranks", async () => {
  const edges = edgesOf([
    { subject: "LN-041", relation: "Rate per pallet", object: "€95.04", sourceType: "table" },
    { subject: "LN-034", relation: "Rate per pallet", object: "€95.68", sourceType: "table" },
    { subject: "LN-007", relation: "Rate per pallet", object: "€103.18", sourceType: "table" },
  ]);
  assert.match(runGraphQuery(edges, { op: "filter", where: [{ relation: "Rate per pallet", value: "100", op: "lt" }] }), /^2 match Rate per pallet < 100/);
  assert.match(runGraphQuery(edges, { op: "filter", where: [{ relation: "Rate per pallet", value: "€100", op: "gt" }] }), /^1 match/);
  const under = await autoGraphAnswer("How many lanes cost under €100?", edges, async () => [
    { op: "filter", where: [{ relation: "Rate per pallet", value: "100", op: "lt" }], sort_by: "Rate per pallet" },
  ]);
  assert.match(under.text, /2 match/);
  const ranked = await autoGraphAnswer("Which lane is cheapest?", edges, async () => [
    { op: "filter", where: [], sort_by: "Rate per pallet", order: "asc" },
  ]);
  assert.match(ranked.text, /LN-041/);
});

test("graph view: numbers stay facts, cities share a colour group, the chain reaches the manager", () => {
  const edges = edgesOf([
    ...tablesToTriples([{ content: warehouses, headings: ["2 Warehouse Network"] }, { content: lanes1, headings: ["8 Lane Tariffs"] }, { content: lanes2 }]),
    { subject: "Ines Varga", relation: "reports to", object: "Daniel Mbeki", sourceType: "picture" },
    { subject: "LN-090", relation: "Origin", object: "Lyon", sourceType: "table" },
  ]);
  const rate = edges.find((e) => e.relation === "Rate per pallet")!;
  assert.equal(isEntityValue(rate), false);
  assert.equal(isEntityValue(edges.find((e) => e.object === "Lyon")!), true);

  const lyon = focusView(edges, "lyon");
  assert.equal(lyon.focus?.label, "Lyon");
  const ids = new Set(lyon.nodes.map((n) => n.label));
  for (const n of ["LN-040", "LN-073", "WH-07", "Ines Varga"]) assert.ok(ids.has(n), n);
  assert.ok(!ids.has("€212.40"));
  const groupOf = (l: string) => lyon.nodes.find((n) => n.label === l)?.group;
  assert.equal(groupOf("Milan"), groupOf("Lyon"));
  assert.ok(lyon.facts.some((f) => f.subject === "LN-073" && f.relation === "Destination"));

  assert.equal(focusView(edges, "nothing like this").focus, null);
  assert.deepEqual(searchItems(edges, "ines").slice(0, 1), ["Ines Varga"]);
  const s = graphSummary(edges);
  assert.equal(s.total, edges.length);
  assert.equal(s.files[0].filename, "doc.pdf");
  assert.ok(overview(edges).links.length > 0);
});

test("trace gets a graph step only when search appended graph rows", () => {
  const out = "passages...\n\nKNOWLEDGE GRAPH RESULT, built from every row.\n12 match Destination = Lyon:\n- LN-006: Origin = Antwerp\n- LN-011: Origin = Antwerp";
  const step = graphStepFrom(out)!;
  assert.equal(step.tool, "knowledge_graph");
  assert.equal(step.note, "12 match Destination = Lyon");
  assert.deepEqual(step.rows, ["LN-006: Origin = Antwerp", "LN-011: Origin = Antwerp"]);
  assert.equal(graphStepFrom("plain passages only"), null);
  assert.equal(graphStepFrom({ content: out })?.rows.length, 2);
});

test("prose clean-up drops phrases, keeps names and values, merges relation spellings", () => {
  for (const p of ["lessons from the review", "ticket backlog against the 2025 baseline", "standard operating procedures for Alpine"]) {
    assert.equal(isPhrase(p), true, p);
  }
  for (const n of ["Central Europe customer service team", "Port of Rotterdam", "driver shortage", "20 out of 25", "Ines Varga", "quarterly operations forum"]) {
    assert.equal(isPhrase(n), false, n);
  }
  assert.equal(relationKey("shares lessons from"), relationKey("shared lessons"));
  assert.equal(relationKey("reports to"), relationKey("reported to"));
  assert.notEqual(relationKey("reports to"), relationKey("has role"));

  const out = cleanProseTriples([
    { subject: "Iberia team", relation: "shared lessons", object: "Ops forum", sourceType: "text" },
    { subject: "Baltics team", relation: "shared lessons", object: "Ops forum", sourceType: "text" },
    { subject: "Nordics team", relation: "shares lessons from", object: "Ops forum", sourceType: "text" },
    { subject: "lessons from the review", relation: "shared at", object: "Ops forum", sourceType: "text" },
    { subject: "the busy lane from the north", relation: "Origin", object: "Lyon", sourceType: "table" },
  ]);
  assert.equal(out.length, 4);
  assert.deepEqual(new Set(out.filter((t) => t.sourceType === "text").map((t) => t.relation)), new Set(["shared lessons"]));
  assert.ok(out.some((t) => t.sourceType === "table"), "table facts are never touched");
});

test("graph views hide facts from text unless asked", () => {
  const edges = edgesOf([
    { subject: "LN-073", relation: "Destination", object: "Lyon", sourceType: "table" },
    { subject: "Lyon", relation: "hosted", object: "Ops forum", sourceType: "text" },
  ]);
  assert.equal(withoutProse(edges).length, 1);
  assert.ok(!focusView(withoutProse(edges), "Lyon").nodes.some((n) => n.label === "Ops forum"));
  assert.ok(focusView(edges, "Lyon").nodes.some((n) => n.label === "Ops forum"));
});

test("table rows without a heading are grouped by their first column", () => {
  const edges = edgesOf([
    { subject: "LN-073", relation: "Origin", object: "Warsaw", sourceType: "table" },
    { subject: "LN-073", relation: "Destination", object: "Lyon", sourceType: "table" },
    { subject: "LN-074", relation: "Origin", object: "Lyon", sourceType: "table" },
    { subject: "LN-074", relation: "Destination", object: "Milan", sourceType: "table" },
  ]);
  const v = focusView(edges, "LN-073");
  assert.equal(v.focus?.group, "Rows with Origin");
});

test("prose clean-up drops relations that are figures or item names", () => {
  const out = cleanProseTriples([
    { subject: "LN-085", relation: "€210.37", object: "Lyon", sourceType: "text" },
    { subject: "Lyon", relation: "Vienna", object: "LN-086", sourceType: "text" },
    { subject: "Vienna", relation: "located in", object: "Austria", sourceType: "text" },
    { subject: "Ines Varga", relation: "reports to", object: "Daniel Mbeki", sourceType: "picture" },
  ]);
  assert.deepEqual(out.map((t) => t.relation), ["located in", "reports to"]);
});

test("graph step stops at the end marker when search passages follow", () => {
  const out = "KNOWLEDGE GRAPH RESULT, built from every row.\n12 match Destination = Lyon:\n- LN-006: Origin = Antwerp\nEND OF KNOWLEDGE GRAPH RESULT\n\n[1] passage text\n- not a row";
  const step = graphStepFrom(out)!;
  assert.deepEqual(step.rows, ["LN-006: Origin = Antwerp"]);
  assert.equal(step.note, "12 match Destination = Lyon");
});

test("prose prices share one relation and qualified values sort (EPT)", () => {
  const cleaned = cleanProseTriples([
    { subject: "Youth FIRE Holiday Camp", relation: "session price", object: "1hr=$385", sourceType: "text" },
    { subject: "Youth FIRE Holiday Camp", relation: "session price", object: "2hr=$700", sourceType: "text" },
    { subject: "Casual Sessions", relation: "pricing", object: "$495 per session", sourceType: "text" },
    { subject: "2nd Semester", relation: "pricing", object: "$3,045", sourceType: "text" },
    // Not money, or a table column: left alone.
    { subject: "EPT", relation: "on-time delivery rate", object: "97%", sourceType: "text" },
    { subject: "LN-001", relation: "Rate per pallet", object: "€120", sourceType: "table" },
  ]);
  const by = (s: string) => cleaned.find((t) => t.subject === s)!;
  assert.deepEqual(
    [by("Youth FIRE Holiday Camp (1hr)"), by("Youth FIRE Holiday Camp (2hr)"), by("Casual Sessions")].map((t) => [t.relation, t.object]),
    [["price", "$385"], ["price", "$700"], ["price", "$495 per session"]]
  );
  assert.equal(by("EPT").relation, "on-time delivery rate");
  assert.equal(by("LN-001").relation, "Rate per pallet");

  assert.equal(parseNumber("$495 per session"), 495);
  assert.equal(parseNumber("HKD 508/session"), 508);
  assert.equal(parseNumber("from $1,150"), 1150);
  assert.equal(parseNumber("1hr=$385"), null);
  assert.equal(parseNumber("LN-073"), null);

  const edges = edgesOf(cleaned.map((t) => ({ ...t, sourceType: t.sourceType ?? "text" })) as any);
  const ranked = runGraphQuery(edges, { op: "rank", sort_by: "price", order: "asc" });
  assert.match(ranked, /Holiday Camp \(1hr\)[\s\S]*Casual Sessions[\s\S]*Holiday Camp \(2hr\)[\s\S]*2nd Semester/);
});

test("prices written as phrases become sortable values (EPT Q&A wording)", () => {
  const cleaned = cleanProseTriples([
    { subject: "Youth FIRE Holiday Program", relation: "price", object: "HK$385 for a one-hour session", sourceType: "text" },
    { subject: "1on1 PT", relation: "cost", object: "from $1,080 to $1,260 per session depending on commitment", sourceType: "text" },
    { subject: "F.I.R.E Sessions", relation: "price", object: "$508-$558 per session", sourceType: "text" },
    { subject: "Casual Sessions", relation: "price", object: "$495 per session", sourceType: "text" },
    { subject: "Bundle", relation: "price", object: "$700 or $2,100 for three", sourceType: "text" },
  ]);
  const by = (s: string) => cleaned.find((t) => t.subject.startsWith(s))!;
  assert.deepEqual([by("Youth FIRE").subject, by("Youth FIRE").object], ["Youth FIRE Holiday Program (one-hour session)", "HK$385"]);
  assert.equal(by("Youth FIRE").context, "HK$385 for a one-hour session");
  assert.equal(by("1on1 PT").object, "$1,080 – $1,260 per session");
  assert.equal(by("1on1 PT").subject, "1on1 PT"); // long tail kept as context, not in the name
  assert.equal(by("Casual Sessions").object, "$495 per session");
  assert.equal(by("Bundle").object, "$700 or $2,100 for three"); // two prices: left alone

  assert.equal(parseNumber("HK$385"), 385);
  assert.equal(parseNumber("$1,080 – $1,260 per session"), 1080);
  assert.equal(parseNumber("$508-$558 per session"), 508);

  const edges = edgesOf(cleaned as any);
  const ranked = runGraphQuery(edges, { op: "rank", sort_by: "price", order: "asc" });
  assert.match(ranked, /Youth FIRE Holiday Program \(one-hour session\)[\s\S]*Casual Sessions[\s\S]*F\.I\.R\.E[\s\S]*1on1 PT/);
});

test("Q&A pairs become passages the extractor reads", async () => {
  const { qaText, passagesOf } = await import("../src/app/_helpers/server/knowledge-graph/source-text.ts");
  const text = qaText([
    { question: "How much is a holiday camp session?", answer: "HK$385 for a one-hour session." },
    { question: "", answer: "dropped: no question" },
    { question: "Where are you?", answer: "Heung Yip Road, Wong Chuk Hang." },
  ]);
  assert.equal(text, "Question: How much is a holiday camp session?\nAnswer: HK$385 for a one-hour session.\n\nQuestion: Where are you?\nAnswer: Heung Yip Road, Wong Chuk Hang.");
  const long = Array.from({ length: 30 }, (_, i) => `Question: q${i}?\nAnswer: ${"x".repeat(100)}`).join("\n\n");
  const parts = passagesOf(long);
  assert.ok(parts.length >= 2 && parts.every((p) => p.content.length <= 1500 + 200));
});
