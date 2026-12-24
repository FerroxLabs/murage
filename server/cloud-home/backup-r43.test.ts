// SPDX-License-Identifier: AGPL-3.0-or-later
// BKPAGE r43 (arev42 5, murage-backup exit paths), RED by assertion on 08d8779f60. Owners: deploy/cloud-home/murage-backup = the home
// image lane; this witness = cl-bkpage43. restic answers through a recording fake; the run is the script's main() in its own process,
// so a real SIGTERM reaches it exactly as systemd's stop does.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));

const DRIVER = String.raw`
import importlib.machinery, importlib.util, json, os, signal, sys
loader = importlib.machinery.SourceFileLoader("murage_backup_r43", sys.argv[1])
spec = importlib.util.spec_from_loader(loader.name, loader)
backup = importlib.util.module_from_spec(spec)
loader.exec_module(backup)
root, mode = sys.argv[2], sys.argv[3]
last = os.path.join(root, "backup-last")
config = os.path.join(root, "backup.json")
excludes = os.path.join(root, "excludes")
if mode != "no-config":
    with open(config, "w") as handle:
        json.dump({"repository": os.path.join(root, "repo"), "passwordFile": os.path.join(root, "pass")}, handle)
if mode != "no-excludes":
    with open(excludes, "w") as handle:
        handle.write("\n".join(backup.REQUIRED_EXCLUDES) + "\n")
made = "ab" * 32
def runner(args, env):
    if args[1] == "tag" and "--set" in args and mode == "term-in-retag":
        os.kill(os.getpid(), signal.SIGTERM)
        signal.pause() if hasattr(signal, "pause") else None
    return 0
def capturer(args, env):
    if args[1] == "backup":
        return 3, (json.dumps({"message_type": "summary", "snapshot_id": made, "total_files_processed": 4}) + "\n").encode()
    return 0, b"[]"
backup.main(config, excludes, last, os.path.join(root, "data"), runner, lambda: open(os.path.join(root, "lock"), "a"), capturer)
`;

function run(mode: string) {
  const root = mkdtempSync(join(tmpdir(), "bk-r43-"));
  const done = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, root, mode], { encoding: "utf8", timeout: 20_000 });
  const path = join(root, "backup-last-attempt");
  return { done, attempt: existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { exit: number; at: number }) : null };
}

it("W152a (arev42 5; fails by assertion on 08d8779f60: the open() raises before any record) a missing excludes file writes the attempt record the heartbeat reports", () => {
  const { done, attempt } = run("no-excludes");
  expect(done.status, "the run fails").not.toBe(0);
  expect(attempt?.exit, "an attempt record with a non-zero exit").toBe(1);
});

it("W152b (arev42 5; fails by assertion on 08d8779f60) a missing config file writes the attempt record too", () => {
  const { attempt } = run("no-config");
  expect(attempt?.exit, "an attempt record with a non-zero exit").toBe(1);
});

it("W152c (arev42 5; fails by assertion on 08d8779f60: SIGTERM kills the run with no record) a stop during the partial retag after restic exit 3 still leaves the attempt record", () => {
  const { done, attempt } = run("term-in-retag");
  expect(done.status, "the run ends with the signal's status").toBe(143);
  expect(attempt?.exit, "the attempt record names the stop").toBe(143);
  expect(attempt?.at, "stamped").toBeGreaterThan(0);
});
