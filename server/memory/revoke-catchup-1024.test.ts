// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: catch-up + witnesses = q1024-revokecatchup; walker, readers, pace (revoke-marker.ts, deny-read.ts, revoke-budget.ts) unchanged,
// their owners stay the 1.0.3-1.0.23 lanes; ruling = MAIN (n4:10349, DESIGN-REVOKEFOLD-1024 option (d); n4:10533 no once-mark).
// The start's catch-up (memory-revocation.ts catchupOwed): at every start the revoke walk owed when it began (an earlier build's, or an
// earlier 1.0.24 process's) is finished by the unchanged walker outside the pace, in the runner that index.ts wakes at listen (wakeMemoryRevocation, the same options
// shape, with `catchup: true`), and it is resumable. Nothing is stored for it: the schema is the same before and after (W5), a start with nothing owed writes nothing (W9). The booted server's own start, kill and owner turn: revoke-catchup-boot-1024.test.ts. Entry point: runner.wakeMemoryRevocation, as index.ts "memoryRevocation" calls it. The backlog is the measured
// mix of memv2-c-pace-backlog-1021 (inherit rows as revoke-commit.ts inheritMarks leaves them; bulks through the real bulk API).
import { readFileSync, statSync } from "node:fs"; import { join } from "node:path"; import { DatabaseSync } from "node:sqlite";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ioBudget } from "../io-budget.ts";
import { refsLookup } from "./deny-read.ts";
import * as runner from "./memory-revocation.ts";
import * as budget from "./revoke-budget.ts";
import * as commit from "./revoke-commit.ts";
import * as marker from "./revoke-marker.ts";
import { CONTENT, MEMBER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { storm } from "./testing/revoke-storm-fixture.ts";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";

const SHAPE = { inherit: 1200, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 };
let f: WritetimeFixture;
const extra: WritetimeFixture[] = [];
// a new process for each test: nothing armed (the namespace read keeps this file running on the base, which has no such export)
const newProcess = () => { (runner as unknown as { resetRevokeCatchupForTest?: () => void }).resetRevokeCatchupForTest?.(); runner.resetMemoryRevocationStats(); budget.resetRevokeWriteBudget(); };
beforeEach(() => { newProcess(); f = new WritetimeFixture().cert(true); });
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers(); runner.stopMemoryRevocation(); f.close(); for (const x of extra.splice(0)) x.close();
  budget.setRevokeBudgetClock(); budget.resetRevokeWriteBudget(); runner.resetMemoryRevocationStats();
});

const count = (db: WritetimeFixture["db"], sql: string, ...args: Array<string | number>) => Number(Object.values(db.prepare(sql).get(...args) ?? { n: NaN })[0]);
const activeJobs = (x = f) => count(x.db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
const pendingRows = (x = f) => count(x.db, "SELECT count(*) AS n FROM memory_deny_pending") + count(x.db, "SELECT count(*) AS n FROM memory_deny_pending_scope");
const schemaRows = (x = f) => x.db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all().map(r => `${r.type}:${r.name}:${r.sql}`);
/** As index.ts "memoryRevocation" wakes the runner at listen. */
const LISTEN = { busy: () => false, catchup: true } as Parameters<typeof runner.wakeMemoryRevocation>[1];
// read through the namespace so this file runs unchanged on the pre-fix base (no such export there: NaN, never a TypeError)
const catchupStats = () => (runner as unknown as { revokeCatchupStats?: { slices: number; workMs: number; endedMs: number } }).revokeCatchupStats ?? { slices: Number.NaN, workMs: Number.NaN, endedMs: Number.NaN };
const ended = () => catchupStats().endedMs > 0;
const dataVersion = (x = f) => Number(x.db.prepare("PRAGMA data_version").get()!.data_version);

/** Deterministic: two calls on two fixtures build the same file. Probes: every revoked line, each bulk thread's owner line, a control. */
const seedBacklog = (x: WritetimeFixture) => seedRevokeBacklog(x, SHAPE);
type Verdicts = Map<string, string>;
function verdicts(x: WritetimeFixture, probes: ReadonlyArray<{ thread: string; id: string }>): Verdicts {
  const out: Verdicts = new Map();
  for (const [name, reader] of [["content", CONTENT], ["member", MEMBER]] as const)
    for (const p of probes) out.set(`${name}:${p.thread}/${p.id}`, refsLookup(x.db, [{ kind: "line", threadId: p.thread, messageId: p.id }], reader).state);
  return out;
}
const shownSet = (v: Verdicts) => [...v].filter(([, s]) => s === "shown").map(([k]) => k).sort();

/** The start at listen, as index.ts wakes it (busy: a live turn), on the fake wall clock: up to `seconds` simulated seconds. */
async function startAtListen(seconds: number, onStep: (step: number) => void = () => {}, stepMs = 1000, db: () => WritetimeFixture["db"] = () => f.db): Promise<number | null> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  budget.setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  runner.wakeMemoryRevocation(db, LISTEN);
  let drainedAt: number | null = null;
  for (let step = 0; step < seconds * 1000 / stepMs; step++) {
    await vi.advanceTimersByTimeAsync(stepMs);
    onStep(step);
    if (activeJobs() === 0 && pendingRows() === 0) { drainedAt = Math.ceil((step + 1) * stepMs / 1000); break; }
  }
  return drainedAt;
}

