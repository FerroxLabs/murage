// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// M19 PAGE UNIT r2 (_small/DESIGN-S2REST-1026.md, WITNESSES r2). Owners: witnesses = q1026-s2rest-design; design = q1026-s2rest-redesign;
// rulings = MAIN. The old walker no longer runs, so reproduce its on-disk output with its writers. Only a normal writable open
// (database()) and the runner tick's repairPage may change the old marks; verdicts are read through denyLookup and memoryLookup.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import type { Message } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { denyLookup, memoryLookup } from "./deny-read.ts";
import { ensureBotScope } from "./lessons.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { memoryRefKey, type MemoryRef } from "./lineage-types.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { writeLine, writeRange } from "./revoke-marker.ts";
import { downgradeMemorySchema } from "./schema.ts";
import * as repair from "./s2rest-repair.ts";
import { CONTENT, MEMBER } from "./testing/writetime-fixture.ts";

// the design's constants, restated (the test must not read them from the code under test): PAGE_COST, FACT, MOVE + STEP, PIN, and the
// most one fact() may cost with both caps (469 + 10,000)
const PAGE_COST = 40_000, FACT = 469, ROW = 116, PIN = 111, FACT_MAX = 10_469;
const MOVABLE = ["inherit","delete-conversation","upgrade-seed","retire"];
const db = database;
const row = (sql: string, ...args: (string | number)[]) => db().prepare(sql).get(...args);
const all = (sql: string, ...args: (string | number)[]) => db().prepare(sql).all(...args);
const cursor = () => row("SELECT done,cursor,skipped FROM transcript_index_state WHERE name='revoke_repair_cursor'");
const at = (t: string, i: number) => Number(row("SELECT lsn FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND message_id=?", t, t+i)!.lsn);
const verdict = (t: string, i: number, reader = CONTENT) =>
  denyLookup(db(), { threadId:t, lines:[{messageId:t+i,author:"generated"}] }, reader).get(t+i)!.state;
const state = (ref: MemoryRef, reader = CONTENT) => memoryLookup(db(), [ref], reader).get(memoryRefKey(ref))!.state;
const restart = () => { stopMemoryRevocation(); closeDatabase(); return db(); };
const drain = async () => { wakeMemoryRevocation(db, {pauseMs:1}); await memoryRevocationIdle(); };
const CONTENT_ROW = "revoke_id NOT IN (SELECT revoke_id FROM memory_revoke_audience) AND revoke_id NOT IN (-1,-2)";
const contentAt = (t: string, i: number) => Number(row(`SELECT count(*) n FROM memory_deny_point WHERE thread_id=? AND lsn=? AND ${CONTENT_ROW}`, t, at(t,i))!.n);
const rowsAt = (t: string, i: number) => Number(row("SELECT count(*) n FROM memory_deny_point WHERE thread_id=? AND lsn=?", t, at(t,i))!.n);
const lastPage = () => (repair as Record<string, unknown>).repairLastPage as { cost: number; facts: number } | undefined;

beforeEach(() => {
  stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, {recursive:true});
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
  // mutant runs (receipts.tsv): S2REST_MUTANT names one seam of s2rest-repair.ts repairTestHooks
  const mutant=process.env.S2REST_MUTANT ?? "";
  for (const k of Object.keys(repair.repairTestHooks)) (repair.repairTestHooks as Record<string, unknown>)[k]=k==="skipFacts"?"":false;
  if (mutant in repair.repairTestHooks) (repair.repairTestHooks as Record<string, unknown>)[mutant]=true;
});
afterEach(() => { stopMemoryRevocation(); closeDatabase(); });

function chat(t: string, n=10, extra: (i:number)=>Partial<Message> = () => ({})) {
  transaction(() => {
    appendMessage(t,{id:t,at:1,role:"user",kind:"text",text:t});
    for (let i=0;i<n;i++) {
      const turn=openTurnLineage(db(),{threadId:t,turnId:t+i});
      try { appendMessage(t,{id:t+i,at:2+i,role:"bot",kind:"text",text:t+i,parentId:i?t+(i-1):t,...extra(i)}); }
      finally { closeTurnLineage(turn); }
    }
  });
}

function capture(t:string,i:number,id=t+i) {
  const scope=ensureBotScope(db(),"garden");
  db().prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'active')").run(id,scope,t,t+i,id);
  db().prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,1)").run(id,id,JSON.stringify({text:"words"}));
  db().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact','words','owner-statement','active',0,1,NULL,NULL,1)").run(id,scope);
  db().prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,5)").run(id,id);
  return {kind:"record",id,version:1} as const;
}

/** count walk rows at line i of chat t under revoke ids first..first+n-1 */
const walkRows = (t: string, i: number, n: number, first=100) => { for (let r=0;r<n;r++) writeLine(db(),first+r,t,at(t,i),MOVABLE[r%4]!); };

