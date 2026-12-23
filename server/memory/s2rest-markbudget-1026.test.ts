// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// M19 page budget (MAIN-RULING :35380 on :35363). Witness for the bounded-work redesign; owners: witness = q1026-s2rest-design,
// redesign = Fable designer via laptop MAIN, rulings = MAIN. The old walker no longer runs, so reproduce its on-disk output with its writers.
// Only a normal writable open and the revocation runner may change the old marks.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { denyLookup, memoryLookup } from "./deny-read.ts";
import { ensureBotScope } from "./lessons.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { memoryRefKey, type MemoryRef } from "./lineage-types.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { writeLine } from "./revoke-marker.ts";
import { downgradeMemorySchema } from "./schema.ts";
import { repairPage, repairTestHooks } from "./s2rest-repair.ts";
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
const restart = () => { stopMemoryRevocation(); closeDatabase(); return db(); };

beforeEach(() => {
  stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, {recursive:true});
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1"); const m=process.env.S2REST_MUTANT ?? ""; if (m in repairTestHooks) (repairTestHooks as Record<string, unknown>)[m]=true; // mutant runs (receipts.tsv)
});
afterEach(() => { stopMemoryRevocation(); closeDatabase(); });

function chat(t: string, n: number) {
  transaction(() => {
    appendMessage(t,{id:t,at:1,role:"user",kind:"text",text:t});
    for (let i=0;i<n;i++) {
      const turn=openTurnLineage(db(),{threadId:t,turnId:t+i});
      try { appendMessage(t,{id:t+i,at:2+i,role:"bot",kind:"text",text:t+i,parentId:i?t+(i-1):t}); }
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

// Gate (g) on the 12-08 copy (r12/r13): pages of 256 lines took up to 1.31 s in chats with 0.2-1.3 M point rows, because a page moves
// (insert + delete + pin) EVERY mark row on its lines (s2rest-repair.ts:121-129). The shape here: few lines, many walk marks per line
// (one per old revoke id), sources captured at some lines (pin work per moved row). A page's writes must stay within the same budget
// W11 holds a line-dense page to, whatever the mark density; the chat still ends repaired as one page would leave it.
it("W13 a mark-dense chat is repaired in pages bounded by mark rows, not lines",async()=>{
  const lines=40, perLine=100;
  chat("a",3); point("a",1); chat("b",lines);
  const recs=[3,17,31].map(i=>capture("b",i));
  transaction(()=>{ for(let i=0;i<lines;i++) if(i!==7) for(let r=0;r<perLine;r++) point("b",i,["inherit","delete-conversation","upgrade-seed","retire"][r%4]!,100+r); });
  const before=room("b",0,7,17,lines-1); const memBefore=recs.map(r=>state(r,MEMBER)); const ownBefore=recs.map(r=>state(r));
  expect(owner("b",0,17,lines-1)).toEqual(Array(3).fill("withheld"));
  downgradeMemorySchema(db(),15); restart();
  const writes:number[]=[];
  const page=()=>{ const t0=Number(row("SELECT total_changes() n")!.n); const out=repairPage(db()); writes.push(Number(row("SELECT total_changes() n")!.n)-t0); return out; };
  while(page()==="moved") if(writes.length>200) break;
  expect(Math.max(...writes)).toBeLessThanOrEqual(3*256+8);
  expect(cursor()).toBeUndefined();
  expect(owner("b",0,17,lines-1)).toEqual(Array(3).fill("shown"));
  expect(room("b",0,7,17,lines-1)).toEqual(before);
  expect(recs.map(r=>state(r,MEMBER))).toEqual(memBefore);
  expect(recs.map(r=>state(r))).toEqual(ownBefore);
  expect(row("SELECT count(*) n FROM memory_deny_point WHERE thread_id='b' AND revoke_id<>-2")!.n).toBe(0);
},120000);
