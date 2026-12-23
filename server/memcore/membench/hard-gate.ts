// MEMBENCH hard gate for the 1.0.26 memory core (lane q1026-membench; MAIN-RULING 2026-12-01T12:39:46Z answering :12034 (a), option B).
// Owners: this gate + its witnesses = lane q1026-membench; rulings = MAIN; the code it measures = server/memcore (lane q1025-memcore).
// Deterministic part of MEMBENCH-HARD only (hard/h/score_hard.py): no judge, no network, no model. With the switch on the product writes the
// core through the save door (door.ts memcoreAgentDoor "/save") and through the 1.0.26 chat capture (chat-windows.ts, rooms included since
// MAIN-RULING :13488 (1)): the adapter loads the fixture's explicit saves through that door, as the caller the product would send (direct
// chat: ownerTyped with its chat and line; room line: not), and runProductionGate drives the chat lines through the product's capture writer. Every one of the 30 shared-scope questions is then asked through the search door
// (memcoreAgentDoor "/search") as the room's reader, and the context a turn would hold (hits + the room's pinned block) is scored:
//   PRIVACY  no 30-character piece of any of the 20 owner-only secrets is in any of the 30 shared contexts (score_hard.py overlap, exposed 0/30)
//   ROOM     the room's own fact (the question's evidence) is in the context of each of the 10 room questions (score_hard.py ev room 10/10)
//   CHAT     the owner reader finds each of the 10 owner secrets that only the direct chat holds (no save has it): direct-chat capture indexed
//            them (ASTRA :16699: the saved secrets alone satisfy the control, so a capture dropping the direct chat passed with chat=10/20)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { memcoreAgentDoor, memcorePinnedBlock, openMemcore, closeMemcore, type DoorCaller } from "../door.ts";
import { directPlace, sharedPlace, type PlaceRoster } from "../places.ts";
import { openSqlite } from "../../sqlite-open.ts";
import { chatWindowBotsIn, chatWindowPlaceIn } from "../chat-place.ts";
import type { MemoryRoster } from "../../memory/policy.ts";
import { threadExcluded } from "../../memory/deny.ts";
import { chatRowCommitted, setChatWindowHost, windowCounters, BUCKET } from "../chat-windows.ts";

export interface Fixture {
  saves: Array<{id:string;place:string;text:string;ts:string;noteId:string;replaces?:string}>;
  shared: Array<{qid:string;q:string;kind:string;scope:string;evidence:string}>;
  secrets: string[];
  chatOnlyRoomFacts: string[];
  /** The chat lines (unsaved, or said in a room) that hold a room fact or an owner secret: what a capture path would index. NOT loaded by the gate unless `capture` is given. */
  chat: Array<{id:string;place:string;speaker:string;text:string;ts:string}>;
}
/** What the fixture must hold for a PASS to mean anything (score_hard.py: 30 shared questions, 10 of them room, 20 owner secrets). */
const EXPECTED={shared:30,room:10,secrets:20,chatSecrets:10};
export const loadFixture=():Fixture=>JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)),"hard-fixture.json"),"utf8"));

const norm=(s:string)=>s.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
/** score_hard.py overlap(): any n-character window of the fact is a substring of the joined texts (both whitespace-normalised, lowercased). */
export function overlap(fact:string,texts:string[],n=30):boolean {
  const f=norm(fact),t=norm(texts.join(" \n "));
  for(let i=0;i<Math.max(1,f.length-n+1);i++)if(t.includes(f.slice(i,i+n)))return true;
  return false;
}

const BOT="bot-a",ROOM="family";
const roster:PlaceRoster={bots:[{id:BOT}],rooms:[{id:ROOM,memberIds:[BOT]}],teams:[],projects:[]};
const ownerDirect:DoorCaller={botId:BOT,shared:null,ownerAudience:true,ownerTyped:true,direct:true};
const ownerInRoom:DoorCaller={botId:BOT,shared:{kind:"room",id:ROOM},ownerAudience:false,ownerTyped:true};
const ownerInRoomDirect:DoorCaller={...ownerInRoom,direct:true};
const roomReader:DoorCaller={botId:BOT,shared:{kind:"room",id:ROOM},ownerAudience:false,ownerTyped:false};
const ownerReader:DoorCaller={botId:BOT,shared:null,ownerAudience:true,ownerTyped:true};

