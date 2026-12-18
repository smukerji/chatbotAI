import { voiceOrDefault } from "./voices.ts";

/**
 * A bot's voice-mode block in chatbot-settings (spec #104): whether its
 * website widget offers voice mode, and the voice it speaks in. The owner
 * edits it in the bot's settings (#115). Bots saved before voice mode have no
 * block and read as off with the default voice, so no migration is needed.
 */
export type VoiceModeSetting = {
  /** The website widget offers voice mode. The dashboard preview always does. */
  enabled: boolean;
  voice: string;
};

export function voiceModeSetting(raw: unknown): VoiceModeSetting {
  const block = (raw ?? {}) as { enabled?: unknown; voice?: unknown };
  return { enabled: block.enabled === true, voice: voiceOrDefault(block.voice) };
}
