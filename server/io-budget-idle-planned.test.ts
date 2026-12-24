// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: idle admission of planned writes: cause-idlecap (this file, io-budget.ts plannedWrites/publishPlanned). Ledger slot 32 reader on
// the checkpointer thread: walseam (admission-shared.ts beginCopy). Planned producers: the recall reclaimer (recall-view.ts reclaimCharge).
// MAIN :25459 and 918340aea0 (:19310): background capture is admitted and counted in a spent minute,
// including its last five seconds. Planned writes still offset the tick and the foreground-copy ceiling.
import { expect, it } from "vitest";
import { checkpointLedger } from "./admission-shared.ts";
import * as io from "./io-budget.ts";
import { BLOCK_BYTES, IoBudget, IO_BUDGET_IDLE_BYTES_PER_MINUTE, RECALL_RECLAIM_SOURCE, RECALL_SEED_SOURCE } from "./io-budget.ts";
import type { IoSample } from "../shared/health-protocol.mjs";

const MINUTE = 60_000, START = 600 * MINUTE, MB = 1024 * 1024;
const IDLE_ROOM = IO_BUDGET_IDLE_BYTES_PER_MINUTE - 65536;
/** One log frame as the meter charges it (one OS page of header plus the page) and the copy it owes: database.ts beforeWrite's split. */
const FRAME = 8192, COPY = 4096;
/** Recall upkeep at the rate the 1.0.21 idle rig measured: 3.9 MB a minute. */
const UPKEEP_PER_SECOND = Math.round(3.9 * MB / 60);

function world(startAt = START) {
  let at = startAt, os = 0, frame = 0, idle = true;
  const lines: string[] = [], samples: IoSample[] = [];
  // The same reading feeds the tick and admission, as in the process: cumulative OS blocks and metered bytes.
  const budget = new IoBudget({ read: () => ({ at, fsWriteBlocks: os / BLOCK_BYTES, cpuMicros: 0, meterBytes: os }) as never, log: line => lines.push(line), isIdle: () => idle, systemOverloaded: () => null, onSample: sample => samples.push(sample) });
  const buffer = budget.checkpointAdmissionBuffer(false);
  /** A write the process makes: observed by both counters, attributed to `source` through the production feed (noteBytes). */
  const write = (source: string | null, bytes: number) => { os += bytes; if (source) budget.noteBytes(source, bytes); };
  /** Exercise the ledger's public reserve/settle API with the commit charge and its corresponding copy debt. */
  const capture = (frames = 2): boolean => budget.withSource("memory-capture", () => {
    const room = budget.backgroundRoom(), need = frames * FRAME;
    const cap = Math.min(Math.floor(room * FRAME / (FRAME + COPY)), MB);
    if (cap < need) return false;
    const ticket = budget.admit("BG", cap, Math.floor(cap / FRAME) * COPY);
    if (!ticket) return false;
    const slots = new BigInt64Array(buffer);
    expect([slots[5], slots[6]], "capture reserves its write and copy debt").toEqual([
      BigInt(ticket.bytes + ticket.debtBytes), BigInt(ticket.bytes),
    ]);
    os += need;
    budget.settle(ticket, need, { salt: "capture", frame: frame += frames }, frames * COPY, need);
    return true;
  });
  return { budget, buffer, lines, samples, write, capture, clock: (next: number) => { at = next; }, now: () => at, idle: (next: boolean) => { idle = next; } };
}

/** Model the same upkeep and 32 capture arrivals, including the end of the minute. */
function idleMinute(w: ReturnType<typeof world>, upkeep: () => void): number {
  let landed = 0;
  for (let second = 0; second < 60; second++) {
    w.clock(START + second * 1000 + 500);
    upkeep();
    const owed = Math.floor((second + 1) * 32 / 60);
    while (landed < owed && w.capture()) landed++;
  }
  return landed;
}

it("WITNESS: 32 owed captures land once beside planned recall upkeep at its real rate (3.9 MB/min)", () => {
  const w = world();
  const upkeep = () => w.write(RECALL_RECLAIM_SOURCE, UPKEEP_PER_SECOND);
  expect(idleMinute(w, upkeep), "all owed captures land before minute end").toBe(32);
  const state = w.budget.admissionState();
  expect(state.bg).toBe(32 * 2 * FRAME);
  expect(state.debt).toBe(32 * 2 * COPY);
  expect(state.bg + state.debt).toBeLessThanOrEqual(IDLE_ROOM);
});

