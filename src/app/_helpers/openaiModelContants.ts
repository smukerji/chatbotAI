/** Context windows, in tokens, of the models that differ from the default. */
export const models: Record<string, number> = {
  "gpt-4": 8192,
  "gpt-3.5-turbo": 16385,
  "gpt-4o": 128000,
};

const DEFAULT_CONTEXT_WINDOW = 128000;

/** A model's context window; 128k for one the table doesn't have. */
export function contextWindowOf(model: string): number {
  return Object.hasOwn(models, model) ? models[model] : DEFAULT_CONTEXT_WINDOW;
}
