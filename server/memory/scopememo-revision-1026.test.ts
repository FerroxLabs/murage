// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses and the scope memo (oneindex.ts cachedRecallScopes) = q1026-scopememo (MAIN-RULING n4:25567, ledger H218);
// recall-store-revocations.test.ts = q1026-gg-rest3; ruling + ledger = MAIN.
// H218: the reader's current scopes were memoized per (connection, roster object, reader, authority epoch). The roster is the one Store,
// and a plain save (a team change open, or memory not ready yet) only raises memoryRosterRevision: nothing reconciles, the epoch stays,
// and the old answer kept a removed room or a moved task readable. Each witness drives the memory door the way index.ts does it: a
// fresh memoryAccess per request on the turn's own credential, then authenticatedMemoryAgentRoute; plus the access the turn already holds.
//  S1 room removal: the bot's direct turn reads a note of its owner-only room; the owner takes the bot out of the room; the next get
//     (fresh access) and the held access are refused that room's note.
//  S2 task transfer or delete: the task's conversation note is refused to the old bot once the task leaves it.
//  S3 control: a plain save that changes nothing the reader can read (a rename) leaves the note readable on the next request.
//  S4 held handle (r3 Opus self-review High 3): the access a turn already holds builds its bundle. Its owner pins are listed from the issued
//     set (recall-view.ts recallViewHasScope, bundle.ts authoritativePins), but every text is read through the per-scope check (readable.ts).
//  H  held-set readers (MAIN-RULING n4:25840 term 2): the access a turn holds lists candidates from its issued set (search.ts :126 helper
//     scopeSet, :133/:590 shared words and the keyword fallback through recent.ts/recall-view-index.ts, recent.ts:165 owner saves); after
//     the task leaves the bot, the search on that held access no longer returns the task's note (every text is read through readable.ts).
//  G  guard (MAIN-RULING SCOPEMEMO NO ROUTE, n4:25631) for the room half only: no route reaches a plain save of a room removal today, and G
//     fails the day one does: the not-ready window closes (finishSharingBoot) before the server listens, and while a team change is open a
//     room member edit is refused. Tasks (n4:25840 term 4, r6 booted, scopememo-booted-1026-api.test.ts guards both): the DELETE route IS reachable
//     with a team change open but forgets the note (base refuses too); no route moves a task (PATCH carries no tasks); S2 rows witness the store.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { setExecutionStore } from '../execution-audience.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { Store } from '../store.ts';
import { teamIdFor } from '../team-identities.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { useOutsideStoreFixture } from '../testing/outside-store-fixture.ts';
import { ownerMemoryTicket, saveMemoryCandidate } from './authority.ts';
import { captureSource } from './capture.ts';
import { buildMemoryBundle, recallBudget } from './bundle.ts';
import { refreshRecallBearing, startRecallBearing } from './recall-bearing.ts';
import { authenticatedMemoryAgentRoute } from './http-authority.ts';
import { assertMemoryAccess, ensureScope, lineageReaderAudience, memoryAccess, preparationLineageAudience } from './policy.ts';
import { bindHumanThread, linkHumanBinding, observeVerifiedHuman, resolveHumanBinding, threadHumanPrincipal } from '../human-principals.ts';
import { roomTranscriptWithoutMemory } from '../room-transcript.ts';
import type { Message } from '../store.ts';
import { LineageAllowance } from './lineage-allowance.ts';
import { setMemoryMode } from './repository.ts';
import { searchMemory } from './search.ts';
import { denyLookup, refsLookup } from './deny-read.ts';
import { receiptLineageRef } from './disclosures.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';
import { freezeLineageReader } from './lineage-write.ts';
import { threadCheckpointId } from './checkpoints.ts';

beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});setMemoryMode('active');});
afterEach(()=>{setExecutionStore(undefined as unknown as Store);closeDatabase();});
useOutsideStoreFixture();
const bridge={search:async()=>({hits:[],vectorRows:0})};

/** `active`: the task is the bot's open thread (store.ts createTask activate), so the bot's own threadId still names it after it moves
 * (Astra ff31bfe2bf: the roster seat alone then passes; only the live scope set refuses). */
