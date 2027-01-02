// 1.0.25 memory core: the bot's memory tools on the new core (DESIGN-MEMRAW-1025 sections 5, 6, 7).
// Owners: this file = lane q1025-memcore; the caller (server/memory/routes.ts memoryAgentRoute, until that layer is deleted) =
// lane q1025-memcore; the switch flip = MAIN after Sean confirms the core pick.
// One door for save, search and forget. Every call resolves places(reader) from the live roster and passes it on;
// nothing here caches it. While the switch is off (the default) no file is opened and no path is taken.
import { removeCopyForForget } from "../memory/forget-one.ts";
import { noteProjectForget } from "../project-forget.ts";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { FORGET_REPLAY_KEPT_ROWS, MemoryIndex } from "./index.ts";
import { saveNote, readPinned, holdSave, readHeld, WORKSPACE_BOT, BUMP_EPOCH_SQL, type HeldSave } from "./note-store.ts";
import { PINNED_NOTES_MAX_BYTES } from "./notes.ts";
import { redactSecretsInText } from "../redact.ts";
import { places, ownerAlone, directPlace, sharedPlace, guestPlace, WORKSPACE_PLACE, type PlaceRoster, type Reader } from "./places.ts";
import { database } from "../database.ts";
import { executionStore } from "../execution-audience.ts";
import { cleanSetAside, dropRemovedLinks, setAsidePlaceExists, setAsideRowInReach } from "../memory/set-aside.ts";
import { bringOverLegacyV14, classifyLegacyKeys, reconcileForgottenSources, legacyCopyPending, legacyPurgeOwed, markLegacyPurgeOwed, purgeLegacyV14 } from "./legacy-v14.ts";
import { removeCoveredLegacyNotes } from "./legacy-removal.ts";
import { chatWindowsNoteSaved, chatWindowsNotesForgotten, chatWindowsSourceDropped, chatWindowsRepurged, chatWindowsAlsoRemembered, chatWindowsLinesForgotten, searchWindows } from "./chat-windows.ts";
import { finishStepBackNotebooks, insertStepBackNotes, readStepBackNotebooks, resetForgetCuts } from "./re-upgrade.ts";

/** The cutover switch. Off unless MURAGE_MEMCORE=1; the old layer answers when it is off. */
export const memcoreOn=()=>process.env.MURAGE_MEMCORE==="1";
export const MEMCORE_PATHS=new Set(["/api/internal/memory/save","/api/internal/memory/search","/api/internal/memory/forget"]);

let opened:{path:string;dataDir:string;index:MemoryIndex}|null=null;
/** The core file of a data folder: a top-level database (MAIN-RULING :12105, the phone-calls.db precedent), so a backup takes it through a
 * consistent snapshot (data-dir-inventory.ts rows, installation-state-snapshot.ts) and a restore puts it back whole with its bring-over row. */
export const MEMCORE_FILE="memcore.db";
export const memcoreFile=(dataDir:string)=>join(dataDir,MEMCORE_FILE);
/** The one index file of this data folder, opened on first use and kept. */
export function openMemcore(dataDir:string):MemoryIndex {
  const path=memcoreFile(dataDir);
  if(opened?.path===path)return opened.index;
  opened?.index.close();
  const index=new MemoryIndex(path);
  // UPGRADE from 1.0.24 (design section 9 step 2): the live legacy records become notes before the core answers anything, so the
  // first turn already has them; its state row (same transaction) keeps it from running twice. A failure leaves the core unopened.
  // RE-UPGRADE after a step back (section 9): the notes the step back wrote to each bot's notebook come back in the bring-over's own
  // transaction (once per core file, never at a later open), then the hand-over leaves the notebook (re-upgrade.ts). The forget cuts of
  // an earlier core file go back to 0 in that transaction too (re-upgrade.ts resetForgetCuts).
  try {
    const notebooks=readStepBackNotebooks(dataDir);
    bringOverLegacyV14(index.database,database(),core=>{insertStepBackNotes(core,notebooks);resetForgetCuts(core,database());});
    finishStepBackNotebooks(index.database,dataDir);
    // design-forgetd4 C1: once per core file, a durable kept/lost marker (the D4 hold reads only the lost one)
    classifyLegacyKeys(index.database,database());
  }catch(error){index.close();throw error;}
  // ROLLBACK COPY (design section 9 step 4): a forget through the core makes the purge of the 1.0.24 copy (its content rows in messages.db
  // and its record index) OWED, in the core file, before the forget's own transaction (MemoryIndex.beforeForget, both doors). The purge runs
  // here, at the open when the server loads (routes.ts), before any turn: the old layer is still live while the switch is on, and emptying
  // its rows under a running turn leaves that turn unsettled. The step back runs it too (step-back.ts), so a forgotten passage never comes
  // back in 1.0.24. A purge that cannot finish now (a lock or a log it cannot fold) stays owed and is tried again here at every later start,
  // until it is done; never while the server runs (MAIN-RULING :12614: no in-run retry, the purge runs only before any turn).
  index.beforeForget=()=>{noteProjectForget(database());markLegacyPurgeOwed(index.database);return true;};
  // design-forgetd4 C5: an owner source Forget this core file never saw (a restore or an Undo brought back a file from before it, or it was
  // pressed in the other copy) takes its brought-over pins out, or holds them on a lost-keys core, before the core answers anything. A failure
  // fails the open as a failed bring-over does: no note is loaded, pinned or recalled, and the next start runs it again.
  try { reconcileForgottenSources(index.database,database(),pins=>{const done=index.forget(pins);if(done.left>0)throw Object.assign(new Error("MEMORY_FORGET_CORE_LEFT"),{status:500});}); }
  catch(error){index.close();throw error;}
  opened={path,dataDir,index};
  removeAtOpen(index);
  purgeIfOwed(index,dataDir);
  loadEpochs(opened.index);
  return opened.index;
}
export function closeMemcore(){opened?.index.close();opened=null;epochs=null;purgeFailed=false;removalFailed=false;}

// SR07 r5 THE REMOVAL STEP AT THE OPEN (DESIGN "Order and failure", CHECKLIST call site "Open before turns"): every open, after the bring-over and
// before the owed purge (the step makes a purge owed again) and the epochs load. It has its own catch, as the purge has: a failure never stops
// the start. The note it could not remove stays archived, and an archived note is never pinned, searched, loaded or exported. removalFailed
// keeps every forget answer pending (pendingOf) until a later run succeeds; the step back runs the step itself and refuses export if it fails.
let removalFailed=false;
function removeAtOpen(index:MemoryIndex){
  // then the boundary (CHECKLIST :76 step 5): the kept place links of the versions now removed leave; a failure leaves them for the next open
  try { removeCoveredLegacyNotes(index.database,database());removalFailed=false; }catch { removalFailed=true;return; }
  try { dropRemovedLinks(database()); }catch { /* kept: wordless, dropped at the next open */ }
}

// THE OWED PURGE AT THE OPEN. purgeFailed: the purge of the 1.0.24 copy owed at this start was tried and did not finish (a lock was held
// longer than it waits, purgeLegacyV14); it stays owed for the next start, and until then a forget answers "legacy-copy-removing" (the card says the copy still
// holds it and is wiped again at each start, not "until Murage next starts", which this start already failed to make true).
let purgeFailed=false;
function purgeIfOwed(index:MemoryIndex,dataDir:string){
  let done=false;
  try { done=!legacyPurgeOwed(index.database)||purgeLegacyV14(index.database,database(),dataDir).flushed; }catch { /* still owed: the next start or the step back */ }
  purgeFailed=!done;
}
/** The index of this data folder if it is already open; it never opens one (the turn render must not open a file on a dispatch). */
export const memcoreIfOpen=(dataDir:string):MemoryIndex|null=>opened?.path===memcoreFile(dataDir)?opened.index:null;

