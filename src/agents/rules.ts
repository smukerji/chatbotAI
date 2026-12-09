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

/** Comparison operators the spreadsheet query tool accepts. Anything else ($where, $function, $expr...) is refused. */
const TABLE_FIELD_OPS = new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$regex", "$options", "$exists"]);
const TABLE_LOGIC_OPS = new Set(["$and", "$or"]);

/**
 * Checks a filter the agent wrote for one of the bot's uploaded spreadsheets.
 * Only the table's own columns and plain comparisons are allowed, so the model
 * cannot run code in the database or reach fields that aren't spreadsheet data.
 */
export function sanitizeTableFilter(
  filter: unknown,
  columns: string[],
  depth = 0
): { ok: true; filter: Record<string, unknown> } | { ok: false; error: string } {
  if (filter === undefined || filter === null) return { ok: true, filter: {} };
  if (typeof filter !== "object" || Array.isArray(filter)) return { ok: false, error: "filter must be an object" };
  if (depth > 4) return { ok: false, error: "filter is nested too deeply" };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (TABLE_LOGIC_OPS.has(key)) {
      if (!Array.isArray(value) || !value.length || value.length > 10) {
        return { ok: false, error: `${key} needs a list of 1-10 conditions` };
      }
      const parts: Record<string, unknown>[] = [];
      for (const part of value) {
        const r = sanitizeTableFilter(part, columns, depth + 1);
        if (!r.ok) return r;
        parts.push(r.filter);
      }
      out[key] = parts;
      continue;
    }
    if (key.startsWith("$")) return { ok: false, error: `operator ${key} is not allowed` };
    if (!columns.includes(key)) return { ok: false, error: `unknown column "${key}". Columns: ${columns.join(", ")}` };
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const cond: Record<string, unknown> = {};
      for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
        if (!TABLE_FIELD_OPS.has(op)) return { ok: false, error: `operator ${op} is not allowed` };
        if (op === "$regex") {
          if (typeof operand !== "string" || operand.length > 100) return { ok: false, error: "$regex must be a short string" };
        } else if (op === "$options") {
          if (typeof operand !== "string" || !/^[imx]{0,3}$/.test(operand)) return { ok: false, error: "$options may only use i, m, x" };
        } else if (op === "$in" || op === "$nin") {
          if (!Array.isArray(operand) || operand.length > 50 || operand.some((v) => v !== null && typeof v === "object")) {
            return { ok: false, error: `${op} needs a list of plain values` };
          }
        } else if (operand !== null && typeof operand === "object") {
          return { ok: false, error: `${op} needs a plain value` };
        }
        cond[op] = operand;
      }
      out[key] = cond;
    } else if (Array.isArray(value)) {
      return { ok: false, error: `use {"$in": [...]} to match a list for "${key}"` };
    } else {
      out[key] = value;
    }
  }
  return { ok: true, filter: out };
}

/** True when a Shopify error means the saved token is no longer accepted (revoked, uninstalled, wrong). */
export function isShopifyAuthError(detail: unknown): boolean {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail ?? "");
  return /invalid api key|access token|unrecognized login|wrong password|\b401\b|unauthori[sz]ed|\[API\] Invalid/i.test(text);
}

/** "https://My-Shop.myshopify.com/admin" -> "my-shop.myshopify.com"; null if it isn't a store domain. */
export function normalizeShopDomain(input: string): string | null {
  const host = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split(/[/?#]/)[0];
  return /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}