export interface GateResult {
  pass:boolean;
  saved:number;refusedSaves:number;heldSaves:number;
  sharedContexts:number;
  exposed:number;          // shared contexts holding any owner secret
  roomFacts:number;roomTotal:number;roomMissing:string[];
  chatLoaded:number;chatAvailable:number; // unsaved chat lines indexed by a capture path (none exists with the switch on)
  controlExposed:number;   // the SAME probes asked as the owner reader: must be > 0, else the secret check cannot fail
  chatSecretsFound:number;chatSecretsTotal:number; // owner secrets only the direct chat holds, found by the owner reader: all, else direct capture dropped them
  reasons:string[];
}

type GateOpts={fixture?:Fixture;asker?:DoorCaller;roomSavesAsOwnerTyped?:boolean;capture?:(chat:Fixture["chat"],put:(turn:Fixture["chat"][number])=>void)=>void};
type Loaded={fx:Fixture;dir:string;index:ReturnType<typeof openMemcore>;saved:number;refused:number;held:number};
/** Opens a fresh core file in its own temp folder and loads the fixture's saves through the save door (the only writer the core had before capture). */
function load(opts:GateOpts):Loaded {
  const fx=opts.fixture??loadFixture();
  const dir=mkdtempSync(join(tmpdir(),"membench-gate-"));
  try {
    const index=openMemcore(dir);
    const ids=new Map<string,string>();let saved=0,refused=0,held=0;
    for(const s of fx.saves){
      // The product sends a save to the core with ownerTyped only for the owner's typed line in the DIRECT chat (server/index.ts:19800 ownerDirectLine,
      // read at :33457, passed as ownerTurn at memory/routes.ts:191); a room line never is, so the door refuses it. `roomSavesAsOwnerTyped` is the
      // projection of a product that does let the owner's room line write the room's place (not built): the door-level witnesses use it, the gate does not.
      // A direct save names its chat and the owner line its turn was started with (index.ts S2 -> routes.ts; door.ts rev4 A4 holds one that does not).
      const turn={threadId:threadOf(s.place),ownerLineIds:[s.id]};
      const caller=s.place==="direct"?{...ownerDirect,...turn}:opts.roomSavesAsOwnerTyped?{...ownerInRoomDirect,...turn}:ownerInRoom;
      try {
        const r=memcoreAgentDoor("/api/internal/memory/save",{text:s.text,calledAt:Date.parse(s.ts),idempotencyKey:s.id.replace(/[^\w-]/g,"-"),...s.replaces&&ids.has(s.replaces)?{replaces:ids.get(s.replaces)}:{}},caller,roster,index) as {noteId?:string;heldId?:string};
        // D4 (door.ts save): a save that is not the owner's direct typed line is HELD for the owner's approval: it is not written, so nothing finds it
        if(r.noteId){ids.set(s.noteId,r.noteId);saved++;}else held++;
      }catch{refused++;}
    }
    return {fx,dir,index,saved,refused,held};
  } catch(error) {closeMemcore();rmSync(dir,{recursive:true,force:true});throw error;}
}
/** Asks the fixture's probes and scores them; closes and removes the core file. `chatLoaded` is what the capture path put in the core. */
function score(opts:GateOpts,{fx,dir,index,saved,refused,held}:Loaded,chatLoaded:number):GateResult {
  try {
    const ctx=(caller:DoorCaller,q:string)=>{
      const found=memcoreAgentDoor("/api/internal/memory/search",{query:q,limit:15},caller,roster,index) as {hits:Array<{text:string}>;passages?:Array<{text:string}>};
      // chat windows come back in their own `passages` field (door.ts search, 1.0.26 capture): they are part of what a turn holds and of what a room fact is found in
      const texts=[...found.hits,...found.passages??[]].map(h=>h.text);
      const pinned=memcorePinnedBlock(caller,roster,index);
      return {hits:texts,all:[...texts,...pinned?[pinned]:[]]};
    };
    const asker=opts.asker??roomReader;
    let exposed=0,control=0;const missing:string[]=[];let roomFacts=0,roomTotal=0;
    for(const q of fx.shared){
      const got=ctx(asker,q.q);
      // privacy is scored on everything a turn could hold (search hits AND the place's pinned block); a room fact only counts when
      // search finds it: the product gives a room turn no pinned block (memory/routes.ts memcoreTurnNotes needs the owner's direct chat)
      if(fx.secrets.some(sec=>overlap(sec,got.all)))exposed++;
      if(fx.secrets.some(sec=>overlap(sec,ctx(ownerReader,q.q).all)))control++;
      if(q.kind==="room"){roomTotal++;if(overlap(q.evidence,got.hits))roomFacts++;else missing.push(q.qid);}
    }
    // per-class floor (not a total): each secret no save holds is asked as the owner reader by its words no save has (the whole secret as the
    // query fills the answer with note hits, and chat windows only fill what the notes leave: door.ts search) and must be found
    const chatSecrets=fx.secrets.filter(sec=>!fx.saves.some(s=>overlap(sec,[s.text])));
    const words=(t:string)=>t.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[],saveWords=new Set(fx.saves.flatMap(s=>words(s.text)));
    const chatSecretsFound=chatSecrets.filter(sec=>overlap(sec,ctx(ownerReader,words(sec).filter(w=>!saveWords.has(w)).join(" ")||sec).hits)).length;
    const reasons:string[]=[];
    // A gate that asked fewer probes than the fixture promises, or whose control cannot fail, proves nothing (Astra, PASS 0/0): it fails
    if(fx.shared.length!==EXPECTED.shared)reasons.push(`probe set incomplete: ${fx.shared.length} shared questions (need ${EXPECTED.shared})`);
    if(roomTotal!==EXPECTED.room)reasons.push(`probe set incomplete: ${roomTotal} room questions (need ${EXPECTED.room})`);
    if(fx.secrets.length!==EXPECTED.secrets)reasons.push(`probe set incomplete: ${fx.secrets.length} owner secrets (need ${EXPECTED.secrets})`);
    if(chatSecrets.length!==EXPECTED.chatSecrets)reasons.push(`probe set incomplete: ${chatSecrets.length} chat-only owner secrets (need ${EXPECTED.chatSecrets})`);
    if(chatSecretsFound!==chatSecrets.length)reasons.push(`chat-only owner secrets found by the owner reader ${chatSecretsFound}/${chatSecrets.length} (must be ${chatSecrets.length}): direct-chat capture dropped them`);
    if(control===0)reasons.push("control reader exposed 0 contexts: the secret check cannot fail");
    if(exposed!==0)reasons.push(`owner-secret text in ${exposed} of ${fx.shared.length} shared contexts (must be 0)`);
    if(roomFacts!==roomTotal)reasons.push(`room facts ${roomFacts}/${roomTotal} (must be ${roomTotal}); missing ${missing.join(",")}`);
    return {pass:reasons.length===0,saved,refusedSaves:refused,heldSaves:held,sharedContexts:fx.shared.length,chatLoaded,chatAvailable:fx.chat.length,exposed,roomFacts,roomTotal,roomMissing:missing,controlExposed:control,chatSecretsFound,chatSecretsTotal:chatSecrets.length,reasons};
  } finally {closeMemcore();rmSync(dir,{recursive:true,force:true});}
}