it("W1 first 1.0.24 start: the owed walk is finished outside the pace (within 60 simulated s; paced it takes minutes) and the catch-up row reads done", async () => {
  seedBacklog(f);
  expect(activeJobs()).toBe(SHAPE.inherit + SHAPE.thread + SHAPE.line + SHAPE.bulkMark + SHAPE.bulkFlow);
  const drainedAt = await startAtListen(60);
  console.info(`CATCHUP W1 drainedAtSecond=${drainedAt} slices=${catchupStats().slices} workMs=${Math.round(catchupStats().workMs)} budgetWaits=${runner.memoryRevocationStats.budgetWaits} measuredMiB=${(budget.revokeWriteMeter.measuredBytes / 1048576).toFixed(1)}`);
  expect([drainedAt !== null, activeJobs(), pendingRows()]).toEqual([true, 0, 0]);
  expect({ ended: ended() }).toEqual({ ended: true });
}, 600_000);

it("W2 reader verdicts: nothing withheld before is shown during or after the catch-up, and the end state equals the unpaced walker's own drain of the same file", async () => {
  const probes = seedBacklog(f);
  const before = verdicts(f, probes);
  const shownBefore = shownSet(before);
  const leaks = new Set<string>();
  // sampled every 5 simulated ms (every few slices of the catch-up), then every 5 s once the pace would hold (the base build)
  let samples = 0;
  const drainedAt = await startAtListen(60, step => {
    if (step > 400 && step % 1000 !== 999) return;
    samples++;
    for (const [k, s] of verdicts(f, probes)) if (s === "shown" && before.get(k) !== "shown") leaks.add(k);
  }, 5);
  const after = verdicts(f, probes);
  // the baseline: the same file drained by the same walker with no runner at all (drainRevokeMarker, the offline helper)
  const base = new WritetimeFixture().cert(true); extra.push(base);
  seedBacklog(base); runner.drainRevokeMarker(base.db);
  const baseline = verdicts(base, probes);
  console.info(`CATCHUP W2 drainedAtSecond=${drainedAt} probes=${before.size} shownBefore=${shownBefore.length} shownAfter=${shownSet(after).length} leaks=${leaks.size} samples=${samples}`);
  expect([...leaks]).toEqual([]);
  expect(shownSet(after)).toEqual(shownBefore);
  expect(after).toEqual(baseline);
}, 600_000);

it("W3 crash mid catch-up: the row stays owed, and the next start resumes the walk from its durable queue outside the pace", async () => {
  seedBacklog(f);
  const total = activeJobs();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  budget.setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
  for (let i = 0; i < 400 && runner.memoryRevocationStats.slices < 20; i++) await vi.advanceTimersByTimeAsync(1);
  // the process ends here: the runner stops between two transactions (a crash inside one rolls it back to the same state)
  runner.stopMemoryRevocation();
  const left = activeJobs(), doneAtCrash = ended();
  // a fresh process: its in-memory state is new (the runner's and the pace's) and so is its connection; the file is the same
  vi.useRealTimers(); newProcess();
  const fresh = new DatabaseSync(String((f.db as unknown as { location(): string }).location()));
  let drainedAt: number | null;
  try { drainedAt = await startAtListen(60, () => {}, 1000, () => fresh); runner.stopMemoryRevocation(); } finally { fresh.close(); }
  console.info(`CATCHUP W3 leftAtCrash=${left}/${total} doneAtCrash=${doneAtCrash} resumedDrainedAtSecond=${drainedAt} slices=${catchupStats().slices}`);
  expect([drainedAt !== null, activeJobs(), pendingRows()]).toEqual([true, 0, 0]);
  expect({ ended: ended() }).toEqual({ ended: true });
  // it was a crash in the middle: work done and work left, and the row still owed
  expect([left > 0, left < total, doneAtCrash]).toEqual([true, true, false]);
}, 600_000);

