/**
 * Offline tests for the reply event stream (voice mode spec #104, test seam 2).
 * No database, no AI, no server — same result every run.
 *
 *   node --experimental-strip-types --test scripts/reply-stream.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentReplyStream, replyEventStream } from "../src/agents/reply-stream.ts";

const ID = "deepagents_1700000000000";

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  for await (const bytes of stream as any) out += decoder.decode(bytes, { stream: true });
  return out + decoder.decode();
}

/** Splits the SSE text into its `data:` payloads, parsing JSON ones. */
function events(sse: string): any[] {
  return sse
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      assert.ok(frame.startsWith("data: "), `frame is not an SSE data line: ${frame}`);
      const raw = frame.slice(6);
      return raw === "[DONE]" ? "[DONE]" : JSON.parse(raw);
    });
}

async function* fromArray(chunks: string[]) {
  for (const chunk of chunks) {
    await Promise.resolve(); // arrive asynchronously, like a real stream
    yield chunk;
  }
}

test("a single chunk produces today's exact byte sequence", async () => {
  const sse = await readAll(
    replyEventStream(
      ["Hello! How can I help?"],
      {
        trace: [{ subagent: "knowledge", task: "look up hours" }],
        steps: [{ tool: "search", ok: true, ms: 12 }],
        pendingApprovalId: "appr_1",
        leadChangeId: "lead_9",
        ms: 840,
        viaEngine: true,
      },
      ID
    )
  );
  // Exactly what the old inline builder in the messages route sent.
  const expected =
    `data: {"type":"response.created","response":{"id":"${ID}"}}\n\n` +
    `data: {"type":"response.output_item.added","item":{"type":"message"}}\n\n` +
    `data: {"type":"response.output_text.delta","delta":"Hello! How can I help?"}\n\n` +
    `data: {"type":"torri.agent_meta","trace":[{"subagent":"knowledge","task":"look up hours"}],` +
    `"pendingApprovalId":"appr_1","leadChangeId":"lead_9","steps":[{"tool":"search","ok":true,"ms":12}],"ms":840,"engine":true}\n\n` +
    `data: {"type":"response.completed","response":{"id":"${ID}","output":[]}}\n\n` +
    `data: [DONE]\n\n`;
  assert.equal(sse, expected);
});

test("a single chunk with no final details matches today's fixed-sentence replies", async () => {
  const sse = await readAll(replyEventStream(["This assistant is not available right now."], {}, ID));
  const expected =
    `data: {"type":"response.created","response":{"id":"${ID}"}}\n\n` +
    `data: {"type":"response.output_item.added","item":{"type":"message"}}\n\n` +
    `data: {"type":"response.output_text.delta","delta":"This assistant is not available right now."}\n\n` +
    `data: {"type":"torri.agent_meta","trace":[],"pendingApprovalId":null,"leadChangeId":null,"steps":[],"ms":null,"engine":null}\n\n` +
    `data: {"type":"response.completed","response":{"id":"${ID}","output":[]}}\n\n` +
    `data: [DONE]\n\n`;
  assert.equal(sse, expected);
});

test("without an id it generates one and uses it on both created and completed", async () => {
  const evs = events(await readAll(replyEventStream(["hi"], {})));
  const id = evs[0].response.id;
  assert.match(id, /^deepagents_\d+$/);
  assert.equal(evs.at(-2).response.id, id);
});

test("many chunks come out as deltas in order, then meta, completed and [DONE]", async () => {
  const chunks = ["We're open ", "9 to 5 ", "on weekdays."];
  const evs = events(
    await readAll(replyEventStream(fromArray(chunks), Promise.resolve({ trace: [], ms: 5 }), ID))
  );
  assert.deepEqual(
    evs.map((e) => (e === "[DONE]" ? e : e.type)),
    [
      "response.created",
      "response.output_item.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.delta",
      "torri.agent_meta",
      "response.completed",
      "[DONE]",
    ]
  );
  const deltas = evs.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta);
  assert.deepEqual(deltas, chunks);
  assert.equal(deltas.join(""), "We're open 9 to 5 on weekdays.");
  assert.equal(evs[5].ms, 5);
});

test("the final details may arrive after the last chunk", async () => {
  let release!: (v: { pendingApprovalId: string }) => void;
  const final = new Promise<{ pendingApprovalId: string }>((r) => (release = r));
  const reading = readAll(replyEventStream(fromArray(["Booking that now."]), final, ID));
  await new Promise((r) => setTimeout(r, 10));
  release({ pendingApprovalId: "appr_7" });
  const meta = events(await reading).find((e) => e.type === "torri.agent_meta");
  assert.equal(meta.pendingApprovalId, "appr_7");
});

test("an empty reply still produces a well-formed sequence ending with [DONE]", async () => {
  const sse = await readAll(replyEventStream(fromArray([]), {}, ID));
  const evs = events(sse);
  assert.deepEqual(
    evs.map((e) => (e === "[DONE]" ? e : e.type)),
    ["response.created", "response.output_item.added", "torri.agent_meta", "response.completed", "[DONE]"]
  );
  assert.ok(sse.endsWith("data: [DONE]\n\n"));
});

test("the meta says whether an agent turn ran on the engine, and is null when no agent answered", async () => {
  const engineOf = async (run: () => Promise<any>) =>
    events(await readAll(agentReplyStream(run, { failText: "Sorry.", id: ID }))).find((e) => e.type === "torri.agent_meta")
      .engine;
  assert.equal(await engineOf(async () => ({ text: "From the engine.", viaEngine: true })), true);
  assert.equal(await engineOf(async () => ({ text: "From the in-app agent." })), false);
  assert.equal(await engineOf(async () => Promise.reject(new Error("crashed"))), null);
});
