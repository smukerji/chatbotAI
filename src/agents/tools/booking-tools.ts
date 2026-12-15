import { tool } from "@langchain/core/tools";
import { z } from "zod";
import clientPromise from "../../db";
import { findOpenSlots } from "../../app/_services/googleCalendarService";
import type { SharedContext } from "../shared-context";

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

/**
 * All three mutate real state (Google Calendar + Mongo `bookings`), so all
 * three are gated behind human approval in booking-agent.ts's `interruptOn` —
 * not just delete, per the bellaverse-informed decision to match their
 * write-tool gating scope rather than leaving create/update ungated.
 */
/**
 * Read one booking back from Mongo, scoped to THIS bot (and to the customer's
 * email when given) so a customer can only ever see their own booking. Returns
 * just the fields the customer may be told.
 */
async function readBooking(ctx: SharedContext, bookingId: string, customerEmail?: string) {
  const db = (await clientPromise!).db();
  const filter: Record<string, any> = { chatbotId: ctx.chatbotId, bookingId };
  if (customerEmail) filter.customerEmail = customerEmail;
  const b = await db.collection("bookings").findOne(filter);
  if (!b) return null;
  return {
    bookingId: b.bookingId,
    status: b.status,
    serviceType: b.serviceType,
    dateTime: b.dateTime,
    timezone: b.timezone,
    customerName: b.customerName,
  };
}

/**
 * Verification step (code, not the model): after a write reports success,
 * re-read the saved booking and attach what is actually stored. The agent is
 * told to report only `verified`, so it can't announce a change that didn't land.
 */
async function withVerification(
  ctx: SharedContext,
  data: any,
  bookingId: string | undefined,
  expect: (b: NonNullable<Awaited<ReturnType<typeof readBooking>>>) => boolean
) {
  if (!data?.success || !bookingId) return data;
  try {
    const saved = await readBooking(ctx, bookingId);
    return {
      ...data,
      verified: saved,
      verifiedOk: !!saved && expect(saved),
    };
  } catch {
    return { ...data, verified: null, verifiedOk: false };
  }
}

/**
 * A booking date in the past is almost always the model guessing the year. Checked
 * loosely (36 h of slack) because dateTime is a local time without a timezone.
 */
export function pastDateError(dateTime: string | undefined): string | null {
  if (!dateTime) return null;
  const at = Date.parse(dateTime.length <= 19 ? `${dateTime}Z` : dateTime);
  if (Number.isNaN(at) || at >= Date.now() - 36 * 3600_000) return null;
  const today = new Date().toISOString().slice(0, 10);
  return JSON.stringify({
    success: false,
    error: `${dateTime.slice(0, 10)} is in the past (today is ${today}). Ask the customer for a future date; do not guess the year.`,
  });
}

