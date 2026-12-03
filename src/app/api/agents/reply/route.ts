import { NextRequest, NextResponse } from "next/server";
import { callAgent } from "@/agents";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { chatbotId, userId, threadId, userQuery, model, channel, baseInstruction } = body;

    if (!chatbotId || !userId || !threadId || !userQuery) {
      return NextResponse.json(
        { error: "chatbotId, userId, threadId and userQuery are required" },
        { status: 400 }
      );
    }

    const result = await callAgent({ chatbotId, userId, threadId, userQuery, model, channel, baseInstruction });
    return NextResponse.json(result);
  } catch (err: any) {
    console.error("[api/agents/reply] failed:", err);
    return NextResponse.json({ error: err.message || "agent call failed" }, { status: 500 });
  }
}
