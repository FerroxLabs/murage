// SPDX-License-Identifier: AGPL-3.0-or-later
// A memory helper that exits before it says it is ready (it could not even load: RED2C on a host whose account has no
// home directory) is a failed start: the status says so, the next start waits out the backoff, and the queued capture
// is claimed once a helper does start. Before 1.0.3 such an exit left the jobs pending with no attempts and no error.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { captureSource } from "./capture.ts";
import { setMemoryMode } from "./repository.ts";
import { MEMORY_IDLE_SWEEP_MS, MemoryWorkerController } from "./worker-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setObserveSink, resetObserveWindows } from "../observe.ts";
import { resetWorkerLog } from "./worker-log.ts";

vi.mock("node:child_process",async importOriginal=>({...await importOriginal<typeof import("node:child_process")>(),fork:vi.fn()}));
class Helper extends EventEmitter {
  constructor(private readonly starts:boolean,private readonly exit:[number|null,string|null]=[1,null]){super();}
  send=vi.fn((message:{type?:string})=>{
    if(message.type==="init")setTimeout(()=>this.emit("message",{type:"initialised"}),0);
    return true;
  });
  kill=vi.fn(()=>{this.emit("exit",null,"SIGKILL");return true;});
  disconnect(){this.emit("exit",0);}
  boot(){setTimeout(()=>this.starts?this.emit("message",{type:"ready"}):this.emit("exit",...this.exit),0);}
}
let helpers:Helper[];
let starts:number[];
let controller:MemoryWorkerController;
beforeEach(()=>{
  closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});
  vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-19T00:00:00Z"));
  setMemoryMode("capture");
  helpers=[];starts=[];
  controller=new MemoryWorkerController();
});
afterEach(async()=>{await controller.stop();closeDatabase();vi.useRealTimers();vi.restoreAllMocks();vi.clearAllMocks();});
function helpersThatCrash(crashes:number){
  vi.mocked(fork).mockImplementation(()=>{
    const next=new Helper(helpers.length>=crashes);helpers.push(next);starts.push(Date.now());next.boot();
    return next as unknown as ReturnType<typeof fork>;
  });
}
const jobStatus=()=>database().prepare("SELECT status,attempts FROM memory_jobs").get() as {status:string;attempts:number};

it("a helper that exits before it is ready is a failed start: the error shows, the restart backs off, and the capture is claimed once one starts",async()=>{
  helpersThatCrash(2);
  captureSource(database(),{id:"source",threadId:"thread",kind:"text",speaker:"owner",outcome:"recorded",text:"The smoke round is two."});
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(helpers).toHaveLength(1);
  expect(controller.error).toBe("MEMORY_WORKER_START_FAILED");
  expect(jobStatus()).toEqual({status:"pending",attempts:0});
  // Each failed start doubles the wait before the next one (30 s, then 60 s); the third helper starts and stays.
  for(let second=0;second<5*60&&helpers.length<3;second++)await vi.advanceTimersByTimeAsync(1000);
  await vi.advanceTimersByTimeAsync(10);
  expect(helpers).toHaveLength(3);
  expect(starts[1]!-starts[0]!).toBeGreaterThanOrEqual(MEMORY_IDLE_SWEEP_MS);
  expect(starts[2]!-starts[1]!).toBeGreaterThanOrEqual(2*MEMORY_IDLE_SWEEP_MS);
  expect(controller.error).toBeNull();
  expect(helpers[2]!.send).toHaveBeenCalledWith(expect.objectContaining({id:expect.any(String)}));
  expect(jobStatus().status).toBe("leased");
});

it.each(["EPIPE","ERR_IPC_CHANNEL_CLOSED","ECONNRESET"])("%s before the first capture lease is a failed start", async code => {
  const first = new Helper(true);
  first.send = vi.fn(message => {
    if (message.type === "init") queueMicrotask(() => first.emit("error", Object.assign(new Error("closed pipe"), { code })));
    return true;
  });
  vi.mocked(fork).mockImplementation(() => {
    const next = helpers.length ? new Helper(true) : first;
    helpers.push(next);
    next.boot();
    return next as unknown as ReturnType<typeof fork>;
  });
  captureSource(database(), { id: "source", threadId: "thread", kind: "text", speaker: "owner", outcome: "recorded", text: "The smoke round is two." });
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(first.kill).toHaveBeenCalledTimes(1);
  expect(jobStatus()).toEqual({ status: "pending", attempts: 0 });
  expect(controller.status()).toMatchObject({ running: false, ready: false, error: "MEMORY_WORKER_START_FAILED" });
  await vi.advanceTimersByTimeAsync(2 * MEMORY_IDLE_SWEEP_MS);
  expect(helpers).toHaveLength(2);
  expect(jobStatus()).toEqual({ status: "leased", attempts: 0 });
});

