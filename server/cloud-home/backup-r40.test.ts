// SPDX-License-Identifier: AGPL-3.0-or-later
// BKPAGE round 40 (arev-bkpage38 items 5 and 2). Owners: the home image scripts (deploy/cloud-home/murage-backup, murage-control) = the
// home image lane; these witnesses = cl-bkpage40. The real scripts run with a scripted restic: every way a run ends without a counted
// complete snapshot reaches the heartbeat as backupPartial, and an id retention removed is never published.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));
const control = fileURLToPath(new URL("../../deploy/cloud-home/murage-control", import.meta.url));

const DRIVER = String.raw`
import importlib.machinery, importlib.util, json, os, sys
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
backup = load("murage_backup_r40", sys.argv[1])
control = load("murage_control_r40", sys.argv[2])
root = sys.argv[3]
OLD, NEW = "0d" * 32, "ab" * 32
def run(name, fail):
    """One nightly run over a repository that holds the counted complete OLD. fail names the step that goes wrong."""
    last = os.path.join(root, name, "backup-last")
    os.makedirs(os.path.dirname(last))
    backup.write_json(last + "-verified", {"at": 1791871200000, "snapshot": OLD})
    backup.write_text(last, "1791871200000")
    state = {"tagged": False, "retained": False}
    calls = []
    def runner(args, env):
        calls.append(" ".join(args[1:4]))
        if args[1] == "snapshots":
            return 1 if fail == "init" else 0
        if args[1] == "init":
            return 1
        if args[1] == "tag":
            state["tagged"] = fail != "tag-unwritten"
            return 12 if fail == "tag" else 0
        if args[1] == "forget" and "--prune" not in args:
            return 11 if fail == "forget-partial" else 0
        if args[1] == "forget":
            state["retained"] = True
            return 10 if fail == "prune" else 0
        return 0
    def capturer(args, env):
        if args[1] == "backup":
            if fail == "exit1":
                return 1, b""
            return 0, json.dumps({"message_type": "summary", "snapshot_id": NEW, "total_files_processed": 4}).encode()
        old = {"id": OLD, "tags": ["nightly", backup.COMPLETE_TAG], "tree": "t0", "time": "2026-10-12T03:00:00Z"}
        new = {"id": NEW, "tags": ["nightly"] + ([backup.COMPLETE_TAG] if state["tagged"] else []), "tree": "t1", "time": "2026-10-13T02:55:00Z"}
        if NEW in args:
            return 0, json.dumps([new]).encode()
        # Retention removed the snapshot this run made (a keep rule chose another complete of the same day).
        gone = fail == "retention-removed" and state["retained"]
        return 0, json.dumps([old] + ([] if gone or not state["tagged"] else [new])).encode()
    rc = backup._backup({}, [], "excludes", last, "/data", runner, capturer)
    health = control.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
    attempt = None
    if os.path.exists(last + "-attempt"):
        with open(last + "-attempt") as handle:
            attempt = json.load(handle)
    with open(last + "-verified") as handle:
        verified = json.load(handle)
    return {"rc": rc, "health": health, "attempt": attempt, "verified": verified, "calls": calls}
print(json.dumps({name: run(name, name) for name in sys.argv[4:]}))
`;
const OLD = "0d".repeat(32), NEW = "ab".repeat(32);
function drive(...cases: string[]) {
  const root = mkdtempSync(join(tmpdir(), "bk-r40-"));
  try {
    const run = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, control, root, ...cases], { encoding: "utf8", timeout: 30_000 });
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout) as Record<string, { rc: number; health: Record<string, any>; attempt: Record<string, any> | null; verified: Record<string, any>; calls: string[] }>;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const FAILS = ["exit1", "init", "tag", "tag-unwritten", "forget-partial", "prune"];
it.each(FAILS)("W143 (arev38 5; fails by assertion on 2c1b4dabec: the heartbeat carries no backupPartial) a run that fails at '%s' writes the attempt record and the next heartbeat reports it, with the last complete unchanged", (name) => {
  const out = drive(name)[name];
  expect(out.rc, "the run fails").toBe(1);
  expect(out.attempt, "the attempt record is written").not.toBeNull();
  expect(out.attempt!.exit, "with a non-zero exit").not.toBe(0);
  expect(out.health.backupPartial?.at, "the heartbeat reports the failed run").toBeGreaterThan(Date.now() - 60_000);
  expect(out.health.lastBackupAt, "the last complete stamp does not move").toBe(1791871200000);
  expect(out.health.lastBackupSnapshot, "and it is still the snapshot counted before").toBe(OLD);
  expect(out.verified.snapshot).toBe(OLD);
});

it("W144 (arev38 2; fails by assertion on 2c1b4dabec: the removed id is published as read back) retention removes the snapshot this run made: its id is never published, the run reports a failed attempt, and the earlier complete stays counted", () => {
  const out = drive("retention-removed", "clean");
  const gone = out["retention-removed"];
  expect(gone.calls.some((c) => c.startsWith("forget") && c.includes("nightly,complete")), "retention ran").toBe(true);
  expect(gone.health.lastBackupSnapshot, "an id the repository no longer lists is not reported").not.toBe(NEW);
  expect(gone.verified.snapshot, "nor stored as the counted snapshot").toBe(OLD);
  expect(gone.health.lastBackupSnapshot).toBe(OLD);
  expect(gone.rc).toBe(1);
  expect(gone.health.backupPartial?.at, "the lost run is reported").toBeGreaterThan(Date.now() - 60_000);
  // The same chain with retention keeping the new snapshot publishes it, read back after retention, and leaves no attempt record.
  const clean = out.clean;
  expect(clean.rc).toBe(0);
  expect(clean.health.lastBackupSnapshot).toBe(NEW);
  expect(clean.health.backupReadBack).toBe(true);
  expect(clean.health.backupPartial).toBeUndefined();
  const listings = clean.calls.length; expect(listings).toBeGreaterThan(0);
});
