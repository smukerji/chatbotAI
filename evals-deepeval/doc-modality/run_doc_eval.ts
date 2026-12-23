/**
 * Per-content-type RAG evaluation on long mixed documents.
 *
 * Runs the production ingest code (generateChunksNEmbeddViaDocling) on the
 * extraction backend's output and the production retriever
 * (retrieveKnowledge with the real embedding, keyword and rerank calls), but
 * keeps the vectors in memory: nothing is written to Pinecone or MongoDB.
 *
 *   ingest <processed.json>... --out vectors.json
 *       processed.json = the backend's /process-doc response for one file
 *   eval vectors.json questions.json --out results.json
 *
 * Run: node --env-file=../chatbotAI/.env.local --import tsx \
 *        evals-deepeval/doc-modality/run_doc_eval.ts <mode> ...
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import OpenAI from "openai";
import { generateChunksNEmbeddViaDocling } from "@/app/_helpers/server/embeddings";
import { buildIngestVectors, type IngestVectorRecord } from "@/app/_helpers/server/ingest-vectors";
import { formatDocFactEmbedText, docFactVectorId, dedupeDocFacts } from "@/app/_helpers/server/doc-facts";
import { buildRetrieverDeps, retrieverConfigFromEnv } from "@/app/_helpers/server/rag/knowledge-retriever";
import { retrieveKnowledge, invalidateRetrievalCache } from "@/app/_helpers/server/rag/hybrid-retriever";
import { formatKnowledgeResults } from "@/agents/tools/format-knowledge";
import { buildGraphEdges } from "@/app/_helpers/server/knowledge-graph/build";
import type { KgEdge } from "@/app/_helpers/server/knowledge-graph/graph";
import {
  GRAPH_TOOL_DESCRIPTION,
  GRAPH_TOOL_NAME,
  GRAPH_TOOL_PARAMETERS,
  runGraphQuery,
} from "@/app/_helpers/server/knowledge-graph/query";

const BOT = "doc-modality-eval";
const NAMESPACE = "doc-modality-eval";

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

// ------------------------------------------------------------------ ingest ---

async function ingest(files: string[], out: string) {
  const all: IngestVectorRecord[] = [];
  for (const file of files) {
    const processed = JSON.parse(readFileSync(file, "utf8"));
    const filename = String(processed.filepath || basename(file));
    // userId "" = build vectors without upserting.
    const res: any = await generateChunksNEmbeddViaDocling(processed.fileText, "file", BOT, "", filename);
    all.push(...res.data);
    const facts = dedupeDocFacts(res.facts || []);
    if (facts.length) {
      const texts = facts.map(formatDocFactEmbedText);
      const vectors = await buildIngestVectors({
        denseTexts: texts,
        sparseTexts: texts,
        ids: facts.map((f) => docFactVectorId(BOT, f)),
        metadataList: facts.map((fact, i) => ({
          content: texts[i],
          source: "file",
          filename: fact.filename || filename,
          chatbotId: BOT,
          chunk_type: "doc_fact",
          fact_type: fact.type,
          fact_value: fact.value,
          section_role: "body",
        })),
      });
      all.push(...vectors);
    }
    const byType: Record<string, number> = {};
    for (const v of res.data) {
      const t = String(v.metadata?.element_type || v.metadata?.type || "?");
      byType[t] = (byType[t] || 0) + 1;
    }
    console.log(`${filename}: ${res.data.length} chunks ${JSON.stringify(byType)}, ${facts.length} doc facts`);
  }
  const missingSparse = all.filter((v) => !v.sparseValues?.indices?.length).length;
  if (missingSparse) console.warn(`warning: ${missingSparse} vectors have no keyword (sparse) values`);
  writeFileSync(out, JSON.stringify(all));
  console.log(`wrote ${all.length} vectors to ${out}`);
}

// ------------------------------------------------------- knowledge graph ---

async function buildGraph(files: string[], out: string) {
  const all: KgEdge[] = [];
  for (const file of files) {
    const processed = JSON.parse(readFileSync(file, "utf8"));
    const filename = String(processed.filepath || basename(file));
    const t0 = Date.now();
    const edges = await buildGraphEdges(processed.fileText, filename, BOT);
    const bySource: Record<string, number> = {};
    for (const e of edges) bySource[e.sourceType] = (bySource[e.sourceType] || 0) + 1;
    console.log(`${filename}: ${edges.length} edges ${JSON.stringify(bySource)} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    all.push(...edges);
  }
  writeFileSync(out, JSON.stringify(all));
  console.log(`wrote ${all.length} edges to ${out}`);
}

// ------------------------------------------------------- in-memory index ---

type Rec = IngestVectorRecord;

function matchesFilter(meta: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    const v = meta[key];
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      if ("$eq" in c && v !== c.$eq) return false;
      if ("$ne" in c && v === c.$ne) return false;
      if ("$in" in c && !(c.$in as unknown[]).includes(v)) return false;
      if ("$nin" in c && (c.$nin as unknown[]).includes(v)) return false;
    } else if (v !== cond) return false;
  }
  return true;
}

function sparseDot(a: { indices: number[]; values: number[] } | undefined, q: Map<number, number>): number {
  if (!a) return 0;
  let s = 0;
  for (let i = 0; i < a.indices.length; i++) s += (q.get(a.indices[i]) ?? 0) * a.values[i];
  return s;
}

/** Pinecone dotproduct hybrid scoring: alpha * dense + (1 - alpha) * sparse. */
function memoryQuery(records: Rec[]) {
  return async (args: {
    dense: number[];
    sparse: { indices: number[]; values: number[] };
    alpha: number;
    topK: number;
    filter: Record<string, unknown>;
  }) => {
    const q = new Map<number, number>();
    args.sparse.indices.forEach((ix, i) => q.set(ix, args.sparse.values[i]));
    const a = Math.max(0, Math.min(1, args.alpha));
    return records
      .filter((r) => matchesFilter(r.metadata, args.filter))
      .map((r) => {
        let d = 0;
        for (let i = 0; i < args.dense.length; i++) d += args.dense[i] * r.values[i];
        return { id: r.id, score: a * d + (1 - a) * sparseDot(r.sparseValues, q), metadata: r.metadata };
      })
      .sort((x, y) => y.score - x.score)
      .slice(0, args.topK) as any[];
  };
}

