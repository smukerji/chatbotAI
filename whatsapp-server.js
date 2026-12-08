/**
 * WhatsApp QR Session Server
 *
 * Standalone Express + Baileys server. Deploy on GCP (Cloud Run, Compute Engine, etc.).
 * Connects to the same MongoDB Atlas instance as the Vercel Next.js app.
 *
 * Environment variables required:
 *   MONGO_URI            - MongoDB connection string
 *   MONGO_DB_NAME        - Database name (optional, defaults to default db in URI)
 *   PORT                 - HTTP port (default 3001)
 *   SERVER_SECRET        - Shared secret; Vercel app sends this in X-WA-Secret header
 *   NEXT_PUBLIC_WEBSITE_URL - Base URL of the Vercel app (used to call AI completion)
 *   NEXT_PUBLIC_OPENAI_KEY  - OpenAI API key for AI replies
 *
 * Run:
 *   node whatsapp-server.js
 */

"use strict";

require("dotenv").config({ path: ".env.local" });

const express = require("express");
const { MongoClient, ObjectId } = require("mongodb");
// @whiskeysockets/baileys 7.x is published as an ESM-only package ("type":
// "module"), so it can't be loaded with require() from this CommonJS file.
// These are populated via dynamic import() in the startup IIFE at the
// bottom of this file, before anything that references them is invoked
// (session creation only ever happens after startup completes).
let makeWASocket,
  DisconnectReason,
  initAuthCreds,
  proto,
  isJidBroadcast,
  isJidGroup,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers;
const pino = require("pino");
const QRCode = require("qrcode");
const { createInboundDedup } = require("./lib/whatsapp-dedup");
const { selectLeadsToNudge } = require("./lib/whatsapp-silence");

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3001;
const MONGO_URI = process.env.MONGO_URI || process.env.NEXT_PUBLIC_MONGO_URI;
const MONGO_DB_NAME = process.env.MONGO_DB_NAME || null; // null = use db from URI
const SERVER_SECRET = process.env.SERVER_SECRET || "";
const OPENAI_KEY = process.env.NEXT_PUBLIC_OPENAI_KEY;
const PINECONE_BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

if (!MONGO_URI) {
  console.error("MONGO_URI is required");
  process.exit(1);
}

// Safety net: a stray async error from a single WhatsApp socket should never
// take down the whole multi-tenant server. Log and keep running.
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err?.stack ?? err?.message ?? err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason?.stack ?? reason?.message ?? reason);
});

// ─── MongoDB ──────────────────────────────────────────────────────────────────

let dbClient = null;
let db = null;

async function connectDb() {
  dbClient = new MongoClient(MONGO_URI);
  await dbClient.connect();
  db = MONGO_DB_NAME ? dbClient.db(MONGO_DB_NAME) : dbClient.db();
  console.log("✅ Connected to MongoDB");

  // Ensure indexes
  await db
    .collection("whatsapp_auth")
    .createIndex({ chatbotId: 1, key: 1 }, { unique: true });
  await db
    .collection("whatsapp_qr_sessions")
    .createIndex({ chatbotId: 1 }, { unique: true });
  await db
    .collection("whatsapp-qr-chat-history")
    .createIndex({ userId: 1, chatbotId: 1, date: 1 }, { unique: true });
}

// ─── MongoDB auth state (per chatbotId) ───────────────────────────────────────

/**
 * MongoDB stores Buffer values as BSON Binary objects. Baileys expects plain
 * Buffer / Uint8Array. This helper recursively converts any Binary instance
 * back to a Buffer so the Baileys handshake/crypto code can consume them.
 */
function fixBuffers(obj) {
  if (obj == null) return obj;

  // BSON Binary (mongodb driver v4+): has a .buffer property that is a Buffer/Uint8Array
  if (obj._bsontype === "Binary" || (obj.buffer && obj.sub_type !== undefined)) {
    return Buffer.from(obj.buffer ?? obj.value());
  }

  // Plain Buffer / Uint8Array already fine
  if (Buffer.isBuffer(obj) || obj instanceof Uint8Array) return obj;

  if (Array.isArray(obj)) return obj.map(fixBuffers);

  if (typeof obj === "object") {
    const out = {};
    for (const k of Object.keys(obj)) out[k] = fixBuffers(obj[k]);
    return out;
  }

  return obj;
}

async function useMongoAuthState(chatbotId) {
  const col = db.collection("whatsapp_auth");

  const readData = async (key) => {
    const doc = await col.findOne({ chatbotId, key });
    // Convert any BSON Binary values back to Buffer before handing to Baileys
    return doc ? fixBuffers(doc.value) : null;
  };

  const writeData = (key, value) =>
    col.replaceOne(
      { chatbotId, key },
      { chatbotId, key, value },
      { upsert: true }
    );

  const removeData = (key) => col.deleteOne({ chatbotId, key });

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const fullKey = `${category}-${id}`;
              tasks.push(
                value ? writeData(fullKey, value) : removeData(fullKey)
              );
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => writeData("creds", creds),
  };
}

// ─── In-memory session registry ───────────────────────────────────────────────

// chatbotId → { sock, chatbotId, userId, status, phoneNumber }
const sessions = new Map();

