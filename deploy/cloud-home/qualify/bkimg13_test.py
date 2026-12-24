#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
# MC63 amendment to the ARB-BKRO ONE RULE (rd-bkdbs Q2, G1-G3). Owners: image side = cl-bkro5/cl-bkro6 (cloud-image/1024-rc13-bk3);
# CP side (strict heartbeat schema) = MurageCloud CP lanes; signature = MC63.
# COMPLETE set = messages.db, connected-app-ledger.db, phone-calls.db. A night is complete only when each of those that exists live is
# staged (online backup by the home uid, integrity-checked); a staging error of any of them fails the night closed. Every other
# database is best-effort (staged, else raw). murage-control never sends an `excluded` field in backupPartial (the CP schema is
# strict: an unknown key makes the heartbeat 400).
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import shutil
import sqlite3
import tempfile
import unittest
from contextlib import redirect_stderr

# The ROUND 11 night fixture (fake restic, crashed writers), loaded by path: python3 -I puts no script folder on sys.path.
_loader = importlib.machinery.SourceFileLoader("bkimg11_test", str(pathlib.Path(__file__).resolve().parent / "bkimg11_test.py"))
b11 = importlib.util.module_from_spec(importlib.util.spec_from_loader("bkimg11_test", _loader))
_loader.exec_module(b11)
NightFixture, crash_writer, ctl, hot_journal = b11.NightFixture, b11.crash_writer, b11.ctl, b11.hot_journal
mb, read_or_none, rows = b11.mb, b11.read_or_none, b11.rows

COMPLETE = ("messages.db", "connected-app-ledger.db", "phone-calls.db")


def rollback_database(path, count):
    """A clean rollback-journal (DELETE mode) database, like the home's phone-calls.db: no side file left."""
    conn = sqlite3.connect(path, isolation_level=None)
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(count):
        conn.execute("INSERT INTO t (body) VALUES (?)", ("call%d" % i,))
    conn.close()


def unreadable_wal_database(path):
    """A file with a WAL-mode SQLite header and garbage pages: found by the header, never copied consistently."""
    with open(path, "wb") as handle:
        handle.write(mb.SQLITE_MAGIC + b"\x10\x00\x02\x02" + b"\xa5" * (4096 * 3 - 20))


def keys(value):
    if isinstance(value, dict):
        return set(value) | {k for v in value.values() for k in keys(v)}
    if isinstance(value, list):
        return {k for v in value for k in keys(v)}
    return set()


