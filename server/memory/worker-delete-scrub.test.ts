// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { put, testExitThrows } from "./testing/open-index.ts";
import { afterEach, expect, it, vi } from "vitest";
import { holdingApart } from "../testing/read-apart.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { removeTempDirSync } from "../testing/cleanup.ts";

const state = vi.hoisted(() => ({ deferError: undefined as Error | undefined, deferred: false, scrubbed: false, pending: false, blocked: true, attempts: [] as number[], throws: false, calls: [] as string[], indexFactory: null as null | ((path: string, opts?: unknown) => unknown) }));
vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class {
  identity = "fixture";
  embed(texts: string[]) { return Promise.resolve(texts.map(() => [1])); }
} }));
vi.mock("./index.ts", () => ({ MemoryIndex: { async create(path: string) {
  if (state.indexFactory) return state.indexFactory(path);
  return {
    rebuilt: false,
    resetDone() { return null; },
    stopInfo() { return null; },
    async applyBatch(records: Array<{deleted:boolean;rolled?:boolean}>) { this.upsert(records); return { status: "done" as const }; },
    prepareModel() {},
    upsert(records: Array<{deleted:boolean;rolled?:boolean}>) { state.calls.push("remove"); if(records.some(row=>row.deleted&&!row.rolled))state.pending=true; },
    vector() {},
    deletionScrubPending() { return state.pending; },
    get scrubBlocked() { return state.blocked; },
    scrubDeleted() { state.calls.push("scrub"); state.attempts.push(Date.now()); if (state.deferred) throw state.deferError; if (state.throws) throw new Error("fixture scrub failure"); if(state.scrubbed)state.pending=false; return state.scrubbed; },
    purgeRolledCheckpoints() { return { removed: 0, examined: 0, merged: false, done: true }; },
    maintenanceOwed() { return false; },
    purgeRecords() {},
    close() {},
  };
} } }));
vi.mock("./eligibility.ts", () => ({ MemoryEligibility: class { pipRecordIds() { return []; } warm() {} close() {} } }));

type Reply = { type: string; requestId?: string; scrubOwed?: boolean; records?: Array<{ id: string; deleted: boolean }> };
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); });

