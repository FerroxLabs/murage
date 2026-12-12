// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1024-walreads (revoke-budget.ts catchupSliceEnding + the grant in endRevokeMeasure). Ruling: MAIN READGATE-1024 (n4:10912).
// Who gives the catch-up's copy grant, on the production callers themselves (ASTRA n4:11132: the ledger file's G rows make the
// transaction by hand). Here the start's catch-up is the real runner, woken as index.ts wakes it at listen with its own counter handed to
// revoke-budget.ts (index.ts "memoryRevocation": setRevokeCatchupWalking(revokeCatchupStats), then wakeMemoryRevocation with `catchup`),
// and stopped in the middle of the owed walk. Then each OTHER production caller of endRevokeMeasure commits rows on the same thread:
//   the send fence's inline drain            memory-revocation.ts drainRevokeMarkerBounded (send-fence deps, :1891)
//   the upgrade/keep-all background drain    the same function with index.ts's arguments ({ rows: 4096, ms: 250 }, background)
//   the waiting turn's own pending rows      memory-revocation.ts closeWaitedPending (fence-pending.ts look)
//   a continuation's settle                  continuation-settle.ts through disclosures.ts continuationMemoryRevoked (the dispatch check)
// Each must change rows (or the row proves nothing) and must leave the grant word untouched; the runner's own slice sets it, and every
// row first sees that grant standing (`byWalk`), so none passes on a build with no grant at all.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { sessionLookup } from "./deny-read.ts";
import { continuationMemoryRevoked, resetSessionHolds } from "./disclosures.ts";
import { CONTENT_SESSION_READER } from "./dispatch.ts";
import * as runner from "./memory-revocation.ts";
import { LineageAllowance, recordSessionRoots } from "./replay-lineage.ts";
import * as budget from "./revoke-budget.ts";
import { commitRevoke } from "./revoke-commit.ts";
import * as marker from "./revoke-marker.ts";
import { sessionKeyOf } from "./session-incarnation.ts";
import { initializeFreshSessionProof } from "./session-proof.ts";
import { noteSessionFrame } from "./session-proof-schema.ts";
import { accessFor, freshDataDir } from "./testing/recall-fixture.ts";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";
import { stampFreshSession, WritetimeFixture } from "./testing/writetime-fixture.ts";

const MINUTE = 60_000, GRANT = 33;
const slots = () => new BigInt64Array(ioBudget.checkpointAdmissionBuffer(false));
const word = () => { const s = slots(); return s.length > GRANT ? Atomics.load(s, GRANT) : 0n; };
const clear = () => { const s = slots(); if (s.length > GRANT) Atomics.store(s, GRANT, 0n); };
const grantedNow = () => word() === BigInt(Math.floor(Date.now() / MINUTE)) + 1n;
type Db = WritetimeFixture["db"];
const count = (db: Db, sql: string) => Number(Object.values(db.prepare(sql).get() ?? { n: NaN })[0]);
const changes = (db: Db) => count(db, "SELECT total_changes() AS n");
const owedJobs = (db: Db) => count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
// (optional calls: this file runs unchanged on a build without the grant and fails there at its own expectations)
const setWalking = (stats: { slices: number } | null) => (budget as { setRevokeCatchupWalking?: (stats: { slices: number } | null) => void }).setRevokeCatchupWalking?.(stats);
/** As index.ts "memoryRevocation" wakes the runner at listen. */
const LISTEN = { busy: () => false, catchup: true } as Parameters<typeof runner.wakeMemoryRevocation>[1];
/** The walk's own counter; a build without the catch-up has none, and every row then fails at its own expectation (nothing counted). */
const walk = (runner as unknown as { revokeCatchupStats?: { slices: number; endedMs: number } }).revokeCatchupStats ?? { slices: 0, endedMs: 0 };
const newProcess = () => { (runner as unknown as { resetRevokeCatchupForTest?: () => void }).resetRevokeCatchupForTest?.(); runner.resetMemoryRevocationStats(); runner.resetWaitedPendingAllowance(); budget.resetRevokeWriteBudget(); clear(); };

let f: WritetimeFixture | null = null;
beforeEach(() => { newProcess(); });
afterEach(() => {
  runner.stopMemoryRevocation(); setWalking(null); vi.restoreAllMocks(); vi.useRealTimers();
  f?.close(); f = null; closeDatabase(); budget.setRevokeBudgetClock(); newProcess();
});

/** The start at listen on `db`, run until the catch-up has counted `slices` of its own; the state it stopped in. */
async function midWalk(db: Db, slices = 5): Promise<{ counted: boolean; owed: boolean; ended: boolean }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  budget.setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  setWalking(walk);
  runner.wakeMemoryRevocation(() => db, LISTEN);
  for (let i = 0; i < 4000 && walk.slices < slices; i++) await vi.advanceTimersByTimeAsync(1);
  return { counted: walk.slices >= slices, owed: owedJobs(db) > 0, ended: walk.endedMs > 0 };
}
const WALKING = { counted: true, owed: true, ended: false };
const backlog = () => { f = new WritetimeFixture().cert(true); seedRevokeBacklog(f, { inherit: 1200, thread: 4, line: 1, bulkMark: 0, bulkFlow: 0 }); return f; };

it("C1 the runner's own catch-up slice gives this minute's grant (the real runner, woken as at listen)", async () => {
  const x = backlog();
  const state = await midWalk(x.db);
  expect({ state, granted: grantedNow() }).toEqual({ state: WALKING, granted: true });
});

