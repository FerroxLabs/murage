// Rows for the 1.0.25 note rows (MAIN-RULING 2026-11-28T22:15Z items 1, 2, 4; DESIGN-MEMRAW-1025 sections 4, 5, 6).
// Entry points: saveNote / readPinned / MemoryIndex.forget directly. The memory_save door, the approval and the
// turn render that will call them do not exist until the cutover (CHECKLIST.md), so these are NOT production-path
// witnesses, and no earlier sha has this module (there is no base run for this file; see receipts.tsv for mutants).
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryIndex } from "./index.ts";
import { readPinned, saveNote } from "./note-store.ts";
import { places, type PlaceRoster } from "./places.ts";

const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function open(){const dir=mkdtempSync(join(tmpdir(),"memcore-notes-"));dirs.push(dir);const file=join(dir,"recall.db");return {index:new MemoryIndex(file),file};}
const rows=(index:MemoryIndex)=>Number(index.database.prepare("SELECT count(*) AS n FROM notes").get()!.n);
const roster:PlaceRoster={bots:[{id:"b1"},{id:"b2"}],rooms:[{id:"r1",memberIds:["b1","b2"]}],teams:[{id:"t1",memberIds:["b1"]}],projects:[{id:"p1",memberIds:["b2"]},{id:"p2",memberIds:["b1"]}]};
const texts=(index:MemoryIndex,bot:string,placeSet:string[])=>readPinned(index.database,bot,placeSet).loaded.map(note=>note.text);

describe("held saves keep no note row",()=>{
  it("W-HELD-NOROW: a held save writes nothing and loads nothing",()=>{
    const {index}=open();
    const held=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"held words",held:true});
    const seen={held,rows:rows(index),loaded:texts(index,"b1",["direct:b1"])};
    index.close();
    expect(seen).toEqual({held:null,rows:0,loaded:[]});
  });
  it("W-HELD-APPROVE: the same save without the flag (the approval) writes the row and it loads",()=>{
    const {index}=open();
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"held words",held:true});
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"held words"});
    const seen={rows:rows(index),loaded:texts(index,"b1",["direct:b1"])};
    index.close();
    expect(seen).toEqual({rows:1,loaded:["held words"]});
  });
  it("W-HELD-CROWD: 5,000 newer held saves do not hide one older saved note",()=>{
    const {index}=open();
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"the older saved note",at:1_000});
    for(let n=0;n<5_000;n++)saveNote(index.database,{bot:"b1",place:"direct:b1",text:`held ${n}`,at:2_000+n,held:true});
    const seen={rows:rows(index),loaded:texts(index,"b1",["direct:b1"])};
    index.close();
    expect(seen).toEqual({rows:1,loaded:["the older saved note"]});
  });
});

