import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

/**
 * All three mutate real state (Google Calendar + Mongo `bookings`), so all
 * three are gated behind human approval in booking-agent.ts's `interruptOn` —
 * not just delete, per the bellaverse-informed decision to match their
 * write-tool gating scope rather than leaving create/update ungated.
 */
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
      const r = await fetch(`${BASE}api/integrations/google-calendar/bookings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, chatbotId: ctx.chatbotId, userId: ctx.userId }),
      });
      const data = await r.json().catch(() => ({ success: false, error: "Bad response" }));
      if (data.success && data.bookingId) ctx.lastBookingId = data.bookingId;
      return JSON.stringify(data);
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
      const r = await fetch(`${BASE}api/integrations/google-calendar/bookings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, chatbotId: ctx.chatbotId }),
      });
      return JSON.stringify(await r.json().catch(() => ({ success: false, error: "Bad response" })));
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
      return JSON.stringify(await r.json().catch(() => ({ success: false, error: "Bad response" })));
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

  return { createBooking, updateBooking, deleteBooking };
}
