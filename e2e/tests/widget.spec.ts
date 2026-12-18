import { test, expect, type Page } from "@playwright/test";
import { APP, BOT, OTHER_BOT, RUN } from "../helpers";

const KEY = (bot: string) => `torri_visitor_${bot}`;
const widget = (bot = BOT) => `${APP}/embed-bot?chatbotID=${bot}`;

/** Send one message through the embedded widget; returns the JSON body the widget posted. */
async function send(page: Page, text: string) {
  const box = page.getByPlaceholder("Enter your message here");
  await expect(box).toBeVisible({ timeout: 30_000 });
  const posted = page.waitForRequest((r) => r.method() === "POST" && /\/api\/assistants\/threads\/.+\/messages/.test(r.url()));
  await box.fill(text);
  await box.press("Enter");
  return JSON.parse((await posted).postData() || "{}");
}

test.describe("Website widget visitor id", () => {
  test("first message creates a random id, stores it per assistant and sends it", async ({ page }) => {
    await page.goto(widget());
    const body = await send(page, `Hi from the widget test ${RUN}, do you have 1BHK flats?`);
    expect(body.visitorId).toMatch(/^[0-9a-f]{32}$/);
    expect(body.assistantId).toBe(BOT);
    expect(await page.evaluate((k) => localStorage.getItem(k), KEY(BOT))).toBe(body.visitorId);
  });

  test("the reply comes back (server accepts the id)", async ({ page }) => {
    await page.goto(widget());
    const box = page.getByPlaceholder("Enter your message here");
    await expect(box).toBeVisible({ timeout: 30_000 });
    const reply = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/api\/assistants\/threads\/.+\/messages/.test(r.url()),
      { timeout: 120_000 },
    );
    await box.fill(`Reply check ${RUN}: what are your office hours?`);
    await box.press("Enter");
    const res = await reply;
    expect(res.status()).toBe(200);
    const text = await res.text();
    expect(text.length).toBeGreaterThan(20);
  });

  test("same browser keeps the same id after a reload", async ({ page }) => {
    await page.goto(widget());
    const a = await send(page, `First message ${RUN}`);
    await page.reload();
    const b = await send(page, `Second message after reload ${RUN}`);
    expect(b.visitorId).toBe(a.visitorId);
  });

  test("a different browser gets a different id", async ({ browser }) => {
    const one = await browser.newContext();
    const two = await browser.newContext();
    const p1 = await one.newPage();
    const p2 = await two.newPage();
    await p1.goto(widget());
    await p2.goto(widget());
    const a = await send(p1, `Browser one ${RUN}`);
    const b = await send(p2, `Browser two ${RUN}`);
    expect(a.visitorId).not.toBe(b.visitorId);
    await one.close();
    await two.close();
  });

  test("each assistant gets its own id", async ({ page }) => {
    await page.goto(widget(BOT));
    const a = await send(page, `To assistant one ${RUN}`);
    await page.goto(widget(OTHER_BOT));
    const b = await send(page, `To assistant two ${RUN}`);
    expect(b.visitorId).toMatch(/^[0-9a-f]{32}$/);
    expect(b.visitorId).not.toBe(a.visitorId);
  });

  test("a tampered stored id is replaced with a fresh valid one", async ({ page }) => {
    await page.goto(widget());
    await page.evaluate((k) => localStorage.setItem(k, "bad id <script>"), KEY(BOT));
    await page.reload();
    const body = await send(page, `Tampered id test ${RUN}`);
    expect(body.visitorId).toMatch(/^[0-9a-f]{32}$/);
  });

  test("blocked storage: message still sends, just without an id", async ({ page }) => {
    await page.addInitScript(() => {
      const boom = () => {
        throw new DOMException("blocked", "SecurityError");
      };
      const original = Storage.prototype.getItem;
      Storage.prototype.getItem = function (this: Storage, k: string) {
        return k.startsWith("torri_visitor_") ? boom() : original.call(this, k);
      } as any;
    });
    await page.goto(widget());
    const body = await send(page, `Blocked storage test ${RUN}`);
    expect(body.content).toContain("Blocked storage test");
    expect(body.visitorId).toBeUndefined();
  });
});
