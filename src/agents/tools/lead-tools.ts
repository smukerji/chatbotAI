import { tool } from "@langchain/core/tools";
import { z } from "zod";
import clientPromise from "../../db";
import type { SharedContext } from "../shared-context";
import { findLeadByVerifiedPhone, phoneVariants } from "../customer-memory";

/** Matches either email or phone — used only as a cross-thread fallback (the same
 * contact messaging again on a different conversation) when no same-thread lead exists yet. */
function contactFilter(
  chatbotId: string,
  userId: string,
  contact: { email?: string; phone?: string }
) {
  const or: Record<string, any>[] = [];
  if (contact.email) or.push({ "leadDetails.email": contact.email });
  if (contact.phone) or.push({ "leadDetails.number": { $in: phoneVariants(contact.phone) } });
  if (or.length === 0) return null;
  return { chatbotId, userId, $or: or };
}

const FIELDS = ["email", "number", "name", "notes"] as const;

/**
 * One save at a time per conversation. The model sometimes issues several
 * save_lead calls in parallel (or the lead agent runs twice in one turn); each
 * found no record yet and inserted its own, leaving duplicate leads for one
 * contact (seen live: two "created" 80ms apart on the same thread).
 */
const saveQueues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = saveQueues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  saveQueues.set(key, tail);
  tail.then(() => {
    if (saveQueues.get(key) === tail) saveQueues.delete(key);
  });
  return run;
}

