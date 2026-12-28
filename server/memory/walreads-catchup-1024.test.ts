// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the catch-up's log copy (admission-shared.ts rule 6, io-budget.ts grantCatchupCopy, revoke-budget.ts setRevokeCatchupWalking, the
// index.ts line that hands it in) + this witness = q1024-walreads. The catch-up itself (memory-revocation.ts) = q1024-revokecatchup /
// q1024-orphanprobe; the off-thread pass = wal-maintenance.ts (its owners); the backlog helper = q1024-revokecatchup. Ruling: MAIN
// READGATE-1024 (n4:10912, "no disk reads": busy reads no worse than 1.0.23).
// End to end on the real start (node server/index.ts, the checkpointer thread and the admission ledger as shipped): a data directory whose
// messages.db carries an owed revoke backlog, and NOBODY using the app (every minute idle). The start's catch-up walks it outside the pace.
// Before the fix the idle rule refused every copy of the frames it wrote, so the log was never copied while the walk ran: its file grew
// with every commit (5 GB on the owner's data in 45 min) and all of it was left to the next reader. Read on the files only: the log's size
// while the walk runs, and at its end the frames the log index says are not copied yet.
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { healthOk, sleep, startServer, waitExited } from "../testing/strict-fs.ts";

// the walk writes about 40 KiB of log for each of these jobs (160 MiB in all, measured on the base); the server's own limit for a
// restarted log is 16 MiB (database.ts JOURNAL_SIZE_LIMIT_BYTES) and the off-thread pass copies every 4 MiB (wal-maintenance.ts STEP_BYTES)
const SHAPE = { inherit: 4000, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 };
const MiB = 1024 * 1024, PEAK_MAX_MIB = 64, UNCOPIED_MAX_MIB = 16, CATCHUP_S = 300;
const count = (db: DatabaseSync, sql: string) => Number(Object.values(db.prepare(sql).get() ?? { n: Number.NaN })[0]);
const owed = (db: DatabaseSync) => count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
const walBytes = (file: string) => { try { return statSync(file + "-wal").size; } catch { return 0; } };
/** The log index header (SQLite's -shm): frames in the log and frames already copied into the database file. NaN when unreadable. */
function uncopiedBytes(file: string): number {
  let fd = -1;
  try {
    fd = openSync(file + "-shm", "r");
    const head = Buffer.alloc(100);
    if (readSync(fd, head, 0, 100, 0) !== 100 || !head.subarray(0, 48).equals(head.subarray(48, 96))) return Number.NaN;
    const u32 = (at: number) => endianness() === "LE" ? head.readUInt32LE(at) : head.readUInt32BE(at);
    const u16 = (at: number) => endianness() === "LE" ? head.readUInt16LE(at) : head.readUInt16BE(at);
    const page = u16(14) === 1 ? 65536 : u16(14);
    return Math.max(0, u32(16) - u32(96)) * (page + 24);
  } catch { return Number.NaN; }
  finally { if (fd >= 0) closeSync(fd); }
}

describe.skipIf(process.platform === "win32")("the start's catch-up on the real server with nobody using it: its log is copied as it goes", () => {
  it("W-WAL1 an idle start that finishes an owed revoke walk never lets the log grow past its limit, and leaves no backlog to copy", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-walreads-")), data = join(home, ".murage"), file = join(data, "messages.db");
    try {
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
      // start 0: the real server makes its files; a clean stop
      const port = await freePortBlock([0, 1]);
      const first = startServer(home, port);
      expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
      first.child.kill("SIGTERM"); expect(await waitExited(first), first.out().slice(-4000)).toBe(true);
      // the owed backlog, written into the app's own messages.db as an earlier build left it; this handle is closed before the start,
      // and nothing but the server has the database open while it walks (no reader of the test's can hold the log)
      const seedDb = new DatabaseSync(file);
      let total = 0;
      try { seedRevokeBacklog(new WritetimeFixture(seedDb).cert(true), SHAPE); total = owed(seedDb); seedDb.exec("DELETE FROM transcript_index_state WHERE name='attachment_name'; PRAGMA wal_checkpoint(TRUNCATE)"); }
      finally { seedDb.close(); }
      // start 1: the catch-up, and not one request after the health probe
      const one = startServer(home, port, { NODE_OPTIONS: `--import=${new URL("../testing/idle-load-preload.mjs", import.meta.url).href}` });
      try {
        expect(await healthOk(port, one), one.out().slice(-4000)).toBe(true);
        const t0 = Date.now(); let peak = 0;
        const finished = () => one.out().includes("the revoke walk left owed at this start is finished");
        while (Date.now() - t0 < CATCHUP_S * 1000 && !finished()) { peak = Math.max(peak, walBytes(file)); await sleep(100); }
        const walked = finished(), ms = Date.now() - t0;
        // the copy of the last commits lands within the pass's own clock (wal-maintenance.ts DUE_MS, IDLE_DUE_MS 5 s of quiet)
        let uncopied = uncopiedBytes(file);
        for (let i = 0; i < 80 && !(uncopied <= UNCOPIED_MAX_MIB * MiB); i++) { await sleep(100); uncopied = uncopiedBytes(file); }
        peak = Math.max(peak, walBytes(file));
        console.info(`WALREADS W-WAL1 jobs=${total} walked=${walked} ms=${ms} peakMiB=${(peak / MiB).toFixed(1)} uncopiedMiB=${(uncopied / MiB).toFixed(1)} endMiB=${(walBytes(file) / MiB).toFixed(1)}`);
        // one line per claim (MAIN-RULING 2026-12-08T19:32:06Z): the fixture is the owed backlog, the walk finishes, and each log bound holds
        expect(total, "the seeded backlog is the owed walk").toBeGreaterThanOrEqual(SHAPE.inherit);
        expect(walked, `the start's catch-up finishes the owed walk within ${CATCHUP_S} s`).toBe(true);
        expect(Math.ceil(peak / MiB), "the log is copied as the catch-up goes: its peak stays under the bound").toBeLessThanOrEqual(PEAK_MAX_MIB);
        expect(Math.ceil(uncopied / MiB), "no backlog of uncopied log is left behind the catch-up").toBeLessThanOrEqual(UNCOPIED_MAX_MIB);
        const look = new DatabaseSync(file, { readOnly: true });
        try {
          const done = look.prepare("SELECT coalesce((SELECT done FROM transcript_index_state WHERE name='attachment_name'),0) AS n");
          const until = Date.now() + 15_000;
          while (done.get()?.n !== 1 && Date.now() < until) await sleep(100);
          expect(done.get()?.n, "the transcript backfill resumes after the startup revoke walk").toBe(1);
        } finally { look.close(); }
      } finally { one.child.kill("SIGTERM"); await waitExited(one); }
      // the walk's end state, read on the file after the stop
      const look = new DatabaseSync(file, { readOnly: true });
      try { expect(owed(look)).toBe(0); } finally { look.close(); }
    } finally { await removeTempDir(home); }
  }, 600_000);
});
