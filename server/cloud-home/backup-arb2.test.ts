// SPDX-License-Identifier: AGPL-3.0-or-later
// ARB-BKIMG2 F1 to F5 and the ledger items L2, L4 and L6. Owners: the home image scripts deploy/cloud-home/murage-backup and
// murage-commands = the home image lane (fix/bkimg-r1); these witnesses = cl-bkimg6. A REAL restic 0.16.4 binary backs up a local
// repository; the capture seam records the staging folder and the arguments at the moment restic backup runs.
// F6 (the pre-reset snapshot leaves the stage out) is witnessed in home-commands.fixture.py, scenario stale-stage.
// ROUND 7 (MC63 + MAIN roll conditions) H4, H3 and J: witnesses = cl-bkimg7, same owners for the scripts.
// ROUND 8 (MAIN condition b) raw-fallback WARN: witness = cl-bkimg8; the home side (murage-backup, murage-control) = the home image lane;
// the control plane's keyed page on it (backup.raw_fallback) = the MurageCloud CP backup lane (dddfe3f83f lineage).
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
import importlib.machinery, importlib.util, json, os, shutil, sqlite3, stat, subprocess, sys
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
backup = load("murage_backup_arb2", sys.argv[1])
commands = load("murage_commands_arb2", sys.argv[2])
root, restic, case = sys.argv[3], sys.argv[4], sys.argv[5]
os.umask(0o077)  # the backup unit's UMask
bindir = os.path.join(root, "bin")
os.makedirs(bindir)
os.symlink(restic, os.path.join(bindir, "restic"))
source, last, excludes = os.path.join(root, "data"), os.path.join(root, "backup-last"), os.path.join(root, "excludes")
home = os.path.join(source, "home")
stage = os.path.join(source, backup.STAGE_DIR)
os.makedirs(os.path.join(home, "work"))
with open(os.path.join(home, "notes.txt"), "w") as handle:
    handle.write("a note")
with open(excludes, "w") as handle:
    handle.write("\n".join(backup.REQUIRED_EXCLUDES) + "\n")
with open(os.path.join(root, "pass"), "w") as handle:
    handle.write("arb2-fixture-pass")
config = os.path.join(root, "backup.json")
with open(config, "w") as handle:
    json.dump({"repository": os.path.join(root, "repo"), "passwordFile": os.path.join(root, "pass")}, handle)
env = {"PATH": bindir, "HOME": root, "RESTIC_REPOSITORY": os.path.join(root, "repo"), "RESTIC_PASSWORD_FILE": os.path.join(root, "pass"),
       "RESTIC_CACHE_DIR": os.path.join(root, "cache")}
