import { NextResponse } from "next/server";
import { createClient } from "@deepgram/sdk";
import { ownsChatbot } from "@/app/_helpers/server/currentUser";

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
 * For now only the bot's signed-in owner gets one (dashboard preview). The
 * embedded widget's rules (voice mode on for the bot, per-IP limit) come with
 * #110. Dictation keeps using /chatbot/deepgram-authenticate/api.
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
  if (!(await ownsChatbot(chatbotId))) {
    return NextResponse.json({ error: "Voice mode isn't available for this assistant" }, { status: 403, headers: NO_STORE });
  }

  const accountKey = process.env.DEEPGRAM_API_KEY ?? "";
  if (!accountKey) {
    return NextResponse.json({ error: "Voice mode isn't set up" }, { status: 503, headers: NO_STORE });
  }

  // Local development only: skip minting a key per session.
  if (process.env.DEEPGRAM_ENV === "development") {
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
