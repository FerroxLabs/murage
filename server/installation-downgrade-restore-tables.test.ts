import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {afterEach,expect,it} from "vitest";
import {DATA_DIR} from "./config.ts";
import {database,closeDatabase} from "./database.ts";
import {stopWalMaintenance} from "./wal-maintenance.ts";
import {RestoreJobStore} from "./email/restore-job.ts";
import * as effects from "./email/restore-job-effects.ts";
import {APP_SCHEMA_102_ADDITIONS,CARD_TABLES_AFTER_117,SPEECH_TABLES_AFTER_117} from "./installation-app-schema-downgrade.ts";
import {ADDED_TABLE_LIFECYCLE} from "./added-table-lifecycle.ts";
import {registeredSnapshotObjects} from "./installation-database-snapshot.ts";
import {downgradeInstallationMemorySchema} from "./installation-memory-downgrade.ts";
import {installationRecoveryCommand} from "./installation-recovery-command.ts";
import {discardInboxProjection} from "./inbox.ts";
import {haveV101,realV101} from "./testing/pm-sends-v101.ts";
import {removeTempDirSync} from "./testing/cleanup.ts";
const names=["restore_boot_wait","restore_job_marks"];
const roots:string[]=[];
afterEach(async()=>{closeDatabase();await stopWalMaintenance();for(const p of roots.splice(0))removeTempDirSync(p);});
it("DG1 A both restore tables stay off downgrade lists and lifecycle",async ()=>{
 for(const name of names){for(const list of [APP_SCHEMA_102_ADDITIONS.tables,APP_SCHEMA_102_ADDITIONS.indexes,APP_SCHEMA_102_ADDITIONS.triggers,CARD_TABLES_AFTER_117.tables,SPEECH_TABLES_AFTER_117])expect(list).not.toContain(name);expect(ADDED_TABLE_LIFECYCLE).not.toHaveProperty(name);}
 const source=readFileSync(new URL("./installation-app-schema-downgrade.ts",import.meta.url),"utf8");
 for(const name of names)expect(source).not.toContain(`"${name}"`);
});
it("DG1 B snapshot registration does not alter downgrade lists",async ()=>{for(const name of names)expect(registeredSnapshotObjects().has(name),name).toBe(true);});
async function home(){
 const root=mkdtempSync(join(tmpdir(),"j4d3-dg-"));roots.push(root);const data=join(root,"home"),archives=join(root,"archives");mkdirSync(data);mkdirSync(join(archives,"arc"),{recursive:true});mkdirSync(DATA_DIR,{recursive:true});database();closeDatabase();await stopWalMaintenance();copyFileSync(join(DATA_DIR,"messages.db"),join(data,"messages.db"));copyFileSync(join(data,"messages.db"),join(archives,"arc","messages.db"));
 const fx=effects.sqliteRestoreEffects({liveDb:join(data,"messages.db"),archivesDir:archives}),job={version:1 as const,id:"DG1",archiveId:"arc",source:"owner",phase:"swapped" as const,at:1};fx.stage(job);fx.install(job);writeFileSync(join(data,"restore-job.json"),JSON.stringify(job));let n=0,m=0;
 const s:any=new RestoreJobStore({dir:data,effects:fx,isLocalArchive:()=>true,captureCarry:()=>({}),dataOpsLock:{acquire:()=>++n>1,release:()=>{}},mono:()=>m,sleepSync:(ms:number)=>{m+=ms;},log:()=>{},publish:(req:any)=>{const result=Promise.resolve().then(()=>(effects as any).publishBootWaitRow((p:string,o:any)=>new DatabaseSync(p,o),statSync,req));return {result,terminate:()=>{},exited:result.then(()=>{})};}} as any);
 expect(s.recover()).toEqual({action:"prepared"});await s.publishSettled();return {root,data};
}
import {statSync} from "node:fs";
it("DG1 C both target downgrades execute and retain both tables",async()=>{
 const f=await home();for(const to of [6,13] as const){const dest=join(f.root,`target${to}`);mkdirSync(dest);copyFileSync(join(f.data,"messages.db"),join(dest,"messages.db"));expect(await downgradeInstallationMemorySchema(dest,to,to===6?{testOnlyBefore102:true}:{})).toMatchObject({status:"downgraded",to});const db=new DatabaseSync(join(dest,"messages.db"));try{expect(db.prepare("SELECT count(*) n FROM restore_job_marks").get()!.n).toBe(2);expect(db.prepare("SELECT count(*) n FROM restore_boot_wait").get()!.n).toBe(1);}finally{db.close();}}
});
it("DG1 D real 1.0.1 four-case ledger uses DATABASE_SCHEMA_UNSUPPORTED",async()=>{
 expect(haveV101).toBe(true);const old=await realV101(),f=await home();await downgradeInstallationMemorySchema(f.data,6,{testOnlyBefore102:true});
 const ledger:Array<{inspector:string;case:string;restoreTables:unknown[];result:unknown}>=[];
 for(const kind of ["control","marks-only","notice-only","both"]){const db=new DatabaseSync(join(f.data,"messages.db")),path=join(f.root,kind+".db");db.prepare("VACUUM INTO ?").run(path);db.close();const copy=new DatabaseSync(path);
 try{if(kind==="control"||kind==="marks-only")copy.exec("DROP TABLE restore_boot_wait");if(kind==="control"||kind==="notice-only")copy.exec("DROP TABLE restore_job_marks");discardInboxProjection(copy);
 const restoreTables=copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'restore_*' ORDER BY name").all().map(r=>r.name);let result:unknown="accepted";try{old.inspectInstallationDatabase(copy);}catch(e){result={code:(e as any).code};}
 ledger.push({inspector:"d950cbf67",case:kind,restoreTables,result});
 }finally{copy.close();}}
 console.log("DG1 ledger",JSON.stringify(ledger));
 expect(ledger).toEqual([
 {inspector:"d950cbf67",case:"control",restoreTables:[],result:"accepted"},
 {inspector:"d950cbf67",case:"marks-only",restoreTables:["restore_job_marks"],result:{code:"DATABASE_SCHEMA_UNSUPPORTED"}},
 {inspector:"d950cbf67",case:"notice-only",restoreTables:["restore_boot_wait"],result:{code:"DATABASE_SCHEMA_UNSUPPORTED"}},
 {inspector:"d950cbf67",case:"both",restoreTables:["restore_boot_wait","restore_job_marks"],result:{code:"DATABASE_SCHEMA_UNSUPPORTED"}}
 ]);
});

