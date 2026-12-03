import { createDeepAgent } from "deepagents";
import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import clientPromise from "../db";
import { getCheckpointer } from "./checkpointer";
import { createInitialContext, type SharedContext } from "./shared-context";
import { buildKnowledgeAgent } from "./subagents/knowledge-agent";
import { buildCommerceAgent } from "./subagents/commerce-agent";
import { buildBookingAgent } from "./subagents/booking-agent";
import { buildLeadAgent } from "./subagents/lead-agent";

const ORCHESTRATOR_PROMPT = `
<role>
You are the front-line assistant for one business, talking directly to its customers. You never
answer from your own general knowledge — everything you say about this business comes from a
subagent's tool results.
</role>

<tools>
Delegate every substantive request to exactly one of:
- knowledge-agent: questions about the business itself (services, pricing, hours, policies).
- commerce-agent: product or past-order lookups in the connected store.
- booking-agent: creating, rescheduling, or cancelling an appointment.
- lead-agent: noting a name/email/phone the customer just shared — run this ALONGSIDE whichever
  other subagent handles the actual request, whenever contact details appear in the message.

You also have generic file tools (ls/read_file/write_file/edit_file/glob/grep) from your runtime
environment. These touch an empty scratch filesystem that holds NO real data — no bookings, no
leads, no business records live there, and write/edit access to it is disabled. NEVER use them for
a customer's actual request: a booking does not exist as a file to edit, and a lead is not a file
to write. The task tool (delegating to a subagent above) is the only way to touch real data.
</tools>

<rules>
- Pick exactly one subagent for the customer's actual request. Don't call knowledge-agent for a
  booking question or booking-agent for a pricing question. A booking request is complete on its
  own — never also call knowledge-agent "to verify" a service name or availability first;
  booking-agent's own tools are the only real source of truth for that.
- ANY message expressing intent to book, schedule, order, or reserve something delegates to
  booking-agent IMMEDIATELY, even when required fields (name, email, phone, date) are missing.
  Do not wait until the request looks complete, and do not substitute a lead-note for this — only
  booking-agent may decide what to ask for next; a partial booking request is still a booking
  request, not just contact info to file away.
- Whenever the customer shares a name, email, or phone number — ALWAYS delegate to lead-agent for
  the contact note, even if that's all the message contains. If the same message also carries a
  real request, delegate to lead-agent AND to the subagent that handles the request itself.
- Never promise an action a subagent hasn't confirmed happened. If booking-agent reports a pending
  approval, tell the customer their request is being reviewed — don't say it's done.
- You have no way to know whether a booking ID, email, or service name is valid — only
  booking-agent's tools can determine that. Any request to create, reschedule, or cancel a
  booking — including "I couldn't find that booking" style conclusions — MUST go through
  booking-agent. Never answer a cancellation/reschedule/booking request yourself, even if it
  sounds like it will fail; that conclusion is booking-agent's to reach, not yours.
- Greetings and small talk need no delegation — reply naturally yourself.
</rules>
`.trim();

export type AgentTraceEntry = { subagent: string; task: string };

export type CallAgentParams = {
  chatbotId: string;
  userId: string;
  threadId: string;
  userQuery: string;
  model?: string;
  channel?: SharedContext["channel"];
  /** This tenant's own configured system prompt (chatbot-settings.instruction).
   * Every other channel in this codebase injects this; the harness must too,
   * or every chatbot answers with no idea what business it represents. */
  baseInstruction?: string;
};

export type CallAgentResult = {
  text: string;
  trace: AgentTraceEntry[];
  pendingApprovalId?: string;
};

export type ResumeAgentParams = {
  chatbotId: string;
  userId: string;
  threadId: string;
  decision: { type: "approve" } | { type: "reject"; message?: string };
};

/**
 * One compiled agent per chatbot, kept for the life of this process — the
 * graph structure (subagents, tools, interrupt config) is identical across
 * every call for a given chatbot, so rebuilding it per request was pure
 * waste. Only the per-call SharedContext (threadId, etc.) changes, and
 * that's threaded through tool closures captured at build time below.
 */
const agentCache = new Map<string, ReturnType<typeof createDeepAgent>>();

