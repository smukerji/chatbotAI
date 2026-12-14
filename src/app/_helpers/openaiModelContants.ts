/// Context window (tokens) per chat model. Models not listed fall back to
/// DEFAULT_CONTEXT_WINDOW so token budgeting never works with `undefined`.
export const models: Record<string, number> = {
  "gpt-3.5-turbo": 16385,
  "gpt-4o": 128000,
  "gpt-4o-mini": 128000,
  "gpt-4.1": 128000,
  "gpt-4.1-mini": 128000,
  "gpt-4.1-nano": 128000,
};

export const DEFAULT_CHAT_MODEL = "gpt-4o";
const DEFAULT_CONTEXT_WINDOW = 128000;

/// OpenAI has shut these down (requests now fail with 404 "model ... has been
/// deprecated"). Bots that still store them are served by the replacement.
const RETIRED_MODELS: Record<string, string> = {
  "gpt-4": "gpt-4o",
  "gpt-4-0613": "gpt-4o",
  "gpt-4-0314": "gpt-4o",
  "gpt-4-32k": "gpt-4o",
};

export function resolveChatModel(model?: string | null): string {
  if (!model) return DEFAULT_CHAT_MODEL;
  return RETIRED_MODELS[model] ?? model;
}

export function contextWindow(model: string): number {
  return models[model] ?? DEFAULT_CONTEXT_WINDOW;
}
