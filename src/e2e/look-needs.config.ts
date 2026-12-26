import { defineConfig, devices } from "@playwright/test";
import { evidenceDir } from "./evidence";
// Runs only look-needs.human.spec.ts: one worker, because workers that start together
// race on the compile cache; to run it faster use --shard, each shard with its own TMPDIR.
export default defineConfig({ testDir: ".", testMatch: "look-needs.human.spec.ts", fullyParallel: true, workers: 1, retries: 0,
  timeout: 60_000, expect: { timeout: 15_000 }, reporter: "list", outputDir: evidenceDir("look-needs"),
  use: { ...devices["Desktop Chrome"], headless: true, actionTimeout: 10_000, trace: "retain-on-failure" } });
