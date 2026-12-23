import { ChatOpenAI } from "@langchain/openai";
import { createMiddleware } from "langchain";
import {
  FALLBACK_MODEL,
  GATEWAY_BASE_URL,
  findGatewayModel,
  gatewayApiKey,
  temperatureFor,
} from "./gateway-models";
import { describeError, fallbackModelCall } from "./model-fallback";

let warnedNoKey = false;

/** Tries on the chosen model before falling back: 1 retry instead of
 * LangChain's 6, so an outage costs the customer seconds, not a minute. */
const RETRIES_BEFORE_FALLBACK = 1;

/**
 * One chat model (a normalised name, e.g. `anthropic/claude-sonnet-5.6`)
 * through the Vercel AI Gateway, with the saved temperature when that model
 * accepts one.
 */
export async function buildChatModel(
  model: string,
  savedTemperature?: unknown,
  options: { maxRetries?: number } = {}
): Promise<ChatOpenAI> {
  const temperature = temperatureFor(await findGatewayModel(model), savedTemperature);
  const common = {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
  };
  const key = gatewayApiKey();
  if (key) {
    return new ChatOpenAI({ model, apiKey: key, configuration: { baseURL: GATEWAY_BASE_URL }, ...common });
  }

  // A deployment without the gateway key (production until a person sets it)
  // keeps answering on OpenAI directly rather than failing every message.
  // Other providers need the gateway, so those bots answer on the fallback.
  if (!warnedNoKey) {
    warnedNoKey = true;
    console.warn("[agents] AI_GATEWAY_API_KEY is not set: OpenAI models run directly on OpenAI");
  }
  const direct = model.startsWith("openai/") ? model : FALLBACK_MODEL;
  return new ChatOpenAI({
    model: direct.slice("openai/".length),
    apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY,
    ...common,
  });
}

/**
 * The models a bot's turn runs on: its chosen model, and a middleware that
 * retries a failed model call on FALLBACK_MODEL (none when the chosen model
 * is the fallback). deepagents gives the main agent's middleware only to its
 * general-purpose subagent, so the caller adds `fallback` to every declared
 * subagent too.
 */
export async function buildAgentModels(chatbotId: string, model: string, savedTemperature?: unknown) {
  if (model === FALLBACK_MODEL) {
    return { model: await buildChatModel(model, savedTemperature), fallback: null };
  }
  const [primary, backup] = await Promise.all([
    buildChatModel(model, savedTemperature, { maxRetries: RETRIES_BEFORE_FALLBACK }),
    buildChatModel(FALLBACK_MODEL, savedTemperature),
  ]);
  const fallback = createMiddleware({
    name: "GatewayModelFallback",
    wrapModelCall: fallbackModelCall<any, any>(backup, (err) =>
      console.warn(
        `[agents] model fallback · bot ${chatbotId} · ${model} failed: ${describeError(err)} · retrying on ${FALLBACK_MODEL}`
      )
    ),
  });
  return { model: primary, fallback };
}
