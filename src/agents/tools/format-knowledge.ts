/**
 * Turns /api/pinecone chunks into the text the agent reads.
 *
 * Raw JSON made the agent read result 1 and stop. In the e2e tests "How much
 * is a Youth FIRE session?" returned the holiday program ($385/hr) as result 1
 * and the semester program ($495 casual session, ~1,100 characters into a
 * 5,000-character passage) as result 3; the reply gave both prices in 1 of 6
 * runs. Listing every price up front, tagged with its result, puts both
 * versions in front of the model before the long passages.
 */

export type KnowledgeResult = {
  content?: string;
  source?: string;
  filename?: string;
  source_url?: string;
  heading_path?: string | string[];
};

const MONEY =
  /(?:\b(?:HKD|USD|INR|SGD|AUD|EUR|GBP|Rs\.?)\s?)?[$₹€£]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:HKD|USD|INR|SGD|AUD|EUR|GBP|rupees|dollars)\b/i;
const MAX_FIGURES_PER_RESULT = 6;
const MAX_FIGURES = 20;
const SEGMENT_CHARS = 140;

/** Lines, bullets, table cells and sentences: the smallest pieces that still say what a price is for. */
function segments(text: string): string[] {
  return text
    .replace(/<img[^>]*>/gi, " ")
    .replace(/\*\*|__|`/g, "")
    .split(/\n+|\s[-*•]\s|\s\|\s|(?<=[.!?])\s+(?=[A-Z])/)
    .map((s) => s.replace(/\s+/g, " ").replace(/^[-*•]\s*/, "").replace(/:\s*[-*•]\s+/g, ": ").trim())
    .filter(Boolean);
}

/** Every segment that names a price, trimmed, in reading order. */
export function figuresIn(content: string): string[] {
  const out: string[] = [];
  const segs = segments(content);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!MONEY.test(seg)) continue;
    // A bare "$495 per session" says nothing about what it prices: keep the
    // label before it ("Casual Sessions:") when that label stands alone.
    const label = i > 0 && /:$/.test(segs[i - 1]) && segs[i - 1].length < 60 ? `${segs[i - 1]} ` : "";
    const text = `${label}${seg}`;
    out.push(text.length > SEGMENT_CHARS ? `${text.slice(0, SEGMENT_CHARS - 1)}…` : text);
    if (out.length >= MAX_FIGURES_PER_RESULT) break;
  }
  return out;
}

function sourceLine(r: KnowledgeResult): string {
  const where = r.source_url || r.filename || r.source || "knowledge base";
  const heading = Array.isArray(r.heading_path) ? r.heading_path.join(" › ") : r.heading_path;
  return heading ? `${where} · ${heading}` : where;
}

const CN_DIGITS: Record<string, string> = { 零: "0", 〇: "0", 一: "1", 二: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" };

/** Chinese-numeral years ("二零二三") as digits, so "2023" matches either way. */
function withDigitYears(text: string): string {
  return text.replace(/[一二][零〇一二三四五六七八九]{3}/g, (m) => Array.from(m, (c) => CN_DIGITS[c] ?? c).join(""));
}

/** Four-digit years (1900-2099) the text names. */
export function yearsIn(text: string): string[] {
  return Array.from(new Set(withDigitYears(text).match(/(?<!\d)(?:19|20)\d\d(?!\d)/g) ?? []));
}

/**
 * Years the question asks about that no result mentions. In the real-document
 * eval the model answered "Airport Express patronage in the first half of 2023"
 * with the 2024 column of a 2025-vs-2024 table: a prompt rule alone did not
 * stop it, a plain statement in the results does.
 */
export function missingYears(query: string, results: KnowledgeResult[]): string[] {
  const asked = yearsIn(query);
  if (!asked.length) return [];
  const text = withDigitYears(results.map((r) => String(r.content ?? "")).join("\n"));
  return asked.filter((y) => !text.includes(y));
}

export function formatKnowledgeResults(results: KnowledgeResult[], note: string, query = ""): string {
  if (!results.length) {
    return "No results in this business's knowledge base for that query.";
  }
  const lines: string[] = [
    `${results.length} results from this business's knowledge base. Read all of them before answering.`,
    note,
  ];
  const missing = missingYears(query, results);
  if (missing.length) {
    const years = missing.join(" or ");
    lines.push(
      `PERIOD CHECK: none of these results mention ${years}. Their figures are for other periods: ` +
        `do not give any of them as a ${years} figure. Search again with other words, or say you don't have it.`
    );
  }

  // The same document is often indexed twice (upload + crawl): list a price
  // once, under every result that holds it.
  const byText = new Map<string, number[]>();
  results.forEach((r, i) => {
    for (const f of figuresIn(String(r.content ?? ""))) {
      const seen = byText.get(f);
      if (seen) seen.push(i + 1);
      else if (byText.size < MAX_FIGURES) byText.set(f, [i + 1]);
    }
  });
  const figures = Array.from(byText, ([f, refs]) => `- [${refs.join(", ")}] ${f}`);
  if (figures.length) {
    lines.push("", "Prices in these results, with the result each comes from:", ...figures);
  }

  results.forEach((r, i) => {
    lines.push("", `[${i + 1}] Source: ${sourceLine(r)}`, String(r.content ?? "").trim());
  });
  return lines.join("\n");
}
