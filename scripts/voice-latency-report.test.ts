/**
 * Offline tests for the voice-latency report the browser posts after each
 * answered voice turn (#116): what the endpoint accepts and the one log line
 * it writes.
 *
 *   node --experimental-strip-types --test scripts/voice-latency-report.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_AGENT_MS, MAX_SPEECH_TO_AUDIO_MS, latencyLogLine, parseLatencyReport } from "../src/voice/latency-report.ts";

const BOT = "ba5fb81c-a010-4096-a4ed-33685f69b5c0";
const THREAD = "0f6e1c2a-9d0b-4a51-8f3e-2b7c6d5e4f10";
const ok = { chatbotId: BOT, threadId: THREAD, speechToAudioMs: 1420, delegated: true, agentMs: 3810, engine: true };

test("a well-formed report becomes one JSON log line with exactly the known fields", () => {
  const parsed = parseLatencyReport({ ...ok, extra: "ignored", note: "drop table" });
  assert.equal(parsed.ok, true);
  const line = latencyLogLine(parsed.ok ? parsed.report : (null as never));
  assert.equal(line.includes("\n"), false);
  assert.deepEqual(JSON.parse(line), {
    event: "voice_latency",
    chatbotId: BOT,
    threadId: THREAD,
    speechToAudioMs: 1420,
    delegated: true,
    agentMs: 3810,
    source: "engine",
  });
});

test("an undelegated turn has no chat time or source", () => {
  const parsed = parseLatencyReport({ ...ok, delegated: false, agentMs: null, engine: null });
  assert.ok(parsed.ok);
  assert.deepEqual(JSON.parse(latencyLogLine(parsed.report)), {
    event: "voice_latency",
    chatbotId: BOT,
    threadId: THREAD,
    speechToAudioMs: 1420,
    delegated: false,
    agentMs: null,
    source: null,
  });
});

test("a delegated turn records in-app or unknown sources, and an answer that never came", () => {
  const inApp = parseLatencyReport({ ...ok, engine: false });
  assert.ok(inApp.ok);
  assert.equal(JSON.parse(latencyLogLine(inApp.report)).source, "in-app");
  const unknown = parseLatencyReport({ ...ok, agentMs: null, engine: null });
  assert.ok(unknown.ok);
  assert.deepEqual(
    [JSON.parse(latencyLogLine(unknown.report)).agentMs, JSON.parse(latencyLogLine(unknown.report)).source],
    [null, null]
  );
});

test("milliseconds are rounded to whole numbers", () => {
  const parsed = parseLatencyReport({ ...ok, speechToAudioMs: 1420.6, agentMs: 3810.2 });
  assert.ok(parsed.ok);
  assert.equal(parsed.report.speechToAudioMs, 1421);
  assert.equal(parsed.report.agentMs, 3810);
});

test("malformed reports are refused", () => {
  const bad: unknown[] = [
    null,
    "a string",
    [],
    {},
    { ...ok, chatbotId: undefined },
    { ...ok, threadId: "" },
    { ...ok, chatbotId: 42 },
    { ...ok, speechToAudioMs: "1420" },
    { ...ok, speechToAudioMs: Number.NaN },
    { ...ok, speechToAudioMs: Number.POSITIVE_INFINITY },
    { ...ok, delegated: "true" },
    { ...ok, agentMs: "3810" },
    { ...ok, engine: "engine" },
  ];
  for (const body of bad) assert.equal(parseLatencyReport(body).ok, false, JSON.stringify(body));
});

test("out-of-range values are refused", () => {
  const bad = [
    { ...ok, speechToAudioMs: -1 },
    { ...ok, speechToAudioMs: MAX_SPEECH_TO_AUDIO_MS + 1 },
    { ...ok, agentMs: -5 },
    { ...ok, agentMs: MAX_AGENT_MS + 1 },
    // a turn the chat wasn't asked about can't have a chat time or source
    { ...ok, delegated: false, agentMs: 1000, engine: null },
    { ...ok, delegated: false, agentMs: null, engine: true },
  ];
  for (const body of bad) assert.equal(parseLatencyReport(body).ok, false, JSON.stringify(body));
  assert.equal(parseLatencyReport({ ...ok, speechToAudioMs: MAX_SPEECH_TO_AUDIO_MS, agentMs: MAX_AGENT_MS }).ok, true);
  assert.equal(parseLatencyReport({ ...ok, speechToAudioMs: 0, agentMs: 0 }).ok, true);
});

test("IDs can't carry arbitrary text into the log", () => {
  const bad = [
    'bot", "event": "forged',
    "bot\nvoice_latency forged line",
    "bot id with spaces",
    "<script>",
    "x".repeat(65),
  ];
  for (const id of bad) {
    assert.equal(parseLatencyReport({ ...ok, chatbotId: id }).ok, false, id);
    assert.equal(parseLatencyReport({ ...ok, threadId: id }).ok, false, id);
  }
});
