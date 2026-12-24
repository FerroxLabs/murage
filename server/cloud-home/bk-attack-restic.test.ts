// SPDX-License-Identifier: AGPL-3.0-or-later
// BK-ATTACK witnesses, image half (Grok BKPAGE32 High and Low). Owners: the home image scripts deploy/cloud-home/murage-backup and murage-control =
// the home image lane; these witnesses = cl-bk-attack1. A REAL restic 0.16.4 binary runs against a local repository (no fake runner). The repository
// holds a COMPLETE nightly (tagged nightly and complete, its id in backup-last-verified, as a clean run leaves it), then a same-day nightly runs with
// one unreadable file, so restic exits 3 (partial).
// Needs RESTIC_REAL_BIN (a restic 0.16.4 binary) and a non-root user (the unreadable file makes exit 3); skipped without the binary.
// Gate run: a --network none container with the binary mounted.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resticApplies, resticRealBin } from "./restic-real-bin.ts";
import { beforeAll, afterAll, expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));
const control = fileURLToPath(new URL("../../deploy/cloud-home/murage-control", import.meta.url));
// R34 (MC63): never skipped on Linux. resticRealBin() throws when the checksum-pinned binary is absent, which fails every cell below.
const restic = resticApplies ? resticRealBin() : "";

const DRIVER = String.raw`
import importlib.machinery, importlib.util, json, os, subprocess, sys
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
backup = load("murage_backup_bka", sys.argv[1])
control = load("murage_control_bka", sys.argv[2])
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
    handle.write("bka-fixture-pass")
env = {"PATH": bindir, "HOME": root, "RESTIC_REPOSITORY": os.path.join(root, "repo"), "RESTIC_PASSWORD_FILE": os.path.join(root, "pass"),
       "RESTIC_CACHE_DIR": os.path.join(root, "cache")}
def restic_out(*args):
    done = subprocess.run(["restic"] + list(args), env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60)
    return done.returncode, done.stdout
def listed(*extra):
    code, out = restic_out("snapshots", "--no-lock", "--json", *extra)
    return [{"id": s["id"], "tags": s.get("tags") or []} for s in json.loads(out)] if code == 0 else None
version = restic_out("version")[1].decode().split()[1]
# The complete nightly, made the way a clean run leaves it: backup tagged nightly, then the complete tag, then the id restic lists as complete.
assert restic_out("init")[0] == 0
# Eight earlier complete nights fill the retention buckets (with fewer, restic 0.16.4 keeps every snapshot of a young repository and the case hides).
import datetime
today = datetime.datetime.now()
for back in range(8, 0, -1):
    night = (today - datetime.timedelta(days=back)).strftime("%Y-%m-%d 02:00:00")
    code, out = restic_out("backup", "--json", "--quiet", "--time", night, source, "--one-file-system", "--tag", "nightly")
    assert code == 0 and restic_out("tag", "--add", backup.COMPLETE_TAG, backup.snapshot_id(out))[0] == 0, code
code, out = restic_out("backup", "--json", "--quiet", source, "--one-file-system", "--tag", "nightly")
assert code == 0, code
older = {s["id"] for s in listed("--tag", backup.COMPLETE_TAG)}
assert restic_out("tag", "--add", backup.COMPLETE_TAG, backup.snapshot_id(out))[0] == 0
complete = [s["id"] for s in listed("--tag", backup.COMPLETE_TAG) if s["id"] not in older]
assert len(complete) == 1 and len(older) == 8
stamp = 1791871200000
with open(last + "-verified", "w") as handle:
    handle.write(json.dumps({"at": stamp, "snapshot": complete[0]}))
with open(last, "w") as handle:
    handle.write(str(stamp))
sent_before = control.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
# The same-day retry: one unreadable file, so restic exits 3.
blocked = os.path.join(source, "notes", "locked.txt")
with open(blocked, "w") as handle:
    handle.write("unreadable")
os.chmod(blocked, 0)
with open(os.path.join(source, "notes", "b.txt"), "w") as handle:
    handle.write("second night")
calls, made = [], []
def runner(args, env):
    calls.append(args[1])
    return backup.run(args, env)
def capture(args, env):
    calls.append(args[1])
    # A read that asks restic for an id that no longer exists retries for minutes: it is cut at 15 s and counted as a failed read.
    try:
        done = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=None if args[1] == "backup" else 15)
        code, out = done.returncode, done.stdout
    except subprocess.TimeoutExpired:
        code, out = 124, b""
    if args[1] == "backup":
        made.append({"code": code, "id": backup.snapshot_id(out)})
    return code, out
rc = backup._backup(env, [], excludes, last, source, runner, capture)
os.chmod(blocked, 0o600)
sent = control.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
after = listed()
partial = [s["id"] for s in after if backup.COMPLETE_TAG not in s["tags"]]
print(json.dumps({"version": version, "uid": os.getuid(), "complete": complete, "sentBefore": sent_before, "rc": rc, "calls": calls,
                  "made": made, "after": after, "completeAfter": [s["id"] for s in listed("--tag", backup.COMPLETE_TAG) if s["id"] not in older], "sameDay": datetime.datetime.now().date() == today.date(), "partial": partial,
                  "sent": sent}))
`;

