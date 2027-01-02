// 1.0.25 memory core: the record index restored from 2b93fbf782 (server/memory/index.ts), without the relevance filter.
// Owners: this file = lane q1025-memcore; callers (search bridge, cutover) = lane q1025-memcore until MAIN seats M3.
/** Moved here from the deleted relevance.ts: an overview question keeps vector hits of any similarity. */
export function isMemoryOverviewQuery(query:string):boolean {
  const text=query.normalize("NFKC").trim().replace(/[?？.!。]+$/u, "").trim();
  return /^(?:(?:what (?:is|are)|show(?: me)?|list|recall|summarize) (?:the |our )?(?:current |active |workspace |project )*(?:polic(?:y|ies)|rules|constraints))$/i.test(text)
    || /^(?:นโยบาย|กฎ)(?:ปัจจุบัน)?(?:คืออะไร|มีอะไรบ้าง)$/u.test(text)
    || /^(?:目前|当前|现在)?的?(?:政策|规则)(?:是什么|有哪些)$/u.test(text);
}
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { isLockBusy } from "../db-busy.ts";
import { constants, copyFileSync, lstatSync, existsSync, renameSync, rmSync } from "node:fs";
import { BUMP_EPOCH_SQL, FORGOTTEN_IDS_SQL, HIDDEN_RECORDS_SQL, NOTES_CALLED_SQL, NOTES_SCHEMA, REMEMBER_GONE_SQL, SAVE_CUT_SQL } from "./note-store.ts";

/**
 * H289 (MAIN-RULER r173): a deleted row's words stay in an FTS5 table's segments until the segment that held them is rewritten: a
 * contentless_delete table (win_fts) keeps the tokens on its leaf pages under a tombstone, and every FTS5 table keeps whole-word page keys
 * in `<table>_idx`. Run inside the caller's open transaction, before its COMMIT, so the delete and the rewrite commit together or not at all
 * (a kill leaves nothing to finish). One throwaway row of one fixed token is written and removed, never committed (design-lexscrub rev 4
 * M3': a second segment, so `optimize` rewrites even a table of one segment or one with a merge in progress), then `optimize` merges every
 * segment into a new one. The seed's delete writes the seed out (FTS5 flushes its pending rows before a write to a rowid it holds), and a
 * merge that a write starts frees segment ids that `optimize` may give its new segment: a list taken before that write reads the new segment
 * as one left (W-D1), so the list is taken after it. True only when no segment listed just before `optimize` is left and no tombstone page
 * is left; a merge left in progress is only finished by `optimize`, into its old segment, so that case runs one more pass (at most three).
 * secure_delete (on for the file) zeroes the freed pages; the caller's TRUNCATE checkpoint takes the log.
 */
