// SPDX-License-Identifier: AGPL-3.0-or-later
// GROK-BKPAGE42 Low 1 (murage-backup:95 and :83): a run that fails before restic backup (restic init fails, or the exclusion list is
// incomplete) reads the counted snapshot again, as every later failure path does, so a snapshot already gone from the repository is never
// attested as current until the recheck timer runs. Each witness fails by assertion on 524a131e61. Owners: deploy/cloud-home/murage-backup
// = the home image lane; this witness = cl-bkroll-clean2. restic answers through a fake that lists no complete snapshot.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));

const DRIVER = String.raw`
import importlib.machinery, importlib.util, json, os, sys
loader = importlib.machinery.SourceFileLoader("murage_backup_grok42", sys.argv[1])
spec = importlib.util.spec_from_loader(loader.name, loader)
backup = importlib.util.module_from_spec(spec)
loader.exec_module(backup)
root, mode = sys.argv[2], sys.argv[3]
last = os.path.join(root, "backup-last")
config = os.path.join(root, "backup.json")
excludes = os.path.join(root, "excludes")
with open(config, "w") as handle:
    json.dump({"repository": os.path.join(root, "repo"), "passwordFile": os.path.join(root, "pass")}, handle)
with open(excludes, "w") as handle:
    handle.write("\n".join(backup.REQUIRED_EXCLUDES[1:] if mode == "short-excludes" else backup.REQUIRED_EXCLUDES) + "\n")
def runner(args, env):
    return 1 if mode == "init-fails" and args[1] in ("snapshots", "init") else 0
def capturer(args, env):
    return 0, b"[]"
sys.exit(backup.main(config, excludes, last, os.path.join(root, "data"), runner, lambda: open(os.path.join(root, "lock"), "a"), capturer))
`;

function run(mode: string) {
  const root = mkdtempSync(join(tmpdir(), "bk-grok42-"));
  writeFileSync(join(root, "backup-last-verified"), JSON.stringify({ snapshot: "cd".repeat(32), at: 1 }));
  const done = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, root, mode], { encoding: "utf8" });
  const attempt = join(root, "backup-last-attempt");
  return { done, attempt: existsSync(attempt), verified: JSON.parse(readFileSync(join(root, "backup-last-verified"), "utf8")) as { gone?: boolean } };
}

it("G42-L1a (fails by assertion on 524a131e61: no recheck before the refusal) an incomplete exclusion list still refuses with exit 3, writes the attempt, and marks a counted snapshot the repository no longer lists as gone", () => {
  const { done, attempt, verified } = run("short-excludes");
  expect(done.status, done.stderr).toBe(3);
  expect(attempt).toBe(true);
  expect(verified.gone, "the counted snapshot is read again").toBe(true);
});

it("G42-L1b (fails by assertion on 524a131e61: failed() is called with no capturer) restic init fails: the attempt is written and the counted snapshot is read again", () => {
  const { done, attempt, verified } = run("init-fails");
  expect(done.status).toBe(1);
  expect(attempt).toBe(true);
  expect(verified.gone, "the counted snapshot is read again").toBe(true);
});

it("G42-L1c (guard) a listing that still names the counted snapshot leaves it counted", () => {
  const root = mkdtempSync(join(tmpdir(), "bk-grok42-"));
  writeFileSync(join(root, "backup-last-verified"), JSON.stringify({ snapshot: "cd".repeat(32), at: 1 }));
  const listed = DRIVER.replace(`return 0, b"[]"`, `return 0, json.dumps([{"id": "cd" * 32, "tags": [backup.COMPLETE_TAG]}]).encode()`);
  const done = spawnSync("python3", ["-I", "-B", "-c", listed, backup, root, "short-excludes"], { encoding: "utf8" });
  expect(done.status, done.stderr).toBe(3);
  expect((JSON.parse(readFileSync(join(root, "backup-last-verified"), "utf8")) as { gone?: boolean }).gone).toBeUndefined();
});
