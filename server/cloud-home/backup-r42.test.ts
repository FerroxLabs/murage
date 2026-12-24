// SPDX-License-Identifier: AGPL-3.0-or-later
// BKPAGE r42 (Grok BKPAGE38 Low, murage-backup files_read), RED by assertion on fb9f857a89. Owners: deploy/cloud-home/murage-backup = the home
// image lane; this witness = cl-bkpage42. restic answers through a recording fake: its exit-0 summary names the snapshot but omits
// total_files_processed (restic 0.16.4 always sends it on a normal summary; this is the shape Grok named).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));

const DRIVER = String.raw`
import importlib.machinery, importlib.util, json, os, sys, tempfile
loader = importlib.machinery.SourceFileLoader("murage_backup_r42", sys.argv[1])
spec = importlib.util.spec_from_loader(loader.name, loader)
backup = importlib.util.module_from_spec(spec)
loader.exec_module(backup)
loader = importlib.machinery.SourceFileLoader("murage_control", os.path.join(os.path.dirname(sys.argv[1]), "murage-control"))
control = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(control)
tmp = tempfile.TemporaryDirectory()
root = tmp.name
last = os.path.join(root, "backup-last")
made = "ab" * 32
calls = []
def runner(args, env):
    calls.append(args[1:3])
    return 0
def capturer(args, env):
    calls.append(args[1:3])
    if args[1] == "backup":
        return 0, (json.dumps({"message_type": "summary", "snapshot_id": made}) + "\n").encode()
    if args[1] == "snapshots":
        return 0, json.dumps([{"id": made, "tree": "cd" * 32, "time": "2026-11-24T02:00:00Z", "tags": ["nightly"]}]).encode()
    return 0, b""
rc = backup._backup({}, [], os.path.join(root, "excludes"), last, os.path.join(root, "data"), runner, capturer)
attempt = None
if os.path.exists(last + "-attempt"):
    with open(last + "-attempt") as handle:
        attempt = json.load(handle)
def health():
    return control.collect_health(data_mount=root, backup_last=last, events=os.path.join(root, "events"))[0]
failed = health().get("backupPartial")
backup.write_json(last + "-attempt", backup.raw_warning({"exit": 0, "at": 1, "partial": None}, {"work.db"}))
warn = health()
assert "backupRawFallback" in warn and "backupPartial" not in warn
print(json.dumps({"failed": failed, "rc": rc, "calls": calls, "attempt": attempt, "published": os.path.exists(last + "-verified")}))
`;

it("W150 (Grok BKPAGE38 Low; fails by assertion on fb9f857a89: the run is tagged complete and pruned) an exit-0 summary without a file count: no complete tag, no forget, the attempt is written for the heartbeat", () => {
  const done = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup], { encoding: "utf8" });
  expect(done.status, done.stderr).toBe(0);
  const out = JSON.parse(done.stdout) as { rc: number; calls: string[][]; failed: { at: number } | null; attempt: { exit: number; at: number } | null; published: boolean };
  expect(out.calls.filter((c) => c[0] === "tag" && c.includes("--add")).map((c) => c.join(" ")), "never tagged complete").not.toContain("tag --add");
  expect(out.calls.some((c) => c[0] === "forget"), "no forget or prune").toBe(false);
  expect(out.rc, "the run fails").toBe(1);
  expect(out.attempt?.exit, "the attempt record the heartbeat reports").toBe(0);
  expect(out.failed?.at).toBe(out.attempt?.at);
  expect(out.published, "no verified record").toBe(false);
});