class CompleteSet(NightFixture):
    """Under root these run on the shipping data root (group-writable, sticky), as BkRo4."""

    def night(self):
        b11.owned_by_home_user(self.tmp, self.home)
        b11.shipping_data_root(self.source)
        err = io.StringIO()
        with redirect_stderr(err):
            code = mb.main(config_path=self.config, excludes=self.excludes, last=self.last, source=self.source,
                           runner=self.restic.run, lock=lambda: b11.FakeLock(), capturer=self.restic.capture)
        self.stderr = err.getvalue()
        return code

    def complete(self):
        return [s for s in self.restic.snaps if "complete" in s["tags"]]

    def stored(self, snap):
        return os.path.join(self.restic.root, snap["id"], self.source.lstrip("/"))

    def health(self):
        return ctl.collect_health(data_mount="/nonexistent", backup_last=self.last, events="/nonexistent")[0]

    def assert_failed_closed(self, verified):
        attempt = self.record("-attempt")
        self.assertNotEqual(attempt["exit"], 0)
        self.assertEqual(self.record("-verified"), verified, "the verified stamp moved")
        health = self.health()
        self.assertIn("backupPartial", health)
        self.assertLessEqual(set(health["backupPartial"]), {"at", "snapshotId"}, health["backupPartial"])
        self.assertNotIn("excluded", keys(health))

    def all_three(self):
        crash_writer(os.path.join(self.home, "connected-app-ledger.db"), 7)
        rollback_database(os.path.join(self.home, "phone-calls.db"), 5)

    # A clean night stages all three (the rollback-mode phone-calls.db too), lists them in the stage, stores none of their live files,
    # writes no raw warning, and restores every row of each.
    def test_a_clean_night_stages_and_restores_all_three(self):
        self.all_three()
        self.assertEqual(self.night(), 0, self.stderr)
        snap = self.restic.snaps[-1]
        self.assertIn("complete", snap["tags"])
        with open(os.path.join(self.stored(snap), mb.STAGE_DIR, mb.MANIFEST)) as handle:
            listed = json.load(handle)["databases"]
        self.assertEqual(sorted(listed), ["home/connected-app-ledger.db", "home/phone-calls.db", "messages.db"])
        live = os.path.join(self.stored(snap), "home")
        names = os.listdir(live) if os.path.isdir(live) else []
        self.assertFalse([n for n in names if any(n == rel or n.startswith(rel + "-") for rel in COMPLETE)],
                         "a live file of a complete-set database was stored raw: %r" % names)
        attempt = self.record("-attempt")
        self.assertFalse(attempt and attempt.get("warn"), attempt)
        restored = self.restore_newest()
        self.assertEqual([len(rows(os.path.join(restored, "home", rel))) for rel in COMPLETE], [3, 7, 5])

    # W1a variant (G1): a rollback-mode phone-calls.db beside a hot journal (a crashed writer): exit 1, no restic backup, no complete
    # snapshot, the verified stamp unmoved, backupPartial in the heartbeat ({at, snapshotId} only), the live files unchanged.
    def test_w1a_a_hot_phone_calls_db_fails_the_night_closed(self):
        self.assertEqual(self.night(), 0, self.stderr)
        verified = self.record("-verified")
        db = os.path.join(self.home, "phone-calls.db")
        hot_journal(db)
        self.assertFalse(mb.is_wal_database(db))
        before = [read_or_none(db + s) for s in ("", "-journal")]
        self.restic.calls.clear()
        complete = len(self.complete())
        self.assertEqual(self.night(), 1, self.stderr)
        self.assertEqual(len(self.complete()), complete, "a night with a hot phone-calls.db was tagged complete")
        self.assertFalse([c for c in self.restic.calls if c[1] == "backup"], "restic read a night that must fail closed")
        self.assert_failed_closed(verified)
        self.assertEqual([read_or_none(db + s) for s in ("", "-journal")], before, "a live file changed")

    # G2: connected-app-ledger.db that cannot be copied consistently is never stored raw: the night fails closed at staging, before
    # any restic backup.
    def test_a_ledger_staging_error_fails_the_night_closed(self):
        self.assertEqual(self.night(), 0, self.stderr)
        verified = self.record("-verified")
        unreadable_wal_database(os.path.join(self.home, "connected-app-ledger.db"))
        complete = len(self.complete())
        self.restic.calls.clear()
        self.assertEqual(self.night(), 1, self.stderr)
        self.assertEqual(len(self.complete()), complete, "a raw connected-app-ledger.db night was tagged complete")
        self.assertFalse([c for c in self.restic.calls if c[1] == "backup"], "restic read a night that must fail closed")
        self.assert_failed_closed(verified)

    # The same staging error on a database outside the set stays best-effort: stored raw, the night complete with the raw warning.
    def test_an_other_database_staging_error_goes_raw(self):
        os.makedirs(os.path.join(self.home, "notes"))
        unreadable_wal_database(os.path.join(self.home, "notes", "cache.db"))
        self.assertEqual(self.night(), 0, self.stderr)
        snap = self.restic.snaps[-1]
        self.assertIn("complete", snap["tags"])
        self.assertTrue(os.path.isfile(os.path.join(self.stored(snap), "home", "notes", "cache.db")))
        self.assertEqual(self.record("-attempt").get("raw"), ["notes/cache.db"])
        self.assertEqual(self.health()["backupRawFallback"]["dbs"], ["notes/cache.db"])

    # FIX-1(e) over the set: a phone-calls.db or connected-app-ledger.db that appears after staging (live, not staged) fails the night.
    def test_e_a_set_database_appearing_after_staging_fails_the_night(self):
        for rel in COMPLETE[1:]:
            with self.subTest(rel=rel):
                self.assertEqual(self.night(), 0, self.stderr)
                verified = self.record("-verified")
                live = os.path.join(self.home, rel)
                self.restic.during_backup = lambda: rollback_database(live, 3)
                complete = len(self.complete())
                self.assertEqual(self.night(), 1, self.stderr)
                self.restic.during_backup = None
                self.assertEqual(len(self.complete()), complete, "%s read raw under a complete" % rel)
                self.assert_failed_closed(verified)
                for suffix in ("", "-journal"):
                    if os.path.lexists(live + suffix):
                        os.unlink(live + suffix)


class NoExcludedField(unittest.TestCase):
    """G3: murage-control sends backupPartial as {at, snapshotId} only. An attempt record that still carries excluded/excludedCount
    (written by a d0cb558bbb night before the roll) never puts them in the heartbeat."""

    def test_an_old_attempt_with_excluded_never_reaches_the_heartbeat(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        last = os.path.join(tmp, "last")
        with open(last + "-attempt", "w") as handle:
            json.dump({"exit": 3, "at": 1700000000000, "partial": "ab" * 32, "excluded": ["workspace.db"], "excludedCount": 1}, handle)
        health = ctl.collect_health(data_mount="/nonexistent", backup_last=last, events="/nonexistent")[0]
        self.assertEqual(health["backupPartial"], {"at": 1700000000000, "snapshotId": "ab" * 32})
        self.assertNotIn("excluded", keys(health))
        self.assertNotIn("excludedCount", keys(health))


if __name__ == "__main__":
    unittest.main()
