import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";
import clientPromise from "../../db";
import type { MongoClient } from "mongodb";
import { sanitizeTableFilter } from "../rules";
import { allowsOpenWebSearch } from "../skills";
import { formatKnowledgeResults } from "./format-knowledge";
import { isKnowledgeGraphEnabled } from "../../app/_helpers/server/knowledge-graph/build";
import { loadBotEdges } from "../../app/_helpers/server/knowledge-graph/store";
import { graphSearchHint, isGraphQuestion } from "../../app/_helpers/server/knowledge-graph/query";
import { autoGraphAnswer } from "../../app/_helpers/server/knowledge-graph/auto-graph";

type SpreadsheetTable = { table: string; file: string; columns: Record<string, string>; sampleRows: unknown[] };

/**
 * The bot's uploaded CSV/Excel sheets. Each upload stores, on its chatbots-data
 * record, schema_info = { tableName: { column: type, ..., top_3_row: [...] } };
 * the rows themselves live in the user-schema database under tableName. Only
 * tables listed here can be queried, so one bot never reads another's data.
 */
async function botTables(chatbotId: string): Promise<SpreadsheetTable[]> {
  const db = (await clientPromise).db();
  const docs = await db
    .collection("chatbots-data")
    .find({ chatbotId, schema_info: { $exists: true } }, { projection: { fileName: 1, schema_info: 1 } })
    .toArray();
  const tables: SpreadsheetTable[] = [];
  for (const doc of docs) {
    for (const [table, info] of Object.entries((doc.schema_info ?? {}) as Record<string, any>)) {
      if (!info || typeof info !== "object") continue;
      const { top_3_row, ...columns } = info;
      tables.push({
        table,
        file: String(doc.fileName ?? table),
        columns: Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, String(v)])),
        sampleRows: Array.isArray(top_3_row) ? top_3_row.slice(0, 3) : [],
      });
    }
  }
  return tables;
}

const MAX_ROWS = 25;
/**
 * Spreadsheet rows live in their own database (userSchemaDb.js, untyped JS).
 * Imported lazily: that module throws at load time when its URI isn't set, and
 * a missing spreadsheet database must not take every bot's replies down with it.
 */
async function spreadsheetDb() {
  const mod = await import("../../userSchemaDb");
  return (await (mod.default as Promise<MongoClient>)).db();
}

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

/**
 * The business's own website domains, from the links the owner crawled as a
 * source. Web search is limited to these: an unscoped search for "services
 * offered by the real estate business" returned the industry in general, and
 * the agent presented that as this business's services.
 */
async function businessDomains(chatbotId: string): Promise<string[]> {
  try {
    const db = (await clientPromise).db();
    const doc = await db
      .collection("chatbots-data")
      .findOne({ chatbotId, source: "crawling" }, { projection: { "content.crawlLink": 1 } });
    const hosts = new Set<string>();
    for (const item of (doc?.content ?? []) as { crawlLink?: string }[]) {
      try {
        if (item?.crawlLink) hosts.add(new URL(item.crawlLink).hostname.replace(/^www\./, ""));
      } catch {
        // not a URL
      }
    }
    return Array.from(hosts).slice(0, 10);
  } catch {
    return [];
  }
}

const NO_WEB_ANSWER =
  "No information found on this business's own website. Do not fill the gap with general or industry " +
  "knowledge: tell the customer you don't have that information and offer to pass the question to the team.";

/**
 * Sent with every search result, next to the data: in the e2e tests the agent
 * read "$495 per casual session" (semester program) and "$385 per hour"
 * (holiday program) for the same program name and reported only the first.
 */
const RESULT_NOTE =
  "Several results can describe different versions of the same program, plan or product (for example a " +
  "semester course and a holiday camp, a casual session and a package). If they give different prices, " +
  "times or terms, report each one with the version it belongs to; do not keep only the first.";

/**
 * Graph rows for a count/rank/chain question, or the note to call the graph
 * when planning fails. "" for other questions and bots without a graph.
 */
