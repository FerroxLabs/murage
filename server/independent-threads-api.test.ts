import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { fixtureFileReceipt } from "./testing/fixture-file-receipt.ts";
import { openSse } from "./testing/sse.ts";

const FAKE_ACP=join(dirname(fileURLToPath(import.meta.url)),"testing","fake-acp-cli.ts");
const processAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==="EPERM";}};
let fixture:VerificationServer,headers:Record<string,string>,modelOne:string,modelTwo:string;
const acpFile=(name:string)=>join(fixture.info.dataDir,`close-confirmed-${name}`);
const api=async(method:string,path:string,body?:unknown,owner=true)=>{
  const response=await fetch(`${fixture.info.url}${path}`,{method,headers:{"content-type":"application/json",...(owner?headers:{})},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,body:await response.json() as any};
};
const botState=async(id:string)=>(await api("GET","/api/bots?messages=0")).body.bots.find((bot:any)=>bot.id===id);
const messages=async(threadId:string)=>(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const pending=async(threadId:string)=>(await messages(threadId)).find(message=>message.card?.requestHandle&&!message.card.answered);
const dump=(second=false)=>JSON.parse(readFileSync(second?join(fixture.info.dataDir,"second-dump.json"):fixture.fixtureDumpPath,"utf8"));
beforeAll(async()=>{
  fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:`
      // This fixture CLI has no model host; unknown-host refusal has its own reach tests.
      const { customAcpSupport: localFixtureHost } = await import(${JSON.stringify(new URL("./drivers/acp/custom.ts", import.meta.url).href)}); localFixtureHost.fluxReach = () => "elsewhere";
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.second={...cfg.instances.verification,displayName:'Second isolated account',environment:{FAKE_CLAUDE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'second-dump.json')}};
    cfg.instances.cold={...cfg.instances.verification,environment:{FAKE_CLAUDE_MODE:'slow',FAKE_CLAUDE_START_DELAY_MS:'15000',FAKE_CLAUDE_STARTING_LOG:path.join(process.env.MURAGE_DATA_DIR,'cold-starting.log')}};
    cfg.instances.hang={...cfg.instances.verification,displayName:'Holding fixture account',environment:{...(cfg.instances.verification.environment??{}),FAKE_CLAUDE_MODE:'hang'}};
    const acp=(name)=>path.join(process.env.MURAGE_DATA_DIR,'close-confirmed-'+name);
    const {installCliStopGate}=await import(${JSON.stringify(new URL("./testing/cli-stop-gate.ts",import.meta.url).href)});
    installCliStopGate('working-folder-close-fixture',acp('gate'),acp('host-engine-pid'),acp('pid'));
    cfg.instances.acpStop={driver:'customAcp',displayName:'Close-confirmed ACP fixture',config:{cli:${JSON.stringify(FAKE_ACP)}},environment:{MURAGE_PROCESS_TAG:'working-folder-close-fixture',FAKE_ACP_MODE:'cancel-ack',FAKE_ACP_TERM:'gate',FAKE_ACP_PID_FILE:acp('pid'),FAKE_ACP_TERM_MARK:acp('term'),FAKE_ACP_EXIT_GATE:acp('gate'),FAKE_ACP_RPC_DUMP:acp('rpc')}};
    fs.writeFileSync(file,JSON.stringify(cfg));process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    process.env.FAKE_CLAUDE_PERM_TOOL='Write';
    process.env.FAKE_CLAUDE_PERM_INPUT=JSON.stringify({file_path:path.join(process.env.MURAGE_DATA_DIR,'permission-fixture.txt'),content:'fixture approval'});
    process.env.FAKE_CLAUDE_PERM_ANY_LINE='1';
    // FORGET-TASK-TITLE-WAIT: while its marker file exists, the one-hour "Still waiting" timer fires after 8 s instead
    const hourTimer=globalThis.setTimeout,soon=path.join(process.env.MURAGE_DATA_DIR,'still-waiting-soon');
    const shortTimer=(run,ms,...rest)=>hourTimer(run,typeof ms==='number'&&ms>3500000&&ms<=3600000&&fs.existsSync(soon)?8000:ms,...rest);
    for(const key of Reflect.ownKeys(hourTimer))if(typeof key==='symbol')shortTimer[key]=hourTimer[key];
    globalThis.setTimeout=shortTimer;
  `});
  const proof=await api("GET","/api/desktop-secret",undefined,false);headers={"x-murage-surface":"desktop","x-murage-surface-secret":proof.body.secret};
  const engines=(await api("GET","/api/instances")).body.instances;
  const models=engines.find((engine:any)=>engine.instanceId==="verification").models.options;
  modelOne=models[0].id;modelTwo=models[1]?.id??models[0].id;
},30000);
afterAll(async()=>{await fixture?.close();});
async function create(){
  const created=await api("POST","/api/bots",{name:"Independent threads fixture",modelSelection:{instanceId:"verification",model:modelOne}});
  expect(created.status).toBe(201);const bot=created.body.bot;
  expect((await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false})).status).toBe(200);
  const second=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Second thread"})).body.task;
  expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${second.threadId}`,{modelSelection:{instanceId:"second",model:modelTwo},autoApprove:false})).status).toBe(200);
  return {id:bot.id,first:bot.threadId,second:second.threadId};
}
async function hold(id:string,threadId:string,label:string,second=false){
  expect((await api("POST",`/api/bots/${id}/messages`,{threadId,text:`__fixture_hold_authority__ ${label}`})).status).toBe(202);
  await expect.poll(()=>{try{return JSON.stringify(dump(second).prompt).includes(label);}catch{return false;}},{timeout:30000}).toBe(true);
  return dump(second);
}
it("runs distinct models/accounts concurrently, enforces three, and stops exactly one thread",async()=>{
  const bot=await create();
  const first=await hold(bot.id,bot.first,"first-independent");
  const second=await hold(bot.id,bot.second,"second-independent",true);
  expect(first.pid).not.toBe(second.pid);expect(first.argv).toContain(modelOne);expect(second.argv).toContain(modelTwo);
  const third=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Third"})).body.task;
  expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${third.threadId}`,{modelSelection:{instanceId:"verification",model:modelOne}})).status).toBe(200);
  await hold(bot.id,third.threadId,"third-independent");
  const fourth=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Fourth"})).body.task;
  // three for everything but the owner: an unproven send is refused at the limit...
  expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId:fourth.threadId,text:"fourth must not launch"},false)).status).toBe(409);
  // ...and the owner's own send takes the one reserved slot above it (SPEC-P 7.2 [AMB-6])
  await hold(bot.id,fourth.threadId,"fourth-owner-reserved");
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:fourth.threadId})).status).toBe(200);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{})).status).toBe(409);
  expect((await api("POST",`/api/bots/${bot.id}/messages`,{text:"ambiguous"})).status).toBe(409);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:"wrong-thread"})).status).toBe(404);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first})).status).toBe(200);
  const state=await botState(bot.id);
  expect(state.tasks.find((task:any)=>task.threadId===bot.first).busy).toBe(false);
  expect(state.tasks.find((task:any)=>task.threadId===bot.second).busy).toBe(true);
  expect(state.tasks.find((task:any)=>task.threadId===third.threadId).busy).toBe(true);
  expect((await messages(bot.second)).some(message=>message.text?.includes("second-independent"))).toBe(true);
  for(const threadId of [bot.second,third.threadId])expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId})).status).toBe(200);
},30000);
it("keeps simultaneous approval requests on their owning thread and provider",async()=>{
  const bot=await create();
  const threads=[bot.first,bot.second];
  const result=async(threadId:string)=>(await messages(threadId)).find(row=>row.role==="bot"&&row.text?.startsWith("permission: "));
  const respond=(requestHandle:string,threadId?:string)=>api("POST",`/api/bots/${bot.id}/respond`,{requestHandle,action:"deny",threadId});
  try{
    for(const threadId of threads){
      expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${threadId}`,{autoApprove:false,fullAccess:false})).status).toBe(200);
      expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId,text:`__fixture_permission_tool__ approval-${threadId===bot.first?"first":"second"}`})).status).toBe(202);
      // each engine has its own start; the first request stays open while the second one arrives
      await expect.poll(async()=>Boolean(await pending(threadId)),{timeout:5000}).toBe(true);
    }
    expect([Boolean(await pending(bot.first)),Boolean(await pending(bot.second))]).toEqual([true,true]);
    expect(dump().pid).not.toBe(dump(true).pid);
    expect(JSON.stringify(dump().prompt)).toContain("approval-first");
    expect(JSON.stringify(dump(true).prompt)).toContain("approval-second");
    const handleA=(await pending(bot.first)).card.requestHandle,handleB=(await pending(bot.second)).card.requestHandle;
    expect((await respond(handleA)).status).toBe(409);
    expect(await respond(handleB,bot.first)).toMatchObject({status:409,body:{error:"request_unavailable"}});
    expect((await respond(handleA,bot.first)).status).toBe(200);
    await expect.poll(async()=>(await result(bot.first))?.text).toBe("permission: denied");
    expect(await result(bot.second)).toBeUndefined();
    expect((await pending(bot.second))?.card.requestHandle).toBe(handleB);
  }finally{
    for(const threadId of threads)await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId});
  }
},30000);
const taskState=async(botId:string,threadId:string)=>(await botState(botId)).tasks.find((task:any)=>task.threadId===threadId);
it("waits for a competing working folder, keeps the message, and runs when the holder releases",async()=>{
  const bot=await create(),cwd=join(fixture.info.dataDir,"shared-project");mkdirSync(cwd);
  for(const threadId of [bot.first,bot.second])expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${threadId}`,{cwd})).status).toBe(200);
  await hold(bot.id,bot.first,"workspace-first");rmSync(join(fixture.info.dataDir,"second-dump.json"),{force:true});
  const holderTitle=(await taskState(bot.id,bot.first)).title;
  expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId:bot.second,text:"__fixture_hold_authority__ workspace-waiter"})).status).toBe(202);
  // Barrier: the server publishes the waiting marker only once the waiter is queued.
  await expect.poll(async()=>(await taskState(bot.id,bot.second)).waitingFor,{timeout:5000}).toMatchObject({resource:"working-folder",holderTitle,position:1});
  const waiting=await taskState(bot.id,bot.second);
  expect(waiting).toMatchObject({busy:true,activity:"working"});
  expect((await messages(bot.second)).some(message=>message.role==="user"&&message.text?.includes("workspace-waiter"))).toBe(true);
  expect((await messages(bot.second)).some(message=>message.tool?.ok===false)).toBe(false);
  expect(existsSync(join(fixture.info.dataDir,"second-dump.json"))).toBe(false);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first})).status).toBe(200);
  await expect.poll(()=>{try{return JSON.stringify(dump(true).prompt).includes("workspace-waiter");}catch{return false;}},{timeout:10000}).toBe(true);
  const running=await taskState(bot.id,bot.second);
  expect(running.busy).toBe(true);expect(running.waitingFor).toBeUndefined();
  expect((await messages(bot.second)).some(message=>message.tool?.name?.includes("Another thread is using"))).toBe(false);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.second})).status).toBe(200);
},30000);
it("stops a waiting thread cleanly without starting it or taking the folder",async()=>{
  const bot=await create(),cwd=join(fixture.info.dataDir,"stop-waiting-project");mkdirSync(cwd);
  const third=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Third same folder"})).body.task;
  for(const threadId of [bot.first,bot.second,third.threadId])expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${threadId}`,{cwd,modelSelection:{instanceId:threadId===bot.second?"second":"verification",model:threadId===bot.second?modelTwo:modelOne}})).status).toBe(200);
  await hold(bot.id,bot.first,"stop-waiting-holder");rmSync(join(fixture.info.dataDir,"second-dump.json"),{force:true});
  expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId:bot.second,text:"__fixture_hold_authority__ stopped-while-waiting"})).status).toBe(202);
  await expect.poll(async()=>(await taskState(bot.id,bot.second)).waitingFor?.resource,{timeout:5000}).toBe("working-folder");
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.second})).status).toBe(200);
  await expect.poll(async()=>(await taskState(bot.id,bot.second)).busy,{timeout:5000}).toBe(false);
  const stopped=await taskState(bot.id,bot.second);
  expect(stopped.waitingFor).toBeUndefined();expect(stopped.activity).toBe("idle");
  expect((await messages(bot.second)).filter(message=>message.tool?.ok===false)).toEqual([]);
  expect((await taskState(bot.id,bot.first)).busy).toBe(true);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first})).status).toBe(200);
  // Barrier: a fresh thread on the same folder starts at once, so the stopped
  // waiter neither leaked a claim nor took the folder when the holder left.
  await hold(bot.id,third.threadId,"after-stopped-waiter");
  expect(existsSync(join(fixture.info.dataDir,"second-dump.json"))).toBe(false);
  expect((await taskState(bot.id,bot.second)).busy).toBe(false);
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:third.threadId})).status).toBe(200);
},30000);
it("a routine run that needs a busy working folder waits and then runs instead of failing",async()=>{
  const holder=await create(),cwd=join(fixture.info.dataDir,"routine-shared-project");mkdirSync(cwd);
  expect((await api("PATCH",`/api/bots/${holder.id}/tasks/${holder.first}`,{cwd})).status).toBe(200);
  await hold(holder.id,holder.first,"routine-folder-holder");rmSync(join(fixture.info.dataDir,"second-dump.json"),{force:true});
  const routineBot=(await api("POST","/api/bots",{name:"Routine waiter fixture",modelSelection:{instanceId:"second",model:modelTwo}})).body.bot;
  expect((await api("PATCH",`/api/bots/${routineBot.id}`,{computer:"off",browser:false,composio:false,cwd})).status).toBe(200);
  const routine=(await api("POST","/api/routines",{name:"Routine waiter",prompt:"routine-waiter-prompt",botId:routineBot.id,schedule:{type:"interval",everyMinutes:60,anchorAt:Date.now()+3_600_000},enabled:false})).body.routine;
  expect(routine?.id).toBeTruthy();
  try {
    expect((await api("POST",`/api/routines/${routine.id}/run`)).status).toBe(201);
    const routineTask=async()=>(await botState(routineBot.id)).tasks.find((task:any)=>task.title==="Routine waiter");
    await expect.poll(async()=>(await routineTask())?.waitingFor?.resource,{timeout:10000}).toBe("working-folder");
    expect(existsSync(join(fixture.info.dataDir,"second-dump.json"))).toBe(false);
    expect((await messages((await routineTask()).threadId)).some(message=>message.tool?.ok===false)).toBe(false);
    expect((await api("POST",`/api/bots/${holder.id}/interrupt`,{threadId:holder.first})).status).toBe(200);
    await expect.poll(()=>{try{return JSON.stringify(dump(true).prompt).includes("routine-waiter-prompt");}catch{return false;}},{timeout:10000}).toBe(true);
    await expect.poll(async()=>(await routineTask()).busy,{timeout:10000}).toBe(false);
    expect((await messages((await routineTask()).threadId)).some(message=>message.tool?.name?.includes("Another thread is using"))).toBe(false);
  } finally { await api("DELETE",`/api/routines/${routine.id}`); }
},30000);
// ── routines use a free thread slot instead of waiting for an idle bot ──
const dumped=(label:string)=>[false,true].some(second=>{try{return JSON.stringify(dump(second).prompt).includes(label);}catch{return false;}});
const routineRun=async(runId:string)=>(await api("GET","/api/routines")).body.runs.find((run:any)=>run.id===runId);
async function routineOn(botId:string,name:string,prompt:string){
  const routine=(await api("POST","/api/routines",{name,prompt,botId,schedule:{type:"interval",everyMinutes:60,anchorAt:Date.now()+3_600_000},enabled:false})).body.routine;
  expect(routine?.id).toBeTruthy();
  const started=await api("POST",`/api/routines/${routine.id}/run`);expect(started.status).toBe(201);
  const task=async()=>(await botState(botId)).tasks.find((item:any)=>item.title===name);
  return {routine,runId:started.body.run.id as string,task};
}
it("starts a due routine in a free thread slot while another thread on its bot is working",async()=>{
  const bot=await create();
  await hold(bot.id,bot.first,"slot-chat-holder");
  const {routine,runId,task}=await routineOn(bot.id,"Free slot routine","__fixture_hold_authority__ free-slot-routine");
  try{
    await expect.poll(()=>dumped("free-slot-routine"),{timeout:10000}).toBe(true);
    expect((await task())).toMatchObject({busy:true});expect((await task()).waitingFor).toBeUndefined();
    expect((await routineRun(runId)).status).toBe("running");
    expect((await taskState(bot.id,bot.first)).busy).toBe(true);
  }finally{
    await api("POST",`/api/routine-runs/${runId}/cancel`);await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first});
    await api("DELETE",`/api/routines/${routine.id}`);
  }
},30000);
// H60 (sticky follow-ups, slot half): the owner's own message never waits behind bot work. Three routine runs hold
// all three threads of the bot; the owner's send is accepted and reaches the engine while all three still run.
it("starts the owner's own message at once while routine runs hold all three threads of its bot",async()=>{
  const bot=await create();
  const runs:{routine:any,runId:string}[]=[];
  try{
    for(const n of [1,2,3]){
      const {routine,runId}=await routineOn(bot.id,`Busy routine ${n}`,`__fixture_hold_authority__ dsh-busy-routine-${n}`);
      runs.push({routine,runId});
      await expect.poll(()=>dumped(`dsh-busy-routine-${n}`),{timeout:15000}).toBe(true);
    }
    for(const {runId} of runs)expect((await routineRun(runId)).status).toBe("running");
    const sent=await api("POST",`/api/bots/${bot.id}/messages`,{threadId:bot.first,text:"dsh-owner-now"});
    expect(sent.status).toBe(202);
    await expect.poll(()=>dumped("dsh-owner-now"),{timeout:10000}).toBe(true);
    expect((await taskState(bot.id,bot.first)).waitingFor).toBeUndefined();
    for(const {runId} of runs)expect((await routineRun(runId)).status).toBe("running");
  }finally{
    await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first});
    for(const {routine,runId} of runs){await api("POST",`/api/routine-runs/${runId}/cancel`);await api("DELETE",`/api/routines/${routine.id}`);}
  }
},60000);
// H60 W-S2: the install-wide automatic-run cap (routines.ts automatic cap, index.ts maxConcurrentAutomaticRuns) is for
// webhook/schedule runs only. Webhook deliveries on separate bots (a holding engine: a webhook prompt ends in its fenced
// event, so the last-line hold marker cannot fire) fill it until one more is held queued; the owner's own
// send on a free thread of a cap-holding bot is still accepted and reaches the engine, and the cap stays full around it.
it("starts the owner's own message at once while webhook runs fill the install-wide automatic cap",async()=>{
  const hooks:string[]=[],started:{botId:string,runId:string}[]=[];let held:{runId:string}|undefined,owner:{botId:string,threadId:string}|undefined;
  try{
    for(let n=1;n<=17&&!held;n++){
      const bot=(await api("POST","/api/bots",{name:`Cap fixture ${n}`,modelSelection:{instanceId:"hang",model:modelOne}})).body.bot;
      expect((await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false})).status).toBe(200);
      const hook=(await api("POST","/api/webhooks",{name:`Cap hook ${n}`,prompt:`__fixture_hold_authority__ dsh-cap-${n}`,botId:bot.id,runOn:"ember"})).body.webhook;
      expect(hook?.id).toBeTruthy();hooks.push(hook.id);
      const fired=await api("POST",`/api/webhooks/${hook.id}/test`);expect(fired.status).toBe(202);
      const runId=fired.body.runId as string;
      const ran=await expect.poll(()=>dumped(`dsh-cap-${n}`),{timeout:8000}).toBe(true).then(()=>true,()=>false);
      if(ran){expect((await routineRun(runId))).toMatchObject({status:"running",triggerSource:"webhook"});started.push({botId:bot.id,runId});}
      else held={runId};
    }
    // the cap is full: every earlier webhook run still runs and the last delivery, alone on its own idle bot, is held
    expect(held).toBeDefined();expect(started.length).toBe(Math.max(2,Math.min(8,Math.floor(availableParallelism()/2))));
    expect((await routineRun(held!.runId))).toMatchObject({status:"queued",triggerSource:"webhook"});
    const target=started[0]!.botId;
    const free=(await api("POST",`/api/bots/${target}/tasks`,{title:"Owner thread"})).body.task;owner={botId:target,threadId:free.threadId};
    const sent=await api("POST",`/api/bots/${target}/messages`,{threadId:free.threadId,text:"dsh-owner-over-cap"});
    expect(sent.status).toBe(202);
    await expect.poll(()=>dumped("dsh-owner-over-cap"),{timeout:10000}).toBe(true);
    expect((await taskState(target,free.threadId)).waitingFor).toBeUndefined();
    for(const {runId} of started)expect((await routineRun(runId)).status).toBe("running");
    expect((await routineRun(held!.runId)).status).toBe("queued");
  }finally{
    if(owner)await api("POST",`/api/bots/${owner.botId}/interrupt`,{threadId:owner.threadId});
    for(const {runId} of [...started,...(held?[held]:[])])await api("POST",`/api/routine-runs/${runId}/cancel`);
    for(const id of hooks)await api("DELETE",`/api/webhooks/${id}`);
  }
},180000);
it.each(["calendar", "chat", "room"])("one private Stop outcome for the %s", async target => {
  const bot = await create();
  const text = "__fixture_hold_authority__ garden-instructions-" + target;
  let path = `/api/bots/${bot.id}/interrupt`, body: { threadId?: string } = { threadId: bot.first };
  if (target === "calendar") {
    const { runId } = await routineOn(bot.id, "Garden details", text);
    path = `/api/routine-runs/${runId}/cancel`;
    body = {};
  } else if (target === "room") {
    const { group } = (await api("POST", "/api/groups", { name: "Garden details", memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
    path = `/api/groups/${group.id}/interrupt`;
    body = { threadId: group.threadId };
    expect((await api("POST", `/api/groups/${group.id}/messages`, { ...body, text })).status).toBe(202);
  } else await hold(bot.id, bot.first, text);
  await expect.poll(() => dumped("garden-instructions-" + target), { timeout: 10000 }).toBe(true);
  const log = () => readFileSync(fixture.info.logPath, "utf8");
  const from = log().length;
  expect((await api("POST", path, body)).status).toBe(200);
  const lines = () => log().slice(from).split("\n").filter(line => line.includes("[stop]"));
  await expect.poll(lines).toHaveLength(1);
  expect(lines()[0]).toContain("result=ok");
  expect(lines()[0]).not.toMatch(/garden/i);
}, 30000);

it("Stop All cancels a waiting chat with its stop line before the folder opens", async () => {
  const bot = await create(), cwd = join(fixture.info.dataDir, "shared-garden");
  mkdirSync(cwd);
  for (const id of [bot.first, bot.second]) expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${id}`, { cwd })).status).toBe(200);
  await hold(bot.id, bot.first, "working on the garden");
  const text = "waiting for the garden";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.second, text })).status).toBe(202);
  await expect.poll(async () => (await taskState(bot.id, bot.second)).waitingFor?.resource).toBe("working-folder");
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { all: true })).status).toBe(200);
  await expect.poll(async () => (await taskState(bot.id, bot.second)).busy).toBe(false);
  expect((await messages(bot.second)).filter(row => row.tool?.name === "Stopped by you")).toHaveLength(1);
  expect(dumped(text)).toBe(false);
}, 30000);

