/**
 * The Aura-2 voices voice mode offers: the one list every voice-mode part
 * reads (speech adapter, settings picker #115, filler clips #113).
 *
 * IDs checked against Deepgram's Aura-2 model list (developers.deepgram.com/docs/tts-models)
 * on 2026-12-16. All American English, three female and three male.
 */

export type VoiceOption = {
  id: string;
  name: string;
  gender: "female" | "male";
  /** Deepgram's own description, shortened. */
  style: string;
};

export const VOICES: readonly VoiceOption[] = [
  { id: "aura-2-thalia-en", name: "Thalia", gender: "female", style: "Clear, confident, energetic" },
  { id: "aura-2-andromeda-en", name: "Andromeda", gender: "female", style: "Casual, expressive" },
  { id: "aura-2-helena-en", name: "Helena", gender: "female", style: "Caring, friendly" },
  { id: "aura-2-apollo-en", name: "Apollo", gender: "male", style: "Confident, casual" },
  { id: "aura-2-arcas-en", name: "Arcas", gender: "male", style: "Natural, smooth" },
  { id: "aura-2-zeus-en", name: "Zeus", gender: "male", style: "Deep, trustworthy" },
];

export const DEFAULT_VOICE_ID = "aura-2-thalia-en";

/** A voice ID from the list, or the default for anything else (unset, retired, typo). */
export function voiceOrDefault(id: unknown): string {
  return VOICES.some((v) => v.id === id) ? (id as string) : DEFAULT_VOICE_ID;
}
