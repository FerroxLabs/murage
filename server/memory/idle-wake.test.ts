// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import type { Message } from "../store.ts";
import { captureMessage, captureSource } from "./capture.ts";
import { checkpointDebtCount } from "./checkpoint-debt.ts";
import * as jobs from "./jobs.ts";
import { setMemoryMode } from "./repository.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { MEMORY_IDLE_SWEEP_MS, MEMORY_WORKER_INIT_MS, MemoryWorkerController } from "./worker-controller.ts";
import { queryClockMs, type MemorySearchInput } from "./worker-protocol.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

vi.mock("node:child_process",async importOriginal=>({...await importOriginal<typeof import("node:child_process")>(),fork:vi.fn()}));
vi.mock("./jobs.ts",async importOriginal=>{
  const actual=await importOriginal<typeof import("./jobs.ts")>();
  return {...actual,claimMemoryJob:vi.fn(actual.claimMemoryJob)};
});
class Helper extends EventEmitter {
  send=vi.fn((message:{type?:string;requestId?:string})=>{
    if(message.type==="init")setTimeout(()=>this.emit("message",{type:"initialised"}),0);
    return true;
  });
  kill=vi.fn(()=>{this.emit("exit",0);return true;});
  disconnect(){this.emit("exit",0);}
}
let helper:Helper;
let controller:MemoryWorkerController;
const input:MemorySearchInput={query:"notebook",scopeIds:[],policyRevision:0,deletionEpoch:0,historical:false,cursor:"",limit:10,semantic:false};
function enqueue(id="source"){
  captureSource(database(),{id,threadId:"thread",kind:"text",speaker:"owner",outcome:"recorded",text:"A notebook remembers the owner's context"});
}
beforeEach(()=>{
  closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});
  vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-03T00:00:00Z"));
  setMemoryMode("capture");
  helper=new Helper();
  vi.mocked(fork).mockImplementation(()=>{
    setTimeout(()=>helper.emit("message",{type:"ready"}),0);
    return helper as unknown as ReturnType<typeof fork>;
  });
  controller=new MemoryWorkerController();
});
afterEach(async()=>{
  try {
    const stopped=controller.stop();
    // Disconnect emits exit synchronously. A registered listener releases the child on the frozen clock.
    expect(Reflect.get(controller,"child")).toBeNull();
    await stopped;
  } finally {
    closeDatabase();vi.useRealTimers();vi.restoreAllMocks();vi.clearAllMocks();
  }
});

it("idle controller wakes at most once per 30 s",async()=>{
  const reads=vi.spyOn(database(),"prepare");
  const idle=vi.fn(async()=>false);
  controller=new MemoryWorkerController({onIdleConsolidation:idle});
  controller.start();
  await vi.advanceTimersByTimeAsync(60*60*1000);
  expect(MEMORY_IDLE_SWEEP_MS).toBe(30_000);
  expect(controller.wakeCount).toBeGreaterThan(0);
  expect(controller.wakeCount).toBeLessThanOrEqual(121);  // 120 idle sweeps, plus the one startup step of the settle sweep (claim-settle.ts)
  expect(fork).not.toHaveBeenCalled();
  expect(jobs.claimMemoryJob).not.toHaveBeenCalled();
  // The one-second consolidation deadline may skip a wake that lands inside it (never more than one here).
  expect(idle.mock.calls.length).toBeLessThanOrEqual(controller.wakeCount);
  expect(idle.mock.calls.length).toBeGreaterThanOrEqual(controller.wakeCount-2);  // the startup step of the settle sweep is one more wake inside the deadline
  expect(reads.mock.calls.filter(([sql])=>/FROM memory_jobs/.test(sql)).length).toBeLessThanOrEqual(250);  // two index reads per wake (the idle probe, the next due time), 121 wakes with the settle sweep's startup step
});

it("queued work wakes promptly",async()=>{
  controller.start();await vi.advanceTimersByTimeAsync(1000);
  expect(fork).not.toHaveBeenCalled();
  enqueue();enqueue("second");
  await vi.advanceTimersByTimeAsync(1000);
  expect(fork).toHaveBeenCalledTimes(1);
  expect(database().prepare("SELECT status FROM memory_jobs WHERE source_id='source'").get()?.status).toBe("leased");
  expect(jobs.claimMemoryJob).toHaveBeenCalledTimes(1);
  const wakes=controller.wakeCount;
  for(let n=0;n<10;n++)database().prepare("UPDATE memory_jobs SET lease_until=lease_until+1 WHERE status='leased'").run();
  await vi.advanceTimersByTimeAsync(1000);
  expect(controller.wakeCount).toBe(wakes);
});

