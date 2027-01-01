// 1.0.25 memory core: stepping back to 1.0.24 (DESIGN-MEMRAW-1025 section 9, "Step back to 1.0.24"), run by the recovery command
// `memory-downgrade --to 14` before the 1.0.24 install starts.
// Owners: this file and its call in installation-recovery-command.ts = lane q1025-memraw-migrate; the confirm text in the app = OPEN NO-OWNER. keepForgottenIds (MC63 n2) = cl-memcorerestore1.
// 1.0.25 changes nothing in messages.db's schema, so there is no schema step: mode and the excluded chats are still the 1.0.24 rows. What
// 1.0.24 cannot read is the core file, so its notes go to each bot's notebook (1.0.24 loads MEMORY.md and reads memory/*.md on demand)
// and the file is removed (1.0.24's backup would meet an unknown component).
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { settingsPath } from "../../shared/setting-ref.ts";
import { writeFileAtomic } from "../atomic.ts";
import { installWriteRevisionTriggers } from "../app-write-revision.ts";
import { botWorkspacePath, MEMORY_SEED } from "../workspace.ts";
import { closeMemcore, memcoreFile } from "./door.ts";
import { classifyLegacyKeys, legacyPurgeOwed, markLegacyPurgeOwed, purgeLegacyV14, reconcileForgottenSources, UNPLACED_BOT, withSecureDelete } from "./legacy-v14.ts";
import { forgetRowsInTransaction } from "./index.ts";
import { removeCoveredLegacyNotes } from "./legacy-removal.ts";
import { FORGET_OWED, hasForgetRows, forgottenPhraseSpans, keepCoreIdsAsTombstones } from "../memory/forgotten-phrases.ts";

import { savedOwnerTimeZone } from "../owner-time-zone.ts";
import { recordStepBackLines, STEP_BACK_BEGUN_SCHEMA, STEP_BACK_EXPORT_SQL, STEP_BACK_FILE, STEP_BACK_HEADER, STEP_BACK_POINTER, stepBackLine } from "./re-upgrade.ts";

export { STEP_BACK_FILE, STEP_BACK_POINTER };
/** The step-back confirm text's two declared losses (design section 9; W12 asserts both). */
export const STEP_BACK_CONFIRM_LINES=[
  "Notes saved for a room, team or project are kept in the bot's own notebook; in 1.0.24 the bot does not recall them in that room.",
  "In 1.0.24, turning memory off does not stop a bot from searching your chats.",
] as const;

/** Each folder from the data folder down is a real folder, made 0700 one level at a time; a link at any level is refused, never followed. */
function realFolder(root:string,...names:string[]):string {
  let path=root;
  for(const name of names){
    path=join(path,name);
    if(!existsSync(path))mkdirSync(path,{mode:0o700});
    const stat=lstatSync(path);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw Object.assign(new Error("UNSAFE_NOTEBOOK_PATH"),{code:"UNSAFE_NOTEBOOK_PATH"});
  }
  return path;
}

/** MC63 n2: the ids this core's forgets took out (forgotten_ids, ids only) would leave with the file, and a backup restored after the next
 * upgrade whose core still holds such a note would bring it back (memcore/restore-forgets.ts reads the live folder's ids). They are kept
 * first as tombstones in messages.db (memory/forgotten-phrases.ts CORE_ID_TOMBSTONE: 1.0.24 keeps memory_tombstones, and the carry and the
 * bring-over read them back), in one transaction. With no messages.db memory ledger to keep them in, the step back stops with nothing changed. */
