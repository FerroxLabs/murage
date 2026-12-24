// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMW r3.2.8 H.1 / H.2, controller side (worker-controller.ts). Rows: H1, H2, H2b, H3, H4, H4b, H4c, H5, H5b, H6, G1, G4, G6, G7, G7b, G-stop.
// The helper is scripted (a fork mock speaking the helper's messages), so every row runs on the real controller with a fake clock.
// MAIN :25558, 918340aea0 and b15fd9d34f retired grant holds and the minute ceiling. Valid charges are acknowledged once per identity.
// The live reset start and failure ladder stay. The probe (index-quarantine.ts probeIndexFile, WP2a) is
// mocked here to a chosen answer; its own rows belong to WP2a.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureSource } from "./capture.ts";
import { setMemoryMode } from "./repository.ts";
import { OVERRUN_K_UNKNOWN } from "./memw-steps.ts";
import { CHARGE_START_HOLD_MS, OPEN_RESERVE_MIN_AGE_MS, MemoryWorkerController, requestIndexOpenReset } from "./worker-controller.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
const probe = vi.hoisted(() => ({ result: "damaged", calls: 0 }));
vi.mock("./index-quarantine.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./index-quarantine.ts")>(),
  probeIndexFile: vi.fn(() => { probe.calls++; return probe.result; }),
}));

const MiB = 1_048_576;
type Internals = { workerBytes: number; initFailures: number; openExitStreak: number };
const CLOCK = { toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"] as Array<"Date" | "performance" | "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval" | "setImmediate" | "clearImmediate"> };
const HOLDS = [{ name: "real hold", hold: CHARGE_START_HOLD_MS }, { name: "hold 0 (control)", hold: 0 }];

// Send the charge over the child endpoint registered at controller startup.
async function rig(startHoldMs?: number) {
  setMemoryMode("active");
  boot(helper => helper.say({ type: "initialised" }), undefined, startHoldMs);
  const started = controller, state = internals(), spawned = helpers;
  const created = performance.now();
  started.start();
  started.warmForIntent();
  await vi.advanceTimersByTimeAsync(1);
  expect(spawned).toHaveLength(1);
  let attempt = 0;
  let helper = spawned[0]!;
  const charge = (bytes: number, opening: boolean | undefined, chargeAttempt = ++attempt) => {
    const identity = { fileId: "f1", attempt: chargeAttempt, helperRunId: `run-${helper.index}` };
    const previous = helper.send.mock.calls.length;
    helper.say({ type: "charge", ...identity, bytes, ...opening === undefined ? {} : { opening } });
    const ack = helper.send.mock.calls.slice(previous).map(([message]) => message).find(message => message.type === "charge-ack");
    expect(ack).toEqual({ type: "charge-ack", ...identity, granted: expect.any(Boolean) });
    return ack?.granted;
  };
  const restart = async () => {
    // The helper exited; the same controller spawns its replacement on the next owner intent.
    helper.exit(0);
    await vi.advanceTimersByTimeAsync(30_001);
    started.warmForIntent();
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned.length).toBe(helper.index + 2);
    helper = spawned.at(-1)!;
  };
  return { controller: started, internals: state, charge, restart, age: () => performance.now() - created };
}

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture");
  vi.useFakeTimers(CLOCK); vi.setSystemTime(new Date("2026-11-08T00:00:00Z"));
  probe.result = "damaged"; probe.calls = 0;
});
afterEach(async () => { vi.useRealTimers(); closeDatabase(); vi.mocked(fork).mockReset(); });

