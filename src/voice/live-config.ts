import { voiceOrDefault } from "./voices.ts";

/**
 * The OpenAI Live (speech-to-speech) session voice mode starts (spec #104,
 * duplex rework). Pure: the /api/voice/live route sends what this builds,
 * with the browser's WebRTC offer, to POST /v1/live/sessions.
 *
 * One brain for facts: the Live model only talks. Anything that needs the
 * business's knowledge or an action is delegated ("client" delegation); the
 * browser runs it through the chat's normal send path and hands the answer
 * back to be said aloud. So answers, history, lead capture and plan limits
 * are the same as for typed chat.
 *
 * Instructions follow OpenAI's gpt-live-1.1 template: a role line, speaking
 * style, then Backchannel, Interruption and Delegation policies.
 */

export const LIVE_MODEL = "gpt-live-1.1";

/** Recent chat lines given to the session so voice picks up where typing left off. */
export const MAX_HISTORY_MESSAGES = 12;
export const MAX_HISTORY_CHARS = 600;
const MAX_NAME_CHARS = 60;

/** The only data-channel commands the (untrusted) browser may send. */
export const ALLOWED_CLIENT_EVENTS = ["session.commentary.append", "session.thinking.append", "session.close"];

export type HistoryItem = {
  type: "message";
  role: "user" | "assistant";
  content: [{ type: "input_text" | "output_text"; text: string }];
};

export function liveInstructions(botName: string): string {
  const name = botName.trim().slice(0, MAX_NAME_CHARS) || "the assistant";
  return [
    `You are ${name}, the assistant on this business's website, talking with a visitor by voice in real time. The same conversation is also shown as a chat window on their screen.`,
    "Speak warmly and naturally, at an unhurried pace, clear and direct. Keep your own replies to one or two short sentences. Speak English. Never read out markdown symbols or code, or a web address or email letter by letter; if an answer has a link, say it's in the chat.",
    "# Backchannel policy\nUse brief listening sounds rarely, only while the visitor is giving a long explanation.",
    "# Interruption policy\nWhen the visitor starts talking, stop and listen. Don't repeat what you already said unless they ask.",
    [
      "# Delegation policy",
      "You don't know anything about this business yourself: not its products, services, prices, availability, hours, locations, policies, people, or anything on its website. The backend has the business's knowledge and can take actions such as collecting the visitor's contact details or booking.",
      "Delegate to the backend before giving any answer that depends on facts about the business, and whenever the visitor asks for something to be done. Delegate every such question, even if you think you know the answer.",
      "Do not guess the result while waiting. When the result comes back, it is also shown to the visitor in the chat: say it word for word, exactly as written, without adding to it, shortening it or rephrasing it, so what they hear matches what they see. Report an action as done only when the result says it is.",
      "Do not delegate greetings, thanks, small talk, a request to repeat something already said, or a quick clarifying question when the request is unclear.",
      "You may also be told what the visitor typed in the chat and the answer they were shown; say that answer to them word for word, exactly as written.",
    ].join("\n"),
  ].join("\n\n");
}

/**
 * Recent chat lines for the session's starting history. They come from the
 * browser, so they're untrusted: only user/assistant text is kept, trimmed
 * and capped. It can only shape this visitor's own session.
 */
export function recentHistory(raw: unknown): HistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const items: HistoryItem[] = [];
  for (const entry of raw) {
    const role = (entry as any)?.role;
    const content = (entry as any)?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const text = content.trim().slice(0, MAX_HISTORY_CHARS);
    if (!text) continue;
    items.push({
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    });
  }
  return items.slice(-MAX_HISTORY_MESSAGES);
}

export function liveSessionConfig({
  botName,
  voice,
  history,
  safetyId,
}: {
  botName: string;
  voice: unknown;
  history?: unknown;
  /** A stable, non-identifying ID for the visitor (OpenAI uses it for abuse detection). */
  safetyId?: string;
}) {
  const input = recentHistory(history);
  return {
    model: LIVE_MODEL,
    instructions: liveInstructions(botName),
    audio: { output: { voice: voiceOrDefault(voice) } },
    // The browser answers delegations. Default acknowledgement delay (0) lets
    // the model say "let me check" at once, which hides the backend's wait.
    delegation: { type: "client" as const },
    // No idle_timeout_s / wake_policy (#114): standby is still billed (at a
    // lower rate), only speech is documented to wake it, so a slow answer
    // handed back during standby could go unspoken. Voice mode's own silence
    // limit (SILENCE_MS in session.ts) closes the session instead.
    client: { data_channel: { allowed_client_events: ALLOWED_CLIENT_EVENTS } },
    ...(input.length ? { input } : {}),
    ...(safetyId ? { safety_identifier: safetyId } : {}),
  };
}