it("a query spawns the helper",async()=>{
  controller.start();await vi.advanceTimersByTimeAsync(1000);
  expect(fork).not.toHaveBeenCalled();
  const result=controller.search(input,new AbortController().signal);
  expect(fork).toHaveBeenCalledTimes(1);
  expect(helper.send.mock.calls.some(([message])=>message.type==="query")).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  const query=helper.send.mock.calls.map(([message])=>message).find(message=>message.type==="query") as {requestId:string}|undefined;
  expect(query).toBeDefined();
  const hits=[{id:"record",version:1,score:1}];
  const receivedAt=queryClockMs();
  helper.emit("message",{type:"query-result",requestId:query!.requestId,result:{hits,vectorRows:0}});
  await expect(result).resolves.toEqual({hits,vectorRows:0,sentAtMs:receivedAt});
  await controller.stop();
  await expect(controller.search(input,new AbortController().signal)).rejects.toThrow("MEMORY_WORKER_NOT_READY");
});

// q1026-kill-helperskips (M3): the 64-query cap is gone (the 65th waiting query is kept, kill-helperskips-1026.test.ts W-M3-NOCAP);
// waiting queries are bounded by their callers' cancellation alone.
it("bounds waiting queries by cancellation",async()=>{
  vi.mocked(fork).mockReturnValue(helper as unknown as ReturnType<typeof fork>);
  const cancelled=new AbortController();cancelled.abort();
  await expect(controller.search(input,cancelled.signal)).rejects.toThrow("MEMORY_QUERY_CANCELLED");
  expect(fork).not.toHaveBeenCalled();
  const aborts=Array.from({length:65},()=>new AbortController());
  const pending=aborts.map(abort=>controller.search(input,abort.signal).catch(error=>error.message));
  expect(fork).toHaveBeenCalledTimes(1);
  for(const abort of aborts)abort.abort();
  expect(await Promise.all(pending)).toEqual(Array(65).fill("MEMORY_QUERY_DEADLINE"));
  helper.emit("message",{type:"initialised"});
  expect(helper.send.mock.calls.some(([message])=>message.type==="query")).toBe(false);
});

// C6 (releaseDeadProcessLeases in jobs.ts): a lease a previous process held is released at start, not after its lease_until.
it("lease recovery: a previous process's lease is released at start and the job is claimed at once",async()=>{
  enqueue();
  database().prepare("UPDATE memory_jobs SET status='leased',lease_owner='previous',lease_until=?").run(Date.now()+30_000);
  controller.start();
  await vi.advanceTimersByTimeAsync(2000);
  // released (generation 1) and claimed again by this process (generation 2), 28 s before the dead lease would have expired
  expect(database().prepare("SELECT status,lease_owner,lease_generation FROM memory_jobs").get()).toMatchObject({status:"leased",lease_generation:2});
  expect(database().prepare("SELECT lease_owner FROM memory_jobs").get()?.lease_owner).not.toBe("previous");
  expect(fork).toHaveBeenCalledTimes(1);
});

it("future retries become due without another write",async()=>{
  enqueue();database().prepare("UPDATE memory_jobs SET status='deferred',retry_at=?").run(Date.now()+5000);
  controller.start();await vi.advanceTimersByTimeAsync(4000);expect(fork).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(database().prepare("SELECT status FROM memory_jobs").get()?.status).toBe("leased");
});

it("idle consolidation drains once at a time and backs off when empty",async()=>{
  let release!:(worked:boolean)=>void;
  const idle=vi.fn(()=>new Promise<boolean>(resolve=>{release=resolve;}));
  controller=new MemoryWorkerController({onIdleConsolidation:idle});controller.start();controller.wake();
  await vi.advanceTimersByTimeAsync(1);expect(idle).toHaveBeenCalledTimes(1);
  controller.wake();await vi.advanceTimersByTimeAsync(1);expect(idle).toHaveBeenCalledTimes(1);
  release(true);await vi.advanceTimersByTimeAsync(1000);expect(idle).toHaveBeenCalledTimes(2);
  release(false);await vi.advanceTimersByTimeAsync(1000);expect(idle).toHaveBeenCalledTimes(2);
  expect(fork).not.toHaveBeenCalled();
});

