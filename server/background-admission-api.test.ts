import { afterEach,expect,it } from "vitest";
import { existsSync,readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchVerificationServer,type VerificationServer } from "../scripts/control-murage.ts";

let fixture:VerificationServer,headers:Record<string,string>={};
let controller: AbortController;
let starting: Promise<VerificationServer>;
let restarting: Promise<void> | undefined;
const api=async(method:string,path:string,body?:unknown,owner=true)=>{
  const response=await fetch(`${fixture.info.url}${path}`,{method,headers:{"content-type":"application/json",...(owner?headers:{})},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,body:await response.json() as any};
};
async function start(freshInstall=false){
  controller = new AbortController();
  const { signal } = controller;
  starting=launchVerificationServer(process.env,signal,{freshInstall,instrumentationSource:`await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs",import.meta.url).href)});const path=await import('node:path');process.env.FAKE_CLAUDE_MODE='slow';process.env.FAKE_CLAUDE_REPLY_GATE=path.join(process.env.MURAGE_DATA_DIR,'release-reply');`});
  fixture = await starting;
  const proof=await api("GET","/api/desktop-secret",undefined,false);
  signal.throwIfAborted();
  headers={"x-murage-surface":"desktop","x-murage-surface-secret":proof.body.secret};
}
function restart() {
  restarting = fixture.restart();
  return restarting;
}
afterEach(async () => {
  controller?.abort();
  await restarting?.catch(() => undefined);
  restarting = undefined;
  await (await starting?.catch(() => undefined))?.close();
});
it("pauses automatic admission through the real owner API while manual work remains available",async()=>{
  await start();
  expect((await api("GET","/api/automation-admission",undefined,false)).status).toBe(404);
  expect((await api("POST","/api/automation-admission",{paused:true},false)).status).toBe(404);
  expect((await api("POST","/api/automation-admission",{paused:"yes"}))).toMatchObject({status:400});
  expect((await api("POST","/api/automation-admission",{paused:true}))).toMatchObject({status:200,body:{paused:true}});
  expect((await api("GET","/api/automation-admission")).body.paused).toBe(true);
  const bot=(await api("POST","/api/bots",{name:"Paused automation fixture"})).body.bot;
  await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
  // Past-due once schedules are explicitly supported by initialOccurrence.
  // runNow invokes tick, so this exercises the paused schedule callback now.
  const created=await api("POST","/api/routines",{botId:bot.id,name:"Paused schedule",prompt:"Offline fixture manual and scheduled work",schedule:{type:"once",at:Date.now()-1000},runNow:true});
  expect(created.status).toBe(201);const routine=created.body.routine;
  const manual=await api("POST",`/api/routines/${routine.id}/run`,{});expect(manual.status).toBe(201);
  const runs=async()=>(await api("GET","/api/routines")).body.runs.filter((run:any)=>run.routineId===routine.id);
  await expect.poll(()=>existsSync(fixture.fixtureDumpPath),{timeout:10000}).toBe(true);
  const pid=JSON.parse(readFileSync(fixture.fixtureDumpPath,"utf8")).pid;
  expect((await api("PUT","/api/config",{automationsPaused:true})).status).toBe(200);
  expect(()=>process.kill(pid,0)).not.toThrow();expect((await runs()).find((run:any)=>run.id===manual.body.run.id)?.status).toBe("running");
  writeFileSync(join(fixture.info.dataDir,"release-reply"),"release only this fixture");
  await expect.poll(async()=>(await runs()).find((run:any)=>run.id===manual.body.run.id)?.status,{timeout:10000}).toBe("completed");
  expect(await runs()).toHaveLength(1);expect((await runs())[0].triggerSource).toBe("manual");
  expect((await api("POST","/api/automation-admission",{paused:false}))).toMatchObject({status:200,body:{paused:false}});
  await expect.poll(async()=>(await runs()).find((run:any)=>run.triggerSource==="schedule")?.status,{timeout:75000}).toBe("completed");
  expect(await runs()).toHaveLength(2);
},120000);

it("A2 desktop distinguishes a first enable from routines present at restart",async()=>{
  await start();
  const bot=(await api("POST","/api/bots",{name:"Startup fixture"})).body.bot;
  const created=await api("POST","/api/routines",{botId:bot.id,name:"Future",prompt:"Offline fixture",enabled:false,schedule:{type:"once",at:Date.now()+3600000}});
  expect(created.status).toBe(201);
  const disabled=(await api("GET","/api/automation-admission")).body;expect(disabled.startupRoutine).toBe("none");
  expect((await api("PATCH",`/api/routines/${created.body.routine.id}`,{enabled:true})).status).toBe(200);
  const enabled=(await api("GET","/api/automation-admission")).body.startupRoutine;
  await restart();
  headers["x-murage-surface-secret"]=(await api("GET","/api/desktop-secret",undefined,false)).body.secret;
  const existing=(await api("GET","/api/automation-admission")).body.startupRoutine;
  expect([enabled,existing]).toEqual(["enabled","existing"]);
  expect((await api("DELETE",`/api/routines/${created.body.routine.id}`)).status).toBe(200);
  expect((await api("GET","/api/automation-admission")).body.startupRoutine).toBe("none");
  expect(disabled.hasRoutines).toBe(true);
  expect((await api("GET","/api/automation-admission")).body).toMatchObject({freshInstall:false,hasRoutines:false});
},30000);

it("A2 deleting the last enabled routine clears the startup signal without restart",async()=>{
  await start();
  const bot=(await api("POST","/api/bots",{name:"Startup fixture"})).body.bot;
  const create=async()=> (await api("POST","/api/routines",{botId:bot.id,name:"Future",prompt:"Offline fixture",schedule:{type:"once",at:Date.now()+3600000}})).body.routine;
  const first=await create(),last=await create();
  expect((await api("DELETE",`/api/routines/${first.id}`)).status).toBe(200);
  expect((await api("GET","/api/automation-admission")).body.startupRoutine).toBe("enabled");
  expect((await api("DELETE",`/api/routines/${last.id}`)).status).toBe(200);
  expect((await api("GET","/api/automation-admission")).body.startupRoutine).toBe("none");
},30000);

it("A2 only the first boot of a fresh profile reports a new install",async()=>{
  await start(true);
  expect((await api("GET","/api/automation-admission")).body.freshInstall).toBe(true);
  await restart();
  headers["x-murage-surface-secret"]=(await api("GET","/api/desktop-secret",undefined,false)).body.secret;
  expect((await api("GET","/api/automation-admission")).body.freshInstall).toBe(false);
},30000);

const working=async()=>(await api("GET","/api/automation-admission")).body.working;
/** One chat turn whose fake engine is running; its pid. */
async function runningTurn(){
  const bot=(await api("POST","/api/bots",{name:"Awake fixture"})).body.bot;
  await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
  expect(await working()).toBe(false);
  expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId:bot.threadId,text:"Offline fixture work"})).status).toBeLessThan(300);
  await expect.poll(()=>existsSync(fixture.fixtureDumpPath),{timeout:10000}).toBe(true);
  expect(await working()).toBe(true);
  return {bot,pid:JSON.parse(readFileSync(fixture.fixtureDumpPath,"utf8")).pid as number};
}
it.each(["finish","Stop","engine crash"] as const)("F29 reports bots at work only until the %s",async(end)=>{
  await start();
  const {bot,pid}=await runningTurn();
  if(end==="finish")writeFileSync(join(fixture.info.dataDir,"release-reply"),"release only this fixture");
  else if(end==="Stop")expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.threadId})).status).toBeLessThan(300);
  else process.kill(pid,"SIGKILL");
  await expect.poll(working,{timeout:20000}).toBe(false);
},60000);
it("F29 reports a routine at work, and its end",async()=>{
  await start();
  const bot=(await api("POST","/api/bots",{name:"Awake routine fixture"})).body.bot;
  await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
  const routine=(await api("POST","/api/routines",{botId:bot.id,name:"Awake",prompt:"Offline fixture",enabled:false,schedule:{type:"once",at:Date.now()+3600000}})).body.routine;
  expect(await working()).toBe(false);
  expect((await api("POST",`/api/routines/${routine.id}/run`,{})).status).toBe(201);
  await expect.poll(working,{timeout:10000}).toBe(true);
  await expect.poll(()=>existsSync(fixture.fixtureDumpPath),{timeout:10000}).toBe(true);
  writeFileSync(join(fixture.info.dataDir,"release-reply"),"release only this fixture");
  await expect.poll(working,{timeout:20000}).toBe(false);
},60000);
it("F29 reports a team job at work, and its end",async()=>{
  await start();
  const ids:string[]=[];
  for(const name of ["Awake one","Awake two"]){
    const bot=(await api("POST","/api/bots",{name})).body.bot;ids.push(bot.id);
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
  }
  const made=await api("POST","/api/groups",{name:"Awake team",memberIds:ids,setup:{bulletin:"",defaultResponder:{kind:"member",botId:ids[0]}}});expect(made.status,JSON.stringify(made.body)).toBe(201);
  expect(await working()).toBe(false);
  const sent=await api("POST",`/api/groups/${made.body.group.id}/messages`,{text:"Offline fixture team work"});expect(sent.status,JSON.stringify(sent.body)).toBeLessThan(300);
  await expect.poll(()=>existsSync(fixture.fixtureDumpPath),{timeout:10000}).toBe(true);
  expect(await working()).toBe(true);
  writeFileSync(join(fixture.info.dataDir,"release-reply"),"release only this fixture");
  await expect.poll(working,{timeout:20000}).toBe(false);
},60000);