import {haveVRel,realVRel} from "./test-support/restore-vrel.ts";
it("DG1 D shipped 1.0.18 four-case ledger uses DATABASE_SCHEMA_UNSUPPORTED",async()=>{
 expect(haveVRel).toBe(true);const old=await realVRel(),f=await home();await downgradeInstallationMemorySchema(f.data,13);
 const ledger:Array<{inspector:string;case:string;restoreTables:unknown[];result:unknown}>=[];
 for(const kind of ["control","marks-only","notice-only","both"]){const db=new DatabaseSync(join(f.data,"messages.db")),path=join(f.root,kind+".db");db.prepare("VACUUM INTO ?").run(path);db.close();const copy=new DatabaseSync(path);
 try{if(kind==="control"||kind==="marks-only")copy.exec("DROP TABLE restore_boot_wait");if(kind==="control"||kind==="notice-only")copy.exec("DROP TABLE restore_job_marks");
 const restoreTables=copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'restore_*' ORDER BY name").all().map(r=>r.name);let result:unknown="accepted";try{old.inspectInstallationDatabase(copy);}catch(e){result={code:(e as any).code};}
 ledger.push({inspector:"fc3782abe834bb0a62c96437bff78ac4dbd96eeb",case:kind,restoreTables,result});
 }finally{copy.close();}}
 console.log("DG1 ledger",JSON.stringify(ledger));
 expect(ledger).toEqual([
 {inspector:"fc3782abe834bb0a62c96437bff78ac4dbd96eeb",case:"control",restoreTables:["restore_holds"],result:"accepted"},
 {inspector:"fc3782abe834bb0a62c96437bff78ac4dbd96eeb",case:"marks-only",restoreTables:["restore_holds","restore_job_marks"],result:{code:"DATABASE_SCHEMA_UNSUPPORTED"}},
 {inspector:"fc3782abe834bb0a62c96437bff78ac4dbd96eeb",case:"notice-only",restoreTables:["restore_boot_wait","restore_holds"],result:{code:"DATABASE_SCHEMA_UNSUPPORTED"}},
 {inspector:"fc3782abe834bb0a62c96437bff78ac4dbd96eeb",case:"both",restoreTables:["restore_boot_wait","restore_holds","restore_job_marks"],result:{code:"DATABASE_SCHEMA_UNSUPPORTED"}}
 ]);
});

