/**
 * Brings existing bots up to date after a change to the agent engine or to the
 * knowledge-graph builder. Neither reaches a bot by itself: the engine keeps
 * each bot's concierge setup from when it was last registered (owner saves
 * settings), and Retrain skips files that did not change, so their graph is
 * never rebuilt.
 *
 *   npx tsx --env-file=../chatbotAI/.env.local scripts/refresh-bots.mts            # dry run: report only
 *   npx tsx --env-file=../chatbotAI/.env.local scripts/refresh-bots.mts --apply    # do it
 *   ... --sources files,qa,web (default all: uploaded files, Q&A, website pages)
 *   ... --only <chatbotId,chatbotId>   ... --exclude <chatbotId,...>   ... --skip-engine   ... --skip-graph
 *
 * TORRI_ENGINE_URL includes the /api/v1 prefix, as the app's own setting does.
 *
 * Per bot:
 * - Engine: if the bot is already linked to the engine (TORRI_ENGINE_URL /
 *   TORRI_ENGINE_API_KEY), register it again from its saved settings. A bot
 *   that is not linked is left alone: linking moves its chats to the engine.
 * - Graph (KNOWLEDGE_GRAPH_ENABLED): rebuild each uploaded file's prose facts
 *   from the file's chunks in Pinecone. The original upload's tables are not
 *   stored, so table facts already in the graph are kept and none are added.
 *
 * Writes only in --apply. Never deletes chunks, files, prompts or Q&A.
 */
import { MongoClient } from "mongodb";
import { Pinecone } from "@pinecone-database/pinecone";
import { buildGraphEdges } from "../src/app/_helpers/server/knowledge-graph/build.ts";
import { loadBotEdges, replaceFileProseEdges } from "../src/app/_helpers/server/knowledge-graph/store.ts";
import { getPineconeApiKey } from "../src/app/_helpers/server/hybrid-config.ts";
import { buildQaGraph, buildWebGraphs, qaText, QA_GRAPH_NAME } from "../src/app/_helpers/server/knowledge-graph/source-graphs.ts";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const SKIP_ENGINE = args.includes("--skip-engine");
const SKIP_GRAPH = args.includes("--skip-graph");
const onlyIdx = args.indexOf("--only");
const ONLY = onlyIdx >= 0 ? new Set(String(args[onlyIdx + 1] ?? "").split(",").filter(Boolean)) : null;
const excludeIdx = args.indexOf("--exclude");
const sourcesIdx = args.indexOf("--sources");
const SOURCES = new Set(sourcesIdx >= 0 ? String(args[sourcesIdx + 1] ?? "").split(",") : ["files", "qa", "web"]);
const EXCLUDE = new Set(excludeIdx >= 0 ? String(args[excludeIdx + 1] ?? "").split(",").filter(Boolean) : []);

const ENGINE_URL = (process.env.TORRI_ENGINE_URL || "").replace(/\/+$/, "");
const ENGINE_KEY = process.env.TORRI_ENGINE_API_KEY || "";
const PASSAGE_CHARS = 1500;

type Status = "linked" | "not linked" | "engine off" | "error";