export function rewriteFtsSegments(db:DatabaseSync,table:"lexical"|"win_fts"):boolean {
  const seed=1n<<62n; // a rowid no row uses (rowids here are storage positions and row counts)
  for(let pass=0;pass<3;pass+=1){
    db.prepare(table==="lexical"?"INSERT INTO lexical(rowid,id,version,text) VALUES(?,'',0,'lexscrubseed')":"INSERT INTO win_fts(rowid,body) VALUES(?,'lexscrubseed')").run(seed);
    db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(seed);
    const before=JSON.stringify(db.prepare(`SELECT DISTINCT segid FROM ${table}_idx`).all().map(row=>Number(row.segid)));
    db.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`);
    const left=db.prepare(`SELECT 1 FROM ${table}_idx WHERE segid IN (SELECT value FROM json_each(?)) LIMIT 1`).get(before);
    const tombstone=db.prepare(`SELECT 1 FROM ${table}_data WHERE id>=? LIMIT 1`).get(1n<<53n); // FTS5 tombstone pages: segid+2^16 << 37
    if(!left&&!tombstone)return true;
  }
  return false;
}

/** `at` = when the record was said or saved (ms). The shared-audience lexical order uses it; 0 when unknown. */
export interface IndexedMemory {id:string;version:number;scopeId:string;text:string;deleted:boolean;archived?:boolean;at?:number}
/** Who the answer is for. "owner" = the owner alone with the bot; anything else is "shared" (the fail-closed default). */
export type IndexAudience="owner"|"shared";
export interface IndexHit {id:string;version:number;score:number;similarity?:number;lexical?:boolean}

/** One keyed forget request: `key` names the request (and its caller), `shape` what it asked for without its words, `refused` what the door itself refused. */
/** `issued`: when the caller made the key (ms, read from the key by the door). A kept answer is dropped oldest-issued first, and the newest dropped `issued` is kept (forget_cut), so a key at or before it is refused, never run as new. */
export interface ForgetReplay {key:string;shape:string;issued:number;refused?:number}
/** A rebuild's staging file (MemoryIndex) left by a crash before its rename: every start drops it, whatever the switch says (Astra :12697). */
const dropRebuildLeft=(path:string)=>{for(const name of [`${path}.rebuild`,`${path}.rebuild-journal`])rmSync(name,{force:true});};
const FORGET_REPLAY_KEPT_MS=86_400_000;
export const FORGET_REPLAY_KEPT_ROWS=4096;
export class MemoryIndex {
  private db: DatabaseSync;
  private allowedKeys=new WeakMap<object,string>();
  private matrix:{model:string;coverage:Set<string>|null;rows:Map<string,{id:string;version:number;key:string;values:Float32Array}>}|null=null;
  readonly rebuilt:boolean;
  /** Set by the door (door.ts openMemcore): records, BEFORE a forget's own transaction, that the 1.0.24 rollback copy must be purged
   * (legacy-v14.ts markLegacyPurgeOwed), so no crash leaves a forget here without it. `stored` stays this file's own answer.
   * Owner: lane q1025-memraw-migrate. */
  beforeForget:(()=>boolean)|null=null;
  constructor(path: string) {
    let rebuilt=!existsSync(path);
    dropRebuildLeft(path);
    if(existsSync(path)&&(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink()))throw new Error("UNSAFE_MEMORY_INDEX");
    let db=openSqlite(path);
    try {if(db.prepare("PRAGMA quick_check").get()?.quick_check!=="ok")throw new Error("corrupt");}
    catch(error) {
      // a lock held past the wait (another process still has the file) is not damage: the start stops and the healthy file stays as it is
      if(isLockBusy(error)){db.close();throw error;}
      // A damaged file whose purge state cannot be read is kept where it is, not set aside, so this and every later switch-on start stops until it
      // is fixed (memory/routes.ts memcoreOpenAtStart opens it before any turn, uncaught).
      // A forget through the core that left the purge of the 1.0.24 copy owed (legacy-v14.ts markLegacyPurgeOwed) carries its state rows too
      // (owed, purged, bring-over done): else the bring-over runs again from that unpurged copy and brings the forgotten record back, and the
      // purge is no longer owed (Opus r25 H2). With no forget made, nothing is carried: the bring-over runs again from the intact copy.
      // With them goes the notes' last seq (sqlite_sequence): the bring-over does not run again, so nothing resets the words-forget cuts of this file
      // (memory/forget-one.ts, re-upgrade.ts resetForgetCuts), and a note made after the rebuild must number above them, as it would have here.
      let legacy:{name:string;sql:string;rows:Record<string,unknown>[]}[]=[],lastSeq=0;
      // The ids this file's forgets took out (forgotten_ids: ids only, no words) are carried whether or not a purge is owed: a restore
      // refused while this file was damaged and tried again after this rebuild must still take those notes out of the backup's core
      // (memcore/restore-forgets.ts; MC63 n1). A damaged file whose ids cannot be read is kept where it is, as below.
      const carry=(names:string[])=>db.prepare(`SELECT name,sql FROM sqlite_schema WHERE type='table' AND name IN (${names.map(()=>"?").join(",")})`).all(...names)
        .map(table=>({name:String(table.name),sql:String(table.sql),rows:db.prepare(`SELECT * FROM ${String(table.name)}`).all()}));
      try{legacy=carry(["forgotten_ids","forgotten_word_ids"]);
        if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_purge_owed'").get()&&db.prepare("SELECT 1 FROM legacy_purge_owed").get()){
          legacy.push(...carry(["legacy_purge_owed","legacy_purged","legacy_bring_over"]));
          lastSeq=Number(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()?db.prepare("SELECT seq FROM sqlite_sequence WHERE name='notes'").get()?.seq??0:0);}}
      catch(error){db.close();throw new Error(`LATE_FORGET_UNREADABLE: the damaged memory core file is kept, its 1.0.24 purge state or forgotten ids cannot be read (${error instanceof Error?error.message:String(error)})`);}
      db.close();
      // the rebuilt file is made beside the damaged one, with the carried state in one transaction, and only then takes its place (one rename over
      // it; the damaged file is set aside as a copy first): a crash at any step leaves the damaged file, read again at the next start, or
      // the rebuilt one with every carried row, never an empty file in its place (Astra r25 pass 1)
      const next=`${path}.rebuild`;
      const fresh=openSqlite(next);
      try{fresh.exec("BEGIN");
        for(const table of legacy){fresh.exec(table.sql);for(const row of table.rows){const columns=Object.keys(row);
          fresh.prepare(`INSERT INTO ${table.name}(${columns.join(",")}) VALUES(${columns.map(()=>"?").join(",")})`).run(...Object.values(row) as (string|number|null)[]);}}
        if(lastSeq>0){fresh.exec(NOTES_SCHEMA);fresh.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('notes',?)").run(lastSeq);}
        fresh.exec("COMMIT");}finally{fresh.close();}
      copyFileSync(path,`${path}.corrupt-${Date.now()}`,constants.COPYFILE_EXCL);renameSync(next,path);db=openSqlite(path);rebuilt=true;
    }
    const hadLexicalKeys=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lexical_keys'").get());
    this.rebuilt=rebuilt;
    this.db=db;
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS entries(id TEXT NOT NULL,version INTEGER NOT NULL,scope_id TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,version));
      CREATE VIRTUAL TABLE IF NOT EXISTS lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS vectors(id TEXT NOT NULL,version INTEGER NOT NULL,model TEXT NOT NULL,part INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(id,version,model,part));`);
    if(!db.prepare("SELECT 1 FROM pragma_table_info('entries') WHERE name='at'").get())db.exec("ALTER TABLE entries ADD COLUMN at INTEGER NOT NULL DEFAULT 0");
    db.exec(NOTES_SCHEMA);
    if(!db.prepare("SELECT 1 FROM pragma_table_info('notes') WHERE name='called'").get())db.exec(NOTES_CALLED_SQL);
    // Every delete and every rewrite in this file zeroes what it frees, from the first write on (pages and FTS
    // segments). So text that upsert replaced earlier is already gone when a Forget counts what is left.
    db.exec("PRAGMA secure_delete=ON");
    db.exec("INSERT INTO lexical(lexical,rank) VALUES('secure-delete',1)");
    if(!hadLexicalKeys){
      // Backfill once, atomically, including legacy FTS rowids that do not
      // match entries.rowid. Subsequent writes use the keyed rowid lookup.
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("CREATE TABLE lexical_keys(id TEXT NOT NULL,version INTEGER NOT NULL,fts_rowid INTEGER NOT NULL UNIQUE,PRIMARY KEY(id,version))");
        db.exec("INSERT INTO lexical_keys SELECT id,CAST(version AS INTEGER),rowid FROM lexical");
        db.exec("COMMIT");
      }catch(error){db.exec("ROLLBACK");db.close();throw error;}
    }
  }
  private inAtomic=false;
  /** One BEGIN IMMEDIATE around `work`; an upsert made inside joins it. All of it commits or none of it does. */
  atomic<T>(work:()=>T):T {
    if(this.inAtomic)return work();
    this.db.exec("BEGIN IMMEDIATE");
    this.inAtomic=true;
    try {
      const result=work();
      this.db.exec("COMMIT");
      return result;
    }catch(error){
      try{this.db.exec("ROLLBACK");}catch{/* the failed statement already ended the transaction */}
      throw error;
    }finally{this.inAtomic=false;}
  }
  upsert(records: IndexedMemory[]) {
    this.atomic(()=>{
      for(const row of records){
        const previous=this.db.prepare("SELECT fts_rowid FROM lexical_keys WHERE id=? AND version=?").get(row.id,row.version);
        if(previous)this.db.prepare("DELETE FROM lexical WHERE rowid=?").run(previous.fts_rowid);
        this.db.prepare("DELETE FROM lexical_keys WHERE id=? AND version=?").run(row.id,row.version);
        if(this.db.prepare("DELETE FROM vectors WHERE id=? AND version=?").run(row.id,row.version).changes&&this.matrix){
          for(const [key,entry] of this.matrix.rows)if(entry.id===row.id&&entry.version===row.version)this.matrix.rows.delete(key);
        }
        if(row.deleted){this.db.prepare("DELETE FROM entries WHERE id=? AND version=?").run(row.id,row.version);continue;}
        this.db.prepare("INSERT OR REPLACE INTO entries(id,version,scope_id,text,at) VALUES(?,?,?,?,?)").run(row.id,row.version,row.scopeId,row.text,Math.trunc(row.at??0));
        const inserted=this.db.prepare("INSERT INTO lexical VALUES(?,?,?)").run(row.id,row.version,row.text);
        this.db.prepare("INSERT INTO lexical_keys VALUES(?,?,?)").run(row.id,row.version,inserted.lastInsertRowid);
      }
    });
  }
  vector(record: IndexedMemory, model: string, part: number, values: number[]) {
    const array=new Float32Array(values);
    this.db.prepare("INSERT OR REPLACE INTO vectors VALUES(?,?,?,?,?)").run(record.id,record.version,model,part,Buffer.from(array.buffer));
    if(this.matrix?.model===model){
      if(this.matrix.coverage&&!this.matrix.coverage.has(`${record.id}:${record.version}`))return;
      const key=`${record.id}:${record.version}:${part}`;
      if(this.matrix.rows.size>=12000&&!this.matrix.rows.has(key)){this.matrix=null;return;}
      this.matrix.rows.set(key,{id:record.id,version:record.version,key:`${record.id}:${record.version}`,values:array});
    }
  }
  /** Load retained vectors before readiness; subsequent writes maintain this cache. */
  prepareModel(model:string,allowed?:Array<{id:string;version:number}>){
    if(this.matrix?.model===model&&(!this.matrix.coverage||allowed?.every(row=>this.matrix!.coverage!.has(`${row.id}:${row.version}`))))return;
    // The 12k bound applies to the authorized scan, not all retained vectors
    // across unrelated audiences and obsolete source revisions. Keep one bounded
    // page resident and never discard durable vectors to make room.
    const rows=allowed
      ?this.db.prepare("SELECT v.id,v.version,v.part,v.vector FROM json_each(?) a JOIN vectors v ON v.id=json_extract(a.value,'$.id') AND v.version=json_extract(a.value,'$.version') WHERE v.model=? LIMIT 12001").all(JSON.stringify(allowed),model)
      :this.db.prepare("SELECT id,version,part,vector FROM vectors WHERE model=? LIMIT 12001").all(model);
    if(rows.length>12000)throw new Error("MEMORY_SEMANTIC_CAPACITY");
    this.matrix={model,coverage:allowed?new Set(allowed.map(row=>`${row.id}:${row.version}`)):null,rows:new Map(rows.map(row=>{
      const bytes=row.vector as Uint8Array;
      return [`${row.id}:${row.version}:${row.part}`,{id:String(row.id),version:Number(row.version),key:`${row.id}:${row.version}`,values:new Float32Array(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength))}];
    }))};
  }
  /**
   * `allowed` is the reader's place set, already resolved by the caller; both legs read nothing outside it.
   * Owner alone: the lexical leg is FTS5 rank (BM25). Shared audience: BM25 is NOT used, because its term
   * statistics are corpus-wide and owner-only text would then move a room's ranking. The shared order is
   * place-local: distinct query terms matched, then newest first.
   * `readerPlaces` = places(reader) of places.ts, the same set the caller built `allowed` from; the door passes it.
   */
  search(query: string, allowed: Array<{id:string;version:number}>, embedding: number[] | null, model: string, limit=20, audience:IndexAudience="shared", readerPlaces?:readonly string[]) {
    const started=performance.now();
    const overview=isMemoryOverviewQuery(query);
    // A record whose note was replaced or archived is taken out of the allowed set before either leg runs,
    // so the old text cannot be returned, ranked or counted (memory_search and recall share this door).
    // Only a note in a place this reader reads can hide a record: an owner-only note never changes what a room gets
    // (ASTRA ec582c9883). A shared search that names no places reads nothing: it could not tell which corrections are
    // its own, and no memory is better than a corrected text or a turn that stops. An empty place list is a reader
    // with no place at all (places() of a bot off the roster), owner or not: nothing either. The owner alone with
    // no places named is hidden from by every note.
    if(readerPlaces?readerPlaces.length===0:audience!=="owner")return {hits:[] as IndexHit[],vectorRows:0,timings:{lexicalMs:0,matrixMs:0,vectorMs:0},noPlaces:true};
    const inPlaces=audience==="owner"&&!readerPlaces?null:JSON.stringify([...new Set(readerPlaces??[])]);
    const hidden=new Set(this.db.prepare(`${HIDDEN_RECORDS_SQL} AND (? IS NULL OR n.place IN (SELECT value FROM json_each(?)))`).all(inPlaces,inPlaces).map(row=>String(row.record)));
    if(hidden.size)allowed=allowed.filter(row=>!hidden.has(row.id));
    // Eligibility caches immutable, revision-fenced sets. Reuse only their
    // serialization; mutable external callers must never retain stale authority.
    let keys=Object.isFrozen(allowed)?this.allowedKeys.get(allowed):undefined;
    if(keys===undefined){keys=JSON.stringify(allowed.map(r=>`${r.id}:${r.version}`));if(Object.isFrozen(allowed))this.allowedKeys.set(allowed,keys);}
    const terms=[...new Set(query.match(/[\p{L}\p{N}_-]+/gu)??[])].slice(0,32);
    const hits=new Map<string,IndexHit>();
    if(terms.length){
      const expression=terms.map(t=>`"${t.replaceAll('"','""')}"`).join(" OR ");
      // FTS columns have no integer affinity: bound JS versions are stored as
      // REAL, whose SQL text form is "1.0" rather than the allowed key's "1".
      // FTS5 native rank preserves default BM25 ordering while allowing its
      // ordered cursor to stop at the authorized limit instead of sorting all hits.
      const rows=audience==="owner"
        ?this.db.prepare("SELECT id,version,rank FROM lexical WHERE lexical MATCH ? AND id || ':' || CAST(version AS INTEGER) IN (SELECT value FROM json_each(?)) ORDER BY rank LIMIT 60").all(expression,keys)
        :this.placeLocalLexical(terms,keys);
      rows.forEach((row,index)=>hits.set(`${row.id}:${row.version}`,{id:String(row.id),version:Number(row.version),score:1/(60+index+1),lexical:true}));
    }
    const lexicalDone=performance.now();
    let vectorRows=0;
    let matrixMs=0;
    if(embedding){
      const scores=new Map<string,IndexHit>();
      if(!this.matrix||this.matrix.model!==model||this.matrix.coverage&&allowed.some(row=>!this.matrix!.coverage!.has(`${row.id}:${row.version}`))){
        const matrixStart=performance.now();
        this.prepareModel(model,allowed);
        matrixMs=performance.now()-matrixStart;
      }
      const permitted=new Set(allowed.map(row=>`${row.id}:${row.version}`));
      for(const row of this.matrix!.rows.values()){
        if(!permitted.has(row.key))continue; // authorization precedes similarity
        const vector=row.values;
        if(vector.length!==embedding.length)throw new Error("MEMORY_VECTOR_DIMENSION_MISMATCH");
        let dot=0;for(let i=0;i<vector.length;i++)dot+=vector[i]*embedding[i];vectorRows++;
        const key=`${row.id}:${row.version}`;
        if(!scores.has(key)||scores.get(key)!.similarity!<dot)scores.set(key,{id:String(row.id),version:Number(row.version),score:0,similarity:dot});
      }
      [...scores.values()].filter(row=>row.similarity!>0||overview).sort((a,b)=>b.similarity!-a.similarity!).slice(0,60).forEach((row,index)=>{
        const key=`${row.id}:${row.version}`, previous=hits.get(key);
        hits.set(key,{...row,score:(previous?.score??0)+1/(60+index+1),lexical:previous?.lexical??false});
      });
    }
    return {hits:[...hits.values()].sort((a,b)=>b.score-a.score).slice(0,limit),vectorRows,
      timings:{lexicalMs:lexicalDone-started,matrixMs,vectorMs:performance.now()-lexicalDone-matrixMs}};
  }
  /** Shared-audience lexical leg: every match inside the allowed set, ordered by facts of those rows only. */
  private placeLocalLexical(terms:string[],keys:string){
    const matched=new Map<string,{id:string;version:number;terms:number;at:number}>();
    const one=this.db.prepare("SELECT l.id AS id,CAST(l.version AS INTEGER) AS version,e.at AS at FROM lexical l JOIN entries e ON e.id=l.id AND e.version=CAST(l.version AS INTEGER) WHERE lexical MATCH ? AND l.id || ':' || CAST(l.version AS INTEGER) IN (SELECT value FROM json_each(?))");
    for(const term of terms)for(const row of one.all(`"${term.replaceAll('"','""')}"`,keys)){
      const key=`${row.id}:${row.version}`,previous=matched.get(key);
      if(previous)previous.terms++;else matched.set(key,{id:String(row.id),version:Number(row.version),terms:1,at:Number(row.at)});
    }
    return [...matched.values()].sort((a,b)=>b.terms-a.terms||b.at-a.at||(a.id<b.id?-1:a.id>b.id?1:b.version-a.version)).slice(0,60);
  }
  /** The note rows share this file (note-store.ts). */
  get database(){return this.db;}
  /**
   * Forget records: every note resting on them and every index row of EVERY version leave the file in one
   * transaction (secure delete is on for the whole file, see the constructor), so a Forget aimed at one revision cannot leave another revision's words
   * behind (D21: forget means forget). A note that one of the forgotten notes had replaced stays hidden (it is
   * archived in the same transaction). Then the log is emptied and the rows are counted again: `left` must be 0,
   * and `flushed` is false while a reader still holds an old snapshot (the caller keeps the Forget owed and retries).
   * `noteIds` names notes by their own id (the RAW/OLD forget adapter: a saved note with no record under it).
   * `by` = the caller's bot and places(reader): a NAMED note of another bot or outside those places is not touched,
   * nor is the record it rests on; `refused` counts those (an id that is not there counts the same, so the answer
   * tells nothing about other places). Without `by` nothing is checked. Which RECORD ids may be named is still the
   * door's check (its allowed set); nothing here checks a record's place. Once a record goes (named, or under a note
   * the caller may name), every note resting on it goes with it, whoever saved it and wherever (D21).
   * An id that matches nothing is not an error (`notes` and `entries` say what was removed).
   * `words`: a forget of words (a phrase), not by id: the ids it keeps are also kept in forgotten_word_ids, so a restore's carry takes those
   * notes out without hiding the chat lines they were saved from as a forget by id does (memcore/restore-forgets.ts; Astra desktoprestore-src1 5).
   */
  forget(recordIds:string[],noteIds:string[]=[],by?:{bot:string;places:readonly string[]},replay?:ForgetReplay,words=false,options:{committed?:()=>void;beforeCommit?:()=>void}={}):{notes:number;entries:number;left:number;flushed:boolean;refused?:number} {
    const inIds="IN (SELECT value FROM json_each(?))";
    let named=JSON.stringify([...new Set(noteIds)]),refused:number|undefined;
    let ids=JSON.stringify([...new Set(recordIds)]);
    const count=(sql:string,keys=ids)=>Number(this.db.prepare(sql).get(keys)!.n);
    let notes=0,entries=0,rewritten=false;
    this.purgeCopy();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A note named by its own id (a Settings note rests on no record) goes too; when it does rest on a record,
      // that record is forgotten with it, read inside this transaction so a save cannot slip between the two.
      if(by){ // only this bot's notes in these places can be named; the rest are left as they are and counted
        // a workspace note (bot '', the owner's Settings line) is the owner-alone reader's too; `places` holds 'workspace' only for that reader
        const mine=this.db.prepare(`SELECT id FROM notes WHERE id ${inIds} AND (bot=? OR (bot='' AND place='workspace')) AND place IN (SELECT value FROM json_each(?))`).all(named,by.bot,JSON.stringify([...by.places])).map(row=>String(row.id));
        refused=new Set(noteIds).size-mine.length;
        named=JSON.stringify(mine);
      }
      const rested=this.db.prepare(`SELECT DISTINCT record FROM notes WHERE id ${inIds} AND record IS NOT NULL`).all(named).map(row=>String(row.record));
      if(rested.length)ids=JSON.stringify([...new Set([...recordIds,...rested])]);
      ({notes,entries}=forgetRowsInTransaction(this.db,ids,named,{words}));
      if(replay){ // the answer of this request, kept in the transaction that removed the rows: a repeat of the request is answered from it (forgotBefore)
        // Kept answers are bounded (a cap on what is stored, never on a turn): those issued over a day ago or beyond the newest 4,096 are dropped,
        // and the newest issue time dropped is written down first. A key issued at or before it may be a repeat whose answer is gone, so it is
        // refused whole (tooLate) and this transaction, with everything it removed, is rolled back. ASTRA on f4a87313af.
        const at=replay.issued,cut=this.dueCut();
        if(cut!==null&&cut!==undefined){
          this.db.prepare("INSERT INTO forget_cut(one,at) VALUES(1,?) ON CONFLICT(one) DO UPDATE SET at=max(at,excluded.at)").run(Number(cut));
          this.db.prepare("DELETE FROM forget_replay WHERE at<=?").run(Number(cut));
        }
        this.tooLate(replay);
        this.db.prepare("INSERT INTO forget_replay(key,shape,notes,entries,refused,stored,at) VALUES(?,?,?,?,?,0,?)").run(replay.key,replay.shape,notes,entries,(refused??0)+(replay.refused??0),at);
      }
      rewritten=rewriteFtsSegments(this.db,"lexical"); // H289b: no lexical_idx key of a forgotten word is left (in this transaction)
      // after every refusal above, right before the rows' delete commits: a phrase forget's chat side (memcore/door.ts), so a refused forget
      // never changes a chat and a stop after this commit never leaves a chat holding the phrase (Astra f6d6c6acad and 561e7cc49c Highs)
      options.beforeCommit?.();
      this.db.exec("COMMIT");
    }catch(error){this.db.exec("ROLLBACK");throw error;}
    if(notes+entries>0)options.committed?.();
    this.matrix=null;
    const flushed=Number(this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy??1)===0&&rewritten;
    const left=count(`SELECT count(*) AS n FROM notes WHERE id ${inIds}`,named)+count(`SELECT count(*) AS n FROM notes WHERE record ${inIds}`)+count(`SELECT count(*) AS n FROM entries WHERE id ${inIds}`)
      +count(`SELECT count(*) AS n FROM lexical_keys WHERE id ${inIds}`)+count(`SELECT count(*) AS n FROM vectors WHERE id ${inIds}`)
      +count(`SELECT count(*) AS n FROM lexical WHERE id ${inIds}`);
    if(replay&&left===0&&flushed)this.db.prepare("UPDATE forget_replay SET stored=1 WHERE key=?").run(replay.key); // counts only; a stop before this line leaves the repeat answering "not proven stored"
    return refused===undefined?{notes,entries,left,flushed}:{notes,entries,left,flushed,refused};
  }
  /**
   * A FORGET SENT TWICE (ASTRA / OPUS / FABLE on 3dae67bc4f). The caller of a forget may send the same request again when its answer was lost
   * (the memory mount retries a write; a Settings client may). A forget by phrase reads the notes that hold the phrase when it runs, so a second
   * run would remove a note saved after the first one and answer other counts. A request that carries a key is therefore run ONCE: its counts
   * are kept under the key in the transaction that removed the rows, and a repeat of the key is answered from them and touches nothing.
   * Kept: the key (already hashed with its caller by the door), the request's shape (a digest, never a phrase) and four counts; rows older than a day
   * or beyond the newest 4,096 are dropped by the next keyed forget (a cap on what is stored, never on a turn); a key issued no later than a dropped one is refused (tooLate), so a repeat never runs as new. The same key with another
   * shape is not a repeat: it is refused whole and removes nothing.
   */
  forgotBefore(replay:ForgetReplay,request?:{records:readonly string[];notes:readonly string[]}):{notes:number;entries:number;refused:number;stored:boolean}|null {
    const first=this.db.prepare("SELECT shape,notes,entries,refused,stored FROM forget_replay WHERE key=?").get(replay.key);
    if(!first){this.tooLate(replay);return null;}
    if(String(first.shape)!==replay.shape)throw Object.assign(new Error("MEMORY_IDEMPOTENCY_CONFLICT: this forget key was already used for another request"),{status:409});
    const stored=Number(first.stored)===1||(request!==undefined&&this.finishForget(replay.key,request));
    return {notes:Number(first.notes),entries:Number(first.entries),refused:Number(first.refused),stored};
  }
  /**
   * A kept answer not stored yet: the first run committed the removal, but its segment rewrite was not proven or its truncate was busy (or the
   * process stopped before `stored` was written). The repeat runs those two again, reads and removes no note (the counts stay the kept ones),
   * and writes stored=1 only when the proof holds, the truncate completes and no row of the request (`request`: the ids the door may name) is
   * left; forget_replay.stored is the durable mark, so a restart or a later repeat finishes it the same way (MAIN-RULER r176 :44177 (1)).
   */
  private finishForget(key:string,request:{records:readonly string[];notes:readonly string[]}):boolean {
    const inIds="IN (SELECT value FROM json_each(?))",records=JSON.stringify([...new Set(request.records)]),notes=JSON.stringify([...new Set(request.notes)]);
    const count=(sql:string,keys:string)=>Number(this.db.prepare(sql).get(keys)!.n);
    let rewritten=false;
    this.db.exec("BEGIN IMMEDIATE");
    try{rewritten=rewriteFtsSegments(this.db,"lexical");this.db.exec("COMMIT");}catch(error){this.db.exec("ROLLBACK");throw error;}
    const flushed=Number(this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy??1)===0&&rewritten;
    const left=count(`SELECT count(*) AS n FROM notes WHERE id ${inIds}`,notes)+count(`SELECT count(*) AS n FROM notes WHERE record ${inIds}`,records)+count(`SELECT count(*) AS n FROM entries WHERE id ${inIds}`,records)
      +count(`SELECT count(*) AS n FROM lexical_keys WHERE id ${inIds}`,records)+count(`SELECT count(*) AS n FROM vectors WHERE id ${inIds}`,records)
      +count(`SELECT count(*) AS n FROM lexical WHERE id ${inIds}`,records);
    if(!flushed||left>0)return false;
    this.db.prepare("UPDATE forget_replay SET stored=1 WHERE key=?").run(key);
    return true;
  }
  /** Fail closed: a forget whose owed purge could not be written is refused before it removes anything (the owner asks again). */
  private purgeCopy():void { if(this.beforeForget?.()===false)throw Object.assign(new Error("MEMORY_FORGET_LEGACY_UNMARKED"),{status:503}); }
  /** A key with no kept answer, issued at or before the newest issue time ever dropped: its first run cannot be ruled out, so it is not run. */
  /** The newest issue time the next forget drops (kept answers over a day old or beyond the newest 4,096), or null. */
  private dueCut():number|null {
    const cut=this.db.prepare("SELECT max(at) AS cut FROM forget_replay WHERE at<? OR key IN (SELECT key FROM forget_replay ORDER BY at DESC LIMIT -1 OFFSET ?)").get(Date.now()-FORGET_REPLAY_KEPT_MS,FORGET_REPLAY_KEPT_ROWS-1)?.cut;
    return cut===null||cut===undefined?null:Number(cut);
  }
  /** The cut written down, and the one this forget's own transaction would write (dueCut): read by forgotBefore too, so a doors' first read
   *  refuses a key the delete would refuse, before the door removes a waiting save, a set-aside row or a chat (Astra b6b8c26107 High). */
  private tooLate(replay:ForgetReplay):void {
    const kept=this.db.prepare("SELECT at FROM forget_cut WHERE one=1").get()?.at,due=this.dueCut();
    const cut=Math.max(kept===null||kept===undefined?-Infinity:Number(kept),due??-Infinity);
    if(replay.issued<=cut)throw Object.assign(new Error("MEMORY_FORGET_TOO_LATE: this forget request is too old to tell whether it already ran, so nothing was removed. Look at what is saved now and ask again as a new request."),{status:409});
  }
  close(){this.db.close();}
}

