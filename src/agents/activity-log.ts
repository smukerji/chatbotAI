import clientPromise from "../db";

/**
 * One record per agent turn, on every channel — what the owner's "Live agent
 * activity" panel reads. Kept 7 days (TTL index), then MongoDB deletes it.
 * Writing it must never break or slow a customer reply, so failures are
 * swallowed (callers await it: serverless freezes un-awaited work).
 */
const COLLECTION = "agent_turns";
const TTL_SECONDS = 7 * 24 * 60 * 60;
let indexesReady: Promise<unknown> | null = null;

export type TurnRecord = {
  chatbotId: string;
  threadId: string;
  channel: string;
  kind: string; // "message" | "approval approve" | "approval reject"
  customerMessage: string | null;
  reply: string;
  trace: { subagent: string; task: string }[];
  steps: { tool: string; ok: boolean; ms: number; note?: string; rows?: string[]; parallel?: boolean }[];
  ms: number | null;
  pendingApproval: boolean;
  takenOver: boolean;
  /** Set when the turn failed: what went wrong (kind is "message failed"). */
  error?: string;
  createdAt: Date;
};

export async function recordTurn(rec: Omit<TurnRecord, "createdAt">): Promise<void> {
  try {
    const db = (await clientPromise).db();
    const col = db.collection(COLLECTION);
    indexesReady ??= Promise.all([
      col.createIndex({ createdAt: 1 }, { expireAfterSeconds: TTL_SECONDS }),
      col.createIndex({ chatbotId: 1, createdAt: -1 }),
    ]).catch(() => null);
    await indexesReady;
    await col.insertOne({
      ...rec,
      customerMessage: rec.customerMessage?.slice(0, 2000) ?? null,
      reply: rec.reply.slice(0, 4000),
      createdAt: new Date(),
    });
  } catch (err) {
    console.error("[agents] activity log write failed:", (err as any)?.message);
  }
}

export async function recentTurns(chatbotId: string, since?: Date, limit = 30) {
  const db = (await clientPromise).db();
  const q: Record<string, any> = { chatbotId };
  if (since) q.createdAt = { $gt: since };
  return db.collection(COLLECTION).find(q).sort({ createdAt: -1 }).limit(Math.min(limit, 100)).toArray();
}
