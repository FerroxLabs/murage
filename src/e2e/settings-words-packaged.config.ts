import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({ testDir: ".", testMatch: "settings-words-packaged.human.spec.ts", workers: 1, retries: 0, timeout: 60_000,
  expect: { timeout: 15_000 }, reporter: "list", outputDir: evidenceDir("settings-words-packaged"), use: { headless: true, trace: "retain-on-failure" } });
