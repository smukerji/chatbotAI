import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

/** Read-only Shopify lookups — same /api/integrations/shopify/* routes the legacy loop calls. */
export function buildCommerceTools(ctx: SharedContext) {
  const findProduct = tool(
    async ({ query }: { query: string }) => {
      const r = await fetch(`${BASE}api/integrations/shopify/products`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product_name: query, chatbotId: ctx.chatbotId }),
      });
      if (!r.ok) return JSON.stringify({ success: false, message: "Shopify lookup failed" });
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
      if (!r.ok) return JSON.stringify({ success: false, message: "Products lookup failed" });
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
      if (!r.ok) return JSON.stringify({ success: false, message: "Order lookup failed" });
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
