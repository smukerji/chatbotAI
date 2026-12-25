/**
 * Offline tests for chat models through the Vercel AI Gateway (#122): saved
 * model names, the gateway list filter, the temperature rule and the model an
 * engine turn sends (#125). The fixture
 * is real `/v1/models` entries, trimmed to the fields the app reads.
 *
 *   node --experimental-strip-types --test scripts/gateway-models.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkModelForSave,
  directOpenAICall,
  directOpenAIModels,
  formatContext,
  formatPrice,
  DEFAULT_MODEL,
  LEGACY_REPLACEMENT_MODEL,
  engineTurnModel,
  gatewayApiKey,
  listGatewayModels,
  normalizeModel,
  temperatureFor,
  toGatewayModels,
} from "../src/agents/gateway-models.ts";
import { contextWindowOf } from "../src/app/_helpers/openaiModelContants.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/gateway-models.json", import.meta.url), "utf8"));

test("an empty saved model is the default", () => {
  assert.equal(DEFAULT_MODEL, "openai/gpt-4o");
  for (const saved of [undefined, null, "", "   "]) assert.equal(normalizeModel(saved), "openai/gpt-4o");
});

test("a gateway name is kept as it is", () => {
  assert.equal(normalizeModel("anthropic/claude-sonnet-5.6"), "anthropic/claude-sonnet-5.6");
  assert.equal(normalizeModel("openai/gpt-4o"), "openai/gpt-4o");
  // Even one that looks legacy: only bare names are rewritten.
  assert.equal(normalizeModel("openai/o3-mini"), "openai/o3-mini");
});

test("old names the gateway can't run move to gpt-4o", () => {
  assert.equal(LEGACY_REPLACEMENT_MODEL, "openai/gpt-4o");
  for (const saved of [
    "gpt-3.5-turbo",
    "gpt-3.5-turbo-0125",
    "gpt-4",
    "gpt-4-0613",
    "gpt-4-preview",
    "o1",
    "o1-preview",
    "o1-preview-2024-09-12",
    "o1-2024-12-17",
    "o3",
    "o3-2025-04-16",
    "o4-mini",
    "o4-mini-2025-04-16",
    // Not served in the US region the gateway is pinned to.
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4.1-nano",
    "gpt-4.1-2025-04-14",
    "gpt-4.1-mini-2025-04-14",
  ]) {
    assert.equal(normalizeModel(saved), "openai/gpt-4o", saved);
  }
});

test("other bare names get the openai/ prefix", () => {
  for (const saved of ["gpt-4o", "gpt-4o-mini", "gpt-5", "gpt-5-mini", "gpt-5.5", "o3-mini"]) {
    assert.equal(normalizeModel(saved), `openai/${saved}`, saved);
  }
  // Names that only start like a legacy one are not legacy.
  assert.equal(normalizeModel("gpt-4o"), "openai/gpt-4o");
  assert.equal(normalizeModel("gpt-4-turbo"), "openai/gpt-4-turbo");
  assert.equal(normalizeModel(" gpt-4o "), "openai/gpt-4o");
});

test("the list keeps only language models that can be made to call tools", () => {
  const ids = toGatewayModels(fixture).map((m) => m.id);
  assert.deepEqual(ids, ["openai/gpt-4o", "openai/gpt-4.1", "anthropic/claude-sonnet-5.6", "google/gemini-3.8-flash"]);
  // What the fixture holds and the filter drops, so the test can't pass on an empty fixture.
  const all = fixture.data.map((m: any) => m.id);
  for (const dropped of [
    "openai/gpt-4o-batch", // batch API
    "elorian/glimpse", // language, no tool use
    "google/gemini-2.5-flash-image", // image output, no tool use
    "openai/text-embedding-3-small",
    "openai/gpt-image-2",
    "alibaba/happywan", // video
  ]) {
    assert.ok(all.includes(dropped), `fixture has ${dropped}`);
    assert.ok(!ids.includes(dropped), `${dropped} is dropped`);
  }
});

test("a model whose tools can't be forced is dropped", () => {
  const entry = fixture.data.find((m: any) => m.id === "openai/gpt-4o");
  const noChoice = { ...entry, id: "x/no-choice", supported_parameters: entry.supported_parameters.filter((p: string) => p !== "tool_choice") };
  assert.deepEqual(toGatewayModels({ data: [noChoice] }), []);
});

test("a model the team's gateway settings block is dropped", () => {
  const entry = fixture.data.find((m: any) => m.id === "openai/gpt-4o");
  const as = (id: string, model_eligibility?: object) => ({ ...entry, id, ...(model_eligibility && { model_eligibility }) });
  const data = [
    as("x/eligible", { status: "eligible" }),
    as("x/blocked", { status: "ineligible", category: "policy", reason: "zero_data_retention" }),
    as("x/unknown", { status: "unknown" }),
    as("x/unmarked"), // the public list, fetched without a key
  ];
  assert.deepEqual(toGatewayModels({ data }).map((m) => m.id), ["x/eligible", "x/unmarked"]);
});

test("a model that fails forced tool calls is dropped even when eligible", () => {
  const entry = fixture.data.find((m: any) => m.id === "openai/gpt-4o");
  const llama = { ...entry, id: "meta/llama-3.3-70b", model_eligibility: { status: "eligible" } };
  assert.deepEqual(toGatewayModels({ data: [llama] }), []);
});

test("the list asks for this team's availability with the key, and only OpenAI's models without one", async () => {
  const saved = { a: process.env.AI_GATEWAY_API_KEY, v: process.env.VERCEL_AI_API_KEY, fetch: globalThis.fetch, now: Date.now };
  const calls: { url: string; auth?: string }[] = [];
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url, auth: init.headers.Authorization });
    return Response.json(fixture);
  }) as any;
  try {
    delete process.env.VERCEL_AI_API_KEY;
    process.env.AI_GATEWAY_API_KEY = "a-key";
    assert.ok((await listGatewayModels())?.some((m) => m.provider === "anthropic"));
    assert.match(calls[0].url, /\/models\?include_availability$/);
    assert.equal(calls[0].auth, "Bearer a-key");
    // Past the hour's cache.
    Date.now = () => saved.now() + 2 * 60 * 60 * 1000;
    delete process.env.AI_GATEWAY_API_KEY;
    assert.deepEqual((await listGatewayModels())?.map((m) => m.id), ["openai/gpt-4o", "openai/gpt-4.1"]);
    assert.match(calls[1].url, /\/models$/);
    assert.equal(calls[1].auth, undefined);
  } finally {
    globalThis.fetch = saved.fetch;
    Date.now = saved.now;
    for (const [name, value] of [["AI_GATEWAY_API_KEY", saved.a], ["VERCEL_AI_API_KEY", saved.v]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("each model carries its name, provider, context, prices and temperature support", () => {
  const byId = Object.fromEntries(toGatewayModels(fixture).map((m) => [m.id, m]));
  assert.deepEqual(byId["anthropic/claude-sonnet-5.6"], {
    id: "anthropic/claude-sonnet-5.6",
    name: "Claude Sonnet 5.6",
    provider: "anthropic",
    contextWindow: 1000000,
    inputPrice: 2,
    outputPrice: 10,
    acceptsTemperature: false,
  });
  assert.equal(byId["openai/gpt-4o"].provider, "openai");
  assert.equal(byId["openai/gpt-4o"].acceptsTemperature, true);
  assert.equal(byId["openai/gpt-4o"].inputPrice, 2.5);
});

test("a response that isn't a model list gives no models", () => {
  for (const bad of [null, undefined, {}, { data: "x" }, { data: [null, 1, "a"] }]) {
    assert.deepEqual(toGatewayModels(bad), []);
  }
});

test("temperature is sent only to a listed model that accepts it", () => {
  const takes = { acceptsTemperature: true };
  const refuses = { acceptsTemperature: false };
  assert.equal(temperatureFor(takes, 0.3), 0.3);
  assert.equal(temperatureFor(takes, 0), 0);
  assert.equal(temperatureFor(takes, "0.7"), 0.7); // older settings saved it as text
  assert.equal(temperatureFor(refuses, 0.3), undefined);
  // Unknown model, or the list couldn't be fetched: send none.
  assert.equal(temperatureFor(null, 0.3), undefined);
  assert.equal(temperatureFor(undefined, 0.3), undefined);
  // Nothing usable saved.
  for (const saved of [undefined, null, "", "warm", NaN]) assert.equal(temperatureFor(takes, saved), undefined);
});

test("an engine turn sends the gateway name, and a temperature only where it's accepted (#125)", () => {
  const models = toGatewayModels(fixture);
  assert.deepEqual(engineTurnModel("gpt-4o", 0.3, models), { model: "openai/gpt-4o", temperature: 0.3 });
  assert.deepEqual(engineTurnModel("google/gemini-3.8-flash", "0.5", models), {
    model: "google/gemini-3.8-flash",
    temperature: 0.5,
  });
  // claude-sonnet-5.6's gateway entry says temperature: false.
  assert.deepEqual(engineTurnModel("anthropic/claude-sonnet-5.6", 0.3, models), {
    model: "anthropic/claude-sonnet-5.6",
  });
  // Old names and an empty one are normalised, like everywhere else.
  assert.deepEqual(engineTurnModel("o1", null, models), { model: "openai/gpt-4o" });
  assert.deepEqual(engineTurnModel(undefined, undefined, models), { model: "openai/gpt-4o" });
  // No list (gateway unreachable): the model still goes, with no temperature.
  assert.deepEqual(engineTurnModel("openai/gpt-4.1", 0.3, null), { model: "openai/gpt-4.1" });
});

test("the save accepts a listed model and stores its gateway name (#124)", () => {
  const models = toGatewayModels(fixture);
  assert.deepEqual(checkModelForSave("anthropic/claude-sonnet-5.6", models), { ok: true, model: "anthropic/claude-sonnet-5.6" });
  // Old names are saved normalised.
  assert.deepEqual(checkModelForSave("gpt-4o", models), { ok: true, model: "openai/gpt-4o" });
  assert.deepEqual(checkModelForSave("gpt-4", models), { ok: true, model: "openai/gpt-4o" });
});

test("the save refuses a model that isn't on the list", () => {
  const models = toGatewayModels(fixture);
  for (const saved of ["foo/bar", "openai/gpt-4o-batch", "openai/text-embedding-3-small", "gpt-4o-batch"]) {
    const check = checkModelForSave(saved, models);
    assert.equal(check.ok, false, saved);
    if (!check.ok) {
      assert.match(check.message, /Pick one from the list/);
      // The route throws this text; one ending in "not found" would become a 404.
      assert.doesNotMatch(check.message, /not found$/i);
    }
  }
  for (const saved of ["", "  ", undefined, null, 4]) assert.equal(checkModelForSave(saved, models).ok, false, String(saved));
});

test("the save goes through when the list can't be fetched", () => {
  assert.deepEqual(checkModelForSave("foo/bar", null), { ok: true, model: "foo/bar" });
  assert.deepEqual(checkModelForSave("gpt-4o", null), { ok: true, model: "openai/gpt-4o" });
  // Nothing to save is still refused.
  assert.equal(checkModelForSave("", null).ok, false);
});

test("a bot-v1 bot is only offered models OpenAI itself answers on (#126)", () => {
  const entry = toGatewayModels(fixture).find((m) => m.id === "openai/gpt-4o")!;
  const as = (id: string) => ({ ...entry, id });
  const offered = directOpenAIModels([
    as("openai/gpt-4.1"),
    as("openai/gpt-5.5"),
    as("anthropic/claude-sonnet-5.6"),
    as("google/gemini-3.8-flash"),
    // Listed by the gateway under openai/, but a 404 on OpenAI's own chat endpoint.
    as("openai/gpt-4.1-fast"),
    as("openai/gpt-5.5-pro"),
    as("openai/gpt-oss-120b"),
  ]);
  assert.deepEqual(
    offered.map((m) => [m.id, m.acceptsTemperature]),
    // OpenAI refuses a temperature on gpt-5.5, whatever the gateway's entry says.
    [["openai/gpt-4.1", true], ["openai/gpt-5.5", false]]
  );
});

test("bot-v1 chat calls OpenAI with a bare name it can answer on (#126)", () => {
  assert.deepEqual(directOpenAICall("openai/gpt-4.1", 0.3), { model: "gpt-4.1", temperature: 0.3 });
  assert.deepEqual(directOpenAICall("gpt-4o", "0.7"), { model: "gpt-4o", temperature: 0.7 });
  // Old names, nothing saved, another provider and retired models all still answer.
  for (const saved of ["gpt-3.5-turbo", "gpt-4", undefined, "", "anthropic/claude-sonnet-5.6", "gpt-5", "openai/gpt-4o-fast"]) {
    assert.deepEqual(directOpenAICall(saved, 0.3), { model: "gpt-4o", temperature: 0.3 }, String(saved));
  }
  // No saved temperature means 0, as bot-v1 always did.
  assert.deepEqual(directOpenAICall("gpt-4o", undefined), { model: "gpt-4o", temperature: 0 });
  // Sending one here would be a 400.
  assert.deepEqual(directOpenAICall("openai/gpt-5.5", 0.3), { model: "gpt-5.5" });
});

test("a model missing from the token table gets 128k, never undefined (#126)", () => {
  assert.equal(contextWindowOf("gpt-4"), 8192);
  assert.equal(contextWindowOf("gpt-4o"), 128000);
  for (const model of ["gpt-4.1", "gpt-5.5", "", "constructor"]) assert.equal(contextWindowOf(model), 128000, model);
});

test("the picker shows context sizes and prices per 1M tokens", () => {
  assert.equal(formatContext(128000), "128k");
  assert.equal(formatContext(1000000), "1M");
  assert.equal(formatContext(1048576), "1M");
  assert.equal(formatContext(2500000), "2.5M");
  assert.equal(formatContext(8192), "8k");
  assert.equal(formatContext(null), null);
  assert.equal(formatPrice(2.5), "$2.50");
  assert.equal(formatPrice(10), "$10.00");
  assert.equal(formatPrice(0.075), "$0.075");
  assert.equal(formatPrice(0.04), "$0.04");
  assert.equal(formatPrice(0), "free");
  assert.equal(formatPrice(null), null);
});

test("the gateway key is read from AI_GATEWAY_API_KEY, then VERCEL_AI_API_KEY", () => {
  const saved = { a: process.env.AI_GATEWAY_API_KEY, v: process.env.VERCEL_AI_API_KEY };
  try {
    delete process.env.AI_GATEWAY_API_KEY;
    delete process.env.VERCEL_AI_API_KEY;
    assert.equal(gatewayApiKey(), undefined);
    process.env.VERCEL_AI_API_KEY = "v-key";
    assert.equal(gatewayApiKey(), "v-key");
    process.env.AI_GATEWAY_API_KEY = "a-key";
    assert.equal(gatewayApiKey(), "a-key");
  } finally {
    for (const [name, value] of [["AI_GATEWAY_API_KEY", saved.a], ["VERCEL_AI_API_KEY", saved.v]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
