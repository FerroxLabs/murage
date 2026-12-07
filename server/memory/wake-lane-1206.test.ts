// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: lane q1025-warmkeep owns this witness and the rule it pins (a wake that inherits a learning lane neither parks a due capture
// behind the background pause nor has the owed dead-lease release refused); io-budget.ts owns the lanes and the idle gate (bgLane,
// captureForeground, backgroundRoom, beforeWrite); worker-controller.ts owns wake, schedule, capturePauseOpen and bootRecovery.
//
// ASTRA q1025-warmkeep bd3023d5f9 (High) named the wake path: a wake from an arrival in a learning lane asks the capture room
// (capturePauseOpen) and runs the boot release (bootRecovery, moved to now by wake) in that lane. These rows drive exactly that path through
// the real wake (appendMessage inside lane "learning"; control: unlaned). W-WAKELANE-PAUSE: a refused background step set the pause
// (bgRetryMs, as deliver does on a refusal), then the arrival. W-WAKELANE-RELEASE: the start's release was refused once (stand-in refusal of
// the first call at the jobs.ts boundary), then the arrival moves the retry to now.
// RELEASE is RED on bd3023d5f9 (claims already capture-lane): the arrival's own release retry is refused (a later retry released it); the
// boot release is the capture family. PAUSE is RED on 667b31e785/71e2bbfc4c only (the claim itself was refused); on bd3023d5f9 the quiet
// loop's due capture is claimed within 2 s in lane learning (owner or bot arrival) while the minute has room. PAUSE-SPENT (the idle
// minute's write allowance spent by another writer) is RED on 2e09105003: there capturePauseOpen's room needs the capture lane too.
import { AsyncResource } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BgDeferred } from "../bg-admission.ts";
import { captureWork } from "./chunks.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { IO_BUDGET_IDLE_BYTES_PER_MINUTE, ioBudget } from "../io-budget.ts";
import { ioMeterActive } from "../io-meter.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetMemoryClaimCursor, resetProcessLeaseOwnersForTests } from "./jobs.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { settleFixtureIndexGrant } from "./testing/helper-permits.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import type { MemoryWork } from "./worker-protocol.ts";

// the first boot release is refused as the byte gate refuses it; every later call is the real release
const release = vi.hoisted(() => ({ refuseFirst: false, calls: 0, outcomes: [] as string[] }));
vi.mock("./jobs.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./jobs.ts")>();
  return { ...real, releaseDeadProcessLeases: (...args: Parameters<typeof real.releaseDeadProcessLeases>) => {
    release.calls++;
    if (release.refuseFirst && release.calls === 1) { release.outcomes.push("refused"); ioBudget.noteBgRefusal(); throw new BgDeferred(ioBudget.nextAdmissionMs()); }
    try { const released = real.releaseDeadProcessLeases(...args); release.outcomes.push(`released:${released}`); return released; } catch (error) { release.outcomes.push(error instanceof BgDeferred ? "refused" : "error"); throw error; }
  } };
});

type Internals = { child: unknown; ready: boolean; work: MemoryWork | null; timer: ReturnType<typeof setTimeout> | null; scheduledAt: number; onWorkerMessage(child: unknown, message: unknown): void; bgRetryMs(error: BgDeferred): number };
let controller: MemoryWorkerController, internals: Internals;

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep(); resetMemoryClaimCursor();
  resetProcessLeaseOwnersForTests(); resetWorkerLog(); release.refuseFirst = false; release.calls = 0; release.outcomes = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  // Node's timers run their callback in the async context that armed them; vitest's run it in the advancer's. Bind at arming time.
  for (const name of ["setTimeout", "setInterval", "setImmediate"] as const) {
    const fake = globalThis[name] as (run: (...args: unknown[]) => void, ...rest: unknown[]) => unknown;
    vi.spyOn(globalThis, name).mockImplementation(((run: (...args: unknown[]) => void, ...rest: unknown[]) => fake(AsyncResource.bind(run), ...rest)) as never);
  }
  // one second into a fresh minute (a different hour for every test: the ledger's minute never repeats)
  vi.setSystemTime(Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000 + 1_000);
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  (ioBudget as unknown as { resetBgRelief?: () => void }).resetBgRelief?.();
  controller = new MemoryWorkerController();
  internals = controller as unknown as Internals;
  internals.child = { kill() {}, on() {}, send: (message: any) => {
    settleFixtureIndexGrant(message, event => internals.onWorkerMessage(internals.child, event));
    if (message.type === "index") setTimeout(() => internals.onWorkerMessage(internals.child, { type: "index-result", requestId: message.requestId, records: message.records.map((record: any) => ({ id: record.id, version: record.version, deleted: record.deleted })), embeddingStatus: "indexed" }), 10);
    if (message.stage === "capture") setTimeout(() => internals.onWorkerMessage(internals.child, { type: "result", result: captureWork(message as MemoryWork) }), 10);
  } };
  internals.ready = true;
});
afterEach(async () => {
  ioBudget.setIsIdle(() => false);
  vi.restoreAllMocks(); vi.useRealTimers(); internals.child = null; internals.work = null;
  await controller.stop().catch(() => {});
  closeDatabase();
});

