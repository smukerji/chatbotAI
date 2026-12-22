/**
 * MongoDB storage for knowledge-graph edges: one document per edge in
 * `knowledge_graph_edges`, keyed by chatbot and source file so a file's edges
 * are replaced on re-upload and removed with the file.
 *
 * Queries load a bot's edges once (cached briefly) and run the pure functions
 * in graph.ts over them. A bot's documents give thousands of edges, not
 * millions, so this stays fast and needs no graph database.
 */
import type { Collection } from "mongodb";
import clientPromise from "../../../../db";
import { TtlCache } from "../rag/ttl-cache";
import type { KgEdge } from "./graph.ts";

const COLLECTION = "knowledge_graph_edges";
const MAX_EDGES_PER_BOT = 50_000;
const edgeCache = new TtlCache<KgEdge[]>(60_000, 200);
let indexed = false;

async function edgesCollection(): Promise<Collection<KgEdge>> {
  const col = (await clientPromise).db().collection<KgEdge>(COLLECTION);
  if (!indexed) {
    indexed = true;
    await col.createIndex({ chatbotId: 1, filename: 1 }).catch(() => {});
  }
  return col;
}

/** Replace every edge built from one file of one bot. */
export async function replaceFileEdges(chatbotId: string, filename: string, edges: KgEdge[]): Promise<number> {
  const col = await edgesCollection();
  await col.deleteMany({ chatbotId, filename });
  if (edges.length) await col.insertMany(edges.map((e) => ({ ...e })));
  edgeCache.deleteWhere((k) => k === chatbotId);
  return edges.length;
}

export async function deleteFileEdges(chatbotId: string, filename: string): Promise<number> {
  const col = await edgesCollection();
  const r = await col.deleteMany({ chatbotId, filename });
  edgeCache.deleteWhere((k) => k === chatbotId);
  return r.deletedCount ?? 0;
}

export async function loadBotEdges(chatbotId: string): Promise<KgEdge[]> {
  const hit = edgeCache.get(chatbotId);
  if (hit) return hit;
  const col = await edgesCollection();
  const edges = (await col
    .find({ chatbotId }, { projection: { _id: 0 } })
    .limit(MAX_EDGES_PER_BOT)
    .toArray()) as KgEdge[];
  edgeCache.set(chatbotId, edges);
  return edges;
}

/**
 * Replace one file's prose edges (text and picture) and keep its table edges.
 * For rebuilding a graph from the stored search chunks, which no longer hold
 * the tables the original upload was read from (see scripts/refresh-bots.mts).
 */
export async function replaceFileProseEdges(chatbotId: string, filename: string, edges: KgEdge[]): Promise<number> {
  const col = await edgesCollection();
  await col.deleteMany({ chatbotId, filename, sourceType: { $ne: "table" } });
  const prose = edges.filter((e) => e.sourceType !== "table");
  if (prose.length) await col.insertMany(prose.map((e) => ({ ...e })));
  edgeCache.deleteWhere((k) => k === chatbotId);
  return prose.length;
}
