import clientPromise from "../db";

/**
 * Plan message usage for web chat, counted on the server.
 *
 * The widget used to count in the browser: the dashboard checked the limit
 * client-side and bumped the count by calling /api/chathistory after a reply.
 * The embed never checked the limit at all, failed replies still counted, and
 * anyone could inflate an owner's count by calling chathistory directly.
 */
export async function overMessageLimit(userId: string): Promise<boolean> {
  const db = (await clientPromise).db();
  const d = await db
    .collection("user-details")
    .findOne({ userId }, { projection: { totalMessageCount: 1, messageLimit: 1 } });
  const limit = Number(d?.messageLimit);
  const used = Number(d?.totalMessageCount ?? 0);
  return Number.isFinite(limit) && limit > 0 && used >= limit;
}

/** One answered customer message: the owner's plan count and the bot's own count. */
export async function countMessage(userId: string, chatbotId: string): Promise<void> {
  const db = (await clientPromise).db();
  await Promise.all([
    db.collection("user-details").updateOne({ userId }, { $inc: { totalMessageCount: 1 } }),
    db
      .collection("user-chatbots")
      .updateOne({ userId, chatbotId }, { $set: { lastUsed: Date.now() }, $inc: { noOfMessagesSent: 1 } }),
  ]);
}
