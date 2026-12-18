import { test, expect, request as pwRequest, type Page } from "@playwright/test";
import fs from "fs";
import { APP, BOT, RUN, chat, customers, detail, randomPhone, summarise, uid, waitFor } from "../helpers";

/**
 * Owner-facing Customers tab, logged in (auth/state.json comes from `npm run login`).
 * beforeAll makes two fresh test customers through the engine:
 *  - "Uma QA<run>": summarised WhatsApp chat with an open item
 *  - "Vik QA<run>": a chat that isn't summarised yet
 */
test.skip(!fs.existsSync("auth/state.json"), "run `npm run login` first");
test.describe.configure({ mode: "serial" });

const uma = `Uma QA${RUN}`;
const vik = `Vik QA${RUN}`;
const dashboard = `${APP}/chatbot/dashboard?chatbot=${encodeURIComponent(
  JSON.stringify({ id: BOT, name: "Customer Support", botType: "bot-v2" }),
)}&editChatbotSource=customers`;

test.beforeAll(async () => {
  const request = await pwRequest.newContext();
  await chat(request, {
    thread: uid("ui-uma"),
    channel: "whatsapp",
    phone: randomPhone(),
    message:
      `Hi, I'm ${uma}. Please have someone call me back about the deposit amount for the ` +
      `3BHK in New Alipore. I'll decide once I know.`,
  });
  await summarise(request, uma, uid("ui-uma"));
  const c = await waitFor(async () => (await customers(request, uma))[0]);
  expect((await detail(request, c.id)).open_items.length, "Uma needs an open item").toBeGreaterThan(0);
  await chat(request, {
    thread: uid("ui-vik"),
    channel: "whatsapp",
    phone: randomPhone(),
    message: `Hello, I'm ${vik}. Do you have shops for rent on Park Street?`,
  });
  await waitFor(async () => (await customers(request, vik))[0]);
  await request.dispose();
});

async function openCustomer(page: Page, name: string) {
  await page.goto(dashboard);
  const search = page.getByPlaceholder("Search by name, phone or email");
  await expect(search).toBeVisible({ timeout: 60_000 });
  await search.fill(name);
  const row = page.getByText(name, { exact: true }).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByRole("heading", { name: "Still open" })).toBeVisible();
}

test("logged-out visitors can't open the dashboard", async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  await page.goto(dashboard);
  await expect(page).toHaveURL(/login/, { timeout: 30_000 });
  await ctx.close();
});

test("customers proxy refuses callers who aren't the owner", async () => {
  const anon = await pwRequest.newContext({ storageState: { cookies: [], origins: [] } });
  const res = await anon.get(`${APP}/api/agents/customers?chatbotId=${BOT}`);
  expect([401, 403]).toContain(res.status());
  await anon.dispose();
});

test("proxy only allows known paths", async ({ page }) => {
  await page.goto(dashboard);
  const status = await page.evaluate(async (bot) => {
    const r = await fetch(`/api/agents/customers/not/a/real/path?chatbotId=${bot}`, { method: "POST" });
    return r.status;
  }, BOT);
  expect(status).toBe(404);
});

test("search finds the customer; nonsense finds nothing", async ({ page }) => {
  await page.goto(dashboard);
  const search = page.getByPlaceholder("Search by name, phone or email");
  await expect(search).toBeVisible({ timeout: 60_000 });
  await search.fill(uma);
  await expect(page.getByText(uma, { exact: true }).first()).toBeVisible();
  await search.fill(`zz-no-such-customer-${RUN}`);
  await expect(page.getByText("No customer matches that search.")).toBeVisible();
});

test("customer panel shows open items, summaries and activity as plain text", async ({ page }) => {
  await openCustomer(page, uma);
  const open = page.locator(".cu-open");
  await expect(open.getByRole("button", { name: "Mark done" }).first()).toBeVisible();
  await expect(open).toContainText("From a WhatsApp chat");
  await expect(page.getByRole("heading", { name: "Past conversations" })).toBeVisible();
  await expect(page.locator(".cu-convs")).toContainText(/New Alipore|deposit/i);
  await expect(page.locator(".cu-convs")).toContainText("confirmed");
  await expect(page.getByRole("heading", { name: "Recent activity" })).toBeVisible();
  await expect(page.getByText("Follow-up noted:").first()).toBeVisible();
  const text = await page.locator("main").innerText();
  expect(text).not.toMatch(/<\/?p>|<br\s*\/?>/i); // assistant HTML is stripped
});

test("Mark done removes the item, shows it as done, and survives a reload", async ({ page }) => {
  await openCustomer(page, uma);
  const open = page.locator(".cu-open");
  const before = await open.getByRole("button", { name: "Mark done" }).count();
  await open.getByRole("button", { name: "Mark done" }).first().click();
  await expect(page.getByText("Marked done")).toBeVisible();
  await expect(open.getByRole("button", { name: "Mark done" })).toHaveCount(before - 1);
  await expect(page.getByText("Follow-up done:").first()).toBeVisible();
  if (before === 1) {
    await expect(page.getByText("Nothing open. When a chat ends with something left to do, it shows here.")).toBeVisible();
  }
  await openCustomer(page, uma);
  await expect(page.locator(".cu-open").getByRole("button", { name: "Mark done" })).toHaveCount(before - 1);
  await expect(page.getByText("Follow-up done:").first()).toBeVisible();
});

test("a chat that isn't summarised yet says so", async ({ page }) => {
  await openCustomer(page, vik);
  await expect(page.locator(".cu-convs")).toContainText("Summary coming soon");
});

test("name given in chat shows in the list (not 'Unnamed customer')", async ({ page }) => {
  await page.goto(dashboard);
  const search = page.getByPlaceholder("Search by name, phone or email");
  await expect(search).toBeVisible({ timeout: 60_000 });
  await search.fill(vik);
  await expect(page.getByText(vik, { exact: true }).first()).toBeVisible();
});
