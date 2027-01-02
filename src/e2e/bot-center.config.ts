import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({ testDir: ".", testMatch: "bot-center.human.spec.ts", workers: 1, retries: 0,
  reporter: "list", outputDir: evidenceDir("bot-center"), use: { headless: true, screenshot: "only-on-failure" } });
