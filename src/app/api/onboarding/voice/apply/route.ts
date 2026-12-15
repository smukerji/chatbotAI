import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/db";
import { cleanProfile, profileInstruction } from "@/agents/voice-onboarding";
import { ownerOf } from "@/app/api/agents/_lib/owner";
import { syncBotOnEngine } from "@/agents/engine-link";

export const runtime = "nodejs";

const MARK = "About this business (from the owner's setup):";

/**
 * POST { chatbotId, profile }
 * Saves what the owner said in the voice setup onto their new assistant: the
 * business details are added to its instructions (replacing an earlier voice
 * setup, keeping the rest), and the booking rule becomes its approval setting.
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
        voiceOnboarding: { profile, at: new Date() },
      },
    }
  );
  await syncBotOnEngine(chatbotId);
  return NextResponse.json({ ok: true });
}
