import { createHash, createHmac, randomInt } from "crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import { MongoClient } from "mongodb";

export const APP = "https://chatbot-ai-silk.vercel.app";
export const ENGINE = "https://torri-engine-dev-108437277455.asia-southeast1.run.app/api/v1";
export const BOT = "503116dd-6d3e-45a1-afa7-e14ae78b12e8"; // Customer Support (linked to the engine)
export const OTHER_BOT = "c57a7678-b082-4232-9c66-ebf4ce3270f9"; // Demo chatbot (also linked)
export const INBOX = "yatish@sapahk.ai";
export const RUN = Date.now().toString(36);

export const KEY = process.env.ENG_KEY || "";
const MURI = process.env.MURI || "";
if (!KEY) throw new Error("ENG_KEY env is required");

export const engineHeaders = { "X-Engine-Key": KEY };
export const uid = (p: string) => `qa-pw-${RUN}-${p}`;
export const randomPhone = () => `91900${String(randomInt(0, 1e7)).padStart(7, "0")}`;

/** Same as the engine's app_session_id: uuid5(NAMESPACE_URL, "torri-app:{bot}:{thread}"). */
export function sessionIdFor(bot: string, thread: string): string {
  const ns = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const h = createHash("sha1").update(Buffer.concat([ns, Buffer.from(`torri-app:${bot}:${thread}`)])).digest();
  const b = h.subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const plain = (html: string) => (html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

export async function chat(
  request: APIRequestContext,
  o: { thread: string; message: string; channel?: string; visitor?: string; phone?: string; bot?: string },
) {
  const res = await request.post(`${ENGINE}/engine/bots/${o.bot ?? BOT}/chat`, {
    headers: engineHeaders,
    data: {
      thread_id: o.thread,
      message: o.message,
      channel: o.channel ?? "web",
      ...(o.visitor ? { visitor_id: o.visitor } : {}),
      ...(o.phone ? { verified_phone: o.phone } : {}),
    },
    timeout: 170_000,
  });
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  return { ...body, text: plain(body.reply) } as { reply: string; text: string; [k: string]: any };
}

export async function sweep(request: APIRequestContext) {
  const res = await request.post(`${ENGINE}/engine/maintenance/summaries?idle_minutes=0&limit=20`, {
    headers: engineHeaders,
    timeout: 170_000,
  });
  expect(res.status()).toBe(200);
  return (await res.json()).summarized as number;
}

/**
 * Sweep until this conversation has a summary. The engine runs one sweep at a time
 * (a call made while another runs returns 0 straight away), so retry.
 */
export async function summarise(request: APIRequestContext, search: string, thread: string, bot = BOT) {
  const sid = sessionIdFor(bot, thread);
  const done = await waitFor(
    async () => {
      await sweep(request);
      const c = (await customers(request, search, bot))[0];
      if (!c) return null;
      const d = await detail(request, c.id, bot);
      const conv = d.conversations.find((x: any) => x.session_id === sid);
      return conv?.summary_at ? d : null;
    },
    180_000,
    5_000,
  );
  expect(done, `conversation ${thread} should get a summary`).toBeTruthy();
  return done;
}

export async function customers(request: APIRequestContext, q: string, bot = BOT) {
  const res = await request.get(`${ENGINE}/engine/bots/${bot}/customers?q=${encodeURIComponent(q)}`, {
    headers: engineHeaders,
  });
  expect(res.status()).toBe(200);
  return (await res.json()).items as any[];
}

export async function detail(request: APIRequestContext, id: string, bot = BOT) {
  const res = await request.get(`${ENGINE}/engine/bots/${bot}/customers/${id}`, { headers: engineHeaders });
  expect(res.status()).toBe(200);
  return res.json();
}

/** Poll until fn returns a truthy value (background work on the engine). */
export async function waitFor<T>(fn: () => Promise<T>, ms = 60_000, every = 3_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T;
  do {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, every));
  } while (Date.now() < end);
  return last!;
}

/** Call an app tool the way the engine does. Returns the tool's parsed JSON result. */
export async function appTool(
  request: APIRequestContext,
  tool: string,
  o: { thread: string; channel?: string; args: Record<string, unknown>; bot?: string },
) {
  const res = await request.post(`${APP}/api/engine/tools/${tool}`, {
    headers: { Authorization: `Bearer ${KEY}` },
    data: { chatbotId: o.bot ?? BOT, threadId: o.thread, channel: o.channel ?? "web", args: o.args },
    timeout: 60_000,
  });
  expect(res.status(), await res.text()).toBe(200);
  return JSON.parse((await res.json()).result) as { success: boolean; message: string; email?: string };
}

// ---- email-code records (dev app DB); test rows carry qaNote so they can be cleaned up ----

let mongo: MongoClient | null = null;
async function codesCollection() {
  if (!MURI) throw new Error("MURI env is required for email-code tests");
  mongo ??= await MongoClient.connect(MURI);
  return mongo.db().collection("email-verification-codes");
}

export async function closeMongo() {
  await mongo?.close();
  mongo = null;
}

export function newCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Insert a code exactly like send_email_code stores it (HMAC of bot:thread:email:code). */
export async function plantCode(o: {
  thread: string;
  code: string;
  email?: string;
  bot?: string;
  tries?: number;
  createdAt?: Date;
  expiresAt?: Date;
}) {
  const bot = o.bot ?? BOT;
  const email = (o.email ?? INBOX).toLowerCase();
  const now = o.createdAt ?? new Date();
  const codeHash = createHmac("sha256", KEY).update(`${bot}:${o.thread}:${email}:${o.code}`).digest("hex");
  await (await codesCollection()).insertOne({
    chatbotId: bot,
    threadId: o.thread,
    email,
    codeHash,
    tries: o.tries ?? 0,
    createdAt: now,
    expiresAt: o.expiresAt ?? new Date(now.getTime() + 10 * 60 * 1000),
    verifiedAt: null,
    qaNote: `playwright ${RUN}`,
  });
}

export async function codeRows(thread: string) {
  return (await codesCollection()).find({ chatbotId: BOT, threadId: thread }).sort({ createdAt: -1 }).toArray();
}
