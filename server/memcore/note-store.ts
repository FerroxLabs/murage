// 1.0.25 memory core: the note rows (DESIGN-MEMRAW-1025 sections 4 and 5; MAIN-RULING 2026-11-28T22:15Z items 1, 3, 4).
// Owners: this file = lane q1025-memcore; the callers (memory_save door, approval, turn render) = lane q1025-memcore until MAIN seats the cutover.
// A note is one row, written once, never edited. The rows live in the same file as the record index, so one
// transaction can forget a record's notes and its index rows together (MemoryIndex.forget).
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "../sqlite-open.ts";
import { noteLine, PINNED_NOTES_MAX_BYTES, type Note, type PinnedNotes } from "./notes.ts";
import { WORKSPACE_PLACE } from "./places.ts";
/** The bot column of a workspace note: the owner's own line from Settings (D4), kept for no one bot and read by every owner-alone turn. */
export const WORKSPACE_BOT="";
const ownerOf=(bot:string,place:string)=>place===WORKSPACE_PLACE?WORKSPACE_BOT:bot;

export const NOTES_SCHEMA=`CREATE TABLE IF NOT EXISTS notes(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,bot TEXT NOT NULL,place TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL,pinned INTEGER NOT NULL DEFAULT 1,archived INTEGER NOT NULL DEFAULT 0,replaces TEXT,kind TEXT NOT NULL DEFAULT 'note',record TEXT,idem TEXT,called INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS notes_idem ON notes(bot,idem) WHERE idem IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_read ON notes(bot,place,at);
CREATE TABLE IF NOT EXISTS held(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,bot TEXT NOT NULL,place TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL,replaces TEXT,kind TEXT NOT NULL DEFAULT 'note',record TEXT NOT NULL,idem TEXT,called INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS held_idem ON held(bot,idem) WHERE idem IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_replaces ON notes(replaces);
CREATE INDEX IF NOT EXISTS notes_record ON notes(record);
CREATE INDEX IF NOT EXISTS notes_walk ON notes(bot,place,at,pinned,archived,kind,id);
CREATE INDEX IF NOT EXISTS notes_replaced ON notes(replaces,bot,place);
CREATE TABLE IF NOT EXISTS note_epoch(bot TEXT PRIMARY KEY,n INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS forget_replay(key TEXT PRIMARY KEY,shape TEXT NOT NULL,notes INTEGER NOT NULL,entries INTEGER NOT NULL,refused INTEGER NOT NULL,stored INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS forget_cut(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS save_cut(bot TEXT PRIMARY KEY,at INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS remember_gone(idem TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS remember_alias(idem TEXT PRIMARY KEY,note TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS forgotten_ids(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS forgotten_word_ids(id TEXT PRIMARY KEY) WITHOUT ROWID;`;
/** Every note and record id a forget took out of this file (MemoryIndex.forget, its own transaction): word-free, kept, so a restore and an
 * Undo take the same ids out of the core file of the folder that becomes live (memcore/restore-forgets.ts), as messages.db's tombstones do. */
export const FORGOTTEN_IDS_SQL="INSERT OR IGNORE INTO forgotten_ids(kind,id) SELECT 'note',id FROM notes WHERE record IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))";
/** The key of every forgotten Settings line (a workspace note, door.ts memcoreRemember): the forget removes the note row, so without this
 * the same request sent again finds no note under its key and writes the forgotten words back (ASTRA n4:11866). A Settings line carries
 * no call time (the save cut cannot hold it), so its key is kept; one short row per line the owner forgot, never read on a turn.
 * A request answered with a note another key wrote (same words) keeps its key in remember_alias instead: once that note is gone it is refused too. */
export const REMEMBER_GONE_SQL="INSERT OR IGNORE INTO remember_gone(idem) SELECT idem FROM notes WHERE (record IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))) AND bot='' AND idem IS NOT NULL";
/** A notes table made before `called` existed gets the column (the file was never shipped with the switch on; its rows keep NULL). */
export const NOTES_CALLED_SQL="ALTER TABLE notes ADD COLUMN called INTEGER";

