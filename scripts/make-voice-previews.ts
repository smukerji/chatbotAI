/**
 * Makes the voice picker's preview clips (#115): one short greeting per voice
 * in src/voice/voices.ts, saved where voicePreviewUrl() points (public/).
 *
 * The clips come from OpenAI text-to-speech, which offers the same named
 * voices as OpenAI Live, so they sound like the voice a visitor will hear.
 * Rerun it after adding a voice; it skips clips that already exist unless
 * you pass --force.
 *
 *   node --env-file=.env.local --experimental-strip-types scripts/make-voice-previews.ts [--force]
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { VOICES, voicePreviewUrl } from "../src/voice/voices.ts";

const GREETING =
  "Hi there! Thanks for stopping by. What can I help you with today?";
const MODEL = "gpt-4o-mini-tts";

const apiKey = process.env.OPENAI_API_KEY || process.env.NEXT_PUBLIC_OPENAI_KEY;
if (!apiKey) {
  console.error(
    "Set OPENAI_API_KEY (or NEXT_PUBLIC_OPENAI_KEY), e.g. with --env-file=.env.local",
  );
  process.exit(1);
}
const force = process.argv.includes("--force");
/** Where a voice's clip lives on disk: public/ plus its URL. */
const clipFile = (id: string) =>
  fileURLToPath(new URL(`../public${voicePreviewUrl(id)}`, import.meta.url));

async function main() {
  for (const voice of VOICES) {
    const file = clipFile(voice.id);
    if (existsSync(file) && !force) {
      console.log(`${voice.id}: exists, skipped`);
      continue;
    }
    const res = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        voice: voice.id,
        input: GREETING,
        instructions:
          "Warm, friendly and natural, like a helpful receptionist greeting a website visitor.",
        response_format: "mp3",
      }),
    });
    if (!res.ok) {
      console.error(
        `${voice.id}: OpenAI refused (${res.status}) ${(await res.text()).slice(0, 300)}`,
      );
      process.exitCode = 1;
      continue;
    }
    const audio = Buffer.from(await res.arrayBuffer());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, audio);
    console.log(
      `${voice.id}: wrote ${voicePreviewUrl(voice.id)} (${Math.round(audio.length / 1024)} KB)`,
    );
  }
}

main();