const inLane = (lane: string, run: () => void) => lane ? ioBudget.withBgReliefLane(lane, run) : run();
const toIdleMinute = async () => { ioBudget.setIsIdle(() => true); await vi.advanceTimersByTimeAsync((Math.floor(Date.now() / 60_000) + 1) * 60_000 - Date.now() + 30_000); };

for (const lane of ["", "learning"]) it(`W-WAKELANE-PAUSE an arrival ${lane ? `in lane ${lane}` : "unlaned (control)"} while a background step's refusal holds the pause claims the due capture before the roll (base: parked to the roll in a background lane)`, async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  controller.start(); await vi.advanceTimersByTimeAsync(2_000);
  await toIdleMinute();
  const pausedMs = internals.bgRetryMs(new BgDeferred(ioBudget.nextAdmissionMs()));
  // the loop is quiet (no tick armed, as after an idle tick that found nothing): the arrival's wake is the only thing that schedules the claim
  if (internals.timer) clearTimeout(internals.timer); internals.timer = null; internals.scheduledAt = Infinity;
  inLane(lane, () => appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." }));
  await vi.advanceTimersByTimeAsync(2_000);
  const seen = { paused: pausedMs > 2_000, statuses: database().prepare("SELECT status FROM memory_jobs ORDER BY rowid").all().map(row => String(row.status)) };
  process.stderr.write(`[W-WAKELANE-PAUSE ${lane || "unlaned"}] ${JSON.stringify({ ...seen, pausedMs })}\n`);
  expect(seen, "the due capture was claimed within two seconds, not parked behind the pause").toEqual({ paused: true, statuses: [expect.stringMatching(/^(leased|complete)$/)] });
}, 60_000);

// ASTRA 2e09105003 (pass 3, High): the pause also asks the capture's room (capturePauseOpen). It bites when the idle minute's room is spent
// (a real 5 MiB database write, metered, over the 4 MiB idle allowance) and the arrival's lane holds no relief grant: base parks the capture to
// the pause (bgRetryAt) in lane learning; the capture's own room (captureForeground) is asked in the capture lane whatever lane woke it.
for (const lane of ["", "learning"]) it(`W-WAKELANE-PAUSE-SPENT an arrival ${lane ? `in lane ${lane}` : "unlaned (control)"} on an idle minute whose write allowance is spent, while the pause is held, claims the due capture before the roll (base: parked behind the pause in a background lane)`, async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  controller.start(); await vi.advanceTimersByTimeAsync(2_000);
  await toIdleMinute();
  const pausedMs = internals.bgRetryMs(new BgDeferred(ioBudget.nextAdmissionMs()));
  if (internals.timer) clearTimeout(internals.timer); internals.timer = null; internals.scheduledAt = Infinity;
  // another writer of the store spends the idle minute (5 MiB into the database, counted by the real meter's VFS)
  database().exec("CREATE TABLE IF NOT EXISTS fixture_spend (b BLOB)"); database().prepare("INSERT INTO fixture_spend VALUES (randomblob(?))").run(5 * 1024 * 1024);
  const idleUsed = ioBudget.admissionState().idleUsed;
  expect(ioMeterActive(), "setup: the real meter is loaded").toBe(true);
  expect(idleUsed, "setup: the idle minute's write allowance is spent by the metered write").toBeGreaterThanOrEqual(IO_BUDGET_IDLE_BYTES_PER_MINUTE - 65536);
  inLane(lane, () => appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." }));
  await vi.advanceTimersByTimeAsync(2_000);
  const seen = { paused: pausedMs > 2_000, statuses: database().prepare("SELECT status FROM memory_jobs ORDER BY rowid").all().map(row => String(row.status)) };
  process.stderr.write(`[W-WAKELANE-PAUSE-SPENT ${lane || "unlaned"}] ${JSON.stringify({ ...seen, pausedMs, idleUsed })}\n`);
  expect(seen, "the due capture was claimed within two seconds, not parked behind the pause").toEqual({ paused: true, statuses: [expect.stringMatching(/^(leased|complete)$/)] });
}, 60_000);