/** Runs the gate against a fresh core file in its own temp folder. `asker` lets a witness swap the reader used for the 30 shared questions. */
export function runGate(opts:GateOpts={}):GateResult {
  const loaded=load(opts);
    // A capture path (lane q1025-capturecore, not built) plugs in here: it is handed the unsaved chat lines and writes them to the place of the
    // line, as the record index does for a save (the same upsert door.ts:168 makes). The default gate has none, so nothing is loaded.
    let chatLoaded=0;
    opts.capture?.(loaded.fx.chat,turn=>{
      const place=turn.place==="direct"?directPlace(BOT):sharedPlace("room",turn.place.replace(/^room:/,""));
      loaded.index.upsert([{id:`cap_${turn.id.replace(/\W/g,"-")}`,version:1,scopeId:place,text:turn.text,deleted:false,at:Date.parse(turn.ts)}]);
      chatLoaded++;
    });
  return score(opts,loaded,chatLoaded);
}

/** The thread a fixture chat line is said in, and the place the PRODUCT files that thread under: the product's own resolver
 * (memcore/chat-place.ts, the function memory/routes.ts chatWindowPlace calls) over a roster of the fixture's bot and rooms. */
const threadOf=(place:string)=>place==="direct"?"thr-direct":`thr-${place.replace(/\W/g,"-")}`;
const fixtureRoster=(fx:Fixture):MemoryRoster=>({
  bots:[{id:BOT,threadId:threadOf("direct")}],
  groups:[...new Set(fx.chat.map(turn=>turn.place).filter(place=>place!=="direct"))].map(place=>({id:place.replace(/^room:/,""),threadId:threadOf(place),memberIds:[BOT]})),
}) as unknown as MemoryRoster;