// FORGET VS A KEPT ENGINE SESSION (MAIN-RULING :10561 D21, forget means forget). The turn render puts note text in a prompt, so an engine
// that keeps its session holds those words after the owner forgot or corrected the note. note_epoch counts, per bot, every such change
// (in the change's own transaction). The counts are kept here in memory (read when the file is opened and again after each forget or
// correction through this door), so a dispatch asks without reading the file. A session whose last known count is behind, or about
// which nothing is known while the bot has ever had a note taken back (or the file is not open: after a restart), is ended by its next
// dispatch (server/index.ts) and the turn starts a new session from the chat's own history.
let epochs:Map<string,number>|null=null;
const sessionEpoch=new Map<string,{bot:string;n:number}>();
let sessionsLost=false;
function loadEpochs(index:MemoryIndex){
  try {epochs=new Map(index.database.prepare("SELECT bot,n FROM note_epoch").all().map(row=>[String(row.bot),Number(row.n)] as [string,number]));}
  catch {epochs=null;sessionEpoch.clear();sessionsLost=true;} // not known: nothing is known about any session either, so each is ended once (fails closed)
}
/** After a forget of the core file outside this door (memory/forget-one.ts): the counts are read again. */
export const memcoreEpochsReload=(index:MemoryIndex):void=>loadEpochs(index);
/** A bot's count: its own notes' and the workspace notes' (WORKSPACE_BOT), which every owner-alone turn of every bot is handed (D4 remember). */
const epochOf=(botId:string):number|undefined=>epochs===null?undefined:(epochs.get(botId)??0)+(botId===WORKSPACE_BOT?0:epochs.get(WORKSPACE_BOT)??0);
/** A kept engine session of this bot may still hold a note that was forgotten or corrected since its last dispatch. No file is read. */
export function memcoreSessionStale(botId:string,sessionKey:string):boolean {
  const now=epochOf(botId)??0,seen=sessionEpoch.get(sessionKey)?.n;
  return seen===undefined?epochs===null||now>0:seen<now;
}
/** This dispatch's session is as new as the bot's notes are now (called once the stale session, if any, is ended). */
export function memcoreSessionCurrent(botId:string,sessionKey:string){sessionEpoch.set(sessionKey,{bot:botId,n:epochOf(botId)??0});}
/** The sessions this run started that may still hold words taken back since; undefined: not known. One a dispatch replaced is no longer listed. */
export const memcoreStaleSessions=():Array<{key:string;bot:string;n:number}>|undefined=>epochs===null||sessionsLost?undefined:
  [...sessionEpoch].filter(([,given])=>given.n<(epochOf(given.bot)??0)).map(([key,given])=>({key,...given}));
/** A stale session's engine confirmed that it is closed. Its next dispatch still starts from the chat (nothing known is stale). */
export function memcoreSessionEnded({key,n}:{key:string;n:number}){if(sessionEpoch.get(key)?.n===n)sessionEpoch.delete(key);}

/** What the door needs to know about the caller: all of it comes from the capability and the live roster, none from the body. */
export interface DoorCaller {
  botId:string;
  /** The room, team or project the calling thread belongs to; null for a direct chat. */
  shared:{kind:"room"|"team"|"project";id:string}|null;
  /** Everyone this turn answers to is the workspace owner. */
  ownerAudience:boolean;
  /** The channel person the turn answers to, when it is not the owner. */
  personId?:string;
  /** The turn's sender is not proven to be the owner: a search answers only chat passages of the calling thread, no note of the shared place. */
  ownThreadOnly?:boolean;
  /** The calling turn is the owner's own typed line in the owner's direct chat (the fact its dispatch recorded). */
  ownerTyped:boolean;
  /** The calling turn read something from outside (the mark the old save path reads): a note it saves is kept as outside-derived. */
  outside?:boolean;
  /** The save is taken now (the caller's rule, routes.ts memcoreTakesSave). Any other save is held for the owner (D4). */
  direct?:boolean;
  /** The calling turn's chat: the chat the ownerLineIds are rows of (chat-windows.ts win_source, MAIN-RULING :13576). */
  threadId?:string;
  /** The owner lines the calling ownerTyped turn's dispatch was started with (index.ts S2, routes.ts; never from a body): an owner-typed save
   * keeps them as its source lines (DESIGN-CAPTURE-FORGETID-1026 rev4 A2). */
  ownerLineIds?:readonly string[];
}
/** The kind of a note saved on a turn that read outside content. A search hit resting on one says so. */
export const OUTSIDE_NOTE_KIND="outside-note";
/** A shared thread is that place whoever speaks. Else the owner alone, but only in the owner's own typed turn: a routine,
 * a hand-off or a card continuation that runs in the bot's chat answers to someone or something else and reads no place
 * (fails closed; DECISIONS D5). Else the one channel person; else nobody (no place). */
export function readerOf(caller:DoorCaller):Reader {
  if(caller.shared)return {botId:caller.botId,audience:{kind:caller.shared.kind,id:caller.shared.id}};
  if(caller.ownerAudience)return {botId:caller.botId,audience:caller.ownerTyped?{kind:"owner"}:{kind:"guest",personId:""}};
  return {botId:caller.botId,audience:{kind:"guest",personId:caller.personId??""}};
}
/** Where a HELD save lands once approved: the place of the conversation it was said in, whoever spoke. A shared thread is that place only while
 * the bot is a member; the bot's own chat is its direct place (the owner approves before anything is kept); a channel person is that
 * person's place. Else null (refused, nothing kept). */
export function heldPlace(caller:DoorCaller,roster:PlaceRoster):string|null {
  if(!roster.bots.some(bot=>bot.id===caller.botId))return null;
  if(caller.shared)return places({botId:caller.botId,audience:{kind:caller.shared.kind,id:caller.shared.id}},roster)[0]??null;
  if(caller.ownerAudience)return directPlace(caller.botId);
  return caller.personId?guestPlace(caller.botId,caller.personId):null;
}
/** A declined or forgotten waiting save raises its bot's save cut to its call time (as a forgotten note does), so the same save sent again is refused. */
const HELD_CUT_SQL="INSERT INTO save_cut(bot,at) SELECT bot,max(called) FROM held WHERE";
/** What a held save answers: not saved, and why, so the bot neither searches for it nor says it was kept. */
export const HELD_SAVE_NOTE="Waiting for the owner's approval in Settings > Memory. It is not saved yet and will not be recalled until the owner approves it.";
/** Where a save from this reader lands: the place of the turn that saved it. Null when the reader has no place. */
export function savePlace(reader:Reader,readable:readonly string[]):string|null {
  const {audience}=reader;
  const place=audience.kind==="owner"?directPlace(reader.botId):audience.kind==="guest"?guestPlace(reader.botId,audience.personId):sharedPlace(audience.kind,audience.id);
  return readable.includes(place)?place:null;
}