// ─── Fetch with timeout ───────────────────────────────────────────────────────
// Tool-call fetches hit the Next.js app (pinecone, shopify, etc.). Without a
// timeout, a slow/stalled endpoint blocks the assistant run indefinitely,
// causing the whole run to hit the 120s wall. AbortController bounds each call.
async function fetchWithTimeout(url, options = {}, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ─── Token helpers ────────────────────────────────────────────────────────────
// Simple UTF-8 character-based token estimate (≈ 4 chars per token).
// Avoids pulling in gpt-tokenizer as a native dep on the GCP VM while keeping
// the history-trimming logic functionally equivalent to the Next.js webhook.
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

// ─── Timestamp helpers (mirrors route.ts) ─────────────────────────────────────

function createMessageWithTimestamp(role, content) {
  const now = new Date();
  return {
    role,
    content,
    timestamp: now.toISOString(),
    messageTime: now.toISOString().replace("T", " ").slice(0, 19),
  };
}

/** Extracts the text body from a Baileys message — works for plain messages,
 * quoted replies, and image/video captions. Named distinctly from the
 * extractMessageText() below (which parses OpenAI Assistants API message
 * content, not Baileys messages) — two same-named function declarations in
 * one scope silently collapse to just the later one, which is what broke
 * incoming-message handling here. */
function extractBaileysMessageText(msg) {
  return (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage?.caption ||
    msg.message?.videoMessage?.caption ||
    ""
  );
}

// ─── whatsapp-qr-chat-history helpers ─────────────────────────────────────────
// Shared write path for every message stored against a QR conversation,
// whether it originates from an inbound WhatsApp message, an AI-generated
// reply, or an agent's manual reply sent from the dashboard.

/** Idempotently ensures the {userId,chatbotId,date} doc and chats[phoneKey] entry exist. */
async function ensureChatEntry(userId, chatbotId, phoneKey, dateKey) {
  const historyCol = db.collection("whatsapp-qr-chat-history");
  const existingDoc = await historyCol.findOne({ userId, chatbotId, date: dateKey });

  if (!existingDoc) {
    const newDoc = {
      userId,
      chatbotId,
      chats: {
        [phoneKey]: {
          messages: [],
          usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 },
        },
      },
      date: dateKey,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await historyCol.insertOne(newDoc);
    return newDoc;
  }

  if (!existingDoc.chats?.[phoneKey]) {
    await historyCol.updateOne(
      { userId, chatbotId, date: dateKey },
      {
        $set: {
          [`chats.${phoneKey}.messages`]: [],
          [`chats.${phoneKey}.usage`]: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 },
          updatedAt: new Date(),
        },
      }
    );
    existingDoc.chats = existingDoc.chats || {};
    existingDoc.chats[phoneKey] = { messages: [], usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 } };
  }

  return existingDoc;
}

/** Ensures the chat entry exists, then appends messageDoc to it. Returns the pre-push doc. */
async function persistMessage(userId, chatbotId, phoneKey, dateKey, messageDoc) {
  const existingDoc = await ensureChatEntry(userId, chatbotId, phoneKey, dateKey);
  await db.collection("whatsapp-qr-chat-history").updateOne(
    { userId, chatbotId, date: dateKey },
    {
      $push: { [`chats.${phoneKey}.messages`]: messageDoc },
      $set: { updatedAt: new Date() },
    }
  );
  return existingDoc;
}

/** True if this phone number is currently in manual/human mode (AI auto-reply OFF). */
async function isManualMode(chatbotId, phoneKey) {
  const doc = await db
    .collection("whatsapp_qr_sessions")
    .findOne({ chatbotId }, { projection: { manualNumbers: 1 } });
  return Boolean(doc?.manualNumbers?.includes(phoneKey));
}

// ─── Silence watchdog (follow-up nudge for leads who went quiet) ─────────────
//
// Covers two related gaps: (1) a lead who never replied after our last
// message, and (2) a lead whose message sat unanswered because a staff
// member put the contact in manual mode and then didn't get back to it.
// Runs on an interval inside this process (not the separate Vercel cron.js)
// because only this process holds the live Baileys socket needed to send.
//
// Known limitation: builds the outbound JID as "<phoneKey>@s.whatsapp.net".
// Correct for ordinary phone-number contacts (the normal case); a contact
// addressed only by WhatsApp's privacy LID (no resolved real number — see
// identityJid/phoneKey comments above) would need "<phoneKey>@lid" instead,
// and won't be nudged by this pass. Not expected to affect real 1-1 leads.

const SILENCE_THRESHOLD_MS = 90 * 60 * 1000; // 90 minutes of no reply
const WATCHDOG_INTERVAL_MS = 10 * 60 * 1000; // check every 10 minutes
const SILENCE_NUDGE_TEXT =
  "Hey! Just checking in — still here whenever you're ready, happy to help with any questions 😊";

/** Scans one chatbot's recent conversations and nudges leads who've gone silent. */
async function checkChatbotForSilentLeads(chatbotId, session) {
  const chatbotDoc = await db.collection("user-chatbots").findOne({ chatbotId });
  if (!chatbotDoc) return;
  const userId = chatbotDoc.userId;

  // A 90-minute threshold can span midnight, so look at today's and
  // yesterday's date-bucketed history docs (see persistMessage/ensureChatEntry).
  const now = new Date();
  const todayKey = now.toISOString().slice(0, 10);
  const yesterdayKey = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);

  const docs = await db
    .collection("whatsapp-qr-chat-history")
    .find({ userId, chatbotId, date: { $in: [todayKey, yesterdayKey] } })
    .toArray();

  const sessionDoc = await db
    .collection("whatsapp_qr_sessions")
    .findOne({ chatbotId }, { projection: { remindersSent: 1 } });
  const remindersSent = sessionDoc?.remindersSent || {};

  // Decision logic lives in lib/whatsapp-silence.js (pure — unit tested);
  // everything below this point is I/O (send + persist).
  const toNudge = selectLeadsToNudge({ docs, remindersSent, now, thresholdMs: SILENCE_THRESHOLD_MS });

  for (const { phoneKey, lastMsg } of toNudge) {
    try {
      const jid = phoneKey.includes("@") ? phoneKey : `${phoneKey}@s.whatsapp.net`;
      const sent = await session.sock.sendMessage(jid, { text: SILENCE_NUDGE_TEXT });
      if (sent?.key?.id && session.markOwnSent) session.markOwnSent(sent.key.id);

      const dateKey = now.toISOString().slice(0, 10);
      const reminderMsg = {
        ...createMessageWithTimestamp("assistant", SILENCE_NUDGE_TEXT),
        sentBy: "watchdog",
      };
      await persistMessage(userId, chatbotId, phoneKey, dateKey, reminderMsg);

      await db
        .collection("whatsapp_qr_sessions")
        .updateOne({ chatbotId }, { $set: { [`remindersSent.${phoneKey}`]: now.toISOString() } });

      console.log(`[WATCHDOG][${chatbotId}] Sent silence nudge to ${phoneKey}`);
    } catch (err) {
      console.error(`[WATCHDOG][${chatbotId}] Failed to nudge ${phoneKey}:`, err.message);
    }
  }
}

