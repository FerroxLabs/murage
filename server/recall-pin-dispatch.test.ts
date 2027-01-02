// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: c3-memory-side (pins); consumer owner: recall-s1s2 (provider and notice regressions).
import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { launchVerificationServer, runControlMurage } from '../scripts/control-murage.ts';
import { request } from '../scripts/mcp-server.ts';

const cases=['lag-one','lag-600','overflow-current','overflow-lag','missing-index','out-of-view-static','out-of-view','identity-room','capacity','new-omission','exhausted','checking','long','many','cold-evidence','pin-before-submit','unrelated-commit','pin-after-write','forgotten','accounting'] as const;
for(const scenario of cases) for(const venue of (scenario==='out-of-view'||scenario==='pin-before-submit'?['bot','channel']:scenario==='identity-room'?['channel']:['bot']) as Array<'bot'|'channel'>) it(`S2 ${scenario} ${venue}: assert provider fields, turns and delivered notices`,async()=>{
 const instrumentationSource=`
  const {registerHooks}=await import('node:module');
  globalThis.fixtureScenario=${JSON.stringify(scenario)};
  registerHooks({load(url,context,next){
   const result=next(url,context);let text=String(result.source);
   if(url.endsWith('/server/memory/bundle.ts')) {
    text=text.replace('  const pinAt = pinStamp();',\`
     globalThis.fixturePinAllowance=allowance;
     if(globalThis.fixtureScenario==='overflow-current'&&!globalThis.fixturePinSeeded){
      const seeded=db.prepare("SELECT scope_id FROM memory_records WHERE id='fixture-pin' AND version=1").get();
      if(seeded){globalThis.fixturePinSeeded=true;globalThis.fixturePinScope=String(seeded.scope_id);}
     }
     if(!globalThis.fixturePinSeeded) {
      globalThis.fixturePinSeeded=true;
      // ONEINDEX, bd84cb51eb: seed in one of the scope-set reader's real scopes.
      const scope=access.scopeIds[0];
      globalThis.fixturePinScope=scope;
      const put=(id,words='Fixture mandatory marker',where=scope)=>db.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint',?,'owner-statement','active',1,1,NULL,NULL,1)").run(id,where,words);
      put('fixture-pin');
      if(globalThis.fixtureScenario==='overflow-lag')globalThis.fixtureTransaction(()=>{for(let n=0;n<2048;n++)put('fixture-extra-'+n);});
      if(['capacity','new-omission','accounting'].includes(globalThis.fixtureScenario))put('fixture-zlarge','Fixture capacity '.repeat(6000));
      if(['out-of-view','out-of-view-static'].includes(globalThis.fixtureScenario)){
       if(globalThis.fixtureScenario==='out-of-view')db.prepare("INSERT INTO memory_scopes VALUES('fixture-private-scope','conversation','fixture-private','{}',0)").run();
       put('fixture-private','Fixture secret must stay private','fixture-private-scope');
      }
      if(globalThis.fixtureScenario==='identity-room')db.prepare("UPDATE memory_record_details SET partition='identity' WHERE record_id='fixture-pin'").run();
      if(['long','many','accounting'].includes(globalThis.fixtureScenario)){
       if(globalThis.fixtureScenario==='accounting')put('fixture-withheld');
       const root=globalThis.fixtureScenario==='accounting'?'fixture-withheld':'fixture-pin';
       if(globalThis.fixtureScenario!=='many')for(let n=0;n<66;n++){
        put('fixture-parent-'+n);db.prepare("UPDATE memory_records SET owner_pinned=0 WHERE id=?").run('fixture-parent-'+n);
        db.prepare('INSERT INTO memory_derivations VALUES(?,1,?,1)').run('fixture-parent-'+n,n?'fixture-parent-'+(n-1):root);
       }
       else for(let n=0;n<257;n++){
        globalThis.fixtureAnchor(db,access.threadId,'fixture-message-'+n,'Fixture evidence');globalThis.fixtureCapture(db,{id:'fixture-source-'+n,threadId:access.threadId,messageId:'fixture-message-'+n,kind:'text',speaker:'owner',outcome:'recorded',text:'Fixture evidence'});
        db.prepare("INSERT INTO memory_evidence VALUES('fixture-pin',1,?,1,0,7)").run('fixture-source-'+n);
       }
      }
      if(globalThis.fixtureScenario==='cold-evidence')for(let n=0;n<8;n++){
       globalThis.fixtureAnchor(db,access.threadId,'fixture-message-'+n,'Fixture evidence');globalThis.fixtureCapture(db,{id:'fixture-source-'+n,threadId:access.threadId,messageId:'fixture-message-'+n,kind:'text',speaker:'owner',outcome:'recorded',text:'Fixture evidence'});
       db.prepare("INSERT INTO memory_evidence VALUES('fixture-pin',1,?,1,0,7)").run('fixture-source-'+n);
      }
      if(['forgotten','accounting'].includes(globalThis.fixtureScenario)){
       if(globalThis.fixtureScenario==='accounting')put('fixture-forgotten');
       db.prepare("INSERT INTO memory_tombstones VALUES('fixture-tombstone','record',?,1,NULL,0,'owner-forget',1)").run(globalThis.fixtureScenario==='accounting'?'fixture-forgotten':'fixture-pin');
      }
     }
     if(['lag-one','lag-600'].includes(globalThis.fixtureScenario))globalThis.fixtureTransaction(()=>{for(let n=0;n<(globalThis.fixtureScenario==='lag-one'?1:600);n++)globalThis.fixtureCapture(db,{id:'fixture-lag-'+n,threadId:access.threadId,kind:'text',speaker:'owner',outcome:'recorded',text:'Fixture capture '+n});});
     if(globalThis.fixtureScenario==='forgotten'){db.prepare("INSERT OR IGNORE INTO memory_records VALUES('fixture-unpinned',1,?,'constraint','Fixture unpinned marker','owner-statement','active',0,1,NULL,NULL,1)").run(globalThis.fixturePinScope);db.prepare("INSERT OR IGNORE INTO memory_records VALUES('fixture-archived',1,?,'constraint','Fixture archived marker','owner-statement','archived',1,1,NULL,NULL,1)").run(globalThis.fixturePinScope);}
     if(['lag-one','lag-600','overflow-lag'].includes(globalThis.fixtureScenario))db.prepare("INSERT OR REPLACE INTO memory_projection_receipts SELECT id,version,0,'pending','pending',NULL FROM memory_records WHERE id LIKE 'fixture-%'").run();
     if(globalThis.fixtureScenario==='overflow-current')console.warn('fixture current authority pins='+db.prepare("SELECT count(*) AS n FROM memory_records WHERE scope_id=? AND owner_pinned=1 AND state='active'").get(globalThis.fixturePinScope).n);
     if(globalThis.fixtureScenario==='missing-index')db.exec('DROP INDEX IF EXISTS memory_records_pinned');
     if(globalThis.fixtureScenario==='new-omission'&&globalThis.fixtureProviderCount>0)db.prepare("INSERT OR IGNORE INTO memory_records VALUES('fixture-new-large',1,?,'constraint',?,'owner-statement','active',1,1,NULL,NULL,1)").run(globalThis.fixturePinScope,'Fixture later capacity '.repeat(6000));
     if(globalThis.fixtureScenario==='exhausted')allowance.close();
     console.warn('fixture pin setup '+globalThis.fixtureScenario);
     const pinAt = pinStamp();
    \`);
    if(globalThis.fixtureScenario==='checking')text=text.replace('    const withheld=recordRestsOnWithheldMessage(',"    throw new MemoryPinProjectionPending();const withheld=recordRestsOnWithheldMessage(");
    if(globalThis.fixtureScenario==='cold-evidence')text=text.replaceAll('throw new MemoryPinProjectionPending()', "throw (console.warn('fixture pin proof spend='+JSON.stringify({nodes:globalThis.fixturePinAllowance.spent,ms:globalThis.fixturePinAllowance.spentMs(),hit:globalThis.fixturePinAllowance.hit})),new MemoryPinProjectionPending())");
    text=text.replace('  return bundle;',\`console.warn('fixture bundle counts='+JSON.stringify({delivered:bundle.pinned.length,dropped:bundle.droppedPins?.length??0,withheld:bundle.withheldPins?.length??0}));if(globalThis.fixtureScenario==='cold-evidence')console.warn('fixture cold spend='+JSON.stringify({nodes:allowance.spent,ms:allowance.spentMs(),hit:allowance.hit}));return bundle;\`);
   }
   if(url.endsWith('/server/index.ts')){
    if(globalThis.fixtureScenario==='out-of-view')text=text.replace('function recallSetupFailure(error: unknown, held: boolean): unknown {',"function recallSetupFailure(error: unknown, held: boolean): unknown {console.warn('fixture raw failure stack='+String(error?.stack));");
    const needle='async function sendProjectUsageTurn(instance: ProviderInstance, built: BuiltSendTurnInput, fence: EngineFence,\\n  stopRoom?: (note?: string) => Promise<ProviderStopResult>) {';
    text=text.replace(needle,needle+\`
     globalThis.fixtureProviderCount=(globalThis.fixtureProviderCount??0)+1;console.warn('fixture prepared='+JSON.stringify({system:built.system,tools:Object.keys(built.integrations??{}),memory:built.memoryContext?.text,transcript:built.transcript}));
     if(globalThis.fixtureScenario==='pin-before-submit'&&!globalThis.fixtureLatePin){globalThis.fixtureLatePin=true;globalThis.fixtureAddPin();console.warn('fixture late pin');}
     if(globalThis.fixtureScenario==='unrelated-commit'){const other=new globalThis.fixtureSqlite(globalThis.fixtureFile);other.exec('CREATE TABLE IF NOT EXISTS fixture_unrelated(value TEXT)');other.exec("INSERT INTO fixture_unrelated VALUES('neutral')");other.close();console.warn('fixture unrelated commit');}
     if(globalThis.fixtureScenario==='pin-after-write'&&!globalThis.fixtureLatePin){const previous=built.onEngineWrite;built={...built,onEngineWrite:()=>{previous?.();globalThis.fixtureLatePin=true;globalThis.fixtureAddPin();built.beforePrepare?.();console.warn('fixture pin after write');}};}
    \`);
   }
   return {...result,source:text};
  }});
  await import(${JSON.stringify(new URL('./memory/settle-target.ts',import.meta.url).href)});
  const {database,transaction}=await import(${JSON.stringify(new URL('./database.ts',import.meta.url).href)});
  const {storeAnchorMessage}=await import(${JSON.stringify(new URL('./memory/testing/anchor-message.ts',import.meta.url).href)});
  const {captureSource}=await import(${JSON.stringify(new URL('./memory/capture.ts',import.meta.url).href)});
  const {DatabaseSync}=await import('node:sqlite');
  globalThis.fixtureTransaction=transaction;globalThis.fixtureAnchor=storeAnchorMessage;globalThis.fixtureCapture=captureSource;globalThis.fixtureSqlite=DatabaseSync;
  if(globalThis.fixtureScenario==='out-of-view-static')database().exec("INSERT INTO memory_scopes VALUES('fixture-private-scope','conversation','fixture-private','{}',0)");
  globalThis.fixtureFile=database().prepare('PRAGMA database_list').all().find(row=>row.name==='main').file;
  globalThis.fixtureAddPin=()=>database().prepare("INSERT OR IGNORE INTO memory_records VALUES('fixture-late',1,?,'constraint','Fixture late marker','owner-statement','active',1,1,NULL,NULL,1)").run(globalThis.fixturePinScope);
 `;
 const fixture=await launchVerificationServer(process.env,undefined,{separateHome:true,turnLog:{replies:['Fixture reply.','Fixture reply.','Fixture reply.']},instrumentationSource}).catch(error=>{const log=String(error).match(/see (.+\.log)/)?.[1];if(log&&existsSync(log))console.error(readFileSync(log,'utf8').slice(-12000));throw error;});
 const run=(args:string[])=>runControlMurage([...args,'--url',fixture.info.url],{
  env:{MURAGE_DATA_DIR:fixture.info.dataDir},
  request:(path, options, url)=>{
   const headers=new Headers(options?.headers); headers.set('connection','close');
   return request(path,{...options,headers},url);
  },
 }) as Promise<any>;
 try{
  const bot=(await run(['new-bot','--name','Fixture persona'])).bot;
  const {id,activeTaskId:threadId}=venue==='bot'?bot:(await run(['new-channel','--name','Fixture room','--members',bot.id])).channel as {id:string;activeTaskId:string};
  const destination=[`--${venue}`,id];
  if(scenario==='overflow-current'){
   // Populate the authoritative pin set before the send; the lag row inserts the same number during preparation.
   const db=new DatabaseSync(join(fixture.info.dataDir,'messages.db'));db.exec('PRAGMA busy_timeout=5000');
   try{
    const botScope=()=>db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(bot.id);
    await expect.poll(()=>Boolean(botScope()),{timeout:20_000}).toBe(true);const scope=String(botScope()!.id);
    db.exec('BEGIN IMMEDIATE');
    try{const put=db.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','Fixture mandatory marker','owner-statement','active',1,1,NULL,NULL,1)");put.run('fixture-pin',scope);for(let n=0;n<2048;n++)put.run('fixture-extra-'+n,scope);db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
    expect(Number(db.prepare("SELECT count(*) AS n FROM memory_records WHERE scope_id=? AND owner_pinned=1 AND state='active'").get(scope)!.n)).toBe(2049);
   }finally{db.close();}
  }
  const {secret}=await(await fetch(fixture.info.url+'/api/desktop-secret',{headers:{connection:'close'}})).json() as {secret:string};
  const headers={'x-murage-surface':'desktop','x-murage-surface-secret':secret,connection:'close'};
  const send=async()=>{
   expect((await fetch(fixture.info.url+`/api/${venue==='bot'?'bots':'groups'}/${id}/messages`,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({text:'Fixture request.'})})).status).toBe(202);
   await run(['wait',...destination,'--timeout','20']);
  };
  const latePin=scenario==='pin-before-submit';
  const refused=['overflow-current','overflow-lag','missing-index','exhausted','checking'].includes(scenario)||(latePin&&venue==='channel');
  const turns=()=>existsSync(fixture.fixtureTurnLogPath)?readFileSync(fixture.fixtureTurnLogPath,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
  const repeat=latePin&&venue==='bot'?2:['capacity','new-omission','long','many','pin-after-write'].includes(scenario)?3:1;
  for(let n=0;n<repeat;n++){
   await send();
   const log=readFileSync(fixture.info.logPath,'utf8');
   expect(log).toContain('fixture pin setup '+scenario);
   if(latePin)expect(log).toContain('fixture late pin');
   if(scenario==='overflow-current')expect(log).toContain('fixture current authority pins=2049');
   const page=await fetch(fixture.info.url+`/api/threads/${threadId}/messages?limit=60`,{headers});
   expect(page.status).toBe(200);
   const {messages}=await page.json() as {messages:Array<{text?:string;tool?:{name?:string}}>};
   const rows={messages};
   expect(JSON.stringify(rows)).not.toContain('MEMORY_RECALL_UNAVAILABLE');
   const sent=turns();
   expect(sent,log.slice(-16000)).toHaveLength(refused?0:n+1);
   if(refused){
    expect(JSON.stringify(rows)).toContain(scenario.startsWith('overflow')?'has more pinned memories than Murage can check':'pinned memory is still being prepared');
    expect((log.match(/turn dispatch recall=/g)??[])).toHaveLength(0);expect(JSON.stringify(rows)).not.toContain('Bots were not given a pinned note');
   }else{
    const prepared=[...log.matchAll(/fixture prepared=([^\n]+)/g)].map(match=>JSON.parse(match[1]));
    const request=prepared.at(-1);
    expect(messages.filter(row=>row.text==='Fixture reply.')).toHaveLength(n+1);
    expect(request.system).toContain('Fixture persona');expect(request.tools).toContain('agents');
    if(['lag-one','lag-600','cold-evidence','unrelated-commit','out-of-view','out-of-view-static'].includes(scenario))expect(request.memory).toContain('Fixture mandatory marker');
    if(scenario==='cold-evidence'){const spend=JSON.parse([...log.matchAll(/fixture cold spend=([^\n]+)/g)].at(-1)![1]);console.info('S2-T9 base allowance spend='+JSON.stringify(spend));expect(spend.hit).toBe(false);}
    if(scenario==='out-of-view'||scenario==='out-of-view-static')expect(request.memory).not.toContain('Fixture secret must stay private');
    if(scenario==='identity-room'||scenario==='forgotten')expect(request.memory).not.toContain('Fixture mandatory marker');
    // MAIN 10:22Z (a): one memory line per reply, and not again on consecutive replies of the thread while the cause is
    // unchanged; the pin line is that reply's line (never also the fence left-out note). Was n+1 lines (Review H1, 1.0.4).
    if(['capacity','new-omission'].includes(scenario))expect(messages.filter(row=>row.tool?.name?.startsWith('Murage left some pinned memories out'))).toHaveLength(1);
    if(['long','many'].includes(scenario))expect(messages.filter(row=>row.tool?.name?.startsWith('Bots were not given a pinned note'))).toHaveLength(1);
    if(['capacity','new-omission','long','many'].includes(scenario))expect(JSON.stringify(rows)).not.toContain('Murage left remembered details out of this reply.');
    if(scenario==='pin-after-write'&&n>0)expect(request.memory).toContain('Fixture late marker');
    const counts=()=>JSON.parse([...log.matchAll(/fixture bundle counts=([^\n]+)/g)].at(-1)![1]);
    // Ordinary recall can include the same words even if the mandatory pin path silently drops the record.
    if(scenario==='lag-one'||scenario==='lag-600')expect(counts()).toEqual({delivered:1,dropped:0,withheld:0});
    if(latePin){
     // A direct turn sends the snapshot it already read. The new pin must reach the engine on the next turn.
     expect(prepared).toHaveLength(n+1);
     expect(JSON.stringify(rows)).not.toContain('pinned memory is still being prepared');
     expect(request.memory).toContain('Fixture mandatory marker');
     expect(sent[n].prompt).toContain('Fixture mandatory marker');
     if(n===0){
      expect(request.memory).not.toContain('Fixture late marker');
      expect(sent[n].prompt).not.toContain('Fixture late marker');
     }else{
      expect(request.memory).toContain('Fixture late marker');
      expect(sent[n].prompt).toContain('Fixture late marker');
     }
     expect(counts()).toEqual({delivered:n+1,dropped:0,withheld:0});
    }
    if(scenario==='forgotten'){
     // The active unpinned constraint remains ordinary recall. Forgotten and archived records stay out.
     expect(request.memory).toContain('(the owner said; constraint) "Fixture unpinned marker"');
     expect(request.memory).not.toContain('pinned by the owner');
     expect(request.memory).not.toContain('Fixture archived marker');
     expect(counts()).toEqual({delivered:0,dropped:0,withheld:0});
     expect(JSON.stringify(rows)).not.toContain('Bots were not given a pinned note');
    }
    if(scenario==='accounting'){
     const pins=counts();expect(pins).toEqual({delivered:1,dropped:1,withheld:1});expect(pins.delivered+pins.dropped+pins.withheld+1).toBe(4);
     // MAIN 10:22Z (a): a reply with withheld and dropped pins carries the one withheld line (the failure), not both.
     expect(JSON.stringify(rows)).not.toContain('Murage left some pinned memories out');expect(JSON.stringify(rows)).toContain('Bots were not given a pinned note');
    }
   }
  }
 }catch(error){console.error('fixture failed scenario='+scenario+' exit='+fixture.child.exitCode+' signal='+fixture.child.signalCode);console.error(readFileSync(fixture.info.logPath,'utf8'));throw error;}finally{await fixture.close();}
},90_000);
