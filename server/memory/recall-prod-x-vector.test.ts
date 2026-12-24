// Worker recovery owner: recall-prod-x; admission owner: scperf-p1; release owner: MAIN.
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ pinned: true, grant: false, debt: false, seals: 0, embeds: 0, vectors: [] as number[][] }));
vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class {
  identity = "fixture"; backend = "native";
  async embed(texts: string[]) { state.embeds++; return texts.map(() => [1]); }
} }));
vi.mock("./eligibility.ts", () => ({ MemoryEligibility: class { pipRecordIds() { return []; } warm() {} close() {} } }));
vi.mock("node:sqlite", () => ({ DatabaseSync: class { exec() {} prepare() { return { get: () => ({ ready: 1 }) }; } close() {} } }));
vi.mock("./index.ts", async () => {
  const { BgDeferred } = await import("../bg-admission.ts");
  return { MemoryIndex: class {
    static async create() { return new this(); }
    rebuilt = false;
    prepareModel() {} purgeRecords() {} close() {} tick() {}
    purgeRolledCheckpoints() { return { done: true }; }
    maintenanceOwed() { return false; }
    writerCheckOwed() { return state.debt; }
    stopInfo() { return null; } resetDone() { return null; } ageFillOwed() { return false; }
    async applyBatch() { return { status: "done" }; }
    async maintenanceStep() {
      state.seals++;
      if (!state.grant) throw new BgDeferred();
      if (!state.pinned) state.debt = false;
      return { ran: null };
    }
    async vectors(_records: unknown, _model: string, values: number[][]) {
      // The batched vector transaction owns a check until the reader releases its WAL snapshot.
      state.vectors.push(...values);
      state.debt = true;
    }
  } };
});

it("acknowledges the checked vector batch after the pinned WAL reader releases, with one computation and write", async () => {
  vi.resetModules(); vi.useFakeTimers();
  Object.assign(state, { pinned: true, grant: false, debt: false, seals: 0, embeds: 0, vectors: [] });
  const realProcess = process, listeners = new Map<string, (message: unknown) => Promise<void>>();
  const sent: Array<{ type: string; [key: string]: unknown }> = [];
  const workerProcess = Object.create(realProcess);
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, fn: (message: unknown) => Promise<void>) => { listeners.set(event, fn); return workerProcess; } },
    send: { value: (message: { type: string }, cb?: (error: Error | null) => void) => { sent.push(message); cb?.(null); return true; } },
    exit: { value: vi.fn() }, resourceUsage: { value: () => realProcess.resourceUsage() },
  });
  vi.stubGlobal("process", workerProcess);
  try {
    await import("./worker.ts");
    const emit = (message: unknown) => listeners.get("message")!(message);
    await emit({ type: "init", indexPath: "/unused/index", authorityPath: "/unused/authority", modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
    await vi.advanceTimersByTimeAsync(0);
    await emit({ type: "index", requestId: "recovery", records: [{ id: "record", version: 1, scopeId: "scope", text: "fixture", deleted: false, archived: false }] });
    await vi.advanceTimersByTimeAsync(200);
    // MAIN :25310, 26ff1f8d1c: one batch vector write now waits for its own outstanding check.
    expect(state.seals).toBeGreaterThan(0);
    expect(state.embeds).toBe(1);
    expect(state.vectors).toEqual([[1]]);
    expect(sent.some(message => message.type === "index-result")).toBe(false);
    state.grant = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(sent.some(message => message.type === "index-result")).toBe(false);
    state.pinned = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(sent.filter(message => message.type === "index-result")).toEqual([expect.objectContaining({ requestId: "recovery", embeddingStatus: "indexed", records: [{ id: "record", version: 1, deleted: false }] })]);
    expect(state.embeds).toBe(1);
    expect(state.vectors).toEqual([[1]]);
  } finally {
    await listeners.get("disconnect")?.(undefined);
    vi.clearAllTimers(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.resetModules();
  }
});
