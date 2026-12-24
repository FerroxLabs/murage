import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

/** The shipped 1.0.25 (685e4130ed) tree with its own node_modules: MURAGE_R25_ROOT, or .r25 in this checkout; none is a setup failure, never a skip. */
export function r25Root(): string {
  const root = process.env.MURAGE_R25_ROOT || join(process.cwd(), ".r25");
  if (!existsSync(join(root, "server", "index.ts")) || !existsSync(join(root, "node_modules"))) {
    throw new Error(`setup: set MURAGE_R25_ROOT to a 1.0.25 (685e4130ed) tree with node_modules (looked at ${root})`);
  }
  return root;
}

export function stepBackToR25(dataDir: string): void {
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", join(process.cwd(), "scripts", "installation-recovery.ts"),
    "memory-downgrade", "--data-dir", dataDir, "--to", "15",
  ], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 30_000 });
  expect(run.status, `step back to 1.0.25: ${run.error ?? ""}\n${run.stdout}\n${run.stderr}`).toBe(0);
}
