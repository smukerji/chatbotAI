import clientPromise from "@/db";
import { callAgent } from "@/agents";
import { callDemoAgent, demoPersona } from "@/agents/demo-agents";
import { countMessage, overMessageLimit } from "@/agents/usage";
import { agentReplyStream, replyEventStream, type ReplyFinal } from "@/agents/reply-stream";
import { parseInputMode } from "@/voice/input-mode";

export const runtime = "nodejs";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

const FAIL_TEXT = "Sorry, I couldn't answer that just now. Please try again in a moment.";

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
 * The reply is sent as the SSE sequence ResponseStream.ts already parses, chunk
 * by chunk as the agent writes it (engine bots; spec #104).
 * threadId is the widget's local session id.
 *
 * `inputMode` ("text" | "voice", default "text") says whether the customer typed
 * or spoke the message (voice mode, spec #104). A spoken turn runs on exactly
 * the same agent, thread, plan-limit check and message count as a typed one.
 * The widget saves the mode on the user message in chat history, which is
 * where the mic marker is read back from.
 */
export async function POST(request: any, { params: { threadId } }: any) {
  const { content, assistantId, inputMode: rawInputMode, visitorId: rawVisitorId } = await request.json();
  const inputMode = parseInputMode(rawInputMode);
  // The widget's per-browser id: only a well-formed random id is passed on.
  const visitorId =
    typeof rawVisitorId === "string" && /^[A-Za-z0-9-]{16,64}$/.test(rawVisitorId) ? rawVisitorId : undefined;

  // Landing-page demo agents have no bot record; they run on their own light path.
  const persona = demoPersona(assistantId);
  if (persona) {
    try {
      return reply((await callDemoAgent(persona, threadId, content)).text);
    } catch (err: any) {
      console.error("[widget] demo agent failed:", err?.message ?? err);
      return reply(FAIL_TEXT);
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

  if (inputMode === "voice") {
    console.info(JSON.stringify({ event: "voice_turn", chatbotId: assistantId, threadId }));
  }

  const stream = agentReplyStream(
    async (onChunk) => {
      const agentResult = await callAgent({
        chatbotId: assistantId,
        userId: chatbotRecord.userId,
        threadId,
        userQuery: content,
        model: settings?.model,
        temperature: settings?.temperature,
        baseInstruction: settings?.instruction ?? "",
        channel: "web",
        visitorId,
        onChunk,
      });
      // Count only answered messages (a failed turn throws and is never counted).
      if (agentResult.text) {
        await countMessage(chatbotRecord.userId, assistantId).catch((e) =>
          console.error("[widget] message count failed:", e?.message ?? e)
        );
      }
      return agentResult;
    },
    {
      // A failed turn ends with this sentence, after any text already sent. It
      // goes out as normal reply text so every widget shows it; an SSE error
      // event only stops the typing indicator and leaves the customer looking
      // at silence.
      failText: FAIL_TEXT,
      onError: (err: any) => console.error("[widget] agent turn failed:", err?.message ?? err),
    }
  );
  return new Response(stream, { headers: SSE_HEADERS });
}

export const maxDuration = 300;
