#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
# ROUND 11 witnesses for murage-backup, murage-commands and murage-control (owner: fix/bkimg-r1 home image lane; consumer: MC63).
# A fake restic copies the tree it is asked to back up (with its --exclude paths and the exclusion list), so each restore below
# reads what a snapshot would hold.
import errno
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
CLOUD_HOME = HERE.parent


def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, str(CLOUD_HOME / file))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


mb = load("murage_backup", "murage-backup")
mc = load("murage_commands", "murage-commands")
ctl = load("murage_control", "murage-control")


class FakeLock:
    def close(self):
        pass


class FakeRestic:
    """restic backup / tag / snapshots / forget over a folder of snapshot copies."""

    def __init__(self, root, excludes):
        self.root = root
        self.snaps = []
        self.during_backup = None
        with open(excludes) as handle:
            self.entries = [l.strip() for l in handle if l.strip() and not l.startswith("#")]
        self.calls = []

    def unliteral(self, value):
        out, i = "", 0
        while i < len(value):
            if value[i] == "\\" and i + 1 < len(value):
                i += 1
            out += value[i]
            i += 1
        return out

    def capture(self, args, env):
        self.calls.append(list(args))
        if args[1] == "snapshots":
            tags = [args[i + 1] for i, a in enumerate(args) if a == "--tag"]
            listed = [s for s in self.snaps if all(t in s["tags"] for tag in tags for t in tag.split(","))]
            ids = [a for a in args[2:] if not a.startswith("-") and a not in tags]
            if ids:
                listed = [s for s in listed if s["id"] in ids]
            return 0, json.dumps(listed).encode()
        if args[1] == "backup":
            if self.during_backup:
                self.during_backup()
            source = args[4]
            excluded = [self.unliteral(args[i + 1]) for i, a in enumerate(args) if a == "--exclude"]
            sid = ("%016x" % (len(self.snaps) + 1)) * 4
            dest = os.path.join(self.root, sid, source.lstrip("/"))
            count = 0
            for root, dirs, files in os.walk(source):
                dirs[:] = [d for d in dirs if os.path.join(root, d) not in excluded and not mb.excluded_by(os.path.join(root, d), self.entries)]
                for name in files:
                    path = os.path.join(root, name)
                    if path in excluded or mb.excluded_by(path, self.entries):
                        continue
                    target = os.path.join(dest, os.path.relpath(path, source))
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    shutil.copy2(path, target)
                    count += 1
            tags = [args[i + 1] for i, a in enumerate(args) if a == "--tag"]
            self.snaps.append({"id": sid, "tree": "t" + sid[:8], "time": "2030-01-0%dT00:00:00Z" % (len(self.snaps) + 1), "tags": tags})
            summary = {"message_type": "summary", "snapshot_id": sid, "total_files_processed": count}
            return 0, (json.dumps(summary) + "\n").encode()
        return 0, b""

    def run(self, args, env):
        self.calls.append(list(args))
        if args[1] == "tag":
            sid = args[4]
            for snap in self.snaps:
                if snap["id"] == sid:
                    if args[2] == "--add":
                        snap["tags"] = snap["tags"] + [args[3]]
                    elif args[2] == "--set":
                        snap["tags"] = args[3].split(",")  # a restic taglist
        return 0

    def restore(self, sid, target):
        shutil.copytree(os.path.join(self.root, sid), target, symlinks=True)
        return os.path.join(target, self.source.lstrip("/"))


def crash_writer(path, rows, wal=True):
    """A writer that committed rows and died: in WAL mode the rows live only in the -wal (no checkpoint)."""
    script = ("import os, sqlite3, sys\n"
              "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
              "conn.execute('PRAGMA journal_mode=WAL' if sys.argv[3] == '1' else 'PRAGMA journal_mode=DELETE')\n"
              "conn.execute('PRAGMA wal_autocheckpoint=0')\n"
              "conn.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body TEXT)')\n"
              "for i in range(int(sys.argv[2])):\n"
              "    conn.execute('INSERT INTO t (body) VALUES (?)', ('row%d' % i,))\n"
              "os._exit(0)\n")
    subprocess.run([sys.executable, "-I", "-c", script, path, str(rows), "1" if wal else "0"], check=True)


def hot_journal(path):
    """A writer of a rollback-journal database that died mid-transaction: a real hot -journal and half-written pages."""
    conn = sqlite3.connect(path, isolation_level=None)
    conn.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(40):
        conn.execute("INSERT INTO t (body) VALUES (?)", ("committed%d" % i + "x" * 2000,))
    conn.close()
    crash = ("import os, sqlite3, sys\n"
             "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
             "conn.execute('PRAGMA cache_size=2')\n"
             "conn.execute('BEGIN')\n"
             "conn.execute(\"UPDATE t SET body = 'uncommitted' || id || hex(randomblob(1500))\")\n"
             "os._exit(0)\n")
    subprocess.run([sys.executable, "-I", "-c", crash, path], check=True)


def stray_journal(path):
    """A planted or leftover -journal: one sector that starts with the journal header, nRec 0."""
    with open(path + "-journal", "wb") as handle:
        handle.write(mb.JOURNAL_MAGIC + b"\x00" * 504)


def rows(path):
    """The rows of table t; [] when the file has no such table (a last-checkpoint image of a database made in its -wal)."""
    conn = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        return [r[0] for r in conn.execute("SELECT body FROM t ORDER BY id")]
    except sqlite3.OperationalError:
        return []
    finally:
        conn.close()


def read_or_none(path):
    try:
        return pathlib.Path(path).read_bytes()
    except FileNotFoundError:
        return None


HOME_UID = 2001  # the home user of a root run (murage-home-launch chowns /data/home to it)


def owned_by_home_user(tmp, home):
    """BKRO2: under root the live home is the home user's, as murage-home-launch leaves it (the nightly's SQLite work runs as its
    owner, and a root-owned home is refused), and the data root can be walked by that user."""
    if os.geteuid() != 0:
        return
    os.chmod(tmp, 0o711)
    os.chmod(os.path.dirname(home), 0o711)
    for top, dirs, names in os.walk(home):
        for name in [top] + [os.path.join(top, n) for n in dirs + names]:
            os.lchown(name, HOME_UID, HOME_UID)


def super_journal_trailer(journal, victim):
    """Appends a super-journal record naming victim to a hot -journal (a recovery of it would delete victim)."""
    name = victim.encode()
    with open(journal, "ab") as handle:
        handle.write(name + len(name).to_bytes(4, "big") + (sum(name) & 0xFFFFFFFF).to_bytes(4, "big") + mb.JOURNAL_MAGIC)


