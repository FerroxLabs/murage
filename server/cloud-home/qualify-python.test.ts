// SPDX-License-Identifier: AGPL-3.0-or-later
// ROUND 11 (CI): the home image's python witnesses under deploy/cloud-home/qualify run in CI through this file (owner: fix/bkimg-r1
// home image lane; CI lists: MAIN). Each is stdlib (and git) only; a failing or missing one fails here.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const qualify = fileURLToPath(new URL("../../deploy/cloud-home/qualify/", import.meta.url));
// H184 port onto Train 11: image-tree_test.py arrives with the image tooling (T1, IMGDRIFT rows 18-19), which stays out of the app tree
// until its own port; it joins this list in that change.
const TESTS = ["murage-backup_test.py", "build-scripts_test.py", "bkimg11_test.py", "bkimg12_test.py", "bkimg13_test.py"];
// RC13's build-scripts_test.py holds six root-only ownership checks, which unittest reports as skips for a non-root user: exactly
// that many, never more (a new skip still fails here). bkimg12_test.py holds three (PINPRE2 C1: a hot journal cannot reach a root-only
// file, and a root-owned live home is refused; BKRO3: reset then undo make no SQLite open as root); bkimg11_test.py holds two (BKRO2
// w2: root opens no -wal/-shm of an active database; BKRO9 W3: another uid cannot find or open root's checked copy).
// They run in the root qualification.
const ROOT_ONLY_SKIPS: Record<string, number> = { "build-scripts_test.py": 6, "bkimg12_test.py": 3, "bkimg11_test.py": 2 };

for (const file of TESTS) {
  it.skipIf(process.platform !== "linux")(`qualify/${file} passes`, () => {
    const run = spawnSync("python3", ["-I", "-B", file], { cwd: qualify, encoding: "utf8" });
    expect(run.error).toBeUndefined();
    const skips = process.getuid?.() === 0 ? 0 : ROOT_ONLY_SKIPS[file] ?? 0;
    expect(`${run.stderr}`.split("\n").filter((l) => /^(FAIL|ERROR|OK|FAILED|Ran )/.test(l)).join("\n"))
      .toMatch(skips ? new RegExp(`^OK \\(skipped=${skips}\\)$`, "m") : /^OK$/m);
    expect(run.status).toBe(0);
  });
}
