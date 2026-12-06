// SPDX-License-Identifier: AGPL-3.0-or-later
// b34race Q-B (design _small/b34race-DESIGN.md rev1, rules B1 + B2; owners: native charge + ledger = scperf-p1, this change = q1025-b34race).
// On a 16 KiB-page Mac the meter charged every 4 KiB WAL frame its header page and its payload page again (about 36.9 KiB a frame), so
// a statement turn's capture transaction over about 111 KB was refused on every retry. Within one grant an OS page is now charged once.
// Every row runs a real database through instrumentDatabase (beforeWrite -> admit -> the native grant -> finishGrant -> settle) with the
// real meter addon built from native/; 16384 is the same sources built with the sysconf shim of io-admission.test.ts A4.
import {execFileSync} from "node:child_process";
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {afterAll,beforeAll,expect,it} from "vitest";

let root:string;
const runs:Record<number,Record<string,Row>>={};
interface Row {debt:number|null;settles:number;frames:number;used:number;raw:number;refused:number;committed:boolean;error:string;offset:number;expect1:number;roomBefore:number;roomAfter:number;read:number;first?:string;samePage?:boolean;expect?:number}
// Both addons go through the sysconf shim with their own page, so each reports it on any host (ASTRA :16258: on a 16 KiB Mac an
// unshimmed 4096 build reports 16384). macOS links the addon as the real build does (scripts/build-engine-exclusion.mjs:89).
const cc=(out:string,page:number)=>execFileSync("cc",["-std=c11","-D_GNU_SOURCE","-Dsysconf=murage_fixture_sysconf",`-DMURAGE_FIXTURE_PAGE=${page}`,"-O2","-Wall","-Werror","-fPIC",...(process.platform==="darwin"?["-bundle","-undefined","dynamic_lookup"]:["-shared"]),"-DNAPI_VERSION=9","-I",resolve(dirname(process.execPath),"../include/node"),"native/engine-exclusion/exclusion.c","native/engine-exclusion/meter.c",join(root,"page-size.c"),"-o",out],{stdio:"pipe"});
const url=(p:string)=>JSON.stringify(pathToFileURL(resolve(p)).href);

