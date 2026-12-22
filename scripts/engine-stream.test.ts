/**
 * Offline tests for streaming Torri engine replies into the chat (voice mode
 * spec #104, ticket #108, test seam 2). Raw engine stream text goes in; the
 * chat event sequence ChatV2 reads comes out. No database, no AI, no server.
 *
 *   node --experimental-strip-types --test scripts/engine-stream.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentReplyStream, type StreamedReply } from "../src/agents/reply-stream.ts";
import { engineReplyText, engineStreamTurn, HOLDING_SENTENCE } from "../src/agents/engine-stream.ts";

const FAIL = "Sorry, I couldn't answer that just now. Please try again in a moment.";
const ID = "deepagents_1";

const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;

/** The engine's body as it arrives over the network: bytes, in the pieces given. */
async function* body(pieces: string[]) {
  const encoder = new TextEncoder();
  for (const piece of pieces) {
    await Promise.resolve();
    yield encoder.encode(piece);
  }
}

/**
 * One web turn on an engine bot, as runOnEngine runs it: stream the engine's
 * reply into the chat; fall back to the in-app agent only when the engine
 * failed before any text was sent; a paused turn gets the holding sentence.
 */
function engineTurnToChat(pieces: string[], inApp = "In-app answer."): ReadableStream<Uint8Array> {
  return agentReplyStream(
    async (onChunk): Promise<StreamedReply> => {
      const out = await engineStreamTurn(body(pieces), onChunk);
      if (out.kind === "fallback") return { text: inApp };
      const paused = out.pendingActions.length > 0;
      const text = engineReplyText({ reply: out.reply, paused, streamed: true }, onChunk);
      return { text, pendingApprovalId: paused ? "bot:thread" : undefined };
    },
    { failText: FAIL, id: ID }
  );
}

async function chatEvents(stream: ReadableStream<Uint8Array>): Promise<any[]> {
  const decoder = new TextDecoder();
  let sse = "";
  for await (const bytes of stream as any) sse += decoder.decode(bytes, { stream: true });
  sse += decoder.decode();
  return sse
    .split("\n\n")
    .filter(Boolean)
    .map((f) => (f === "data: [DONE]" ? "[DONE]" : JSON.parse(f.slice(6))));
}

const types = (evs: any[]) => evs.map((e) => (e === "[DONE]" ? e : e.type));
const deltas = (evs: any[]) =>
  evs.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta as string);
const meta = (evs: any[]) => evs.find((e) => e.type === "torri.agent_meta");

test("engine deltas reach the chat one by one, then meta, completed and [DONE]", async () => {
  const evs = await chatEvents(
    engineTurnToChat([
      frame({ type: "delta", text: "We're open " }),
      frame({ type: "delta", text: "9 to 5 " }),
      frame({ type: "delta", text: "on weekdays." }),
      frame({ type: "done", reply: "We're open 9 to 5 on weekdays.", pending_actions: [], timeline: [] }),
    ])
  );
  assert.deepEqual(types(evs), [
    "response.created",
    "response.output_item.added",
    "response.output_text.delta",
    "response.output_text.delta",
    "response.output_text.delta",
    "torri.agent_meta",
    "response.completed",
    "[DONE]",
  ]);
  assert.deepEqual(deltas(evs), ["We're open ", "9 to 5 ", "on weekdays."]);
  assert.equal(meta(evs).pendingApprovalId, null);
});

test("frames split anywhere by the network, even inside a character, still read whole", async () => {
  const raw =
    frame({ type: "delta", text: "Café opens " }) +
    frame({ type: "delta", text: "at 9 — see you!" }) +
    frame({ type: "done", reply: "Café opens at 9 — see you!", pending_actions: [], timeline: [] });
  const bytes = new TextEncoder().encode(raw);
  async function* split() {
    for (let i = 0; i < bytes.length; i += 5) yield bytes.slice(i, i + 5);
  }
  const sent: string[] = [];
  const out = await engineStreamTurn(split(), (t) => sent.push(t));
  assert.deepEqual(sent, ["Café opens ", "at 9 — see you!"]);
  assert.equal(out.kind, "done");
});

test("a turn paused for approval streams its text, then the holding sentence as the last chunk", async () => {
  const action = { name: "create_booking", args: { date: "2026-12-20" }, description: "Book" };
  const evs = await chatEvents(
    engineTurnToChat([
      frame({ type: "delta", text: "I'll book Sunday at 2pm for you." }),
      frame({ type: "done", reply: "I'll book Sunday at 2pm for you.", pending_actions: [action], timeline: [] }),
    ])
  );
  assert.deepEqual(deltas(evs), ["I'll book Sunday at 2pm for you.", `\n\n${HOLDING_SENTENCE}`]);
  assert.equal(meta(evs).pendingApprovalId, "bot:thread");
});

