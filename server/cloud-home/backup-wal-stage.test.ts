// SPDX-License-Identifier: AGPL-3.0-or-later
// ARB-BKIMG L1 and L2. Owners: the home image scripts deploy/cloud-home/murage-backup and murage-commands = the home image lane
// (fix/bkimg-r1); these witnesses = cl-bkimg2. A REAL restic 0.16.4 binary backs up and restores a local repository (no fake runner).
// L1: every WAL database under home is staged through SQLite's online backup and put back by the restore, so a checkpoint between
// restic's read of a main file and its read of the -wal never reaches a restored home. The read order is pinned: the backup's
// capture hands restic the main file as it was before the checkpoint, and the -wal written after it.
// L2: the live files of the databases the home keeps are excluded even when they do not exist when the run looks, so one created
// during the run is never in the snapshot raw.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resticApplies, resticRealBin } from "./restic-real-bin.ts";
import { expect, it } from "vitest";

const backup = fileURLToPath(new URL("../../deploy/cloud-home/murage-backup", import.meta.url));
const commands = fileURLToPath(new URL("../../deploy/cloud-home/murage-commands", import.meta.url));
const restic = resticApplies ? resticRealBin() : "";

const DRIVER = String.raw`
import importlib.machinery, importlib.util, json, os, sqlite3, subprocess, sys
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
backup = load("murage_backup_l1", sys.argv[1])
commands = load("murage_commands_l1", sys.argv[2])
root, restic, case = sys.argv[3], sys.argv[4], sys.argv[5]
bindir = os.path.join(root, "bin")
os.makedirs(bindir)
os.symlink(restic, os.path.join(bindir, "restic"))
source, last, excludes = os.path.join(root, "data"), os.path.join(root, "backup-last"), os.path.join(root, "excludes")
home = os.path.join(source, "home")
os.makedirs(home)
with open(os.path.join(home, "notes.txt"), "w") as handle:
    handle.write("a note")
with open(excludes, "w") as handle:
    handle.write("")
with open(os.path.join(root, "pass"), "w") as handle:
    handle.write("l1-fixture-pass")
env = {"PATH": bindir, "HOME": root, "RESTIC_REPOSITORY": os.path.join(root, "repo"), "RESTIC_PASSWORD_FILE": os.path.join(root, "pass"),
       "RESTIC_CACHE_DIR": os.path.join(root, "cache")}
# BKRO3: the home child of the nightly no longer inherits this process's descriptors, so a SQLite connection held here would hand the
# forked child SQLite's per-process lock state without the descriptors behind it. A live writer is the home's own process: Writer runs
# the connection in a subprocess and executes each statement there, returning its rows.
WRITER = ("import json, sqlite3, sys\n"
          "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
          "for line in sys.stdin:\n"
          "    sql, params = json.loads(line)\n"
          "    print(json.dumps(conn.execute(sql, params).fetchall()), flush=True)\n"
          "conn.close()\n")
class Writer:
    def __init__(self, path):
        self.process = subprocess.Popen([sys.executable, "-I", "-c", WRITER, path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def execute(self, sql, params=()):
        self.process.stdin.write(json.dumps([sql, list(params)]) + "\n")
        self.process.stdin.flush()
        return [tuple(row) for row in json.loads(self.process.stdout.readline())]
    def close(self):
        self.process.stdin.close()
        self.process.wait()
        self.process.stdout.close()
def open_wal(path):
    conn = Writer(path)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    conn.execute("CREATE TABLE IF NOT EXISTS receipts (id INTEGER PRIMARY KEY, body TEXT)")
    conn.execute("CREATE TABLE IF NOT EXISTS outcomes (id INTEGER PRIMARY KEY, body TEXT)")
    return conn
def state(conn):
    return {"receipts": [r[0] for r in conn.execute("SELECT body FROM receipts ORDER BY id")],
            "outcomes": [r[0] for r in conn.execute("SELECT body FROM outcomes ORDER BY id")]}
ledger = os.path.join(home, "connected-app-ledger.db")
held, committed = [], []
def before_backup():
    if case == "torn":
        # restic reads the main file first: what it gets is the main file before the checkpoint. The home then checkpoints and commits
        # again, and restic reads the -wal written after that checkpoint.
        conn = held[0]
        with open(ledger, "rb") as handle:
            first_read = handle.read()
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("INSERT INTO outcomes (body) VALUES ('o1')")
        committed.append(state(conn))
        with open(ledger, "rb") as handle:
            held.append(handle.read())
        with open(ledger, "r+b") as handle:
            handle.write(first_read)
    else:
        # created after every check the run made, while restic is about to read the folder
        for name in ("messages.db", "connected-app-ledger.db"):
            conn = open_wal(os.path.join(home, name))
            conn.execute("INSERT INTO receipts (body) VALUES ('late')")
            held.append(conn)
def after_backup():
    if case == "torn":
        with open(ledger, "r+b") as handle:
            handle.write(held[1])
def capture(args, env):
    if args[1] == "backup":
        before_backup()
    try:
        done = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=None if args[1] == "backup" else 15)
        code, out = done.returncode, done.stdout
    except subprocess.TimeoutExpired:
        code, out = 124, b""
    finally:
        if args[1] == "backup":
            after_backup()
    return code, out
if case == "torn":
    conn = open_wal(ledger)
    held.append(conn)
    conn.execute("INSERT INTO receipts (body) VALUES ('r1')")
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    committed.append(state(conn))
    conn.execute("INSERT INTO receipts (body) VALUES ('r2')")
    committed.append(state(conn))
rc = backup._backup(env, [], excludes, last, source, backup.run, capture)
listed = json.loads(subprocess.run(["restic", "snapshots", "--no-lock", "--json", "--tag", backup.COMPLETE_TAG], env=env, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL).stdout or b"[]")
snapshot = listed[-1]["id"] if listed else None
stored = []
for line in subprocess.run(["restic", "ls", "--no-lock", "--json", snapshot or "latest"], env=env, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL).stdout.decode().splitlines():
    node = json.loads(line)
    if node.get("struct_type") == "node" and node["path"].startswith(home + "/"):
        stored.append(os.path.relpath(node["path"], home))
restored_state = None
if case == "torn" and snapshot:
    target = os.path.join(root, "restore")
    subprocess.run(["restic", "restore", "--no-lock", snapshot, "--target", target], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    restored = os.path.join(target, source.lstrip("/"))
    commands.place_database_snapshot(restored)
    try:
        conn = sqlite3.connect(os.path.join(restored, "home", "connected-app-ledger.db"))
        check = conn.execute("PRAGMA integrity_check").fetchone()[0]
        restored_state = state(conn) if check == "ok" else {"integrity": check}
        conn.close()
    except sqlite3.Error as error:
        restored_state = {"error": str(error)}
attempt = json.load(open(last + "-attempt")) if os.path.exists(last + "-attempt") else None
print(json.dumps({"rc": rc, "attempt": attempt, "snapshot": snapshot, "stored": sorted(stored), "committed": committed, "restored": restored_state}))
`;