async function engineStatus(chatbotId: string): Promise<Status> {
  if (!ENGINE_URL || !ENGINE_KEY) return "engine off";
  try {
    const r = await fetch(`${ENGINE_URL}/engine/bots/${encodeURIComponent(chatbotId)}/whatsapp`, {
      headers: { "X-Engine-Key": ENGINE_KEY },
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 404) return "not linked";
    return r.ok ? "linked" : "error";
  } catch {
    return "error";
  }
}

/** A file's chunks, in their stored order, from whichever index holds them. */
async function fileText(pc: Pinecone, namespace: string, ids: string[]): Promise<string> {
  const indexes = [process.env.NEXT_PUBLIC_PINECONE_HYBRID_INDEX, process.env.PINECONE_LEGACY_INDEX || process.env.NEXT_PUBLIC_PINECONE_INDEX]
    .map((s) => s?.trim())
    .filter((s, i, all): s is string => !!s && all.indexOf(s) === i);
  for (const name of indexes) {
    const found: Record<string, any> = {};
    for (let i = 0; i < ids.length; i += 100) {
      const r = await pc.index(name).namespace(namespace).fetch(ids.slice(i, i + 100));
      Object.assign(found, r.records ?? {});
    }
    const texts = ids.map((id) => String(found[id]?.metadata?.content ?? "")).filter((t) => t.trim());
    if (texts.length) return texts.join("\n\n");
  }
  return "";
}

/** Paragraph groups of about PASSAGE_CHARS, the size the extraction model reads well. */
function passages(text: string): { content: string }[] {
  const out: { content: string }[] = [];
  let cur = "";
  for (const p of text.split(/\n\s*\n/)) {
    if (cur && (cur + p).length > PASSAGE_CHARS) {
      out.push({ content: cur });
      cur = "";
    }
    cur += `${p}\n\n`;
  }
  if (cur.trim()) out.push({ content: cur });
  return out;
}

const mongo = new MongoClient(process.env.NEXT_PUBLIC_MONGO_URI!);
await mongo.connect();
const db = mongo.db();
const pc = new Pinecone({ apiKey: getPineconeApiKey() });
const graphOn = /^(1|true|yes|on)$/i.test(process.env.KNOWLEDGE_GRAPH_ENABLED?.trim() ?? "");

const bots = await db
  .collection("user-chatbots")
  .find({}, { projection: { chatbotId: 1, chatbotName: 1, userId: 1 } })
  .toArray();
const fileRows = SOURCES.has("files")
  ? await db.collection("chatbots-data").find({ source: "file" }, { projection: { chatbotId: 1, fileName: 1, dataID: 1 } }).toArray()
  : [];
const qaRows = SOURCES.has("qa")
  ? await db.collection("chatbots-data").find({ source: "qa" }, { projection: { chatbotId: 1, content: 1 } }).toArray()
  : [];
const crawlRows = SOURCES.has("web")
  ? await db.collection("chatbots-data").find({ source: "crawling" }, { projection: { chatbotId: 1, content: 1 } }).toArray()
  : [];

console.log(
  `${APPLY ? "APPLY" : "DRY RUN"} · engine ${ENGINE_URL ? "configured" : "not configured"} · graph ${graphOn ? "on" : "off"} · ${bots.length} bots\n`
);
const totals = { qaBots: 0, qaEdges: 0, pages: 0, webEdges: 0, reRegister: 0, notLinked: 0, graphFiles: 0, graphBots: 0, noText: 0, edgesBefore: 0, edgesAfter: 0 };

for (const bot of bots) {
  const id = String(bot.chatbotId ?? "");
  if (!id || (ONLY && !ONLY.has(id)) || EXCLUDE.has(id)) continue;
  const files = fileRows.filter((f) => f.chatbotId === id && Array.isArray(f.dataID) && f.dataID.length);
  const status = SKIP_ENGINE ? "engine off" : await engineStatus(id);
  const before = SKIP_GRAPH ? [] : await loadBotEdges(id);
  const qaPairs = qaRows.filter((r) => r.chatbotId === id).map((r) => r.content ?? {});
  const crawled = crawlRows
    .filter((r) => r.chatbotId === id)
    .flatMap((r) => (Array.isArray(r.content) ? r.content : []))
    .filter((c: any) => c?.crawlLink && Array.isArray(c.dataID) && c.dataID.length);
  const hasSources = !!qaText(qaPairs) || crawled.length > 0;
  if (status !== "linked" && !files.length && !hasSources) {
    if (status === "not linked") totals.notLinked++;
    continue; // nothing to do for this bot
  }

  const lines: string[] = [];
  if (status === "linked") {
    totals.reRegister++;
    if (APPLY) {
      const { registerBotOnEngine } = await import("../src/agents/engine-link.ts");
      await registerBotOnEngine(id);
      lines.push("engine: re-registered");
    } else lines.push("engine: would re-register");
  } else {
    if (status === "not linked") totals.notLinked++;
    lines.push(`engine: ${status}, left alone`);
  }

  if (!SKIP_GRAPH && graphOn && files.length) {
    totals.graphBots++;
    let after = before.filter((e) => !files.some((f) => f.fileName === e.filename));
    for (const f of files) {
      const text = await fileText(pc, String(bot.userId), f.dataID.map(String));
      const old = before.filter((e) => e.filename === f.fileName);
      if (!text) {
        totals.noText++;
        lines.push(`  ${f.fileName}: no chunks found, skipped (${old.length} links kept)`);
        after = after.concat(old);
        continue;
      }
      totals.graphFiles++;
      const tableKept = old.filter((e) => e.sourceType === "table");
      if (APPLY) {
        const edges = await buildGraphEdges({ texts: passages(text), tables: [], pictures: [] }, f.fileName, id);
        const n = await replaceFileProseEdges(id, f.fileName, edges);
        after = after.concat(tableKept, edges.filter((e) => e.sourceType !== "table"));
        lines.push(`  ${f.fileName}: ${old.length} -> ${n + tableKept.length} links (${tableKept.length} table kept)`);
      } else {
        lines.push(
          `  ${f.fileName}: would rebuild from ${text.length.toLocaleString()} chars in ${passages(text).length} pieces` +
            ` (now ${old.length} links, ${tableKept.length} from tables kept)`
        );
        after = after.concat(old);
      }
    }
    totals.edgesBefore += before.length;
    totals.edgesAfter += after.length;
  }

  if (!SKIP_GRAPH && graphOn && qaText(qaPairs)) {
    totals.qaBots++;
    const old = before.filter((e) => e.filename === QA_GRAPH_NAME).length;
    if (APPLY) {
      const edges = await buildQaGraph(id, qaPairs);
      totals.qaEdges += edges.length;
      lines.push(`  Q&A (${qaPairs.length} pairs): ${old} -> ${edges.length} links`);
    } else lines.push(`  Q&A: would build from ${qaPairs.length} pairs, ${qaText(qaPairs).length.toLocaleString()} chars (now ${old} links)`);
  }

  if (!SKIP_GRAPH && graphOn && crawled.length) {
    const pages = [];
    for (const c of crawled) {
      const text = await fileText(pc, String(bot.userId), c.dataID.map(String));
      if (text) pages.push({ link: String(c.crawlLink), text });
    }
    totals.pages += pages.length;
    const chars = pages.reduce((n, p) => n + p.text.length, 0);
    if (APPLY) {
      const n = await buildWebGraphs(id, pages);
      totals.webEdges += n;
      lines.push(`  website: ${pages.length} of ${crawled.length} pages -> ${n} links`);
    } else lines.push(`  website: would build ${pages.length} of ${crawled.length} pages, ${chars.toLocaleString()} chars`);
  }
  console.log(`${bot.chatbotName ?? "(no name)"} · ${id}\n  ${lines.join("\n  ")}`);
}

console.log(
  `\nEngine: ${totals.reRegister} linked bot(s) ${APPLY ? "re-registered" : "to re-register"}, ${totals.notLinked} not linked (left alone).` +
    `\nGraph: ${totals.graphFiles} file(s) in ${totals.graphBots} bot(s) ${APPLY ? "rebuilt" : "to rebuild"}, ${totals.noText} without chunks (skipped).` +
    (APPLY ? ` Links ${totals.edgesBefore} -> ${totals.edgesAfter}.` : "") +
    `\nQ&A: ${totals.qaBots} bot(s)${APPLY ? `, ${totals.qaEdges} links` : ""}. Website: ${totals.pages} page(s)${APPLY ? `, ${totals.webEdges} links` : ""}.`
);
await mongo.close();
process.exit(0);
