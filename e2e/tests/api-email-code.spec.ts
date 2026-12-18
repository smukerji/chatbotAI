import { test, expect } from "@playwright/test";
import { INBOX, appTool, closeMongo, codeRows, newCode, plantCode, uid } from "../helpers";

/**
 * The email-code tools called directly, the way the engine calls them.
 * Codes are planted in the dev DB (hashed like the app does), because delivery
 * (Postmark/SMTP) is out of scope here; one test does a real send.
 */
test.describe.configure({ mode: "serial" });
test.afterAll(closeMongo);

test.describe("send_email_code", () => {
  test("sends on a website chat and stores only a hash", async ({ request }) => {
    const thread = uid("send-ok");
    const r = await appTool(request, "send_email_code", { thread, args: { email: ` ${INBOX.toUpperCase()} ` } });
    expect(r.success, r.message).toBe(true);
    const rows = await codeRows(thread);
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe(INBOX); // normalised
    expect(rows[0].codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]).not.toHaveProperty("code");
    expect(rows[0].expiresAt.getTime() - rows[0].createdAt.getTime()).toBe(10 * 60 * 1000);
  });

  test("refuses on WhatsApp (channel already proves who is writing)", async ({ request }) => {
    const r = await appTool(request, "send_email_code", {
      thread: uid("send-wa"),
      channel: "whatsapp",
      args: { email: INBOX },
    });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/not needed/i);
  });

  for (const bad of ["not-an-email", "a@b", "two@@sapahk.ai"]) {
    test(`refuses malformed email "${bad}"`, async ({ request }) => {
      const r = await appTool(request, "send_email_code", { thread: uid("send-bad"), args: { email: bad } });
      expect(r.success).toBe(false);
      expect(r.message).toMatch(/doesn't look like an email/i);
    });
  }

  test("stops after 3 codes in one chat within an hour (no inbox flooding)", async ({ request }) => {
    const thread = uid("send-limit");
    for (let i = 0; i < 3; i++) await plantCode({ thread, code: newCode() });
    const r = await appTool(request, "send_email_code", { thread, args: { email: INBOX } });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/too many codes/i);
    expect(await codeRows(thread)).toHaveLength(3); // nothing new stored
  });

  test("codes older than an hour don't count towards the limit", async ({ request }) => {
    const thread = uid("send-old");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (let i = 0; i < 3; i++) await plantCode({ thread, code: newCode(), createdAt: old });
    const r = await appTool(request, "send_email_code", { thread, args: { email: INBOX } });
    expect(r.success, r.message).toBe(true);
  });
});

test.describe("verify_email_code", () => {
  test("right code confirms the email, then can't be reused", async ({ request }) => {
    const thread = uid("v-ok");
    const code = newCode();
    await plantCode({ thread, code });
    const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code } });
    expect(r.success, r.message).toBe(true);
    expect(r.email).toBe(INBOX);
    expect((await codeRows(thread))[0].verifiedAt).toBeTruthy();
    const again = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code } });
    expect(again.success).toBe(false);
    expect(again.message).toMatch(/no code was sent/i);
  });

  test("accepts spaces/dashes in the code and any email casing", async ({ request }) => {
    const thread = uid("v-format");
    const code = newCode();
    await plantCode({ thread, code });
    const typed = `${code.slice(0, 3)} - ${code.slice(3)}`;
    const r = await appTool(request, "verify_email_code", {
      thread,
      args: { email: `  ${INBOX.toUpperCase()}  `, code: typed },
    });
    expect(r.success, r.message).toBe(true);
  });

  test("wrong code fails and counts a try", async ({ request }) => {
    const thread = uid("v-wrong");
    const code = newCode();
    await plantCode({ thread, code });
    const wrong = code === "123456" ? "654321" : "123456";
    const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code: wrong } });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/not right/i);
    expect((await codeRows(thread))[0].tries).toBe(1);
  });

  test("after 5 wrong tries even the right code is refused", async ({ request }) => {
    const thread = uid("v-tries");
    const code = newCode();
    await plantCode({ thread, code, tries: 5 });
    const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code } });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/too many wrong tries/i);
  });

  test("4 wrong tries then the right code still works", async ({ request }) => {
    const thread = uid("v-4tries");
    const code = newCode();
    await plantCode({ thread, code, tries: 4 });
    const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code } });
    expect(r.success, r.message).toBe(true);
  });

  test("expired code is refused", async ({ request }) => {
    const thread = uid("v-expired");
    const code = newCode();
    const createdAt = new Date(Date.now() - 11 * 60 * 1000);
    await plantCode({ thread, code, createdAt, expiresAt: new Date(Date.now() - 60 * 1000) });
    const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code } });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/expired/i);
  });

  test("code is tied to its chat: another chat can't use it", async ({ request }) => {
    const code = newCode();
    await plantCode({ thread: uid("v-chatA"), code });
    const r = await appTool(request, "verify_email_code", { thread: uid("v-chatB"), args: { email: INBOX, code } });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/no code was sent/i);
  });

  test("code is tied to its email: a different email can't use it", async ({ request }) => {
    const thread = uid("v-email");
    const code = newCode();
    await plantCode({ thread, code });
    const r = await appTool(request, "verify_email_code", { thread, args: { email: "someone.else@example.com", code } });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/no code was sent/i);
  });

  test("newest code wins when several were sent", async ({ request }) => {
    const thread = uid("v-newest");
    const first = newCode();
    const second = newCode();
    await plantCode({ thread, code: first, createdAt: new Date(Date.now() - 60_000) });
    await plantCode({ thread, code: second });
    if (first !== second) {
      const old = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code: first } });
      expect(old.success).toBe(false);
    }
    const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code: second } });
    expect(r.success, r.message).toBe(true);
  });

  for (const bad of ["12345", "1234567", "abcdef"]) {
    test(`code that isn't 6 digits ("${bad}") is refused without using a try`, async ({ request }) => {
      const thread = uid("v-len");
      await plantCode({ thread, code: newCode() });
      const r = await appTool(request, "verify_email_code", { thread, args: { email: INBOX, code: bad } });
      expect(r.success).toBe(false);
      expect(r.message).toMatch(/6 digits/i);
      expect((await codeRows(thread))[0].tries).toBe(0);
    });
  }
});
