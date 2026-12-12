// SPDX-License-Identifier: AGPL-3.0-or-later
// b34race Q-C (design _small/b34race-DESIGN.md rev3, rule C1 at both sites: worker copy + foreground copy; owners: copy end charge + ledger = scperf-p1, this change = q1025-b34race).
// On a 16 KiB-page Mac the checkpointer settled every copied 4 KiB frame at the OS page span, so the part over raw (slot 8) put each
// copied page into the minute's total about 4x and the turn-end roll met the 49 MiB line. A finished copy now enters the total as the
// bytes it wrote plus the fixed boundary (one OS page + 4096). Every row runs the real checkpointer worker started by the production
// starter (startWalMaintenance -> spawnWorker) against the process ledger, with the real meter addon built from native/; 16384 is the
// same sources built with the sysconf shim of io-admission.test.ts A4, loaded by MURAGE_ENGINE_EXCLUSION_PATH in a spawned node.
import {execFileSync} from "node:child_process";
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {afterAll,beforeAll,expect,it} from "vitest";

let root:string;
interface Row {over:number;total:number;meter:number;log:number;checkpointed:number;frames:number}
const runs:Record<number,Record<string,Row>>={};
interface FgRow {over:number;total:number;meter:number;selfCopies:number;resets:number;foreign:number}
const fgRuns:Record<number,{fg:FgRow}>={};
const cc=(out:string,page:number)=>execFileSync("cc",["-std=c11","-D_GNU_SOURCE","-Dsysconf=murage_fixture_sysconf",`-DMURAGE_FIXTURE_PAGE=${page}`,"-O2","-Wall","-Werror","-fPIC",...(process.platform==="darwin"?["-bundle","-undefined","dynamic_lookup"]:["-shared"]),"-DNAPI_VERSION=9","-I",resolve(dirname(process.execPath),"../include/node"),"native/engine-exclusion/exclusion.c","native/engine-exclusion/meter.c",join(root,"page-size.c"),"-o",out],{stdio:"pipe"});
const url=(p:string)=>JSON.stringify(pathToFileURL(resolve(p)).href);

const SCRIPT=(dir:string)=>`
const {ioBudget}=await import(${url("server/io-budget.ts")});
const meter=await import(${url("server/io-meter.ts")});
const {DatabaseSync}=await import(${url("server/sqlite-open.ts")});
const wm=await import(${url("server/wal-maintenance.ts")});
ioBudget.setIsIdle(()=>false);
setInterval(()=>{},1000); // the checkpointer worker is unref'd (wal-maintenance.ts spawnWorker): keep this fixture process alive while it copies
const warns=[];console.warn=(...a)=>warns.push(a.map(String).join(' '));console.error=console.warn;
const out={pageSize:meter.ioGrantSnapshot().pageSize};let serial=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// One copy: 'pages' writes N frames of N different pages in one transaction; 'one' writes 10 one-frame transactions of the same page.
async function copy(kind,n){
 // Writes and copy inside one ledger minute, never in its last seconds (design WC-1 fixture).
 const left=60000-Date.now()%60000;if(left<20000)await sleep(left+100);
 const file=${JSON.stringify(dir)}+'/copy-'+(++serial)+'.db',db=new DatabaseSync(file);
 db.exec('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(n INTEGER PRIMARY KEY, body BLOB); INSERT INTO t VALUES(0,zeroblob(3900))');
 wm.startWalMaintenance(file,{setAutocheckpoint:v=>db.exec('PRAGMA wal_autocheckpoint='+v),nudge:async()=>false});
 try{
  for(let i=0;i<500&&!wm.walMaintenanceReady();i++)await sleep(10);
  out.ready=(out.ready??true)&&wm.walMaintenanceReady();if(warns.length)out.warns=[...(out.warns??[]),...warns.splice(0)];
  await wm.checkpointPassive(); // the schema frames are copied first: the measured copy holds only this row's frames
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // an empty log: the measured copy's frames are exactly this row's (r.log)
  const s0=ioBudget.admissionState(),m0=meter.ioMeterSnapshot().total;
  if(kind==='pages'){db.exec('BEGIN');const ins=db.prepare('INSERT INTO t VALUES(?,zeroblob(3900))');for(let i=1;i<=n;i++)ins.run(i);db.exec('COMMIT');}
  else for(let i=0;i<n;i++)db.prepare('UPDATE t SET body=randomblob(3900) WHERE n=0').run();
  const r=await wm.checkpointPassive();
  const s1=ioBudget.admissionState(),m1=meter.ioMeterSnapshot().total;
  return {total:s1.total-s0.total,meter:m1-m0,over:(s1.total-s0.total)-(m1-m0),log:r.log,checkpointed:r.checkpointed,frames:r.log};
 }finally{await wm.stopWalMaintenance();db.close();}
}
out['pages-10']=await copy('pages',10);
out['pages-1000']=await copy('pages',1000);
out['one-10']=await copy('one',10);
console.log(JSON.stringify(out));process.exit(0);`;

