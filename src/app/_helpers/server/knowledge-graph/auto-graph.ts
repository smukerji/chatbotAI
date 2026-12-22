/**
 * Runs the graph from inside search_knowledge_base for questions that count,
 * rank, filter or chain facts, so the answer does not depend on the chat
 * model choosing the knowledge_graph tool.
 *
 * Seen on the dev site: with knowledge_graph offered to both the orchestrator
 * and knowledge-agent, named in both prompts, and named again in a note at the
 * end of the search result, gpt-4o still only searched "how many lanes go to
 * Lyon" and counted the few passages it got (16, 11, 12, 9; the table has 12).
 * Here a small model turns the question into one or two graph queries, given
 * the bot's real relation names, and the rows go back with the passages.
 */
import OpenAI from "openai";
import { relationNames, type KgEdge } from "./graph.ts";
import {
  GRAPH_TOOL_DESCRIPTION,
  GRAPH_TOOL_NAME,
  GRAPH_TOOL_PARAMETERS,
  isGraphQuestion,
  runGraphQuery,
  type GraphQueryArgs,
} from "./query.ts";

/** Closes the graph block, so readers can tell where it ends and the search passages begin. */
export const GRAPH_RESULT_END = "END OF KNOWLEDGE GRAPH RESULT";

const MODEL = () => process.env.KG_QUERY_MODEL?.trim() || "gpt-4o-mini";
const PLAN_TIMEOUT_MS = 6000;
const MAX_QUERIES = 2;

let client: OpenAI | undefined;
const openai = () => (client ??= new OpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY }));

export type GraphPlanner = (question: string, relations: string[]) => Promise<GraphQueryArgs[]>;
export type GraphClassifier = (question: string) => Promise<boolean>;

const CLASSIFY_TIMEOUT_MS = 2500;

/**
 * Whether a question the word list did not catch still needs every row of a
 * table: counts, lists, rankings, comparisons, limits or chained facts. The
 * word list is English and fixed, so "cheaper than", "sort by price" or
 * "最平嘅課程係邊個?" slipped past it. Any language. A failure or timeout
 * means no, and the passages answer as before.
 */
export const classifyGraphQuestion: GraphClassifier = async (question) => {
  try {
    const r = await openai().chat.completions.create(
      {
        model: MODEL(),
        temperature: 0,
        max_tokens: 1,
        messages: [
          {
            role: "system",
            content:
              "A customer asked a business a question, in any language. Answer YES if answering it needs " +
              "every row of a list or table: counting, listing all or several items of a kind, ranking or " +
              "finding the cheapest/most/least, comparing items, a numeric limit (under, over, cheaper than), " +
              "or following a chain of facts (who manages the place where X is). Answer NO for a question " +
              "about one item or one fact (a price, a time, an address, a policy) and for anything else. " +
              "Reply with YES or NO only.",
          },
          { role: "user", content: question.slice(0, 1000) },
        ],
      },
      { timeout: CLASSIFY_TIMEOUT_MS, maxRetries: 0 }
    );
    return /^\s*yes/i.test(r.choices[0]?.message?.content ?? "");
  } catch {
    return false;
  }
};

/** The fixed word list first (free, instant); the small model only when it misses. */
export async function needsGraph(
  question: string,
  edges: KgEdge[],
  classify: GraphClassifier = classifyGraphQuestion
): Promise<boolean> {
  if (!edges.length) return false;
  if (isGraphQuestion(question)) return true;
  return classify(question);
}

