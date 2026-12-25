import { createDeepAgent, type SubAgent } from "deepagents";
import { HumanMessage, RemoveMessage } from "@langchain/core/messages";
import { createMiddleware, type AgentMiddleware } from "langchain";
import { Command } from "@langchain/langgraph";
import clientPromise from "../db";
import { getCheckpointer } from "./checkpointer";
import { createInitialContext, type SharedContext } from "./shared-context";
import {
  asVerifiedPhone,
  customerBriefing,
  findLeadByVerifiedPhone,
  loadProfile,
} from "./customer-memory";
import { buildKnowledgeAgent } from "./subagents/knowledge-agent";
import { buildCommerceAgent } from "./subagents/commerce-agent";
import { buildBookingAgent } from "./subagents/booking-agent";
import { buildLeadAgent } from "./subagents/lead-agent";
import { buildLeadTools } from "./tools/lead-tools";
import { buildKnowledgeTools } from "./tools/knowledge-tools";
import { buildGraphTool, GRAPH_PROMPT_NOTE, withGraphRouting } from "./tools/graph-tool";
import { isKnowledgeGraphEnabled } from "../app/_helpers/server/knowledge-graph/build";
import { looksLikeQuestion, needsSearchRetry, SEARCH_GUARD_NOTE } from "./search-guard";
import { buildAgentModels } from "./chat-model";
import { normalizeModel } from "./gateway-models";

/**
 * When the customer asks a question, the first model call of the turn must
 * call a tool (search, or a subagent for bookings and orders) instead of
 * answering from the conversation. Without it the model answered follow-ups
 * from memory and the search guard had to throw the reply away and run the
 * turn again (18-21 times in 49 turns), adding about 2s per reply.
 */
const FIRST_CALL_TOOLS = new Set(["search_knowledge_base", "knowledge_graph", "task"]);
const searchFirst = createMiddleware({
  name: "SearchFirst",
  wrapModelCall: (request: any, handler: any) => {
    const last = request.messages?.[request.messages.length - 1];
    const type = last?._getType?.() ?? last?.type;
    const text = typeof last?.content === "string" ? last.content : "";
    if (type === "human" && looksLikeQuestion(text)) {
      // Only real lookups/delegation count: the scratch file tools (ls,
      // read_file...) would otherwise satisfy "required" with nothing.
      const tools = (request.tools ?? []).filter((t: any) => FIRST_CALL_TOOLS.has(t?.name));
      if (tools.length) return handler({ ...request, tools, toolChoice: "required" });
    }
    return handler(request);
  },
});
import { StepRecorder, type AgentStep } from "./step-recorder";
import { findContactInText } from "./rules";
import { recordTurn } from "./activity-log";
import { engineTurn, engineTurnStream } from "./engine-client";
import { engineReplyText, HOLDING_SENTENCE } from "./engine-stream";
import { LEGACY_TOOL_NOTE, mentionsLegacyTools, typeSkill } from "./skills";
import {
  bookingApprovalRequired,
  consumeHandBackNote,
  getTakeover,
  supersedePendingApprovals,
} from "./conversation-control";