it("the helper gets the server's data directory and home, so loading the config never asks the account database for a home",async()=>{
  helpersThatCrash(0);
  captureSource(database(),{id:"source",threadId:"thread",kind:"text",speaker:"owner",outcome:"recorded",text:"The smoke round is two."});
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(fork).toHaveBeenCalledTimes(1);
  const options=vi.mocked(fork).mock.calls[0]![2] as {env:Record<string,string|undefined>};
  expect(options.env.MURAGE_DATA_DIR).toBe(DATA_DIR);
  expect(process.env.HOME).toBeTruthy();
  expect(options.env.HOME).toBe(process.env.HOME);
});

// TRIAGE-1122 5: the start-failed line named no cause for the death. It now carries the child's exit code and signal (fixed words only).
// The helper's stderr is NOT logged here: it can quote an error message that carries job content, which cannot be guaranteed away.
function startFailedLine(exit:[number|null,string|null]){
  const lines:string[]=[];resetWorkerLog();resetObserveWindows();setObserveSink(line=>lines.push(line));
  vi.mocked(fork).mockImplementation(()=>{const next=new Helper(false,exit);helpers.push(next);next.boot();return next as unknown as ReturnType<typeof fork>;});
  return {lines,run:async()=>{captureSource(database(),{id:"source",threadId:"thread",kind:"text",speaker:"owner",outcome:"recorded",text:"The smoke round is two."});controller.start();await vi.advanceTimersByTimeAsync(10);setObserveSink();return lines.find(line=>line.includes("cause=MEMORY_WORKER_START_FAILED"));}};
}
it("a helper that exits with code 3 before ready logs code=3, and the back-off is unchanged",async()=>{
  const probe=startFailedLine([3,null]);
  const line=await probe.run();
  expect(line).toContain("code=3");
  expect(line).toContain("signal=none");
  expect(controller.error).toBe("MEMORY_WORKER_START_FAILED");
  expect(helpers).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(MEMORY_IDLE_SWEEP_MS-1000);
  expect(helpers).toHaveLength(1);
});
it("a helper killed by a signal before ready logs the signal name and no code",async()=>{
  const line=await startFailedLine([null,"SIGKILL"]).run();
  expect(line).toContain("code=none");
  expect(line).toContain("signal=SIGKILL");
});

// TRIAGE-1127 N7: a send into a helper whose pipe is already closed makes the child emit `error` (EPIPE). That is the helper going away, not a
// failed start: the status stays clean, the log carries a fixed-word reason (not the raw error), the helper is ended, and its exit restarts it.
class PipeHelper extends Helper {
  constructor(private readonly breakAt:string,private readonly code="EPIPE"){super(true);}
  override send=vi.fn((message:{type?:string})=>{
    if(message.type===this.breakAt)setTimeout(()=>this.emit("error",Object.assign(new Error("write "+this.code),{code:this.code})),0);
    else if(message.type==="init")setTimeout(()=>this.emit("message",{type:"initialised"}),0);
    return true;
  });
}
it.each(["EPIPE","ERR_IPC_CHANNEL_CLOSED","ECONNRESET"])("%s on a starting helper's pipe is not a failed start: one calm reason instead of the raw error, the helper is ended and restarted",async code=>{
  const lines:string[]=[];resetWorkerLog();resetObserveWindows();setObserveSink(line=>lines.push(line));
  const pipes:PipeHelper[]=[];
  vi.mocked(fork).mockImplementation(()=>{const next=new PipeHelper(pipes.length===0?"init":"never",code);pipes.push(next);next.boot();return next as unknown as ReturnType<typeof fork>;});
  captureSource(database(),{id:"source",threadId:"thread",kind:"text",speaker:"owner",outcome:"recorded",text:"The smoke round is two."});
  controller.start();
  await vi.advanceTimersByTimeAsync(10);
  setObserveSink();
  expect(lines.some(line=>line.includes(`cause=${code}`))).toBe(false);
  expect(lines.some(line=>line.includes("cause=MEMORY_WORKER_PIPE_CLOSED"))).toBe(true);
  expect(pipes[0]!.kill).toHaveBeenCalled();
  // The helper's exit then takes the ordinary death path (its status shows, the restart is scheduled), and the new helper is initialised.
  expect(controller.error).toBe("MEMORY_WORKER_EXITED");
  for(let second=0;second<2*60&&pipes.length<2;second++)await vi.advanceTimersByTimeAsync(1000);
  await vi.advanceTimersByTimeAsync(2000);
  expect(pipes).toHaveLength(2);
  expect(pipes[1]!.send).toHaveBeenCalledWith(expect.objectContaining({type:"init"}));
  // The queued capture is claimed by the replacement, so the restart is a working one.
  expect(pipes[1]!.send).toHaveBeenCalledWith(expect.objectContaining({id:expect.any(String)}));
  expect(jobStatus().status).toBe("leased");
});