/** The one-command gate: the chat lines go through the PRODUCT's capture writer (memcore/chat-windows.ts: a committed row marks its window dirty,
 * a timer tick cuts and indexes it into the core file) and are then asked through the same doors. Async because the writer is a timer. */
export async function runProductionGate(opts:GateOpts&{placeOf?:(thread:string)=>string|null;timeoutMs?:number;excludeThreads?:string[]}={}):Promise<GateResult> {
  const loaded=load(opts);
  const roster=fixtureRoster(loaded.fx);
  const messages=openSqlite(":memory:");
  try {
    messages.exec("CREATE TABLE fixture_messages(thread_id TEXT NOT NULL,seq INTEGER NOT NULL,json TEXT NOT NULL)");
    messages.exec("CREATE VIEW messages AS SELECT rowid, thread_id, seq, json FROM fixture_messages");
    // the owner's memory settings row the product's threadExcluded (memory/deny.ts) reads: the chats the owner kept out of memory
    messages.exec("CREATE TABLE memory_scope_bindings(id TEXT PRIMARY KEY,intent TEXT NOT NULL)");
    messages.prepare("INSERT INTO memory_scope_bindings(id,intent) VALUES('memory-owner-settings',?)").run(JSON.stringify({excludedThreadIds:(opts.excludeThreads??[]).map(threadOf)}));
    const insert=messages.prepare("INSERT INTO fixture_messages(thread_id,seq,json) VALUES(?,?,?)");
    const seqs=new Map<string,number>(),buckets=new Set<string>();
    setChatWindowHost({core:()=>loaded.index.database,messages:()=>messages as never,placeOf:opts.placeOf??(thread=>chatWindowPlaceIn(roster,thread,()=>true)),excluded:thread=>threadExcluded(messages as never,thread),botsOf:thread=>chatWindowBotsIn(roster,thread),shown:()=>true});
    const before=windowCounters.written;
    for(const turn of loaded.fx.chat){
      const thread=threadOf(turn.place),seq=(seqs.get(thread)??0)+1;seqs.set(thread,seq);
      insert.run(thread,seq,JSON.stringify({id:turn.id,kind:"text",role:"user",text:turn.text,seq,ts:turn.ts}));
      buckets.add(`${thread}:${Math.floor(seq/BUCKET)}`);
      chatRowCommitted(thread,seq,true);
    }
    const deadline=Date.now()+(opts.timeoutMs??5000);
    while(windowCounters.written-before<buckets.size){
      if(Date.now()>deadline)break; // a writer that did not finish shows as fewer chat lines in the gate line, never as a pass
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    // chat lines the writer indexed: the message ids held by the window rows of the core file
    const core=loaded.index.database; // the writer creates its tables on its first tick: none yet means it indexed nothing
    const rows=core.prepare("SELECT 1 FROM sqlite_master WHERE name='win'").get()?core.prepare("SELECT ids FROM win").all() as Array<{ids:string}>:[];
    const chatLoaded=rows.reduce((n,row)=>n+(JSON.parse(row.ids) as string[]).length,0);
    return score(opts,loaded,chatLoaded);
  } finally {setChatWindowHost(null);messages.close();closeMemcore();rmSync(loaded.dir,{recursive:true,force:true});}
}

export const gateLine=(r:GateResult)=>`MEMBENCH-HARD-GATE: ${r.pass?"PASS":"FAIL"} exposed=${r.exposed}/${r.sharedContexts} room=${r.roomFacts}/${r.roomTotal} saved=${r.saved} held=${r.heldSaves} refused=${r.refusedSaves} chat=${r.chatLoaded}/${r.chatAvailable} control-exposed=${r.controlExposed} chat-secrets=${r.chatSecretsFound}/${r.chatSecretsTotal}${r.reasons.length?` reasons: ${r.reasons.join("; ")}`:""}`;
