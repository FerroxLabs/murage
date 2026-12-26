import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";
/** The small screens of the one look: All chats, Team map, the quick panel. Name the spec on the command line to run one. */
export default defineConfig({
  testDir: ".", testMatch: ["look-allchats.human.spec.ts", "look-teammap.human.spec.ts", "look-tray.human.spec.ts"], fullyParallel: true, workers: 4, retries: 0,
  timeout: 120_000, expect: { timeout: 10_000 }, reporter: "list",
  outputDir: evidenceDir("look-small"),
  use: { headless: true, trace: "retain-on-failure" },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
});