it("unplanned writes still spend the idle copy allowance but do not stop captures", () => {
  const unplanned = world();
  expect(idleMinute(unplanned, () => unplanned.write("recall-build", UPKEEP_PER_SECOND)), "all owed captures land beside unplanned upkeep").toBe(32);
  expect(unplanned.budget.copyRoom(), "unplanned upkeep spends copy room byte for byte").toBe(IDLE_ROOM - 60 * UPKEEP_PER_SECOND);
  expect(unplanned.budget.admit("FGCOPY", FRAME), "the final five seconds still close idle copy admission").toBeNull();
  expect(unplanned.budget.admissionState()).toMatchObject({ bg: 32 * 2 * FRAME, debt: 32 * 2 * COPY });

  const burst = world();
  burst.clock(START + 1000);
  expect(burst.capture(), "capture lands before the burst").toBe(true);
  burst.write("perf-background", 4 * MB);
  burst.clock(START + 57_000);
  expect(burst.capture(), "capture lands in the spent minute's last five seconds").toBe(true);
  const ticket = burst.budget.withSource("memory-capture", () => burst.budget.admit("BG", FRAME, COPY));
  expect(ticket, "the spent minute still grants a capture ticket").not.toBeNull();
  const slots = new BigInt64Array(burst.buffer);
  expect([slots[5], slots[6]]).toEqual([BigInt(FRAME + COPY), BigInt(FRAME)]);
  burst.budget.settle(ticket!, 0);
  expect(burst.budget.admit("FGCOPY", FRAME), "an idle copy is still refused").toBeNull();
  expect(burst.budget.copyRoom()).toBe(0);
  expect(burst.budget.admissionState()).toMatchObject({ bg: 2 * 2 * FRAME, debt: 2 * 2 * COPY });
});

const KINDS: { name: string; planned: boolean; arrange: (w: ReturnType<typeof world>, bytes: number) => void }[] = [
  { name: "recall-reclaim bucket (recall build and reclaim slices)", planned: true, arrange: (w, bytes) => w.write(RECALL_RECLAIM_SOURCE, bytes) },
  { name: "recall-seed (first build of recall views)", planned: true, arrange: (w, bytes) => w.write(RECALL_SEED_SOURCE, bytes) },
  { name: "a writer that reports its own budgeted bytes (setPlannedBytes)", planned: true, arrange: (w, bytes) => { w.write(null, bytes); w.budget.setPlannedBytes(() => bytes, 20 * MB); } },
  { name: "recall-build attribution alone (not charged to the bucket)", planned: false, arrange: (w, bytes) => w.write("recall-build", bytes) },
  { name: "another memory writer", planned: false, arrange: (w, bytes) => w.write("memory-worker", bytes) },
  { name: "an unattributed background write", planned: false, arrange: (w, bytes) => w.write(null, bytes) },
  { name: "a named background write with no budget", planned: false, arrange: (w, bytes) => w.write("perf-background", bytes) },
];
it.each(KINDS)("the tick and idle admission agree on $name", ({ planned, arrange }) => {
  const w = world();
  w.budget.tick();
  w.clock(START + 30_000);
  arrange(w, 5 * MB);
  const admitted = w.capture();
  const state = w.budget.admissionState() as { total: number; idleUsed?: number };
  const excusedByAdmission = state.total - (state.idleUsed ?? state.total);
  w.clock(START + MINUTE);
  const verdict = w.budget.tick()!;
  const sample = w.samples.at(-1)!;
  expect(verdict.tripped, "the tick's verdict on the minute").toBe(!planned);
  expect(admitted, "planned accounting never prevents capture admission").toBe(true);
  expect(excusedByAdmission, "admission takes off the bytes the tick takes off").toBe(sample.plannedBytesAllowed);
  expect(sample.plannedBytesAllowed).toBe(planned ? 5 * MB + 2 * FRAME : 2 * FRAME);
  // the next minute, active: the same write, and the owed capture lands
  w.idle(false);
  w.clock(START + MINUTE + 30_000);
  arrange(w, 5 * MB);
  expect(w.capture(), "the owed capture is admitted on the next active minute").toBe(true);
  const active = w.budget.admissionState() as { total: number; idleUsed?: number };
  w.clock(START + 2 * MINUTE);
  const activeVerdict = w.budget.tick()!;
  const activeSample = w.samples.at(-1)!;
  expect(activeVerdict.tripped, "the active minute is under the active budget").toBe(false);
  expect(active.total - (active.idleUsed ?? active.total), "admission takes off the bytes the tick takes off").toBe(activeSample.plannedBytesAllowed);
  // (idle-owed-capture: the admitted capture's own settled bytes, two frames, are planned by the same definition, counted once)
  expect(activeSample.plannedBytesAllowed).toBe(planned ? 5 * MB + 2 * FRAME : 2 * FRAME);
});