// W13-KILL fixture: one line holding 900 walk point rows (more than the 642 a page moves on one line, under the 1,000 of f5) and 20
// audience rows with lower revoke ids; a walk point and a captured source at another line (memory verdicts).
function denseLine() {
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10);
  const rec=capture("b",6);
  transaction(()=>{
    for (let r=10;r<30;r++) { db().prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(r); writeLine(db(),r,"b",at("b",4),"inherit"); }
    walkRows("b",4,900);
    writeLine(db(),100,"b",at("b",6),"retire");
  });
  return rec;
}
const decode = (c: Record<string, unknown> = {}) => ({ stage: Number(c.done)%8, revoke: Math.floor(Number(c.done)/8)-2, lsn: Number(c.skipped) });

it("W13-KILL a line holding more marks than a page moves is resumed row-exact",async()=>{
  const rec=denseLine();
  const roomBefore=verdict("b",4,MEMBER), memBefore=[state(rec),state(rec,MEMBER)];
  expect(roomBefore).not.toBe("shown");
  downgradeMemorySchema(db(),15); restart(); // the open's page finishes chat a
  const deleted:number[]=[];
  const page=()=>{
    const n0=rowsAt("b",4), out=repair.repairPage(db());
    deleted.push(n0-rowsAt("b",4));
    expect(verdict("b",4,MEMBER)).not.toBe("shown");
    return out;
  };
  page();
  const c=decode(cursor());
  expect(c.stage).toBe(2);
  expect(c.lsn).toBe(at("b",4));
  const lastDeleted=Number(row(`SELECT min(revoke_id) m FROM memory_deny_point WHERE thread_id='b' AND lsn=? AND revoke_id>=100`, at("b",4))!.m)-1;
  expect(c.revoke).toBe(lastDeleted);
  let pagesOnLine=1;
  while (contentAt("b",4)>0 && pagesOnLine<20) { page(); pagesOnLine++; }
  expect(contentAt("b",4)).toBe(0);
  expect(pagesOnLine).toBeLessThanOrEqual(3);
  for (let n=0;n<20 && page()==="moved";n++);
  expect(cursor()).toBeUndefined();
  expect(rowsAt("b",4)).toBe(21);
  expect(deleted.reduce((a,b)=>a+b,0)).toBe(900-1); // 900 rows deleted over all pages, one -2 row written at the line
  expect(verdict("b",4)).toBe("shown");
  expect(verdict("b",4,MEMBER)).toBe("withheld");
  expect([state(rec),state(rec,MEMBER)]).toEqual(memBefore);
},120000);

