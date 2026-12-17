// 1.0.25 memory core: upgrading again after a step back (DESIGN-MEMRAW-1025 section 9, "Re-upgrade (1.0.24 -> 1.0.25 again)").
// Owners: this file, the notebook format it shares with step-back.ts and its calls in door.ts openMemcore = lane q1025-memraw-migrate.
// The step back left the core's notes in each bot's notebook (workspaces/<bot>/memory/from-1.0.25.md, one pointer line in MEMORY.md) and
// removed the core file. That file is the hand-over: when 1.0.25 makes a NEW core file (the bring-over's one transaction, legacy-v14.ts),
// its notes come back in that same transaction, and the hand-over is then taken out of the notebook. A core file that already exists
// never reads the notebook again, so a note forgotten after the import cannot come back from it, and a file a bot writes later is not a
// way into the notes.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "../sqlite-open.ts";
import { writeFileAtomic } from "../atomic.ts";
import { redactSecretsInText } from "../redact.ts";
import { directPlace } from "./places.ts";
import { MIGRATED_KIND } from "./legacy-v14.ts";
import { noteDay, noteDayAt } from "./notes.ts";
import { savedOwnerTimeZone } from "../owner-time-zone.ts";

export const STEP_BACK_FILE="from-1.0.25.md";
export const STEP_BACK_POINTER=`- Notes saved in Murage 1.0.25: memory/${STEP_BACK_FILE} (read it when the owner asks what you remember).`;
export const STEP_BACK_HEADER="# Notes from Murage 1.0.25";
/** One notebook line per note: `- <text> (<yyyy-mm-dd>, <place>[, pinned])`; a place is always `<kind>:<id>`. 1.0.24 reads it as text.
 *  The date is the owner's (`zone`: savedOwnerTimeZone of the data folder), as the prompt shows it (notes.ts noteDay), and reads back as that
 *  day (SWEEP-1210 SP16). */
export const stepBackLine=(note:{text:string;at:number;place:string;pinned:boolean},zone:string)=>
  `- ${oneLine(note.text)} (${noteDay(note.at,zone)}, ${note.place}${note.pinned?", pinned":""})`;
const BULLET=/^- (.+)$/, TAG=/^(.+?) \((\d{4}-\d{2}-\d{2}), [a-z][\w-]*:[^()\s]*(, pinned)?\)$/;
// every JS line terminator (LF, CR, U+2028, U+2029) folds: the BULLET/TAG `.` matches none of them, so a note line holding one would never
// read back as a note (Astra pass 3 on 03b2343050)
const oneLine=(text:string)=>text.replace(/\s*[\r\n\u2028\u2029]\s*/g," ");
/** The notes a step back writes to the notebook (step-back.ts): live ones (not archived, not replaced), and the brought-over ones only when
 * the 1.0.24 copy was purged or is not there (bind 1). */
export const STEP_BACK_EXPORT_SQL=`SELECT n.bot AS bot,n.place AS place,n.text AS text,n.at AS at,n.pinned AS pinned,n.seq AS seq FROM notes n WHERE n.archived=0
      AND NOT EXISTS(SELECT 1 FROM notes r WHERE r.replaces=n.id AND r.bot=n.bot AND r.place=n.place)
      AND (? OR n.record IS NULL OR n.record NOT LIKE 'legacy:%')`;
/** The words-forget cuts (forgotten_phrases.created_at, a note seq of the core file that was there at the forget, memory/forget-one.ts) belong to
 * that file only, and a NEW core file numbers its notes from 1: in the bring-over's own transaction, before its state row commits, every cut is
 * set to 0, so a note kept after a finished forget is never held back by a cut of an earlier file (Astra/Fable :15076/:15077; a step back that
 * died after removing its file leaves the old cuts, and this re-run on the next new file clears them). A phrase whose forget is still owed
 * (forget_owed) gets this file's last seq instead: every note here was made before that forget, so the start's finish deletes them all. */