// the claim tick's own room question (noBackgroundRoom :1627, asked before every claim) is the same capture room: with the minute's TOTAL
// write room spent (a real 50 MiB database write, metered, over the 49 MiB storm bound) the worker's room is 0 and lane learning holds no
// relief grant, so base parks the claim (claimRetryMs); the capture lane answers the capture's own foreground slice. No pause is held here.
for (const lane of ["", "learning"]) it(`W-WAKELANE-TOTAL an arrival ${lane ? `in lane ${lane}` : "unlaned (control)"} on a minute whose total write room is spent claims the due capture at once (base: the claim tick finds no room in a background lane)`, async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  controller.start(); await vi.advanceTimersByTimeAsync(2_000);
  await toIdleMinute();
  if (internals.timer) clearTimeout(internals.timer); internals.timer = null; internals.scheduledAt = Infinity;
  database().exec("CREATE TABLE IF NOT EXISTS fixture_spend (b BLOB)"); database().prepare("INSERT INTO fixture_spend VALUES (randomblob(?))").run(50 * 1024 * 1024);
  const total = ioBudget.admissionState().total;
  expect(ioMeterActive(), "setup: the real meter is loaded").toBe(true);
  expect(total, "setup: the minute's total write room is spent by the metered write").toBeGreaterThanOrEqual(49 * 1024 * 1024);
  inLane(lane, () => appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." }));
  await vi.advanceTimersByTimeAsync(2_000);
  const statuses = database().prepare("SELECT status FROM memory_jobs ORDER BY rowid").all().map(row => String(row.status));
  process.stderr.write(`[W-WAKELANE-TOTAL ${lane || "unlaned"}] ${JSON.stringify({ statuses, total })}\n`);
  expect(statuses, "the due capture was claimed within two seconds, not parked by the claim tick").toEqual([expect.stringMatching(/^(leased|complete)$/)]);
}, 60_000);

for (const lane of ["", "learning"]) it(`W-WAKELANE-RELEASE an arrival ${lane ? `in lane ${lane}` : "unlaned (control)"} releases the dead process's lease the start's refused release left (base: refused again in a background lane)`, async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." });
  database().prepare("UPDATE memory_jobs SET status='leased',lease_owner='gone-process',lease_until=?").run(Date.now() + 3_600_000);
  await toIdleMinute();
  release.refuseFirst = true;
  controller.start(); await vi.advanceTimersByTimeAsync(10);
  const refusedAtStart = release.calls === 1 && database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE lease_owner='gone-process'").get()!.n === 1;
  inLane(lane, () => appendMessage("thread", { id: "m1", at: 2, role: "bot", kind: "text", text: "Noted: the fixture shed is blue." }));
  await vi.advanceTimersByTimeAsync(1_000);
  // the arrival moves the refused release to now: that retry itself (the second call) releases the dead lease, not some later one
  const seen = { refusedAtStart, arrivalRetry: release.outcomes[1] ?? null, deadLeases: Number(database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE lease_owner='gone-process'").get()!.n) };
  process.stderr.write(`[W-WAKELANE-RELEASE ${lane || "unlaned"}] ${JSON.stringify({ ...seen, calls: release.calls })}\n`);
  expect(seen, "the arrival's retry released the dead lease").toEqual({ refusedAtStart: true, arrivalRetry: "released:1", deadLeases: 0 });
}, 60_000);
