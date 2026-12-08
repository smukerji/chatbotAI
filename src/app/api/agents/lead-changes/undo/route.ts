import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getServerSession } from "next-auth";
import clientPromise from "@/db";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { planLeadUndo } from "@/agents/rules";

export const runtime = "nodejs";

/**
 * Undo one lead save made by the agent (logged by save_lead in
 * src/agents/tools/lead-tools.ts as an agent_lead_changes document).
 *
 * - Only the bot's owner (logged-in session user === change.userId) can undo.
 * - Refuses if any field this change wrote has been changed again since —
 *   restoring old values then would silently throw away the newer data.
 * - "created" → removes the lead; "updated" → restores the prior values
 *   (fields that didn't exist before are removed again).
 */
export async function POST(req: NextRequest) {
  try {
    const session: any = await getServerSession(authOptions);
    const sessionUserId = session?.user?.id ? String(session.user.id) : null;
    if (!sessionUserId) {
      return NextResponse.json({ error: "Please log in again." }, { status: 401 });
    }

    const { changeId } = await req.json().catch(() => ({}));
    if (!changeId || !ObjectId.isValid(changeId)) {
      return NextResponse.json({ error: "Missing or invalid change." }, { status: 400 });
    }

    const db = (await clientPromise).db();
    const changes = db.collection("agent_lead_changes");
    const change = await changes.findOne({ _id: new ObjectId(changeId) });
    if (!change || String(change.userId) !== sessionUserId) {
      return NextResponse.json({ error: "Change not found." }, { status: 404 });
    }
    if (change.undoneAt) {
      return NextResponse.json({ error: "This change was already undone." }, { status: 409 });
    }

    const leads = db.collection("leads");
    const lead = await leads.findOne({ _id: change.leadId, chatbotId: change.chatbotId, userId: change.userId });

    if (!lead) {
      // Lead already gone (deleted by the owner) — nothing left to undo.
      await changes.updateOne({ _id: change._id }, { $set: { undoneAt: new Date(), undoneNote: "lead already deleted" } });
      return NextResponse.json({ success: true, alreadyGone: true });
    }

    const plan = planLeadUndo(change as any, lead);
    if (plan.action === "refuse") {
      return NextResponse.json(
        { error: "This contact was updated again after this change, so it can't be undone safely." },
        { status: 409 }
      );
    }
    if (plan.action === "delete") {
      await leads.deleteOne({ _id: lead._id });
    } else {
      const update: Record<string, any> = {};
      if (Object.keys(plan.$set).length) update.$set = plan.$set;
      if (Object.keys(plan.$unset).length) update.$unset = plan.$unset;
      if (Object.keys(update).length) await leads.updateOne({ _id: lead._id }, update);
    }

    await changes.updateOne({ _id: change._id }, { $set: { undoneAt: new Date(), undoneBy: sessionUserId } });
    return NextResponse.json({ success: true, kind: change.kind });
  } catch (err: any) {
    console.error("[api/agents/lead-changes/undo] failed:", err);
    return NextResponse.json({ error: "Couldn't undo this change right now." }, { status: 500 });
  }
}
