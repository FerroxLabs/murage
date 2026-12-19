import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";

export function stepBackToR25(dataDir: string): void {
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", join(process.cwd(), "scripts", "installation-recovery.ts"),
    "memory-downgrade", "--data-dir", dataDir, "--to", "15",
  ], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 30_000 });
  expect(run.status, `step back to 1.0.25: ${run.error ?? ""}\n${run.stdout}\n${run.stderr}`).toBe(0);
}
