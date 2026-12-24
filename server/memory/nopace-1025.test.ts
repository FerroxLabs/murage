// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: lane q1025-nopace-fable (the deletion of the io-budget pacing for background memory work and this witness); scperf-p1 owns the
// ledger and the harness this file copies (controller-admission.test.ts); MAIN owns the ruling (MAIN-RULING 2026-12-09T08:01:43Z (1)).
// OPEN NO-OWNER none.
// W-NOPACE-1025: owed background memory work is not rationed by bytes or by the clock. Entry points: MemoryWorkerController.tick (the
// helper process is the harness's fake child) and the instrumented database handle (database().prepare().run under a memory source).
import { EventEmitter } from "node:events";
import { execFileSync, fork } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { appendMessage } from "../message-db.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { claimMemoryJob } from "./jobs.ts";
vi.mock("../database.ts",async original=>{const actual=await original<typeof import("../database.ts")>();return {...actual,transaction:vi.fn(actual.transaction)};});
vi.mock("./jobs.ts", async original => ({...await original<typeof import("./jobs.ts")>(),claimMemoryJob:vi.fn((...args:Parameters<typeof claimMemoryJob>)=>realClaim(...args))}));
vi.mock("./consolidate.ts", async original => {const actual=await original<typeof import("./consolidate.ts")>();return {...actual,refreshMemoryCheckpoint:vi.fn(actual.refreshMemoryCheckpoint)};});
let realClaim:typeof claimMemoryJob;
vi.mock("node:child_process",async original=>({...await original<typeof import("node:child_process")>(),fork:vi.fn()}));
const root=mkdtempSync(join(tmpdir(),"controller-admission-"));
const prior=process.env.MURAGE_ENGINE_EXCLUSION_PATH;
let at=0,controller:MemoryWorkerController;
const realRead=Reflect.get(ioBudget,"read") as ()=>unknown;
const realAdmissionRead=Reflect.get(ioBudget,"admissionRead") as ()=>unknown;
class Child extends EventEmitter {
 send=vi.fn((_message:unknown)=>true); connected=true; stderr=null;
 kill(){this.emit("exit",0);return true;}disconnect(){this.emit("exit",0);}
}
type Internals={child:Child|null;ready:boolean;started:boolean;indexing:boolean;indexDeadline:number;nextEligibleWorkAt:number;nextWarmAt:number;helperGrants:Map<string,unknown>;tick(requested:boolean):void;later(work:()=>void):void;onWorkerMessage(child:Child,message:unknown):void;receiveWorkerMessage(child:Child,message:unknown):void;spawn():void};
beforeAll(async()=>{
 const original=await vi.importActual<typeof import("./jobs.ts")>("./jobs.ts");realClaim=original.claimMemoryJob;
 const binary=join(root,"meter.node");execFileSync("cc",["-std=c11","-D_GNU_SOURCE","-O2","-Wall","-Werror","-fPIC","-shared","-DNAPI_VERSION=9","-I",resolve(dirname(process.execPath),"../include/node"),"native/engine-exclusion/exclusion.c","native/engine-exclusion/meter.c","-o",binary],{stdio:"pipe"});
 process.env.MURAGE_ENGINE_EXCLUSION_PATH=binary;forgetExclusionAddon();resetIoMeterForTest();
});
beforeEach(async()=>{
 closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});setMemoryMode("capture");
 // The ledger clock below is controlled. Real-clock worker threads must
 // finish before it replaces the process reader; native VFS grants stay real.
 await stopWalMaintenance();
 // The train separates pacing samples from admission's native clock. Both
 // readers must use the fixture minute; advancing only pacing cannot rotate grants.
 at=0;const read=()=>({at,fsWriteBlocks:0,cpuMicros:0});
 Reflect.set(ioBudget,"read",read);Reflect.set(ioBudget,"admissionRead",read);ioBudget.resetAdmissionForFixture();ioBudget.setIsIdle(()=>false);
 controller=new MemoryWorkerController({startHoldMs:0});const child=new Child();
 const i=controller as unknown as Internals;i.child=child;i.ready=true;
 vi.mocked(claimMemoryJob).mockClear();vi.mocked(fork).mockClear();
});
afterEach(async()=>{await controller.stop();ioBudget.stop();vi.useRealTimers();closeDatabase();Reflect.set(ioBudget,"read",realRead);Reflect.set(ioBudget,"admissionRead",realAdmissionRead);ioBudget.setIsIdle(()=>false);ioBudget.resetAdmissionForFixture();});
afterAll(()=>{if(prior===undefined)delete process.env.MURAGE_ENGINE_EXCLUSION_PATH;else process.env.MURAGE_ENGINE_EXCLUSION_PATH=prior;forgetExclusionAddon();resetIoMeterForTest();rmSync(root,{recursive:true,force:true});});
function fill(){const t=ioBudget.admit("BG",12*1024*1024)!;expect(t,"full-ledger fixture").not.toBeNull();ioBudget.settle(t,t.bytes);}
function owed(n:number){
 appendMessage("fixture-thread",{id:"fixture-message",at:1,role:"user",kind:"text",text:"Remember the fixture preference."});
 const db=database(),scope=String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
 const record=db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','fixture','owner-statement','active',0,0)");
 const receipt=db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)");
 for(let k=0;k<n;k++){record.run(`fixture-owed-${k}`,scope);receipt.run(`fixture-owed-${k}`);}
 db.exec("DELETE FROM memory_jobs");
}
type IndexMessage={type?:string;grant?:unknown;records?:unknown[]};
const indexSent=(i:Internals)=>i.child!.send.mock.calls.map(([m])=>m as IndexMessage).filter(m=>m.type==="index");
it("W-NOPACE-1025 W1: on a minute other writers have spent, the tick still sends the owed index batch",()=>{
 owed(1);fill();
 const i=controller as unknown as Internals;
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 expect(indexSent(i).length,"the owed batch goes to the helper on the spent minute").toBe(1);
});
it("W-NOPACE-1025 W2: every owed record of a small backlog goes in one batch, with no grant attached",()=>{
 owed(40);
 const i=controller as unknown as Internals;
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 const sent=indexSent(i);
 expect(sent.length,"fixture: a batch is sent").toBe(1);
 expect(sent[0].records?.length,"all 40 owed records in the one batch").toBe(40);
 expect(sent[0].grant,"the helper runs without a grant").toBeUndefined();
});
it("W-NOPACE-1025 W3: a background memory write on a spent minute is written, not deferred",()=>{
 owed(1);fill();
 let failed:unknown=null;
 try{ioBudget.withSource("memory-idle",()=>database().prepare("UPDATE memory_records SET text='written' WHERE id='fixture-owed-0'").run());}catch(error){failed=error;}
 expect(failed===null?null:String((failed as Error).message),"no BG_DEFERRED for the learning source's write").toBeNull();
 expect(String(database().prepare("SELECT text FROM memory_records WHERE id='fixture-owed-0'").get()!.text)).toBe("written");
});
it("W-NOPACE-1025 W4: the finished batch's next batch is asked at once, not after an earned pause",()=>{
 owed(1);
 const i=controller as unknown as Internals;i.started=true;
 const schedule=vi.spyOn(controller as unknown as {schedule(ms:number,owner?:boolean):void},"schedule");
 (controller as unknown as {scheduleTick(startedAt:number):void}).scheduleTick(performance.now()-2000);
 const asked=schedule.mock.calls.map(([ms])=>Number(ms));
 expect(asked.length,"fixture: the handler's end schedules the next tick").toBeGreaterThan(0);
 expect(Math.max(...asked),"the next tick is due now").toBe(0);
});
it("W-NOPACE-1025 W5 (guard): an owner turn on its way to the engine still comes first, and the batch goes at its release",()=>{
 owed(1);
 const i=controller as unknown as Internals;
 const release=controller.holdForTurn();
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 expect(indexSent(i).length,"no batch under the held turn").toBe(0);
 release();
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 expect(indexSent(i).length,"the batch goes once the turn has gone out").toBe(1);
});
it("W-NOPACE-1025 W6 (MAIN-RULING 2026-12-09T08:48:04Z): a backlog of 5,200 owed receipts goes to the helper 5,000 in ONE batch (one index transaction there), with the helper's time for it",()=>{
 owed(5200);
 const i=controller as unknown as Internals;
 const before=Date.now();
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 const sent=indexSent(i);
 expect(sent.length,"fixture: a batch is sent").toBe(1);
 expect(sent[0].records?.length,"receipts in the one batch").toBe(5000);
 // 256 receipts had a minute; 5,000 have twenty, and five for the merges a batch waits for (a batch still being written is not killed as timed out)
 expect(Math.round((i.indexDeadline-before)/60_000),"minutes the helper has for the batch").toBe(25);
},240_000);
it("W-NOPACE-1025 W7: a batch the helper failed once is sent again whole; its records go one by one only from the second failure",()=>{
 owed(200);
 const i=controller as unknown as Internals;
 const failed=()=>i.onWorkerMessage(i.child!,{type:"index-error",reason:"MEMORY_INDEX_FAILED"});
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 expect(indexSent(i).map(m=>m.records?.length),"fixture: the backlog goes in one batch").toEqual([200]);
 failed();
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 expect(indexSent(i).map(m=>m.records?.length),"after one failure the batch is sent again whole").toEqual([200,200]);
 failed();
 ioBudget.withSource("memory-worker",()=>i.tick(true));
 expect(indexSent(i).map(m=>m.records?.length),"after the second failure its records go alone").toEqual([200,200,1]);
},120_000);