describe("note rows are read by place",()=>{
  function saved(){
    const {index}=open();
    for(const [place,at] of [["direct:b1",1],["room:r1",2],["team:t1",3],["project:p1",4],["project:p2",5],["direct:b2",6]] as const)saveNote(index.database,{bot:"b1",place,text:`in ${place}`,at});
    return index;
  }
  it("W-PLACE-TEAM: a team turn loads that team's notes only",()=>{
    const index=saved();
    const loaded=texts(index,"b1",places({botId:"b1",audience:{kind:"team",id:"t1"}},roster));
    index.close();
    expect(loaded).toEqual(["in team:t1"]);
  });
  it("W-PLACE-PROJECT: a project turn loads that project's notes only; a project the bot is not in loads nothing",()=>{
    const index=saved();
    const seen={member:texts(index,"b1",places({botId:"b1",audience:{kind:"project",id:"p2"}},roster)),notMember:texts(index,"b1",places({botId:"b1",audience:{kind:"project",id:"p1"}},roster))};
    index.close();
    expect(seen).toEqual({member:["in project:p2"],notMember:[]});
  });
  it("W-PLACE-OWNER: the owner alone loads the bot's own place and the places the bot is in now, newest first",()=>{
    const index=saved();
    const loaded=texts(index,"b1",places({botId:"b1",audience:{kind:"owner"}},roster));
    index.close();
    expect(loaded).toEqual(["in project:p2","in team:t1","in room:r1","in direct:b1"]);
  });
  it("N-STORE-REPLACE: a corrected note is not loaded; the correction is",()=>{
    const {index}=open();
    const old=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lives in Porto",at:1})!;
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lives in Lisbon",at:2,replaces:old.id});
    const loaded=texts(index,"b1",["direct:b1"]);
    index.close();
    expect(loaded).toEqual(["lives in Lisbon"]);
  });
  it("N-STORE-CROSS: a save in a room cannot name the owner's private note as replaced",()=>{
    const {index}=open();
    const mine=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"private",at:1})!;
    let refused="";
    try{saveNote(index.database,{bot:"b1",place:"room:r1",text:"from the room",at:2,replaces:mine.id});}catch(error){refused=(error as Error).message;}
    const seen={refused,rows:rows(index),loaded:texts(index,"b1",["direct:b1","room:r1"])};
    index.close();
    expect(seen).toEqual({refused:"MEMORY_NOTE_REPLACES_UNKNOWN",rows:1,loaded:["private"]});
  });
  it("N-STORE-IDEM: a retried save is one row",()=>{
    const {index}=open();
    const first=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"once",idem:"k1"})!,second=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"once",idem:"k1"})!;
    const seen={same:first.id===second.id,rows:rows(index)};
    index.close();
    expect(seen).toEqual({same:true,rows:1});
  });
  it("N-STORE-CAP: past 24,000 bytes the older notes are counted, not loaded, and nothing throws",()=>{
    const {index}=open();
    for(let n=0;n<30;n++)saveNote(index.database,{bot:"b1",place:"direct:b1",text:"x".repeat(1_987),at:1_000+n}); // each line is 2,000 bytes + newline
    const result=readPinned(index.database,"b1",["direct:b1"]);
    index.close();
    expect({loaded:result.loaded.length,newest:result.loaded[0]?.at,notLoaded:result.notLoaded,bytes:result.bytes,tail:result.lines.at(-1),failed:result.failed})
      .toEqual({loaded:11,newest:1_029,notLoaded:19,bytes:22_011,tail:"(19 more saved notes not loaded here; search memory to read them)",failed:undefined});
  });
  it("N-STORE-FAIL: a read that fails loads nothing and does not throw",()=>{
    const {index}=open();
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"there"});
    const db=index.database;
    index.close();
    let threw="",result:ReturnType<typeof readPinned>|null=null;
    try{result=readPinned(db,"b1",["direct:b1"]);}catch(error){threw=String(error);}
    expect({threw,result}).toEqual({threw:"",result:{loaded:[],notLoaded:0,lines:[],bytes:0,failed:true}});
  });
});