function night(kind: "torn" | "late") {
  const root = mkdtempSync(join(tmpdir(), `l1-${kind}-`));
  try {
    const run = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, commands, root, restic, kind], { encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout) as { rc: number; snapshot: string | null; stored: string[]; committed: unknown[]; restored: unknown;
      attempt: { exit: number; partial: string | null; unstaged: string[]; unstagedCount: number } | null };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it.skipIf(!restic)("L1 real restic: connected-app-ledger.db with a checkpoint between restic's main and -wal reads restores to a committed state", () => {
  const out = night("torn");
  expect(out.rc).toBe(0);
  expect(out.snapshot).not.toBeNull();
  // The three states the home committed: r1; r1 r2; r1 r2 with outcome o1. A main file read before the checkpoint paired with the
  // -wal written after it is r1 with o1, which the home never committed.
  expect(out.committed).toHaveLength(3);
  // CLAIM: the restored ledger is one of the committed states.
  expect(out.committed).toContainEqual(out.restored);
  // and the live ledger files are never in the snapshot raw
  expect(out.stored.filter((p) => p.startsWith("connected-app-ledger.db"))).toEqual([]);
});

it.skipIf(!restic)("L2 real restic: databases created after the run's checks are never in the snapshot raw", () => {
  const out = night("late");
  // FLIP (ARB-BKRO FIX-1 (c) and (e), MC63 2026-11-30, A3a): live files are excluded "ONLY when rel is in staged", and "if
  // home/messages.db lexists and "messages.db" is not in staged, return failed(...). No complete tag, stamp unmoved." Both late
  // databases are read raw; the night is never complete (the next nightly stages both: backup-arb2.test.ts H4).
  expect(out.rc).toBe(1);
  expect(out.snapshot).toBeNull();
  expect(out.attempt).toMatchObject({ exit: 1, partial: null });
  expect(out.stored).toContain("messages.db");
  expect(out.stored).toContain("notes.txt");
});