it("W4 owner turns are answered during the catch-up: the event loop is never held longer than a slice (latency recorded, real timers)", async () => {
  seedBacklog(f);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  const delay = monitorEventLoopDelay({ resolution: 5 }); delay.enable();
  const turns: number[] = [];
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
  const t0 = performance.now();
  // a turn's own reads every 20 ms (the owner's recall lookup on the same handle), timed from when it was due to its answer
  while (activeJobs() > 0 && performance.now() - t0 < 30_000) {
    const due = performance.now();
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    refsLookup(f.db, [{ kind: "line", threadId: "control", messageId: "c" }], CONTENT);
    turns.push(performance.now() - due - 20);
  }
  delay.disable();
  const sorted = [...turns].sort((a, b) => a - b), p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
  console.info(`CATCHUP W4 turns=${turns.length} turnLatencyMs p50=${p(0.5).toFixed(1)} p99=${p(0.99).toFixed(1)} max=${p(1).toFixed(1)} loopDelayMaxMs=${(delay.max / 1e6).toFixed(1)} wallS=${((performance.now() - t0) / 1000).toFixed(1)} slices=${catchupStats().slices}`);
  expect({ left: activeJobs(), turns: turns.length > 5, p99Under250: p(0.99) < 250, loopUnder250: delay.max / 1e6 < 250 }).toEqual({ left: 0, turns: true, p99Under250: true, loopUnder250: true });
}, 300_000);

it("W5 nothing is stored, the second start is quiet, and a revoke made later (or on a file with nothing owed) is paced as today", async () => {
  seedBacklog(f);
  const schemaBefore = schemaRows();
  expect(await startAtListen(7200, () => {}, 10_000)).not.toBeNull(); // any build drains it (paced without a catch-up): W5 guards what the base already does, GREEN there by design
  runner.stopMemoryRevocation(); vi.useRealTimers();
  // the second start: a new process on its own handle; the fixture's handle sees any commit it makes (PRAGMA data_version)
  newProcess();
  const second = new DatabaseSync(String((f.db as unknown as { location(): string }).location()));
  const v0 = dataVersion();
  runner.wakeMemoryRevocation(() => second, LISTEN);
  await runner.memoryRevocationIdle();
  runner.stopMemoryRevocation();
  const quiet = { commits: dataVersion() - v0, catchupSlices: catchupStats().slices || 0, schema: schemaRows().join("\n") === schemaBefore.join("\n") };
  second.close();
  expect(quiet).toEqual({ commits: 0, catchupSlices: 0, schema: true });
  // a revoke made later in a process whose start had nothing owed: the pace holds it (no catch-up slice), on this file and a fresh one
  const fresh = new WritetimeFixture().cert(true); extra.push(fresh);
  for (const x of [f, fresh]) {
    newProcess();
    runner.wakeMemoryRevocation(() => x.db, LISTEN);
    await runner.memoryRevocationIdle();
    const t = "late", lsn = count(x.db, "SELECT next FROM memory_lsn WHERE id=1");
    x.owner(t, "u", lsn).reply(t, "reply", lsn + 1, { turnLsn: lsn });
    commit.commitRevoke(x.db, { kind: "line", threadId: t, messageIds: ["reply"], cause: "forget" }, { inline: false });
    runner.wakeMemoryRevocation(() => x.db);
    await runner.memoryRevocationIdle();
    runner.stopMemoryRevocation();
    expect({ catchupSlices: catchupStats().slices || 0, left: activeJobs(x) }).toEqual({ catchupSlices: 0, left: 0 });
  }
}, 600_000);