backup.restic_env = lambda cfg: env
def wal(path, rows=1):
    conn = sqlite3.connect(path, isolation_level=None)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE IF NOT EXISTS receipts (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(rows):
        conn.execute("INSERT INTO receipts (body) VALUES (?)", ("r%d" % i,))
    conn.close()
messages, ledger, workdb = os.path.join(home, "messages.db"), os.path.join(home, "connected-app-ledger.db"), os.path.join(home, "work", "app.db")
wal(messages)
seen = {"backup_calls": 0, "stage": None, "excludes": None, "modes": {}, "owners": {}}
def capture(args, env):
    if args[1] == "backup":
        seen["backup_calls"] += 1
        files = []
        for top, _dirs, names in os.walk(stage):
            for name in names:
                full = os.path.join(top, name)
                rel = os.path.relpath(full, stage)
                files.append(rel)
                info = os.lstat(full)
                seen["modes"][rel] = oct(stat.S_IMODE(info.st_mode))
                seen["owners"][rel] = info.st_uid
        seen["stage"] = sorted(files)
        seen["excludes"] = [args[i + 1] for i, a in enumerate(args[:-1]) if a == "--exclude"]
    done = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
    return done.returncode, done.stdout
def stored():
    out = subprocess.run(["restic", "ls", "--no-lock", "--json", "latest"], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    found = []
    for line in out.decode().splitlines():
        node = json.loads(line)
        if node.get("struct_type") == "node" and node["path"].startswith(source + "/"):
            found.append(os.path.relpath(node["path"], source))
    return sorted(found)
def night(capturer=capture):
    return backup.main(config_path=config, excludes=excludes, last=last, source=source, lock=lambda: open(os.path.join(root, "lock"), "a"),
                       capturer=capturer)
def restore_latest(name):
    target = os.path.join(root, name)
    subprocess.run(["restic", "restore", "--no-lock", "latest", "--target", target], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return os.path.join(target, source.lstrip("/"))
def attempt():
    try:
        with open(last + "-attempt") as handle:
            return json.loads(handle.read(256))  # what murage-control reads
    except OSError:
        return None
def rows(path):
    conn = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        return [r[0] for r in conn.execute("SELECT body FROM receipts ORDER BY id")]
    finally:
        conn.close()
real_online_backup = backup.online_backup
real_lstat, real_stat = os.lstat, os.stat
def owned_as(under, owners):
    """The fixture cannot run as root: the restore reads these files (by name, under a folder) as owned by these uids."""
    def lstat(path, *a, **kw):
        info = real_lstat(path, *a, **kw)
        name = os.path.basename(path) if isinstance(path, str) else None
        if name in owners and isinstance(path, str) and os.path.abspath(path).startswith(under + "/") and not kw.get("dir_fd"):
            values = list(info[:10])
            values[4] = owners[name]
            return os.stat_result(values)
        return info
    os.lstat = lstat
def record_chowns(restored):
    from types import SimpleNamespace
    # Simulate root for placement only. The retention helper checks the real fixture directory owner.
    commands.os = SimpleNamespace(**vars(os))
    chowns = []
    commands.os.geteuid = lambda: 0  # the unit runs as root; the chown is recorded, not made
    commands.os.chown = lambda path, uid, gid, **kw: chowns.append([os.path.relpath(path, restored), uid, gid])
    return chowns
result = {}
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
if case == "f1":
    # The server uid can create entries at the top of /data: it leaves a link where the stage goes.
    target = os.path.join(root, "elsewhere")
    os.mkdir(target)
    os.symlink(target, stage)
    result["rc"] = night()
    result["target"] = sorted(os.listdir(target))
    result["attempt"] = os.path.exists(last + "-attempt")
elif case == "f2":
    wal(ledger)
    os.chmod(ledger, 0o640)
    chowns = []
    real_chown, real_fchown = os.chown, os.fchown
    def chown(path, uid, gid, **kw):
        chowns.append([os.path.relpath(path, source), uid, gid])
        return real_chown(path, uid, gid, **kw)
    def fchown(fd, uid, gid):
        chowns.append([os.path.relpath(os.readlink("/proc/self/fd/%d" % fd), source), uid, gid])
        return real_fchown(fd, uid, gid)
    os.chown, os.fchown = chown, fchown
    result["rc"] = night()
    os.chown, os.fchown = real_chown, real_fchown
    result["live_uid"] = os.stat(ledger).st_uid
    result["chowns"] = chowns
    # a restore puts the staged copy back with the mode it was stored with
    target = os.path.join(root, "restore")
    subprocess.run(["restic", "restore", "--no-lock", "latest", "--target", target], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    restored = os.path.join(target, source.lstrip("/"))
    commands.place_database_snapshot(restored)
    result["restored_mode"] = oct(stat.S_IMODE(os.stat(os.path.join(restored, "home", "connected-app-ledger.db")).st_mode))
elif case == "f3":
    # The ledger does not exist when its turn comes in the first pass; its first receipt lands while a database the scan found is staging.
    wal(workdb)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == workdb and not os.path.exists(ledger):
            wal(ledger)
    backup.online_backup = online_backup
    result["rc"] = night()
elif case == "f4":
    wal(ledger)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == ledger:
            for suffix in ("", "-wal", "-shm"):
                if os.path.lexists(ledger + suffix):
                    os.unlink(ledger + suffix)
            raise sqlite3.DatabaseError("integrity")
    backup.online_backup = online_backup
    result["rc"] = night()
elif case == "f5":
    wal(ledger)
    wal(workdb)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == workdb:
            raise sqlite3.DatabaseError("integrity")
    backup.online_backup = online_backup
    result["rc"] = night()
    result["stored"] = stored()
elif case == "rawwarn":
    # ROUND 8 (MAIN condition b): a workspace database stored raw (F5) is named by a WARN in the attempt record of the complete night,
    # the heartbeat reports it (never as a partial), and the next nightly that stages it clears both.
    control = load("murage_control_arb2", os.path.join(os.path.dirname(sys.argv[1]), "murage-control"))
    def health():
        return control.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
    wal(ledger)
    wal(workdb)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == workdb:
            raise sqlite3.DatabaseError("integrity")
    backup.online_backup = online_backup
    result["rc"] = night()
    result["attempt"] = attempt()
    first = health()
    result["raw_health"], result["partial_health"] = first.get("backupRawFallback"), first.get("backupPartial")
    result["verified"] = "lastBackupSnapshot" in first
    backup.online_backup = real_online_backup
    result["rc2"] = night()
    result["stage2"] = seen["stage"]
    result["attempt2"] = attempt()
    second = health()
    result["raw_health2"], result["partial_health2"] = second.get("backupRawFallback"), second.get("backupPartial")
elif case == "rawgate":
    # ROUND 8: backupRawFallback rides only after an answer advertised backup_raw_fallback (a control plane whose strict schema predates it
    # answers 400 and the same poll falls back to the oldest shape, which would drop every evidence field); per response, never sticky.
    control = load("murage_control_arb2g", os.path.join(os.path.dirname(sys.argv[1]), "murage-control"))
    control.BACKUP_LAST = last
    with open(last + "-attempt", "w") as handle:
        json.dump({"exit": 0, "at": 1759990000000, "partial": None, "warn": "raw_fallback", "raw": ["work/app.db"], "rawCount": 1}, handle)
    with open(last + "-verified", "w") as handle:
        json.dump({"at": 1759990000000, "snapshot": "ab" * 32}, handle)
    boot = "1b4e28ba-2fa1-41d2-883f-0016d3cca427"
    binding = {"homeId": "home-test", "generation": 3, "publicOrigin": "https://home.murage.test"}
    clock = lambda: {"wallMs": 1760000000000, "bootMs": 5000, "monoMs": 4000, "bootId": boot, "ntpSynced": True}
    lease = {"wire": 1, "installationId": "installation-test", "holder": "home-test", "generation": 3, "expiresAt": 1760003600000,
             "renewAfterMs": 60000, "ttlMs": 3600000, "skewMs": 120000}
    bodies = []
    def polls(tokens, n, context):
        def request(_binding, operation, body=None):
            if operation == "lease":
                return dict(lease)
            if operation == "heartbeat":
                bodies.append(json.loads(json.dumps(body)))
                request.advertised = tokens
                return {"wire": 1, "accepted": True}
            return {}
        request.advertised = None
        for _ in range(n):
            try:  # the heartbeat is answered and read before this fake's empty answer to the next operation ends the poll
                control._poll_once(binding, context, request, clock, os.path.join(root, "pub"), os.getuid(), lambda *a: None)
            except ValueError:
                pass
    os.makedirs(os.path.join(root, "pub"))
    context = {"appProbe": lambda origin: True, "bootId": lambda: boot}
    polls(frozenset(["backup_evidence", "backup_readback"]), 2, context)
    polls(frozenset(["backup_evidence", "backup_readback", "backup_raw_fallback"]), 2, context)
    polls(frozenset(["backup_evidence", "backup_readback"]), 2, context)
    result["sent"] = [b.get("health", {}).get("backupRawFallback") for b in bodies]
    result["partials"] = [b.get("health", {}).get("backupPartial") for b in bodies]
elif case == "l2":
    # A6: the ledger leaves WAL after it was staged; its hot -journal is beside it when restic reads the folder.
    wal(ledger)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == ledger:
            with open(ledger + "-journal", "wb") as handle:
                handle.write(b"hot journal")
    backup.online_backup = online_backup
    import io
    err, sys.stderr = sys.stderr, io.StringIO()
    try:
        result["rc"] = night()
    finally:
        result["said"], sys.stderr = sys.stderr.getvalue(), err
    backup.online_backup = real_online_backup
    result["stored"] = stored()
    # an older snapshot: a staged ledger beside a raw -journal; the restore drops the journal
    restored = os.path.join(root, "older")
    os.makedirs(os.path.join(restored, "home"))
    os.makedirs(os.path.join(restored, backup.STAGE_DIR, "home"))
    real_online_backup(ledger, os.path.join(restored, backup.STAGE_DIR, "home", "connected-app-ledger.db"))
    real_online_backup(messages, os.path.join(restored, backup.STAGE_DIR, "messages.db"))
    for name in ("connected-app-ledger.db-journal", "messages.db-journal"):
        with open(os.path.join(restored, "home", name), "wb") as handle:
            handle.write(b"hot journal")
    commands.place_database_snapshot(restored)
    result["restored_home"] = sorted(os.listdir(os.path.join(restored, "home")))
elif case == "l4":
    restored = os.path.join(root, "restored")
    os.makedirs(os.path.join(restored, "home"))
    sub = os.path.join(restored, backup.STAGE_DIR, "home", "work")
    os.makedirs(sub)
    real_online_backup(messages, os.path.join(sub, "app.db"))
    os.chmod(sub, 0)  # the walk cannot read this folder (an EIO stands in as EACCES here)
    try:
        commands.place_database_snapshot(restored)
        result["raised"] = None
    except Exception as error:
        result["raised"] = type(error).__name__
    finally:
        if os.path.lexists(sub):
            os.chmod(sub, 0o700)
elif case == "l6":
    # A 20f-format snapshot as root restores it: messages.db staged at the top of the stage, 0600 (UMask 0077, User=root).
    restored = os.path.join(root, "restored")
    os.makedirs(os.path.join(restored, "home"))
    os.makedirs(os.path.join(restored, backup.STAGE_DIR, "home"))
    real_online_backup(messages, os.path.join(restored, backup.STAGE_DIR, "messages.db"))
    real_online_backup(messages, os.path.join(restored, backup.STAGE_DIR, "home", "connected-app-ledger.db"))
    owner = os.lstat(os.path.join(restored, "home"))
    owned_as(restored, {"messages.db": 0, "connected-app-ledger.db": 0})  # the stage of an older snapshot: root-owned
    chowns = record_chowns(restored)
    commands.place_database_snapshot(restored)
    result["chowns"] = sorted(chowns)
    result["home_owner"] = [owner.st_uid, owner.st_gid]
elif case == "h4":
    # A workspace database is created (WAL, rows committed, -wal live and not checkpointed) after the second scan, right before restic reads.
    late = os.path.join(home, "work", "late.db")
    held = {}
    def capture_late(args, env):
        if args[1] == "backup" and "conn" not in held:
            conn = Writer(late)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA wal_autocheckpoint=0")
            conn.execute("CREATE TABLE receipts (id INTEGER PRIMARY KEY, body TEXT)")
            for i in range(3):
                conn.execute("INSERT INTO receipts (body) VALUES (?)", ("late%d" % i,))
            held["conn"] = conn
        return capture(args, env)
    result["rc"] = night(capture_late)
    result["attempt"] = attempt()
    result["wal_live"] = os.path.exists(late + "-wal")
    result["rc2"] = night()
    result["stage2"] = seen["stage"]
    result["attempt2"] = attempt()
    restored = restore_latest("restore")
    commands.place_database_snapshot(restored)
    result["late_rows"] = rows(os.path.join(restored, "home", "work", "late.db"))
    result["restored_work"] = sorted(os.listdir(os.path.join(restored, "home", "work")))
    held["conn"].close()
elif case == "j":
    # A writer died mid-transaction: the ledger (rollback journal) has a hot -journal and half-written pages before the nightly.
    conn = sqlite3.connect(ledger, isolation_level=None)
    conn.execute("CREATE TABLE receipts (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(40):
        conn.execute("INSERT INTO receipts (body) VALUES (?)", ("committed%d" % i + "x" * 2000,))
    conn.close()
    crash = ("import os, sqlite3, sys\n"
             "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
             "conn.execute('PRAGMA cache_size=2')\n"
             "conn.execute('BEGIN')\n"
             "conn.execute(\"UPDATE receipts SET body = 'uncommitted' || id || hex(randomblob(1500))\")\n"
             "os._exit(0)\n")
    subprocess.run([sys.executable, "-I", "-c", crash, ledger], check=True)
    result["hot"] = os.path.getsize(ledger + "-journal") > 0
    live_before = [open(ledger + suffix, "rb").read() for suffix in ("", "-journal")]
    import io
    err, sys.stderr = sys.stderr, io.StringIO()
    try:
        result["rc"] = night()
    finally:
        result["said"], sys.stderr = sys.stderr.getvalue(), err
    result["attempt"] = attempt()
    result["live_unchanged"] = [open(ledger + suffix, "rb").read() for suffix in ("", "-journal")] == live_before
    # ARB-BKRO FIX-1 (b): the ledger is stored raw with its journal; the home opens it read-write as its own uid (which rolls the
    # journal back) before its rows are read.
    restored = restore_latest("restore")
    commands.place_database_snapshot(restored) if restored else None
    copy = os.path.join(restored, "home", "connected-app-ledger.db") if restored else ""
    if os.path.exists(copy + "-journal"):
        sqlite3.connect(copy).execute("SELECT count(*) FROM sqlite_master").connection.close()
    got = [] if restored is None or not os.path.exists(copy) else rows(copy)
    result["ledger_rows"] = len(got)
    result["ledger_committed"] = all(body.startswith("committed") for body in got)
    result["restored_home"] = sorted(os.listdir(os.path.join(restored, "home"))) if restored and os.path.isdir(os.path.join(restored, "home")) else []
elif case == "h3":
    # A snapshot as 20f's nightly made it: messages.db staged at the top of the stage by the root unit (UMask 0077: 0600), its live
    # files left out, read by a real restic. The fixture cannot run as root, so the restore's chown is recorded with euid 0, not made.
    os.makedirs(stage, 0o700)
    real_online_backup(messages, os.path.join(stage, "messages.db"))
    subprocess.run(["restic", "init"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    args = ["restic", "backup", "--json", "--quiet", source, "--tag", "nightly"]
    for suffix in ("", "-wal", "-shm"):
        args += ["--exclude", messages + suffix]
    subprocess.run(args, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    shutil.rmtree(stage)
    restored = restore_latest("restore")
    result["snapshot_mode"] = oct(stat.S_IMODE(os.stat(os.path.join(restored, backup.STAGE_DIR, "messages.db")).st_mode))
    owner = os.lstat(os.path.join(restored, "home"))
    result["home_owner"] = [owner.st_uid, owner.st_gid]
    result["server_uid"] = os.stat(messages).st_uid
    owned_as(restored, {"messages.db": 0})  # 20f's root unit staged it: root-owned in the snapshot
    chowns = record_chowns(restored)
    commands.place_database_snapshot(restored)
    result["chowns"] = chowns
    placed = os.path.join(restored, "home", "messages.db")
    result["placed_mode"] = oct(stat.S_IMODE(os.stat(placed).st_mode))
    result["message_rows"] = rows(placed)
elif case == "r9own":
    # ROUND 9 (4): a workspace database the nightly staged as uid 4242 0600 (F2) under a home owned by the server uid, beside a
    # 20f-format messages.db that root staged (root 0600).
    restored = os.path.join(root, "restored")
    os.makedirs(os.path.join(restored, "home"))
    os.makedirs(os.path.join(restored, backup.STAGE_DIR, "home", "work"))
    real_online_backup(messages, os.path.join(restored, backup.STAGE_DIR, "messages.db"))
    real_online_backup(messages, os.path.join(restored, backup.STAGE_DIR, "home", "work", "app.db"))
    for name in ("messages.db", "home/work/app.db"):
        os.chmod(os.path.join(restored, backup.STAGE_DIR, name), 0o600)
    owner = real_lstat(os.path.join(restored, "home"))
    owned_as(restored, {"messages.db": 0, "app.db": 4242})
    chowns = record_chowns(restored)
    commands.place_database_snapshot(restored)
    result["chowns"] = sorted(chowns)
    result["home_owner"] = [owner.st_uid, owner.st_gid]
    placed = os.path.join(restored, "home", "work", "app.db")
    result["placed_owner"] = os.lstat(placed).st_uid
    result["placed_mode"] = oct(stat.S_IMODE(real_lstat(placed).st_mode))
elif case == "r9place":
    # ROUND 9 (5): a staged database the restore cannot place fails it, naming the database: a stat EIO, an entry that is not a
    # regular file, a rename error.
    import errno, io
    result["placed"] = {}
    for fault in ("eio", "fifo", "rename"):
        restored = os.path.join(root, "restored-" + fault)
        os.makedirs(os.path.join(restored, "home"))
        os.makedirs(os.path.join(restored, backup.STAGE_DIR, "home", "work"))
        real_online_backup(messages, os.path.join(restored, backup.STAGE_DIR, "messages.db"))
        bad = os.path.join(restored, backup.STAGE_DIR, "home", "work", "app.db")
        if fault == "fifo":
            os.mkfifo(bad)
        else:
            real_online_backup(messages, bad)
        def broken_stat(real):
            def call(path, *a, **kw):
                if fault == "eio" and path == bad:
                    raise OSError(errno.EIO, "Input/output error", path)
                return real(path, *a, **kw)
            return call
        real_replace = os.replace
        def replace(src, dst, *a, **kw):
            if fault == "rename" and src == bad:
                raise OSError(errno.EIO, "Input/output error", src)
            return real_replace(src, dst, *a, **kw)
        os.lstat, os.stat, os.replace = broken_stat(real_lstat), broken_stat(real_stat), replace
        err, sys.stderr = sys.stderr, io.StringIO()
        try:
            commands.place_database_snapshot(restored)
            raised = None
        except Exception as error:
            raised = type(error).__name__
        finally:
            said, sys.stderr = sys.stderr.getvalue(), err
            os.lstat, os.stat, os.replace = real_lstat, real_stat, real_replace
        result["placed"][fault] = {"raised": raised, "named": "work/app.db" in said}
elif case == "r9sidecars":
    # ROUND 9 Mb: a stage error leaves no -journal/-wal/-shm of the failed copy in the stage; the restore never places a stray one.
    wal(workdb)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == workdb:
            for suffix in ("-journal", "-wal", "-shm"):
                with open(dest + suffix, "wb") as handle:
                    handle.write(b"side file")
            raise sqlite3.DatabaseError("integrity")
    backup.online_backup = online_backup
    result["rc"] = night()
    backup.online_backup = real_online_backup
    restored = os.path.join(root, "older")
    os.makedirs(os.path.join(restored, "home"))
    work_stage = os.path.join(restored, backup.STAGE_DIR, "home", "work")
    os.makedirs(work_stage)
    real_online_backup(workdb, os.path.join(work_stage, "app.db"))
    for suffix in ("-journal", "-wal", "-shm"):
        with open(os.path.join(work_stage, "app.db" + suffix), "wb") as handle:
            handle.write(b"side file")
    commands.place_database_snapshot(restored)
    result["restored_work"] = sorted(os.listdir(os.path.join(restored, "home", "work")))
elif case == "r9journal":
    # ROUND 9 Ma: a real hot journal is rolled back on a copy (never a read-write open of the live file); a lock or a -journal that
    # is not a journal fails the copy without any read-write open of the live file.
    conn = sqlite3.connect(ledger, isolation_level=None)
    conn.execute("CREATE TABLE receipts (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(40):
        conn.execute("INSERT INTO receipts (body) VALUES (?)", ("committed%d" % i + "x" * 2000,))
    conn.close()
    crash = ("import os, sqlite3, sys\n"
             "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
             "conn.execute('PRAGMA cache_size=2')\n"
             "conn.execute('BEGIN')\n"
             "conn.execute(\"UPDATE receipts SET body = 'uncommitted' || id || hex(randomblob(1500))\")\n"
             "os._exit(0)\n")
    subprocess.run([sys.executable, "-I", "-c", crash, ledger], check=True)
    live_before = open(ledger, "rb").read()
    journal_before = open(ledger + "-journal", "rb").read()
    opened = []
    real_connect = backup.sqlite3.connect
    lock_on = [False]
    class Locked:
        def __init__(self, inner):
            self.inner = inner
        def execute(self, *a):
            error = sqlite3.OperationalError("database is locked")
            error.sqlite_errorcode = 5
            raise error
        def close(self):
            self.inner.close()
    def connect(target, *a, **kw):
        rw = not (kw.get("uri") and target.endswith("mode=ro"))
        opened.append([os.path.relpath(target.split("?")[0].replace("file:", "", 1), root), "rw" if rw else "ro"])
        made = real_connect(target, *a, **kw)
        return Locked(made) if lock_on[0] and not rw else made
    backup.sqlite3.connect = connect
    dest = os.path.join(root, "copy.db")
    try:
        backup.online_backup(ledger, dest, readonly=True)
        result["hot_rows"] = len(rows(dest))
        result["hot_committed"] = all(body.startswith("committed") for body in [r for r in (rows(dest))])
    except Exception as error:
        result["hot_raised"] = type(error).__name__
    result["live_unchanged"] = open(ledger, "rb").read() == live_before and open(ledger + "-journal", "rb").read() == journal_before
    result["hot_live_rw"] = [o for o in opened if o == ["data/home/connected-app-ledger.db", "rw"]]
    result["hot_opened"] = list(opened)
    del opened[:]
    lock_on[0] = True
    try:
        backup.online_backup(ledger, dest, readonly=True)
        result["lock_raised"] = None
    except Exception as error:
        result["lock_raised"] = type(error).__name__
    # BKRO1: a lock with no journal beside the file fails as before (OperationalError, never NeedsRecovery).
    os.rename(ledger + "-journal", ledger + "-aside")
    try:
        backup.online_backup(ledger, dest, readonly=True)
        result["lock_alone_raised"] = None
    except Exception as error:
        result["lock_alone_raised"] = type(error).__name__
    os.rename(ledger + "-aside", ledger + "-journal")
    lock_on[0] = False
    result["lock_live_rw"] = [o for o in opened if o == ["data/home/connected-app-ledger.db", "rw"]]
    del opened[:]
    with open(ledger + "-journal", "wb") as handle:
        handle.write(b"not a journal" * 64)
    try:
        backup.online_backup(ledger, dest, readonly=True)
        result["junk_raised"] = None
    except Exception as error:
        result["junk_raised"] = type(error).__name__
    result["junk_live_rw"] = [o for o in opened if o == ["data/home/connected-app-ledger.db", "rw"]]
    backup.sqlite3.connect = real_connect
elif case in ("r9swap", "r9swap2"):
    import io
    sys.stderr = io.StringIO()  # the run says why it refused; the result carries what counts
    # ROUND 9 H2: the server uid swaps the stage folder for a link to a folder of its choosing: right after the run's mkdir
    # (r9swap) or while it stages (r9swap2). Files there named like staged copies must keep owner, mode, inode and bytes.
    wal(ledger)
    outside = os.path.join(root, "outside")
    os.makedirs(os.path.join(outside, "home"))
    for name in ("messages.db", "home/connected-app-ledger.db"):
        with open(os.path.join(outside, name), "w") as handle:
            handle.write("not the backup's")
        os.chmod(os.path.join(outside, name), 0o644)
    def state():
        found = {}
        for top, _dirs, names in os.walk(outside):
            for name in names:
                full = os.path.join(top, name)
                info = real_lstat(full)
                found[os.path.relpath(full, outside)] = [info.st_uid, oct(stat.S_IMODE(info.st_mode)), info.st_ino, open(full, "rb").read().decode(errors="replace")]
        return found
    before = state()
    def swap():
        os.rename(stage, stage + ".moved")
        os.symlink(outside, stage)
    real_mkdir = os.mkdir
    def mkdir(path, *a, **kw):
        real_mkdir(path, *a, **kw)
        if case == "r9swap" and path == stage and not kw.get("dir_fd"):
            swap()
    os.mkdir = mkdir
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if case == "r9swap2" and not os.path.islink(stage):
            swap()
    backup.online_backup = online_backup
    result["rc"] = night()
    os.mkdir = real_mkdir
    backup.online_backup = real_online_backup
    result["attempt"] = attempt()
    result["outside_same"] = state() == before
    result["outside"] = state()
elif case == "r9warn":
    # ROUND 9 H1: a raw fallback night (F5) is named in the attempt record and its snapshot is tagged warn, never a plain nightly.
    wal(workdb)
    def online_backup(src, dest, readonly=False):
        real_online_backup(src, dest, readonly)
        if src == workdb:
            raise sqlite3.DatabaseError("integrity")
    backup.online_backup = online_backup
    result["rc"] = night()
    result["attempt"] = attempt()
    listed = json.loads(subprocess.run(["restic", "snapshots", "--no-lock", "--json"], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout)
    result["tags"] = [sorted(s.get("tags") or []) for s in listed]
elif case == "r9fail":
    import io
    sys.stderr = io.StringIO()  # the run says why it refused; the result carries what counts
    # ROUND 9 Mc: every failure path of the run writes the attempt record (exit not 0); none ends in a NameError. Each fault is
    # injected at one step; the static check below finds any name a failure path reads that the script never defines.
    import builtins, errno, symtable
    with open(sys.argv[1]) as handle:
        text = handle.read()
    defined = set(dir(builtins))
    missing = set()
    def walk(table):
        for child in table.get_children():
            for symbol in child.get_symbols():
                if symbol.is_referenced() and symbol.is_global() and symbol.get_name() not in defined:
                    missing.add(symbol.get_name())
            walk(child)
    walk(symtable.symtable(text, "murage-backup", "exec"))
    top = symtable.symtable(text, "murage-backup", "exec")
    module_names = {s.get_name() for s in top.get_symbols() if s.is_assigned() or s.is_imported() or s.get_name() in [c.get_name() for c in top.get_children()]}
    result["undefined"] = sorted(n for n in missing if n not in module_names)
    wal(ledger)
    def raising(error):
        def call(*a, **kw):
            raise error
        return call
    faults = {
        "mkdir": ("os", "mkdir", PermissionError(errno.EACCES, "denied")),
        "scratch": ("tempfile", "mkdtemp", PermissionError(errno.EACCES, "denied")),
        "open_stage": ("backup", "open_stage", OSError(errno.EIO, "io")),
        "known_copy": ("backup", "online_backup", sqlite3.DatabaseError("integrity")),
        "put_staged": ("backup", "put_staged", OSError(errno.ENOSPC, "full")),
        "fchown": ("os", "fchown", PermissionError(errno.EPERM, "denied")),
        "unstage": ("backup", "unstage", OSError(errno.EIO, "io")),
        "same_stage": ("backup", "same_stage", None),
        "name_error": ("backup", "home_files", NameError("injected")),  # a name missing on the scan's path (BKRO4: root's walk)
    }
    result["faults"] = {}
    for label, (where, attr, error) in faults.items():
        if os.path.lexists(last + "-attempt"):
            os.unlink(last + "-attempt")
        holder = {"os": os, "tempfile": getattr(backup, "tempfile", None), "backup": backup}[where]
        if not hasattr(holder, attr):
            result["faults"][label] = "absent"  # the step does not exist in this script
            continue
        real = getattr(holder, attr)
        if label == "same_stage":
            setattr(holder, attr, lambda *a, **kw: False)
        elif label == "unstage":
            backup.online_backup = raising(sqlite3.DatabaseError("integrity"))
            setattr(holder, attr, raising(error))
        else:
            setattr(holder, attr, raising(error))
        try:
            rc = night()
            raised = None
        except BaseException as stop:
            rc, raised = None, type(stop).__name__
        finally:
            setattr(holder, attr, real)
            backup.online_backup = real_online_backup
        got = attempt()
        result["faults"][label] = {"rc": rc, "raised": raised, "exit": got and got.get("exit"), "stage_left": os.path.lexists(stage)}
result.update({k: seen[k] for k in ("backup_calls", "stage", "excludes", "modes", "owners")})
result["source"] = source
print(json.dumps(result))
`;

type Out = {
  rc?: number; target?: string[]; attempt?: boolean | Attempt; attempt2?: Attempt; backup_calls: number; stage: string[] | null; excludes: string[] | null;
  modes: Record<string, string>; owners: Record<string, number>; live_uid?: number; chowns?: [string, number, number][];
  restored_mode?: string; stored?: string[]; restored_home?: string[]; raised?: string | null; home_owner?: [number, number]; source: string;
  rc2?: number; stage2?: string[]; wal_live?: boolean; late_rows?: string[]; restored_work?: string[]; hot?: boolean; ledger_rows?: number;
  ledger_committed?: boolean; snapshot_mode?: string; server_uid?: number; placed_mode?: string; message_rows?: string[];
  raw_health?: { at: number; dbs: string[]; count: number } | null; partial_health?: unknown; raw_health2?: unknown; partial_health2?: unknown;
  verified?: boolean; sent?: unknown[]; partials?: unknown[];
  placed_owner?: number; placed?: Record<string, { raised: string | null; named: boolean }>; hot_rows?: number; hot_committed?: boolean;
  hot_raised?: string; live_unchanged?: boolean; hot_live_rw?: unknown[]; hot_opened?: unknown[]; said?: string; lock_alone_raised?: string | null; lock_raised?: string | null; lock_live_rw?: unknown[];
  junk_raised?: string | null; junk_live_rw?: unknown[]; outside_same?: boolean; outside?: unknown; tags?: string[][]; undefined?: string[];
  faults?: Record<string, "absent" | { rc: number | null; raised: string | null; exit: number | null; stage_left: boolean }>;
};
type Attempt = { exit: number; at: number; partial: string | null; unstaged?: string[]; unstagedCount?: number; warn?: string; raw?: string[];
  rawCount?: number } | null;

function run(kind: string): Out {
  const root = mkdtempSync(join(tmpdir(), `arb2-${kind}-`));
  try {
    const out = spawnSync("python3", ["-I", "-B", "-c", DRIVER, backup, commands, root, restic, kind], { encoding: "utf8" });
    expect(out.stderr).toBe("");
    return JSON.parse(out.stdout) as Out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it.skipIf(!restic)("F1: a link left where the stage goes fails the run (attempt record, no restic backup) and nothing is written through it", () => {
  const out = run("f1");
  expect(out.rc).toBe(1);
  expect(out.attempt).toBe(true);
  expect(out.backup_calls).toBe(0);
  expect(out.target).toEqual([]);
});

it.skipIf(!restic)("F2: the staged copy keeps the live file's owner and mode, and the restored one keeps the mode", () => {
  const out = run("f2");
  expect(out.rc).toBe(0);
  expect(out.modes["home/connected-app-ledger.db"]).toBe("0o640");
  expect(out.owners["home/connected-app-ledger.db"]).toBe(out.live_uid);
  // the owner is set from the live file (as root this turns a root-made copy into the server uid's)
  expect(out.chowns).toContainEqual([".murage-backup/home/connected-app-ledger.db", out.live_uid, expect.any(Number)]);
  expect(out.restored_mode).toBe("0o640");
});

it.skipIf(!restic)("F3: a known database created after its turn in the first pass is staged by the second pass", () => {
  const out = run("f3");
  expect(out.rc).toBe(0);
  expect(out.stage).toEqual(expect.arrayContaining(["messages.db", "home/work/app.db", "home/connected-app-ledger.db"]));
});

it.skipIf(!restic)("F4: a copy that failed after its file was made is never in the stage when restic reads it", () => {
  const out = run("f4");
  expect(out.rc).toBe(0);
  expect(out.backup_calls).toBe(1);
  expect(out.stage).not.toContain("home/connected-app-ledger.db");
});

it.skipIf(!restic)("F5: a workspace database that cannot be staged is stored raw and the nightly completes; known databases still staged", () => {
  const out = run("f5");
  expect(out.rc).toBe(0);
  expect(out.excludes).not.toContain(`${out.source}/home/work/app.db`);
  expect(out.stage).not.toContain("home/work/app.db");
  expect(out.stage).toEqual(expect.arrayContaining(["messages.db", "home/connected-app-ledger.db"]));
  expect(out.stored).toContain("home/work/app.db");
});

it.skipIf(!restic)("ROUND 8: a raw fallback (F5) writes a WARN naming the database on the complete night; the heartbeat reports it, never as a partial; the next nightly that stages it clears it", () => {
  const out = run("rawwarn");
  expect(out.rc).toBe(0);
  const first = out.attempt as Attempt;
  expect(first).toMatchObject({ exit: 0, partial: null, warn: "raw_fallback", raw: ["work/app.db"], rawCount: 1 });
  expect(out.verified).toBe(true);
  expect(out.partial_health ?? null).toBeNull();
  expect(out.raw_health).toEqual({ at: first!.at, dbs: ["work/app.db"], count: 1 });
  expect(out.rc2).toBe(0);
  expect(out.stage2).toContain("home/work/app.db");
  expect(out.attempt2).toBeNull();
  // ROUND 11 N3-home (contract with cl-bkcpraw2, fix/bkcp-rawfb-r1): the clean night's counted complete says it stored none raw,
  // {at: its lastBackupAt, dbs: [], count: 0}, so the control plane closes the row; it never rides as "nothing to say".
  expect(out.raw_health2).toMatchObject({ dbs: [], count: 0 });
  expect((out.raw_health2 as { at: number }).at).toBeGreaterThanOrEqual(first!.at);
  expect(out.partial_health2 ?? null).toBeNull();
});

it.skipIf(!restic)("ROUND 8: backupRawFallback rides only on the heartbeat after an answer advertised backup_raw_fallback, never on a fresh daemon's first one", () => {
  const out = run("rawgate");
  const raw = { at: 1759990000000, dbs: ["work/app.db"], count: 1 };
  // older answers (2 polls), then answers with the token (the second poll is the first after one), then older answers again
  expect(out.sent).toEqual([null, null, null, raw, raw, null]);
  expect(out.partials, "an exit-0 record is never a partial").toEqual([null, null, null, null, null, null]);
});

// FLIP (ARB-BKRO FIX-1 (a), MC63 2026-11-30): "Delete probe ... and hot_databases"; "No other database ever makes a night complete,
// partial or failed." The journal that appears beside the staged ledger is excluded with its live files (L2), so it is never stored,
// and the night is complete.
it.skipIf(!restic)("L2: a hot -journal beside a staged database is never stored, and an older snapshot's one is dropped on restore", () => {
  const out = run("l2");
  expect(out.rc).toBe(0);
  expect(out.stored).not.toContain("home/connected-app-ledger.db-journal");
  expect(out.restored_home).toEqual(["connected-app-ledger.db", "messages.db"]);
});

it.skipIf(!restic)("L4: a staged folder the restore cannot read fails the restore", () => {
  expect(run("l4").raised).toBe("ValueError");
});

it.skipIf(!restic)("L6: the restore gives every staged database (a 20f-format messages.db included) the owner of home/", () => {
  const out = run("l6");
  const [uid, gid] = out.home_owner!;
  expect(out.chowns).toEqual([["home/connected-app-ledger.db", uid, gid], ["home/messages.db", uid, gid]]);
});

// FLIP (ARB-BKRO FIX-1 (d), MC63 2026-11-30): "Delete the post-restic recheck and partial branch"; "No other database ever makes a
// night complete, partial or failed." The late database is read raw that night (complete); the next nightly stages it.
it.skipIf(!restic)("H4: a WAL database created after the second scan is read raw that night; the next nightly stages it and it restores", () => {
  const out = run("h4");
  expect(out.wal_live).toBe(true);
  expect(out.rc).toBe(0);
  expect(out.attempt).toBeNull();
  expect(out.rc2).toBe(0);
  expect(out.stage2).toContain("home/work/late.db");
  expect(out.attempt2).toBeNull();
  expect(out.late_rows).toEqual(["late0", "late1", "late2"]);
  expect(out.restored_work).toEqual(["late.db"]);
});

it.skipIf(!restic)("H3: a 20f-format snapshot (messages.db 0600 at the top of the stage) restores owned like home/ and opens with its rows", () => {
  const out = run("h3");
  expect(out.snapshot_mode).toBe("0o600");
  const [uid, gid] = out.home_owner!;
  expect(uid).toBe(out.server_uid);
  expect(out.chowns).toEqual([["home/messages.db", uid, gid]]);
  expect(out.placed_mode).toBe("0o600");
  expect(out.message_rows).toEqual(["r0"]);
});

// BKRO1 (MC63 ruling: root never lets SQLite recover a home-written journal) replaces J. FLIP (MC63 amendment to the ARB-BKRO ONE RULE,
// 2026-11-30, backup-arb2 J on the ruling's flip list): "COMPLETE set = messages.db, connected-app-ledger.db, phone-calls.db"; "staging
// error for rel NOT in COMPLETE_DATABASES -> raw, else fail the night closed". The ledger beside a hot journal fails the night closed:
// no restic backup, an attempt record that is no complete (no raw warn), and the live ledger and journal are unchanged.
it.skipIf(!restic)("J (ARB-BKRO, MC63 amendment): a hot -journal beside the ledger fails the night closed; the live files are unchanged", () => {
  const out = run("j");
  expect(out.hot).toBe(true);
  expect(out.rc).toBe(1);
  expect(out.backup_calls).toBe(0);
  expect(out.attempt as Attempt).toMatchObject({ exit: 1, partial: null });
  expect((out.attempt as Attempt & { warn?: string }).warn).toBeUndefined();
  expect(out.live_unchanged).toBe(true);
});

// ROUND 9 (MC63 + MAIN: these block the image roll). Witnesses = cl-bkimg9; the scripts' owner as above.
it.skipIf(!restic)("ROUND 9 (4): the restore keeps the owner and mode the nightly recorded on a staged database; only a root-owned one (20f format) gets home/'s owner", () => {
  const out = run("r9own");
  const [uid, gid] = out.home_owner!;
  expect(out.chowns).toEqual([["home/messages.db", uid, gid]]);
  expect(out.placed_owner).toBe(4242);
  expect(out.placed_mode).toBe("0o600");
});

it.skipIf(!restic)("ROUND 9 (5): a staged database the restore cannot place (stat EIO, not a regular file, rename error) fails the restore closed, naming it", () => {
  const out = run("r9place");
  for (const fault of ["eio", "fifo", "rename"]) {
    expect(out.placed?.[fault], fault).toEqual({ raised: "ValueError", named: true });
  }
});

it.skipIf(!restic)("ROUND 9 Mb: a stage error leaves no -journal/-wal/-shm in the stage; the restore places only the databases, never a stray side file", () => {
  const out = run("r9sidecars");
  expect(out.rc).toBe(0);
  // ROUND 11 A1: the stage also holds its list of databases (manifest.json), never a side file.
  expect(out.stage).toEqual(["manifest.json", "messages.db"]);
  expect(out.restored_work).toEqual(["app.db"]);
});

// BKRO1 (MC63 ruling) replaces ROUND 9 Ma's rollback on a copy: a real hot journal (or any -journal SQLite reads as hot) raises
// NeedsRecovery after the one read-only open of the live file; nothing else is opened (no copy, no read-write open). A lock fails as before.
it.skipIf(!restic)("ROUND 9 Ma (BKRO1): a hot journal raises NeedsRecovery after one read-only open and nothing else; a lock alone fails the copy as before", () => {
  const out = run("r9journal");
  expect(out.hot_raised).toBe("NeedsRecovery");
  expect(out.hot_rows).toBeUndefined();
  expect(out.live_unchanged).toBe(true);
  expect(out.hot_live_rw).toEqual([]);
  expect(out.hot_opened).toEqual([["data/home/connected-app-ledger.db", "ro"]]);
  // A lock beside the hot journal is a hot-journal state too (the ruling); a lock alone fails as before.
  expect(out.lock_raised).toBe("NeedsRecovery");
  expect(out.lock_alone_raised).toBe("OperationalError");
  expect(out.lock_live_rw).toEqual([]);
  expect(out.junk_live_rw).toEqual([]);
  expect(out.junk_raised).toBe("NeedsRecovery");
});

for (const kind of ["r9swap", "r9swap2"]) {
  it.skipIf(!restic)(`ROUND 9 H2 (SECURITY, ${kind === "r9swap" ? "after the mkdir" : "while staging"}): the stage swapped for a link fails the night and changes no owner, mode or byte outside the stage`, () => {
    const out = run(kind);
    expect(out.rc).toBe(1);
    expect((out.attempt as Attempt)?.exit).toBe(1);
    expect(out.backup_calls).toBe(0);
    expect(out.outside_same, JSON.stringify(out.outside)).toBe(true);
  });
}

it.skipIf(!restic)("ROUND 9 H1: a raw fallback night is named in the attempt record and its snapshot is tagged warn, never a plain nightly", () => {
  const out = run("r9warn");
  expect(out.rc).toBe(0);
  expect(out.attempt).toMatchObject({ exit: 0, warn: "raw_fallback", raw: ["work/app.db"], rawCount: 1 });
  expect(out.tags).toEqual([["complete", "nightly", "warn"]]);
});

it.skipIf(!restic)("ROUND 9 Mc: every failure path writes the attempt record (never exit 0); a NameError never ends the night without it; no name a path reads is undefined", () => {
  const out = run("r9fail");
  expect(out.undefined).toEqual([]);
  for (const [label, got] of Object.entries(out.faults!)) {
    expect(got, label).not.toBe("absent");
    const fault = got as { rc: number | null; raised: string | null; exit: number | null };
    expect(fault.exit, label).toBe(1);
    if (label === "name_error") expect(fault.raised).toBe("NameError");
    else expect(fault, label).toMatchObject({ rc: 1, raised: null });
  }
});
