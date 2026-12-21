import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";

// The spec starts its own server and Vite. A second seeded workspace competes with its beforeAll.
export default defineConfig({ testDir: ".",
  workers: 1, retries: 0, timeout: 120_000, expect: { timeout: 8_000 }, reporter: "list",
  outputDir: evidenceDir("file-display", process.env.MURAGE_E2E_OUTPUT),
  use: { headless: true, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    { name: "desktop", testMatch: "file-display.human.spec.ts", expect: { timeout: 10_000 },
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "mobile", testMatch: "file-display.human.spec.ts", expect: { timeout: 10_000 },
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: false, deviceScaleFactor: 3 } },
    { name: "artifact-cards", testMatch: "artifact-cards.human.spec.ts",
      use: { viewport: { width: 1440, height: 1000 } } },
  ],
});
