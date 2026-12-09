/**
 * Offline tests for per-type skills and the spreadsheet filter guard.
 *
 *   node --experimental-strip-types --test scripts/agent-skills.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_TYPES,
  allowsOpenWebSearch,
  mentionsLegacyTools,
  skillFamily,
  typeSkill,
} from "../src/agents/skills.ts";
import { sanitizeTableFilter } from "../src/agents/rules.ts";

test("every assistant type has its own skill, none falls back to general", () => {
  for (const type of ASSISTANT_TYPES) {
    assert.notEqual(skillFamily(type), "general", type);
    const skill = typeSkill(type);
    assert.match(skill, new RegExp(`type="${type}"`));
    assert.match(skill, /Job:/);
  }
});

test("unknown or missing type gets the general skill", () => {
  assert.equal(skillFamily(undefined), "general");
  assert.equal(skillFamily("something-new"), "general");
  assert.match(typeSkill(null), /type="general"/);
});

test("industry line follows the type suffix", () => {
  assert.match(typeSkill("cs-agent-real-estate"), /Industry: real estate/);
  assert.match(typeSkill("sales-agent-hospitality-expert"), /Industry: hospitality/);
  assert.match(typeSkill("it-agent-sme-business"), /Industry: a small or medium business/);
  assert.doesNotMatch(typeSkill("booking-agent-general"), /Industry:/);
});

test("only research assistants get open web search", () => {
  assert.equal(allowsOpenWebSearch("research-agent-web-expert"), true);
  for (const type of ASSISTANT_TYPES.filter((t) => t !== "research-agent-web-expert")) {
    assert.equal(allowsOpenWebSearch(type), false, type);
  }
  assert.equal(allowsOpenWebSearch(undefined), false);
});

test("old template tool names are detected, ordinary words are not", () => {
  assert.equal(mentionsLegacyTools("Use **find_property** to search listings."), true);
  assert.equal(mentionsLegacyTools("call get_reference first"), true);
  assert.equal(mentionsLegacyTools("We help you find property in Pune."), false);
  assert.equal(mentionsLegacyTools(""), false);
  assert.equal(mentionsLegacyTools(undefined), false);
});

const COLS = ["Price", "City", "Bedrooms"];

test("spreadsheet filter: plain comparisons on known columns pass", () => {
  const r = sanitizeTableFilter(
    { Price: { $lte: 5000000 }, City: { $regex: "pune", $options: "i" }, $or: [{ Bedrooms: 3 }, { Bedrooms: { $in: [4, 5] } }] },
    COLS
  );
  assert.equal(r.ok, true);
});

test("spreadsheet filter: empty filter is allowed", () => {
  assert.deepEqual(sanitizeTableFilter(undefined, COLS), { ok: true, filter: {} });
  assert.deepEqual(sanitizeTableFilter({}, COLS), { ok: true, filter: {} });
});

test("spreadsheet filter: code-running and unknown operators are refused", () => {
  for (const bad of [
    { $where: "sleep(1000)" },
    { Price: { $where: "1" } },
    { $expr: { $gt: ["$Price", 1] } },
    { Price: { $function: {} } },
    { $nor: [{ Price: 1 }] },
  ]) {
    assert.equal(sanitizeTableFilter(bad, COLS).ok, false, JSON.stringify(bad));
  }
});

test("spreadsheet filter: unknown columns and nested objects are refused", () => {
  assert.equal(sanitizeTableFilter({ password: "x" }, COLS).ok, false);
  assert.equal(sanitizeTableFilter({ Price: { $gt: { $gt: 1 } } }, COLS).ok, false);
  assert.equal(sanitizeTableFilter({ Price: { $in: [{ $gt: 1 }] } }, COLS).ok, false);
  assert.equal(sanitizeTableFilter({ City: { $regex: "a", $options: "s" } }, COLS).ok, false);
  assert.equal(sanitizeTableFilter([{ Price: 1 }], COLS).ok, false);
});

import { isShopifyAuthError, normalizeShopDomain } from "../src/agents/rules.ts";

test("Shopify auth failures are recognised, other errors are not", () => {
  assert.equal(isShopifyAuthError('{"error":"shopify query failed","detail":"[API] Invalid API key or access token (unrecognized login or wrong password)"}'), true);
  assert.equal(isShopifyAuthError({ errors: "Unauthorized" }), true);
  assert.equal(isShopifyAuthError("Throttled"), false);
  assert.equal(isShopifyAuthError('{"error":"shopify request failed","detail":"fetch failed"}'), false);
});

test("store address is normalised to a bare shop domain", () => {
  assert.equal(normalizeShopDomain("https://My-Shop.myshopify.com/admin"), "my-shop.myshopify.com");
  assert.equal(normalizeShopDomain(" my-shop.myshopify.com "), "my-shop.myshopify.com");
  assert.equal(normalizeShopDomain("not a domain"), null);
  assert.equal(normalizeShopDomain(""), null);
});
