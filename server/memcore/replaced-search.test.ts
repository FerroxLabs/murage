// W-REPLACED-SEARCH (MAIN-RULING 2026-11-28T22:15Z item 3, "replaces vs memory_search"): once the owner corrects or
// archives a saved note, a search never returns the record that note rests on. Entry point: MemoryIndex.search, the
// one index both recall and memory_search call; the HTTP/turn path does not exist until the cutover (CHECKLIST.md).
// The note rows are written with plain SQL so this file runs unchanged on the pre-fix sha.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "../testing/sqlite-metered.ts";
import { MemoryIndex, type IndexedMemory } from "./index.ts";

const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const row=(id:string,text:string,at:number):IndexedMemory=>({id,version:1,scopeId:"direct:b1",text,deleted:false,at});
const RECORDS=[row("rec-old","the door code is 1111",1_000),row("rec-new","the door code is 2222",2_000),row("rec-plain","the door code sheet is in the drawer",500)];
const ALLOWED=RECORDS.map(({id,version})=>({id,version}));
interface NoteRow {id:string;place:string;record:string;replaces?:string;archived?:number}
function fixture(notes:NoteRow[]){
  const dir=mkdtempSync(join(tmpdir(),"memcore-replaced-"));dirs.push(dir);
  const index=new MemoryIndex(join(dir,"recall.db"));
  index.upsert(RECORDS);
  for(const record of RECORDS)index.vector(record,"m",0,[1,0]);
  const raw=new DatabaseSync(join(dir,"recall.db"));
  raw.exec("CREATE TABLE IF NOT EXISTS notes(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,bot TEXT NOT NULL,place TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL,pinned INTEGER NOT NULL DEFAULT 1,archived INTEGER NOT NULL DEFAULT 0,replaces TEXT,kind TEXT NOT NULL DEFAULT 'note',record TEXT,idem TEXT)");
  for(const note of notes)raw.prepare("INSERT INTO notes(id,bot,place,text,at,archived,replaces,record) VALUES(?,?,?,?,?,?,?,?)").run(note.id,"b1",note.place,`note ${note.id}`,1_000,note.archived??0,note.replaces??null,note.record);
  raw.close();
  return index;
}
const corrected=(place:string):NoteRow[]=>[{id:"n-old",place,record:"rec-old"},{id:"n-new",place,record:"rec-new",replaces:"n-old"}];
const CORRECTED=corrected("direct:b1");
// The shared leg reads as a room: its correction is a note of that room (ASTRA ec582c9883: the owner's private note must not reach it).
const ROOM=["room:r1"],OWNER=["direct:b1","workspace","room:r1"];
const LEGS={
  "owner lexical (BM25)":(index:MemoryIndex)=>index.search("door code",ALLOWED,null,"none",20,"owner"),
  "shared lexical (place-local)":(index:MemoryIndex)=>index.search("door code",ALLOWED,null,"none",20,"shared",ROOM),
  "vector":(index:MemoryIndex)=>index.search("unmatched",ALLOWED,[1,0],"m",20,"owner"),
};

describe("a replaced or archived note's record never comes back from search",()=>{
  for(const [leg,search] of Object.entries(LEGS))it(`W-REPLACED-SEARCH ${leg}: the corrected record is not returned; the correction and unrelated records are`,()=>{
    const index=fixture(leg.startsWith("shared")?corrected("room:r1"):CORRECTED);
    const ids=search(index).hits.map(hit=>hit.id).sort();
    index.close();
    expect(ids).toEqual(["rec-new","rec-plain"]);
  });
  it("W-ARCHIVED-SEARCH: an archived note's record is not returned",()=>{
    const index=fixture([{id:"n-old",place:"direct:b1",record:"rec-old",archived:1}]);
    const ids=LEGS["owner lexical (BM25)"](index).hits.map(hit=>hit.id).sort();
    index.close();
    expect(ids).toEqual(["rec-new","rec-plain"]);
  });
  it("GUARD-CROSS-PLACE: a note in a room that names the owner's private note does not hide its record",()=>{
    const index=fixture([{id:"n-old",place:"direct:b1",record:"rec-old"},{id:"n-room",place:"room:r1",record:"rec-new",replaces:"n-old"}]);
    const ids=LEGS["owner lexical (BM25)"](index).hits.map(hit=>hit.id).sort();
    index.close();
    expect(ids).toEqual(["rec-new","rec-old","rec-plain"]);
  });
});