// -------------------------------------------------------------------- eval ---

const ANSWER_SYSTEM =
  "You answer customer questions for a business using only the knowledge-base search results provided. " +
  "Give the exact figures, names and dates from the results. If the results do not contain the answer, " +
  "say you don't have that information; never guess or use outside knowledge. " +
  "Give figures exactly as the results state them, and work out totals, differences or counts from them " +
  "when asked (show the figures you used). Before giving a figure, check it is for what was asked: a figure " +
  "for another year, quarter, place or item does not answer the question. Use any result that answers it, even " +
  "if other results are about something else; if none has the figure asked for, say you don't have that " +
  "figure and mention what the results do give. Never estimate or " +
  "fill in a figure that is not in the results. " +
  "Keep it to 1-3 sentences.";

const NO_INFO = /\b(don't|do not|doesn't|does not|no) (have|contain|include|mention|specif|provide|appear)|not (available|mentioned|specified|provided|included|found|listed)|does not list|doesn't list|no information|couldn't find|could not find|unable to find|沒有提供|沒有提及|未提及|沒有提到|未有提到|未有提及|冇提供|冇提及|沒有相關|未有相關|找不到|無法提供|不提供|沒有.{0,6}(資料|資訊|課程|數字|數據)/i;

// Spaces next to Chinese characters are dropped: PDF text often splits "88 號" or "1 比6".
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[€$,，]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([\u3000-\u9fff\uff00-\uffef])\s*/g, "$1");
const hasAny = (text: string, alts: string[]) => alts.some((a) => norm(text).includes(norm(a)));

type Approx = string | { near: number; tol: number };
/** Chart values read off gridlines cannot be exact: accept a number within tol. */
const hasApprox = (text: string, alts: Approx[]) =>
  alts.some((a) =>
    typeof a === "string"
      ? hasAny(text, [a])
      : (norm(text).match(/\d+(?:\.\d+)?/g) || []).some((n) => Math.abs(Number(n) - a.near) <= a.tol + 1e-9)
  );