describe("forget deletes the rows and what was derived from them",()=>{
  const WORDS=["quokkazanzibar","wombatmadagascar","numbatseychelles","bilbycomoros"];
  function remembered(){
    const opened=open(),{index}=opened;
    index.upsert([
      {id:"r1",version:1,scopeId:"direct:b1",text:`first wording ${WORDS[0]}`,deleted:false,at:1},
      {id:"r1",version:2,scopeId:"direct:b1",text:`second wording ${WORDS[1]}`,deleted:false,at:2},
      {id:"r2",version:1,scopeId:"direct:b1",text:"kept wording about the garden",deleted:false,at:3},
    ]);
    index.vector({id:"r1",version:1,scopeId:"direct:b1",text:"",deleted:false},"m",0,[1,0]);
    index.vector({id:"r1",version:2,scopeId:"direct:b1",text:"",deleted:false},"m",0,[1,0]);
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:`note one ${WORDS[2]}`,record:"r1",at:1});
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:`note two ${WORDS[3]}`,record:"r1",at:2});
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"kept note about the garden",record:"r2",at:3});
    return opened;
  }
  const ALL=[{id:"r1",version:1},{id:"r1",version:2},{id:"r2",version:1}];
  it("W-FORGET-ALL: one Forget removes every note and every version of the record, counts 0 left, and other records stay",()=>{
    const {index}=remembered();
    const result=index.forget(["r1"]);
    const seen={result,pinned:texts(index,"b1",["direct:b1"]),search:index.search("wording note",ALL,[1,0],"m",20,"owner").hits.map(hit=>`${hit.id}:${hit.version}`)};
    index.close();
    expect(seen).toEqual({result:{notes:2,entries:2,left:0,flushed:true},pinned:["kept note about the garden"],search:["r2:1"]});
  });
  it("W-FORGET-BYTES: after the Forget none of the forgotten words is in the file or its log",()=>{
    const {index,file}=remembered();
    const bytes=()=>Buffer.concat([readFileSync(file),existsSync(`${file}-wal`)?readFileSync(`${file}-wal`):Buffer.alloc(0)]);
    const before=WORDS.filter(word=>bytes().includes(word));
    index.forget(["r1"]);
    const after=WORDS.filter(word=>bytes().includes(word));
    index.close();
    expect({before,after}).toEqual({before:WORDS,after:[]});
  });
  it("W-FORGET-REPLACEMENT: forgetting a correction does not bring the corrected note back",()=>{
    const {index}=open();
    const old=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lives in Porto",record:"r-old",at:1})!;
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lives in Lisbon",record:"r-new",at:2,replaces:old.id});
    index.upsert([{id:"r-old",version:1,scopeId:"direct:b1",text:"lives in Porto",deleted:false,at:1},{id:"r-new",version:1,scopeId:"direct:b1",text:"lives in Lisbon",deleted:false,at:2}]);
    index.forget(["r-new"]);
    const seen={pinned:texts(index,"b1",["direct:b1"]),search:index.search("lives",[{id:"r-old",version:1},{id:"r-new",version:1}],null,"none",20,"owner").hits.map(hit=>hit.id)};
    index.close();
    expect(seen).toEqual({pinned:[],search:[]});
  });
  it("W-FORGET-REWRITTEN: words a record held before it was rewritten are not in the file after the Forget either",()=>{
    const {index,file}=open();
    const record=(text:string)=>({id:"r1",version:1,scopeId:"direct:b1",text,deleted:false,at:1});
    index.upsert([record(`${"long earlier wording ".repeat(1_000)}quokkazanzibar`)]);
    index.upsert([record("short current wording wombatmadagascar")]);
    const result=index.forget(["r1"]);
    const bytes=Buffer.concat([readFileSync(file),existsSync(`${file}-wal`)?readFileSync(`${file}-wal`):Buffer.alloc(0)]);
    index.close();
    expect({left:result.left,flushed:result.flushed,words:["quokkazanzibar","wombatmadagascar","long earlier wording"].filter(word=>bytes.includes(word))}).toEqual({left:0,flushed:true,words:[]});
  });
  it("W-FORGET-NOTE: a note that rests on no record is forgotten by its own id: row and bytes gone, other notes stay",()=>{
    const {index,file}=open();
    const lone=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lone note numbatseychelles",at:1})!;
    saveNote(index.database,{bot:"b1",place:"direct:b1",text:"kept note about the garden",at:2});
    const result=index.forget([],[lone.id]);
    const bytes=Buffer.concat([readFileSync(file),existsSync(`${file}-wal`)?readFileSync(`${file}-wal`):Buffer.alloc(0)]);
    const seen={result,pinned:texts(index,"b1",["direct:b1"]),inFile:bytes.includes("numbatseychelles")};
    index.close();
    expect(seen).toEqual({result:{notes:1,entries:0,left:0,flushed:true},pinned:["kept note about the garden"],inFile:false});
  });
  it("W-FORGET-NOTE-RECORD: forgetting a note by id forgets the record it rests on, every version, and its sibling notes",()=>{
    const {index}=remembered();
    const one=String(index.database.prepare("SELECT id FROM notes WHERE record='r1' ORDER BY seq LIMIT 1").get()!.id);
    const result=index.forget([],[one]);
    const seen={result,pinned:texts(index,"b1",["direct:b1"]),search:index.search("wording note",ALL,[1,0],"m",20,"owner").hits.map(hit=>`${hit.id}:${hit.version}`)};
    index.close();
    expect(seen).toEqual({result:{notes:2,entries:2,left:0,flushed:true},pinned:["kept note about the garden"],search:["r2:1"]});
  });
  it("W-FORGET-NOTE-REPLACEMENT: forgetting a correction by its note id does not bring the corrected note back",()=>{
    const {index}=open();
    const old=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lives in Porto",at:1})!;
    const fix=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"lives in Lisbon",at:2,replaces:old.id})!;
    index.forget([],[fix.id]);
    const seen={pinned:texts(index,"b1",["direct:b1"]),corrected:index.database.prepare("SELECT id,archived FROM notes").all().map(row=>`${row.id===old.id?"old":"other"}:${Number(row.archived)}`)};
    index.close();
    expect(seen).toEqual({pinned:[],corrected:["old:1"]});
  });
  // FABLE ec582c9883 M1 / OPUS M: the caller's bot and places decide which notes it may name.
  const NOT_YOURS:Array<[string,{bot:string;place:string}]>=[["another bot's note",{bot:"b2",place:"direct:b2"}],["a note in a place the caller cannot read",{bot:"b1",place:"room:r9"}],["another bot's note in a room both are in",{bot:"b2",place:"room:r1"}]];
  for(const [name,other] of NOT_YOURS)it(`W-FORGET-NOT-YOURS ${name}: it stays, row, record and bytes; the caller's own note goes`,()=>{
    const {index,file}=open();
    const own=saveNote(index.database,{bot:"b1",place:"direct:b1",text:"own note pangolinreunion",at:1})!;
    const theirs=saveNote(index.database,{...other,text:"their note okapimauritius",record:"r-theirs",at:2})!;
    index.upsert([{id:"r-theirs",version:1,scopeId:other.place,text:"their record axolotlcomoros",deleted:false,at:2}]);
    const result=index.forget([],[theirs.id,own.id],{bot:"b1",places:["direct:b1","workspace","room:r1"]});
    const bytes=Buffer.concat([readFileSync(file),existsSync(`${file}-wal`)?readFileSync(`${file}-wal`):Buffer.alloc(0)]);
    const seen={result,notes:index.database.prepare("SELECT id FROM notes").all().map(row=>row.id===theirs.id?"theirs":"other"),records:Number(index.database.prepare("SELECT count(*) AS n FROM entries WHERE id='r-theirs'").get()!.n),
      inFile:["pangolinreunion","okapimauritius","axolotlcomoros"].filter(word=>bytes.includes(word))};
    index.close();
    expect(seen).toEqual({result:{notes:1,entries:0,left:0,flushed:true,refused:1},notes:["theirs"],records:1,inFile:["okapimauritius","axolotlcomoros"]});
  });
  it("W-FORGET-YOURS-ROOM: with the caller named, its own note in a room it reads is forgotten with the record under it",()=>{
    const {index}=open();
    const mine=saveNote(index.database,{bot:"b1",place:"room:r1",text:"room note",record:"r-room",at:1})!;
    index.upsert([{id:"r-room",version:1,scopeId:"room:r1",text:"room record",deleted:false,at:1}]);
    const result=index.forget([],[mine.id,"n_missing"],{bot:"b1",places:["direct:b1","room:r1"]});
    index.close();
    expect(result).toEqual({notes:1,entries:1,left:0,flushed:true,refused:1});
  });
});