function world(plain:'journal'|'boot',active=false) {
  const store=new Store(()=>({instanceId:'fixture',model:'model'})),bot=store.createBot({name:'Reader'},{seedMessages:false});
  const other=store.createBot({name:'Other'},{seedMessages:false});
  const task=store.createTask(bot.id,'Desk',active)!,room=store.createGroup('Room',[bot.id]);
  setExecutionStore(store);store.finishSharingBoot();
  const registry=new InternalCapabilities();
  const claim=(threadId:string)=>{
    const generation=registry.begin(bot.id,threadId);
    return registry.resolve(`Bearer ${registry.mint({botId:bot.id,threadId,generation,depth:0,kind:'memory',skillAuthoring:false})}`)!;
  };
  const direct=claim(bot.threadId);
  /** A note held in `scope`, learned in `threadId` (the source and the record live in that scope). */
  const note=(threadId:string,scope:string,text:string)=>{
    const source=`src-${threadId}`;
    captureSource(database(),{id:source,threadId,kind:'text',speaker:'owner',outcome:'recorded',text});
    const id=saveMemoryCandidate(text,[{sourceId:source,revision:1,startByte:0,endByte:Buffer.byteLength(text)}],`k-${threadId}`,memoryAccess(registry,direct,()=>store));
    database().prepare("UPDATE memory_records SET state='active',scope_id=? WHERE id=?").run(scope,id);
    database().prepare('UPDATE memory_sources SET scope_id=? WHERE id=?').run(scope,source);
    return {id,version:1};
  };
  /** One request on the direct turn's credential, as index.ts serves it: a fresh access, then the door. */
  const get=async(handle:{id:string;version:number})=>{
    try{
      const access=memoryAccess(registry,direct,()=>store);
      const out=await authenticatedMemoryAgentRoute(registry,direct,'/api/internal/memory/get',{handles:[handle]},access,bridge) as {records:Array<{text:string}>};
      return out.records.map(record=>record.text);
    }catch(error){return error instanceof Error?error.message:String(error);}
  };
  // the plain-save condition (store.ts saveBotsNow/saveGroupsNow): a team change open, or memory not ready yet
  const hold=()=>{
    if(plain==='journal')database().prepare("UPDATE team_identities SET op='rename',op_label='Renamed',op_phase=1 WHERE team_id=?").run(teamIdFor('Fixture team'));
    else (store as unknown as {memoryReady:boolean}).memoryReady=false;
  };
  /** The bundle the held access builds (index.ts turn path): its owner pins' texts, or the error that refused it. */
  const pins=async(access:ReturnType<typeof memoryAccess>)=>{
    try{return (await buildMemoryBundle('lanterns ledgers',access,bridge,{allowance:recallBudget()})).pinned.map(record=>record.text);}
    catch(error){return error instanceof Error?error.message:String(error);}
  };
  return {store,bot,other,task,room,registry,direct,note,get,hold,pins};
}

// S1 runs in the not-ready mode only: with a team change open the Store refuses a member change outright (store.ts patchGroup
// assertSectionUnlocked, 409), so no plain save of a room removal exists in that mode.
it.each(['boot'] as const)('S1 %s: a bot taken out of a room is refused that room\'s note on the next request and on the access it holds',async plain=>{
  const {store,room,direct,registry,note,get,hold}=world(plain);
  const scope=ensureScope('room',room.id),handle=note(room.threadId,scope,'The room keeps teal lanterns.');
  expect(await get(handle),'precondition: the direct turn reads its owner-only room').toEqual(['The room keeps teal lanterns.']);
  const held=memoryAccess(registry,direct,()=>store);
  expect(()=>assertMemoryAccess(held,scope),'precondition: the held access reads the room').not.toThrow();
  hold();
  expect(store.patchGroup(room.id,{memberIds:[]}),'setup: the owner removes the bot').not.toBeNull();
  expect(await get(handle),'the next request after the removal').toBe('MEMORY_SCOPE_DENIED');
  expect(()=>assertMemoryAccess(held,scope),'the access the turn already held').toThrow('MEMORY_SCOPE_DENIED');
});

