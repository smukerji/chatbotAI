/**
 * Plain-language summary of an action waiting for the owner's approval, built from the
 * tool name and its arguments. The agent framework's own description ("Tool execution
 * requires approval / Tool: create_booking / Args: {...}") is never shown to owners.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2026-12-20T14:00:00" -> "Sun 20 Dec 2026, 2:00 pm" (read as the business's local time). */
export function friendlyDateTime(value: unknown): string {
  if (typeof value !== "string") return "";
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return value;
  const [, y, mo, d, h, mi] = m;
  const day = new Date(Date.UTC(+y, +mo - 1, +d)).getUTCDay();
  let out = `${DAYS[day]} ${+d} ${MONTHS[+mo - 1]} ${y}`;
  if (h !== undefined) {
    const hour = +h % 12 || 12;
    out += `, ${hour}:${mi} ${+h < 12 ? "am" : "pm"}`;
  }
  return out;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));

export type ApprovalSummary = { title: string; details: string[] };

export function describeAction(name?: string, args?: Record<string, unknown>): ApprovalSummary {
  const a = args ?? {};
  const who = str(a.customerName);
  const contact = [str(a.customerPhone), str(a.customerEmail)].filter(Boolean).join(" · ");
  switch (name) {
    case "create_booking": {
      const what = str(a.serviceType) || "an appointment";
      const when = friendlyDateTime(a.dateTime);
      return {
        title: `Book ${what}${who ? ` for ${who}` : ""}${when ? ` on ${when}` : ""}`,
        details: [contact, str(a.notes) && `Note: ${str(a.notes)}`].filter(Boolean),
      };
    }
    case "update_booking": {
      const changes = [
        a.newDateTime && `move it to ${friendlyDateTime(a.newDateTime)}`,
        a.newServiceType && `change the service to ${str(a.newServiceType)}`,
      ].filter(Boolean);
      return {
        title: `Change booking ${str(a.bookingId)}${changes.length ? `: ${changes.join(" and ")}` : ""}`,
        details: [str(a.customerEmail), str(a.notes) && `Note: ${str(a.notes)}`].filter(Boolean),
      };
    }
    case "delete_booking":
      return {
        title: `Cancel booking ${str(a.bookingId)}`,
        details: [str(a.customerEmail), str(a.reason) && `Reason: ${str(a.reason)}`].filter(Boolean),
      };
    default: {
      const label = (name || "an action").replace(/_/g, " ");
      const details = Object.entries(a)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .slice(0, 6)
        .map(([k, v]) => `${k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
      return { title: `Run ${label}`, details };
    }
  }
}
