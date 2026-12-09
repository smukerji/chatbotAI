import { NextRequest, NextResponse } from "next/server";
import { ownerOf } from "@/app/api/agents/_lib/owner";
import { EngineRequestError, NOT_LINKED, engineWhatsApp } from "@/agents/engine-client";
import { registerBotOnEngine } from "@/agents/engine-link";

export const runtime = "nodejs";

/**
 * Official WhatsApp connection for one bot, via Meta Embedded Signup.
 *   GET    ?chatbotId=                      -> current number (no secrets)
 *   POST   { chatbotId, code, wabaId?, phoneNumberId?, businessId? }
 *          finishes signup: the engine swaps the one-time code for the business's
 *          token server-side, subscribes, registers the number and stores it encrypted
 *   DELETE ?chatbotId=                      -> disconnect
 * Only the logged-in owner of the bot may call any of these.
 * A bot that isn't on the agent engine yet is set up there on connect (POST).
 */

const META_ID = /^\d{5,25}$/;

/** The page that opened Meta's popup, if it is on this site; otherwise "". */
function samePageUrl(req: NextRequest, pageUrl: unknown): string {
  if (typeof pageUrl !== "string" || pageUrl.length > 2048) return "";
  try {
    const u = new URL(pageUrl);
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "";
    if (u.host !== host || !/^https?:$/.test(u.protocol)) return "";
    u.hash = "";
    return u.toString();
  } catch {
    return "";
  }
}

/** Our Meta callback page on this site (what the dialog used as redirect_uri), else "". */
function ownCallbackUrl(req: NextRequest, redirectUri: unknown): string {
  const url = samePageUrl(req, redirectUri);
  if (!url) return "";
  const u = new URL(url);
  return u.pathname === "/whatsapp/meta-callback" && !u.search ? url : "";
}

function fail(err: unknown) {
  if (err instanceof EngineRequestError) {
    return NextResponse.json({ error: err.message, step: err.step }, { status: err.status });
  }
  console.error("[api/whatsapp/embedded-signup] failed:", (err as any)?.message);
  return NextResponse.json({ error: "WhatsApp connection failed. Please try again." }, { status: 500 });
}

export async function GET(req: NextRequest) {
  const chatbotId = req.nextUrl.searchParams.get("chatbotId") ?? "";
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  try {
    return NextResponse.json(await engineWhatsApp(chatbotId, "GET"));
  } catch (err) {
    // Not on the engine yet: simply not connected; connecting sets it up.
    if (err instanceof EngineRequestError && err.step === NOT_LINKED) {
      return NextResponse.json({ connected: false });
    }
    // The page must still render when the engine is off: report "not connected".
    if (err instanceof EngineRequestError && (err.status === 409 || err.status === 503)) {
      return NextResponse.json({ connected: false, unavailable: err.message });
    }
    return fail(err);
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const { chatbotId, code, wabaId, phoneNumberId, businessId, pageUrl, redirectUri } = body ?? {};
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  if (typeof code !== "string" || !code || code.length > 2048) {
    return NextResponse.json({ error: "Missing signup code from Meta." }, { status: 400 });
  }
  // The ids are optional: if Meta's popup did not pass them to the page, the engine
  // finds them from what the customer granted in this signup.
  for (const id of [wabaId, phoneNumberId, businessId]) {
    if (id && !META_ID.test(String(id))) {
      return NextResponse.json({ error: "Invalid id from Meta." }, { status: 400 });
    }
  }
  const signup = () =>
    engineWhatsApp(chatbotId, "POST", {
      code,
      waba_id: wabaId ? String(wabaId) : "",
      phone_number_id: phoneNumberId ? String(phoneNumberId) : "",
      business_id: businessId ? String(businessId) : "",
      // Meta may tie the code to the page that opened its popup; only our own origin.
      page_url: samePageUrl(req, pageUrl),
      // The exact redirect_uri our own Meta dialog used; the code swap must repeat it.
      redirect_uri: ownCallbackUrl(req, redirectUri),
    });
  try {
    try {
      return NextResponse.json(await signup());
    } catch (err) {
      if (!(err instanceof EngineRequestError && err.step === NOT_LINKED)) throw err;
      // First channel on the engine for this bot: set its agent up, then finish signup.
      await registerBotOnEngine(chatbotId);
      return NextResponse.json(await signup());
    }
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(req: NextRequest) {
  const chatbotId = req.nextUrl.searchParams.get("chatbotId") ?? "";
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  try {
    return NextResponse.json(await engineWhatsApp(chatbotId, "DELETE"));
  } catch (err) {
    return fail(err);
  }
}
