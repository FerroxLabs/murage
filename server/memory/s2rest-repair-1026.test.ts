// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// M19. The old walker no longer runs, so reproduce its on-disk output with its writers.
// Only a normal writable open and the revocation runner may change the old marks.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage, setActiveLeaf } from "../message-db.ts";
import type { Message } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { denyGeneration, denyLookup, memoryLookup } from "./deny-read.ts";
import { ensureBotScope } from "./lessons.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { FIRST_LSN, memoryRefKey, type MemoryRef } from "./lineage-types.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { commitRevoke } from "./revoke-commit.ts";
import { writeLine, writeMemory, writeRange } from "./revoke-marker.ts";
import { downgradeMemorySchema } from "./schema.ts";
import { repairPage, repairTestHooks } from "./s2rest-repair.ts";
import { deletedChatRepliesKeptFrom } from "./deleted-chat-reply.ts";
import { CONTENT, MEMBER } from "./testing/writetime-fixture.ts";

const db = database;
const row = (sql: string, ...args: (string | number)[]) => db().prepare(sql).get(...args);
const cursor = () => row("SELECT done,cursor,skipped FROM transcript_index_state WHERE name='revoke_repair_cursor'");
const at = (t: string, i: number) => Number(row("SELECT lsn FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND message_id=?", t, t+i)!.lsn);
const verdict = (t: string, i: number, reader = CONTENT) =>
  denyLookup(db(), { threadId:t, lines:[{messageId:t+i,author:"generated"}] }, reader).get(t+i)!.state;
const state = (ref: MemoryRef, reader = CONTENT) => memoryLookup(db(), [ref], reader).get(memoryRefKey(ref))!.state;
const owner = (t: string, ...ids: number[]) => ids.map(i => verdict(t,i));
const room = (t: string, ...ids: number[]) => ids.map(i => verdict(t,i,MEMBER));
const point = (t: string, i: number, reason="inherit", r=100) => writeLine(db(),r,t,at(t,i),reason);
const range = (t: string, i: number, end: number, reason="inherit", r=100) => writeRange(db(),r,t,at(t,i),at(t,end),reason);
const restart = () => { stopMemoryRevocation(); closeDatabase(); return db(); };
const drain = async () => { wakeMemoryRevocation(db, {pauseMs:1}); await memoryRevocationIdle(); };
const upgrade = async () => { downgradeMemorySchema(db(),15); restart(); await drain(); };

