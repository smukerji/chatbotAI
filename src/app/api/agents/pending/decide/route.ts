import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import clientPromise from "@/db";
import { resumeAgent } from "@/agents";
import { ownerOf } from "../../_lib/owner";

export const runtime = "nodejs";

/**
 * Owner approves or rejects one held action. Only the logged-in owner of the
 * bot the approval belongs to may decide, and each approval is decided once:
 * it is claimed atomically (pending -> deciding) before the agent resumes, so
 * a double click or two tabs can never run the same booking twice.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { approvalId, decision, rejectionMessage } = body;

    if (!approvalId || !decision) {
      return NextResponse.json({ error: "approvalId and decision are required" }, { status: 400 });
    }
    if (decision !== "approve" && decision !== "reject") {
      return NextResponse.json({ error: "decision must be 'approve' or 'reject'" }, { status: 400 });
    }
    if (!ObjectId.isValid(approvalId)) {
      return NextResponse.json({ error: "Pending approval not found" }, { status: 404 });
    }

    const db = (await clientPromise).db();
    const approvals = db.collection("agent_pending_approvals");
    const found = await approvals.findOne({ _id: new ObjectId(approvalId) }, { projection: { chatbotId: 1 } });
    // Same answer for "missing" and "not yours", so ids can't be probed.
    const uid = found ? await ownerOf(found.chatbotId) : null;
    if (!found || !uid) {
      return NextResponse.json({ error: "Pending approval not found" }, { status: 404 });
    }

    const doc = await approvals.findOneAndUpdate(
      { _id: found._id, status: "pending" },
      { $set: { status: "deciding", decidedBy: uid, decidingAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!doc) {
      const current = await approvals.findOne({ _id: found._id }, { projection: { status: 1 } });
      return NextResponse.json({ error: `Already ${current?.status ?? "decided"}` }, { status: 409 });
    }

    let result;
    try {
      result = await resumeAgent({
        chatbotId: doc.chatbotId,
        userId: doc.userId,
        threadId: doc.threadId,
        decision:
          decision === "approve" ? { type: "approve" } : { type: "reject", message: rejectionMessage },
        model: doc.model ?? undefined,
        temperature: doc.temperature ?? undefined,
        baseInstruction: doc.baseInstruction ?? undefined,
        channel: doc.channel ?? undefined,
        verifiedPhone: doc.verifiedPhone ?? undefined,
      });
    } catch (resumeErr) {
      // Release the claim so the owner can try again.
      await approvals.updateOne(
        { _id: doc._id, status: "deciding" },
        { $set: { status: "pending" }, $unset: { decidedBy: "", decidingAt: "" } }
      );
      throw resumeErr;
    }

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
    return NextResponse.json({ error: "Could not apply the decision" }, { status: 500 });
  }
}
