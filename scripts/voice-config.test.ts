/**
 * Offline tests for voice mode's shared settings: the voice list and the
 * message input mode (spec #104).
 *
 *   node --experimental-strip-types --test scripts/voice-config.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VOICES, DEFAULT_VOICE_ID, voiceOrDefault, voicePreviewUrl } from "../src/voice/voices.ts";
import { parseInputMode } from "../src/voice/input-mode.ts";

test("the voice list is about six OpenAI Live voices, male and female, with unique IDs", () => {
  assert.ok(VOICES.length >= 5 && VOICES.length <= 8);
  assert.equal(new Set(VOICES.map((v) => v.id)).size, VOICES.length);
  for (const v of VOICES) assert.match(v.id, /^[a-z]+$/);
  assert.ok(VOICES.some((v) => v.gender === "female"));
  assert.ok(VOICES.some((v) => v.gender === "male"));
});

test("the default voice is one of the listed voices", () => {
  assert.ok(VOICES.some((v) => v.id === DEFAULT_VOICE_ID));
});

test("an unknown or missing voice falls back to the default", () => {
  assert.equal(voiceOrDefault(undefined), DEFAULT_VOICE_ID);
  assert.equal(voiceOrDefault("aura-2-zeus-en"), DEFAULT_VOICE_ID); // an Aura voice from before duplex
  assert.equal(voiceOrDefault(42), DEFAULT_VOICE_ID);
  assert.equal(voiceOrDefault("cedar"), "cedar");
});

test("every voice has a preview clip the settings picker can play (#115)", () => {
  for (const v of VOICES) {
    const url = voicePreviewUrl(v.id);
    assert.match(url, /^\/voice-previews\/[a-z]+\.mp3$/);
    const file = fileURLToPath(new URL(`../public${url}`, import.meta.url));
    assert.ok(existsSync(file), `no preview clip for ${v.id} at public${url}`);
    assert.ok(statSync(file).size > 5_000, `the ${v.id} preview clip is too small to be speech`);
  }
});

test("inputMode is voice only when it says exactly voice; everything else is text", () => {
  assert.equal(parseInputMode("voice"), "voice");
  assert.equal(parseInputMode("text"), "text");
  assert.equal(parseInputMode(undefined), "text");
  assert.equal(parseInputMode("VOICE"), "text");
  assert.equal(parseInputMode({ mode: "voice" }), "text");
});