it.each((['journal','boot'] as const).flatMap(plain=>(['transfer','delete'] as const).map(cause=>({plain,cause}))))('S2 $plain $cause: a task that leaves the bot takes its conversation note with it',async({plain,cause})=>{
  const {store,bot,other,task,registry,direct,note,get,hold}=world(plain);
  const scope=ensureScope('conversation',task.threadId),handle=note(task.threadId,scope,'The desk keeps amber ledgers.');
  // the plain-save condition holds BEFORE the reader reads: opening a team change moves the authority epoch itself, so a hold() after the
  // read would make every later read miss the memo with or without the fix
  hold();
  expect(await get(handle),'precondition: the direct turn reads its own task').toEqual(['The desk keeps amber ledgers.']);
  const held=memoryAccess(registry,direct,()=>store);
  if(cause==='transfer'){
    expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
    expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  } else expect(store.deleteTask(bot.id,task.threadId),'setup: the task is deleted').not.toBeNull();
  // a deleted task's note goes with it (MEMORY_RECORD_UNAVAILABLE); a moved task's note stays and is refused by scope
  expect(await get(handle),'the next request after the task left').toEqual(expect.stringMatching(cause==='delete'?/^MEMORY_(?:SCOPE_DENIED|RECORD_UNAVAILABLE)$/:/^MEMORY_SCOPE_DENIED$/));
  expect(()=>assertMemoryAccess(held,scope),'the access the turn already held').toThrow('MEMORY_SCOPE_DENIED');
});

it.each(['journal','boot'] as const)('S3 %s control: a plain save that takes nothing away keeps the room note readable',async plain=>{
  const {store,room,note,get,hold}=world(plain);
  const scope=ensureScope('room',room.id),handle=note(room.threadId,scope,'The room keeps teal lanterns.');
  hold();
  const revision=store.memoryRosterRevision;
  expect(store.patchGroup(room.id,{name:'Renamed room'}),'setup: a rename').not.toBeNull();
  expect(store.memoryRosterRevision,'setup: the rename is a roster revision').toBeGreaterThan(revision);
  expect(await get(handle),'the room is still the bot\'s').toEqual(['The room keeps teal lanterns.']);
});

it.each([{plain:'boot',cause:'room'},{plain:'journal',cause:'transfer'},{plain:'boot',cause:'transfer'}] as const)('S4 $plain $cause: the access a turn holds no longer builds a bundle from the scope it lost',async({plain,cause})=>{
  const {store,bot,other,task,room,registry,direct,note,hold,pins}=world(plain);
  const scope=cause==='room'?ensureScope('room',room.id):ensureScope('conversation',task.threadId);
  const text=cause==='room'?'The room keeps teal lanterns.':'The desk keeps amber ledgers.';
  const handle=note(cause==='room'?room.threadId:task.threadId,scope,text);
  database().prepare('UPDATE memory_records SET owner_pinned=1 WHERE id=? AND version=?').run(handle.id,handle.version);
  if(plain==='journal')hold();
  const held=memoryAccess(registry,direct,()=>store);
  expect(await pins(held),'precondition: the held access pins the note').toContain(text);
  if(plain==='boot')hold();
  if(cause==='room')expect(store.patchGroup(room.id,{memberIds:[]}),'setup: the owner removes the bot').not.toBeNull();
  else{
    expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
    expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  }
  expect(await pins(held),'the held access after the removal or the move is refused the lost pin, never bundles it').toEqual(expect.stringMatching(/^MEMORY_PIN_UNAVAILABLE\b/));
});

