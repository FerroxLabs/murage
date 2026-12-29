import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";

export default defineConfig({
  testDir: ".", testMatch: "pdf-preview.human.spec.ts", workers: 1, retries: 0, timeout: 60_000,
  expect: { timeout: 15_000 }, reporter: "list", outputDir: evidenceDir("pdf-preview", process.env.MURAGE_E2E_EVIDENCE_DIR),
  use: { headless: true, screenshot: "only-on-failure", trace: "retain-on-failure" },
});