// r9 (ASTRA pre-check of 09586fa26f): the turn render reads this on every owner turn, so its work must not grow with the number of notes.
describe("readPinned is bounded by PINNED_SCAN_MAX, not by how many notes exist",()=>{
  it("N-SCAN-BOUND with more notes than the bound it looks at the newest PINNED_SCAN_MAX rows only and says older ones were left out; N=10 is read whole",()=>{
    const {index}=open(),db=index.database,extra=500,PINNED_SCAN_MAX=2000; // the bound, written out: this row must not depend on the code under test for it
    index.atomic(()=>{for(let n=0;n<PINNED_SCAN_MAX+extra;n++)saveNote(db,{bot:"b1",place:"direct:b1",text:`k${n}`,at:1_000_000+n});});
    for(let n=0;n<10;n++)saveNote(db,{bot:"b2",place:"direct:b2",text:`s${n}`,at:1_000_000+n});
    const stepped:number[]=[];
    const big=readPinned(db,"b1",["direct:b1"],10_000_000),small=readPinned(db,"b2",["direct:b2"],10_000_000);
    index.close();
    stepped.push(big.loaded.length,small.loaded.length);
    expect({stepped,newest:big.loaded[0]?.text,oldest:big.loaded.at(-1)?.text,last:big.lines.at(-1),older:big.older===true,smallLast:small.lines.at(-1)?.includes("s0"),smallOlder:small.older===true,failed:[big.failed===true,small.failed===true]})
      .toEqual({stepped:[PINNED_SCAN_MAX,10],newest:`k${PINNED_SCAN_MAX+extra-1}`,oldest:`k${extra}`,last:"(older saved notes not loaded here; search memory to read them)",older:true,smallLast:true,smallOlder:false,failed:[false,false]});
  });
});