it("an arrival inside the one-second consolidation deadline is looked at when it passes, not at the idle sweep",async()=>{
  const idle=vi.fn(async()=>false);
  controller=new MemoryWorkerController({onIdleConsolidation:idle});controller.start();controller.wake();
  await vi.advanceTimersByTimeAsync(1);expect(idle).toHaveBeenCalledTimes(1);
  // A review becomes runnable 100 ms after an empty pass: the wake lands inside the deadline.
  await vi.advanceTimersByTimeAsync(99);controller.wake();
  await vi.advanceTimersByTimeAsync(950);expect(idle).toHaveBeenCalledTimes(2);
  // Owed once: no further pass without another arrival before the sweep.
  await vi.advanceTimersByTimeAsync(5000);expect(idle).toHaveBeenCalledTimes(2);
});

it("a derived completion during indexing keeps the consolidation deadline owed", async () => {
  const idle = vi.fn(async () => false);
  controller = new MemoryWorkerController({ onIdleConsolidation: idle, onCompletedSource: async () => {} });
  controller.start(); controller.wake();
  await vi.advanceTimersByTimeAsync(1);
  expect(idle).toHaveBeenCalledTimes(1);
  // An empty scan just ran. Indexing remains in flight while a captured
  // source's derived work finishes (for example, an extractor-busy deferral).
  const query = new AbortController();
  const result = controller.search(input, query.signal);
  query.abort();
  await expect(result).rejects.toThrow("MEMORY_QUERY_DEADLINE");
  await vi.advanceTimersByTimeAsync(2);
  const live = controller as unknown as { indexing: boolean; indexRequestId: string };
  live.indexing = true; live.indexRequestId = "fixture-index";
  await vi.advanceTimersByTimeAsync(97);
  controller.completedSource("captured");
  await vi.advanceTimersByTimeAsync(1);
  helper.emit("message", { type: "index-result", requestId: "fixture-index", records: [], embeddingStatus: "unavailable" });
  await vi.advanceTimersByTimeAsync(950);
  expect(idle).toHaveBeenCalledTimes(2); // the one-second deadline, not the 30-second idle sweep
  await vi.advanceTimersByTimeAsync(5000);
  expect(idle).toHaveBeenCalledTimes(2);
});

// q1025-int Q13 (REPRO :13497): a capture's completed-source run that the pacing gate refused before its claim wrote anything
// (BG_DEFERRED, no intent row) left nothing any poll could find, so that source was never learned. It is run again on a later tick.
it("a helper that fails or hangs during initialisation is replaced, so queued work still runs",async()=>{
  const helpers:Helper[]=[];
  const modes=["error","hang","ok"];
  vi.mocked(fork).mockImplementation(()=>{
    const mode=modes[helpers.length]??"ok",next=new Helper();
    next.send=vi.fn((message:{type?:string})=>{
      if(message.type==="init"&&mode==="error")setTimeout(()=>next.emit("message",{type:"error",reason:"INVALID_MEMORY_WORK"}),0);
      if(message.type==="init"&&mode==="ok")setTimeout(()=>next.emit("message",{type:"initialised"}),0);
      return true;
    });
    helpers.push(next);helper=next;
    setTimeout(()=>next.emit("message",{type:"ready"}),0);
    return next as unknown as ReturnType<typeof fork>;
  });
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(helpers).toHaveLength(1);
  expect(helpers[0].kill).toHaveBeenCalled();
  expect(controller.error).toBe("MEMORY_WORKER_START_FAILED");
  // The first respawn waits out a 30 s backoff, seen by the next sweep.
  await vi.advanceTimersByTimeAsync(2*MEMORY_IDLE_SWEEP_MS+10);
  expect(helpers).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(3*60_000);
  expect(helpers[1].kill).toHaveBeenCalled();
  expect(controller.error).toBe("MEMORY_WORKER_INIT_TIMEOUT");
  await vi.advanceTimersByTimeAsync(5*60_000);
  // This helper never answers work, so later lease timeouts replace it again.
  expect(helpers.length).toBeGreaterThanOrEqual(3);
  expect(jobs.claimMemoryJob).toHaveBeenCalled();
  expect(helpers[2].send).toHaveBeenCalledWith(expect.objectContaining({id:expect.any(String)}));
});

