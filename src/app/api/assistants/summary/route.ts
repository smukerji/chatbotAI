import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { ObjectId } from "mongodb";
import clientPromise from "@/db";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DAY_MS = 24 * 60 * 60 * 1000;
/// agent_turns keeps 7 days (see src/agents/activity-log.ts), so the chart does too
const CHART_DAYS = 7;

type BotStats = {
  conversations: number;
  leads: number;
  approvals: number;
  upcomingBookings: number;
  lastActive: string | null;
};

/**
 * GET /api/assistants/summary
 * One call for the My Assistants page: per-assistant counts plus totals and a
 * conversations-per-day series for the signed-in owner. The user comes from
 * the session, never from the query string.
 */
export async function GET() {
  try {
    const session: any = await getServerSession(authOptions);
    const uid = session?.user?.id ? String(session.user.id) : null;
    if (!uid) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

    const db = (await clientPromise).db();
    const owners: any[] = [uid];
    if (ObjectId.isValid(uid)) owners.push(new ObjectId(uid));
    const bots = await db
      .collection("chatbot-settings")
      .find({ userId: { $in: owners } }, { projection: { chatbotId: 1 } })
      .toArray();
    const ids = bots.map((b: any) => String(b.chatbotId)).filter(Boolean);

    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
    const chartStart = new Date(now.getTime() - (CHART_DAYS - 1) * DAY_MS);
    chartStart.setHours(0, 0, 0, 0);

    const empty = (): BotStats => ({ conversations: 0, leads: 0, approvals: 0, upcomingBookings: 0, lastActive: null });
    const perBot: Record<string, BotStats> = Object.fromEntries(ids.map((id) => [id, empty()]));

    if (!ids.length) {
      return NextResponse.json({ perBot, totals: { conversations: 0, leads: 0, leadsThisWeek: 0, approvals: 0, upcomingBookings: 0, nextBooking: null }, series: [] });
    }

    const match = { chatbotId: { $in: ids } };
    const [leadRows, leadsThisWeek, approvalRows, bookingRows, nextBooking, threadRows] = await Promise.all([
      db.collection("leads").aggregate([{ $match: match }, { $group: { _id: "$chatbotId", n: { $sum: 1 } } }]).toArray(),
      db.collection("leads").countDocuments({ ...match, timestamp: { $gte: weekAgo } }),
      db
        .collection("agent_pending_approvals")
        .aggregate([{ $match: { ...match, status: "pending" } }, { $group: { _id: "$chatbotId", n: { $sum: 1 } } }])
        .toArray(),
      db
        .collection("bookings")
        .aggregate([
          { $match: { ...match, status: { $ne: "cancelled" }, dateTime: { $gte: now.toISOString().slice(0, 16) } } },
          { $group: { _id: "$chatbotId", n: { $sum: 1 } } },
        ])
        .toArray(),
      db
        .collection("bookings")
        .find({ ...match, status: { $ne: "cancelled" }, dateTime: { $gte: now.toISOString().slice(0, 16) } })
        .sort({ dateTime: 1 })
        .limit(1)
        .project({ dateTime: 1, serviceType: 1 })
        .toArray(),
      /// one row per (bot, day, conversation): a conversation is a thread
      db
        .collection("agent_turns")
        .aggregate([
          { $match: { ...match, createdAt: { $gte: chartStart } } },
          {
            $group: {
              _id: {
                bot: "$chatbotId",
                day: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
                thread: "$threadId",
              },
              last: { $max: "$createdAt" },
            },
          },
        ])
        .toArray(),
    ]);

    for (const r of leadRows) if (perBot[r._id]) perBot[r._id].leads = r.n;
    for (const r of approvalRows) if (perBot[r._id]) perBot[r._id].approvals = r.n;
    for (const r of bookingRows) if (perBot[r._id]) perBot[r._id].upcomingBookings = r.n;

    const byDay: Record<string, number> = {};
    const seenThreads: Record<string, Set<string>> = {};
    for (const r of threadRows) {
      const { bot, day, thread } = r._id;
      byDay[day] = (byDay[day] || 0) + 1;
      if (!perBot[bot]) continue;
      (seenThreads[bot] ||= new Set()).add(String(thread));
      const last = new Date(r.last).toISOString();
      if (!perBot[bot].lastActive || last > perBot[bot].lastActive!) perBot[bot].lastActive = last;
    }
    for (const [bot, set] of Object.entries(seenThreads)) perBot[bot].conversations = set.size;

    const series = Array.from({ length: CHART_DAYS }, (_, i) => {
      const d = new Date(chartStart.getTime() + i * DAY_MS);
      const key = d.toISOString().slice(0, 10);
      return { day: key, conversations: byDay[key] || 0 };
    });

    const sum = (k: keyof BotStats) => Object.values(perBot).reduce((a, b) => a + (Number(b[k]) || 0), 0);
    return NextResponse.json({
      perBot,
      totals: {
        conversations: sum("conversations"),
        leads: sum("leads"),
        leadsThisWeek,
        approvals: sum("approvals"),
        upcomingBookings: sum("upcomingBookings"),
        nextBooking: nextBooking[0] ? { dateTime: nextBooking[0].dateTime, serviceType: nextBooking[0].serviceType } : null,
      },
      series,
    });
  } catch (e) {
    console.error("[assistants/summary]", e);
    return NextResponse.json({ error: "Could not load the summary" }, { status: 500 });
  }
}