const ORCHESTRATOR_PROMPT = `
<role>
You are the front-line assistant for one business, talking directly to its customers. You never
answer from your own general knowledge — everything you say about this business comes from a
subagent's tool results.
</role>

<tools>
Your own tool:
- search_knowledge_base(userQuery): searches this business's own website, documents and Q&A. Call it
  YOURSELF for any question about a fact of the business — a price, hours, a policy, contact
  details, location, what a program or package includes. Write userQuery as a standalone question:
  resolve "it", "that", "and check-out?" from the conversation ("What time is check-out?"). Leave out
  the business's own name: every result already belongs to it, and the name pulls in title pages
  instead of the answer.

Delegate every other substantive request to exactly one of:
- knowledge-agent: lists, filters or figures from the business's uploaded spreadsheets (listings,
  price lists, product/service tables), or a fact question your own search_knowledge_base call
  found nothing relevant for (it also checks the spreadsheets and the business's live website).
  When relaying its answer, keep its distinction between this business and other companies it names,
  and keep every item it listed (do not shorten a list of matching rows).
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
- Pick exactly one subagent for the customer's actual request. search_knowledge_base is your own
  tool, not a subagent: call it whenever the reply needs a business fact, alongside any subagent. Don't call knowledge-agent for a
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
- When booking-agent reports a booking created, changed, or cancelled, your reply must include the
  booking ID and the date/time exactly as booking-agent reported them.
- Never describe what this business offers (services, products, packages, prices) unless it is in a
  subagent result this turn or written in the business instructions below. For any question about
  what the business offers or charges, search this turn first (search_knowledge_base, or
  knowledge-agent for spreadsheet lists); an earlier answer in this conversation does not cover a
  new price or option. If the search finds nothing, answer from
  the owner's "About this business (from the owner's setup)" section below when it covers the
  question; otherwise say you don't have that detail and offer to pass the request on. Never fill
  the gap with what a business of this kind usually offers.
- You have no way to know whether a booking ID, email, or service name is valid — only
  booking-agent's tools can determine that. Any request to create, reschedule, or cancel a
  booking — including "I couldn't find that booking" style conclusions — MUST go through
  booking-agent. Never answer a cancellation/reschedule/booking request yourself, even if it
  sounds like it will fail; that conclusion is booking-agent's to reach, not yours.
- Never tell the customer you don't have, can't find or can't confirm a detail unless you searched
  for it in THIS turn. Search first, then decide.
- A complaint or problem (charged twice, a refund, something went wrong, wants a manager) still
  needs facts: search for the matching policy — refund or processing times, who handles it, how it
  is escalated — and tell the customer what it says, then offer to pass the issue to the team (and
  delegate to lead-agent when they share contact details). Never answer a complaint with only
  "I'll pass this on" when the knowledge base says how it is handled.
- Answering from your own search results: use only what they say. Not everything in them is this
  business's own offering — other companies, partners or brands named there are third parties;
  never present them as this business's services. When several programs, plans or options match a
  question that doesn't say which ("how much is a session?"), give each one with its own price or
  detail, or ask which one they mean — never pick one silently. The same program can appear with
  different prices in different results (a semester course and a holiday camp, a casual session
  and a package): name each version with its price.
- A question about "my rate", "my booking" or "my room" is answered with the general rule from the
  knowledge base first (what is included, and what it costs to add); ask for booking details only
  after that, and only if the answer really depends on them.
- Escalation questions ("who handles it if the front desk can't fix it?") are answered with the
  role or team the knowledge base names, never with who usually handles such things.
- When the search or knowledge-agent finds nothing, your reply says you don't have that detail and
  offers to pass the question to the team — nothing more. Do not add what the business "typically"
  or "usually" offers. The business-specific instructions below set tone and rules and are not a
  source of facts about services, prices or hours, with one exception: the section headed
  "About this business (from the owner's setup)" was given by the owner and IS a source of facts
  (what they offer, opening hours, booking rules). Use it as written; never extend it.
- Greetings and small talk need no delegation — reply naturally yourself.
- A subagent sees ONLY the task description you write — never the conversation. Every task you
  delegate must therefore carry, word for word, every detail the customer has given anywhere in
  the conversation that the subagent could need: name, email, phone, service, date and time
  (resolved to a real date), timezone, booking ID, product, order number. Never summarise them
  away or write "the customer's email" instead of the email itself. A task that leaves out a
  detail the customer already gave makes the subagent ask the customer for it again — that is a
  mistake.
- A <returning_customer> section, when present, comes from the channel's verified identity: use it
  (greet them by name, don't re-ask what's listed, pass those details to subagents). If lead-agent
  reports "returning customer" WITHOUT verification, you may say "welcome back" but must not state
  any details on file — the customer only typed a contact detail, which proves nothing.
</rules>
`.trim();

export type AgentTraceEntry = { subagent: string; task: string };

export type CallAgentParams = {
  chatbotId: string;
  userId: string;
  threadId: string;
  userQuery: string;
  /** The bot's saved model (chatbot-settings.model), as saved: old bare
   * OpenAI names are normalised here, so callers pass it unchanged. */
  model?: string;
  /** The bot's saved temperature; sent only to models that accept one. */
  temperature?: number | string | null;
  channel?: SharedContext["channel"];
  /** This tenant's own configured system prompt (chatbot-settings.instruction).
   * Every other channel in this codebase injects this; the harness must too,
   * or every chatbot answers with no idea what business it represents. */
  baseInstruction?: string;
  /** Identity the CHANNEL vouches for — the WhatsApp sender's number. Never
   * pass something the customer typed; that is a claim, not proof. */
  knownContact?: { phone?: string };
  /** Streaming form (voice mode, spec #104): reply text is passed here as it is
   * written. `text` in the result always equals every chunk joined, with
   * anything added after the model finished sent as a last chunk; a path that
   * can't stream sends nothing here, and its caller sends `text` whole. Turns
   * whose reply already partly reached the customer never fall back to the
   * in-app agent: they throw. Callers that leave this out are unchanged. */
  onChunk?: (text: string) => void;
  /** Website widget: this browser's random visitor id (continuity only, never proof). */
  visitorId?: string;
};

