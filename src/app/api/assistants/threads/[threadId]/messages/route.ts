import clientPromise from "@/db";
import { callAgent } from "@/agents";
import { callDemoAgent, demoPersona } from "@/agents/demo-agents";
import { countMessage, overMessageLimit } from "@/agents/usage";

export const runtime = "nodejs";

/**
 * Synthesizes the minimal SSE event sequence ResponseStream.ts needs for a
 * pure-text turn: response.created -> output_item.added(message) ->
 * output_text.delta -> torri.agent_meta (trace/pendingApprovalId, additive —
 * ResponseStream.ts ignores unknown event types) -> response.completed (empty output, so the client never sees a
 * function_call item) -> [DONE]. The harness runs its own tool calls
 * server-side inside callAgent(), so no function_call item is ever produced
 * here, and actions/route.ts's client-driven tool loop is simply never hit
 * on this path.
 */
function streamAgentReplyAsSSE(agentResult: {
  text: string;
  trace?: { subagent: string; task: string }[];
  pendingApprovalId?: string;
  leadChangeId?: string;
  steps?: { tool: string; ok: boolean; ms: number; note?: string }[];
  ms?: number;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const fakeId = `deepagents_${Date.now()}`;
  return new ReadableStream({
    start(controller) {
      const send = (event: any) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      send({ type: "response.created", response: { id: fakeId } });
      send({ type: "response.output_item.added", item: { type: "message" } });
      send({ type: "response.output_text.delta", delta: agentResult.text });
      send({
        type: "torri.agent_meta",
        trace: agentResult.trace ?? [],
        pendingApprovalId: agentResult.pendingApprovalId ?? null,
        leadChangeId: agentResult.leadChangeId ?? null,
        steps: agentResult.steps ?? [],
        ms: agentResult.ms ?? null,
      });
      send({ type: "response.completed", response: { id: fakeId, output: [] } });
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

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
  const { content, assistantId, visitorId: rawVisitorId } = await request.json();
  // The widget's per-browser id: only a well-formed random id is passed on.
  const visitorId =
    typeof rawVisitorId === "string" && /^[A-Za-z0-9-]{16,64}$/.test(rawVisitorId) ? rawVisitorId : undefined;

  // Landing-page demo agents have no bot record; they run on their own light path.
  const persona = demoPersona(assistantId);
  if (persona) {
    try {
      return new Response(streamAgentReplyAsSSE(await callDemoAgent(persona, threadId, content)), {
        headers: SSE_HEADERS,
      });
    } catch (err: any) {
      console.error("[widget] demo agent failed:", err?.message ?? err);
      return new Response(
        streamAgentReplyAsSSE({ text: "Sorry, I couldn't answer that just now. Please try again in a moment." }),
        { headers: SSE_HEADERS }
      );
    }
  }

  const db = (await clientPromise!).db();
  const [settings, chatbotRecord] = await Promise.all([
    db.collection("chatbot-settings").findOne({ chatbotId: assistantId }),
    db.collection("user-chatbots").findOne({ chatbotId: assistantId }),
  ]);

  if (!chatbotRecord?.userId) {
    return new Response(streamAgentReplyAsSSE({ text: "This assistant is not available right now." }), {
      headers: SSE_HEADERS,
    });
  }

  // Plan limit, checked here so the embed widget enforces it too (it used to be
  // checked only in the dashboard's browser code).
  if (await overMessageLimit(chatbotRecord.userId).catch(() => false)) {
    return new Response(
      streamAgentReplyAsSSE({ text: "This assistant can't reply right now. Please contact the business directly." }),
      { headers: SSE_HEADERS }
    );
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
      visitorId,
    });
    // Count only answered messages (failures above never reach here).
    if (agentResult.text) {
      await countMessage(chatbotRecord.userId, assistantId).catch((e) =>
        console.error("[widget] message count failed:", e?.message ?? e)
      );
    }
    return new Response(streamAgentReplyAsSSE(agentResult), { headers: SSE_HEADERS });
  } catch (err: any) {
    console.error("[widget] agent turn failed:", err?.message ?? err);
    // Sent as a normal reply so every widget shows it; an SSE error event only
    // stops the typing indicator and leaves the customer looking at silence.
    return new Response(
      streamAgentReplyAsSSE({ text: "Sorry, I couldn't answer that just now. Please try again in a moment." }),
      { headers: SSE_HEADERS }
    );
  }
}

export const maxDuration = 300;
