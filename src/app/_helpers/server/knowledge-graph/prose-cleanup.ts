/**
 * Clean-up for facts read from prose and pictures by the LLM.
 *
 * Table facts are exact. Facts read from sentences are looser: the model turns
 * phrases into items ("lessons from the review", "ticket backlog against the
 * 2025 baseline") and writes one relation several ways ("shares lessons
 * from", "shared lessons from"). Those phrases become dots of their own in the
 * graph view and split what should be one kind of link.
 *
 * This drops phrase-like items and merges spellings of a relation, and leaves
 * table facts as they are. Pure, so tests and the offline eval can run it.
 */
import type { KgTriple } from "./graph.ts";

const PREPOSITIONS = new Set(["to", "from", "at", "in", "on", "of", "for", "with", "by", "about", "against", "into", "over", "under"]);
const PHRASE_LINKS = /\b(from|against|about|for|of|regarding|including|during|across|within|between|towards?)\b/i;

const hasDigit = (s: string) => /\d/.test(s);
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

/**
 * Whether a subject or object reads as a phrase rather than a named thing or a
 * value. Values with figures ("20 out of 25", "€212.40 per pallet") are kept.
 */
export function isPhrase(s: string): boolean {
  const t = String(s ?? "").trim();
  if (!t) return true;
  const n = words(t).length;
  if (n >= 9) return true;
  // A name starts with a capital ("Central Europe customer service team",
  // "Port of Rotterdam"); a phrase starts lower case and links words
  // ("lessons from the review", "standard operating procedures for Alpine").
  const startsLower = /^[a-z]/.test(t);
  if (hasDigit(t)) return startsLower && /\b(against|from|regarding)\b/i.test(t);
  if (!startsLower) return /\bthe\b/i.test(t) && n >= 4;
  if (n >= 5) return true;
  if (/\bthe\b/i.test(t) && n >= 3) return true;
  return PHRASE_LINKS.test(t);
}

function stem(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 4) return w;
  return w.replace(/(ing|ed|es|s)$/, "").replace(/e$/, "");
}

/** "Shares lessons from" and "shared lessons" share a key; "reports to" and "reported to" too. */
export function relationKey(relation: string): string {
  const ws = words(relation.toLowerCase().replace(/[^a-z0-9 -]+/g, " "));
  while (ws.length > 1 && PREPOSITIONS.has(ws[ws.length - 1])) ws.pop();
  if (!ws.length) return "";
  return [stem(ws[0]), ...ws.slice(1)].join(" ");
}

export function cleanProseTriples(triples: KgTriple[]): KgTriple[] {
  const prose = (t: KgTriple) => t.sourceType !== "table";
  // A relation names how two things relate; a figure ("€210.37") or an item's
  // own name ("Vienna") in that place is a misread sentence.
  const names = new Set(triples.flatMap((t) => [t.subject.trim().toLowerCase(), t.object.trim().toLowerCase()]));
  const badRelation = (r: string) => /[\d€$£%]/.test(r) || names.has(r.trim().toLowerCase());
  const kept = triples.filter(
    (t) => !prose(t) || (!isPhrase(t.subject) && !isPhrase(t.object) && !badRelation(t.relation))
  );

  // Each relation key is written the way it is written most often.
  const counts = new Map<string, Map<string, number>>();
  for (const t of kept) {
    if (!prose(t)) continue;
    const k = relationKey(t.relation);
    if (!counts.has(k)) counts.set(k, new Map());
    const m = counts.get(k)!;
    m.set(t.relation, (m.get(t.relation) ?? 0) + 1);
  }
  const canonical = new Map<string, string>();
  counts.forEach((m, k) => {
    let best = "";
    let n = -1;
    m.forEach((c, r) => {
      if (c > n || (c === n && r.length > best.length)) (best = r), (n = c);
    });
    canonical.set(k, best);
  });
  return kept.map((t) =>
    prose(t) ? splitQualifiedValue(asPriceFact({ ...t, relation: canonical.get(relationKey(t.relation)) ?? t.relation })) : t
  );
}

const MONEY = /[$€£¥]\s?\d|\d\s?(hkd|usd|eur|gbp)\b|\b(hkd|usd|eur|gbp)\s?\d/i;
const PRICE_WORD = /\b(price|prices|pricing|cost|costs|fee|fees|rate|rates|charge|charges)\b/i;

/**
 * Prices read from prose arrive under many names ("pricing", "session price",
 * "cost per session"), so a "cheapest" ranking over one of them missed the
 * rest: on EPT the $385 camp session sat under "session price" and the $495
 * casual session under "pricing". A short relation that names a price and
 * holds a money value becomes "price".
 */
function asPriceFact(t: KgTriple): KgTriple {
  const words = t.relation.trim().split(/\s+/).length;
  return words <= 4 && PRICE_WORD.test(t.relation) && MONEY.test(t.object) ? { ...t, relation: "price" } : t;
}

/**
 * "Holiday Camp -> price -> 1hr=$385": the qualifier before "=" or ":" is part
 * of what is priced, so it moves to the subject ("Holiday Camp (1hr)") and the
 * value becomes a plain figure that sorts.
 */
function splitQualifiedValue(t: KgTriple): KgTriple {
  const m = t.object.match(/^\s*([^=:]{1,30}?)\s*[=:]\s*([$€£¥]?\s?\d[\s\S]*)$/);
  if (!m || !MONEY.test(m[2]) || !/[a-z]/i.test(m[1])) return t;
  return { ...t, subject: `${t.subject.trim()} (${m[1].trim()})`, object: m[2].trim() };
}
