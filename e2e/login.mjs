// Opens a Chrome window on the dev login page. You sign in yourself (Google or email).
// Saves auth/state.json only once the app's NextAuth session cookie exists and
// /api/auth/session returns a user, so a half-finished Google redirect isn't saved.
import { chromium } from "@playwright/test";
import fs from "fs";

const APP = "https://chatbot-ai-silk.vercel.app";
const browser = await chromium.launch({ channel: "chrome", headless: false });
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(`${APP}/account/login`);
console.log("Sign in in the Chrome window (up to 5 minutes)...");

const end = Date.now() + 300_000;
let ok = false;
while (Date.now() < end) {
  const cookies = await context.cookies(APP);
  if (cookies.some((c) => /next-auth\.session-token/.test(c.name))) {
    const s = await context.request.get(`${APP}/api/auth/session`).then((r) => r.json()).catch(() => null);
    if (s?.user) {
      ok = true;
      break;
    }
  }
  await new Promise((r) => setTimeout(r, 2000));
}
if (!ok) {
  console.log("No login detected; nothing saved.");
  await browser.close();
  process.exit(1);
}
fs.mkdirSync("auth", { recursive: true });
await context.storageState({ path: "auth/state.json" });
console.log("Saved session to auth/state.json");
await browser.close();
