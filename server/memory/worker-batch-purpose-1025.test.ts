// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-idlestarve-fable (MAIN-RULING 2026-12-08T18:34:45Z bar "index catch-up finishes"; owners: the helper's batch loop worker.ts = this
// lane, the ticket book helper-admission.ts and its issuer worker-controller.ts = scperf-p1, rulings = MAIN).
// W-BATCH-PURPOSE-1025. On the real store copy the index helper held ONE batch for the whole idle window: the batch was an owner
// deletion's (asked as "owner-delete"), the log owed its check, and the step that check needs asked its grant as "bg". Each next try of
// the batch switched the purpose back, which returns a ticket of another purpose, so the step's grant was dropped unused and asked for
// again: ~1,000 asks a minute, 20 tickets a second accepted, none ever used, the batch never acknowledged (helper counters, real-copy rig).
// Entry point: the helper's own message loop (worker.ts process.on("message") -> drain), the real ticket book (helper-admission.ts) and
// tickets that arrive later over the message channel, as the controller's do. The index is a stand-in with the two facts of the real
// one that matter here: a batch is refused "check-owed" while the log owes its check (index.ts applyBatch), and the check runs only
// under a held grant (index-wal.ts chargedCheckpoint).
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ owed: true, copies: 0, writes: 0, applied: [] as string[], throwOnWrite: false, checkAfterWrite: false, firstReason: null as null | "merge-floor" | "drain", seals: 0, idleSteps: [] as string[] }));
vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class {
  identity = "fixture"; backend = "native";
  async embed(texts: string[]) { return texts.map(() => [1]); }
} }));
vi.mock("./eligibility.ts", () => ({ MemoryEligibility: class { pipRecordIds() { return []; } warm() {} close() {} } }));
vi.mock("node:sqlite", () => ({ DatabaseSync: class { exec() {} prepare() { return { get: () => ({ ready: 1 }) }; } close() {} } }));
vi.mock("./index.ts", () => ({ MemoryIndex: class {
  static async create() { return new this(); }
  rebuilt = false;
  prepareModel() {} purgeRecords() {} close() {} tick() {}
  purgeRolledCheckpoints() { return { done: true }; }
  maintenanceOwed() { return false; }
  stopInfo() { return null; } resetDone() { return null; } ageFillOwed() { return false; }
  writerCheckOwed() { return state.owed; }
  // the owed check: no grant in hand = asked for and put off (index-wal.ts chargedCheckpoint returns "grant")
  async maintenanceStep() {
    const admission = await import("./helper-admission.ts");
    // a step with no check owed is where the real index runs its other maintenance (index.ts maintenanceStep): the purpose it would ask under
    if (!state.owed) state.idleSteps.push(admission.admissionPurpose());
    if (state.owed && admission.helperHasGrant(2048)) { state.owed = false; state.copies++; }
    return { ran: null };
  }
  async vector() {}
  // the drain a "drain" refusal asks for (worker.ts holdAndSeal): the seal runs only under a held grant
  async sealAndTruncate() {
    if (!(await import("./helper-admission.ts")).helperHasGrant(2048)) return { truncated: false };
    state.seals++; return { truncated: true };
  }
  async applyBatch(records: Array<{ id: string }>) {
    // a refusal that is not the owed check (index.ts applyBatch: the merge floor is the controller's hold, "drain" asks for the log's drain)
    if (state.firstReason) { const reason = state.firstReason; state.firstReason = null; return { status: "failed", reason, committed: 0 }; }
    if (state.owed) return { status: "failed", reason: "check-owed", committed: 0 };
    const admission = await import("./helper-admission.ts");
    // the write's own grant: put off until it is in hand (index.ts applyBatch maps the writer's BG_DEFERRED to check-owed; one from its
    // own check is thrown to the loop)
    if (!admission.helperHasGrant(4096)) {
      if (state.throwOnWrite) throw new (await import("../bg-admission.ts")).BgDeferred(50);
      return { status: "failed", reason: "check-owed", committed: 0 };
    }
    state.writes++; state.applied.push(...records.map(r => r.id));
    // a write can leave the log's next check owed (the acknowledgement waits for it: worker.ts finishBatchAdmission)
    if (state.checkAfterWrite) { state.checkAfterWrite = false; state.owed = true; }
    return { status: "done" };
  }
} }));

