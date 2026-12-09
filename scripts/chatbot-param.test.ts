import { test } from "node:test";
import assert from "node:assert/strict";
import { isFullChatbotParam, parseChatbotParam } from "../src/app/_helpers/client/chatbotParam.ts";

test("dashboard chatbot param: JSON, bare id, encoded, broken", () => {
  const full = { id: "9dc285f1-faa9", name: "TECH HELP", botType: "bot-v2" };
  assert.deepEqual(parseChatbotParam(JSON.stringify(full)), full);
  assert.deepEqual(parseChatbotParam(encodeURIComponent(JSON.stringify(full))), full);
  assert.equal(isFullChatbotParam(parseChatbotParam(JSON.stringify(full))), true);
  assert.deepEqual(parseChatbotParam("9dc285f1-faa9-4aef-82f8-2bfeef261372"), { id: "9dc285f1-faa9-4aef-82f8-2bfeef261372" });
  assert.equal(isFullChatbotParam(parseChatbotParam("9dc285f1-faa9-4aef-82f8-2bfeef261372")), false);
  assert.equal(parseChatbotParam(null), null);
  assert.equal(parseChatbotParam("{broken"), null);
  assert.equal(parseChatbotParam("%E0%A4%A"), null);
  assert.equal(parseChatbotParam('{"name":"x"}'), null);
  assert.equal(parseChatbotParam("<script>"), null);
});
