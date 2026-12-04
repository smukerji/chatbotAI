import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import clientPromise from "@/db";
import { resumeAgent } from "@/agents";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { approvalId, decision, rejectionMessage } = body;

    if (!approvalId || !decision) {
      return NextResponse.json({ error: "approvalId and decision are required" }, { status: 400 });
    }
    if (decision !== "approve" && decision !== "reject") {
      return NextResponse.json({ error: "decision must be 'approve' or 'reject'" }, { status: 400 });
    }

    const db = (await clientPromise).db();
    const approvals = db.collection("agent_pending_approvals");
    const doc = await approvals.findOne({ _id: new ObjectId(approvalId) });
    if (!doc) {
      return NextResponse.json({ error: "Pending approval not found" }, { status: 404 });
    }
    if (doc.status !== "pending") {
      return NextResponse.json({ error: `Already ${doc.status}` }, { status: 409 });
    }

    const result = await resumeAgent({
      chatbotId: doc.chatbotId,
      userId: doc.userId,
      threadId: doc.threadId,
      decision:
        decision === "approve" ? { type: "approve" } : { type: "reject", message: rejectionMessage },
      model: doc.model ?? undefined,
      baseInstruction: doc.baseInstruction ?? undefined,
      channel: doc.channel ?? undefined,
      verifiedPhone: doc.verifiedPhone ?? undefined,
    });

    await approvals.updateOne(
      { _id: doc._id },
      { $set: { status: decision === "approve" ? "approved" : "rejected", resolvedAt: new Date() } }
    );

    // The agent's real final answer still has to reach the customer. Only
    // WhatsApp has a push-send path right now (/wa-qr/send on the Node
    // server) — other channels answer inline on their next poll/request.
    if (doc.channel === "whatsapp" && !result.pendingApprovalId) {
      try {
        const base = process.env.WHATSAPP_SERVER_URL;
        const secret = process.env.WHATSAPP_SERVER_SECRET;
        if (base && secret) {
          await fetch(`${base}/wa-qr/send/${doc.chatbotId}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-wa-secret": secret },
            body: JSON.stringify({ userId: doc.userId, phoneNumber: doc.threadId, text: result.text }),
          });
        }
      } catch (sendErr: any) {
        console.error("[api/agents/pending/decide] failed to push WhatsApp reply:", sendErr.message);
      }
    }

    return NextResponse.json(result);
  } catch (err: any) {
    console.error("[api/agents/pending/decide] failed:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