// The rows, in one process per page size (the addon's page size is fixed at load).
// only='hist-5000' runs just the long-history row: WB-HIST opens it after its N=10 copy-debt line (ARBITER :16237 (a)).
const SCRIPT=(dir:string,only='')=>`
const {IoBudget,instrumentDatabase,BLOCK_BYTES,isBgDeferred}=await import(${url("server/io-budget.ts")});
const meter=await import(${url("server/io-meter.ts")});
const {DatabaseSync}=await import(${url("server/sqlite-open.ts")});
const {walIndexReader}=await import(${url("server/io-written.ts")});
const {statSync}=await import('node:fs');
const p=meter.ioGrantSnapshot().pageSize,span=(off,n)=>(Math.ceil((off+n)/p)-Math.floor(off/p))*p;
let serial=0;const out={pageSize:p};
// An active minute: the budget's process counter is the real meter's total, as on a platform whose OS count is the meter's.
function server(){
 const start=meter.ioMeterSnapshot()?.total??0;
 const budget=new IoBudget({read:()=>{const total=(meter.ioMeterSnapshot()?.total??0)-start;return {at:700*60000,fsWriteBlocks:total/BLOCK_BYTES,cpuMicros:0,meterBytes:total};},isIdle:()=>false,systemOverloaded:()=>null,log:()=>{}});
 const file=${JSON.stringify(dir)}+'/charge-'+(++serial)+'.db',db=new DatabaseSync(file);
 db.exec('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(n INTEGER PRIMARY KEY, body BLOB); INSERT INTO t VALUES(1,x\\'00\\')');
 const release=instrumentDatabase(db,budget),wal=walIndexReader(file);
 return {budget,db,file,wal,release};
}
// The blob that makes exactly N frames in this schema, measured on an unmetered twin (no source: no grant).
function blobFor(n){
 if(n===1)return 0;
 for(let b=(n-2)*4092;b<(n+2)*4092;b+=97){
  const s=server();const m0=s.wal().mxFrame;s.db.exec('INSERT INTO t VALUES(2,zeroblob('+b+'))');const f=s.wal().mxFrame-m0;s.release();s.db.close();
  if(f===n)return b;
 }
 throw new Error('no blob for '+n);
}
function row(source,n,blob=blobFor(n),history=0){
 const s=server();
 try{
  if(history)s.db.exec('INSERT INTO t VALUES(9,zeroblob('+history*4092+'))');
  // ARBITER :16237 (a): the copy debt is the debtUsed argument at the real budget.settle, recorded and forwarded unchanged.
  const debts=[],settle=s.budget.settle.bind(s.budget);s.budget.settle=(...a)=>{debts.push(a[3]);return settle(...a);};
  const offset=statSync(s.file+'-wal').size,m0=s.wal().mxFrame,r0=meter.ioGrantSnapshot().refusedWrites,read0=meter.ioGrantSnapshot().threadReadBytes,roomBefore=s.budget.backgroundRoom();
  let error='';
  try{s.budget.withSource(source,()=>s.db.exec(blob?'INSERT INTO t VALUES(2,zeroblob('+blob+'))':'INSERT INTO t VALUES(2,x\\'01\\')'));}
  catch(e){error=isBgDeferred(e)?'BG_DEFERRED':String(e?.message??e);}
  const g=meter.ioGrantSnapshot();
  return {frames:s.wal().mxFrame-m0,used:g.usedBytes,raw:g.rawBytes??0,refused:g.refusedWrites-r0,committed:Number(s.db.prepare('SELECT count(*) AS n FROM t').get().n)===2,error,offset,
   expect1:span(offset,4120)+meter.shmCharge(1),roomBefore,roomAfter:s.budget.backgroundRoom(),read:g.threadReadBytes-read0,debt:debts.at(-1)??null,settles:debts.length};
 }finally{s.release();s.db.close();}
}
if(${JSON.stringify(only)}){out['hist-5000']=row('memory-capture',1,0,5000);console.log(JSON.stringify(out));process.exit(0);}
for(const n of [1,28,82,1000])out['capture-'+n]=row('memory-capture',n);
// WB-HIST: a one-frame commit with about 10 earlier frames in the log (about 5000, past one WAL-index region: opened by the row).
out['hist-10']=row('memory-capture',1,0,10);
// WB-DEBT: a non-capture writer, N rising to the first refusal; every committed N must settle.
for(const n of [16,32,64,100,150,200,243,300,400]){const r=row('memory-worker',n);out['worker-'+n]=r;if(r.error)break;}
// WB-GEN: after a refused (uncommitted) grant, the next grant writes the same log offset and pays that page again.
{const s=server();
 const big=blobFor(1000);let e1='';try{s.budget.withSource('memory-capture',()=>s.db.exec('INSERT INTO t VALUES(3,zeroblob('+big+'))'));}catch(e){e1=String(e?.message??e);}
 const offset=statSync(s.file+'-wal').size>32?32+s.wal().mxFrame*4120:32;let e2='';
 try{s.budget.withSource('memory-capture',()=>s.db.exec("INSERT INTO t VALUES(2,x'01')"));}catch(e){e2=String(e?.message??e);}
 const g=meter.ioGrantSnapshot();out.gen={first:e1,error:e2,used:g.usedBytes,expect1:span(offset,4120)+meter.shmCharge(1),offset};s.release();s.db.close();}
// WB-GEN-C (ASTRA :16199 M1): two commits in ONE grant, the second frame in the first one's OS page: each commit pays it.
{const file=${JSON.stringify(dir)}+'/genc.db',db=new DatabaseSync(file);
 db.exec("PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v BLOB); INSERT INTO t VALUES(x'00')");
 meter.registerBg(db);const o1=statSync(file+'-wal').size,o2=o1+4120;
 meter.withBgGrant({bytes:1024*1024,expiresAt:Date.now()+60000},()=>{db.exec("INSERT INTO t VALUES(x'01')");db.exec("INSERT INTO t VALUES(x'02')");},db);
 out.genc={used:meter.ioGrantSnapshot().usedBytes,expect:span(o1,4120)+span(o2,4120)+2*meter.shmCharge(1),samePage:Math.floor(o2/p)===Math.floor((o1+4119)/p)};db.close();}
console.log(JSON.stringify(out));`;

function script(page:number,only=""):Record<string,Row>{
 const dir=join(root,`db${page}${only}`);execFileSync("mkdir",["-p",dir]);
 const out=execFileSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",SCRIPT(dir,only)],{encoding:"utf8",timeout:120_000,env:{...process.env,NODE_ENV:"test",MURAGE_ENGINE_EXCLUSION_PATH:join(root,`m${page}.node`)}});
 const parsed=JSON.parse(out.trim().split("\n").at(-1)!);
 if(parsed.pageSize!==page)throw new Error(`fixture page size ${parsed.pageSize} != ${page}`);
 return parsed;
}
beforeAll(()=>{
 // A real path: the meter loader refuses a symlinked addon path (engine-exclusion.ts:295), and macOS temp sits behind /var.
 root=realpathSync(mkdtempSync(join(tmpdir(),"page-charge-")));
 writeFileSync(join(root,"page-size.c"),'#include <unistd.h>\n#undef sysconf\nextern long sysconf(int);\nlong murage_fixture_sysconf(int name){return name==_SC_PAGESIZE?MURAGE_FIXTURE_PAGE:sysconf(name);}\n');
 cc(join(root,"m4096.node"),4096);cc(join(root,"m16384.node"),16384);
 for(const page of [4096,16384]){
  runs[page]=script(page);
 }
},300_000);
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});