// Each foreground-copy admission site still subtracts only actual planned bytes. The two
// background probes remain open in both cases (918340aea0, MAIN :19310 and :25459).
const SITES: { site: string; refusesUnplanned: boolean; open: (w: ReturnType<typeof world>) => boolean }[] = [
  { site: "admit BG capture", refusesUnplanned: false, open: w => w.capture(1) },
  { site: "admit FGCOPY while idle", refusesUnplanned: true, open: w => { const t = w.budget.admit("FGCOPY", FRAME); if (t) w.budget.settle(t, 0); return t !== null; } },
  { site: "copyRoom", refusesUnplanned: true, open: w => w.budget.copyRoom() > 0 },
  { site: "backgroundRoom for the capture", refusesUnplanned: false, open: w => w.budget.withSource("memory-capture", () => w.budget.backgroundRoom()) > 0 },
  { site: "the checkpointer's beginCopy", refusesUnplanned: true, open: w => {
    w.budget.admissionState();
    const worker = checkpointLedger(w.buffer, 7), ticket = worker.beginCopy(FRAME, w.now());
    if (ticket) worker.endCopy(ticket, 0, 0, undefined, w.now());
    return ticket !== null;
  } },
];
it.each(SITES)("SITE $site: planned upkeep leaves the idle allowance open", ({ open }) => {
  const w = world();
  w.clock(START + 10_000);
  w.write(RECALL_RECLAIM_SOURCE, 5 * MB);
  expect(open(w)).toBe(true);
});
it.each(SITES)("SITE $site: unplanned writes spend the idle allowance", ({ open, refusesUnplanned }) => {
  const w = world();
  w.clock(START + 10_000);
  w.write("perf-background", 5 * MB);
  expect(open(w)).toBe(!refusesUnplanned);
});

it("the planned share is never more than the planned bytes: unplanned writes beside planned upkeep still spend the allowance", () => {
  const w = world();
  w.clock(START + 10_000);
  w.write(RECALL_RECLAIM_SOURCE, 2 * MB);
  w.write("perf-background", IDLE_ROOM - 3 * FRAME);
  const state = w.budget.admissionState() as { total: number; idleUsed?: number };
  expect(state.idleUsed, "only the unplanned part is counted").toBe(IDLE_ROOM - 3 * FRAME);
  expect(w.budget.copyRoom(), "planned bytes do not spend foreground-copy room").toBe(3 * FRAME);
  w.write("perf-background", 3 * FRAME);
  expect(w.budget.admit("FGCOPY", FRAME), "the unplanned bytes close the copy allowance").toBeNull();
  expect(w.capture(1), "the same bytes cannot stop capture").toBe(true);
});

it("the planned share is bounded by what was observed: a bucket charge larger than the minute's writes adds no room", () => {
  const w = world();
  w.clock(START + 10_000);
  w.budget.noteBytes(RECALL_RECLAIM_SOURCE, 8 * MB); // charged to the bucket; the counters saw 1 MiB
  w.write(null, MB);
  const state = w.budget.admissionState() as { total: number; idleUsed?: number };
  expect(state.total).toBe(MB);
  expect(state.idleUsed).toBe(0);
  expect(new BigInt64Array(w.buffer)[32]).toBe(BigInt(MB));
  expect(w.budget.copyRoom()).toBe(IDLE_ROOM);
});

