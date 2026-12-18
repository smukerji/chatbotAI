/**
 * Reads one streamed Torri engine turn (POST /engine/bots/{id}/chat/stream) and
 * forwards its reply text to the chat as it arrives. Pure: no fetch, no
 * database, so the whole engine -> chat path is testable offline (spec #104,
 * test seam 2).
 *
 * The engine sends `data: <json>\n\n` events:
 *   {"type":"delta","text":"..."}                      user-facing reply text, in order
 *   {"type":"done","reply","pending_actions","timeline"} same shapes as POST /chat
 *   {"type":"error","message","correlation_id"}        the turn failed; the stream ends
 */

/** An action the engine held for the owner's approval (name, args, description). */
export type PendingAction = { name?: string; args?: Record<string, any>; description?: string };

type EngineEvent =
  | { type: "delta"; text?: string }
  | { type: "done"; reply?: string; pending_actions?: PendingAction[]; timeline?: any[] }
  | { type: "error"; message?: string; correlation_id?: string };

export type EngineStreamOutcome =
  | {
      kind: "done";
      /** Every delta sent to the chat, joined. */
      reply: string;
      pendingActions: PendingAction[];
      /** The engine's raw step timeline (engine-client turns it into trace/steps). */
      timeline: any[];
    }
  /** The turn failed before any text reached the chat: the in-app agent may answer. */
  | { kind: "fallback"; reason: string };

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

/** The JSON payloads of one `data:` frame. */
function framePayloads(frame: string): EngineEvent[] {
  return frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

/** The engine's events, parsed, however the bytes were split. */
async function* engineEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<EngineEvent, void, undefined> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      yield* framePayloads(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
    }
  }
  // A last frame the connection closed on before its blank line.
  yield* framePayloads(buffer + decoder.decode());
}

/**
 * Streams one engine turn into the chat through `onChunk`. A failure before
 * the first chunk resolves to `fallback`, so the in-app agent can answer
 * instead; a failure after it throws EngineStreamBrokenError.
 */
export async function engineStreamTurn(
  body: AsyncIterable<Uint8Array>,
  onChunk: (text: string) => void
): Promise<EngineStreamOutcome> {
  let sent = "";
  let reason = "stream ended without a result";
  try {
    for await (const event of engineEvents(body)) {
      if (event.type === "delta" && event.text) {
        sent += event.text;
        onChunk(event.text);
      } else if (event.type === "done") {
        return { kind: "done", reply: sent, pendingActions: event.pending_actions ?? [], timeline: event.timeline ?? [] };
      } else if (event.type === "error") {
        // correlation_id matches the engine's own log line for this failure.
        reason = `engine error: ${event.message ?? "unknown"} (correlation_id ${event.correlation_id ?? "none"})`;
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
export const HOLDING_SENTENCE = "Let me check on that and get back to you shortly.";

/**
 * The reply text of a finished engine turn.
 *
 * Streamed (`streamed`: its reply already went out through `onChunk`): a turn
 * held for approval gets the holding sentence as one last chunk after the text
 * already sent, which is never taken back, so the chunks joined always equal
 * the returned text.
 *
 * Whole (blocking /chat, nothing sent yet): the reply as is, or just the
 * holding sentence when paused, as it always was. The caller sends it.
 */
export function engineReplyText(
  turn: { reply: string; paused: boolean; streamed: boolean },
  onChunk?: (text: string) => void
): string {
  if (!turn.paused) return turn.reply;
  if (!turn.streamed || !onChunk) return HOLDING_SENTENCE;
  const tail = turn.reply.trim() ? `\n\n${HOLDING_SENTENCE}` : HOLDING_SENTENCE;
  onChunk(tail);
  return turn.reply + tail;
}
