/**
 * The OpenAI Live voices voice mode offers: the one list every voice-mode part
 * reads (the Live session, the settings picker #115).
 *
 * All are built-in Live voices (`BuiltInVoice` in the openai SDK's live
 * types), the same male/female split torriPersonalAgent uses for its calls.
 * A voice can't change once a Live session has started.
 */

export type VoiceOption = {
  id: string;
  name: string;
  gender: "female" | "male";
};

export const VOICES: readonly VoiceOption[] = [
  { id: "marin", name: "Marin", gender: "female" },
  { id: "coral", name: "Coral", gender: "female" },
  { id: "shimmer", name: "Shimmer", gender: "female" },
  { id: "cedar", name: "Cedar", gender: "male" },
  { id: "ash", name: "Ash", gender: "male" },
  { id: "verse", name: "Verse", gender: "male" },
];

export const DEFAULT_VOICE_ID = "marin";

/** A voice ID from the list, or the default for anything else (unset, retired, typo, an old Aura ID). */
export function voiceOrDefault(id: unknown): string {
  return VOICES.some((v) => v.id === id) ? (id as string) : DEFAULT_VOICE_ID;
}

/**
 * Where the settings picker (#115) finds a voice's short greeting clip: a
 * static file in public/, made by scripts/make-voice-previews.ts.
 */
export function voicePreviewUrl(id: string): string {
  return `/voice-previews/${id}.mp3`;
}
