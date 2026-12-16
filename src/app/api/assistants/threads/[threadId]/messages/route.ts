import clientPromise from "@/db";
import { callAgent } from "@/agents";
import { callDemoAgent, demoPersona } from "@/agents/demo-agents";
import { countMessage, overMessageLimit } from "@/agents/usage";
import { replyEventStream, type ReplyFinal } from "@/agents/reply-stream";

export const runtime = "nodejs";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

/** Sends one whole reply as the SSE sequence ResponseStream.ts reads (see reply-stream.ts). */
function reply(text: string, final: ReplyFinal = {}): Response {
  return new Response(replyEventStream([text], final), { headers: SSE_HEADERS });
}

/**
 * POST /api/assistants/threads/[threadId]/messages
 *
 * Every web chat turn (embed, popup, dashboard "Try your assistant") runs on the
 * agent harness: callAgent() delegates to the knowledge / booking / commerce /
 * lead agents (or to the agent engine for bots linked to it), runs their tools
 * server-side, records the turn for Live agent activity, and returns the reply.
 * The reply is sent as the SSE sequence ResponseStream.ts already parses.
 * threadId is the widget's local session id.
 */
export async function POST(request: any, { params: { threadId } }: any) {
  const { content, assistantId } = await request.json();

  // Landing-page demo agents have no bot record; they run on their own light path.
  const persona = demoPersona(assistantId);
  if (persona) {
    try {
      return reply((await callDemoAgent(persona, threadId, content)).text);
    } catch (err: any) {
      console.error("[widget] demo agent failed:", err?.message ?? err);
      return reply("Sorry, I couldn't answer that just now. Please try again in a moment.");
    }
  }

  const db = (await clientPromise!).db();
  const [settings, chatbotRecord] = await Promise.all([
    db.collection("chatbot-settings").findOne({ chatbotId: assistantId }),
    db.collection("user-chatbots").findOne({ chatbotId: assistantId }),
  ]);

  if (!chatbotRecord?.userId) {
    return reply("This assistant is not available right now.");
  }

  // Plan limit, checked here so the embed widget enforces it too (it used to be
  // checked only in the dashboard's browser code).
  if (await overMessageLimit(chatbotRecord.userId).catch(() => false)) {
    return reply("This assistant can't reply right now. Please contact the business directly.");
  }

  try {
    const agentResult = await callAgent({
      chatbotId: assistantId,
      userId: chatbotRecord.userId,
      threadId,
      userQuery: content,
      model: settings?.model,
      baseInstruction: settings?.instruction ?? "",
      channel: "web",
    });
    // Count only answered messages (failures above never reach here).
    if (agentResult.text) {
      await countMessage(chatbotRecord.userId, assistantId).catch((e) =>
        console.error("[widget] message count failed:", e?.message ?? e)
      );
    }
    return reply(agentResult.text, agentResult);
  } catch (err: any) {
    console.error("[widget] agent turn failed:", err?.message ?? err);
    // Sent as a normal reply so every widget shows it; an SSE error event only
    // stops the typing indicator and leaves the customer looking at silence.
    return reply("Sorry, I couldn't answer that just now. Please try again in a moment.");
  }
}

export const maxDuration = 300;
