// SPDX-License-Identifier: AGPL-3.0-or-later
// BKPAGE round 34 (Grok BKPAGE32 High, MC63 ruling on fr32 1), image half. Owners: the home image scripts deploy/cloud-home/murage-backup and
// murage-control = the home image lane; these witnesses = cl-bkpage34. A REAL restic 0.16.4 runs against a local repository (no fake runner),
// as a non-root user (an unreadable file makes restic exit 3). Never skipped on Linux (restic-real-bin.ts). Each cell fails by assertion on
// cf5dda4352 (the round base).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resticApplies, resticRealBin } from "./restic-real-bin.ts";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));
const control = fileURLToPath(new URL("../../deploy/cloud-home/murage-control", import.meta.url));
const restic = resticApplies ? resticRealBin() : "";

const DRIVER = String.raw`
import datetime, importlib.machinery, importlib.util, json, os, subprocess, sys
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
backup = load("murage_backup_w124", sys.argv[1])
control = load("murage_control_w124", sys.argv[2])
root, restic = sys.argv[3], sys.argv[4]
bindir = os.path.join(root, "bin")
os.makedirs(bindir)
os.symlink(restic, os.path.join(bindir, "restic"))
source, last, excludes = os.path.join(root, "data"), os.path.join(root, "backup-last"), os.path.join(root, "excludes")
os.makedirs(os.path.join(source, "notes"))
with open(os.path.join(source, "notes", "a.txt"), "w") as handle:
    handle.write("first night")
with open(excludes, "w") as handle:
    handle.write("")
with open(os.path.join(root, "pass"), "w") as handle:
    handle.write("w124-fixture-pass")
env = {"PATH": bindir, "HOME": root, "RESTIC_REPOSITORY": os.path.join(root, "repo"), "RESTIC_PASSWORD_FILE": os.path.join(root, "pass"),
       "RESTIC_CACHE_DIR": os.path.join(root, "cache")}
def restic_out(*args):
    done = subprocess.run(["restic"] + list(args), env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60)
    return done.returncode, done.stdout
def listed(*extra):
    return [{"id": s["id"], "tags": sorted(s.get("tags") or [])} for s in json.loads(restic_out("snapshots", "--no-lock", "--json", *extra)[1])]
def night():
    calls, made = [], []
    def runner(args, env):
        calls.append(args[1:4])
        return backup.run(args, env)
    def capture(args, env):
        calls.append(args[1:4])
        try:
            done = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=None if args[1] == "backup" else 15)
            code, out = done.returncode, done.stdout
        except subprocess.TimeoutExpired:
            code, out = 124, b""
        if args[1] == "backup":
            made.append({"code": code, "id": backup.snapshot_id(out)})
        return code, out
    rc = backup._backup(env, [], excludes, last, source, runner, capture)
    health = control.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
    return {"rc": rc, "made": made[-1], "calls": [c[0] for c in calls], "forget": [c for c in calls if c[0] == "forget"], "health": health,
            "all": listed(), "complete": [s["id"] for s in listed("--tag", backup.COMPLETE_TAG)]}
assert restic_out("init")[0] == 0
today = datetime.datetime.now()
def earlier(back, complete):
    code, out = restic_out("backup", "--json", "--quiet", "--time", (today - datetime.timedelta(days=back)).strftime("%Y-%m-%d 02:00:00"), source,
                           "--one-file-system", "--tag", "nightly")
    assert code == 0, code
    if complete:
        assert restic_out("tag", "--add", backup.COMPLETE_TAG, backup.snapshot_id(out))[0] == 0
# Eight complete nights (16 to 9 days ago), then seven nights an OLDER writer left tagged nightly with no complete tag (its partials).
for back in range(16, 8, -1):
    earlier(back, True)
for back in range(7, 0, -1):
    earlier(back, False)
legacy = [s["id"] for s in listed() if s["tags"] == ["nightly"]]
seventh_is_sunday = (today - datetime.timedelta(days=7)).isoweekday() == 7
version = restic_out("version")[1].decode().split()[1]
clean = night()
blocked = os.path.join(source, "notes", "locked.txt")
with open(blocked, "w") as handle:
    handle.write("unreadable")
os.chmod(blocked, 0)
partial = night()
# The counted snapshot disappears behind the script's back (an operator's forget, a damaged repository).
counted = clean["health"].get("lastBackupSnapshot")
assert restic_out("forget", counted)[0] == 0
gone = night()
os.chmod(blocked, 0o600)
again = night()
print(json.dumps({"version": version, "uid": os.getuid(), "legacy": legacy, "seventhIsSunday": seventh_is_sunday, "clean": clean, "partial": partial, "gone": gone, "again": again}))
`;

