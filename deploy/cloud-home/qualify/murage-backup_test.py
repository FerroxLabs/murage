#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
CLOUD_HOME = HERE.parent
loader = importlib.machinery.SourceFileLoader("murage_backup", str(CLOUD_HOME / "murage-backup"))
spec = importlib.util.spec_from_loader("murage_backup", loader)
mb = importlib.util.module_from_spec(spec)
loader.exec_module(mb)

cmd_loader = importlib.machinery.SourceFileLoader("murage_commands", str(CLOUD_HOME / "murage-commands"))
cmd_spec = importlib.util.spec_from_loader("murage_commands", cmd_loader)
mc = importlib.util.module_from_spec(cmd_spec)
cmd_loader.exec_module(mc)


class FakeLock:
    def close(self):
        pass


# The backup's JSON summary (restic backup --json): the id it made and how many files it read (R42: a summary without a count fails).
# ROUND 12 (Astra 4): the stage's own list is one of the files read, so a night that read anything of the home reads 2 or more.
SUMMARY = b'{"message_type":"summary","snapshot_id":"abcdef0123456789","total_files_processed":2}\n'


def listing(args):
    """restic snapshots --json, as the read-back before and after the complete tag sees it (R30 2, R33): one snapshot, tagged complete."""
    snap = {"id": "abcdef0123456789", "tree": "f" * 64, "time": "2030-01-02T00:00:00Z", "tags": ["nightly", mb.COMPLETE_TAG]}
    return 0, json.dumps([snap]).encode()


