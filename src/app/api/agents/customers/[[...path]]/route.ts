import { NextRequest, NextResponse } from "next/server";
import { engineCustomers } from "@/agents/engine-client";
import { ownerOf } from "../../_lib/owner";

export const runtime = "nodejs";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

const ID = "[A-Za-z0-9_-]{1,64}";
/** The only engine customer calls the dashboard may make, per method. */
const ALLOWED: Record<Method, RegExp[]> = {
  GET: [new RegExp(`^$`), new RegExp(`^${ID}$`)],
  PATCH: [new RegExp(`^${ID}$`), new RegExp(`^${ID}/notes/${ID}$`)],
  POST: [
    new RegExp(`^${ID}/notes$`),
    new RegExp(`^${ID}/open-items/${ID}/resolve$`),
    new RegExp(`^merges/${ID}/undo$`),
  ],
  DELETE: [new RegExp(`^${ID}$`), new RegExp(`^${ID}/notes/${ID}$`), new RegExp(`^${ID}/identities/${ID}$`)],
};
/** Query parameters passed through to the engine. */
const QUERY_KEYS = ["q", "limit", "offset", "erase_conversations"];

/**
 * /api/agents/customers/<path>?chatbotId=
 * The bot owner's customer memory: list, open, edit, add or remove notes,
 * remove a wrong contact detail, undo a wrong merge, forget a customer.
 * Relays to the agent engine after checking the signed-in user owns the bot.
 */
async function relay(req: NextRequest, method: Method, params: { path?: string[] }) {
  const chatbotId = req.nextUrl.searchParams.get("chatbotId");
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const path = (params.path ?? []).join("/");
  if (!ALLOWED[method].some((re) => re.test(path))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const query = new URLSearchParams();
  for (const k of QUERY_KEYS) {
    const v = req.nextUrl.searchParams.get(k);
    if (v !== null) query.set(k, v.slice(0, 120));
  }
  let body: unknown;
  if (method === "POST" || method === "PATCH") {
    body = await req.json().catch(() => ({}));
  }
  const { status, data } = await engineCustomers(chatbotId!, method, path, query, body);
  if (status === 204) return new NextResponse(null, { status: 204 });
  return NextResponse.json(data ?? {}, { status });
}

type Ctx = { params: { path?: string[] } };
export const GET = (req: NextRequest, { params }: Ctx) => relay(req, "GET", params);
export const POST = (req: NextRequest, { params }: Ctx) => relay(req, "POST", params);
export const PATCH = (req: NextRequest, { params }: Ctx) => relay(req, "PATCH", params);
export const DELETE = (req: NextRequest, { params }: Ctx) => relay(req, "DELETE", params);
