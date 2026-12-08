import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/db";
import { ownerOf } from "../_lib/owner";

export const runtime = "nodejs";

const STATUSES = new Set(["pending", "approved", "rejected", "superseded"]);

/**
 * Held actions for one bot. Only the logged-in owner of the bot may read them;
 * the user id comes from the session, never from the query string (a `userId`
 * query param is still accepted from older clients but ignored).
 */
export async function GET(req: NextRequest) {
  try {
    const chatbotId = req.nextUrl.searchParams.get("chatbotId");
    const status = req.nextUrl.searchParams.get("status") ?? "pending";
    const threadId = req.nextUrl.searchParams.get("threadId");

    if (!chatbotId) {
      return NextResponse.json({ error: "chatbotId is required" }, { status: 400 });
    }
    if (!STATUSES.has(status)) {
      return NextResponse.json({ error: "invalid status" }, { status: 400 });
    }
    const uid = await ownerOf(chatbotId);
    if (!uid) return NextResponse.json({ error: "Not allowed" }, { status: 403 });

    const db = (await clientPromise).db();
    const filter: Record<string, string> = { chatbotId, status };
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
    return NextResponse.json({ error: "Could not load pending approvals" }, { status: 500 });
  }
}
