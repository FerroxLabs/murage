// SPDX-License-Identifier: AGPL-3.0-or-later
// BKPAGE r33 W119 (arev32 1, CRITICAL). Owners: the home image script deploy/cloud-home/murage-backup = the home image lane; this
// witness = cl-bkpage33. A REAL restic 0.16.4 binary runs here against a local repository (no fake runner): "restic tag --add complete"
// rewrites the snapshot under a NEW id and removes the old one, so the verifier has to read the complete tag back by the snapshot's
// tree and time and report the id restic lists, never the id the backup summary printed.
// Needs RESTIC_REAL_BIN (the path of a restic 0.16.4 binary) and a non-root user (an unreadable file makes exit 3); it is skipped
// without the binary. Gate run: a --network none container with the binary mounted.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resticApplies, resticRealBin } from "./restic-real-bin.ts";
import { expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));
const control = fileURLToPath(new URL("../../deploy/cloud-home/murage-control", import.meta.url));
const commands = fileURLToPath(new URL("../../deploy/cloud-home/murage-commands", import.meta.url));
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
backup = load("murage_backup_w119", sys.argv[1])
control = load("murage_control_w119", sys.argv[2])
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
    handle.write("w119-fixture-pass")
env = {"PATH": bindir, "HOME": root, "RESTIC_REPOSITORY": os.path.join(root, "repo"), "RESTIC_PASSWORD_FILE": os.path.join(root, "pass"),
       "RESTIC_CACHE_DIR": os.path.join(root, "cache")}
made = []
def capture(args, env):
    # A read that asks restic for an id that no longer exists retries for minutes: it is cut at 15 s and counted as a failed read.
    try:
        done = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=None if args[1] == "backup" else 15)
        code, out = done.returncode, done.stdout
    except subprocess.TimeoutExpired:
        code, out = 124, b""
    if args[1] == "backup":
        made.append({"code": code, "id": backup.snapshot_id(out)})
    return code, out
