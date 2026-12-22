/** The knowledge-graph step shown in the reply trace. No imports, so the offline tests can load it. */
export type GraphStep = {
  tool: "knowledge_graph";
  ok: true;
  ms: 0;
  parallel: true;
  note: string;
  rows: string[];
};

const GRAPH_MARK = "KNOWLEDGE GRAPH RESULT";
// Same text as GRAPH_RESULT_END in knowledge-graph/auto-graph.ts (no import, so tests can load this file).
const GRAPH_END = "END OF KNOWLEDGE GRAPH RESULT";
const MAX_GRAPH_ROWS = 8;

/**
 * The knowledge-graph part of a search result, as a step of its own: search
 * runs the graph for count, rank and chain questions and appends its rows, so
 * without this the trace would show only "searched" and hide where the count
 * came from. null when the result has no graph rows.
 */
export function graphStepFrom(output: any): GraphStep | null {
  const raw = typeof output === "string" ? output : output?.content ?? output?.kwargs?.content ?? "";
  const text = typeof raw === "string" ? raw : "";
  const at = text.indexOf(GRAPH_MARK);
  if (at < 0) return null;
  const end = text.indexOf(GRAPH_END, at);
  const block = end > at ? text.slice(at, end) : text.slice(at);
  const body = block.split("\n").slice(1).join("\n").trim();
  const parts = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const headers: string[] = [];
  const rows: string[] = [];
  for (const part of parts) {
    const lines = part.split("\n");
    headers.push(lines[0].replace(/:\s*$/, "").trim());
    for (const l of lines.slice(1)) {
      if (rows.length >= MAX_GRAPH_ROWS) break;
      if (l.startsWith("- ")) rows.push(l.slice(2).trim().slice(0, 160));
    }
  }
  if (!headers.length) return null;
  return { tool: "knowledge_graph", ok: true, ms: 0, parallel: true, note: headers.join(" · ").slice(0, 200), rows };
}
