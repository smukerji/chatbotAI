import { NextRequest, NextResponse } from "next/server";
import { callAgent } from "@/agents";
import clientPromise from "@/db";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { chatbotId, userId, threadId, userQuery, model, channel, baseInstruction } = body;

    if (!chatbotId || !userId || !threadId || !userQuery) {
      return NextResponse.json(
        { error: "chatbotId, userId, threadId and userQuery are required" },
        { status: 400 }
      );
    }

    // A channel-verified identity (the WhatsApp sender's number) is only
    // trusted from our own WhatsApp server, proven by a shared secret. This
    // route is public, so without the secret the claim is ignored — otherwise
    // anyone could read a customer's stored details by naming their number.
    const secret = process.env.AGENTS_INTERNAL_SECRET;
    const trusted = !!secret && req.headers.get("x-torri-internal") === secret;
    const knownContact =
      trusted && body?.knownContact?.phone ? { phone: String(body.knownContact.phone) } : undefined;

    // The bot's own saved model and temperature, not the caller's: this route
    // is public, and a model named in the body would let anyone run someone
    // else's bot, or a made-up bot id, on any gateway model. The body's model
    // is only used for a bot with no settings saved, and only when it comes
    // from our own WhatsApp server; otherwise such a bot gets the default.
    const settings = await (await clientPromise)
      .db()
      .collection("chatbot-settings")
      .findOne({ chatbotId }, { projection: { model: 1, temperature: 1 } });

    const result = await callAgent({
      chatbotId,
      userId,
      threadId,
      userQuery,
      model: settings ? settings.model : trusted ? model : undefined,
      temperature: settings?.temperature,
      channel,
      baseInstruction,
      knownContact,
    });
    return NextResponse.json(result);
  } catch (err: any) {
    console.error("[api/agents/reply] failed:", err);
    return NextResponse.json({ error: err.message || "agent call failed" }, { status: 500 });
  }
}
