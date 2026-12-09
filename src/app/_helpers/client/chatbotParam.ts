/**
 * The dashboard's `chatbot` URL param. Links built by the app put the whole bot
 * as JSON ({"id","name","botType","assistantType"}); a hand-written or shared
 * link often has just the id (`?chatbot=9dc2...`). Every component did
 * JSON.parse on it, so a bare id (or a missing param) crashed the page with
 * "Application error: a client-side exception has occurred".
 */
export type ChatbotParam = {
  id: string;
  name?: string;
  botType?: string;
  assistantType?: string;
  [key: string]: any;
};

export function parseChatbotParam(raw: string | null | undefined): ChatbotParam | null {
  if (!raw) return null;
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    // already decoded, or not valid percent-encoding: use as-is
  }
  text = text.trim();
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      return obj && typeof obj.id === "string" && obj.id ? obj : null;
    } catch {
      return null;
    }
  }
  return /^[A-Za-z0-9_-]{6,80}$/.test(text) ? { id: text } : null;
}

/** True when the param carries the full bot (what the app's own links send). */
export function isFullChatbotParam(p: ChatbotParam | null): boolean {
  return !!p && typeof p.name === "string";
}