const key=z.string().regex(/^[\w-]{1,160}$/);
const noteId=z.string().min(1).max(64);
// `evidence` and `claimType` are what today's memory_save tool sends; the new core needs neither and ignores them.
// `calledAt`: when the save CALL was made (ms; the memory mount sets it once per call, never the model). Every save must carry it: a save that
// finds no note under its key and was called no later than a forgotten note's is refused (note-store.ts SAVE_CUT_SQL, DECISIONS D34).
const save=z.object({text:z.string().min(1).max(4096),calledAt:z.number().int().min(1_000_000_000_000).max(9_999_999_999_999),idempotencyKey:key.optional(),replaces:noteId.optional(),evidence:z.unknown().optional(),claimType:z.unknown().optional(),ownerInvitation:z.unknown().optional()}).strict();
const search=z.object({query:z.string().min(1).refine(s=>Buffer.byteLength(s)<=4096),limit:z.number().int().min(1).max(20).optional(),historical:z.unknown().optional(),cursor:z.unknown().optional()}).strict();
// FORGET BY EXACT PHRASE (DESIGN-MEMRAW-1025 section 6 unit (d), the NOTES side only; DECISIONS D29). The phrase is matched as it was given,
// case and spacing included, anywhere in a note's text. It is bound as a statement parameter and is never stored, logged or answered.
// Bounds, failing closed: at least 3 characters once trimmed (a letter or an empty string would match nearly every note), at most 256 bytes.
const phraseOk=(s:string)=>[...s.trim()].length>=3&&Buffer.byteLength(s)<=256;
const phrase=z.string().refine(phraseOk);
const holdsPhrase="instr(text,?)>0";
// A FORGET SENT TWICE (MemoryIndex.forgotBefore). A phrase names whatever holds it when the forget runs, so a phrase request must carry a key
// (the memory mount makes one per tool call and repeats it on every retry of that call; a Settings client makes one per request): without one
// it is refused whole. The key is bound to its caller here, so no other bot's request can be answered from it. Ids may carry a key too.
// A request's shape is kept with its answer so that a used key with another request is refused, not answered: for ids a digest of them, for a
// phrase a digest of the phrase under the request's own key (the key itself is kept only hashed with its caller, so the row does not give the phrase away).
// A forget's key starts with the time it was made (13 digits of ms, then a dash): kept answers are dropped oldest first, and a key made no
// later than a dropped one is refused (MemoryIndex tooLate). A key without it is refused whole.
const forgetKey=z.string().regex(/^\d{13}-[\w-]{1,146}$/);
const keyedPhrase=(v:{phrase?:unknown;idempotencyKey?:unknown})=>v.phrase===undefined||v.idempotencyKey!==undefined;
const forgetShape=(v:{noteIds?:string[];recordIds?:string[];phrase?:string;idempotencyKey?:string})=>v.phrase!==undefined?`phrase:${createHash("sha256").update(`${v.idempotencyKey}\n${v.phrase}`).digest("hex").slice(0,32)}`:`ids:${createHash("sha256").update(JSON.stringify([[...new Set(v.noteIds??[])].sort(),[...new Set(v.recordIds??[])].sort()])).digest("hex").slice(0,32)}`;
// A key made "later" than five minutes from now is refused: once its answer were dropped, the mark would stand ahead of every honest key.
const FORGET_KEY_AHEAD_MS=300_000;
const forgetReplay=(who:string,v:{noteIds?:string[];recordIds?:string[];phrase?:string;idempotencyKey?:string})=>v.idempotencyKey===undefined?undefined:Number(v.idempotencyKey.slice(0,13))>Date.now()+FORGET_KEY_AHEAD_MS?(()=>{throw refuse("INVALID_MEMORY_ARGUMENTS",400);})():{key:createHash("sha256").update(`forget\n${who}\n${v.idempotencyKey}`).digest("hex"),shape:forgetShape(v),issued:Number(v.idempotencyKey.slice(0,13))};
// ids or a phrase, never both: a call that names both is refused whole and removes nothing
const idsOrPhrase=(v:{noteIds?:unknown;recordIds?:unknown;phrase?:unknown})=>v.phrase===undefined||(v.noteIds===undefined&&v.recordIds===undefined);
const forget=z.object({noteIds:z.array(noteId).max(50).optional(),recordIds:z.array(z.string().min(1).max(256)).max(50).optional(),phrase:phrase.optional(),idempotencyKey:forgetKey.optional()}).strict().refine(idsOrPhrase).refine(v=>v.phrase!==undefined||(v.noteIds?.length??0)+(v.recordIds?.length??0)>0).refine(keyedPhrase);
/** What a forget by phrase has NOT proven: no engine session holds the words, and no chat message holds them. The chats are swept (`messages`
 * counts what changed) but a turn already running can write the phrase again after the sweep (design section 6 step 7, not built), so
 * "messages" stays pending until that is built. */
const PHRASE_PENDING=["engine-sessions","messages"];
/** FORGET IN THE CHAT ITSELF (DESIGN-MEMRAW-1025 section 6 step 2, D2, MAIN-RULING 2026-11-30T10:29Z): rewrites the phrase to "[forgotten]"
 * in the chats in reach (botId: that bot's own chats; null: every chat) and answers how many messages changed and which bots' kept engine
 * sessions may hold the words. Owner of the port: the store (server/store.ts forgetPhraseInChats); owner of this side: q1025-memraw-forget. */
export type ChatPhraseForget=(phrase:string,botId:string|null,committed?:()=>void)=>{messages:number;bots:string[];messagesLeft?:boolean};
/** Runs the chat side of a phrase forget, then counts a note change for every bot whose chats it changed (note_epoch, the same count a
 * forgotten note moves), so each of their kept engine sessions is ended at its next dispatch and starts again from the redacted chat
 * (section 6 step 4a, done at the dispatch: memcoreSessionStale). Returns the changed message count; the caller reloads the counts. */
function forgetInChats(index:MemoryIndex,chats:ChatPhraseForget,phrase:string,botId:string|null,key:string,committed?:()=>void):number|undefined {
  return chatsSwept_(index,sweepChats(chats,phrase,botId,committed),key);
}
// a sweep that fails rolls its own transaction back and is reported as not done (pending keeps "messages"); the same key sweeps again
const sweepChats=(chats:ChatPhraseForget,phrase:string,botId:string|null,committed?:()=>void)=>{try{return chats(phrase,botId,committed);}catch{return undefined;}};
/** The engine-session count of every bot whose chats a sweep changed, outside the core forget's transaction; answers the changed count. */
function chatsSwept_(index:MemoryIndex,done:ReturnType<ChatPhraseForget>|undefined,key:string):number|undefined {
  const failed=sweepsLeft.get(index);
  if(failed!==null){
    if(!done||done.messagesLeft){
      const keys=failed??new Set<string>();
      keys.add(key);
      sweepsLeft.set(index,keys.size<=FORGET_REPLAY_KEPT_ROWS?keys:null);
    }else failed?.delete(key);
  }
  if(done?.bots.length)index.atomic(()=>{for(const bot of done.bots)index.database.prepare(BUMP_EPOCH_SQL).run(bot);});
  return done?.messagesLeft?undefined:done?.messages;
}
/** A phrase forget is stored only once its chat side ran to the end: the forgotten lists written and the chats swept (forgetInChats answered
 * a count). One that threw answers not stored, and the same key sweeps again (Astra a58a16da2c High, W-C4F). */
