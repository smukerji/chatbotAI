import { createHmac, randomInt, timingSafeEqual } from "crypto";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import * as postmark from "postmark";
import nodemailer from "nodemailer";
import clientPromise from "../../db";
import type { SharedContext } from "../shared-context";

/**
 * Website visitors can prove they own an email address with a one-time code, so a
 * returning customer gets the same memory on the website as on WhatsApp.
 *
 * send_email_code mails a 6-digit code; verify_email_code checks what the visitor
 * typed. Only a hash of the code is stored. On success the engine marks this
 * conversation as verified for that email (see capture_tool_contact on the engine).
 *
 * Limits: a code lasts 10 minutes and allows 5 tries; at most 3 codes per
 * conversation per hour, so the tool can't be used to flood someone's inbox.
 */

const COLLECTION = "email-verification-codes";
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const MAX_SENDS_PER_HOUR = 3;

const normEmail = (email: string) => email.trim().toLowerCase();
const looksLikeEmail = (email: string) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/.test(email);

function hashCode(ctx: SharedContext, email: string, code: string) {
  const secret = process.env.TORRI_ENGINE_API_KEY || process.env.NEXTAUTH_SECRET || "torri-email-code";
  return createHmac("sha256", secret).update(`${ctx.chatbotId}:${ctx.threadId}:${email}:${code}`).digest("hex");
}

async function businessName(chatbotId: string): Promise<string> {
  const db = (await clientPromise).db();
  const [bot, settings] = await Promise.all([
    db.collection("user-chatbots").findOne({ chatbotId }, { projection: { chatbotName: 1 } }),
    db.collection("chatbot-settings").findOne({ chatbotId }, { projection: { chatbotDisplayName: 1 } }),
  ]);
  return String(settings?.chatbotDisplayName || bot?.chatbotName || "").trim();
}

/**
 * Sends through SMTP when SMTP_HOST, SMTP_USER and SMTP_PASS are all set (e.g. smtp.gmail.com with a Google
 * Workspace app password), otherwise through Postmark.
 *
 * SMTP env: SMTP_HOST, SMTP_PORT (default 465), SMTP_USER, SMTP_PASS,
 * SMTP_FROM (optional, defaults to SMTP_USER; may be "Name <addr>").
 */
async function mailCode(to: string, code: string, business: string) {
  const who = business || "the assistant you're chatting with";
  const subject = `Your code: ${code}`;
  const text =
    `Your code is ${code}\n\n` +
    `Type it into the chat with ${who} to confirm this email address. ` +
    `It works for 10 minutes.\n\n` +
    `If you didn't ask for this, you can ignore this email.`;

  const smtpHost = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  // SMTP only when fully configured; a half-set config keeps using Postmark.
  if (smtpHost && user && pass) {
    const port = Number(process.env.SMTP_PORT || 465);
    const transport = nodemailer.createTransport({
      host: smtpHost,
      port,
      secure: port === 465,
      auth: { user, pass },
    });
    await transport.sendMail({ from: process.env.SMTP_FROM || user, to, subject, text });
    return;
  }

  const token = process.env.POST_MARK_TOKEN;
  const from = process.env.SENDERS_EMAIL;
  if (!token || !from) throw new Error("email sending is not configured");
  await new postmark.ServerClient(token).sendEmail({
    From: from,
    To: to,
    Subject: subject,
    TextBody: text,
    MessageStream: "outbound",
  });
}

const result = (success: boolean, message: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ success, message, ...extra });

export function buildEmailCodeTools(ctx: SharedContext) {
  const sendEmailCode = tool(
    async ({ email }: { email: string }) => {
      if (ctx.channel && ctx.channel !== "web") {
        return result(false, "Not needed on this channel: it already confirms who is writing.");
      }
      const to = normEmail(email);
      if (!looksLikeEmail(to)) return result(false, "That doesn't look like an email address. Ask the customer to check it.");
      const db = (await clientPromise).db();
      const codes = db.collection(COLLECTION);
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const recent = await codes.countDocuments({
        chatbotId: ctx.chatbotId,
        threadId: ctx.threadId,
        createdAt: { $gt: hourAgo },
      });
      if (recent >= MAX_SENDS_PER_HOUR) {
        return result(false, "Too many codes sent in this chat. Ask the customer to try again in an hour.");
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      try {
        await mailCode(to, code, await businessName(ctx.chatbotId));
      } catch (err: any) {
        console.error("[email-code] send failed:", err?.message ?? err);
        return result(false, "The code couldn't be sent right now. Carry on without it.");
      }
      const now = new Date();
      await codes.insertOne({
        chatbotId: ctx.chatbotId,
        threadId: ctx.threadId,
        email: to,
        codeHash: hashCode(ctx, to, code),
        tries: 0,
        createdAt: now,
        expiresAt: new Date(now.getTime() + CODE_TTL_MS),
        verifiedAt: null,
      });
      return result(true, `A 6-digit code was emailed to ${to}. Ask the customer to type it here.`);
    },
    {
      name: "send_email_code",
      description:
        "Website chats only. Email a 6-digit code to the customer so they can prove the email is theirs. " +
        "Use it when a returning customer wants you to recall their earlier chats, bookings or details. " +
        "Never use it to contact someone other than the person in this chat.",
      schema: z.object({ email: z.string().min(3).max(254).describe("The email the customer gave in this chat") }),
    }
  );

  const verifyEmailCode = tool(
    async ({ email, code }: { email: string; code: string }) => {
      const addr = normEmail(email);
      const typed = code.replace(/\D/g, "");
      if (typed.length !== 6) return result(false, "The code has 6 digits. Ask the customer to check it.");
      const db = (await clientPromise).db();
      const codes = db.collection(COLLECTION);
      const doc = await codes.findOne(
        { chatbotId: ctx.chatbotId, threadId: ctx.threadId, email: addr, verifiedAt: null },
        { sort: { createdAt: -1 } }
      );
      if (!doc) return result(false, "No code was sent to that email in this chat. Send one first.");
      if (doc.expiresAt < new Date()) return result(false, "That code has expired. Offer to send a new one.");
      if ((doc.tries ?? 0) >= MAX_TRIES) return result(false, "Too many wrong tries. Offer to send a new code.");
      const want = Buffer.from(String(doc.codeHash), "hex");
      const got = Buffer.from(hashCode(ctx, addr, typed), "hex");
      if (want.length !== got.length || !timingSafeEqual(want, got)) {
        await codes.updateOne({ _id: doc._id }, { $inc: { tries: 1 } });
        return result(false, "That code is not right. Ask the customer to check the email and try again.");
      }
      await codes.updateOne({ _id: doc._id }, { $set: { verifiedAt: new Date() } });
      return result(true, "Email confirmed. This chat is now verified; you can use the customer's history.", {
        email: addr,
      });
    },
    {
      name: "verify_email_code",
      description:
        "Check the 6-digit code the customer typed after send_email_code. On success this chat counts as " +
        "verified for that email and the customer's earlier history becomes available.",
      schema: z.object({
        email: z.string().min(3).max(254).describe("The same email the code was sent to"),
        code: z.string().min(4).max(12).describe("The code the customer typed"),
      }),
    }
  );

  return [sendEmailCode, verifyEmailCode];
}