// r10 (ASTRA pre-check pass 2 H-A; MAIN-RULING local-memory-budget): the read runs before an owner turn is sent, so what it reads must not
// grow with how many notes exist. Counted here on the statements themselves: how many rows carrying note text the read fetched, and their bytes.
describe("readPinned reads note text only for the notes that fit",()=>{
  it("N-READ-COST with 2,000 full-size notes it fetches the text of the notes it loads plus the one that did not fit, and counts the rest from the index",()=>{
    const {index}=open(),db=index.database,N=2000,body="x".repeat(4000);
    index.atomic(()=>{for(let n=0;n<N;n++)saveNote(db,{bot:"b1",place:"direct:b1",text:`w${n} ${body}`,at:1_000_000+n});});
    for(let n=0;n<10;n++)saveNote(db,{bot:"b2",place:"direct:b2",text:`s${n}`,at:1_000_000+n});
    const seen={rows:0,bytes:0};
    const tally=<T,>(row:T):T=>{const text=(row as {text?:unknown}|undefined)?.text;if(typeof text==="string"){seen.rows++;seen.bytes+=Buffer.byteLength(text);}return row;};
    const counted={prepare:(sql:string)=>{const made=db.prepare(sql);return {get:(...args:never[])=>tally(made.get(...args)),all:(...args:never[])=>made.all(...args).map(tally)};}} as unknown as typeof db;
    const big=readPinned(counted,"b1",["direct:b1"]),bigCost={...seen};
    seen.rows=0;seen.bytes=0;
    const small=readPinned(counted,"b2",["direct:b2"]),smallCost={...seen};
    const times:number[]=[];
    for(let run=0;run<31;run++){const from=performance.now();readPinned(db,"b1",["direct:b1"]);times.push(performance.now()-from);}
    const median=times.sort((a,b)=>a-b)[15]!;
    console.log(`N-READ-COST readPinned N=${N} full-size notes: median ${median.toFixed(3)} ms, max ${times.at(-1)!.toFixed(3)} ms over 31 reads; text rows fetched ${bigCost.rows}, text bytes ${bigCost.bytes}`);
    index.close();
    expect({loaded:big.loaded.length,newest:big.loaded[0]?.text.slice(0,6),notLoaded:big.notLoaded,tail:big.lines.at(-1),textRows:bigCost.rows,textBytesUnderCapPlusOne:bigCost.bytes<=24_000+4_096,medianUnder250ms:median<250,small:[small.loaded.length,smallCost.rows],failed:[big.failed===true,small.failed===true]})
      .toEqual({loaded:5,newest:"w1999 ",notLoaded:1995,tail:"(1995 more saved notes not loaded here; search memory to read them)",textRows:6,textBytesUnderCapPlusOne:true,medianUnder250ms:true,small:[10,10],failed:[false,false]});
  });
});