it.each([4096,16384])("WB-1 page %i: one frame is charged the OS pages of header+payload once, plus the shm region",page=>{
 const r=runs[page]["capture-1"];
 expect(r.error).toBe("");expect(r.frames).toBe(1);
 expect(r.used,"a frame's header and payload share their OS page: it is charged once").toBe(r.expect1);
});
it.each([4096,16384])("WB-82 page %i: an 82-frame capture (everything v6a admits on 4 KiB) commits and settles",page=>{
 const r=runs[page]["capture-82"];
 expect(r.error,"the capture must be admitted, not refused on every retry").toBe("");
 expect(r.frames).toBe(82);expect(r.refused).toBe(0);expect(r.committed).toBe(true);
 expect(r.roomAfter,"a committed capture is settled at what it used: the ledger's room goes down").toBeLessThan(r.roomBefore);
});
it.each([1,28,82])("WB-PAR N=%i: a 16 KiB-page computer is charged at most two OS pages more than a 4 KiB one",n=>{
 const a=runs[4096][`capture-${n}`],b=runs[16384][`capture-${n}`];
 expect(b.used-a.used,`used(16384)=${b.used} used(4096)=${a.used}`).toBeLessThanOrEqual(2*16384);
 // A refused capture is charged nothing and would pass the bound alone (Astra r6 precheck): parity counts only when both commit.
 expect({a:a.committed,b:b.committed},`refused: ${a.error} ${b.error}`).toEqual({a:true,b:true});
});
it.each([4096,16384])("WB-1000 page %i: an over-cap capture is refused and rolled back, nothing charged (guard)",page=>{
 const r=runs[page]["capture-1000"];
 expect(r.error).toBe("BG_DEFERRED");expect(r.frames).toBe(0);expect(r.committed).toBe(false);
 expect(r.refused,"the native grant refused the write").toBeGreaterThan(0);
 expect(r.roomAfter,"a rolled-back refusal leaves bg, debt and reserve as they were").toBe(r.roomBefore);
});
it("WB-DEBT page 16384: every committed non-capture transaction settles its copy debt inside its reservation",()=>{
 const rows=Object.entries(runs[16384]).filter(([k])=>k.startsWith("worker-"));
 expect(rows.length).toBeGreaterThan(1);
 for(const [k,r] of rows)expect(r.error,`${k}: a committed transaction must never throw at settle`).toMatch(/^(|BG_DEFERRED)$/);
 expect(rows.some(([,r])=>r.committed&&r.frames>=100),"the rising rows reach a large committed transaction").toBe(true);
});
it.each([4096,16384])("WB-GEN page %i: after a refused grant the next grant pays its log page again",page=>{
 const g=runs[page].gen;
 expect(g.first).toMatch(/BG_DEFERRED|deferred/i);expect(g.error).toBe("");
 expect(g.used,"a page paid in an earlier grant is never free in a later one").toBe(g.expect1);
});
it.each([4096,16384])("WB-GEN-C page %i: two commits in one grant each pay their boundary page",page=>{
 const g=runs[page].genc;
 expect(g.used,`same OS page=${g.samePage}`).toBe(g.expect);
});
// ARBITER :16237 (a): the N=10 copy debt is asserted before the long-history case is opened (M-HIST-D receipt at N=10).
it.each([4096,16384])("WB-HIST page %i: one commit costs the same with 10 or 5000 earlier frames in the log (P4)",page=>{
 const a=runs[page]["hist-10"];
 expect(a.error).toBe("");expect(a.frames).toBe(1);expect(a.settles).toBe(1);
 expect(a.debt,"a one-frame commit owes one frame of copy, never the uncopied frames behind it").toBe(Math.ceil(4096/page)*page);
 const b=script(page,"hist-5000")["hist-5000"];
 expect(b.error).toBe("");expect(b.frames).toBe(1);expect(b.debt).toBe(a.debt);
 expect(b.used,"the charge of a commit never grows with the log behind it").toBe(b.expect1);
 expect(b.used-b.expect1).toBe(a.used-a.expect1);
 expect(b.read,"a commit reads no more with a longer history").toBe(a.read);
},120_000);
