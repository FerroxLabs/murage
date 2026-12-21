import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";

export default defineConfig({
  testDir: ".",
  testMatch: "project-drop.human.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  outputDir: evidenceDir("project-drop"),
  reporter: "list",
  use: { viewport: { width: 1440, height: 900 }, trace: "retain-on-failure" },
});