/**
 * The body of a core forget, inside the caller's open transaction: `ids` = record ids, `named` = note ids, each a JSON array. Every note resting
 * on those records or named goes in every bot, with its index rows; a note one of them had replaced is archived; one epoch bump per losing bot
 * (note-store.ts BUMP_EPOCH_SQL); the save cut and the forgotten Settings key are kept. MemoryIndex.forget runs it, and so does the SR07 legacy
 * removal step (legacy-removal.ts), which owns a raw connection and its own FULL commit (DESIGN SR07 r5 "Removal", CHECKLIST Removal step).
 * Only MemoryIndex.forget passes `forgotten`: an owner's Forget keeps the ids it takes out; the SR07 removal (a covered copy) keeps none.
 */
export function forgetRowsInTransaction(db:DatabaseSync,ids:string,named:string,forgotten?:{words:boolean}):{notes:number;entries:number} {
  const inIds="IN (SELECT value FROM json_each(?))";
  db.prepare(`UPDATE notes SET archived=1 WHERE id IN (SELECT replaces FROM notes WHERE (record ${inIds} OR id ${inIds}) AND replaces IS NOT NULL)`).run(ids,named);
  // every bot that loses a note here: its engine sessions may hold the words (note-store.ts BUMP_EPOCH_SQL), counted in this transaction
  for(const row of db.prepare(`SELECT DISTINCT bot FROM notes WHERE record ${inIds} OR id ${inIds}`).all(ids,named))db.prepare(BUMP_EPOCH_SQL).run(String(row.bot));
  // the newest save call among the notes each bot loses here is kept, so that save sent again is refused, not written back (note-store.ts SAVE_CUT_SQL)
  db.prepare(SAVE_CUT_SQL).run(ids,named);
  // the key of a forgotten Settings line is kept, so that request sent again is refused, not written back (note-store.ts REMEMBER_GONE_SQL)
  db.prepare(REMEMBER_GONE_SQL).run(ids,named);
  // design-forgetpins D3: the word-free keys and reach pairs of a brought-over note (legacy-v14.ts keepForgetKeys) go in the commit that removes it
  for(const table of ["legacy_forget_keys","legacy_forget_reach"])if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
    db.prepare(`DELETE FROM ${table} WHERE 'legacy:'||record_id||':'||record_version ${inIds}`).run(ids);
  // an owner's Forget (`forgotten` given) keeps the ids it takes out (word-free), so a restore or an Undo takes them out of the folder that becomes live too
  if(forgotten){
    db.prepare(FORGOTTEN_IDS_SQL).run(ids,named);
    db.prepare("INSERT OR IGNORE INTO forgotten_ids(kind,id) SELECT 'record',value FROM json_each(?)").run(ids);
    if(forgotten.words){db.prepare("INSERT OR IGNORE INTO forgotten_word_ids(id) SELECT id FROM notes WHERE record IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))").run(ids,named);db.prepare("INSERT OR IGNORE INTO forgotten_word_ids(id) SELECT value FROM json_each(?)").run(ids);}
  }
  const notes=Number(db.prepare(`DELETE FROM notes WHERE record ${inIds} OR id ${inIds}`).run(ids,named).changes);
  db.prepare(`DELETE FROM lexical WHERE rowid IN (SELECT fts_rowid FROM lexical_keys WHERE id ${inIds})`).run(ids);
  db.prepare(`DELETE FROM lexical_keys WHERE id ${inIds}`).run(ids);
  db.prepare(`DELETE FROM vectors WHERE id ${inIds}`).run(ids);
  const entries=Number(db.prepare(`DELETE FROM entries WHERE id ${inIds}`).run(ids).changes);
  return {notes,entries};
}
