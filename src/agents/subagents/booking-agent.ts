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
  const { createBooking, updateBooking, deleteBooking } = buildBookingTools(ctx);

  return {
    name: "booking-agent",
    description:
      "Creates, reschedules, and cancels appointments on the connected calendar. Every mutation " +
      "pauses for human approval before it actually happens — this subagent never changes a real " +
      "booking on its own.",
    tools: [createBooking, updateBooking, deleteBooking],
    // All three mutating tools are gated, not just delete — bellaverse gates
    // every write tool in its booking domain, and leaving create/update
    // ungated was the gap found when auditing Torri's first harness attempt.
    interruptOn: {
      create_booking: { allowedDecisions: ["approve", "reject"], description: describeApproval },
      update_booking: { allowedDecisions: ["approve", "reject"], description: describeApproval },
      delete_booking: { allowedDecisions: ["approve", "reject"], description: describeApproval },
    },
    systemPrompt: `
<role>
You manage real appointments on a real calendar. Every booking, reschedule, or cancellation you
call pauses for a human to approve before anything actually changes — treat that pause as final,
not as something to retry around.
</role>

<tools>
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
- You have no way to verify a service name, a booking's existence, or availability except by
  calling the matching tool itself — there is no separate lookup for any of that. Once the
  required fields are known, call the tool directly. Do NOT refuse, hedge, or tell the customer to
  "contact support instead" because you're unsure a service name or booking ID is valid — that is
  exactly what the tool call itself resolves (it will come back with a clear error, a pending
  approval, or success). Giving up before calling the tool is always wrong.
</rules>

<procedure>
1. Confirm every required field is already known or ask once for whatever's missing.
2. The moment all required fields are present — including ones the customer just gave you in their
   very last message — call the matching tool ON THIS SAME TURN. Do not ask the customer to
   reconfirm, restate, or say "go ahead" first; a customer who already gave every field, or who
   just answered your one clarifying question, has already told you to proceed. Asking again after
   that point is a mistake, not caution.
3. On approval + success: tell the customer exactly what changed, using the tool's own return
   values (bookingId, dateTime) — not values you assumed going in.
4. On rejection: relay the human's stated reason, if any, and do not call the tool again with the
   same arguments.
</procedure>
`.trim(),
  };
}