const chatsSwept=(phrase:string|undefined,chats:ChatPhraseForget|undefined,messages:number|undefined)=>phrase===undefined||!chats||messages!==undefined;


/** What a forget has not done yet, as both doors answer it: plus "legacy-copy" while the purge of the 1.0.24 copy it made owed has not run
 * and that copy still holds content (D-M8: the purge runs at the next start or the step back), and "legacy-copy-removing" while the purge
 * this start owed failed (purgeFailed: still owed, tried again at the next start). */
// Paid at Try again once no session of this run from before the change is left: each was replaced by a dispatch or confirmed closed. A sweep
// that left a message keeps "messages".
const openDebts=new WeakMap<MemoryIndex,Set<string>>();
// More failed sweeps than we can retain keep the message debt until reopen.
const sweepsLeft=new WeakMap<MemoryIndex,Set<string>|null>();
const oweCore=(index:MemoryIndex,pending:readonly string[])=>openDebts.set(index,new Set([...openDebts.get(index)??[],...pending]));
function legacyPending(index:MemoryIndex):string[] {
  if(opened?.index!==index)return [];
  if(removalFailed||purgeFailed)return ["legacy-copy","legacy-copy-removing"];
  return legacyCopyPending(index.database,database(),opened.dataDir)?["legacy-copy"]:[];
}
export function coreForgetPending(index:MemoryIndex):string[] {
  return [...(openDebts.get(index)??[]),...legacyPending(index)];
}
/** Try again, after it closed the idle sessions: takes off what is really paid. A session still open keeps both. */
export function settleOpenDebts(index:MemoryIndex) {
  if(memcoreStaleSessions()?.length!==0)return;
  const failed=sweepsLeft.get(index),debts=openDebts.get(index);
  debts?.delete("engine-sessions");
  if(failed!==null&&!failed?.size)debts?.delete("messages");
}
function pendingOf(index:MemoryIndex,byPhrase:boolean):string[] {
  const pending=byPhrase?PHRASE_PENDING:["engine-sessions"];
  oweCore(index,pending);
  return [...pending,...legacyPending(index)];
}

const refuse=(message:string,status:number)=>Object.assign(new Error(message),{status});
/** The chat window passages of notes about to be forgotten by id go first (chatWindowsNotesForgotten); when that cannot commit nothing is
 * forgotten and the request may be sent again (fails closed: a forget whose note went could never find those windows again, MAIN-RULING :13505). */
const hideNoteWindows=(notes:Array<{record:string;place:string;text:string}>,committed?:()=>void)=>{try{return chatWindowsNotesForgotten(notes,committed);}catch{throw refuse("MEMORY_FORGET_RETRY: chat recall could not be cleared; nothing was forgotten, send the forget again",503);}};
const inPlaces="IN (SELECT value FROM json_each(?))";
function copyCommit(index: MemoryIndex): (() => void) | undefined {
  const local = opened;
  if (local?.index === index) return () => removeCopyForForget(local.dataDir);
}
/** SR07 (FABLE :22251/:22415 H1): a core forget reaches memory-set-aside.db too, after the door's own checks and before its first durable write. A place
 * row goes when it names a forgotten note's old record (legacy:<id>:<version>: that id) or an asked record id, or holds the phrase or a forgotten note's
 * words (instr, as holdsPhrase); a forget asked of one bot matches words only in that bot's reach. No place: nothing is read. Throws when the place
 * cannot commit: the door answers its failure and has forgotten nothing. */
function cleanPlaceForForget(db:DatabaseSync,noteIds:readonly string[],recordIds:readonly string[],phrase:string|undefined,committed?:()=>void,botId?:string):void{
  if(!setAsidePlaceExists())return;
  const keys:string[]=[],texts=phrase!==undefined?[phrase]:[];
  // a note's record and an asked record id are entry ids: a migrated one is legacy:<id>:<version> (legacy-v14.ts), the old record's id
  const take=(record:string,text:unknown)=>{const legacy=/^legacy:(.+):\d+$/.exec(record);keys.push(legacy?legacy[1]!:record);if(String(text??"").trim())texts.push(String(text).trim());};
  for(const note of db.prepare(`SELECT record,text FROM notes WHERE id ${inPlaces}`).all(JSON.stringify(noteIds)))take(String(note.record??""),note.text);
  for(const entry of db.prepare(`SELECT id,text FROM entries WHERE id ${inPlaces}`).all(JSON.stringify(recordIds)))take(String(entry.id),entry.text);
  for(const id of recordIds)take(id,undefined);
  const store=executionStore(),threads=botId===undefined||!store?null:new Set(store.threadIdsForBot(botId)); // no store: every row (fail closed)
  cleanSetAside(keys,{committed,...texts.length?{words:(text:string)=>texts.some(words=>text.includes(words))}:{},
    ...threads&&botId!==undefined?{inReach:(_tbl:string,row:Record<string,unknown>)=>setAsideRowInReach(database(),row,botId,threads)}:{}});
}

