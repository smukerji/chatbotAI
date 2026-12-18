/**
 * Split failed e2e turns into "search missed it" and "agent missed it".
 *
 * For every turn that failed its exact fact check, read the queries the
 * knowledge agent actually sent to search_knowledge_base (from the local
 * checkpoint store), replay them against /api/pinecone, and check whether
 * the expected fact was in the returned chunks:
 *
 *   no search      the agent answered without searching
 *   search miss    it searched, but no returned chunk holds the fact
 *   agent miss     a returned chunk holds the fact, the reply still lacks it
 *
 * Local Mongo only (hard-coded). Usage:
 *   RAG_EVAL_BOTS=bots.json node evals-deepeval/agent-e2e/classify_failures.mjs <scored-*.json> [url] [pipeline]
 */
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { MongoClient } = require("mongodb");

const [file, url = "http://localhost:3005", pipeline = "hybrid"] = process.argv.slice(2);
const transcripts = JSON.parse(fs.readFileSync(file, "utf8"));
const BOTS = JSON.parse(fs.readFileSync(process.env.RAG_EVAL_BOTS, "utf8"));

const client = await MongoClient.connect("mongodb://127.0.0.1:27118/torri_e2e");
const db = client.db();

/**
 * search_knowledge_base queries per turn. Checkpoint writes are walked in
 * checkpoint_id order (LangGraph ids sort by time); a write holding the
 * customer's message for turn N starts turn N, and every userQuery after it
 * belongs to that turn. Sub-agent searches live in the same thread under
 * their own namespace, so they interleave correctly.
 */
async function queriesByTurn(thread, turns) {
  const docs = await db
    .collection("agent_checkpoint_writes")
    .find({ thread_id: { $regex: thread.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") } })
    .toArray();
  docs.sort((a, b) => String(a.checkpoint_id).localeCompare(String(b.checkpoint_id)) || (a.idx ?? 0) - (b.idx ?? 0));
  const byTurn = turns.map(() => []);
  let current = -1;
  for (const w of docs) {
    const raw = w.value?.buffer ? Buffer.from(w.value.buffer).toString("utf8") : JSON.stringify(w.value ?? "");
    const plain = raw.replace(/\\+"/g, '"');
    for (let i = current + 1; i < turns.length; i++) {
      if (plain.includes(`"HumanMessage"`) && plain.includes(JSON.stringify(turns[i].user).slice(1, -1))) {
        current = i;
        break;
      }
    }
    if (current < 0) continue;
    for (const m of plain.matchAll(/"userQuery"\s*:\s*"((?:[^"\\]|\\.)*?)"/g)) {
      if (!byTurn[current].includes(m[1])) byTurn[current].push(m[1]);
    }
  }
  return byTurn;
}

async function search(bot, query) {
  const r = await fetch(`${url}/api/pinecone`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userQuery: query, ...BOTS[bot], pipeline }),
  });
  return r.ok ? r.json() : [];
}

const has = (text, groups) =>
  groups.every((g) => g.some((a) => text.toLowerCase().replace(/,/g, "").includes(a.toLowerCase().replace(/,/g, ""))));

const tally = { "no search": 0, "search miss": 0, "agent miss": 0 };
for (const conv of transcripts) {
  const byTurn = await queriesByTurn(conv.thread, conv.turns);
  conv.turns.forEach((t, i) => (t._i = i));
  for (const t of conv.turns) {
    if (t.check.ok || t.abstain) continue;
    const facts = t.facts || [];
    const queries = byTurn[t._i];
    let kind = "no search";
    let evidence = "";
    if (queries.length) {
      kind = "search miss";
      for (const q of queries) {
        const chunks = await search(conv.bot, q);
        const hit = chunks.findIndex((c) => has(String(c.content || ""), facts));
        if (hit >= 0) {
          kind = "agent miss";
          evidence = `"${q}" -> fact in chunk #${hit + 1}`;
          break;
        }
      }
      if (kind === "search miss") evidence = `${queries.length} queries replayed, fact in none`;
    }
    tally[kind]++;
    console.log(`${kind.padEnd(12)} [${conv.id} t${t._i + 1}] ${t.user}\n             ${evidence}`);
  }
}
console.log("\n", tally);
await client.close();