// Complete the early capture so only the init deadline can end this ready helper.
it("a helper that says ready and then hangs in initialisation is killed at the init deadline and replaced, so queued work still runs",async()=>{
  const helpers:Helper[]=[];
  vi.mocked(fork).mockImplementation(()=>{
    const hang=helpers.length===0,next=new Helper();
    next.send=vi.fn((message:{type?:string;id?:string;leaseGeneration?:number;totalBytes?:number;text?:string})=>{
      if(message.type==="init"&&!hang)setTimeout(()=>next.emit("message",{type:"initialised"}),0);
      if(hang&&typeof message.id==="string"&&typeof message.text==="string"){
        const{id,leaseGeneration,totalBytes,text}=message;
        setTimeout(()=>next.emit("message",{type:"result",result:{id,leaseGeneration,status:"complete",nextCursor:totalBytes,chunks:[{text,startByte:0,endByte:Buffer.byteLength(text)}]}}),0);
      }
      return true;
    });
    helpers.push(next);helper=next;
    setTimeout(()=>next.emit("message",{type:"ready"}),0);
    return next as unknown as ReturnType<typeof fork>;
  });
  const status=(id:string)=>database().prepare("SELECT status FROM memory_jobs WHERE source_id=?").get(id)?.status;
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(helpers).toHaveLength(1);
  expect(helpers[0].send).toHaveBeenCalledWith(expect.objectContaining({type:"init"}));
  expect(helpers[0].send).toHaveBeenCalledWith(expect.objectContaining({id:expect.any(String)}));
  expect(status("source")).toBe("complete");
  // The bound is the init deadline alone: alive just before it, killed at it (the replacement after the 30 s backoff clears the error).
  await vi.advanceTimersByTimeAsync(MEMORY_WORKER_INIT_MS-1000);
  expect(helpers[0].kill).not.toHaveBeenCalled();
  expect(controller.error).toBeNull();
  await vi.advanceTimersByTimeAsync(2000);
  expect(helpers[0].kill).toHaveBeenCalledTimes(1);
  expect(helpers).toHaveLength(1);
  expect(controller.error).toBe("MEMORY_WORKER_INIT_TIMEOUT");
  // Work queued after the kill runs on the replacement, after the first start backoff.
  enqueue("second");
  await vi.advanceTimersByTimeAsync(2*MEMORY_IDLE_SWEEP_MS+10);
  expect(helpers).toHaveLength(2);
  expect(helpers[1].send).toHaveBeenCalledWith(expect.objectContaining({type:"init"}));
  expect(helpers[1].send).toHaveBeenCalledWith(expect.objectContaining({id:expect.any(String)}));
  expect(status("second")).toBe("leased");
  expect(helpers[1].kill).not.toHaveBeenCalled();
});

it("an init error before the capture lease survives a queued acknowledgement and child exit", async () => {
  const first = helper;
  first.send = vi.fn(message => {
    if (message.type === "init") {
      queueMicrotask(() => first.emit("message", { type: "error", reason: "INVALID_MEMORY_WORK" }));
      setTimeout(() => first.emit("message", { type: "initialised" }), 2);
    }
    return true;
  });
  first.kill.mockImplementation(() => {
    setTimeout(() => first.emit("exit", 1), 5);
    return true;
  });
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(first.kill).toHaveBeenCalledTimes(1);
  expect(controller.status()).toMatchObject({ running: false, ready: false, error: "MEMORY_WORKER_START_FAILED" });
  expect(database().prepare("SELECT status, attempts FROM memory_jobs WHERE source_id='source'").get()).toEqual({ status: "pending", attempts: 0 });
});

it("owner-selected notebook tracking runs on its bounded schedule despite unrelated idle debt, and stops with the controller", async () => {
  const seen: Array<string | undefined> = [];
  controller = new MemoryWorkerController({ onNotebookSync: () => { seen.push(ioBudget.currentSource()); } });
  controller.start();
  await vi.advanceTimersByTimeAsync(20_001);
  expect(seen).toEqual(["owner-notebook", "owner-notebook"]);
  await controller.stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(seen).toHaveLength(2);
});

it("an empty checkpoint walk spends no extra queue probe even when every sweep is idle", async () => {
  vi.spyOn(ioBudget, "admissionIdle").mockReturnValue(true);
  const reads = vi.spyOn(database(), "prepare");
  controller = new MemoryWorkerController({ onIdleConsolidation: async () => false });
  controller.start();
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  expect(controller.wakeCount).toBeGreaterThanOrEqual(120);
  expect(reads.mock.calls.filter(([sql]) => /FROM memory_jobs/.test(sql)).length).toBeLessThanOrEqual(250);
});