// q1026-forgetroll r4 (MAIN, product High): every owner Stop leaves its thread an epoch row for good, so a bare epoch is no pending work
// (the older targets' rule, installation-app-schema-downgrade.ts assertEmptyOwnerLimitStorageForDowngrade); beside an open limit approval it refuses
// (its card epoch the insert trigger writes is taken away, so the epoch and the open approval alone refuse)
it.each([
 ["owner_limit_epochs", "('fixture-thread', 1); INSERT INTO approval_records(id,source_kind,service,thread_id,request_key,request_id,bot_id,actor_kind,actor_via,level,why,evidence,registration_hash,deny_rev,input_hash,action_hash,chat_message_id,queue_kind,state,created_at) VALUES('fixture-card','limit','event-limit','fixture-thread','k','r','b','owner','desktop','base','base','{}','h','d','i','a','m','event-limit','open',1); DELETE FROM owner_limit_card_epochs"],
 ["owner_limit_applications", "('fixture-source', 'fixture-thread', 1, 'submitted', '{}')"],
 // a card epoch beside its still-open card (no Stop epoch on the thread, so only the card's own epoch can refuse)
 ["owner_limit_card_epochs", "('fixture-card', 'fixture-thread', 0); INSERT INTO approval_records(id,source_kind,service,thread_id,request_key,request_id,bot_id,actor_kind,actor_via,level,why,evidence,registration_hash,deny_rev,input_hash,action_hash,chat_message_id,queue_kind,state,created_at) VALUES('fixture-card','limit','event-limit','fixture-thread','k','r','b','owner','desktop','base','base','{}','h','d','i','a','m','event-limit','open',1)"],
 ["limit_failover_rows", "('fixture-row', 'fixture-send', '{}')"],
])("DG1 target 13 refuses before touching nonempty %s", async (table, values) => {
 const {data}=await home();
 const path=join(data,"messages.db");
 const db=new DatabaseSync(path);
 try { db.exec(`INSERT INTO ${table} VALUES ${values}`); } finally { db.close(); }
 const hash=()=>createHash("sha256").update(readFileSync(path)).digest("hex");
 const before=hash();
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to","13"])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect.soft(outcome).toBe("DOWNGRADE_WORK_PENDING");
 expect(hash()).toBe(before);
});