def listed(*extra):
    done = subprocess.run(["restic", "snapshots", "--no-lock", "--json"] + list(extra), env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return [{"id": s["id"], "tags": s.get("tags") or []} for s in json.loads(done.stdout)]
def night():
    rc = backup._backup(env, [], excludes, last, source, backup.run, capture)
    try:
        with open(last + "-verified") as handle:
            record = json.load(handle)
    except OSError:
        record = None
    health = control.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
    return {"rc": rc, "made": made[-1], "record": record, "sent": (health or {}).get("lastBackupSnapshot"),
            "complete": [s["id"] for s in listed("--tag", backup.COMPLETE_TAG)], "all": listed()}
version = subprocess.run(["restic", "version"], env=env, stdout=subprocess.PIPE).stdout.decode().split()[1]
clean = night()
blocked = os.path.join(source, "notes", "locked.txt")
with open(blocked, "w") as handle:
    handle.write("unreadable")
os.chmod(blocked, 0)
with open(os.path.join(source, "notes", "b.txt"), "w") as handle:
    handle.write("second night")
partial = night()
os.chmod(blocked, 0o600)
print(json.dumps({"version": version, "uid": os.getuid(), "clean": clean, "partial": partial}))
`;

it.skipIf(!restic)("W119 real restic 0.16.4: a clean nightly backup verifies under the id restic lists after tagging, and an exit 3 partial does not", () => {
  const root = mkdtempSync(join(tmpdir(), "w119-"));
  try {
    const run = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, control, root, restic], { encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toBe("");
    const out = JSON.parse(run.stdout);
    expect(out.version).toBe("0.16.4");
    expect(out.uid).not.toBe(0);
    // The fact the item rests on: restic backup exits 0, and the tagged snapshot is listed under a different id than the summary's.
    expect(out.clean.made.code).toBe(0);
    expect(out.clean.complete).toHaveLength(1);
    expect(out.clean.complete[0]).not.toBe(out.clean.made.id);
    expect(out.clean.all.map((s: { id: string }) => s.id)).not.toContain(out.clean.made.id);
    // CLAIM: the clean run verifies, and the record and the heartbeat carry the id restic lists as complete.
    expect({ rc: out.clean.rc, record: out.clean.record?.snapshot, sent: out.clean.sent }).toEqual({ rc: 0, record: out.clean.complete[0], sent: out.clean.complete[0] });
    // The partial night: restic exits 3, the run fails, its snapshot is never tagged complete, and the heartbeat keeps the last verified id.
    expect(out.partial.made.code).toBe(3);
    expect(out.partial.rc).toBe(1);
    expect(out.partial.all.length).toBe(2);
    expect(out.partial.complete).toEqual(out.clean.complete);
    expect({ record: out.partial.record, sent: out.partial.sent }).toEqual({ record: out.clean.record, sent: out.clean.complete[0] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// BKRO7 (MC63 ruling on cl-bkro5's (e) note). Owners: murage-backup = the home image lane; this witness = cl-bkro7. A night that fails
// after its backup (a messages.db made after staging, FIX-1 e) leaves a nightly snapshot that is never complete. With a REAL restic
// 0.16.4: after one complete night, 8 failed ones (weekly, then on two days in a row) age out under the same 7 daily / 4 weekly as
// any nightly with no complete night after them, the complete one is never removed for them, and the reset/restore source
// (murage-commands) is still the complete one.
const AGING = String.raw`
import importlib.machinery, importlib.util, json, os, subprocess, sys, types
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
backup = load("murage_backup_bkro7", sys.argv[1])
commands = load("murage_commands_bkro7", sys.argv[2])
root, restic = sys.argv[3], sys.argv[4]
bindir, source = os.path.join(root, "bin"), os.path.join(root, "data")
late, when, fail = os.path.join(source, "home", "messages.db"), os.path.join(root, "when"), os.path.join(root, "fail")
os.makedirs(bindir)
os.makedirs(os.path.join(source, "home"))
os.makedirs(os.path.join(source, "notes"))
# The real restic, given each night's date; on a failed night the home makes messages.db after staging, just before restic reads.
with open(os.path.join(bindir, "restic"), "w") as handle:
    handle.write('#!/bin/sh\nif [ "$1" = backup ]; then\n  shift\n  if [ -e "%s" ]; then : > "%s"; fi\n  read when < "%s"\n'
                 '  exec "%s" backup --time "$when" "$@"\nfi\nexec "%s" "$@"\n' % (fail, late, when, restic, restic))
os.chmod(os.path.join(bindir, "restic"), 0o755)
last, excludes = os.path.join(root, "backup-last"), os.path.join(root, "excludes")
with open(excludes, "w") as handle:
    handle.write("")
with open(os.path.join(root, "pass"), "w") as handle:
    handle.write("bkro7-fixture-pass")
env = {"PATH": bindir, "HOME": root, "RESTIC_REPOSITORY": os.path.join(root, "repo"), "RESTIC_PASSWORD_FILE": os.path.join(root, "pass"),
       "RESTIC_CACHE_DIR": os.path.join(root, "cache")}
nights = [("2029-11-19 01:00:00", False)] + [(day + " 01:00:00", True) for day in
                                            ("2029-11-26", "2029-12-03", "2029-12-10", "2029-12-17", "2029-12-24", "2029-12-31", "2030-01-07", "2030-01-08")]
rcs = []
for at, failing in nights:
    with open(when, "w") as handle:
        handle.write(at)
    with open(os.path.join(source, "notes", "a.txt"), "w") as handle:
        handle.write(at)
    if failing:
        open(fail, "w").close()
    rcs.append(backup._backup(env, [], excludes, last, source, backup.run, backup.capture))
    for path in (fail, late):
        if os.path.lexists(path):
            os.unlink(path)
def run(args, env, limit, timeout):
    done = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return done.returncode, done.stdout
listed = run(["restic", "snapshots", "--no-lock", "--json"], env, 0, 0)[1]
ctx = {"backup": types.SimpleNamespace(restic_options=lambda cfg: [], restic_env=lambda cfg: env), "run": run}
print(json.dumps({"uid": os.getuid(), "rcs": rcs, "source": commands.last_good_snapshot(ctx, {}),
                  "snaps": [{"id": s["id"], "at": s["time"][:13], "tags": sorted(s.get("tags") or [])} for s in json.loads(listed)]}))
`;

it.skipIf(!restic)("BKRO7 real restic 0.16.4: failed nights age out under the nightly 7 daily / 4 weekly with no complete night after them, and the restore source is still the complete one", () => {
  const root = mkdtempSync(join(tmpdir(), "bkro7-"));
  try {
    const run = spawnSync("python3", ["-I", "-B", "-c", AGING, backup, commands, root, restic], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    const out = JSON.parse(run.stdout);
    expect(out.uid).not.toBe(0);
    expect(out.rcs).toEqual([0, ...Array(8).fill(1)]);
    type Snap = { id: string; at: string; tags: string[] };
    const snaps: Snap[] = out.snaps;
    expect(snaps.every((s) => s.tags.includes("nightly"))).toBe(true);
    const complete = snaps.filter((s) => s.tags.includes("complete"));
    const failed = snaps.filter((s) => !s.tags.includes("complete"));
    // The complete night stays, older than every slot the failed nights hold.
    expect(complete.map((s) => s.at)).toEqual(["2029-11-19T01"]);
    // CLAIM: failed nights keep only what 7 daily / 4 weekly keeps of the nightlies: the 7 newest days (each its week's newest too),
    // so with both filled the failed night of November 26 is gone.
    expect(failed.map((s) => s.at).sort()).toEqual(
      ["2029-12-03T01", "2029-12-10T01", "2029-12-17T01", "2029-12-24T01", "2029-12-31T01", "2030-01-07T01", "2030-01-08T01"],
    );
    // CLAIM: the reset/restore source is the complete night, never a newer failed one.
    expect(out.source).toBe(complete[0].id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