/** Counts, per bot, the times one of its notes was taken back: forgotten (MemoryIndex.forget) or corrected (saveNote with `replaces`).
 * Written in the SAME transaction as the change. An engine session that was given the bot's notes before the count moved may still
 * hold the old words, so the dispatch ends it (door.ts memcoreSessionStale). */
export const BUMP_EPOCH_SQL="INSERT INTO note_epoch(bot,n) VALUES(?,1) ON CONFLICT(bot) DO UPDATE SET n=n+1";

/** Records whose note the owner replaced or archived. Search drops them inside its WHERE clause (MemoryIndex.search). */
export const HIDDEN_RECORDS_SQL="SELECT n.record FROM notes n WHERE n.record IS NOT NULL AND (n.archived=1 OR EXISTS(SELECT 1 FROM notes r WHERE r.replaces=n.id AND r.bot=n.bot AND r.place=n.place))";

/**
 * A SAVE SENT AGAIN AFTER ITS NOTE WAS FORGOTTEN (OPUS :10918 H2, FABLE :10919 H2; DECISIONS D34). The only kept record of a save is its note
 * row, and a forget removes that row (forget means forget), so a repeat of the save whose first answer was lost (the memory mount retries a
 * write) would write the forgotten note back. Each save call therefore carries the time it was made (`called`, set by the mount once per
 * call and the same on every attempt of it); the note row keeps it; a forget writes, in its own transaction, the newest `called` among the
 * notes each bot loses (save_cut, one row per bot, only ever raised: MemoryIndex.forget). A save that finds no note under its key and
 * was called at or before that mark may be such a repeat, so it is refused whole and writes nothing. Call times are compared with call
 * times only, never with a clock. What is kept says nothing of the forgotten note beyond when its save was asked.
 */
export const SAVE_CUT_SQL="INSERT INTO save_cut(bot,at) SELECT bot,max(called) FROM notes WHERE (record IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))) AND called IS NOT NULL GROUP BY bot ON CONFLICT(bot) DO UPDATE SET at=max(at,excluded.at)";
export interface SaveNote {bot:string;place:string;text:string;replaces?:string;kind?:string;record?:string;idem?:string;at?:number;pinned?:boolean;
  /** When the save call was made (ms, from the caller). With it, a save called no later than the bot's newest forgotten note's is refused. */
  called?:number;
  /** The save was held and admitted against the cut then; the owner approved it now, so a cut raised since does not refuse it (it keeps `called`). */
  admitted?:boolean;
  /** The save is waiting for the owner's approval. It writes NO note row; the caller saves again, without this flag, at approval. */
  held?:boolean}

/**
 * A SAVE WAITING FOR THE OWNER (MAIN-RULING 2026-11-30T10:29Z D4: every save, in every place, goes to the new core; a held save lands on
 * approval; no old-store writes). A held save is one row of `held`: never a note, never indexed, never loaded or recalled, so nothing a
 * turn reads can carry it. Approval (door.ts memcoreOwnerDoor held-approve) writes the note and its index row and deletes the held row in
 * ONE transaction; a decline or a forget deletes the held row (secure_delete is on for the file).
 */
export interface HeldSave {id:string;bot:string;place:string;text:string;at:number;replaces:string|null;kind:string;record:string;idem:string|null;called:number|null}
const toHeld=(row:Record<string,unknown>):HeldSave=>({id:String(row.id),bot:String(row.bot),place:String(row.place),text:String(row.text),at:Number(row.at),
  replaces:row.replaces==null?null:String(row.replaces),kind:String(row.kind),record:String(row.record),idem:row.idem==null?null:String(row.idem),called:row.called==null?null:Number(row.called)});