beforeEach(() => {
  stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, {recursive:true});
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
  // mutant runs (receipts.tsv): S2REST_MUTANT names one seam of s2rest-repair.ts repairTestHooks
  const mutant=process.env.S2REST_MUTANT ?? "";
  Object.assign(repairTestHooks,{skipFacts:mutant.startsWith("skip:")?mutant.slice(5):"",noAudienceRow:mutant==="noAudienceRow",noCursor:mutant==="noCursor",noCap:mutant==="noCap",skipOnWait:mutant==="skipOnWait",noPin:mutant==="noPin",noPageBound:mutant==="noPageBound"});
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

for (const n of [10,1000]) it(`W1 owner regains generated replies, room keeps disjoint windows N=${n}`, async () => {
  chat("b",n);
  transaction(()=>{ for(let i=0;i<n;i++) if(i!==5 && i!==9) point("b",i,["inherit","delete-conversation","upgrade-seed","retire"][i%4]!); });
  range("b",0,2); range("b",0,3,"retire",101); range("b",6,8);
  const before=room("b",1,3,5,7,9);
  expect(before).toEqual(["withheld","withheld","shown","withheld","shown"]);
  await upgrade();
  expect(owner("b",0,1,3,5,7,9,n-1)).toEqual(Array(7).fill("shown"));
  expect(room("b",1,3,5,7,9)).toEqual(before);
  expect(row("SELECT count(*) n FROM memory_deny_range WHERE thread_id='b' AND revoke_id=-2")!.n).toBe(2);
  expect(row("SELECT count(*) n FROM memory_deny_point WHERE thread_id='b' AND revoke_id=-2")!.n).toBe(n-2);
},60000);

// ASTRA c76d56a8a8 High (P4): memory readers judge a mark the same for every reader class (deny-read.ts lookupMemory), so the source
// captured at a moved line or inside a moved window is pinned under the old revoke id: the line returns to the owner, the memory does not.
it("W1-CAP a moved mark's line returns to the owner, the source captured there stays withheld for every reader",async()=>{
  chat("c",10);
  point("c",1); range("c",0,3); point("c",7);
  const src=(i:number)=>{ const s=row("SELECT id,revision FROM memory_sources WHERE thread_id='c' AND message_id=?","c"+i); expect(s).toBeTruthy(); return {kind:"source",id:String(s!.id),version:Number(s!.revision)} as MemoryRef; };
  const refs=[src(1),src(2),src(7)];
  const before=room("c",1,2,7), memory=refs.flatMap(ref=>[state(ref),state(ref,MEMBER)]);
  expect(memory.slice(0,4)).toEqual(Array(4).fill("withheld"));
  await upgrade();
  expect(owner("c",1,2,7)).toEqual(["shown","shown","shown"]);
  expect(room("c",1,2,7)).toEqual(before);
  expect(refs.flatMap(ref=>[state(ref),state(ref,MEMBER)])).toEqual(memory);
});

for (const fact of ["hidden","source","support","sibling","edit","copy","branch-switch","regenerate","bounded","off-branch","citation"]) {
  it(`W2 keeps ${fact} and restores an unrelated reply`,async()=>{
    chat("b",10,i=>i===3 && fact==="hidden"? {withheldFromBots:true} : i===3 && fact==="copy"? {copyOf:{threadId:"gone",messageIds:["old"]}} : {});
    if(fact==="source"||fact==="support") {
      capture("b",3);
      if(fact==="source") db().exec("UPDATE memory_sources SET state='deleted' WHERE id='b3'");
      else db().exec("INSERT INTO memory_tombstones VALUES('old','record','b3',1,NULL,1,'owner-forget',1)");
    }
    if(fact==="off-branch") {
      setActiveLeaf("b","b2");
      appendMessage("b",{id:"new",role:"bot",kind:"text",text:"kept",parentId:"b2",at:25});
    }
    const reason=({sibling:"forget-kept",edit:"edit",citation:"forget","branch-switch":"branch-switch",regenerate:"regenerate"} as Record<string,string>)[fact]??"upgrade-seed";
    point("b",0);
    point("b",3,reason);
    range("b",3,6,fact==="bounded"?"branch-switch:until":reason);
    await upgrade();
    expect(verdict("b",4)).toBe("withheld");
    if(fact!=="off-branch") expect(verdict("b",9)).toBe("shown");
    expect(verdict("b",0)).toBe("shown");
  });
}

// Opus self-review High (f3 without an oracle): a chat whose stored leaf is gone has no branch to test lines against; nothing moves.
it("W2-NOLEAF a chat with no usable active leaf keeps every walk mark",async()=>{
  chat("b",10);
  point("b",4); range("b",3,6);
  db().prepare("UPDATE thread_state SET active_leaf_id='gone' WHERE thread_id='b'").run();
  expect(db().prepare("SELECT changes() n").get()!.n).toBe(1);
  await upgrade();
  expect(owner("b",4,5)).toEqual(["withheld","withheld"]);
});

it("W3 merged window re-anchors only after the first real forget",async()=>{
  chat("b",10,i=>i===3||i===5?{withheldFromBots:"forgotten"}:{});
  range("b",0,7,"coalesced",-1);
  const before=room("b",1,4,6,9);
  await upgrade();
  expect(verdict("b",1)).toBe("shown");
  expect(owner("b",4,6,9)).toEqual(["withheld","withheld","shown"]);
  expect(room("b",1,4,6,9)).toEqual(before);
  expect(db().prepare("SELECT from_lsn f FROM memory_deny_range WHERE revoke_id=-1 ORDER BY f").all()).toEqual([3,5].map(i=>({f:at("b",i)})));
});

for(const mode of ["cap","unplaced","switch"]) it(`W3 keeps the whole merged range on ${mode}`,async()=>{
  chat("b",70,i=>mode==="cap" && i>=3 && i<=66?{withheldFromBots:true}:{});
  if(mode==="switch"){setActiveLeaf("b","b60"); setActiveLeaf("b","b69");}
  writeRange(db(),-1,"b",mode==="unplaced"?FIRST_LSN:at("b",0),at("b",67),"coalesced");
  const rows=()=>db().prepare("SELECT * FROM memory_deny_range WHERE thread_id='b'").all();
  const before=rows(), view=room("b",1,68);
  chat("other"); point("other",2);
  await upgrade();
  expect(verdict("b",1)).toBe("withheld");
  expect(rows()).toEqual(before);
  expect(room("b",1,68)).toEqual(view);
  expect(verdict("other",2)).toBe("shown");
});

// Object rows never move (ASTRA c76d56a8a8 High, P4): a live record's row binds every reader as before.
it("W4 object rows are untouched, live or not",async()=>{
  chat("b"); chat("gone");
  const live=capture("b",1), dead=capture("b",2), mixed=capture("b",3), deleted=capture("gone",1);
  db().exec("INSERT INTO memory_evidence VALUES('b3',1,'gone1',1,0,5); INSERT INTO memory_deny VALUES('thread','gone',1,1); INSERT INTO memory_tombstones VALUES('x','record','b2',NULL,NULL,1,'owner-forget',1)");
  const source={kind:"source",id:"b1",version:1} as const;
  const skill={kind:"skill",id:"skill",version:1} as const;
  for(const ref of [live,dead,mixed,deleted,source,skill]) writeMemory(db(),150,ref.kind,ref.id,1);
  point("gone",1);
  const view=[state(live),state(source),state(live,MEMBER),state(source,MEMBER)];
  await upgrade();
  expect([state(live),state(source),state(live,MEMBER),state(source,MEMBER)]).toEqual(view);
  for(const ref of [live,source,dead,mixed,deleted,skill]) expect(row("SELECT revoke_id FROM memory_deny_object WHERE kind=? AND id=?",ref.kind,ref.id)?.revoke_id).toBe(150);
  expect(row("SELECT revoke_id FROM memory_deny_point WHERE thread_id='gone'")?.revoke_id).toBe(100);
});

it("W6/W7 restart resumes, a forget between pages survives, completion is idle",async()=>{
  chat("first"); point("first",1); chat("next"); point("next",1);
  downgradeMemorySchema(db(),15);
  restart();
  expect(verdict("first",1)).toBe("shown");
  expect(cursor()).toEqual({done:0,cursor:1,skipped:0});
  expect(verdict("next",1)).toBe("withheld");
  commitRevoke(db(),{kind:"line",cause:"forget",threadId:"next",messageIds:["next3"]});
  const gen=denyGeneration(db());
  restart(); await drain();
  expect(verdict("next",4)).toBe("withheld");
  expect(verdict("next",1)).toBe("shown");
  expect(cursor()).toBeUndefined();
  expect(denyGeneration(db())).toBe(gen+1);
  restart(); await drain();
  expect(denyGeneration(db())).toBe(gen+1);
});

// W7 (guard, mutant "facts read before the page's transaction"): a fact that lands between two pages and writes no line mark of its own
// (the record captured at next3 is tombstoned) must be read inside next's own page, so next3's walk mark stays for the owner.
it("W7b a fact added between pages is read in the chat's own page",async()=>{
  chat("first"); point("first",1); chat("next"); point("next",3); capture("next",3);
  downgradeMemorySchema(db(),15);
  restart();
  expect(cursor()).toEqual({done:0,cursor:1,skipped:0});
  db().exec("INSERT INTO memory_tombstones VALUES('late','record','next3',1,NULL,1,'owner-forget',1)");
  restart(); await drain();
  expect(cursor()).toBeUndefined();
  expect(verdict("next",3)).toBe("withheld");
});

// Opus self-review H2 (gate (g), ceiling 100 ms a page): one chat in one transaction measured 111 ms at N=1000 and 1.5 s at N=10,000,
// with the writer held and the first page run at open. A page reads at most 256 of a chat's lines; a restart between two pages of
// one chat resumes inside it, and the verdicts end as one page would leave them.
it("W11 a busy chat is repaired in bounded pages, a restart inside the chat resumes",async()=>{
  const n=1000;
  chat("a",3); point("a",1); chat("b",n);
  transaction(()=>{ for(let i=0;i<n;i++) if(i!==5 && i!==900) point("b",i,["inherit","delete-conversation","upgrade-seed","retire"][i%4]!); });
  range("b",0,2); range("b",600,603,"retire",101);
  const before=room("b",1,5,601,900,n-1);
  downgradeMemorySchema(db(),15); restart();
  const writes:number[]=[];
  const page=()=>{ const t0=Number(row("SELECT total_changes() n")!.n); const out=repairPage(db()); writes.push(Number(row("SELECT total_changes() n")!.n)-t0); return out; };
  expect(page()).toBe("moved");
  expect(writes[0]).toBeLessThanOrEqual(3*256+8);
  expect(Number(cursor()!.done)%8).toBe(2);
  restart();
  while(page()==="moved") if(writes.length>20) break;
  expect(Math.max(...writes)).toBeLessThanOrEqual(3*256+8);
  expect(cursor()).toBeUndefined();
  expect(owner("b",0,1,601,n-1)).toEqual(Array(4).fill("shown"));
  expect(room("b",1,5,601,900,n-1)).toEqual(before);
  expect(row("SELECT count(*) n FROM memory_deny_point WHERE thread_id='b' AND revoke_id=-2")!.n).toBe(n-2);
},60000);

// ASTRA 2be47c2efc High (gate (g)): a -1 row is re-anchored only if its lines fit in the last page's line budget (256); a wider one
// stays whole (fail closed: hidden for the owner as on 1.0.25), so no page reads a whole chat. Narrow -1 rows still re-anchor (W3).
it("W12 a merged window wider than a page stays whole",async()=>{
  chat("b",1000,i=>i===300?{withheldFromBots:"forgotten"}:{});
  range("b",0,600,"coalesced",-1);
  const before=room("b",100,300,700);
  await upgrade();
  expect(owner("b",100,300,700)).toEqual(["withheld","withheld","shown"]);
  expect(room("b",100,300,700)).toEqual(before);
  expect(db().prepare("SELECT from_lsn f FROM memory_deny_range WHERE revoke_id=-1 ORDER BY f").all()).toEqual([{f:at("b",0)}]);
},60000);

it("W8 a pending branch change waits at the same chat",async()=>{
  chat("b"); point("b",2);
  db().exec("INSERT INTO branch_change(thread_id,from_id,to_id) VALUES('b','b8','b9')");
  downgradeMemorySchema(db(),15); restart();
  expect(verdict("b",2)).toBe("withheld");
  db().exec("DELETE FROM branch_change WHERE thread_id='b'");
  await drain();
  expect(verdict("b",2)).toBe("shown");
});

// Kill the process that owns the transaction, leaving SQLite to recover its own WAL.
for (const when of ["in page","between pages"]) it.skipIf(process.platform!=="linux")(`W6 crash ${when}`,()=>{
  chat("a"); point("a",2); chat("b"); point("b",2);
  downgradeMemorySchema(db(),15);
  closeDatabase();
  const child=spawnSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",`
    import {readFileSync} from "node:fs";
    import {DatabaseSync} from "node:sqlite";
    const crash=()=>{
      if(!readFileSync("/proc/"+process.pid+"/cmdline","utf8").includes("s2rest-crash")) throw Error("wrong child");
      process.kill(process.pid,"SIGKILL");
    };
    const prepare=DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare=function(sql,...args){
      if(sql.includes("memory_deny_point") && sql.includes("DELETE") && ${when==="in page"}){
        this.function("stop_page",crash);
        this.exec("CREATE TEMP TRIGGER IF NOT EXISTS stop_page AFTER DELETE ON memory_deny_point WHEN OLD.revoke_id=100 BEGIN SELECT stop_page(); END");
      }
      return prepare.call(this,sql,...args);
    };
    const {database,closeDatabase}=await import("./server/database.ts");
    database();
    if(${when==="between pages"}) crash();
    closeDatabase();
    process.exit(0);
  `,"s2rest-crash"],{env:{...process.env,MURAGE_DATA_DIR:DATA_DIR},encoding:"utf8",timeout:30000});
  if(child.error || child.status) throw Error(child.error?.message ?? child.stderr);
  const check=new DatabaseSync(join(DATA_DIR,"messages.db"),{readOnly:true});
  try {
    const marks=check.prepare("SELECT thread_id,revoke_id FROM memory_deny_point ORDER BY thread_id").all();
    const progress=check.prepare("SELECT cursor FROM transcript_index_state WHERE name='revoke_repair_cursor'").get();
    expect(marks.map(m=>m.revoke_id)).toEqual([when==="in page"?100:-2,100]);
    expect(progress?.cursor??0).toBe(when==="in page"?0:1);
  } finally {check.close();}
  restart();
  expect(verdict("a",2)).toBe("shown");
  expect(child.signal).toBe("SIGKILL");
  expect(verdict("b",2)).toBe(when==="in page"?"withheld":"shown");
},60000);

// P4 for the owner's room (MAIN r382, DELCHATMOVED). A room reads its lines as a content reader, which skips the audience id the marks moved
// to, so it asks deletedChatRepliesKeptFrom what no member is handed (room-transcript.ts). Real path: server/delchat-midupdate-1026-api.test.ts.
const handedToNone = (t: string, n = 10) => [...deletedChatRepliesKeptFrom(db(), null, t, [t, ...Array.from({ length: n }, (_, i) => t + i)])];
for (const reason of ["inherit", "delete-conversation", "upgrade-seed", "retire"]) it(`P4-ROOM a moved ${reason} mark is still handed to no room member`, async () => {
  chat("b"); point("b", 1, reason); range("b", 4, 7, reason);
  expect(handedToNone("b"), "SETUP not moved yet").toEqual([]);
  await upgrade();
  expect(owner("b", 1, 5, 6), "THE OWNER'S CHAT").toEqual(["shown", "shown", "shown"]);
  expect(handedToNone("b"), "A ROOM").toEqual(["b1", "b5", "b6", "b7"]);
});
it("P4-ROOM a merged window the repair moved stays bound", async () => {
  chat("m", 10); range("m", 0, 7, "coalesced", -1);
  await upgrade();
  expect(owner("m", 1, 6), "THE OWNER'S CHAT").toEqual(["shown", "shown"]);
  expect(handedToNone("m"), "A ROOM").toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
});
// MAIN r396 (1), r403 (1): a moved mark never widens and never narrows; an ordinary merged span on the same line stays an ordinary one beside it.
for (const [name, moved, merged] of [["longer", 5, 8], ["shorter", 8, 5]] as const) it(`P4-ROOM on one line, a moved window and a ${name} merged audience one stay two spans`, async () => {
  chat("c", 10); range("c", 2, merged, "coalesced-audience", -2); range("c", 2, moved);
  const guests = room("c", ...Array.from({ length: 10 }, (_, i) => i));
  await upgrade();
  const bound = Array.from({ length: moved - 2 }, (_, i) => `c${i + 3}`);
  expect(handedToNone("c"), "A ROOM: the moved window alone").toEqual(bound);
  expect(room("c", ...Array.from({ length: 10 }, (_, i) => i)), "A ROOM WITH ANOTHER PERSON: both, as before").toEqual(guests);
  db().prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(500)").run();
  for (let i = 0; i < 70; i++) writeRange(db(), 500, "c", at("c", 2) + 1 + i, at("c", 9), "receipt-revoked");
  expect(handedToNone("c"), "AFTER A LATER MERGE").toEqual(bound);
});
it("P4-ROOM a moved window stays as it is when 64 audience windows of the chat merge, one of them on its own line, and a chat with none moved is not bound by the merge", async () => {
  chat("b", 80); range("b", 1, 4); chat("o", 80);
  await upgrade();
  db().prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(500)").run();
  for (const t of ["b", "o"]) { range(t, 1, 70, "receipt-revoked", 500); for (let i = 6; i < 76; i++) range(t, i, i + 2, "receipt-revoked", 500); }
  expect(row("SELECT count(*) n FROM memory_deny_range WHERE thread_id='b' AND reason='coalesced-audience'")!.n, "SETUP merged").toBe(1);
  expect(handedToNone("b", 80), "MOVED: the same three replies, no more").toEqual(["b2", "b3", "b4"]);
  expect(handedToNone("o", 80), "NONE MOVED").toEqual([]);
  const guests = (t: string) => room(t, ...Array.from({ length: 80 }, (_, i) => i));
  expect(guests("b"), "A ROOM WITH ANOTHER PERSON loses nothing it was kept from").toEqual(guests("o"));
});
it("P4-ROOM moved windows do not count towards the merge of the ordinary ones", async () => {
  chat("b", 80); for (let i = 0; i < 40; i++) range("b", 2 * i, 2 * i + 1);
  await upgrade();
  expect(row("SELECT count(*) n FROM memory_deny_range WHERE thread_id='b' AND revoke_id=-2")!.n, "SETUP moved").toBe(40);
  db().prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(500)").run();
  for (let i = 0; i < 30; i++) range("b", 2 * i + 1, 2 * i + 2, "receipt-revoked", 500);
  expect(row("SELECT count(*) n FROM memory_deny_range WHERE thread_id='b' AND revoke_id=500")!.n, "NOT MERGED at thirty").toBe(30);
});
