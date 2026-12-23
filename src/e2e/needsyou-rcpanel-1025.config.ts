import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";
// Runs only needsyou-rcpanel-1025.human.spec.ts: it launches its own verification server and Vite.
export default defineConfig({ testDir: ".", testMatch: "needsyou-rcpanel-1025.human.spec.ts", workers: 1, retries: 0,
  timeout: 120_000, expect: { timeout: 15_000 }, reporter: "list", outputDir: evidenceDir("needsyou-rcpanel-1025"),
  use: { headless: true } });
