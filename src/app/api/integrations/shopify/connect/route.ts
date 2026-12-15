import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/db";
import { ownerOf } from "@/app/api/agents/_lib/owner";
import { normalizeShopDomain, verifyShopify } from "@/app/_helpers/server/shopify";
import { syncBotOnEngine } from "@/agents/engine-link";

export const runtime = "nodejs";

/**
 * Connect or reconnect a bot's Shopify store. Owner only. The token is checked
 * with Shopify before it is saved, and saving clears an earlier "auth_failed"
 * mark, so the agent offers store lookups again on the next message.
 *
 * Before this, the token could only be entered once, while creating the bot:
 * a revoked or expired token left the store bot broken with no way to fix it.
 */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const chatbotId = typeof body?.chatbotId === "string" ? body.chatbotId : "";
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  const store = normalizeShopDomain(typeof body?.store === "string" ? body.store : "");

  if (!(await ownerOf(chatbotId))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (!store || !token) {
    return NextResponse.json(
      { error: "Enter your store address (e.g. my-shop.myshopify.com) and an Admin API access token." },
      { status: 400 }
    );
  }

  let shopName: string;
  try {
    shopName = await verifyShopify(store, token);
  } catch (err) {
    return NextResponse.json(
      { error: `Shopify did not accept this store and token: ${(err as Error).message}` },
      { status: 400 }
    );
  }

  const db = (await clientPromise).db();
  await db.collection("user-chatbots").updateOne(
    { chatbotId },
    {
      $set: {
        "integrations.shopify": { store, token, status: "connected", connectedAt: new Date(), shopName },
      },
    }
  );
  await syncBotOnEngine(chatbotId);
  return NextResponse.json({ connected: true, store, shopName });
}
