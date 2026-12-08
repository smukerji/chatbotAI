import clientPromise from "../db";

/**
 * Cross-conversation memory of a customer, built from the bot's own `leads`
 * and `bookings` records.
 *
 * Trust rule: only a VERIFIED identity unlocks stored details. A verified
 * identity is one the channel itself vouches for (the WhatsApp sender's phone
 * number). An email or phone a customer merely types into the web widget,
 * Slack or Telegram is a claim, not proof — anyone can type someone else's
 * email — so for those we only ever say "returning customer", never read the
 * stored name, contact details or bookings back.
 */

export type CustomerProfile = {
  leadId: string;
  name?: string;
  email?: string;
  phone?: string;
  notes?: string;
  firstSeenAt?: Date;
  lastSeenAt?: Date;
  conversations: number;
  upcomingBookings: { bookingId: string; serviceType: string; dateTime: string; timezone: string; status: string }[];
};

import { asVerifiedPhone, digitsOnly, phoneVariants } from "./rules";
export { asVerifiedPhone, digitsOnly, phoneVariants };

export async function findLeadByVerifiedPhone(chatbotId: string, userId: string, phone: string) {
  const db = (await clientPromise).db();
  return db
    .collection("leads")
    .find({ chatbotId, userId, "leadDetails.number": { $in: phoneVariants(phone) } })
    .sort({ lastSeenAt: -1, timestamp: -1 })
    .limit(1)
    .next();
}

export async function loadProfile(chatbotId: string, lead: any): Promise<CustomerProfile> {
  const db = (await clientPromise).db();
  const d = lead?.leadDetails ?? {};
  const or: Record<string, any>[] = [];
  if (d.email) or.push({ customerEmail: d.email });
  if (d.number) or.push({ customerPhone: { $in: phoneVariants(String(d.number)) } });
  let upcoming: CustomerProfile["upcomingBookings"] = [];
  if (or.length) {
    // dateTime is stored as a local "YYYY-MM-DDTHH:MM:SS" string; comparing
    // against today's date prefix keeps today's and later bookings.
    const today = new Date().toISOString().slice(0, 10);
    const rows = await db
      .collection("bookings")
      .find({ chatbotId, status: { $ne: "cancelled" }, dateTime: { $gte: today }, $or: or })
      .sort({ dateTime: 1 })
      .limit(3)
      .toArray();
    upcoming = rows.map((b: any) => ({
      bookingId: b.bookingId,
      serviceType: b.serviceType,
      dateTime: b.dateTime,
      timezone: b.timezone,
      status: b.status,
    }));
  }
  return {
    leadId: String(lead._id),
    name: d.name,
    email: d.email,
    phone: d.number,
    notes: d.notes,
    firstSeenAt: lead.firstSeenAt ?? lead.timestamp,
    lastSeenAt: lead.lastSeenAt,
    conversations: Array.isArray(lead.threadIds) ? lead.threadIds.length : 1,
    upcomingBookings: upcoming,
  };
}

/** Briefing for the orchestrator's system prompt — verified identities only. */
export function customerBriefing(p: CustomerProfile): string {
  const lines = [
    "<returning_customer>",
    "The channel has verified who this customer is (their WhatsApp number). What this business already knows:",
  ];
  if (p.name) lines.push(`- Name: ${p.name}`);
  if (p.email) lines.push(`- Email: ${p.email}`);
  if (p.phone) lines.push(`- Phone: ${p.phone}`);
  if (p.notes) lines.push(`- Notes: ${p.notes}`);
  if (p.lastSeenAt) lines.push(`- Last contact: ${new Date(p.lastSeenAt).toISOString().slice(0, 10)}`);
  if (p.upcomingBookings.length) {
    lines.push("- Upcoming bookings:");
    for (const b of p.upcomingBookings) {
      lines.push(`  - ${b.bookingId}: ${b.serviceType} on ${b.dateTime} (${b.timezone}), ${b.status}`);
    }
  }
  lines.push(
    "Use this naturally: greet them by name if known, never ask again for a detail listed here, and pass these details word for word to any subagent that needs them. Do not recite the whole list unprompted.",
    "</returning_customer>"
  );
  return lines.join("\n");
}
