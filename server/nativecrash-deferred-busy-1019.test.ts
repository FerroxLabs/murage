// SPDX-License-Identifier: AGPL-3.0-or-later
// G0 (nativecrash), REC-DEFERRED-BUSY: the deferred refusal row a released attempt owes at the lease's teardown (MA-REBUILD Q2, inside G0's
// admitLedgerLease) is never silently lost on a busy database. Schedule, gate-forced: the note's transaction is busy (DatabaseBusyError, the
// shape transaction() throws after its busyMs) from the refusal until the test releases it; the teardown runs while it is still busy.
// The production admitLedgerLease is evaluated from index.ts with the real createLedgerLease, EventBus and persistLedgerRefusal.
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { wiring } from "./decision-wiring/fixture.ts";
import { EventBus } from "./harness/bus.ts";
import { createLedgerLease, LEDGER_REFUSAL_LINE, refusalLineFor } from "./ledger-refusal.ts";
import { persistLedgerRefusal } from "./ledger-persistence.ts";
import { DatabaseBusyError } from "./db-busy.ts";
import { stopCloseConfirmed } from "./contracts.ts";
import { fencedRefusalRegistry, writeHandbackRefusalNote } from "./drivers/engine-input.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { PendingTurnKeys } from "./fold-steps.ts";

const verdict = { state: "checking", reason: "not-built" } as never;
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const until = async (done: () => boolean, ms: number) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise(r => setTimeout(r, 20)); };

