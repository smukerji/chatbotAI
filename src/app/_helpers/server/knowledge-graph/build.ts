/**
 * Build the knowledge-graph edges for one uploaded document from the
 * extraction backend's fileText (texts, tables, pictures).
 */
import { dedupeEdges, toEdge, type KgEdge } from "./graph.ts";
import { tablesToTriples } from "./table-triples.ts";
import { extractTriplesFromPassages } from "./text-triples.ts";
import { cleanProseTriples } from "./prose-cleanup.ts";

export function isKnowledgeGraphEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.KNOWLEDGE_GRAPH_ENABLED?.trim() ?? "");
}

const headingsOf = (item: any): string | undefined =>
  Array.isArray(item?.headings) ? item.headings.join(" > ") || undefined : item?.headings || undefined;

export async function buildGraphEdges(
  fileText: any,
  filename: string,
  chatbotId: string,
  opts: { llm?: boolean } = {}
): Promise<KgEdge[]> {
  const triples = tablesToTriples(Array.isArray(fileText?.tables) ? fileText.tables : []);
  if (opts.llm !== false) {
    const passages = [
      ...(Array.isArray(fileText?.texts) ? fileText.texts : []).map((t: any) => ({
        text: String(t?.content ?? ""),
        sourceType: "text" as const,
        context: headingsOf(t),
      })),
      ...(Array.isArray(fileText?.pictures) ? fileText.pictures : []).map((p: any) => ({
        text: String(p?.content ?? ""),
        sourceType: "picture" as const,
        context: headingsOf(p),
      })),
    ].filter((p) => p.text.trim().length >= 40);
    triples.push(...(await extractTriplesFromPassages(passages)));
  }
  return dedupeEdges(cleanProseTriples(triples).flatMap((t) => toEdge(t, chatbotId, filename) ?? []));
}
