import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";

export default defineConfig({ testDir: ".", testMatch: ["file-display.human.spec.ts", "artifact-cards.human.spec.ts"],
  workers: 1, retries: 0, timeout: 120_000, expect: { timeout: 8_000 }, reporter: "list",
  outputDir: evidenceDir("file-display", process.env.MURAGE_E2E_OUTPUT), use: { headless: true, viewport: { width: 1440, height: 1000 } } });
