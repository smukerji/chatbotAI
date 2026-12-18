/**
 * Offline tests for who may start a voice-mode session (spec #104, #110):
 * the bot's voice-mode setting, the issue/refuse rule and the client IP the
 * per-IP limit counts by.
 *
 *   node --experimental-strip-types --test scripts/voice-access.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { voiceModeSetting } from "../src/voice/settings.ts";
import { DEFAULT_VOICE_ID } from "../src/voice/voices.ts";
import { voiceAccessRefusal, clientIp, STARTS_PER_IP_PER_MINUTE, overStartLimit } from "../src/voice/voice-access.ts";

const OWNER = "64b000000000000000000001";

test("a bot with no voice-mode block reads as off with the default voice", () => {
  assert.deepEqual(voiceModeSetting(undefined), { enabled: false, voice: DEFAULT_VOICE_ID });
  assert.deepEqual(voiceModeSetting(null), { enabled: false, voice: DEFAULT_VOICE_ID });
  assert.deepEqual(voiceModeSetting({}), { enabled: false, voice: DEFAULT_VOICE_ID });
});

test("voice mode is on only when enabled is exactly true", () => {
  assert.equal(voiceModeSetting({ enabled: true }).enabled, true);
  assert.equal(voiceModeSetting({ enabled: "true" }).enabled, false);
  assert.equal(voiceModeSetting({ enabled: 1 }).enabled, false);
});

test("the chosen voice is kept when it is in the list, and replaced by the default otherwise", () => {
  assert.equal(voiceModeSetting({ enabled: true, voice: "cedar" }).voice, "cedar");
  assert.equal(voiceModeSetting({ enabled: true, voice: "aura-2-zeus-en" }).voice, DEFAULT_VOICE_ID);
});

test("an unknown bot can't start voice mode", () => {
  const refusal = voiceAccessRefusal({ bot: null, requesterId: null });
  assert.equal(refusal?.status, 404);
  assert.equal(voiceAccessRefusal({ bot: null, requesterId: OWNER })?.status, 404);
});

test("a bot with voice mode off refuses visitors", () => {
  const bot = { ownerId: OWNER, voiceMode: { enabled: false } };
  assert.equal(voiceAccessRefusal({ bot, requesterId: null })?.status, 403);
  assert.equal(voiceAccessRefusal({ bot, requesterId: "64b000000000000000000002" })?.status, 403);
  assert.equal(voiceAccessRefusal({ bot: { ownerId: OWNER }, requesterId: null })?.status, 403);
});

test("a bot with voice mode off still lets its signed-in owner start voice mode (dashboard preview)", () => {
  const bot = { ownerId: OWNER, voiceMode: { enabled: false } };
  assert.equal(voiceAccessRefusal({ bot, requesterId: OWNER }), null);
});

test("a bot with voice mode on lets anyone start voice mode", () => {
  const bot = { ownerId: OWNER, voiceMode: { enabled: true, voice: "aura-2-zeus-en" } };
  assert.equal(voiceAccessRefusal({ bot, requesterId: null }), null);
  assert.equal(voiceAccessRefusal({ bot, requesterId: OWNER }), null);
});

test("an owner id stored as an ObjectId-like value still matches", () => {
  const bot = { ownerId: { toString: () => OWNER }, voiceMode: {} };
  assert.equal(voiceAccessRefusal({ bot, requesterId: OWNER }), null);
});

test("a bot with no owner recorded never matches a missing requester", () => {
  const bot = { ownerId: undefined, voiceMode: {} };
  assert.equal(voiceAccessRefusal({ bot, requesterId: null })?.status, 403);
});

test("the limit is 10 starts a minute: the 11th request in the window is over", () => {
  assert.equal(STARTS_PER_IP_PER_MINUTE, 10);
  assert.equal(overStartLimit(1), false);
  assert.equal(overStartLimit(10), false);
  assert.equal(overStartLimit(11), true);
});

test("the client IP is the first x-forwarded-for entry, then x-real-ip", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  assert.equal(clientIp(h({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" })), "203.0.113.7");
  assert.equal(clientIp(h({ "x-forwarded-for": " 203.0.113.7 " })), "203.0.113.7");
  assert.equal(clientIp(h({ "x-real-ip": "198.51.100.2" })), "198.51.100.2");
  assert.equal(clientIp(h({})), "unknown");
});
