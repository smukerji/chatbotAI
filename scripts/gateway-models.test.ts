/**
 * Offline tests for chat models through the Vercel AI Gateway (#122): saved
 * model names, the gateway list filter and the temperature rule. The fixture
 * is real `/v1/models` entries, trimmed to the fields the app reads.
 *
 *   node --experimental-strip-types --test scripts/gateway-models.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_MODEL,
  LEGACY_REPLACEMENT_MODEL,
  gatewayApiKey,
  normalizeModel,
  temperatureFor,
  toGatewayModels,
} from "../src/agents/gateway-models.ts";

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

test("old names the gateway can't run with tools move to gpt-4.1", () => {
  assert.equal(LEGACY_REPLACEMENT_MODEL, "openai/gpt-4.1");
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
  ]) {
    assert.equal(normalizeModel(saved), "openai/gpt-4.1", saved);
  }
});

test("other bare names get the openai/ prefix", () => {
  for (const saved of ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-5", "gpt-5-mini", "gpt-5.5", "o3-mini"]) {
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