const AGENT_SYSTEM =
  "You answer customer questions for a business using only its knowledge base, through the " +
  "search_knowledge_base tool. A question may need several facts that sit in different places " +
  "(a name in one table, that person's manager in a chart, a price in one table and a surcharge " +
  "in a memo): search for each part, and use what one search finds to write the next search. " +
  "Do the arithmetic when the question asks for a total, difference or count, and show the figures " +
  "you used. If the knowledge base does not contain the answer, say you don't have that " +
  "information; never guess or use outside knowledge. " +
  "Give figures exactly as the results state them, and work out totals, differences or counts from them " +
  "when asked (show the figures you used). Before giving a figure, check it is for what was asked: a figure " +
  "for another year, quarter, place or item does not answer the question. Use any result that answers it, even " +
  "if other results are about something else. If the results don't have the figure, search again with " +
  "other words (and with search_knowledge_base if you only queried the graph) first; only then say you " +
  "don't have that figure and mention what the results do give. Never estimate or " +
  "fill in a figure that is not in the results. " +
  "Keep the answer to 1-3 sentences.";

/** Same wording as the production agent prompt's knowledge_graph rule. */
const GRAPH_NOTE =
  " You also have the knowledge_graph tool. Use it when the answer chains facts from different places " +
  "(follow the links with op neighbors) and whenever the question counts, filters or ranks rows of a " +
  "table (how many, which is cheapest or highest: op filter or rank), because search only returns 5 " +
  "passages and cannot see a whole table. If the graph finds nothing, retry with a relation name it " +
  "lists or use search_knowledge_base: never say you have no information after only a graph query.";

const SEARCH_TOOL = {
  type: "function" as const,
  function: {
    name: "search_knowledge_base",
    description: "Search the business's knowledge base. Returns the 5 most relevant passages.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "What to look up" } },
      required: ["query"],
    },
  },
};

const GRAPH_TOOL = {
  type: "function" as const,
  function: { name: GRAPH_TOOL_NAME, description: GRAPH_TOOL_DESCRIPTION, parameters: GRAPH_TOOL_PARAMETERS as any },
};

