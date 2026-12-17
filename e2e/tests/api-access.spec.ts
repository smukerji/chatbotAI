import { test, expect } from "@playwright/test";
import { APP, BOT, ENGINE, KEY, engineHeaders, uid } from "../helpers";

test.describe("App tool API (engine calls back into the app)", () => {
  test("is deployed and refuses calls without the key", async ({ request }) => {
    const res = await request.get(`${APP}/api/engine/tools`);
    expect(res.status()).toBe(401); // 404 here would mean the route was left out of the deploy
  });

  test("refuses a wrong key", async ({ request }) => {
    const res = await request.get(`${APP}/api/engine/tools`, { headers: { Authorization: "Bearer wrong-key" } });
    expect(res.status()).toBe(401);
  });

  test("lists the email-code tools with the right key", async ({ request }) => {
    const res = await request.get(`${APP}/api/engine/tools`, { headers: { Authorization: `Bearer ${KEY}` } });
    expect(res.status()).toBe(200);
    const names = ((await res.json()).tools as any[]).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["send_email_code", "verify_email_code", "save_lead", "get_lead"]));
  });

  test("tool call: unknown tool is 404, missing ids is 400", async ({ request }) => {
    const h = { Authorization: `Bearer ${KEY}` };
    const unknown = await request.post(`${APP}/api/engine/tools/not_a_tool`, {
      headers: h,
      data: { chatbotId: BOT, threadId: uid("x"), args: {} },
    });
    expect(unknown.status()).toBe(404);
    const missing = await request.post(`${APP}/api/engine/tools/send_email_code`, { headers: h, data: { args: {} } });
    expect(missing.status()).toBe(400);
  });
});

test.describe("Engine chat input checks", () => {
  test("no engine key is 401", async ({ request }) => {
    const res = await request.post(`${ENGINE}/engine/bots/${BOT}/chat`, {
      data: { thread_id: uid("nokey"), message: "hi", channel: "web" },
    });
    expect(res.status()).toBe(401);
  });

  for (const [label, visitor] of [
    ["symbols", "bad id!<>"],
    ["spaces", "has space in it 0000"],
    ["too long (65 chars)", "a".repeat(65)],
  ]) {
    test(`visitor id with ${label} is rejected (422)`, async ({ request }) => {
      const res = await request.post(`${ENGINE}/engine/bots/${BOT}/chat`, {
        headers: engineHeaders,
        data: { thread_id: uid("badvis"), message: "hi", channel: "web", visitor_id: visitor },
      });
      expect(res.status()).toBe(422);
    });
  }

  test("customers API needs the key; resolve with unknown ids is 404", async ({ request }) => {
    expect((await request.get(`${ENGINE}/engine/bots/${BOT}/customers`)).status()).toBe(401);
    const res = await request.post(
      `${ENGINE}/engine/bots/${BOT}/customers/00000000-0000-0000-0000-000000000000/open-items/00000000-0000-0000-0000-000000000000/resolve`,
      { headers: engineHeaders },
    );
    expect(res.status()).toBe(404);
  });
});
