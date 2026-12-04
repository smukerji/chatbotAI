import { NextRequest, NextResponse } from "next/server";
import { callAgent } from "@/agents";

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

    const result = await callAgent({
      chatbotId,
      userId,
      threadId,
      userQuery,
      model,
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