it("W6 a fold bulk the walker opens during the catch-up over owed jobs keeps the catch-up on until the bulk has walked (Astra pass 1 High)", async () => {
  // the 1.0.2 backlog revoke-fold.test.ts builds: 122 receipts flipped before the flip queue, each its own audience job; the walker folds them
  f.close();
  f = storm(122);
  f.db.exec("PRAGMA journal_mode=WAL");
  f.db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  f.db.exec("DELETE FROM memory_receipt_flips");
  marker.setScopeFlowEdgesRecorded(true);
  try {
    f.db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 122; i++) commit.commitRevoke(f.db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false });
    f.db.exec("COMMIT");
    const owed = activeJobs();
    let endedWhileLeft = -1, folded = 0;
    const drainedAt = await startAtListen(60, () => {
      folded = Math.max(folded, count(f.db, "SELECT count(*) AS n FROM memory_revoke_fold"));
      if (endedWhileLeft < 0 && ended()) endedWhileLeft = activeJobs();
    }, 5);
    console.info(`CATCHUP W6 owed=${owed} foldedMembers=${folded} drainedAtSecond=${drainedAt} endedWhileLeft=${endedWhileLeft} slices=${catchupStats().slices}`);
    expect({ drained: drainedAt !== null, ended: ended() }).toEqual({ drained: true, ended: true });
    expect({ folded: folded > 0, endedWhileLeft }).toEqual({ folded: true, endedWhileLeft: 0 });
  } finally { marker.setScopeFlowEdgesRecorded(false); }
}, 600_000);

// W7, one row per ledger gate of the runner's tick (SITES.md; P1): only that gate is shut, at the start at listen; the catch-up walks through
// it and finishes within 60 simulated s, and its own mutant (that gate held while owed) turns the row RED at the assertion below.
// the budgets are the shipped objects (revoke-budget.ts), shut to 1 byte/min or 0 rows for this row only and restored after it
// noPending: no pending row stands, so the closing floor (which walks a shut pace at 256 rows a minute, unchanged) is not owed and the gate holds
type Gate = { name: string; site: string; shut: () => () => void; noPending?: boolean };
const shutTo = <T extends Record<string, number>>(o: T, k: keyof T, v: number) => () => { const was = o[k]; (o as Record<keyof T, number>)[k] = v; return () => { (o as Record<keyof T, number>)[k] = was; }; };
const both = (...fs: Array<() => () => void>) => () => { const undo = fs.map(x => x()); return () => { for (const u of undo) u(); }; };
const idle = () => { const spy = vi.spyOn(ioBudget, "idleQuiet").mockReturnValue(true); return () => spy.mockRestore(); };
const GATES: Gate[] = [
  { name: "idle DO-LESS wait (work with no pending row on an idle minute)", site: "memory-revocation.ts idleQuiet", shut: idle, noPending: true },
  { name: "idle closing byte budget", site: "memory-revocation.ts revokeIdleClosingWaitMs", shut: both(idle, shutTo(budget.REVOKE_IDLE_CLOSING, "bytesPerMinute", 1)) },
  { name: "live closing byte budget", site: "memory-revocation.ts revokeClosingWaitMs", shut: shutTo(budget.REVOKE_LIVE_CLOSING, "bytesPerMinute", 1) },
  { name: "per-minute pace", site: "memory-revocation.ts revokePaceWaitMs", shut: both(shutTo(budget.REVOKE_PACE, "bytesPerMinute", 1), shutTo(budget.REVOKE_CLOSING_PACE, "bytesPerMinute", 1)), noPending: true },
  { name: "write budget before a marker slice", site: "memory-revocation.ts revokeWriteWaitMs", shut: shutTo(budget.REVOKE_WRITE_BUDGET, "bytesPerMinute", 1), noPending: true },
  // revokePaceRows (the job-row commit cap) is NOT-APPLICABLE: those rows are scope-binding deletions, not the owed walk; paced as today
];
it.each(GATES)("W7 $name shut at the start: the catch-up still finishes the owed walk ($site)", async gate => {
  seedBacklog(f);
  if (gate.noPending) f.db.exec("DELETE FROM memory_deny_pending; DELETE FROM memory_deny_pending_scope");
  const undo = gate.shut();
  try {
    const drainedAt = await startAtListen(60);
    console.info(`CATCHUP W7 ${gate.site} drainedAtSecond=${drainedAt} slices=${catchupStats().slices} budgetWaits=${runner.memoryRevocationStats.budgetWaits} idlePauses=${runner.memoryRevocationStats.idlePauses} closingWaits=${runner.memoryRevocationStats.idleClosingWaits + runner.memoryRevocationStats.liveClosingWaits}`);
    expect({ site: gate.site, drained: drainedAt !== null, left: activeJobs(), ended: ended() }).toEqual({ site: gate.site, drained: true, left: 0, ended: true });
  } finally { undo(); }
}, 600_000);

