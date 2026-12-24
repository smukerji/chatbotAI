import { summarizeToolResult } from "./rules";
import { graphStepFrom } from "./graph-step";
import { engineStreamTurn, type PendingAction } from "./engine-stream";
import { engineTurnModel, listGatewayModels } from "./gateway-models";

/**
 * Server-side client for the Torri agent engine (torri-v2). The engine runs the
 * agents; this app shows their work. Disabled unless TORRI_ENGINE_URL (e.g.
 * http://127.0.0.1:8200/api/v1) and TORRI_ENGINE_API_KEY are both set.
 */
const ENGINE_URL = (process.env.TORRI_ENGINE_URL || "").replace(/\/+$/, "");
const ENGINE_KEY = process.env.TORRI_ENGINE_API_KEY || "";

export const engineEnabled = () => !!ENGINE_URL && !!ENGINE_KEY;

/** One step of an engine reply, as GET /engine/bots/{id}/activity returns it. */
type EngineStep = {
  kind: "delegate" | "tool";
  agent: string;
  specialist?: string;
  summary?: string;
  tool?: string;
  status: string; // running | done | failed | awaiting_approval
  output?: string | null;
  error?: string | null;
  startedAt?: string | null;
  ms?: number | null;
};

type EngineActivityItem = {
  message_id: string;
  session_id: string;
  channel: string;
  conversation_id: string | null;
  customer_message: string | null;
  kind?: string; // "message" | "approval approve" | "approval reject"
  reply: string;
  at: string;
  timeline: EngineStep[];
};

/** Same shape the activity panel already renders for in-app turns. */
export type ActivityTurn = {
  id: string;
  threadId: string;
  channel: string;
  kind: string;
  customerMessage: string | null;
  reply: string;
  trace: { subagent: string; task: string }[];
  steps: AgentStepOut[];
  ms: number | null;
  pendingApproval: boolean;
  takenOver: boolean;
  createdAt: string;
};

type AgentStepOut = {
  tool: string;
  ok: boolean;
  ms: number;
  note?: string;
  agent?: string;
  rows?: string[];
  parallel?: boolean;
};

/** Engine timeline -> the trace/steps the dashboard's AgentTrace renders. */
function toTraceAndSteps(timeline: EngineStep[]) {
  const delegations = timeline.filter((s) => s.kind === "delegate");
  return {
    trace: delegations.map((s) => ({ subagent: s.specialist || "specialist", task: s.summary || "" })),
    steps: timeline
      .filter((s) => s.kind === "tool")
      .flatMap((s): AgentStepOut[] => {
        const base = { tool: s.tool || "tool", ms: s.ms ?? 0, agent: s.agent };
        if (s.status === "awaiting_approval") return [{ ...base, ok: true, note: "waiting for approval" }];
        if (s.status === "failed") return [{ ...base, ok: false, note: (s.error || "error").slice(0, 80) }];
        const step = { ...base, ...summarizeToolResult(s.output ?? "") };
        // Search runs the knowledge graph inside it; show that as its own step.
        const graph = s.tool === "search_knowledge_base" ? graphStepFrom(s.output ?? "") : null;
        return graph ? [step, { ...graph, agent: s.agent }] : [step];
      }),
    totalMs: delegations.reduce((n, s) => n + (s.ms ?? 0), 0),
  };
}

function toTurn(item: EngineActivityItem): ActivityTurn {
  const { trace, steps, totalMs } = toTraceAndSteps(item.timeline);
  const pending = item.timeline.some((s) => s.status === "awaiting_approval");
  return {
    id: `engine:${item.message_id}`,
    threadId: item.session_id,
    channel: item.channel,
    kind: item.kind || "message",
    customerMessage: item.customer_message,
    reply: item.reply,
    trace,
    steps,
    ms: totalMs || null,
    pendingApproval: pending,
    takenOver: false,
    // engine timestamps are naive UTC
    createdAt: item.at.endsWith("Z") || /[+-]\d\d:\d\d$/.test(item.at) ? item.at : `${item.at}Z`,
  };
}