export function memcoreAgentDoor(path:string,body:unknown,caller:DoorCaller,roster:PlaceRoster,index:MemoryIndex,chats?:ChatPhraseForget,notebook?:()=>void) {
  const reader=readerOf(caller);
  const readable=places(reader,roster); // read from the live roster on every call
  const keys=JSON.stringify(readable);
  const db=index.database;
  if(path==="/api/internal/memory/save"){
    const input=save.parse(body);
    // a call "made" over five minutes from now is refused: were its note forgotten, the mark would stand ahead of every honest save
    if(input.calledAt>Date.now()+FORGET_KEY_AHEAD_MS)throw refuse("INVALID_MEMORY_ARGUMENTS",400);
    // D4 (MAIN-RULING 2026-11-30T10:29Z): every save comes here. The owner's own typed turn that the caller lets through (`direct`) writes
    // the note now; every other save is held for the owner and lands on approval (memcoreOwnerDoor held-approve). Nothing is written elsewhere.
    // rev4 A4: a direct save whose turn names no owner line (cannot happen under index.ts S2) is held for the owner instead (fails closed)
    const sourceIds=caller.ownerTyped&&caller.threadId&&caller.ownerLineIds?.length?caller.ownerLineIds:null;
    const direct=caller.direct===true&&caller.ownerTyped&&sourceIds!==null;
    const place=direct?savePlace(reader,readable):heldPlace(caller,roster);
    if(!place)throw refuse("MEMORY_NO_PLACE: this conversation has no memory place",403);
    // A retry is the same bot, the same place and the same key: the key is bound to the place, so a key first used in
    // another place is a different save and can never carry that place's note here. The note's index row gets its id
    // from the same three facts, so a retried save rewrites the same row. Nothing in the body names a bot, place or record.
    const bound=input.idempotencyKey?createHash("sha256").update(`${caller.botId}\n${place}\n${input.idempotencyKey}`).digest("hex"):null;
    const record=`nr_${bound?bound.slice(0,24):randomUUID().replaceAll("-","").slice(0,24)}`;
    // Secret values are masked before the words are stored, as the old save path does (authority.ts saveMemoryCandidate).
    const text=redactSecretsInText(input.text).trim();
    // a key already held for the owner stays held, whatever this turn may do now: a retry never writes past the owner's approval
    const waiting=bound?db.prepare("SELECT id,text FROM held WHERE bot=? AND idem=?").get(caller.botId,bound):undefined;
    if(waiting&&direct){if(String(waiting.text)!==text)throw refuse("MEMORY_IDEMPOTENCY_CONFLICT: this save key was already used for another note",409);return {heldId:String(waiting.id),place,state:"candidate",pendingReview:true,saved:false,note:HELD_SAVE_NOTE};}
    if(!direct){
      // a retry of a save the owner already approved is that note; the same key with other words is not a retry
      const landed=bound?db.prepare("SELECT id,text FROM notes WHERE bot=? AND idem=?").get(caller.botId,bound):undefined;
      if(landed){if(String(landed.text)!==text)throw refuse("MEMORY_IDEMPOTENCY_CONFLICT: this save key was already used for another note",409);return {noteId:String(landed.id),place,state:"active",pendingReview:false,saved:true};}
      const kept=index.atomic(()=>{
        // rev4 A3: an owner-typed save that is held keeps its turn's lines too, but only on the call that created the held row: a retry under
        // the same key (holdSave returns the existing row) from a later turn adds nothing (its line would be hidden for good, P2)
        const created=!bound||!db.prepare("SELECT 1 FROM held WHERE bot=? AND idem=?").get(caller.botId,bound);
        const row=holdSave(db,{bot:caller.botId,place,text,replaces:input.replaces,idem:bound??undefined,record,called:input.calledAt,...caller.outside?{kind:OUTSIDE_NOTE_KIND}:{}});
        if(created&&row.text===text&&sourceIds)chatWindowsNoteSaved(db,row.record,caller.threadId!,sourceIds);
        return row;
      });
      if(kept.text!==text)throw refuse("MEMORY_IDEMPOTENCY_CONFLICT: this save key was already used for another note",409);
      return {heldId:kept.id,place,state:"candidate",pendingReview:true,saved:false,note:HELD_SAVE_NOTE};
    }
    // The note and its index row are ONE transaction: a correction that fails or stops half way leaves the old note found
    // and the new one absent, never the old one hidden with nothing in its place.
    const note=(()=>{try{return index.atomic(()=>{
      // a retry under the same key is the note it already wrote: its lines stay the ones of the turn that wrote it (Astra 089809d74f High 1)
      const fresh=!bound||!db.prepare("SELECT 1 FROM notes WHERE bot=? AND idem=?").get(caller.botId,bound);
      const written=saveNote(db,{bot:caller.botId,place,text,replaces:input.replaces,idem:bound??undefined,record,called:input.calledAt,...caller.outside?{kind:OUTSIDE_NOTE_KIND}:{}})!;
      // The same key with other words is not a retry: nothing is written and the answer says so (only a completed write is "saved").
      if(written.text!==text)throw refuse("MEMORY_IDEMPOTENCY_CONFLICT: this save key was already used for another note",409);
      index.upsert([{id:record,version:1,scopeId:place,text:written.text,deleted:false,at:written.at}]);
      // the owner's lines this note was said in, ids only, with the note (its forget by id hides them: MAIN-RULING :13576 Q-C3b (a))
      if(fresh)chatWindowsNoteSaved(db,record,caller.threadId!,sourceIds!);
      return written;
    });}finally{if(input.replaces)loadEpochs(index);}})();
    return {noteId:note.id,place,state:"active",pendingReview:false,saved:true};
  }
  if(path==="/api/internal/memory/search"){
    const input=search.parse(body);
    // The place set is inside the statement that builds the allowed set, and again inside search (readerPlaces).
    const allowed=db.prepare(`SELECT id,version FROM entries WHERE scope_id ${inPlaces}`).all(keys).map(row=>({id:String(row.id),version:Number(row.version)}));
    const found=index.search(input.query,caller.ownThreadOnly?[]:allowed,null,"",input.limit??10,ownerAlone(reader)?"owner":"shared",readable);
    const text=db.prepare(`SELECT e.text AS text,e.at AS at,e.scope_id AS place,(SELECT n.id FROM notes n WHERE n.record=e.id ORDER BY n.seq DESC LIMIT 1) AS note,EXISTS(SELECT 1 FROM notes n WHERE n.record=e.id AND n.kind=?) AS outside FROM entries e WHERE e.id=? AND e.version=? AND e.scope_id ${inPlaces}`);
    const hits=found.hits.flatMap(hit=>{
      const row=text.get(OUTSIDE_NOTE_KIND,hit.id,hit.version,keys);
      return row?[{id:hit.id,version:hit.version,text:String(row.text),at:Number(row.at),place:String(row.place),...row.note?{noteId:String(row.note)}:{},...Number(row.outside)?{outsideDerived:true}:{}}]:[];
    });
    // 1.0.26 capture: windows of earlier chats in the reader's places, in their own field (chat-windows.ts; hydrated there). `hits` stays the
    // notes alone, so a held or forgotten note is never answered as found through the owner's own line (Fable a2379b81ea H1)
    const room=Math.max(0,(input.limit??10)-hits.length),passages=(room?searchWindows(input.query,readable,room,caller.botId,caller.ownThreadOnly?hit=>hit.thread!==caller.threadId:undefined):[]).map(hit=>({id:`w_${hit.id}`,text:hit.text,place:hit.place,threadId:hit.thread,firstSeq:hit.firstSeq}));
    return {hits,...passages.length?{passages}:{},...found.noPlaces&&!passages.length?{noPlaces:true}:{}};
  }
  if(path==="/api/internal/memory/forget"){
    // Owner alone, in the owner's own typed turn only: the tool does not exist on a shared audience (section 7),
    // and a routine or a hand-off running in the bot's own chat is not the owner asking.
    if(!ownerAlone(reader)||!caller.ownerTyped||!readable.length)throw refuse("MEMORY_FORGET_OWNER_ONLY",403);
    const input=forget.parse(body);
    // the same request again (its answer was lost): the first answer, and no note is read or removed a second time (the chats are swept again, below)
    // A record may be named only if it is in a place this reader reads; the rest are counted, not touched.
    const asked=[...new Set(input.recordIds??[])];
    const mine=asked.length?db.prepare(`SELECT DISTINCT id FROM entries WHERE id ${inPlaces} AND scope_id ${inPlaces}`).all(JSON.stringify(asked),keys).map(row=>String(row.id)):[];
    // a repeat whose kept answer is not stored yet finishes the rewrite and the truncate; the ids it checks are the ones this bot may name
    const ownNotes=()=>db.prepare(`SELECT id FROM notes WHERE id ${inPlaces} AND (bot=? OR (bot='' AND place='${WORKSPACE_PLACE}')) AND place ${inPlaces}`).all(JSON.stringify(input.noteIds??[]),caller.botId,keys).map(row=>String(row.id));
    const replay=forgetReplay(`bot:${caller.botId}`,input),first=replay?index.forgotBefore(replay,{records:mine,notes:ownNotes()}):null;
    const committed=copyCommit(index);
    // a phrase is swept from this bot's chats again: what the first run changed stays changed, and a copy written since (a late reply) goes too
    const again=first&&input.phrase!==undefined&&chats?(()=>{try{return forgetInChats(index,chats,input.phrase!,caller.botId,replay!.key,committed);}finally{loadEpochs(index);}})():undefined;
    // stored only after the chat windows are purged again in this request, as every forget answer here: an owed purge goes with a restart (Q-C4)
    if(first)return {notes:first.notes,entries:first.entries,refused:first.refused,...again!==undefined?{messages:again}:{},pending:pendingOf(index,input.phrase!==undefined),done:false,stored:first.stored&&chatsSwept(input.phrase,chats,again)&&chatWindowsRepurged(input.phrase)};
    // A phrase names every note of THIS bot, in the places this reader reads, whose text holds it; they then go the way named notes go.
    // ...and the workspace notes (the owner's Settings lines), which this owner-alone reader is handed too
    const held=input.phrase===undefined?null:db.prepare(`SELECT id FROM notes WHERE (bot=? OR (bot='' AND place='${WORKSPACE_PLACE}')) AND place ${inPlaces} AND ${holdsPhrase}`).all(caller.botId,keys,input.phrase).map(row=>String(row.id));
    // SR07: the place first (the notes this forget takes: by phrase, or the asked ids of this bot's own notes in its places)
    cleanPlaceForForget(db,held??db.prepare(`SELECT id FROM notes WHERE id ${inPlaces} AND (bot=? OR (bot='' AND place='${WORKSPACE_PLACE}')) AND place ${inPlaces}`).all(JSON.stringify(input.noteIds??[]),caller.botId,keys).map(row=>String(row.id)),mine,input.phrase,committed,caller.botId);
    // a save still waiting for the owner that holds the phrase is dropped too: approving it later would write the words back (D4)
    const phrase=input.phrase;
    if(phrase!==undefined){
      const removed=index.atomic(()=>{db.prepare(`${HELD_CUT_SQL} bot=? AND place ${inPlaces} AND ${holdsPhrase} AND called IS NOT NULL GROUP BY bot ON CONFLICT(bot) DO UPDATE SET at=max(at,excluded.at)`).run(caller.botId,keys,phrase);
        return db.prepare(`DELETE FROM held WHERE bot=? AND place ${inPlaces} AND ${holdsPhrase}`).run(caller.botId,keys,phrase).changes;});
      if(removed)committed?.();
    }
    // a note named by id: every chat window passage holding its words goes in this request, before stored (MAIN-RULING :13505 Q-C3); read first
    const byId=held===null?[...db.prepare(`SELECT record,place,text FROM notes WHERE id ${inPlaces} AND (bot=? OR (bot='' AND place='${WORKSPACE_PLACE}')) AND place ${inPlaces}`).all(JSON.stringify(input.noteIds??[]),caller.botId,keys),
      ...db.prepare(`SELECT id AS record,scope_id AS place,text FROM entries WHERE id ${inPlaces} AND scope_id ${inPlaces}`).all(JSON.stringify(mine),keys)].map(row=>({record:String(row.record),place:String(row.place),text:String(row.text)})):[];
    const hid=hideNoteWindows(byId,committed);
    let messages:number|undefined;
    const done=(()=>{try{
      // the phrase in this bot's own chats becomes "[forgotten]" (the owner-alone audience reads only this bot's own place), inside the core
      // forget after its refusals, before its delete commits (MemoryIndex.forget beforeCommit)
      let swept:ReturnType<typeof sweepChats>,sweep=input.phrase!==undefined&&chats?()=>{swept=sweepChats(chats,input.phrase!,caller.botId,committed);}:undefined;
      const forgot=index.forget(mine,held??input.noteIds??[],{bot:caller.botId,places:readable},replay&&{...replay,refused:asked.length-mine.length},held!==null,{committed,beforeCommit:notebook ? ()=>{notebook();sweep?.();} : sweep});
      // the phrase in this bot's own chats becomes "[forgotten]" (the owner-alone audience reads only this bot's own place)
      if(sweep)messages=chatsSwept_(index,swept,replay!.key);
      return forgot;
    }finally{loadEpochs(index);}})();
    const refused=(done.refused??0)+asked.length-mine.length;
    return {notes:done.notes,entries:done.entries,refused,...messages!==undefined?{messages}:{},pending:pendingOf(index,held!==null),done:false,stored:done.left===0&&done.flushed&&hid&&chatsSwept(input.phrase,chats,messages)&&chatWindowsRepurged(input.phrase)}; // as the owner door below: never done, the engine session of this very turn still holds the words until its next dispatch
  }
  throw refuse("MEMORY_ROUTE_UNKNOWN",404);
}