/** One watchdog pass across every currently-connected session. */
async function runSilenceWatchdog() {
  for (const [chatbotId, session] of sessions.entries()) {
    if (!session?.sock || session.status !== "connected") continue;
    try {
      await checkChatbotForSilentLeads(chatbotId, session);
    } catch (err) {
      console.error(`[WATCHDOG][${chatbotId}] Scan failed:`, err.stack || err.message);
    }
  }
}

// ─── Format helper (mirrors formatMessageForWhatsApp in route.ts) ─────────────

// Deterministic fallback: strips any HTML tags so raw markup never reaches
// WhatsApp, even if the LLM conversion below fails or is incomplete.
function stripHtmlTags(html) {
  return html
    .replace(/<\/(p|div|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function formatMessageForWhatsApp(text) {
  if (!text || !text.trim()) return text;
  // Only bother calling the formatter when the response looks like HTML
  if (!/<[a-z][\s\S]*>/i.test(text)) return text;

  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_KEY}`,
      },
      body: JSON.stringify({
        model: "gpt-3.5-turbo",
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content:
              "Format provided content as pre whatsapp messaging style. Output ONLY the converted text without any extra notes.",
          },
          {
            role: "user",
            content: `Convert the following content for WhatsApp delivery. Output ONLY the converted text without any extra notes:\n\n${text}`,
          },
        ],
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.warn(`[FORMAT] OpenAI returned ${res.status}, stripping tags instead:`, errBody.slice(0, 300));
      return stripHtmlTags(text);
    }

    const body = await res.json();
    const formatted = body?.choices?.[0]?.message?.content?.trim();
    if (!formatted) {
      console.warn("[FORMAT] Empty response from OpenAI, stripping tags instead");
      return stripHtmlTags(text);
    }

    // Safety net: the LLM conversion is non-deterministic and can leave stray
    // tags behind (e.g. <li> in list-heavy replies). Strip anything left over
    // rather than let raw markup reach WhatsApp.
    if (/<[a-z][\s\S]*>/i.test(formatted)) {
      console.warn("[FORMAT] LLM left HTML tags in output, stripping remainder");
      return stripHtmlTags(formatted);
    }

    return formatted;
  } catch (err) {
    console.warn("[FORMAT] Could not format for WhatsApp, stripping tags instead:", err.message);
    return stripHtmlTags(text);
  }
}

// ─── Assistants-API helpers (used only by legacy bot paths) ──────────────────

// ─── Responses-API helper for bot-v2 (mirrors messages/route.ts) ─────────────

/**
 * Calls the deepagents-based orchestrator (src/agents, Node-runtime route at
 * /api/agents/reply) instead of this file's own inline Responses API loop.
 * Same {text, responseId} shape as getResponsesAPIReply so call sites don't
 * need to branch on which path ran; responseId is always null here because
 * state lives in the LangGraph checkpointer, not a previous_response_id chain.
 */
async function getDeepAgentReply(userMessage, chatbotDoc, chatbotSettings, phoneKey) {
  const headers = { "Content-Type": "application/json" };
  // Lets /api/agents/reply trust the sender number below (see that route).
  if (process.env.AGENTS_INTERNAL_SECRET) headers["x-torri-internal"] = process.env.AGENTS_INTERNAL_SECRET;
  const r = await fetchWithTimeout(`${PINECONE_BASE}api/agents/reply`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      chatbotId: chatbotDoc.chatbotId,
      userId: chatbotDoc.userId,
      threadId: phoneKey,
      userQuery: userMessage,
      model: chatbotSettings?.model,
      baseInstruction: chatbotSettings?.instruction ?? "",
      channel: "whatsapp",
      // The WhatsApp sender's own number, from the incoming message's JID.
      knownContact: { phone: phoneKey },
    }),
  });
  if (!r.ok) {
    const raw = await r.text().catch(() => "");
    throw new Error(`/api/agents/reply failed: HTTP ${r.status} ${raw.slice(0, 300)}`);
  }
  const { text, trace } = await r.json();
  return { text, responseId: null, trace };
}

// ─── Core AI dispatch ─────────────────────────────────────────────────────────

/**
 * Get an AI reply for an incoming WhatsApp QR message.
 *
 * Mirrors the full logic in route.ts:
 *   - bot-v2  → OpenAI Responses API (stateless, no asst_xxx ID needed)
 *   - others  → Chat Completions API with Pinecone context + conversation history
 *
 * Also persists conversation history to the same `whatsapp-qr-chat-history`
 * MongoDB collection so chats are visible in the dashboard.
 *
 * @param {string} userMessage   - cleaned incoming message text
 * @param {string} chatbotId     - OpenAI assistant ID / chatbot ID
 * @param {string} userId        - owner user ID
 * @param {string} senderJid     - WhatsApp JID of the sender (used as conversation key)
 */
async function getAIReply(userMessage, chatbotId, userId, senderJid) {
  // ── 1. Load chatbot config ────────────────────────────────────────────────
  const [chatbotDoc, chatbotSettings] = await Promise.all([
    db.collection("user-chatbots").findOne({ chatbotId }),
    db.collection("chatbot-settings").findOne({ chatbotId }),
  ]);

  if (!chatbotDoc) throw new Error(`No chatbot found for chatbotId=${chatbotId}`);


  // ── 2. Chat history setup ─────────────────────────────────────────────────
  const historyCol = db.collection("whatsapp-qr-chat-history");
  // Use the bare JID phone number as the conversation key (strip @s.whatsapp.net / @g.us)
  const phoneKey = senderJid.split("@")[0];
  const dateKey  = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  // Store user message immediately (mirrors route.ts step 5.5)
  const userMsg = createMessageWithTimestamp("user", userMessage);

  // ── 2a. Ensure the history document + phone-key entry exist, then persist
  // the inbound user message (single write path shared with the manual-send
  // and manual-mode-inbound paths — see persistMessage/ensureChatEntry above).
  const existingDoc = await persistMessage(userId, chatbotId, phoneKey, dateKey, userMsg);

  // ── 3. Generate AI response on the agent harness ─────────────────────────
  // Every bot, whatever its botType: knowledge / booking / commerce / lead
  // agents with real tools, approvals, owner takeover, Live agent activity.
  const { text: aiResponse, trace } = await getDeepAgentReply(
    userMessage,
    chatbotDoc,
    chatbotSettings,
    phoneKey
  );
  const agentTrace = trace && trace.length > 0 ? trace : null;
  const usage = {
    completion_tokens: estimateTokens(aiResponse || ""),
    prompt_tokens: estimateTokens(userMessage),
    total_tokens: estimateTokens(aiResponse || "") + estimateTokens(userMessage),
  };
  console.log(`[AI][${chatbotId}] agent reply — responseLength=${(aiResponse || "").length}`);

  if (!aiResponse) return "Sorry, I could not generate a reply.";

  // ── 4. Persist assistant message + update token usage ────────────────────
  const assistantMsg = createMessageWithTimestamp("assistant", aiResponse);
  if (agentTrace) assistantMsg.agentTrace = agentTrace;

  await historyCol.updateOne(
    { userId, chatbotId, date: dateKey },
    {
      $push: { [`chats.${phoneKey}.messages`]: assistantMsg },
      $inc: {
        [`chats.${phoneKey}.usage.completion_tokens`]: usage.completion_tokens || 0,
        [`chats.${phoneKey}.usage.prompt_tokens`]:    usage.prompt_tokens    || 0,
        [`chats.${phoneKey}.usage.total_tokens`]:     usage.total_tokens     || 0,
      },
      $set: { updatedAt: new Date() },
    }
  );

  // ── 5. Update global message count ───────────────────────────────────────
  await db
    .collection("user-details")
    .updateOne({ userId }, { $inc: { totalMessageCount: 1 } });

  // ── 6. Format HTML → WhatsApp-friendly plain text ────────────────────────
  return formatMessageForWhatsApp(aiResponse);
}

// ─── Async message handler (runs detached from Baileys event loop) ───────────
//
// The Baileys messages.upsert event handler must return synchronously.
// Awaiting AI work (OpenAI Assistants polling can take 30-120s) inside it
// blocks the Node event loop, preventing Baileys from sending WebSocket
// keepalive frames — which causes the socket to time out at 60s.
// This function is called fire-and-forget from the event handler.

async function handleIncomingMessage({ msg, isGroup, userMessage, chatbotId, sock }) {
  try {
    const chatbotDoc = await db
      .collection("user-chatbots")
      .findOne({ chatbotId });

    if (!chatbotDoc) {
      console.warn(`[MSG] No chatbot found for chatbotId=${chatbotId}`);
      return;
    }

    // senderJid: participant JID for groups, remoteJid for 1-1. This is the
    // PROTOCOL-level address (used below for mentions/quoting) — WhatsApp
    // increasingly addresses messages by an opaque LID instead of the real
    // phone number for privacy, so it must stay untouched for actually
    // routing replies.
    const senderJid = isGroup
      ? (msg.key.participant || msg.key.remoteJid)
      : msg.key.remoteJid;
    // When Baileys resolves the real phone number behind a LID for this
    // message (remoteJidAlt / participantAlt), use it as our own storage
    // key so contacts show up under their real number in the dashboard
    // instead of an opaque LID. Falls back to the LID when WhatsApp hasn't
    // supplied the alt address for this particular message.
    const senderJidAlt = isGroup ? msg.key.participantAlt : msg.key.remoteJidAlt;
    const identityJid = senderJidAlt || senderJid;
    const phoneKey = identityJid.split("@")[0];

    // Manual mode: an agent has taken this contact over from the dashboard.
    // Store the inbound message (so it appears on the dashboard's next poll)
    // but skip AI generation and auto-send entirely.
    if (await isManualMode(chatbotId, phoneKey)) {
      const dateKey = new Date().toISOString().slice(0, 10);
      await persistMessage(
        chatbotDoc.userId,
        chatbotId,
        phoneKey,
        dateKey,
        createMessageWithTimestamp("user", userMessage)
      );
      await db
        .collection("whatsapp_qr_sessions")
        .updateOne({ chatbotId }, { $set: { lastActivity: new Date() } });
      return;
    }

    const reply = await getAIReply(userMessage, chatbotId, chatbotDoc.userId, identityJid);

    // getAIReply no longer returns null (that was tied to the old Assistants
    // threads/runs implementation). Actual duplicate-message protection now
    // lives earlier, in the messages.upsert handler (session.markInboundProcessed).
    if (reply === null) return;

    // In groups, @tag the sender and quote their message so the reply is
    // both threaded and notifies them directly.
    let sent;
    if (isGroup) {
      // Mention text must be "@<number>" where number is the JID's id part
      // (works for both phone "...@s.whatsapp.net" and LID "...@lid").
      const senderTag = senderJid.split(/[:@]/)[0];
      sent = await sock.sendMessage(msg.key.remoteJid, {
        text: `@${senderTag} ${reply}`,
        mentions: [senderJid],
        quoted: msg,
      });
    } else {
      sent = await sock.sendMessage(msg.key.remoteJid, { text: reply });
    }

    // Remember the message we just sent so it can be re-served to WhatsApp
    // if the recipient's device requests a re-send (decryption retry), and
    // mark its id as "ours" so the messages.upsert echo below doesn't
    // mistake this AI reply for a message typed directly on the phone.
    const session = sessions.get(chatbotId);
    if (sent?.key?.id && sent.message && session?.rememberMessage) {
      session.rememberMessage(sent.key, sent.message);
    }
    if (sent?.key?.id && session?.markOwnSent) {
      session.markOwnSent(sent.key.id);
    }

    await db
      .collection("whatsapp_qr_sessions")
      .updateOne({ chatbotId }, { $set: { lastActivity: new Date() } });

  } catch (err) {
    console.error(`[MSG] Error handling message for ${chatbotId}:`, err.stack || err.message);
  }
}

/**
 * Logs a message the account owner sent directly from the WhatsApp app on
 * their phone (not via our AI or the dashboard) so it still shows up in the
 * Conversation History transcript. Only called for fromMe messages whose id
 * isn't in session.ownSentIds — i.e. ones we didn't just send ourselves.
 */
async function handlePhoneSentMessage({ msg, chatbotId }) {
  try {
    if (isJidGroup(msg.key.remoteJid) || isJidBroadcast(msg.key.remoteJid)) return;

    const text = extractBaileysMessageText(msg).trim();
    if (!text) return;

    const chatbotDoc = await db.collection("user-chatbots").findOne({ chatbotId });
    if (!chatbotDoc) return;

    // Prefer the real phone number (remoteJidAlt) over an opaque LID, same
    // reasoning as the inbound path in handleIncomingMessage above.
    const phoneKey = (msg.key.remoteJidAlt || msg.key.remoteJid).split("@")[0];
    const dateKey = new Date().toISOString().slice(0, 10);
    const messageDoc = { ...createMessageWithTimestamp("assistant", text), sentBy: "agent" };

    await persistMessage(chatbotDoc.userId, chatbotId, phoneKey, dateKey, messageDoc);
    await db
      .collection("whatsapp_qr_sessions")
      .updateOne({ chatbotId }, { $set: { lastActivity: new Date() } });
  } catch (err) {
    console.error(`[PHONE-SENT] Error handling phone-sent message for ${chatbotId}:`, err.message);
  }
}

// ─── Baileys session factory ───────────────────────────────────────────────────

async function startSession(chatbotId, userId) {
  // Close any existing socket but keep auth — a reconnect (e.g. after the
  // post-pairing 515 restart) must preserve the freshly-saved credentials.
  teardownSocket(chatbotId);

  // Register a placeholder session synchronously so status polls during the
  // async bootstrap below see "initializing" instead of the stale DB "disconnected".
  const session = { sock: null, chatbotId, userId, status: "initializing", phoneNumber: null };
  sessions.set(chatbotId, session);

  // Bounded in-memory store of recently sent/received messages, keyed by
  // message id. WhatsApp asks the sender to RE-SEND a message when the
  // recipient's device can't decrypt it (the "Waiting for this message"
  // state). Baileys fulfils that retry via the getMessage callback below —
  // without a message store the retry fails and the recipient stays stuck.
  const messageStore = new Map();
  const MESSAGE_STORE_LIMIT = 1_000;
  const rememberMessage = (key, message) => {
    if (!key?.id || !message) return;
    if (messageStore.size >= MESSAGE_STORE_LIMIT) {
      // Drop the oldest entry (Map preserves insertion order)
      messageStore.delete(messageStore.keys().next().value);
    }
    messageStore.set(key.id, message);
  };
  session.rememberMessage = rememberMessage;

  // Bounded set of message ids we've sent ourselves (AI auto-replies). Lets
  // the messages.upsert handler tell "we just sent this" apart from "the
  // owner typed this directly into the WhatsApp app on their phone" — both
  // arrive as fromMe:true, but only the latter needs to be freshly logged.
  const ownSentIds = new Set();
  const OWN_SENT_LIMIT = 500;
  const markOwnSent = (id) => {
    if (!id) return;
    if (ownSentIds.size >= OWN_SENT_LIMIT) {
      ownSentIds.delete(ownSentIds.values().next().value);
    }
    ownSentIds.add(id);
  };
  session.ownSentIds = ownSentIds;
  session.markOwnSent = markOwnSent;

  // Bounded set of INBOUND message ids already dispatched to the AI handler.
  // WhatsApp/Baileys can redeliver the same inbound message more than once
  // (decryption retries, reconnects replaying recent history as "notify"),
  // and nothing downstream dedupes that — each redelivery used to trigger a
  // fresh, independently-generated AI reply, so a lead could get two
  // different-worded answers to the same message. Mark-then-process here so
  // only the first delivery of a given message id reaches handleIncomingMessage.
  // (See lib/whatsapp-dedup.js — pulled out so it's unit testable.)
  session.markInboundProcessed = createInboundDedup(1_000).markProcessed;

  const logger = pino({ level: "silent" });
  const { state, saveCreds } = await useMongoAuthState(chatbotId);

  // Resolve the bot's own LID (privacy id used for group mentions). It is NOT
  // reliably present on sock.user.lid after every reconnect, so seed it from
  // the persisted auth creds and the session doc, then refresh it whenever a
  // fresh value appears. Without it, group @mentions of the bot can't be
  // matched and the bot silently ignores them.
  const persistedSessionDoc = await db
    .collection("whatsapp_qr_sessions")
    .findOne({ chatbotId });
  session.botLid =
    (state.creds?.me?.lid || "").split(/[:@]/)[0] ||
    persistedSessionDoc?.botLid ||
    null;

  // Always use the current WhatsApp Web protocol version — a stale version
  // causes the server to reject the handshake with code 405 before any QR.
  const { version } = await fetchLatestBaileysVersion();
  console.log(`[${chatbotId}] Using WA version ${version.join(".")}`);

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      // Cache signal keys in memory on top of the Mongo store. This keeps
      // encryption keys consistent across rapid send/receive and is the
      // recommended setup for reliable group/E2E message delivery.
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    defaultQueryTimeoutMs: 120_000,
    msgRetryCounterMap: {},
    shouldIgnoreJid: (jid) => isJidBroadcast(jid),
    // Required for reliable delivery: supplies the original message content
    // when WhatsApp requests a re-send for an undecryptable message.
    getMessage: async (key) => {
      const cached = messageStore.get(key?.id);
      return cached || proto.Message.fromObject({});
    },
  });

  // Swallow low-level WebSocket errors so a single socket fault can't crash the
  // whole multi-tenant process. Connection lifecycle is handled via
  // connection.update below.
  sock.ws?.on?.("error", (err) => {
    console.warn(`[${chatbotId}] socket error: ${err?.message ?? err}`);
  });

  session.sock = sock;

  // ── connection.update ──────────────────────────────────────────────────────
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // Render QR to a data URL so the browser can display it directly
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        session.status = "qr_generated";
        session.qrDataUrl = qrDataUrl;

        await db.collection("whatsapp_qr_sessions").updateOne(
          { chatbotId },
          {
            $set: {
              chatbotId,
              userId,
              status: "qr_generated",
              qrDataUrl,
              qrGeneratedAt: new Date(),
              updatedAt: new Date(),
            },
          },
          { upsert: true }
        );
      } catch (err) {
        console.error(`[QR] Render error for ${chatbotId}:`, err.message);
      }
    }

    if (connection === "open") {
      const phoneNumber = sock.user?.id?.split(/[:@]/)[0] || null;
      // Capture the bot's LID from whatever source has it this session, falling
      // back to any value we already cached/persisted.
      const freshLid =
        (sock.user?.lid || sock.authState?.creds?.me?.lid || "").split(/[:@]/)[0] || null;
      const botLid = freshLid || session.botLid || null;

      session.status = "connected";
      session.phoneNumber = phoneNumber;
      session.botLid = botLid;
      session.qrDataUrl = null;

      await db.collection("whatsapp_qr_sessions").updateOne(
        { chatbotId },
        {
          $set: {
            status: "connected",
            phoneNumber,
            botLid, // persist so future reconnects can match mentions
            connectedAt: new Date(),
            updatedAt: new Date(),
          },
          $unset: { qrDataUrl: "" },
        },
        { upsert: true }
      );
      console.log(`✅ [${chatbotId}] Connected as ${phoneNumber} (lid=${botLid})`);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      // 405 = WhatsApp rejected the handshake (bad version/fingerprint or stale
      // auth). Reconnecting in a loop just repeats it, so treat it as fatal:
      // clear auth and stop so the next manual start gets a clean QR.
      const fatalHandshake = statusCode === 405;
      // 440 = connectionReplaced — another WhatsApp Web session (phone multi-device
      // or another server instance) took over this slot. Reconnecting just gets
      // kicked again immediately. Treat as fatal: stop and let the user re-scan.
      const connectionReplaced = statusCode === 440;

      session.status = "disconnected";

      await db.collection("whatsapp_qr_sessions").updateOne(
        { chatbotId },
        {
          $set: {
            status: "disconnected",
            disconnectedAt: new Date(),
            updatedAt: new Date(),
            lastDisconnectReason: lastDisconnect?.error?.message || "unknown",
          },
        }
      );

      sessions.delete(chatbotId);

      if (loggedOut || fatalHandshake || connectionReplaced) {
        // Clear stored auth so next start forces a fresh QR
        await db.collection("whatsapp_auth").deleteMany({ chatbotId });
        console.log(
          `🔒 [${chatbotId}] ${loggedOut ? "Logged out" : fatalHandshake ? "Handshake rejected (405)" : "Connection replaced (440) — another session took over"} — auth cleared, re-scan QR to reconnect`
        );
      } else {
        // Auto-reconnect after 5s for unexpected transient disconnects
        console.log(`🔄 [${chatbotId}] Reconnecting in 5s (code ${statusCode})…`);
        setTimeout(() => startSession(chatbotId, userId), 5_000);
      }
    }
  });

  // ── creds.update ──────────────────────────────────────────────────────────
  sock.ev.on("creds.update", saveCreds);

  // ── messages.upsert ───────────────────────────────────────────────────────
  sock.ev.on("messages.upsert", ({ messages: msgs, type }) => {
    // Return synchronously so Baileys can keep processing frames.
    // All async AI work runs in a detached promise — errors are caught inside.
    if (type !== "notify") return;

    for (const msg of msgs) {
      // A single malformed/unexpected message shape must never abort the
      // whole batch — catch synchronous errors per-message and keep going.
      try {
      // Remember every inbound message so it can be served back to WhatsApp
      // if a re-send (decryption retry) is requested for it.
      if (msg.key?.id && msg.message) session.rememberMessage(msg.key, msg.message);

      // Outbound messages: if it's one we just sent ourselves (AI reply),
      // there's nothing to do — already logged. Otherwise it was typed
      // directly into the WhatsApp app on the linked phone — log it so it
      // still shows up in the dashboard, then skip the AI/inbound pipeline.
      if (msg.key.fromMe) {
        if (msg.key?.id && !session.ownSentIds.has(msg.key.id)) {
          handlePhoneSentMessage({ msg, chatbotId }).catch((err) => {
            console.error(`[PHONE-SENT] Unhandled error for ${chatbotId}:`, err.stack || err.message);
          });
        }
        continue;
      }
      if (isJidBroadcast(msg.key.remoteJid)) continue;

      // Skip redelivered inbound messages (same WhatsApp message id seen
      // before) — without this, a Baileys redelivery used to run the AI a
      // second time and send a second, differently-worded reply.
      if (msg.key?.id && session.markInboundProcessed(msg.key.id)) {
        console.log(`[MSG][${chatbotId}] Skipping duplicate inbound id=${msg.key.id}`);
        continue;
      }

      const isGroup = isJidGroup(msg.key.remoteJid);

      // Extract the text body — works for plain messages and quoted replies
      const rawText = extractBaileysMessageText(msg);

      // Debug log for every inbound message so group issues are visible in pm2 logs
      if (isGroup) {
        console.log(`[GROUP][${chatbotId}] inbound — jid=${msg.key.remoteJid} participant=${msg.key.participant} rawText="${rawText.slice(0, 80)}" msgKeys=${Object.keys(msg.message || {}).join(",")}`);
      }

      if (!rawText.trim()) continue;

      // In group chats, only respond when the bot's number is @mentioned.
      // This prevents the bot from replying to every message in every group.
      if (isGroup) {
        // WhatsApp addresses group participants/mentions by either the phone
        // JID ("...@s.whatsapp.net") or the newer privacy LID ("...@lid").
        // The mention JID for this bot can be EITHER, so match against both.
        // session.botLid is the persisted/cached LID — more reliable than
        // sock.user.lid, which is often empty after a reconnect/restore.
        const botNumber = (sock.user?.id || "").split(/[:@]/)[0];
        const botLid =
          session.botLid ||
          (sock.user?.lid || sock.authState?.creds?.me?.lid || "").split(/[:@]/)[0] ||
          "";

        const mentionedJids =
          msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ||
          msg.message?.imageMessage?.contextInfo?.mentionedJid ||
          msg.message?.videoMessage?.contextInfo?.mentionedJid ||
          [];

        const isMentioned = mentionedJids.some((jid) => {
          const id = jid.split(/[:@]/)[0]; // bare number/lid before @ or :
          return (botNumber && id === botNumber) || (botLid && id === botLid);
        });

        // Fallback: some clients send the mention without a mentionedJid entry
        // (e.g. as a plain "conversation" with the number wrapped in unicode
        // isolate markers U+2068/U+2069). Detect it by checking whether the
        // text contains "@" and the bot's phone-number digits.
        const textDigits = rawText.replace(/\D/g, "");
        const mentionedByText =
          rawText.includes("@") &&
          botNumber.length > 0 &&
          textDigits.includes(botNumber);

        const mentioned = isMentioned || mentionedByText;

        console.log(`[GROUP][${chatbotId}] mention check — botNumber=${botNumber} botLid=${botLid} mentionedJids=${JSON.stringify(mentionedJids)} jidMatch=${isMentioned} textMatch=${mentionedByText}`);

        if (!mentioned) continue;
      }

      // Clean the message text before sending to the AI: drop the @mention of
      // the bot in all its forms — "@<digits>", "@<lid>", and the formatted
      // "@⁨+852 5392 2699⁩" with unicode isolate markers (U+2068/U+2069).
      const userMessage = rawText
        .replace(/[\u2066-\u2069]/g, "")       // strip directional isolate markers
        .replace(/@\s*\+?[\d\s]+/g, " ")        // strip "@ +852 5392 2699" / "@123"
        .replace(/\s{2,}/g, " ")                 // collapse double spaces
        .trim();
      if (!userMessage) continue;

      // ── Fire-and-forget: never await inside the Baileys event handler.
      // Awaiting here blocks the Node event loop and prevents Baileys from
      // sending keepalive frames, causing the socket to time out at 60s.
      handleIncomingMessage({ msg, isGroup, userMessage, chatbotId, sock }).catch((err) => {
        console.error(`[MSG] Unhandled error for ${chatbotId}:`, err.stack || err.message);
      });
      } catch (err) {
        console.error(`[MSG] Sync error processing message for ${chatbotId}:`, err.stack || err.message);
      }
    }
  });

  return session;
}

/** Close the in-memory socket and drop it from the registry. Keeps auth intact. */
function teardownSocket(chatbotId) {
  const session = sessions.get(chatbotId);
  if (!session) return;
  sessions.delete(chatbotId);

  const sock = session.sock;
  if (!sock) return;

  try {
    // A half-open ws (still CONNECTING) emits an async 'error' event when closed.
    // Attach a no-op listener first so it can't crash the process as an
    // unhandled error, then detach Baileys event listeners and close.
    sock.ws?.on?.("error", () => {});
    sock.ev?.removeAllListeners?.("connection.update");
    sock.ev?.removeAllListeners?.("creds.update");
    sock.ev?.removeAllListeners?.("messages.upsert");
    sock.end(undefined);
  } catch (_) {
    // ignore close errors
  }
}

/** User-initiated disconnect: close socket, mark disconnected, and clear auth. */
async function stopSession(chatbotId) {
  teardownSocket(chatbotId);

  await db.collection("whatsapp_qr_sessions").updateOne(
    { chatbotId },
    {
      $set: {
        status: "disconnected",
        disconnectedAt: new Date(),
        updatedAt: new Date(),
      },
    }
  );

  // Clear auth so next connect starts fresh with a new QR
  await db.collection("whatsapp_auth").deleteMany({ chatbotId });
  console.log(`🗑️  [${chatbotId}] Session stopped and auth cleared`);
}

// ─── Restore sessions on startup ─────────────────────────────────────────────

async function restoreSessions() {
  const connected = await db
    .collection("whatsapp_qr_sessions")
    .find({ status: "connected" })
    .toArray();

  console.log(`🔁 Restoring ${connected.length} connected session(s)…`);
  for (const doc of connected) {
    try {
      await startSession(doc.chatbotId, doc.userId);
    } catch (err) {
      console.error(`[RESTORE] Failed for ${doc.chatbotId}:`, err.message);
    }
  }
}

// ─── Express app ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// Simple shared-secret auth middleware
app.use((req, res, next) => {
  if (!SERVER_SECRET) return next(); // no secret configured → open (not recommended in prod)
  const provided = req.headers["x-wa-secret"];
  if (provided !== SERVER_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
});

// Health check
app.get("/health", (_req, res) => res.json({ ok: true }));

/**
 * POST /wa-qr/start/:chatbotId
 * Body: { userId }
 * Kicks off a Baileys session and returns immediately.
 * The frontend then polls GET /wa-qr/status/:chatbotId every few seconds.
 * If a session is already connected, returns that status right away.
 */
app.post("/wa-qr/start/:chatbotId", async (req, res) => {
  const { chatbotId } = req.params;
  const { userId } = req.body;

  if (!userId) return res.status(400).json({ error: "userId is required" });

  try {
    // Already connected in memory — return immediately
    const existing = sessions.get(chatbotId);
    if (existing && existing.status === "connected") {
      return res.json({
        status: "connected",
        phoneNumber: existing.phoneNumber,
        message: "Already connected",
      });
    }

    // If a QR is already waiting in memory, return it immediately
    if (existing && existing.status === "qr_generated" && existing.qrDataUrl) {
      return res.json({ status: "qr_generated", qrDataUrl: existing.qrDataUrl });
    }

    // Start the session asynchronously — do NOT await it
    startSession(chatbotId, userId).catch((err) => {
      console.error(`[START] Error for ${chatbotId}:`, err.message);
    });

    // Return immediately — client will poll /status
    return res.json({ status: "starting", message: "Session starting, poll /status for QR" });
  } catch (err) {
    console.error(`[START] Unhandled error for ${chatbotId}:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /wa-qr/send/:chatbotId
 * Body: { userId, phoneNumber, text }
 *
 * Sends a message to an existing WhatsApp conversation outside the normal
 * inbound-reply flow. Built for the deepagents harness's human-in-the-loop
 * approval resume: once staff approve or reject a paused booking action from
 * the dashboard, the agent resumes and produces the real final answer, which
 * has to reach the customer via a message the harness didn't generate inline.
 */
app.post("/wa-qr/send/:chatbotId", async (req, res) => {
  const { chatbotId } = req.params;
  const { userId, phoneNumber, text } = req.body;

  if (!userId || !phoneNumber || !text) {
    return res.status(400).json({ error: "userId, phoneNumber and text are required" });
  }

  const session = sessions.get(chatbotId);
  if (!session || session.status !== "connected" || !session.sock) {
    return res.status(409).json({ error: "No connected WhatsApp session for this chatbot" });
  }

  try {
    const phoneKey = phoneNumber.replace(/\D/g, "");
    const jid = phoneKey.includes("@") ? phoneKey : `${phoneKey}@s.whatsapp.net`;
    const sent = await session.sock.sendMessage(jid, { text: await formatMessageForWhatsApp(text) });
    if (sent?.key?.id && session.markOwnSent) session.markOwnSent(sent.key.id);

    const dateKey = new Date().toISOString().slice(0, 10);
    await persistMessage(
      userId,
      chatbotId,
      phoneKey,
      dateKey,
      createMessageWithTimestamp("assistant", text)
    );

    res.json({ success: true });
  } catch (err) {
    console.error(`[wa-qr/send] Failed for ${chatbotId}/${phoneNumber}:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /wa-qr/status/:chatbotId
 * Returns current session status. The frontend polls this every 2.5s.
 * Returns: { status, qrDataUrl?, phoneNumber? }
 */
app.get("/wa-qr/status/:chatbotId", async (req, res) => {
  const { chatbotId } = req.params;

  try {
    const session = sessions.get(chatbotId);
    // Persisted state — needed both for just-restarted servers and to resolve
    // the transient "initializing" window while a restored session reconnects.
    const doc = await db
      .collection("whatsapp_qr_sessions")
      .findOne({ chatbotId });

    if (session) {
      // During restore the session is briefly "initializing" with no phone
      // number yet. If the persisted state says it was connected, surface
      // "connected" so the UI shows the connected/edit state immediately
      // instead of falling back to "Connect".
      if (session.status === "initializing" && doc?.status === "connected") {
        return res.json({
          status: "connected",
          qrDataUrl: null,
          phoneNumber: doc.phoneNumber || null,
        });
      }
      return res.json({
        status: session.status,
        qrDataUrl: session.qrDataUrl || null,
        phoneNumber: session.phoneNumber || doc?.phoneNumber || null,
      });
    }

    // No in-memory session — fall back to persisted state
    if (!doc) return res.json({ status: "disconnected" });

    return res.json({
      status: doc.status,
      qrDataUrl: null, // QR URLs are ephemeral; after restart must call /start again
      phoneNumber: doc.phoneNumber || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /wa-qr/disconnect/:chatbotId
 * Disconnects the session and clears auth state.
 */
app.delete("/wa-qr/disconnect/:chatbotId", async (req, res) => {
  const { chatbotId } = req.params;
  try {
    await stopSession(chatbotId);
    res.json({ message: "Disconnected" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

(async () => {
  try {
    ({
      default: makeWASocket,
      DisconnectReason,
      initAuthCreds,
      proto,
      isJidBroadcast,
      isJidGroup,
      fetchLatestBaileysVersion,
      makeCacheableSignalKeyStore,
      Browsers,
    } = await import("@whiskeysockets/baileys"));

    await connectDb();
    await restoreSessions();
    setInterval(() => {
      runSilenceWatchdog().catch((err) =>
        console.error("[WATCHDOG] Pass failed:", err.stack || err.message)
      );
    }, WATCHDOG_INTERVAL_MS);
    app.listen(PORT, () => {
      console.log(`🚀 WhatsApp QR server listening on port ${PORT}`);
    });
  } catch (err) {
    console.error("Fatal startup error:", err);
    process.exit(1);
  }
})();
