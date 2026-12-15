import { NextRequest, NextResponse } from "next/server";
import { cleanProfile, tryAnswer } from "@/agents/voice-onboarding";
import { signedInUser } from "../_auth";

export const runtime = "nodejs";

/** POST { name, profile, question } -> how the assistant would answer, before it's created. */
export async function POST(req: NextRequest) {
  if (!(await signedInUser())) return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const question = String(body?.question || "").trim();
  if (!question) return NextResponse.json({ error: "Ask a question" }, { status: 400 });
  try {
    const reply = await tryAnswer(String(body?.name || ""), cleanProfile(body?.profile), question);
    return NextResponse.json({ reply });
  } catch (e: any) {
    console.error("[voice-onboarding] try failed", e?.message);
    return NextResponse.json({ error: "Couldn't answer just now" }, { status: 502 });
  }
}