test("a paused turn with no text of its own says only the holding sentence", async () => {
  const evs = await chatEvents(
    engineTurnToChat([frame({ type: "done", reply: "", pending_actions: [{ name: "create_booking" }], timeline: [] })])
  );
  assert.deepEqual(deltas(evs), [HOLDING_SENTENCE]);
  assert.equal(meta(evs).pendingApprovalId, "bot:thread");
});

test("an engine error before any text falls back to the in-app agent", async () => {
  const evs = await chatEvents(
    engineTurnToChat([frame({ type: "error", message: "assistant unavailable" })], "Here's the in-app answer.")
  );
  assert.deepEqual(deltas(evs), ["Here's the in-app answer."]);
  assert.equal(types(evs).at(-1), "[DONE]");
});

test("an engine stream that ends with no result and no text also falls back", async () => {
  const evs = await chatEvents(engineTurnToChat([], "Here's the in-app answer."));
  assert.deepEqual(deltas(evs), ["Here's the in-app answer."]);
});

test("an engine error after some text ends with that text plus the error sentence, never the in-app answer", async () => {
  const evs = await chatEvents(
    engineTurnToChat(
      [
        frame({ type: "delta", text: "Our rooms start " }),
        frame({ type: "delta", text: "at" }),
        frame({ type: "error", message: "assistant unavailable" }),
      ],
      "In-app answer."
    )
  );
  assert.deepEqual(deltas(evs), ["Our rooms start ", "at", `\n\n${FAIL}`]);
  assert.ok(!deltas(evs).join("").includes("In-app answer."));
  assert.deepEqual(types(evs).slice(-3), ["torri.agent_meta", "response.completed", "[DONE]"]);
  assert.equal(meta(evs).pendingApprovalId, null);
});

test("an engine stream cut off after some text ends the same way", async () => {
  const evs = await chatEvents(engineTurnToChat([frame({ type: "delta", text: "Our rooms start at" })]));
  assert.deepEqual(deltas(evs), ["Our rooms start at", `\n\n${FAIL}`]);
  assert.equal(types(evs).at(-1), "[DONE]");
});

test("a turn that fails before sending anything says only the error sentence", async () => {
  const evs = await chatEvents(
    agentReplyStream(async () => Promise.reject(new Error("agent crashed")), { failText: FAIL, id: ID })
  );
  assert.deepEqual(deltas(evs), [FAIL]);
  assert.equal(types(evs).at(-1), "[DONE]");
});

test("a dropped connection before any text falls back; after some text it ends with the error sentence", async () => {
  async function* dropsAfter(pieces: string[]) {
    yield* body(pieces);
    throw new TypeError("terminated");
  }
  const before = await engineStreamTurn(dropsAfter([]), () => {});
  assert.equal(before.kind, "fallback");

  const evs = await chatEvents(
    agentReplyStream(
      async (onChunk) => {
        const out = await engineStreamTurn(dropsAfter([frame({ type: "delta", text: "Sure, " })]), onChunk);
        return { text: out.kind === "done" ? out.reply : "In-app answer." };
      },
      { failText: FAIL, id: ID }
    )
  );
  assert.deepEqual(deltas(evs), ["Sure, ", `\n\n${FAIL}`]);
});

test("a last frame without its closing blank line is still read", async () => {
  const sent: string[] = [];
  const out = await engineStreamTurn(
    body([frame({ type: "delta", text: "Hi!" }), `data: ${JSON.stringify({ type: "done", reply: "Hi!", pending_actions: [] })}`]),
    (t) => sent.push(t)
  );
  assert.equal(out.kind, "done");
  assert.deepEqual(sent, ["Hi!"]);
});

test("a whole reply from blocking /chat is sent as is, or replaced by the holding sentence when paused", () => {
  const sent: string[] = [];
  const onChunk = (t: string) => sent.push(t);
  assert.equal(engineReplyText({ reply: "We're open 9 to 5.", paused: false, streamed: false }, onChunk), "We're open 9 to 5.");
  assert.equal(engineReplyText({ reply: "I'll book that.", paused: true, streamed: false }, onChunk), HOLDING_SENTENCE);
  assert.deepEqual(sent, [], "a whole reply is sent by the caller, not through onChunk");
});
