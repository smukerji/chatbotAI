/**
 * Retrieval stress tests through /api/pinecone (read-only):
 *
 *   isolation   ask bot A for another bot's distinctive facts; no chunk from
 *               the other bot may come back (Pinecone filter by chatbotId)
 *   robustness  typo / shorthand / Hinglish variants of known questions must
 *               still find the answer chunk in the top 5
 *   load        N questions at concurrency 1, 5, 10, 20: latency and errors
 *
 *   RAG_BENCH_URL=http://localhost:3005 RAG_EVAL_BOTS=bots.json \
 *     node scripts/rag-stress.mjs [isolation,robustness,load] [pipeline]
 *
 * The server must have RAG_ALLOW_PIPELINE_OVERRIDE=1 (pipeline is sent per
 * request) and RAG_CACHE_TTL_MS=0 for honest load numbers.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const baseUrl = (process.env.RAG_BENCH_URL || "http://localhost:3000").replace(/\/$/, "");
const bots = JSON.parse(fs.readFileSync(process.env.RAG_EVAL_BOTS, "utf8"));
const suites = (process.argv[2] || "isolation,robustness,load").split(",");
const pipeline = process.argv[3] || "hybrid";
const evalSet = JSON.parse(fs.readFileSync(path.join(here, "rag-eval-set.json"), "utf8"));

async function ask(bot, query) {
  const b = bots[bot];
  const started = Date.now();
  try {
    const r = await fetch(`${baseUrl}/api/pinecone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userQuery: query, chatbotId: b.chatbotId, userId: b.userId, pipeline }),
    });
    const ms = Date.now() - started;
    if (!r.ok) return { ms, error: `HTTP ${r.status}` };
    return { ms, chunks: await r.json() };
  } catch (e) {
    return { ms: Date.now() - started, error: e.message };
  }
}

const found = (chunks, needles) =>
  chunks.some((c) => needles.some((n) => String(c.content || "").toLowerCase().includes(n.toLowerCase())));

let failures = 0;
const pass = (ok, label, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  ${detail}` : ""}`);
};

if (suites.includes("isolation")) {
  // The test bots for the hotel and the float centre share some uploaded
  // content, so isolation is checked against the gym bot, which shares none.
  console.log("\n== isolation");
  const cases = [
    { bot: "ept", query: "What is the price of the BF-DLX breakfast package?", foreign: ["BF-DLX", "Grandview", "GrandCircle"] },
    { bot: "ept", query: "When do GrandCircle Rewards points expire?", foreign: ["GrandCircle", "Grandview"] },
    { bot: "ept", query: "How much is the float therapy membership?", foreign: ["float therapy membership", "floatco", "Float Co"] },
    { bot: "hotel", query: "What is the Youth FIRE program schedule?", foreign: ["Youth FIRE", "eliteptstudio", "Elite Personal Training"] },
    { bot: "hotel", query: "What is the phone number of Elite PT studio?", foreign: ["5631 8018", "eliteptstudio"] },
    { bot: "float", query: "What does FIRE stand for in Youth FIRE?", foreign: ["Functional Integrated Resistance", "eliteptstudio"] },
  ];
  for (const c of cases) {
    const r = await ask(c.bot, c.query);
    if (r.error) {
      pass(false, `${c.bot}: ${c.query}`, r.error);
      continue;
    }
    const leaked = r.chunks.filter((ch) => c.foreign.some((f) => String(ch.content).toLowerCase().includes(f.toLowerCase())));
    pass(leaked.length === 0, `${c.bot} asked "${c.query}"`, leaked.length ? `${leaked.length} foreign chunk(s)` : `${r.chunks.length} own chunks`);
  }
}

if (suites.includes("robustness")) {
  console.log("\n== robustness (answer chunk in top 5)");
  const cases = [
    { bot: "hotel", query: "wat tym is chek in", expect: ["3:00 PM"] },
    { bot: "hotel", query: "checkin?", expect: ["3:00 PM"] },
    { bot: "hotel", query: "pets allowd", expect: ["Pets are welcome"] },
    { bot: "hotel", query: "refnd how many days", expect: ["5-7 business days"] },
    { bot: "hotel", query: "extra bed kitna hai", expect: ["$25"] },
    { bot: "hotel", query: "bf dlx cost", expect: ["$18"] },
    { bot: "hotel", query: "GRANDCIRCLE POINTS EXPIRY", expect: ["24 months"] },
    { bot: "float", query: "how long u been open", expect: ["2015"] },
    { bot: "float", query: "giftcard validity", expect: ["valid for 6 months"] },
    { bot: "float", query: "can i pause membrship travelling", expect: ["pause"] },
    { bot: "ept", query: "ph no", expect: ["5631 8018"] },
    { bot: "ept", query: "email id?", expect: ["info@eliteptstudio.com"] },
    { bot: "ept", query: "sat timing youth fire", expect: ["09:30am"] },
  ];
  for (const c of cases) {
    const r = await ask(c.bot, c.query);
    pass(!r.error && found(r.chunks, c.expect), `${c.bot}: "${c.query}"`, r.error || `${r.ms}ms`);
  }
}

if (suites.includes("load")) {
  console.log(`\n== load (${pipeline})`);
  const questions = evalSet.map((e) => ({ bot: e.bot, query: e.query }));
  const rows = [];
  for (const concurrency of [1, 5, 10, 20]) {
    const total = Math.max(20, concurrency * 3);
    const jobs = Array.from({ length: total }, (_, i) => questions[i % questions.length]);
    const times = [];
    let errors = 0;
    let next = 0;
    const started = Date.now();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < jobs.length) {
          const job = jobs[next++];
          const r = await ask(job.bot, job.query);
          if (r.error) errors++;
          else times.push(r.ms);
        }
      })
    );
    const wall = (Date.now() - started) / 1000;
    times.sort((a, b) => a - b);
    const p = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0;
    rows.push({
      concurrency,
      requests: total,
      errors,
      "p50 ms": p(0.5),
      "p95 ms": p(0.95),
      "max ms": times[times.length - 1] ?? 0,
      "req/s": (times.length / wall).toFixed(2),
    });
    if (errors) failures++;
  }
  console.table(rows);
}

console.log(`\n${failures ? `${failures} FAILED` : "all passed"}`);
process.exit(failures ? 1 : 0);
