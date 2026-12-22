#!/usr/bin/env node
/**
 * Asks a deployed assistant a suite of questions through the public widget
 * endpoint and checks each answer, so a change to retrieval, the graph or the
 * agent engine can be judged against real answers, with timings.
 *
 *   node scripts/eval-bot.mjs scripts/evals/ept-jadeai.json
 *   node scripts/eval-bot.mjs scripts/evals/ept-jadeai.json --only 4,21 --repeat 3
 *
 * Options: --base <url> and --bot <assistantId> override the suite's own;
 * --concurrency <n> (default 3); --repeat <n> asks each question n times;
 * --only <ids> runs those case ids; --out <file> writes the full report.
 * Exit code 1 when any check fails.
 *
 * A case: { id, question, must?: [regex], any?: [regex], mustNot?: [regex], note? }
 * must = every pattern matches, any = at least one, mustNot = none.
 * Patterns are case-insensitive. Each question runs in a fresh conversation.
 */
import { readFileSync, writeFileSync } from "fs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const suitePath = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
if (!suitePath) {
  console.error("usage: node scripts/eval-bot.mjs <suite.json> [--base url] [--bot id] [--repeat n] [--only ids]");
  process.exit(2);
}
const suite = JSON.parse(readFileSync(suitePath, "utf8"));
const BASE = String(opt("base", suite.base)).replace(/\/$/, "");
const BOT = opt("bot", suite.bot);
const REPEAT = Number(opt("repeat", 1));
const CONCURRENCY = Number(opt("concurrency", 3));
const only = opt("only", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const OUT = opt("out", "");

const cases = suite.cases.filter((c) => !only.length || only.includes(String(c.id)));
const jobs = cases.flatMap((c) => Array.from({ length: REPEAT }, (_, r) => ({ c, r })));

const rx = (p) => new RegExp(p, "i");
function check(c, text) {
  const failed = [];
  for (const p of c.must ?? []) if (!rx(p).test(text)) failed.push(`missing /${p}/`);
  if (c.any?.length && !c.any.some((p) => rx(p).test(text))) failed.push(`none of ${c.any.map((p) => `/${p}/`).join(" ")}`);
  for (const p of c.mustNot ?? []) if (rx(p).test(text)) failed.push(`has /${p}/`);
  return failed;
}

async function ask(question) {
  const t0 = Date.now();
  let text = "";
  let firstMs = null;
  let meta = {};
  const { threadId } = await (await fetch(`${BASE}/api/assistants/threads`, { method: "POST" })).json();
  const res = await fetch(`${BASE}/api/assistants/threads/${threadId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: question, assistantId: BOT }),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      try {
        const ev = JSON.parse(line.slice(6));
        if (ev.type === "response.output_text.delta") {
          if (firstMs === null) firstMs = Date.now() - t0;
          text += ev.delta;
        }
        if (ev.type === "torri.agent_meta") meta = ev;
      } catch {
        // not JSON: ignore
      }
    }
  }
  return { text, ms: Date.now() - t0, firstMs, meta };
}

const results = [];
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const { c, r } = jobs[next++];
    let out;
    try {
      out = await ask(c.question);
    } catch (err) {
      out = { text: `ERROR: ${err.message}`, ms: 0, firstMs: null, meta: {} };
    }
    const plain = out.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const failed = check(c, plain);
    const row = {
      id: c.id,
      run: r + 1,
      question: c.question,
      pass: failed.length === 0,
      failed,
      secs: +(out.ms / 1000).toFixed(1),
      firstWordSecs: out.firstMs === null ? null : +(out.firstMs / 1000).toFixed(1),
      trace: (out.meta.trace ?? []).map((t) => t.subagent ?? t.tool ?? t.name).filter(Boolean),
      answer: plain,
    };
    results.push(row);
    const mark = row.pass ? "PASS" : "FAIL";
    console.log(
      `${mark} #${c.id}${REPEAT > 1 ? `.${r + 1}` : ""} ${row.secs}s (first word ${row.firstWordSecs ?? "-"}s) ${c.question}` +
        (row.pass ? "" : `\n     ${failed.join("; ")}\n     -> ${plain.slice(0, 220)}`)
    );
  }
}
await Promise.all(Array.from({ length: Math.max(1, CONCURRENCY) }, worker));

const pct = (xs, p) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};
const passed = results.filter((r) => r.pass).length;
const secs = results.map((r) => r.secs);
const first = results.map((r) => r.firstWordSecs);
console.log(
  `\n${passed}/${results.length} passed · total time p50 ${pct(secs, 50)}s p90 ${pct(secs, 90)}s · ` +
    `first word p50 ${pct(first, 50)}s p90 ${pct(first, 90)}s`
);
if (OUT) writeFileSync(OUT, JSON.stringify({ suite: suite.name, base: BASE, bot: BOT, at: new Date().toISOString(), results }, null, 1));
process.exit(passed === results.length ? 0 : 1);
