import { NextResponse } from "next/server";
import { createClient } from "@deepgram/sdk";
import clientPromise from "@/db";
import { currentUserId } from "@/app/_helpers/server/currentUser";
import { clientIp, speechKeyRefusal } from "@/voice/speech-key-policy";
import { voiceModeSetting } from "@/voice/settings";
import { overSpeechKeyLimit } from "@/voice/server/key-rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = {
  "Cache-Control": "s-maxage=0, no-store, no-cache, must-revalidate, proxy-revalidate",
  "Surrogate-Control": "no-store",
  Expires: "0",
};

/**
 * POST /api/voice/speech-key  { chatbotId }
 *
 * A short-lived Deepgram key for voice mode (spec #104). The browser opens the
 * speech-to-text and Aura text-to-speech websockets with it directly; the
 * account key never leaves the server. The key only has to be valid when a
 * socket opens, so it lives 60 s.
 *
 * Public, because the embedded widget calls it for anonymous visitors (#110),
 * so it's guarded: at most 10 requests a minute per IP (429), and a key only
 * for a bot that exists (else 404) and either has voice mode on for its
 * widget or is asked for by its signed-in owner (else 403). Dictation keeps
 * using /chatbot/deepgram-authenticate/api.
 *
 * Scope: `usage:write` covers Aura-2 text-to-speech as well as live
 * transcription (checked 2026-12-16 over REST and the speak websocket), so the
 * key is no wider than the dictation key.
 */
export async function POST(request: Request) {
  const { chatbotId } = await request.json().catch(() => ({}));
  if (typeof chatbotId !== "string" || !chatbotId) {
    return NextResponse.json({ error: "chatbotId is required" }, { status: 400, headers: NO_STORE });
  }

  const ip = clientIp(request.headers);
  if (await overSpeechKeyLimit(ip)) {
    console.warn("[voice] speech key: rate limited", JSON.stringify({ ip, chatbotId }));
    return NextResponse.json(
      { error: "too many voice-mode requests from this network, please wait a minute" },
      { status: 429, headers: { ...NO_STORE, "Retry-After": "60" } }
    );
  }

  const db = (await clientPromise!).db();
  const settings = await db
    .collection("chatbot-settings")
    .findOne({ chatbotId }, { projection: { userId: 1, voiceMode: 1 } });
  const bot = settings ? { ownerId: settings.userId, voiceMode: settings.voiceMode } : null;
  // Only look up the session when it matters: voice mode off is the owner-only case.
  const needsOwner = !!bot && !voiceModeSetting(bot.voiceMode).enabled;
  const refusal = speechKeyRefusal({ bot, requesterId: needsOwner ? await currentUserId() : null });
  if (refusal) {
    return NextResponse.json({ error: refusal.error }, { status: refusal.status, headers: NO_STORE });
  }

  const accountKey = process.env.DEEPGRAM_API_KEY ?? "";
  if (!accountKey) {
    return NextResponse.json({ error: "Voice mode isn't set up" }, { status: 503, headers: NO_STORE });
  }

  // Local development only: skip minting a key per session. Never in a
  // production build, where this public route would hand out the account key.
  if (process.env.DEEPGRAM_ENV === "development" && process.env.NODE_ENV !== "production") {
    return NextResponse.json({ key: accountKey }, { headers: NO_STORE });
  }

  const deepgram = createClient(accountKey);
  const { result: projects, error: projectsError } = await deepgram.manage.getProjects();
  const projectId = projects?.projects?.[0]?.project_id;
  if (projectsError || !projectId) {
    console.error("[voice] speech key: no Deepgram project", projectsError?.message ?? "");
    return NextResponse.json({ error: "Voice mode is unavailable right now" }, { status: 502, headers: NO_STORE });
  }

  const { result, error } = await deepgram.manage.createProjectKey(projectId, {
    comment: `voice mode ${chatbotId}`,
    scopes: ["usage:write"],
    tags: ["voice-mode"],
    time_to_live_in_seconds: 60,
  });
  if (error || !result?.key) {
    console.error("[voice] speech key: create failed", error?.message ?? "");
    return NextResponse.json({ error: "Voice mode is unavailable right now" }, { status: 502, headers: NO_STORE });
  }

  return NextResponse.json({ key: result.key }, { headers: NO_STORE });
}
