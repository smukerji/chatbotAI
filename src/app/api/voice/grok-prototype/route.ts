import { NextResponse } from "next/server";
import clientPromise from "@/db";
import { currentUserId } from "@/app/_helpers/server/currentUser";
import { clientIp } from "@/voice/voice-access";
import { overVoiceStartLimit } from "@/voice/server/start-rate-limit";
import {
  GROK_API_BASE,
  GROK_DEFAULT_VOICE,
  GROK_MODEL,
  GROK_PCM_RATES,
  grokHistoryItems,
  grokSessionUpdate,
} from "@/voice/grok-prototype-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const fail = (status: number, error: string) => NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * PROTOTYPE (throwaway, branch prototype/grok-voice).
 *
 * POST /api/voice/grok-prototype { chatbotId, history?, voice?, inputRate }
 *   -> { url, secret, setup: [events to send once connected] }
 *
 * Gets a short-lived xAI client secret so the browser can open Grok's
 * realtime WebSocket itself, plus the session.update and history the browser
 * sends first. Owner only (the dashboard preview): the browser sends the
 * session config, so a visitor could rewrite it, which is one of the
 * questions this prototype is answering.
 */
export async function POST(request: Request) {
  const { chatbotId, history, voice, inputRate } = await request.json().catch(() => ({}));
  if (typeof chatbotId !== "string" || !chatbotId) return fail(400, "chatbotId is required");
  if (!GROK_PCM_RATES.includes(inputRate)) return fail(400, `unsupported input rate ${inputRate}`);

  if (await overVoiceStartLimit(clientIp(request.headers))) return fail(429, "too many voice-mode requests, wait a minute");

  const settings = await (await clientPromise!)
    .db()
    .collection("chatbot-settings")
    .findOne({ chatbotId }, { projection: { userId: 1, chatbotName: 1, chatbotDisplayName: 1 } });
  if (!settings) return fail(404, "This assistant wasn't found");
  const me = await currentUserId();
  if (!me || String(settings.userId) !== me) return fail(403, "Grok voice prototype is for the bot's owner only");

  const apiKey = process.env.XAI_API_KEY || "";
  if (!apiKey) return fail(503, "XAI_API_KEY isn't set");

  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${GROK_API_BASE}/v1/realtime/client_secrets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expires_after: { seconds: 300 } }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err: any) {
    console.error("[grok-prototype] client secret: xAI unreachable", err?.message ?? "");
    return fail(502, "xAI is unreachable");
  }
  const body: any = await res.json().catch(() => ({}));
  // The response shape isn't documented; log its keys (never the values) to learn it.
  console.log("[grok-prototype] client secret", res.status, `${Date.now() - started}ms`, "keys:", Object.keys(body ?? {}));
  if (!res.ok) {
    console.error("[grok-prototype] client secret refused", res.status, JSON.stringify(body).slice(0, 500));
    return fail(502, `xAI refused the client secret (${res.status})`);
  }
  const secret = body?.value ?? body?.client_secret?.value ?? body?.secret ?? body?.token;
  if (typeof secret !== "string") return fail(502, "xAI's client secret response had no token we recognise");

  const wsBase = GROK_API_BASE.replace(/^http/, "ws");
  return NextResponse.json(
    {
      url: `${wsBase}/v1/realtime?model=${encodeURIComponent(GROK_MODEL)}`,
      secret,
      setup: [
        grokSessionUpdate({
          botName: String(settings.chatbotDisplayName || settings.chatbotName || ""),
          voice: typeof voice === "string" && /^[\w-]{1,40}$/.test(voice) ? voice : GROK_DEFAULT_VOICE,
          inputRate,
        }),
        ...grokHistoryItems(history),
      ],
    },
    { headers: NO_STORE }
  );
}
