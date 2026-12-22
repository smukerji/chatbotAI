/**
 * The report the browser posts after each answered voice turn (#116), and
 * the one log line /api/voice/latency writes for it. Pure: checked here so
 * the endpoint can't be used to write arbitrary text to the logs (IDs are
 * short plain tokens, numbers are bounded, only known fields are logged).
 * Tests in scripts/voice-latency-report.test.ts.
 *
 * Search production logs for `"event":"voice_latency"`.
 */
import type { TurnTiming } from "./turn-timing";

/** Longer than this isn't a voice turn the visitor waited through (voice mode turns off after a minute of quiet). */
export const MAX_SPEECH_TO_AUDIO_MS = 120_000;
/** A chat turn can run this long at most (the messages route's maxDuration is 300 s). */
export const MAX_AGENT_MS = 300_000;

/** Bot and thread IDs are UUIDs; this also allows older plain IDs but no spaces, quotes or newlines. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export type LatencyReport = TurnTiming & { chatbotId: string; threadId: string };

type Parsed = { ok: true; report: LatencyReport } | { ok: false; error: string };

const fail = (error: string): Parsed => ({ ok: false, error });

function ms(value: unknown, max: number): number | null | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) return undefined;
  return Math.round(value);
}

export function parseLatencyReport(body: unknown): Parsed {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("a JSON object is required");
  const b = body as Record<string, unknown>;
  if (typeof b.chatbotId !== "string" || !ID.test(b.chatbotId)) return fail("chatbotId is invalid");
  if (typeof b.threadId !== "string" || !ID.test(b.threadId)) return fail("threadId is invalid");
  const speechToAudioMs = ms(b.speechToAudioMs, MAX_SPEECH_TO_AUDIO_MS);
  if (speechToAudioMs == null) return fail("speechToAudioMs is invalid");
  if (typeof b.delegated !== "boolean") return fail("delegated is invalid");
  const agentMs = b.agentMs === null ? null : ms(b.agentMs, MAX_AGENT_MS);
  if (agentMs === undefined) return fail("agentMs is invalid");
  const engine = b.engine;
  if (engine !== null && typeof engine !== "boolean") return fail("engine is invalid");
  if (!b.delegated && (agentMs !== null || engine !== null)) return fail("only a delegated turn has agentMs or engine");
  return {
    ok: true,
    report: { chatbotId: b.chatbotId, threadId: b.threadId, speechToAudioMs, delegated: b.delegated, agentMs, engine },
  };
}

/** One structured log line: `source` is "engine", "in-app", or null when not delegated or unknown. */
export function latencyLogLine(r: LatencyReport): string {
  return JSON.stringify({
    event: "voice_latency",
    chatbotId: r.chatbotId,
    threadId: r.threadId,
    speechToAudioMs: r.speechToAudioMs,
    delegated: r.delegated,
    agentMs: r.agentMs,
    source: r.engine === null ? null : r.engine ? "engine" : "in-app",
  });
}