// OWNER SETTINGS (DESIGN-MEMRAW-1025 section 5 "stays in the list as history", section 6 Forget unit (a)): the owner's list of saved notes
// and the owner's forget of a note. Owners: this door = lane q1025-memcore; the caller (server/memory/settings.ts memoryOwnerRoute, which has
// already proven the owner) = lane q1025-memcore until that layer is deleted; the Settings screen that calls it = OPEN NO-OWNER (not built).
// It answers in every memory mode: it is the owner's own action, and a forget is never paused. The owner reads and forgets the notes of
// every bot and place; nothing in the body is trusted beyond the ids it names.
export const MEMCORE_OWNER_ACTIONS=new Set(["notes-list","notes-forget","held-approve","held-decline","lines-forget"]);
const ownerAction=z.discriminatedUnion("action",[
  z.object({action:z.literal("notes-list"),botId:z.string().min(1).max(256).optional(),before:z.number().int().positive().optional(),limit:z.number().int().min(1).max(200).optional()}).strict(),
  z.object({action:z.literal("notes-forget"),noteIds:z.array(noteId).min(1).max(50).optional(),phrase:phrase.optional(),idempotencyKey:forgetKey.optional()}).strict(),
  z.object({action:z.literal("held-approve"),heldIds:z.array(noteId).min(1).max(50)}).strict(),
  z.object({action:z.literal("held-decline"),heldIds:z.array(noteId).min(1).max(50)}).strict(),
  // section C "Forget these too": exactly the lines a forget by id listed as "Also remembered" (chat-windows.ts chatWindowsLinesForgotten)
  z.object({action:z.literal("lines-forget"),lines:z.array(z.object({id:z.string().min(1).max(256),threadId:z.string().min(1).max(256)}).strict()).min(1).max(50)}).strict(),
]);
/** The owner approves one held save: its note and index row are written and the held row deleted, in ONE transaction (a failure keeps it held). */
function approveHeld(index:MemoryIndex,held:HeldSave):{heldId:string;noteId?:string;error?:string} {
  try {
    const note=(()=>{try{return index.atomic(()=>{
      const written=saveNote(index.database,{admitted:true,bot:held.bot,place:held.place,text:held.text,...held.replaces?{replaces:held.replaces}:{},...held.idem?{idem:held.idem}:{},record:held.record,...held.called!==null?{called:held.called}:{},kind:held.kind,at:held.at})!;
      index.upsert([{id:held.record,version:1,scopeId:held.place,text:written.text,deleted:false,at:written.at}]);
      index.database.prepare("DELETE FROM held WHERE id=?").run(held.id);
      return written;
    });}finally{if(held.replaces)loadEpochs(index);}})();
    return {heldId:held.id,noteId:note.id};
  }catch(error){return {heldId:held.id,error:error instanceof Error?error.message.split(":")[0]!:"MEMORY_APPROVE_FAILED"};}
}
/** A valid Settings forget of a phrase: memory/settings.ts stops every turn first (memory/forget-one.ts forgetPhraseStopped); a body that
 *  is not one is answered by the door at once (a refusal stops nothing). */