// G: the two plain-save conditions (store.ts saveBotsNow/saveGroupsNow) and why no route reaches a room removal in either. memoryReady is
// false only in a Store built with deferMemoryReconcile (index.ts, the one live Store) until finishSharingBoot, which index.ts runs as a
// boot step before server.listen; with a team change open, patchGroup refuses a member edit (409) before it writes anything.
it('G guard: no route reaches a plain save of a room removal (not ready closes before listen; a team change open refuses the edit)',()=>{
  const server=join(import.meta.dirname,'..'),index=readFileSync(join(server,'index.ts'),'utf8'),store=readFileSync(join(server,'store.ts'),'utf8');
  expect([...store.matchAll(/\bmemoryReady\s*=(?!=)\s*([^;]+);/g)].map(match=>match[1]),'store.ts: memoryReady is set only by its default, finishSharingBoot and the constructor deferral')
    .toEqual(['true','true','!deferMemoryReconcile']);
  expect(store,'store.ts: finishSharingBoot is the one place a deferred Store becomes ready').toMatch(/finishSharingBoot\(\): void \{\n\s*this\.memoryReady = true;/);
  const built=index.indexOf('const store: Store = new Store('),finished=index.indexOf('bootStep("teams.finishSharingBoot", () => store.finishSharingBoot()'),listen=index.indexOf('server.listen(PORT');
  expect([built>=0,finished>=0,listen>=0],'index.ts: the live Store, its finishSharingBoot step and server.listen are all found').toEqual([true,true,true]);
  expect(built<finished && finished<listen,'index.ts: the not-ready window (new Store .. finishSharingBoot) closes before server.listen').toBe(true);
  const {store:live,room,hold}=world('journal');
  hold();
  expect(()=>live.patchGroup(room.id,{memberIds:[]}),'a member edit with a team change open is refused').toThrow('A team change is still finishing');
  expect(live.group(room.id)!.memberIds,'and nothing was written').toHaveLength(1);
});

// H: one row per held-set lister, each driven through searchMemory (its caller) on the access the direct turn already holds, with the
// plain-save condition open: after the task leaves the bot, the search no longer answers with the task's note.
it.each(['helper','words','saves'] as const)('H %s: the held access no longer finds the note of a task that left the bot',async lister=>{
  const {store,bot,other,task,registry,direct,note,hold}=world('journal');
  const scope=ensureScope('conversation',task.threadId),handle=note(task.threadId,scope,'The desk keeps amber ledgers.');
  if(lister==='saves')database().prepare("INSERT INTO memory_projection_receipts(record_id,record_version,index_generation,lexical_status,embedding_status) VALUES (?,?,1,'pending','pending')").run(handle.id,handle.version);
  refreshRecallBearing(database(),store);await startRecallBearing(database(),store);
  hold();
  const held=memoryAccess(registry,direct,()=>store);
  // helper: the helper answers with the note (search.ts:126 hands it the held scopeSet); words: no helper hit, the shared word page or its
  // keyword fallback lists it (search.ts:133/:590, recent.ts, recall-view-index.ts); saves: the owner's own tool search adds the pending
  // save (search.ts:479, recent.ts:165) next to an empty word page
  const ask=lister==='helper'?{search:async()=>({hits:[{id:handle.id,version:handle.version,score:1}],vectorRows:1})}:bridge;
  const options=lister==='helper'?{lexical:null}:lister==='saves'?{lexical:()=>({hits:[],more:false}),caller:'tool' as const,ownerTurn:true}:{};
  const texts=async()=>{
    // saves: words the note does not hold, so the recent scan (search.ts:391) never lists it and only the pending-save add-on can (Astra ff31bfe2bf)
    try{return (await searchMemory(lister==='saves'?'violet harbors':'amber ledgers',held,ask,{allowance:recallBudget(),...options})).hits.map(hit=>(hit as {text?:string}).text);}
    catch(error){return error instanceof Error?error.message:String(error);}
  };
  expect(await texts(),'precondition: the held access finds the task note').toEqual(['The desk keeps amber ledgers.']);
  expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
  expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  // saves: the pending-save add-on drops a refused record (search.ts "only fails to add them"), so the page is empty. Measured r10
  // (q1026-scopememo-r10/ev/ctl-tip.log): it drops its whole batch of 8, the bot's own pending save too, so no own-save control fits here
  expect(await texts(),'the held access after the task left is refused, it never returns the note').toEqual(lister==='saves'?[]:'MEMORY_SCOPE_DENIED');
});

// L: the lineage audience a turn holds (index.ts:20418 freezes freezeLineageReader({audience: lineageReaderAudience(access)}) once per
// turn; disclosures.ts and session-proof.ts take it per call) judges a generated line by its footprint (deny-read.ts footprintVerdict ->
// lineageAudienceHasScope :1445). An owner audience is shown every line by design, and a non-owner audience of the bot's direct thread
// never holds the task's or the owner-only room's scope (measured r6 ev/L1.log, ev/L4.log), so the reader that holds it is a non-owner
// turn in the task's own thread: after the task leaves the bot, that thread's line drawn from the task scope is withheld from the reader
// the turn froze.
it.each([['L',false],['LA',true]] as const)('%s lineage task: the frozen non-owner lineage reader a turn holds withholds a line drawn from the scope it lost',async(_row,active)=>{
  const {store,bot,other,task,registry,note,hold}=world('journal',active);
  const scope=ensureScope('conversation',task.threadId),thread=task.threadId;
  note(thread,scope,'The desk keeps amber ledgers.');
  const generation=registry.begin(bot.id,thread);
  const guest=registry.resolve(`Bearer ${registry.mint({botId:bot.id,threadId:thread,generation,depth:0,kind:'memory',skillAuthoring:false,notOwnerAudience:true})}`)!;
  hold();
  const lines=new WritetimeFixture(database());
  lines.footprint(901,[scope]).reply(thread,'g-lost',2,{memLsn:1,footprint:901}).meta('deny_generation',1);
  const reader=freezeLineageReader({audience:lineageReaderAudience(memoryAccess(registry,guest,()=>store))});
  const verdict=()=>denyLookup(database(),{threadId:thread,lines:[{messageId:'g-lost',author:'generated' as const}]},reader).get('g-lost');
  expect([reader.audience!.owner,verdict()],'precondition: a non-owner audience that is shown the line').toEqual([false,{state:'shown'}]);
  expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
  expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  if(active)expect(store.bot(bot.id)!.threadId,'setup: the bot\'s own thread still names the moved task').toBe(task.threadId);
  expect(verdict(),'the held lineage reader after the loss withholds the line by its footprint').toEqual({state:'withheld',reason:'footprint'});
});

// LC control: the same held reader as LA (active task) after a plain roster save that takes nothing from it (another bot gets a task):
// the live set still holds the footprint scope, so the line stays shown; a live check that withholds on any roster save turns it RED.
it('LC lineage control: a plain roster save that takes nothing away keeps the held lineage reader\'s line shown',async()=>{
  const {store,other,task,registry,bot,note,hold}=world('journal',true);
  const scope=ensureScope('conversation',task.threadId),thread=task.threadId;
  note(thread,scope,'The desk keeps amber ledgers.');
  const generation=registry.begin(bot.id,thread);
  const guest=registry.resolve(`Bearer ${registry.mint({botId:bot.id,threadId:thread,generation,depth:0,kind:'memory',skillAuthoring:false,notOwnerAudience:true})}`)!;
  hold();
  new WritetimeFixture(database()).footprint(904,[scope]).reply(thread,'g-kept',2,{memLsn:1,footprint:904}).meta('deny_generation',1);
  const reader=freezeLineageReader({audience:lineageReaderAudience(memoryAccess(registry,guest,()=>store))});
  const verdict=()=>denyLookup(database(),{threadId:thread,lines:[{messageId:'g-kept',author:'generated' as const}]},reader).get('g-kept');
  expect(verdict(),'precondition: shown').toEqual({state:'shown'});
  const revision=store.memoryRosterRevision;
  expect(store.createTask(other.id,'Spare',false),'setup: another bot gets a task (a plain roster save)').not.toBeNull();
  expect(store.memoryRosterRevision,'setup: the roster revision moved').not.toBe(revision);
  expect(verdict(),'control: the held reader still shows the line').toEqual({state:'shown'});
});

// K (r7 Medium: deny-read.ts receiptVerdict, the other caller of lineageAudienceHasScope): the same held reader as L judges a disclosure
// receipt of the task's note, its ref built as the prompt builds it (disclosures.ts receiptLineageRef) and asked as the send fence asks it
// (send-fence.ts refsLookup on the turn's frozen reader). After the task leaves the bot, the receipt is withheld by its footprint.
it.each([['K',false],['KA',true]] as const)('%s receipt ref: the frozen non-owner lineage reader a turn holds withholds a receipt of the scope it lost',async(_row,active)=>{
  const {store,bot,other,task,registry,note,hold}=world('journal',active);
  const scope=ensureScope('conversation',task.threadId),thread=task.threadId;
  note(thread,scope,'The desk keeps amber ledgers.');
  const generation=registry.begin(bot.id,thread);
  const guest=registry.resolve(`Bearer ${registry.mint({botId:bot.id,threadId:thread,generation,depth:0,kind:'memory',skillAuthoring:false,notOwnerAudience:true})}`)!;
  hold();
  const meta=database().prepare('SELECT policy_revision AS p,deletion_epoch AS e FROM memory_meta WHERE id=1').get()!;
  new WritetimeFixture(database()).receipt('k-bundle',thread,'fixture','k-session',{policyRevision:Number(meta.p),deletionEpoch:Number(meta.e)});
  database().prepare('UPDATE memory_disclosures SET source_versions=? WHERE bundle_id=?').run(JSON.stringify([{id:`src-${thread}`,revision:1}]),'k-bundle');
  const ref=receiptLineageRef(database(),'k-bundle')!;
  const reader=freezeLineageReader({audience:lineageReaderAudience(memoryAccess(registry,guest,()=>store))});
  const verdict=()=>refsLookup(database(),[ref],reader,true);
  expect([ref.kind==='receipt'&&ref.scopeIds,reader.audience!.owner,verdict()],'precondition: a non-owner audience that is shown the task receipt').toEqual([[scope],false,{state:'shown'}]);
  expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
  expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  if(active)expect(store.bot(bot.id)!.threadId,'setup: the bot\'s own thread still names the moved task').toBe(task.threadId);
  expect(verdict(),'the held lineage reader after the loss withholds the receipt by its footprint').toEqual({state:'withheld',reason:'footprint'});
});

// R/M (Astra 9c1af167ce, n4:26325): the two other places a turn freezes a lineage reader on an issued view. R: a linked person's last
// resort (index.ts:18745 preparationLineageAudience) replays its transcript through that reader (index.ts:20640 roomTranscriptWithoutMemory).
// M: a non-owner room member's reader (index.ts:28476 finalizeRoomReader) on its access's view (index.ts:29054). Neither view came through
// lineageReaderAudience, so on 9c1af167ce lineageViewLive had no live check for it and passed: after the loss the held reader kept showing
// the line. Same store-level plain saves as L and S1 (MAIN-RULING n4:26292: no route moves a task; G guards the room half).
it.each([['R',false],['RA',true]] as const)('%s replay reader: the frozen last-resort reader of a linked person withholds a replayed line drawn from the task it lost',async(_row,active)=>{
  const {store,bot,other,task,hold}=world('journal',active);
  const thread=task.threadId,bindingId=observeVerifiedHuman({platform:'slack',connectionId:'fixture',authorityId:'team',userId:'guest'});
  linkHumanBinding(ownerMemoryTicket(),{bindingId,expectedRevision:1,as:'person'});
  bindHumanThread(thread,resolveHumanBinding(bindingId));
  const scope=ensureScope('conversation',thread);
  hold();
  const lines=new WritetimeFixture(database());
  // the line was made after the person was linked (linking bumps the policy watermark, deny-read.ts watermark)
  const made=Number(database().prepare("SELECT max(value) AS w FROM memory_lineage_lsn_meta WHERE key IN ('policy_bump_lsn','epoch_bump_lsn')").get()!.w);
  lines.footprint(903,[scope]).owner(thread,'p-ask',1).reply(thread,'r-lost',2,{memLsn:made,footprint:903}).meta('deny_generation',1);
  const reader=freezeLineageReader({audience:preparationLineageAudience(bot.id,thread,store,threadHumanPrincipal(thread),true)});
  const said=[{id:'p-ask',role:'user',kind:'text',text:'Which ledgers?',at:1},{id:'r-lost',role:'bot',kind:'text',text:'The desk keeps amber ledgers.',at:2}] as Message[];
  const replayed=()=>(roomTranscriptWithoutMemory(LineageAllowance.tool(1_000_000_000),thread,said,false,undefined,false,{whole:true,reader})?.messages??said).map(message=>message.id);
  expect([reader.audience!.personOnly,replayed()],'precondition: the person reader replays the line').toEqual([true,['p-ask','r-lost']]);
  expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
  expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  if(active)expect(store.bot(bot.id)!.threadId,'setup: the bot\'s own thread still names the moved task').toBe(task.threadId);
  expect(replayed(),'the held replay reader after the task left never replays the line drawn from it').toEqual(['p-ask']);
  expect(denyLookup(database(),{threadId:thread,lines:[{messageId:'r-lost',author:'generated' as const}]},reader).get('r-lost'),'it is withheld by its footprint').toEqual({state:'withheld',reason:'footprint'});
});

it('M room reader: the frozen non-owner room reader on its access view withholds a line drawn from the room it left',async()=>{
  const {store,bot,room,registry,hold}=world('boot');
  const scope=ensureScope('room',room.id),thread=room.threadId,generation=registry.begin(bot.id,thread);
  const member=registry.resolve(`Bearer ${registry.mint({botId:bot.id,threadId:thread,generation,depth:0,kind:'memory',skillAuthoring:false})}`)!;
  const access=memoryAccess(registry,member,()=>store);
  const lines=new WritetimeFixture(database());
  lines.footprint(904,[scope]).reply(thread,'m-lost',2,{memLsn:1,footprint:904}).meta('deny_generation',1);
  const reader=freezeLineageReader({audience:{owner:false,scopeIds:[],view:access.view,recallOnly:true}});
  const verdict=()=>denyLookup(database(),{threadId:thread,lines:[{messageId:'m-lost',author:'generated' as const}]},reader).get('m-lost');
  expect(verdict(),'precondition: the member reader is shown the line').toEqual({state:'shown'});
  hold();
  expect(store.patchGroup(room.id,{memberIds:[]}),'setup: the owner removes the bot').not.toBeNull();
  expect(verdict(),'the held room reader after the removal withholds the line by its footprint').toEqual({state:'withheld',reason:'footprint'});
});

// E/P: the two held-set pages searchMemory walks besides the word page (r5 rows H): E the eligible page (recall-view-index.ts:45) that
// readableAfter (search.ts:463) walks for a record past the helper's cut, and a cursor is sealed only if one is readable; P the pending page
// (recall-view-index.ts:58) that pendingMemoryHitsSliced (recent.ts:119) walks once the newest-first window cannot finish (more than
// RECENT_VISIT_ROWS rows: 2100 newer filler notes in the bot's own direct scope). After the task leaves the bot, the held search neither
// answers with the task's note nor issues a cursor for it.
it.each(['eligible','pending'] as const)('%s page: the held access no longer pages to the note of a task that left the bot',async page=>{
  const {store,bot,other,task,registry,direct,note,hold}=world('journal');
  const scope=ensureScope('conversation',task.threadId),handle=note(task.threadId,scope,'The desk keeps amber ledgers.');
  if(page==='pending'){
    database().prepare("INSERT INTO memory_projection_receipts(record_id,record_version,index_generation,lexical_status,embedding_status) VALUES (?,?,1,'pending','pending')").run(handle.id,handle.version);
    database().prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100) INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) SELECT 'filler-'||i,1,?,kind,'Plain filler words.','Plain filler words.','active',valid_from,created_at+i FROM n,memory_records WHERE id=?").run(ensureScope('conversation',bot.threadId),handle.id);
  }
  refreshRecallBearing(database(),store);await startRecallBearing(database(),store);
  hold();
  const held=memoryAccess(registry,direct,()=>store);
  const ask=page==='eligible'?{search:async()=>({hits:[],vectorRows:0,resumeAfter:''})}:bridge;
  const answer=async()=>{
    // eligible: words the note does not hold, so the recent scan (search.ts:391) never refuses it first and only the eligible walk decides
    try{const out=await searchMemory(page==='eligible'?'violet harbors':'amber ledgers',held,ask,{allowance:recallBudget(),lexical:null}) as {hits:Array<{text?:string}>;nextCursor?:string};return page==='eligible'?(out.nextCursor?'cursor':'no cursor'):out.hits.map(hit=>hit.text);}
    catch(error){return error instanceof Error?error.message:String(error);}
  };
  expect(await answer(),'precondition: the held access reaches the task note on this page').toEqual(page==='eligible'?'cursor':['The desk keeps amber ledgers.']);
  expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
  expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  expect(await answer(),'the held access after the task left is refused, it never pages to the note').toBe('MEMORY_SCOPE_DENIED');
});

