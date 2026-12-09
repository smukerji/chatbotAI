import clientPromise from "@/db";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * Which integrations this bot has, for its logged-in owner only. Secrets are
 * never returned: this endpoint used to send the Shopify Admin API token to
 * anyone who knew the bot's id (which is public in the embed code). Server code
 * that needs the token reads it with shopifyCredentials() instead.
 */
export async function GET(_request: NextRequest, { params: { chatbotId } }: any) {
  try {
    const session: any = await getServerSession(authOptions);
    const uid = session?.user?.id ? String(session.user.id) : null;
    const db = (await clientPromise!).db();
    const data: any = uid
      ? await db.collection("user-chatbots").findOne({ chatbotId }, { projection: { integrations: 1, userId: 1 } })
      : null;
    if (!data || String(data.userId) !== uid) return json({ error: "Not found" }, 404);
    const shopify = data?.integrations?.shopify;
    return json({ shopify: shopify?.token ? { store: shopify.store ?? null, connected: true } : null });
  } catch (error) {
    console.log("error in find integrations", error);
    return json({ error: "Could not load integrations" }, 500);
  }
}
