/**
 * Tool API for the Torri agent engine (torri-v2).
 *
 * Torri is one app: this Next.js app owns all business data (knowledge base,
 * bookings, leads, Shopify). The engine runs the agents and calls back here to
 * act on that data. These endpoints run the SAME LangChain tools the in-app
 * harness uses (src/agents/tools/*), so booking rules, read-back verification
 * and lead merging live in exactly one place.
 *
 * Server-to-server only: every call must carry `Authorization: Bearer
 * <TORRI_ENGINE_API_KEY>` (the same value as the engine's APP_ENGINE_API_KEY).
 */
import { timingSafeEqual } from "crypto";
import type { StructuredToolInterface } from "@langchain/core/tools";
import clientPromise from "@/db";
import { createInitialContext, type SharedContext } from "@/agents/shared-context";
import { buildBookingTools } from "@/agents/tools/booking-tools";
import { buildCommerceTools } from "@/agents/tools/commerce-tools";
import { buildKnowledgeTools } from "@/agents/tools/knowledge-tools";
import { buildGraphTool } from "@/agents/tools/graph-tool";
import { buildLeadTools } from "@/agents/tools/lead-tools";
import { buildEmailCodeTools } from "@/agents/tools/email-code-tools";

/** Tools the engine may call. Anything else is refused, even if it exists in-app. */
export const ENGINE_TOOL_NAMES = [
  "search_knowledge_base",
  // Every row of the tables in the bot's documents, for counts and rankings
  // the search's top passages cannot cover.
  "knowledge_graph",
  "find_open_slots",
  "create_booking",
  "update_booking",
  "delete_booking",
  "get_booking",
  "save_lead",
  "get_lead",
  "find_product",
  "get_products",
  "get_customer_orders",
  "send_email_code",
  "verify_email_code",
] as const;

export function engineAuthorized(authHeader: string | null): boolean {
  const expected = process.env.TORRI_ENGINE_API_KEY || "";
  if (!expected || !authHeader?.startsWith("Bearer ")) return false;
  const given = Buffer.from(authHeader.slice(7));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function buildEngineTools(ctx: SharedContext): Map<string, StructuredToolInterface> {
  const all = [
    ...buildKnowledgeTools(ctx),
    buildGraphTool(ctx),
    ...Object.values(buildBookingTools(ctx)),
    ...buildLeadTools(ctx),
    ...buildCommerceTools(ctx),
    ...buildEmailCodeTools(ctx),
  ] as StructuredToolInterface[];
  const allowed = new Set<string>(ENGINE_TOOL_NAMES);
  return new Map(all.filter((t) => allowed.has(t.name)).map((t) => [t.name, t]));
}

/** The bot's owner — tools scope Mongo reads/writes by chatbotId + userId. */
export async function ownerOfBot(chatbotId: string): Promise<string | null> {
  const db = (await clientPromise!).db();
  const bot = await db
    .collection("user-chatbots")
    .findOne({ chatbotId }, { projection: { userId: 1 } });
  return bot?.userId ? String(bot.userId) : null;
}

export async function engineContext(body: {
  chatbotId: string;
  threadId: string;
  channel?: string;
  verifiedPhone?: string;
}): Promise<SharedContext | null> {
  const userId = await ownerOfBot(body.chatbotId);
  if (!userId) return null;
  const channel = (["whatsapp", "web", "slack", "telegram"] as const).find((c) => c === body.channel);
  return createInitialContext({
    chatbotId: body.chatbotId,
    userId,
    threadId: body.threadId,
    channel,
    // Only the engine (authenticated above) can vouch for a channel identity.
    verifiedPhone: body.verifiedPhone || undefined,
  });
}
