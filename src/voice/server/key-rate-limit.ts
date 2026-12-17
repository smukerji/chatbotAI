import clientPromise from "@/db";
import { KEY_LIMIT_WINDOW_MS, overKeyLimit } from "../speech-key-policy";

/**
 * Per-IP limit on voice-mode speech keys (spec #104, #110), kept in MongoDB so
 * every serverless instance sees the same count. The in-memory limiter in
 * _helpers/middleware is per instance, so it can't be used here.
 *
 * Each request adds one record and then counts the IP's records from the last
 * 60 s, its own included. Insert-then-count can't undercount when requests
 * from one IP land on different instances at once. Refused requests count
 * too, so a script that keeps calling stays locked out until it pauses for
 * a minute. A TTL index deletes the records afterwards.
 */
const COLLECTION = "voice_key_requests";
let indexesReady: Promise<unknown> | null = null;

/** Records this request and says whether the IP is now over the limit. */
export async function overSpeechKeyLimit(ip: string): Promise<boolean> {
  const col = (await clientPromise!).db().collection(COLLECTION);
  indexesReady ??= Promise.all([
    col.createIndex({ createdAt: 1 }, { expireAfterSeconds: Math.ceil(KEY_LIMIT_WINDOW_MS / 1000) }),
    col.createIndex({ ip: 1, createdAt: 1 }),
  ]).catch((err) => {
    indexesReady = null; // try again on the next request
    console.error("[voice] speech key limit: index setup failed", err?.message ?? "");
  });
  await indexesReady;

  const now = new Date();
  await col.insertOne({ ip, createdAt: now });
  // TTL deletion runs about once a minute, so the window is enforced by the query, not by TTL.
  const inWindow = await col.countDocuments({ ip, createdAt: { $gt: new Date(now.getTime() - KEY_LIMIT_WINDOW_MS) } });
  return overKeyLimit(inWindow);
}