// WC-FG: the drain's own foreground copies (revoke-budget.ts foregroundCheckpoint, PASSIVE in logCopied and TRUNCATE in the copied log's
// reset), entered through the production drain drainRevokeMarkerBounded on a real revoke storm, with the shim addon's native foreground grant.
// The reset's TRUNCATE gets frames to copy from a second connection that commits inside the reset window (a foreign commit), so both modes copy.
const FG_SCRIPT=()=>`
const {ioBudget}=await import(${url("server/io-budget.ts")});
const meter=await import(${url("server/io-meter.ts")});
const rb=await import(${url("server/memory/revoke-budget.ts")});
const {drainRevokeMarkerBounded}=await import(${url("server/memory/memory-revocation.ts")});
const {storm,flipAll}=await import(${url("server/memory/testing/revoke-storm-fixture.ts")});
const {DatabaseSync}=await import("node:sqlite");
ioBudget.setIsIdle(()=>false);
const out={pageSize:meter.ioGrantSnapshot().pageSize};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const left=60000-Date.now()%60000;if(left<20000)await sleep(left+100);
const fx=storm(${FG_N});
fx.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0");
const file=fx.db.prepare("PRAGMA database_list").all().find(r=>r.name==="main").file;
const other=new DatabaseSync(file);other.exec("CREATE TABLE IF NOT EXISTS fgx(n INTEGER PRIMARY KEY, body BLOB)");
flipAll(fx);
fx.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); // the measured copies hold only the drain's frames and the foreign commit's
let foreign=0;
rb.revokePaceTestHooks.inResetWindow=()=>{if(foreign++)return;other.exec("BEGIN");const ins=other.prepare("INSERT INTO fgx VALUES(?,zeroblob(3900))");for(let i=1;i<=10;i++)ins.run(i);other.exec("COMMIT");};
const c=k=>Number(rb.revokeWriteMeter[k]??0),k0={self:c("selfCopies"),resets:c("logResets")};
const s0=ioBudget.admissionState(),m0=meter.ioMeterSnapshot().total;
drainRevokeMarkerBounded(fx.db,{rows:256,ms:1000000});
const s1=ioBudget.admissionState(),m1=meter.ioMeterSnapshot().total;
out.fg={over:(s1.total-s0.total)-(m1-m0),total:s1.total-s0.total,meter:m1-m0,selfCopies:c("selfCopies")-k0.self,resets:c("logResets")-k0.resets,foreign};
console.log(JSON.stringify(out));process.exit(0);`;
const FG_N=40;

