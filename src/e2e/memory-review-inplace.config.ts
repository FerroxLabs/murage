import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({ testDir: ".", testMatch: "memory-review-inplace.human.spec.ts", workers: 1, retries: 0,
  timeout: 180000, expect: { timeout: 5000 }, reporter: "list", outputDir: evidenceDir("memory-review-inplace"),
  use: { headless: true, trace: "retain-on-failure" } });