describe("charge rule (H.1 1, H.2 4)", () => {
  it("H2: a valid opening charge is granted across the former reserve, including a new helper and zero bytes", async () => {
    const r = await rig();
    vi.advanceTimersByTime(OPEN_RESERVE_MIN_AGE_MS);
    expect(r.charge(MiB + 1, true)).toBe(true);
    expect(r.charge(MiB, true)).toBe(true);
    expect(r.internals.workerBytes).toBe(2 * MiB + 1);
    await r.restart();
    expect(r.charge(1, true)).toBe(true);
    expect(r.charge(0, true)).toBe(true);
    expect(r.internals.workerBytes).toBe(2 * MiB + 2);
    await r.controller.stop();
  });
  it("H2b: valid zero and nonzero opening charges are granted inside the first 10 seconds", async () => {
    const r = await rig();
    expect(r.charge(0, true)).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(r.charge(MiB, true)).toBe(true);
    expect(r.internals.workerBytes).toBe(MiB);
    await r.controller.stop();
  });
  it("H3: valid ordinary charges are granted before and after the retired hold, and a fresh controller starts its own tally", async () => {
    const r = await rig();
    vi.advanceTimersByTime(15_000);
    expect(r.charge(4096, false)).toBe(true);
    expect(r.charge(4096, undefined)).toBe(true);
    vi.advanceTimersByTime(CHARGE_START_HOLD_MS - 15_000 - 1);
    expect(r.charge(4096, false)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(r.charge(4096, false)).toBe(true);
    expect(r.internals.workerBytes).toBe(4 * 4096);
    await r.controller.stop();
    const next = await rig();
    expect(next.internals.workerBytes).toBe(0);
    expect(next.charge(MiB, true)).toBe(true);
    expect(next.charge(1, true)).toBe(true);
    expect(next.internals.workerBytes).toBe(MiB + 1);
    await next.controller.stop();
  });
  it("H5b: a helper that is already ready still gets its 512 KiB opening charge", async () => {
    const r = await rig();
    vi.advanceTimersByTime(OPEN_RESERVE_MIN_AGE_MS);
    expect(r.charge(512 * 1024, true)).toBe(true);
    await r.controller.stop();
  });
  it.each(HOLDS)("H2/H3 valid charges never wait for the old age or opening flag ($name)", async ({ hold }) => {
    const r = await rig(hold);
    const checks = [[0, 0, true], [1000, 4096, false], [5000, MiB, true], [10_000, MiB + 1, true], [10_000, MiB, true],
      [12_000, 1, true], [15_000, 4096, false], [59_900, 4096, false], [60_100, 4096, false]] as const;
    for (const [at, bytes, opening] of checks) {
      vi.advanceTimersByTime(Math.max(0, at - r.age()));
      expect(r.charge(bytes, opening)).toBe(true);
    }
    expect(r.internals.workerBytes).toBe(checks.reduce((sum, [, bytes]) => sum + bytes, 0));
    await r.controller.stop();
  });
});

// Each valid charge is accounted for once even when rapid restarts crossed the retired rate window.
async function loop(hold: number, intervalMs: number, perStart: number, bytes: number) {
  const grants: Array<{ at: number; bytes: number }> = [];
  for (let elapsed = 0; elapsed < 300_000; elapsed += intervalMs) {
    const r = await rig(hold);
    vi.advanceTimersByTime(intervalMs - 2);
    for (let attempt = 1; attempt <= perStart; attempt++) {
      expect(r.charge(bytes, true, attempt)).toBe(true);
      expect(r.charge(bytes, true, attempt)).toBe(true);
      grants.push({ at: performance.now(), bytes });
    }
    expect(r.internals.workerBytes).toBe(bytes * perStart);
    vi.advanceTimersByTime(1);
    await r.controller.stop();
  }
  let max = 0;
  for (const grant of grants) max = Math.max(max, grants.filter(other => other.at <= grant.at && other.at > grant.at - 60_000).reduce((sum, other) => sum + other.bytes, 0));
  return max;
}
describe.each(HOLDS)("rapid restart charging ($name)", ({ hold }) => {
  it("H4: an opening charge near C is counted on every restart, even under the old 10 s hold", async () => {
    for (const interval of [5000, 9900, 10_000, 10_100, 12_000, 20_000]) {
      expect(await loop(hold, interval, 1, 28 * MiB)).toBe(Math.ceil(60_000 / interval) * 28 * MiB);
    }
  });
  it("H4c: a 1 s restart loop acknowledges and counts each 1 MiB charge", async () => {
    expect(await loop(hold, 1000, 1, MiB)).toBe(60 * MiB);
  });
  it("H4b: a 12 s restart loop acknowledges and counts all three distinct charges", async () => {
    expect(await loop(hold, 12_000, 3, MiB)).toBe(15 * MiB);
  });
});

// ---- scripted helpers over the real controller ----
type Init = { type?: string; reset?: { resetId: number } };
class Helper extends EventEmitter {
  poll: ReturnType<typeof setInterval> | null = null;
  grantedAt: number | null = null;
  constructor(readonly index: number, readonly script: (helper: Helper, init: Init) => void, readonly onAck: (helper: Helper, granted: boolean) => void) { super(); }
  send = vi.fn((message: Init & { granted?: boolean }) => {
    if (message.type === "init") setTimeout(() => this.script(this, message), 0);
    if (message.type === "charge-ack") this.onAck(this, message.granted === true);
    return true;
  });
  kill = vi.fn(() => { this.exit(null); return true; });
  disconnect() { this.exit(0); }
  exit(code: number | null) { if (this.poll) clearInterval(this.poll); this.poll = null; this.emit("exit", code, null); }
  say(message: Record<string, unknown>) { this.emit("message", message); }
}
let controller: MemoryWorkerController, created: number, helpers: Helper[], starts: number[];
function boot(script: (helper: Helper, init: Init) => void, onAck: (helper: Helper, granted: boolean) => void = () => {}, hold?: number) {
  helpers = []; starts = [];
  controller = new MemoryWorkerController(hold === undefined ? {} : { startHoldMs: hold });
  created = performance.now();
  vi.mocked(fork).mockImplementation(() => {
    const helper = new Helper(helpers.length, script, onAck);
    helpers.push(helper); starts.push(performance.now() - created);
    setTimeout(() => helper.say({ type: "ready" }), 0);
    return helper as unknown as ReturnType<typeof fork>;
  });
}
const internals = () => controller as unknown as Internals;
const owedJob = () => captureSource(database(), { id: "source", threadId: "thread", kind: "text", speaker: "owner", outcome: "recorded", text: "The smoke round is two." });
const overrun = () => database().prepare("SELECT resets,reset_id,state,due_at,kind FROM index_overrun").all() as Array<Record<string, unknown>>;
const finishR = (helper: Helper, init: Init) => { helper.say({ type: "index-opening" }); helper.say({ type: "initialised", resetDone: init.reset?.resetId }); };
const openExit = (helper: Helper) => { helper.say({ type: "index-opening" }); helper.exit(1); };

describe.each(HOLDS)("launch and R start ($name)", ({ hold }) => {
  it("H1: a clean active launch acknowledges its opening charge at once with no failed start", async () => {
    let refused = 0;
    boot((helper, init) => {
      helper.say({ type: "index-opening" }); helper.say({ type: "initialised" });
      let attempt = 0;
      helper.poll = setInterval(() => helper.say({ type: "charge", fileId: "f1", attempt: ++attempt, bytes: 512 * 1024, helperRunId: `h${helper.index}`, opening: true }), 50);
      void init;
    }, (helper, granted) => { if (granted) { if (helper.poll) clearInterval(helper.poll); helper.poll = null; helper.grantedAt = performance.now() - created; } else refused++; }, hold);
    setMemoryMode("active"); controller.start(); controller.warmForIntent();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(helpers.length).toBeGreaterThanOrEqual(1);
    expect(helpers[0]!.grantedAt).not.toBeNull();
    expect(helpers[0]!.grantedAt!).toBeLessThan(2000);
    expect(refused).toBe(0);
    expect(internals().initFailures).toBe(0);
    expect(controller.error).toBeNull();
    await controller.stop();
  });
  it("H6: R requested at controller t = 0: the helper is spawned no earlier than 10 s (at once at hold 0), R completes once, 0 failed starts", async () => {
    requestIndexOpenReset();
    boot(finishR, () => {}, hold);
    controller.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(helpers).toHaveLength(1);
    if (hold === 0) expect(starts[0]!).toBeLessThan(1000); else { expect(starts[0]!).toBeGreaterThanOrEqual(OPEN_RESERVE_MIN_AGE_MS); expect(starts[0]!).toBeLessThan(OPEN_RESERVE_MIN_AGE_MS + 1000); }
    expect(overrun().map(row => row.state)).toEqual(["complete"]);
    expect(internals().initFailures).toBe(0);
    await controller.stop();
  });
  it("H5: an R start completes after its valid 4 MiB charge, without the retired reserve refusal or respawn", async () => {
    requestIndexOpenReset();
    let reset: Init;
    boot((helper, init) => {
      reset = init;
      helper.say({ type: "index-opening" });
      helper.say({ type: "charge", fileId: "f1", attempt: 1, bytes: 4 * MiB, helperRunId: "h0", opening: true });
    }, (helper, granted) => { if (granted) finishR(helper, reset); }, hold);
    controller.start();
    await vi.advanceTimersByTimeAsync(CHARGE_START_HOLD_MS + 3000);
    expect(overrun().map(row => row.state)).toEqual(["complete"]);
    expect(helpers).toHaveLength(1);
    expect(internals().initFailures).toBe(0);
    await controller.stop();
  });
});

describe("open-exit streak and the probe (H.1 5-6)", () => {
  const twoOpenExits = async () => { owedJob(); controller.start(); await vi.advanceTimersByTimeAsync(400_000); };
  it("G1 control: two adjacent open exits and a `damaged` probe write one row: requested, kind open, resets unchanged (absent row = OVERRUN_K_UNKNOWN)", async () => {
    boot(openExit);
    await twoOpenExits();
    expect(probe.calls).toBeGreaterThanOrEqual(1);
    expect(overrun()).toEqual([expect.objectContaining({ state: "requested", kind: "open", resets: OVERRUN_K_UNKNOWN })]);
    await controller.stop();
  });
  it("G6: a `healthy` (or busy) probe answer writes no row and breaks the streak", async () => {
    boot(openExit); probe.result = "healthy";
    await twoOpenExits();
    expect(probe.calls).toBeGreaterThanOrEqual(1);
    expect(overrun()).toEqual([]);
    await controller.stop();
    boot(openExit); probe.result = "busy"; probe.calls = 0;
    await twoOpenExits();
    expect(overrun()).toEqual([]);
    await controller.stop();
  });
  it("G4: exits of a start that sent a charge (a hold-refused open) are not open exits: 0 rows, the probe is never asked", async () => {
    boot(helper => { helper.say({ type: "index-opening" }); helper.say({ type: "charge", fileId: "f1", attempt: 1, bytes: 4 * MiB, helperRunId: `h${helper.index}`, opening: true }); helper.exit(1); });
    await twoOpenExits();
    expect(helpers.length).toBeGreaterThanOrEqual(2);
    expect(probe.calls).toBe(0);
    expect(overrun()).toEqual([]);
    await controller.stop();
  });
  it("G7: open, hold-refused, open gives 0 rows; open, initialised then exit, open gives 0", async () => {
    boot(helper => { if (helper.index === 1) { helper.say({ type: "index-opening" }); helper.say({ type: "charge", fileId: "f1", attempt: 1, bytes: 4 * MiB, helperRunId: "h1", opening: true }); helper.exit(1); } else if (helper.index > 2) { helper.exit(0); } else openExit(helper); });
    await twoOpenExits();
    expect(helpers.length).toBeGreaterThanOrEqual(3);
    expect(probe.calls).toBe(0);
    expect(overrun()).toEqual([]);
    await controller.stop();
    boot(helper => { if (helper.index === 1) { helper.say({ type: "index-opening" }); helper.say({ type: "initialised" }); helper.exit(1); } else if (helper.index > 2) { helper.exit(0); } else openExit(helper); });
    await twoOpenExits();
    expect(helpers.length).toBeGreaterThanOrEqual(3);
    expect(probe.calls).toBe(0);
    expect(overrun()).toEqual([]);
    await controller.stop();
  });
  it("G7b: a row already 'requested' is kept byte for byte: no new reset id, due time, kind or resets", async () => {
    requestIndexOpenReset(1_000);
    const before = overrun();
    expect(before).toEqual([expect.objectContaining({ state: "requested", due_at: 1_000 })]);
    boot(openExit);
    await twoOpenExits();
    expect(probe.calls).toBeGreaterThanOrEqual(1);
    expect(overrun()).toEqual(before);
    await controller.stop();
  });
  it("G2 (controller side): an R start whose helper keeps exiting at its open (a rename faulted EBUSY or EPERM) keeps R requested and the set whole: the row is never rewritten, the ladder backs off", async () => {
    requestIndexOpenReset(2_000);
    const before = overrun();
    boot(openExit);
    controller.start();
    await vi.advanceTimersByTimeAsync(CHARGE_START_HOLD_MS + 150_000);
    expect(overrun()).toEqual(before);
    // 30 s then 60 s then 120 s rungs: far fewer starts than a tight loop
    expect(helpers.length).toBeGreaterThanOrEqual(2);
    expect(helpers.length).toBeLessThanOrEqual(6);
    await controller.stop();
  });
  it("G-stop: an exit while the controller is stopping is never an open exit and never asks the probe", async () => {
    boot(helper => { if (helper.index === 0) openExit(helper); else { helper.say({ type: "index-opening" }); (helper as { disconnect: () => void }).disconnect = () => helper.exit(1); } });
    owedJob(); controller.start();
    for (let s = 0; s < 200 && helpers.length < 2; s++) await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(100);
    expect(helpers.length).toBe(2);
    internals().openExitStreak = 1;
    await controller.stop();
    expect(probe.calls).toBe(0);
    expect(overrun()).toEqual([]);
  });
});
