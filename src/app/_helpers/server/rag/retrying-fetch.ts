/**
 * fetch for the Pinecone client: retries transport errors (a cold runtime's
 * first connection can stall and fail) and gives each attempt a time limit.
 * In the multi-turn tests single Pinecone queries took up to 27s while the
 * median was 1.5s; without a limit one stalled request held the whole reply.
 * HTTP error responses are returned as they are, never retried here.
 */
export function retryingFetch(
  options: { attempts?: number; attemptTimeoutMs?: number; backoffMs?: number; fetchFn?: typeof fetch } = {}
): typeof fetch {
  const attempts = options.attempts ?? 3;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 4000;
  const backoffMs = options.backoffMs ?? 300;
  const fetchFn = options.fetchFn ?? fetch;

  return (async (input: any, init: any = {}) => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const timeout = AbortSignal.timeout(attemptTimeoutMs);
      // AbortSignal.any exists at runtime (Node 20.3+) but not in this project's
      // TypeScript lib, which failed the Vercel build.
      const signals = AbortSignal as unknown as { any(list: AbortSignal[]): AbortSignal };
      const signal = init?.signal ? signals.any([init.signal, timeout]) : timeout;
      try {
        return await fetchFn(input, { ...init, signal });
      } catch (error) {
        // The caller cancelled: stop, don't retry.
        if (init?.signal?.aborted) throw error;
        lastError = error;
        if (attempt < attempts) await new Promise((r) => setTimeout(r, backoffMs * attempt));
      }
    }
    throw lastError;
  }) as typeof fetch;
}