type Night = { rc: number; made: { code: number; id: string | null }; calls: string[]; forget: string[][]; health: Record<string, any>; all: { id: string; tags: string[] }[]; complete: string[] };
let out: { version: string; uid: number; legacy: string[]; seventhIsSunday: boolean; clean: Night; partial: Night; gone: Night; again: Night };
let root = "";
beforeAll(() => {
  if (!restic) return;
  root = mkdtempSync(join(tmpdir(), "w124-"));
  const run = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, control, root, restic], { encoding: "utf8", timeout: 240_000 });
  expect(run.stderr).toBe("");
  out = JSON.parse(run.stdout);
  expect(out.version).toBe("0.16.4");
  expect(out.uid).not.toBe(0);
  expect([out.clean.made.code, out.partial.made.code, out.gone.made.code, out.again.made.code]).toEqual([0, 3, 3, 0]);
  expect(out.legacy).toHaveLength(7);
}, 300_000);
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

it.skipIf(!resticApplies)("W124a (Grok High) retention looks only at snapshots tagged nightly AND complete: seven nightly snapshots with no complete tag never take the daily keep slots of complete nights", () => {
  expect(out.clean.rc).toBe(0);
  // Nine complete nights exist (eight earlier, tonight's). keep-daily 7 over complete nights keeps tonight's and six earlier ones (more with the weekly rule).
  expect(out.clean.complete.length, "complete nights kept after the retention pass").toBeGreaterThanOrEqual(7);
  expect(out.clean.complete, "tonight's complete is the one the heartbeat names").toContain(out.clean.health.lastBackupSnapshot);
  // FLIP (BKRO7, MC63 ruling on cl-bkro5's (e) note): "a failed-night snapshot is never complete and must age out under the SAME
  // nightly retention as any other night (7 daily / 4 weekly)". The six newest hold daily slots beside tonight's; the one 7 days back
  // stays only as its week's newest (a Sunday). Every complete night above is still kept by its own rule.
  const kept = out.clean.all.filter((s) => out.legacy.includes(s.id)).map((s) => s.id);
  expect(kept, "nightlies without the complete tag age out under 7 daily / 4 weekly").toEqual(out.seventhIsSunday ? out.legacy : out.legacy.slice(1));
});

it.skipIf(!resticApplies)("W124b (Grok High, MC63 ruling on fr32 1) an exit 3 night runs no forget and no prune, leaves its snapshot tagged partial only (never nightly), and the heartbeat names it as backupPartial beside the last complete", () => {
  expect(out.partial.rc).not.toBe(0);
  expect(out.partial.calls).not.toContain("forget");
  expect(out.partial.calls).not.toContain("prune");
  expect(out.partial.complete, "every complete night is still there").toEqual(out.clean.complete);
  const left = out.partial.all.filter((s) => !out.clean.all.some((b) => b.id === s.id));
  expect(left.map((s) => s.tags), "the partial run's snapshot carries the single tag partial").toEqual([["partial"]]);
  expect(out.partial.health.backupPartial?.snapshotId, "the id restic lists for the partial (the retag gave it a new id)").toBe(left[0].id);
  expect(left[0].id).not.toBe(out.partial.made.id);
  expect(out.partial.health.lastBackupSnapshot, "the last complete is still reported").toBe(out.clean.health.lastBackupSnapshot);
  expect(out.partial.health.backupUnverified).toBeUndefined();
});

it.skipIf(!resticApplies)("W124c (Grok High) the counted snapshot is read again on every run: once the repository no longer lists it, the heartbeat reports its stamp as unverified and never names it", () => {
  expect(out.gone.complete).not.toContain(out.clean.health.lastBackupSnapshot);
  expect(out.gone.health.lastBackupSnapshot, "a snapshot the repository no longer has is never reported").toBeUndefined();
  expect(out.gone.health.backupUnverified).toBe(true);
  expect(out.gone.health.lastBackupAt).toBe(out.clean.health.lastBackupAt);
});

it.skipIf(!resticApplies)("W124d the next complete night clears the attempt, reports its own verified id, and keeps only the newest partial", () => {
  expect(out.again.rc).toBe(0);
  expect(out.again.health.backupPartial).toBeUndefined();
  expect(out.again.health.backupUnverified).toBeUndefined();
  expect(out.again.complete).toContain(out.again.health.lastBackupSnapshot);
  expect(out.again.health.lastBackupAt).toBeGreaterThan(out.clean.health.lastBackupAt);
  expect(out.again.all.filter((s) => s.tags.includes("partial")), "older partials go once a complete night exists").toHaveLength(1);
  // FLIP (ARB-BKRO FIX-1 (d), MC63 2026-11-30, backup-r34 retention selectors): "Restore retention to base 2c9d49996d" (no excluded tag).
  // FLIP (BKRO7, MC63 ruling: failed nights age out under the same nightly retention): the failed nights' forget runs between them.
  expect(out.again.forget.map((c) => c[2]), "retention selectors").toEqual(["partial", "nightly", "nightly,complete"]);
});
