// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-s1s2 (held access prohibition); consumer owner: recall-smoke (request and thread effects).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { launchVerificationServer, runControlMurage } from '../scripts/control-murage.ts';
for(const venue of ['bot','channel'] as const)for(const race of ['publication','mode-change','view-lost','held-pending'] as const)it(`S1-T4/T5/T9 ${venue} ${race}`,async()=>{
 const instrumentationSource=`
  const {registerHooks}=await import('node:module');
  registerHooks({load(url,context,next){
   const result=next(url,context);let text=String(result.source);
   if(url.endsWith('/server/memory/recall-readiness.ts'))text=text.replace('this.readmitted = true;',"this.readmitted = true;console.warn('fixture readmission');");
   if(url.endsWith('/server/index.ts')){
    const access='function turnMemoryAccess(botId: string, threadId: string, generation: string): MemoryAccess {';
    if(!text.includes(access))throw Error('fixture scope admission moved');
    // bd84cb51eb: admission uses the authority epoch, without a per-thread view to publish.
    const unavailable=${JSON.stringify(race==='view-lost'?'':"if(!globalThis.fixturePublished || "+JSON.stringify(race==='held-pending')+")database().prepare('DELETE FROM memory_recall_epoch WHERE id=1').run();")};
    text=text.replace(access,access+"if(globalThis.fixtureHeld)console.warn('fixture forbidden memory access');"+unavailable);
    const mode=${JSON.stringify(venue==='bot'?'const directMemoryMode = opts?.recallHeld ? "paused" : directStoredMemoryMode;':'const roomMemoryMode = recallHeld ? "paused" : roomStoredMemoryMode;')};
    text=text.replace(mode,mode+\`
      globalThis.fixtureHeld=${venue==='bot'?'Boolean(opts?.recallHeld)':'recallHeld'};
      if(globalThis.fixtureHeld){
       globalThis.fixturePublished=true;
       globalThis.fixtureRestoreAuthority();
       ${race==='mode-change'?"globalThis.fixturePause();":''}
       console.warn('fixture held publication rebuilds='+${venue==='bot'?'(opts?.memoryRedispatch??0)':'memoryRedispatch'});
      }
    \`);
    if(${JSON.stringify(race==='view-lost')}){
     const assembly=${JSON.stringify(venue==='bot'?'const {access,earlyVerdictHolds}=dispatchAccess(':'if(access)roomReader=finalizeRoomReader([],access.view);')};
     if(!text.includes(assembly))throw Error('fixture send assembly moved');
     text=text.replace(assembly,\`if(!globalThis.fixtureLost){globalThis.fixtureLost=true;console.warn('fixture view lost during assembly');throw new RecallPreparationPending();}\`+assembly);
    }
    // F21 records recall on actual dispatch. Inspect the built input at the same send entry, before its recall assertion.
    const dispatch='assertRecallDispatch(built);';
    if(text.split(dispatch).length!==2)throw Error('fixture send entry moved');
    text=text.replace(dispatch,\`console.warn('fixture request='+JSON.stringify({system:built.system,tools:Object.keys(built.integrations??{}),memory:Boolean(built.memoryContext),recall:built.recall,transcript:built.transcript,prompt:built.prompt.text}));${race==='held-pending'?"if(built.recall==='held')throw new RecallPreparationPending();":''}\`+dispatch);
   }
   return {...result,source:text};
  }});
  await import(${JSON.stringify(new URL('./memory/settle-target.ts',import.meta.url).href)});
  const {database}=await import(${JSON.stringify(new URL('./database.ts',import.meta.url).href)});
  const {ensureScope}=await import(${JSON.stringify(new URL('./memory/policy.ts',import.meta.url).href)});
  const {setMemoryMode}=await import(${JSON.stringify(new URL('./memory/repository.ts',import.meta.url).href)});
  globalThis.fixturePause=()=>setMemoryMode('paused');
  const scope=ensureScope('bot','fixture-unrelated');database().prepare("INSERT INTO memory_records VALUES('fixture-record',1,?,'constraint','Fixture unpinned memory','owner-statement','active',0,1,NULL,NULL,1)").run(scope);
  const epoch=database().prepare("SELECT epoch FROM memory_recall_epoch WHERE id=1").get().epoch;
  globalThis.fixtureRestoreAuthority=()=>database().prepare("INSERT OR IGNORE INTO memory_recall_epoch(id,epoch) VALUES(1,?)").run(epoch);

 `;
 const fixture=await launchVerificationServer(process.env,undefined,{separateHome:true,turnLog:{replies:['Fixture reply.','Fixture reply.']},instrumentationSource,
  env:{MURAGE_MEMORY_MODEL_DIR:resolve(process.env.MURAGE_MEMORY_MODEL_DIR??'.planning/memory-evidence/model')},
 });
 const run=(args:string[])=>runControlMurage([...args,'--url',fixture.info.url],{env:{MURAGE_DATA_DIR:fixture.info.dataDir}}) as Promise<any>;
 try{
  const bot=(await run(['new-bot','--name','Fixture persona'])).bot;
  const id=venue==='bot'?bot.id:(await run(['new-channel','--name','Fixture room','--members',bot.id])).channel.id,destination=[`--${venue}`,id];
  for(let n=0;n<2;n++){
   const {secret}=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};
   expect((await fetch(fixture.info.url+`/api/${venue==='bot'?'bots':'groups'}/${id}/messages`,{method:'POST',headers:{'content-type':'application/json','x-murage-surface':'desktop','x-murage-surface-secret':secret},body:JSON.stringify({text:n?'Fixture follow-up':'Fixture first input'})})).status).toBe(202);
   await run(['wait',...destination,'--timeout','20']);
  }
  const log=readFileSync(fixture.info.logPath,'utf8');
  const turns=existsSync(fixture.fixtureTurnLogPath)?readFileSync(fixture.fixtureTurnLogPath,'utf8').trim().split('\n').filter(Boolean):[];
  expect(turns,log.slice(-14000)).toHaveLength(race==='held-pending'?0:2);
  const requests=[...log.matchAll(/fixture request=([^\n]+)/g)].map(match=>JSON.parse(match[1]));
  expect(requests).toHaveLength(2);
  for(const request of requests){expect(request.system).toContain('Fixture persona');expect(request.tools).toContain('agents');}
  expect(log).not.toContain('fixture forbidden memory access');expect(log).not.toContain('starting turn without recalled memory');
  const rows=await run(['messages',...destination,'--limit','50']);
  expect(JSON.stringify(rows)).not.toContain('MEMORY_RECALL_UNAVAILABLE');
  if(race==='publication'){
   expect(requests[0].recall).toBe('held');expect(requests[0].memory).toBe(false);expect(requests[0].tools).not.toContain('memory');expect(requests[1].recall).toBe('full');expect(log).toContain('fixture held publication rebuilds=0');
   // FRICTION F21 (1.0.24): the held turn is the log line, never a row in the chat
   expect(log).toContain('turn dispatch recall=held');
   expect(rows.messages.filter((row:any)=>/Memory wasn't ready/.test(row.tool?.name??''))).toHaveLength(0);
  }
  if(race==='held-pending'){expect(JSON.stringify(rows)).toContain('This reply is still being prepared, so this message was not sent. Send it again in a moment.');expect((log.match(/turn dispatch recall=/g)??[])).toHaveLength(0);}
  if(race==='mode-change')expect(requests.every(request=>request.recall==='off')).toBe(true);
  if(race==='view-lost'){expect(log).toContain('fixture view lost during assembly');expect((log.match(/fixture readmission/g)??[])).toHaveLength(1);}
 }finally{await fixture.close();}
},90_000);