// C control (bundle.ts:596 own checkpoints): a checkpoint is listed only for the access's OWN thread, so a turn that holds it runs in the
// task's thread; once the task leaves the bot that thread is no longer the bot's and the held access is refused (policy.ts rosterSeats),
// on base as well: measured, not a fault of the memo.
it('C checkpoint control: the held access of the task thread never bundles the checkpoint once the task left the bot',async()=>{
  const {store,bot,other,task,registry,note,hold}=world('journal');
  const scope=ensureScope('conversation',task.threadId),handle=note(task.threadId,scope,'The desk keeps amber ledgers.');
  database().prepare("UPDATE memory_records SET kind='checkpoint' WHERE id=?").run(handle.id);
  database().prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,record_id,record_version) VALUES (?,?,?,?,?)").run(threadCheckpointId(scope,task.threadId),scope,task.threadId,handle.id,handle.version);
  const generation=registry.begin(bot.id,task.threadId);
  const turn=registry.resolve(`Bearer ${registry.mint({botId:bot.id,threadId:task.threadId,generation,depth:0,kind:'memory',skillAuthoring:false})}`)!;
  hold();
  const held=memoryAccess(registry,turn,()=>store);
  const bundled=async()=>{try{return JSON.stringify(await buildMemoryBundle('amber ledgers',held,bridge,{allowance:recallBudget()}));}catch(error){return error instanceof Error?error.message:String(error);}};
  expect(await bundled(),'precondition: the held access bundles its thread checkpoint').toContain('The desk keeps amber ledgers.');
  expect(store.patchBot(bot.id,{tasks:bot.tasks!.filter(candidate=>candidate.threadId!==task.threadId)}),'setup: the task leaves the bot').not.toBeNull();
  expect(store.patchBot(other.id,{tasks:[...other.tasks!,task]}),'setup: the task joins the other bot').not.toBeNull();
  expect(await bundled(),'the held access after the task left never bundles the checkpoint').not.toContain('The desk keeps amber ledgers.');
});

