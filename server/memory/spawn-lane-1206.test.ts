// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: lane q1025-warmkeep owns this witness and the rule it pins (the idle helper start for an owed capture is the capture family
// whatever lane the tick runs in); io-budget.ts owns the lanes and admit's idle rule; worker-controller.ts owns spawn.
//
// SITES r3 pass 2 (class of ASTRA bd3023d5f9 High): spawn asks the idle boot admission under the "memory-capture" source
// (worker-controller.ts spawn, MEMORY_IDLE_BOOT_BYTES). A tick timer armed in a learning lane (deliver's scheduleTick in the helper's
// answer lane, and every timer re-armed from it) runs spawn in that lane, where captureForeground() is false: on an idle minute the
// admission is refused and the owed capture waits for the roll with no helper. W-SPAWNLANE (forced, no timing loop): no helper, one
// capture owed, an idle minute; spawn runs unlaned (control) or inside lane "learning". Base: no fork in lane learning (RED).
import { EventEmitter } from "node:events";
import { AsyncResource } from "node:async_hooks";
import { fork } from "node:child_process";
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
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), fork: vi.fn() }));
class Helper extends EventEmitter { connected = true; stderr = null; stdout = null; pid = 424242; exitCode = null; signalCode = null; send() { return true; } kill() { return true; } disconnect() {} }

type Internals = { child: unknown; started: boolean; spawn(): void };
let controller: MemoryWorkerController, internals: Internals;

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep(); resetMemoryClaimCursor();
  resetWorkerLog(); vi.mocked(fork).mockReset(); vi.mocked(fork).mockImplementation(() => new Helper() as unknown as ReturnType<typeof fork>);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  for (const name of ["setTimeout", "setInterval", "setImmediate"] as const) {
    const fake = globalThis[name] as (run: (...args: unknown[]) => void, ...rest: unknown[]) => unknown;
    vi.spyOn(globalThis, name).mockImplementation(((run: (...args: unknown[]) => void, ...rest: unknown[]) => fake(AsyncResource.bind(run), ...rest)) as never);
  }
  vi.setSystemTime(Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000 + 1_000);
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  (ioBudget as unknown as { resetBgRelief?: () => void }).resetBgRelief?.();
  controller = new MemoryWorkerController();
  internals = controller as unknown as Internals;
});
afterEach(async () => {
  ioBudget.setIsIdle(() => false);
  vi.restoreAllMocks(); vi.useRealTimers(); internals.child = null;
  await controller.stop().catch(() => {});
  closeDatabase();
});

for (const lane of ["", "learning"]) it(`W-SPAWNLANE the idle helper start for an owed capture ${lane ? `in lane ${lane}` : "unlaned (control)"} is admitted (base: refused in a background family's lane)`, async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." });
  ioBudget.setIsIdle(() => true);
  await vi.advanceTimersByTimeAsync((Math.floor(Date.now() / 60_000) + 1) * 60_000 - Date.now() + 30_000);
  internals.started = true;
  let thrown: unknown = null;
  try { if (lane) ioBudget.withBgReliefLane(lane, () => internals.spawn()); else internals.spawn(); } catch (error) { thrown = error; }
  const seen = { owed: database().prepare("SELECT status FROM memory_jobs").all().map(row => String(row.status)), forks: vi.mocked(fork).mock.calls.length, thrown: thrown === null ? null : String(thrown) };
  process.stderr.write(`[W-SPAWNLANE ${lane || "unlaned"}] ${JSON.stringify(seen)}\n`);
  expect(seen, "the helper for the owed capture was forked, the idle boot admission not refused").toEqual({ owed: ["pending"], forks: 1, thrown: null });
}, 60_000);