# BKRO2 witness 2: an LD_PRELOAD shim that logs every open of a path ending in -wal or -shm with the euid that made it.
OPEN_SHIM = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
typedef int (*open_fn)(const char *, int, ...);
typedef int (*openat_fn)(int, const char *, int, ...);
static void note(const char *path, int flags) {
  const char *log = getenv("BKRO2_OPEN_LOG");
  size_t n = path ? strlen(path) : 0;
  if (!log || n < 4 || (strcmp(path + n - 4, "-wal") && strcmp(path + n - 4, "-shm"))) return;
  int fd = ((open_fn)dlsym(RTLD_NEXT, "open"))(log, O_WRONLY | O_APPEND | O_CREAT, 0666);
  if (fd >= 0) { dprintf(fd, "%d %d %s\n", (int)geteuid(), flags, path); close(fd); }
}
#define MODE mode_t m = 0; if (f & (O_CREAT | O_TMPFILE)) { va_list a; va_start(a, f); m = va_arg(a, int); va_end(a); }
int open(const char *p, int f, ...) { MODE note(p, f); return ((open_fn)dlsym(RTLD_NEXT, "open"))(p, f, m); }
int open64(const char *p, int f, ...) { MODE note(p, f); return ((open_fn)dlsym(RTLD_NEXT, "open64"))(p, f, m); }
int openat(int d, const char *p, int f, ...) { MODE note(p, f); return ((openat_fn)dlsym(RTLD_NEXT, "openat"))(d, p, f, m); }
int openat64(int d, const char *p, int f, ...) { MODE note(p, f); return ((openat_fn)dlsym(RTLD_NEXT, "openat64"))(d, p, f, m); }
"""

# An active home writer (run as the home user): WAL, rows past the last checkpoint, connection held open until stdin closes.
ACTIVE_WRITER = ("import sqlite3, sys\n"
                 "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
                 "conn.execute('PRAGMA journal_mode=WAL')\n"
                 "conn.execute('PRAGMA wal_autocheckpoint=0')\n"
                 "conn.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body TEXT)')\n"
                 "for i in range(12):\n"
                 "    conn.execute('INSERT INTO t (body) VALUES (?)', ('live%d' % i,))\n"
                 "print('ready', flush=True)\n"
                 "sys.stdin.read()\n"
                 "conn.close()\n")


class NightFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.source = os.path.join(self.tmp, "data")
        self.home = os.path.join(self.source, "home")
        os.makedirs(self.home)
        self.config = os.path.join(self.tmp, "backup.json")
        with open(self.config, "w") as handle:
            json.dump({"repository": "/repo", "passwordFile": "/pw"}, handle)
        self.excludes = os.path.join(self.tmp, "excludes.txt")
        shutil.copy(CLOUD_HOME / "backup-excludes.txt", self.excludes)
        self.last = os.path.join(self.tmp, "state", "last")
        os.makedirs(os.path.dirname(self.last))
        self.restic = FakeRestic(os.path.join(self.tmp, "repo"), self.excludes)
        self.restic.source = self.source
        crash_writer(os.path.join(self.home, "messages.db"), 3)

    def night(self):
        owned_by_home_user(self.tmp, self.home)
        err = io.StringIO()
        with redirect_stderr(err):
            code = mb.main(config_path=self.config, excludes=self.excludes, last=self.last, source=self.source,
                           runner=self.restic.run, lock=lambda: FakeLock(), capturer=self.restic.capture)
        self.stderr = err.getvalue()
        return code

    def record(self, suffix):
        try:
            with open(self.last + suffix) as handle:
                return json.load(handle)
        except FileNotFoundError:
            return None

    def restore_newest(self):
        target = os.path.join(self.tmp, "restore%d" % len(os.listdir(self.tmp)))
        restored = self.restic.restore(self.restic.snaps[-1]["id"], target)
        mc.place_database_snapshot(restored)
        return restored


class Night(NightFixture):
    # A1: a database whose own name ends in -journal is staged by its WAL header and restored intact (the stage lists it).
    def test_a1_a_database_named_like_a_side_file_is_restored(self):
        os.makedirs(os.path.join(self.home, "work"))
        orders = os.path.join(self.home, "work", "orders-journal")
        crash_writer(orders, 30)
        self.assertTrue(os.path.getsize(orders + "-wal") > 0)
        self.assertEqual(self.night(), 0)
        restored = self.restore_newest()
        got = os.path.join(restored, "home", "work", "orders-journal")
        self.assertTrue(os.path.isfile(got), "the staged database work/orders-journal was not placed")
        self.assertEqual(len(rows(got)), 30)

    # G-H: a WAL database with uncheckpointed rows and a stray -journal: the restore has every row, or the night fails (never complete).
    def test_gh_a_stray_journal_never_stages_a_last_checkpoint_image(self):
        ledger = os.path.join(self.home, "connected-app-ledger.db")
        crash_writer(ledger, 25)
        stray_journal(ledger)
        code = self.night()
        if code == 0:
            restored = self.restore_newest()
            copy = os.path.join(restored, "home", "connected-app-ledger.db")
            # ARB-BKRO FIX-1 (b) (MC63 2026-11-30): a database that cannot be staged is stored raw, its journal beside it: the home
            # opens it read-write as its own uid, which rolls that journal back, before its rows are read.
            if os.path.exists(copy + "-journal"):
                conn = sqlite3.connect(copy)
                conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
                conn.close()
            self.assertEqual(len(rows(copy)), 25, "night complete but the restore lost the rows in the -wal")
        else:
            self.assertIsNone(self.record("-verified"))
            self.assertNotEqual(self.record("-attempt")["exit"], 0)

    def test_gh_a_workspace_database_with_a_stray_journal_is_never_a_plain_complete(self):
        os.makedirs(os.path.join(self.home, "work"))
        db = os.path.join(self.home, "work", "w.db")
        crash_writer(db, 25)
        stray_journal(db)
        code = self.night()
        if code == 0:
            attempt = self.record("-attempt")
            self.assertIsNotNone(attempt, "complete night with no record naming the database")
            self.assertEqual((attempt.get("warn"), attempt.get("raw")), ("raw_fallback", ["work/w.db"]))
            self.assertIn("warn", self.restic.snaps[-1]["tags"])

    # HJ, flipped by the MC63 ruling (BKRO1: root never lets SQLite recover a home-written journal): a hot journal beside a live
    # database fails the night closed (no backup run, no complete record), and the live database and journal are unchanged.
    def test_hj_live_database_and_journal_byte_identical_after_a_night(self):
        db = os.path.join(self.home, "messages.db")
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(db + suffix):
                os.unlink(db + suffix)
        hot_journal(db)
        before = [read_or_none(db + s) for s in ("", "-journal")]
        self.assertEqual(self.night(), 1)
        self.assertEqual([read_or_none(db + s) for s in ("", "-journal")], before, "the live database or its journal changed")
        self.assertIn("home database needs recovery", self.stderr)
        self.assertIsNone(self.record("-verified"))
        self.assertNotEqual(self.record("-attempt")["exit"], 0)
        self.assertFalse([c for c in self.restic.calls if "backup" in c], "a backup ran beside a hot journal")

    # BKRO1 (Astra High, MC63 ruling): a hot journal whose trailer names a super-journal outside the scratch folder. A recovery of a
    # copy of that journal would make SQLite delete the named file (as root, the nightly user). The night fails closed, the named file
    # and the live files are untouched, and the next night (journal gone, the home opened it) backs the database up as before.
    def test_bkro1_a_hot_journal_naming_a_super_journal_fails_closed_and_deletes_nothing(self):
        db = os.path.join(self.home, "messages.db")
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(db + suffix):
                os.unlink(db + suffix)
        hot_journal(db)
        victim = os.path.join(self.tmp, "root-only")
        with open(victim, "w") as handle:
            handle.write("outside the scratch folder")
        os.chmod(victim, 0o600)
        name = victim.encode()
        with open(db + "-journal", "ab") as handle:
            handle.write(name + len(name).to_bytes(4, "big") + (sum(name) & 0xFFFFFFFF).to_bytes(4, "big") + mb.JOURNAL_MAGIC)
        before = [read_or_none(db + s) for s in ("", "-journal", "-wal", "-shm")]
        self.assertEqual(self.night(), 1)
        self.assertTrue(os.path.exists(victim), "the file named as super-journal was deleted")
        self.assertEqual(read_or_none(victim), b"outside the scratch folder")
        self.assertEqual([read_or_none(db + s) for s in ("", "-journal", "-wal", "-shm")], before, "a live file changed")
        self.assertIn("home database needs recovery; it will be backed up after the home opens it", self.stderr)
        self.assertIsNone(self.record("-verified"))
        self.assertNotEqual(self.record("-attempt")["exit"], 0)
        self.assertFalse([c for c in self.restic.calls if "backup" in c], "a backup ran beside a hot journal")
        # The home opens it (its own uid rolls the journal back): the next night stages it as before.
        conn = sqlite3.connect(db)
        conn.execute("SELECT count(*) FROM t").fetchone()
        conn.close()
        self.assertFalse(os.path.exists(db + "-journal"))
        self.assertEqual(self.night(), 0)
        got = rows(os.path.join(self.restore_newest(), "home", "messages.db"))
        self.assertEqual(len(got), 40)
        self.assertTrue(all(body.startswith("committed") for body in got))

    # BKRO1: a clean WAL messages.db (no journal) backs up as before.
    def test_bkro1_a_clean_wal_database_backs_up_as_before(self):
        db = os.path.join(self.home, "messages.db")
        self.assertTrue(mb.is_wal_database(db))
        self.assertFalse(os.path.exists(db + "-journal"))
        self.assertEqual(self.night(), 0)
        self.assertNotIn("needs recovery", self.stderr)
        self.assertEqual(len(rows(os.path.join(self.restore_newest(), "home", "messages.db"))), 3)

    # A4: the stage renamed aside while restic reads it (another folder at the name) and back: the night is not complete.
    def test_a4_stage_swapped_during_the_read_is_never_complete(self):
        stage = os.path.join(self.source, mb.STAGE_DIR)

        def swap():
            time.sleep(0.05)  # restic opens the repository before it reads (far longer than a clock tick)
            os.rename(stage, stage + ".aside")
            os.mkdir(stage)
            with open(os.path.join(stage, "messages.db"), "wb") as handle:
                handle.write(b"planted")
            self.restic.during_backup = None
            planted = os.path.join(self.tmp, "planted")
            os.rename(stage, planted)
            os.rename(stage + ".aside", stage)

        self.restic.during_backup = swap
        code = self.night()
        self.assertNotEqual(code, 0, "a stage swapped during the read was tagged complete")
        self.assertIsNone(self.record("-verified"))
        attempt = self.record("-attempt")
        self.assertEqual(attempt.get("stageReplaced"), mb.STAGE_DIR)
        self.assertNotIn(mb.COMPLETE_TAG, self.restic.snaps[-1]["tags"])

    # A3: a folder swapped in at the stage name before the first lstat is left untouched (the night fails, nothing in it removed).
    def test_a3_folder_swapped_in_before_the_first_lstat_is_untouched(self):
        stage = os.path.join(self.source, mb.STAGE_DIR)
        victim = os.path.join(self.tmp, "victim")
        os.makedirs(os.path.join(victim, "sub"))
        for name in ("keep.txt", "sub/keep2.txt", "messages.db"):
            with open(os.path.join(victim, name), "w") as handle:
                handle.write("root data")
        real = mb.open_stage

        def swapped(path):
            os.rename(path, path + ".made")
            os.rename(victim, path)
            return real(path)

        with mock.patch.object(mb, "open_stage", swapped):
            code = self.night()
        self.assertTrue(os.path.isfile(os.path.join(stage, "keep.txt")), "the swapped-in folder was emptied")
        self.assertNotEqual(code, 0)
        self.assertEqual(sorted(os.listdir(stage)), ["keep.txt", "messages.db", "sub"])
        self.assertEqual(pathlib.Path(stage, "messages.db").read_text(), "root data")
        self.assertTrue(os.path.isfile(os.path.join(stage, "sub", "keep2.txt")))

    def test_a3_leftover_this_image_did_not_make_is_untouched(self):
        stage = os.path.join(self.source, mb.STAGE_DIR)
        os.makedirs(os.path.join(stage, "sub"))
        with open(os.path.join(stage, "sub", "keep.txt"), "w") as handle:
            handle.write("root data")
        self.assertNotEqual(self.night(), 0)
        self.assertTrue(os.path.isfile(os.path.join(stage, "sub", "keep.txt")))

    def crashed_night(self):
        """ROUND 12 (Astra 3): a night killed before it cleared its stage (the finally never ran): the stage and its root-only
        record stay. A planted manifest.json alone is no proof any more (bkimg12_test)."""
        with mock.patch.object(mb, "clear_stage", lambda *a, **k: None):
            self.night()
        stage = os.path.join(self.source, mb.STAGE_DIR)
        fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY)
        try:
            mb.remove_entries(fd, os.listdir(fd))
        finally:
            os.close(fd)
        return stage

    def test_a3_leftover_of_a_crashed_night_is_cleared(self):
        stage = self.crashed_night()
        os.makedirs(os.path.join(stage, "home"))
        # ROUND 13 (Fable 1): the manifest repeats the token of the stage record (its only proof besides the inode).
        with open(self.last + mb.STAGE_RECORD) as handle:
            token = json.load(handle)["token"]
        with open(os.path.join(stage, "manifest.json"), "w") as handle:
            handle.write('{"databases": [], "token": "%s"}' % token)
        with open(os.path.join(stage, "home", "stale.db"), "w") as handle:
            handle.write("stale")
        self.assertEqual(self.night(), 0)
        self.assertFalse(os.path.lexists(stage))
        self.assertNotIn("data/.murage-backup/home/stale.db", self.snapshot_files())

    def test_a3_a_run_killed_while_clearing_or_marking_leaves_a_stage_the_next_run_clears(self):
        stage = os.path.join(self.source, mb.STAGE_DIR)
        for marker in ("manifest.json", "manifest.json.tmp"):
            self.crashed_night()
            os.makedirs(os.path.join(stage, "home", "work"))
            # ROUND 13 (Fable 1): a manifest.json is never cut short (synced before its rename) and carries the record's token; a
            # cut .tmp sits beside it (a kill while clearing removes the .tmp, then the manifest last).
            with open(self.last + mb.STAGE_RECORD) as handle:
                token = json.load(handle)["token"]
            with open(os.path.join(stage, "manifest.json"), "w") as handle:
                handle.write('{"databases": [], "token": "%s"}' % token)
            if marker == "manifest.json.tmp":
                with open(os.path.join(stage, marker), "w") as handle:
                    handle.write("{")
            with open(os.path.join(stage, "home", "work", "x.db"), "w") as handle:
                handle.write("stale")
            self.assertEqual(self.night(), 0, marker)
            self.assertFalse(os.path.lexists(stage))
        removed = []
        real = mb.os.unlink

        def unlink(name, *a, **kw):
            removed.append(name)
            return real(name, *a, **kw)
        os.makedirs(stage)
        for name in ("a.db", "manifest.json", "z.db"):
            with open(os.path.join(stage, name), "w") as handle:
                handle.write("x")
        fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with mock.patch.object(mb.os, "unlink", unlink):
                mb.remove_entries(fd, os.listdir(fd))
        finally:
            os.close(fd)
        self.assertEqual(removed[-1], "manifest.json")

    def snapshot_files(self):
        root = os.path.join(self.restic.root, self.restic.snaps[-1]["id"])
        return sorted(os.path.relpath(os.path.join(r, f), root).replace(self.tmp.lstrip("/") + "/", "") for r, _d, fs in os.walk(root) for f in fs)

    # G-W: a warn-tagged raw night stays warn after a later complete night (its tags are never rewritten).
    def test_gw_raw_night_stays_warn_after_a_clean_night(self):
        os.makedirs(os.path.join(self.home, "work"))
        bad = os.path.join(self.home, "work", "bad.db")
        with open(bad, "wb") as handle:
            handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xff" * 4000)
        self.assertEqual(self.night(), 0)
        first = self.restic.snaps[-1]
        self.assertEqual(sorted(first["tags"]), sorted(["nightly", "warn", "complete"]))
        os.unlink(bad)
        self.assertEqual(self.night(), 0)
        self.assertEqual(sorted(self.restic.snaps[-1]["tags"]), ["complete", "nightly"])
        self.assertIn("warn", first["tags"])
        retags = [c for c in self.restic.calls if c[1] == "tag" and first["id"] in c]
        self.assertEqual([c[2:4] for c in retags], [["--add", "complete"]])

    # N3-home: raw night, then clean night: the heartbeat carries the clean night's at with no names and count 0.
    def test_n3_clean_night_reports_none_raw_for_its_counted_complete(self):
        os.makedirs(os.path.join(self.home, "work"))
        bad = os.path.join(self.home, "work", "bad.db")
        with open(bad, "wb") as handle:
            handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xff" * 4000)
        self.assertEqual(self.night(), 0)
        health = ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        first = self.record("-verified")
        self.assertEqual(health.get("backupRawFallback"), {"at": first["at"], "dbs": ["work/bad.db"], "count": 1})
        os.unlink(bad)
        self.assertEqual(self.night(), 0)
        second = self.record("-verified")
        health = ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertEqual(health.get("backupRawFallback"), {"at": second["at"], "dbs": [], "count": 0})
        self.assertEqual((health.get("lastBackupAt"), health.get("lastBackupSnapshot"), health.get("backupReadBack")),
                         (second["at"], second["snapshot"], True))


class BkRo2(NightFixture):
    """BKRO2 (MC63 ruling, one rule: root never runs SQLite on a home-written file). Astra 1: every database under home with a side
    file is checked before restic in the home user's child, so a rollback-mode workspace database beside a hot journal fails the night
    closed (no restic call). Astra 2: the read of a healthy, active WAL messages.db opens its -wal and -shm only as the home user."""

    def rollback_workspace(self):
        db = os.path.join(self.home, "workspace.db")
        hot_journal(db)
        self.assertFalse(mb.is_wal_database(db))
        self.assertTrue(os.path.exists(db + "-journal"))
        return db

    # Witness 1: a rollback-mode home/workspace.db with a hot journal: root never opens it with SQLite, and the live files are unchanged.
    # FLIP (ARB-BKRO, MC63 2026-11-30, BkRo4 R3/excluded): "Every other database (connected-app-ledger.db included) is stored best-effort: a staged copy when the home child makes one, else raw live files. No other database ever makes a night complete, partial or failed." It is read raw with its
    # journal, and the night is complete.
    def test_w1_a_rollback_workspace_database_beside_a_hot_journal_is_stored_raw(self):
        db = self.rollback_workspace()
        before = [read_or_none(db + s) for s in ("", "-journal")]
        self.assertEqual(self.night(), 0, self.stderr)
        snap = self.restic.snaps[-1]
        self.assertIn("complete", snap["tags"])
        stored = os.path.join(self.restic.root, snap["id"], self.source.lstrip("/"), "home")
        self.assertEqual(sorted(n for n in os.listdir(stored) if n.startswith("workspace.db")), ["workspace.db", "workspace.db-journal"])
        self.assertEqual([read_or_none(db + s) for s in ("", "-journal")], before, "a live file changed")
        self.assertEqual(sorted(os.listdir(self.source)), ["home"], "a stage or read folder was left behind")
        # The home opens it (its own uid rolls the journal back): the next night backs it up.
        conn = sqlite3.connect(db)
        conn.execute("SELECT count(*) FROM t").fetchone()
        conn.close()
        self.assertEqual(self.night(), 0)
        got = rows(os.path.join(self.restic.restore(self.restic.snaps[-1]["id"], os.path.join(self.tmp, "r1")), "home", "workspace.db"))
        self.assertEqual(len(got), 40)

    # Witness 3: the hot journal's trailer names a root-only super-journal: it is intact, and the live files are unchanged.
    def test_w3_a_planted_super_journal_stays_intact(self):
        db = self.rollback_workspace()
        victim = os.path.join(self.tmp, "root-only")
        with open(victim, "w") as handle:
            handle.write("root only")
        os.chmod(victim, 0o600)
        super_journal_trailer(db + "-journal", victim)
        before = [read_or_none(db + s) for s in ("", "-journal", "-wal", "-shm")]
        # FLIP (ARB-BKRO, BkRo4 R3/excluded): the hot database is stored raw and the night is complete (was: left out, partial).
        self.assertEqual(self.night(), 0)
        self.assertEqual(read_or_none(victim), b"root only", "the file named as super-journal was deleted or changed")
        self.assertEqual([read_or_none(db + s) for s in ("", "-journal", "-wal", "-shm")], before, "a live file changed")

    # Witness 2: a healthy, active WAL messages.db (its writer, the home user, holds it open with rows past the checkpoint): the night
    # succeeds with every row, and every open of its -wal or -shm in the nightly's process tree is made by the home user, never root.
    @unittest.skipUnless(os.geteuid() == 0, "needs root: the witness is that root makes no open")
    def test_w2_root_never_opens_the_wal_or_shm_of_an_active_database(self):
        cc = shutil.which("cc") or shutil.which("gcc")
        self.assertIsNotNone(cc, "no C compiler for the open witness")
        shim = os.path.join(self.tmp, "open-log.so")
        with open(shim + ".c", "w") as handle:
            handle.write(OPEN_SHIM)
        subprocess.run([cc, "-shared", "-fPIC", "-O1", "-o", shim, shim + ".c", "-ldl"], check=True)
        log = os.path.join(self.tmp, "opens.log")
        env = {k: v for k, v in os.environ.items() if not k.startswith("BKRO2")}
        env.update(LD_PRELOAD=shim, BKRO2_INNER=self.tmp, BKRO2_LOG=log)
        run = subprocess.run([sys.executable, "-I", "-B", str(HERE / "bkimg11_test.py")], env=env, capture_output=True, text=True)
        live = os.path.join(self.tmp, "inner", "data", "home", "messages.db")
        opens = [line.split(" ", 2) for line in (read_or_none(log) or b"").decode().splitlines()]
        mine = [(int(uid), path) for uid, _, path in opens if path in (live + "-wal", live + "-shm")]
        self.assertEqual([m for m in mine if m[0] == 0], [], "root opened a home-written -wal/-shm: %r" % opens)
        self.assertTrue({path for _, path in mine} == {live + "-wal", live + "-shm"}, "the read opened no -wal/-shm: %r" % opens)
        self.assertTrue(all(uid == HOME_UID for uid, _ in mine))
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("INNER OK rows=12", run.stdout)


class BkRo3(unittest.TestCase):
    """BKRO3 (Astra 2): the home user's child is a fork that never execs, so before the fix it held every descriptor root had open
    (the writable ops lock, the held stage folder). Root holds both here while the child runs; the child must hold only /dev/null and
    the pipe out to root, read from its own /proc/self/fd inside the job (as the home user under root). A job error still reaches
    root's stderr through that pipe."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "data", "home")
        os.makedirs(self.home)
        owned_by_home_user(self.tmp, self.home)
        lock = os.open(os.path.join(self.tmp, "ops.lock"), os.O_RDWR | os.O_CREAT, 0o600)  # murage-data-ops.lock, held as root
        self.addCleanup(os.close, lock)
        stage = os.open(os.path.join(self.tmp, "data"), os.O_RDONLY | os.O_DIRECTORY)  # the held stage folder
        self.addCleanup(os.close, stage)
        os.set_inheritable(lock, True)
        self.held = (lock, stage)

    def test_fd_the_child_holds_only_dev_null_and_the_pipe_to_root(self):
        def job(folder):
            with open(os.path.join(folder, "seen"), "w") as handle:
                fds = mb.open_fds()
                json.dump({"fds": fds, "links": [os.readlink("/proc/self/fd/%d" % n) for n in (0, 1, 2)],
                           "uid": os.geteuid()}, handle)

        def after(fd, uid, code):
            with os.fdopen(os.open("seen", os.O_RDONLY, dir_fd=fd)) as handle:
                return code, json.load(handle)
        code, seen = mb.as_home(self.home, job, after=after)
        self.assertEqual(code, 0)
        # the job's own handle on "seen" is the one descriptor past the keep-list it opened itself
        self.assertEqual([n for n in seen["fds"] if n not in mb.CHILD_FDS], [3], "the child holds root's descriptors: %r" % seen)
        self.assertEqual(seen["fds"][:3], mb.CHILD_FDS)
        self.assertEqual(seen["links"][0], os.devnull)
        # BKRO4: stdout is the report pipe, stderr the error pipe (two pipes to root)
        self.assertTrue(seen["links"][1].startswith("pipe:") and seen["links"][2].startswith("pipe:"), seen)
        if os.geteuid() == 0:
            self.assertEqual(seen["uid"], HOME_UID)

    def test_fd_a_job_error_reaches_roots_stderr_through_the_pipe(self):
        def job(folder):
            raise ValueError("boom")
        out = io.StringIO()
        with redirect_stderr(out):
            code = mb.as_home(self.home, job, label="probe failed")
        self.assertEqual(code, 1)
        self.assertEqual(out.getvalue(), "probe failed: boom\n")
        self.assertEqual(sorted(os.listdir(os.path.dirname(self.home))), ["home"])



