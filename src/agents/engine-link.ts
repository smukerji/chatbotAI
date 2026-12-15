import clientPromise from "@/db";
import { bookingApprovalRequired } from "./conversation-control";
import { engineEnabled, engineRegisterBot } from "./engine-client";

/**
 * After the owner changes something the engine keeps a copy of (name, instructions,
 * booking approval, Shopify), push it to the engine. Never fails the owner's save:
 * if the engine is off or unreachable this only logs, and the bot is registered
 * again from fresh settings on its next "not linked" message anyway.
 */
export async function syncBotOnEngine(chatbotId: string | null | undefined): Promise<void> {
  if (!chatbotId || !engineEnabled()) return;
  try {
    await registerBotOnEngine(chatbotId);
  } catch (err) {
    console.warn(`[engine] settings sync failed for ${chatbotId}: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Set this bot up on the agent engine from its saved settings: business name,
 * the owner's instructions, whether bookings need approval, and whether a
 * working Shopify store is connected. Called when the owner connects a channel
 * the engine runs (WhatsApp); safe to call again — it updates in place.
 */
export async function registerBotOnEngine(chatbotId: string): Promise<void> {
  const db = (await clientPromise).db();
  const [bot, settings, bookingApproval] = await Promise.all([
    db
      .collection("user-chatbots")
      .findOne(
        { chatbotId },
        { projection: { chatbotName: 1, "integrations.shopify.token": 1, "integrations.shopify.status": 1 } }
      ),
    db
      .collection("chatbot-settings")
      .findOne({ chatbotId }, { projection: { instruction: 1, chatbotDisplayName: 1, bookingTimezone: 1 } }),
    bookingApprovalRequired(chatbotId),
  ]);
  const shopify = bot?.integrations?.shopify;
  await engineRegisterBot(chatbotId, {
    businessName: String(settings?.chatbotDisplayName || bot?.chatbotName || "").trim(),
    instructions: typeof settings?.instruction === "string" ? settings.instruction : "",
    bookingApproval,
    commerce: !!shopify?.token && shopify?.status !== "auth_failed",
    timezone: typeof settings?.bookingTimezone === "string" ? settings.bookingTimezone : "",
  });
}
