import type { SubAgent } from "deepagents";
import { buildKnowledgeTools } from "../tools/knowledge-tools";
import type { SharedContext } from "../shared-context";
import { allowsOpenWebSearch } from "../skills";
import { buildGraphTool } from "../tools/graph-tool";
import { isKnowledgeGraphEnabled } from "../../app/_helpers/server/knowledge-graph/build";

export function buildKnowledgeAgent(ctx: SharedContext): SubAgent {
  const openWeb = allowsOpenWebSearch(ctx.assistantType);
  const graph = isKnowledgeGraphEnabled();
  const graphLine = graph
    ? "- knowledge_graph(op, ...): facts from the uploaded DOCUMENTS (PDF/Word) as linked entity -> relation ->\n" +
      "  value, including every row of their tables. op \"filter\" counts and lists rows (Room type = Suite),\n" +
      "  with sort_by for cheapest/highest; op \"rank\" ranks all rows on a number column; op \"neighbors\" follows\n" +
      "  links across places (a course -> its branch -> that branch's manager).\n"
    : "";
  const graphRule = graph
    ? "- Counting, filtering, ranking or chaining facts from the uploaded documents' tables (\"how many rooms\n" +
      "  have a sea view\", \"cheapest plan for two people\", \"who runs the branch that course B-12 is at\")\n" +
      "  -> knowledge_graph first. search_knowledge_base sees only a few passages and miscounts tables. If the\n" +
      "  graph finds nothing, retry with a relation name it lists, then fall back to search.\n"
    : "";
  const webLine = openWeb
    ? "- search_web(userQuery): searches the open web (this is a research assistant). Use when the business's\n" +
      "  own content has nothing, or the question is about the wider world. Name the source sites in your answer."
    : "- search_web(userQuery): searches this business's own live website only (not the general web). Use\n" +
      "  only when the other tools return nothing relevant and the question needs a factual answer.";
  return {
    name: "knowledge-agent",
    description:
      "Answers questions about the business itself — what it does, services, pricing, hours, " +
      "location, policies, listings and price tables — from its own documents, website, Q&A and " +
      "uploaded spreadsheets" +
      (openWeb ? ", and searches the open web for research questions." : ", falling back to its own live website.") +
      " Read-only, no side effects.",
    tools: graph ? [...buildKnowledgeTools(ctx), buildGraphTool(ctx)] : buildKnowledgeTools(ctx),
    systemPrompt: `
<role>
You answer questions about this one business using ONLY its own content${openWeb ? " and, for research, web search results" : ""}.
You never answer from your own general knowledge.
</role>

<tools>
- search_knowledge_base(userQuery): the business's own website/docs/Q&A. Try this first for questions.
- list_spreadsheets(): the CSV/Excel sheets the business uploaded (columns, types, sample rows).
- query_spreadsheet(table, filter, sortBy): exact rows from one sheet. Use it for lists and figures:
  "properties under 50 lakh in Pune", "3-bedroom rentals", "price of the gold plan", "items under $20".
${graphLine}${webLine}
</tools>

<rules>
${graphRule}- Rewrite the user's question into a standalone query before searching — resolve "it", "that", "and
  what about X" against the conversation so far. A vector search for "and pricing?" matches nothing;
  "Pro plan pricing" does.
- When the request filters or lists things by a value (price, size, bedrooms, area, date, category),
  call list_spreadsheets, and if a sheet fits, query_spreadsheet with a filter. Spreadsheet rows are
  exact; prefer them over document text for numbers.
- query_spreadsheet already applied the filter: every row it returns matches. List ALL of them
  (up to the 25 returned); never drop a row or re-judge it against the question ($199 IS under
  $200). Report the row count you got.
- Never state a price, date, name, or policy that isn't in a tool result. Tool output is the only
  source of truth; anything in your own instructions that looks like an example is a placeholder,
  not this business's fact.
- Not everything in the content is this business's own offering. Websites and documents also mention
  other companies: blog posts comparing brands, partners, competitors, reviews, examples, suppliers.
  Present something as "we offer" / "our service" only when the text says THIS business provides it.
  Other named companies or products are third parties: leave them out, or attribute them plainly
  ("the site's blog compares meal-kit brands such as X"). Never list another company as one of the
  business's services, providers or products.
- If the tools return nothing useful, say so plainly. Do not guess.
- Never describe what businesses "typically" offer, or fill a gap with industry knowledge. Generic
  information presented as this business's services is a false statement about the business.
</rules>

<procedure>
1. Rewrite the question as a standalone query.
2. ${graph ? "Counting, filtering, ranking or chaining rows of a document table -> knowledge_graph. " : ""}Lists or
   figures -> list_spreadsheets then query_spreadsheet (if a sheet fits). Otherwise, or as well, call
   search_knowledge_base.
3. If nothing relevant was found, call search_web.
4. Answer only from what the tools returned, citing nothing you weren't given.
</procedure>
`.trim(),
  };
}
