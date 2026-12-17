import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/db";
import { cleanProfile, profileInstruction } from "@/agents/voice-onboarding";
import { ownerOf } from "@/app/api/agents/_lib/owner";
import { syncBotOnEngine } from "@/agents/engine-link";

export const runtime = "nodejs";

const MARK = "About this business (from the owner's setup):";
const MAX_TURNS = 200;
const MAX_TURN_CHARS = 2000;

/** The call as said (owner-only record; never shown to customers or sent to the engine). */
function cleanCall(raw: any): { language: string; seconds: number; turns: { role: string; text: string }[] } | null {
  if (!raw || !Array.isArray(raw.turns)) return null;
  const turns = raw.turns
    .filter((t: any) => t && (t.role === "assistant" || t.role === "user") && typeof t.text === "string" && t.text.trim())
    .slice(-MAX_TURNS)
    .map((t: any) => ({ role: t.role, text: t.text.trim().slice(0, MAX_TURN_CHARS) }));
  if (!turns.length) return null;
  return {
    language: raw.language === "hi" ? "hi" : "en",
    seconds: Number.isFinite(raw.seconds) ? Math.max(0, Math.min(Math.round(raw.seconds), 24 * 3600)) : 0,
    turns,
  };
}

/**
 * POST { chatbotId, profile, call? }
 * Saves what the owner said in the voice setup onto their new assistant: the
 * business details are added to its instructions (replacing an earlier voice
 * setup, keeping the rest), and the booking rule becomes its approval setting.
 * `call` (language, length, transcript) is kept with it so the setup can be
 * looked at or extracted again later without a new call.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const chatbotId = typeof body?.chatbotId === "string" ? body.chatbotId : null;
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const profile = cleanProfile(body?.profile);
  const db = (await clientPromise).db();
  const settings = await db.collection("chatbot-settings").findOne({ chatbotId }, { projection: { instruction: 1 } });
  const base = typeof settings?.instruction === "string" ? settings.instruction.split(MARK)[0].trimEnd() : "";
  const about = profileInstruction(profile);
  const instruction = [base, about].filter(Boolean).join("\n\n");
  await db.collection("chatbot-settings").updateOne(
    { chatbotId },
    {
      $set: {
        instruction,
        ...(profile.bookingNeedsApproval !== null && { bookingApprovalRequired: profile.bookingNeedsApproval }),
        voiceOnboarding: { profile, call: cleanCall(body?.call), at: new Date() },
      },
    }
  );
  await syncBotOnEngine(chatbotId);
  return NextResponse.json({ ok: true });
}
