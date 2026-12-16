/**
 * How the customer sent a chat message: typed, or spoken in voice mode.
 * Saved on the user message in chat history so the mic marker survives a reload.
 */
export type InputMode = "text" | "voice";

/** Anything other than exactly "voice" is a typed message (the default). */
export function parseInputMode(raw: unknown): InputMode {
  return raw === "voice" ? "voice" : "text";
}
