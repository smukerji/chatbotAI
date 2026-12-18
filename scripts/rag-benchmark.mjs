/**
 * Compare retrieval pipelines on speed and accuracy through the real
 * /api/pinecone route.
 *
 *   naive  - dense-only search + LLM query rewrite + LLM relevance filter (what main runs)
 *   legacy - the previous hybrid path on torri-dev
 *   hybrid - the one-pass hybrid retriever (rag/hybrid-retriever.ts)
 *
 * Needs a dev server started with RAG_ALLOW_PIPELINE_OVERRIDE=1, and a bots
 * file mapping each eval-set "bot" to its chatbotId and namespace (userId):
 *   { "hotel": { "chatbotId": "...", "userId": "..." }, ... }
 *
 * Usage:
 *   RAG_BENCH_URL=http://localhost:3005 RAG_EVAL_BOTS=path/to/bots.json \
 *     node scripts/rag-benchmark.mjs [naive,legacy,hybrid] [rounds]
 *
 * Read-only: it only searches. Round 2+ of "hybrid" shows the warm cache.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const baseUrl = (process.env.RAG_BENCH_URL || "http://localhost:3000").replace(/\/$/, "");
const botsPath = process.env.RAG_EVAL_BOTS;
if (!botsPath) {
  console.error("Set RAG_EVAL_BOTS to a JSON file of { bot: { chatbotId, userId } }");
  process.exit(1);
}
const bots = JSON.parse(fs.readFileSync(botsPath, "utf8"));
const evalSet = JSON.parse(
  fs.readFileSync(process.env.RAG_EVAL_SET || path.join(here, "rag-eval-set.json"), "utf8")
);
const pipelines = (process.argv[2] || "naive,legacy,hybrid").split(",");
const rounds = Number(process.argv[3] || 1);

function rankOfAnswer(chunks, expect) {
  const needles = expect.map((e) => e.toLowerCase());
  const i = chunks.findIndex((c) => needles.some((n) => String(c?.content || "").toLowerCase().includes(n)));
  return i === -1 ? null : i + 1;
}

async function ask(pipeline, item) {
  const bot = bots[item.bot];
  if (!bot) throw new Error(`no bot "${item.bot}" in ${botsPath}`);
  const started = Date.now();
  const r = await fetch(`${baseUrl}/api/pinecone`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userQuery: item.query, chatbotId: bot.chatbotId, userId: bot.userId, pipeline }),
  });
  const ms = Date.now() - started;
  if (!r.ok) return { ms, error: `${r.status} ${(await r.text()).slice(0, 120)}` };
  const served = r.headers.get("x-rag-pipeline");
  const chunks = await r.json();
  return { ms, chunks, served, cached: r.headers.get("x-rag-cached") === "true" };
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

const summary = [];
const misses = {};
for (let round = 1; round <= rounds; round++) {
  for (const pipeline of pipelines) {
    const times = [];
    let hits = 0;
    let rr = 0;
    let errors = 0;
    let cachedCount = 0;
    misses[`${pipeline}#${round}`] = [];
    for (const item of evalSet) {
      const res = await ask(pipeline, item);
      times.push(res.ms);
      if (res.error) {
        errors++;
        misses[`${pipeline}#${round}`].push(`${item.query} -> ERROR ${res.error}`);
        continue;
      }
      if (res.cached) cachedCount++;
      const rank = rankOfAnswer(res.chunks, item.expect);
      if (rank) {
        hits++;
        rr += 1 / rank;
      } else {
        misses[`${pipeline}#${round}`].push(item.query);
      }
      process.stdout.write(rank ? "." : "x");
    }
    process.stdout.write("\n");
    const sorted = [...times].sort((a, b) => a - b);
    summary.push({
      pipeline,
      round,
      "hit@5": `${hits}/${evalSet.length}`,
      MRR: (rr / evalSet.length).toFixed(3),
      "avg ms": Math.round(times.reduce((a, b) => a + b, 0) / times.length),
      "p50 ms": pct(sorted, 50),
      "p95 ms": pct(sorted, 95),
      cached: cachedCount,
      errors,
    });
  }
}

console.table(summary);
for (const [k, list] of Object.entries(misses)) {
  if (list.length) console.log(`misses ${k}:\n  - ${list.join("\n  - ")}`);
}
if (process.env.RAG_BENCH_OUT) {
  fs.writeFileSync(process.env.RAG_BENCH_OUT, JSON.stringify({ summary, misses }, null, 2));
}
