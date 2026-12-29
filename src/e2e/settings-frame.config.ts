import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";

// Settings as a page (settings-page-2 DESIGN.md slice 1): the spec mounts the real App on its own Vite fixture with its own
// /api door, so no server, engine or home is needed. Pictures go to SHOTS_DIR when it is set.
export default defineConfig({
  testDir: ".",
  testMatch: "settings-frame.human.spec.ts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 7_000 },
  reporter: "list",
  outputDir: evidenceDir("settings-frame", process.env.MURAGE_E2E_OUTPUT),
  use: { actionTimeout: 10_000, headless: true, viewport: { width: 1440, height: 900 }, trace: "off", screenshot: "only-on-failure" },
});
