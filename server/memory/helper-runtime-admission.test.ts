// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker receipt producer and controller consumer owner: scperf-p1.
import { fork, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, mkdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname,join,resolve } from "node:path";
import { afterAll,beforeAll,expect,it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { database,closeDatabase } from "../database.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
const root=mkdtempSync(join(tmpdir(),"runtime-admission-"));
const binary=join(root,"meter.node"),prior=process.env.MURAGE_ENGINE_EXCLUSION_PATH;
beforeAll(()=>{
 execFileSync("cc",["-std=c11","-D_GNU_SOURCE","-O2","-Wall","-Werror","-fPIC","-shared","-DNAPI_VERSION=9","-I",resolve(dirname(process.execPath),"../include/node"),"native/engine-exclusion/exclusion.c","native/engine-exclusion/meter.c","-o",binary],{stdio:"pipe"});
 process.env.MURAGE_ENGINE_EXCLUSION_PATH=binary;forgetExclusionAddon();resetIoMeterForTest();
});
afterAll(()=>{closeDatabase();if(prior===undefined)delete process.env.MURAGE_ENGINE_EXCLUSION_PATH;else process.env.MURAGE_ENGINE_EXCLUSION_PATH=prior;forgetExclusionAddon();resetIoMeterForTest();rmSync(root,{recursive:true,force:true});});
// MAIN :25558, 918340aea0 and b15fd9d34f retired the helper boot grant and minute pacing.
it("T5 T9 T20 a real helper writes and acknowledges 36 MiB, charges checkpoints, and seals on stop",async()=>{
 mkdirSync(DATA_DIR,{recursive:true});database();
 const indexPath=join(root,"index.db");
 const charges:Array<{opening?:unknown;bytes?:unknown}>=[];
 let fatal:unknown;
 const queue:Array<Record<string,unknown>>=[];
 let wake:(()=>void)|undefined,stderr="";
 const child=fork(resolve("server/memory/worker.ts"),[],{execArgv:["--experimental-strip-types"],stdio:["ignore","ignore","pipe","ipc"],env:{...process.env,NODE_ENV:"test",MURAGE_DATA_DIR:DATA_DIR,MURAGE_ENGINE_EXCLUSION_PATH:binary,MURAGE_IO_GENERATION:"fixture-generation",MURAGE_BG_BOOT:""}});
 let exitCode:number|null|undefined;
 const exited=new Promise<void>(resolve=>child.once("exit",code=>{exitCode=code;wake?.();resolve();}));
 child.stderr!.on("data",data=>{stderr=(stderr+String(data)).slice(-2000);});
 child.on("error",error=>{fatal=error;wake?.();});
 child.on("message",raw=>{
  try{
   const m=raw as Record<string,unknown>;
   expect(m.type).not.toMatch(/^bg-grant-/);
   if(m.type==="charge"){
    charges.push(m);
    child.send({type:"charge-ack",helperRunId:m.helperRunId,fileId:m.fileId,attempt:m.attempt,granted:true});
    return;
   }
   if(m.type==="wal-drain"){child.send({type:"wal-drain-ack",requestId:m.requestId});return;}
   if(m.final===true)child.send({type:"io-final-ack",generation:m.generation,sequence:m.sequence});
   queue.push(m);wake?.();
  }catch(error){fatal=error;wake?.();}
 });
 async function event(type:string,requestId?:string):Promise<Record<string,unknown>>{
  const end=Date.now()+90000;
  for(;;){
   if(fatal)throw fatal;
   const n=queue.findIndex(m=>m.type===type&&(requestId===undefined||m.requestId===requestId));if(n>=0)return queue.splice(n,1)[0]!;
   if(exitCode!==undefined)throw new Error(`FIXTURE_HELPER_EXIT:${exitCode}:${stderr}`);
   if(Date.now()>end)throw new Error(`FIXTURE_HELPER_TIMEOUT:${type}:queued=${queue.slice(-10).map(m=>m.type).join(",")}:${stderr}`);
   await new Promise<void>(resolve=>{const timer=setTimeout(done,100);function done(){wake=undefined;clearTimeout(timer);resolve();}wake=done;});
  }
 }
 try{
  await event("ready");child.send({type:"init",authorityPath:join(DATA_DIR,"messages.db"),indexPath,modelDirectory:join(root,"model"),manifest:{model:"fixture",revision:"1",dimensions:1,files:[]}});
  await event("initialised");
  const text="fixture alpha beta ".repeat(3300).slice(0,60000);
  let bytes=0,total=0;
  const acknowledged=new Set<string>();
  for(let batch=0;batch<40;batch++){
   let records=Array.from({length:16},(_,row)=>({id:`fixture-${batch}-${row}`,version:1,scopeId:"fixture-scope",text,deleted:false,archived:true}));
   bytes+=records.length*Buffer.byteLength(text);total+=records.length;
   for(let retry=0;records.length;retry++){
    expect(retry,"T5 bounded batch recovery").toBeLessThan(200);
    const requestId=`batch-${batch}-${retry}`;child.send({type:"index",requestId,records});
    const result=await event("index-result",requestId);
    const committed=result.records as Array<{id:string}>;
    expect(committed.map(row=>row.id)).toEqual(records.slice(0,committed.length).map(row=>row.id));
    for(const row of committed)acknowledged.add(row.id);
    records=records.slice(committed.length);
    if(records.length)await new Promise<void>(resolve=>setTimeout(resolve,50));
   }
  }
  expect(bytes,"T9 real input is at least 36 MiB").toBeGreaterThanOrEqual(36*1024*1024);
  expect(acknowledged.size,"T5 all rows acknowledged").toBe(total);
  expect(total).toBe(640);
  // Keep the index open so SQLite's last close cannot stand in for the helper's checked seal.
  const reader=new DatabaseSync(indexPath,{readOnly:true});
  try{
   expect(reader.prepare("SELECT count(*) AS n FROM entries").get()?.n).toBe(640);
   child.send({type:"io-stop"});
   let receipt=await event("io");
   while(receipt.final!==true)receipt=await event("io");
   expect(charges.some(charge=>charge.opening===true&&Number(charge.bytes)>0)).toBe(true);
   expect(charges.every(charge=>Number.isSafeInteger(charge.bytes)&&Number(charge.bytes)>=0)).toBe(true);
   expect(Number(receipt.ioBytes)).toBeGreaterThan(0);
   await exited;expect(exitCode,"T15 graceful helper exit").toBe(0);
   expect(existsSync(indexPath+"-walok")).toBe(true);
   expect(existsSync(indexPath+"-wal")?statSync(indexPath+"-wal").size:0).toBe(0);
   expect(reader.prepare("SELECT count(*) AS n FROM entries").get()?.n).toBe(640);
  }finally{reader.close();}
 }finally{
  if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await exited;}
 }
},120000);