it("DG1 target 13 steps back over a Stop's epoch alone and takes the owner-limit tables with it", async () => {
 const {data}=await home();
 const limitTables=["owner_limit_epochs","owner_limit_applications","owner_limit_card_epochs","limit_failover_rows"];
 const present=(db:DatabaseSync)=>limitTables.filter(name=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
 const db=new DatabaseSync(join(data,"messages.db"));
 try { expect(present(db), "setup: the home has all four owner-limit tables").toEqual(limitTables); db.exec("INSERT INTO owner_limit_epochs VALUES ('fixture-thread', 1)"); } finally { db.close(); }
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to","13"])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect(outcome, "DG1 STOPEPOCH the step back after an owner Stop").toBe("downgraded");
 const after=new DatabaseSync(join(data,"messages.db"));
 try { expect(present(after), "DG1 STOPEPOCH every owner-limit table 1.0.25 cannot read is gone").toEqual([]); } finally { after.close(); }
});

// r6: every limit card leaves its epoch for good; a settled card (or one pruned 30 days after it settled) has no authority left, so its epoch
// alone never holds the step back (installation-app-schema-downgrade.ts assertEmptyOwnerLimitStorageForDowngrade)
it.each(["answered", "cancelled", "pruned"])("DG1 target 13 steps back over a %s limit card's epoch", async (state) => {
 const {data}=await home();
 const db=new DatabaseSync(join(data,"messages.db"));
 try {
  db.exec("INSERT INTO approval_records(id,source_kind,service,thread_id,request_key,request_id,bot_id,actor_kind,actor_via,level,why,evidence,registration_hash,deny_rev,input_hash,action_hash,chat_message_id,queue_kind,state,created_at) VALUES('fixture-card','limit','event-limit','fixture-thread','k','r','b','owner','desktop','base','base','{}','h','d','i','a','m','event-limit','open',1)");
  expect(db.prepare("SELECT thread_id FROM owner_limit_card_epochs WHERE approval_id='fixture-card'").get(), "setup: the card's insert trigger wrote its epoch").toEqual({thread_id:"fixture-thread"});
  if (state === "pruned") db.exec("DELETE FROM approval_records WHERE id='fixture-card'");
  else db.prepare("UPDATE approval_records SET state=?, settled_at=2 WHERE id='fixture-card'").run(state);
 } finally { db.close(); }
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to","13"])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect(outcome, `DG1 CARDSETTLED the step back over a ${state} card's epoch`).toBe("downgraded");
});

// r7 (MAIN, Astra :33548 NOTE): the step back to 11 and 12 checks the owner-limit rows as 13 and 10 do (installation-memory-downgrade.ts preflight):
// a submitted application, a failover row, an open card or a Stop epoch beside an open limit approval refuses; a settled card's epoch does not
const OPEN_CARD="INSERT INTO approval_records(id,source_kind,service,thread_id,request_key,request_id,bot_id,actor_kind,actor_via,level,why,evidence,registration_hash,deny_rev,input_hash,action_hash,chat_message_id,queue_kind,state,created_at) VALUES('fixture-card','limit','event-limit','fixture-thread','k','r','b','owner','desktop','base','base','{}','h','d','i','a','m','event-limit','open',1)";
it.each([11, 12].flatMap(to => [
 [to, "an open limit card", OPEN_CARD],
 [to, "a Stop epoch beside an open limit approval", `INSERT INTO owner_limit_epochs VALUES ('fixture-thread', 1); ${OPEN_CARD}; DELETE FROM owner_limit_card_epochs`],
 [to, "a submitted limit application", "INSERT INTO owner_limit_applications VALUES ('fixture-source', 'fixture-thread', 1, 'submitted', '{}')"],
 [to, "a limit failover row", "INSERT INTO limit_failover_rows VALUES ('fixture-row', 'fixture-send', '{}')"],
] as const))("DG1 target %i refuses before touching %s", async (to, _what, rows) => {
 const {data}=await home();
 const path=join(data,"messages.db");
 const db=new DatabaseSync(path);
 try { db.exec(rows); } finally { db.close(); }
 const hash=()=>createHash("sha256").update(readFileSync(path)).digest("hex");
 const before=hash();
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to",String(to)])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect({outcome, unchanged: hash()===before}, `DG1 T${to} the step back to ${to} with ${_what}`).toEqual({outcome:"DOWNGRADE_WORK_PENDING", unchanged:true});
});

it.each([11, 12].flatMap(to => ["answered", "cancelled", "pruned"].map(state => [to, state] as const)))("DG1 target %i steps back over a %s limit card's epoch", async (to, state) => {
 const {data}=await home();
 const db=new DatabaseSync(join(data,"messages.db"));
 try {
  db.exec(OPEN_CARD);
  expect(db.prepare("SELECT thread_id FROM owner_limit_card_epochs WHERE approval_id='fixture-card'").get(), "setup: the card's insert trigger wrote its epoch").toEqual({thread_id:"fixture-thread"});
  if (state === "pruned") db.exec("DELETE FROM approval_records WHERE id='fixture-card'");
  else db.prepare("UPDATE approval_records SET state=?, settled_at=2 WHERE id='fixture-card'").run(state);
 } finally { db.close(); }
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to",String(to)])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect(outcome, `DG1 T${to} CARDSETTLED the step back to ${to} over a ${state} card's epoch`).toBe("downgraded");
});

// r8 (Astra :33577 High): a step back to 11 or 12 stopped after approval_records left must finish when the owner runs it again,
// even though a settled card's epoch was there (installation-decision-downgrade.ts downgradeDecisionTables)
it.each([11, 12].flatMap(to => ["answered", "cancelled"].map(state => [to, state] as const)))("DG1 target %i reruns a stopped step back over a %s card's epoch", async (to, state) => {
 const {data}=await home();
 const path=join(data,"messages.db");
 const db=new DatabaseSync(path);
 try { db.exec(OPEN_CARD); db.prepare("UPDATE approval_records SET state=?, settled_at=2 WHERE id='fixture-card'").run(state); } finally { db.close(); }
 const stopped=await downgradeInstallationMemorySchema(data,to as 11|12,{at:point=>{if(point==="index-file-removed")throw Object.assign(new Error("fixture stop"),{code:"FIXTURE_STOP"});}})
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 const mid=new DatabaseSync(path);
 try { expect({stopped, approvals: !!mid.prepare("SELECT 1 FROM sqlite_schema WHERE name='approval_records'").get()}, "setup: the first run stopped after approval_records left").toEqual({stopped:"FIXTURE_STOP", approvals:false}); } finally { mid.close(); }
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to",String(to)])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect(outcome, `DG1 T${to} RERUN the step back to ${to} run again after a stop, over a ${state} card's epoch`).toBe("downgraded");
});

// r7 class sweep (SITES.md): an applying reviewed change refused the step back with an uncoded error the owner saw as "could not complete";
// it now refuses coded (DOWNGRADE_WORK_PENDING) and leaves the file as it was
it.each([13, 12])("DG1 target %i refuses an applying reviewed change, coded", async (to) => {
 const {data}=await home();
 const path=join(data,"messages.db");
 const db=new DatabaseSync(path);
 try { db.exec("INSERT INTO own_write_holds(hold_id,bot_id,thread_id,generation,tool,body,body_hash,frozen,dedupe_key,ref,state,revision,created_at,updated_at) VALUES('fixture-hold','fixture-bot','fixture-thread','g','fixture_tool','{}','h','{}','d','r','applying',1,1,1)"); } finally { db.close(); }
 const hash=()=>createHash("sha256").update(readFileSync(path)).digest("hex");
 const before=hash();
 const outcome=await installationRecoveryCommand(["memory-downgrade","--data-dir",data,"--to",String(to)])
  .then(() => "downgraded", (error: {code?: unknown}) => error.code);
 expect({outcome, unchanged: hash()===before}, `DG1 OWNWRITE the step back to ${to} with an applying reviewed change`).toEqual({outcome:"DOWNGRADE_WORK_PENDING", unchanged:true});
});

// r8 (MAIN): an open limit card and a reviewed change still applying each tell the owner their own way out, not the generic pending line:
// the CLI's error line as the owner runs it, and the desktop worker's reply (scripts/installation-recovery-worker.ts) that carries the reason on
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
const TREE=fileURLToPath(new URL("..",import.meta.url));
const LIMIT_LINE="A limit card is still open, or the choice made on it is still running. Answer or cancel the card in its chat, let the choice finish, then try again.";
const WRITE_LINE="A reviewed change is still being applied. Let it finish and check its result in its chat, then try again.";
// r9 (MAIN): a failover row is kept for good and has no card behind it, so its line names neither a card nor a wait
const FAILOVER_LINE="A chat here once moved to its bot's backup when it hit a limit, and 1.0.18 and earlier can't read this version's record of that move, so Murage can't go back that far. To go back, choose Help > Prepare to reinstall Murage 1.0.24.";
const FAILOVER_ROW="INSERT INTO limit_failover_rows VALUES ('fixture-row', 'fixture-send', '{}')";
const APPLYING_WRITE="INSERT INTO own_write_holds(hold_id,bot_id,thread_id,generation,tool,body,body_hash,frozen,dedupe_key,ref,state,revision,created_at,updated_at) VALUES('fixture-hold','fixture-bot','fixture-thread','g','fixture_tool','{}','h','{}','d','r','applying',1,1,1)";
it.each([
 [13, "limit-card", OPEN_CARD, LIMIT_LINE], [11, "limit-card", OPEN_CARD, LIMIT_LINE],
 [13, "limit-failover", FAILOVER_ROW, FAILOVER_LINE], [11, "limit-failover", FAILOVER_ROW, FAILOVER_LINE],
 // beside an open card the failover row still wins: settling the card would only end in this refusal
 [13, "limit-failover", `${FAILOVER_ROW}; ${OPEN_CARD}`, FAILOVER_LINE],
 [13, "write-applying", APPLYING_WRITE, WRITE_LINE], [12, "write-applying", APPLYING_WRITE, WRITE_LINE],
] as const)("DG1 target %i tells the owner the %s way out", async (to, reason, rows, line) => {
 const {data}=await home();
 const db=new DatabaseSync(join(data,"messages.db"));
 try { db.exec(rows); } finally { db.close(); }
 const run=(script:string)=>{const r=spawnSync(process.execPath,["--experimental-strip-types",join(TREE,"scripts",script),"memory-downgrade","--data-dir",data,"--to",String(to)],{cwd:TREE,encoding:"utf8",env:{...process.env,NODE_ENV:"test"},timeout:240_000});
  const last=(r.stdout+"\n"+r.stderr).trim().split("\n").filter(l=>l.startsWith("{")).at(-1)??"";try{return JSON.parse(last);}catch{return {unparsed:(r.stdout+r.stderr).slice(-500)};}};
 const cli=run("installation-recovery.ts"),worker=run("installation-recovery-worker.ts");
 expect({cli:{error:cli.error,reason:cli.reason,message:cli.message},worker:{ok:worker.ok,error:worker.error,reason:worker.reason}}, `DG1 WAYOUT ${reason} to ${to}`)
  .toEqual({cli:{error:"DOWNGRADE_WORK_PENDING",reason,message:line},worker:{ok:false,error:"DOWNGRADE_WORK_PENDING",reason}});
});
