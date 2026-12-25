/**
 * Fallback for a failed model call (#123): when the bot's chosen model fails
 * (gateway error, model removed, provider outage), the same call is run once
 * on the fallback model, so the customer still gets an answer.
 *
 * LangChain's modelFallbackMiddleware does the same, but can't say what
 * failed, and every fallback must be logged with the bot and the model.
 *
 * No imports on purpose: scripts/model-fallback.test.ts loads it directly.
 */

/** A caller that went away (closed widget, timeout) is not a model failure. */
function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown })?.name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * A `wrapModelCall` hook: the call as it is, then once more on `fallback` if
 * it throws. Everything else in the request (tools, forced tool choice from
 * searchFirst) is kept. A normal turn makes exactly the calls it made before.
 *
 * Once the chosen model has failed, later calls go straight to the fallback,
 * so one broken model doesn't cost a failed call on every step of the turn.
 * Build one per turn (buildAgent does): that is how long "later" lasts, and
 * the main agent and its subagents share it.
 */
export function fallbackModelCall<Req extends object, Res>(
  fallback: unknown,
  onFallback: (err: unknown) => void
): (request: Req, handler: (request: Req) => Res | Promise<Res>) => Promise<Res> {
  let failed = false;
  return async (request, handler) => {
    if (failed) return handler({ ...request, model: fallback });
    try {
      return await handler(request);
    } catch (err) {
      if (isAbort(err)) throw err;
      failed = true;
      onFallback(err);
      return handler({ ...request, model: fallback });
    }
  };
}

/** One short line for the server log. */
export function describeError(err: unknown): string {
  const e = err as { status?: unknown; message?: unknown };
  const message = typeof e?.message === "string" ? e.message : String(err);
  // OpenAI SDK errors already start their message with the status.
  const status = typeof e?.status === "number" && !message.startsWith(String(e.status)) ? `${e.status} ` : "";
  return `${status}${message}`.replace(/\s+/g, " ").slice(0, 300);
}
