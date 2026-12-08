import clientPromise from "../db";
import { describeApprovalRequest } from "./rules";

/**
 * Per-conversation control the owner has over the agent, checked by code at
 * the start of every turn (never left to the model):
 *
 * 1. Takeover — the owner pauses the bot on one conversation and answers it
 *    themselves; the bot stays silent until they hand it back.
 * 2. Superseded approvals — a new customer message arrives while a booking
 *    change is waiting for approval: that waiting change is cancelled (its
 *    approval card can no longer be approved) and the agent is told, so it
 *    can tell the customer and handle the new message instead.
 * 3. The bot's own approval setting — whether booking changes need approval.
 */

const TAKEOVERS = "agent_takeovers";
const APPROVALS = "agent_pending_approvals";

export type Takeover = {
  chatbotId: string;
  threadId: string;
  active: boolean;
  takenAt?: Date;
  handedBackAt?: Date | null;
  /** Set once the agent has been told about the staff-handled stretch. */
  handBackNoted?: boolean;
};

/** Default ON: an owner who never touched the setting keeps approvals. */
export async function bookingApprovalRequired(chatbotId: string): Promise<boolean> {
  try {
    const db = (await clientPromise).db();
    const s = await db
      .collection("chatbot-settings")
      .findOne({ chatbotId }, { projection: { bookingApprovalRequired: 1 } });
    return s?.bookingApprovalRequired !== false;
  } catch {
    return true; // fail safe: keep the human in the loop
  }
}

export async function getTakeover(chatbotId: string, threadId: string): Promise<Takeover | null> {
  const db = (await clientPromise).db();
  return (await db.collection(TAKEOVERS).findOne({ chatbotId, threadId })) as any;
}

export async function setTakeover(chatbotId: string, threadId: string, active: boolean, byUserId: string) {
  const db = (await clientPromise).db();
  const now = new Date();
  await db.collection(TAKEOVERS).updateOne(
    { chatbotId, threadId },
    active
      ? { $set: { active: true, takenAt: now, takenBy: byUserId, handedBackAt: null, handBackNoted: false } }
      : { $set: { active: false, handedBackAt: now, handedBackBy: byUserId, handBackNoted: false } },
    { upsert: true }
  );
}

/** Note for the agent on its first turn after the owner hands a chat back. */
export async function consumeHandBackNote(chatbotId: string, threadId: string): Promise<string> {
  const db = (await clientPromise).db();
  const t = await db.collection(TAKEOVERS).findOneAndUpdate(
    { chatbotId, threadId, active: false, handedBackAt: { $ne: null }, handBackNoted: false },
    { $set: { handBackNoted: true } }
  );
  const doc: any = (t as any)?.value ?? t;
  if (!doc?.handedBackAt) return "";
  const from = doc.takenAt ? new Date(doc.takenAt).toISOString() : "earlier";
  const to = new Date(doc.handedBackAt).toISOString();
  return [
    "<staff_handled>",
    `A member of the business's staff answered this customer directly between ${from} and ${to}.`,
    "Messages from that stretch may be missing from your history. Do not contradict anything staff",
    "may have agreed; if the customer refers to it and you can't see it, say you'll check rather than guess.",
    "</staff_handled>",
  ].join("\n");
}

/**
 * A new customer message arrived on a thread that has a booking change
 * waiting for approval. Cancel the waiting change and return a note for the
 * agent; returns "" when nothing was waiting.
 */
export async function supersedePendingApprovals(chatbotId: string, threadId: string): Promise<string> {
  const db = (await clientPromise).db();
  const pending = await db
    .collection(APPROVALS)
    .find({ chatbotId, threadId, status: "pending" })
    .toArray();
  if (pending.length === 0) return "";
  await db
    .collection(APPROVALS)
    .updateMany(
      { _id: { $in: pending.map((p) => p._id) }, status: "pending" },
      { $set: { status: "superseded", resolvedAt: new Date() } }
    );
  const what = pending.flatMap((p) => describeApprovalRequest(p.request));
  return [
    "<cancelled_while_waiting>",
    "The customer sent a new message while this change was still waiting for staff approval, so it was",
    "cancelled and has NOT happened:",
    ...what.map((w) => `- ${w}`),
    "In your reply, tell the customer briefly that this earlier request was not completed, then deal with",
    "their new message. If they still want it, it must be requested again.",
    "</cancelled_while_waiting>",
  ].join("\n");
}