// W-PRIVATE-NOTE-ROOM (ASTRA ec582c9883 High): what the owner archives or corrects in a place the reader cannot read
// never changes that reader's search. Each row is the same three records and the same query; only the note rows differ.
const ALL=["rec-new","rec-old","rec-plain"],SEARCHES={
  "shared lexical":(index:MemoryIndex,reader?:string[])=>index.search("door code",ALLOWED,null,"none",20,"shared",reader),
  "shared vector":(index:MemoryIndex,reader?:string[])=>index.search("unmatched",ALLOWED,[1,0],"m",20,"shared",reader),
};
const OUTSIDE:Array<[string,NoteRow[],string[]]>=[
  ["an owner-only note archived",[{id:"n-old",place:"direct:b1",record:"rec-old",archived:1}],ROOM],
  ["an owner-only note corrected",corrected("direct:b1"),ROOM],
  ["a workspace note archived",[{id:"n-old",place:"workspace",record:"rec-old",archived:1}],ROOM],
  ["another room's note archived",[{id:"n-old",place:"room:r2",record:"rec-old",archived:1}],ROOM],
];
describe("a note outside the reader's places never changes the reader's search",()=>{
  for(const [name,notes,reader] of OUTSIDE)for(const [leg,search] of Object.entries(SEARCHES))it(`W-PRIVATE-NOTE-ROOM ${name}, ${leg}: the room gets what it gets with no note at all`,()=>{
    const index=fixture(notes),bare=fixture([]);
    const got=search(index,reader).hits.map(hit=>hit.id),same=search(bare,reader).hits.map(hit=>hit.id);
    index.close();bare.close();
    expect({got,sorted:[...got].sort()}).toEqual({got:same,sorted:ALL});
  });
  for(const [leg,search] of Object.entries(SEARCHES))it(`W-ROOM-OWN-NOTE ${leg}: the room's own archived note still hides its record from the room`,()=>{
    const index=fixture([{id:"n-old",place:"room:r1",record:"rec-old",archived:1}]);
    const ids=search(index,ROOM).hits.map(hit=>hit.id).sort();
    index.close();
    expect(ids).toEqual(["rec-new","rec-plain"]);
  });
  it("W-OWNER-PLACES: the owner alone, with places named, is hidden from by a note in one of them and not by a guest's",()=>{
    const index=fixture([{id:"n-old",place:"room:r1",record:"rec-old",archived:1},{id:"n-guest",place:"guest:b1:p9",record:"rec-new",archived:1}]);
    const ids=index.search("door code",ALLOWED,null,"none",20,"owner",OWNER).hits.map(hit=>hit.id).sort();
    index.close();
    expect(ids).toEqual(["rec-new","rec-plain"]);
  });
  const NO_PLACES:Array<[string,string[]|undefined,"owner"|"shared"]>=[["names no places",undefined,"shared"],["has an empty place list",[],"shared"],["is the owner with an empty place list",[],"owner"]];
  for(const [name,reader,audience] of NO_PLACES)for(const [leg,[query,embedding,model]] of Object.entries({lexical:["door code",null,"none"],vector:["unmatched",[1,0],"m"]} as const))it(`W-SHARED-NO-PLACES ${leg}: a search that ${name} reads nothing and says so, with or without notes`,()=>{
    const index=fixture([{id:"n-old",place:"direct:b1",record:"rec-old",archived:1}]),bare=fixture([]);
    const search=(from:MemoryIndex)=>from.search(query,ALLOWED,embedding&&[...embedding],model,20,audience,reader);
    const seen=[search(index),search(bare)].map(result=>({hits:result.hits.map(hit=>hit.id),noPlaces:"noPlaces" in result}));
    index.close();bare.close();
    expect(seen).toEqual([{hits:[],noPlaces:true},{hits:[],noPlaces:true}]);
  });
});
