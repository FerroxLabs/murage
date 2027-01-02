// SPDX-License-Identifier: AGPL-3.0-or-later
// Receipt consumer owner: recall-prod-x3; grant producer owner: scperf-p1.
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database, transaction as realTransaction } from '../database.ts';
import { appendMessage } from '../message-db.ts';
import { ioBudget } from '../io-budget.ts';
import { checkpointTruncate } from '../sqlite-checkpoint.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { setMemoryMode } from './repository.ts';
import { MemoryWorkerController, workerSliceTestHooks } from './worker-controller.ts';

const probe=vi.hoisted(()=>({on:false,busy:false,deferred:0,workMs:null as number|null,bg:[] as number[],attempts:[] as Array<{rows:number;bytes:number;committed:boolean}>,cpu:[] as number[]}));
vi.mock('./recall-view-schema.ts',async original=>{
  const actual=await original<typeof import('./recall-view-schema.ts')>();
  return {...actual,coverReceiptChanges:(...args:Parameters<typeof actual.coverReceiptChanges>)=>{
    const result=actual.coverReceiptChanges(...args);
    if(probe.workMs!==null)probe.workMs+=4;
    return result;
  }};
});
vi.mock('../database.ts',async original=>{
  const actual=await original<typeof import('../database.ts')>();
  const {ioBudget}=await import('../io-budget.ts');
  const {isBgDeferred}=await import('../bg-admission.ts');
  const {DatabaseBusyError}=await import('../db-busy.ts');
  return {...actual,transaction:((operation:any)=>{
    if(!probe.on)return actual.transaction(operation);
    let rows=0,committed=false;
    const before=ioBudget.admissionState().bg;probe.bg.push(before);
    try{
      const result=actual.transaction(db=>{
        const count=()=>Number(db.prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='indexed'").get()!.n);
        const start=count();
        try{return operation(db);}finally{rows=count()-start;if(probe.busy){probe.busy=false;throw new DatabaseBusyError('fixture',0);}}
      });
      committed=true;return result;
    }catch(error){if(isBgDeferred(error))probe.deferred++;throw error;}finally{probe.attempts.push({rows,bytes:Math.max(0,ioBudget.admissionState().bg-before),committed});probe.bg.push(ioBudget.admissionState().bg);}
  }) as typeof actual.transaction};
});
type State={child:unknown;ready:boolean;indexing:boolean;indexRequestId:string|null;indexSent:Map<string,string>;later(step:()=>void,delay?:number):void;onWorkerMessage(child:unknown,event:unknown):void};
let controller:MemoryWorkerController,state:State;
beforeEach(()=>{
  closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});setMemoryMode('capture');
  appendMessage('thread',{id:'anchor',at:1,role:'user',kind:'text',text:'Fixture evidence.'});
  controller=new MemoryWorkerController();state=controller as unknown as State;
  state.child={kill(){},on(){},send(){}};state.ready=true;
  probe.on=false;probe.busy=false;probe.deferred=0;probe.workMs=null;probe.bg=[];probe.attempts=[];probe.cpu=[];
  workerSliceTestHooks.rowWorkCpuMs=ms=>{if(probe.on)probe.cpu.push(ms);};
});
afterEach(async()=>{probe.on=false;workerSliceTestHooks.rowWorkCpuMs=null;state.child=null;await controller.stop();vi.restoreAllMocks();});
function seed(n:number){
  const db=database(),scope=String(db.prepare('SELECT id FROM memory_scopes LIMIT 1').get()!.id);
  const records=Array.from({length:n},(_,i)=>({id:`r${i}`,version:1,deleted:false}));
  realTransaction(()=>{
    const record=db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','t','a','active',0,0)");
    const receipt=db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)");
    for(const row of records){record.run(row.id,scope);receipt.run(row.id);}
  });
  state.indexing=true;state.indexRequestId='receipt';state.indexSent=new Map(records.map(row=>[`${row.id}\u00001`,'active']));
  return records;
}
async function settleSeedWrites(){
  // Finish fixture writes before measuring the drain or controlling admission retries.
  while(!checkpointTruncate(database(),'fixture'))await new Promise<void>(resolve=>setTimeout(resolve,10));
  ioBudget.resetAdmissionForFixture();
}
async function drainReceipts(measureCpu:boolean){
  const records=seed(30_000);
  await settleSeedWrites();
  expect(statSync(join(DATA_DIR,'messages.db-wal')).size).toBe(0);
  // Four simulated milliseconds per page leave room for a second page, never a third.
  const clock=measureCpu?undefined:vi.spyOn(performance,'now').mockImplementation(()=>probe.workMs!);
  if(clock)probe.workMs=0;
  const initial=ioBudget.admissionState();probe.on=true;
  expect(initial).toEqual({bg:0,debt:0,total:0,reserved:0,idleUsed:0});
  try {
    state.onWorkerMessage(state.child,{type:'index-result',requestId:'receipt',records,embeddingStatus:'indexed'});
    expect(probe.attempts).toEqual([]);
    const deadline=Date.now()+60_000;
    while(state.indexing&&Date.now()<deadline)await new Promise<void>(resolve=>setImmediate(resolve));
  } finally { clock?.mockRestore(); }
  probe.on=false;
  const admission=ioBudget.admissionState();probe.bg.push(admission.bg);
  const bytes=probe.bg.reduce((n,bg,i)=>n+(i?Math.max(0,bg-probe.bg[i-1]!):0),0);
  console.log(JSON.stringify({rows:30_000,bytesPerRow:bytes/30_000,rowCpuMax:Math.max(...probe.cpu),initial,admission,cpu:probe.cpu,attempts:probe.attempts}));
  if(clock) {
    expect(probe.attempts[0]?.rows).toBe(512);
    expect(Math.max(...probe.attempts.map(attempt=>attempt.rows))).toBeLessThanOrEqual(512);
  } else expect(Math.max(...probe.cpu)).toBeLessThanOrEqual(10);
  expect(probe.cpu).toHaveLength(probe.attempts.length);
  expect(state.indexing).toBe(false);
  expect(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='indexed'").get()!.n).toBe(30_000);
  expect(bytes/30_000).toBeLessThanOrEqual(350);
  // MAIN-RULING :31849: after nopace (:19310) nothing in the product throws BgDeferred out of the receipts transaction.
  expect(probe.deferred,'a BgDeferred left the receipts step').toBe(0);
}
it('30,000 receipts cost at most 350 bytes per row and yield at the row-work budget',()=>drainReceipts(false),120_000);
it('30,000 receipts use at most 10 ms row CPU per slice', { tags: ['perf-budget'], timeout: 120_000 },()=>drainReceipts(true));
// MAIN-RULING :31849 (replaces the five refusal/deferral cases nopace retired, :19310): a slice the database refuses is rolled
// back and the SAME 2048 slice is written again, and every receipt lands, also when the server stops before that retry.
const indexedReceipts=()=>Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='indexed'").get()!.n);
function busySecondSlice(records:ReturnType<typeof seed>){
  const pending:Array<{step:()=>void;delay:number}>=[];
  state.later=(step,delay=0)=>{pending.push({step,delay});};
  // The clock between JSON pages is held still so only the 2048 row cap ends a slice.
  vi.spyOn(performance,'now').mockReturnValue(performance.now());
  probe.on=true;
  state.onWorkerMessage(state.child,{type:'index-result',requestId:'receipt',records,embeddingStatus:'indexed'});
  pending.shift()!.step();
  expect(probe.attempts[0]).toMatchObject({rows:2048,committed:true});
  probe.busy=true;pending.shift()!.step();
  expect(probe.attempts[1]).toMatchObject({rows:2048,committed:false});
  expect(indexedReceipts()).toBe(2048);
  expect(pending.map(p=>p.delay)).toEqual([250]);
  return pending;
}
it('a busy slice retries the same 2048 slice and every receipt lands',()=>{
  const pending=busySecondSlice(seed(6_000));
  pending.shift()!.step();
  expect(probe.attempts[2],'the retry writes the refused slice again, not the next one').toMatchObject({rows:2048,committed:true});
  expect(indexedReceipts()).toBe(4096);
  for(let i=0;pending.length&&i<20;i++)pending.shift()!.step();
  probe.on=false;
  expect(state.indexing).toBe(false);
  expect(indexedReceipts()).toBe(6_000);
});
// The resend after a restart is the helper's (it re-sends what is still pending); this case feeds that answer by hand and checks that
// the rolled-back slice is left pending, never half written, and that a new controller lands every receipt from it.
it('a busy slice whose retry is cut by a restart leaves its receipts pending, and a new controller lands every one when they are resent',async()=>{
  const records=seed(6_000);
  busySecondSlice(records);
  probe.on=false;state.child=null;await controller.stop();
  const left=new Set(database().prepare("SELECT record_id FROM memory_projection_receipts WHERE lexical_status='pending'").all().map(r=>String(r.record_id)));
  expect(left.size).toBe(6_000-2048);
  controller=new MemoryWorkerController();state=controller as unknown as State;
  state.child={kill(){},on(){},send(){}};state.ready=true;
  const resent=records.filter(row=>left.has(row.id)),pending:Array<()=>void>=[];
  state.later=step=>{pending.push(step);};
  state.indexing=true;state.indexRequestId='after-restart';state.indexSent=new Map(resent.map(row=>[`${row.id}\u00001`,'active']));
  state.onWorkerMessage(state.child,{type:'index-result',requestId:'after-restart',records:resent,embeddingStatus:'indexed'});
  for(let i=0;pending.length&&i<20;i++)pending.shift()!();
  expect(state.indexing).toBe(false);
  expect(indexedReceipts()).toBe(6_000);
});
it('live acknowledgements retain delete-pending debt and skip records never sent',()=>{
  const records=seed(3),db=database(),pending:Array<()=>void>=[];
  db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending' WHERE record_id=?").run(records[0]!.id);
  state.indexSent.delete(`${records[1]!.id}\u00001`);
  state.later=step=>{pending.push(step);};
  state.onWorkerMessage(state.child,{type:'index-result',requestId:'receipt',records,embeddingStatus:'indexed'});
  while(pending.length)pending.shift()!();
  expect(db.prepare('SELECT lexical_status FROM memory_projection_receipts ORDER BY record_id').all().map(r=>r.lexical_status)).toEqual(['delete-pending','pending','indexed']);
});

it('a live acknowledgement cannot overwrite the receipt when the sent state changed',()=>{
  const records=seed(1),pending:Array<()=>void>=[];
  database().prepare("UPDATE memory_records SET state='archived' WHERE id=?").run(records[0]!.id);
  state.later=step=>{pending.push(step);};
  state.onWorkerMessage(state.child,{type:'index-result',requestId:'receipt',records,embeddingStatus:'indexed'});
  while(pending.length)pending.shift()!();
  expect(database().prepare('SELECT lexical_status FROM memory_projection_receipts').get()!.lexical_status).toBe('pending');
});
it.each([1,16,256])('%i receipts use a set-based statement with the same row fences',n=>{
  const records=seed(n),pending:Array<()=>void>=[];
  state.later=step=>{pending.push(step);};
  vi.spyOn(performance,'now').mockReturnValue(performance.now());
  const prepare=vi.spyOn(database(),'prepare');
  state.onWorkerMessage(state.child,{type:'index-result',requestId:'receipt',records,embeddingStatus:'indexed'});
  while(pending.length)pending.shift()!();
  const writes=prepare.mock.calls.filter(([sql])=>sql.startsWith('UPDATE memory_projection_receipts'));
  expect(writes).toHaveLength(1);expect(writes[0]![0]).toContain('json_each(?)');
  expect(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='indexed'").get()!.n).toBe(n);
});
