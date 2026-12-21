import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";
import { loadBotEdges } from "../../app/_helpers/server/knowledge-graph/store";
import {
  GRAPH_TOOL_DESCRIPTION,
  GRAPH_TOOL_NAME,
  runGraphQuery,
  type GraphQueryArgs,
} from "../../app/_helpers/server/knowledge-graph/query";

/** Prompt rule for the orchestrator, added only when the graph tool is offered. */
export const GRAPH_PROMPT_NOTE = `<knowledge_graph>
You also have knowledge_graph YOURSELF: the facts in this business's uploaded documents (PDF/Word) as
linked entity -> relation -> value, including every row of their tables. Call it yourself, do NOT
delegate to knowledge-agent, when the question:
- counts, filters or ranks rows of a document table ("how many rooms have a sea view", "which plan is
  cheapest", "the highest fee", "the newest branch"): op "filter" (with sort_by) or op "rank";
- chains facts from different places ("who runs the branch that course B-12 is taught at", "who does the
  support lead's manager report to"): op "neighbors" from the first entity, depth 2-3.
search_knowledge_base only returns a few passages and cannot see a whole table. If the graph finds
nothing, retry with a relation name it lists or use search_knowledge_base: never say you have no
information after only a graph query. knowledge-agent stays for uploaded spreadsheets (CSV/Excel).
</knowledge_graph>`;

/**
 * Orchestrator prompt with knowledge_graph listed among its own tools and
 * knowledge-agent narrowed to CSV/Excel. The routing list is what the model
 * follows; a note appended further down loses to it ("lists, filters or
 * figures -> knowledge-agent" sent document-table counts to plain search).
 */
export function withGraphRouting(prompt: string): string {
  const tools = "Delegate every other substantive request to exactly one of:";
  const sheets = "uploaded spreadsheets (listings,";
  if (!prompt.includes(tools) || !prompt.includes(sheets)) return prompt;
  return prompt
    .replace(
      tools,
      `- knowledge_graph(op, ...): every row of the tables in this business's uploaded documents (PDF/Word)
  and the facts linking them. Call it YOURSELF, not knowledge-agent, to count, filter or rank rows of a
  document table, or to chain facts across places (see <knowledge_graph> below).

${tools}`
    )
    .replace(sheets, "uploaded spreadsheets: CSV/Excel files only, not tables inside PDF/Word documents (listings,");
}

/** The knowledge_graph tool over this bot's stored edges (see knowledge-graph/). */
export function buildGraphTool(ctx: SharedContext) {
  return tool(
    async (args: GraphQueryArgs) => {
      try {
        const edges = await loadBotEdges(ctx.chatbotId);
        console.log(`[kg] graph call chatbot=${ctx.chatbotId} edges=${edges.length} args=${JSON.stringify(args).slice(0, 200)}`);
        return runGraphQuery(edges, args);
      } catch (err) {
        console.warn("[kg] query failed:", (err as Error)?.message || err);
        return "The knowledge graph is unavailable right now; use search_knowledge_base.";
      }
    },
    {
      name: GRAPH_TOOL_NAME,
      description: GRAPH_TOOL_DESCRIPTION,
      schema: z.object({
        op: z.enum(["neighbors", "filter", "rank"]),
        entity: z.string().optional().describe("For neighbors: the entity to start from"),
        depth: z.number().int().min(1).max(3).optional().describe("For neighbors: steps to follow (default 2)"),
        where: z
          .array(z.object({ relation: z.string(), value: z.string() }))
          .optional()
          .describe("For filter: conditions that must all hold"),
        sort_by: z.string().optional().describe("For filter or rank: a numeric relation/column to sort on"),
        order: z.enum(["asc", "desc"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    }
  );
}