it('a search finds the first note of a task when another connection reuses the last row without appending', async () => {
  const {store,bot,task,registry,direct}=world('journal');
  const db=database(),scope=ensureScope('conversation',task.threadId);
  db.prepare("INSERT INTO memory_records VALUES('last-candidate',1,?,'constraint','draft','owner-statement','candidate',0,1,NULL,NULL,1)").run(ensureScope('bot',bot.id));
  await startRecallBearing(db,store);
  const search=async()=>{
    const access=memoryAccess(registry,direct,()=>store);
    const result=await searchMemory('zephyr',access,bridge,{allowance:recallBudget()});
    return result.hits.map(hit=>hit.id);
  };
  expect(await search()).toEqual([]);
  const other=new DatabaseSync(db.location()!);
  try {
    other.exec('BEGIN IMMEDIATE');
    other.exec("DELETE FROM memory_records WHERE id='last-candidate'");
    other.prepare("INSERT INTO memory_records VALUES('new-note',1,?,'constraint','zephyr fixture first','owner-statement','active',1,1,NULL,NULL,1)").run(scope);
    other.exec('COMMIT');
  } finally { other.close(); }
  refreshRecallBearing(db,store);
  await startRecallBearing(db,store);
  expect(await search()).toEqual(['new-note']);
});