async function fixture(options: { indexPath: string; indexFactory: (path: string, opts?: unknown) => unknown } | undefined = undefined) {
  vi.resetModules(); state.deferred = false; state.scrubbed = false; state.throws = false; state.pending = false; state.blocked = true; state.attempts.length = 0; state.calls.length = 0;
  state.indexFactory = options?.indexFactory ?? null;
  state.deferError = new (await import("../bg-admission.ts")).BgDeferred(5000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const realProcess = process, listeners = new Map<string, (message: unknown) => void>(), sent: Reply[] = [];
  const workerProcess = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, listener: (message: unknown) => void) => { listeners.set(event, listener); return workerProcess; } },
    send: { value: (message: Reply, cb?: (e: Error | null) => void) => { if (typeof cb === "function") cb(null); if (message.type !== "io") state.calls.push(message.type); /* io is write telemetry, not part of the order under test */ sent.push(message); return true; } },
    resourceUsage: { value: () => realProcess.resourceUsage() },
  });
  vi.stubGlobal("process", workerProcess);
  await import("./worker.ts");
  const emit = listeners.get("message")!;
  await emit({ type: "init", indexPath: options?.indexPath ?? "/unused/index", authorityPath: "/unused/authority", modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
  state.calls.length = 0;
  return { emit, sent };
}
const row = (id: string, extra: object = {}) => ({ id, version: 1, scopeId: "scope", text: "", deleted: true, ...extra });

// MEMDEL-SIMPLIFY-109: a batch is acknowledged as soon as its rows are written or removed. An owner forget's physical scrub is the
// index's own durable debt (written with the removal) and is drained by the helper's scrub timer, apart from every batch.
it("acknowledges every row at once, an owner forget included, and drains its scrub on the timer", async () => {
  const { emit, sent } = await fixture();
  state.blocked = false; state.scrubbed = false;
  emit({ type: "index", requestId: "batch", records: [row("gone"), row("rolled", { rolled: true }), row("live", { deleted: false, text: "retained" })] });
  await vi.advanceTimersByTimeAsync(1);
  const result = sent.find(message => message.requestId === "batch")!;
  expect(result.records?.map(record => record.id)).toEqual(["gone", "rolled", "live"]);
  expect(result.scrubOwed).toBe(true);
  expect(state.calls).toEqual(["remove", "index-result"]);
  await vi.advanceTimersByTimeAsync(50);
  expect(state.calls).toEqual(["remove", "index-result", "scrub"]);
  state.scrubbed = true;
  await vi.advanceTimersByTimeAsync(50);
  expect(state.calls).toEqual(["remove", "index-result", "scrub", "scrub", "scrub-done"]);
});

it("ordinary checkpoint rollover retains stepped maintenance without an owner-deletion scrub", async () => {
  const { emit, sent } = await fixture();
  emit({ type: "index", requestId: "roll", records: [row("rolled", { rolled: true })] });
  await vi.advanceTimersByTimeAsync(1000);
  expect(sent.find(message => message.requestId === "roll")).toMatchObject({ scrubOwed: false, records: [{ id: "rolled" }] });
  expect(state.calls).toEqual(["remove", "index-result"]);
});

it("a blocked or failing scrub backs off 1 s doubling to one minute while captures and index batches keep running", async () => {
  const {emit,sent}=await fixture();
  vi.spyOn(console,"error").mockImplementation(()=>{});
  emit({type:"index",requestId:"forget",records:[row("gone")]});
  await vi.advanceTimersByTimeAsync(60);
  expect(state.attempts).toHaveLength(1);
  state.throws=true;
  for(let n=0;n<3;n++){
    emit({type:"index",requestId:`live-${n}`,records:[row(`live-${n}`,{deleted:false,text:"retained capture"})]});
    await vi.advanceTimersByTimeAsync(250);
  }
  emit({id:"capture-other-chat",sourceId:"fixture-source",revision:1,leaseGeneration:1,policyRevision:0,deletionEpoch:0,
    scopeId:"another-chat",stage:"capture",kind:"text",speaker:"owner",outcome:"recorded",cursor:0,totalBytes:8,text:"retained"});
  await vi.advanceTimersByTimeAsync(10);
  await vi.waitFor(()=>expect(sent.some(message=>message.type==='result')).toBe(true));
  expect(sent.filter(message=>message.requestId?.startsWith("live-")).every(message=>message.records?.length===1)).toBe(true);
  await vi.advanceTimersByTimeAsync(200_000);
  // the first attempt found the scrub blocked and returned; the thrown ones after it back off on the worker tick (50 ms granularity)
  const gaps=state.attempts.slice(1).map((at,n)=>Math.round((at-state.attempts[n]!)/100)*100);
  expect(gaps.slice(0,7)).toEqual([1000,2000,4000,8000,16000,32000,60000]);
  expect(state.pending).toBe(true);
  // The idle retry finishes without requiring another forget batch.
  state.throws=false;state.scrubbed=true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(state.pending).toBe(false);
  expect(sent.some(message=>message.type==='scrub-done')).toBe(true);
});

it("the real worker acknowledges a forget at once and its scrub timer erases database, WAL and SHM bytes once a reader lets go", async () => {
  testExitThrows();
  const { MemoryIndex } = await vi.importActual<typeof import("./index.ts")>("./index.ts");
  const root = mkdtempSync(join(tmpdir(), "worker-delete-scrub-")), path = join(root, "index.db");
  let index: InstanceType<typeof MemoryIndex> | undefined, reader: DatabaseSync | undefined;
  const marker = "orchidworkerfixture";
  const copies = () => [path, `${path}-wal`, `${path}-shm`].map(file => ({ file, found: holdingApart([file], marker).length > 0 }));
  try {
    const { emit, sent } = await fixture({ indexPath: path, indexFactory: async file => (index = await MemoryIndex.create(file, { charge: async () => true })) });
    expect(sent.find(message => message.type === "initialised")?.scrubOwed).toBe(false);
    emit({ type: "index", requestId: "seed", records: [row("gone", { deleted: false, text: marker }), row("kept", { deleted: false, text: "retained fixture" })] });
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.find(message => message.requestId === "seed")?.records).toHaveLength(2);
    expect(copies().some(copy => copy.found)).toBe(true);
    reader = new DatabaseSync(path); reader.exec("BEGIN"); reader.prepare("SELECT text FROM entries").all();
    emit({ type: "index", requestId: "forget", records: [row("gone")] });
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.find(message => message.requestId === "forget")).toMatchObject({ scrubOwed: true, records: [{ id: "gone", version: 1, deleted: true }] });
    // The pinned reader holds the checkpoint: the debt stays and retries; other batches are acknowledged meanwhile.
    await vi.advanceTimersByTimeAsync(5000);
    emit({type:"index",requestId:"retained-while-blocked",records:[row("other-live",{deleted:false,text:"other retained capture"})]});
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.find(message=>message.requestId==='retained-while-blocked')?.records).toHaveLength(1);
    expect(index!.deletionScrubPending()).toBe(true);
    expect(sent.some(message => message.type === "scrub-done")).toBe(false);
    reader.exec("COMMIT"); reader.close(); reader = undefined;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(index!.deletionScrubPending()).toBe(false);
    expect(sent.some(message => message.type === "scrub-done")).toBe(true);
    // The writer remains open so last-close checkpointing cannot hide a missed scrub.
    for (const copy of copies()) expect(copy.found, copy.file).toBe(false);
    expect(index!.search("retained", [{ id: "kept", version: 1 }], null, "unused").hits.map(hit => hit.id)).toEqual(["kept"]);
  } finally {
    vi.clearAllTimers(); reader?.close(); index?.close(); removeTempDirSync(root);
  }
});