it.each([false, true])("idle checkpoint debt rolls only when no capture is waiting (capture waiting %s)", async waiting => {
  vi.spyOn(ioBudget, "admissionIdle").mockReturnValue(true);
  const db = database();
  storeAnchorMessage(db, "thread", "tool", "notes", "bot");
  captureMessage(db, "thread", { at: 1, id: "tool", role: "bot", kind: "activity", turnId: "turn", text: "notes", tool: { name: "read_file", ok: true } } as Message);
  expect(checkpointDebtCount(db)).toBe(1);
  if (waiting) enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(1000);
  if (waiting) expect(db.prepare("SELECT status FROM memory_jobs WHERE source_id='source'").get()?.status).toBe("leased");
  expect(checkpointDebtCount(db)).toBe(waiting ? 1 : 0);
});

it("a capture leased during a hung start is returned with the initialisation timeout visible", async () => {
  helper.send = vi.fn(() => true);
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(database().prepare("SELECT status FROM memory_jobs WHERE source_id='source'").get()?.status).toBe("leased");
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  expect(controller.error).toBe("MEMORY_WORKER_INIT_TIMEOUT");
});

it("a helper that exits with work after initialisation reports a real exit", async () => {
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(database().prepare("SELECT status FROM memory_jobs WHERE source_id='source'").get()?.status).toBe("leased");
  helper.emit("exit", 1);
  expect(controller.error).toBe("MEMORY_WORKER_EXITED");
  expect(database().prepare("SELECT status FROM memory_jobs WHERE source_id='source'").get()?.status).not.toBe("leased");
});

it("a late start keeps the capture timeout distinct and the expired answer cannot displace the next lease", async () => {
  const db = database();
  helper.send = vi.fn(() => true);
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  const lease = () => db.prepare("SELECT id,lease_generation,status FROM memory_jobs WHERE source_id='source'").get()!;
  const first = lease();
  expect(first.status).toBe("leased");
  await vi.advanceTimersByTimeAsync(75_000);
  const error = controller.error;
  helper.emit("message", { type: "initialised" });
  controller.wake();
  await vi.advanceTimersByTimeAsync(100);
  const next = lease();
  helper.emit("message", { type: "result", result: { id: first.id, leaseGeneration: first.lease_generation,
    status: "deferred", nextCursor: 0, chunks: [], reason: "MEMORY_WORKER_BUSY" } });
  await vi.advanceTimersByTimeAsync(100);
  expect({ error, leased: next.status, renewed: Number(next.lease_generation) > Number(first.lease_generation), after: lease() })
    .toEqual({ error: "MEMORY_WORKER_TIMEOUT", leased: "leased", renewed: true, after: next });
});

it("a malformed expired reply leaves the replacement capture leased, renewed and able to publish", async () => {
  const db = database();
  const lease = () => db.prepare("SELECT id,lease_generation,status,lease_until,error FROM memory_jobs WHERE source_id='source'").get()!;
  helper.send = vi.fn(() => true);
  enqueue();
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  const expired = lease();
  expect(expired.status).toBe("leased");
  await vi.advanceTimersByTimeAsync(75_000);
  helper.emit("message", { type: "initialised" });
  controller.wake();
  await vi.advanceTimersByTimeAsync(100);
  const replacement = lease();
  expect(replacement).toMatchObject({ id: expired.id, lease_generation: Number(expired.lease_generation) + 1, status: "leased" });

  helper.emit("message", { type: "result", result: { id: expired.id, leaseGeneration: expired.lease_generation, chunks: null } });
  await vi.advanceTimersByTimeAsync(10_000);
  const renewed = lease();
  const error = controller.error;
  helper.emit("message", { type: "result", result: { id: replacement.id, leaseGeneration: replacement.lease_generation,
    status: "deferred", nextCursor: 0, chunks: [], reason: "MEMORY_WORKER_BUSY" } });
  await vi.advanceTimersByTimeAsync(100);

  expect({ id: renewed.id, generation: renewed.lease_generation, status: renewed.status,
    extended: Number(renewed.lease_until) > Number(replacement.lease_until), error, published: jobs.parseJobError(lease().error).reason })
    .toEqual({ id: replacement.id, generation: replacement.lease_generation, status: "leased", extended: true, error: "MEMORY_WORKER_TIMEOUT", published: "MEMORY_WORKER_BUSY" });
});
