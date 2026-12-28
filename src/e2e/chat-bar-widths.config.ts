import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";

/** The chat bar, the message box and Review in the whole app, at the four chat widths. The spec starts its own server and page host. */
export default defineConfig({
  testDir: ".",
  testMatch: "chat-bar-widths.human.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: "list",
  outputDir: evidenceDir("chat-bar-widths"),
  use: { ...devices["Desktop Chrome"], headless: true },
});
