// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.21 MEMORY-V2 W5 witness, re-pinned to MAIN-RULING :19285 (owner of this witness: memv2-D; owner of the handler under test,
// worker-controller.ts receiveWorkerMessage/onWorkerMessage: lane E; ruling: MAIN). The harness is the one of
// controller-admission.test.ts (lane E / scperf-p1), copied so lane E's test file is not edited: the real controller handler, a stand-in child.
import { EventEmitter } from "node:events";
import { execFileSync, fork } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { copyCeiling, indexDebtPage, INDEX_LOG_MAX_FRAMES } from "./index-debt-ceiling.ts";
vi.mock("node:child_process",async original=>({...await original<typeof import("node:child_process")>(),fork:vi.fn()}));
const root=mkdtempSync(join(tmpdir(),"index-debt-controller-"));
const prior=process.env.MURAGE_ENGINE_EXCLUSION_PATH;
let at=0,controller:MemoryWorkerController;
const realRead=Reflect.get(ioBudget,"read") as ()=>unknown;
const realAdmissionRead=Reflect.get(ioBudget,"admissionRead") as ()=>unknown;
class Child extends EventEmitter {
 send=vi.fn((_message:unknown)=>true); connected=true; stderr=null;
 kill(){this.emit("exit",0);return true;}disconnect(){this.emit("exit",0);}
}
type Internals={child:Child|null;ready:boolean;started:boolean;indexing:boolean;indexDeadline:number;nextEligibleWorkAt:number;nextWarmAt:number;initDeadline:number;helperGrants:Map<string,unknown>;tick(requested:boolean):void;later(work:()=>void):void;onWorkerMessage(child:Child,message:unknown):void;receiveWorkerMessage(child:Child,message:unknown):void;spawn():void};
beforeAll(async()=>{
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
 vi.mocked(fork).mockClear();
});
afterEach(async()=>{await controller.stop();ioBudget.stop();vi.useRealTimers();closeDatabase();Reflect.set(ioBudget,"read",realRead);Reflect.set(ioBudget,"admissionRead",realAdmissionRead);ioBudget.setIsIdle(()=>false);ioBudget.resetAdmissionForFixture();});
afterAll(()=>{if(prior===undefined)delete process.env.MURAGE_ENGINE_EXCLUSION_PATH;else process.env.MURAGE_ENGINE_EXCLUSION_PATH=prior;forgetExclusionAddon();resetIoMeterForTest();rmSync(root,{recursive:true,force:true});});
// MAIN-RULING :19285 (1) DELETE PACING: "Index helper: no grant/ack handshake - it runs." The grant this witness used to check is gone
// (q1026-green5 e5cca00840 removed the helper's last bg-grant-request sender); what W5 now holds is that the handshake stays gone: an
// index-debt ask arriving through the controller's IPC handler (worker-controller.ts receiveWorkerMessage, the fork listener) is
// answered with nothing, reserves nothing and puts nothing on the background bucket.
it("W5 an index-debt ask through the helper's message handler gets no ticket and no refusal, and charges nothing to the background bucket (MAIN-RULING :19285)",()=>{
 const MiB=1024*1024,K=copyCeiling(INDEX_LOG_MAX_FRAMES,indexDebtPage()),i=controller as unknown as Internals,child=i.child!;
 expect(ioBudget.backgroundBucketWait(),"the bucket starts level").toBe(0);
 const handled=vi.spyOn(controller as unknown as {onWorkerMessage:(child:unknown,message:unknown)=>void},"onWorkerMessage");
 for(const ceiling of [20*MiB,K,K])i.receiveWorkerMessage(child,{type:"bg-grant-request",ceiling,purpose:"index-debt"});
 i.receiveWorkerMessage(child,{type:"bg-grant-request",ceiling:K});
 expect(handled,"every ask reached the controller's message handler").toHaveBeenCalledTimes(4);
 expect(child.send.mock.calls.map(call=>call[0]),"no grant handshake: no ticket and no refusal goes back to the helper").toEqual([]);
 expect(i.helperGrants.size,"no grant is held for the helper").toBe(0);
 expect(ioBudget.admissionState().reserved,"nothing is reserved for index debt").toBe(0);
 expect(ioBudget.backgroundBucketWait(),"index debt puts no debt on the background bucket").toBe(0);
});