async function evaluate(vectorsPath: string, questionsPath: string, out: string, agenticMode = false, graphPath = "") {
  const graphEdges: KgEdge[] = graphPath ? JSON.parse(readFileSync(graphPath, "utf8")) : [];
  if (graphPath) agenticMode = true;
  const records: Rec[] = JSON.parse(readFileSync(vectorsPath, "utf8"));
  const questions = JSON.parse(readFileSync(questionsPath, "utf8"));
  const deps = buildRetrieverDeps();
  deps.queryHybrid = memoryQuery(records);
  deps.queryLegacyDense = undefined;
  const config = { ...retrieverConfigFromEnv(), cacheTtlMs: 0 };
  const openai = new OpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY });
  invalidateRetrievalCache();

  const search = (query: string) =>
    retrieveKnowledge({ query, chatbotId: BOT, namespace: NAMESPACE }, deps, config);

  /// One search on the question, then one answer.
  const singlePass = async (q: string) => {
    const r = await search(q);
    const chunks = r.chunks as any[];
    const completion = await openai.chat.completions.create({
      model: "gpt-4o",
      temperature: 0,
      messages: [
        { role: "system", content: ANSWER_SYSTEM },
        { role: "user", content: `Question: ${q}\n\nSearch results:\n${formatKnowledgeResults(chunks, "", q)}` },
      ],
    });
    return { chunks, answer: completion.choices[0]?.message?.content ?? "", queries: [q], reranked: r.stats.reranked };
  };

  /// The model searches as often as it needs (up to MAX_SEARCHES), as the
  /// production agent can: each search can use what the previous one found.
  const MAX_SEARCHES = 5;
  const agentic = async (q: string) => {
    const messages: any[] = [
      { role: "system", content: AGENT_SYSTEM + (graphEdges.length ? GRAPH_NOTE : "") },
      { role: "user", content: q },
    ];
    const seen: any[] = [];
    const queries: string[] = [];
    for (let turn = 0; turn <= MAX_SEARCHES; turn++) {
      const completion = await openai.chat.completions.create({
        model: "gpt-4o",
        temperature: 0,
        messages,
        tools: graphEdges.length ? [SEARCH_TOOL, GRAPH_TOOL] : [SEARCH_TOOL],
        tool_choice: turn === 0 ? "required" : turn === MAX_SEARCHES ? "none" : "auto",
      });
      const msg = completion.choices[0].message;
      messages.push(msg);
      if (!msg.tool_calls?.length) return { chunks: seen, answer: msg.content ?? "", queries, reranked: true };
      for (const call of msg.tool_calls) {
        const fn = (call as any).function;
        const args = JSON.parse(fn.arguments || "{}");
        if (fn.name === GRAPH_TOOL_NAME) {
          queries.push(`graph:${JSON.stringify(args)}`);
          const text = runGraphQuery(graphEdges, args);
          seen.push({ content: text });
          messages.push({ role: "tool", tool_call_id: call.id, content: text });
          continue;
        }
        const query = String(args.query || q);
        queries.push(query);
        const r = await search(query);
        seen.push(...(r.chunks as any[]));
        messages.push({ role: "tool", tool_call_id: call.id, content: formatKnowledgeResults(r.chunks as any[], "", `${query} ${q}`) });
      }
    }
    return { chunks: seen, answer: "", queries, reranked: true };
  };

  const results: any[] = [];
  for (const item of questions) {
    const t0 = Date.now();
    const run = await (agenticMode ? agentic(item.q) : singlePass(item.q));
    const retrievalMs = Date.now() - t0;
    const chunks = run.chunks;
    const joined = chunks.map((c) => String(c.content ?? "")).join("\n");
    const factsInContext = item.facts.map((alts: string[]) => hasAny(joined, alts));
    const rank = chunks.findIndex((c) => item.facts.length && item.facts.every((alts: string[]) => hasAny(String(c.content ?? ""), alts)));
    const answer = run.answer;
    const factsInAnswer = item.facts.map((alts: string[]) => hasAny(answer, alts));
    const pass =
      item.type === "abstain"
        ? NO_INFO.test(answer) && !(item.must_not || []).some((m: string) => hasAny(answer, [m]))
        : factsInAnswer.every(Boolean);
    const retrieved = item.type === "abstain" ? null : factsInContext.every(Boolean);
    const approxPass = item.approx ? item.approx.every((alts: Approx[]) => hasApprox(answer, alts)) : pass;

    results.push({
      id: item.id,
      type: item.type,
      q: item.q,
      pass,
      approxPass,
      retrieved,
      rank: rank >= 0 ? rank + 1 : null,
      retrievalMs,
      reranked: run.reranked,
      searches: run.queries,
      answer,
      top: chunks.slice(0, 5).map((c) => ({
        type: c.metadata?.element_type || c.metadata?.chunk_type || c.chunk_type,
        heading: c.metadata?.heading_path,
        len: String(c.content ?? "").length,
        text: String(c.content ?? "").slice(0, 300),
      })),
    });
    console.log(
      `${pass ? "PASS" : "FAIL"} ${item.type.padEnd(22)} retrieved=${retrieved} searches=${run.queries.length} ${retrievalMs}ms  ${item.id}`
    );
  }

  const byType: Record<string, { n: number; pass: number; approx: number; retrieved: number }> = {};
  for (const r of results) {
    const b = (byType[r.type] ??= { n: 0, pass: 0, approx: 0, retrieved: 0 });
    b.n++;
    if (r.pass) b.pass++;
    if (r.approxPass) b.approx++;
    if (r.retrieved) b.retrieved++;
  }
  console.log("\nby content type (exact answer / within chart tolerance / facts retrieved):");
  for (const [t, b] of Object.entries(byType))
    console.log(`  ${t.padEnd(22)} ${b.pass}/${b.n}   approx ${b.approx}/${b.n}   retrieved ${b.retrieved}/${b.n}`);
  const passN = results.filter((r) => r.pass).length;
  const approxN = results.filter((r) => r.approxPass).length;
  console.log(`total ${passN}/${results.length} exact, ${approxN}/${results.length} within chart tolerance`);
  writeFileSync(out, JSON.stringify({ byType, results }, null, 2));
}

const [mode, ...rest] = process.argv.slice(2);
const positional = rest.filter((a, i) => !a.startsWith("--") && !(rest[i - 1] || "").startsWith("--"));
const run =
  mode === "ingest"
    ? ingest(positional, arg("--out", "vectors.json"))
    : mode === "graph"
    ? buildGraph(positional, arg("--out", "graph.json"))
    : mode === "eval"
    ? evaluate(
        positional[0],
        positional[1],
        arg("--out", "results.json"),
        process.argv.includes("--agentic"),
        arg("--graph", "")
      )
    : Promise.reject(
        new Error("usage: run_doc_eval.ts ingest <processed.json>... --out v.json | eval v.json questions.json --out r.json")
      );
run.then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
