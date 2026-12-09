import clientPromise from "@/db";
import { isShopifyAuthError, normalizeShopDomain } from "@/agents/rules";

export { isShopifyAuthError, normalizeShopDomain };

export type ShopifyCredentials = { store: string; token: string };

/**
 * The bot's Shopify store and Admin API token, read straight from the database.
 * Server-only: the token must never be sent to a browser. (The Shopify routes
 * used to fetch it over HTTP from an endpoint anyone could call.)
 */
export async function shopifyCredentials(chatbotId: string | null | undefined): Promise<ShopifyCredentials | null> {
  if (!chatbotId) return null;
  const db = (await clientPromise).db();
  const bot = await db
    .collection("user-chatbots")
    .findOne({ chatbotId }, { projection: { "integrations.shopify": 1 } });
  const store = bot?.integrations?.shopify?.store;
  const token = bot?.integrations?.shopify?.token;
  return typeof store === "string" && store && typeof token === "string" && token ? { store, token } : null;
}

/** Record that Shopify rejected the saved token, so the agent stops offering store lookups until reconnected. */
export async function markShopifyAuthFailed(chatbotId: string, detail: string): Promise<void> {
  const db = (await clientPromise).db();
  await db.collection("user-chatbots").updateOne(
    { chatbotId, "integrations.shopify.token": { $exists: true } },
    {
      $set: {
        "integrations.shopify.status": "auth_failed",
        "integrations.shopify.statusAt": new Date(),
        "integrations.shopify.lastError": detail.slice(0, 300),
      },
    }
  );
}

/** Ask Shopify who the token belongs to. Returns the shop name, or throws with Shopify's reason. */
export async function verifyShopify(store: string, token: string): Promise<string> {
  const r = await fetch(`https://${store}/admin/api/2024-10/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query: "{ shop { name } }" }),
    signal: AbortSignal.timeout(15_000),
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok || body?.errors) {
    throw new Error(
      typeof body?.errors === "string" ? body.errors : body?.errors?.[0]?.message || `Shopify returned HTTP ${r.status}`
    );
  }
  return String(body?.data?.shop?.name ?? store);
}
