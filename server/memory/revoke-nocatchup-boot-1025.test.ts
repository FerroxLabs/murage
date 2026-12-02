// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness + the deletion of the start's revoke catch-up = q1025-idlecause (MAIN-RULING 2026-12-02T04:45:32Z, D1); the real
// server start (index.ts "memoryRevocation"), the runner and its pace (memory-revocation.ts, revoke-budget.ts) keep their owners.
// 1.0.24 finished the revoke walk owed at a start outside the pace, at every start (q1024-revokecatchup): on the owner's data that was
// 105-253 MB written a minute after each start (q1025-idlecause MEASURE). 1.0.25 deletes it: the start at listen wakes the paced runner
// as 1.0.23 did. End to end on the real start: node server/index.ts on a data directory whose messages.db carries an owed revoke backlog
// (the backlog of the 1.0.24 catch-up witnesses), nobody using the app. Read from outside the process: the bytes the server wrote in its
// first minute after it answered health (/proc/<pid>/io wchar: every write and pwrite, the database and its log included), and the owed
// jobs and pending rows on the file. The minute stays inside what the pace lets the revoke walk write (the largest wall-clock budget closing
// work has with no reader waiting, REVOKE_LIVE_CLOSING, written once and copied once), and the walk still moves (a runner that never wakes
// would pass the byte bar alone).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { REVOKE_LIVE_CLOSING } from "./revoke-budget.ts";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { healthOk, sleep, startServer, waitExited } from "../testing/strict-fs.ts";

// the 1.0.24 boot witness's backlog: paced it takes many minutes, caught up it was seconds of slices
const SHAPE = { inherit: 6000, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 };
const WINDOW_S = 60, MiB = 1024 * 1024;
/** The most the paced walk may write in a minute with no reader waiting: the closing wall-clock budget of a minute that is not idle (the
 * larger of the two, revoke-budget.ts REVOKE_LIVE_CLOSING; an idle one is REVOKE_IDLE_CLOSING), once into the log and once copied. */
const BAR_MIB = (2 * REVOKE_LIVE_CLOSING.bytesPerMinute) / MiB;
const linuxOnly = describe.skipIf(process.platform !== "linux");

const count = (db: DatabaseSync, sql: string) => Number(Object.values(db.prepare(sql).get() ?? { n: Number.NaN })[0]);
const owed = (db: DatabaseSync) => count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
const pending = (db: DatabaseSync) => count(db, "SELECT count(*) AS n FROM memory_deny_pending") + count(db, "SELECT count(*) AS n FROM memory_deny_pending_scope");
const wchar = (pid: number) => Number(/^wchar: (\d+)$/m.exec(readFileSync(`/proc/${pid}/io`, "utf8"))?.[1] ?? Number.NaN);

linuxOnly("q1025-idlecause D1: no revoke catch-up write window after a start", () => {
  it("W-NOCATCHUP-BOOT a start with owed revokes writes no more in its first minute than the paced walk may, and the walk still moves", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-nocatchup-")), data = join(home, ".murage"), file = join(data, "messages.db");
    try {
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit" }));
      // start 0: the real server makes its files and runs its one-time work; a clean stop
      const port = await freePortBlock([0, 1]);
      const first = startServer(home, port);
      expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
      await sleep(5_000);
      first.child.kill("SIGTERM"); expect(await waitExited(first), first.out().slice(-4000)).toBe(true);
      // the owed backlog, written into the app's own messages.db as an earlier build left it
      const seedDb = new DatabaseSync(file);
      try { seedRevokeBacklog(new WritetimeFixture(seedDb).cert(true), SHAPE); } finally { seedDb.close(); }
      const look = new DatabaseSync(file, { readOnly: true });
      try {
        const owedAtStart = owed(look), pendingAtStart = pending(look);
        // start 1: the start under test, nobody using the app. --report-on-signal makes index.ts protectPasswordProcess skip its prctl(PR_SET_DUMPABLE 0) (password-process-protection.mjs UNSAFE), so /proc/<pid>/io stays readable where the engine-exclusion addon is built (CI, remote boxes)
        const run = startServer(home, port, { NODE_OPTIONS: "--report-on-signal" });
        try {
          expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
          const pid = run.child.pid!, w0 = wchar(pid);
          await sleep(WINDOW_S * 1000);
          const writtenMiB = (wchar(pid) - w0) / MiB, owedAfter = owed(look), pendingAfter = pending(look);
          console.info(`NOCATCHUP W1 owed=${owedAtStart}->${owedAfter} pending=${pendingAtStart}->${pendingAfter} writtenMiB=${writtenMiB.toFixed(1)} barMiB=${BAR_MIB}`);
          expect({ owedAtStart: owedAtStart > 0, withinPace: writtenMiB <= BAR_MIB, walkMoved: owedAfter < owedAtStart || pendingAfter < pendingAtStart },
            `wrote ${writtenMiB.toFixed(1)} MiB in ${WINDOW_S} s (bar ${BAR_MIB} MiB); owed ${owedAtStart}->${owedAfter}, pending ${pendingAtStart}->${pendingAfter}`)
            .toEqual({ owedAtStart: true, withinPace: true, walkMoved: true });
        } finally { run.child.kill("SIGTERM"); await waitExited(run); }
      } finally { look.close(); }
    } finally { await removeTempDir(home); }
  }, 300_000);
});
