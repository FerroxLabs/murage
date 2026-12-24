// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { defineConfig } from "@playwright/test";
import { evidenceDir } from "./evidence";
export default defineConfig({
  testDir: ".",
  testMatch: ["topbar-narrow.human.spec.ts"],
  workers: 1,
  retries: 0,
  timeout: 90000,
  expect: { timeout: 15000 },
  outputDir: evidenceDir("topbar-narrow"),
  reporter: [["list"]],
  use: { headless: true, trace: "retain-on-failure" },
});
