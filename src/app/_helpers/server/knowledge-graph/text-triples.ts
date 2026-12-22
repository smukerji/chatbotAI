/**
 * Prose and image descriptions -> graph facts, with a small LLM.
 *
 * Tables are converted without an LLM (table-triples.ts). This covers what
 * only reads as sentences: reporting lines from an org chart's description,
 * deadlines in a flowchart, a surcharge in a scanned memo, a date in a policy.
 */
import OpenAI from "openai";
import type { KgSourceType, KgTriple } from "./graph.ts";

const MODEL = () => process.env.KG_EXTRACTION_MODEL?.trim() || "gpt-4o-mini";
const MAX_TRIPLES_PER_PASSAGE = 40;

export const TRIPLE_PROMPT = `Extract the facts in this passage from a business's document as a knowledge graph.

Return JSON: {"triples":[{"subject":"...","relation":"...","object":"..."}]}

- subject and object are specific named things: people, job titles, teams, places, sites, products, plans, codes (LN-073, WH-07), documents, policies, risks, or values with their unit ("€212.40", "48 hours", "7.5%", "3 March 2027").
- relation is a short lower-case phrase that names what is measured or how things relate, in the passage's own words: "reports to", "has role", "manages", "located in", "opens on", "deadline", "surcharge", "lost-time injury frequency rate", "quarterly revenue", "on-time delivery rate", "fleet share". For a chart or table, take the measure's name from its title or axis (a revenue chart gives "Q3 -> quarterly revenue -> €39.5 million"), never a generic "value" or "price" unless it is a price.
- Write a person's role as its own fact (Ines Varga -> has role -> Head of Warehousing) and every reporting line.
- Keep statements of rank or record as facts: "highest-rated risk -> is -> driver shortage", "driver shortage -> risk score -> 20 out of 25".
- Use the exact names, figures and units from the passage, with the currency symbol exactly as written ("$385" stays "$385", never "€385"). Never invent or infer a fact that is not stated.
- subject and object are never activities, outcomes or descriptions ("lessons from the review", "ticket backlog against the baseline", "standard operating procedures for Alpine"). Name the thing itself ("Alpine operating procedures") or skip the fact.
- Write each kind of link the same way every time: one tense, no trailing "from"/"at" variants ("shared lessons", not also "shares lessons from").
- Prefer facts with a specific name, date or figure; skip vague statements.
- At most ${MAX_TRIPLES_PER_PASSAGE} facts; none if the passage has no specific facts.`;

let client: OpenAI | null = null;
const openai = () => (client ??= new OpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY }));

export async function extractTriples(
  passage: string,
  sourceType: KgSourceType,
  context?: string
): Promise<KgTriple[]> {
  const text = String(passage ?? "").trim();
  if (text.length < 40) return [];
  const r = await openai().chat.completions.create({
    model: MODEL(),
    temperature: 0,
    response_format: { type: "json_object" },
    max_tokens: 1500,
    messages: [
      { role: "system", content: TRIPLE_PROMPT },
      { role: "user", content: `${context ? `Section: ${context}\n\n` : ""}${text.slice(0, 6000)}` },
    ],
  });
  try {
    const parsed = JSON.parse(r.choices[0]?.message?.content ?? "{}");
    const triples = Array.isArray(parsed?.triples) ? parsed.triples : [];
    return triples.slice(0, MAX_TRIPLES_PER_PASSAGE).flatMap((t: any) =>
      t && typeof t.subject === "string" && typeof t.relation === "string" && t.object != null
        ? [{ subject: t.subject, relation: t.relation, object: String(t.object), sourceType, ...(context ? { context } : {}) }]
        : []
    );
  } catch {
    return [];
  }
}

/** Runs extraction over many passages, `concurrency` at a time; a failed passage yields nothing. */
export async function extractTriplesFromPassages(
  passages: Array<{ text: string; sourceType: KgSourceType; context?: string }>,
  concurrency = 4
): Promise<KgTriple[]> {
  const out: KgTriple[] = [];
  let next = 0;
  const worker = async () => {
    while (next < passages.length) {
      const p = passages[next++];
      try {
        out.push(...(await extractTriples(p.text, p.sourceType, p.context)));
      } catch (err) {
        console.warn("[kg] triple extraction failed:", (err as Error)?.message || err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, passages.length) }, worker));
  return out;
}
