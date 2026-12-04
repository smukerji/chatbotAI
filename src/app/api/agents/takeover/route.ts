import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import clientPromise from "@/db";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { setTakeover } from "@/agents/conversation-control";

export const runtime = "nodejs";

/**
 * Owner takeover / hand-back for one conversation.
 *   GET  ?chatbotId=&threadId=   → { active }           (one conversation)
 *   GET  ?chatbotId=             → { threadIds: [...] } (all taken over)
 *   POST { chatbotId, threadId, active }                 take over / hand back
 * While a conversation is taken over, callAgent() returns takenOver and every
 * channel stays silent; the owner answers on the channel itself.
 */
async function ownerOf(chatbotId: string): Promise<string | null> {
  const session: any = await getServerSession(authOptions);
  const uid = session?.user?.id ? String(session.user.id) : null;
  if (!uid || !chatbotId) return null;
  const db = (await clientPromise).db();
  const bot = await db.collection("chatbot-settings").findOne({ chatbotId }, { projection: { userId: 1 } });
  return bot && String(bot.userId) === uid ? uid : null;
}

export async function GET(req: NextRequest) {
  const chatbotId = req.nextUrl.searchParams.get("chatbotId") ?? "";
  const threadId = req.nextUrl.searchParams.get("threadId");
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const db = (await clientPromise).db();
  if (threadId) {
    const t = await db.collection("agent_takeovers").findOne({ chatbotId, threadId });
    return NextResponse.json({ active: !!t?.active, takenAt: t?.takenAt ?? null });
  }
  const rows = await db
    .collection("agent_takeovers")
    .find({ chatbotId, active: true }, { projection: { threadId: 1 } })
    .toArray();
  return NextResponse.json({ threadIds: rows.map((r: any) => r.threadId) });
}

export async function POST(req: NextRequest) {
  const { chatbotId, threadId, active } = await req.json().catch(() => ({}));
  if (!chatbotId || !threadId || typeof active !== "boolean") {
    return NextResponse.json({ error: "chatbotId, threadId and active are required" }, { status: 400 });
  }
  const uid = await ownerOf(chatbotId);
  if (!uid) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  await setTakeover(chatbotId, String(threadId), active, uid);
  return NextResponse.json({ success: true, active });
}
