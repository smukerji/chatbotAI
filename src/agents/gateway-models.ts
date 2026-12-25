/**
 * Chat models through the Vercel AI Gateway (spec #121, ticket #122).
 *
 * Every chat model call goes through the gateway, OpenAI included, so a bot
 * can run on any provider's model with one key. This file is the one place
 * that knows the gateway's address, its key, which of its models can run the
 * agent, and how a saved `chatbot-settings.model` maps to a gateway name.
 *
 * No imports on purpose: the offline tests load it directly
 * (scripts/gateway-models.test.ts).
 */

/** The team's access policy requires Regional Hosting, so calls go to the US
 * endpoint; `ai-gateway.vercel.sh` answers 403. `AI_GATEWAY_BASE_URL`
 * overrides it (the engine reads the same name). */
export const GATEWAY_BASE_URL = (process.env.AI_GATEWAY_BASE_URL || "https://us.ai-gateway.vercel.sh/v1").replace(
  /\/+$/,
  ""
);

/** New bots start on this, and an empty saved model means it. */
export const DEFAULT_MODEL = "openai/gpt-4o";

/** Where old OpenAI names the gateway can't run are moved to. */
export const LEGACY_REPLACEMENT_MODEL = "openai/gpt-4o";

/** What a reply is retried on when the bot's chosen model fails (#123). The
 * engine keeps the same value (#125). */
export const FALLBACK_MODEL = "openai/gpt-4o";

/** The gateway key. `AI_GATEWAY_API_KEY` is the name the engine also reads;
 * `VERCEL_AI_API_KEY` is accepted because that is what was first set. */
export function gatewayApiKey(): string | undefined {
  return process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_AI_API_KEY || undefined;
}

/**
 * Old bare OpenAI names the gateway can't run, with their `-preview` and
 * dated variants (gpt-4-0613, o1-2024-12-17, gpt-4.1-2025-04-14...): some
 * can't take forced tool calls, and the gpt-4.1 family isn't served in the US
 * region the gateway is pinned to.
 */
const LEGACY_NAME =
  /^(gpt-3\.5-turbo|gpt-4|gpt-4\.1|gpt-4\.1-mini|gpt-4\.1-nano|o1|o3|o4-mini)(-preview)?(-\d{4}(-\d{2}-\d{2})?)?$/;

/**
 * The gateway name for a saved model, wherever a saved model is read. Old
 * bots keep their bare OpenAI names in the database; there is no migration.
 *
 *   ""            → openai/gpt-4o
 *   "creator/x"   → unchanged
 *   "gpt-4", "gpt-4.1", "o1" → openai/gpt-4o (and their -preview / dated variants)
 *   "gpt-4o"      → openai/gpt-4o
 */
export function normalizeModel(saved?: string | null): string {
  const name = (saved ?? "").trim();
  if (!name) return DEFAULT_MODEL;
  if (name.includes("/")) return name;
  if (LEGACY_NAME.test(name)) return LEGACY_REPLACEMENT_MODEL;
  return `openai/${name}`;
}

export type GatewayModel = {
  /** Gateway name, saved as `chatbot-settings.model`: `anthropic/claude-sonnet-5.6`. */
  id: string;
  name: string;
  /** The gateway's `owned_by`: openai, anthropic, google... */
  provider: string;
  contextWindow: number | null;
  /** US dollars per 1M input tokens, or null when the gateway gives no price. */
  inputPrice: number | null;
  /** US dollars per 1M output tokens, or null when the gateway gives no price. */
  outputPrice: number | null;
  /** False for models whose gateway entry says `temperature: false`. */
  acceptsTemperature: boolean;
};

/** Gateway prices are US dollars per token, as strings. */
function perMillion(price: unknown): number | null {
  const n = typeof price === "string" || typeof price === "number" ? Number(price) : NaN;
  if (!Number.isFinite(n)) return null;
  // Round away float noise: 0.0000025 * 1e6 is 2.4999999999999996.
  return Math.round(n * 1e6 * 1e6) / 1e6;
}

/**
 * Models the gateway lists with `tool_choice` and calls eligible, but that
 * failed every forced tool call when tried on 2026-12-25. The gateway's list
 * has nothing to tell them apart by.
 */
const CANNOT_FORCE_TOOLS = new Set([
  // 400: no tool use, or no forced tool choice
  "deepseek/deepseek-r1",
  "meta/llama-3.1-70b",
  "meta/llama-3.1-8b",
  "meta/llama-3.3-70b",
  "meta/llama-4-maverick",
  "meta/llama-4-scout",
  // 400: tools need xAI beta access
  "spacexai/grok-4.20-multi-agent",
  "spacexai/grok-4.20-multi-agent-beta",
  // Answer in text and ignore the forced tool
  "nvidia/nemotron-nano-12b-v2-vl",
  "nvidia/nemotron-nano-9b-v2",
  "openai/gpt-oss-safeguard-120b",
]);

