import { voiceModeSetting } from "./settings.ts";

/**
 * Who may start a voice-mode session (spec #104, #110). The start route is
 * public, because the embedded widget calls it for anonymous visitors, and
 * every session spends our OpenAI account. So a session starts only for a bot
 * that exists and either has voice mode on for its widget, or is being tried
 * by its signed-in owner in the dashboard preview.
 */

export type VoiceBot = {
  /** The bot's owner as stored (string or ObjectId). */
  ownerId: unknown;
  /** The raw voice-mode block from chatbot-settings, if any. */
  voiceMode?: unknown;
};

export type VoiceRefusal = { status: 403 | 404; error: string };

/** Why no voice session may start, or null to start one. `requesterId` is the signed-in user, if any. */
export function voiceAccessRefusal({
  bot,
  requesterId,
}: {
  bot: VoiceBot | null;
  requesterId: string | null;
}): VoiceRefusal | null {
  if (!bot) return { status: 404, error: "This assistant wasn't found" };
  if (voiceModeSetting(bot.voiceMode).enabled) return null;
  const isOwner = !!requesterId && bot.ownerId != null && String(bot.ownerId) === requesterId;
  if (isOwner) return null;
  return { status: 403, error: "Voice mode isn't turned on for this assistant" };
}

/**
 * At most this many voice-mode starts per IP in any 60 s. A visitor needs one
 * per start, so ten a minute is plenty for a person and little for a script.
 */
export const STARTS_PER_IP_PER_MINUTE = 10;
export const START_LIMIT_WINDOW_MS = 60_000;

/** `requestsInWindow` counts this request too. */
export function overStartLimit(requestsInWindow: number): boolean {
  return requestsInWindow > STARTS_PER_IP_PER_MINUTE;
}

/** The caller's IP as the platform reports it (Vercel puts the client first in x-forwarded-for). */
export function clientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || "unknown";
}
