/**
 * Graph facts from a bot's Q&A and website pages, beside those from its files.
 *
 * Files were the only graph source, so a price that sat only in the Q&A or on
 * the website never reached a "cheapest" ranking: on EPT a Cantonese
 * "cheapest course" answer picked an adult package because the youth prices
 * from the Q&A were not in the graph.
 *
 * - Q&A: every pair of the bot, rebuilt whole under the name "Q&A".
 * - Website: one graph "file" per page, named by its URL.
 */
import { buildGraphEdges } from "./build";
import type { KgEdge } from "./graph";
import { deleteFileEdges, replaceFileEdges } from "./store";

export const QA_GRAPH_NAME = "Q&A";
/** A page's first 30,000 characters: past that, crawled pages are mostly lists and repeats, and cost grows with length. */
export const PAGE_CHAR_LIMIT = 30_000;

import { passagesOf, qaText, type QaPair, type WebPage } from "./source-text";

export { passagesOf, qaText, type QaPair, type WebPage };

export async function buildQaGraph(chatbotId: string, pairs: QaPair[]): Promise<KgEdge[]> {
  const text = qaText(pairs);
  if (!text) {
    await deleteFileEdges(chatbotId, QA_GRAPH_NAME);
    return [];
  }
  const edges = await buildGraphEdges({ texts: passagesOf(text), tables: [], pictures: [] }, QA_GRAPH_NAME, chatbotId);
  await replaceFileEdges(chatbotId, QA_GRAPH_NAME, edges);
  return edges;
}

/** One page's facts, replacing what that page held before. */
export async function buildPageGraph(chatbotId: string, page: WebPage): Promise<KgEdge[]> {
  const text = String(page.text ?? "").trim().slice(0, PAGE_CHAR_LIMIT);
  const edges = text
    ? await buildGraphEdges({ texts: passagesOf(text), tables: [], pictures: [] }, page.link, chatbotId)
    : [];
  await replaceFileEdges(chatbotId, page.link, edges);
  return edges;
}

/**
 * Pages in turn, 3 at a time; a page that fails is logged and skipped. With a
 * deadline, no page is started after it (training has a time limit); the
 * pages left are reported so the refresh job can build them.
 */
export async function buildWebGraphs(
  chatbotId: string,
  pages: WebPage[],
  opts: { deadline?: number } = {}
): Promise<number> {
  let total = 0;
  let next = 0;
  const worker = async () => {
    while (next < pages.length && !(opts.deadline && Date.now() > opts.deadline)) {
      const page = pages[next++];
      try {
        // Awaited first: `total += await …` would read total before the wait and lose other pages' counts.
        const n = (await buildPageGraph(chatbotId, page)).length;
        total += n;
      } catch (err) {
        console.warn(`[kg] page graph failed for ${page.link}:`, (err as Error)?.message || err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, pages.length) }, worker));
  if (next < pages.length) {
    console.warn(`[kg] website graph stopped at its time limit: ${pages.length - next} of ${pages.length} pages left for scripts/refresh-bots.mts`);
  }
  return total;
}