/**
 * The models that can run the agent, from a `/v1/models` response. The agent
 * forces tool calls (`toolChoice: "required"`) and hands work to subagents
 * through a tool, so a model without tool choice can't run it. `-batch`
 * entries are the same model on the slow batch API. When the response says
 * which models this team may use (`model_eligibility`, see
 * listGatewayModels), only the eligible ones are kept.
 */
export function toGatewayModels(response: unknown): GatewayModel[] {
  const data = (response as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: GatewayModel[] = [];
  for (const m of data) {
    if (!m || typeof m !== "object") continue;
    const id = typeof m.id === "string" ? m.id : "";
    if (!id || id.endsWith("-batch") || CANNOT_FORCE_TOOLS.has(id)) continue;
    if (m.model_eligibility && m.model_eligibility.status !== "eligible") continue;
    if (m.type !== "language") continue;
    if (!Array.isArray(m.tags) || !m.tags.includes("tool-use")) continue;
    if (!Array.isArray(m.supported_parameters) || !m.supported_parameters.includes("tool_choice")) continue;
    out.push({
      id,
      name: typeof m.name === "string" && m.name ? m.name : id,
      provider: typeof m.owned_by === "string" && m.owned_by ? m.owned_by : id.split("/")[0],
      contextWindow: typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : null,
      inputPrice: perMillion(m.pricing?.input),
      outputPrice: perMillion(m.pricing?.output),
      acceptsTemperature: m.temperature !== false,
    });
  }
  return out;
}

/**
 * The temperature to send, or undefined to send none. Sent only when the
 * model is known to accept it: a model missing from the list (or no list,
 * because the gateway couldn't be reached) gets none rather than a request
 * it might reject.
 */
export function temperatureFor(
  model: Pick<GatewayModel, "acceptsTemperature"> | null | undefined,
  saved: unknown
): number | undefined {
  if (!model?.acceptsTemperature) return undefined;
  const t = typeof saved === "string" && saved.trim() !== "" ? Number(saved) : saved;
  return typeof t === "number" && Number.isFinite(t) ? t : undefined;
}

/**
 * The model an engine turn carries (#125): the saved model's gateway name,
 * with the saved temperature only when that model is on the list and accepts
 * one. The engine uses it instead of its own published model.
 */
export function engineTurnModel(
  saved: string | null | undefined,
  savedTemperature: unknown,
  models: GatewayModel[] | null
): { model: string; temperature?: number } {
  const model = normalizeModel(saved);
  const temperature = temperatureFor(models?.find((m) => m.id === model), savedTemperature);
  return temperature === undefined ? { model } : { model, temperature };
}

/**
 * The models OpenAI's own chat endpoint answers on, and whether each accepts
 * a temperature. Old bot-v1 bots call OpenAI directly (src/pages/api/chat.js,
 * #126), and the gateway's list can't say which of its `openai/` models that
 * works for: when tried on 2026-12-25, 39 of 59 were refused (the `-fast`,
 * `-pro`, codex and gpt-oss models, and ones OpenAI has retired).
 */
const DIRECT_OPENAI_MODELS = new Map<string, { acceptsTemperature: boolean }>([
  ["openai/gpt-4o", { acceptsTemperature: true }],
  ["openai/gpt-4o-mini", { acceptsTemperature: true }],
  ["openai/gpt-4.1", { acceptsTemperature: true }],
  ["openai/gpt-4.1-mini", { acceptsTemperature: true }],
  ["openai/gpt-5.2", { acceptsTemperature: true }],
  ["openai/gpt-5.4", { acceptsTemperature: true }],
  ["openai/gpt-5.4-mini", { acceptsTemperature: true }],
  ["openai/gpt-5.4-nano", { acceptsTemperature: true }],
  ["openai/gpt-5.5", { acceptsTemperature: false }],
  ["openai/gpt-5.6-luna", { acceptsTemperature: false }],
  ["openai/gpt-5.6-sol", { acceptsTemperature: false }],
  ["openai/gpt-5.6-terra", { acceptsTemperature: false }],
  ["openai/gpt-6-astra", { acceptsTemperature: false }],
  ["openai/gpt-6-luna", { acceptsTemperature: false }],
  ["openai/gpt-6-sol", { acceptsTemperature: false }],
  ["openai/gpt-6.1-sol", { acceptsTemperature: false }],
  ["openai/gpt-6.1-terra", { acceptsTemperature: false }],
  ["openai/gpt-6.2-astra", { acceptsTemperature: false }],
  ["openai/gpt-6.2-sol", { acceptsTemperature: false }],
  ["openai/gpt-6.3-astra", { acceptsTemperature: false }],
]);

/** Whether a bot-v1 bot can run on this model (a gateway name). */
export function isDirectOpenAIModel(id: string): boolean {
  return DIRECT_OPENAI_MODELS.has(id);
}

/** The listed models a bot-v1 bot can run on, for the picker. */
export function directOpenAIModels(models: GatewayModel[]): GatewayModel[] {
  return models.flatMap((m) => {
    const direct = DIRECT_OPENAI_MODELS.get(m.id);
    return direct ? [{ ...m, ...direct }] : [];
  });
}

/**
 * What a bot-v1 reply sends to OpenAI: the saved model's bare name, or the
 * fallback's when OpenAI can't answer on it, and a temperature (0 when none is
 * saved) only where the model accepts one.
 */
export function directOpenAICall(
  saved: string | null | undefined,
  savedTemperature: unknown
): { model: string; temperature?: number } {
  const chosen = normalizeModel(saved);
  const id = isDirectOpenAIModel(chosen) ? chosen : FALLBACK_MODEL;
  const model = id.slice("openai/".length);
  const direct = DIRECT_OPENAI_MODELS.get(id);
  return direct?.acceptsTemperature ? { model, temperature: temperatureFor(direct, savedTemperature) ?? 0 } : { model };
}

const LIST_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
let cached: { at: number; models: GatewayModel[] } | null = null;
let inflight: Promise<GatewayModel[] | null> | null = null;

/**
 * The gateway's models that can run the agent, cached in memory for an hour.
 * With the key, `include_availability` makes the gateway mark each model as
 * eligible or not under the team's own settings (data retention, providers,
 * allowlist), so a blocked model is never offered. Without a key the app
 * calls OpenAI directly (chat-model.ts), so only OpenAI's models are listed.
 * Null when the list can't be fetched and nothing is cached; an expired list
 * is still returned when a refresh fails.
 */
export async function listGatewayModels(): Promise<GatewayModel[] | null> {
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.models;
  inflight ??= (async () => {
    try {
      const key = gatewayApiKey();
      const res = await fetch(`${GATEWAY_BASE_URL}/models${key ? "?include_availability" : ""}`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        // Next would otherwise keep its own copy, and one key's answer.
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const listed = toGatewayModels(await res.json());
      const models = key ? listed : listed.filter((m) => m.id.startsWith("openai/"));
      if (!models.length) throw new Error("no usable models in the response");
      cached = { at: Date.now(), models };
      return models;
    } catch (err) {
      console.error("[gateway-models] could not fetch the model list:", err);
      return cached?.models ?? null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** One model's entry from the list, or null when it isn't there or the list
 * can't be fetched. */
export async function findGatewayModel(id: string): Promise<GatewayModel | null> {
  const models = await listGatewayModels();
  return models?.find((m) => m.id === id) ?? null;
}

export type ModelSaveCheck = { ok: true; model: string } | { ok: false; message: string };

/**
 * Whether the settings save may store this model (#124). The name is
 * normalised first, so an old `gpt-4o` is stored as `openai/gpt-4o`. A model
 * not on the list is refused. With no list (the gateway couldn't be reached)
 * the save goes through, and the model is checked again at reply time.
 */
export function checkModelForSave(saved: unknown, models: GatewayModel[] | null): ModelSaveCheck {
  if (typeof saved !== "string" || !saved.trim()) {
    return { ok: false, message: "Pick an AI model for your chatbot." };
  }
  const model = normalizeModel(saved);
  if (!models || models.some((m) => m.id === model)) return { ok: true, model };
  return {
    ok: false,
    message: `"${model}" isn't an AI model your chatbot can use. Pick one from the list.`,
  };
}

/** A context window as the picker shows it: 128000 → "128k", 1048576 → "1M". */
export function formatContext(tokens: number | null): string | null {
  if (!tokens) return null;
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

/** A price per 1M tokens as the picker shows it: 2.5 → "$2.50", 0.075 → "$0.075". */
export function formatPrice(perMillion: number | null): string | null {
  if (perMillion === null) return null;
  if (perMillion === 0) return "free";
  if (perMillion >= 0.1) return `$${perMillion.toFixed(2)}`;
  return `$${+perMillion.toPrecision(2)}`;
}