export function resetForgetCuts(core:DatabaseSync,legacy:DatabaseSync):void {
  if(!legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forgotten_phrases'").get())return;
  const top=Number(core.prepare("SELECT max(seq) AS seq FROM notes").get()?.seq??0);
  if(!legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forget_owed'").get())legacy.exec("UPDATE forgotten_phrases SET created_at=0");
  else legacy.prepare("UPDATE forgotten_phrases SET created_at=CASE WHEN EXISTS(SELECT 1 FROM forget_owed o WHERE o.digest=forgotten_phrases.digest AND o.bot_id IN (forgotten_phrases.bot_id,'*')) THEN ? ELSE 0 END").run(top);
}
/** The step back is running (or died before it removed the core file): written in the core before the export (step-back.ts). */
export const STEP_BACK_BEGUN_SCHEMA="CREATE TABLE IF NOT EXISTS step_back_begun(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)";
/** What a step back is about to write into one bot's notebook, committed in the core BEFORE that write (step-back.ts): its export lines
 * (kept=0) and, from the first attempt on this core file, the lines the file held before (kept=1). Read by the next open after a step back that died. */
export const STEP_BACK_LINES_SCHEMA="CREATE TABLE IF NOT EXISTS step_back_lines(bot TEXT NOT NULL,line TEXT NOT NULL,kept INTEGER NOT NULL,PRIMARY KEY(bot,line,kept))";
export function recordStepBackLines(core:DatabaseSync,bot:string,present:string[],lines:string[]){
  core.exec(STEP_BACK_LINES_SCHEMA);
  core.exec("BEGIN IMMEDIATE");
  try {
    const insert=core.prepare("INSERT OR IGNORE INTO step_back_lines(bot,line,kept) VALUES(?,?,?)");
    // a re-run after a step back that died finds the first attempt's export in the file: those lines are not the owner's, so the lines
    // the file held are taken from the first attempt only
    if(!core.prepare("SELECT 1 FROM step_back_lines WHERE bot=? LIMIT 1").get(bot))for(const line of present)insert.run(bot,line,1);
    for(const line of lines)insert.run(bot,line,0);
    core.exec("COMMIT");
  }catch(error){core.exec("ROLLBACK");throw error;}
}
/** This core file took the notebook notes in (same transaction as the bring-over); cleared once the notebooks are cleaned. */
export const REIMPORT_SCHEMA="CREATE TABLE IF NOT EXISTS step_back_reimport(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL,notes INTEGER NOT NULL)";

const safeFile=(path:string)=>{try{const stat=lstatSync(path);return stat.isFile()&&!stat.isSymbolicLink();}catch{return false;}};
const safeDir=(path:string)=>{try{const stat=lstatSync(path);return stat.isDirectory()&&!stat.isSymbolicLink();}catch{return false;}};

interface Notebook {bot:string;file:string;notes:Array<{text:string;pinned:boolean;at:number|null;line:string}>;other:string[]}
/** Every bot notebook holding from-1.0.25.md (real folders and a real file only; a link at any level is skipped, never followed). */
export function readStepBackNotebooks(dataDir:string):Notebook[] {
  const root=join(dataDir,"workspaces"),zone=savedOwnerTimeZone(dataDir);
  if(!safeDir(root))return [];
  const found:Notebook[]=[];
  for(const entry of readdirSync(root,{withFileTypes:true})){
    if(!entry.isDirectory()||!/^[\w-]+$/.test(entry.name))continue;
    const memoryDir=join(root,entry.name,"memory"),file=join(memoryDir,STEP_BACK_FILE);
    if(!safeDir(join(root,entry.name))||!safeDir(memoryDir)||!safeFile(file))continue;
    const notebook:Notebook={bot:entry.name,file,notes:[],other:[]};
    for(const raw of readFileSync(file,"utf8").split("\n")){
      const line=raw.trimEnd();
      if(!line.trim()||line===STEP_BACK_HEADER)continue;
      const bullet=BULLET.exec(line);
      if(!bullet){notebook.other.push(line);continue;}
      const tag=TAG.exec(bullet[1]!);
      const text=redactSecretsInText((tag?tag[1]!:bullet[1]!).trim());
      const at=tag?noteDayAt(tag[2]!,zone):NaN;
      if(text)notebook.notes.push({text,pinned:Boolean(tag?.[3]),at:Number.isFinite(at)?at:null,line});
    }
    found.push(notebook);
  }
  return found;
}

/**
 * Inside the bring-over's transaction (a new core file only): every bullet line comes back as a note of that bot. Fail closed on WHO reads
 * it: 1.0.24 bots could write their own notebook, so a line's place tag is never trusted; every line comes back in the bot's owner-only
 * place (a room note stays an owner note, the loss the step back already declared). A pinned line comes back pinned, any other bullet
 * unpinned (kind "migrated"); its date is the line's own. A text that a live note of that bot already has adds nothing.
 */
export function insertStepBackNotes(core:DatabaseSync,notebooks:Notebook[]):number {
  if(!notebooks.length)return 0;
  core.exec(REIMPORT_SCHEMA);
  const live=core.prepare("SELECT text FROM notes n WHERE n.bot=? AND n.archived=0 AND NOT EXISTS(SELECT 1 FROM notes r WHERE r.replaces=n.id AND r.bot=n.bot AND r.place=n.place)");
  const insert=core.prepare("INSERT OR IGNORE INTO notes(id,bot,place,text,at,pinned,archived,replaces,kind,record,idem,called) VALUES(?,?,?,?,?,?,0,NULL,?,NULL,?,NULL)");
  const now=Date.now();let notes=0;
  for(const {bot,notes:lines} of notebooks){
    const have=new Set(live.all(bot).map(row=>redactSecretsInText(oneLine(String(row.text)).trim())));
    for(const {text,pinned,at} of lines){
      if(have.has(text))continue;
      const idem=`stepback:${createHash("sha256").update(`${bot}\0${text}`).digest("hex").slice(0,32)}`;
      notes+=Number(insert.run(randomUUID(),bot,directPlace(bot),text,at??now,pinned?1:0,pinned?"note":MIGRATED_KIND,idem).changes);
      have.add(text);
    }
  }
  core.prepare("INSERT OR REPLACE INTO step_back_reimport(one,at,notes) VALUES(1,?,?)").run(now,notes);
  return notes;
}

/** The hand-over leaves the notebook: the file goes, or keeps only its lines that are not notes (an owner or 1.0.24 edit, never lost),
 * and the pointer goes with the file. No note text stays in the notebook, so a note forgotten later is not still readable there. */
function cleanNotebook(dataDir:string,{bot,file,other}:Notebook){
  const index=join(dataDir,"workspaces",bot,"MEMORY.md");
  if(other.length){writeFileAtomic(file,[...other,""].join("\n"),{mode:0o600});return;}
  rmSync(file,{force:true});
  if(safeFile(index)){
    const current=readFileSync(index,"utf8");
    if(current.split("\n").includes(STEP_BACK_POINTER))writeFileAtomic(index,current.split("\n").filter(line=>line!==STEP_BACK_POINTER).join("\n"),{mode:0o600});
  }
}
const has=(core:DatabaseSync,table:string)=>Boolean(core.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
/**
 * After the open's bring-over: the notebooks are cleaned when this core file took them in (step_back_reimport, also after a crash between
 * that commit and the cleaning) or when a step back died before it removed this core file (step_back_begun: only the lines it recorded in
 * step_back_lines go; every exported note is still a note here). Each marker is cleared only after the cleaning, so a crash in between cleans again at the next open.
 */
export function finishStepBackNotebooks(core:DatabaseSync,dataDir:string):number {
  const marks=["step_back_reimport","step_back_begun"].filter(table=>has(core,table)&&core.prepare(`SELECT 1 FROM ${table} WHERE one=1`).get());
  if(!marks.length)return 0;
  // this core took every bullet in (step_back_reimport): every bullet goes. Only a step back that died (step_back_begun): exactly the lines
  // it recorded as its export before writing that notebook (step_back_lines) go, unless the file held that line before; a notebook it
  // recorded nothing for was never written by it and is left as it is; any other bullet (the owner's, even one reading like a note's line)
  // stays (Astra n4:11963 and its pass 2: never derived from the notes, which cannot tell what was written)
  const reimported=marks.includes("step_back_reimport");
  const recorded=has(core,"step_back_lines")?core.prepare("SELECT line,kept FROM step_back_lines WHERE bot=?"):null;
  const notebooks=readStepBackNotebooks(dataDir);
  for(const notebook of notebooks){
    if(reimported){cleanNotebook(dataDir,notebook);continue;}
    const rows=recorded?.all(notebook.bot)??[];
    if(!rows.length)continue;
    const held=new Set(rows.filter(row=>Number(row.kept)===1).map(row=>String(row.line)));
    const exported=new Set(rows.filter(row=>Number(row.kept)===0&&!held.has(String(row.line))).map(row=>String(row.line)));
    cleanNotebook(dataDir,{...notebook,other:[...notebook.other,...notebook.notes.filter(note=>!exported.has(note.line)).map(note=>note.line)]});
  }
  if(recorded)core.exec("DELETE FROM step_back_lines");
  for(const table of marks)core.exec(`DELETE FROM ${table}`);
  return notebooks.length;
}
