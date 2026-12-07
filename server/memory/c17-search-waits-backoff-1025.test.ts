// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 c17 (fd-deleteaudit-1025 section 7, SIMPLIFY-AUDIT-1024 row 20): a search left waiting with no helper starts one whatever the
// start back-off says, as it already does after a planned exit. On 210d955c29 a search whose start was put off to the tick (the reset
// row read met a busy database) waited out the back-off (30 s after one crash, doubling to 30 min): the tick found no helper and
// either nothing owed (no start at all) or respawnAt in the future (worker-controller.ts:1481), so the turn's recall hit its deadline
// and went out keyword-only. Real controller and real database; only the helper process is a stub and one read is made busy.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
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
const helpers: Helper[] = [];
let busyResetReads = 0;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"] }); vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
  vi.mocked(hasClaimableMemoryJob).mockReturnValue(false);
  helpers.length = 0; busyResetReads = 0;
  // The first helper dies before it is ready (a crash at start: the back-off begins); every later one starts and answers.
  vi.mocked(fork).mockImplementation(() => {
    const helper = new Helper(helpers.length > 0); helpers.push(helper);
    setTimeout(() => { if (helper.answers) helper.emit("message", { type: "ready" }); else helper.emit("exit", 1); }, 0);
    return helper as unknown as ReturnType<typeof fork>;
  });
  // The reset row read (spawnWithReset's first step) meets SQLITE_BUSY while busyResetReads > 0: the start is handed to the tick.
  const db = database(), prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (busyResetReads > 0 && sql.includes("SELECT resets,reset_id,state")) { busyResetReads--; throw Object.assign(new Error("database is locked"), { errcode: 5 }); }
    return prepare(sql);
  }) as typeof db.prepare);
  controller = new MemoryWorkerController();
});
afterEach(async () => { await controller.stop(); closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

const search = (signal: AbortSignal) => controller.search({ query: "where is the pier", scopeIds: ["scope-owner"], policyRevision: 0, deletionEpoch: 0, historical: false, cursor: "", limit: 10, semantic: true } as Parameters<MemoryWorkerController["search"]>[0], signal)
  .then(result => result, (error: Error) => error.message);

// One row per way the tick meets a waiting search with no helper: nothing owed (the tick's "nothing else to do" return) and a capture
// owed (the tick's start, worker-controller.ts:1481 on base).
for (const row of [{ name: "nothing owed", captureOwed: false }, { name: "a capture owed", captureOwed: true }]) {
  it(`c17 (${row.name}): a search waiting inside the crash back-off gets the meaning search from a new helper, not its deadline`, async () => {
    setMemoryMode("active");
    controller.start();
    const first = search(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(await first, "setup: the first helper crashed before it was ready").toBe("MEMORY_WORKER_EXITED");
    expect(helpers, "setup: one start so far").toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.mocked(hasClaimableMemoryJob).mockReturnValue(row.captureOwed);
    // The next turn's recall: its deadline (5 s, well inside the 30 s back-off) aborts it if no helper answers.
    busyResetReads = 1;
    const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), 5_000);
    const second = search(deadline.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(busyResetReads, "setup: the search's own start met the busy read and was handed to the tick").toBe(0);
    await vi.advanceTimersByTimeAsync(4_100);
    clearTimeout(timer);
    expect(Date.now() < Date.parse("2026-12-07T00:00:00Z") + MEMORY_IDLE_SWEEP_MS, "setup: still inside the back-off window").toBe(true);
    expect({ answer: await second, starts: helpers.length }, "the waiting search is answered by a helper started for it, not left to its deadline by the back-off").toEqual({ answer: ANSWER, starts: 2 });
  });
}

it("c17 control: a tick inside the crash back-off with a capture owed and the search gone starts no helper", async () => {
  setMemoryMode("active");
  controller.start();
  const first = search(new AbortController().signal);
  await vi.advanceTimersByTimeAsync(10);
  expect(await first, "setup: the first helper crashed before it was ready").toBe("MEMORY_WORKER_EXITED");
  await vi.advanceTimersByTimeAsync(1_000);
  vi.mocked(hasClaimableMemoryJob).mockReturnValue(true);
  // Same path as the rows above (the start is handed to the tick), but the search is cancelled before that tick runs.
  busyResetReads = 1;
  const cancel = new AbortController(), gone = search(cancel.signal);
  expect(busyResetReads, "setup: the search's own start met the busy read and was handed to the tick").toBe(0);
  cancel.abort();
  expect(await gone, "setup: the search was cancelled before the tick").toBe("MEMORY_QUERY_DEADLINE");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(helpers, "the tick that finds only background capture owed keeps the back-off: no helper inside it").toHaveLength(1);
});