function keepForgottenIds(file:string,dataDir:string):void {
  const core=openSqlite(file);
  let ids:Array<{kind:string;id:string}>=[];
  try {
    core.exec("PRAGMA busy_timeout=5000");
    if(core.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forgotten_ids'").get())ids=core.prepare("SELECT kind,id FROM forgotten_ids WHERE kind!='notebook'").all().map(row=>({kind:String(row.kind),id:String(row.id)}));
  } finally { core.close(); }
  if(!ids.length)return;
  const path=join(dataDir,"messages.db");
  const legacy=existsSync(path)?openSqlite(path):null;
  try {
    if(!legacy||!legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_tombstones'").get())
      throw Object.assign(new Error("MEMORY_FORGOTTEN_IDS_UNKEPT: Murage cannot step back to 1.0.24: it would lose its list of memories you asked it to forget, and they could come back. Nothing was changed. Contact support."),{code:"MEMORY_FORGOTTEN_IDS_UNKEPT"});
    legacy.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
    beginWrite(legacy, "keep_core_forgets");
    try { keepCoreIdsAsTombstones(legacy,ids); endWrite(legacy, "keep_core_forgets"); } catch(error){ try{undoWrite(legacy, "keep_core_forgets");}catch{/* the error below is the one that counts */} throw error; }
  } finally { legacy?.close(); }
}

export interface StepBack {exported:Record<string,number>;purged:boolean;removed:boolean;excluded:number}

/** MAIN :37341. A live note without a bot has no notebook on this export path. Check before either downgrade step writes. */
export function refuseUnexportableStepBackNotes(dataDir:string, notebooksOnly=false):void {
  const file=memcoreFile(dataDir);
  if(!existsSync(file))return;
  const journals=["-wal","-journal"].filter(suffix=>existsSync(file+suffix));
  for(const suffix of ["",...journals]){
    const stat=lstatSync(file+suffix);
    if(!stat.isFile()||stat.isSymbolicLink())throw Object.assign(new Error("UNSAFE_MEMORY_INDEX"),{code:"UNSAFE_MEMORY_INDEX"});
  }
  // SQLite can create sidecars on a read-only open. Recover a journal on a private copy under the installation lease.
  const scratch=journals.length?mkdtempSync(join(tmpdir(),"murage-core-preflight-")):null;
  try {
    const source=scratch?memcoreFile(scratch):pathToFileURL(file).href+"?immutable=1";
    if(scratch)for(const suffix of ["",...journals])copyFileSync(file+suffix,source+suffix,constants.COPYFILE_FICLONE);
    const db=openSqlite(source,{readOnly:!scratch});
    try {
      if(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='forgotten_ids'").get() && db.prepare("SELECT 1 FROM forgotten_ids WHERE kind='notebook' LIMIT 1").get())
        throw Object.assign(new Error(`MEMORY_FORGET_UNFINISHED: Finish the notebook cleanup in ${settingsPath("Memory")} before stepping back.`),{code:"MEMORY_FORGET_UNFINISHED"});
      if(!notebooksOnly && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='notes'").get()
        &&db.prepare(`${STEP_BACK_EXPORT_SQL} AND n.bot=? LIMIT 1`).get(1,UNPLACED_BOT))
        throw Object.assign(new Error("MEMORY_STEP_BACK_TEAM_NOTE_KEPT"),{code:"MEMORY_STEP_BACK_TEAM_NOTE_KEPT"});
    } finally { db.close(); }
  } finally { if(scratch)rmSync(scratch,{recursive:true,force:true}); }
}

const OWNER_SETTINGS="memory-owner-settings";
/** Step back 2: the chats with a no-memory line join 1.0.24's excluded list (memory_scope_bindings memory-owner-settings, the row 1.0.24's
 * Settings reads), in one transaction on messages.db. Returns how many chats were added. */
export function excludeFlaggedChats(legacy:DatabaseSync):number {
  if(!legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get())return 0;
  const flagged=legacy.prepare("SELECT DISTINCT thread_id AS thread FROM messages WHERE json_valid(json) AND json_extract(json,'$.memoryOff')").all().map(row=>String(row.thread));
  if(!flagged.length)return 0;
  legacy.exec("BEGIN IMMEDIATE");
  try {
    const row=legacy.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(OWNER_SETTINGS);
    const current=row?JSON.parse(String(row.intent)) as {excludedThreadIds?:unknown}:{excludedThreadIds:[],extractorInstanceId:null};
    const before=Array.isArray(current.excludedThreadIds)?current.excludedThreadIds.map(String):[];
    const added=flagged.filter(thread=>!before.includes(thread));
    const intent=JSON.stringify({...current,excludedThreadIds:[...before,...added]});
    if(row)legacy.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(intent,OWNER_SETTINGS);
    else {
      const installation=String(legacy.prepare("SELECT installation_id AS id FROM memory_meta WHERE id=1").get()?.id);
      let scope=legacy.prepare("SELECT id FROM memory_scopes WHERE kind='workspace' AND owner_key=?").get(installation)?.id as string|undefined;
      if(!scope){scope=randomUUID();legacy.prepare("INSERT INTO memory_scopes VALUES(?,'workspace',?,'[]',0)").run(scope,installation);}
      legacy.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','owner-settings',0,'granted',?)").run(OWNER_SETTINGS,scope,intent);
    }
    if(added.length)legacy.exec("UPDATE memory_meta SET policy_revision=policy_revision+1");
    legacy.exec("COMMIT");
    return added.length;
  }catch(error){legacy.exec("ROLLBACK");throw error;}
}

/** The step back of a core file refuses any Forget still owed, its log row too. The --to 14 command asks this before its format step, so a
 * refusal leaves the folder one 1.0.24 cannot open (q1026-extb :47308, MAIN r711: it opened there, a forgotten note among its old records). */
export function refuseOwedStepBack(dataDir:string):void {
  // Step back 0 (ASTRA :14933, DESIGN-FORGETONE2-1026 section 2): a words forget writes its call row before it deletes in this file, so a
  // crash in between leaves notes here that hold the forgotten words; exported, 1.0.24 would have them again. Stop with this file kept
  // (fail closed): the next 1.0.25 start finishes the forget before any turn (finishOwedForgets), then the step back exports what is left.
  if(existsSync(memcoreFile(dataDir))&&existsSync(join(dataDir,"messages.db"))){
    const legacy=openSqlite(join(dataDir,"messages.db"),{readOnly:true});
    try {
      if(hasForgetRows(legacy,FORGET_OWED))
        throw Object.assign(new Error("MEMORY_FORGET_UNFINISHED: a forget is not finished yet. Start Murage once so it finishes, then step back again. Nothing was changed."),{code:"MEMORY_FORGET_UNFINISHED"});
    } finally { legacy.close(); }
  }
}

/**
 * 1. A purged rollback copy stays purged (nothing here writes messages.db).
 * 2. Every chat holding a line with the no-memory flag (said while memory was paused or off; messages.json $.memoryOff, written by lane
 *    q1025-memraw-forget) is ADDED to the excluded list in the 1.0.24 rows, because 1.0.24 does not know the flag (over-exclusion, fail closed).
 * 3. Every live note (not archived, not replaced) of a bot goes to that bot's notebook as memory/from-1.0.25.md (one line each, pinned ones
 *    marked, re-upgrade.ts reads it back at the next upgrade) with one pointer line in
 *    MEMORY.md: the notes created in 1.0.25, plus the migrated ones when the copy was purged (otherwise 1.0.24 still has their records).
 *    Room, team, project and workspace notes go there too: the notebook is read by owner-audience turns only, never wider (fail closed).
 * 4. The core file and its -wal/-shm are removed.
 * Before any of it: a words forget still owed (its call row in messages.db, memory/forget-one.ts) stops the step back, nothing changed; the
 * core's forgotten ids are kept as tombstones in messages.db (keepForgottenIds, MC63 n2), or the step back stops, nothing changed.
 * A live note holding a forgotten phrase of its bot, saved no later than that phrase's last forget, is not exported (step 3).
 */
export function stepBackMemcoreTo1024(dataDir:string):StepBack {
  closeMemcore();
  const file=memcoreFile(dataDir);
  if(!existsSync(file))return {exported:{},purged:false,removed:false,excluded:0};
  refuseUnexportableStepBackNotes(dataDir);
  refuseOwedStepBack(dataDir);
  // design-forgetd4 C5 (and C1 if the core was never opened on this build): an owner source Forget this core never saw (the recovery command
  // can run straight after a restore or an Undo, with no open between) takes its pins out before their ids are kept and anything is exported;
  // the removal makes a purge owed, so the purge below runs. Any failure refuses the step back, core kept.
  if(existsSync(join(dataDir,"messages.db"))){
    const core=openSqlite(file),ledger=openSqlite(join(dataDir,"messages.db"),{readOnly:true});
    try {
      core.exec("PRAGMA busy_timeout=5000");ledger.exec("PRAGMA busy_timeout=5000");
      if(core.prepare("SELECT 1 FROM sqlite_schema WHERE name='notes'").get()){
        classifyLegacyKeys(core,ledger);
        reconcileForgottenSources(core,ledger,pins=>{
          markLegacyPurgeOwed(core);
          const sync=core.prepare("PRAGMA synchronous").get()?.synchronous;
          core.exec("PRAGMA synchronous=FULL");
          try { withSecureDelete(core,()=>{core.exec("BEGIN IMMEDIATE");try{forgetRowsInTransaction(core,JSON.stringify(pins),"[]",{words:false});core.exec("COMMIT");}catch(error){core.exec("ROLLBACK");throw error;}}); }
          finally { core.exec(`PRAGMA synchronous=${Number(sync??2)}`); }
        });
      }
    }
    catch { throw Object.assign(new Error("MEMORY_STEP_BACK_PURGE_INCOMPLETE"),{code:"MEMORY_STEP_BACK_PURGE_INCOMPLETE"}); }
    finally { ledger.close(); core.close(); }
  }
  keepForgottenIds(file,dataDir);
  const db=openSqlite(file);
  let purged=false,excluded=0;
  const byBot=new Map<string,Array<{place:string;text:string;at:number;pinned:boolean}>>();
  try {
    db.exec("PRAGMA busy_timeout=5000");
    // a step back that dies before it removes this file leaves this mark: the next 1.0.25 open takes the notebook hand-over back out
    // (every exported note is still a note here; it takes out only the lines recorded in step_back_lines, re-upgrade.ts finishStepBackNotebooks)
    db.exec(STEP_BACK_BEGUN_SCHEMA); db.prepare("INSERT OR REPLACE INTO step_back_begun(one,at) VALUES(1,?)").run(Date.now());
    // SR07 r5 (CHECKLIST call site "Step-back before export"): the removal step runs before the purged read, also when no purge is owed. A note
    // it removes makes a purge owed again, so the purge below runs; one it cannot run refuses the export with the existing refusal, core kept.
    if(existsSync(join(dataDir,"messages.db"))&&db.prepare("SELECT 1 FROM sqlite_schema WHERE name='notes'").get()){
      const ledger=openSqlite(join(dataDir,"messages.db"),{readOnly:true});
      try { ledger.exec("PRAGMA busy_timeout=5000"); removeCoveredLegacyNotes(db,ledger); }
      catch { throw Object.assign(new Error("MEMORY_STEP_BACK_PURGE_INCOMPLETE"),{code:"MEMORY_STEP_BACK_PURGE_INCOMPLETE"}); }
      finally { ledger.close(); }
    }
    purged=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_purged'").get())&&Boolean(db.prepare("SELECT 1 FROM legacy_purged WHERE one=1").get());
    // Step back 1, "finish any forget": a note was taken back in 1.0.25 (note_epoch counts every forget and correction) but no purge was
    // recorded (a crash or a refused purge in between): purge now, so the forgotten words do not come back in 1.0.24 (fail closed).
    const tookBack=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='note_epoch'").get())&&Boolean(db.prepare("SELECT 1 FROM note_epoch WHERE n>0 LIMIT 1").get());
    // A folder with a core file and no messages.db has no 1.0.24 copy and no chats (opening it would create one): nothing holds the
    // brought-over records, so every live note is exported, as after a purge.
    const legacy=existsSync(join(dataDir,"messages.db"))?openSqlite(join(dataDir,"messages.db")):null;
    if(legacy)try {
      legacy.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      if(!purged&&(tookBack||legacyPurgeOwed(db))){
        installWriteRevisionTriggers(legacy);
        if(!purgeLegacyV14(db,legacy,dataDir).flushed)throw Object.assign(new Error("MEMORY_STEP_BACK_PURGE_INCOMPLETE"),{code:"MEMORY_STEP_BACK_PURGE_INCOMPLETE"});
        purged=true;
      }
      excluded=excludeFlaggedChats(legacy);
    } finally { legacy.close(); }
    else purged=true;
    const hasNotes=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='notes'").get());
    const rows=hasNotes?db.prepare(`${STEP_BACK_EXPORT_SQL} ORDER BY n.bot,n.at,n.seq`).all(purged?1:0):[];
    // ASTRA :14973 / MAIN-RULING :14984: the step back checks the note itself, not only the debt rows. A words forget whose core delete
    // failed keeps its call row (forget-one.ts step 6), so the check above refuses; a live note holding a phrase on its bot's forgotten list,
    // with a seq no later than that phrase's last cut (forget-one.ts), is still not exported (fail closed). A later one the owner kept (design N1).
    const phrases=existsSync(join(dataDir,"messages.db"))?openSqlite(join(dataDir,"messages.db"),{readOnly:true}):null;
    try {
    for(const row of rows){
      const bot=String(row.bot);
      if(bot===UNPLACED_BOT)continue;
      // Match the words pass on the saved note itself. Only chat messages interpret pasted breaks.
      if(phrases&&forgottenPhraseSpans(phrases,bot,String(row.text),Number(row.seq)).length)continue;
      byBot.set(bot,[...byBot.get(bot)??[],{place:String(row.place),text:String(row.text),at:Number(row.at),pinned:Number(row.pinned)===1}]);
    }
    } finally { phrases?.close(); }
  } finally { db.close(); }
  const exported:Record<string,number>={},zone=savedOwnerTimeZone(dataDir); // the owner's dates, as the prompt showed them (SWEEP-1210 SP16)
  // each bot's lines are recorded in the core before its notebook is written, so a step back that dies anywhere in here leaves the next
  // open the exact lines it may take back out (re-upgrade.ts finishStepBackNotebooks)
  const record=byBot.size?openSqlite(file):null;
  try {
    record?.exec("PRAGMA busy_timeout=5000");
    for(const [bot,notes] of byBot){
      botWorkspacePath(dataDir,bot); // the id gate: an id that is not a plain name is refused, never joined into a path
      const workspace=realFolder(dataDir,"workspaces",bot),memoryDir=realFolder(workspace,"memory");
      // every line already in that file stays (prose or bullet, written by the owner or a bot after an earlier re-upgrade emptied it of
      // notes, re-upgrade.ts), except a line this export writes again (a step back that died before removing the core file and is re-run)
      const target=join(memoryDir,STEP_BACK_FILE),lines=notes.map(note=>stepBackLine(note,zone)),exporting=new Set(lines);
      const present=existsSync(target)&&lstatSync(target).isFile()&&!lstatSync(target).isSymbolicLink()
        ?readFileSync(target,"utf8").split("\n").map(line=>line.trimEnd()).filter(line=>line.trim()&&line!==STEP_BACK_HEADER):[];
      const own=present.filter(line=>!exporting.has(line));
      recordStepBackLines(record!,bot,present,lines);
      const body=[STEP_BACK_HEADER,"",...lines,"",...own,...own.length?[""]:[]].join("\n");
      writeFileAtomic(target,body,{mode:0o600});
      const index=join(workspace,"MEMORY.md");
      const current=existsSync(index)?readFileSync(index,"utf8"):MEMORY_SEED;
      if(!current.split("\n").includes(STEP_BACK_POINTER))writeFileAtomic(index,`${current.replace(/\n*$/,"\n")}${STEP_BACK_POINTER}\n`,{mode:0o600});
      exported[bot]=notes.length;
    }
  } finally { record?.close(); }
  for(const suffix of ["","-wal","-shm","-journal"])rmSync(file+suffix,{force:true});
  return {exported,purged,removed:true,excluded};
}
