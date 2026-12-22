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
    (t) =>
      !prose(t) ||
      // A price written as a phrase is kept: splitPhrasePrice turns it into a value.
      (!isPhrase(t.subject) && (!isPhrase(t.object) || pricePhrase(t)) && !badRelation(t.relation))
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
    prose(t) ? splitPhrasePrice(splitQualifiedValue(asPriceFact({ ...t, relation: canonical.get(relationKey(t.relation)) ?? t.relation }))) : t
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
const pricePhrase = (t: KgTriple) =>
  t.relation.trim().split(/\s+/).length <= 4 && PRICE_WORD.test(t.relation) && MONEY.test(t.object);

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

/** One money amount: "$385", "HK$1,080", "€120.50", "HKD 508", "508 HKD". */
const AMOUNT =
  /(?:\b(?:hk|us|s|nt))?[$€£¥]\s?\d[\d,]*(?:\.\d+)?|\b(?:hkd|usd|eur|gbp)\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?(?:hkd|usd|eur|gbp)\b/gi;
const RANGE_JOIN = /^\s*(?:-|–|—|to)\s*$/i;

/**
 * A price written as a phrase does not sort: "HK$385 for a one-hour session"
 * or "from $1,080 to $1,260 per session depending on commitment". The amount
 * (or the low–high range) becomes the value and a short description of what
 * is priced moves to the subject, as in splitQualifiedValue. A plain unit
 * ("$495 per session") already sorts and is left as it is; a long tail is
 * dropped from the value and kept as the fact's context.
 */
export function splitPhrasePrice(t: KgTriple): KgTriple {
  if (t.relation !== "price") return t;
  const amounts = Array.from(t.object.matchAll(AMOUNT));
  if (!amounts.length || amounts.length > 2) return t;
  const [a, b] = amounts;
  const isRange = !!b && RANGE_JOIN.test(t.object.slice(a.index! + a[0].length, b.index!));
  if (b && !isRange) return t; // two separate prices: leave for the reader
  const end = (b ?? a).index! + (b ?? a)[0].length;
  const range = isRange ? `${a[0].trim()} – ${b[0].trim()}` : a[0].trim();
  const before = t.object.slice(0, a.index!).replace(/\b(from|starting at|starts at|only|just|approx\.?|about)\b/gi, "");
  let tail = `${before} ${t.object.slice(end)}`.replace(/\s+/g, " ").trim();
  // A unit ("per session", "/month") stays with the figure; it still sorts.
  const unit = tail.match(/^(?:per|\/|a|each)\s*[a-z-]+\b\.?/i)?.[0] ?? "";
  tail = tail.slice(unit.length).trim();
  const value = unit ? `${range} ${unit.trim()}` : range;
  if (!tail) return value === t.object.trim() ? t : { ...t, object: value };
  // "for a one-hour session" names what is priced; anything else is context.
  const named = tail.match(/^(?:for|per)\s+(?:an?\s+|one\s+|each\s+)?([^.,;:!]+?)[\s.,;:!]*$/i)?.[1]?.trim() ?? "";
  const short = !unit && named && named.length <= 40 && named.split(/\s+/).length <= 5;
  return {
    ...t,
    subject: short ? `${t.subject.trim()} (${named})` : t.subject,
    object: value,
    context: t.context ?? t.object.trim(),
  };
}
