import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";
// Runs only look-today.human.spec.ts: each worker launches its own verification server and Vite.
export default defineConfig({
  testDir: ".", testMatch: "look-today.human.spec.ts", fullyParallel: true, workers: 3, retries: 0,
  timeout: 90_000, expect: { timeout: 10_000 }, reporter: "list",
  outputDir: evidenceDir("look-today"),
  use: { ...devices["Desktop Chrome"], headless: true, actionTimeout: 15_000, trace: "retain-on-failure" },
});