/** Keep one save for the owner. A retry under the same key is the row it already wrote. */
export function holdSave(db:DatabaseSync,input:Omit<SaveNote,"held"|"pinned">&{record:string}):HeldSave {
  const text=input.text.trim();
  if(!text)throw Object.assign(new Error("MEMORY_NOTE_EMPTY"),{status:400});
  if(input.idem){
    const prior=db.prepare("SELECT * FROM held WHERE bot=? AND idem=?").get(input.bot,input.idem);
    if(prior)return toHeld(prior);
  }
  // as saveNote: a call made no later than a forgotten or declined save's may be that save sent again; it is refused and nothing is held
  const cut=input.called===undefined?undefined:db.prepare("SELECT at FROM save_cut WHERE bot=?").get(input.bot)?.at;
  if(cut!==null&&cut!==undefined&&input.called!<=Number(cut))throw Object.assign(new Error("MEMORY_SAVE_TOO_LATE: this save was asked before a note was forgotten or declined, so it cannot be told from a repeat of that save, and nothing was kept. If the owner still wants this kept, save it again as a new request."),{status:409});
  const id=`h_${randomUUID().replaceAll("-","").slice(0,12)}`;
  db.prepare("INSERT INTO held(id,bot,place,text,at,replaces,kind,record,idem,called) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(id,input.bot,input.place,text,Math.trunc(input.at??Date.now()),input.replaces??null,input.kind??"note",input.record,input.idem??null,input.called??null);
  return toHeld(db.prepare("SELECT * FROM held WHERE id=?").get(id)!);
}
export const readHeld=(db:DatabaseSync,id:string):HeldSave|null=>{const row=db.prepare("SELECT * FROM held WHERE id=?").get(id);return row?toHeld(row):null;};

const toNote=(row:Record<string,unknown>):Note=>({id:String(row.id),place:String(row.place),text:String(row.text),at:Number(row.at),pinned:Number(row.pinned)===1,archived:Number(row.archived)===1,replaces:row.replaces==null?null:String(row.replaces),kind:String(row.kind)});

/** Append one note and return it after the commit. A held save returns null and leaves the file untouched. */
export function saveNote(db:DatabaseSync,input:SaveNote):Note|null {
  const text=input.text.trim();
  if(!text)throw Object.assign(new Error("MEMORY_NOTE_EMPTY"),{status:400});
  if(input.held)return null;
  if(input.idem){ // a retried save is the note it already wrote, never a second pinned copy
    const prior=db.prepare("SELECT * FROM notes WHERE bot=? AND idem=?").get(input.bot,input.idem);
    if(prior)return toNote(prior);
  }
  if(input.called!==undefined&&!input.admitted){ // no note under this key: a call made no later than a forgotten note's may be that note's save sent again
    const cut=db.prepare("SELECT at FROM save_cut WHERE bot=?").get(input.bot)?.at;
    if(cut!==null&&cut!==undefined&&input.called<=Number(cut))throw Object.assign(new Error("MEMORY_SAVE_TOO_LATE: this save was asked before a note was forgotten, so it cannot be told from a repeat of the forgotten note's save, and nothing was saved. If the owner still wants this kept, save it again as a new request."),{status:409});
  }
  // A correction names a note of the same bot in the same place; a note never reaches across places.
  if(input.replaces&&!db.prepare("SELECT 1 FROM notes WHERE id=? AND bot=? AND place=?").get(input.replaces,input.bot,input.place))
    throw Object.assign(new Error("MEMORY_NOTE_REPLACES_UNKNOWN"),{status:404});
  const id=`n_${randomUUID().replaceAll("-","").slice(0,12)}`;
  db.prepare("INSERT INTO notes(id,bot,place,text,at,pinned,replaces,kind,record,idem,called) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(id,input.bot,input.place,text,Math.trunc(input.at??Date.now()),input.pinned===false?0:1,input.replaces??null,input.kind??"note",input.record??null,input.idem??null,input.called??null);
  if(input.replaces)db.prepare(BUMP_EPOCH_SQL).run(input.bot); // a correction takes the old words back (the caller's transaction holds both)
  return toNote(db.prepare("SELECT * FROM notes WHERE id=?").get(id)!);
}

/** The most note rows one read of pinned notes looks at, over all its places together. */
export const PINNED_SCAN_MAX=2000;
/**
 * The bot's pinned notes for these places: newest first, whole notes only, up to the byte cap, then one line with
 * the rest. The work is bounded and does not grow with how many notes exist: per place, one walk of the
 * notes_walk index, newest first, of at most PINNED_SCAN_MAX entries shared between the places, and one keyed
 * notes_replaced lookup per entry (was it replaced). Both are answered from the index alone: no note row and no
 * note text is read by the walk. A note's row is read only while the block still has room, so the text read is at
 * most the byte cap plus the one note that did not fit, however many notes exist. Entries older than the bound are
 * not looked at, and the last line says so. The bot and the place are in the WHERE clause. It never throws: a failed read loads
 * nothing and says so (`failed`), and the turn goes on (MAIN-RULING local-memory-budget). `exceptKind` leaves notes
 * of that kind out of the read and of the count.
 */
export function readPinned(db:DatabaseSync,bot:string,placeSet:Iterable<string>,maxBytes=PINNED_NOTES_MAX_BYTES,exceptKind:string|null=null):PinnedNotes&{failed?:boolean;older?:boolean} {
  const loaded:Note[]=[],lines:string[]=[];
  let bytes=0;
  try {
    const placeList=[...new Set(placeSet)].slice(0,PINNED_SCAN_MAX);
    if(!placeList.length)return {loaded,notLoaded:0,lines,bytes};
    const each=Math.max(1,Math.floor(PINNED_SCAN_MAX/placeList.length));
    const newest=db.prepare("SELECT n.seq AS seq,n.id AS id,n.place AS place,n.at AS at,n.pinned AS pinned,n.archived AS archived,n.kind AS kind FROM notes n INDEXED BY notes_walk WHERE n.bot=? AND n.place=? ORDER BY n.at DESC LIMIT ?");
    const replaced=db.prepare("SELECT 1 FROM notes r INDEXED BY notes_replaced WHERE r.replaces=? AND r.bot=? AND r.place=?");
    const whole=db.prepare("SELECT * FROM notes WHERE seq=?");
    const rows:Record<string,unknown>[]=[];
    let older=false;
    for(const place of placeList){
      const got=newest.all(ownerOf(bot,place),place,each+1);
      if(got.length>each){older=true;got.length=each;}
      rows.push(...got);
    }
    rows.sort((a,b)=>Number(b.at)-Number(a.at)||Number(b.seq)-Number(a.seq));
    let notLoaded=0,full=false;
    for(const row of rows){
      if(Number(row.pinned)!==1||Number(row.archived)===1||exceptKind!==null&&String(row.kind)===exceptKind)continue;
      if(replaced.get(String(row.id),ownerOf(bot,String(row.place)),String(row.place)))continue;
      if(full){notLoaded++;continue;} // counted from the index entry; its row is not read
      const kept=whole.get(Number(row.seq));
      if(!kept)continue;
      const note=toNote(kept),line=noteLine(note),size=Buffer.byteLength(line)+1;
      if(bytes+size>maxBytes){full=true;notLoaded++;continue;} // newest wins: never skip a newer note to fit an older one
      loaded.push(note);lines.push(line);bytes+=size;
    }
    if(older)lines.push(`(${notLoaded>0?`more than ${notLoaded} more`:"older"} saved notes not loaded here; search memory to read them)`);
    else if(notLoaded>0)lines.push(`(${notLoaded} more saved ${notLoaded===1?"note":"notes"} not loaded here; search memory to read ${notLoaded===1?"it":"them"})`);
    return older?{loaded,notLoaded,lines,bytes,older}:{loaded,notLoaded,lines,bytes};
  }catch{return {loaded:[],notLoaded:0,lines:[],bytes:0,failed:true};}
}
