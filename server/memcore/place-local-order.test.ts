// W-PLACE-ORDER (DESIGN-MEMRAW-1025 section 4; MAIN-RULING 2026-11-28 on MEMBENCH-FINAL, the condition on (c-)):
// a shared reply never ranks on owner-only text. Entry point: MemoryIndex.search (the index both recall and
// memory_search call); the HTTP/turn path does not exist until the cutover, see CHECKLIST.md.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "../testing/sqlite-metered.ts";
import { MemoryIndex, type IndexedMemory } from "./index.ts";

const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function open(){const dir=mkdtempSync(join(tmpdir(),"memcore-order-"));dirs.push(dir);return new MemoryIndex(join(dir,"index.db"));}
const row=(id:string,scopeId:string,text:string,at:number):IndexedMemory=>({id,version:1,scopeId,text,deleted:false,at});

// The room holds two records. Each matches one of the two query words. The ids sort against time on purpose.
const ROOM=[row("room-a-old","room:r1","the kettle is in the kitchen",1_000),row("room-b-new","room:r1","the ladder is in the garage",2_000)];
const ALLOWED=ROOM.map(({id,version})=>({id,version}));
const QUERY="kettle ladder";
/** Owner-only text that makes one query word common in the whole file (so corpus-wide BM25 scores it low). */
const ownerOnly=(word:string)=>Array.from({length:40},(_,n)=>row(`private-${word}-${n}`,"direct:bot",`private note ${n} about the ${word}`,5_000+n));
const PLACES=["room:r1"];function sharedOrder(privateWord:string|null,audience:"owner"|"shared"="shared"){
  const index=open();
  index.upsert([...ROOM,...(privateWord?ownerOnly(privateWord):[])]);
  const order=index.search(QUERY,ALLOWED,null,"none",20,audience,PLACES).hits.map(hit=>hit.id);
  index.close();
  return order;
}

describe("shared audiences rank on their own place only",()=>{
  it("W-PLACE-ORDER: owner-only text never changes a room's order (ties go to the newest)",()=>{
    const alone=sharedOrder(null),kettleHeavy=sharedOrder("kettle"),ladderHeavy=sharedOrder("ladder");
    expect({alone,kettleHeavy,ladderHeavy}).toEqual({alone:["room-b-new","room-a-old"],kettleHeavy:["room-b-new","room-a-old"],ladderHeavy:["room-b-new","room-a-old"]});
  });
  it("GUARD-TERMS: more distinct query words matched ranks first, before time",()=>{
    const index=open();
    index.upsert([...ROOM,row("room-z-both","room:r1","kettle next to the ladder",500),...ownerOnly("kettle")]);
    const hits=index.search(QUERY,[...ALLOWED,{id:"room-z-both",version:1}],null,"none",20,"shared",PLACES).hits;
    index.close();
    expect(hits.map(hit=>hit.id)).toEqual(["room-z-both","room-b-new","room-a-old"]);
  });
  it("GUARD-ALL: every lexical match in the place is returned, none outside it",()=>{
    const index=open();
    index.upsert([...ROOM,...ownerOnly("kettle")]);
    const hits=index.search(QUERY,ALLOWED,null,"none",20,"shared",PLACES).hits;
    index.close();
    expect(hits.map(hit=>hit.id).sort()).toEqual(["room-a-old","room-b-new"]);
    expect(hits.every(hit=>hit.lexical===true)).toBe(true);
  });
  it("GUARD-OWNER-BM25: the owner alone still gets BM25 order (the rarer word first)",()=>{
    expect(sharedOrder("kettle","owner")).toEqual(["room-b-new","room-a-old"]);
    expect(sharedOrder("ladder","owner")).toEqual(["room-a-old","room-b-new"]);
  });
  it("GUARD-DEFAULT: a caller that names no audience gets the shared order",()=>{
    const index=open();
    index.upsert([...ROOM,...ownerOnly("ladder")]);
    const order=index.search(QUERY,ALLOWED,null,"none",undefined,undefined,PLACES).hits.map(hit=>hit.id);
    index.close();
    expect(order).toEqual(["room-b-new","room-a-old"]);
  });
  it("W-PLACE-UPGRADE: an index file written before the time column opens, keeps its rows and ranks (unknown time = 0, then id)",()=>{
    const dir=mkdtempSync(join(tmpdir(),"memcore-order-"));dirs.push(dir);
    const old=new DatabaseSync(join(dir,"index.db"));
    old.exec(`CREATE TABLE entries(id TEXT NOT NULL,version INTEGER NOT NULL,scope_id TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,version));
      CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61');
      CREATE TABLE lexical_keys(id TEXT NOT NULL,version INTEGER NOT NULL,fts_rowid INTEGER NOT NULL UNIQUE,PRIMARY KEY(id,version));`);
    for(const record of ROOM){
      old.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(record.id,record.version,record.scopeId,record.text);
      const fts=old.prepare("INSERT INTO lexical VALUES(?,?,?)").run(record.id,record.version,record.text);
      old.prepare("INSERT INTO lexical_keys VALUES(?,?,?)").run(record.id,record.version,fts.lastInsertRowid);
    }
    old.close();
    const again=new MemoryIndex(join(dir,"index.db"));
    const order=again.search(QUERY,ALLOWED,null,"none",20,"shared",PLACES).hits.map(hit=>hit.id);
    again.upsert([row("room-c-late","room:r1","a second kettle",9_000)]);
    const after=again.search(QUERY,[...ALLOWED,{id:"room-c-late",version:1}],null,"none",20,"shared",PLACES).hits.map(hit=>hit.id);
    again.close();
    expect({order,after}).toEqual({order:["room-a-old","room-b-new"],after:["room-c-late","room-a-old","room-b-new"]});
  });
});
