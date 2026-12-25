// Console end-to-end tests. `pnpm --filter @subetha/e2e e2e` builds the SDK and site, starts the
// relay under `wrangler dev` with fresh local state (serve.mjs), and drives the console in Chromium.
// The tests of one person on several devices also run in WebKit, Safari's engine, as an iPhone and a Mac.
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 8788);
export const BASE_URL = `http://localhost:${PORT}`;

// Browsers installed outside the project (e.g. preinstalled ones) can be used instead.
const installed = (executablePath?: string) => ({ launchOptions: executablePath ? { executablePath } : {} });
const inWebKit = { testMatch: ["multi-device.spec.ts", "shared-browser.spec.ts"] };

export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: BASE_URL,
    trace: "off",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], ...installed(process.env.E2E_CHROMIUM) } },
    { name: "iphone", ...inWebKit, use: { ...devices["iPhone 13"], ...installed(process.env.E2E_WEBKIT) } },
    { name: "safari", ...inWebKit, use: { ...devices["Desktop Safari"], ...installed(process.env.E2E_WEBKIT) } },
  ],
  webServer: {
    command: `node serve.mjs ${PORT}`,
    url: `${BASE_URL}/v1/status`,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
    stdout: "pipe",
    stderr: "pipe",
  },
});