export function buildLeadTools(ctx: SharedContext) {
  const saveLead = tool(
    async (args: { email?: string; phone?: string; name?: string; notes?: string }) =>
      serialized(`${ctx.chatbotId}:${ctx.threadId}`, async () => {
      const db = (await clientPromise).db();
      const leads = db.collection("leads");

      /// Matching by email/phone alone broke when the two were given in separate
      /// messages (message 1: email only, message 2: phone only — neither call's
      /// $or can find the other's doc, since each doc only has the field it was
      /// given). threadId ties every save_lead call in ONE conversation to the
      /// SAME record deterministically, regardless of which fields each message
      /// mentions — no dependency on the model restating fields it already gave.
      let existing = await leads.findOne({
        chatbotId: ctx.chatbotId,
        userId: ctx.userId,
        threadId: ctx.threadId,
      });
      // `trusted` = this conversation may read the record back (get_lead): it is the
      // record's own thread, or WhatsApp vouched for the sender's number.
      let trusted = !!existing;

      // Verified WhatsApp sender: their number identifies the lead outright.
      if (!existing && ctx.verifiedPhone) {
        existing = await findLeadByVerifiedPhone(ctx.chatbotId, ctx.userId, ctx.verifiedPhone);
        trusted = !!existing;
      }

      // A record this conversation already updated through a typed email/phone.
      if (!existing) {
        existing = await leads.findOne({ chatbotId: ctx.chatbotId, userId: ctx.userId, threadIds: ctx.threadId });
      }

      // No same-thread record yet — fall back to cross-thread contact matching
      // (this same person messaging again on a different conversation).
      let returning = false;
      if (!existing) {
        const filter = contactFilter(ctx.chatbotId, ctx.userId, args);
        if (filter) existing = await leads.findOne(filter);
        returning = !!existing;
      } else if (existing.threadId !== ctx.threadId) {
        returning = true;
      }

      const leadDetails: Record<string, string> = {};
      if (args.email) leadDetails.email = args.email;
      if (args.phone) leadDetails.number = args.phone;
      if (args.name) leadDetails.name = args.name;
      if (args.notes) leadDetails.notes = args.notes;
      // WhatsApp: the sender's verified number belongs on their record even if
      // they never typed it — it's how we recognise them next time.
      if (!leadDetails.number && ctx.verifiedPhone && !existing?.leadDetails?.number) {
        leadDetails.number = ctx.verifiedPhone;
      }

      if (Object.keys(leadDetails).length === 0) {
        return JSON.stringify({ success: false, message: "Nothing to save" });
      }

      // Same values already on the record (repeat call, or the safety net after
      // the lead agent): nothing to change, nothing to log.
      if (existing && Object.entries(leadDetails).every(([k, v]) => existing?.leadDetails?.[k] === v)) {
        ctx.leadSavedThisTurn = true;
        return JSON.stringify({ success: true, alreadySaved: true, returningCustomer: returning });
      }

      const now = new Date();
      let leadId: any;
      let change: Record<string, any>;

      if (existing) {
        leadId = existing._id;
        // Record the prior value of every field this save touches (null =
        // field was absent) so the owner can undo exactly this change.
        // Matched only by a typed email/phone: update the record, but don't make
        // this conversation its owner — get_lead reads by threadId, and anyone can
        // type someone else's number (it would hand them that person's details).
        const before: Record<string, any> = trusted ? { threadId: existing.threadId ?? null } : {};
        const after: Record<string, any> = trusted ? { threadId: ctx.threadId } : {};
        for (const [k, v] of Object.entries(leadDetails)) {
          before[`leadDetails.${k}`] = existing.leadDetails?.[k] ?? null;
          after[`leadDetails.${k}`] = v;
        }
        await leads.updateOne(
          { _id: existing._id },
          {
            $set: { ...after, lastSeenAt: now },
            $addToSet: { threadIds: ctx.threadId },
          }
        );
        change = { kind: "updated", before, after };
      } else {
        const res = await leads.insertOne({
          timestamp: now,
          firstSeenAt: now,
          lastSeenAt: now,
          chatbotId: ctx.chatbotId,
          userId: ctx.userId,
          threadId: ctx.threadId,
          threadIds: [ctx.threadId],
          leadDetails,
        });
        leadId = res.insertedId;
        const after: Record<string, any> = { threadId: ctx.threadId };
        for (const [k, v] of Object.entries(leadDetails)) after[`leadDetails.${k}`] = v;
        change = { kind: "created", before: null, after };
      }

      const log = await db.collection("agent_lead_changes").insertOne({
        chatbotId: ctx.chatbotId,
        userId: ctx.userId,
        threadId: ctx.threadId,
        leadId,
        ...change,
        createdAt: now,
        undoneAt: null,
      });
      ctx.lastLeadChangeId = String(log.insertedId);
      ctx.leadSavedThisTurn = true;

      // Returning customer: say so, but never echo stored details back unless
      // the channel verified who this is (see customer-memory.ts).
      return JSON.stringify({
        success: true,
        returningCustomer: returning,
        identityVerified: !!ctx.verifiedPhone,
      });
      }),
    {
      name: "save_lead",
      description:
        "Save or update what we know about this contact (name, email, phone, notes). " +
        "Call this whenever the customer shares contact details, even in passing.",
      schema: z.object({
        email: z.string().optional(),
        phone: z.string().optional(),
        name: z.string().optional(),
        notes: z.string().optional(),
      }),
    }
  );

  const getLead = tool(
    async () => {
      const db = (await clientPromise).db();
      const leads = db.collection("leads");

      // Only what this same conversation told us, or the verified sender's own
      // record. Looking a lead up by a typed email/phone would let anyone read
      // someone else's details, so that is deliberately not offered.
      let lead = await leads.findOne({ chatbotId: ctx.chatbotId, userId: ctx.userId, threadId: ctx.threadId });
      if (!lead && ctx.verifiedPhone) {
        lead = await findLeadByVerifiedPhone(ctx.chatbotId, ctx.userId, ctx.verifiedPhone);
      }
      if (!lead) return JSON.stringify({ success: true, lead: null });
      const d = lead.leadDetails ?? {};
      const out: Record<string, string> = {};
      for (const f of FIELDS) if (d[f]) out[f === "number" ? "phone" : f] = d[f];
      return JSON.stringify({ success: true, lead: out });
    },
    {
      name: "get_lead",
      description:
        "Recall what this customer has already told us in this conversation (or, on WhatsApp, what is on file for their verified number).",
      schema: z.object({}),
    }
  );

  return [saveLead, getLead];
}
