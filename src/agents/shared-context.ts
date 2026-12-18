/**
 * Mutable context threaded through one turn's subagent calls. Kept as an
 * object (not bellaverse's prompt/task-description-text approach) because
 * Torri's harness builds and discards one agent per HTTP request — there's
 * no multi-domain plugin registry to keep decoupled from, so a plain object
 * is simpler here without losing anything bellaverse's approach buys them.
 */
export interface SharedContext {
  chatbotId: string;
  userId: string;
  threadId: string;
  channel?: "whatsapp" | "web" | "slack" | "telegram";
  lastProductId?: string;
  lastOrderId?: string;
  pendingBookingId?: string;
  lastBookingId?: string;
  /** Phone the CHANNEL vouches for (WhatsApp sender). Never a typed claim. */
  verifiedPhone?: string;
  /** Website widget only: a random id the widget keeps in this browser, so the engine
   *  can link this browser's earlier chats. Not proof of who is writing. */
  visitorId?: string;
  /** agent_lead_changes _id of this turn's lead save — lets the owner undo it. */
  lastLeadChangeId?: string;
  /** A save_lead call succeeded during this turn (set by the lead tools). */
  leadSavedThisTurn?: boolean;
  /** The customer's message this turn, word for word. Lead-agent reads it so contact
   *  details survive even when the orchestrator's task paraphrases them away. */
  customerMessage?: string;
  /** This bot's setting: do booking changes wait for owner approval? Default true. */
  bookingApprovalRequired?: boolean;
  /** user-chatbots.assistantType — picks the skill and, for research bots, open web search. */
  assistantType?: string;
}

export function createInitialContext(params: {
  chatbotId: string;
  userId: string;
  threadId: string;
  channel?: SharedContext["channel"];
  verifiedPhone?: string;
  visitorId?: string;
}): SharedContext {
  return {
    chatbotId: params.chatbotId,
    userId: params.userId,
    threadId: params.threadId,
    channel: params.channel,
    verifiedPhone: params.verifiedPhone,
    visitorId: params.visitorId,
  };
}
