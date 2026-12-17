import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import clientPromise from "@/db";
import { currentUserId } from "@/app/_helpers/server/currentUser";
import { clientIp, voiceAccessRefusal } from "@/voice/voice-access";
import { voiceModeSetting } from "@/voice/settings";
import { liveSessionConfig } from "@/voice/live-config";
import { overVoiceStartLimit } from "@/voice/server/start-rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = {
  "Cache-Control": "s-maxage=0, no-store, no-cache, must-revalidate, proxy-revalidate",
  "Surrogate-Control": "no-store",
  Expires: "0",
};

const LIVE_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
/** A WebRTC offer is a few KB; anything far bigger isn't one. */
const MAX_SDP_CHARS = 20_000;

const fail = (status: number, error: string, headers: Record<string, string> = {}) =>
  NextResponse.json({ error }, { status, headers: { ...NO_STORE, ...headers } });

/**
 * POST /api/voice/live  { chatbotId, sdp, history? }  ->  { sdp }
 *
 * Starts a duplex voice-mode session (spec #104): the browser's WebRTC offer
 * goes to OpenAI Live with the bot's voice-mode setup, and the answer comes
 * back. Audio then flows straight between the browser and OpenAI; the
 * account key never leaves the server.
 *
 * Public, because the embedded widget calls it for anonymous visitors (#110),
 * so it's guarded: at most 10 starts a minute per IP (429), and a session only
 * for a bot that exists (else 404) and either has voice mode on for its
 * widget or is started by its signed-in owner (else 403).
 */
export async function POST(request: Request) {
  const { chatbotId, sdp, history } = await request.json().catch(() => ({}));
  if (typeof chatbotId !== "string" || !chatbotId) return fail(400, "chatbotId is required");
  if (typeof sdp !== "string" || !sdp.trim() || sdp.length > MAX_SDP_CHARS) return fail(400, "a WebRTC offer is required");

  const ip = clientIp(request.headers);
  if (await overVoiceStartLimit(ip)) {
    console.warn("[voice] live start: rate limited", JSON.stringify({ ip, chatbotId }));
    return fail(429, "too many voice-mode requests from this network, please wait a minute", { "Retry-After": "60" });
  }

  const db = (await clientPromise!).db();
  const settings = await db
    .collection("chatbot-settings")
    .findOne({ chatbotId }, { projection: { userId: 1, voiceMode: 1, chatbotName: 1, chatbotDisplayName: 1 } });
  const bot = settings ? { ownerId: settings.userId, voiceMode: settings.voiceMode } : null;
  // Only look up the session when it matters: voice mode off is the owner-only case.
  const needsOwner = !!bot && !voiceModeSetting(bot.voiceMode).enabled;
  const refusal = voiceAccessRefusal({ bot, requesterId: needsOwner ? await currentUserId() : null });
  if (refusal) return fail(refusal.status, refusal.error);

  const apiKey = process.env.OPENAI_API_KEY || process.env.NEXT_PUBLIC_OPENAI_KEY || "";
  if (!apiKey) return fail(503, "Voice mode isn't set up");

  const session = liveSessionConfig({
    botName: String(settings!.chatbotDisplayName || settings!.chatbotName || ""),
    voice: voiceModeSetting(settings!.voiceMode).voice,
    history,
    safetyId: createHash("sha256").update(`voice:${ip}`).digest("hex").slice(0, 32),
  });

  let res: Response;
  try {
    res = await fetch(LIVE_SESSIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err: any) {
    console.error("[voice] live start: OpenAI unreachable", err?.message ?? "");
    return fail(502, "Voice mode is unavailable right now");
  }
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || typeof body?.transport?.sdp !== "string") {
    console.error("[voice] live start: OpenAI refused", res.status, JSON.stringify(body?.error ?? body).slice(0, 400));
    return fail(502, "Voice mode is unavailable right now");
  }

  return NextResponse.json({ sdp: body.transport.sdp, sessionId: body.session?.id ?? null }, { headers: NO_STORE });
}