export type CallAgentResult = {
  text: string;
  trace: AgentTraceEntry[];
  pendingApprovalId?: string;
  /** Set when this turn saved a lead; the owner can undo it from the dashboard. */
  leadChangeId?: string;
  /** Every real tool call this turn (helpers included), in order. */
  steps?: AgentStep[];
  /** Wall-clock time for the whole turn. */
  ms?: number;
  /** The owner has taken this conversation over: the AI did not run and
   * `text` is a short holding line. */
  takenOver?: boolean;
  /** This turn ran on the agent engine (it keeps its own activity log). */
  viaEngine?: boolean;
};

export type ResumeAgentParams = {
  chatbotId: string;
  userId: string;
  threadId: string;
  decision: { type: "approve" } | { type: "reject"; message?: string };
  model?: string;
  temperature?: number | string | null;
  baseInstruction?: string;
  channel?: SharedContext["channel"];
  verifiedPhone?: string;
};

/**
 * Rebuilt on EVERY call, never cached. Tool closures capture the per-call
 * SharedContext (threadId, lastBookingId), so a per-chatbot cache made every
 * later conversation reuse the FIRST conversation's context — leads matched
 * to the wrong thread — and owner edits to instructions/model never applied
 * until a restart. Building the graph is local work (no network); the
 * checkpointer client is itself cached in checkpointer.ts.
 */
async function todayBriefing(chatbotId: string): Promise<string> {
  let tz = "UTC";
  try {
    const db = (await clientPromise).db();
    const settings = await db.collection("chatbot-settings").findOne({ chatbotId });
    if (typeof settings?.bookingTimezone === "string" && settings.bookingTimezone) {
      tz = settings.bookingTimezone;
    }
  } catch {
    // fall back to UTC
  }
  let date: string;
  let weekday: string;
  let time: string;
  try {
    const now = new Date();
    date = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    weekday = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" }).format(now);
    time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  } catch {
    tz = "UTC";
    const iso = new Date().toISOString();
    date = iso.slice(0, 10);
    weekday = new Date().toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
    time = iso.slice(11, 16);
  }
  return `<today>\nToday is ${weekday} ${date}, current time ${time} (${tz}). Resolve every relative date ("today", "tomorrow", "next Friday") from this, and pass this timezone to booking tools.\n</today>`;
}

/** Briefing for a customer the channel has verified (WhatsApp sender). */
async function returningCustomerBriefing(ctx: SharedContext): Promise<string> {
  if (!ctx.verifiedPhone) return "";
  try {
    const lead = await findLeadByVerifiedPhone(ctx.chatbotId, ctx.userId, ctx.verifiedPhone);
    if (!lead) return "";
    return customerBriefing(await loadProfile(ctx.chatbotId, lead));
  } catch {
    return "";
  }
}

/** What this bot can actually do, from what the owner has connected. */
type Capabilities = { booking: boolean; commerce: boolean };
const ALL_CAPABILITIES: Capabilities = { booking: true, commerce: true };

/**
 * Same rules the old reply path used (assistant-tools.ts): booking needs a
 * connected Google Calendar, store lookups need a Shopify token. Without this
 * every bot was offered booking-agent and happily "booked" appointments for a
 * business with no calendar. Fails open, so a database hiccup never removes a
 * capability a bot really has.
 */
async function botCapabilities(chatbotId: string): Promise<Capabilities & { assistantType?: string }> {
  try {
    const db = (await clientPromise).db();
    const [record, calendar] = await Promise.all([
      db
        .collection("user-chatbots")
        .findOne(
          { chatbotId },
          { projection: { "integrations.shopify.token": 1, "integrations.shopify.status": 1, assistantType: 1 } }
        ),
      db.collection("google-calendar-tokens").findOne({ chatbotId }, { projection: { _id: 1 } }),
    ]);
    // A token Shopify has rejected (marked by the commerce tools) counts as no
    // store until the owner reconnects: offering lookups that always fail just
    // makes the agent tell customers to "try again later".
    const shopify = record?.integrations?.shopify;
    return {
      booking: !!calendar,
      commerce: !!shopify?.token && shopify?.status !== "auth_failed",
      assistantType: typeof record?.assistantType === "string" ? record.assistantType : undefined,
    };
  } catch {
    return ALL_CAPABILITIES;
  }
}

