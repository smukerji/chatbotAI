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
};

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
      });
      send({ type: "response.completed", response: { id, output: [] } });
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}