for (const [name, drain] of [
  ["the send fence's inline drain", (db: Db) => runner.drainRevokeMarkerBounded(db)],
  ["the background drain (index.ts arguments)", (db: Db) => runner.drainRevokeMarkerBounded(db, { rows: 4096, ms: 250 }, { background: true })],
] as const) {
  it(`C2 ${name} commits rows in the middle of the walk and gives no grant`, async () => {
    const x = backlog();
    const state = await midWalk(x.db), byWalk = grantedNow();
    clear();
    const before = changes(x.db), slicesBefore = walk.slices;
    drain(x.db);
    expect({ state, byWalk, wrote: changes(x.db) > before, walkCounted: walk.slices - slicesBefore, word: word() })
      .toEqual({ state: WALKING, byWalk: true, wrote: true, walkCounted: 0, word: 0n });
  });
}

it("C3 a waiting turn's own pending row is closed in the middle of the walk and gives no grant", async () => {
  const x = backlog();
  const state = await midWalk(x.db), byWalk = grantedNow();
  // a revoke that has written every mark (phase tidy, no frontier row) with the waiting thread's pending row, as fence-pending's look finds it
  x.job(900_001, 900_001).pending("waited-thread", 1, 900_001);
  x.db.prepare("UPDATE memory_revoke_jobs SET phase='tidy' WHERE revoke_id=900001").run();
  clear();
  const before = count(x.db, "SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='waited-thread'");
  const closed = runner.closeWaitedPending(x.db, ["waited-thread"], []);
  expect({ state, byWalk, before, closed, left: count(x.db, "SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='waited-thread'"), word: word() })
    .toEqual({ state: WALKING, byWalk: true, before: 1, closed: true, left: 0, word: 0n });
});

it("C4 a continuation's settle walks its revoke in the middle of the walk and gives no grant", async () => {
  // the warm session of continuation-settle.test.ts (a new, proven session with one delivered receipt) on the app's own database()
  freshDataDir("active"); resetSessionHolds(); marker.setScopeFlowEdgesRecorded(true);
  try {
    const db = database(), x = new WritetimeFixture(db), key = sessionKeyOf("thread", "engine", "fixture-session");
    x.cert(true).ready("thread", true).owner("thread", "shown-owner-line", 20).ready("other", true).owner("other", "other-owner-line", 25);
    // the walk owed at this start: revokes of other conversations, after this session's last line
    for (let id = 1; id <= 600; id++) {
      const thread = `owed-${id}`, lsn = 1000 + id * 10;
      x.reply(thread, "reply", lsn).denyLine(thread, lsn, id).pending(thread, lsn, id);
      db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'inherit',?,?,?,'mark','','active')").run(id, JSON.stringify({ kind: "inherit", cause: "inherit" }), lsn, lsn + 1);
      marker.enqueueNode(db, id, { kind: "line", threadId: thread, lsn });
    }
    db.exec("UPDATE memory_lsn SET next=100 WHERE id=1");
    stampFreshSession(db, key.threadId, key.driverInstance, key.nativeSession);
    db.prepare("UPDATE memory_session_lineage SET first_lsn=10,last_lsn=90 WHERE thread_id=?").run("thread");
    recordSessionRoots(key.threadId, key.driverInstance, key.nativeSession, { roots: new Set(), over: false });
    noteSessionFrame(db, key, false);
    initializeFreshSessionProof(key, accessFor().access, () => {
      db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,policy_revision,deletion_epoch,token_count,state,created_at) SELECT 'fixture-receipt',?,?,?,'[]','[]',policy_revision,deletion_epoch,0,'delivered',1 FROM memory_meta WHERE id=1").run(key.threadId, key.driverInstance, key.nativeSession);
      noteSessionFrame(db, key, true);
    });
    db.prepare("UPDATE memory_session_checks SET up_to=0 WHERE thread_id=? AND driver_instance=? AND native_session=?").run(key.threadId, key.driverInstance, key.nativeSession);
    const state = await midWalk(db), byWalk = grantedNow();
    // a revoke committed now (not part of the owed walk's durable queue ahead of it) leaves this session "checking: pending"
    commitRevoke(db, { kind: "line", threadId: "other", messageIds: ["other-owner-line"], cause: "edit" }, { inline: false });
    const pendingBefore = sessionLookup(db, key, CONTENT_SESSION_READER);
    clear();
    const before = changes(db), slicesBefore = walk.slices, words: bigint[] = [];
    for (let n = 0; n < 10 && sessionLookup(db, key, CONTENT_SESSION_READER).state !== "shown"; n++) {
      continuationMemoryRevoked(LineageAllowance.turn(), key.threadId, key.driverInstance, key.nativeSession, accessFor().access, {});
      words.push(word());
    }
    expect({ state, byWalk, pendingBefore, settled: sessionLookup(db, key, CONTENT_SESSION_READER), wrote: changes(db) > before, walkCounted: walk.slices - slicesBefore, granted: words.filter(w => w !== 0n).length })
      .toEqual({ state: WALKING, byWalk: true, pendingBefore: { state: "checking", reason: "pending" }, settled: { state: "shown" }, wrote: true, walkCounted: 0, granted: 0 });
  } finally { marker.setScopeFlowEdgesRecorded(false); }
});

it("C5 the grant is given again in every later minute the walk commits in (not once a walk)", async () => {
  const x = backlog();
  const state = await midWalk(x.db);
  const first = word();
  // the wall clock moves into the next minute with the walk still owed; the old word is that minute's only (ledger row L3)
  vi.setSystemTime(Date.now() + MINUTE);
  const stale = grantedNow(), slicesBefore = walk.slices;
  for (let i = 0; i < 4000 && walk.slices === slicesBefore; i++) await vi.advanceTimersByTimeAsync(1);
  expect({ state, first: first !== 0n, stale, walked: walk.slices > slicesBefore, again: grantedNow(), moved: word() > first })
    .toEqual({ state: WALKING, first: true, stale: false, walked: true, again: true, moved: true });
});
