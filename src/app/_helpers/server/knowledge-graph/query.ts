/**
 * The one entry point for graph questions, shared by the agent tool and the
 * offline evaluation, so both describe and answer the tool the same way.
 */
import {
  filterEntities,
  formatEdges,
  formatRows,
  neighbors,
  rankByRelation,
  relationNames,
  type FilterCondition,
  type KgEdge,
} from "./graph.ts";

export const GRAPH_TOOL_NAME = "knowledge_graph";

export const GRAPH_TOOL_DESCRIPTION =
  "Query the facts extracted from this business's uploaded documents as a graph of " +
  "entity -> relation -> value. Use it when a question chains facts from different places " +
  "(who runs the branch that course B-12 is taught at; who a team lead's manager reports to) " +
  "or counts, filters or ranks the rows of a table (how many rooms have a sea view; the cheapest " +
  "plan for two people; the highest fee). Operations: " +
  "op=\"neighbors\" with entity (a name, code, place or role) and depth 1-3 lists the facts linked to it; " +
  "op=\"filter\" with where=[{relation, value, op?}] (a table column and its value, e.g. Room type = Suite; " +
  "op lt/lte/gt/gte compares numbers, e.g. Price lt 100) " +
  "returns every matching entity and the total count, optionally sorted by sort_by (a numeric column) " +
  "in order asc or desc; op=\"rank\" with sort_by and order ranks every entity on a numeric column. " +
  "Relation names follow the documents' own column headings; a query that matches nothing lists the " +
  "real names to retry with. A miss does not mean the information is absent: then use " +
  "search_knowledge_base. For plain single-fact questions use search_knowledge_base instead.";

export const GRAPH_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    op: { type: "string", enum: ["neighbors", "filter", "rank"] },
    entity: { type: "string", description: "For neighbors: the entity to start from" },
    depth: { type: "integer", minimum: 1, maximum: 3, description: "For neighbors: how many steps to follow (default 2)" },
    where: {
      type: "array",
      description: "For filter: conditions that must all hold",
      items: {
        type: "object",
        properties: {
          relation: { type: "string" },
          value: { type: "string" },
          op: {
            type: "string",
            enum: ["eq", "lt", "lte", "gt", "gte"],
            description: "eq (default) matches the value; lt/lte/gt/gte compare numbers, e.g. under €100 = lt 100",
          },
        },
        required: ["relation", "value"],
      },
    },
    sort_by: { type: "string", description: "For filter or rank: a numeric relation/column to sort on" },
    order: { type: "string", enum: ["asc", "desc"] },
    limit: { type: "integer", minimum: 1, maximum: 50 },
  },
  required: ["op"],
} as const;

export type GraphQueryArgs = {
  op: "neighbors" | "filter" | "rank";
  entity?: string;
  depth?: number;
  where?: FilterCondition[];
  sort_by?: string;
  order?: "asc" | "desc";
  limit?: number;
};

/** After a miss: the real relation names to retry with, and the fallback. */
function missHint(edges: KgEdge[]): string {
  return (
    `\nRelations in the graph: ${relationNames(edges).join("; ")}.` +
    "\nRetry with one of these names, or use search_knowledge_base. A miss here does not mean the business has no such information."
  );
}

/** Models sometimes leave op out; the other arguments say which was meant. */
function inferOp(args: GraphQueryArgs): GraphQueryArgs["op"] | undefined {
  if (args.op) return args.op;
  if (args.where?.length) return "filter";
  if (args.entity) return "neighbors";
  if (args.sort_by) return "rank";
  return undefined;
}

export function runGraphQuery(edges: KgEdge[], args: GraphQueryArgs): string {
  if (!edges.length) return "This business has no knowledge graph yet (no documents processed into it).";
  switch (inferOp(args)) {
    case "neighbors":
      if (!args.entity) return "neighbors needs an entity.";
      const result = neighbors(edges, args.entity, args.depth ?? 2);
      return formatEdges(result) +
        (result.start.length ? "" : " Try another spelling or a shorter name, or use search_knowledge_base.");
    case "filter": {
      const where = (args.where ?? []).filter((w) => w?.relation && w?.value);
      if (!where.length) return "filter needs at least one {relation, value} condition.";
      const sym = { eq: "=", lt: "<", lte: "<=", gt: ">", gte: ">=" } as const;
      const what = where.map((w) => `${w.relation} ${sym[w.op ?? "eq"] ?? "="} ${w.value}`).join(" and ");
      const result = filterEntities(
        edges,
        where,
        args.sort_by ? { relation: args.sort_by, order: args.order } : undefined,
        args.limit ?? 15
      );
      return formatRows(result, what + (args.sort_by ? `, sorted by ${args.sort_by} ${args.order ?? "asc"}` : "")) +
        (result.total ? "" : missHint(edges));
    }
    case "rank": {
      if (!args.sort_by) return "rank needs sort_by.";
      const result = rankByRelation(edges, args.sort_by, args.order ?? "desc", args.limit ?? 5);
      return formatRows(result, `ranked by ${args.sort_by} ${args.order ?? "desc"}`) + (result.total ? "" : missHint(edges));
    }
    default:
      return "Unknown op: use neighbors, filter or rank.";
  }
}

/**
 * Questions that count, rank or chain facts. Search returns a handful of
 * passages, so for these it sees only part of a table and miscounts.
 */
const GRAPH_QUESTION =
  /\b(how many|number of|count|total|cheapest|priciest|(most|least) (expensive|affordable|popular)|affordable|highest|lowest|largest|smallest|biggest|longest|shortest|fastest|slowest|newest|oldest|maximum|minimum|fewest|top \d+|rank(ed|ing)?|list (all|every)|all the|which (one|ones)|(under|over|above|below|more than|less than|at least|at most) [€$£]?\d+|who (manages|runs|leads|heads|owns|supervises)|reports? to|in charge of)\b/i;

export function isGraphQuestion(query: string): boolean {
  return GRAPH_QUESTION.test(query);
}

/**
 * Note appended to a search result when the question counts, ranks or chains
 * facts and this bot has a graph. Seen on dev: gpt-4o answered "how many lanes
 * go to Lyon" from four passages (16, then 11; the table has 12) although the
 * prompt said to use the graph; a note inside the tool result is followed far
 * more reliably than a system-prompt rule. Empty when it does not apply.
 */
export function graphSearchHint(query: string, edges: KgEdge[], needed = isGraphQuestion(query)): string {
  if (!edges.length || !needed) return "";
  const names = relationNames(edges, 25);
  return (
    "GRAPH CHECK REQUIRED: this question counts, ranks, filters or chains facts, and the passages above " +
    "show only part of any table. Before answering, call knowledge_graph: op \"filter\" with " +
    "where=[{relation, value}] to count or list rows (sort_by for cheapest/highest), op \"rank\" to rank " +
    "every row on a number column, op \"neighbors\" to follow links from one entity. Answer from its result. " +
    `This business's graph holds ${edges.length} facts; relation names include: ${names.join(", ")}.`
  );
}
