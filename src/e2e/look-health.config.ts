import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({
  testDir: ".", testMatch: "look-health.human.spec.ts", fullyParallel: true, workers: 4, retries: 0,
  timeout: 60_000, expect: { timeout: 8000 }, reporter: "list",
  outputDir: evidenceDir("look-health"),
  use: { headless: true, trace: "retain-on-failure" },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
});
