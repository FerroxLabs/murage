// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 memremove-b R7 (MAIN-RULING simplify, SIMPLIFY.md R7): an owner search never reads the start backoff. On 7ad388774c a
// search that arrived while respawnAt was in the future (a failed start: 30 s doubling to 30 min; a hold refusal: until the hold's
// end) was rejected MEMORY_WORKER_START_FAILED and the turn got words only. Real controller; only the helper process is a stub.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { setMemoryMode } from "./repository.ts";
import { hasClaimableMemoryJob } from "./jobs.ts";
import { MEMORY_IDLE_SWEEP_MS, MemoryWorkerController } from "./worker-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
vi.mock("./jobs.ts", async importOriginal => ({ ...await importOriginal<typeof import("./jobs.ts")>(), hasClaimableMemoryJob: vi.fn(() => false) }));
const ANSWER = { hits: [{ id: "fixture-fact" }], partial: false };
class Helper extends EventEmitter {
  constructor(readonly answers: boolean) { super(); }
  send = vi.fn((message: { type?: string; requestId?: string }) => {
    if (this.answers && message.type === "init") setTimeout(() => this.emit("message", { type: "initialised" }), 0);
    if (this.answers && message.type === "query") setTimeout(() => this.emit("message", { type: "query-result", requestId: message.requestId, result: ANSWER }), 0);
    return true;
  });
  kill = vi.fn(() => { this.emit("exit", 0); return true; });
  disconnect() { this.emit("exit", 0); }
}
let controller: MemoryWorkerController;
let firstAsksCharge = false;
const helpers: Helper[] = [];
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  // performance is faked too (as controller-open-reserve.test.ts does), so the charge start hold is measured on the test clock
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"] }); vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  vi.mocked(hasClaimableMemoryJob).mockReturnValue(false);
  helpers.length = 0;
  firstAsksCharge = false;
  // The first helper dies before it is ready (a failed start); every later one starts and answers its searches. In the hold-end row
  // the first helper first asks an opening charge larger than the start hold's reserve, so the charge door refuses it inside the hold.
  vi.mocked(fork).mockImplementation(() => {
    const helper = new Helper(helpers.length > 0); helpers.push(helper);
    setTimeout(() => {
      if (helper.answers) { helper.emit("message", { type: "ready" }); return; }
      if (firstAsksCharge) helper.emit("message", { type: "charge", opening: true, bytes: 64 * 1024 * 1024, fileId: "fixture-index", attempt: 1, helperRunId: "fixture-run" });
      helper.emit("exit", 1);
    }, 0);
    return helper as unknown as ReturnType<typeof fork>;
  });
  controller = new MemoryWorkerController();
});
afterEach(async () => { await controller.stop(); closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

const search = () => controller.search({ query: "where is the pier", scopeIds: ["scope-owner"], policyRevision: 0, deletionEpoch: 0, historical: false, cursor: "", limit: 10, semantic: true } as Parameters<MemoryWorkerController["search"]>[0], new AbortController().signal)
  .then(result => result, (error: Error) => error.message);

it("R7: an owner search inside the failed-start back-off starts a helper and is answered by it", async () => {
  setMemoryMode("active");
  controller.start();
  const first = search();
  await vi.advanceTimersByTimeAsync(10);
  expect(await first, "setup: the first helper died before it was ready").toBe("MEMORY_WORKER_EXITED");
  expect(helpers, "setup: one start so far").toHaveLength(1);
  // One second later the back-off (30 s) is still running.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(Date.now() + 1_000 < Date.parse("2026-11-28T00:00:00Z") + MEMORY_IDLE_SWEEP_MS, "setup: still inside the back-off window").toBe(true);
  const second = search();
  await vi.advanceTimersByTimeAsync(10);
  expect({ answer: await second, starts: helpers.length }, "the owner's search is answered by a helper started for it, not refused by the back-off").toEqual({ answer: ANSWER, starts: 2 });
});

it("R7 control: with no search waiting, the idle warm still waits out the back-off", async () => {
  setMemoryMode("active");
  controller.start();
  const first = search();
  await vi.advanceTimersByTimeAsync(10);
  expect(await first).toBe("MEMORY_WORKER_EXITED");
  await vi.advanceTimersByTimeAsync(1_000);
  for (let i = 0; i < 20; i++) controller.warmForIntent();
  await vi.advanceTimersByTimeAsync(10);
  expect(helpers, "no helper is started inside the back-off for an idle warm").toHaveLength(1);
});

it("R7 hold-end (wc waitBeforeNextStart): a failed start that had asked its opening charge does not keep the owner's search out", async () => {
  setMemoryMode("active");
  firstAsksCharge = true;
  // No search or owner intent is waiting: capture work starts the first helper, which asks its opening charge and dies before it is
  // ready. (MAIN-RULING 2026-12-09T08:01:43Z (1), board :19285: the charge start hold no longer refuses that charge; the setup row that
  // asserted the refusal checked only that pacing and is gone. What it guarded stays: the owner's search is not kept out.)
  vi.mocked(hasClaimableMemoryJob).mockReturnValue(true);
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  vi.mocked(hasClaimableMemoryJob).mockReturnValue(false);
  expect(helpers, "setup: one start so far").toHaveLength(1);
  expect(helpers[0]!.send.mock.calls.some(([message]) => (message as { type?: string }).type === "charge-ack"), "setup: the opening charge was answered").toBe(true);
  expect(Reflect.get(controller, "respawnAt"), "setup: the failed start set its back-off").toBeGreaterThan(Date.now() + 1_000);
  // One second later: inside the old 60 s hold and inside the failed-start back-off.
  await vi.advanceTimersByTimeAsync(1_000);
  const second = search();
  await vi.advanceTimersByTimeAsync(10);
  expect({ answer: await second, starts: helpers.length }, "the owner's search one second after the failed start is answered by a helper started for it").toEqual({ answer: ANSWER, starts: 2 });
});

it("R7 planned exit (wc exit handler): a search queued while the helper leaves on a planned exit inside the back-off gets the next helper", async () => {
  setMemoryMode("active");
  controller.start();
  const first = search();
  await vi.advanceTimersByTimeAsync(10);
  expect(await first, "setup: the first helper died before it was ready").toBe("MEMORY_WORKER_EXITED");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await (async () => { const answered = search(); await vi.advanceTimersByTimeAsync(10); return answered; })(), "setup: a second helper answers").toEqual(ANSWER);
  // The second helper is asked to leave on a planned exit (the reset-exit the index reset asks; entry: the controller's own
  // plannedResetExit, as the reset path calls it). A search that arrives while it leaves is queued, not sent.
  (controller as unknown as { plannedResetExit(child: unknown): void }).plannedResetExit(helpers[1]);
  const queued = search();
  await vi.advanceTimersByTimeAsync(5);
  expect(helpers[1]!.send.mock.calls.filter(([message]) => (message as { type?: string }).type === "query"), "setup: the queued search was not sent to the leaving helper").toHaveLength(1);
  helpers[1]!.emit("exit", 0);
  await vi.advanceTimersByTimeAsync(10);
  expect({ answer: await queued, starts: helpers.length }, "the queued search is answered by the next helper, not rejected by the back-off").toEqual({ answer: ANSWER, starts: 3 });
});
