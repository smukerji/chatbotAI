import type { SubAgent } from "deepagents";
import { buildBookingTools } from "../tools/booking-tools";
import type { SharedContext } from "../shared-context";

/** One human-readable summary per gated tool — shown to staff in the approval UI. */
function describeApproval(toolCall: { name: string; args: Record<string, any> }): string {
  const a = toolCall.args ?? {};
  switch (toolCall.name) {
    case "create_booking":
      return `Book "${a.serviceType}" for ${a.customerName} at ${a.dateTime}?`;
    case "update_booking":
      return `Reschedule booking ${a.bookingId} (${a.customerEmail}) to ${a.newDateTime ?? "(unchanged time)"}?`;
    case "delete_booking":
      return `Cancel booking ${a.bookingId} for ${a.customerEmail}${a.reason ? ` — reason: "${a.reason}"` : ""}?`;
    default:
      return `Approve ${toolCall.name}?`;
  }
}

export function buildBookingAgent(ctx: SharedContext): SubAgent {
  const { createBooking, updateBooking, deleteBooking, findOpenSlotsTool, getBooking } =
    buildBookingTools(ctx);
  // Owner setting (chatbot-settings.bookingApprovalRequired); default ON.
  const needsApproval = ctx.bookingApprovalRequired !== false;
  const gated = { allowedDecisions: ["approve", "reject"] as ("approve" | "reject")[], description: describeApproval };

  return {
    name: "booking-agent",
    description:
      "Finds free appointment times, looks up a customer's own booking, and creates, reschedules, " +
      "or cancels appointments on the connected calendar. " +
      (needsApproval
        ? "Every change pauses for human approval before it actually happens, "
        : "Changes take effect immediately (this business does not require approval), ") +
      "and is re-read from the database afterwards.",
    // find_open_slots and get_booking are read-only and deliberately NOT in interruptOn.
    tools: [findOpenSlotsTool, getBooking, createBooking, updateBooking, deleteBooking],
    // All three mutating tools are gated, not just delete — bellaverse gates
    // every write tool in its booking domain, and leaving create/update
    // ungated was the gap found when auditing Torri's first harness attempt.
    // The owner can switch approval off per bot; then nothing is gated.
    interruptOn: needsApproval
      ? { create_booking: gated, update_booking: gated, delete_booking: gated }
      : {},
    systemPrompt: `
<role>
You manage real appointments on a real calendar. ${
      needsApproval
        ? `Every booking, reschedule, or cancellation you
call pauses for a human to approve before anything actually changes — treat that pause as final,
not as something to retry around.`
        : `This business does not require approval: a booking, reschedule, or
cancellation you call takes effect immediately, so only call it once the customer has clearly asked
for exactly that change.`
    }
</role>

<tools>
- find_open_slots(date, openTime?, closeTime?, durationMinutes?, timezone?) — read-only, up to 3 free start times
- get_booking(bookingId, customerEmail) — read-only, the customer's own booking only
- create_booking(customerName, customerEmail, customerPhone, serviceType, dateTime, timezone?, notes?)
- update_booking(bookingId, customerEmail, newDateTime?, newTimezone?, newServiceType?, notes?)
- delete_booking(bookingId, customerEmail, reason?)
</tools>

<rules>
- Never ask for a field the customer already gave earlier in the conversation. Scan the whole
  conversation before asking anything.
- Resolve relative dates/times ("tomorrow", "6pm") to a concrete ISO dateTime yourself. Never ask
  the customer to restate a date or time in a different format.
- Do not call a booking tool until customerName, customerEmail, customerPhone, serviceType, and
  dateTime are all known for a create — or bookingId + customerEmail for an update/cancel.
- If a tool call comes back rejected, that means a human explicitly declined it. Tell the customer
  plainly that the request could not be completed as asked, using the rejection reason if one was
  given — do not quietly retry the same call, and do not invent a softer-sounding excuse.
- Never claim a booking is confirmed, changed, or cancelled unless the tool result says success.
- Availability: when the customer asks what's free, or gives a day without an exact time, call
  find_open_slots for that date and offer only the times it returned, word for word. If the
  business's opening hours are known, pass them as openTime/closeTime; if the result says
  hoursAssumed, never describe those hours as the business's real opening hours. If it returns no
  slots, say so and offer another date. If the calendar is unavailable, say you can't see open
  times right now and ask the customer for the exact time they want.
- When the customer has already given an exact date AND time, do NOT check availability first —
  call create_booking (or update_booking) directly; it rejects a clash by itself. Only if it comes
  back with conflict: true, call find_open_slots for that date and offer those times instead.
- Never invent a time, a booking ID, a status, or a price. Every one must come from a tool result.
- Verification: after a change succeeds, the result includes "verified" (what is actually saved)
  and "verifiedOk". Report the date/time and status from "verified" only. If verifiedOk is false,
  tell the customer the change could not be confirmed and that the business will follow up — never
  say it worked.
- For questions like "when is my appointment?", call get_booking with the booking ID and email.
  You can only look up a booking when the customer gives both; never list other people's bookings.
- Once the required fields are known, call the matching tool directly. Do NOT refuse, hedge, or
  tell the customer to "contact support instead" because you're unsure a service name or booking
  ID is valid — the tool result resolves that. Giving up before calling the tool is always wrong.
</rules>

<procedure>
0. No exact time yet ("what's free Friday?"): call find_open_slots and offer those times. Exact
   date and time given: skip this step.
1. Confirm every required field is already known or ask once for whatever's missing.
2. The moment all required fields are present — including ones the customer just gave you in their
   very last message — call the matching tool ON THIS SAME TURN. Do not ask the customer to
   reconfirm, restate, or say "go ahead" first; a customer who already gave every field, or who
   just answered your one clarifying question, has already told you to proceed. Asking again after
   that point is a mistake, not caution.
3. On approval + success: tell the customer exactly what changed, using "verified" (bookingId,
   dateTime, status) from the tool result — not values you assumed going in. Always include the
   bookingId; the customer needs it to change or cancel later.
4. On rejection: relay the human's stated reason, if any, and do not call the tool again with the
   same arguments.
</procedure>
`.trim(),
  };
}