it("Stop All cancels a routine waiting for a thread slot", async () => {
  const bot = await create();
  const third = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Third slot" })).body.task;
  for (const id of [bot.first, bot.second, third.threadId]) await hold(bot.id, id, "working-" + id, id === bot.second);
  const text = "routine waiting for the garden";
  const { task, runId } = await routineOn(bot.id, "Garden routine", text);
  await expect.poll(async () => (await task())?.waitingFor?.resource, { timeout: 10000 }).toBe("thread-slot");
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { all: true })).status).toBe(200);
  expect((await routineRun(runId)).status).toBe("cancelled");
  expect(dumped(text)).toBe(false);
}, 90000);

it.each(["working-folder", "thread-slot"])("a failed Stop while waiting for a %s frees the chat before the holder leaves", async resource => {
  const bot = await create();
  const holders = [bot.first];
  const label = "waiting for " + resource;
  let threadId = bot.second;
  if (resource === "working-folder") {
    const cwd = join(fixture.info.dataDir, "locked-wait");
    mkdirSync(cwd);
    for (const id of [bot.first, bot.second]) expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${id}`, { cwd })).status).toBe(200);
  } else {
    const third = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Third slot" })).body.task;
    holders.push(bot.second, third.threadId);
  }
  try {
    for (const id of holders) await hold(bot.id, id, "holder-" + id, id === bot.second);
    if (resource === "working-folder") {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: label })).status).toBe(202);
    } else {
      const { task } = await routineOn(bot.id, "Waiting routine", label);
      await expect.poll(task, { timeout: 10000 }).toBeDefined();
      threadId = (await task()).threadId;
    }
    const state = () => taskState(bot.id, threadId);
    await expect.poll(async () => (await state()).waitingFor?.resource, { timeout: 10000 }).toBe(resource);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId })).status).toBe(503);
    } finally { db.close(); }
    await expect.poll(async () => (await state()).busy, { timeout: 5000 }).toBe(false);
    expect((await state()).waitingFor).toBeUndefined();
    expect((await taskState(bot.id, bot.first)).busy).toBe(true);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.first })).status).toBe(200);
    await expect.poll(async () => (await state()).busy, { timeout: 15000 }).toBe(false);
    expect(dumped(label)).toBe(false);
  } finally {
    for (const threadId of holders) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
  }
}, 90000);

it("queues a routine visibly for a free slot while three threads run, then runs it with its record and notification",async()=>{
  const bot=await create();
  expect((await api("PATCH",`/api/bots/${bot.id}`,{notifications:true})).status).toBe(200);
  const third=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Third slot"})).body.task;
  expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${third.threadId}`,{modelSelection:{instanceId:"verification",model:modelOne}})).status).toBe(200);
  await hold(bot.id,bot.first,"full-first");await hold(bot.id,bot.second,"full-second",true);await hold(bot.id,third.threadId,"full-third");
  const stream=await openSse(`${fixture.info.url}/api/events`);
  const {routine,runId,task}=await routineOn(bot.id,"Slot waiter routine","slot-waiter-routine-prompt");
  try{
    await stream.until(frame=>frame.kind==="hello");
    // Barrier: the waiting marker is published once the routine's turn is queued for a slot.
    await expect.poll(async()=>(await task())?.waitingFor,{timeout:10000}).toEqual({resource:"thread-slot"});
    expect(await task()).toMatchObject({busy:true,activity:"working"});
    expect(dumped("slot-waiter-routine-prompt")).toBe(false);
    expect((await messages((await task()).threadId)).some(message=>message.tool?.ok===false)).toBe(false);
    // A waiting routine holds its place: an unproven send cannot take the next slot ahead of it.
    // The owner's own send is the one exception (owner first, SPEC-P 7.2 [AMB-6]).
    const fifth=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Fifth"})).body.task;
    expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId:fifth.threadId,text:"must not jump the queue"},false)).status).toBe(409);
    expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first})).status).toBe(200);
    await expect.poll(async()=>(await routineRun(runId))?.status,{timeout:10000}).toBe("completed");
    expect(dumped("slot-waiter-routine-prompt")).toBe(true);
    const run=await routineRun(runId);
    expect(run).toMatchObject({threadId:(await task()).threadId});expect(run.finishedAt).toBeGreaterThanOrEqual(run.startedAt);expect(run.error).toBeUndefined();
    expect((await task()).waitingFor).toBeUndefined();
    const done=await stream.until(frame=>frame.kind==="notify"&&frame.notification?.botId===bot.id&&frame.notification.kind==="done",10000);
    expect(done.notification.threadId).toBe((await task()).threadId);
    expect(stream.frames.some(frame=>frame.kind==="notify"&&frame.notification?.kind==="routine-failed"&&frame.notification.botId===bot.id)).toBe(false);
  }finally{
    stream.close();
    for(const threadId of [bot.first,bot.second,third.threadId])await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId});
    await api("DELETE",`/api/routines/${routine.id}`);
  }
},40000);
it("delivers the approval card of a routine that waited for a slot to its own thread and the owner",async()=>{
  const bot=await create();
  expect((await api("PATCH",`/api/bots/${bot.id}`,{notifications:true,settingsScope:"defaults",autoApprove:false,fullAccess:false})).status).toBe(200);
  const third=(await api("POST",`/api/bots/${bot.id}/tasks`,{title:"Third approval slot"})).body.task;
  expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${third.threadId}`,{modelSelection:{instanceId:"verification",model:modelOne}})).status).toBe(200);
  await hold(bot.id,bot.first,"approval-slot-first");await hold(bot.id,bot.second,"approval-slot-second",true);await hold(bot.id,third.threadId,"approval-slot-third");
  const stream=await openSse(`${fixture.info.url}/api/events`);
  const {routine,runId,task}=await routineOn(bot.id,"Approval slot routine","__fixture_permission_tool__ approval-slot-routine");
  try{
    await stream.until(frame=>frame.kind==="hello");
    await expect.poll(async()=>(await task())?.waitingFor?.resource,{timeout:10000}).toBe("thread-slot");
    expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:third.threadId})).status).toBe(200);
    await expect.poll(()=>dumped("approval-slot-routine"),{timeout:10000}).toBe(true);
    const routineThread=(await task()).threadId;
    const approval=()=>stream.frames.find(frame=>frame.kind==="notify"&&frame.notification?.kind==="approval"&&frame.notification.botId===bot.id);
    await expect.poll(approval,{timeout:10000}).toMatchObject({notification:{threadId:routineThread}});
    const frame=approval();
    const card=await pending(routineThread);
    expect(card?.id).toBe(frame.notification.messageId);
    expect(card?.card.requestHandle).toBe(`p.${frame.notification.messageId}`);
    const db=new DatabaseSync(join(fixture.info.dataDir,"messages.db"),{readOnly:true});
    try{
      const records=db.prepare("SELECT request_id FROM approval_records WHERE thread_id=? AND chat_message_id=?").all(routineThread,card.id);
      expect(records).toHaveLength(1);
      expect(records[0].request_id).toBe(frame.notification.requestId);
    }finally{db.close();}
    await expect.poll(async()=>(await routineRun(runId))?.status,{timeout:5000}).toBe("waiting");
    for(const threadId of [bot.first,bot.second])expect((await messages(threadId)).some(message=>message.card?.requestHandle===card.card.requestHandle)).toBe(false);
  }finally{
    stream.close();
    await api("POST",`/api/routine-runs/${runId}/cancel`);
    for(const threadId of [bot.first,bot.second])await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId});
    await api("DELETE",`/api/routines/${routine.id}`);
  }
},40000);
it("stops only the routine turn whose thread was stopped when several routines share a bot",async()=>{
  const bot=await create();
  await hold(bot.id,bot.first,"stop-chat-holder");
  const one=await routineOn(bot.id,"Stop routine one","__fixture_hold_authority__ stop-routine-one");
  await expect.poll(()=>dumped("stop-routine-one"),{timeout:10000}).toBe(true);
  const two=await routineOn(bot.id,"Stop routine two","__fixture_hold_authority__ stop-routine-two");
  try{
    await expect.poll(()=>dumped("stop-routine-two"),{timeout:10000}).toBe(true);
    const oneThread=(await one.task()).threadId,twoThread=(await two.task()).threadId;
    // The newer routine: an older active routine on the same bot must not capture this Stop.
    expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:twoThread})).status).toBe(200);
    await expect.poll(async()=>(await routineRun(two.runId))?.status,{timeout:10000}).toBe("cancelled");
    await expect.poll(async()=>(await taskState(bot.id,twoThread)).busy,{timeout:10000}).toBe(false);
    expect((await routineRun(one.runId)).status).toBe("running");
    expect((await taskState(bot.id,oneThread)).busy).toBe(true);
    expect((await taskState(bot.id,bot.first)).busy).toBe(true);
    expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:oneThread})).status).toBe(200);
    await expect.poll(async()=>(await routineRun(one.runId))?.status,{timeout:10000}).toBe("cancelled");
    expect((await taskState(bot.id,bot.first)).busy).toBe(true);
  }finally{
    for(const run of [one,two])await api("POST",`/api/routine-runs/${run.runId}/cancel`);
    await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first});
    for(const run of [one,two])await api("DELETE",`/api/routines/${run.routine.id}`);
  }
},40000);
it("keeps a stopped ACP thread's working folder until its engine process has closed",async()=>{
  const created=(await api("POST","/api/bots",{name:"Close-confirmed stop fixture",modelSelection:{instanceId:"verification",model:modelOne}})).body.bot;
  expect((await api("PATCH",`/api/bots/${created.id}`,{computer:"off",browser:false,composio:false})).status).toBe(200);
  const shared=acpFile("project"),unrelated=acpFile("unrelated");mkdirSync(shared);mkdirSync(unrelated);
  const acpThread=created.threadId;
  expect((await api("PATCH",`/api/bots/${created.id}/tasks/${acpThread}`,{modelSelection:{instanceId:"acpStop",model:"agent-default"},cwd:shared})).status).toBe(200);
  const waiting=(await api("POST",`/api/bots/${created.id}/tasks`,{title:"Same folder"})).body.task;
  const sibling=(await api("POST",`/api/bots/${created.id}/tasks`,{title:"Unrelated folder"})).body.task;
  expect((await api("PATCH",`/api/bots/${created.id}/tasks/${waiting.threadId}`,{cwd:shared,modelSelection:{instanceId:"verification",model:modelOne}})).status).toBe(200);
  expect((await api("PATCH",`/api/bots/${created.id}/tasks/${sibling.threadId}`,{cwd:unrelated,modelSelection:{instanceId:"verification",model:modelOne}})).status).toBe(200);
  expect((await api("POST",`/api/bots/${created.id}/messages`,{threadId:acpThread,text:"close-confirmed fixture"})).status).toBe(202);
  await expect.poll(()=>{try{return readFileSync(acpFile("rpc"),"utf8").includes("session/prompt");}catch{return false;}},{timeout:10000}).toBe(true);
  let pid=Number(readFileSync(acpFile("pid"),"utf8"));
  await hold(created.id,sibling.threadId,"close-confirmed-unrelated");
  const waitingFor=async()=> (await botState(created.id)).tasks.find((task:any)=>task.threadId===waiting.threadId).waitingFor?.resource;
  if(process.platform!=="win32"){
    expect((await api("POST",`/api/bots/${created.id}/messages`,{threadId:waiting.threadId,text:"__fixture_hold_authority__ close-confirmed-replacement"})).status).toBe(202);
    await expect.poll(waitingFor,{timeout:5000}).toBe("working-folder");
  }
  // An earlier process of this engine, ended before the chat began, leaves the same marks: only those of this Stop count.
  for(const name of ["term","host-engine-pid"])rmSync(acpFile(name),{force:true});
  const stopping=api("POST",`/api/bots/${created.id}/interrupt`,{threadId:acpThread});
  if(process.platform!=="win32"){
    // The engine holds TERM on Linux and macOS. Its marker confirms delivery;
    // Linux's separate host PID identifies the engine outside its namespace.
    // Windows taskkill /F cannot stage this window.
    try {
      if(process.platform==="linux"){
        const [, hostPid] = await Promise.all([
          fixtureFileReceipt(acpFile("term"), text => /^\d+$/.test(text)),
          fixtureFileReceipt(acpFile("host-engine-pid"), text => /^\d+$/.test(text)),
        ]);
        pid = Number(hostPid);
      } else await fixtureFileReceipt(acpFile("term"), text => /^\d+$/.test(text));
      expect(Number.isInteger(pid)&&pid>1&&pid<=0x7fffffff).toBe(true);
      expect(processAlive(pid)).toBe(true);
      expect(await waitingFor()).toBe("working-folder");
      expect(JSON.stringify(dump().prompt)).not.toContain("close-confirmed-replacement");
    } finally { writeFileSync(acpFile("gate"),""); }
  }
  expect((await stopping).status).toBe(200);
  expect(processAlive(pid)).toBe(false);
  if(process.platform!=="win32")await expect.poll(()=>{try{return JSON.stringify(dump().prompt).includes("close-confirmed-replacement");}catch{return false;}},{timeout:10000}).toBe(true);
  else await hold(created.id,waiting.threadId,"close-confirmed-replacement");
  expect((await botState(created.id)).tasks.find((task:any)=>task.threadId===sibling.threadId).busy).toBe(true);
  for(const threadId of [waiting.threadId,sibling.threadId])await api("POST",`/api/bots/${created.id}/interrupt`,{threadId});
},30000);
it("routes owner defaults separately and refuses ambiguous legacy multi-thread settings",async()=>{
  const created=(await api("POST","/api/bots",{name:"Defaults fixture",modelSelection:{instanceId:"verification",model:modelOne}})).body.bot;
  // Owner-created bots can start at Full access since F33; establish Ask before editing defaults.
  expect((await api("PATCH",`/api/bots/${created.id}`,{computer:"off",autoApprove:false,fullAccess:false})).status).toBe(200);
  expect((await api("PATCH",`/api/bots/${created.id}`,{settingsScope:"defaults",modelSelection:{instanceId:"second",model:modelTwo},autoApprove:true})).status).toBe(200);
  // 1.0.4 K1: chats with no model of their own follow the bot's new default; permissions stay per chat
  expect((await botState(created.id)).tasks[0]).toMatchObject({followsBotModel:true,autoApprove:false});
  const second=(await api("POST",`/api/bots/${created.id}/tasks`,{})).body.task;
  expect(second).toMatchObject({followsBotModel:true,autoApprove:true});
  expect((await api("PATCH",`/api/bots/${created.id}`,{autoApprove:false})).status).toBe(409);
  expect((await api("PATCH",`/api/bots/${created.id}`,{settingsScope:"defaults",autoApprove:false},false)).status).toBe(404);
});

it("a new task follows the bot, not the visible task's pick, through the actual API and dispatch (1.0.4 K1)",async()=>{
  const bot=await create();
  const selection={instanceId:"second",model:modelTwo,effort:"high"};
  expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${bot.second}`,{modelSelection:selection})).status).toBe(200);
  const created=await api("POST",`/api/bots/${bot.id}/tasks`,{});
  expect(created.status).toBe(201);
  expect(created.body.task.modelSelection).toBeUndefined();
  expect(created.body.task.followsBotModel).toBe(true);
  const state=await botState(bot.id);
  expect(state.threadId).toBe(created.body.task.threadId);
  expect(state.tasks.find((task:any)=>task.threadId===bot.second).modelSelection).toEqual(selection);
  const invocation=await hold(bot.id,state.threadId,"inherited-selection");
  expect(invocation.argv).toContain(modelOne);
  expect(invocation.argv).not.toContain("--resume");
  expect((await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:state.threadId})).status).toBe(200);
},30000);


