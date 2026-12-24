/**
 * Offline tests for the model fallback (#123): a failed model call is run
 * once more on the fallback model, and a working one is not touched.
 *
 *   node --experimental-strip-types --test scripts/model-fallback.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeError, fallbackModelCall } from "../src/agents/model-fallback.ts";
import { FALLBACK_MODEL } from "../src/agents/gateway-models.ts";

type Req = { model: string; toolChoice?: string; tools?: string[] };

test("the fallback is gpt-4o, which the US region serves", () => {
  assert.equal(FALLBACK_MODEL, "openai/gpt-4o");
});

test("a working model is called once and never falls back", async () => {
  const calls: Req[] = [];
  const fallbacks: unknown[] = [];
  const wrap = fallbackModelCall<Req, string>("fallback", (e) => fallbacks.push(e));
  const out = await wrap({ model: "chosen" }, async (r) => {
    calls.push(r);
    return `answer from ${r.model}`;
  });
  assert.equal(out, "answer from chosen");
  assert.equal(calls.length, 1);
  assert.equal(fallbacks.length, 0);
});

test("a failed model call is retried once on the fallback, keeping forced tool use", async () => {
  const calls: Req[] = [];
  const fallbacks: unknown[] = [];
  const wrap = fallbackModelCall<Req, string>("fallback", (e) => fallbacks.push(e));
  const failure = Object.assign(new Error("model not found"), { status: 404 });
  const out = await wrap({ model: "chosen", toolChoice: "required", tools: ["search_knowledge_base"] }, async (r) => {
    calls.push(r);
    if (r.model === "chosen") throw failure;
    return `answer from ${r.model}`;
  });
  assert.equal(out, "answer from fallback");
  assert.deepEqual(calls.map((c) => c.model), ["chosen", "fallback"]);
  assert.equal(calls[1].toolChoice, "required");
  assert.deepEqual(calls[1].tools, ["search_knowledge_base"]);
  assert.deepEqual(fallbacks, [failure]);
});

test("after one failure the rest of the turn goes straight to the fallback", async () => {
  const calls: string[] = [];
  let fallbacks = 0;
  const wrap = fallbackModelCall<Req, string>("fallback", () => fallbacks++);
  const handler = async (r: Req) => {
    calls.push(r.model);
    if (r.model === "chosen") throw new Error("down");
    return r.model;
  };
  for (let step = 0; step < 3; step++) assert.equal(await wrap({ model: "chosen" }, handler), "fallback");
  assert.deepEqual(calls, ["chosen", "fallback", "fallback", "fallback"]);
  assert.equal(fallbacks, 1); // logged once per turn
});

test("when the fallback fails too, its error is thrown", async () => {
  const wrap = fallbackModelCall<Req, string>("fallback", () => {});
  await assert.rejects(
    wrap({ model: "chosen" }, async (r) => {
      throw new Error(`${r.model} down`);
    }),
    /fallback down/
  );
});

test("a cancelled call is not retried", async () => {
  let calls = 0;
  const wrap = fallbackModelCall<Req, string>("fallback", () => assert.fail("no fallback on abort"));
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  await assert.rejects(
    wrap({ model: "chosen" }, async () => {
      calls++;
      throw abort;
    }),
    abort
  );
  assert.equal(calls, 1);
});

test("errors are described in one short line", () => {
  assert.equal(describeError(Object.assign(new Error("Model\n  not found"), { status: 404 })), "404 Model not found");
  assert.equal(describeError(Object.assign(new Error("402 No credit"), { status: 402 })), "402 No credit");
  assert.equal(describeError("boom"), "boom");
  assert.equal(describeError(new Error("x".repeat(500))).length, 300);
});