/** Asks the small model for the graph queries that answer the question. */
export const planGraphQueries: GraphPlanner = async (question, relations) => {
  const r = await openai().chat.completions.create(
    {
      model: MODEL(),
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "Turn the customer's question into knowledge_graph queries (at most two). Use relation names " +
            "exactly as listed. Ignore words that are not about the data itself, such as the business's own " +
            "name or a guessed category. For a count or a list use op filter; for cheapest, highest or " +
            "newest use filter with sort_by, or rank; for under/over/at least a number use a where condition " +
            "with op lt/lte/gt/gte on that column; to follow a chain (who manages the site at X's " +
            "destination) use neighbors from the first named entity with depth 3.\n" +
            `Relations in this graph: ${relations.join("; ")}`,
        },
        { role: "user", content: question },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: GRAPH_TOOL_NAME,
            description: GRAPH_TOOL_DESCRIPTION,
            parameters: GRAPH_TOOL_PARAMETERS as unknown as Record<string, unknown>,
          },
        },
      ],
      tool_choice: { type: "function", function: { name: GRAPH_TOOL_NAME } },
    },
    { timeout: PLAN_TIMEOUT_MS, maxRetries: 0 }
  );
  const calls = r.choices[0]?.message?.tool_calls ?? [];
  const out: GraphQueryArgs[] = [];
  for (const c of calls.slice(0, MAX_QUERIES)) {
    if (c.type !== "function") continue;
    try {
      out.push(JSON.parse(c.function.arguments) as GraphQueryArgs);
    } catch {
      // A malformed call is skipped; the passages still answer.
    }
  }
  return out;
};

const isMiss = (t: string) => !t || /^(No (match|entit)|This business has no|\w+ needs |Unknown op)/i.test(t.trim());

/**
 * A condition on the column being sorted is never meant as a filter; on dev
 * the planner turned "cheapest lane from Rotterdam at dmeo" into
 * Rate per pallet = dmeo, which matched nothing.
 */
function withoutSortCondition(q: GraphQueryArgs): GraphQueryArgs {
  // The planner sometimes adds a condition with no value; it can only miss.
  const given = (q.where ?? []).filter((w) => String(w.value ?? "").trim());
  if (!q.sort_by) return q.where ? { ...q, where: given } : q;
  const sortKey = q.sort_by.trim().toLowerCase();
  // A numeric comparison on the sort column is a real condition (under €100).
  const where = given.filter((w) => (w.op && w.op !== "eq") || w.relation.trim().toLowerCase() !== sortKey);
  // A filter left with no condition is a ranking of every row.
  if (q.op === "filter" && !where.length) return { ...q, op: "rank", where: undefined };
  return { ...q, where };
}

/**
 * Runs the query; when a filter with several conditions matches nothing, tries
 * it again without each one in turn (a stray condition from noise in the
 * question), keeping the first that matches. "" when nothing matches.
 */
function runWithRelaxing(edges: KgEdge[], q: GraphQueryArgs): string {
  const first = runGraphQuery(edges, q);
  if (!isMiss(first) && !/^0 match/i.test(first.trim())) return first;
  const where = q.where ?? [];
  if (q.op !== "filter" || where.length < 2) return "";
  for (let i = 0; i < where.length; i++) {
    const t = runGraphQuery(edges, { ...q, where: where.filter((_, j) => j !== i) });
    if (!isMiss(t) && !/^0 match/i.test(t.trim())) return t;
  }
  return "";
}

/**
 * Graph rows for a count/rank/chain question, ready to append to a search
 * result, or "" when the question is not one or nothing matched.
 */
export async function autoGraphAnswer(
  question: string,
  edges: KgEdge[],
  plan: GraphPlanner = planGraphQueries,
  classify: GraphClassifier = classifyGraphQuestion
): Promise<{ text: string; queries: GraphQueryArgs[]; needed: boolean }> {
  if (!(await needsGraph(question, edges, classify))) return { text: "", queries: [], needed: false };
  const queries = (await plan(question, relationNames(edges, 60))).map(withoutSortCondition);
  const parts = queries.map((q) => runWithRelaxing(edges, q)).filter(Boolean);
  if (!parts.length) return { text: "", queries, needed: true };
  return {
    needed: true,
    text:
      "KNOWLEDGE GRAPH RESULT, built from every row of the tables in the uploaded documents. For counts, " +
      "lists, rankings and chained facts this is complete and the search passages are not: answer from it.\n" +
      parts.join("\n\n") +
      "\n" +
      GRAPH_RESULT_END,
    queries,
  };
}