type Out = {
  version: string; uid: number; complete: string[]; sentBefore: Record<string, any>; rc: number; calls: string[];
  made: { code: number; id: string | null }[]; after: { id: string; tags: string[] }[]; completeAfter: string[]; sameDay: boolean; partial: string[]; sent: Record<string, any>;
};
let out: Out;
let root = "";
beforeAll(() => {
  if (!restic) return;
  root = mkdtempSync(join(tmpdir(), "bka-"));
  const run = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, control, root, restic], { encoding: "utf8", timeout: 120_000 });
  expect(run.stderr).toBe("");
  out = JSON.parse(run.stdout);
  // The facts every cell rests on: the real binary, a non-root user, one complete snapshot that the heartbeat names, and a retry restic ends with exit 3.
  expect(out.version).toBe("0.16.4");
  expect(out.uid).not.toBe(0);
  expect(out.sentBefore.lastBackupSnapshot).toBe(out.complete[0]);
  expect(out.made.map((m) => m.code)).toEqual([3]);
  expect(out.sameDay, "the retry ran on the day of the complete snapshot").toBe(true);
  expect(out.rc).not.toBe(0);
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

it.skipIf(!restic)("BKA-1a (Grok High; fails by assertion on 01706a5a91: forget --prune keeps the partial as the day's keeper and removes the complete) after a same-day exit 3 the complete snapshot still exists", () => {
  expect(out.completeAfter, "the complete snapshot the heartbeat names is still in the repository").toEqual(out.complete);
  expect(out.after.map((s) => s.id), "the complete snapshot is still listed").toContain(out.complete[0]);
});

it.skipIf(!restic)("BKA-1b (Grok High; fails by assertion on 01706a5a91: murage-backup runs forget --prune before it returns failure) a partial run never runs forget or prune", () => {
  expect(out.calls, "no retention pass on a partial run").not.toContain("forget");
  expect(out.calls, "no prune on a partial run").not.toContain("prune");
});

it.skipIf(!restic)("BKA-2 (Grok High; fails by assertion on 01706a5a91: the heartbeat names a snapshot the repository no longer has) the heartbeat after the partial run names only a complete snapshot restic still lists", () => {
  const named = out.sent.lastBackupSnapshot;
  if (named !== undefined) expect(out.completeAfter, "the id the heartbeat reports as the last complete backup exists, tagged complete").toContain(named);
  // A home that has lost its only complete snapshot must not keep sending that snapshot's fresh stamp as evidence.
  if (!out.completeAfter.includes(out.complete[0])) expect(named, "a pruned snapshot is never reported").toBeUndefined();
});

it.skipIf(!restic)("BKA-4a (Grok Low; fails by assertion on 01706a5a91: the image never reports the partial) the heartbeat after an exit 3 carries the partial snapshot's id", () => {
  expect(out.partial, "restic lists exactly one snapshot from the partial run, not tagged complete").toHaveLength(1);
  expect(out.sent.backupPartial?.snapshotId, "backupPartial.snapshotId names the partial snapshot").toBe(out.partial[0]);
});

const EMPTY = String.raw`
import importlib.machinery, importlib.util, json, os, sys
loader = importlib.machinery.SourceFileLoader("murage_backup_bka5", sys.argv[1])
spec = importlib.util.spec_from_loader(loader.name, loader)
backup = importlib.util.module_from_spec(spec)
loader.exec_module(backup)
root = sys.argv[2]
source, last = os.path.join(root, "data"), os.path.join(root, "backup-last")
os.makedirs(source)
made = "cd" * 32
summary = json.dumps({"message_type": "summary", "snapshot_id": made, "total_files_processed": 0, "total_bytes_processed": 0}).encode()
listed = json.dumps([{"id": made, "tags": ["nightly", backup.COMPLETE_TAG], "tree": "ee" * 32, "time": "2026-11-24T02:00:00Z"}]).encode()
calls = []
def runner(args, env):
    calls.append(args[1])
    return 0
def capture(args, env):
    calls.append(args[1])
    return (0, listed) if args[1] == "snapshots" else (0, summary)
rc = backup._backup({}, [], "excludes", last, source, runner, capture)
print(json.dumps({"rc": rc, "calls": calls, "verified": os.path.exists(last + "-verified"), "last": os.path.exists(last)}))
`;

it("BKA-5 (fails by assertion on 01706a5a91: restic exits 0 on an empty /data and the run counts it) a nightly of an empty /data (the data volume not mounted) is never a complete backup and runs no retention", () => {
  const dir = mkdtempSync(join(tmpdir(), "bka5-"));
  try {
    const run = spawnSync("python3", ["-I", "-B", "-c", EMPTY, backup, dir], { encoding: "utf8", timeout: 20_000 });
    expect(run.stderr).toBe("");
    const res = JSON.parse(run.stdout);
    expect(res.calls, "restic backup ran").toContain("backup");
    expect({ rc: res.rc === 0, verified: res.verified, last: res.last }, "no stamp and no verified record for an empty source").toEqual({ rc: false, verified: false, last: false });
    expect(res.calls, "an empty snapshot never drives forget --prune over the real ones").not.toContain("forget");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
