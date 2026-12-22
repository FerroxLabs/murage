// SPDX-License-Identifier: AGPL-3.0-or-later
// H217 (MAIN-RULING on QUESTION q1026-gg-server-nz): at No limits POST /api/internal/venue/post refuses exactly the turns the venue_post
// mount refuses. No limits is an approval level, not an audience (MAIN Q-P6). Booted production server, real turn tokens.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { withTurnSecrets } from './testing/fixture-dump.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { VENUE_POST_UNAVAILABLE } from './venue-post.ts';
import { BOARDS_REPLACED } from './project-cards.ts';
import { DatabaseSync } from 'node:sqlite';
let fixture:VerificationServer, desktop:Record<string,string>, bot:{id:string;threadId:string};
const instrumentation=`
await import(${JSON.stringify(new URL('./testing/idle-load-preload.mjs', import.meta.url).href)});
process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
process.env.FAKE_CLAUDE_MODE='hang';
`;
async function api(method:string,path:string,body?:unknown,headers=desktop){
 const response=await fetch(fixture.info.url+path,{method,headers:{...headers,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
 return {status:response.status,body:await response.json() as any};
}
const dumpFor=(match:(env:any,line:string)=>boolean)=>{
 try{for(const line of readFileSync(fixture.fixtureDumpLogPath,'utf8').trim().split('\n')){const dump=withTurnSecrets(JSON.parse(line));const env=dump.mcpConfig?.mcpServers?.agents?.env;if(env?.MURAGE_COMMS_TOKEN&&match(env,line))return dump;}}catch{/* not yet */}
 return undefined;
};
const roomLines=async(group:{threadId:string},text:string)=>(await api('GET',`/api/threads/${group.threadId}/messages`)).body.messages.filter((m:any)=>m.text===text).length;
const makeRoom=async(name:string,project=false)=>{
 const group=(await api('POST','/api/groups',{name,memberIds:[bot.id],setup:{bulletin:'',defaultResponder:{kind:'member',botId:bot.id}}})).body.group;
 if(project)expect((await api('PATCH',`/api/groups/${group.id}`,{channelProject:{goal:'Fixture project tools'}})).status).toBe(200);
 return group;
};
async function settle(dump:any,threadId?:string){
 if(dump?.pid)writeFileSync(join(fixture.fixtureFinishGateDir,String(dump.pid)),'');
 await api('POST',`/api/bots/${bot.id}/interrupt`,threadId?{threadId}:{});
 await expect.poll(async()=>!(await api('GET','/api/bots?messages=0')).body.bots.find((b:any)=>b.id===bot.id)?.busy,{timeout:30000}).toBe(true);
}
/** Start one kind of turn and return its live dump (the engine's real agents token and env). */
async function start(kind:'owner'|'routine'|'webhook'|'project'|'card'|'room',marker:string,room:{id:string;threadId:string}):Promise<{dump:any;threadId?:string}>{
 let threadId:string|undefined,runId:string|undefined;
 const prompt=marker+' __fixture_hold_authority__';
 if(kind==='owner'){threadId=bot.threadId;expect((await api('POST',`/api/bots/${bot.id}/messages`,{threadId,text:prompt})).status).toBe(202);}
 if(kind==='routine'){
  const made=await api('POST','/api/routines',{botId:bot.id,name:marker,prompt,enabled:false,schedule:{type:'interval',everyMinutes:60,anchorAt:Date.now()}});expect(made.status,JSON.stringify(made.body)).toBe(201);
  const started=await api('POST',`/api/routines/${made.body.routine.id}/run`,{});expect(started.status,JSON.stringify(started.body)).toBe(201);runId=started.body.run.id;
 }
 if(kind==='webhook'){
  const hook=await api('POST','/api/webhooks',{name:marker,prompt,botId:bot.id,runOn:'ember'});expect(hook.status,JSON.stringify(hook.body)).toBe(201);
  const delivered=await fetch(hook.body.credential.url,{method:'POST',headers:{'content-type':'application/json'},body:'{"fixture":"ping"}'});expect(delivered.status).toBe(202);runId=(await delivered.json() as any).runId;
 }
 if(runId)await expect.poll(async()=>{const found=(await api('GET','/api/routines')).body.runs.find((r:any)=>r.id===runId);threadId=found?.threadId;return !!threadId;},{timeout:30000}).toBe(true);
 if(kind==='project'){
  // 1.0.26 (MAIN-RULING :31925, design r4 8.2): the card start is refused; the project-role turn is the project room's own turn, started by
  // the owner's message below. Board-60 moved only the written "never start a card run" requirement to 1.0.27.
  const card=(await api('POST',`/api/groups/${room.id}/board/cards`,{clientId:marker,title:prompt,assigneeBotId:bot.id,writes:false})).body.card;
  const started=await api('PATCH',`/api/groups/${room.id}/board/cards/${card.id}`,{expectedRevision:card.revision,action:'start'});
  expect({status:started.status,body:started.body}).toEqual({status:409,body:{error:'not_allowed',reason:BOARDS_REPLACED}});
 }
 if(kind==='card'){
  // MAIN-RULING :33811 (3): a card run queued by a 1.0.25 store is KEPT (P04d) and still starts; its 1.0.25-shaped queued 'assign' row as in
  // room-owner-slot-api.test.ts queueCardRun, then a card create pumps the executor
  const goalId=`goal-${room.id}`,db=new DatabaseSync(join(fixture.info.dataDir,'messages.db'));
  try{
   db.exec('PRAGMA busy_timeout=5000');
   db.prepare("INSERT INTO project_goals (id, group_id, title, criteria, state, created_at, started_at, review) VALUES (?, ?, 'Post', ?, 'working', 1, 1, 0)")
    .run(goalId,room.id,JSON.stringify([{id:'k1',text:'It posts',setBy:'owner',proposed:false,met:false}]));
   const made=await api('POST',`/api/groups/${room.id}/board/cards`,{clientId:marker,goalId,title:prompt,assigneeBotId:bot.id,writes:false});expect(made.status,JSON.stringify(made.body)).toBe(200);
   const id=`legacy-run-${made.body.card.id}`;
   db.prepare(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,project_goal_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
    admission_key,state,created_at,card_generation,attempt) VALUES(?,?,?,?,?,'assign','owner',?,'desktop',?,'owner',0,0,?,'queued',?,1,?)`)
    .run(id,id,room.id,made.body.card.id,goalId,bot.id,room.threadId,id,Date.now(),made.body.card.attempt);
  }finally{db.close();}
  expect((await api('POST',`/api/groups/${room.id}/board/cards`,{clientId:marker+'-pump',title:'Wake the card executor'})).status).toBe(200);
 }
 if(kind==='room'||kind==='project')expect((await api('POST',`/api/groups/${room.id}/messages`,{text:prompt})).status).toBeLessThan(300);
 let dump:any;
 await expect.poll(()=>{dump=dumpFor((_env,line)=>line.includes(marker));return !!dump;},{timeout:45000}).toBe(true);
 return {dump,threadId};
}
beforeAll(async()=>{
 fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:instrumentation,dumpLog:true});
 desktop={'x-murage-surface':'desktop','x-murage-surface-secret':(await api('GET','/api/desktop-secret',undefined,{})).body.secret};
 const instances=(await api('GET','/api/instances')).body.instances,model=instances.find((x:any)=>x.instanceId==='verification').models.options[0].id;
 bot=(await api('POST','/api/bots',{name:'No limits venue fixture',modelSelection:{instanceId:'verification',model}})).body.bot;
 expect((await api('PATCH',`/api/bots/${bot.id}`,{computer:'off',browser:false,composio:false,autoReview:'off'})).status).toBe(200);
 expect((await raiseLevel(api,bot.id,{noLimits:true,acknowledgeNoLimits:true})).status).toBe(200);
},120000);
afterAll(async()=>{await fixture?.close();});

// One row per turn kind. `mounted` is what server/venue-post.ts venuePostMounts gives the kind at No limits (the engine env proves it);
// the call must agree with it. Every row's turn runs at No limits (MURAGE_NO_LIMITS from the turn's own policy).
const ROWS=[
 {kind:'owner',mounted:true},    // the owner's own direct turn: posts to the room it names, no picker
 {kind:'routine',mounted:true},  // a routine's own run keeps what venuePostMounts :67-69 gives it
 {kind:'project',mounted:false}, // project role: the project room's own turn (1.0.26: the card start is refused)
 {kind:'card',mounted:false},    // a kept legacy queued card run (1.0.25 store, P04d): project role, never posts cross-room
 {kind:'webhook',mounted:false}, // automation ancestry other than a routine's own run
 {kind:'room',mounted:false},    // a room turn: venue_post is never listed there
] as const;
it.each(ROWS)('H217 venue post at No limits from a $kind turn follows the mount (mounted: $mounted)',async({kind,mounted})=>{
 const marker=`NL_VENUE_CALL_${kind.toUpperCase()}`,text=`Fixture ${kind} venue post`;
 const target=await makeRoom(`Fixture target ${kind}`);
 const home=kind==='project'||kind==='card'||kind==='room'?await makeRoom(`Fixture home ${kind}`,kind==='project'||kind==='card'):target;
 const {dump,threadId}=await start(kind,marker,home);
 try{
  const env=dump.mcpConfig.mcpServers.agents.env;
  expect(env.MURAGE_NO_LIMITS).toBe('1');
  if(kind==='project'||kind==='card')expect(['lead','member']).toContain(env.MURAGE_PROJECT_ROLE);
  if(kind==='card')expect(env.MURAGE_THREAD_ID).not.toBe(home.threadId);
  expect(env.MURAGE_VENUE_POST==='1').toBe(mounted);
  const posted=await api('POST','/api/internal/venue/post',{venueId:target.id,text},{authorization:'Bearer '+env.MURAGE_COMMS_TOKEN});
  expect({status:posted.status,body:posted.body,lines:await roomLines(target,text)}).toEqual(mounted
   ?{status:200,body:expect.objectContaining({posted:true,venueId:target.id}),lines:1}
   :{status:403,body:{error:VENUE_POST_UNAVAILABLE},lines:0});
 }finally{
  if(kind==='project'||kind==='card')await api('POST',`/api/groups/${home.id}/project/control/stop`,{});
  if(kind==='room'||kind==='project')await api('POST',`/api/groups/${home.id}/interrupt`,{});
  await settle(dump,kind==='project'||kind==='card'||kind==='room'?undefined:threadId);
 }
},150000);
