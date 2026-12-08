"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createInboundDedup } = require("./whatsapp-dedup");

test("first time seeing an id is not a duplicate", () => {
  const { markProcessed } = createInboundDedup();
  assert.equal(markProcessed("msg-1"), false);
});

test("seeing the same id again IS a duplicate", () => {
  const { markProcessed } = createInboundDedup();
  markProcessed("msg-1");
  assert.equal(markProcessed("msg-1"), true, "second delivery of the same id must be flagged as duplicate");
});

test("different ids are independent", () => {
  const { markProcessed } = createInboundDedup();
  assert.equal(markProcessed("msg-1"), false);
  assert.equal(markProcessed("msg-2"), false);
  assert.equal(markProcessed("msg-1"), true);
  assert.equal(markProcessed("msg-2"), true);
});

test("a falsy/missing id is let through every time (never silently dropped)", () => {
  const { markProcessed } = createInboundDedup();
  assert.equal(markProcessed(undefined), false);
  assert.equal(markProcessed(undefined), false);
  assert.equal(markProcessed(""), false);
});

test("bounded size evicts the oldest id once the limit is hit", () => {
  const { markProcessed, _seen } = createInboundDedup(3);
  markProcessed("a");
  markProcessed("b");
  markProcessed("c");
  assert.equal(_seen.size, 3);

  // Adding a 4th id should evict "a" (oldest / first inserted).
  markProcessed("d");
  assert.equal(_seen.size, 3);
  assert.equal(markProcessed("a"), false, "evicted id should be treated as new again");
});
