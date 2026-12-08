"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { selectLeadsToNudge } = require("./whatsapp-silence");

const THRESHOLD = 90 * 60 * 1000; // 90 minutes, matches whatsapp-server.js default
const NOW = new Date("2026-10-21T12:00:00.000Z");

function minsAgo(mins) {
  return new Date(NOW.getTime() - mins * 60_000).toISOString();
}

function docWithChat(phoneKey, messages) {
  return { chats: { [phoneKey]: { messages } } };
}

test("lead silent past the threshold gets nudged", () => {
  const docs = [docWithChat("852111", [{ role: "user", content: "hi", timestamp: minsAgo(120) }])];
  const result = selectLeadsToNudge({ docs, remindersSent: {}, now: NOW, thresholdMs: THRESHOLD });
  assert.equal(result.length, 1);
  assert.equal(result[0].phoneKey, "852111");
});

test("lead silent for LESS than the threshold is not nudged yet", () => {
  const docs = [docWithChat("852111", [{ role: "user", content: "hi", timestamp: minsAgo(30) }])];
  const result = selectLeadsToNudge({ docs, remindersSent: {}, now: NOW, thresholdMs: THRESHOLD });
  assert.equal(result.length, 0);
});

test("thread where the assistant already replied last is never nudged", () => {
  const docs = [
    docWithChat("852111", [
      { role: "user", content: "hi", timestamp: minsAgo(200) },
      { role: "assistant", content: "hey!", timestamp: minsAgo(150) },
    ]),
  ];
  const result = selectLeadsToNudge({ docs, remindersSent: {}, now: NOW, thresholdMs: THRESHOLD });
  assert.equal(result.length, 0, "last message is from the assistant, not the lead — nothing silent here");
});

test("a lead already nudged for this silence gap is not nudged again", () => {
  const docs = [docWithChat("852111", [{ role: "user", content: "hi", timestamp: minsAgo(120) }])];
  const remindersSent = { "852111": minsAgo(100) }; // reminder sent AFTER the lead's last message
  const result = selectLeadsToNudge({ docs, remindersSent, now: NOW, thresholdMs: THRESHOLD });
  assert.equal(result.length, 0);
});

test("a new lead message after an old reminder makes it eligible again", () => {
  const docs = [docWithChat("852111", [{ role: "user", content: "hi again", timestamp: minsAgo(100) }])];
  const remindersSent = { "852111": minsAgo(200) }; // reminder sent BEFORE this newer lead message
  const result = selectLeadsToNudge({ docs, remindersSent, now: NOW, thresholdMs: THRESHOLD });
  assert.equal(result.length, 1, "lead replied again after the old reminder — a fresh silence gap should count");
});

test("merges today's and yesterday's docs, keeping only the latest message per phone", () => {
  const yesterdayDoc = docWithChat("852111", [{ role: "user", content: "yesterday", timestamp: minsAgo(300) }]);
  const todayDoc = docWithChat("852111", [{ role: "assistant", content: "replied today", timestamp: minsAgo(200) }]);
  const result = selectLeadsToNudge({ docs: [yesterdayDoc, todayDoc], remindersSent: {}, now: NOW, thresholdMs: THRESHOLD });
  assert.equal(result.length, 0, "today's later assistant reply should win over yesterday's lead message");
});

test("multiple independent leads are each evaluated on their own", () => {
  const docs = [
    docWithChat("852111", [{ role: "user", content: "silent lead", timestamp: minsAgo(120) }]),
    docWithChat("852222", [{ role: "assistant", content: "already answered", timestamp: minsAgo(120) }]),
  ];
  const result = selectLeadsToNudge({ docs, remindersSent: {}, now: NOW, thresholdMs: THRESHOLD });
  assert.deepEqual(result.map((r) => r.phoneKey), ["852111"]);
});
