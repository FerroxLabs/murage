import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { safeWipeSync } from "./safe-wipe.mjs";

const OLD_PATHS = ["server", "shared", "src", "scripts", "electron", "native", "testing", "package.json", "bot-library", "skills-library", "library", "skills", "tsconfig.json"];

// A failed archive must never leave the next case using a partially extracted tree.
export function extractDowngrade(root: string, tag: string, revision: string): string {
  const tar = spawnSync("git", ["archive", revision, ...OLD_PATHS], { cwd: root, maxBuffer: 1 << 30 });
  if (tar.status !== 0) throw new Error(`H100: set DOWNGRADE_${tag}_OLD_BUILD or run with ${revision} in git history (never a skip): ${tar.error ?? String(tar.stderr).slice(0, 400)}`);
  const dir = mkdtempSync(join(root, `.downgrade-${tag}-old-gate-`));
  try {
    const untar = spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout });
    if (untar.status !== 0) throw new Error(`H100: extracting ${revision} failed: ${untar.error ?? String(untar.stderr).slice(0, 400)}`);
    return dir;
  } catch (error) {
    safeWipeSync(dir, { within: root });
    throw error;
  }
}
