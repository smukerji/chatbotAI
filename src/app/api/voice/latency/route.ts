import { NextResponse } from "next/server";
import { latencyLogLine, parseLatencyReport } from "@/voice/latency-report";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A report is about 200 bytes; anything far bigger isn't one. */
const MAX_BODY_CHARS = 2_000;

/**
 * POST /api/voice/latency  { chatbotId, threadId, speechToAudioMs, delegated, agentMs, engine }  ->  204
 *
 * One answered voice-mode turn, timed in the browser (#116): from the end of
 * the visitor's speech to the bot's first audio, and for delegated turns how
 * long the chat took. Written as one structured log line, nothing stored.
 *
 * Public, because the embedded widget posts it for anonymous visitors. The
 * report is checked field by field (src/voice/latency-report.ts) and only
 * known fields are logged, so it can't write arbitrary text to the logs.
 * Find the lines by searching the logs for `"event":"voice_latency"`.
 */
export async function POST(request: Request) {
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY_CHARS) return NextResponse.json({ error: "report too large" }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "a JSON body is required" }, { status: 400 });
  }
  const parsed = parseLatencyReport(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  console.info(latencyLogLine(parsed.report));
  return new Response(null, { status: 204 });
}
