#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
# ROUND 12 witnesses for murage-backup and murage-commands (owner: fix/bkimg-r1 home image lane; consumer: MC63). Astra BKIMG11BR 1-5
# and Fable BKIMG11BR 1. Fixtures (the fake restic over a folder of snapshot copies, the crashed WAL writer) come from bkimg11_test.
import datetime
import errno
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import sqlite3
import stat
import sys
import tempfile
import unittest
import uuid
from contextlib import redirect_stderr
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import bkimg11_test as r11  # noqa: E402

mb, mc = r11.mb, r11.mc


def sqlite_db(path, body="row"):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)")
    conn.execute("INSERT INTO t (body) VALUES (?)", (body,))
    conn.commit()
    conn.close()


class Restore(unittest.TestCase):
    def setUp(self):
        r11.Restore.setUp(self)

    def manifest(self, names):
        with open(os.path.join(self.stage, "manifest.json"), "w") as handle:
            json.dump({"databases": names}, handle)

    def test_manifest_writes_all_bytes_before_publish(self):
        names = ["home/%04d.db" % i for i in range(600)]
        fd = os.open(self.stage, os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        write = os.write
        with mock.patch.object(os, "write", lambda out, data: write(out, data[:4096])):
            mb.write_manifest(fd, names, "stage")
        self.assertEqual(mc.stage_manifest(self.stage), names)
        with mock.patch.object(os, "write", return_value=0), self.assertRaises(OSError):
            mb.write_manifest(fd, [], "stage")
        self.assertEqual(mc.stage_manifest(self.stage), names)

    def test_manifest_over_reader_limit_never_published(self):
        fd = os.open(self.stage, os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        mb.write_manifest(fd, ["messages.db"], "stage")
        names = ["home/" + ("x" * 248 + "/") * 3 + str(i) for i in range(1400)]
        with self.assertRaises(OSError):
            mb.write_manifest(fd, names, "stage")
        self.assertEqual(mc.stage_manifest(self.stage), ["messages.db"])

    # Astra 1: a database named like a side file (messages.db-shm) is a database when the list says so; placing messages.db after it
    # never unlinks it.
    def test_a1_restore_never_unlinks_a_database_it_placed(self):
        sqlite_db(os.path.join(self.stage, "home", "messages.db-shm"), "shm-named")
        self.manifest(["messages.db", "home/messages.db-shm"])
        with redirect_stderr(io.StringIO()):
            placed = mc.place_database_snapshot(self.restored)
        self.assertEqual(sorted(placed), ["home/messages.db-shm", "messages.db"])
        got = os.path.join(self.restored, "home", "messages.db-shm")
        self.assertTrue(os.path.isfile(got), "the placed database messages.db-shm was unlinked")
        self.assertEqual(r11.rows(got), ["shm-named"])

    # Astra 2: an older stage (no list): EIO on .murage-backup/home fails the restore, never read as absent.
    def test_a2_legacy_eio_on_stage_home_fails_closed(self):
        sqlite_db(os.path.join(self.stage, "home", "work", "orders.db"))
        err = io.StringIO()
        with r11.Restore.eio(self, os.path.join(self.stage, "home")), redirect_stderr(err):
            try:
                placed = mc.place_database_snapshot(self.restored)
            except ValueError:
                return
        self.fail("an EIO on .murage-backup/home was read as absent: placed %r" % placed)

    # Astra 5: the list's source path never goes through a link in the stage: a database outside the stage is never moved in.
    def test_a5_listed_source_under_a_linked_stage_folder_is_refused(self):
        outside = os.path.join(self.tmp, "elsewhere")
        sqlite_db(os.path.join(outside, "orders.db"), "not the backup's")
        os.makedirs(os.path.join(self.stage, "home"))
        os.symlink(outside, os.path.join(self.stage, "home", "work"))
        self.manifest(["messages.db", "home/work/orders.db"])
        with redirect_stderr(io.StringIO()):
            try:
                mc.place_database_snapshot(self.restored)
            except ValueError:
                pass
        self.assertTrue(os.path.isfile(os.path.join(outside, "orders.db")), "a database outside the stage was moved into the home")
        self.assertFalse(os.path.lexists(os.path.join(self.restored, "home", "work", "orders.db")))

    # Astra 5: the stage folder itself a link: nothing behind it is placed.
    def test_a5_linked_stage_is_refused(self):
        outside = os.path.join(self.tmp, "elsewhere")
        os.rename(self.stage, outside)
        os.symlink(outside, self.stage)
        with open(os.path.join(outside, "manifest.json"), "w") as handle:
            json.dump({"databases": ["messages.db"]}, handle)
        with redirect_stderr(io.StringIO()):
            try:
                mc.place_database_snapshot(self.restored)
            except ValueError:
                pass
        self.assertTrue(os.path.isfile(os.path.join(outside, "messages.db")), "a database behind a linked stage was moved")


class GrokNotes(unittest.TestCase):
    """GROK-BKIMG11B guards (both hold on 8c607d2dd0 too: guards, not fixes)."""

    # Grok L1: an older stage (no list) holding a -wal that is a link (or anything not a regular file) fails the restore; nothing
    # behind the link is placed.
    def test_l1_legacy_side_file_link_fails_the_restore(self):
        r11.Restore.setUp(self)
        outside = os.path.join(self.tmp, "elsewhere.db")
        sqlite_db(outside, "not the backup's")
        sqlite_db(os.path.join(self.stage, "home", "work", "orders.db"))
        os.symlink(outside, os.path.join(self.stage, "home", "work", "orders.db-wal"))
        with redirect_stderr(io.StringIO()), self.assertRaises(ValueError):
            mc.place_database_snapshot(self.restored)
        self.assertTrue(os.path.isfile(outside))
        self.assertFalse(os.path.lexists(os.path.join(self.restored, "home", "work", "orders.db-wal")))

    # Grok M1: a complete night that stored a database raw stamps its attempt record with the verified record's own at, so the
    # heartbeat keeps the names with the counted night (murage-control matches the two at values exactly).
    def test_m1_raw_complete_night_attempt_and_verified_share_at(self):
        r11.Night.setUp(self)
        os.makedirs(os.path.join(self.home, "work"))
        with open(os.path.join(self.home, "work", "bad.db"), "wb") as handle:
            handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xff" * 4000)
        clock = iter(range(1_900_000_000, 1_900_001_000))
        with mock.patch.object(mb.time, "time", lambda: next(clock)):
            self.assertEqual(r11.Night.night(self), 0)
        verified = r11.Night.record(self, "-verified")
        self.assertEqual(r11.Night.record(self, "-attempt")["at"], verified["at"])
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertEqual(health.get("backupRawFallback"), {"at": verified["at"], "dbs": ["work/bad.db"], "count": 1})


    # Fable 5 / Grok M1 (FR-BKIMG11BR note 5): a counted raw night at T, then a failed night that stored nothing raw (its attempt record
    # replaces the raw one): the heartbeat still names the databases of the counted night, until a verified clean night reports none.
    def test_f5_failed_night_keeps_the_counted_raw_names(self):
        r11.Night.setUp(self)
        os.makedirs(os.path.join(self.home, "work"))
        bad = os.path.join(self.home, "work", "bad.db")
        with open(bad, "wb") as handle:
            handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xff" * 4000)
        self.assertEqual(r11.Night.night(self), 0)
        first = r11.Night.record(self, "-verified")
        os.unlink(bad)
        real = self.restic.capture
        with mock.patch.object(self.restic, "capture", lambda args, env: (1, b"") if args[1] == "backup" else real(args, env)):
            self.assertNotEqual(r11.Night.night(self), 0)
        self.assertNotEqual(r11.Night.record(self, "-attempt").get("warn"), "raw_fallback")
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertIn("backupPartial", health)
        self.assertEqual(health.get("backupRawFallback"), {"at": first["at"], "dbs": ["work/bad.db"], "count": 1})
        self.assertEqual(r11.Night.night(self), 0)
        clean = r11.Night.record(self, "-verified")
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertEqual(health.get("backupRawFallback"), {"at": clean["at"], "dbs": [], "count": 0})

    # Fable 5 guard: the names ride in the counted record only as far as it stays readable in the heartbeat's 256 bytes, also once a
    # later run marks it gone; the count stays whole and the stamp and id are still reported. The fourth name fits only without the
    # room "gone" takes.
    def test_f5_counted_record_with_many_raw_names_stays_readable(self):
        r11.Night.setUp(self)
        for n in range(12):
            os.makedirs(os.path.join(self.home, "w%02d" % n))
            name = ("a-long-database-name-%02d.db" if n < 3 else "db-name-%02d.db") % n
            with open(os.path.join(self.home, "w%02d" % n, name), "wb") as handle:
                handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xff" * 4000)
        self.assertEqual(r11.Night.night(self), 0)
        with open(self.last + "-verified", "rb") as handle:
            body = handle.read()
        verified = json.loads(body)
        self.assertLessEqual(len(json.dumps(dict(verified, gone=True)).encode()), 256)
        self.assertEqual(verified["rawCount"], 12)
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertEqual((health.get("lastBackupAt"), health.get("lastBackupSnapshot")), (verified["at"], verified["snapshot"]))
        self.assertEqual(health["backupRawFallback"]["count"], 12)
        os.unlink(self.last + "-attempt")
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        names = health["backupRawFallback"]["dbs"]
        self.assertTrue(names and names == sorted(names) and len(names) < 12, names)
        self.assertEqual(health["backupRawFallback"]["count"], 12)

def base_scratch(last):
    """ROUND 13 (Astra 3): what base 8baa56b285 leaves beside the attempt record when a night is killed mid-stage: its scratch folder
    (murage-backup _backup: tempfile.mkdtemp(prefix=".murage-backup-", dir=os.path.dirname(last)), removed only by the finally)."""
    return tempfile.mkdtemp(prefix=".murage-backup-", dir=os.path.dirname(last))


class Night(unittest.TestCase):
    setUp = r11.Night.setUp
    night = r11.Night.night

    def stage(self):
        return os.path.join(self.source, mb.STAGE_DIR)

    def crashed_night(self):
        """A night killed after restic, before it cleared its stage (the finally never ran)."""
        with mock.patch.object(mb, "clear_stage", lambda *a, **k: None):
            self.night()
        self.assertTrue(os.path.isdir(self.stage()))

    # Astra 3: a file name is no proof the backup made a folder: a root folder with manifest.json renamed to the stage is untouched.
    def test_a3_a_folder_with_a_manifest_renamed_in_is_untouched(self):
        self.assertEqual(self.night(), 0)
        os.makedirs(self.stage(), mode=0o700)
        for name, body in (("manifest.json", '{"databases": []}'), ("archive.db", "root data")):
            with open(os.path.join(self.stage(), name), "w") as handle:
                handle.write(body)
        self.assertNotEqual(self.night(), 0)
        self.assertEqual(pathlib.Path(self.stage(), "archive.db").read_text(), "root data")

    # Astra 3: the same proof after a crashed night of this image: its own leftover is cleared and the night completes.
    def test_a3_a_crashed_night_of_this_image_is_cleared(self):
        self.crashed_night()
        self.assertEqual(self.night(), 0)
        self.assertFalse(os.path.lexists(self.stage()))

    # Astra 3: this image's leftover swapped for another folder with a manifest (same name, other inode): untouched.
    def test_a3_a_crashed_stage_swapped_for_another_folder_is_untouched(self):
        self.crashed_night()
        os.rename(self.stage(), os.path.join(self.tmp, "aside"))
        os.makedirs(self.stage(), mode=0o700)
        for name in ("manifest.json", "archive.db"):
            with open(os.path.join(self.stage(), name), "w") as handle:
                handle.write("root data")
        self.assertNotEqual(self.night(), 0)
        self.assertEqual(pathlib.Path(self.stage(), "archive.db").read_text(), "root data")

    # Astra 4: a mounted data volume with nothing on it: a snapshot holding only the stage's list is never a complete night.
    def test_a4_manifest_only_snapshot_is_never_complete(self):
        for entry in os.listdir(self.source):
            r11.shutil.rmtree(os.path.join(self.source, entry))
        code = self.night()
        self.assertNotEqual(code, 0)
        self.assertFalse(any(c[1] == "forget" for c in self.restic.calls), "retention ran after a manifest-only snapshot")
        self.assertFalse(any("complete" in s["tags"] for s in self.restic.snaps))

    # Fable 1 (upgrade hole): a base-image night killed mid-stage leaves a root-owned stage with no list (messages.db and home/ copies
    # only). The new image recognises that shape, clears it and backs up; it never fails every night for ever.
    def test_f1_pre_r11_leftover_is_cleared(self):
        os.makedirs(os.path.join(self.stage(), "home", "work"), mode=0o700)
        os.chmod(self.stage(), 0o700)
        os.chmod(os.path.join(self.stage(), "home"), 0o700)
        sqlite_db(os.path.join(self.stage(), "messages.db"), "stale")
        sqlite_db(os.path.join(self.stage(), "home", "work", "x.db"), "stale")
        with open(os.path.join(self.stage(), "home", "work", "y.db"), "wb") as handle:
            handle.write(b"SQLit")  # a copy cut short by the kill
        base_scratch(self.last)  # ROUND 13 (Astra 3): with the marker the base night left beside the attempt record
        self.assertEqual(self.night(), 0, self.stderr)
        self.assertFalse(os.path.lexists(self.stage()))

    # Fable 1 guard: a folder that is not that shape (a file that is no database copy) is still untouched.
    def test_f1_a_folder_not_shaped_like_a_base_stage_is_untouched(self):
        os.makedirs(os.path.join(self.stage(), "home"), mode=0o700)
        os.chmod(self.stage(), 0o700)
        sqlite_db(os.path.join(self.stage(), "messages.db"), "root data")
        with open(os.path.join(self.stage(), "home", "notes.txt"), "w") as handle:
            handle.write("root data")
        self.assertNotEqual(self.night(), 0)
        self.assertTrue(os.path.isfile(os.path.join(self.stage(), "home", "notes.txt")))
        self.assertEqual(r11.rows(os.path.join(self.stage(), "messages.db")), ["root data"])


class Stat:
    """ROUND 13 (Fable 1): a stat result as after a boot that numbered the device-mapper volume anew: st_dev differs, the rest is the same."""
    def __init__(self, info):
        self._info = info

    def __getattr__(self, name):
        value = getattr(self._info, name)
        return value + 7 if name == "st_dev" else value


class Crash(BaseException):
    """A kill or a power loss: nothing after it runs (no finally clears anything)."""


class Round13(unittest.TestCase):
    """ROUND 13 witnesses: Astra 3 (AREV-BKIMG12BR 3), Fable 1 and 2 (FR-BKIMG12BR 1, 2), and the crash matrix of GAP-CHECK.md."""
    setUp = r11.Night.setUp
    night = r11.Night.night
    record = r11.Night.record
    stage = Night.stage
    crashed_night = Night.crashed_night

    def root_folder(self):
        os.makedirs(self.stage(), mode=0o700)
        os.chmod(self.stage(), 0o700)

    def logged(self, events):
        """os.replace, os.rmdir, os.unlink (by path) and os.fsync, logged with real paths after they ran."""
        real = {name: getattr(os, name) for name in ("replace", "rmdir", "unlink", "fsync")}

        def by_path(name, index):
            def call(*args, **kwargs):
                result = real[name](*args, **kwargs)
                if kwargs.get("dir_fd") is None and kwargs.get("dst_dir_fd") is None:
                    events.append((name, os.path.realpath(args[index])))
                return result
            return call

        def fsync(fd):
            real["fsync"](fd)
            events.append(("fsync", os.readlink("/proc/self/fd/%d" % fd)))
        return [mock.patch.object(os, "replace", by_path("replace", 1)), mock.patch.object(os, "rmdir", by_path("rmdir", 0)),
                mock.patch.object(os, "unlink", by_path("unlink", 0)), mock.patch.object(os, "fsync", fsync)]

    def lose_unsynced_record(self, events):
        """Power loss: a stage record renamed in by the cut night reached the disk only if its folder was synced after the rename."""
        record = os.path.realpath(self.last + mb.STAGE_RECORD)
        folder = os.path.realpath(os.path.dirname(self.last))
        renamed = [i for i, event in enumerate(events) if event == ("replace", record)]
        if os.path.exists(record) and renamed and ("fsync", folder) not in events[renamed[-1] + 1:]:
            os.unlink(record)

    # Astra 3: a root 0700 folder holding one SQLite database named home, renamed to the stage with no record: untouched (base wrote
    # home/ only as a folder), even beside a base marker; the night fails (its attempt record: the control plane pages).
    def test_astra3_a_database_named_home_is_untouched(self):
        self.root_folder()
        base_scratch(self.last)
        sqlite_db(os.path.join(self.stage(), "home"), "root data")
        self.assertNotEqual(self.night(), 0)
        self.assertEqual(r11.rows(os.path.join(self.stage(), "home")), ["root data"])
        self.assertNotEqual(self.record("-attempt")["exit"], 0)

    def test_legacy_or_malformed_swap_holds_recovery_and_backup(self):
        state = os.path.dirname(self.last)
        ctx = {"paths": {"state": state}}
        target = pathlib.Path(mc.swap_record(ctx, "reset1", "undo"))
        target.parent.mkdir()
        good = {"phase": "healthy", "aside": ["home"], "incoming": ["home"]}
        for record in (dict(good, phase="carried"), dict(good, aside=[".."]), dict(good, incoming=["home", "home"]),
                       dict(good, phase="unknown"), dict(good, incoming=["bad\x00name"])):
            target.write_text(json.dumps(record))
            self.assertTrue(mb.swaps_in(state), record)
            with self.assertRaises(ValueError):
                mc.read_swap(ctx, "reset1", "undo")
        target.write_text(json.dumps(good).ljust(1 << 20) + "broken")
        self.assertTrue(mb.swaps_in(state))
        with self.assertRaises(ValueError):
            mc.read_swap(ctx, "reset1", "undo")
        target.write_text(json.dumps(good))
        self.assertFalse(mb.swaps_in(state))

    def test_nightly_never_captures_marker_without_home_after_rollback_crash(self):
        state = os.path.dirname(self.last)
        ctx = {"paths": {"data": self.source, "state": state, "run": self.tmp}, "sleep": lambda s: None}
        lock = os.path.join(self.tmp, "murage-data-ops.lock")
        work = mc.work_dir(ctx, "reset1", "undo")
        previous = os.path.join(work, "previous")
        os.makedirs(previous, mode=0o700)
        mark_machine(previous)
        os.rename(self.home, os.path.join(previous, "home"))
        record = {"phase": "swap", "incoming": [], "aside": [mc.MACHINE_MARKER, "home"]}
        mc.write_private(mc.swap_record(ctx, "reset1", "undo"), record)
        rename = os.rename

        def cut(src, dst, **kw):
            self.assertIsNone(mb.ops_lock_now(lock))
            if dst == self.home:
                raise Crash()
            return rename(src, dst, **kw)

        with mock.patch.object(mc, "stop_writers", return_value=True), mock.patch.object(os, "rename", cut), self.assertRaises(Crash):
            mc.recover_swap(ctx, "reset1", "undo")
        self.assertTrue(os.path.isfile(os.path.join(self.source, mc.MACHINE_MARKER)))
        self.assertFalse(os.path.exists(self.home))
        def nightly():
            return mb.main(self.config, self.excludes, self.last, self.source, self.restic.run,
                           lambda: mb.ops_lock(lock), self.restic.capture)
        self.assertNotEqual(nightly(), 0)
        self.assertFalse(self.restic.snaps)
        with mock.patch.object(mc, "stop_writers", return_value=True), mock.patch.object(mc, "start_home"):
            self.assertEqual(mc.recover_swap(ctx, "reset1", "undo"), "failed")
        self.assertEqual(self.night(), 0, self.stderr)

    def test_disk_pressure_or_unknown_space_holds_interrupted_stage_in_place(self):
        self.root_folder()
        db = pathlib.Path(self.stage(), "messages.db")
        sqlite_db(db, "root data")
        digest = hashlib.sha256(db.read_bytes()).digest()
        for result in (mock.Mock(f_bavail=32767, f_frsize=4096, f_favail=10),
                       mock.Mock(f_bavail=50000, f_frsize=4096, f_favail=0), OSError(errno.EIO, "unknown")):
            with mock.patch.object(os, "statvfs", side_effect=[result]):
                self.assertNotEqual(self.night(), 0)
            self.assertIn("storage", self.stderr)
            self.assertNotIn(self.source, self.stderr)
            self.assertNotEqual(self.record("-attempt")["exit"], 0)
            self.assertEqual(hashlib.sha256(db.read_bytes()).digest(), digest)
            self.assertFalse(self.restic.snaps)
        self.assertEqual(self.night(), 0, self.stderr)

    def test_t11_interrupted_stage_is_preserved_and_nightly_completes(self):
        self.root_folder()
        db = pathlib.Path(self.stage(), "messages.db")
        sqlite_db(db, "root data")
        digest = hashlib.sha256(db.read_bytes()).digest()
        self.assertEqual(self.night(), 0, self.stderr)
        self.assertTrue(any(c[1] == "tag" for c in self.restic.calls))
        moved, = pathlib.Path(self.source, ".murage-reset").glob(".murage-backup-*Z")
        self.assertRegex(moved.name, r"-[0-9]{8}T[0-9]{6}Z$")
        self.assertEqual(hashlib.sha256((moved / db.name).read_bytes()).digest(), digest)
        self.assertEqual(r11.rows(moved / db.name), ["root data"])
        self.assertEqual(self.stderr.splitlines().count("backup: moved %s to %s" % (self.stage(), moved)), 1)

    def test_astra3_messages_db_without_the_base_marker_is_untouched(self):
        self.root_folder()
        sqlite_db(os.path.join(self.stage(), "messages.db"), "root data")
        os.mkdir(os.path.join(self.stage(), "home"), 0o700)
        self.assertNotEqual(self.night(), 0)
        self.assertEqual(r11.rows(os.path.join(self.stage(), "messages.db")), ["root data"])

    # Astra 3: a -journal is nothing base 8baa56b285 writes into its stage: untouched, marker or not.
    def test_astra3_a_journal_in_a_base_shaped_folder_is_untouched(self):
        self.root_folder()
        base_scratch(self.last)
        sqlite_db(os.path.join(self.stage(), "messages.db"), "root data")
        journal = os.path.join(self.stage(), "messages.db-journal")
        with open(journal, "wb") as handle:
            handle.write(r11.mb.JOURNAL_MAGIC + bytes(24))
        self.assertNotEqual(self.night(), 0)
        self.assertTrue(os.path.isfile(journal))

    # Astra 3: a real base leftover (its shape and its marker) is cleared with the marker, and the night completes.
    def test_astra3_a_base_leftover_and_its_marker_are_cleared(self):
        self.root_folder()
        os.makedirs(os.path.join(self.stage(), "home", "work"), mode=0o700)
        for folder in ("home", "home/work"):
            os.chmod(os.path.join(self.stage(), folder), 0o700)
        sqlite_db(os.path.join(self.stage(), "messages.db"), "stale")
        sqlite_db(os.path.join(self.stage(), "home", "work", "x.db"), "stale")
        marker = base_scratch(self.last)
        self.assertEqual(self.night(), 0, self.stderr)
        self.assertFalse(os.path.lexists(self.stage()))
        self.assertFalse(os.path.lexists(marker))

    # Fable 1: this image's leftover after a boot that numbered /data's device anew is still its own: cleared, the night completes.
    def test_fable1_the_same_stage_under_another_device_number_is_recognised(self):
        self.crashed_night()
        real = {name: getattr(os, name) for name in ("stat", "lstat", "fstat")}
        patches = [mock.patch.object(os, name, (lambda f: lambda *a, **k: Stat(f(*a, **k)))(fn)) for name, fn in real.items()]
        for patch in patches:
            patch.start()
        try:
            code = self.night()
        finally:
            for patch in patches:
                patch.stop()
        self.assertEqual(code, 0, self.stderr)
        self.assertFalse(os.path.lexists(self.stage()))

    # Fable 1 guard: the record's token must match the stage's manifest: this image's leftover with another token is untouched.
    def test_fable1_a_stage_whose_token_differs_is_untouched(self):
        self.crashed_night()
        path = os.path.join(self.stage(), mb.MANIFEST)
        body = json.loads(pathlib.Path(path).read_text())
        body["token"] = "0" * 32
        pathlib.Path(path).write_text(json.dumps(body))
        self.assertNotEqual(self.night(), 0)
        self.assertTrue(os.path.isfile(path))

    # Fable 2: a power loss once staging began (the stage holds its manifest): the record is on disk too, so the next night clears
    # the stage and completes.
    def test_fable2_a_power_loss_once_staging_began_keeps_the_record(self):
        events = []

        def cut(*args, **kwargs):
            raise Crash()
        patches = self.logged(events) + [mock.patch.object(mb, "put_staged", cut), mock.patch.object(mb, "clear_stage", lambda *a, **k: None)]
        for patch in patches:
            patch.start()
        try:
            with self.assertRaises(Crash):
                self.night()
        finally:
            for patch in patches:
                patch.stop()
        self.assertTrue(os.path.isfile(os.path.join(self.stage(), mb.MANIFEST)))
        self.lose_unsynced_record(events)
        self.assertEqual(self.night(), 0, self.stderr)
        self.assertFalse(os.path.lexists(self.stage()))

    # Fable 2: the stage record goes only after the stage's removal is synced (its parent folder), on a clean night and when a
    # leftover is cleared.
    def test_fable2_the_record_goes_only_after_the_stage_removal_is_synced(self):
        stage = os.path.realpath(self.stage())
        record = os.path.realpath(self.last + mb.STAGE_RECORD)
        for leftover in (False, True):
            if leftover:
                self.crashed_night()
            events = []
            patches = self.logged(events)
            for patch in patches:
                patch.start()
            try:
                code = self.night()
            finally:
                for patch in patches:
                    patch.stop()
            self.assertEqual(code, 0, self.stderr)
            removed = events.index(("rmdir", stage))
            dropped = events.index(("unlink", record))
            self.assertIn(("fsync", os.path.dirname(stage)), events[removed + 1:dropped], "leftover=%s" % leftover)

    # ROUND 13 crash matrix (GAP-CHECK.md): a night killed at each filesystem call it makes (nothing after the kill runs; restic is
    # its own process and is not cut), the stage record kept only when its folder was synced after its rename (power loss), on a
    # home with no leftover and on one with this image's leftover: the next night always clears the stage and completes.
    def test_crash_matrix_every_call_of_a_night(self):
        names = ("mkdir", "open", "replace", "unlink", "rmdir", "fsync", "write", "fchown", "fchmod")
        real = {name: getattr(os, name) for name in names}
        cut = 0
        for leftover in (False, True):
            k = 0
            while True:
                k += 1
                self.setUp()
                if leftover:
                    self.crashed_night()
                state = {"n": 0, "dead": False, "restic": False}
                events = []

                def wrap(name, f):
                    def call(*args, **kwargs):
                        if state["restic"]:
                            return f(*args, **kwargs)
                        if state["dead"]:
                            raise Crash()
                        state["n"] += 1
                        if state["n"] == k:
                            state["dead"] = True
                            raise Crash()
                        result = f(*args, **kwargs)
                        if name == "replace" and kwargs.get("dst_dir_fd") is None:
                            events.append(("replace", os.path.realpath(args[1])))
                        elif name == "fsync":
                            events.append(("fsync", os.readlink("/proc/self/fd/%d" % args[0])))
                        return result
                    return call

                def outside(f):
                    def call(*args, **kwargs):
                        state["restic"] = True
                        try:
                            return f(*args, **kwargs)
                        finally:
                            state["restic"] = False
                    return call
                run, capture = self.restic.run, self.restic.capture
                self.restic.run, self.restic.capture = outside(run), outside(capture)
                patches = [mock.patch.object(os, name, wrap(name, real[name])) for name in names]
                for patch in patches:
                    patch.start()
                try:
                    code = self.night()
                except Crash:
                    code = None
                finally:
                    for patch in patches:
                        patch.stop()
                    self.restic.run, self.restic.capture = run, capture
                if code is not None:
                    self.assertEqual(code, 0, self.stderr)
                    break
                cut += 1
                self.lose_unsynced_record(events)
                self.assertEqual(self.night(), 0, "leftover=%s killed at call %d: %s" % (leftover, k, self.stderr))
                self.assertFalse(os.path.lexists(self.stage()), "leftover=%s killed at call %d" % (leftover, k))
                self.assertFalse(os.path.lexists(self.last + mb.STAGE_RECORD), "leftover=%s killed at call %d" % (leftover, k))
        print("crash matrix: %d kill points" % cut, file=sys.stderr)


class Round14(unittest.TestCase):
    """ROUND 14 witnesses (AREV-BKIMG13BR 2, Astra 2): a stale stage record never lets own_stage accept an unrelated folder."""
    setUp = r11.Night.setUp
    night = r11.Night.night
    record = r11.Night.record
    stage = Night.stage
    root_folder = Round13.root_folder

    def stale_record(self, token="a" * 32):
        mb.write_stage_record(self.last, os.stat(self.stage()), token)

    # Astra 2: a stale record, an unrelated root folder at the stage path (the record's inode: here the very same folder), its sole
    # entry a manifest.json.tmp without the token (a folder holding a database): preserved, the night fails and pages.
    def test_astra2_a_tmp_folder_without_the_token_is_untouched(self):
        self.root_folder()
        os.makedirs(os.path.join(self.stage(), mb.MANIFEST + ".tmp"), mode=0o700)
        sqlite_db(os.path.join(self.stage(), mb.MANIFEST + ".tmp", "orders.db"), "root data")
        self.stale_record()
        self.assertNotEqual(self.night(), 0)
        self.assertEqual(r11.rows(os.path.join(self.stage(), mb.MANIFEST + ".tmp", "orders.db")), ["root data"])
        self.assertNotEqual(self.record("-attempt")["exit"], 0)

    # Astra 2: the same with a regular file that holds data and no token, and one with another token.
    def test_astra2_a_tmp_file_without_the_token_is_untouched(self):
        for body in ("root data", json.dumps({"databases": [], "token": "b" * 32}), json.dumps({"databases": []})):
            self.setUp()
            self.root_folder()
            path = os.path.join(self.stage(), mb.MANIFEST + ".tmp")
            pathlib.Path(path).write_text(body)
            self.stale_record()
            self.assertNotEqual(self.night(), 0, body)
            self.assertEqual(pathlib.Path(path).read_text(), body)

    # Astra 2: the night's own .tmp carries the token (written before the rename) and is cleared; so is one killed before its first
    # write (empty, nothing lost).
    def test_astra2_a_tmp_with_the_token_or_empty_is_cleared(self):
        for body in (json.dumps({"databases": [], "token": "a" * 32}), ""):
            self.setUp()
            self.root_folder()
            pathlib.Path(self.stage(), mb.MANIFEST + ".tmp").write_text(body)
            self.stale_record()
            self.assertEqual(self.night(), 0, body)
            self.assertFalse(os.path.lexists(self.stage()))

    # Astra 2 (a): a record whose stage is gone (killed after the rmdir) is deleted at once, synced, before anything else; a folder
    # that turns up later is then judged with no record (untouched here: nothing of base's is beside it).
    def test_astra2_a_record_without_a_stage_is_deleted_first(self):
        self.root_folder()
        self.stale_record()
        os.rmdir(self.stage())
        self.assertTrue(mb.clear_leftover(self.stage(), self.last))
        self.assertFalse(os.path.lexists(self.last + mb.STAGE_RECORD))
        self.root_folder()
        pathlib.Path(self.stage(), mb.MANIFEST + ".tmp").write_text("root data")
        self.assertNotEqual(self.night(), 0)
        self.assertEqual(pathlib.Path(self.stage(), mb.MANIFEST + ".tmp").read_text(), "root data")


class Round15(unittest.TestCase):
    """ROUND 15 witnesses (GROK-BKIMG13B guard): a base-shaped stage with a side file, and a raise that is no OSError, both end the
    night with its attempt record, so the heartbeat reports backupPartial (the page)."""
    setUp = r11.Night.setUp
    night = r11.Night.night
    record = r11.Night.record
    stage = Night.stage
    root_folder = Round13.root_folder

    def base_stage(self, side=None):
        self.root_folder()
        base_scratch(self.last)
        sqlite_db(os.path.join(self.stage(), "messages.db"), "root data")
        if side:
            with open(os.path.join(self.stage(), side), "wb") as handle:
                handle.write(bytes(32))

    def partial(self):
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertIn("backupPartial", health)

    # base shape (root 0700, messages.db) plus one side file: the stage is left alone, the night fails, the attempt record is written
    # and the heartbeat reports backupPartial.
    def test_a3_a_side_file_in_a_base_shaped_stage_fails_and_pages(self):
        for side in ("messages.db-journal", "messages.db-wal", "messages.db-shm"):
            self.setUp()
            self.base_stage(side)
            self.assertNotEqual(self.night(), 0, side)
            self.assertEqual(sorted(os.listdir(self.stage())), sorted(["messages.db", side]), side)
            self.assertEqual(r11.rows(os.path.join(self.stage(), "messages.db")), ["root data"], side)
            self.assertNotEqual(self.record("-attempt")["exit"], 0, side)
            self.partial()

    # a raise that is no OSError inside clear_leftover (a KeyError here) still ends with the attempt record and the page.
    def test_a3_a_non_oserror_in_clear_leftover_writes_the_attempt_and_pages(self):
        self.base_stage()
        with mock.patch.object(mb, "base_stage_shape", mock.Mock(side_effect=KeyError("surprise"))):
            with self.assertRaises(KeyError):
                self.night()
        self.assertNotEqual(self.record("-attempt")["exit"], 0)
        self.assertEqual(r11.rows(os.path.join(self.stage(), "messages.db")), ["root data"])
        self.partial()

class Round16(unittest.TestCase):
    """ROUND 16 witnesses (GROK-BKIMG14 Medium, AREV-BKIMG14R 3): a .tmp holding an empty or non-string token is other content; a
    record of a PREVIOUS run never hides this run's failure; an unwritable attempt record is said on stderr."""
    setUp = r11.Night.setUp
    night = r11.Night.night
    record = r11.Night.record
    stage = Night.stage
    root_folder = Round13.root_folder
    stale_record = Round14.stale_record

    # F4: {"token": ""}, a non-string token and a null token are not the empty file: the stage is left alone, the night fails and pages.
    def test_f4_an_empty_or_non_string_token_is_other_content(self):
        for body in ('{"token": ""}', '{"token": 7}', '{"token": null}', '{"token": ["a"]}', '{"token": true}'):
            self.setUp()
            self.root_folder()
            path = os.path.join(self.stage(), mb.MANIFEST + ".tmp")
            pathlib.Path(path).write_text(body)
            self.stale_record()
            self.assertNotEqual(self.night(), 0, body)
            self.assertEqual(pathlib.Path(path).read_text(), body)
            self.assertNotEqual(self.record("-attempt")["exit"], 0, body)

    # A3: a -verified record from the run before (its mtime a moment ago) does not suppress this run's attempt record when the run raises.
    def test_a3_a_record_of_the_previous_run_does_not_hide_this_failure(self):
        for suffix in ("-verified", "-attempt"):
            self.setUp()
            pathlib.Path(self.last + suffix).write_text(json.dumps({"exit": 0, "at": 1}))
            with mock.patch.object(mb, "_main", mock.Mock(side_effect=RuntimeError("boom"))):
                with self.assertRaises(RuntimeError):
                    self.night()
            self.assertEqual(self.record("-attempt")["exit"], 1, suffix)

    # A3: a run that wrote its own record before the raise keeps it (not overwritten by the fallback).
    def test_a3_this_runs_own_record_is_kept(self):
        def own(*args, **kwargs):
            mb.write_json(self.last + "-attempt", {"exit": 5, "at": 1, "partial": None})
            raise RuntimeError("boom")
        with mock.patch.object(mb, "_main", own):
            with self.assertRaises(RuntimeError):
                self.night()
        self.assertEqual(self.record("-attempt")["exit"], 5)

    # A3: when even the attempt record cannot be written, one line goes to stderr and the original failure is the one raised.
    def test_a3_an_unwritable_attempt_record_is_said_and_the_original_raised(self):
        with mock.patch.object(mb, "_main", mock.Mock(side_effect=RuntimeError("boom"))), \
                mock.patch.object(mb, "failed", mock.Mock(side_effect=OSError(errno.EROFS, "read-only"))):
            err = io.StringIO()
            with redirect_stderr(err), self.assertRaises(RuntimeError):
                mb.main(config_path=self.config, excludes=self.excludes, last=self.last, source=self.source,
                        runner=self.restic.run, lock=lambda: r11.FakeLock(), capturer=self.restic.capture)
        self.assertIn("attempt record not written", err.getvalue())

    # GROK-BKIMG14 Low (verified_record): a name that does not fit is left out, a shorter one after it is kept (as raw_warning does),
    # and rawCount stays the full count, so the plane never reads the night as clean and shows the rest as unnamed.
    def test_g14_a_long_name_is_left_out_and_the_count_stays_full(self):
        raw = ["a" * 190, "b" * 190, "c" * 190, "d" * 190, "e" * 190, "z"]
        record = mb.verified_record(1, "snap", raw)
        self.assertEqual(record["rawCount"], 6)
        self.assertIn("z", record["raw"])
        self.assertLess(len(record["raw"]), 6)
        self.assertLessEqual(len(json.dumps(dict(record, gone=True)).encode()), mb.ATTEMPT_MAX)

    # GROK-BKIMG14 Low (murage-control): the heartbeat names at most 16 raw databases; the count is the full rawCount, so names beyond
    # the cap are the plane's "unnamed" rows and the night never reads as clean.
    def test_g14_the_heartbeat_caps_the_names_and_keeps_the_count(self):
        names = ["n%d" % i for i in range(20)]
        pathlib.Path(self.last).write_text("5")
        pathlib.Path(self.last + "-verified").write_text(json.dumps({"at": 5000, "snapshot": "a" * 8, "rawCount": 20, "raw": names}))
        health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
        self.assertEqual(health["backupRawFallback"]["dbs"], names[:16])
        self.assertEqual(health["backupRawFallback"]["count"], 20)

    # AREV-BKIMG16R 1: a stop signal landing right after the rename that publishes this run's attempt (before any bookkeeping) must not
    # let the fallback replace that record with a bare exit-143 one: the exit-3 attempt and its partial snapshot survive unchanged.
    def test_r17_a_stop_between_the_rename_and_the_bookkeeping_keeps_the_attempt(self):
        attempt = self.last + "-attempt"
        written = {"exit": 3, "at": 1, "partial": {"snapshot": "abcd1234", "db": "messages.db"}}
        real = os.replace

        def stopped_after(src, dst, *args, **kwargs):
            real(src, dst, *args, **kwargs)
            if dst == attempt:
                raise SystemExit(143)

        def own(*args, **kwargs):
            mb.write_json(attempt, written)
            raise AssertionError("unreachable")
        with mock.patch.object(mb, "_main", own), mock.patch.object(os, "replace", stopped_after):
            with self.assertRaises(SystemExit):
                self.night()
        self.assertEqual(self.record("-attempt"), written)

    # The same stop before the rename publishes nothing: the claim is withdrawn and the fallback writes the failure.
    def test_r17_a_stop_before_the_rename_still_gets_the_fallback_record(self):
        attempt = self.last + "-attempt"

        def stopped_before(src, dst, *args, **kwargs):
            if dst == attempt:
                raise SystemExit(143)
            return os.rename(src, dst)

        def own(*args, **kwargs):
            mb.write_json(attempt, {"exit": 3, "at": 1, "partial": None})
        with mock.patch.object(mb, "_main", own), mock.patch.object(os, "replace", stopped_before):
            with self.assertRaises(SystemExit):
                self.night()
        self.assertNotIn(attempt, mb.RECORDED)


class Img1024Bk2(unittest.TestCase):
    """IMG1024BK2 Astra 1 / Fable 5: an older snapshot (no list) whose home/ links to another data folder fails the restore before any
    placement, provenance marker or sign-in write; the other folder's database and side files are untouched."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(r11.shutil.rmtree, self.tmp, True)
        self.data = os.path.join(self.tmp, "data")
        sqlite_db(os.path.join(self.data, "home", "messages.db"), "current")
        conn = sqlite3.connect(os.path.join(self.data, "home", "messages.db"))
        conn.execute("CREATE TABLE cloud_meta (k TEXT)")
        conn.commit()
        conn.close()
        mark_machine(self.data)
        self.other = os.path.join(self.tmp, "other")
        sqlite_db(os.path.join(self.other, "messages.db"), "other home")
        for suffix in ("-wal", "-shm"):
            with open(os.path.join(self.other, "messages.db" + suffix), "wb") as handle:
                handle.write(b"other side file")
        self.before = self.snapshot_other()

    def snapshot_other(self):
        out = {}
        for name in sorted(os.listdir(self.other)):
            with open(os.path.join(self.other, name), "rb") as handle:
                out[name] = handle.read()
        return out

    def restore(self, layout):
        swapped = []

        def fake_restic(ctx_, cfg, args):
            restored = os.path.join(args[args.index("--target") + 1], self.data.lstrip("/"))
            layout(restored)
            if os.path.isdir(restored) and not os.path.islink(restored):
                mark_machine(restored)  # a nightly of this volume: its marker came along
            return 0, ""

        ctx = {"paths": {"data": self.data}, "binding": {"homeId": "machine-1"}}
        with mock.patch.object(mc, "restic", fake_restic), \
                mock.patch.object(mc, "work_dir", lambda c, r, o: os.path.join(self.tmp, "work")), \
                mock.patch.object(mc, "swap_in", lambda *a: swapped.append(a)), redirect_stderr(io.StringIO()):
            with self.assertRaises(ValueError):
                mc.restore_into_place(ctx, {}, "snap1", "reset1", "reset", os.path.join(self.data, mc.AUTH_DB))
        self.assertEqual(swapped, [], "a restore with a linked home/ reached the swap")
        self.assertEqual(self.snapshot_other(), self.before, "the other data folder was written through the restored home/ link")

    def test_a1_legacy_stage_with_a_linked_home_is_refused(self):
        def layout(restored):
            sqlite_db(os.path.join(restored, mc.BACKUP_STAGE_DIR, "messages.db"), "snapshot")
            os.symlink(self.other, os.path.join(restored, "home"))
        self.restore(layout)

    def test_f5_no_stage_and_a_linked_home_writes_no_marker(self):
        def layout(restored):
            os.makedirs(restored)
            os.symlink(self.other, os.path.join(restored, "home"))
        self.restore(layout)

    def test_a1_linked_messages_db_in_the_restored_home_is_refused(self):
        def layout(restored):
            os.makedirs(os.path.join(restored, "home"))
            os.symlink(os.path.join(self.other, "messages.db"), os.path.join(restored, "home", "messages.db"))
        self.restore(layout)


def hot_journal(path, super_journal):
    """A rollback journal SQLite reads as hot whose trailer names a super-journal: after the rollback SQLite deletes that path."""
    name = super_journal.encode()
    with open(path, "wb") as handle:
        handle.write(b"\x01" * 28 + (0x40000000 // 4096 + 1).to_bytes(4, "big") + name + len(name).to_bytes(4, "big")
                     + (sum(name) & 0xFFFFFFFF).to_bytes(4, "big") + bytes.fromhex("d9d505f920a163d7"))


HOME_UID = 2001  # the home user of a root run (murage-home-launch chowns /data/home to it)


def owned_by_home_user(tmp, home):
    """Under root the live home is the home user's, as murage-home-launch leaves it, and the test folder can be walked by that user."""
    if os.geteuid() != 0:
        return
    os.chmod(tmp, 0o711)
    os.chmod(os.path.dirname(home), 0o711)
    for top, dirs, names in os.walk(home):
        for name in [top] + [os.path.join(top, n) for n in dirs + names]:
            os.lchown(name, HOME_UID, HOME_UID)


def mark_machine(data):
    """The production layout (restorehome2): the live volume carries the launcher's machine marker (this runner's, 0600) and a nightly
    of it holds the same file, else the restore refuses before the swap."""
    os.makedirs(data, exist_ok=True)
    fd = os.open(os.path.join(data, mc.MACHINE_MARKER), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, b"machine-1\n")
    finally:
        os.close(fd)


class FakeBackup:
    """The murage-backup surface the reset reads besides restic (exclusion rule and restic arguments)."""
    REQUIRED_EXCLUDES = mb.REQUIRED_EXCLUDES

    @staticmethod
    def restic_options(cfg):
        return []

    @staticmethod
    def restic_env(cfg):
        return {}


class Img1024Bk3(unittest.TestCase):
    """IMG1024BK3: a root restore writes only inside a verified root-owned tree and fails closed on anything it cannot prove.
    B1: the staging root /data/.murage-reset is checked with lstat (a real folder, this runner's, no group/other write) before the
    first cleanup, folder or restic call, in the restore and in the swap recovery; work_dir is NOT replaced here. B2: a lookup error
    on the restored messages.db other than ENOENT fails the restore. B3: a side file beside the restored messages.db that did not come
    through place_staged fails the restore (a crafted hot journal would make SQLite delete its super-journal anywhere)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(r11.shutil.rmtree, self.tmp, True)
        self.data = os.path.join(self.tmp, "data")
        sqlite_db(os.path.join(self.data, "home", "messages.db"), "current")
        owned_by_home_user(self.tmp, os.path.join(self.data, "home"))
        mark_machine(self.data)
        self.other = os.path.join(self.tmp, "other")
        os.makedirs(os.path.join(self.other, "reset-reset1", "restore"))
        for name in ("victim", os.path.join("reset-reset1", "kept"), os.path.join("reset-reset1", "restore", "kept")):
            with open(os.path.join(self.other, name), "w") as handle:
                handle.write("outside the restore tree")
        self.before = self.snapshot_other()
        self.restic_calls = []
        self.swapped = []
        self.ctx = {"paths": {"data": self.data}, "binding": {"homeId": "machine-1"}}

    def snapshot_other(self):
        out = {}
        for top, dirs, names in os.walk(self.other):
            for name in dirs + names:
                full = os.path.join(top, name)
                info = os.lstat(full)
                body = None
                if stat.S_ISREG(info.st_mode):
                    with open(full, "rb") as handle:
                        body = handle.read()
                out[os.path.relpath(full, self.other)] = (info.st_mode, body)
        return out

    def restore(self, layout):
        def fake_restic(ctx_, cfg, args):
            self.restic_calls.append(args)
            restored = os.path.join(args[args.index("--target") + 1], self.data.lstrip("/"))
            layout(restored)
            if os.path.isdir(restored) and not os.path.islink(restored):
                mark_machine(restored)  # a nightly of this volume: its marker came along
            return 0, ""
        with mock.patch.object(mc, "restic", fake_restic), mock.patch.object(mc, "swap_in", lambda *a: self.swapped.append(a)), \
                redirect_stderr(io.StringIO()):
            mc.restore_into_place(self.ctx, {}, "snap1", "reset1", "reset", os.path.join(self.data, mc.AUTH_DB))

    def refused(self, layout):
        error = None
        try:
            self.restore(layout)
        except ValueError as raised:
            error = raised
        self.assertEqual(self.snapshot_other(), self.before, "a file outside the restore tree was changed")
        self.assertEqual(self.swapped, [], "a refused restore reached the swap")
        self.assertIsNotNone(error, "the restore was not refused")

    def link_reset_dir(self):
        link = os.path.join(self.data, ".murage-reset")
        os.symlink(self.other, link)
        return link

    def legacy(self, restored):
        sqlite_db(os.path.join(restored, "home", "messages.db"), "snapshot")

    def test_b1_a_home_user_link_at_murage_reset_is_refused_before_any_write(self):
        link = self.link_reset_dir()
        self.refused(self.legacy)
        self.assertEqual(self.restic_calls, [], "restic ran with the staging root a link")
        self.assertEqual(os.readlink(link), self.other)

    def test_b1_a_group_or_other_writable_murage_reset_is_refused(self):
        folder = os.path.join(self.data, ".murage-reset")
        os.mkdir(folder)
        os.chmod(folder, 0o777)
        self.refused(self.legacy)
        self.assertEqual(self.restic_calls, [])

    def test_b1_the_swap_recovery_never_cleans_up_through_a_linked_murage_reset(self):
        self.link_reset_dir()
        with mock.patch.object(mc, "stop_writers", lambda c: True), mock.patch.object(mc, "start_home", lambda c: None), \
                mock.patch.object(mc, "read_swap", lambda c, r, o: None), redirect_stderr(io.StringIO()):
            try:
                mc.recover_swap(self.ctx, "reset1", "reset", locked=True)
                error = None
            except ValueError as raised:
                error = raised
        self.assertEqual(self.snapshot_other(), self.before, "the recovery removed a folder outside the data disk's staging root")
        self.assertIsNotNone(error, "the recovery was not refused")

    def test_b1_a_missing_murage_reset_is_made_private_and_the_restore_goes_on(self):
        self.restore(self.legacy)
        info = os.lstat(os.path.join(self.data, ".murage-reset"))
        self.assertTrue(stat.S_ISDIR(info.st_mode))
        self.assertEqual(info.st_mode & 0o777, 0o700)
        self.assertEqual(len(self.swapped), 1)

    def test_b1_home_launch_makes_murage_reset_before_the_home_user_runs(self):
        loader = importlib.machinery.SourceFileLoader("ml_bk3", str(r11.CLOUD_HOME / "murage-home-launch.py"))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        ml = importlib.util.module_from_spec(spec)
        loader.exec_module(ml)
        data = os.path.join(self.tmp, "volume")
        mask = os.umask(0o077)
        try:
            with mock.patch.object(ml, "validate_volume_marker", lambda *a: None), mock.patch.object(ml.os, "chown"), \
                    mock.patch.object(ml, "prepare_health_probe_dir"), mock.patch.object(ml, "prepare_home_events_dir"):
                ml.bind_home_volume(data, "machine1", os.getuid(), os.getgid(), os.getuid(), os.getgid())
        finally:
            os.umask(mask)
        info = os.lstat(os.path.join(data, ".murage-reset"))
        self.assertTrue(stat.S_ISDIR(info.st_mode))
        self.assertEqual((info.st_uid, info.st_mode & 0o777), (os.geteuid(), 0o700))

    def test_b2_a_lookup_error_on_the_restored_messages_db_fails_the_restore(self):
        real_lstat = os.lstat

        def failing(path, *args, **kwargs):
            if str(path).endswith(os.path.join("restore", self.data.lstrip("/"), "home", "messages.db")):
                raise OSError(errno.EIO, "Input/output error")
            return real_lstat(path, *args, **kwargs)
        with mock.patch.object(os, "lstat", failing):
            self.refused(self.legacy)

    def test_staged_messages_lookup_error_before_carry_never_reaches_swap(self):
        def layout(restored):
            sqlite_db(os.path.join(restored, mc.BACKUP_STAGE_DIR, "messages.db"), "staged")

        carry, lstat = mc.carry_auth_state, os.lstat
        for code in (errno.EIO, errno.ENOENT):
            lookups = []

            def failing_carry(current, restored, *args, **kwargs):
                def lookup(path, *a, **kw):
                    if path == restored:
                        lookups.append(path)
                        if len(lookups) == 2:
                            raise OSError(code, os.strerror(code))
                    return lstat(path, *a, **kw)
                with mock.patch.object(os, "lstat", lookup):
                    carry(current, restored, *args, **kwargs)

            with self.subTest(code=code), mock.patch.object(mc, "carry_auth_state", failing_carry):
                self.refused(layout)
                self.assertEqual(len(lookups), 2)
                self.assertEqual(r11.rows(os.path.join(self.data, mc.AUTH_DB)), ["current"])

    def test_b3_a_crafted_hot_journal_beside_the_restored_messages_db_is_refused(self):
        victim = os.path.join(self.other, "victim")

        def layout(restored):
            self.legacy(restored)
            hot_journal(os.path.join(restored, "home", "messages.db-journal"), victim)
        self.refused(layout)
        self.assertTrue(os.path.exists(victim))

    def test_b3_any_side_file_from_the_snapshot_is_refused(self):
        for suffix in ("-wal", "-shm"):
            with self.subTest(suffix=suffix):
                def layout(restored, suffix=suffix):
                    self.legacy(restored)
                    with open(os.path.join(restored, "home", "messages.db" + suffix), "wb") as handle:
                        handle.write(b"side file")
                self.refused(layout)

    def test_b3_a_staged_messages_db_drops_the_snapshot_journal_and_goes_on(self):
        victim = os.path.join(self.other, "victim")

        def layout(restored):
            self.legacy(restored)
            hot_journal(os.path.join(restored, "home", "messages.db-journal"), victim)
            sqlite_db(os.path.join(restored, mc.BACKUP_STAGE_DIR, "messages.db"), "staged")
        self.restore(layout)
        self.assertEqual(len(self.swapped), 1)
        self.assertEqual(self.snapshot_other(), self.before)


class PinPrecondition(unittest.TestCase):
    """ARB-IMG1024BK P1+P2 (one rule): root never snapshots or opens a live home whose messages.db is not quiet. run_reset and
    run_undo run end to end over a fake restic that keeps snapshots as folder copies (backup, snapshots, restore). W1 (F1): a writer
    that exits without closing its WAL connection leaves a -wal; the reset is refused before any restic backup, the home is started
    again with its files byte for byte as they were, and a clean home goes reset then undo. W2 (F2): a hot journal planted at the
    LIVE messages.db-journal names an outside file; reset and undo are refused and the outside file stays. A live home/ that is a
    link is refused. L2 (F3): a sign-in table the restored database lacks is made from the checked-in schema."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(r11.shutil.rmtree, self.tmp, True)
        self.data = os.path.join(self.tmp, "data")
        self.repo = os.path.join(self.tmp, "repo")
        paths = {name: os.path.join(self.tmp, name) for name in ("state", "config", "run")}
        for folder in list(paths.values()) + [self.repo]:
            os.makedirs(folder, mode=0o700)
        self.ctx = {"paths": dict(paths, data=self.data), "binding": {"homeId": "machine-1"}, "now": lambda: 1000}
        self.home = os.path.join(self.data, "home")
        self.live = os.path.join(self.home, "messages.db")
        sqlite_db(self.live, "live")
        owned_by_home_user(self.tmp, self.home)
        mark_machine(self.data)
        with open(os.path.join(paths["config"], "backup-excludes.txt"), "w") as handle:
            handle.write("".join(r + "\n" for r in mb.REQUIRED_EXCLUDES))
        # restorehome2: the pre-reset snapshot is read back in full (restic dump) and the home must answer on the installed tree.
        self.ctx.update(backup=FakeBackup, complete_nightly=r11.ctl.complete_nightly, drain=self.dump, systemctl=lambda *a: 0, app_healthy=lambda: True, sleep=lambda _s: None,
                        unit_state=lambda _u: "inactive")  # arb-restorehome1 (3): every stop answers 0, so the tunnel reads stopped
        self.dumps = []
        self.other = os.path.join(self.tmp, "other")
        os.makedirs(self.other)
        self.victim = os.path.join(self.other, "victim")
        with open(self.victim, "w") as handle:
            handle.write("outside the home")
        self.snaps, self.calls, self.started = [], [], []
        night = os.path.join(self.tmp, "night")
        sqlite_db(os.path.join(night, "home", "messages.db"), "night")
        mark_machine(night)
        self.keep(night, ["nightly", mc.COMPLETE_TAG])
        pathlib.Path(paths["state"], "backup-last-verified").write_text(json.dumps({"at": 1, "snapshot": self.snaps[0]["id"]}))
        self.command = {"expiresAt": 10 ** 12, "payload": {"resetId": "reset1", "snapshotTag": "pre-reset-reset1", "keepSnapshotDays": 9}}
        for name, value in (("restic", self.restic), ("stop_writers", lambda c: True), ("start_home", lambda c: self.started.append(1) or 0),
                            ("ops_lock", lambda c, *a: r11.FakeLock()), ("backup_config", lambda c: {})):
            patcher = mock.patch.object(mc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def keep(self, source, tags, skip=()):
        sid = ("%016x" % (len(self.snaps) + 1)) * 4
        r11.shutil.copytree(source, os.path.join(self.repo, sid), symlinks=True,
                            ignore=lambda top, names: [n for n in names if os.path.join(top, n) in skip])
        self.snaps.append({"id": sid, "time": "2030-01-0%dT00:00:00Z" % (len(self.snaps) + 1), "tags": tags, "paths": [source]})
        return sid

    def dump(self, argv, env=None, timeout=None):
        """restic dump --archive tar <id> /: exit 0 only for a snapshot the repository holds."""
        self.dumps.append(argv)
        self.assertEqual(argv[:4] + argv[5:6], ["restic", "dump", "--archive", "tar", "/"])
        return 0 if os.path.isdir(os.path.join(self.repo, argv[4])) else 1

    def restic(self, ctx_, cfg, args):
        self.calls.append(args[0])
        if args[0] == "snapshots":
            tags = args[args.index("--tag") + 1].split(",")
            return 0, json.dumps([s for s in self.snaps if all(t in s["tags"] for t in tags)]).encode()
        if args[0] == "backup":
            sid = self.keep(args[3], [args[i + 1] for i, a in enumerate(args) if a == "--tag"],
                            [args[i + 1] for i, a in enumerate(args) if a == "--exclude"])
            return 0, (json.dumps({"message_type": "summary", "snapshot_id": sid}) + "\n").encode()
        if args[0] == "restore":
            restored = os.path.join(args[args.index("--target") + 1], self.data.lstrip("/"))
            r11.shutil.copytree(os.path.join(self.repo, args[1]), restored, symlinks=True)
            if os.geteuid() == 0 and os.path.isdir(os.path.join(restored, "home")):
                for top, dirs, names in os.walk(os.path.join(restored, "home")):  # restic keeps the recorded owner: the home user's
                    for name in [top] + [os.path.join(top, n) for n in dirs + names]:
                        os.lchown(name, HOME_UID, HOME_UID)
            return 0, b""
        # arb-restorehome1 (7) the restore size before anything stops, (4) the pin's machine marker as Undo compares it.
        if args[0] == "ls":
            rows = [json.dumps({"struct_type": "snapshot", "id": args[2]})]
            for name in args[3:]:
                target = os.path.join(self.repo, args[2], os.path.relpath(name, self.data))
                if os.path.isfile(target):
                    rows.append(json.dumps({"struct_type": "node", "path": name, "type": "file", "size": os.stat(target).st_size}))
            return 0, ("\n".join(rows) + "\n").encode()
        if args[0] == "stats":
            top = os.path.join(self.repo, args[args.index("--mode") + 2])
            size = sum(os.lstat(os.path.join(d, n)).st_size for d, _, ns in os.walk(top) for n in ns)
            return 0, json.dumps({"total_size": size, "total_file_count": 1}).encode()
        if args[0] == "dump":
            try:
                with open(os.path.join(self.repo, args[1], os.path.relpath(args[2], self.data)), "rb") as handle:
                    return 0, handle.read()
            except OSError:
                return 1, b""
        raise AssertionError("unexpected restic call %r" % (args,))

    def run_kind(self, runner):
        try:
            with redirect_stderr(io.StringIO()):
                return runner(self.ctx, self.command)
        except ValueError as error:
            return "refused (%s)" % error

    def home_files(self):
        out = {}
        for name in sorted(os.listdir(self.home)):
            with open(os.path.join(self.home, name), "rb") as handle:
                out[name] = handle.read()
        return out

    def test_restore_marker_lookup_error_stops_reset_and_undo_before_swap(self):
        reset = str(uuid.uuid4())
        self.command["payload"].update(resetId=reset, snapshotTag=mc.PRE_RESET_TAG + "-" + reset)
        stat_path = os.stat

        def lookup(name, *args, **kwargs):
            if (isinstance(name, str) and os.path.basename(name) == "messages.db"
                    and os.path.basename(os.path.dirname(name)).startswith(".murage-carry-")):
                raise OSError(errno.EIO, "marker database lookup failed")
            return stat_path(name, *args, **kwargs)

        for operation, run, rows in (("reset", mc.run_reset, ["night"]), ("undo", mc.run_undo, ["live"])):
            with self.subTest(operation=operation):
                before = self.home_files()
                with mock.patch.object(os, "stat", lookup), mock.patch.object(mc, "swap_in", wraps=mc.swap_in) as swap:
                    self.assertEqual(self.run_kind(run), "refused (Restore failed)")
                    swap.assert_not_called()
                self.assertEqual(self.home_files(), before)
                self.assertEqual(self.run_kind(run), "done")
                self.assertEqual(r11.rows(self.live), rows)
                with sqlite3.connect(self.live) as conn:
                    self.assertEqual(conn.execute("SELECT reset_id, operation FROM restore_pending").fetchall(), [(reset, operation)])

    def refused(self, runner, before=None):
        self.calls.clear()
        self.started.clear()
        outcome = self.run_kind(runner)
        if outcome == "done" and runner is mc.run_reset:
            gone = not os.path.exists(self.victim)
            self.fail("the reset of a home that was not quiet was done (outside file deleted: %s); the undo of its snapshot then gave %r"
                      % (gone, self.run_kind(mc.run_undo)))
        self.assertTrue(os.path.exists(self.victim), "the file the live journal names was deleted")
        self.assertEqual(outcome, "failed")
        self.assertEqual([c for c in self.calls if c in ("backup", "restore")], [], "restic ran for a home that was not quiet")
        self.assertTrue(self.started, "the home was not started again")
        if before is not None:
            self.assertEqual(self.home_files(), before, "the live home was changed")

    def test_w1_a_live_wal_left_by_a_writer_refuses_the_reset_and_keeps_the_home(self):
        for wal_only in (False, True):  # the crashed writer's -wal with its -shm; the -wal alone (the -shm is an index SQLite rebuilds)
            with self.subTest(wal_only=wal_only):
                r11.shutil.rmtree(self.home)
                os.makedirs(self.home, mode=0o700)
                r11.crash_writer(self.live, 3)
                if wal_only:
                    os.unlink(self.live + "-shm")
                self.assertTrue(os.path.exists(self.live + "-wal"))
                self.refused(mc.run_reset, self.home_files())
                self.assertEqual(r11.rows(self.live), ["row0", "row1", "row2"], "the -wal rows are not in the live home")

    def test_w1_a_clean_home_goes_reset_then_undo_with_the_real_pre_reset_snapshot(self):
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        self.assertEqual(r11.rows(self.live), ["night"])
        self.assertEqual(len([s for s in self.snaps if mc.PRE_RESET_TAG in s["tags"]]), 1)
        self.assertEqual([d[4] for d in self.dumps], [s["id"] for s in self.snaps if mc.PRE_RESET_TAG in s["tags"]],
                         "the pre-reset snapshot was read back in full before the swap")
        self.assertEqual(self.run_kind(mc.run_undo), "done")
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_recovery_retries_tunnel_until_active_before_removing_door(self):
        door = pathlib.Path(self.ctx["paths"]["state"], "door-closed")
        door.write_text("{}")
        starts = []

        def start(action, unit):
            self.assertEqual((action, unit), ("start", "murage-tunnel.service"))
            starts.append(door.exists())
            return 1 if len(starts) == 1 else 0

        self.ctx.update(systemctl=start, unit_state=lambda unit: "active" if len(starts) >= 3 else "inactive")
        for _ in range(4):
            mc.release_stale_inhibit(self.ctx)
        self.assertEqual(starts, [True, True, True])
        self.assertFalse(door.exists())

    def test_reset_refuses_unknown_or_truncated_listing_and_a_lost_migration_margin(self):
        for bad in (b"", b"{}\n", b'{"type":"file","size":1}', b'{"path":"other"}\n'):
            def repository(ctx, cfg, args):
                return (0, bad) if args[0] == "ls" else self.restic(ctx, cfg, args)
            with mock.patch.object(mc, "restic", repository):
                self.assertEqual(self.run_kind(mc.run_reset), "failed")
                self.assertFalse(self.started)
        self.ctx["disk_free"] = lambda _: mc.START_FLOOR_BYTES if "restore" in self.calls else 1 << 40
        self.assertNotEqual(self.run_kind(mc.run_reset), "done")
        self.assertIn("restore", self.calls)
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_reset_reserves_incoming_database_and_immediate_undo(self):
        gib = 1 << 30
        def repository(ctx, cfg, args):
            if args[0] == "stats":
                size = 6 if args[-1] == self.snaps[0]["id"] else 1
                return 0, json.dumps({"total_size": size * gib}).encode()
            if args[0] == "ls":
                size = 4 * gib if args[2] == self.snaps[0]["id"] else 128 << 20
                return 0, self.restic(ctx, cfg, args)[1] + (json.dumps({"struct_type": "node", "path": args[-1], "type": "file", "size": size}) + "\n").encode()
            return self.restic(ctx, cfg, args)

        with mock.patch.object(mc, "restic", repository):
            self.ctx["disk_free"] = lambda _: 10 * gib
            self.assertEqual(self.run_kind(mc.run_reset), "failed")
            self.assertFalse(self.started)
            self.assertNotIn("backup", self.calls)
            self.ctx["disk_free"] = lambda _: 11 * gib
            self.assertEqual(self.run_kind(mc.run_reset), "failed")
            self.assertNotIn("restore", self.calls)
            self.ctx["disk_free"] = lambda _: 11 * gib + (128 << 20)
            self.assertEqual(self.run_kind(mc.run_reset), "done")
            self.ctx["disk_free"] = lambda _: 5 * gib + (128 << 20)
            self.assertEqual(self.run_kind(mc.run_undo), "done")
            self.assertEqual(r11.rows(self.live), ["live"])

    def test_accepted_reset_keeps_undo_pin_when_nightly_verification_disappears(self):
        control = r11.ctl
        state = self.ctx["paths"]["state"]
        last = os.path.join(state, "backup-last")
        config = pathlib.Path(self.ctx["paths"]["config"], "backup.json")
        config.write_text("{}")
        verified = pathlib.Path(last + "-verified")
        verified.write_text(json.dumps({"at": 1, "snapshot": self.snaps[0]["id"]}))
        self.command["payload"].update(snapshotTag="murage-pre-reset-reset1")
        with mock.patch.object(control, "BACKUP_CONFIG", str(config), create=True), \
                mock.patch.object(control, "RESETS", os.path.join(state, "resets"), create=True), \
                mock.patch.object(control.time, "time", return_value=1):
            self.assertEqual(self.run_kind(mc.run_reset), "done")
            self.assertEqual(r11.rows(self.live), ["night"])
            self.assertIn("reset_snapshot_pin", control.capabilities(last).split(","))
            verified.unlink()
            other = dict(self.command, payload=dict(self.command["payload"], resetId="reset2", snapshotTag="murage-pre-reset-reset2"))
            self.assertEqual(mc.run_reset(self.ctx, other), "failed")
            self.assertEqual(self.calls.count("backup"), 1)
            self.assertIn("reset_snapshot_pin", control.capabilities(last).split(","))
            with mock.patch.object(control.time, "time", return_value=1 + 7 * 86400):
                self.assertNotIn("reset_snapshot_pin", control.capabilities(last).split(","))
            mc.set_undo_window(self.ctx, "reset1", 1000 + 8 * mc.DAY_MS)
            with mock.patch.object(control.time, "time", return_value=1 + 7 * 86400):
                self.assertIn("reset_snapshot_pin", control.capabilities(last).split(","))
            self.assertEqual(self.run_kind(mc.run_undo), "done")
            self.assertEqual(r11.rows(self.live), ["live"])
            mc.set_undo_window(self.ctx, "reset1", 1000 + 8 * mc.DAY_MS)
            self.assertNotIn("reset_snapshot_pin", control.capabilities(last).split(","))

    def test_undo_close_double_eio_holds_until_durable_without_reswap(self):
        reset, cid = str(uuid.uuid4()), str(uuid.uuid4())
        payload = {"resetId": reset, "snapshotTag": mc.PRE_RESET_TAG + "-" + reset}
        self.command["payload"].update(payload)
        command = dict(id=cid, kind="undo_reset", expiresAt=10 ** 12, payload=payload)
        state = self.ctx["paths"]["state"]
        target = pathlib.Path(mc.keep_record(self.ctx, reset))
        ack = mock.Mock(return_value={"acknowledged": True})
        self.ctx["binding"]["generation"] = 1
        self.ctx["request"] = ack
        write, attempts = mc.write_private, []

        def fail_close(path, record):
            if pathlib.Path(path) == target and record.get("undoUntil") == 0:
                attempts.append(path)
                raise OSError(errno.EIO, "window close failed")
            write(path, record)

        with mock.patch.object(mc, "recovery_pending", return_value=False), \
                mock.patch.object(r11.ctl, "RESETS", str(target.parent)), mock.patch.object(r11.ctl.time, "time", return_value=1):
            self.assertEqual(self.run_kind(mc.run_reset), "done")
            os.unlink(os.path.join(state, "backup-last-verified"))
            self.assertTrue(r11.ctl.undo_held())
            with mock.patch.object(mc, "write_private", fail_close):
                self.assertEqual(mc.handle(self.ctx, command), "pending")
            self.assertEqual(len(attempts), 2)
            self.assertEqual(mc.journal_read(self.ctx, cid)["state"], "running")
            ack.assert_not_called()
            self.assertTrue(mb.swaps_in(state))
            self.assertTrue(mc.swaps_in(self.ctx, mc.HOLD_OTHERS))
            self.assertFalse(r11.ctl.undo_held())
            self.assertEqual(r11.rows(self.live), ["live"])
            with mock.patch.object(mc, "restore_answers", side_effect=AssertionError("health already passed")):
                mc.recover_interrupted(self.ctx)
                mc.retry_unacknowledged(self.ctx)
            self.assertEqual(self.calls.count("restore"), 2)
            self.assertEqual(r11.rows(self.live), ["live"])
            self.assertFalse(mb.swaps_in(state))
            self.assertEqual(json.loads(target.read_text())["undoUntil"], 0)
            self.assertFalse(r11.ctl.undo_held())
            ack.assert_called_once_with(self.ctx["binding"], "commands/ack", {"generation": 1, "commandId": cid, "outcome": "done"})
            self.assertTrue(mc.journal_read(self.ctx, cid)["acked"])

    def test_disk_pressure_before_swap_keeps_current_home_and_holds_work(self):
        reset = str(uuid.uuid4())
        self.command["payload"].update(resetId=reset, snapshotTag=mc.PRE_RESET_TAG + "-" + reset)
        self.ctx["disk_free"] = lambda _: 1 << 40
        work = pathlib.Path(mc.work_dir(self.ctx, reset, "reset"))
        with mock.patch.object(os, "statvfs", side_effect=OSError(errno.EIO, "unknown")), self.assertRaises(OSError):
            mc.run_reset(self.ctx, self.command)
        self.assertTrue(work.exists())
        self.assertFalse((work / "previous").exists())
        self.assertEqual(r11.rows(self.live), ["live"])
        self.assertTrue(mb.swaps_in(self.ctx["paths"]["state"]))
        self.assertEqual(mc.recover_swap(self.ctx, reset, "reset"), "failed")
        self.assertFalse(mb.swaps_in(self.ctx["paths"]["state"]))
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_disk_pressure_holds_healthy_undo_until_retention_can_finish(self):
        reset, cid = str(uuid.uuid4()), str(uuid.uuid4())
        payload = {"resetId": reset, "snapshotTag": mc.PRE_RESET_TAG + "-" + reset}
        self.command["payload"].update(payload)
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        command = dict(id=cid, kind="undo_reset", expiresAt=10 ** 12, payload=payload)
        self.ctx["binding"]["generation"] = 1
        self.ctx["request"] = mock.Mock(return_value={"acknowledged": True})
        state = self.ctx["paths"]["state"]
        work = pathlib.Path(mc.work_dir(self.ctx, reset, "undo"))
        statvfs = os.statvfs

        def pressure(path):
            if (work / "previous").exists():
                return mock.Mock(f_bavail=0, f_frsize=4096, f_favail=10)
            return statvfs(path)

        err = io.StringIO()
        with mock.patch.object(mc, "recovery_pending", return_value=False), redirect_stderr(err):
            with mock.patch.object(os, "statvfs", pressure):
                self.assertEqual(mc.handle(self.ctx, command), "pending")
            self.assertIn("storage", err.getvalue())
            self.assertNotIn(self.tmp, err.getvalue())
            self.assertTrue(mb.swaps_in(state))
            self.assertTrue(mc.swaps_in(self.ctx, mc.HOLD_OTHERS))
            self.assertEqual(r11.rows(work / "previous" / mc.AUTH_DB), ["night"])
            self.assertEqual(r11.rows(self.live), ["live"])
            self.ctx["request"].assert_not_called()
            mc.recover_interrupted(self.ctx)
            mc.retry_unacknowledged(self.ctx)
            self.assertTrue(mc.journal_read(self.ctx, cid)["acked"])
            self.assertEqual(self.calls.count("restore"), 2)
            self.assertFalse(work.exists())
            self.assertFalse(mb.swaps_in(state))

    def retained_pair(self):
        reset = str(uuid.uuid4())
        self.command.update(expiresAt=10 ** 13)
        self.command["payload"].update(resetId=reset, snapshotTag=mc.PRE_RESET_TAG + "-" + reset)
        now = int(mc.time.time() * 1000) + 60000
        self.ctx["now"] = lambda: now
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        now += 1000
        self.assertEqual(self.run_kind(mc.run_undo), "done")
        base = pathlib.Path(self.data, ".murage-reset")
        old, = base.glob("reset-*Z")
        new, = base.glob("undo-*Z")
        self.assertEqual(r11.rows(old / "previous" / mc.AUTH_DB), ["live"])
        self.assertEqual(r11.rows(new / "previous" / mc.AUTH_DB), ["night"])
        return reset, old, new, now - 1000

    def test_retention_prunes_only_after_verified_swap_and_minimum_age(self):
        reset, old, new, start = self.retained_pair()
        self.ctx["now"] = lambda: start + 9 * mc.DAY_MS - 1
        mc.prune_reset_snapshots(self.ctx)
        self.assertTrue(old.exists())
        self.ctx["now"] = lambda: start + 9 * mc.DAY_MS
        mc.prune_reset_snapshots(self.ctx)
        self.assertFalse(old.exists())
        self.assertEqual(r11.rows(new / "previous" / mc.AUTH_DB), ["night"])
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_retention_expires_acknowledged_trees_after_normal_and_recovered_completion(self):
        reset, reset_cid, undo_cid, later_cid = (str(uuid.uuid4()) for _ in range(4))
        payload = {"resetId": reset, "snapshotTag": mc.PRE_RESET_TAG + "-" + reset}
        reset_payload = {**payload, "keepSnapshotDays": 9, "snapshotFirst": True, "from": "last_good_backup"}
        self.ctx["binding"]["generation"] = 1
        self.ctx["request"] = mock.Mock(return_value={"acknowledged": True})
        start = int(mc.time.time() * 1000) + 60000
        now = start
        self.ctx["now"] = lambda: now
        undo = dict(id=undo_cid, kind="undo_reset", expiresAt=10 ** 13, payload=payload)

        def finish_reset(cid, reset_payload):
            command = dict(id=cid, kind="reset_from_backup", expiresAt=10 ** 13, payload=reset_payload)
            self.assertEqual(mc.handle(self.ctx, command), "done")
            self.assertTrue(mc.journal_read(self.ctx, cid)["acked"])

        work = mc.work_dir(self.ctx, reset, "undo")
        retain = mc.retain_staging

        def power_cut_after_move(target, token=None):
            retain(target, token)
            if target == work and token is not None:
                raise Crash()

        with mock.patch.object(mc, "recovery_pending", return_value=False):
            finish_reset(reset_cid, reset_payload)
            now += 1000
            with mock.patch.object(mc, "retain_staging", power_cut_after_move), self.assertRaises(Crash):
                mc.handle(self.ctx, undo)
            self.assertEqual(mc.swap_state(self.ctx, mc.journal_read(self.ctx, undo_cid)), "retaining")
            self.assertFalse(os.path.exists(work))
            self.assertEqual(mc.journal_read(self.ctx, undo_cid)["state"], "running")
            mc.recover_interrupted(self.ctx)
            self.assertTrue(mc.journal_read(self.ctx, undo_cid)["acked"])
            self.assertEqual(mc.journal_read(self.ctx, undo_cid)["outcome"], "done")
            now += 1000
            later = str(uuid.uuid4())
            finish_reset(later_cid, dict(reset_payload, resetId=later, snapshotTag=mc.PRE_RESET_TAG + "-" + later))

        base = pathlib.Path(self.data, ".murage-reset")
        normal, = base.glob("reset-" + reset + "-*Z")
        recovered, = base.glob("undo-" + reset + "-*Z")
        newest, = base.glob("reset-" + later + "-*Z")
        self.assertEqual(r11.rows(normal / "previous" / mc.AUTH_DB), ["live"])
        self.assertEqual(r11.rows(recovered / "previous" / mc.AUTH_DB), ["night"])
        for cid in (reset_cid, undo_cid, later_cid):
            self.ctx["request"].assert_any_call(self.ctx["binding"], "commands/ack",
                                                {"generation": 1, "commandId": cid, "outcome": "done"})
        now = start + 9 * mc.DAY_MS - 1
        mc.prune_reset_snapshots(self.ctx)
        self.assertTrue(normal.exists())
        self.assertTrue(recovered.exists())
        now = start + 30 * mc.DAY_MS
        mc.prune_reset_snapshots(self.ctx)
        with self.subTest(completion="normal"):
            self.assertFalse(normal.exists())
        with self.subTest(completion="recovered"):
            self.assertFalse(recovered.exists())
        self.assertEqual(r11.rows(newest / "previous" / mc.AUTH_DB), ["live"])
        self.assertEqual(r11.rows(self.live), ["night"])

    def assert_retention_holds_without_matching_receipt(self, **changes):
        reset, old, new, start = self.retained_pair()
        journal = mc.read_swap(self.ctx, reset, "reset")
        self.assertEqual(journal["phase"], "healthy")
        receipt = pathlib.Path(mc.retained_swap_receipt(self.ctx, reset, "reset", journal["retainedToken"]))
        self.assertEqual(json.loads(receipt.read_text()), journal)
        if changes:
            mc.write_private(receipt, dict(journal, **changes))
        else:
            receipt.unlink()
        self.ctx["now"] = lambda: start + 39 * mc.DAY_MS
        mc.prune_reset_snapshots(self.ctx)
        self.assertTrue(old.exists())
        self.assertEqual(r11.rows(old / "previous" / mc.AUTH_DB), ["live"])
        self.assertEqual(r11.rows(new / "previous" / mc.AUTH_DB), ["night"])

    def test_retention_keeps_old_tree_when_receipt_is_missing(self):
        self.assert_retention_holds_without_matching_receipt()

    def test_retention_keeps_old_tree_when_receipt_is_rolled_back(self):
        self.assert_retention_holds_without_matching_receipt(phase="rolled_back")

    def test_retention_keeps_old_tree_when_healthy_receipt_disagrees_with_journal(self):
        self.assert_retention_holds_without_matching_receipt(verifiedAt=1)

    def test_retention_never_prunes_unverified_or_newest_good_tree(self):
        reset, old, new, start = self.retained_pair()
        swap = pathlib.Path(mc.swap_record(self.ctx, reset, "reset"))
        record = json.loads(swap.read_text())
        extra = old.parent / ("reset-" + reset + "-0000000000000000-20000101T000000Z")
        extra.mkdir()
        (extra / "note").write_bytes(b"unknown")
        self.ctx["now"] = lambda: start + 30 * mc.DAY_MS
        for changes in ({"phase": "checking"}, {"phase": "rolled_back"}, {"homeId": "foreign"}, {"retainedInode": 0}):
            with self.subTest(changes=changes):
                mc.write_private(swap, dict(record, **changes))
                mc.prune_reset_snapshots(self.ctx)
                self.assertEqual(r11.rows(old / "previous" / mc.AUTH_DB), ["live"])
                self.assertTrue(new.exists())
        mc.write_private(swap, record)
        with mock.patch.object(mc, "read_marker", side_effect=OSError(errno.EIO, "marker unavailable")):
            mc.prune_reset_snapshots(self.ctx)
        self.assertTrue(old.exists())
        mc.prune_reset_snapshots(self.ctx)
        self.assertFalse(old.exists())
        self.assertEqual(r11.rows(new / "previous" / mc.AUTH_DB), ["night"])
        self.assertEqual((extra / "note").read_bytes(), b"unknown")

    def test_quarantine_caps_damaged_records_oldest_first_without_touching_live_data(self):
        reset = str(uuid.uuid4())
        self.command["payload"].update(resetId=reset, snapshotTag=mc.PRE_RESET_TAG + "-" + reset)
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        live = pathlib.Path(mc.keep_record(self.ctx, reset))
        original = live.read_bytes()
        quarantine = live.parent / "quarantine"
        damaged = live.parent / (str(uuid.uuid4()) + ".json")
        self.calls.clear()
        for index in range(3):
            damaged.write_bytes(bytes([index]) * (3 << 20))
            os.utime(damaged, (30 - index, 30 - index))
            mc.prune_reset_snapshots(self.ctx)
            self.assertFalse(damaged.exists())
            self.assertTrue(quarantine.is_dir())
        kept = list(quarantine.iterdir())
        self.assertLessEqual(sum(p.stat().st_size for p in kept), 8 << 20)
        self.assertEqual(sorted(p.read_bytes()[0] for p in kept), [1, 2])
        damaged.symlink_to(live)
        mc.prune_reset_snapshots(self.ctx)
        self.assertTrue(damaged.is_symlink())
        self.assertEqual(live.read_bytes(), original)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.run_kind(mc.run_undo), "done")
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_retention_proves_home_and_reset_before_forget(self):
        reset, other = str(uuid.uuid4()), str(uuid.uuid4())
        tag = mc.PRE_RESET_TAG + "-" + reset
        self.command["payload"].update(resetId=reset, snapshotTag=tag)
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        live = pathlib.Path(mc.keep_record(self.ctx, reset))
        damaged = pathlib.Path(mc.keep_record(self.ctx, other))
        record = json.loads(live.read_text())
        expired = dict(record, keepUntil=900, undoUntil=800, resetId=other, homeId=self.ctx["binding"]["homeId"])
        snapshot = record["snapshotId"]
        forgotten = []

        def restic(ctx, cfg, args):
            if args[0] == "forget":
                forgotten.extend(args[1:])
                return 0, b""
            return self.restic(ctx, cfg, args)

        def held(path, value, damaged=False):
            mc.write_private(path, value)
            before = path.read_bytes()
            err = io.StringIO()
            with redirect_stderr(err):
                mc.prune_reset_snapshots(self.ctx)
            self.assertEqual(forgotten, [])
            if damaged:
                self.assertFalse(path.exists())
                saved = sorted((path.parent / "quarantine").glob("*-" + path.name))[-1]
                self.assertEqual(saved.read_bytes(), before)
            else:
                self.assertEqual(path.read_bytes(), before)
            self.assertIn("Reset housekeeping", err.getvalue())

        with mock.patch.object(mc, "restic", restic):
            self.calls.clear()
            held(damaged, expired, damaged=True)
            self.assertEqual(self.calls, [])
            self.assertEqual(json.loads(live.read_text()), record)
            self.ctx["now"] = lambda: record["keepUntil"]
            with mock.patch.object(mc, "read_swap", return_value={"phase": "closing_undo"}):
                held(live, record)
            for bad in ({"homeId": "foreign"}, {"resetId": other}, {"snapshotId": "f" * 64},
                        {"snapshotId": None}, {"undoUntil": record["keepUntil"] + 1}):
                with self.subTest(bad=bad):
                    held(live, dict(record, **bad), damaged=bad != {"snapshotId": "f" * 64})
            self.snaps[-1]["tags"].append(mc.PRE_RESET_TAG + "-" + other)
            held(live, record)
            self.snaps[-1]["tags"].pop()
            marker = pathlib.Path(self.repo, snapshot, mc.MACHINE_MARKER)
            original = marker.read_bytes()
            marker.write_bytes(b"foreign\n")
            held(live, record)
            marker.write_bytes(original)
            with mock.patch.object(mc, "read_marker", side_effect=OSError(errno.EIO, "marker unavailable")):
                held(live, record)
            with mock.patch.dict(self.ctx["binding"], homeId="foreign"):
                held(live, dict(record, homeId="foreign"))
            mc.write_private(live, record)
            mc.prune_reset_snapshots(self.ctx)
            self.assertEqual(forgotten, [snapshot])
            self.assertFalse(live.exists())

    def test_staging_io_error_cannot_skip_carry_or_health(self):
        work = mc.work_dir(self.ctx, "reset1", "reset")
        key = pathlib.Path(work, "previous/home/own-server/id_ed25519")
        key.parent.mkdir(parents=True)
        key.write_bytes(b"fixture")
        record = {"phase": "committed", "aside": ["home"], "incoming": ["home"]}
        mc.write_private(mc.swap_record(self.ctx, "reset1", "reset"), record)
        probes = []
        self.ctx["app_healthy"] = lambda: probes.append(True) or True

        def fail(fn):
            def lookup(path, *args, **kw):
                if path == work:
                    raise OSError(errno.EIO, "lookup failed")
                return fn(path, *args, **kw)
            return lookup

        with mock.patch.object(os, "stat", fail(os.stat)), mock.patch.object(os, "lstat", fail(os.lstat)):
            with self.assertRaises((ValueError, OSError)):
                mc.finish_swap(self.ctx, work, "reset1", "reset", record)
        self.assertEqual(mc.read_swap(self.ctx, "reset1", "reset"), record)
        self.assertFalse(probes)
        mc.finish_swap(self.ctx, work, "reset1", "reset", record)
        with mock.patch.object(os, "stat", fail(os.stat)), mock.patch.object(os, "lstat", fail(os.lstat)):
            with self.assertRaises((ValueError, OSError)):
                mc.settle_swap(self.ctx, work, "reset1", "reset", record)
        self.assertEqual(mc.read_swap(self.ctx, "reset1", "reset")["phase"], "carried")
        self.assertEqual(mc.recover_swap(self.ctx, "reset1", "reset"), "done")
        self.assertGreaterEqual(len(probes), mc.UPDATE_HEALTH_PASSES)
        self.assertEqual(pathlib.Path(self.home, "own-server/id_ed25519").read_bytes(), b"fixture")

    def test_matching_foreign_markers_never_swap(self):
        self.ctx["binding"]["homeId"] = "other-home"
        before = self.home_files()
        self.assertEqual(self.run_kind(mc.run_reset), "failed")
        self.assertNotIn("restore", self.calls)
        self.assertEqual(self.home_files(), before)

    def test_swap_boundary_checks_both_markers_against_binding(self):
        work = mc.work_dir(self.ctx, "reset1", "undo")
        restored = os.path.join(work, "restore", self.data.lstrip("/"))
        mark_machine(restored)
        self.ctx["binding"]["homeId"] = "other-home"
        with self.assertRaises(ValueError):
            mc.swap_in(self.ctx, work, restored, "reset1", "undo")
        self.assertIsNone(mc.read_swap(self.ctx, "reset1", "undo"))
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_unhealthy_undo_retains_post_reset_edits_until_recovery(self):
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        with sqlite3.connect(self.live) as db:
            db.execute("INSERT INTO t (body) VALUES ('new edit')")
        work = mc.work_dir(self.ctx, "reset1", "undo")
        old = os.path.join(work, "previous", "home")
        lstat = os.lstat

        def lookup(path, *args, **kw):
            if path == old and not os.path.exists(self.home):
                raise OSError(errno.EIO, "lookup failed")
            return lstat(path, *args, **kw)

        with mock.patch.object(mc, "restore_answers", return_value=False), mock.patch.object(os, "lstat", lookup):
            self.assertNotEqual(self.run_kind(mc.run_undo), "done")
        self.assertEqual(mc.read_swap(self.ctx, "reset1", "undo")["phase"], "reverting")
        self.assertEqual(r11.rows(os.path.join(old, "messages.db")), ["night", "new edit"])
        self.assertEqual(mc.recover_swap(self.ctx, "reset1", "undo"), "failed")
        self.assertEqual(r11.rows(self.live), ["night", "new edit"])

    def test_undo_rollback_lookup_failure_holds_current_history(self):
        work = mc.work_dir(self.ctx, "reset1", "undo")
        previous = os.path.join(work, "previous")
        old = os.path.join(previous, "home")
        os.makedirs(previous)
        os.rename(self.home, old)
        sqlite_db(self.live, "candidate")
        record = {"phase": "swap", "incoming": ["home"], "aside": ["home"]}
        mc.write_private(mc.swap_record(self.ctx, "reset1", "undo"), record)
        lstat = os.lstat

        def lookup(path, *args, **kw):
            if path == old:
                raise OSError(errno.EIO, "lookup failed")
            return lstat(path, *args, **kw)

        with mock.patch.object(os, "lstat", lookup), self.assertRaises((OSError, ValueError)):
            mc.rollback_swap(self.ctx, work, record, "reset1", "undo")
        self.assertEqual(mc.read_swap(self.ctx, "reset1", "undo"), record)
        self.assertEqual(r11.rows(os.path.join(old, "messages.db")), ["live"])
        mc.rollback_swap(self.ctx, work, record, "reset1", "undo")
        self.assertEqual(r11.rows(self.live), ["live"])
        retained, = pathlib.Path(work).parent.glob("undo-reset1-*Z")
        self.assertEqual(r11.rows(retained / "restore" / self.data.lstrip("/") / mc.AUTH_DB), ["candidate"])

    def test_reset_and_undo_preserve_unidentified_stage_outside_the_snapshot(self):
        note = pathlib.Path(self.data, mc.BACKUP_STAGE_DIR, "owner-note")
        note.parent.mkdir(mode=0o700)
        note.write_bytes(b"owner data")
        original = note.stat().st_ino
        for run, rows in ((mc.run_reset, ["night"]), (mc.run_undo, ["live"])):
            self.assertEqual(self.run_kind(run), "done")
            self.assertEqual(r11.rows(self.live), rows)
            self.assertFalse(pathlib.Path(self.repo, self.snaps[-1]["id"], mc.BACKUP_STAGE_DIR).exists())
            self.assertTrue(note.exists())
            self.assertEqual(note.stat().st_ino, original)
            self.assertEqual(note.read_bytes(), b"owner data")

    def test_w2_a_hot_journal_at_the_live_messages_db_refuses_the_reset(self):
        hot_journal(self.live + "-journal", self.victim)
        self.refused(mc.run_reset, self.home_files())

    def test_w2_a_hot_journal_at_the_live_messages_db_refuses_the_undo(self):
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        hot_journal(self.live + "-journal", self.victim)
        self.refused(mc.run_undo, self.home_files())

    def test_w2_a_live_home_that_is_a_link_is_refused(self):
        for runner in (mc.run_reset, mc.run_undo):
            with self.subTest(runner=runner.__name__):
                if runner is mc.run_undo:
                    r11.shutil.rmtree(self.data)
                    sqlite_db(self.live, "live")
                    owned_by_home_user(self.tmp, self.home)
                    mark_machine(self.data)
                    self.assertEqual(self.run_kind(mc.run_reset), "done")
                target = os.path.join(self.other, "home-%s" % runner.__name__)
                os.rename(self.home, target)
                os.symlink(target, self.home)
                self.refused(runner)
                self.assertEqual(os.readlink(self.home), target)

    def test_c2_a_live_restore_provenance_that_is_not_a_file_refuses_the_reset(self):
        # PINPRE2 C2: Undo writes home/restore-provenance.json over this snapshot's entry; a folder or a link there is refused first.
        marker = os.path.join(self.home, mc.RESTORE_PROVENANCE_FILE)
        for kind in ("folder", "link"):
            with self.subTest(kind=kind):
                os.mkdir(marker) if kind == "folder" else os.symlink(self.victim, marker)
                listing = sorted(os.listdir(self.home))
                self.refused(mc.run_reset)
                self.assertEqual(sorted(os.listdir(self.home)), listing)
                self.assertEqual(r11.rows(self.live), ["live"], "the live home was changed")
                self.assertEqual(os.path.isdir(marker) and not os.path.islink(marker), kind == "folder")
                os.rmdir(marker) if kind == "folder" else os.unlink(marker)
        self.assertEqual(self.run_kind(mc.run_reset), "done", "a regular provenance file (or none) is a normal reset")

    def test_c2_a_regular_live_restore_provenance_goes_reset_then_undo(self):
        with open(os.path.join(self.home, mc.RESTORE_PROVENANCE_FILE), "w") as handle:
            handle.write("{}")
        owned_by_home_user(self.tmp, self.home)
        self.assertEqual(self.run_kind(mc.run_reset), "done")
        self.assertEqual(self.run_kind(mc.run_undo), "done")
        self.assertEqual(r11.rows(self.live), ["live"])

    def test_fable3_a_live_messages_db_that_is_a_link_is_refused(self):
        target = os.path.join(self.other, "messages.db")
        os.rename(self.live, target)
        os.symlink(target, self.live)
        self.refused(mc.run_reset)
        self.assertEqual(os.readlink(self.live), target)
        self.assertEqual(r11.rows(target), ["live"])

    def test_l2_a_missing_sign_in_table_is_made_from_the_checked_in_schema(self):
        planted = "CREATE TABLE cloud_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, CHECK (length(key) < 99))"
        conn = sqlite3.connect(self.live)
        conn.execute(planted)
        conn.execute("INSERT INTO cloud_meta VALUES ('environment', 'e1')")
        conn.commit()
        conn.close()
        restored = os.path.join(self.tmp, "restored", "messages.db")
        sqlite_db(restored, "restored")
        mc.carry_auth_state(self.live, restored)
        conn = sqlite3.connect(restored)
        try:
            made = conn.execute("SELECT sql FROM sqlite_master WHERE name='cloud_meta'").fetchone()[0]
            carried = conn.execute("SELECT key, value FROM cloud_meta").fetchall()
        finally:
            conn.close()
        self.assertEqual(made, mc.AUTH_SCHEMA["cloud_meta"])
        self.assertEqual(carried, [("environment", "e1")])
        self.assertEqual(sorted(mc.AUTH_SCHEMA), sorted(mc.AUTH_TABLES))



def auth_db(path, device):
    """A database with the checked-in sign-in tables and one cloud_devices row."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    conn = sqlite3.connect(path)
    for table in mc.AUTH_TABLES:
        conn.execute(mc.AUTH_SCHEMA[table])
    conn.execute("INSERT INTO cloud_devices (id, account, scope, publicKey, assertionKey) VALUES (?, 'a', 'owner', 'k', 'k')", (device,))
    conn.commit()
    conn.close()


def devices(path):
    conn = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        return [r[0] for r in conn.execute("SELECT id FROM cloud_devices ORDER BY id")]
    finally:
        conn.close()


class PinPre2(unittest.TestCase):
    """PINPRE2 C1 (Astra 1): root never opens a SQLite file the home user can write. The sign-in carry and the restore mark run in a
    forked child with the live home's uid and gid; root only moves the database in and out after lstat checks. Under root a hot journal
    planted at the live messages.db naming a root-only file leaves that file in place, and a clean live home still carries its sign-in
    rows. Astra 4: an absent live messages.db leaves no sign-in row in the restored one."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(r11.shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "data", "home")
        self.live = os.path.join(self.home, "messages.db")
        auth_db(self.live, "live-device")
        owned_by_home_user(self.tmp, self.home)
        self.restored = os.path.join(self.tmp, "restore", "home", "messages.db")
        auth_db(self.restored, "revoked-device")
        self.root_only = os.path.join(self.tmp, "root-only")
        os.makedirs(self.root_only, mode=0o700)
        self.victim = os.path.join(self.root_only, "victim")
        with open(self.victim, "w") as handle:
            handle.write("root only")

    def carry(self, current, **kwargs):
        with redirect_stderr(io.StringIO()):
            mc.carry_auth_state(current, self.restored, **kwargs)

    @unittest.skipUnless(os.geteuid() == 0, "needs root: the witness is root's own rights")
    def test_c1_a_hot_journal_at_the_live_db_cannot_delete_a_root_only_file(self):
        hot_journal(self.live + "-journal", self.victim)
        os.lchown(self.live + "-journal", HOME_UID, HOME_UID)
        try:
            self.carry(self.live)
        except ValueError:
            pass
        self.assertTrue(os.path.exists(self.victim), "root opened the live database: the root-only file its journal names is gone")

    def test_c1_a_clean_live_home_carries_its_sign_in_rows_and_the_mark(self):
        self.carry(self.live, home=self.home, mark=("reset1", "reset"))
        self.assertEqual(devices(self.restored), ["live-device"])
        info = os.lstat(self.restored)
        self.assertEqual((info.st_uid, info.st_mode & 0o777), (os.lstat(self.home).st_uid, 0o600))
        conn = sqlite3.connect(self.restored)
        try:
            self.assertEqual(conn.execute("SELECT reset_id, operation FROM restore_pending").fetchall(), [("reset1", "reset")])
        finally:
            conn.close()
        self.assertEqual(sorted(os.listdir(os.path.dirname(self.restored))), ["messages.db"])
        self.assertEqual(sorted(os.listdir(os.path.join(self.tmp, "data"))), ["home"], "the carry folder was left behind")

    @unittest.skipUnless(os.geteuid() == 0, "needs root")
    def test_c1_a_root_owned_live_home_is_refused_under_root(self):
        os.lchown(self.home, 0, 0)
        with self.assertRaises(ValueError):
            self.carry(self.live)
        self.assertEqual(devices(self.restored), ["revoked-device"])

    def test_missing_staged_database_is_refused_even_without_a_live_db(self):
        os.unlink(self.restored)
        with self.assertRaises(ValueError):
            self.carry(None, home=self.home, may_create=False)

    def test_astra4_an_absent_live_db_leaves_no_sign_in_row(self):
        os.unlink(self.live)
        self.carry(None, home=self.home)
        self.assertEqual(devices(self.restored), [])


# BKRO3: every sqlite3_open*/sqlite3_open_v2 call ("S"), and every libc open of a path holding "messages.db" ("O"), with the euid.
SQLITE_OPEN_SHIM = r"""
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
typedef int (*sq_open_v2)(const char *, void **, int, const char *);
typedef int (*sq_open)(const char *, void **);
static void note(const char *kind, const char *path, int flags) {
  const char *log = getenv("BKRO3_OPEN_LOG");
  if (!log || !path || (kind[0] == 'O' && !strstr(path, "messages.db"))) return;
  int fd = ((open_fn)dlsym(RTLD_NEXT, "open"))(log, O_WRONLY | O_APPEND | O_CREAT, 0666);
  if (fd >= 0) { dprintf(fd, "%s %d %d %s\n", kind, (int)geteuid(), flags, path); close(fd); }
}
#define MODE mode_t m = 0; if (f & (O_CREAT | O_TMPFILE)) { va_list a; va_start(a, f); m = va_arg(a, int); va_end(a); }
int open(const char *p, int f, ...) { MODE note("O", p, f); return ((open_fn)dlsym(RTLD_NEXT, "open"))(p, f, m); }
int open64(const char *p, int f, ...) { MODE note("O", p, f); return ((open_fn)dlsym(RTLD_NEXT, "open64"))(p, f, m); }
int openat(int d, const char *p, int f, ...) { MODE note("O", p, f); return ((openat_fn)dlsym(RTLD_NEXT, "openat"))(d, p, f, m); }
int openat64(int d, const char *p, int f, ...) { MODE note("O", p, f); return ((openat_fn)dlsym(RTLD_NEXT, "openat64"))(d, p, f, m); }
/* Python dlopens _sqlite3 and its libsqlite3 with local scope: RTLD_NEXT cannot see it, the loaded library is named directly. */
static void *real(const char *name) { return dlsym(dlopen("libsqlite3.so.0", RTLD_LAZY | RTLD_NOLOAD), name); }
int sqlite3_open_v2(const char *p, void **db, int f, const char *v) { note("S", p, f); return ((sq_open_v2)real("sqlite3_open_v2"))(p, db, f, v); }
int sqlite3_open(const char *p, void **db) { note("S", p, 0); return ((sq_open)real("sqlite3_open"))(p, db); }
"""


class BkRo3ResetUndo(unittest.TestCase):
    """BKRO3 (MC63, Astra/Fable 1 on the ship branch): a clean reset then its undo, end to end under root, with a shim preloaded that
    logs every SQLite open and every libc open of a messages.db path with the euid. Root makes no SQLite open at all; the sign-in
    carry and the restore mark open SQLite only as the home user, in both runs; root never opens a -wal, -shm or -journal of
    messages.db, nor the live home's messages.db for writing (restic's plain read of it is the one root open)."""

    @unittest.skipUnless(os.geteuid() == 0, "needs root: the witness is that root makes no SQLite open")
    def test_reset_and_undo_open_no_home_sqlite_file_as_root(self):
        cc = r11.shutil.which("cc") or r11.shutil.which("gcc")
        self.assertIsNotNone(cc, "no C compiler for the open witness")
        tmp = tempfile.mkdtemp()
        self.addCleanup(r11.shutil.rmtree, tmp, True)
        os.chmod(tmp, 0o711)
        shim = os.path.join(tmp, "sqlite-open-log.so")
        with open(shim + ".c", "w") as handle:
            handle.write(SQLITE_OPEN_SHIM)
        r11.subprocess.run([cc, "-shared", "-fPIC", "-O1", "-o", shim, shim + ".c", "-ldl"], check=True)
        log = os.path.join(tmp, "opens.log")
        env = {k: v for k, v in os.environ.items() if not k.startswith("BKRO3")}
        env.update(LD_PRELOAD=shim, BKRO3_INNER=tmp, BKRO3_LOG=log)
        run = r11.subprocess.run([sys.executable, "-I", "-B", str(r11.HERE / "bkimg12_test.py")], env=env, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("INNER OK reset=done undo=done", run.stdout)
        phase, seen = None, []
        for line in (r11.read_or_none(log) or b"").decode().splitlines():
            if line.startswith("PHASE "):
                phase = line.split()[1]
                continue
            kind, uid, flags, path = line.split(" ", 3)
            seen.append((phase, kind, int(uid), int(flags), path))
        live = os.path.realpath(os.path.join(run.stdout.split("LIVE ", 1)[1].split()[0]))
        self.assertEqual([s for s in seen if s[1] == "S" and s[2] == 0], [], "root opened SQLite")
        for phase in ("reset", "undo"):
            self.assertTrue([s for s in seen if s[0] == phase and s[1] == "S" and s[2] == HOME_UID and s[4].endswith("/messages.db")],
                            "no home-user SQLite open of messages.db in the %s: %r" % (phase, seen))
        self.assertEqual([s for s in seen if s[1] == "O" and s[2] == 0 and s[4].endswith(("-wal", "-shm", "-journal"))], [],
                         "root opened a SQLite side file")
        self.assertEqual([s for s in seen if s[1] == "O" and s[2] == 0 and os.path.realpath(s[4]) == live and s[3] & os.O_ACCMODE],
                         [], "root opened the live messages.db for writing")


def inner_reset_undo(base, log):
    """BkRo3ResetUndo's runs, in a process with the shim preloaded; the log is switched on only for run_reset and run_undo."""
    case = PinPrecondition("test_w1_a_clean_home_goes_reset_then_undo_with_the_real_pre_reset_snapshot")
    with mock.patch.object(tempfile, "tempdir", base):
        case.setUp()
    try:
        print("LIVE %s" % case.live)
        open(log, "w").close()
        os.chmod(log, 0o666)
        outcome = {}
        for phase, runner in (("reset", mc.run_reset), ("undo", mc.run_undo)):
            with open(log, "a") as handle:
                handle.write("PHASE %s\n" % phase)
            os.environ["BKRO3_OPEN_LOG"] = log
            try:
                outcome[phase] = case.run_kind(runner)
            finally:
                del os.environ["BKRO3_OPEN_LOG"]
        assert outcome == {"reset": "done", "undo": "done"}, outcome
        assert r11.rows(case.live) == ["live"], r11.rows(case.live)
        print("INNER OK reset=%s undo=%s" % (outcome["reset"], outcome["undo"]))
    finally:
        case.doCleanups()


class LauncherGateFirst(unittest.TestCase):
    """PINPRE2 (Astra 3): a launch refused by the gate (the reset/undo start inhibition) makes no volume folder: the gate is decided
    before bind_home_volume, so a boot in the middle of a reset swap never leaves /data/home for the rollback to find."""

    def test_astra3_a_refused_gate_binds_no_volume(self):
        loader = importlib.machinery.SourceFileLoader("ml_pinpre2", str(r11.CLOUD_HOME / "murage-home-launch.py"))
        ml = importlib.util.module_from_spec(importlib.util.spec_from_loader("ml_pinpre2", loader))
        loader.exec_module(ml)
        calls = []

        def refuse():
            calls.append("gate")
            raise ml.Refused("gate_phase")
        patches = {"read_identity": lambda: {"uid": 2001, "gid": 2001, "proxyUid": 2002, "proxyGid": 2002}, "read_home_env": lambda: {"MURAGE_CLOUD_MACHINE_ID": "m1"}, "start_gate": refuse}
        for name in ("bind_home_volume", "prepare_engine_homes", "prepare_broker_dir", "prepare_data_ops_lock"):
            patches[name] = lambda *a, name=name: calls.append(name)
        with mock.patch.multiple(ml, **patches), mock.patch.object(ml.os, "geteuid", lambda: 0), \
                mock.patch.object(ml.os, "getuid", lambda: 0), mock.patch.object(ml.os, "umask", lambda m: 0o022):
            with self.assertRaises(ml.Refused):
                ml.main()
        self.assertEqual(calls, ["gate"])

class RetainingRestic(r11.FakeRestic):
    """The fake restic of bkimg11 plus restic forget as restic applies a policy (internal/restic/snapshot_policy.go): the --tag
    filter (a comma list is all of its tags, two --tag flags are either), newest first, --keep-tag keeps a match, --keep-last N the
    newest N, --keep-daily/--keep-weekly one per day/ISO week while counts are left (the oldest snapshot too while one is left),
    bare ids are removed. One host and path, so one group. Each backup is dated self.day (a night)."""

    def __init__(self, root, excludes):
        super().__init__(root, excludes)
        self.day = datetime.date(2030, 1, 1)

    def stamp(self, day):
        return day.isoformat() + "T03:00:00Z"

    def capture(self, args, env):
        code, out = super().capture(args, env)
        if args[1] == "backup" and self.snaps:
            self.snaps[-1]["time"] = self.stamp(self.day)
        return code, out

    def run(self, args, env):
        if args[1] != "forget":
            return super().run(args, env)
        self.calls.append(list(args))
        valued = {"--tag", "--keep-tag", "--keep-last", "--keep-daily", "--keep-weekly", "-o"}
        opts, ids, i = {}, [], 2
        while i < len(args):
            if args[i] in valued:
                opts.setdefault(args[i], []).append(args[i + 1])
                i += 2
            elif args[i] == "--prune":
                i += 1
            elif args[i].startswith("-"):
                raise AssertionError("fake restic forget: unknown flag " + args[i])
            else:
                ids.append(args[i])
                i += 1
        if ids:
            self.snaps = [s for s in self.snaps if s["id"] not in ids]
            return 0
        def has(snap, taglists):
            return any(all(t in snap["tags"] for t in tl.split(",")) for tl in taglists)
        group = [s for s in self.snaps if not opts.get("--tag") or has(s, opts["--tag"])]
        group.sort(key=lambda s: s["time"], reverse=True)
        day = lambda s: s["time"][:10]
        week = lambda s: "%d-%02d" % datetime.date.fromisoformat(s["time"][:10]).isocalendar()[:2]
        buckets = []
        for flag, bucker in (("--keep-last", None), ("--keep-daily", day), ("--keep-weekly", week)):
            if flag in opts:
                buckets.append([int(opts[flag][-1]), None, bucker])
        if not buckets and "--keep-tag" not in opts:
            return 1  # restic refuses a forget with no policy and no ids
        drop = []
        for nr, snap in enumerate(group):
            keep = "--keep-tag" in opts and has(snap, opts["--keep-tag"])
            for b in buckets:
                if b[0] > 0:
                    val = nr if b[2] is None else b[2](snap)
                    if val != b[1] or nr == len(group) - 1:
                        keep, b[1], b[0] = True, val, b[0] - 1
            if not keep:
                drop.append(snap["id"])
        self.snaps = [s for s in self.snaps if s["id"] not in drop]
        return 0


class RetainNewestComplete(unittest.TestCase):
    """MAIN guard on the failed-night retention (cl-bkro7): retention always keeps the newest COMPLETE snapshot, however old. A home
    in service (five weeks of complete nights), one more complete night, then ten nights that fail: the 7 daily / 4 weekly pruning
    never leaves it with only failed nights newer than an older complete, the last complete night is still listed and is the reset
    pick, and every failed night writes its own attempt record so the heartbeat reports backupPartial (the page) each night."""

    def setUp(self):
        r11.Night.setUp(self)
        self.restic = RetainingRestic(os.path.join(self.tmp, "repo"), self.excludes)
        self.restic.source = self.source

    night = r11.Night.night
    record = r11.Night.record

    def seed_history(self, nights):
        first = self.restic.day - datetime.timedelta(days=nights)
        for n in range(nights):
            sid = ("%016x" % (0xa000 + n)) * 4
            self.restic.snaps.append({"id": sid, "tree": "t" + sid[:8], "tags": ["nightly", "complete"],
                                      "time": self.restic.stamp(first + datetime.timedelta(days=n))})

    def dated_night(self, fail):
        clock = datetime.datetime.combine(self.restic.day, datetime.time(3), datetime.timezone.utc).timestamp()
        real = mb._stage_and_back_up
        def unstaged(*args):
            # ARB-BKRO FIX-1 (e): the night's messages.db was not staged, so the night never counts complete.
            outcome = real(*args)
            if type(outcome) is int:
                return outcome
            code, out, staged, raw = outcome
            return code, out, set(staged) - {"messages.db"}, raw
        with mock.patch.object(mb.time, "time", lambda: clock), \
                mock.patch.object(mb, "_stage_and_back_up", unstaged if fail else real):
            code = self.night()
        self.restic.day += datetime.timedelta(days=1)
        return code

    def reset_pick(self):
        ctx = {"backup": mb, "run": lambda args, env=None, limit=None, timeout=None: self.restic.capture(args, env)}
        return mc.last_good_snapshot(ctx, {"repository": "/repo", "passwordFile": "/pw"})

    def test_ten_failed_nights_keep_the_newest_complete_and_page_each_night(self):
        self.seed_history(35)
        self.assertEqual(self.dated_night(fail=False), 0)
        good = self.record("-verified")["snapshot"]
        self.assertEqual(self.reset_pick(), good)
        pages = []
        for n in range(10):
            self.assertNotEqual(self.dated_night(fail=True), 0, n)
            health = r11.ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]
            self.assertIn("backupPartial", health, "failed night %d did not page" % n)
            pages.append(health["backupPartial"]["at"])
        self.assertEqual(len(set(pages)), 10, "each failed night pages with its own attempt time")
        # the prune a failed night runs (cl-bkro7), once more after the last of them
        if hasattr(mb, "forget_failed_nights"):
            self.assertEqual(mb.forget_failed_nights(self.restic.run, [], {}, ["--prune"]), 0)
        listed = [s["id"] for s in self.restic.snaps if "complete" in s["tags"]]
        self.assertIn(good, listed, "retention removed the newest complete snapshot after ten failed nights")
        self.assertEqual(self.reset_pick(), good, "the reset pick is no longer the newest complete night")


if __name__ == "__main__" and os.environ.get("BKRO3_INNER"):
    inner_reset_undo(os.environ["BKRO3_INNER"], os.environ["BKRO3_LOG"])
    sys.exit(0)

if __name__ == "__main__":
    unittest.main()
