import { defineConfig } from "@playwright/test";
import fs from "fs";

const AUTH = "auth/state.json";

export default defineConfig({
  testDir: "./tests",
  timeout: 300_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 3,
  retries: 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "report" }]],
  use: {
    channel: "chrome", // installed Chrome; avoids downloading Playwright's own build
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "api", testMatch: /api-.*\.spec\.ts/ },
    { name: "widget", testMatch: /widget\.spec\.ts/ },
    {
      name: "dashboard",
      testMatch: /dashboard\.spec\.ts/,
      use: fs.existsSync(AUTH) ? { storageState: AUTH } : {},
    },
  ],
});