def make_wal_db(path, rows, checkpoint=False):
    """A WAL database whose recent commits live only in the -wal file (the shape a running home leaves on disk)."""
    conn = sqlite3.connect(path, isolation_level=None)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    conn.execute("CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(rows):
        conn.execute("INSERT INTO messages (body) VALUES (?)", ("m%d" % i,))
    if checkpoint:
        conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
    return conn


class HeldWriter:
    """BKRO3: an active writer in its own process (the home server is never the nightly's process), holding a WAL database open with
    its recent commits only in the -wal until close(). The home child no longer inherits the nightly's descriptors, so a connection
    of the test's own process would hand the forked child SQLite's per-process lock state without the descriptors behind it."""

    SCRIPT = ("import sqlite3, sys\n"
              "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
              "conn.execute('PRAGMA journal_mode=WAL')\n"
              "conn.execute('PRAGMA wal_autocheckpoint=0')\n"
              "conn.execute('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, body TEXT)')\n"
              "for i in range(int(sys.argv[2])):\n"
              "    conn.execute('INSERT INTO messages (body) VALUES (?)', ('m%d' % i,))\n"
              "print('ready', flush=True)\n"
              "sys.stdin.read()\n"
              "conn.close()\n")

    def __init__(self, path, rows):
        self.process = subprocess.Popen([sys.executable, "-I", "-c", self.SCRIPT, path, str(rows)], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, text=True)
        assert self.process.stdout.readline().strip() == "ready"

    def close(self):
        self.process.stdin.close()
        self.process.wait()
        self.process.stdout.close()


def owned_by_home_user(tmp, home):
    """BKRO2: under root the live home is the home user's (2001), as murage-home-launch leaves it: the nightly's SQLite work runs as
    its owner and a root-owned home is refused. The data root can be walked by that user."""
    if os.geteuid() != 0:
        return
    os.chmod(tmp, 0o711)
    os.chmod(os.path.dirname(home), 0o711)
    for top, dirs, names in os.walk(home):
        for name in [top] + [os.path.join(top, n) for n in dirs + names]:
            os.lchown(name, 2001, 2001)


class BackupTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.source = os.path.join(self.tmp, "data")
        os.makedirs(os.path.join(self.source, "home"))
        self.db = os.path.join(self.source, "home", "messages.db")
        self.config = os.path.join(self.tmp, "backup.json")
        with open(self.config, "w") as handle:
            json.dump({"repository": "/repo", "passwordFile": "/pw"}, handle)
        self.excludes = os.path.join(self.tmp, "excludes.txt")
        shutil.copy(CLOUD_HOME / "backup-excludes.txt", self.excludes)
        self.last = os.path.join(self.tmp, "last")

    def run_main(self, capturer, runner=None):
        calls = []

        def default_runner(args, env):
            calls.append(args)
            return 0

        owned_by_home_user(self.tmp, os.path.join(self.source, "home"))
        code = mb.main(config_path=self.config, excludes=self.excludes, last=self.last, source=self.source,
                       runner=runner or default_runner, lock=lambda: FakeLock(), capturer=capturer)
        return code, calls

    def test_online_backup_of_a_mid_write_database_restores_consistent(self):
        writer = make_wal_db(self.db, 50)  # 50 committed rows that exist only in the -wal file
        self.assertTrue(os.path.getsize(self.db + "-wal") > 0)
        writer.execute("BEGIN")
        writer.execute("INSERT INTO messages (body) VALUES ('uncommitted')")
        out = os.path.join(self.tmp, "snap.db")
        mb.online_backup(self.db, out)
        writer.execute("ROLLBACK")
        writer.close()
        restored = os.path.join(self.tmp, "restored")
        os.makedirs(restored)
        shutil.copy(out, os.path.join(restored, "messages.db"))  # the snapshot alone: no -wal, no -shm
        conn = sqlite3.connect(os.path.join(restored, "messages.db"))
        self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 50)
        conn.close()
        self.assertEqual(os.listdir(restored), ["messages.db"])

    def test_restic_stores_the_online_snapshot_and_skips_the_live_database_files(self):
        writer = HeldWriter(self.db, 20)
        seen = {}

        def capturer(args, env):
            if args[1] == "snapshots":
                return listing(args)
            seen["args"] = list(args)
            stage = os.path.join(self.source, mb.STAGE_DIR, "messages.db")
            seen["stage_exists"] = os.path.isfile(stage)
            if seen["stage_exists"]:
                conn = sqlite3.connect(stage)
                seen["rows"] = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
                seen["integrity"] = conn.execute("PRAGMA integrity_check").fetchone()[0]
                conn.close()
            return 0, SUMMARY

        code, calls = self.run_main(capturer)
        writer.close()
        self.assertEqual(code, 0)
        args = seen["args"]
        excluded = [args[i + 1] for i, a in enumerate(args) if a == "--exclude"]
        for suffix in ("", "-wal", "-shm"):
            self.assertIn(self.db + suffix, excluded)
        self.assertTrue(seen["stage_exists"])
        self.assertEqual((seen["rows"], seen["integrity"]), (20, "ok"))
        self.assertNotIn(os.path.join(self.source, mb.STAGE_DIR), excluded)
        self.assertFalse(os.path.exists(os.path.join(self.source, mb.STAGE_DIR)))  # staging removed after the run
        self.assertTrue(any(c[:2] == ["restic", "tag"] for c in calls))

    def test_a_failed_online_backup_is_never_tagged_complete(self):
        with open(self.db, "wb") as handle:
            handle.write(b"this is not a sqlite database" * 100)
        called = []

        def capturer(args, env):
            called.append(args)
            return 0, SUMMARY

        code, calls = self.run_main(capturer)
        self.assertEqual(code, 1)
        self.assertEqual(called, [])
        # R43 A5 on the online-backup stage (BKIMG-PLAN 2f): a run with no consistent copy of the database writes the attempt record,
        # so the next heartbeat reports the failed nightly and the owner is paged.
        with open(self.last + "-attempt") as handle:
            self.assertEqual(json.load(handle)["exit"], 1)
        self.assertFalse(any(c[:2] == ["restic", "tag"] for c in calls))

    def test_no_database_yet_backs_up_as_before(self):
        seen = {}

        def capturer(args, env):
            if args[1] == "snapshots":
                return listing(args)
            seen["args"] = list(args)
            return 0, SUMMARY

        code, _ = self.run_main(capturer)
        self.assertEqual(code, 0)
        # FLIP (ARB-BKRO FIX-1 (c), MC63 2026-11-30, A3a): "exclude a database's live files (and its -journal/-wal/-shm) ONLY when rel
        # is in staged". One the home creates during the run is read raw (a messages.db then never counts complete: FIX-1 (e)).
        excluded = [seen["args"][i + 1] for i, a in enumerate(seen["args"]) if a == "--exclude"]
        for name in ("messages.db", "connected-app-ledger.db"):
            for suffix in ("", "-wal", "-shm"):
                self.assertNotIn(os.path.join(self.source, "home", name + suffix), excluded)

    def test_every_wal_database_under_home_is_staged(self):
        # ARB-BKIMG L1: the scan finds WAL databases anywhere under home, not a rollback-journal one, not one in an excluded folder,
        # not a symlink; each found one is staged at home/<path> and its live files are excluded.
        os.makedirs(os.path.join(self.source, "home", "apps", "x"))
        os.makedirs(os.path.join(self.source, "home", ".cache"))
        make_wal_db(os.path.join(self.source, "home", "connected-app-ledger.db"), 2).close()
        keep = [HeldWriter(os.path.join(self.source, "home", "apps", "x", "kept[1].db"), 3)]
        make_wal_db(os.path.join(self.source, "home", ".cache", "derived.db"), 1).close()
        plain = sqlite3.connect(os.path.join(self.source, "home", "plain.db"))
        plain.execute("CREATE TABLE t (a)")
        plain.commit()
        plain.close()
        os.symlink(os.path.join(self.source, "home", "apps", "x", "kept[1].db"), os.path.join(self.source, "home", "link.db"))
        # BKRO4 (MC63 R2): the headers are read in the home user's child, so under root the home must be that user's first
        owned_by_home_user(self.tmp, os.path.join(self.source, "home"))
        self.assertEqual(mb.home_databases(self.source, ["/data/home/health", ".cache"]), [os.path.join("apps", "x", "kept[1].db")])
        seen = {}

        def capturer(args, env):
            if args[1] == "snapshots":
                return listing(args)
            seen["args"] = list(args)
            stage = os.path.join(self.source, mb.STAGE_DIR, "home")
            seen["staged"] = sorted(os.path.relpath(os.path.join(r, f), stage) for r, _d, fs in os.walk(stage) for f in fs)
            conn = sqlite3.connect(os.path.join(stage, "apps", "x", "kept[1].db"))
            seen["rows"] = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
            conn.close()
            return 0, SUMMARY

        code, _ = self.run_main(capturer)
        keep[0].close()
        self.assertEqual(code, 0)
        self.assertEqual(seen["staged"], [os.path.join("apps", "x", "kept[1].db"), "connected-app-ledger.db"])
        self.assertEqual(seen["rows"], 3)
        excluded = [seen["args"][i + 1] for i, a in enumerate(seen["args"]) if a == "--exclude"]
        self.assertIn(os.path.join(self.source, "home", "apps", "x", "kept\\[1].db-wal"), excluded)
        self.assertNotIn(os.path.join(self.source, "home", "plain.db"), excluded)

    def test_a_wal_database_created_while_staging_is_staged_by_the_second_scan(self):
        # ARB-BKIMG L2: a database the home creates after the first scan (here: while messages.db is being staged) is found by the
        # second scan, staged, and its live files excluded.
        make_wal_db(self.db, 2).close()
        late = os.path.join(self.source, "home", "late.db")
        real, seen = mb.online_backup, {}

        def staging(src, dest, readonly=False):
            # BKRO2: this runs in the home user's child (as_home), so the hook leaves only the file behind.
            if not os.path.exists(late):
                make_wal_db(late, 4).close()
            return real(src, dest, readonly)

        def capturer(args, env):
            if args[1] == "snapshots":
                return listing(args)
            seen["args"] = list(args)
            seen["staged"] = os.path.isfile(os.path.join(self.source, mb.STAGE_DIR, "home", "late.db"))
            return 0, SUMMARY

        mb.online_backup = staging
        try:
            code, _ = self.run_main(capturer)
        finally:
            mb.online_backup = real
        self.assertEqual(code, 0)
        self.assertTrue(seen["staged"])
        self.assertIn(late + "-wal", [seen["args"][i + 1] for i, a in enumerate(seen["args"]) if a == "--exclude"])

    def test_restore_puts_every_staged_database_back_and_refuses_a_symlinked_folder(self):
        restored = os.path.join(self.tmp, "restored")
        os.makedirs(os.path.join(restored, "home", "apps"))
        os.makedirs(os.path.join(restored, mb.STAGE_DIR, "home", "apps"))
        make_wal_db(os.path.join(self.tmp, "seed.db"), 4).close()
        for rel in ("connected-app-ledger.db", os.path.join("apps", "kept.db")):
            mb.online_backup(os.path.join(self.tmp, "seed.db"), os.path.join(restored, mb.STAGE_DIR, "home", rel))
        with open(os.path.join(restored, "home", "connected-app-ledger.db-wal"), "wb") as handle:
            handle.write(b"stale")
        mc.place_database_snapshot(restored)
        self.assertEqual(sorted(os.listdir(os.path.join(restored, "home"))), ["apps", "connected-app-ledger.db"])
        self.assertEqual(os.listdir(os.path.join(restored, "home", "apps")), ["kept.db"])
        self.assertFalse(os.path.exists(os.path.join(restored, mb.STAGE_DIR)))
        outside = os.path.join(self.tmp, "outside")
        os.makedirs(outside)
        shutil.rmtree(os.path.join(restored, "home", "apps"))
        os.symlink(outside, os.path.join(restored, "home", "apps"))
        os.makedirs(os.path.join(restored, mb.STAGE_DIR, "home", "apps"))
        mb.online_backup(os.path.join(self.tmp, "seed.db"), os.path.join(restored, mb.STAGE_DIR, "home", "apps", "kept.db"))
        with self.assertRaises(ValueError):
            mc.place_database_snapshot(restored)
        self.assertEqual(os.listdir(outside), [])

    def test_restore_puts_the_staged_snapshot_at_the_live_path(self):
        restored = os.path.join(self.tmp, "restored")
        os.makedirs(os.path.join(restored, "home"))
        os.makedirs(os.path.join(restored, mb.STAGE_DIR))
        make_wal_db(os.path.join(self.tmp, "seed.db"), 5).close()
        mb.online_backup(os.path.join(self.tmp, "seed.db"), os.path.join(restored, mb.STAGE_DIR, "messages.db"))
        for name in ("messages.db-wal", "messages.db-shm"):
            with open(os.path.join(restored, "home", name), "wb") as handle:
                handle.write(b"stale")
        mc.place_database_snapshot(restored)
        self.assertEqual(sorted(os.listdir(os.path.join(restored, "home"))), ["messages.db"])
        self.assertFalse(os.path.exists(os.path.join(restored, mb.STAGE_DIR)))
        conn = sqlite3.connect(os.path.join(restored, "home", "messages.db"))
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 5)
        conn.close()

    def test_restore_leaves_a_provenance_marker_in_the_restored_tree(self):
        """A seed-only or channel-only snapshot has no marker of its own: the restore path writes one into the tree it swaps in."""
        seen = {}
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root, True)
        data = os.path.join(root, "data")
        os.makedirs(data)
        ctx = {"paths": {"data": data}, "binding": {"homeId": "machine-1"}}

        def mark(volume):
            # restorehome2: the live volume is bound to this machine (the launcher's marker, 0600) and a nightly of it holds the same file.
            fd = os.open(os.path.join(volume, mc.MACHINE_MARKER), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.write(fd, b"machine-1\n")
            os.close(fd)

        mark(data)

        def fake_restic(ctx_, cfg, args):
            target = args[args.index("--target") + 1]
            os.makedirs(os.path.join(target, data.lstrip("/"), "home"))
            mark(os.path.join(target, data.lstrip("/")))
            return 0, ""

        def fake_swap(ctx_, work, restored, reset_id, operation):
            seen["marker"] = os.path.join(restored, mc.HOME_DIR, mc.RESTORE_PROVENANCE_FILE)
            seen["exists"] = os.path.isfile(seen["marker"])
            with open(seen["marker"]) as handle:
                seen["body"] = json.load(handle)

        saved = {k: getattr(mc, k) for k in ("restic", "work_dir", "carry_auth_state", "carry_preflight", "swap_in")}
        try:
            mc.restic = fake_restic
            mc.work_dir = lambda c, r, o: os.path.join(root, "work")
            mc.carry_auth_state = lambda *a, **k: None
            mc.carry_preflight = lambda *a, **k: None
            mc.swap_in = fake_swap
            mc.restore_into_place(ctx, {}, "snap1", "reset1", "reset", None)
        finally:
            for k, v in saved.items():
                setattr(mc, k, v)
        self.assertEqual(mc.RESTORE_PROVENANCE_FILE, "restore-provenance.json")
        self.assertTrue(seen["exists"])
        self.assertEqual(seen["body"]["restoredFrom"], "snap1")
        self.assertEqual(mc.HOME_DIR, "home")

    def test_own_server_dir_is_excluded_and_required(self):
        self.assertIn("/data/home/own-server", mb.REQUIRED_EXCLUDES)
        with open(self.excludes) as handle:
            self.assertIn("/data/home/own-server", [l.strip() for l in handle])
        # the shipped list passes the guard; without the entry the backup refuses and runs nothing
        code, _ = self.run_main(lambda *a, **k: (1, b""))
        self.assertNotEqual(code, 3)
        with open(self.excludes) as handle:
            kept = [l for l in handle if l.strip() != "/data/home/own-server"]
        with open(self.excludes, "w") as handle:
            handle.writelines(kept)
        code, calls = self.run_main(lambda *a, **k: (1, b""))
        self.assertEqual(code, 3)
        self.assertEqual(calls, [])


# BKRO7 item 2: every pattern of backup-excludes.txt has exactly one category, from the "# category: <name>" line above it. The site
# vendors this file and checks its restore copy against the customer-facing set (owner of that side: the site lane).
EXCLUDE_CATEGORIES = ("credential", "own-server", "browser-login", "internal", "volatile")
CUSTOMER_FACING = ("credential", "own-server", "browser-login")


def exclude_categories(path):
    """[(pattern, category)] in file order; a pattern above every category line has category None."""
    found, category = [], None
    with open(path) as handle:
        for line in handle:
            text = line.strip()
            if text.startswith("#"):
                head = text[1:].strip()
                if head.lower().startswith("category:"):
                    category = head.split(":", 1)[1].strip()
            elif text:
                found.append((text, category))
    return found


class ExcludeCategoryTest(unittest.TestCase):
    def test_every_exclude_pattern_has_exactly_one_category(self):
        found = exclude_categories(CLOUD_HOME / "backup-excludes.txt")
        patterns = [pattern for pattern, _ in found]
        self.assertEqual(sorted(p for p in set(patterns) if patterns.count(p) > 1), [], "a pattern listed twice")
        self.assertEqual([p for p, c in found if c not in EXCLUDE_CATEGORIES], [], "a pattern with no known category")
        category = dict(found)
        self.assertEqual(category["/data/home/own-server"], "own-server")
        self.assertEqual(sorted(p for p, c in found if c == "browser-login"), sorted(p for p in patterns if p.startswith("/data/browser/")))
        self.assertEqual(category["/data/engine-homes/**/signin"], "credential")
        for pattern in mb.REQUIRED_EXCLUDES:
            self.assertIn(category[pattern], CUSTOMER_FACING if not pattern.startswith("/data/home/") or pattern == "/data/home/own-server"
                          else ("internal",), pattern)
        print("\nbackup-excludes customer-facing (%d):" % sum(c in CUSTOMER_FACING for _, c in found))
        for name in CUSTOMER_FACING:
            print("  %s: %s" % (name, ", ".join(p for p, c in found if c == name)))


if __name__ == "__main__":
    unittest.main()
