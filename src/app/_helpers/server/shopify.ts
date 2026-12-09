import clientPromise from "@/db";

export type ShopifyCredentials = { store: string; token: string };

/**
 * The bot's Shopify store and Admin API token, read straight from the database.
 * Server-only: the token must never be sent to a browser. (The Shopify routes
 * used to fetch it over HTTP from an endpoint anyone could call.)
 */
export async function shopifyCredentials(chatbotId: string | null | undefined): Promise<ShopifyCredentials | null> {
  if (!chatbotId) return null;
  const db = (await clientPromise!).db();
  const bot = await db
    .collection("user-chatbots")
    .findOne({ chatbotId }, { projection: { "integrations.shopify": 1 } });
  const store = bot?.integrations?.shopify?.store;
  const token = bot?.integrations?.shopify?.token;
  return typeof store === "string" && store && typeof token === "string" && token ? { store, token } : null;
}