// The real child process is killed (as W6) inside page 2 of the dense line and again between pages 1 and 2: after reboot the file equals
// the state after the last committed page, and the run then ends as an unbroken run would.
for (const when of ["in page 2","between pages 1 and 2"]) it.skipIf(process.platform!=="linux")(`W13-KILL crash ${when}`,async()=>{
  const rec=denseLine(); const memBefore=[state(rec),state(rec,MEMBER)];
  downgradeMemorySchema(db(),15);
  closeDatabase();
  const snapFile=join(DATA_DIR,"..",`s2rest-snap-${process.pid}.json`);
  const child=spawnSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",`
    import {readFileSync,writeFileSync} from "node:fs";
    const crash=()=>{
      if(!readFileSync("/proc/"+process.pid+"/cmdline","utf8").includes("s2rest-crash")) throw Error("wrong child");
      process.kill(process.pid,"SIGKILL");
    };
    const {database}=await import("./server/database.ts");
    const {repairPage,repairTestHooks}=await import("./server/memory/s2rest-repair.ts");
    const m=process.env.S2REST_MUTANT??""; if(m in repairTestHooks) repairTestHooks[m]=true;
    const db=database();
    repairPage(db);
    const snap=()=>JSON.stringify({c:db.prepare("SELECT done,cursor,skipped FROM transcript_index_state WHERE name='revoke_repair_cursor'").get(),
      p:db.prepare("SELECT thread_id,lsn,revoke_id FROM memory_deny_point ORDER BY thread_id,lsn,revoke_id").all().map(r=>r.thread_id+":"+r.lsn+":"+r.revoke_id).join(",")});
    writeFileSync(${JSON.stringify(snapFile)},snap());
    if(${when.startsWith("between")}) crash();
    db.function("stop_page",crash);
    db.exec("CREATE TEMP TRIGGER stop_page AFTER DELETE ON memory_deny_point WHEN OLD.revoke_id="+(Math.floor((JSON.parse(snap()).c?.done??0)/8)-2+200)+" BEGIN SELECT stop_page(); END");
    repairPage(db);
    process.exit(0);
  `,"s2rest-crash"],{env:{...process.env,MURAGE_DATA_DIR:DATA_DIR},encoding:"utf8",timeout:60000});
  if(child.error || child.status) throw Error(child.error?.message ?? child.stderr);
  const snap=JSON.parse(readFileSync(snapFile,"utf8"));
  removeTempDirSync(snapFile);
  expect(snap.c?.done%8).toBe(2);
  expect(child.signal).toBe("SIGKILL");
  const check=new DatabaseSync(join(DATA_DIR,"messages.db"),{readOnly:true});
  let now;
  try {
    now={c:check.prepare("SELECT done,cursor,skipped FROM transcript_index_state WHERE name='revoke_repair_cursor'").get(),
      p:check.prepare("SELECT thread_id,lsn,revoke_id FROM memory_deny_point ORDER BY thread_id,lsn,revoke_id").all().map(r=>r.thread_id+":"+r.lsn+":"+r.revoke_id).join(",")};
  } finally { check.close(); }
  expect(JSON.parse(JSON.stringify(now))).toEqual(snap);
  restart(); await drain();
  expect(cursor()).toBeUndefined();
  expect(contentAt("b",4)).toBe(0);
  expect(rowsAt("b",4)).toBe(21);
  expect(verdict("b",4)).toBe("shown");
  expect(verdict("b",4,MEMBER)).toBe("withheld");
  expect([state(rec),state(rec,MEMBER)]).toEqual(memBefore);
},120000);

// W13-N: every page's work, modelled from the rows it moved (FACT per distinct line + MOVE + STEP per row), stays within PAGE_COST; the
// page's own count agrees; a dense chat looks each line up once a page; a second open writes nothing; a re-upgrade moves nothing again.
for (const [name, lines, per] of [["N=10",10,1],["N=1000",1000,1],["dense 10 x 100",10,100]] as const) it(`W13-N ${name}`,async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit"); chat("b",lines);
  transaction(()=>{ for (let i=0;i<lines;i++) walkRows("b",i,per); });
  const keys=()=>new Set(all(`SELECT lsn,revoke_id FROM memory_deny_point WHERE thread_id='b' AND ${CONTENT_ROW}`).map(r=>`${r.lsn}:${r.revoke_id}`));
  downgradeMemorySchema(db(),15); restart();
  const model:number[]=[], counted:number[]=[], facts:number[]=[];
  for (let n=0;n<100;n++) {
    const k0=keys(); const out=repair.repairPage(db()); const k1=keys();
    const gone=[...k0].filter(k=>!k1.has(k));
    model.push(new Set(gone.map(k=>k.split(":")[0])).size*FACT+gone.length*ROW);
    counted.push(lastPage()?.cost ?? NaN); facts.push(lastPage()?.facts ?? NaN);
    if (out!=="moved") break;
  }
  expect(Math.max(...model)).toBeLessThanOrEqual(PAGE_COST);
  expect(Math.max(...counted)).toBeLessThanOrEqual(PAGE_COST+FACT_MAX);
  if (per>1) expect(Math.max(...facts)).toBeLessThanOrEqual(lines);
  expect(cursor()).toBeUndefined();
  expect(keys().size).toBe(0);
  expect([verdict("b",0),verdict("b",lines-1)]).toEqual(["shown","shown"]);
  // second open, idle: 0 rows
  const marks=()=>all("SELECT thread_id,lsn,revoke_id FROM memory_deny_point UNION ALL SELECT thread_id,from_lsn,revoke_id FROM memory_deny_range UNION ALL SELECT kind,id,revoke_id FROM memory_deny_object");
  const settled=marks();
  restart(); await drain();
  expect(marks()).toEqual(settled);
  // re-upgrade (as after a rollback to 1.0.25 that wrote nothing): every chat read again, and every mark is where it was. The step back wrote the
  // moved marks under its own revoke (deleted-chat-reply.ts fullMarksForStepBack), so moving these back, marks an older build made, leaves one more pin, on sources pinned already
  downgradeMemorySchema(db(),15); restart(); await drain();
  expect(cursor()).toBeUndefined();
  const own=Number(row("SELECT revoke_id AS r FROM memory_revoke_jobs WHERE json_extract(root,'$.cause')='deleted-chat-step-back'")!.r), after=marks();
  expect(after.filter(r=>r.revoke_id!==own)).toEqual(settled);
  const pins=after.filter(r=>r.revoke_id===own), pinned=new Set(settled.filter(r=>r.thread_id==="source").map(r=>r.lsn));
  expect(pins.length).toBeLessThanOrEqual(pinned.size);
  expect(pins.filter(r=>r.thread_id!=="source" || !pinned.has(r.lsn))).toEqual([]);
  // a second round trip adds nothing
  downgradeMemorySchema(db(),15); restart(); await drain();
  expect(marks()).toEqual(after);
},180000);

// W14: (a) a walk range row whose lines after from cost more than a page, (b) a -1 row over 100 lines (inside e2d4's 256) whose move pin
// costs more than a page; both in a chat of 16,000 lines with a captured source inside each window; beside ones that fit, which move.
it("W14 a range or merged row whose pin does not fit a page stays whole, nothing written for it",async()=>{
  chat("f",20,i=>i===11?{withheldFromBots:"forgotten"}:{});
  writeRange(db(),300,"f",at("f",2),at("f",5),"inherit");
  writeRange(db(),-1,"f",at("f",8),at("f",14),"coalesced");
  chat("w",300,i=>i===150?{withheldFromBots:"forgotten"}:{});
  capture("w",15); capture("w",130);
  writeRange(db(),200,"w",at("w",10),at("w",20),"inherit");
  writeRange(db(),-1,"w",at("w",100),at("w",220),"coalesced");
  // the chat's other 15,700 lines (lineage only: a pin traversal reads lineage lines)
  const no=Number(row("SELECT no FROM memory_thread_no WHERE thread_id='w'")!.no);
  const top=Number(row("SELECT max(lsn) m FROM memory_line_lineage WHERE thread_no=?",no)!.m);
  transaction(()=>{ const put=db().prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,NULL,NULL,NULL)"); for (let k=1;k<=15_700;k++) put.run(no,top+k,"wt"+k); });
  const ranges=()=>all("SELECT thread_id t,from_lsn f,until_turn_lsn u,revoke_id r FROM memory_deny_range WHERE thread_id='w' ORDER BY from_lsn,revoke_id");
  const wBefore=ranges(), owners=[verdict("w",15),verdict("w",130),verdict("w",250)], rooms=[verdict("w",15,MEMBER),verdict("w",130,MEMBER)];
  downgradeMemorySchema(db(),15); restart();
  const counted:number[]=[];
  for (let n=0;n<200;n++) { const out=repair.repairPage(db()); counted.push(lastPage()?.cost ?? NaN); if (out!=="moved") break; }
  expect(cursor()).toBeUndefined();
  expect(ranges()).toEqual(wBefore);
  expect(Number(row("SELECT count(*) n FROM memory_deny_object WHERE id IN ('w15','w130')")!.n)).toBe(0);
  expect([verdict("w",15),verdict("w",130),verdict("w",250)]).toEqual(owners);
  expect([verdict("w",15,MEMBER),verdict("w",130,MEMBER)]).toEqual(rooms);
  expect(Math.max(...counted)).toBeLessThanOrEqual(PAGE_COST+FACT_MAX+4*PIN);
  // the ones that fit move as W1/W3
  expect(all("SELECT from_lsn f,revoke_id r FROM memory_deny_range WHERE thread_id='f' ORDER BY from_lsn,revoke_id")).toEqual([
    {f:at("f",2),r:-2},{f:at("f",8),r:-2},{f:at("f",11),r:-1}]);
},300000);

// W14-F5: a line with 1,200 walk point rows and no f5 row, and a line with 300 and an 'edit' row, both stay; the f2 pair: a line whose
// source holds 1,200 evidence rows and no tombstone stays.
it("W14-F5 lines past the f5 or f2 read cap stay, each page within its cost",async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("g",10);
  capture("g",7);
  transaction(()=>{
    walkRows("g",2,1200);
    walkRows("g",5,300); writeLine(db(),50,"g",at("g",5),"edit");
    writeLine(db(),100,"g",at("g",7),"inherit");
    const ev=db().prepare("INSERT INTO memory_evidence VALUES('g7',1,'g7',1,?,?)"); for (let i=1;i<=1200;i++) ev.run(i,i+5);
    writeLine(db(),100,"g",at("g",9),"inherit");
  });
  downgradeMemorySchema(db(),15); restart();
  const counted:number[]=[];
  for (let n=0;n<50;n++) { const out=repair.repairPage(db()); counted.push(lastPage()?.cost ?? NaN); if (out!=="moved") break; }
  expect(cursor()).toBeUndefined();
  expect(contentAt("g",2)).toBe(1200);
  expect(contentAt("g",5)).toBe(301);
  expect(contentAt("g",7)).toBe(1);
  expect(contentAt("g",9)).toBe(0);
  expect(Math.max(...counted)).toBeLessThanOrEqual(PAGE_COST+FACT_MAX);
},180000);

// W14-SW (guard; proof = mutant): a one-segment chat whose -1 row could re-anchor, but a 'branch-switch' point row was read on a page
// that ended inside the points stage: the next page must still know the chat switched version, so the -1 row stays whole (fallback (c)).
it("W14-SW the switch bit is carried into the next page",async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("s",10,i=>i===6?{withheldFromBots:"forgotten"}:{});
  transaction(()=>{
    writeLine(db(),50,"s",at("s",1),"branch-switch");
    for (const i of [2,3,4,5,7,8,9]) walkRows("s",i,120);
    writeRange(db(),-1,"s",at("s",4),at("s",9),"coalesced");
  });
  const merged=()=>all("SELECT from_lsn f,until_turn_lsn u,revoke_id r FROM memory_deny_range WHERE thread_id='s' ORDER BY from_lsn,revoke_id");
  const before=merged();
  downgradeMemorySchema(db(),15); restart();
  const stages:number[]=[];
  for (let n=0;n<50;n++) { const out=repair.repairPage(db()); stages.push(cursor()?Number(cursor()!.done)%8:-1); if (out!=="moved") break; }
  expect(merged()).toEqual(before);
  expect(stages).toContain(5);
  expect(cursor()).toBeUndefined();
},120000);

// W7c (guard; proof = mutant "memo kept across pages"): a fact with no mark of its own (the record captured at the line is tombstoned)
// lands between two pages of ONE chat on a line split over those pages; page 2 must look the line up again, so its rows stay.
it("W7c a fact landing between two pages of one line is read by the second page",async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10); capture("b",4);
  transaction(()=>walkRows("b",4,900));
  downgradeMemorySchema(db(),15); restart();
  repair.repairPage(db());
  const left=contentAt("b",4);
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThan(900);
  db().exec("INSERT INTO memory_tombstones VALUES('late','record','b4',1,NULL,1,'owner-forget',1)");
  restart(); await drain();
  expect(cursor()).toBeUndefined();
  expect(verdict("b",4)).not.toBe("shown"); // 'checking' while the line holds more rows than the readers' 256 (deny-read.ts:82-85)
  expect(contentAt("b",4)).toBe(left);
},120000);

// W13-STEP (Opus self-review High, Astra pass 1 H1 class): a mark row read and left is charged STEP when read, so a page reads at most
// about 15,000 rows it only steps over. 20 lines x 1,000 audience rows: the first page for the chat must stop inside it.
it("W13-STEP rows a page only steps over are charged, so a chat of 20,000 audience rows takes more than one page",async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",25);
  transaction(()=>{
    for (let r=10;r<1010;r++) db().prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(r);
    for (let i=0;i<20;i++) for (let r=10;r<1010;r++) writeLine(db(),r,"b",at("b",i),"inherit");
    writeLine(db(),100,"b",at("b",22),"inherit");
  });
  downgradeMemorySchema(db(),15); restart(); // the open's page finishes chat a
  repair.repairPage(db());
  const c=decode(cursor());
  const read=Number(row("SELECT count(*) n FROM memory_deny_point WHERE thread_id='b' AND (lsn<? OR (lsn=? AND revoke_id<=?))",c.lsn,c.lsn,c.revoke)!.n);
  expect(c.stage).toBe(2);
  expect(read).toBeLessThanOrEqual(PAGE_COST/5+128);
  for (let n=0;n<20 && repair.repairPage(db())==="moved";n++);
  expect(cursor()).toBeUndefined();
  expect(verdict("b",22)).toBe("shown");
},120000);

// W15. A single mark with more source pins than an empty page can write stays intact.
for (const kind of ["point","range","merged"]) it(`W15 ${kind} cannot write a partial set of pins`,async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10);
  const scope=ensureBotScope(db(),"garden");
  transaction(()=>{
    const put=db().prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'active')");
    for(let i=0;i<600;i++) put.run("seed"+i,scope,"b","b4","seed"+i);
    if(kind==="point") writeLine(db(),100,"b",at("b",4),"inherit");
    else writeRange(db(),kind==="range"?100:-1,"b",at("b",2),at("b",6),kind==="range"?"inherit":"coalesced");
    writeLine(db(),101,"b",at("b",9),"inherit");
  });
  const marks=()=>all("SELECT lsn,revoke_id,reason FROM memory_deny_point WHERE thread_id='b' AND lsn=? UNION ALL SELECT from_lsn,revoke_id,reason FROM memory_deny_range WHERE thread_id='b'",at("b",4));
  const before=marks();
  const views=()=>[verdict("b",4),verdict("b",4,MEMBER)];
  expect(views()).toEqual(["withheld","withheld"]);
  downgradeMemorySchema(db(),15); restart();
  const costs:number[]=[];
  for(let n=0;n<10;n++){const result=repair.repairPage(db()); costs.push(lastPage()!.cost); if(result!=="moved") break;}
  expect(Math.max(...costs)).toBeLessThanOrEqual(PAGE_COST+FACT_MAX);
  expect(marks()).toEqual(before);
  expect(row("SELECT count(*) n FROM memory_deny_object WHERE kind='source' AND id LIKE 'seed%'")!.n).toBe(0);
  expect(views()).toEqual(["withheld","withheld"]);
  expect(verdict("b",9)).toBe("shown");
  expect(cursor()).toBeUndefined();
},120000);

// W15-RETRY. Both marks fit alone. Their combined pins do not fit one page.
it("W15-RETRY a point that fits a new page is retried intact",async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10);
  const scope=ensureBotScope(db(),"garden");
  transaction(()=>{
    const put=db().prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'active')");
    for(const i of [3,4]){
      writeLine(db(),100+i,"b",at("b",i),"inherit");
      for(let j=0;j<200;j++) put.run(i+"s"+j,scope,"b","b"+i,i+"s"+j);
    }
  });
  downgradeMemorySchema(db(),15); restart();
  const pins=()=>Number(row("SELECT count(*) n FROM memory_deny_object WHERE kind='source' AND revoke_id IN (103,104) AND (id LIKE '3s%' OR id LIKE '4s%')")!.n);
  repair.repairPage(db());
  expect([contentAt("b",3),contentAt("b",4),pins()]).toEqual([0,1,200]);
  restart(); await drain();
  expect([contentAt("b",3),contentAt("b",4),pins()]).toEqual([0,0,400]);
  expect(cursor()).toBeUndefined();
},120000);

// W15-ANCHOR. The replacement anchors themselves must fit before the old row moves.
for (const end of [63,72]) it(`W15-ANCHOR ${end} merged replacements count against the same page`,async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",75,i=>i>=2 && i<=61?{withheldFromBots:true}:{});
  writeRange(db(),-1,"b",at("b",0),at("b",end),"coalesced");
  writeLine(db(),101,"b",at("b",74),"inherit");
  const ranges=()=>all("SELECT from_lsn,revoke_id FROM memory_deny_range WHERE thread_id='b'");
  const before=ranges();
  downgradeMemorySchema(db(),15); restart(); await drain();
  expect(ranges()).toEqual(before);
  expect(verdict("b",74)).toBe("shown");
  expect(cursor()).toBeUndefined();
},120000);

// W15-POINT. Count attempts, including insertions that conflict with an earlier -2 row.
it("W15-POINT one audience insert per moved line in a page",async()=>{
  denseLine();
  downgradeMemorySchema(db(),15); restart();
  db().exec(`CREATE TEMP TABLE attempts(n INTEGER);
    CREATE TEMP TRIGGER count_moves BEFORE INSERT ON memory_deny_point WHEN NEW.revoke_id=-2
    BEGIN INSERT INTO attempts VALUES(1); END`);
  repair.repairPage(db());
  expect(row("SELECT count(*) n FROM attempts")!.n).toBe(1);
  expect(contentAt("b",4)).toBeLessThanOrEqual(610);
  expect(verdict("b",4,MEMBER)).not.toBe("shown");
  await drain();
  expect(contentAt("b",4)).toBe(0);
  expect(row("SELECT count(DISTINCT revoke_id) n FROM memory_deny_object WHERE kind='source' AND id IN (SELECT id FROM memory_sources WHERE thread_id='b' AND message_id='b4') AND revoke_id BETWEEN 100 AND 999")!.n).toBe(900);
  expect(cursor()).toBeUndefined();
},120000);

// W15-F2. A hit at the front of a long scan pays for only the rows it needed.
for (const kind of ["source","evidence"]) it(`W15-F2 ${kind} stops fetching after a decisive match`,async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10);
  const scope=ensureBotScope(db(),"garden");
  transaction(()=>{
    writeLine(db(),100,"b",at("b",3),"inherit");
    writeLine(db(),101,"b",at("b",8),"inherit");
    if(kind==="source"){
      const put=db().prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'deleted')");
      for(let j=0;j<600;j++) put.run("gone"+j,scope,"b","b3","gone"+j);
    }else{
      capture("b",3);
      const put=db().prepare("INSERT INTO memory_evidence VALUES('b3',1,'b3',1,?,?)");
      for(let j=1;j<=600;j++) put.run(j,j+5);
      db().exec("INSERT INTO memory_tombstones VALUES('gone','record','b3',1,NULL,1,'owner-forget',1)");
    }
  });
  downgradeMemorySchema(db(),15); restart();
  const calls=vi.spyOn(StatementSync.prototype,"all");
  try {
    repair.repairPage(db());
    const rows=calls.mock.results.flatMap(r=>r.type==="return"?r.value:[]);
    expect(rows.filter(r=>kind==="source"?String(r.id).startsWith("gone"):r.record_id==="b3").length).toBeLessThanOrEqual(1);
  } finally { calls.mockRestore(); }
  expect([contentAt("b",3),contentAt("b",8)]).toEqual([1,0]);
  expect(verdict("b",3)).not.toBe("shown");
},120000);

// W15-NOPIN. Capture was off when this line was written. Every delete still costs a move.
it("W15-NOPIN counts repeats with no captured source",async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10,i=>i===4?{memoryOff:true}:{});
  transaction(()=>walkRows("b",4,900));
  downgradeMemorySchema(db(),15); restart();
  expect(row("SELECT count(*) n FROM memory_sources WHERE thread_id='b' AND message_id='b4'")!.n).toBe(0);
  repair.repairPage(db());
  const moved=900-contentAt("b",4);
  expect(FACT+moved*ROW).toBeLessThanOrEqual(PAGE_COST);
  expect(moved).toBeGreaterThan(0);
  restart(); await drain();
  expect(contentAt("b",4)).toBe(0);
  expect(verdict("b",4,MEMBER)).toBe("withheld");
  expect(cursor()).toBeUndefined();
},120000);

// W15-LONG. Even a narrow range must inspect the lineage suffix for pins.
for(const kind of ["range","merged"]) it(`W15-LONG ${kind} reports the new whole-row boundary`,async()=>{
  chat("a",3); writeLine(db(),100,"a",at("a",1),"inherit");
  chat("b",10);
  writeRange(db(),kind==="range"?100:-1,"b",at("b",2),at("b",6),kind==="range"?"inherit":"coalesced");
  writeLine(db(),101,"b",at("b",9),"inherit");
  const no=Number(row("SELECT no FROM memory_thread_no WHERE thread_id='b'")!.no);
  const top=Number(row("SELECT max(lsn) m FROM memory_line_lineage WHERE thread_no=?",no)!.m);
  transaction(()=>{
    const put=db().prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,NULL,NULL,NULL)");
    for(let i=1;i<=10000;i++) put.run(no,top+i,"tail"+i);
  });
  const marks=()=>all("SELECT from_lsn,until_turn_lsn,revoke_id FROM memory_deny_range WHERE thread_id='b'");
  const before=marks();
  downgradeMemorySchema(db(),15); restart(); await drain();
  expect(marks()).toEqual(before);
  expect([verdict("b",4),verdict("b",4,MEMBER)]).toEqual(["withheld","withheld"]);
  expect(verdict("b",9)).toBe("shown");
  expect(cursor()).toBeUndefined();
},120000);

// W16. Consecutive ready chats without marks share one cursor commit, up to 16.
for (const n of [10,1000]) it(`W16-EMPTY N=${n}`,async()=>{
  for(let i=0;i<n;i++) chat("empty"+i+"-",1);
  chat("end",3); walkRows("end",1,1);
  downgradeMemorySchema(db(),15); restart();
  expect(cursor()).toEqual({done:0,cursor:Math.min(n,16),skipped:0});
  for(let i=16;i<n;i+=16){
    expect(repair.repairPage(db())).toBe("moved");
    expect(cursor()).toEqual({done:0,cursor:Math.min(n,i+16),skipped:0});
  }
  expect(verdict("end",1)).toBe("withheld");
  restart(); await drain();
  expect([verdict("end",1),verdict("end",1,MEMBER)]).toEqual(["shown","withheld"]);
  expect(cursor()).toBeUndefined();
},120000);

for(const kind of ["point","range","waiting","unready"]) it(`W16-FENCE ${kind}`,async()=>{
  chat("start",3); walkRows("start",1,1);
  chat("left",2); chat("right",2); chat("middle",4); chat("tail",4);
  if(kind==="point") walkRows("middle",1,1);
  if(kind==="range") writeRange(db(),100,"middle",at("middle",0),at("middle",3),"inherit");
  if(kind==="waiting") db().exec("INSERT INTO branch_change(thread_id,from_id,to_id) VALUES('middle','middle2','middle3')");
  walkRows("tail",1,1);
  downgradeMemorySchema(db(),15); restart();
  if(kind==="unready") db().exec("UPDATE thread_key SET state=0 WHERE thread_id='middle'");
  repair.repairPage(db());
  expect(cursor()).toEqual({done:0,cursor:3,skipped:0});
  if(kind==="waiting" || kind==="unready"){
    expect(repair.repairPage(db())).toBe("wait");
    expect(cursor()?.cursor).toBe(3);
    db().exec("DELETE FROM branch_change WHERE thread_id='middle'");
    if(kind==="unready") db().exec("UPDATE thread_key SET state=2 WHERE thread_id='middle'");
    walkRows("middle",1,1);
  }
  expect(verdict("middle",1)).toBe("withheld");
  restart();
  expect([verdict("middle",1),verdict("middle",1,MEMBER),verdict("tail",1)]).toEqual(["shown","withheld","withheld"]);
  await drain();
  expect(verdict("tail",1)).toBe("shown");
  expect(cursor()).toBeUndefined();
},120000);

// W16. The same source list applies to consecutive deletes, only within this transaction.
for(const n of [10,1000]) it(`W16-DENSE N=${n}`,async()=>{
  chat("first",2); walkRows("first",1,1);
  chat("next",4);
  const rec=capture("next",1,"sample");
  transaction(()=>walkRows("next",1,n));
  downgradeMemorySchema(db(),15); restart();
  let reads=0;
  db().function("watch_source",id=>{ if(id==="sample") reads++; return id; });
  db().exec("CREATE TEMP VIEW memory_sources AS SELECT watch_source(id) AS id,thread_id,message_id,state FROM main.memory_sources");
  try {
    repair.repairPage(db());
    expect(reads).toBe(2); // one fact check and one pin lookup
  } finally { db().exec("DROP VIEW temp.memory_sources"); }
  const gone=n-contentAt("next",1);
  expect(gone).toBeGreaterThan(0);
  expect(gone*2*PIN).toBeLessThanOrEqual(PAGE_COST);
  const pins=(id:string)=>Number(row("SELECT count(*) n FROM memory_deny_object WHERE kind='source' AND id=?",id)!.n);
  expect(pins("sample")).toBe(gone);
  if(n>gone) capture("next",1,"added");
  restart(); await drain();
  expect(pins("sample")).toBe(n);
  expect(pins("added")).toBe(n-gone);
  expect(cursor()).toBeUndefined();
  expect([verdict("next",1),verdict("next",1,MEMBER)]).toEqual(["shown","withheld"]);
  expect([state(rec),state(rec,MEMBER)]).toEqual(["withheld","withheld"]);
},120000);

for(const when of ["inside","after"]) it.skipIf(process.platform!=="linux")(`W16-CRASH ${when} the empty run`,async()=>{
  for(let i=0;i<32;i++) chat("empty"+i+"-",1);
  chat("tail",3); walkRows("tail",1,1);
  downgradeMemorySchema(db(),15); closeDatabase();
  const child=spawnSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",`
    import {readFileSync} from "node:fs";
    const {database}=await import("./server/database.ts");
    const {repairPage,repairTestHooks}=await import("./server/memory/s2rest-repair.ts");
    const m=process.env.S2REST_MUTANT??""; if(m in repairTestHooks) repairTestHooks[m]=true;
    const db=database();
    const crash=()=>{
      if(!readFileSync("/proc/"+process.pid+"/cmdline","utf8").includes("empty-run-crash")) throw Error("wrong child");
      process.kill(process.pid,"SIGKILL");
    };
    if(${when==="inside"}){
      db.function("stop_run",crash);
      db.exec("CREATE TEMP TRIGGER stop_run AFTER INSERT ON transcript_index_state WHEN NEW.name='revoke_repair_cursor' BEGIN SELECT stop_run(); END");
    }
    repairPage(db);
    if(${when==="after"}) crash();
    process.exit(0);
  `,"empty-run-crash"],{env:{...process.env,MURAGE_DATA_DIR:DATA_DIR},encoding:"utf8",timeout:60000});
  if(child.error || child.status) throw Error(child.error?.message ?? child.stderr);
  expect(child.signal).toBe("SIGKILL");
  const check=new DatabaseSync(join(DATA_DIR,"messages.db"),{readOnly:true});
  try {
    expect(check.prepare("SELECT cursor FROM transcript_index_state WHERE name='revoke_repair_cursor'").get()?.cursor).toBe(when==="inside"?16:32);
  } finally { check.close(); }
  restart(); await drain();
  expect(cursor()).toBeUndefined();
  expect([verdict("tail",1),verdict("tail",1,MEMBER)]).toEqual(["shown","withheld"]);
},120000);

// W16. Even a chat holding only a merged, audience or root mark needs its own page.
for(const kind of ["merged","audience","root"]) it(`W16-SINGLE ${kind}`,async()=>{
  chat("left",2); chat("right",2); chat("marked",4); chat("tail",4);
  if(kind==="merged") writeRange(db(),-1,"marked",at("marked",0),at("marked",3),"coalesced");
  else if(kind==="audience") writeLine(db(),-2,"marked",at("marked",1),"inherit");
  else writeLine(db(),100,"marked",at("marked",1),"forget");
  walkRows("tail",1,1);
  downgradeMemorySchema(db(),15); restart();
  expect(cursor()).toEqual({done:0,cursor:2,skipped:0});
  expect(repair.repairPage(db())).toBe("moved");
  expect(cursor()).toEqual({done:0,cursor:3,skipped:0});
  expect(verdict("tail",1)).toBe("withheld");
  await drain();
  expect(cursor()).toBeUndefined();
  expect(verdict("marked",1)).toBe(kind==="root"?"withheld":"shown");
  expect(verdict("marked",1,MEMBER)).toBe("withheld");
  expect(verdict("tail",1)).toBe("shown");
},120000);