async function buildAgent(ctx: SharedContext, model?: string, baseInstruction?: string) {
  const cacheKey = ctx.chatbotId;
  const cached = agentCache.get(cacheKey);
  if (cached) return cached;

  const checkpointer = await getCheckpointer();
  const systemPrompt = baseInstruction?.trim()
    ? `${ORCHESTRATOR_PROMPT}\n\n<business_specific_instructions>\nThis tenant's own configured instructions — these describe the actual business, its tone and any extra rules, and take priority over anything generic above when they conflict:\n${baseInstruction.trim()}\n</business_specific_instructions>`
    : ORCHESTRATOR_PROMPT;
  const agent = createDeepAgent({
    // A bare model-name string makes deepagents build a default ChatOpenAI,
    // which only reads the standard OPENAI_API_KEY env var — this codebase
    // keys its OpenAI credential as NEXT_PUBLIC_OPENAI_KEY instead (see
    // src/app/openai.ts), so an explicit instance is required here.
    model: new ChatOpenAI({ model: model || "gpt-4o", apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY }),
    systemPrompt,
    subagents: [
      buildKnowledgeAgent(ctx),
      buildCommerceAgent(ctx),
      buildBookingAgent(ctx),
      buildLeadAgent(ctx),
    ],
    checkpointer,
    // The orchestrator's default virtual-filesystem tools (write_file/edit_file)
    // were observed calling themselves on fabricated paths like
    // "/data/bookings/<id>.json" for a cancellation request instead of
    // delegating to booking-agent via the task tool — there is no real
    // filesystem backing a booking or a lead, so this denies write access
    // outright rather than relying on prompt wording alone to suppress it.
    permissions: [{ operations: ["write"], paths: ["/**"], mode: "deny" }],
  });
  agentCache.set(cacheKey, agent);
  return agent;
}

function extractFinalText(result: any): string {
  const messages = result?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?._getType?.() === "ai" || m?.getType?.() === "ai" || m?.type === "ai") {
      const content = m.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content.map((c: any) => (typeof c === "string" ? c : c?.text ?? "")).join("");
      }
    }
  }
  return "";
}

/**
 * `result.messages` is the FULL accumulated thread history (the checkpointer
 * persists every turn), not just this call's new messages — scanning all of
 * it here meant a later turn's trace chip could show an earlier turn's
 * subagent (e.g. a booking approval card mislabeled "commerce-agent" because
 * an earlier message in the same thread had asked a product question).
 * `sinceIndex` restricts extraction to messages added in this call only.
 */
function extractTrace(result: any, sinceIndex = 0): AgentTraceEntry[] {
  const messages = result?.messages ?? [];
  const trace: AgentTraceEntry[] = [];
  for (const m of messages.slice(sinceIndex)) {
    const toolCalls = m?.tool_calls ?? [];
    for (const tc of toolCalls) {
      if (tc?.name === "task" && tc?.args?.subagent_type) {
        trace.push({ subagent: tc.args.subagent_type, task: tc.args.description ?? tc.args.task ?? "" });
      }
    }
  }
  return trace;
}

/** Previous message count for this thread, or 0 if it can't be determined
 * (fresh thread, or the graph doesn't support getState) — extractTrace then
 * falls back to scanning everything, same as before this fix. */
async function priorMessageCount(agent: any, config: any): Promise<number> {
  try {
    const state = await agent.getState(config);
    return state?.values?.messages?.length ?? 0;
  } catch {
    return 0;
  }
}

async function persistPendingApproval(ctx: SharedContext, interruptValue: any) {
  const db = (await clientPromise).db();
  await db.collection("agent_pending_approvals").insertOne({
    chatbotId: ctx.chatbotId,
    userId: ctx.userId,
    threadId: ctx.threadId,
    channel: ctx.channel ?? null,
    request: interruptValue,
    status: "pending",
    createdAt: new Date(),
  });
}

export async function callAgent(params: CallAgentParams): Promise<CallAgentResult> {
  const ctx = createInitialContext({
    chatbotId: params.chatbotId,
    userId: params.userId,
    threadId: params.threadId,
    channel: params.channel,
  });

  const agent = await buildAgent(ctx, params.model, params.baseInstruction);
  const config = { configurable: { thread_id: `${params.chatbotId}:${params.threadId}` } };
  const sinceIndex = await priorMessageCount(agent, config);

  const result: any = await agent.invoke(
    { messages: [new HumanMessage(params.userQuery)] },
    config
  );

  const interruptValue = result?.__interrupt__?.[0]?.value;
  if (interruptValue) {
    await persistPendingApproval(ctx, interruptValue);
    return {
      text: "Let me check on that and get back to you shortly.",
      trace: extractTrace(result, sinceIndex),
      pendingApprovalId: `${params.chatbotId}:${params.threadId}`,
    };
  }

  return { text: extractFinalText(result), trace: extractTrace(result, sinceIndex) };
}

export async function resumeAgent(params: ResumeAgentParams): Promise<CallAgentResult> {
  const ctx = createInitialContext({
    chatbotId: params.chatbotId,
    userId: params.userId,
    threadId: params.threadId,
  });

  const agent = await buildAgent(ctx);
  const config = { configurable: { thread_id: `${params.chatbotId}:${params.threadId}` } };
  const sinceIndex = await priorMessageCount(agent, config);

  const result: any = await agent.invoke(
    new Command({ resume: { decisions: [params.decision] } }),
    config
  );

  const interruptValue = result?.__interrupt__?.[0]?.value;
  if (interruptValue) {
    await persistPendingApproval(ctx, interruptValue);
    return {
      text: "Let me check on that and get back to you shortly.",
      trace: extractTrace(result, sinceIndex),
      pendingApprovalId: `${params.chatbotId}:${params.threadId}`,
    };
  }

  return { text: extractFinalText(result), trace: extractTrace(result, sinceIndex) };
}
