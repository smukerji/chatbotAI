/** Text helpers for the Q&A and website graphs (source-graphs.ts); no imports, so tests load them directly. */

const PASSAGE_CHARS = 1500;

export type QaPair = { question?: string; answer?: string };
export type WebPage = { link: string; text: string };

/** Paragraph groups of about PASSAGE_CHARS, the size the extraction model reads well. */
export function passagesOf(text: string): { content: string }[] {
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

/** The Q&A as text the extractor reads: each pair one paragraph. */
export function qaText(pairs: QaPair[]): string {
  return pairs
    .map((p) => [String(p.question ?? "").trim(), String(p.answer ?? "").trim()])
    .filter(([q, a]) => q && a)
    .map(([q, a]) => `Question: ${q}\nAnswer: ${a}`)
    .join("\n\n");
}