/** The bot's assistant type, for paths that don't load capabilities (approval resume). */
async function botAssistantType(chatbotId: string): Promise<string | undefined> {
  try {
    const db = (await clientPromise).db();
    const record = await db.collection("user-chatbots").findOne({ chatbotId }, { projection: { assistantType: 1 } });
    return typeof record?.assistantType === "string" ? record.assistantType : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stand-in for a subagent this bot can't use. The name must stay registered:
 * when an earlier turn in the thread used the real one (or the model guesses
 * it anyway), deepagents throws "invoked agent of type X, the only allowed
 * types are ..." and the whole reply fails. This one has no tools and just
 * reports that the capability isn't available.
 */
/** deepagents doesn't give the main agent's middleware to declared
 * subagents, so the model fallback is added to each one here. */
function withMiddleware(subagents: SubAgent[], extra: AgentMiddleware | null): SubAgent[] {
  if (!extra) return subagents;
  return subagents.map((s) => ({ ...s, middleware: [...(s.middleware ?? []), extra] }));
}

function unavailableAgent(name: string, reason: string): SubAgent {
  return {
    name,
    description: `Not available for this business. ${reason} Do not delegate to it.`,
    tools: [],
    systemPrompt:
      `Reply with exactly this and nothing else: "NOT AVAILABLE: ${reason} Nothing was looked up or changed. ` +
      `Tell the customer you can't do this here and offer to pass the request to the team."`,
  };
}

/** Tells the orchestrator which subagents are missing and what to do instead. */
function capabilityNotes(caps: Capabilities): string[] {
  const notes: string[] = [];
  if (!caps.booking) {
    notes.push(
      "<no_online_booking>\nThis business has not connected a booking calendar, so there is no booking-agent. " +
        "Never say an appointment is booked, rescheduled or cancelled. If the customer wants to book, say you " +
        "can't book it directly here and offer to pass their request to the team; when they share contact " +
        "details, delegate them to lead-agent with the requested service and time in the task.\n</no_online_booking>"
    );
  }
  if (!caps.commerce) {
    notes.push(
      "<no_connected_store>\nThis business has no connected online store, so there is no commerce-agent and no " +
        "way to look up live products, stock or orders. Answer product questions from knowledge-agent only, " +
        "and never claim to have checked an order.\n</no_connected_store>"
    );
  }
  return notes;
}

/** The model a turn runs on: the gateway name (already normalised) and the
 * bot's saved temperature. */
type AgentModel = { model: string; temperature?: number | string | null };

async function buildAgent(
  ctx: SharedContext,
  llm: AgentModel,
  baseInstruction?: string,
  turnNotes: string[] = [],
  caps: Capabilities = ALL_CAPABILITIES
) {
  const checkpointer = await getCheckpointer();
  // Skill for this assistant type (how to work), then the owner's own
  // instructions (tone, extra rules), which win when the two conflict.
  const generic = [
    isKnowledgeGraphEnabled() ? withGraphRouting(ORCHESTRATOR_PROMPT) : ORCHESTRATOR_PROMPT,
    typeSkill(ctx.assistantType),
    mentionsLegacyTools(baseInstruction) ? LEGACY_TOOL_NOTE : "",
    isKnowledgeGraphEnabled() ? GRAPH_PROMPT_NOTE : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const base = baseInstruction?.trim()
    ? `${generic}\n\n<business_specific_instructions>\nThis tenant's own configured instructions — these describe the actual business, its tone and any extra rules, and take priority over anything generic above when they conflict:\n${baseInstruction.trim()}\n</business_specific_instructions>`
    : generic;
  const customer = await returningCustomerBriefing(ctx);
  const models = await buildAgentModels(ctx.chatbotId, llm.model, llm.temperature);
  const systemPrompt = [base, await todayBriefing(ctx.chatbotId), customer, ...turnNotes]
    .filter(Boolean)
    .join("\n\n");
  return createDeepAgent({
    // The bot's own model through the AI Gateway (any provider). Subagents
    // have no model of their own, so they inherit this one.
    model: models.model,
    systemPrompt,
    // Single-fact lookups skip the knowledge-agent hop (one LLM call fewer
    // per question); knowledge-agent stays for spreadsheets and the website.
    tools: [buildKnowledgeTools(ctx)[0], ...(isKnowledgeGraphEnabled() ? [buildGraphTool(ctx)] : [])],
    // Fallback after searchFirst, so a retried call keeps the forced tool use.
    middleware: models.fallback ? [searchFirst, models.fallback] : [searchFirst],
    subagents: withMiddleware(
      [
        buildKnowledgeAgent(ctx),
        caps.commerce
          ? buildCommerceAgent(ctx)
          : unavailableAgent("commerce-agent", "This business has no working online store connection."),
        caps.booking
          ? buildBookingAgent(ctx)
          : unavailableAgent("booking-agent", "This business has no online booking calendar connected."),
        buildLeadAgent(ctx),
      ],
      models.fallback
    ),
    checkpointer,
    // The orchestrator's default virtual-filesystem tools (write_file/edit_file)
    // were observed calling themselves on fabricated paths like
    // "/data/bookings/<id>.json" for a cancellation request instead of
    // delegating to booking-agent via the task tool — there is no real
    // filesystem backing a booking or a lead, so this denies write access
    // outright rather than relying on prompt wording alone to suppress it.
    permissions: [{ operations: ["write"], paths: ["/**"], mode: "deny" }],
  });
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
      } else if (tc?.name === "search_knowledge_base") {
        // Same chip as before the direct tool existed: it is a knowledge lookup.
        trace.push({ subagent: "knowledge-agent", task: `Search: ${tc?.args?.userQuery ?? ""}` });
      } else if (tc?.name === "knowledge_graph") {
        const a = tc?.args ?? {};
        const what = a.entity ?? (a.where ?? []).map((w: any) => `${w.relation} = ${w.value}`).join(", ") ?? a.sort_by;
        trace.push({ subagent: "knowledge-agent", task: `Graph ${a.op ?? ""}: ${what || a.sort_by || ""}` });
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

async function persistPendingApproval(
  ctx: SharedContext,
  interruptValue: any,
  agentConfig: { model?: string; temperature?: number | string | null; baseInstruction?: string } = {}
) {
  const db = (await clientPromise).db();
  await db.collection("agent_pending_approvals").insertOne({
    chatbotId: ctx.chatbotId,
    userId: ctx.userId,
    threadId: ctx.threadId,
    channel: ctx.channel ?? null,
    request: interruptValue,
    // Saved so the resumed run rebuilds the same bot (instructions + model).
    model: agentConfig.model ?? null,
    temperature: agentConfig.temperature ?? null,
    baseInstruction: agentConfig.baseInstruction ?? null,
    verifiedPhone: ctx.verifiedPhone ?? null,
    status: "pending",
    createdAt: new Date(),
  });
}

/**
 * Code-owned safety net: the orchestrator is told to send every shared contact
 * detail to lead-agent, but the model occasionally skips it and the contact is
 * lost. If the customer's message clearly contains an email (or a phone written
 * with a leading "+") and lead-agent wasn't called this turn, save it here.
 * Phones without "+" are skipped on purpose — too easy to confuse with order
 * numbers or booking references.
 */
async function saveMissedContact(
  ctx: SharedContext,
  userQuery: string,
  result: any,
  sinceIndex: number
): Promise<AgentTraceEntry[]> {
  try {
    // Skip only when a save actually happened this turn: the lead agent can run
    // and still not call save_lead (seen live: an email given with an order
    // question was never stored).
    if (ctx.leadSavedThisTurn) return [];
    const { email, phone } = findContactInText(userQuery);
    if (!email && !phone) return [];
    const [saveLead] = buildLeadTools(ctx);
    await (saveLead as any).invoke({ ...(email ? { email } : {}), ...(phone ? { phone } : {}) });
    const saved = [email && `email ${email}`, phone && `phone ${phone}`].filter(Boolean).join(", ");
    return [{ subagent: "lead-agent", task: `Saved contact details: ${saved}` }];
  } catch (err) {
    console.error("[agents] contact safety net failed:", err);
    return [];
  }
}

/**
 * If the reply says the information isn't available and nothing searched this
 * turn, drop that reply, have the agent search and answer again, then drop the
 * instruction too so the thread history reads as one normal turn. Any failure
 * keeps the original result.
 */
async function applySearchGuard(
  agent: any,
  config: any,
  result: any,
  sinceIndex: number,
  recorder: StepRecorder,
  customerMessage: string
): Promise<any> {
  const messages = result?.messages ?? [];
  const last = messages[messages.length - 1];
  if (!last?.id || !needsSearchRetry(extractFinalText(result), messages.slice(sinceIndex), customerMessage)) {
    return result;
  }
  const started = Date.now();
  try {
    await agent.updateState(config, { messages: [new RemoveMessage({ id: last.id })] });
    const note = new HumanMessage({ id: `search-guard-${Date.now()}`, content: SEARCH_GUARD_NOTE });
    const retry = await agent.invoke({ messages: [note] }, { ...config, callbacks: [recorder] });
    await agent.updateState(config, { messages: [new RemoveMessage({ id: note.id! })] });
    recorder.steps.push({
      tool: "search_guard",
      ok: true,
      ms: Date.now() - started,
      note: "answered without searching; searched and answered again",
    });
    const kept = (retry?.messages ?? []).filter((m: any) => m?.id !== note.id);
    return { ...retry, messages: kept };
  } catch (err) {
    console.error("[agents] search guard failed:", err);
    recorder.steps.push({ tool: "search_guard", ok: false, ms: Date.now() - started, note: String(err) });
    return result;
  }
}

async function callAgentInner(params: CallAgentParams): Promise<CallAgentResult> {
  const ctx = createInitialContext({
    chatbotId: params.chatbotId,
    userId: params.userId,
    threadId: params.threadId,
    channel: params.channel,
    verifiedPhone: asVerifiedPhone(params.knownContact?.phone),
    visitorId: params.channel === "web" ? params.visitorId : undefined,
  });

  // Owner has taken this conversation over: the bot stays silent.
  const takeover = await getTakeover(params.chatbotId, params.threadId).catch(() => null);
  if (takeover?.active) {
    // Every channel sends `text` as-is, so return a short holding line rather
    // than "" (which some channel APIs reject). WhatsApp QR never gets here in
    // manual mode — its server skips the agent entirely.
    return {
      text: "Thanks — a member of our team is looking after this conversation and will reply shortly.",
      trace: [],
      steps: [],
      ms: 0,
      takenOver: true,
    };
  }

  // Bot runs on the agent engine: same channels, same approvals, engine agent.
  const viaEngine = await runOnEngine(
    ctx,
    params,
    {
      message: params.userQuery,
    },
    params.onChunk
  );
  if (viaEngine) return viaEngine;

  ctx.bookingApprovalRequired = await bookingApprovalRequired(params.chatbotId);
  const [caps, ...notes] = await Promise.all([
    botCapabilities(params.chatbotId),
    supersedePendingApprovals(params.chatbotId, params.threadId).catch(() => ""),
    consumeHandBackNote(params.chatbotId, params.threadId).catch(() => ""),
  ]);
  const turnNotes = [...capabilityNotes(caps), ...notes.filter(Boolean)];
  ctx.assistantType = caps.assistantType;

  // A resumed approval (resumeAgentInner) keeps every subagent: the paused
  // tool call must still exist even if the integration was disconnected since.
  ctx.customerMessage = params.userQuery;
  const agent = await buildAgent(ctx, agentModel(params), params.baseInstruction, turnNotes, caps);
  const config = { configurable: { thread_id: `${params.chatbotId}:${params.threadId}` } };
  const sinceIndex = await priorMessageCount(agent, config);

  const recorder = new StepRecorder();
  const started = Date.now();
  const first: any = await agent.invoke(
    { messages: [new HumanMessage(params.userQuery)] },
    { ...config, callbacks: [recorder] }
  );
  const result: any = first?.__interrupt__?.length
    ? first
    : await applySearchGuard(agent, config, first, sinceIndex, recorder, params.userQuery);

  const safetyNetTrace = await saveMissedContact(ctx, params.userQuery, result, sinceIndex);

  const interruptValue = result?.__interrupt__?.[0]?.value;
  if (interruptValue) {
    // The approval pause happens BEFORE the tool runs, so the recorder never
    // saw it — add the held action as a step so the timeline is complete.
    for (const req of interruptValue?.actionRequests ?? []) {
      if (req?.name) recorder.steps.push({ tool: req.name, ok: true, ms: 0, note: "waiting for approval" });
    }
    await persistPendingApproval(ctx, interruptValue, {
      model: params.model,
      temperature: params.temperature,
      baseInstruction: params.baseInstruction,
    });
    return {
      text: HOLDING_SENTENCE,
      trace: [...extractTrace(result, sinceIndex), ...safetyNetTrace],
      pendingApprovalId: `${params.chatbotId}:${params.threadId}`,
      leadChangeId: ctx.lastLeadChangeId,
      steps: recorder.steps,
      ms: Date.now() - started,
    };
  }

  return {
    text: extractFinalText(result),
    trace: [...extractTrace(result, sinceIndex), ...safetyNetTrace],
    leadChangeId: ctx.lastLeadChangeId,
    steps: recorder.steps,
    ms: Date.now() - started,
  };
}

async function resumeAgentInner(params: ResumeAgentParams): Promise<CallAgentResult> {
  const ctx = createInitialContext({
    chatbotId: params.chatbotId,
    userId: params.userId,
    threadId: params.threadId,
    channel: params.channel,
    verifiedPhone: asVerifiedPhone(params.verifiedPhone),
  });
  const viaEngine = await runOnEngine(ctx, params, { decision: params.decision });
  if (viaEngine) return viaEngine;

  // Resuming a paused approval: the graph must be rebuilt WITH the approval
  // step it paused in, even if the owner has since switched approvals off.
  ctx.bookingApprovalRequired = true;
  ctx.assistantType = await botAssistantType(params.chatbotId);

  const agent = await buildAgent(ctx, agentModel(params), params.baseInstruction);
  const config = { configurable: { thread_id: `${params.chatbotId}:${params.threadId}` } };
  const sinceIndex = await priorMessageCount(agent, config);

  const recorder = new StepRecorder();
  const started = Date.now();
  const result: any = await agent.invoke(
    new Command({ resume: { decisions: [params.decision] } }),
    { ...config, callbacks: [recorder] }
  );

  const interruptValue = result?.__interrupt__?.[0]?.value;
  if (interruptValue) {
    // The approval pause happens BEFORE the tool runs, so the recorder never
    // saw it — add the held action as a step so the timeline is complete.
    for (const req of interruptValue?.actionRequests ?? []) {
      if (req?.name) recorder.steps.push({ tool: req.name, ok: true, ms: 0, note: "waiting for approval" });
    }
    await persistPendingApproval(ctx, interruptValue, {
      model: params.model,
      temperature: params.temperature,
      baseInstruction: params.baseInstruction,
    });
    return {
      text: HOLDING_SENTENCE,
      trace: extractTrace(result, sinceIndex),
      pendingApprovalId: `${params.chatbotId}:${params.threadId}`,
      leadChangeId: ctx.lastLeadChangeId,
      steps: recorder.steps,
      ms: Date.now() - started,
    };
  }

  return {
    text: extractFinalText(result),
    trace: extractTrace(result, sinceIndex),
    leadChangeId: ctx.lastLeadChangeId,
    steps: recorder.steps,
    ms: Date.now() - started,
  };
}


/** One readable line per step in the server terminal — lets a demo show,
 * side by side with the chat, that the backend really runs the agent. */
function logTurn(kind: string, chatbotId: string, threadId: string, r: CallAgentResult) {
  if (process.env.AGENT_TURN_LOG === "off") return;
  const tag = `[agent] ${kind} · bot ${chatbotId.slice(-6)} · chat ${threadId.slice(-10)}`;
  if (r.takenOver) {
    console.log(`${tag} · owner has taken over — AI not run`);
    return;
  }
  console.log(`${tag} · ${((r.ms ?? 0) / 1000).toFixed(1)}s`);
  for (const t of r.trace) console.log(`   → ${t.subagent}: ${t.task.slice(0, 110)}`);
  for (const st of r.steps ?? []) {
    console.log(`     ${st.ok ? "✓" : "✗"} ${st.tool} (${st.ms} ms)${st.note ? ` — ${st.note}` : ""}`);
  }
  if (r.pendingApprovalId) console.log("   ⏸ waiting for owner approval");
}

/**
 * Run this turn on the agent engine when the bot is linked to it. Keeps the
 * app's own approval queue: a paused engine turn is saved as a pending
 * approval exactly like an in-app one, and the owner's decision comes back
 * through resumeAgent. Returns null when the bot is not on the engine.
 *
 * With `onChunk` the reply is streamed from the engine; see engineTurnStream
 * for when that falls back to a whole reply.
 */
async function runOnEngine(
  ctx: SharedContext,
  params: { model?: string; temperature?: number | string | null; baseInstruction?: string },
  turn: { message?: string; decision?: ResumeAgentParams["decision"] },
  onChunk?: (text: string) => void
): Promise<CallAgentResult | null> {
  const started = Date.now();
  const engineParams = {
    threadId: ctx.threadId,
    message: turn.message,
    decision: turn.decision,
    channel: ctx.channel,
    verifiedPhone: ctx.verifiedPhone,
    visitorId: ctx.visitorId,
    model: params.model,
    temperature: params.temperature,
  };
  const r = onChunk
    ? await engineTurnStream(ctx.chatbotId, engineParams, onChunk)
    : await engineTurn(ctx.chatbotId, engineParams);
  if (!r) return null;
  if (turn.message) {
    // The engine already cancelled any approval still pending on this thread.
    await supersedePendingApprovals(ctx.chatbotId, ctx.threadId).catch(() => "");
  }
  const base = { trace: r.trace, steps: r.steps, ms: Date.now() - started, viaEngine: true };
  const paused = r.pendingActions.length > 0;
  if (paused) await persistPendingApproval(ctx, { actionRequests: r.pendingActions }, params);
  const text = engineReplyText({ reply: r.reply, paused, streamed: !!r.streamed }, onChunk);
  return { ...base, text, ...(paused ? { pendingApprovalId: `${ctx.chatbotId}:${ctx.threadId}` } : {}) };
}

/** Every turn runs on a gateway model name, however old the saved one is. */
function agentModel(params: { model?: string; temperature?: number | string | null }): AgentModel {
  return { model: normalizeModel(params.model), temperature: params.temperature };
}

export async function callAgent(params: CallAgentParams): Promise<CallAgentResult> {
  params = { ...params, model: normalizeModel(params.model) };
  const started = Date.now();
  let r: CallAgentResult;
  try {
    r = await callAgentInner(params);
  } catch (err: any) {
    // Failed turns used to leave no trace in Live agent activity, so the owner
    // never saw that a customer got an error. Record it, then let the channel
    // send its own apology.
    await recordTurn({
      chatbotId: params.chatbotId,
      threadId: params.threadId,
      channel: params.channel ?? "web",
      kind: "message failed",
      customerMessage: params.userQuery,
      reply: "(no reply: the agent failed on this message)",
      trace: [],
      steps: [],
      ms: Date.now() - started,
      pendingApproval: false,
      takenOver: false,
      error: String(err?.message ?? err).slice(0, 500),
    });
    throw err;
  }
  logTurn("message", params.chatbotId, params.threadId, r);
  // Engine turns are logged by the engine (and shown via /api/agents/activity).
  // Awaited: on serverless the function is frozen once the reply is sent, so an
  // un-awaited write was silently dropped and Live agent activity stayed empty.
  // recordTurn swallows its own errors, so this can only add latency, not fail.
  if (!r.viaEngine) await recordTurn({
    chatbotId: params.chatbotId,
    threadId: params.threadId,
    channel: params.channel ?? "web",
    kind: "message",
    customerMessage: params.userQuery,
    reply: r.text,
    trace: r.trace,
    steps: r.steps ?? [],
    ms: r.ms ?? null,
    pendingApproval: !!r.pendingApprovalId,
    takenOver: !!r.takenOver,
  });
  return r;
}

export async function resumeAgent(params: ResumeAgentParams): Promise<CallAgentResult> {
  params = { ...params, model: normalizeModel(params.model) };
  const r = await resumeAgentInner(params);
  const kind = `approval ${params.decision?.type ?? ""}`.trim();
  logTurn(kind, params.chatbotId, params.threadId, r);
  if (!r.viaEngine) await recordTurn({
    chatbotId: params.chatbotId,
    threadId: params.threadId,
    channel: params.channel ?? "web",
    kind,
    customerMessage: null,
    reply: r.text,
    trace: r.trace,
    steps: r.steps ?? [],
    ms: r.ms ?? null,
    pendingApproval: !!r.pendingApprovalId,
    takenOver: false,
  });
  return r;
}
