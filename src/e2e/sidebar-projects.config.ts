import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({
  testDir: ".", testMatch: "sidebar-projects.human.spec.ts", workers: 1, retries: 0,
  timeout: 60_000, expect: { timeout: 8000 }, reporter: "list",
  outputDir: evidenceDir("sidebar-projects"),
  use: { headless: true, deviceScaleFactor: 2, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 } }],
});
