import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it, onTestFailed } from 'vitest';
import type { VerificationServer } from '../scripts/control-murage.ts';
// MAIN RULING INT-CONFLICT-DEFAULT: the isolated memory fixture needs real
// native BG admission to publish the receipts whose bounded queries we count.
// Fixture consumer owner: c4-misc-a2; native meter fixture owner: c3-memory.
import { launchMemoryVerificationServer as launchVerificationServer } from './testing/memory-verification-fixture.ts';
import { prepareFixtureRecall } from './testing/recall-ready-fixture.ts';
import { countControlSource, sendCountCommand } from './testing/bounded-reads.ts';

const server = fileURLToPath(new URL('.', import.meta.url));
let fixture: VerificationServer;
let headers: Record<string,string> = {};
const api = async (method:string,path:string,body?:unknown) => {
  const r=await fetch(fixture.info.url+path,{method,headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:r.status,body:await r.json() as any};
};
// 2fe571bb91 widened the cited-scope query to include notebook ids and kinds.
// Count that query with the same visit oracle; the SQL bounds below are unchanged.
const instrumentation = `
const fs=await import('node:fs'), path=await import('node:path');
await import(${JSON.stringify(new URL('./testing/idle-load-preload.mjs', import.meta.url).href)});
await import(${JSON.stringify(new URL('./testing/claude-retained-session-preload.mjs', import.meta.url).href)});
const {registerHooks}=await import('node:module');
let coldCheckPending=false;
let nextPass=0,currentPass; // Cleared at the next microtask, so an await cannot share this diagnostic pass.
let seededThrough=0, scopesThrough=0, fixtureCitation;
const newCounts=()=>({calls:[],queries:0,pairs:0,scopes:0,plans:[],fixtureCites:0,unrelatedScopes:0,excessScopes:0});
let counts=newCounts();
const {Session}=await import('node:inspector');const profiler=new Session();profiler.connect();profiler.post('Profiler.enable');
globalThis.__eldColdCheck=scope=>{if(!coldCheckPending || scope!=='turn')return false;coldCheckPending=false;return true;};
globalThis.__eldCheck=(stamp,session)=>{if(currentPass===undefined){currentPass=++nextPass;queueMicrotask(()=>{currentPass=undefined;});}counts.calls.push({stamp,session,pass:currentPass,queries:0});};
registerHooks({load(url,context,next){const result=next(url,context);if(url.endsWith('/server/memory/disclosures.ts')){
 let source=String(result.source).replace('export function continuationMemoryRevoked(', 'function continuationMemoryRevokedUncounted(');
 source+='\\nexport function continuationMemoryRevoked(...args: Parameters<typeof continuationMemoryRevokedUncounted>) { if ((globalThis as any).__eldColdCheck(args[0].scope)) resetSessionHolds(); (globalThis as any).__eldCheck(authorityStamp(),JSON.stringify(args.slice(1,4))); return continuationMemoryRevokedUncounted(...args); }';
 return {...result,source};}return result;}});
const sqlite=await import('node:sqlite');const prepare=sqlite.DatabaseSync.prototype.prepare;const installed=new WeakSet();
sqlite.DatabaseSync.prototype.prepare=function(sql,...rest){
 if(sql.startsWith('SELECT DISTINCT s.id,s.kind,s.owner_key')){
  if(!installed.has(this)){this.function('eld_scope',(id)=>{counts.scopes++;if(/^eld-s[0-9]+$/.test(id))counts.unrelatedScopes++;return 1;});installed.add(this);}
  const measured=sql+' WHERE eld_scope(s.id)';const db=this;
  const stmt=prepare.call(db,measured,...rest);const all=stmt.all.bind(stmt);
  stmt.all=(...args)=>{
    const refs=JSON.parse(args[0]);
    counts.queries++;counts.pairs+=refs.length;
    if(refs.some(([id,version])=>id===fixtureCitation?.id&&version===fixtureCitation.version))counts.fixtureCites++;
    if(currentPass!==undefined&&counts.calls.at(-1)?.pass===currentPass)counts.calls.at(-1).queries++;
    const plan=q=>prepare.call(db,'EXPLAIN QUERY PLAN '+q).all(...args).map(r=>r.detail);
    const original=plan(sql);if(JSON.stringify(original)!==JSON.stringify(plan(measured)))throw Error('measurement changed query plan');
    counts.plans.push(original);
    const before=counts.scopes,result=all(...args);
    counts.excessScopes+=Math.max(0,counts.scopes-before-new Set(refs.map(ref=>JSON.stringify(ref))).size);
    return result;
  };return stmt;
 }return prepare.call(this,sql,...rest);
};
await import(${JSON.stringify(new URL('./testing/recall-ready-preload.mjs', import.meta.url).href)});
const {pathToFileURL}=await import('node:url');
const {database}=await import(pathToFileURL(path.join(${JSON.stringify(server)},'database.ts')).href);
const configFile=path.join(process.env.MURAGE_DATA_DIR,'config.json');const config=JSON.parse(fs.readFileSync(configFile,'utf8'));
config.instances.verification.environment={...config.instances.verification.environment,FAKE_CLAUDE_DUMP_EACH_TURN:'1'};
config.instances.verification2={...config.instances.verification,displayName:'Second fake engine'};fs.writeFileSync(configFile,JSON.stringify(config));
${countControlSource(`command=>{
 // Scope creation is a structural authority change. Prepare the real reader
 // after those writes, before adding the unrelated history whose queries we measure.
 // Producer owner: recall-scope; fixture consumer owner: c4-misc-a3.
 if(command.seedScopes){const db=database();
 if(command.seedScopes<=scopesThrough || command.seedScopes-scopesThrough>500)throw Error('invalid scope chunk');
 db.exec('BEGIN');try {
 const scope=db.prepare("INSERT INTO memory_scopes VALUES(?,'conversation',?,'[]',0)");
 for(let i=scopesThrough;i<command.seedScopes;i++)scope.run('eld-s'+i,'eld-t'+i);
 db.exec('COMMIT');scopesThrough=command.seedScopes;
 }catch(e){db.exec('ROLLBACK');throw e;}}
 if(command.seed){const db=database();
 if(command.seed<=seededThrough || command.seed>scopesThrough || command.seed-seededThrough>500)throw Error('invalid seed chunk');
 db.exec('BEGIN');
 try {
 const rows = "WITH RECURSIVE scopes(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i+1 FROM scopes WHERE i+1 < ?), ordinals(j) AS (SELECT 0 UNION ALL SELECT j+1 FROM ordinals WHERE j < 24), seed(i,j,id) AS (SELECT i,j,printf('eld-r%d-%d',i,j) FROM scopes CROSS JOIN ordinals) ";
 const records = db.prepare(rows + "INSERT INTO memory_records SELECT id,1,'eld-s'||i,'fact','fixture','fixture','active',0,0,NULL,NULL,1700000000000+i*64+j FROM seed").run(seededThrough,command.seed);
 const messages = db.prepare(rows + "INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT 'eld-t'||i,id,1,'user','text','fixture',json_object('id',id,'at',1,'role','user','kind','text','text','fixture') FROM seed").run(seededThrough,command.seed);
 const expected = (command.seed-seededThrough)*25;
 if(records.changes!==expected || messages.changes!==expected)throw Error('seed page row count mismatch');
 db.exec('COMMIT');seededThrough=command.seed;}catch(e){db.exec('ROLLBACK');throw e;}
 // Keep the bulk fixture writes below WAL admission pressure before measuring real turns.
 db.exec('PRAGMA wal_checkpoint(PASSIVE)');
 }
 if(command.start){
 fixtureCitation=command.start;
 // MAIN RULING INT-CONFLICT-DEFAULT: measure a real cold dependency proof;
 // the warmer can refill a hold during fixture preparation. Arm the miss at
 // the first real turn check, immediately before the guarded production check.
 coldCheckPending=true;
 const rows=database().prepare("SELECT count(*) AS n FROM messages WHERE thread_id GLOB 'eld-t[0-9]*'").get().n;
 if(rows!==seededThrough*25)throw Error('seed row count mismatch');
 counts=newCounts();profiler.post('Profiler.start');}
 // The reader treats any change as a receipt, including truncation during an in-place write.
 const publish=()=>{
  const file=path.join(process.env.MURAGE_DATA_DIR,'eld-result.json');
  fs.writeFileSync(file+'.tmp',JSON.stringify({seq:command.seq,counts:{...counts,seededMessages:seededThrough*25}}));
  fs.renameSync(file+'.tmp',file);
 };
 if(command.dump){profiler.post('Profiler.stop',(error,result)=>{
  if(error)throw error;const p=result.profile,nodes=new Map(p.nodes.map(n=>[n.id,n])),parents=new Map();for(const n of p.nodes)for(const c of n.children??[])parents.set(c,n.id);
  const samples={total:p.samples.length,learningSourceBot:0,threadIsBotsOwn:0};
  for(const id of p.samples){const names=new Set();for(let n=id;n;n=parents.get(n))names.add(nodes.get(n).callFrame.functionName);for(const name of ['learningSourceBot','threadIsBotsOwn'])if(names.has(name))samples[name]++;}
  counts.profile=samples;publish();
 });return;}
 publish();
}`)}
`;
async function command(c:object) {
  const path=join(fixture.info.dataDir,'eld-result.json');
  const old=existsSync(path)?readFileSync(path,'utf8'):'';
  sendCountCommand(fixture.info.dataDir,c);
  await expect.poll(()=>existsSync(path)?readFileSync(path,'utf8'):'',{timeout:60000}).not.toBe(old);
  return JSON.parse(readFileSync(path,'utf8')).counts as {calls:Array<{stamp:string;session:string;pass:number;queries:number}>;queries:number;pairs:number;scopes:number;fixtureCites:number;unrelatedScopes:number;excessScopes:number;plans:string[][];seededMessages:number;profile?:{total:number;learningSourceBot:number;threadIsBotsOwn:number}};
}
beforeAll(async()=>{
 fixture=await launchVerificationServer({},undefined,{instrumentationSource:"process.env.MURAGE_TURN_TRACE='1';\n"+instrumentation,dumpLog:true});
 headers={'x-murage-surface':'desktop','x-murage-surface-secret':(await api('GET','/api/desktop-secret')).body.secret};
 console.log('isolated fixture',fixture.info);
},60000);
afterAll(async()=>{await fixture?.close();});

it('engine switches and stopped turns resolve dependencies by cited rows at 50,000 and 500,000 messages', {timeout:240000},async()=>{
 onTestFailed(()=>{console.info('continuation fixture diagnostic',readFileSync(fixture.info.logPath,'utf8').slice(-20000));});
 const instances=(await api('GET','/api/instances')).body.instances;
 const model=instances.find((i:any)=>i.instanceId==='verification').models.options[0].id;
 const bot=(await api('POST','/api/bots',{name:'History probe',modelSelection:{instanceId:'verification',model}})).body.bot;
 await api('PATCH',`/api/bots/${bot.id}`,{computer:'off',browser:false,composio:false});
 // MAIN RULING INT-CONFLICT-DEFAULT: bounded citation work needs an actual
 // cited record, not an implicit extractor result from a happy fake engine.
 // Create and pin fictional owner-private canon through the real owner API.
 const record=await api('POST','/api/memory/action',{action:'identity-write',botId:bot.id,
  kind:'character-canon',key:'history-fixture',expectedVersion:0,basis:'fiction',
  audience:'owner-private',text:'The history fixture remembers a blue garden gate.'});
 expect(record.status).toBe(200);
 expect((await api('POST','/api/memory/action',{action:'pin',id:record.body.id,version:record.body.version,pinned:true})).status).toBe(200);
 const cited=()=>{
  const db=new DatabaseSync(join(fixture.info.dataDir,'messages.db'),{readOnly:true});
  try{return db.prepare("SELECT record_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered'").all(bot.threadId)
   .some(row=>(JSON.parse(String(row.record_versions)) as Array<{id:string;version:number}>).some(ref=>ref.id===record.body.id&&ref.version===record.body.version));}
  finally{db.close();}
 };

 const replies=async()=>((await api('GET',`/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[]).filter(m=>m.role==='bot'&&m.kind==='text'&&m.text).length;
 const idle=async()=>{await expect.poll(async()=> (await api('GET',`/api/bots/${bot.id}`)).body.bot?.activity,{timeout:30000}).toBe('idle');};
 // MAIN RULING INT-CONFLICT-DEFAULT: acknowledge actual reader construction
 // before each measured dispatch; background extraction can remain deferred.
 const turn=async(text:string)=>{await prepareFixtureRecall(fixture.info.dataDir,bot.id,bot.threadId);const n=await replies();expect((await api('POST',`/api/bots/${bot.id}/messages`,{threadId:bot.threadId,text})).status).toBe(202);await expect.poll(replies,{timeout:30000}).toBe(n+1);await idle();};
 await turn('Remember the history probe colour is blue.');await turn('Repeat the colour.');
 await expect.poll(cited,{timeout:30000,message:'the measured session must really cite its pinned fixture record'}).toBe(true);
 const fixtureCitation={id:record.body.id,version:record.body.version};
 const results=[];
 let seededThrough=0;
 for(const threads of [2000,20000]){
  // MAIN RULING INT-CONFLICT-DEFAULT: settle structural view preparation
  // before populating unrelated records. Keep both complete history populations
  // and every query/visit/plan bound; construction is outside this measurement.
  for(let scopes=seededThrough;scopes<threads;){scopes=Math.min(threads,scopes+500);await command({seedScopes:scopes});}
  await prepareFixtureRecall(fixture.info.dataDir,bot.id,bot.threadId);
  // Seeding is setup, outside the measured profile. Acknowledge bounded chunks
  // so one 450,000-row synchronous insert cannot consume the command deadline.
  while(seededThrough<threads){
   seededThrough=Math.min(threads,seededThrough+500);
   expect((await command({seed:seededThrough})).seededMessages).toBe(seededThrough*25);
   // Settle each 12,500-row page through real bounded maintenance; no one
   // fixture acknowledgement must drain the entire 500,000-row population.
   await prepareFixtureRecall(fixture.info.dataDir,bot.id,bot.threadId);
  }
  await command({start:fixtureCitation});
  const switched=await api('PATCH',`/api/bots/${bot.id}/tasks/${bot.threadId}`,{modelSelection:{instanceId:'verification2',model}});
  expect(switched.status).toBe(200);expect(switched.body.task.modelSelection.instanceId).toBe('verification2');
  await turn('Use the other engine.');await turn('Continue on the other engine.');
  const returned=await api('PATCH',`/api/bots/${bot.id}/tasks/${bot.threadId}`,{modelSelection:{instanceId:'verification',model}});
  expect(returned.status).toBe(200);expect(returned.body.task.modelSelection.instanceId).toBe('verification');
  await turn('Return to the first engine.');await turn('Continue on the first engine.');
  const engineSwitch=await command({dump:true});
  await command({start:fixtureCitation});
  const dumps=()=>existsSync(fixture.fixtureDumpLogPath)?readFileSync(fixture.fixtureDumpLogPath,'utf8').trim().split('\n').length:0;
  await prepareFixtureRecall(fixture.info.dataDir,bot.id,bot.threadId);
  const n=dumps();
  expect((await api('POST',`/api/bots/${bot.id}/messages`,{threadId:bot.threadId,text:'__fixture_hold_authority__'})).status).toBe(202);
  await expect.poll(dumps,{timeout:30000}).toBeGreaterThan(n);
  expect((await api('POST',`/api/bots/${bot.id}/interrupt`,{threadId:bot.threadId})).status).toBeLessThan(300);
  await idle();await turn('__fixture_finish_turn__ Continue after stop.');
  const stop=await command({dump:true});
  for(const count of [engineSwitch,stop]){
   expect(count.seededMessages).toBe(threads*25);
   expect(count.profile?.total, 'the profiler sampled this measurement').toBeGreaterThan(0);
  }
  results.push({threads,engineSwitch,stop});console.log('history counts',JSON.stringify(results.at(-1)));
 }
 // Optional evidence destination supplied by the local regression runner. No application data is exported.
 if(process.env.L14_EVIDENCE_FILE)writeFileSync(process.env.L14_EVIDENCE_FILE,JSON.stringify({fixture:fixture.info,results},null,2));
 for(const scenario of ['engineSwitch','stop'] as const){
  const [small,large]=results.map(r=>r[scenario]);
  expect.soft(small.queries).toBeGreaterThan(0);expect.soft(large.queries).toBeGreaterThan(0);
  expect.soft(small.scopes,`${scenario}: small history visits at most one scope per cited pair`).toBeLessThanOrEqual(small.pairs);
  expect.soft(large.scopes,`${scenario}: tenfold history visits at most one scope per cited pair`).toBeLessThanOrEqual(large.pairs);
  // Per-query rows, independent of scheduler-dependent numbers of dispatch checks.
  expect.soft(small.scopes/small.queries,`${scenario}: small scopes per dependency query`).toBeLessThanOrEqual(32);
  expect.soft(large.scopes/large.queries,`${scenario}: large scopes per dependency query`).toBeLessThanOrEqual(32);
  // The session has more of its own citations by the second run. Normalize by
  // the exact cited pairs per query and require zero work on the added history.
  for(const count of [small,large]){
   expect.soft(count.fixtureCites, `${scenario}: the measured work reads the pinned fixture citation`).toBeGreaterThan(0);
   expect.soft(count.unrelatedScopes, `${scenario}: unrelated history scope visits`).toBe(0);
   expect.soft(count.excessScopes, `${scenario}: visits beyond distinct citations per query`).toBe(0);
   expect.soft(count.calls.length, `${scenario}: retained-session checks`).toBeGreaterThan(0);
  }
  for(const count of [small,large]){const groups=new Map<string,number>();for(const c of count.calls){const key=JSON.stringify([c.stamp,c.session,c.pass]);groups.set(key,(groups.get(key)??0)+c.queries);}for(const n of groups.values())expect.soft(n).toBeLessThanOrEqual(1);}
  for(const plan of large.plans)expect.soft(plan.some(p=>/SEARCH s .*\(id=\?\)/.test(p))).toBe(true);
 }
});
