/**
 * Offline tests for the text the agent reads from search_knowledge_base.
 *
 *   node --experimental-strip-types --test scripts/format-knowledge.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { figuresIn, formatKnowledgeResults } from "../src/agents/tools/format-knowledge.ts";

// Shapes taken from the Youth FIRE passages that confused the agent.
const holiday = {
  filename: "2026 Youth FIRE Holiday Program.docx",
  content: "**2026 Youth FIRE Holiday Program Is Here!**\n- **Duration:** 60 or 120 minutes\n- **Session price:** 1hr=$385, 2hr=$700",
};
const semester = {
  source_url: "https://example.com/youth",
  content:
    "Long intro about training growing children. ".repeat(20) +
    "**Packages & Pricing:** - 1st Semester (10 sessions): $4,350 **Casual Sessions:** - $495 per session **Duration** : 60 minutes",
};

test("every price is listed up front with the result it comes from", () => {
  const out = formatKnowledgeResults([holiday, semester], "NOTE");
  const head = out.slice(0, out.indexOf("[1] Source:"));
  assert.match(head, /- \[1\] Session price: 1hr=\$385, 2hr=\$700/);
  assert.match(head, /- \[2\] .*\$495 per session/);
  assert.match(head, /- \[2\] .*1st Semester \(10 sessions\): \$4,350/);
  assert.ok(head.includes("NOTE"));
});

test("a price indexed twice is listed once, under both results", () => {
  const out = formatKnowledgeResults([holiday, semester, holiday], "NOTE");
  assert.match(out, /- \[1, 3\] Session price: 1hr=\$385, 2hr=\$700/);
  assert.equal(out.match(/1hr=\$385/g)?.length, 3, "once in the list, twice in the passages");
});

test("results keep their full text and source", () => {
  const out = formatKnowledgeResults([holiday, semester], "NOTE");
  assert.match(out, /\[1\] Source: 2026 Youth FIRE Holiday Program\.docx\n\*\*2026 Youth FIRE/);
  assert.match(out, /\[2\] Source: https:\/\/example\.com\/youth\n/);
});

test("other currencies and plain answers", () => {
  assert.deepEqual(figuresIn("Extra bed: ₹2,000 per night. Check-in is 3 PM."), ["Extra bed: ₹2,000 per night."]);
  assert.deepEqual(figuresIn("Fee is 500 HKD per month"), ["Fee is 500 HKD per month"]);
  assert.deepEqual(figuresIn("Check-in is 3:00 PM and check-out is 11:00 AM."), []);
  assert.equal(formatKnowledgeResults([], "NOTE"), "No results in this business's knowledge base for that query.");
  assert.doesNotMatch(formatKnowledgeResults([{ content: "Open daily." }], "NOTE"), /Prices in these results/);
});