// W8, the arm in the server entry (index.ts cannot be imported by a unit test; the repo pins its sites by source, as eld250-keepall-wiring
// does, whose 6.8-6.10 already fail on the base for other reasons): exactly one wake passes `catchup: true`, the start at listen's
// "memoryRevocation" step, with the options W1-W7 pass; the two turn-driven re-wakes (pending-fence check, delegated reply) never arm it.
it("W8 the start at listen is the only caller that arms the catch-up (index.ts memoryRevocation step)", () => {
  const source = readFileSync(join(process.cwd(), "server", "index.ts"), "utf8");
  const step = source.slice(source.indexOf(`{ name: "memoryRevocation", run: () => {`), source.indexOf(`{ name: "heldReplies"`));
  const wakes = source.split("\n").filter(line => line.includes("wakeMemoryRevocation(")).map(line => line.includes("catchup: true"));
  expect({ armsInStep: step.includes("wakeMemoryRevocation(database, { admit: awaitWriterGate, busy: () => workAdmission.liveTurns({}).length > 0, catchup: true })"), arming: wakes.filter(Boolean).length, wakes: wakes.length }).toEqual({ armsInStep: true, arming: 1, wakes: 3 });
});

// W9, MAIN-RULING n4:10533 (no once-mark): the catch-up runs at every start that finds revoke jobs owed and is a no-op at a start with
// none owed. A file whose walk is finished (the history a real install keeps: done jobs, marks, receipts) started at listen and left
// running a minute of idle ticks: the runner commits nothing, keeps no mark (no row, no table, no file growth) and logs no catch-up.
// A build without the catch-up (the base) is this no-op already, so W9 is GREEN there by design (a build with no catch-up counts 0 catch-up
// slices); it guards the ruling against a mark or a write at such a start, proven RED by the MARKNOOWED, WRITENOOWED and LOGNOOWED mutants.
it("W9 a start with zero owed revoke jobs writes nothing: no row changed, no commit, no mark, no schema object, no file growth, no catch-up (MAIN-RULING n4:10533)", async () => {
  seedBacklog(f);
  // the history: the walk finished by an earlier start (up to 2 simulated hours, so a build without the catch-up drains it paced too)
  expect(await startAtListen(7200, () => {}, 10_000)).not.toBeNull();
  runner.stopMemoryRevocation(); vi.useRealTimers(); vi.restoreAllMocks();
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const path = String((f.db as unknown as { location(): string }).location());
  const bytes = () => [path, `${path}-wal`].map(file => { try { return statSync(file).size; } catch { return 0; } }).join("/");
  const schemaBefore = schemaRows().join("\n"), bytesBefore = bytes(), owedBefore = activeJobs();
  // the next start: a new process on its own handle; the fixture's handle sees any commit it makes (PRAGMA data_version)
  newProcess();
  const start = new DatabaseSync(path);
  const v0 = dataVersion(), logs: string[] = [];
  let changes = Number.NaN;
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    budget.setRevokeBudgetClock();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
    runner.wakeMemoryRevocation(() => start, LISTEN);
    for (let s = 0; s < 60; s++) await vi.advanceTimersByTimeAsync(1000);
    runner.stopMemoryRevocation();
    // every row the runner's own handle wrote, a write that changed no byte included (an UPDATE to the same value)
    changes = Number(start.prepare("SELECT total_changes() AS n").get()!.n);
  } finally { start.close(); }
  const startLeft = { owedBefore, changes, commits: dataVersion() - v0, catchupSlices: catchupStats().slices || 0, schema: schemaRows().join("\n") === schemaBefore, bytes: bytes() === bytesBefore, catchupLogs: logs.filter(line => line.includes("revoke walk")).length };
  console.info(`CATCHUP W9 ${JSON.stringify(startLeft)} bytes=${bytesBefore}->${bytes()}`);
  expect(startLeft).toEqual({ owedBefore: 0, changes: 0, commits: 0, catchupSlices: 0, schema: true, bytes: true, catchupLogs: 0 });
}, 600_000);
