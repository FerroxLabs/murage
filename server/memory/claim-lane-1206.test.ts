// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: lane warmkeep3 owns this witness and the rule it pins (a claim is the capture family whatever lane the tick runs in);
// io-budget.ts owns the lanes and the idle gate (bgLane, captureForeground, beforeWrite); worker-controller.ts owns tick and claimCapture.
//
// Review warmkeep2 (Fable note 3): the tick a publication wakes (deliver, scheduleTick) runs in the lane the helper's answer arrived in,
// a learning pass's when the helper was forked inside one. Its claim (jobs.ts claimMemoryJob) then met the idle gate (io-budget.ts
// beforeWrite: !captureForeground() && idleQuiet() && no relief grant) and was refused on every idle minute; only a tick from an unlaned
// timer claimed. W-CLAIMLANE (forced, no timing loop): the controller is not started (no timer of its own), one capture job waits, the
// minute is idle, and one tick runs directly, unlaned (control) or inside lane "learning". Base: the learning-lane claim is refused (RED).
import { AsyncResource } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetMemoryClaimCursor } from "./jobs.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { settleFixtureIndexGrant } from "./testing/helper-permits.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import type { MemoryWork } from "./worker-protocol.ts";

type Internals = { child: unknown; ready: boolean; work: MemoryWork | null; onWorkerMessage(child: unknown, message: unknown): void; tick(requested?: boolean): void };
let controller: MemoryWorkerController, internals: Internals;

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep(); resetMemoryClaimCursor();
  resetWorkerLog();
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
  } };
  internals.ready = true;
});
afterEach(async () => {
  ioBudget.setIsIdle(() => false);
  vi.restoreAllMocks(); vi.useRealTimers(); internals.child = null; internals.work = null;
  await controller.stop().catch(() => {});
  closeDatabase();
});

const jobs = () => database().prepare("SELECT j.status AS status FROM memory_jobs j ORDER BY j.rowid").all().map(row => String(row.status));

for (const lane of ["", "learning"]) it(`W-CLAIMLANE a tick ${lane ? `in lane ${lane}` : "unlaned (control)"} on an idle minute claims the waiting capture (base: refused in a background family's lane)`, async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." });
  ioBudget.setIsIdle(() => true);
  // past the roll into an idle minute that has no relief grant
  await vi.advanceTimersByTimeAsync((Math.floor(Date.now() / 60_000) + 1) * 60_000 - Date.now() + 30_000);
  const idleRefusal = ioBudget.idleRefusal.bind(ioBudget);
  let idleRefusals = 0;
  vi.spyOn(ioBudget, "idleRefusal").mockImplementation(() => { idleRefusals++; return idleRefusal(); });
  const before = jobs();
  let thrown: unknown = null;
  try { if (lane) ioBudget.withBgReliefLane(lane, () => internals.tick(true)); else internals.tick(true); } catch (error) { thrown = error; }
  const seen = { before, after: jobs(), sent: internals.work !== null, idleRefusals, thrown: thrown === null ? null : String(thrown) };
  process.stderr.write(`[W-CLAIMLANE ${lane || "unlaned"}] ${JSON.stringify(seen)}\n`);
  expect(seen, "the waiting capture was claimed and sent to the helper, never refused by the idle gate").toEqual({ before: ["pending"], after: ["leased"], sent: true, idleRefusals: 0, thrown: null });
}, 60_000);
