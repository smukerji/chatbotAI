/**
 * Offline tests for the orchestrator's search guard. Replies are the real
 * ones from the multi-turn e2e run that skipped the knowledge search.
 *
 *   node --experimental-strip-types --test scripts/search-guard.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeQuestion, needsSearchRetry, saysNoInformation, turnActivity } from "../src/agents/search-guard.ts";

const noSearch = [{ tool_calls: [] }];
const directSearch = [{ tool_calls: [{ name: "search_knowledge_base", args: { userQuery: "email" } }] }];
const viaKnowledgeAgent = [{ tool_calls: [{ name: "task", args: { subagent_type: "knowledge-agent" } }] }];
const booking = [{ tool_calls: [{ name: "task", args: { subagent_type: "booking-agent" } }] }];
const leadOnly = [{ tool_calls: [{ name: "task", args: { subagent_type: "lead-agent" } }] }];

test("replies that admit missing information are detected", () => {
  for (const reply of [
    "I couldn't find the email address for Elite Personal Training right now.",
    "I don’t have that specific detail, but I can find it out for you.",
    "I'm unable to access customer reviews directly.",
    "I'll need to pass this concern to the appropriate team to look into it further.",
    "I will pass your concern to the team, and they will be able to provide you with details.",
    "I recommend contacting the hotel directly for detailed information.",
    "I can check the details of your specific rate. Could you provide your booking details?".replace(
      "I can check",
      "I'm not sure, I can check"
    ),
  ]) {
    assert.equal(saysNoInformation(reply), true, reply);
  }
});

test("ordinary answers are not flagged", () => {
  for (const reply of [
    "Check-in is from 3:00 PM and check-out is by 11:00 AM.",
    "The BF-DLX breakfast package is $18 per person per day.",
    "Hello! How can I help you today?",
    "Refunds are processed within 5-7 business days.",
  ]) {
    assert.equal(saysNoInformation(reply), false, reply);
  }
});

test("retry only when nothing searched and no booking/store action ran", () => {
  const miss = "I couldn't find the email address right now.";
  assert.equal(needsSearchRetry(miss, noSearch), true);
  assert.equal(needsSearchRetry(miss, leadOnly), true, "a lead note is not a search");
  assert.equal(needsSearchRetry(miss, directSearch), false);
  assert.equal(needsSearchRetry(miss, viaKnowledgeAgent), false);
  assert.equal(needsSearchRetry("I couldn't find that booking ID.", booking), false);
  assert.equal(needsSearchRetry("Check-in is at 3 PM.", noSearch), false);
  assert.equal(needsSearchRetry("", noSearch), false);
});

test("turnActivity reads direct searches and subagent tasks", () => {
  assert.deepEqual(turnActivity([...directSearch, ...booking]), { searched: true, action: true });
  assert.deepEqual(turnActivity([{}]), { searched: false, action: false });
});

test("unsearched answers to questions are retried, even when they sound confident", () => {
  // Real replies from the e2e run: neither admits missing information.
  const askForBooking =
    "Let me check that detail for you. Could you please provide your booking details or the name of the package you booked?";
  const generic =
    "If the issue can't be resolved by the Front Desk, it is typically escalated to the hotel's management.";
  assert.equal(needsSearchRetry(askForBooking, noSearch, "Great. Is breakfast included in my rate?"), true);
  assert.equal(needsSearchRetry(generic, noSearch, "What if the front desk can't fix it, who handles it then?"), true);
  assert.equal(needsSearchRetry(generic, noSearch, "ok thanks"), true, "hedged reply even without a question");
  assert.equal(needsSearchRetry("Check-out is 11:00 AM.", noSearch, "extra bed kitna hai"), true, "Hinglish question");
  assert.equal(needsSearchRetry("Check-out is 11:00 AM.", directSearch, "And check-out?"), false, "searched already");
});

test("greetings, thanks and shared details are not retried", () => {
  assert.equal(needsSearchRetry("Hello! How can I help?", noSearch, "Hi there"), false);
  assert.equal(needsSearchRetry("You're welcome!", noSearch, "Thanks a lot"), false);
  assert.equal(needsSearchRetry("Thanks, noted.", leadOnly, "My email is a@b.com"), false);
  assert.equal(looksLikeQuestion("My son is 14, do you have programs for teens?"), true);
});
