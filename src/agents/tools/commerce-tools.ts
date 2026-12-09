import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";
import { isShopifyAuthError } from "../rules";
import { markShopifyAuthFailed } from "@/app/_helpers/server/shopify";

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

const STORE_DISCONNECTED =
  "The store connection is broken: Shopify no longer accepts this business's access token, so products, " +
  "prices, stock and orders cannot be checked. Tell the customer you can't check the store right now (do not " +
  "say to try again later), offer to answer from the business's other information or pass the question to the " +
  "team, and never guess products or prices.";

/** Turn a failed store call into a message the agent can act on; mark the store broken on an auth failure. */
async function storeFailure(ctx: SharedContext, r: Response, fallback: string): Promise<string> {
  const body = await r.text().catch(() => "");
  if (isShopifyAuthError(body)) {
    await markShopifyAuthFailed(ctx.chatbotId, body).catch(() => undefined);
    return JSON.stringify({ success: false, message: STORE_DISCONNECTED });
  }
  return JSON.stringify({ success: false, message: fallback });
}

/** Read-only Shopify lookups — same /api/integrations/shopify/* routes the legacy loop calls. */
export function buildCommerceTools(ctx: SharedContext) {
  const findProduct = tool(
    async ({ query }: { query: string }) => {
      const r = await fetch(`${BASE}api/integrations/shopify/products`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product_name: query, chatbotId: ctx.chatbotId }),
      });
      if (!r.ok) return storeFailure(ctx, r, "Shopify lookup failed");
      return JSON.stringify({ success: true, data: await r.json() });
    },
    {
      name: "find_product",
      description: "Find a product in the connected Shopify store by name.",
      schema: z.object({ query: z.string() }),
    }
  );

  const getProducts = tool(
    async () => {
      const r = await fetch(`${BASE}api/integrations/shopify/products?chatbotId=${ctx.chatbotId}`);
      if (!r.ok) return storeFailure(ctx, r, "Products lookup failed");
      return JSON.stringify({ success: true, data: await r.json() });
    },
    {
      name: "get_products",
      description: "List all products in the connected Shopify store.",
      schema: z.object({}),
    }
  );

  const getCustomerOrders = tool(
    async ({ email }: { email: string }) => {
      const r = await fetch(`${BASE}api/integrations/shopify/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, chatbotId: ctx.chatbotId }),
      });
      if (!r.ok) return storeFailure(ctx, r, "Order lookup failed");
      return JSON.stringify({ success: true, data: await r.json() });
    },
    {
      name: "get_customer_orders",
      description: "Look up a customer's past orders in the connected Shopify store by their email.",
      schema: z.object({ email: z.string() }),
    }
  );

  return [findProduct, getProducts, getCustomerOrders];
}
