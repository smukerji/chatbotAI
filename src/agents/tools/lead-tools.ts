import { tool } from "@langchain/core/tools";
import { z } from "zod";
import clientPromise from "../../db";
import type { SharedContext } from "../shared-context";

/** Matches either email or phone — used only as a cross-thread fallback (the same
 * contact messaging again on a different conversation) when no same-thread lead exists yet. */
function contactFilter(
  chatbotId: string,
  userId: string,
  contact: { email?: string; phone?: string }
) {
  const or: Record<string, string>[] = [];
  if (contact.email) or.push({ "leadDetails.email": contact.email });
  if (contact.phone) or.push({ "leadDetails.number": contact.phone });
  if (or.length === 0) return null;
  return { chatbotId, userId, $or: or };
}

export function buildLeadTools(ctx: SharedContext) {
  const saveLead = tool(
    async (args: { email?: string; phone?: string; name?: string; notes?: string }) => {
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

      // No same-thread record yet — fall back to cross-thread contact matching
      // (this same person messaging again on a different conversation).
      if (!existing) {
        const filter = contactFilter(ctx.chatbotId, ctx.userId, args);
        if (filter) existing = await leads.findOne(filter);
      }

      const leadDetails: Record<string, string> = {};
      if (args.email) leadDetails.email = args.email;
      if (args.phone) leadDetails.number = args.phone;
      if (args.name) leadDetails.name = args.name;
      if (args.notes) leadDetails.notes = args.notes;

      if (Object.keys(leadDetails).length === 0) {
        return JSON.stringify({ success: false, message: "Nothing to save" });
      }

      if (existing) {
        await leads.updateOne(
          { _id: existing._id },
          {
            $set: {
              threadId: ctx.threadId,
              ...Object.fromEntries(Object.entries(leadDetails).map(([k, v]) => [`leadDetails.${k}`, v])),
            },
          }
        );
      } else {
        await leads.insertOne({
          timestamp: new Date(),
          chatbotId: ctx.chatbotId,
          userId: ctx.userId,
          threadId: ctx.threadId,
          leadDetails,
        });
      }
      return JSON.stringify({ success: true });
    },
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
    async (args: { email?: string; phone?: string }) => {
      const db = (await clientPromise).db();
      const leads = db.collection("leads");

      let lead = await leads.findOne({ chatbotId: ctx.chatbotId, userId: ctx.userId, threadId: ctx.threadId });
      if (!lead) {
        const filter = contactFilter(ctx.chatbotId, ctx.userId, args);
        if (!filter) return JSON.stringify({ success: false, message: "Need an email or phone to look up a lead" });
        lead = await leads.findOne(filter);
      }
      return JSON.stringify({ success: true, lead: lead?.leadDetails ?? null });
    },
    {
      name: "get_lead",
      description: "Look up what we already know about a contact by email or phone.",
      schema: z.object({ email: z.string().optional(), phone: z.string().optional() }),
    }
  );

  return [saveLead, getLead];
}