export function buildBookingTools(ctx: SharedContext) {
  const createBooking = tool(
    async (args: {
      customerName: string;
      customerEmail: string;
      customerPhone: string;
      serviceType: string;
      dateTime: string;
      timezone?: string;
      notes?: string;
    }) => {
      const past = pastDateError(args.dateTime);
      if (past) return past;
      const r = await fetch(`${BASE}api/integrations/google-calendar/bookings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, chatbotId: ctx.chatbotId, userId: ctx.userId }),
      });
      const data = await r.json().catch(() => ({ success: false, error: "Bad response" }));
      if (data.success && data.bookingId) ctx.lastBookingId = data.bookingId;
      return JSON.stringify(
        await withVerification(ctx, data, data.bookingId, (b) => b.status === "confirmed")
      );
    },
    {
      name: "create_booking",
      description:
        "Book an appointment for the customer. Requires customerName, customerEmail, customerPhone, " +
        "serviceType and dateTime (YYYY-MM-DDTHH:MM:SS, resolved to a real date/time first).",
      schema: z.object({
        customerName: z.string(),
        customerEmail: z.string(),
        customerPhone: z.string(),
        serviceType: z.string(),
        dateTime: z.string().describe("ISO local datetime, e.g. 2026-07-17T18:00:00"),
        timezone: z.string().optional(),
        notes: z.string().optional(),
      }),
    }
  );

  const updateBooking = tool(
    async (args: {
      bookingId: string;
      customerEmail: string;
      newDateTime?: string;
      newTimezone?: string;
      newServiceType?: string;
      notes?: string;
    }) => {
      const past = pastDateError(args.newDateTime);
      if (past) return past;
      const r = await fetch(`${BASE}api/integrations/google-calendar/bookings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, chatbotId: ctx.chatbotId }),
      });
      const data = await r.json().catch(() => ({ success: false, error: "Bad response" }));
      return JSON.stringify(
        await withVerification(ctx, data, args.bookingId, (b) =>
          args.newDateTime ? b.dateTime === args.newDateTime : b.status !== "cancelled"
        )
      );
    },
    {
      name: "update_booking",
      description:
        "Reschedule or change an existing booking. Requires bookingId and the customerEmail it was made under.",
      schema: z.object({
        bookingId: z.string(),
        customerEmail: z.string(),
        newDateTime: z.string().optional(),
        newTimezone: z.string().optional(),
        newServiceType: z.string().optional(),
        notes: z.string().optional(),
      }),
    }
  );

  const deleteBooking = tool(
    async (args: { bookingId: string; customerEmail: string; reason?: string }) => {
      const r = await fetch(`${BASE}api/integrations/google-calendar/bookings`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, chatbotId: ctx.chatbotId }),
      });
      const data = await r.json().catch(() => ({ success: false, error: "Bad response" }));
      return JSON.stringify(
        await withVerification(ctx, data, args.bookingId, (b) => b.status === "cancelled")
      );
    },
    {
      name: "delete_booking",
      description:
        "Cancel an existing booking. Requires bookingId and the customerEmail it was made under.",
      schema: z.object({
        bookingId: z.string(),
        customerEmail: z.string(),
        reason: z.string().optional(),
      }),
    }
  );

  /** Read-only: free start times on one date. Never gated. */
  const findOpenSlotsTool = tool(
    async (args: {
      date: string;
      openTime?: string;
      closeTime?: string;
      durationMinutes?: number;
      timezone?: string;
    }) => {
      try {
        const res = await findOpenSlots(ctx.chatbotId, args.date, {
          timezone: args.timezone,
          openTime: args.openTime,
          closeTime: args.closeTime,
          durationMinutes: args.durationMinutes,
          maxSlots: 3,
        });
        return JSON.stringify({
          success: true,
          date: args.date,
          ...res,
          hoursAssumed: !args.openTime || !args.closeTime,
        });
      } catch (e: any) {
        // Most common cause: the owner hasn't connected Google Calendar.
        return JSON.stringify({
          success: false,
          calendarUnavailable: true,
          error: "Could not read the calendar for this business.",
        });
      }
    },
    {
      name: "find_open_slots",
      description:
        "Find up to 3 free appointment start times on one date (YYYY-MM-DD) on the business's calendar. " +
        "Pass openTime/closeTime (HH:MM) if the business's opening hours are known; otherwise 09:00–18:00 is assumed. " +
        "Returned slot strings can be passed straight to create_booking as dateTime.",
      schema: z.object({
        date: z.string().describe("YYYY-MM-DD"),
        openTime: z.string().optional().describe("HH:MM, business opening time that day"),
        closeTime: z.string().optional().describe("HH:MM, business closing time that day"),
        durationMinutes: z.number().optional(),
        timezone: z.string().optional(),
      }),
    }
  );

  /** Read-only: one booking, only if the customer's email matches. Never gated. */
  const getBooking = tool(
    async (args: { bookingId: string; customerEmail: string }) => {
      const b = await readBooking(ctx, args.bookingId.trim(), args.customerEmail.trim());
      if (!b) {
        return JSON.stringify({
          success: false,
          error: "No booking found with that ID and email for this business.",
        });
      }
      return JSON.stringify({ success: true, booking: b });
    },
    {
      name: "get_booking",
      description:
        "Look up the customer's own booking by bookingId and the email it was made under. " +
        "Use it when the customer asks about their appointment, and before changing or cancelling one.",
      schema: z.object({
        bookingId: z.string(),
        customerEmail: z.string(),
      }),
    }
  );

  return { createBooking, updateBooking, deleteBooking, findOpenSlotsTool, getBooking };
}
