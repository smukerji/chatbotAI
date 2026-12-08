/**
 * Pure, dependency-free rules the agent harness relies on. Kept in one file
 * with NO imports so they can be unit-tested offline (no database, no AI):
 *   node --experimental-strip-types --test scripts/agent-rules.test.ts
 */

export const digitsOnly = (v: string) => v.replace(/\D/g, "");

/** Phone match tolerant of formatting: "+1 555 000 1111" == "15550001111". */
export function phoneVariants(phone: string): string[] {
  const d = digitsOnly(phone);
  if (d.length < 6) return [phone];
  return Array.from(new Set([phone, d, `+${d}`]));
}

/** A WhatsApp phoneKey is digits only (from the sender JID). Anything else is not a phone. */
export function asVerifiedPhone(v?: string | null): string | undefined {
  if (!v) return undefined;
  const d = digitsOnly(v);
  return d.length >= 7 && d.length <= 15 && d === v.replace(/^\+/, "") ? d : undefined;
}

/**
 * Contact details clearly present in a customer message. Email always; phone
 * only when written with a leading "+" — bare digit runs are too easily order
 * numbers or booking references.
 */
export function findContactInText(text: string): { email?: string; phone?: string } {
  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
  const phone = text.match(/\+\d[\d\s().-]{6,18}\d/)?.[0]?.trim();
  return { ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
}

/** Human-readable lines for a paused approval request (deepagents HITL shape). */
export function describeApprovalRequest(request: any): string[] {
  const reqs = request?.actionRequests ?? request?.action_requests ?? [];
  const out: string[] = [];
  for (const r of Array.isArray(reqs) ? reqs : []) {
    if (r?.description) out.push(String(r.description));
    else if (r?.name) out.push(`${r.name} ${JSON.stringify(r.args ?? {})}`);
  }
  return out.length ? out : ["a booking change"];
}

/** Short, safe readout of a tool result for the dashboard's step timeline. */
export function summarizeToolResult(output: any): { ok: boolean; note?: string } {
  const raw = typeof output === "string" ? output : output?.content ?? output?.kwargs?.content ?? "";
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object") {
      if (j.success === false || j.error) return { ok: false, note: String(j.error ?? j.message ?? "failed").slice(0, 80) };
      if (j.conflict) return { ok: true, note: "time already taken" };
      if (j.calendarUnavailable) return { ok: true, note: "calendar not connected" };
      if (Array.isArray(j.slots)) return { ok: true, note: `${j.slots.length} open slot(s)` };
      if (j.verifiedOk === true) return { ok: true, note: `verified saved${j.verified?.bookingId ? ` · ${j.verified.bookingId}` : ""}` };
      if (j.verifiedOk === false) return { ok: false, note: "could not verify the save" };
      if (j.returningCustomer) return { ok: true, note: "returning customer" };
      if (j.lead === null) return { ok: true, note: "nothing on file" };
    }
  } catch {
    /* not JSON — plain text result */
  }
  return { ok: true };
}

/** Which lead fields an Undo would restore, or why it must refuse. */
export function planLeadUndo(
  change: { kind: "created" | "updated"; before: Record<string, any> | null; after: Record<string, any> },
  current: Record<string, any>
): { action: "delete" } | { action: "restore"; $set: Record<string, any>; $unset: Record<string, ""> } | { action: "refuse" } {
  const get = (path: string) => path.split(".").reduce((v: any, k) => (v == null ? undefined : v[k]), current);
  const changedSince = Object.entries(change.after ?? {}).some(
    ([path, value]) => path !== "threadId" && get(path) !== value
  );
  if (changedSince) return { action: "refuse" };
  if (change.kind === "created") return { action: "delete" };
  const $set: Record<string, any> = {};
  const $unset: Record<string, ""> = {};
  for (const [path, value] of Object.entries(change.before ?? {})) {
    if (value === null || value === undefined) $unset[path] = "";
    else $set[path] = value;
  }
  return { action: "restore", $set, $unset };
}