// Four sequential engine launches plus interrupts. A single launch costs 7-8 s on a loaded Windows runner (see the previous test), so 30 s was never enough there.
it("dispatches pinned skill bytes through explicit references and native discovery across owner edits",async()=>{
  const bot=await create(),skillRoot=join(fixture.info.dataDir,"workspaces",bot.id,"skills","pinned-fixture"),stateRoot=join(fixture.info.dataDir,"skill-state",bot.id);
  mkdirSync(skillRoot,{recursive:true});mkdirSync(stateRoot,{recursive:true});
  const edit=(body:string)=>{
    const text=`---\nname: pinned-fixture\ndescription: Verify the pinned fixture\n---\n${body}\n`;
    writeFileSync(join(skillRoot,"SKILL.md"),text);
    writeFileSync(join(stateRoot,"skills.json"),JSON.stringify({"pinned-fixture":{description:"Verify the pinned fixture",enabled:true,source:"fixture:owner",sha256:createHash("sha256").update(text).digest("hex"),importedAt:new Date().toISOString(),warnings:[],skippedFiles:[]}}));
  };
  edit("ORIGINAL PROCEDURE");
  const first=await hold(bot.id,bot.first,"__fixture_procedure_probe__ pin-first");
  expect(first.procedureProbe.explicit).toContain("ORIGINAL PROCEDURE");expect(first.procedureProbe.native).toBe(first.procedureProbe.explicit);
  await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first});
  edit("OWNER REVISED PROCEDURE");
  const continued=await hold(bot.id,bot.first,"__fixture_procedure_probe__ pin-continued");
  expect(continued.procedureProbe.explicit).toContain("ORIGINAL PROCEDURE");expect(continued.procedureProbe.native).toBe(continued.procedureProbe.explicit);
  await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.first});
  const next=await hold(bot.id,bot.second,"__fixture_procedure_probe__ pin-next",true);
  expect(next.procedureProbe.explicit).toContain("OWNER REVISED PROCEDURE");expect(next.procedureProbe.native).toBe(next.procedureProbe.explicit);
  await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.second});
  const custom=join(fixture.info.dataDir,"procedure-custom-project");mkdirSync(custom);writeFileSync(join(custom,"owner.txt"),"untouched");
  const third=(await api("POST",`/api/bots/${bot.id}/tasks`,{})).body.task;
  await api("PATCH",`/api/bots/${bot.id}/tasks/${third.threadId}`,{cwd:custom,modelSelection:{instanceId:"verification",model:modelOne}});
  const customRun=await hold(bot.id,third.threadId,"__fixture_procedure_probe__ pin-custom");
  expect(realpathSync.native(customRun.procedureProbe.cwd)).toBe(realpathSync.native(custom));expect(customRun.procedureProbe.explicit).toContain("OWNER REVISED PROCEDURE");expect(customRun.procedureProbe.native).toBeNull();
  expect(existsSync(join(custom,".agents"))).toBe(false);expect(readFileSync(join(custom,"owner.txt"),"utf8")).toBe("untouched");
  await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:third.threadId});
},120000);
// OPUS d6f2c8793d (index.ts resourceWaitFor): a task waiting for another thread's folder keeps that thread's name (waitingFor.holderTitle),
// shows it live and in replayed frames, and writes it in the one-hour "Still waiting for" line. After the holder's first line is
// forgotten, none of them may show the name that line gave. Rows: the Forget before the line, and the line first (OPUS c462f86530).
it.each(["forget first","line first"] as const)("FORGET-TASK-TITLE-WAIT a task waiting for a thread named from a forgotten first line does not show that name: %s",async order=>{
  const code="V6QP3N",soon=join(fixture.info.dataDir,"still-waiting-soon");
  expect((await api("POST","/api/memory/action",{action:"configure",mode:"active"})).status).toBe(200);
  const bot=await create(),cwd=join(fixture.info.dataDir,`forget-wait-${order.replace(" ","-")}`);mkdirSync(cwd);
  for(const threadId of [bot.first,bot.second])expect((await api("PATCH",`/api/bots/${bot.id}/tasks/${threadId}`,{cwd})).status).toBe(200);
  const stream=await openSse(`${fixture.info.url}/api/events`,headers);
  let cursor:string;
  try{cursor=(stream.frames.find(frame=>frame.kind==="hello")??await stream.until(frame=>frame.kind==="hello")).cursor;}finally{stream.close();}
  try{
    await hold(bot.id,bot.first,code);
    expect((await taskState(bot.id,bot.first)).title,"the holder was named from its first line").toContain(code);
    writeFileSync(soon,"");
    expect((await api("POST",`/api/bots/${bot.id}/messages`,{threadId:bot.second,text:"__fixture_hold_authority__ forget-wait-waiter"})).status).toBe(202);
    await expect.poll(async()=>(await taskState(bot.id,bot.second)).waitingFor?.holderTitle??"",{timeout:5000}).toContain(code);
    // the one-hour line, the hour cut to 8 s by the fixture hook in beforeAll
    const line=async()=>(await messages(bot.second)).filter(message=>message.tool?.name?.startsWith("Still waiting for")).map(message=>String(message.tool.name)).join("|");
    if(order==="line first")await expect.poll(line,{timeout:30000}).not.toBe("");
    const source=(await messages(bot.first)).find(message=>message.role==="user"&&message.text?.includes(code));
    const tasks=(frame:any):any[]=>frame.kind==="bot"&&frame.bot?.id===bot.id?frame.bot.tasks??[]:[];
    const names=(frame:any)=>tasks(frame).flatMap(task=>[String(task.title),String(task.waitingFor?.holderTitle??"")]);
    // ASTRA c462f86530: the frames sent live from the Forget on, not only the state after it
    const live=await openSse(`${fixture.info.url}/api/events`,headers);
    let sent:boolean;
    try{
      await (live.frames.find(frame=>frame.kind==="hello")??live.until(frame=>frame.kind==="hello"));
      const from=live.frames.length;
      expect((await api("POST","/api/memory/action",{action:"forget",kind:"source",id:`message:${bot.first}:${source.id}`})).status).toBe(200);
      await live.until(frame=>tasks(frame).some(task=>task.threadId===bot.first&&task.title==="New task"));
      sent=live.frames.slice(from).some(frame=>names(frame).some(name=>name.includes(code)));
    }finally{live.close();}
    await expect.poll(line,{timeout:30000}).not.toBe("");
    const waiting=await taskState(bot.id,bot.second);
    expect(waiting.waitingFor?.resource,"still waiting").toBe("working-folder");
    const replay=await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(cursor)}`,headers);
    let replayed:boolean;
    try{
      const hello=replay.frames.find(frame=>frame.kind==="hello")??await replay.until(frame=>frame.kind==="hello");
      // the missed frames come from the replay buffer, up to the holder's rename
      expect(hello.resumed,"the desktop resumes from the replay buffer").toBe(true);
      await replay.until(frame=>tasks(frame).some(task=>task.threadId===bot.first&&task.title==="New task"));
      replayed=replay.frames.some(frame=>tasks(frame).some(task=>String(task.waitingFor?.holderTitle??"").includes(code)));
    }finally{replay.close();}
    expect({sent,live:String(waiting.waitingFor?.holderTitle).includes(code),replay:replayed,line:(await line()).includes(code)}).toEqual({sent:false,live:false,replay:false,line:false});
  }finally{
    rmSync(soon,{force:true});
    for(const threadId of [bot.first,bot.second])await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId});
  }
},90000);

/** Engine processes of the slow-start account that are up. The server's dispatch line is written before the process exists: a message or a Stop
 * sent on that line can land while only the turn's tools are starting, where a message waits in line and a Stop is not confirmed at once. */
const coldStarts = () => { const file = join(fixture.info.dataDir, "cold-starting.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0; };

it("Send again after a refused steer uses the desktop Stop chip once", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Meadow", modelSelection: { instanceId: "cold", model: modelOne } })).body.bot;
  const { threadId } = bot, path = `/api/bots/${bot.id}`, sendId = "fixture-meadow-followup", text = "Add the meadow notes";
  const before = coldStarts();
  expect((await api("POST", path + "/messages", { threadId, text: "Start the summary" })).status).toBe(202);
  await expect.poll(coldStarts, { timeout: 30000 }).toBe(before + 1);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    // Refuse the fallback queue write after Stop, before the steer can return to the queue.
    db.exec(`PRAGMA busy_timeout=5000; CREATE TRIGGER refuse_requeue BEFORE UPDATE OF status ON owner_sends
      WHEN OLD.send_id='fixture-meadow-followup' AND OLD.status='dispatched' AND OLD.stopped=1 AND NEW.status='queued'
      BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END`);
    const send = api("POST", path + "/messages", { threadId, text, sendId });
    await expect.poll(() => db.prepare("SELECT status, notice FROM owner_sends WHERE send_id=?").get(sendId))
      .toMatchObject({ status: "dispatched", notice: "notConfirmed" });
    expect((await api("POST", path + "/interrupt", { threadId, queueIds: [] })).status).toBe(200);
    expect(await send).toMatchObject({ status: 202, body: { ok: true, queued: true, held: true, queueId: expect.any(String), threadId } });
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_requeue"); db.close(); }
  const chip = (await api("GET", "/api/bots")).body.pendingSends[threadId].find((item: any) => item.sendId === sendId);
  expect(chip).toMatchObject({ text, state: "refused", stopGen: expect.any(String) });
  const press = { threadId, text, sendId, resend: true, actionId: "fixture-meadow-again", stopGen: chip.stopGen };
  const again = () => api("POST", path + "/messages", press);
  const result = await again();
  expect(result.status, JSON.stringify(result.body)).toBe(202);
  expect((await again()).status).toBe(202);
  await expect.poll(async () => (await messages(threadId)).filter(row => row.text === text).length, { timeout: 30000 }).toBe(1);
  expect((await api("POST", path + "/interrupt", { threadId })).status).toBe(200);
}, 90000);

it("after a crash a steer waiting for engine startup at Stop stays held", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Garden", modelSelection: { instanceId: "cold", model: modelOne } })).body.bot;
  const { threadId } = bot, path = `/api/bots/${bot.id}`, sendId = "fixture-garden-followup";
  const before = coldStarts();
  expect((await api("POST", path + "/messages", { threadId, text: "Start the report" })).status).toBe(202);
  await expect.poll(coldStarts, { timeout: 30000 }).toBe(before + 1);
  const row = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare("SELECT status, notice, stopped FROM owner_sends WHERE send_id=?").get(sendId); }
    finally { db.close(); }
  };
  const send = api("POST", path + "/messages", { threadId, text: "Add the notes", sendId });
  await expect.poll(row).toMatchObject({ status: "dispatched", notice: "notConfirmed" });
  const stop = api("POST", path + "/interrupt", { threadId });
  expect((await send).body.queued).toBe(true);
  expect((await stop).status).toBe(200);
  expect(row()).toMatchObject({ status: "refused", stopped: 1 });
  await waitForExit(fixture.child, { signal: "SIGKILL" });
  await fixture.restart();
  expect(row()).toMatchObject({ status: "refused", stopped: 1 });
  expect((await messages(threadId)).some(row => row.text === "Add the notes")).toBe(false);
}, 90000);