let serial = 0;
/** holdLease: the lease's id-bearing interrupt (its one close) parks until leaseGate opens. */
async function setup(opts: { holdLease?: boolean; hardFail?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const n = ++serial, threadId = `thread-${n}`, generation = `gen-${n}`, providerTurnId = `pt-${n}`;
  let openLease!: () => void; const leaseGate = new Promise<void>(r => { openLease = r; });
  const fake = makeFakeDriver();
  await fake.driver.create({ instanceId: "inst-1", displayName: undefined, environment: {}, enabled: true, config: {} });
  const instance = fake.created.get("inst-1")!.instance;
  Object.assign(instance.adapter as object, { interruptTurn: vi.fn(async () => { if (opts.holdLease) await leaseGate; return { closeConfirmed: true }; }), awaitTurnTeardown: vi.fn(async () => ({ closeConfirmed: true })) });
  const bus = new EventBus((() => {}) as never); bus.attach([instance]);
  const broadcast = vi.fn();
  const directRuns = { get: () => undefined, current: () => false, release: () => {} };
  const refusedLeases = new Map<string, unknown>();
  const noop = () => {};
  const closeTurnLineage = vi.fn(), ledgerRefusalAwaitingHandback = new Set<string>();
  const recordStopForThread = vi.fn(), cancelDirectTurnDispatch = vi.fn(), unconfirmedDirectStop = vi.fn();
  // the busy gate: while held, the refusal note's transaction throws busy; every other write goes through
  const busy = { on: true, hard: opts.hardFail === true, noticeFails: false }; const noteAttempts: number[] = []; const rows: string[] = []; const notices: number[] = [];
  const transaction = (fn: (db: unknown) => void, opts?: { op?: string }) => {
    if (opts?.op === "ledger-refusal-note") { noteAttempts.push(Date.now()); if (busy.on) throw busy.hard ? new Error("SR09_WRITE_FAILED") : new DatabaseBusyError("ledger-refusal-note", 50); }
    if (opts?.op === "ledger-refusal-notice" && busy.noticeFails) throw new Error("SR09_NOTICE_WRITE_FAILED");
    const result = fn({}); if (opts?.op === "ledger-refusal-notice") notices.push(Date.now()); return result;
  };
  const turnRefusalNotes = new Map([[providerTurnId, { note: (kind: string) => { rows.push(`refusal-row:${kind}`); }, classify: () => "unwritten", clearCause: noop }]]);
  const deferred: string[] = [], owedRefusalWrites = new WeakMap<object, () => void>();
  const deferredRefusalNotes = new (class extends Map<string, unknown> { override set(k: string, v: unknown) { deferred.push(k); return super.set(k, v); } })();
  // SR09 H2 (MAIN-RULING :22493 (3)): the owner's send is the production beginInternalTurn, extracted from index.ts beside admitLedgerLease
  // with the same module state; its first step after the owner fence and the owed retry (approvalAttention.admit) ends the run here
  const g = wiring(["admitLedgerLease", "beginInternalTurn", "keptCloseConfirmed", "endKeptPasses"], {
    keptUnconfirmed: new Map(),
    browserExtension: undefined, // the browser-ext fold: a released run drains browser approvals (index.ts admitLedgerLease settleConfirmed); no extension here
    approvalAttention: { admit: () => { throw new Error("H2_OWNER_SEND_PASSED_THE_FENCE"); } },
    recordStopForThread, dropAskerWakes: noop, markSendsStopped: noop, botCalls: { cancel: noop }, stopHeldVenuePosts: () => [],
    settleVenuePostCard: noop, routines: { activeBotRunForThread: () => undefined },
    bus, broadcast, windowRuntimeEvent: (e: unknown) => e, createLedgerLease, LEDGER_REFUSAL_LINE, stopCloseConfirmed,
    database: () => db, persistLedgerRefusal, transaction, captureSource: noop, memoryDispatches: new Map(),
    store: { markTurnToolsUnrecorded: noop, appendMessage: noop, setTaskActivity: noop }, watchdog: { settle: noop, settleSetup: noop },
    refusedLeases, admittedLedgerLeases: new Map(), ledgerCompletionSources: new WeakMap(), ledgerLeasesByAdmission: new WeakMap(),
    ledgerProviderInstances: new WeakMap(), internalTurnOwners: new Map(), revokeInternalGeneration: noop, retireProviderTurn: noop,
    sendNoticeLine: (notice: string) => ({ notice }), murageLine: (m: unknown) => m, randomUUID: () => "uuid", Error,
    projectTurnLeases: { abandon: noop, markStopRequested: noop }, closeTurnLineage, directRuns,
    replySpeakerTurns: { ended: noop }, retryDelegationsWaitingOn: noop, drainQueuedSends: noop,
    botForDirectThread: () => ({ modelSelection: { instanceId: "inst-1" } }), ownerLimitContinuations: { cancel: noop },
    limitApplications: { cancel: noop }, sealDirectAttempts: noop, settleDirectAttempts: noop, finishDirectAttemptEffects: noop,
    ownWriteHolds: { stop: noop }, callSpeech: { invalidate: noop }, replyState: { invalidate: noop },
    cancelDirectTurnDispatch, stopEmailForTurn: async () => {}, emailRuntime: {}, emailGeneration: {},
    closeOpenApprovals: noop, releaseBrowserCapabilityForThread: async () => {},
    registry: { get: () => instance }, unconfirmedDirectStop, screenPollers: new Map(), finalScreenFrame: async () => {},
    rememberReleasedStoppedTurn: noop, takeReleasedStoppedTurn: () => false, // MA-REBUILD Q2: no owner Stop on this turn
    // module-level state and helpers the extracted functions close over
    stopInterrupts: new Map(), fencedRefusalRegistry, releasingEngineInput: () => true, noteRefusedLeaseTerminal: noop,
    ledgerRefusalAwaitingHandback, roomLedgerRefusalNotes: new Map(), turnRefusalNotes,
    deferredRefusalNotes, refusalStopJoins: new PendingTurnKeys(), refusalStopGenerations: new PendingTurnKeys(), refusedTerminalDecisions: new Set(), lateMemoryRedispatches: new Map(),
    // module state admitLedgerLease reads since this harness was written (G0 1.0.19): the confirmed-Stop set, engine commands, the refusal
    // line, and the SR09 owner retries (index.ts owedRefusalWrites / noIdRetries), here so every row reaches its own behaviour
    // b169f6ee9cb (realred4): the seal reads the engine-shutdown stop the server noted for this thread; no engine stopped here
    engineStopNoted: new Map<string, string>(),
    refusalLineFor, confirmedStopGenerations: { has: () => false, consume: noop }, dispatchedEngineCommands: new WeakSet(),
    owedRefusalWrites, noIdRetries: new WeakMap(), noIdRefusalsRetired: new WeakMap(), noIdRetiresPending: new Map(),
    reloadEnded: { ended: noop }, chiefProposals: { ignores: () => false }, delegationWatch: new Map(), finalizeDelegationWatch: noop,
    failureCodeFrom: () => "", isMemoryContextRevoked: () => false, status: (code: string) => code,
  });
  const admit = (released: { canRetry: boolean; hasReleasedSubmission: boolean }) => g.admitLedgerLease("bot", threadId, generation,
    { turnId: `lineage-${n}` }, instance, { seal: noop, sealFencedUnwritten: () => false, ...released });
  const ownerSend = () => g.beginInternalTurn("owner", "bot", threadId, `gen-owner-${n}`, 0, false, undefined, undefined, false, true);
  return { ownerSend, db, admit, threadId, generation, providerTurnId, busy, rows, noteAttempts, deferred, refusedLeases, closeTurnLineage,
    ledgerRefusalAwaitingHandback, openLease, transaction, owedRefusalWrites, deferredRefusalNotes, turnRefusalNotes, notices };
}

it("REC-DEFERRED-BUSY: a busy database at the lease teardown delays the deferred refusal row and never loses it (one row once free)", async () => {
  const t = await setup();
  const lease = t.admit({ canRetry: false, hasReleasedSubmission: true });
  lease.attach(t.providerTurnId);
  try {
    lease.onLedgerRefused(verdict);
    await flush();
    await until(() => t.noteAttempts.length > 0, 1000);
    expect(t.noteAttempts.length, "reached: the teardown told the deferred row while the database was busy").toBeGreaterThan(0);
    expect(t.deferred, "reached: the released attempt deferred its row to the teardown").toEqual([t.providerTurnId]);
    expect(t.rows, "still busy: nothing written yet").toEqual([]);
    t.busy.on = false;
    await until(() => t.rows.length > 0, 1500);
    expect(t.rows, "the owner's refusal row is written once the database is free").toEqual(["refusal-row:unwritten"]);
    await new Promise(r => setTimeout(r, 300));
    expect(t.rows, "exactly one row").toEqual(["refusal-row:unwritten"]);
  } finally { t.db.close(); }
});

// G0-W M1 (reserveWrite). Schedule, gate-forced: the refusal lands at the engine's input before the handback (no provider turn id), its
// close is held; the late handback starts its note through the real writeHandbackRefusalNote on the retrying persisted sink while the note
// transaction is busy (test-only busy seam: the injected transaction keyed by op "ledger-refusal-note"); then the close confirms. The lease
// teardown (refusedLeases.delete, closeTurnLineage, bot idle) must wait for that note's commit: reserveWrite is the only thing holding it.
it("G0-W M1: the lease teardown waits for the handback note's commit on a busy database (reserveWrite), then runs once", async () => {
  const t = await setup({ holdLease: true });
  const lease = t.admit({ canRetry: false, hasReleasedSubmission: false });
  try {
    lease.onLedgerRefused(verdict);
    await flush();
    const R = lease.fencedRefusal;
    expect(R, "reached: the lease carries its refusal").toBeDefined();
    expect(t.ledgerRefusalAwaitingHandback.has(t.generation), "reached: the refusal waits for the handback").toBe(true);
    // the handback site: attach the engine's turn id (the lease's close starts and is held), then tell the note
    lease.attach(t.providerTurnId);
    await flush();
    const handback = writeHandbackRefusalNote(R, work => persistLedgerRefusal(t.db, work),
      () => t.transaction(() => { t.rows.push("handback-note"); }, { op: "ledger-refusal-note" }), () => {});
    await until(() => t.noteAttempts.length > 0, 1000);
    expect(t.noteAttempts.length, "reached: the handback note met the busy database").toBeGreaterThan(0);
    t.openLease();
    await flush();
    await new Promise(r => setTimeout(r, 250));
    expect(t.rows, "still busy: no row yet").toEqual([]);
    expect([t.refusedLeases.has(t.generation), t.closeTurnLineage.mock.calls.length], "the teardown is held while the owner's note is owed")
      .toEqual([true, 0]);
    t.busy.on = false;
    await handback;
    await until(() => t.closeTurnLineage.mock.calls.length > 0, 1500);
    expect(t.rows, "one row: the handback note (the generic fallback joined its write)").toEqual(["handback-note"]);
    expect([t.refusedLeases.has(t.generation), t.closeTurnLineage.mock.calls.length], "after the commit the teardown runs once").toEqual([false, 1]);
  } finally { t.db.close(); }
});

// SR09 ASTRA :22072 High 2 (index.ts settleConfirmed): the deferred refusal row a released attempt owes is told at the lease's confirmed
// teardown, after the earlier writes settled. When that write fails hard (not busy, so persistLedgerRefusal does not retry it) the lease is
// fenced again and the row must stay owed: the owner's next send runs the owed retry exactly as beginInternalTurn does (index.ts
// `if (lease.closeConfirmed) owedRefusalWrites.get(lease)?.()`), which writes the row once and lifts the fence. Before, no retry was
// registered for this write: the row was lost and other audiences stayed fenced until a restart. Entry: the production admitLedgerLease
// and beginInternalTurn (wiring of index.ts) with the real createLedgerLease and persistLedgerRefusal (MAIN-RULING :22493 (3)).
it("SR09 H2: a deferred refusal row whose write fails at the confirmed teardown stays owed; the owner's next send writes it once and lifts the fence", async () => {
  const t = await setup({ hardFail: true });
  const lease = t.admit({ canRetry: false, hasReleasedSubmission: true });
  lease.attach(t.providerTurnId);
  try {
    lease.onLedgerRefused(verdict);
    await flush();
    await until(() => t.noteAttempts.length > 0 && t.refusedLeases.has(t.generation), 1500);
    await flush();
    expect(t.deferred, "reached: the released attempt deferred its row to the teardown").toEqual([t.providerTurnId]);
    expect([t.noteAttempts.length, t.rows, lease.closeConfirmed], "reached: the teardown told the row after a confirmed close and its write failed").toEqual([1, [], true]);
    expect(t.refusedLeases.has(t.generation), "the failed write fences the lease again").toBe(true);
    // the owner's next send, through the production beginInternalTurn (owner audience): the database works again; it passes the
    // confirmed-close fence, runs the owed retry and goes on to its next step (the sentinel)
    t.busy.on = false;
    expect(() => t.ownerSend(), "reached: the owner's send passed the fence after the owed retry").toThrow("H2_OWNER_SEND_PASSED_THE_FENCE");
    await until(() => t.rows.length > 0 && !t.refusedLeases.has(t.generation), 1500);
    expect(t.rows, "the owed refusal row is written on the owner's next send").toEqual(["refusal-row:unwritten"]);
    expect(t.refusedLeases.has(t.generation), "the fence is lifted once the row is written").toBe(false);
    await new Promise(r => setTimeout(r, 300));
    expect(t.rows, "exactly one row").toEqual(["refusal-row:unwritten"]);
  } finally { t.db.close(); }
});

// SR09 SIDE GUARD (MAIN-RULING on QUESTION :22603 (c), the released-attempt shape): the refusal lands before the handback, present() parks
// the teardown on R's write reservation, the late handback (stopAcceptedSetup, index.ts `deferredRefusalNotes.set` for a released attempt)
// defers the row to R's teardown, and that row's write fails hard at the confirmed close. GREEN on base too: R's teardown callback tells the
// row (and pushes its failing persist) before the lease's confirmed() snapshots pendingWrites, so Promise.all rejects and the row is owed.
// Entry: the production admitLedgerLease and beginInternalTurn (wiring of index.ts) with the real createLedgerLease and persistLedgerRefusal;
// the two handback lines of stopAcceptedSetup are applied as written there.
it("SR09 SIDE GUARD: a handback-deferred refusal row whose write fails at the confirmed close is owed; the owner's next send writes it and the teardown runs once", async () => {
  const t = await setup({ holdLease: true, hardFail: true });
  const lease = t.admit({ canRetry: false, hasReleasedSubmission: true });
  try {
    lease.onLedgerRefused(verdict);
    await flush();
    expect([lease.fencedRefusal !== undefined, t.ledgerRefusalAwaitingHandback.has(t.generation)], "reached: the refusal waits for the handback on R").toEqual([true, true]);
    lease.attach(t.providerTurnId);
    t.deferredRefusalNotes.set(t.providerTurnId, t.turnRefusalNotes.get(t.providerTurnId));
    t.openLease();
    await until(() => t.noteAttempts.length > 0, 1500);
    await flush();
    await new Promise(r => setTimeout(r, 250));
    expect([t.noteAttempts.length, t.rows, lease.closeConfirmed], "reached: R's teardown told the deferred row after a confirmed close and its write failed").toEqual([1, [], true]);
    t.busy.on = false;
    expect(() => t.ownerSend(), "reached: the owner's send passed the fence").toThrow("H2_OWNER_SEND_PASSED_THE_FENCE");
    await until(() => t.rows.length > 0 && t.closeTurnLineage.mock.calls.length > 0, 1500);
    expect([t.rows, t.closeTurnLineage.mock.calls.length, t.refusedLeases.has(t.generation)], "the owed row is written and the lease's teardown runs once").toEqual([["refusal-row:unwritten"], 1, false]);
  } finally { t.db.close(); }
});

// SR09 SIDE (MAIN-RULING on QUESTION :22603 (c), reproduced: a chat that never comes back). Schedule, gate-forced: the refusal lands before
// the handback; the late handback (stopAcceptedSetup, no released attempt) starts its note through the real writeHandbackRefusalNote while
// the note transaction is busy; the close confirms, and R's teardown starts the generic fallback row, which JOINS that in-flight R.write;
// then the note fails for good (a hard error, as LEDGER_PERSISTENCE_DATABASE_CHANGED after a data folder switch). Before, the joiner
// awaited R.writeDone forever, so the reservation present() parked never settled and neither did the teardown's Promise.all: the lease was
// never torn down (refusedLeases, closeTurnLineage, the run release) and nothing was owed. Rows: (1) the fallback row then lands on its own
// and the teardown runs once; (2) the fallback row fails too: it is owed, and the owner's next send writes it and the teardown runs once.
for (const row of [{ name: "fallback lands", noticeFails: false }, { name: "fallback fails too", noticeFails: true }]) {
  it(`SR09 SIDE (${row.name}): a joined refusal write that fails for good never leaves the lease's teardown waiting forever`, async () => {
    const t = await setup({ holdLease: true });
    const lease = t.admit({ canRetry: false, hasReleasedSubmission: false });
    try {
      lease.onLedgerRefused(verdict);
      await flush();
      const R = lease.fencedRefusal;
      expect([R !== undefined, t.ledgerRefusalAwaitingHandback.has(t.generation)], "reached: the refusal waits for the handback on R").toEqual([true, true]);
      lease.attach(t.providerTurnId);
      await flush();
      const handback = writeHandbackRefusalNote(R, work => persistLedgerRefusal(t.db, work),
        () => t.transaction(() => { t.rows.push("handback-note"); }, { op: "ledger-refusal-note" }), () => {});
      await until(() => t.noteAttempts.length > 0, 1000);
      t.busy.noticeFails = row.noticeFails;
      t.openLease();
      await flush();
      await new Promise(r => setTimeout(r, 150));
      expect([lease.closeConfirmed, t.rows, t.notices.length, t.closeTurnLineage.mock.calls.length], "reached: the close confirmed while the note is still busy (the fallback joined it)").toEqual([true, [], 0, 0]);
      t.busy.hard = true;
      await handback;
      await new Promise(r => setTimeout(r, 300));
      if (row.noticeFails) {
        t.busy.noticeFails = false;
        expect(() => t.ownerSend(), "reached: the owner's send passed the fence").toThrow("H2_OWNER_SEND_PASSED_THE_FENCE");
      }
      await until(() => t.closeTurnLineage.mock.calls.length > 0, 1500);
      expect([t.notices.length, t.closeTurnLineage.mock.calls.length, t.refusedLeases.has(t.generation)], "one fallback row lands and the lease's teardown runs once").toEqual([1, 1, false]);
      await new Promise(r => setTimeout(r, 300));
      expect([t.rows, t.notices.length, t.closeTurnLineage.mock.calls.length], "exactly one row and one teardown").toEqual([[], 1, 1]);
    } finally { t.db.close(); }
  });
}