export function memcoreOwnerPhraseForget(body:unknown):boolean {
  const parsed=ownerAction.safeParse(body);
  return parsed.success&&parsed.data.action==="notes-forget"&&parsed.data.phrase!==undefined&&parsed.data.noteIds===undefined&&keyedPhrase(parsed.data);
}
/** A valid memory_forget {phrase} of a bot's turn: memory/routes.ts stops that bot's turns first for the owner's own turn. */
export function memcoreToolPhraseForget(body:unknown):boolean {
  const parsed=forget.safeParse(body);
  return parsed.success&&parsed.data.phrase!==undefined;
}
/** FORGET-DESIGN-1222 B3 step 0 of a Settings phrase forget: the door's refusal and replay reads below (arguments, forgetReplay,
 *  forgotBefore), without their side effects. Throws the door's own refusal; answers true for a replay of a key already run. */
export function memcoreOwnerPhraseStep0(body:unknown,index:MemoryIndex):boolean {
  const parsed=ownerAction.safeParse(body);
  if(!parsed.success||parsed.data.action!=="notes-forget"||(parsed.data.noteIds===undefined)===(parsed.data.phrase===undefined)||!keyedPhrase(parsed.data))throw refuse("INVALID_MEMORY_ARGUMENTS",400);
  const replay=forgetReplay("owner",parsed.data);
  return replay?index.forgotBefore(replay)!==null:false;
}
/** B3 step 0 of an owner turn's memory_forget {phrase}: the tool door's refusal and replay reads (owner alone, arguments, forgetReplay,
 *  forgotBefore), without their side effects; as memcoreOwnerPhraseStep0. */
export function memcoreToolPhraseStep0(body:unknown,caller:DoorCaller,roster:PlaceRoster,index:MemoryIndex):boolean {
  const reader=readerOf(caller);
  if(!ownerAlone(reader)||!caller.ownerTyped||!places(reader,roster).length)throw refuse("MEMORY_FORGET_OWNER_ONLY",403);
  const replay=forgetReplay(`bot:${caller.botId}`,forget.parse(body));
  return replay?index.forgotBefore(replay)!==null:false;
}
export function memcoreOwnerDoor(body:unknown,index:MemoryIndex,chats?:ChatPhraseForget,notebook?:()=>void) {
  const parsed=ownerAction.safeParse(body);
  if(!parsed.success)throw refuse("INVALID_MEMORY_ARGUMENTS",400);
  const input=parsed.data,db=index.database;
  if(input.action==="held-approve"||input.action==="held-decline"){
    const results=[...new Set(input.heldIds)].map(id=>{
      const held=readHeld(db,id);
      if(!held)return {heldId:id,error:"MEMORY_HELD_UNKNOWN"};
      if(input.action==="held-approve")return approveHeld(index,held);
      index.atomic(()=>{db.prepare(`${HELD_CUT_SQL} id=? AND called IS NOT NULL GROUP BY bot ON CONFLICT(bot) DO UPDATE SET at=max(at,excluded.at)`).run(id);db.prepare("DELETE FROM held WHERE id=?").run(id);chatWindowsSourceDropped(db,held.record);});
      return {heldId:id,declined:true};
    });
    return {results};
  }
  if(input.action==="lines-forget"){
    const committed=copyCommit(index);
    const flushed=(()=>{try{return chatWindowsLinesForgotten(input.lines,committed);}catch{throw refuse("MEMORY_FORGET_RETRY: chat recall could not be cleared; nothing was forgotten, send the forget again",503);}})();
    return {lines:input.lines.length,stored:flushed&&chatWindowsRepurged(undefined),done:false};
  }
  if(input.action==="notes-list"){
    // newest first, one bounded page (the primary key walk); a replaced or archived note is listed with its state, never loaded or recalled
    const limit=input.limit??100;
    const rows=db.prepare("SELECT n.seq AS seq,n.id AS id,n.bot AS bot,n.place AS place,n.text AS text,n.at AS at,n.pinned AS pinned,n.archived AS archived,n.kind AS kind,EXISTS(SELECT 1 FROM notes r WHERE r.replaces=n.id AND r.bot=n.bot AND r.place=n.place) AS replaced FROM notes n WHERE (? IS NULL OR n.bot=?) AND (? IS NULL OR n.seq<?) ORDER BY n.seq DESC LIMIT ?")
      .all(input.botId??null,input.botId??null,input.before??null,input.before??null,limit+1);
    const page=rows.slice(0,limit);
    return {notes:page.map(row=>({noteId:String(row.id),botId:String(row.bot),place:String(row.place),text:String(row.text),at:Number(row.at),
      state:Number(row.archived)?"archived":Number(row.replaced)?"replaced":"active",pinned:Number(row.pinned)===1,...String(row.kind)===OUTSIDE_NOTE_KIND?{outsideDerived:true}:{}})),
      ...rows.length>limit?{before:Number(page[page.length-1]!.seq)}:{},
      // saves waiting for the owner (D4), oldest first, one bounded page; never loaded or recalled until approved
      waiting:db.prepare("SELECT id,bot,place,text,at FROM held WHERE (? IS NULL OR bot=?) ORDER BY seq LIMIT 200").all(input.botId??null,input.botId??null)
        .map(row=>({heldId:String(row.id),botId:String(row.bot),place:String(row.place),text:String(row.text),at:Number(row.at)}))};
  }
  // The same forget as the tool's (MemoryIndex.forget: the note, the record it rests on and its index rows in one transaction, note_epoch
  // counted for every bot that loses a note), with no bot or place bound: the owner may name any note. The counts are read again so the
  // next dispatch of a kept engine session that was handed the note ends that session (memcoreSessionStale).
  // Note ids or an exact phrase, exactly one of them (D29). A phrase names every note of every bot and place whose text holds it.
  if((input.noteIds===undefined)===(input.phrase===undefined)||!keyedPhrase(input))throw refuse("INVALID_MEMORY_ARGUMENTS",400);
  // the same request again (a client that lost the answer): the first answer, and no note saved since then is read or removed (forgotBefore)
  // (a repeat whose kept answer is not stored yet finishes the rewrite and the truncate: forgotBefore; the owner may name any note)
  const replay=forgetReplay("owner",input),first=replay?index.forgotBefore(replay,{records:[],notes:input.noteIds??[]}):null;
  // The Settings route has passed the Forget stamp and the kept-turn checks before entering this door.
  const committed=copyCommit(index);
  // a phrase is swept from every chat again (the first run's changes stay; a copy written since goes too)
  const again=first&&input.phrase!==undefined&&chats?(()=>{try{return forgetInChats(index,chats,input.phrase!,null,replay!.key,committed);}finally{loadEpochs(index);}})():undefined;
  // as the tool's replay: stored only after a fresh purge of the chat windows in this request (Q-C4)
  if(first)return {notes:first.notes,entries:first.entries,...again!==undefined?{messages:again}:{},stored:first.stored&&chatsSwept(input.phrase,chats,again)&&chatWindowsRepurged(input.phrase),done:false,pending:pendingOf(index,input.phrase!==undefined)};
  oweCore(index,["engine-sessions"]);
  const named=input.phrase===undefined?input.noteIds!:db.prepare(`SELECT id FROM notes WHERE ${holdsPhrase}`).all(input.phrase).map(row=>String(row.id));
  const phrase=input.phrase;
  // SR07: the place first (the owner's forget reaches every bot's rows)
  cleanPlaceForForget(db,named,[],phrase,committed);
  // as the tool's: a note named by id takes every chat window passage holding its words with it, before stored (MAIN-RULING :13505 Q-C3)
  const byId=phrase===undefined?db.prepare(`SELECT record,place,text FROM notes WHERE id ${inPlaces}`).all(JSON.stringify(named)).map(row=>({record:String(row.record),place:String(row.place),text:String(row.text)})):[];
  if(phrase!==undefined){
    const removed=index.atomic(()=>{db.prepare(`${HELD_CUT_SQL} ${holdsPhrase} AND called IS NOT NULL GROUP BY bot ON CONFLICT(bot) DO UPDATE SET at=max(at,excluded.at)`).run(phrase);
      return db.prepare(`DELETE FROM held WHERE ${holdsPhrase}`).run(phrase).changes;}); // no waiting save or resend can write the words back
    if(removed)committed?.();
  }
  const hid=hideNoteWindows(byId,committed);
  let messages:number|undefined;
  const done=(()=>{try{
    // the phrase in every chat (the owner's own action reaches every chat), inside the core forget after its refusals, before its delete
    // commits (MemoryIndex.forget beforeCommit)
    let swept:ReturnType<typeof sweepChats>,sweep=input.phrase!==undefined&&chats?()=>{swept=sweepChats(chats,input.phrase!,null,committed);}:undefined;
    const forgot=index.forget([],named,undefined,replay,phrase!==undefined,{committed,beforeCommit:notebook ? ()=>{notebook();sweep?.();} : sweep});
    // the phrase in every chat becomes "[forgotten]" (the owner's own action reaches every chat)
    if(sweep)messages=chatsSwept_(index,swept,replay!.key);
    return forgot;
  }finally{loadEpochs(index);}})();
  // What is proven when this answers: the rows, their index rows and the file's bytes are gone (`stored`). NOT proven: that no kept engine
  // session or engine history file still holds the words (a kept session is ended at its next dispatch, not here) and that no turn already
  // running writes them again (design section 6 steps 4, 5 and 7, not built). Nothing here knows either whether an EARLIER forget of the same
  // note is still waiting for those (a repeated request removes nothing). So this door never answers done ("it never reports done on
  // anything less"): every answer names what is left, for the owner's "Not fully forgotten yet".
  // (A phrase forget is called only once every turn of every bot was stopped and confirmed: memory/settings.ts forgetPhraseStopped.)
  const stored=done.left===0&&done.flushed&&hid&&chatsSwept(input.phrase,chats,messages)&&chatWindowsRepurged(input.phrase);
  // section C (SEAN YES :15131): a stored forget by id lists the owner's lines still recallable in the note's place that hold one of its words
  // ("Also remembered"), for ONE owner action on exactly those ids (lines-forget); never hidden here. No match: the answer is unchanged.
  // the forget is done before this read: a listing that throws lists nothing, never fails the forget (self-review r23 Medium)
  const also=stored&&byId.length?(()=>{try{return chatWindowsAlsoRemembered(byId);}catch{return [];}})():[];
  return {notes:done.notes,entries:done.entries,...messages!==undefined?{messages}:{},stored,done:false,pending:pendingOf(index,input.phrase!==undefined),...also.length?{also}:{}};
}

