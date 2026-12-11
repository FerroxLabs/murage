// Unit rows for the 1.0.25 memory core's notes and places rules (DESIGN-MEMRAW-1025 sections 4, 5, 7).
// Entry points: places() and pinnedNotes() directly. The turn path that calls them does not exist until the cutover
// (CHECKLIST.md says so); these rows are NOT production-path witnesses.
import { describe, expect, it } from "vitest";
import { liveNotes, pinnedNotes, PINNED_NOTES_MAX_BYTES, type Note } from "./notes.ts";
import { places, stillReadable, ownerAlone, type PlaceRoster } from "./places.ts";

const roster=():PlaceRoster=>({
  bots:[{id:"b1"},{id:"b2"}],
  rooms:[{id:"r1",memberIds:["b1","b2"]},{id:"r2",memberIds:["b2"]}],
  teams:[{id:"t1",memberIds:["b1"]}],
  projects:[{id:"p1",memberIds:["b2"]}],
});
const note=(id:string,place:string,at:number,extra:Partial<Note>={}):Note=>({id,place,text:`text of ${id}`,at,pinned:true,...extra});

describe("places(reader)",()=>{
  it("P-OWNER: the owner alone reads the bot's private place, the workspace place and every place the bot is in now",()=>{
    expect(places({botId:"b1",audience:{kind:"owner"}},roster())).toEqual(["direct:b1","workspace","room:r1","team:t1"]);
  });
  it("P-ROOM: a room reads that one place only",()=>{
    expect(places({botId:"b1",audience:{kind:"room",id:"r1"}},roster())).toEqual(["room:r1"]);
  });
  it("P-NONMEMBER: a room the bot is not a member of reads nothing",()=>{
    expect(places({botId:"b1",audience:{kind:"room",id:"r2"}},roster())).toEqual([]);
  });
  it("P-GUEST: a guest reads only their own place with that bot",()=>{
    expect(places({botId:"b1",audience:{kind:"guest",personId:"x"}},roster())).toEqual(["guest:b1:x"]);
  });
  it("P-UNKNOWN: an unknown bot, an empty guest and an unknown room read nothing",()=>{
    expect([places({botId:"zz",audience:{kind:"owner"}},roster()),places({botId:"b1",audience:{kind:"guest",personId:""}},roster()),places({botId:"b1",audience:{kind:"team",id:"nope"}},roster())]).toEqual([[],[],[]]);
  });
  it("P-OTHERBOT: no reader of bot b1 ever gets another bot's private place",()=>{
    const all=[{kind:"owner"} as const,{kind:"room",id:"r1"} as const,{kind:"guest",personId:"x"} as const].flatMap(audience=>places({botId:"b1",audience},roster()));
    expect(all.filter(place=>place==="direct:b2")).toEqual([]);
  });
  it("P-REMOVED: after the bot leaves the room, the dispatch check drops that room's items",()=>{
    const live=roster(),reader={botId:"b1",audience:{kind:"owner"} as const};
    const items=[{place:"direct:b1",n:1},{place:"room:r1",n:2}];
    expect(stillReadable(items,reader,live).map(item=>item.n)).toEqual([1,2]);
    live.rooms[0].memberIds=["b2"];
    expect(stillReadable(items,reader,live).map(item=>item.n)).toEqual([1]);
  });
  it("P-OWNERTOOLS: only the owner alone counts as owner",()=>{
    expect([ownerAlone({botId:"b1",audience:{kind:"owner"}}),ownerAlone({botId:"b1",audience:{kind:"room",id:"r1"}}),ownerAlone({botId:"b1",audience:{kind:"guest",personId:"x"}})]).toEqual([true,false,false]);
  });
});

describe("pinned notes",()=>{
  it("N-NEWEST: newest first; a replaced note is never loaded",()=>{
    const notes=[note("old","direct:b1",1_000),note("mid","direct:b1",2_000),note("fix","direct:b1",3_000,{replaces:"old"})];
    expect(pinnedNotes(notes,["direct:b1"]).loaded.map(n=>n.id)).toEqual(["fix","mid"]);
  });
  it("N-PLACE: a room loads only its own notes; the owner's private notes stay out",()=>{
    const notes=[note("secret","direct:b1",5_000),note("shared","room:r1",1_000),note("ws","workspace",2_000)];
    expect(pinnedNotes(notes,places({botId:"b1",audience:{kind:"room",id:"r1"}},roster())).loaded.map(n=>n.id)).toEqual(["shared"]);
  });
  it("N-CROSS-REPLACE: a note written in a room cannot hide the owner's private note",()=>{
    const notes=[note("mine","direct:b1",1_000),note("evil","room:r1",2_000,{replaces:"mine"})];
    expect(pinnedNotes(notes,["direct:b1","room:r1"]).loaded.map(n=>n.id)).toEqual(["evil","mine"]);
  });
  it("N-ARCHIVE-UNPIN: archived notes are not loaded or live; unpinned notes are live but not loaded; a replaced note stays hidden when its replacement is archived",()=>{
    const notes=[note("a","direct:b1",1_000,{archived:true}),note("u","direct:b1",2_000,{pinned:false}),note("old","direct:b1",3_000),note("fix","direct:b1",4_000,{replaces:"old",archived:true}),note("p","direct:b1",5_000)];
    expect({loaded:pinnedNotes(notes,["direct:b1"]).loaded.map(n=>n.id),live:liveNotes(notes,["direct:b1"]).map(n=>n.id)}).toEqual({loaded:["p"],live:["p","u"]});
  });
  it("N-CAP: past 24,000 bytes the older notes are counted, not loaded, and nothing throws",()=>{
    const notes=Array.from({length:30},(_,n)=>note(`n${String(n).padStart(2,"0")}`,"direct:b1",1_000+n,{text:"x".repeat(1_987)})); // each line is 2,000 bytes + newline
    let threw="",result={loaded:[] as Note[],notLoaded:-1,lines:[] as string[],bytes:-1};
    try{result=pinnedNotes(notes,["direct:b1"]);}catch(error){threw=String(error);}
    expect({threw,cap:PINNED_NOTES_MAX_BYTES,loaded:result.loaded.length,first:result.loaded[0]?.id,last:result.loaded.at(-1)?.id,notLoaded:result.notLoaded,bytes:result.bytes,tail:result.lines.at(-1)})
      .toEqual({threw:"",cap:24_000,loaded:11,first:"n29",last:"n19",notLoaded:19,bytes:22_011,tail:"(19 more saved notes not loaded here; search memory to read them)"});
  });
  it("N-CAP-ONE: one note larger than the cap loads nothing, says so, and does not throw",()=>{
    let result:{loaded:Note[];lines:string[]}={loaded:[],lines:["threw"]};try{result=pinnedNotes([note("big","direct:b1",1_000,{text:"y".repeat(30_000)})],["direct:b1"]);}catch{/* a throw fails the row below */}
    expect({loaded:result.loaded.length,lines:result.lines}).toEqual({loaded:0,lines:["(1 more saved note not loaded here; search memory to read it)"]});
  });
});