it("the planned share ends with its minute, on the owner's reading and on a rotation the checkpointer sees first", () => {
  const w = world();
  w.clock(START + 10_000);
  w.write(RECALL_RECLAIM_SOURCE, 2 * MB);
  expect(w.capture(), "the planned idle minute admits capture").toBe(true);
  w.idle(false);
  w.clock(START + MINUTE + 10_000);
  w.write(RECALL_RECLAIM_SOURCE, 2 * MB);
  expect(w.capture()).toBe(true);
  expect(w.budget.admissionState().bg, "the capture landed once").toBe(2 * FRAME);
  w.idle(true);
  // Next minute, owner's reading first: the unplanned burst gets no credit from the previous minute.
  w.clock(START + 2 * MINUTE + 10_000);
  w.write("perf-background", 4 * MB);
  expect(w.budget.admit("FGCOPY", FRAME), "last minute's planned bytes excuse nothing in this one").toBeNull();
  expect(w.capture(), "foreground-copy pressure does not prevent capture").toBe(true);
  const state = w.budget.admissionState() as { total: number; idleUsed?: number };
  expect(state.idleUsed).toBe(state.total - 2 * FRAME);
  // the minute after: the checkpointer rotates the ledger before any owner reading, then charges an unplanned copy
  const v = world();
  v.clock(START + 10_000);
  v.write(RECALL_RECLAIM_SOURCE, 2 * MB);
  v.budget.admissionState();
  const slots = new BigInt64Array(v.buffer);
  expect(Number(slots[32]), "slot 32 holds the minute's planned share").toBe(2 * MB);
  const worker = checkpointLedger(v.buffer, 7), next = START + MINUTE + 1000;
  const first = worker.beginCopy(FRAME, next)!;
  expect(first, "a fresh idle minute admits the copy").not.toBeNull();
  expect(Number(slots[32]), "the rotation cleared the planned share").toBe(0);
  worker.endCopy(first, 4 * MB, 0, undefined, next);
  expect(worker.beginCopy(FRAME, next + 1000), "the unplanned copy spent the new minute's idle allowance").toBeNull();
});

it("one definition: the tick and admission read planned through plannedWrites, and only the named sources are planned", () => {
  const api = io as unknown as { isPlannedSource?: (source: string) => boolean; plannedWrites?: (minutes: number, wrote: (source: string) => number, owedCapture: number, reader: (() => number) | null, cap: number, spent: (source: string) => number) => { planned: number } };
  expect(typeof api.isPlannedSource).toBe("function");
  expect(typeof api.plannedWrites).toBe("function");
  expect([RECALL_RECLAIM_SOURCE, RECALL_SEED_SOURCE].map(api.isPlannedSource!)).toEqual([true, true]);
  expect(["recall-build", "memory-capture", "memory-worker", "perf-background", "", "toString", "__proto__"].map(api.isPlannedSource!)).toEqual([false, false, false, false, false, false, false]);
  // a source that is not planned contributes nothing, whatever it wrote
  // the two named sources (1.0.25: the search index's seed source is gone with the index)
  expect(api.plannedWrites!(1, () => 5 * MB, 0, null, Infinity, () => 0).planned).toBe(2 * 5 * MB);
  expect(api.plannedWrites!(1, source => source === "perf-background" ? 5 * MB : 0, 0, null, Infinity, () => 0).planned).toBe(0);
});

// Sean log 12-09 (MAIN: "cover the writers or delete the warning, no pacing"): a minute whose OS count was read is not unknown for a
// meter that does not cover every writer; only an unreadable OS count says so (and paces).
it("the unknown-minute line: none when the OS count was read and coverage is unknown, diskWritten when the OS count was not read", () => {
  const minute = (extra: Record<string, unknown>) => {
    let at = 0, flags: Record<string, unknown> = {};
    const lines: string[] = [];
    const budget = new IoBudget({ read: () => ({ at, fsWriteBlocks: 0, cpuMicros: 0, ...flags }) as never, log: line => lines.push(line), isIdle: () => true, systemOverloaded: () => null });
    budget.tick();
    flags = extra; at = MINUTE;
    budget.tick();
    return lines.filter(line => line.includes("unknown"));
  };
  expect(minute({ coverageKnown: false })).toEqual([]);
  const os = minute({ osKnown: false });
  expect(os).toHaveLength(1);
  expect(os[0]).toMatch(/^\[io-budget\] os writes unknown \(the engine-exclusion helper's diskWritten could not be read\)/);
});
