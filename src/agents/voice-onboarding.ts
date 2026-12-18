import { openai } from "@/app/openai";

/**
 * Voice onboarding: the owner describes their business in a short voice call
 * (Vapi in the browser); these helpers turn the written-out call into the
 * assistant's setup, and answer test questions from it before it exists.
 */

export type VoiceTurn = { role: "assistant" | "user"; text: string };

export type VoiceProfile = {
  offer: string;
  hours: string;
  bookings: string;
  /** true: bookings wait for the owner's OK; false: confirm straight away; null: not said */
  bookingNeedsApproval: boolean | null;
  tone: string;
  neverDo: string[];
  otherFacts: string[];
};

export const EMPTY_PROFILE: VoiceProfile = {
  offer: "",
  hours: "",
  bookings: "",
  bookingNeedsApproval: null,
  tone: "",
  neverDo: [],
  otherFacts: [],
};

const MODEL = "gpt-4.1-mini";
const MAX_TURNS = 80;
const MAX_CHARS = 14_000;
const FIELD_CHARS = 600;
const LIST_ITEMS = 10;

const clip = (s: unknown, n = FIELD_CHARS) => (typeof s === "string" ? s.trim().slice(0, n) : "");
const list = (v: unknown) =>
  (Array.isArray(v) ? v : [])
    .map((x) => clip(x, 200))
    .filter(Boolean)
    .slice(0, LIST_ITEMS);

/** Accept only the known fields, trimmed to sane sizes (input comes from the browser). */
export function cleanProfile(raw: any): VoiceProfile {
  return {
    offer: clip(raw?.offer),
    hours: clip(raw?.hours),
    bookings: clip(raw?.bookings),
    bookingNeedsApproval: typeof raw?.bookingNeedsApproval === "boolean" ? raw.bookingNeedsApproval : null,
    tone: clip(raw?.tone, 300),
    neverDo: list(raw?.neverDo),
    otherFacts: list(raw?.otherFacts),
  };
}

export function cleanTurns(raw: any): VoiceTurn[] {
  const turns: VoiceTurn[] = (Array.isArray(raw) ? raw : [])
    .slice(-MAX_TURNS)
    .map((t: any): VoiceTurn => ({ role: t?.role === "assistant" ? "assistant" : "user", text: clip(t?.text, 1000) }))
    .filter((t) => t.text);
  let total = 0;
  const kept: VoiceTurn[] = [];
  for (const t of turns.reverse()) {
    total += t.text.length;
    if (total > MAX_CHARS) break;
    kept.push(t);
  }
  return kept.reverse();
}

const EXTRACT_PROMPT = `You turn a business owner's setup call into their AI assistant's settings.
Use ONLY what the owner (role "user") actually said. Never invent details, prices, hours or rules.
Lines from "assistant" are the interviewer's questions: use them only to understand the owner's answers.
If the owner corrected themselves, keep the latest version.
The call may be in English, Hindi or a mix of both. Always write every field in clear English, translating faithfully; keep names of people, places, products and services as the owner said them.
Fields:
- offer: what the business offers and who for, in one or two plain sentences.
- hours: opening hours or availability exactly as stated.
- bookings: how bookings work (what can be booked, notice needed, anything else said).
- bookingNeedsApproval: true if bookings must wait for the owner's OK, false if the assistant may confirm straight away, null if not said.
- tone: how the assistant should sound, including languages.
- neverDo: the owner's house rules: things the assistant must never say or do AND things it must always do in a given situation, one per item, each written as a complete instruction (e.g. "Never quote prices", "For bulk orders, take the customer's phone number and say the team will call back").
- otherFacts: other lasting facts customers may ask about (location, parking, payment methods...), one each.
Leave a field "" (or [] / null) when the owner hasn't covered it.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["offer", "hours", "bookings", "bookingNeedsApproval", "tone", "neverDo", "otherFacts"],
  properties: {
    offer: { type: "string" },
    hours: { type: "string" },
    bookings: { type: "string" },
    bookingNeedsApproval: { type: ["boolean", "null"] },
    tone: { type: "string" },
    neverDo: { type: "array", items: { type: "string" } },
    otherFacts: { type: "array", items: { type: "string" } },
  },
} as const;

/** The setup so far, from the call's written-out turns. */
export async function extractProfile(businessName: string, turns: VoiceTurn[]): Promise<VoiceProfile> {
  if (!turns.some((t) => t.role === "user")) return { ...EMPTY_PROFILE };
  const transcript = turns.map((t) => `${t.role}: ${t.text}`).join("\n");
  const r = await openai.chat.completions.create({
    model: MODEL,
    temperature: 0,
    response_format: { type: "json_schema", json_schema: { name: "voice_profile", strict: true, schema: SCHEMA as any } },
    messages: [
      { role: "system", content: EXTRACT_PROMPT },
      { role: "user", content: `Business: ${clip(businessName, 80) || "(unnamed)"}\n\nCall:\n${transcript}` },
    ],
  });
  return cleanProfile(JSON.parse(r.choices[0]?.message?.content || "{}"));
}

/** The business details as instruction text for the assistant. */
export function profileInstruction(p: VoiceProfile): string {
  const lines: string[] = [];
  if (p.offer) lines.push(`What we offer: ${p.offer}`);
  if (p.hours) lines.push(`Opening hours: ${p.hours}`);
  if (p.bookings) lines.push(`Bookings: ${p.bookings}`);
  if (p.bookingNeedsApproval === true) lines.push("Bookings are requests until the owner confirms them; never promise a booking is confirmed.");
  if (p.tone) lines.push(`How to sound: ${p.tone}`);
  for (const f of p.otherFacts) lines.push(`Good to know: ${f}`);
  for (const n of p.neverDo) lines.push(`House rule: ${n}`);
  return lines.length ? `About this business (from the owner's setup):\n- ${lines.join("\n- ")}` : "";
}

/** Answer a test question as the assistant would, before the assistant exists. */
export async function tryAnswer(businessName: string, profile: VoiceProfile, question: string): Promise<string> {
  const about = profileInstruction(profile) || "The owner hasn't described the business yet.";
  const r = await openai.chat.completions.create({
    model: MODEL,
    temperature: 0.3,
    max_tokens: 220,
    messages: [
      {
        role: "system",
        content: `You are the customer assistant for ${clip(businessName, 80) || "this business"}. Reply in 1-3 short, friendly sentences.
Answer only from the details below. If they don't cover the question, say you'll check with the team, and don't guess.
${about}

Language: write your reply in the language the customer's message is written in. A message written in English gets an English reply, even if the details mention other languages.`,
      },
      { role: "user", content: clip(question, 300) },
    ],
  });
  return r.choices[0]?.message?.content?.trim() || "Sorry, I couldn't answer that just now.";
}