async function graphForSearch(chatbotId: string, userQuery: string, customerMessage?: string): Promise<string> {
  const started = Date.now();
  // The search query is the model's rewrite and can drop the words that make a
  // question a count or ranking ("cheapest" became "most affordable" on dev),
  // so the customer's own message is checked and planned from as well.
  const own = customerMessage?.trim();
  const question = own && own !== userQuery.trim() ? `Customer asked: ${own}\nSearch query: ${userQuery}` : userQuery;
  try {
    const edges = await loadBotEdges(chatbotId);
    const { text, queries, needed } = await autoGraphAnswer(question, edges);
    if (needed) {
      console.log(
        `[kg] auto graph chatbot=${chatbotId} edges=${edges.length} words=${isGraphQuestion(question) ? "list" : "model"} ` +
          `queries=${JSON.stringify(queries).slice(0, 300)} rows=${text ? "yes" : "no"} in ${Date.now() - started}ms`
      );
    }
    return text || graphSearchHint(question, edges, needed);
  } catch (err) {
    console.warn(`[kg] auto graph failed chatbot=${chatbotId}: ${String(err)}`);
    const edges = await loadBotEdges(chatbotId).catch(() => []);
    return graphSearchHint(question, edges);
  }
}

/** Wraps the exact routes whatsapp-server.js's own Responses-API loop calls — same business logic, no duplication. */
export function buildKnowledgeTools(ctx: SharedContext) {
  const searchKnowledgeBase = tool(
    async ({ userQuery }: { userQuery: string }) => {
      // Count/rank/chain questions also query the graph, in parallel with the
      // vector search, so the rows do not depend on the model picking the tool.
      const graph = isKnowledgeGraphEnabled()
        ? graphForSearch(ctx.chatbotId, userQuery, ctx.customerMessage)
        : Promise.resolve("");
      const r = await fetch(`${BASE}api/pinecone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The customer's own message too: it finds the Q&A pair written for it.
        body: JSON.stringify({ userQuery, customerQuery: ctx.customerMessage, chatbotId: ctx.chatbotId, userId: ctx.userId }),
      });
      const graphText = await graph;
      if (!r.ok) {
        return graphText || JSON.stringify({ success: false, message: "Knowledge base search failed" });
      }
      const data = await r.json();
      const text = formatKnowledgeResults(Array.isArray(data) ? data : [], RESULT_NOTE, `${userQuery} ${ctx.customerMessage ?? ""}`);
      // Graph rows go first: the agent engine keeps only the start of a long
      // tool result for the reply trace, and the rows are what it must show.
      // The "call the graph" hint stays after the passages it refers to.
      if (!graphText) return text;
      return graphText.startsWith("KNOWLEDGE GRAPH RESULT") ? `${graphText}\n\n${text}` : `${text}\n\n${graphText}`;
    },
    {
      name: "search_knowledge_base",
      description:
        "Search this business's own knowledge base (website content, uploaded documents, Q&A) for an answer. " +
        "userQuery must be a standalone question — resolve pronouns/references from the conversation first. " +
        "Do not add the business's own name: everything searched already belongs to it, and the name matches " +
        "title pages instead of the answer (\"What time is check-out?\", not \"check-out time at <Business> hotels\").",
      schema: z.object({
        userQuery: z.string().describe("Standalone search query, no pronouns or unresolved references, without the business's own name"),
      }),
    }
  );

  // Research assistants exist to search the web; every other type may only
  // search its own site, so industry pages are never passed off as the business's.
  const openWeb = allowsOpenWebSearch(ctx.assistantType);

  const searchWeb = tool(
    async ({ userQuery }: { userQuery: string }) => {
      const domains = openWeb ? [] : await businessDomains(ctx.chatbotId);
      if (!openWeb && !domains.length) return JSON.stringify({ success: false, message: NO_WEB_ANSWER });
      const r = await fetch(`${BASE}api/integrations/perplexity/sonar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(openWeb ? { userQuery } : { userQuery, domains }),
      });
      if (!r.ok) {
        return JSON.stringify({
          success: false,
          message: openWeb ? "Web search is unavailable right now. Say so; do not answer from memory." : NO_WEB_ANSWER,
        });
      }
      const d = await r.json();
      return JSON.stringify({
        success: true,
        searchedSites: openWeb ? "the open web" : domains,
        data: d.message,
        sources: d.sources,
      });
    },
    {
      name: "search_web",
      description: openWeb
        ? "Search the open web for information the knowledge base does not hold. Results come with source links."
        : "Search the business's own live website for something the knowledge base does not hold. " +
          "Only this business's site is searched; it is not a general web search.",
      schema: z.object({ userQuery: z.string() }),
    }
  );

  const listSpreadsheets = tool(
    async () => {
      try {
        const tables = await botTables(ctx.chatbotId);
        if (!tables.length) return JSON.stringify({ success: true, tables: [], message: "No spreadsheets uploaded." });
        return JSON.stringify({ success: true, tables });
      } catch {
        return JSON.stringify({ success: false, message: "Could not read the spreadsheet list." });
      }
    },
    {
      name: "list_spreadsheets",
      description:
        "List the CSV/Excel sheets this business uploaded (price lists, property listings, product or " +
        "service tables), with each table's columns, their types and 3 sample rows.",
      schema: z.object({}),
    }
  );

  const querySpreadsheet = tool(
    async ({ table, filter, sortBy, sortDescending }: {
      table: string;
      filter?: string;
      sortBy?: string;
      sortDescending?: boolean;
    }) => {
      try {
        const tables = await botTables(ctx.chatbotId);
        const t = tables.find((x) => x.table === table);
        if (!t) {
          return JSON.stringify({
            success: false,
            message: `No table "${table}". Tables: ${tables.map((x) => x.table).join(", ") || "none"}`,
          });
        }
        const columns = Object.keys(t.columns);
        let parsed: unknown = {};
        if (filter?.trim()) {
          try {
            parsed = JSON.parse(filter);
          } catch {
            return JSON.stringify({ success: false, message: "filter must be valid JSON" });
          }
        }
        const safe = sanitizeTableFilter(parsed, columns);
        if (!safe.ok) return JSON.stringify({ success: false, message: safe.error });
        if (sortBy && !columns.includes(sortBy)) {
          return JSON.stringify({ success: false, message: `unknown sort column "${sortBy}"` });
        }
        const db = await spreadsheetDb();
        const cursor = db
          .collection(t.table)
          .find(safe.filter, { projection: { _id: 0 } })
          .limit(MAX_ROWS + 1);
        if (sortBy) cursor.sort({ [sortBy]: sortDescending ? -1 : 1 });
        const rows = await cursor.toArray();
        // Logged so a wrong answer can be traced to the filter the model sent.
        console.log(
          `[spreadsheet] ${ctx.chatbotId} ${t.table} filter=${JSON.stringify(safe.filter)} sort=${sortBy ?? "-"} -> ${rows.length} rows`
        );
        return JSON.stringify({
          success: true,
          table: t.table,
          appliedFilter: safe.filter,
          rows: rows.slice(0, MAX_ROWS),
          truncated: rows.length > MAX_ROWS,
          ...(rows.length
            ? {}
            : {
                message:
                  "No rows match. Say so plainly, then query again without that condition (sorted by the " +
                  "relevant column) and give the closest rows, e.g. the highest or lowest price. Never invent rows.",
              }),
        });
      } catch {
        return JSON.stringify({ success: false, message: "Spreadsheet query failed." });
      }
    },
    {
      name: "query_spreadsheet",
      description:
        "Get exact rows from one uploaded spreadsheet. Call list_spreadsheets first for table names, " +
        "columns and value types. filter is a JSON object over the columns using only $eq $ne $gt $gte $lt " +
        '$lte $in $nin $regex $options $exists $and $or, e.g. {"Bedrooms":{"$gte":3},"City":{"$regex":"pune",' +
        '"$options":"i"}}. Compare numbers to numbers when the column type is int/float. Returns at most 25 rows.',
      schema: z.object({
        table: z.string().describe("Table name from list_spreadsheets"),
        filter: z.string().optional().describe("JSON filter object; omit for the first rows"),
        sortBy: z.string().optional().describe("Column to sort by"),
        sortDescending: z.boolean().optional(),
      }),
    }
  );

  return [searchKnowledgeBase, searchWeb, listSpreadsheets, querySpreadsheet];
}