const deleted = (id: string) => ({ id, version: 1, scopeId: "scope", text: "", deleted: true, archived: true });
const live = (id: string) => ({ id, version: 1, scopeId: "scope", text: "fixture", deleted: false, archived: true });

async function helper(options: { throwOnWrite?: boolean; checkAfterWrite?: boolean; firstReason?: "merge-floor" | "drain"; owed?: boolean } = {}) {
  vi.resetModules(); vi.useFakeTimers(); Object.assign(state, { owed: options.owed !== false, copies: 0, writes: 0, applied: [], throwOnWrite: options.throwOnWrite === true, checkAfterWrite: options.checkAfterWrite === true, firstReason: options.firstReason ?? null, seals: 0, idleSteps: [] });
  const realProcess = process, listeners = new Map<string, (message: unknown) => Promise<void>>();
  const sent: Array<{ type: string; [key: string]: unknown }> = [], asks: string[] = [];
  const workerProcess = Object.create(realProcess);
  let ticketNo = 0;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, fn: (message: unknown) => Promise<void>) => { listeners.set(event, fn); return workerProcess; } },
    send: { value: (message: { type: string; purpose?: string; ceiling?: number }, cb?: (error: Error | null) => void) => {
      sent.push(message);
      if (message.type === "wal-drain") setTimeout(() => void listeners.get("message")!({ type: "wal-drain-ack", requestId: (message as { requestId?: number }).requestId }), 1);
      if (message.type === "bg-grant-request") {
        // the controller's answer: a ticket of the asked purpose and size, a moment later (never inline: it crosses the channel)
        const purpose = String(message.purpose ?? "bg"), bytes = Number(message.ceiling);
        asks.push(purpose);
        setTimeout(() => void listeners.get("message")!({ type: "bg-grant", ticket: { id: `t${++ticketNo}`, bytes, expiresAt: Date.now() + 60_000, purpose } }), 5);
      }
      cb?.(null); return true;
    } },
    exit: { value: vi.fn() }, resourceUsage: { value: () => realProcess.resourceUsage() },
  });
  vi.stubGlobal("process", workerProcess);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await import("./worker.ts");
  const emit = (message: unknown) => listeners.get("message")!(message);
  await emit({ type: "init", indexPath: "/unused/index", authorityPath: "/unused/authority", modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
  await vi.advanceTimersByTimeAsync(0);
  const acks = (requestId: string) => sent.filter(m => m.type === "index-result" && m.requestId === requestId);
  const end = async () => { await listeners.get("disconnect")?.(undefined); vi.clearAllTimers(); errors.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.resetModules(); };
  return { emit, sent, asks, acks, end };
}

// one row per batch kind the loop sends its refusal step for (N = 1 and N = 16, the controller's batch size)
for (const row of [
  { name: "an owner deletion's batch, 1 record", records: [deleted("d1")], purpose: "owner-delete" },
  { name: "an owner deletion's batch, 16 records", records: Array.from({ length: 16 }, (_, n) => deleted(`d${n}`)), purpose: "owner-delete" },
  { name: "an owner deletion's batch whose write is put off by a throw", records: [deleted("d1")], purpose: "owner-delete", throwOnWrite: true },
  { name: "a background batch, 16 records", records: Array.from({ length: 16 }, (_, n) => live(`r${n}`)), purpose: "bg" },
]) {
  it(`W-BATCH-PURPOSE-1025 ${row.name}: refused for the log's owed check, it is written once the check's grant arrives, never asked for again and again`, async () => {
    const h = await helper({ throwOnWrite: row.throwOnWrite });
    try {
      await h.emit({ type: "index", requestId: "batch-1", records: row.records });
      // 2 s = 40 of the loop's 50 ms polls; the check and the write need one grant each
      await vi.advanceTimersByTimeAsync(2_000);
      expect({ copied: state.copies, written: state.writes, acknowledged: h.acks("batch-1").length }, `asks=${h.asks.length}`).toEqual({ copied: 1, written: 1, acknowledged: 1 });
      expect(h.asks.length, "one grant for the check, one for the write: no ask is made for a ticket that is then returned unused").toBeLessThanOrEqual(2);
      expect([...new Set(h.asks)], "every grant of the batch's work is asked under the batch's own purpose").toEqual([row.purpose]);
      expect(state.applied).toEqual(row.records.map(r => r.id));
    } finally { await h.end(); }
  });
}

it("W-BATCH-PURPOSE-1025 the purpose ends with the batch: a background batch after an owner deletion's asks as background", async () => {
  const h = await helper();
  try {
    await h.emit({ type: "index", requestId: "batch-1", records: [deleted("d1")] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.acks("batch-1").length).toBe(1);
    const before = h.asks.length;
    state.owed = true;
    await h.emit({ type: "index", requestId: "batch-2", records: [live("r1")] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect({ acknowledged: h.acks("batch-2").length, asked: [...new Set(h.asks.slice(before))] }).toEqual({ acknowledged: 1, asked: ["bg"] });
  } finally { await h.end(); }
});

it("W-BATCH-PURPOSE-1025 the purpose is returned with the write: the check an owner deletion's write leaves is asked as background, as before", async () => {
  const h = await helper({ checkAfterWrite: true });
  try {
    await h.emit({ type: "index", requestId: "batch-1", records: [deleted("d1")] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect({ acknowledged: h.acks("batch-1").length, copied: state.copies, asked: h.asks }).toEqual({ acknowledged: 1, copied: 2, asked: ["owner-delete", "owner-delete", "bg"] });
  } finally { await h.end(); }
});

// guards of what the fix must NOT widen (green on the base too): only the owed check keeps an owner deletion's purpose
it("W-BATCH-PURPOSE-1025 a controller hold (merge floor) on an owner deletion's batch: the check before its acknowledgement is asked as background", async () => {
  const h = await helper({ firstReason: "merge-floor" });
  try {
    await h.emit({ type: "index", requestId: "batch-1", records: [deleted("d1")] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect({ acknowledged: h.acks("batch-1").map(m => m.failed), copied: state.copies, written: state.writes, asked: h.asks }).toEqual({ acknowledged: ["merge-floor"], copied: 1, written: 0, asked: ["bg"] });
  } finally { await h.end(); }
});

it("W-BATCH-PURPOSE-1025 a drain refusal on an owner deletion's batch: the drain's seal is asked as background, the write as the owner's deletion", async () => {
  const h = await helper({ firstReason: "drain", owed: false });
  try {
    await h.emit({ type: "index", requestId: "batch-1", records: [deleted("d1")] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect({ acknowledged: h.acks("batch-1").length, sealed: state.seals, written: state.writes, asked: h.asks }).toEqual({ acknowledged: 1, sealed: 1, written: 1, asked: ["bg", "owner-delete"] });
  } finally { await h.end(); }
});

it("W-BATCH-PURPOSE-1025 a write put off with no check owed: the maintenance step after it runs as background, never as the owner's deletion", async () => {
  const h = await helper({ owed: false });
  try {
    await h.emit({ type: "index", requestId: "batch-1", records: [deleted("d1")] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect({ acknowledged: h.acks("batch-1").length, written: state.writes, asked: h.asks, stepsWithNoCheckOwed: [...new Set(state.idleSteps)] }).toEqual({ acknowledged: 1, written: 1, asked: ["owner-delete"], stepsWithNoCheckOwed: ["bg"] });
  } finally { await h.end(); }
});