it("boot resumes durable merge debt without a projection batch and scrubs raw bytes", async () => {
  testExitThrows();
  const {MemoryIndex}=await vi.importActual<typeof import("./index.ts")>("./index.ts");
  const root=mkdtempSync(join(tmpdir(),"worker-scrub-boot-")),path=join(root,"index.db"),marker="orchidworkerbootfixture";
  let index:InstanceType<typeof MemoryIndex>|undefined;
  try{
    const seed=await MemoryIndex.create(path, { charge: async () => true });
    await put(seed, [row("gone",{deleted:false,text:marker})]);
    await put(seed, [row("gone")]);
    expect(seed.deletionScrubPending()).toBe(true);
    await seed.prepareExit();
    seed.close();
    const {sent}=await fixture({indexPath:path,indexFactory:async file=>(index=await MemoryIndex.create(file, { charge: async () => true }))});
    expect(sent.find(message=>message.type==='initialised')?.scrubOwed).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent.some(message=>message.type==='scrub-done')).toBe(true);
    expect(index!.deletionScrubPending()).toBe(false);
    expect(sent.some(message=>message.type==='index-result')).toBe(false);
    for(const file of [path,`${path}-wal`,`${path}-shm`]){
      expect(holdingApart([file],marker),file).toEqual([]);
    }
  }finally{vi.clearAllTimers();index?.close();removeTempDirSync(root);}
});

it("BG admission deferral does not spend scrub lock backoff and a delivered grant wakes the debt", async () => {
  const { emit, sent } = await fixture();
  state.deferred = true;
  emit({ type: "index", requestId: "deferred-forget", records: [row("gone")] });
  await vi.advanceTimersByTimeAsync(60);
  expect(state.attempts).toHaveLength(1);
  state.deferred = false; state.blocked = false; state.scrubbed = true;
  await emit({ type: "bg-grant", ticket: { id: "scrub-permit", bytes: 4096, expiresAt: Date.now() + 60000 } });
  await vi.advanceTimersByTimeAsync(60);
  expect(state.pending).toBe(false);
  expect(sent.some(message => message.type === "scrub-done")).toBe(true);
});