function script(page:number,body:(dir:string)=>string=SCRIPT,name="copy"):Record<string,Row>{
 const dir=join(root,`db${page}`);execFileSync("mkdir",["-p",dir]);
 // A module file, not --input-type=module: the checkpointer's eval worker inherits execArgv and needs require (wal-maintenance.ts WORKER_SOURCE).
 const file=join(root,`${name}${page}.mjs`);writeFileSync(file,body(dir));
 const out=execFileSync(process.execPath,["--experimental-strip-types",file],{encoding:"utf8",stdio:["ignore","pipe","inherit"],timeout:240_000,env:{...process.env,NODE_ENV:"test",MURAGE_ENGINE_EXCLUSION_PATH:join(root,`m${page}.node`)}});
 const parsed=JSON.parse(out.trim().split("\n").at(-1)!);
 if(parsed.pageSize!==page)throw new Error(`fixture page size ${parsed.pageSize} != ${page}`);
 if(name==="copy"&&!parsed.ready)throw new Error(`fixture checkpointer never started: ${JSON.stringify(parsed.warns)}`);
 console.log(`[copy-charge] ${name} page=${page} ${JSON.stringify(parsed)}`);
 return parsed;
}
beforeAll(()=>{
 // A real, short path: the meter loader refuses a symlinked addon path (engine-exclusion.ts:295), and macOS temp sits behind /var.
 root=realpathSync(mkdtempSync(join(process.platform==="darwin"?"/tmp":tmpdir(),"copy-charge-")));
 writeFileSync(join(root,"page-size.c"),'#include <unistd.h>\n#undef sysconf\nextern long sysconf(int);\nlong murage_fixture_sysconf(int name){return name==_SC_PAGESIZE?MURAGE_FIXTURE_PAGE:sysconf(name);}\n');
 cc(join(root,"m4096.node"),4096);cc(join(root,"m16384.node"),16384);
 for(const page of [4096,16384]){runs[page]=script(page);fgRuns[page]=script(page,FG_SCRIPT,"fg") as unknown as {fg:FgRow};}
},600_000);
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});

// WC-1: the copy is charged in the total as the bytes it wrote plus one OS page + 4096. Base: N x 12288 more at 16384; 4096 = control.
it.each([[4096,10],[4096,1000],[16384,10],[16384,1000]])("WC-1 page %i N=%i: a finished worker copy enters the total as bytes written + osPage + 4096",(page,n)=>{
 const r=runs[page][`pages-${n}`];
 expect(r.checkpointed,"the whole log is copied").toBe(r.log);
 expect(r.frames,"N frames of different pages, plus the b-tree pages they touch").toBeGreaterThanOrEqual(n);
 expect(r.over,"WC-1 copy charge over the meter = osPage + 4096").toBe(page+4096);
});
// WC-PAR: the same work costs the same in the total on both pages, up to the boundary page.
it.each([10,1000])("WC-PAR N=%i: total over the meter differs by one boundary page between 16384 and 4096",n=>{
 expect(runs[16384][`pages-${n}`].over-runs[4096][`pages-${n}`].over,"WC-PAR 16384 - 4096 = 12288").toBe(12288);
});
// WC-4K (guard): at 4096 a copy of 10 frames of ONE page is still charged one page per frame: 9 x 4096 + 8192, as before C1.
it("WC-4K page 4096: a copy of 10 frames that rewrite one page is charged one page per frame, as today",()=>{
 const r=runs[4096]["one-10"];
 expect(r.checkpointed,"the whole log is copied").toBe(r.log);
 expect(r.frames,"ten one-frame transactions").toBe(10);
 expect(r.over,"WC-4K one-page copy over the meter = 9 x 4096 + 8192").toBe(9*4096+8192);
});
// WC-FG: the drain's foreground copies (PASSIVE + the reset's TRUNCATE) enter the total as the bytes they wrote plus one OS page + 4096 each.
it.each([4096,16384])("WC-FG page %i: the revoke drain's own foreground copies enter the total as bytes written + osPage + 4096 each",page=>{
 const r=fgRuns[page].fg;
 console.log(`[copy-charge] WC-FG page=${page} ${JSON.stringify(r)}`);
 expect(r.selfCopies,"the drain copied the log itself (logCopied PASSIVE)").toBeGreaterThan(0);
 expect(r.resets,"the copied log's reset ran its TRUNCATE").toBeGreaterThan(0);
 expect(r.foreign,"a foreign commit landed in the reset window").toBe(1);
 // 16384: each of the two copies wrote more than one boundary over raw, so each is charged raw + 16384 + 4096. 4096: the control, the
 // number base prints (8192): the native spans there are already under raw + 8192, so the min keeps them.
 expect(r.over,"WC-FG foreground copies over the meter").toBe(page===16384?2*(16384+4096):8192);
});
