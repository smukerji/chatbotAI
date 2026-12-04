/**
 * Offline tests for the agent harness's code-owned rules. No database, no AI,
 * no server — same result every run.
 *
 *   node --experimental-strip-types --test scripts/agent-rules.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asVerifiedPhone,
  describeApprovalRequest,
  findContactInText,
  phoneVariants,
  planLeadUndo,
  summarizeToolResult,
} from "../src/agents/rules.ts";

test("phoneVariants matches the same number however it is written", () => {
  const v = phoneVariants("+1 555 000 1111");
  assert.ok(v.includes("15550001111"));
  assert.ok(v.includes("+15550001111"));
});

test("asVerifiedPhone accepts a WhatsApp sender key, rejects anything else", () => {
  assert.equal(asVerifiedPhone("919876543210"), "919876543210");
  assert.equal(asVerifiedPhone("+919876543210"), "919876543210");
  assert.equal(asVerifiedPhone("call me on 98765"), undefined);
  assert.equal(asVerifiedPhone("12345"), undefined); // too short
  assert.equal(asVerifiedPhone(""), undefined);
  assert.equal(asVerifiedPhone(undefined), undefined);
});

test("findContactInText finds an email and a + phone", () => {
  assert.deepEqual(findContactInText("I'm Uma, uma@example.com, +44 20 7946 0958"), {
    email: "uma@example.com",
    phone: "+44 20 7946 0958",
  });
});

test("findContactInText ignores order numbers and booking references", () => {
  assert.deepEqual(findContactInText("Where is order 1234567890?"), {});
  assert.deepEqual(findContactInText("Booking BK-2026-247E33 please"), {});
});

test("describeApprovalRequest reads the approval card's own description", () => {
  assert.deepEqual(
    describeApprovalRequest({ actionRequests: [{ name: "create_booking", description: "Book X at 10:00?" }] }),
    ["Book X at 10:00?"]
  );
  assert.deepEqual(describeApprovalRequest({}), ["a booking change"]);
});

test("summarizeToolResult labels real outcomes", () => {
  assert.deepEqual(summarizeToolResult(JSON.stringify({ slots: ["a", "b"] })), { ok: true, note: "2 open slot(s)" });
  assert.deepEqual(summarizeToolResult(JSON.stringify({ calendarUnavailable: true, slots: [] })), {
    ok: true,
    note: "calendar not connected",
  });
  assert.equal(summarizeToolResult(JSON.stringify({ success: false, error: "nope" })).ok, false);
  assert.deepEqual(summarizeToolResult(JSON.stringify({ verifiedOk: true, verified: { bookingId: "BK-1" } })), {
    ok: true,
    note: "verified saved · BK-1",
  });
  assert.equal(summarizeToolResult(JSON.stringify({ verifiedOk: false })).ok, false);
  assert.deepEqual(summarizeToolResult("plain text"), { ok: true });
});

test("Undo of a newly created contact deletes it", () => {
  const plan = planLeadUndo(
    { kind: "created", before: null, after: { "leadDetails.email": "a@x.com", threadId: "t1" } },
    { leadDetails: { email: "a@x.com" }, threadId: "t1" }
  );
  assert.deepEqual(plan, { action: "delete" });
});

test("Undo of an update restores old values and removes fields that didn't exist", () => {
  const plan = planLeadUndo(
    {
      kind: "updated",
      before: { "leadDetails.name": "Old", "leadDetails.number": null, threadId: "t0" },
      after: { "leadDetails.name": "New", "leadDetails.number": "+1555", threadId: "t1" },
    },
    { leadDetails: { name: "New", number: "+1555" }, threadId: "t1" }
  );
  assert.deepEqual(plan, {
    action: "restore",
    $set: { "leadDetails.name": "Old", threadId: "t0" },
    $unset: { "leadDetails.number": "" },
  });
});

test("Undo refuses if the contact changed again afterwards", () => {
  const plan = planLeadUndo(
    { kind: "updated", before: { "leadDetails.name": "Old" }, after: { "leadDetails.name": "New" } },
    { leadDetails: { name: "Newer" } }
  );
  assert.deepEqual(plan, { action: "refuse" });
});

test("Undo ignores the conversation pointer moving on", () => {
  const plan = planLeadUndo(
    { kind: "created", before: null, after: { "leadDetails.email": "a@x.com", threadId: "t1" } },
    { leadDetails: { email: "a@x.com" }, threadId: "t2" }
  );
  assert.deepEqual(plan, { action: "delete" });
});