/**
 * This bot's recent agent replies from the engine (every channel), newest first.
 * Returns [] when the engine is off, the bot isn't on the engine, or it's down —
 * the dashboard must keep working on in-app activity alone.
 */
export async function engineActivity(chatbotId: string, since?: Date, limit = 30): Promise<ActivityTurn[]> {
  if (!engineEnabled()) return [];
  const qs = new URLSearchParams({ limit: String(Math.min(limit, 100)) });
  // engine compares against naive UTC
  if (since) qs.set("since", since.toISOString().replace("Z", ""));
  try {
    const r = await fetch(`${ENGINE_URL}/engine/bots/${encodeURIComponent(chatbotId)}/activity?${qs}`, {
      headers: { "X-Engine-Key": ENGINE_KEY },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (r.status === 404) return []; // bot not linked to the engine
    if (!r.ok) {
      console.error("[engine] activity HTTP", r.status);
      return [];
    }
    const data = (await r.json()) as { items?: EngineActivityItem[] };
    const turns = (data.items ?? []).map(toTurn);
    // engine times carry microseconds; JS dates don't — without this the newest
    // turn would come back on every poll.
    return since ? turns.filter((t) => Date.parse(t.createdAt) > since.getTime()) : turns;
  } catch (err) {
    console.error("[engine] activity unavailable:", (err as any)?.message);
    return [];
  }
}

export type EngineTurnResult = {
  reply: string;
  /** Actions held for the owner when the turn paused. */
  pendingActions: PendingAction[];
  trace: { subagent: string; task: string }[];
  steps: AgentStepOut[];
  /** engineTurnStream only: true when the reply already went out through onChunk. */
  streamed?: boolean;
};

/** A bot's WhatsApp number as the engine reports it (never any secret). */
export type EngineWhatsApp = {
  connected: boolean;
  status?: string;
  transport?: string;
  phone?: string;
  verified_name?: string;
  quality_rating?: string;
  waba_id?: string;
  onboarded_via?: string;
  connected_at?: string | null;
  last_error?: string;
};

/** EngineRequestError.step when the bot has no agent on the engine yet. */
export const NOT_LINKED = "not_linked";

export class EngineRequestError extends Error {
  constructor(public status: number, message: string, public step?: string) {
    super(message);
  }
}

/**
 * WhatsApp connection calls for one bot (Embedded Signup). Unlike engineTurn these
 * never fall back: if the engine is off or the bot isn't on it, the owner is told.
 */
export async function engineWhatsApp(
  chatbotId: string,
  method: "GET" | "POST" | "DELETE",
  body?: { code: string; waba_id: string; phone_number_id: string; business_id?: string; page_url?: string; redirect_uri?: string }
): Promise<EngineWhatsApp | { disconnected: boolean }> {
  if (!engineEnabled()) throw new EngineRequestError(503, "The Torri agent engine is not configured.");
  const path = method === "POST" ? "/whatsapp/embedded-signup" : "/whatsapp";
  let r: Response;
  try {
    r = await fetch(`${ENGINE_URL}/engine/bots/${encodeURIComponent(chatbotId)}${path}`, {
      method,
      headers: { "X-Engine-Key": ENGINE_KEY, ...(body ? { "Content-Type": "application/json" } : {}) },
      cache: "no-store",
      signal: AbortSignal.timeout(60_000),
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new EngineRequestError(503, "The Torri agent engine is unreachable. Please try again.");
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const detail = data?.detail;
    if (r.status === 404 && detail === "bot not linked") {
      throw new EngineRequestError(409, "This assistant isn't set up on the Torri agent engine yet.", NOT_LINKED);
    }
    const message =
      (typeof detail === "object" && detail?.message) ||
      (typeof detail === "string" ? detail : "") ||
      "WhatsApp connection failed.";
    throw new EngineRequestError(r.status, message, typeof detail === "object" ? detail?.step : undefined);
  }
  return data;
}

/** Linked-bot cache: an unlinked bot costs one engine call per minute, not per message. */
const notLinkedUntil = new Map<string, number>();
const NOT_LINKED_TTL_MS = 60_000;

/** While the engine is unreachable, skip it for a short while instead of on every message. */
let engineDownUntil = 0;
const ENGINE_DOWN_TTL_MS = 30_000;
/** Statuses a proxy/tunnel returns when nothing is answering behind it. */
const UNREACHABLE_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);

function markEngineDown(reason: string) {
  engineDownUntil = Date.now() + ENGINE_DOWN_TTL_MS;
  console.warn(`[engine] unreachable (${reason}); using the in-app agent for ${ENGINE_DOWN_TTL_MS / 1000}s`);
}

/** Register a bot the engine doesn't know yet. Returns false (and logs) on failure. */
async function autoRegister(chatbotId: string): Promise<boolean> {
  try {
    // Imported lazily: engine-link imports this module.
    const { registerBotOnEngine } = await import("./engine-link");
    await registerBotOnEngine(chatbotId);
    console.log(`[engine] registered ${chatbotId} on first message`);
    return true;
  } catch (err) {
    console.warn(`[engine] auto-register failed for ${chatbotId}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

/** One app turn as the engine's /chat and /chat/stream take it. */
type EngineTurnRequest = {
  threadId: string;
  message?: string;
  decision?: { type: "approve" } | { type: "reject"; message?: string };
  channel?: string;
  verifiedPhone?: string;
  /** Website widget: this browser's random visitor id (continuity only, never proof). */
  visitorId?: string;
  /** The bot's saved model (chatbot-settings.model). The engine answers on it,
   * through the AI Gateway, instead of its own published model. */
  model?: string;
  /** The bot's saved temperature; sent only for a model that accepts one. */
  temperature?: number | string | null;
};

/**
 * POST one app turn to /chat or /chat/stream, with what both share: null when
 * this bot is not on the engine, the engine is off or can't be reached, or the
 * turn crashed (5xx), so the caller runs the in-app agent and an engine outage
 * never takes every bot down; a bot the engine doesn't know yet is registered
 * from its saved settings and the turn is sent once more. Any other response
 * is returned for the caller to read.
 */
async function postTurn(
  chatbotId: string,
  path: "chat" | "chat/stream",
  turn: EngineTurnRequest
): Promise<Response | null> {
  if (!engineEnabled()) return null;
  if ((notLinkedUntil.get(chatbotId) ?? 0) > Date.now()) return null;
  if (engineDownUntil > Date.now()) return null;
  const model = engineTurnModel(turn.model, turn.temperature, await listGatewayModels());
  for (let attempt = 1; ; attempt++) {
    let r: Response;
    try {
      r = await fetch(`${ENGINE_URL}/engine/bots/${encodeURIComponent(chatbotId)}/${path}`, {
        method: "POST",
        headers: {
          "X-Engine-Key": ENGINE_KEY,
          "Content-Type": "application/json",
          ...(path === "chat/stream" ? { Accept: "text/event-stream" } : {}),
        },
        cache: "no-store",
        // Covers reading the whole response, the stream included.
        signal: AbortSignal.timeout(170_000),
        body: JSON.stringify({
          thread_id: turn.threadId,
          message: turn.message ?? null,
          decision: turn.decision ?? null,
          channel: turn.channel || "web",
          verified_phone: turn.verifiedPhone || "",
          visitor_id: turn.visitorId || "",
          model: model.model,
          ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
        }),
      });
    } catch (err) {
      markEngineDown(err instanceof Error ? err.message : "fetch failed");
      return null;
    }
    if (UNREACHABLE_STATUSES.has(r.status)) {
      markEngineDown(`HTTP ${r.status}`);
      return null;
    }
    if (r.status === 404) {
      const detail = await r.clone().json().catch(() => ({}));
      if (detail?.detail === "bot not linked") {
        // Any bot joins the engine on its first message. If registering fails,
        // the in-app agent answers and registration is tried again after the
        // cool-down.
        if (attempt === 1 && (await autoRegister(chatbotId))) continue;
        notLinkedUntil.set(chatbotId, Date.now() + NOT_LINKED_TTL_MS);
        return null;
      }
    }
    if (r.status >= 500) {
      // The engine answered but the turn crashed (e.g. a tool backend it depends
      // on is down). A reply from the in-app agent beats "Sorry, I couldn't
      // answer" for the customer; the engine is still tried on the next message.
      const detail = await r.text().catch(() => "");
      console.warn(`[engine] turn failed (HTTP ${r.status}) for ${chatbotId}; using the in-app agent. ${detail.slice(0, 200)}`);
      return null;
    }
    return r;
  }
}

/**
 * Run one turn of an app conversation on the engine. Returns null when the
 * in-app agent should answer instead (see postTurn). Throws only on a 4xx (a
 * bad request the in-app agent can't fix either).
 */
export async function engineTurn(chatbotId: string, turn: EngineTurnRequest): Promise<EngineTurnResult | null> {
  const r = await postTurn(chatbotId, "chat", turn);
  if (!r) return null;
  if (!r.ok) throw new Error(`engine turn failed (HTTP ${r.status})`);
  const data = await r.json();
  const { trace, steps } = toTraceAndSteps(data.timeline ?? []);
  return { reply: String(data.reply ?? ""), pendingActions: data.pending_actions ?? [], trace, steps };
}

/**
 * An engine without /chat/stream (deployed before it) answers 404 "Not Found"
 * or 405 there. Remember that for a while, so each message goes straight to
 * /chat instead of asking for the stream first every time.
 */
let streamMissingUntil = 0;
const STREAM_MISSING_TTL_MS = 10 * 60_000;

/** A fetch body as an async sequence of byte chunks; stops the download when the reader stops early. */
async function* bodyChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * engineTurn, streamed: the reply text goes to `onChunk` as the engine writes
 * it (POST /engine/bots/{id}/chat/stream). Same fallbacks as engineTurn before
 * the first chunk, and a turn that fails before any text also returns null, so
 * the in-app agent answers instead. Once a chunk was sent the in-app agent
 * must not answer on top of it, so a later failure throws
 * EngineStreamBrokenError.
 *
 * When the engine has no stream endpoint yet, the turn runs on blocking /chat
 * and the result has `streamed: false`: nothing went through onChunk.
 */
export async function engineTurnStream(
  chatbotId: string,
  turn: EngineTurnRequest,
  onChunk: (text: string) => void
): Promise<EngineTurnResult | null> {
  const blocking = async () => {
    const r = await engineTurn(chatbotId, turn);
    return r && { ...r, streamed: false };
  };
  if (streamMissingUntil > Date.now()) return blocking();
  const r = await postTurn(chatbotId, "chat/stream", turn);
  if (!r) return null;
  if (r.status === 404 || r.status === 405) {
    const detail = r.status === 404 ? (await r.json().catch(() => ({})))?.detail : undefined;
    // FastAPI's answer for a route it doesn't have. Any other 404 is about this
    // turn, not the engine, so it doesn't turn streaming off for every bot.
    if (r.status === 405 || detail === "Not Found" || detail === undefined) {
      streamMissingUntil = Date.now() + STREAM_MISSING_TTL_MS;
      console.warn(
        `[engine] no /chat/stream (HTTP ${r.status}); replies come whole from /chat for ${STREAM_MISSING_TTL_MS / 60_000} min`
      );
    }
    return blocking();
  }
  if (!r.ok) throw new Error(`engine turn failed (HTTP ${r.status})`);
  if (!r.body) {
    console.warn(`[engine] /chat/stream answered with no body for ${chatbotId}; using the in-app agent`);
    return null;
  }
  const out = await engineStreamTurn(bodyChunks(r.body), onChunk);
  if (out.kind === "fallback") {
    // Like a 5xx: the engine answered but the turn crashed before any text.
    console.warn(`[engine] stream failed before any text for ${chatbotId}; using the in-app agent. ${out.reason}`);
    return null;
  }
  const { trace, steps } = toTraceAndSteps(out.timeline);
  return { reply: out.reply, pendingActions: out.pendingActions, trace, steps, streamed: true };
}

export interface EngineBotProfile {
  businessName: string;
  instructions: string;
  bookingApproval: boolean;
  commerce: boolean;
  timezone?: string;
}

/** Matches the engine's limit (MAX_INSTRUCTIONS in agent/src/api/routes/engine.py). */
export const MAX_ENGINE_INSTRUCTIONS = 24_000;
const VOICE_SECTION = "About this business (from the owner's setup):";
const CUT_NOTE = "\n\n[Some of the owner's instructions were shortened to fit.]\n\n";

/**
 * Fit the owner's instructions into the engine's limit without losing what matters most:
 * the voice-setup "About this business" section (the business facts) is always kept whole,
 * then as much of the rest as fits, from the start. Returns whether anything was cut.
 */
export function fitInstructions(text: string, limit = MAX_ENGINE_INSTRUCTIONS): { text: string; cut: boolean } {
  const all = text || "";
  if (all.length <= limit) return { text: all, cut: false };
  const at = all.indexOf(VOICE_SECTION);
  const about = at >= 0 ? all.slice(at).slice(0, limit) : "";
  const rest = at >= 0 ? all.slice(0, at).trimEnd() : all;
  const room = limit - about.length - CUT_NOTE.length;
  const head = room > 0 ? rest.slice(0, room).trimEnd() : "";
  return { text: [head, about].filter(Boolean).join(CUT_NOTE).slice(0, limit) || all.slice(0, limit), cut: true };
}

/**
 * Create (or update) this bot's agent on the engine. Idempotent. Once it exists
 * the engine also answers this bot's app conversations (engineTurn), so the
 * not-linked cache is cleared here.
 */
export async function engineRegisterBot(chatbotId: string, profile: EngineBotProfile): Promise<void> {
  if (!engineEnabled()) throw new EngineRequestError(503, "The Torri agent engine is not configured.");
  const fitted = fitInstructions(profile.instructions);
  if (fitted.cut) {
    console.warn(
      `[engine] instructions for ${chatbotId} are ${profile.instructions.length} chars; shortened to ${fitted.text.length} (voice-setup section kept)`
    );
  }
  let r: Response;
  try {
    r = await fetch(`${ENGINE_URL}/engine/bots/${encodeURIComponent(chatbotId)}/concierge`, {
      method: "PUT",
      headers: { "X-Engine-Key": ENGINE_KEY, "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        business_name: profile.businessName.slice(0, 200) || "Our business",
        instructions: fitted.text,
        booking_approval: profile.bookingApproval,
        commerce: profile.commerce,
        timezone: profile.timezone || "",
      }),
    });
  } catch {
    throw new EngineRequestError(503, "The Torri agent engine is unreachable. Please try again.");
  }
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    console.error(`[engine] registering ${chatbotId} failed: ${r.status} ${JSON.stringify(data?.detail ?? "").slice(0, 200)}`);
    throw new EngineRequestError(r.status >= 500 ? 503 : r.status, "Couldn't set up the agent for WhatsApp. Please try again.");
  }
  notLinkedUntil.delete(chatbotId);
}

/**
 * Owner-facing customer memory (engine /engine/bots/{id}/customers...). `path`
 * is relative to that prefix ("" lists; "<id>/notes" adds a note). Returns the
 * engine's status and JSON body so the API route can pass both through.
 */
export async function engineCustomers(
  chatbotId: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  query?: URLSearchParams,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  if (!engineEnabled()) return { status: 503, data: { error: "engine_disabled" } };
  const qs = query && query.toString() ? `?${query}` : "";
  const url = `${ENGINE_URL}/engine/bots/${encodeURIComponent(chatbotId)}/customers${path ? `/${path}` : ""}${qs}`;
  try {
    const r = await fetch(url, {
      method,
      cache: "no-store",
      headers: { "X-Engine-Key": ENGINE_KEY, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text.slice(0, 200) };
    }
    return { status: r.status, data };
  } catch {
    return { status: 502, data: { error: "engine_unreachable" } };
  }
}
