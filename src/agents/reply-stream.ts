/**
 * Builds the SSE event sequence a chat reply is sent as. Pure: no I/O, no
 * database — chunks and final details in, bytes out.
 *
 * The sequence is the one ResponseStream.ts (ChatV2) already reads:
 *   response.created -> response.output_item.added (message) ->
 *   response.output_text.delta (one per chunk) -> torri.agent_meta ->
 *   response.completed (empty output, so the client never sees a
 *   function_call item) -> [DONE]
 *
 * torri.agent_meta is additive: ResponseStream.ts ignores unknown event types
 * on other paths. The harness runs its own tool calls server-side, so no
 * function_call item is ever produced here.
 *
 * Today every caller passes a single chunk. Streaming replies (voice mode,
 * spec #104) pass many, and may pass `final` as a promise that settles once
 * the agent finishes; it is awaited only after the last chunk is sent.
 */

export type ReplyFinal = {
  trace?: { subagent: string; task: string }[];
  steps?: { tool: string; ok: boolean; ms: number; note?: string }[];
  pendingApprovalId?: string;
  leadChangeId?: string;
  ms?: number;
  /** The turn ran on the agent engine; false for the in-app agent. Sent as `engine` (null when no agent answered). */
  viaEngine?: boolean;
};

/** What a streamed agent turn resolves to: the whole reply text plus its final details. */
export type StreamedReply = ReplyFinal & { text: string };

/**
 * Runs one agent turn that streams its reply and sends it as the chat event
 * sequence: each chunk becomes a delta as soon as `run` passes it to
 * `onChunk`, and the final details follow once `run` resolves.
 *
 * A turn that streamed nothing (a fixed sentence, a path that can't stream
 * yet) has its whole `text` sent as one chunk. `run` must keep `text` equal to
 * the chunks it sent, adding to the end only, so the chunks joined always
 * equal the reply that is saved and counted.
 *
 * If `run` throws, the reply ends with `failText`, after any text already
 * sent, and the final details are empty.
 */
export function agentReplyStream(
  run: (onChunk: (text: string) => void) => Promise<StreamedReply>,
  opts: { failText: string; id?: string; onError?: (err: unknown) => void }
): ReadableStream<Uint8Array> {
  const chunks = new ChunkQueue();
  const final = run((text) => chunks.push(text))
    .then(
      (result) => {
        chunks.push(unsentTail(chunks.sent, result.text));
        return { ...result, viaEngine: result.viaEngine === true };
      },
      (err): ReplyFinal => {
        // Sent as normal text so every widget shows it; an SSE error event only
        // stops the typing indicator. Text already sent is never taken back.
        opts.onError?.(err);
        chunks.push(chunks.sent.trim() ? `\n\n${opts.failText}` : opts.failText);
        return {};
      }
    )
    .finally(() => chunks.end());
  return replyEventStream(chunks, final, opts.id);
}

/** The end of `text` not yet sent as chunks. */
function unsentTail(sent: string, text: string): string {
  if (text.startsWith(sent)) return text.slice(sent.length);
  console.error("[reply-stream] reply text differs from the chunks already sent; sending only the chunks");
  return "";
}

/** An async-iterable queue: chunks pushed while it is being read. */
class ChunkQueue implements AsyncIterable<string> {
  /** Every chunk pushed so far, joined. */
  sent = "";
  private items: string[] = [];
  private ended = false;
  private wake: (() => void) | null = null;

  push(text: string) {
    if (this.ended || !text) return;
    this.sent += text;
    this.items.push(text);
    this.wake?.();
  }

  end() {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.items.length) {
        yield this.items.shift()!;
      } else if (this.ended) {
        return;
      } else {
        await new Promise<void>((resolve) => (this.wake = resolve));
        this.wake = null;
      }
    }
  }
}

export function replyEventStream(
  chunks: AsyncIterable<string> | Iterable<string>,
  final: ReplyFinal | PromiseLike<ReplyFinal>,
  id: string = `deepagents_${Date.now()}`
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      const send = (event: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      send({ type: "response.created", response: { id } });
      send({ type: "response.output_item.added", item: { type: "message" } });
      for await (const delta of chunks) {
        send({ type: "response.output_text.delta", delta });
      }
      const result = await final;
      send({
        type: "torri.agent_meta",
        trace: result.trace ?? [],
        pendingApprovalId: result.pendingApprovalId ?? null,
        leadChangeId: result.leadChangeId ?? null,
        steps: result.steps ?? [],
        ms: result.ms ?? null,
        engine: result.viaEngine ?? null,
      });
      send({ type: "response.completed", response: { id, output: [] } });
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}