it("repeated BG deferrals retain their admission deadline without exponential lock backoff", async () => {
  const { emit } = await fixture();
  state.deferred = true;
  emit({ type: "index", requestId: "budget-forget", records: [row("gone")] });
  await vi.advanceTimersByTimeAsync(15060);
  expect(state.attempts.slice(1).map((at, n) => at - state.attempts[n]!)).toEqual([5000, 5000, 5000]);
});

it("a denied scrub grant replaces the provisional retry with the parent's admission deadline", async () => {
  const { emit } = await fixture();
  state.deferred = true;
  emit({ type: "index", requestId: "denied-forget", records: [row("gone")] });
  await vi.advanceTimersByTimeAsync(60);
  state.deferred = false; state.blocked = false; state.scrubbed = true;
  await emit({ type: "bg-grant", ticket: null, retryInMs: 200 });
  await vi.advanceTimersByTimeAsync(199);
  expect(state.pending).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.pending).toBe(false);
});

it("PROJECTDELETEWRITES keeps a large deletion scrub under the minute budget and resumes it on restart", async () => {
  testExitThrows();
  const { MemoryIndex } = await vi.importActual<typeof import("./index.ts")>("./index.ts");
  const { IO_BUDGET_BYTES_PER_MINUTE } = await import("../io-budget.ts");
  const root = mkdtempSync(join(tmpdir(), "worker-scrub-")), path = join(root, "index.db");
  const marker = "orchiddeletedproject";
  let index: InstanceType<typeof MemoryIndex> | undefined;
  try {
    index = await MemoryIndex.create(path, { charge: async () => true });
    const db = (index as unknown as { db: DatabaseSync }).db;
    await put(index, [row("gone", { deleted: false, text: marker }), row("1", { deleted: false, text: "term0record1" })]);
    // Seed large FTS segments directly so the measured work is the scrub, not the projection feed.
    const add = db.prepare("INSERT INTO lexical VALUES(?,1,?)");
    for (let batch = 0; batch < 12; batch++) {
      db.exec("BEGIN");
      for (let n = 0; n < 2000; n++) {
        const id = batch * 2000 + n + 2;
        add.run(String(id), Array.from({ length: 240 }, (_, term) => (term * 50000 + id).toString(36)).join(" "));
      }
      db.exec("COMMIT");
      await index.sealAndTruncate();
    }
    await index.prepareExit();
    index.close();
    const boot = () => fixture({ indexPath: path, indexFactory: async file => (index = await MemoryIndex.create(file, { charge: async () => true })) });
    const { emit, sent } = await boot();
    emit({ type: "index", requestId: "remove", records: [row("gone")] });
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.find(m => m.requestId === "remove")?.scrubOwed).toBe(true);
    const minute = async () => {
      const start = index!.ioBytes(), blocks = process.resourceUsage().fsWrite;
      await vi.advanceTimersByTimeAsync(60_000);
      const bytes = index!.ioBytes() - start;
      const written = (process.resourceUsage().fsWrite - blocks) * 512;
      console.log("PROJECTDELETEWRITES WAL bytes", bytes, "OS bytes", written);
      expect(bytes).toBeGreaterThan(0);
      expect(Math.max(bytes, written)).toBeLessThanOrEqual(IO_BUDGET_BYTES_PER_MINUTE);
    };
    await minute();
    expect(index.deletionScrubPending()).toBe(true);
    vi.clearAllTimers();
    await index.prepareExit();
    index.close();
    const resumed = await boot();
    expect(resumed.sent.find(m => m.type === "initialised")?.scrubOwed).toBe(true);
    for (let n = 0; n < 20 && index.deletionScrubPending(); n++) await minute();
    expect(resumed.sent.some(m => m.type === "scrub-done")).toBe(true);
    for (const file of [path, `${path}-wal`, `${path}-shm`]) expect(holdingApart([file], marker)).toEqual([]);
    expect(index.search("term0record1", [{ id: "1", version: 1 }], null, "unused").hits).toHaveLength(1);
  } finally { vi.clearAllTimers(); index?.close(); removeTempDirSync(root); }
});
