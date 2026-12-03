import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/db";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  try {
    const chatbotId = req.nextUrl.searchParams.get("chatbotId");
    const userId = req.nextUrl.searchParams.get("userId");
    const status = req.nextUrl.searchParams.get("status") ?? "pending";
    const threadId = req.nextUrl.searchParams.get("threadId");

    if (!chatbotId || !userId) {
      return NextResponse.json({ error: "chatbotId and userId are required" }, { status: 400 });
    }

    const db = (await clientPromise).db();
    const filter: Record<string, string> = { chatbotId, userId, status };
    if (threadId) filter.threadId = threadId;
    const items = await db
      .collection("agent_pending_approvals")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();

    return NextResponse.json({ items });
  } catch (err: any) {
    console.error("[api/agents/pending] failed:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
