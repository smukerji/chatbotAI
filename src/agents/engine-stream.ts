/**
 * Reads one streamed Torri engine turn (POST /engine/bots/{id}/chat/stream) and
 * forwards its reply text to the chat as it arrives. Pure: no fetch, no
 * database, so the whole engine -> chat path is testable offline (spec #104,
 * test seam 2).
 *
 * The engine sends `data: <json>\n\n` events:
 *   {"type":"delta","text":"..."}                      user-facing reply text, in order
 *   {"type":"done","reply","pending_actions","timeline"} same shapes as POST /chat
 *   {"type":"error","message":"..."}                   the turn failed; the stream ends
 */

type EngineEvent =
  | { type: "delta"; text?: string }
  | { type: "done"; reply?: string; pending_actions?: any[]; timeline?: any[] }
  | { type: "error"; message?: string };

export type EngineStreamOutcome =
  | {
      kind: "done";
      /** Every delta sent to the chat, joined. */
      reply: string;
      pendingActions: {
        name?: string;
        args?: Record<string, any>;
        description?: string;
      }[];
      /** The engine's raw step timeline (engine-client turns it into trace/steps). */
      timeline: any[];
    }
  /** The turn failed before any text reached the chat: the in-app agent may answer. */
  | { kind: "fallback"; reason: string };

/** The engine's `data:` events, parsed, however the bytes were split. */
async function* engineEvents(
  body: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<EngineEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const piece of body) {
    buffer +=
      typeof piece === "string"
        ? piece
        : decoder.decode(piece, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        yield JSON.parse(line.slice(5).trim());
      }
    }
  }
}

/**
 * Thrown when the engine turn fails after some of its reply reached the chat.
 * The in-app agent must not answer on top of a half-sent engine reply: the turn
 * is a failed one, and the chat ends with the error sentence.
 */
export class EngineStreamBrokenError extends Error {
  reason: string;
  sent: string;
  constructor(reason: string, sent: string) {
    super(`engine stream broke after ${sent.length} chars (${reason})`);
    this.reason = reason;
    this.sent = sent;
  }
}

/**
 * Streams one engine turn into the chat through `onChunk`. A failure before
 * the first chunk resolves to `fallback`, so the in-app agent can answer
 * instead; a failure after it throws EngineStreamBrokenError.
 */
export async function engineStreamTurn(
  body: AsyncIterable<Uint8Array | string>,
  onChunk: (text: string) => void,
): Promise<EngineStreamOutcome> {
  let sent = "";
  let reason = "stream ended without a result";
  try {
    for await (const event of engineEvents(body)) {
      if (event.type === "delta" && event.text) {
        sent += event.text;
        onChunk(event.text);
      } else if (event.type === "done") {
        return {
          kind: "done",
          reply: sent,
          pendingActions: event.pending_actions ?? [],
          timeline: event.timeline ?? [],
        };
      } else if (event.type === "error") {
        reason = `engine error: ${event.message ?? "unknown"}`;
        break;
      }
    }
  } catch (err) {
    // The connection dropped or timed out while the reply was being read.
    reason = `stream read failed: ${err instanceof Error ? err.message : err}`;
  }
  if (sent) throw new EngineStreamBrokenError(reason, sent);
  return { kind: "fallback", reason };
}

/** What the customer is told when a turn is held for the owner's approval. */
export const HOLDING_SENTENCE =
  "Let me check on that and get back to you shortly.";

/**
 * The whole reply once a streamed engine turn is done. A turn held for approval
 * gets the holding sentence as one last chunk after the text already sent, which
 * is never taken back, so the chunks joined always equal the returned reply.
 */
export function finishEngineReply(
  streamed: string,
  paused: boolean,
  onChunk: (text: string) => void,
): string {
  if (!paused) return streamed;
  const tail = streamed.trim() ? `\n\n${HOLDING_SENTENCE}` : HOLDING_SENTENCE;
  onChunk(tail);
  return streamed + tail;
}