def shipping_data_root(source):
    """MC63 R1: the data root as murage-home-launch leaves it (murage-home-launch.py: root, the home group, 01771), not 0711."""
    if os.geteuid() == 0:
        os.chown(source, 0, HOME_UID)
        os.chmod(source, 0o1771)


class BkRo4(NightFixture):
    """BKRO4 (MC63 R1-R3; Astra r2 3, 4, 5; fr-BKRO2 8d). Under root these run on the shipping data root (group-writable, sticky)."""

    def night(self):
        owned_by_home_user(self.tmp, self.home)
        shipping_data_root(self.source)
        err = io.StringIO()
        with redirect_stderr(err):
            code = mb.main(config_path=self.config, excludes=self.excludes, last=self.last, source=self.source,
                           runner=self.restic.run, lock=lambda: FakeLock(), capturer=self.restic.capture)
        self.stderr = err.getvalue()
        return code

    def complete(self):
        return [s for s in self.restic.snaps if "complete" in s["tags"]]

    def snapshot_names(self, snap):
        top = os.path.join(self.restic.root, snap["id"], self.source.lstrip("/"), "home")
        return sorted(os.path.relpath(os.path.join(r, n), top) for r, _, ns in os.walk(top) for n in ns)

    # R1 (Astra 3): the home user renames the run folder away and moves a folder of its own to that name while the child runs. Root's
    # cleanup removes nothing of the home's (under root the rename is refused; under any uid root removes only the folder it made).
    def test_r1_a_rename_swap_of_the_run_folder_deletes_nothing_of_the_homes(self):
        owned_by_home_user(self.tmp, self.home)
        shipping_data_root(self.source)
        victim = os.path.join(self.source, "victim")
        os.mkdir(victim)
        with open(os.path.join(victim, "precious"), "w") as handle:
            handle.write("the home's")
        if os.geteuid() == 0:
            for path in (victim, os.path.join(victim, "precious")):
                os.lchown(path, HOME_UID, HOME_UID)

        def job(folder):
            try:
                os.rename(folder, os.path.join(self.source, "aside"))
                os.rename(victim, folder)
                print("swapped")
            except OSError as error:
                print("refused %s" % error.errno)
        said = []
        code = mb.as_home(self.home, job, report=said) if "report" in mb.as_home.__code__.co_varnames else mb.as_home(self.home, job)
        self.assertEqual(code, 0)
        kept = [os.path.join(top, n) for top, _, ns in os.walk(self.source) for n in ns if n == "precious"]
        self.assertEqual(len(kept), 1, "root deleted the home's file: %r" % said)
        self.assertEqual(pathlib.Path(kept[0]).read_text(), "the home's")
        if os.geteuid() == 0:
            self.assertIn(b"refused 13", b"".join(said), "the home user renamed a name in the run folder's parent")
        for leftover in (os.path.join(self.source, "aside"),):
            shutil.rmtree(leftover, ignore_errors=True)

    def swap_staged(self, how):
        """Wraps the after() of home_copy's as_home: before root reads staged.db, the home user replaces it with a truncated copy."""
        real = mb.as_home

        def wrapped(home, job, *args, **kw):
            after = kw.get("after")
            if after is not None and job.__qualname__.startswith("home_copy"):
                def swapped(fd, uid, code):
                    body = os.open("staged.db", os.O_RDONLY, dir_fd=fd)
                    head = os.read(body, os.fstat(body).st_size // 2)
                    os.close(body)
                    if how == "rename":
                        out = os.open("cut", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
                        os.write(out, head)
                        if os.geteuid() == 0:
                            os.fchown(out, uid, uid)
                        os.close(out)
                        os.rename("cut", "staged.db", src_dir_fd=fd, dst_dir_fd=fd)
                    else:
                        out = os.open("staged.db", os.O_WRONLY, dir_fd=fd)
                        os.ftruncate(out, len(head))
                        os.close(out)
                    return after(fd, uid, code)
                kw["after"] = swapped
            return real(home, job, *args, **kw)
        return mock.patch.object(mb, "as_home", wrapped)

    # R1 (Astra 5): a truncated replacement of staged.db (a new inode, or the same one cut in place) is refused: no complete tag.
    def test_r1_a_truncated_replacement_staged_db_is_refused(self):
        for how in ("rename", "in-place"):
            with self.subTest(how=how):
                with self.swap_staged(how):
                    self.assertNotEqual(self.night(), 0)
                self.assertEqual(self.complete(), [], "a swapped copy was counted complete")
                self.assertIsNone(self.record("-verified"))

    # R2 (Astra 4): a plain file "orders" beside a database "orders-journal" with its own hot journal: the database is found by its
    # header. FLIP (ARB-BKRO, MC63 2026-11-30, BkRo4 R3/excluded): "Every other database (connected-app-ledger.db included) is stored
    # best-effort: a staged copy when the home child makes one, else raw live files." It is read raw and the night is complete.
    def test_r2_a_plain_file_never_hides_a_database_named_like_its_journal(self):
        with open(os.path.join(self.home, "orders"), "w") as handle:
            handle.write("a plain file")
        db = os.path.join(self.home, "orders-journal")
        hot_journal(db)
        self.assertTrue(os.path.exists(db + "-journal"))
        self.assertEqual(self.night(), 0, self.stderr)
        names = self.snapshot_names(self.restic.snaps[-1])
        self.assertIn("orders", names)
        self.assertEqual([n for n in names if n.startswith("orders-journal")], ["orders-journal", "orders-journal-journal"])

    def copy_dies(self, target, how):
        """The home user's copy child of target is killed by a signal, stopped, or raises (ARB-BKRO: probes are gone; the copy child
        is the home user's only SQLite work on a live database)."""
        real = mb.online_backup

        def dying(src, dest, readonly=False):
            if os.path.basename(src) == target:
                if how == "signal":
                    os.kill(os.getpid(), 9)
                if how == "stop":
                    os.kill(os.getpid(), 19)
                raise RuntimeError("copy broke")
            return real(src, dest, readonly)
        return mock.patch.object(mb, "online_backup", dying)

    # R2 / ARB-BKRO L2 (was: the probe): the copy child of messages.db killed by a signal, or stopped and killed at its deadline, fails
    # the night: no restic backup, no complete.
    def test_l2_a_copy_child_killed_by_a_signal_fails_the_night(self):
        crash_writer(os.path.join(self.home, "messages.db"), 2)
        self.assertTrue(os.path.exists(os.path.join(self.home, "messages.db-wal")))
        for how, deadline in [("signal", None), ("stop", 2)]:
            with self.subTest(how=how):
                self.restic.calls.clear()
                with self.copy_dies("messages.db", how), mock.patch.object(mb, "COPY_TIMEOUT", deadline or 300):
                    self.assertEqual(self.night(), 1)
                self.assertFalse([c for c in self.restic.calls if c[1] == "backup"], "restic ran after a failed copy")
                self.assertEqual(self.complete(), [])

    # ARB-BKRO FIX-1 (b) (was: a probe that exits 1 is hot): "any staging error, NeedsRecovery included, for rel != "messages.db" gives
    # raw.add(rel)": the database is stored raw and named, the night complete with the warn tag.
    def test_fix1b_a_failed_copy_of_another_database_stores_it_raw(self):
        db = os.path.join(self.home, "workspace.db")
        crash_writer(db, 4)
        with self.copy_dies("workspace.db", "raise"):
            self.assertEqual(self.night(), 0, self.stderr)
        self.assertEqual(sorted(self.restic.snaps[-1]["tags"]), ["complete", "nightly", "warn"])
        self.assertEqual(self.record("-attempt")["raw"], ["workspace.db"])
        self.assertIn("workspace.db", self.snapshot_names(self.restic.snaps[-1]))

    # R2: a rollback database whose writer dies while restic reads it. FLIP (ARB-BKRO, BkRo4 "late hot => partial"): "Probes, the
    # post-restic recheck, `excluded` and their retention go." It is stored raw and the night is complete.
    def test_r2_a_writer_crashing_during_the_restic_read_is_stored_raw(self):
        db = os.path.join(self.home, "late.db")
        conn = sqlite3.connect(db, isolation_level=None)
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)")
        for i in range(40):
            conn.execute("INSERT INTO t (body) VALUES (?)", ("committed%d" % i + "x" * 2000,))
        conn.close()
        self.restic.during_backup = lambda: hot_journal(db)
        self.assertEqual(self.night(), 0, self.stderr)
        self.assertEqual(len(self.complete()), 1)
        self.assertIn("late.db", self.snapshot_names(self.restic.snaps[-1]))

    # R3 / fr-BKRO2 8d. FLIP (ARB-BKRO, BkRo4 R3/excluded): "No other database ever makes a night complete, partial or failed" and
    # "Restore retention to base 2c9d49996d". An unknown hot database is stored raw with its journal, the night is complete, its stamp
    # moves, messages.db restores from it, and retention is base's. A hot messages.db still fails closed with no restic backup.
    def test_r3_an_unknown_hot_database_is_stored_raw_and_the_night_is_complete(self):
        self.assertEqual(self.night(), 0)
        verified = self.record("-verified")
        db = os.path.join(self.home, "workspace.db")
        hot_journal(db)
        self.assertEqual(self.night(), 0, self.stderr)
        snap = self.restic.snaps[-1]
        self.assertIn("complete", snap["tags"])
        self.assertEqual([n for n in self.snapshot_names(snap) if n.startswith("workspace.db")], ["workspace.db", "workspace.db-journal"])
        self.assertNotEqual(self.record("-verified")["snapshot"], verified["snapshot"], "the verified stamp did not move")
        target = os.path.join(self.tmp, "r3")
        restored = self.restic.restore(snap["id"], target)
        mc.place_database_snapshot(restored)
        self.assertEqual(len(rows(os.path.join(restored, "home", "messages.db"))), 3)
        # FLIP (BKRO7, MC63 ruling): failed nights age out under the same nightly retention, so their forget runs between base's two.
        forgets = [c for c in self.restic.calls if c[1] == "forget"][-3:]
        self.assertEqual([c[2:6] for c in forgets], [["--tag", "partial", "--keep-last", "1"], ["--tag", "nightly", "--keep-tag", "complete"],
                                                     ["--tag", "nightly,complete", "--prune", "--keep-daily"]])
        # a hot messages.db: closed, no restic backup
        self.restic.calls.clear()
        hot_journal(os.path.join(self.tmp, "m.db"))
        for suffix in ("", "-journal"):
            shutil.copy(os.path.join(self.tmp, "m.db" + suffix), os.path.join(self.home, "messages.db" + suffix))
        for suffix in ("-wal", "-shm"):
            if os.path.exists(os.path.join(self.home, "messages.db" + suffix)):
                os.unlink(os.path.join(self.home, "messages.db" + suffix))
        self.assertEqual(self.night(), 1)
        self.assertFalse([c for c in self.restic.calls if c[1] == "backup"])


class BkRo5(NightFixture):
    """ARB-BKRO FINAL RULING (MC63, 2026-11-30), ONE RULE: a snapshot is complete only when restic exits 0 and it holds messages.db,
    copied with the online backup API by the home uid, then integrity-checked in root-owned storage; no live messages.db is also
    allowed. Every other database is stored best-effort (staged, else raw) and never makes a night complete, partial or failed."""

    night = BkRo4.night
    complete = BkRo4.complete
    snapshot_names = BkRo4.snapshot_names

    def live_writer(self, db):
        """The home user's writer of db (WAL, rows past the checkpoint), holding it open until stdin closes."""
        owned_by_home_user(self.tmp, self.home)
        shipping_data_root(self.source)
        as_user = dict(user=HOME_UID, group=HOME_UID, extra_groups=[]) if os.geteuid() == 0 else {}
        writer = subprocess.Popen([sys.executable, "-I", "-c", ACTIVE_WRITER, db], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True, **as_user)
        self.addCleanup(writer.wait)
        self.addCleanup(writer.stdin.close)
        self.assertEqual(writer.stdout.readline().strip(), "ready")

    # W1a: a hot rollback workspace/app.db and an unstageable WAL notes/cache.db beside a live messages.db: the night is complete with
    # the warn tag, both are stored raw (app.db with its -journal), messages.db restores every row, the record fits and names the raw.
    def test_w1a_other_databases_never_make_a_night_partial(self):
        app = os.path.join(self.home, "workspace", "app.db")
        os.makedirs(os.path.dirname(app))
        hot_journal(app)
        cache = os.path.join(self.home, "notes", "cache.db")
        os.makedirs(os.path.dirname(cache))
        with open(cache, "wb") as handle:
            handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xff" * 4000)
        self.live_writer(os.path.join(self.home, "messages.db"))
        self.assertEqual(self.night(), 0, self.stderr)
        snap = self.restic.snaps[-1]
        self.assertEqual(sorted(snap["tags"]), ["complete", "nightly", "warn"])
        names = self.snapshot_names(snap)
        self.assertIn("workspace/app.db", names)
        self.assertIn("workspace/app.db-journal", names)
        self.assertEqual(len(rows(os.path.join(self.restore_newest(), "home", "messages.db"))), 15)
        body = pathlib.Path(self.last + "-attempt").read_bytes()
        self.assertLessEqual(len(body), 256)
        self.assertIn("notes/cache.db", json.loads(body).get("raw", []))
        health = ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertIn("notes/cache.db", (health.get("backupRawFallback") or {}).get("dbs", []))

    # W1b (A3): messages.db is absent at staging and made (rollback mode, 3 rows) just before restic reads: never complete, the stamp
    # stays, and (c) its live file is read raw into the snapshot left behind (live files are excluded only for a staged database).
    def test_w1b_a_messages_db_made_after_staging_is_never_complete(self):
        with open(os.path.join(self.home, "notes.txt"), "w") as handle:
            handle.write("a file of the home")  # restic reads more than the stage's own list
        self.assertEqual(self.night(), 0, self.stderr)
        stamp, counted = read_or_none(self.last), len(self.complete())
        db = os.path.join(self.home, "messages.db")
        for suffix in ("", "-wal", "-shm", "-journal"):
            if os.path.lexists(db + suffix):
                os.unlink(db + suffix)

        def late():
            conn = sqlite3.connect(db, isolation_level=None)
            conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)")
            for i in range(3):
                conn.execute("INSERT INTO t (body) VALUES (?)", ("late%d" % i,))
            conn.close()
        self.restic.during_backup = late
        self.assertEqual(self.night(), 1, self.stderr)
        self.assertNotIn("complete", self.restic.snaps[-1]["tags"])
        self.assertEqual(len(self.complete()), counted)
        self.assertEqual(read_or_none(self.last), stamp, "backup-last moved")
        self.assertIn("messages.db", self.snapshot_names(self.restic.snaps[-1]))

    # W1c: a hot messages.db is still refused, with no restic backup.
    def test_w1c_a_hot_messages_db_is_refused_with_no_restic_backup(self):
        db = os.path.join(self.home, "messages.db")
        for suffix in ("", "-wal", "-shm"):
            if os.path.lexists(db + suffix):
                os.unlink(db + suffix)
        hot_journal(db)
        self.restic.calls.clear()
        self.assertEqual(self.night(), 1)
        self.assertFalse([c for c in self.restic.calls if c[1] == "backup"], "restic ran beside a hot messages.db")
        self.assertIn("backup refused: %s (messages.db)" % mb.NEEDS_RECOVERY, self.stderr)
        self.assertEqual(self.complete(), [])

    # W2 (A1): the home cuts staged.db right after online_backup's integrity check in its child (Astra's timing), or after its child
    # exited, before root reads it. Root's own copy (root, 0444, in a root 0711 folder) is what the second home job checks, so the cut
    # copy is refused: no complete tag.
    def test_w2_a_staged_db_cut_after_the_childs_check_is_never_complete(self):
        real_backup, real_as_home = mb.online_backup, mb.as_home

        def cut(path):
            with open(path, "r+b") as handle:
                handle.truncate(os.path.getsize(path) // 2)

        def in_child(src, dest, readonly=False):
            real_backup(src, dest, readonly)
            if os.path.basename(src) == "messages.db":
                cut(dest)

        def spy(when, seen):
            def wrapped(home, job, *args, **kw):
                after = kw.get("after")
                if when == "after-exit" and after is not None and job.__qualname__.startswith("home_copy"):
                    def late(fd, uid, code):
                        if os.path.exists("/proc/self/fd/%d/staged.db" % fd):
                            cut("/proc/self/fd/%d/staged.db" % fd)
                        return after(fd, uid, code)
                    kw["after"] = late
                if job.__qualname__.startswith("home_copy") and "check" in job.__qualname__:
                    for copy in pathlib.Path(self.tmp).glob(mb.SCRATCH_PREFIX + "*/*.db"):
                        info, parent = os.lstat(copy), os.lstat(copy.parent)
                        seen.append((info.st_uid, stat_mode(info), parent.st_uid, stat_mode(parent)))
                return real_as_home(home, job, *args, **kw)
            return wrapped
        uid = os.geteuid()
        for when in ("in-child", "after-exit"):
            with self.subTest(when=when):
                seen = []
                backup = in_child if when == "in-child" else real_backup
                with mock.patch.object(mb, "online_backup", backup), mock.patch.object(mb, "as_home", spy(when, seen)):
                    self.assertEqual(self.night(), 1, self.stderr)
                self.assertEqual(self.complete(), [], "a cut copy was counted complete")
                self.assertIsNone(self.record("-verified"))
                self.assertEqual(seen, [(uid, 0o444, uid, 0o711)], "the second job did not check root's copy")

    # L2: a .murage-homework the home planted (a folder of its own; a link for a non-root run) fails the night closed and is left as
    # it is, like a planted .murage-backup.
    def test_l2_a_planted_homework_folder_fails_the_night_closed(self):
        owned_by_home_user(self.tmp, self.home)
        shipping_data_root(self.source)
        work = os.path.join(self.source, mb.HOME_WORK)
        if os.geteuid() == 0:
            os.mkdir(work)
            os.lchown(work, HOME_UID, HOME_UID)
        else:
            os.symlink(self.tmp, work)
        self.restic.calls.clear()
        self.assertEqual(self.night(), 1)
        self.assertFalse([c for c in self.restic.calls if c[1] == "backup"])
        self.assertEqual(self.complete(), [])
        self.assertEqual(self.record("-attempt")["exit"], 1)
        self.assertTrue(os.path.lexists(work))

    # W3 (BKRO9, MAIN check of FIX-2): root's checked copy sits in a 0711 folder of the listable /var/lib, so its name must not be
    # guessable. While the check job holds the copy open, another local uid (not the home uid) finds the folder by listing the state
    # dir's parent, but cannot list it (EACCES), cannot open the old fixed name staged.db in it, and reads nothing of the copy's name
    # from /proc (cmdline, environ, comm, stat, status, maps, cwd, root, exe, fd) of any process, the check job included.
    @unittest.skipUnless(os.geteuid() == 0, "needs root: the probe runs as another uid")
    def test_w3_another_uid_cannot_find_or_open_roots_checked_copy(self):
        real_as_home = mb.as_home
        signal = os.path.join(self.tmp, "signal")
        seen = []

        def spy(home, job, *args, **kw):
            if not (job.__qualname__.startswith("home_copy") and "check" in job.__qualname__):
                return real_as_home(home, job, *args, **kw)
            os.chmod(self.tmp, 0o755)  # the state dir's parent as shipped: /var/lib, root 0755
            folder, = pathlib.Path(self.tmp).glob(mb.SCRATCH_PREFIX + "*")
            copy, = (str(path) for path in folder.iterdir())
            seen.append(os.path.basename(copy))
            os.mkdir(signal, 0o777)
            os.chmod(signal, 0o777)

            def held(run):
                conn = sqlite3.connect("file:%s?mode=ro&immutable=1" % copy, uri=True)
                try:
                    conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
                    open(os.path.join(signal, "ready"), "w").close()
                    deadline = time.monotonic() + 60
                    while not os.path.exists(os.path.join(signal, "done")) and time.monotonic() < deadline:
                        time.sleep(0.05)
                finally:
                    conn.close()
                return job(run)
            probe = subprocess.Popen([sys.executable, "-I", "-c", OTHER_UID_PROBE, self.tmp, mb.SCRATCH_PREFIX, signal],
                                     stdout=subprocess.PIPE, text=True, user=OTHER_UID, group=OTHER_UID, extra_groups=[])
            try:
                return real_as_home(home, held, *args, **kw)
            finally:
                seen.append(json.loads(probe.communicate(timeout=120)[0]))
        with mock.patch.object(mb, "as_home", spy):
            self.assertEqual(self.night(), 0, self.stderr)
        self.assertEqual(len(self.complete()), 1)
        names, reports = seen[0::2], seen[1::2]
        self.assertEqual(len(reports), 1, "one staged database, one check job")
        name, report = names[0], reports[0]
        self.assertTrue(report["ready"], "the probe never saw the check job running")
        self.assertTrue(report["found"], "the scratch folder is listable in its parent, as in /var/lib")
        self.assertEqual(report["list"], errno.EACCES, "another uid listed the scratch folder")
        self.assertNotEqual(report["open"], "opened", "another uid opened root's copy by the fixed name staged.db")
        self.assertIn(HOME_UID, report["uids"], "the probe did not see the check job in /proc")
        self.assertRegex(name, r"^[0-9a-f]{32}\.db$", "the copy's name is not 128 random bits")
        self.assertNotIn(name[:-3], report["proc"], "the copy's name leaked through /proc to another uid")


# W3: the probe another local uid runs (argv: the state dir's parent, the scratch prefix, the signal folder). It waits for the check
# job, then reports what it could see; it never learns the copy's name except by a leak.
OTHER_UID = 2002
OTHER_UID_PROBE = ("import errno, json, os, sys, time\n"
                   "top, prefix, signal = sys.argv[1:4]\n"
                   "deadline = time.monotonic() + 60\n"
                   "while not os.path.exists(os.path.join(signal, 'ready')) and time.monotonic() < deadline:\n"
                   "    time.sleep(0.05)\n"
                   "report = {'ready': os.path.exists(os.path.join(signal, 'ready')), 'found': False, 'list': None, 'open': None,\n"
                   "          'uids': [], 'proc': ''}\n"
                   "for entry in os.listdir(top):\n"
                   "    if entry.startswith(prefix):\n"
                   "        report['found'] = True\n"
                   "        folder = os.path.join(top, entry)\n"
                   "        try:\n"
                   "            report['list'] = os.listdir(folder)\n"
                   "        except OSError as error:\n"
                   "            report['list'] = error.errno\n"
                   "        try:\n"
                   "            os.close(os.open(os.path.join(folder, 'staged.db'), os.O_RDONLY))\n"
                   "            report['open'] = 'opened'\n"
                   "        except OSError as error:\n"
                   "            report['open'] = error.errno\n"
                   "text = []\n"
                   "for pid in [p for p in os.listdir('/proc') if p.isdigit()]:\n"
                   "    base = os.path.join('/proc', pid)\n"
                   "    for leaf in ('cmdline', 'environ', 'comm', 'stat', 'status', 'maps'):\n"
                   "        try:\n"
                   "            with open(os.path.join(base, leaf), 'rb') as handle:\n"
                   "                data = handle.read().decode(errors='replace')\n"
                   "        except OSError:\n"
                   "            continue\n"
                   "        text.append(data)\n"
                   "        if leaf == 'status':\n"
                   "            report['uids'] += [int(line.split()[1]) for line in data.splitlines() if line.startswith('Uid:')]\n"
                   "    links = ['cwd', 'root', 'exe']\n"
                   "    try:\n"
                   "        links += ['fd/' + n for n in os.listdir(os.path.join(base, 'fd'))]\n"
                   "    except OSError:\n"
                   "        pass\n"
                   "    for link in links:\n"
                   "        try:\n"
                   "            text.append(os.readlink(os.path.join(base, link)))\n"
                   "        except OSError:\n"
                   "            pass\n"
                   "report['proc'] = '\\n'.join(text)\n"
                   "open(os.path.join(signal, 'done'), 'w').close()\n"
                   "print(json.dumps(report))\n")


def stat_mode(info):
    return info.st_mode & 0o7777


def inner_active_wal_night(base, log):
    """Witness 2's night, in a process with the open-logging shim preloaded. The writer runs as the home user without the shim; the
    log is switched on only for the night itself."""
    case = BkRo2("run")
    case.tmp = os.path.join(base, "inner")
    os.makedirs(case.tmp)
    case.source = os.path.join(case.tmp, "data")
    case.home = os.path.join(case.source, "home")
    os.makedirs(case.home)
    case.config = os.path.join(case.tmp, "backup.json")
    with open(case.config, "w") as handle:
        json.dump({"repository": "/repo", "passwordFile": "/pw"}, handle)
    case.excludes = os.path.join(case.tmp, "excludes.txt")
    shutil.copy(CLOUD_HOME / "backup-excludes.txt", case.excludes)
    case.last = os.path.join(case.tmp, "state", "last")
    os.makedirs(os.path.dirname(case.last))
    case.restic = FakeRestic(os.path.join(case.tmp, "repo"), case.excludes)
    case.restic.source = case.source
    os.chmod(base, 0o711)
    owned_by_home_user(case.tmp, case.home)
    db = os.path.join(case.home, "messages.db")
    clean = {k: v for k, v in os.environ.items() if k not in ("LD_PRELOAD", "BKRO2_OPEN_LOG")}
    writer = subprocess.Popen([sys.executable, "-I", "-c", ACTIVE_WRITER, db], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True, env=clean, user=HOME_UID, group=HOME_UID, extra_groups=[])
    try:
        assert writer.stdout.readline().strip() == "ready"
        assert os.path.getsize(db + "-wal") > 0 and os.path.exists(db + "-shm")
        open(log, "w").close()
        os.chmod(log, 0o666)
        os.environ["BKRO2_OPEN_LOG"] = log
        try:
            code = case.night()
        finally:
            del os.environ["BKRO2_OPEN_LOG"]
        assert code == 0, (code, case.stderr)
        got = rows(os.path.join(case.restore_newest(), "home", "messages.db"))
        print("INNER OK rows=%d" % len(got))
    finally:
        writer.stdin.close()
        writer.wait()


class Restore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.restored = os.path.join(self.tmp, "restored")
        self.stage = os.path.join(self.restored, mc.BACKUP_STAGE_DIR)
        os.makedirs(os.path.join(self.restored, "home"))
        os.makedirs(self.stage)
        conn = sqlite3.connect(os.path.join(self.stage, "messages.db"))
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)")
        conn.commit()
        conn.close()

    def eio(self, target):
        real = os.lstat

        def lstat(path, *a, **kw):
            if os.fspath(path) == target:
                raise OSError(errno.EIO, "Input/output error")
            return real(path, *a, **kw)
        return mock.patch.object(mc.os, "lstat", lstat)

    # A2: a lookup error other than ENOENT on the staged messages.db fails the restore naming it (never read as absent).
    def check_eio(self):
        err = io.StringIO()
        with self.eio(os.path.join(self.stage, "messages.db")), redirect_stderr(err):
            try:
                mc.place_database_snapshot(self.restored)
            except ValueError:
                self.assertIn("messages.db", err.getvalue())
                return
        self.fail("an EIO on the staged messages.db was read as absent")

    def test_a2_eio_on_staged_messages_db_fails_closed(self):
        self.check_eio()

    def test_a2_eio_on_staged_messages_db_fails_closed_with_a_list(self):
        with open(os.path.join(self.stage, "manifest.json"), "w") as handle:
            handle.write('{"databases": ["messages.db"]}')
        self.check_eio()

    # A2: the sign-in carry never creates a replacement messages.db when the stage had one.
    def test_a2_carry_never_creates_a_replacement(self):
        current = os.path.join(self.tmp, "current.db")
        conn = sqlite3.connect(current)
        conn.execute("CREATE TABLE cloud_meta (k TEXT)")
        conn.commit()
        conn.close()
        missing = os.path.join(self.restored, "home", "messages.db")
        try:
            with redirect_stderr(io.StringIO()):
                mc.carry_auth_state(current, missing, None, may_create=False)
        except ValueError:
            self.assertFalse(os.path.exists(missing))
            return
        except TypeError:
            self.fail("the carry cannot be told the stage had messages.db")
        self.fail("the carry created a replacement messages.db")

    # A1 (restore side): every database the list names is placed, whatever its name; a listed one missing fails the restore.
    def test_a1_listed_database_missing_fails_the_restore(self):
        with open(os.path.join(self.stage, "manifest.json"), "w") as handle:
            handle.write('{"databases": ["messages.db", "home/work/gone.db-wal"]}')
        with redirect_stderr(io.StringIO()), self.assertRaises(ValueError):
            mc.place_database_snapshot(self.restored)


class RawRecord(unittest.TestCase):
    # N2: a raw path too long for the 256-byte record is still counted, and shorter names after it are still named.
    def test_n2_unnamed_raw_is_counted(self):
        long_name = "a/" + "x" * 230 + ".db"
        record = mb.raw_warning({"exit": 0, "at": 1700000000000, "partial": None}, {long_name, "b/short.db"})
        self.assertLessEqual(len(json.dumps(record).encode()), mb.ATTEMPT_MAX)
        self.assertEqual(record["rawCount"], 2)
        self.assertEqual(record["raw"], ["b/short.db"])
        self.assertEqual(record.get("rawUnnamed"), 1)


if __name__ == "__main__" and os.environ.get("BKRO2_INNER"):
    inner_active_wal_night(os.environ["BKRO2_INNER"], os.environ["BKRO2_LOG"])
    sys.exit(0)

if __name__ == "__main__":
    unittest.main()
