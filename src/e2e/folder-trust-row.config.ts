import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({
  testDir: ".", testMatch: ["folder-trust-row.human.spec.ts"], workers: 1, retries: 0,
  timeout: 120_000, expect: { timeout: 10_000 }, reporter: "list",
  outputDir: evidenceDir("folder-trust-row"),
  use: { ...devices["Desktop Chrome"], headless: true },
});