/**
 * The owner's own line from the Memory page of Settings ("remember", D4: every save goes to the new core). It is the owner's action, so it is never held.
 * It becomes a workspace note (no one bot; places() gives WORKSPACE_PLACE to owner-alone readers only, never to a room, team, project or guest).
 * `actionId` is the request's key: the same request again is the note it wrote (refused once that note was forgotten), the same key with other words is refused, and words that are
 * already a live workspace note write no second copy (`duplicate`). The caller (settings.ts) has proven the owner and redacted secret values.
 */
export function memcoreRemember(index:MemoryIndex,input:{actionId:string;text:string;at:number}):{note:{noteId:string;place:string;text:string;at:number};duplicate?:true} {
  const db=index.database,text=input.text.trim();
  const bound=createHash("sha256").update(`remember\n${input.actionId}`).digest("hex"),record=`nr_${bound.slice(0,24)}`;
  const shape=(row:Record<string,unknown>)=>({noteId:String(row.id),place:String(row.place),text:String(row.text),at:Number(row.at)});
  return index.atomic(()=>{
    const prior=db.prepare("SELECT * FROM notes WHERE bot=? AND idem=?").get(WORKSPACE_BOT,bound);
    if(prior){if(String(prior.text)!==text)throw refuse("MEMORY_REMEMBER_CONFLICT",409);return {note:shape(prior)};}
    // the owner forgot the line this key wrote: the same request again is refused, never the forgotten words written back (ASTRA n4:11866)
    if(db.prepare("SELECT 1 FROM remember_gone WHERE idem=?").get(bound))throw refuse("MEMORY_REMEMBER_FORGOTTEN",409);
    // a request first answered with another key's note (same words, `duplicate`): that note again, or refused once it was forgotten (ASTRA r17 precheck)
    const alias=db.prepare("SELECT note FROM remember_alias WHERE idem=?").get(bound);
    if(alias){const was=db.prepare("SELECT * FROM notes WHERE id=?").get(String(alias.note));if(!was)throw refuse("MEMORY_REMEMBER_FORGOTTEN",409);if(String(was.text)!==text)throw refuse("MEMORY_REMEMBER_CONFLICT",409);return {note:shape(was),duplicate:true as const};}
    const same=db.prepare("SELECT n.* FROM notes n WHERE n.bot=? AND n.place=? AND n.text=? AND n.archived=0 AND NOT EXISTS(SELECT 1 FROM notes r WHERE r.replaces=n.id AND r.bot=n.bot AND r.place=n.place) LIMIT 1").get(WORKSPACE_BOT,WORKSPACE_PLACE,text);
    if(same){db.prepare("INSERT OR IGNORE INTO remember_alias(idem,note) VALUES(?,?)").run(bound,String(same.id));return {note:shape(same),duplicate:true as const};}
    const written=saveNote(db,{bot:WORKSPACE_BOT,place:WORKSPACE_PLACE,text,idem:bound,record,at:input.at})!;
    index.upsert([{id:record,version:1,scopeId:WORKSPACE_PLACE,text:written.text,deleted:false,at:written.at}]);
    return {note:shape({id:written.id,place:written.place,text:written.text,at:written.at})};
  });
}

/** The line above the notes a turn is given. */
export const PINNED_NOTES_HEADING="Saved notes (you were asked to keep these; newest first):";
/**
 * Turn render: the pinned notes of places(reader), read from the live roster at this dispatch, as one block for the prompt.
 * A replaced, archived or forgotten note is not in it (the read's own WHERE clause). A note saved on a turn that read outside
 * content is NOT loaded here: it stays reachable by memory_search, which marks the reading turn (routes.ts); a prompt that
 * carried it would rest on outside words with no mark (fails closed, DECISIONS D15). Nothing to show, no place or a failed
 * read: the empty string, and the turn goes on without notes (MAIN-RULING local-memory-budget: this never stops a turn).
 */
export function memcorePinnedBlock(caller:DoorCaller,roster:PlaceRoster,index:MemoryIndex):string {
  try {
    const readable=places(readerOf(caller),roster);
    if(!readable.length)return "";
    const pinned=readPinned(index.database,caller.botId,readable,PINNED_NOTES_MAX_BYTES,OUTSIDE_NOTE_KIND);
    return pinned.lines.length?`${PINNED_NOTES_HEADING}\n${pinned.lines.join("\n")}`:"";
  }catch{return "";}
}
