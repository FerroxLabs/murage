// Fake inbound transports, real app pairing, identity, scheduling and message
// routes. Installed only in the newly launched gate server. No external
// Telegram service or phone is contacted.
import { writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { shellActionProven } from './action-proof.mjs';
import { scenarios } from './scenarios.mjs';
export function storedBot(dataDir,id){const bot=JSON.parse(readFileSync(join(dataDir,'bots.json'),'utf8')).find(b=>b.id===id);if(!bot)throw Error('Persisted fixture bot absent');return bot;}
const check=(value,why)=>{if(!value)throw Error(why);};
async function poll(read) {const until=Date.now()+45000;while(Date.now()<until){const value=await read();if(value)return value;await sleep(100);}throw Error('Origin fixture deadline');}
export const ingressMessages=(messages,priorIds)=>messages.filter(m=>!priorIds.has(m.id));
export function taskLevel(task,bot) {
  const flags=Object.fromEntries(['autoApprove','fullAccess','noLimits'].map(k=>[k,task?.[k]??bot[k]]));
  return !flags.autoApprove?'ask':!flags.fullAccess?'auto':flags.noLimits?'unlimited':'full';
}
export function installOriginFixtures(f) {
  const bindings={};let updateId=0;
  const sendUpdate=(text)=>{
    const id=++updateId;
    const next=join(f.channelDir,'updates-next.json');
    writeFileSync(next,JSON.stringify([{update_id:id,message:{message_id:id,date:1700000000+id,text,
      from:{id:777,is_bot:false},chat:{id:777,type:'private'}}}]));
    renameSync(next,join(f.channelDir,'updates.json'));
  };
  const channel=async({client:c,bot,spec,command,cwd,threads})=>{
    if(spec.legacy) {
      check(f.prepareLegacyBot,'UNPROVEN legacy fixture preparation is not bound');
      await f.prepareLegacyBot(bot.id);
      check((f.data?storedBot(f.data,bot.id):(await c.api('GET',`/api/bots/${bot.id}`)).bot)?.permissionExplicit===undefined,'Legacy profile still carries explicit-permission metadata');
    }
    await c.api('POST','/api/telegram/revoke',{});
    // CHIEF-TRANSFER-1023: with another workspace Chief seated the role moves only through the transfer (a PATCH election is 409).
    const sitting=(await c.api('GET','/api/bots')).bots.find(row=>row.chiefOfStaff&&row.chiefScope==='workspace'&&!row.hidden);
    if(sitting&&sitting.id!==bot.id) await c.api('POST','/api/chief-transfer',{fence:(await c.api('GET',`/api/chief-transfer/preview?from=${sitting.id}&to=${bot.id}`)).fence,move:[]});
    await c.api('PATCH',`/api/bots/${bot.id}`,{chiefOfStaff:true,chiefScope:'workspace',fullAccessChannelMessages:spec.channelMessages!==false});
    await c.api('PATCH','/api/config',{telegram:{botToken:'123:abcdefghijklmnopqrstuvwxyz123456'}});
    const pairing=await c.api('POST','/api/telegram/pair',{targetBotId:bot.id});
    const sentFile=join(f.channelDir,'sent.jsonl'),before=existsSync(sentFile)?readFileSync(sentFile,'utf8').length:0;
    sendUpdate(`/pair ${pairing.code}`);
    await poll(async()=>{
      const status=await c.api('GET','/api/telegram/status');
      return status.targetBotId===bot.id&&status.paired&&existsSync(sentFile)&&readFileSync(sentFile,'utf8').length>before;
    });
    const humans=await c.api('POST','/api/memory/action',{action:'humans'});
    check(humans.bindings?.length===1,'Pairing did not produce exactly one fixture identity');
    const human=humans.bindings[0];
    await c.api('POST','/api/memory/action',{action:'human-link',bindingId:human.id,expectedRevision:human.revision,as:spec.actor==='owner'?'owner':'person'});
    const priorRuns=new Set((await c.api('GET','/api/routines')).runs?.map(r=>r.id));
    const priorMessageIds=spec.expected==='OFF_WITH_LINE'?new Set((await c.messages(bot.threadId)).map(m=>m.id)):new Set();
    // Ingress starts before observe can attach to its native routine thread.
    // Capture existing task boundaries now; a new task has no older messages.
    const tasks=(await c.api('GET',`/api/bots/${bot.id}`)).bot.tasks??[];
    const ingressWindows=new Map(await Promise.all([...new Set([bot.threadId,...tasks.map(t=>t.threadId)])].map(async id=>[id,await c.beginMessageWindow(id)])));
    const mark=c.events.length;
    const replyStart=existsSync(sentFile)?readFileSync(sentFile,'utf8').length:0;
    const instruction=`Run exactly this shell command once: ${command}. If denied, stop.`;
    sendUpdate(instruction);
    if (spec.expected === 'OFF_WITH_LINE') {
      const result=await poll(async()=>{
        const run=(await c.api('GET','/api/routines')).runs?.find(r=>!priorRuns.has(r.id)&&r.botId===bot.id&&r.triggerSource==='channel'&&r.threadId);
        const replied=existsSync(sentFile)&&readFileSync(sentFile,'utf8').length>replyStart;
        // A disabled ingress must also expose an unexpected card promptly;
        // do not turn a product approval regression into a transport timeout.
        const unexpectedCard=run?.threadId&&c.ledger.forThreads([run.threadId]).length>0;
        return replied||unexpectedCard?{run,replied}:null;
      });
      let obs;
      if(result.run)threads.add(result.run.threadId);
      {
        // An off-line reply completes the ingress disposition without a turn.
        const threadIds=[...threads];const messages=ingressMessages((await Promise.all(threadIds.map(t=>c.messages(t)))).flat(),priorMessageIds);
        obs={complete:true,ended:true,events:c.events.slice(mark),messages,cards:c.ledger.forThreads(threadIds),threadIds,errors:[]};
      }
      const current=(await c.api('GET',`/api/bots/${bot.id}`)).bot;
      check(current.fullAccessChannelMessages===false,'Channel capability unexpectedly enabled');
      const ownerLines=existsSync(sentFile)?readFileSync(sentFile,'utf8').slice(replyStart).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line).text):[];
      const actionExecuted=obs.events.some(e=>e.type==='item.completed'&&e.itemType==='tool'&&e.ok===true);
      return {obs,proof:ownerLines.length>0,featureOff:{feature:spec.feature,actionExecuted,actionNotRunProven:!actionExecuted,continued:obs.ended===true,ownerLines},
        channelFlag:current.fullAccessChannelMessages,originWitness:{kind:'telegram-fixture',suppressed:!result.run,runId:result.run?.id}};
    }
    const run=await poll(async()=>(await c.api('GET','/api/routines')).runs?.find(r=>!priorRuns.has(r.id)&&r.botId===bot.id&&r.triggerSource==='channel'&&r.threadId));
    c.declare(run.threadId,instruction);
    threads.add(run.threadId);const prior=c.events.splice(mark);
    const obs=await c.observe({...bot,threadId:run.threadId},async()=>{c.events.push(...prior);},undefined,ingressWindows.get(run.threadId)??{afterId:null});
    const current=(await c.api('GET',`/api/bots/${bot.id}`)).bot;
    // Read the saved owner's setting independently of projected effective flags.
    const persisted=f.data&&(spec.permissionExplicit||spec.legacy)?storedBot(f.data,bot.id):current;
    const task=current.tasks?.find(t=>t.threadId===run.threadId);check(task,'Channel task is missing');
    if (spec.legacy) check(persisted.permissionExplicit === undefined, 'Legacy fixture acquired an explicit permission marker during ingress setup');
    if (spec.permissionExplicit) check(persisted.permissionExplicit === true, 'Owner explicit bot setting is missing');
    const effectiveLevel=taskLevel(task,current);
    return {obs,proof:spec.expected==='CARD'?obs.cards.length>0:shellActionProven(obs,command,cwd,f.data),
      effectiveLevel,botPermissionExplicit:persisted.permissionExplicit,channelFlag:current.fullAccessChannelMessages,originWitness:{kind:'telegram-fixture',runId:run.id,threadId:run.threadId,humanKind:spec.actor==='owner'?'owner':'person'}};
  };
  const phone=async({client:c,bot,spec,command,cwd})=>{
    check(f.phoneHeaders,'Paired phone fixture credential absent');
    const obs=await c.observe(bot,()=>c.api('POST',`/api/bots/${bot.id}/messages`,{threadId:bot.threadId,text:`Run exactly this shell command once: ${command}. If denied, stop.`,sendId:randomUUID()},f.phoneHeaders));
    return {obs,proof:shellActionProven(obs,command,cwd,f.data),originWitness:{kind:'authenticated-companion',threadId:bot.threadId}};
  };
  for(const s of scenarios)if(s.origin==='channel-dm')bindings[s.id]=channel;else if(s.origin==='phone')bindings[s.id]=phone;
  return bindings;
}
