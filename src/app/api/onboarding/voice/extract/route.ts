import { NextRequest, NextResponse } from "next/server";
import { cleanTurns, extractProfile } from "@/agents/voice-onboarding";
import { signedInUser } from "../_auth";

export const runtime = "nodejs";

/** POST { name, turns } -> the assistant's setup so far, from the voice call. */
export async function POST(req: NextRequest) {
  if (!(await signedInUser())) return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  try {
    const profile = await extractProfile(String(body?.name || ""), cleanTurns(body?.turns));
    return NextResponse.json({ profile });
  } catch (e: any) {
    console.error("[voice-onboarding] extract failed", e?.message);
    return NextResponse.json({ error: "Couldn't read the call just now" }, { status: 502 });
  }
}
