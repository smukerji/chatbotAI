import { NextRequest, NextResponse } from "next/server";
import { recentTurns } from "@/agents/activity-log";
import { engineActivity } from "@/agents/engine-client";
import { ownerOf } from "../_lib/owner";

export const runtime = "nodejs";

const LIMIT = 30;

/**
 * GET /api/agents/activity?chatbotId=&since=<ISO>
 * The bot owner's live feed of agent turns across every channel (newest
 * first): turns run in this app plus turns run by the agent engine, in one
 * list and one shape. `since` returns only turns after that time, for cheap
 * polling.
 */
export async function GET(req: NextRequest) {
  const chatbotId = req.nextUrl.searchParams.get("chatbotId");
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const sinceRaw = req.nextUrl.searchParams.get("since");
  const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw) : undefined;
  const [rows, engineTurns] = await Promise.all([
    recentTurns(chatbotId!, since, LIMIT),
    engineActivity(chatbotId!, since, LIMIT),
  ]);
  const appTurns = rows.map((r: any) => ({
    id: String(r._id),
    threadId: r.threadId,
    channel: r.channel,
    kind: r.kind,
    customerMessage: r.customerMessage,
    reply: r.reply,
    trace: r.trace ?? [],
    steps: r.steps ?? [],
    ms: r.ms,
    pendingApproval: !!r.pendingApproval,
    takenOver: !!r.takenOver,
    createdAt: new Date(r.createdAt).toISOString(),
  }));
  const turns = [...appTurns, ...engineTurns]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, LIMIT);
  return NextResponse.json({ turns });
}
