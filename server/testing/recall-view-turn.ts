// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-scope (view/query hooks). Consumer owner: recall-scope (isolated HTTP acceptance fixture).
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect as defaultExpect } from 'vitest';
import { launchVerificationServer } from '../../scripts/control-murage.ts';
import { LEDGER_REFUSAL_LINE } from '../ledger-refusal-line.ts';
import { countControlSource, sendCountCommand } from './bounded-reads.ts';
const source=(name:string)=>JSON.stringify(new URL(`../${name}`,import.meta.url).href);
export const sharedRecallTeam = 'Fixture shared team';

/** A complete fake-engine turn on an isolated fixture, with a real nonempty recall. `sample`: the second (warm) turn, or the first (cold)
 * one, whose `scopeSets` counts the reader scope walks (oneindex.ts computeRecallScopes) the turn ran (MAIN :37641 (3), board :37667). */
/** H278 section 5 rows (DESIGN-H278-COLDROOM-1026.md) add notes C (the bot's main thread), O (its oldest task thread), R (a second room
 * of the bot), X1 (another bot's thread) and X5 (an own task thread that is also a room the bot is not in), and count U1: task entries
 * read inside recallMembershipSteps on the measured turn. */
/** Rows 4a/4b commit through a second connection to messages.db (a foreign writer); F gives the other bot N memory-holding task threads
 * and K gives this bot N of them; both count U2 = statements run inside recallMembershipSteps on the cold turn. */
export type LateRecallSample='late'|'lateEpoch'|'lateOtherTask'|'lateOwnTask'|'lateNewThread'|'lateJoin'|'lateSettings'|'lateRecert'|'lateRecertJoin'|'lateForget'|'latePartition'|'lateRollback'|'lateSaveTx'|'lateCiteOne'|'lateCiteMany'|'lateFootOne'|'lateFootMany'|'lateBurst'|'lateEarly';
export type RecallRowSample=LateRecallSample|'coldRow'|'emptyRow'|'ownEdit'|'warmRow'|'otherEdit'|'exclude'|'member'|'restart'|'restartAnchor'|'foreignAdd'|'foreignForget'|'foreignMem'|'shape'|'hide'|'desk'|'personCount'|'mountPlain'|'mountPartitioned'|'mountHome'|'mountHomeMany'|'mountProject'|'mountTeam'|'upgrade'|'warmAdd'|'budget';
export async function recallViewTurnSample(count:number,venue:'direct'|'room',sample:'warm'|'cold'|'afterEdit'|RecallRowSample='warm', heavy=false, expect=defaultExpect) {
  const late=sample.startsWith('late');
  const mount=sample.startsWith('mount');
  const upgrade=sample==='upgrade';
  const warmAdd=sample==='warmAdd';
  const hide=sample==='hide';
  const cites=sample.startsWith('lateCite')||sample.startsWith('lateFoot');
  const burst=sample==='lateBurst';
  const indexedFixture=sample==='coldRow'||burst;
  const busyBearing=sample==='lateBurst'||sample==='lateEarly';
  const row=!['warm','cold','afterEdit'].includes(sample);
  const instrumentation=`
    const fs=await import('node:fs'),path=await import('node:path');let store,active=false,finished=false,held,previousDigest,hiddenScope,recallBundle;
    if(${indexedFixture})await import(${source('testing/idle-load-preload.mjs')});
    if(${late||warmAdd}){process.env.FAKE_CLAUDE_HOLD_MARKER='late recall fixture';process.env.FAKE_CLAUDE_HOLD_GATE=path.join(process.env.MURAGE_DATA_DIR,'recall-release');process.env.FAKE_CLAUDE_HOLD_SEEN=path.join(process.env.MURAGE_DATA_DIR,'recall-held');}
    let work={scopeReads:0,ipcBytes:0,ipcMessages:0,hits:[],probes:0,candidates:0},scopeSets=0,holderReads=0,membershipReads=0,statements=0,nominationSeeks=0,hideRows=0,mountReads=0,mountStatements=0,mountDepth=0,mountAnswer,allocated=new Set(),schemas=[],u4=0,issuedEmpty=0,reconcileCalls=0,listRows=0,anchorRows=0,nonemptyPages=0,sourcePage=0,sqlCounts={};
    const {DatabaseSync,StatementSync}=await import('node:sqlite');
    if(${row})for(const m of ['get','all','run','iterate']){const o=StatementSync.prototype[m];StatementSync.prototype[m]=function(...a){const result=o.apply(this,a);if(active){const stack=String(new Error().stack);if(stack.includes('at recallMembershipSteps ')){statements++;const key=String(this.sourceSQL).slice(0,180);sqlCounts[key]=(sqlCounts[key]??0)+1;}if(stack.includes('at bearingRecallThreads '))nominationSeeks++;if(stack.includes('at refreshRecallBearing ')){
      const sql=String(this.sourceSQL);
      if(m==='all'&&sql.includes(' AS thread')&&/WHERE (?:r\\.)?rowid>/.test(sql)){
        listRows+=result.length;
        if(sql.includes('memory_sources'))sourcePage=result.length;
        else if(sourcePage||result.length)nonemptyPages++;
      }
      if(m==='get'&&sql.startsWith('SELECT (SELECT id FROM memory_'))anchorRows+=result?1:0;
    }if(m==='all'&&stack.includes('at humanThreadRows '))hideRows+=result.length;if(${mount}&&/recallThreads(?:Available)? /.test(stack)&&/excludedThreadIds|AS person/.test(this.sourceSQL))mountStatements++;}return result;};}
    const foreignAction=change=>{const other=new DatabaseSync(path.join(process.env.MURAGE_DATA_DIR,'messages.db'));try{other.exec('PRAGMA busy_timeout=10000');return change(other);}finally{other.close();}};
    const foreignWrite=(sql,...args)=>foreignAction(other=>other.prepare(sql).run(...args));
    globalThis.__recallViewProbe={reconcile:()=>{if(active)reconcileCalls++;},loadGate:async()=>{while(fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'recall-load-hold')))await new Promise(resolve=>setTimeout(resolve,10));},mount:work=>{mountDepth++;try{const value=work();if(active)mountAnswer=value;return value;}finally{mountDepth--;}},hold:(access,token)=>{if(active&&!held){held={access,token};u4=access.scopeIds.length;issuedEmpty=access.scopeIds.filter(id=>allocated.has(id)).length;}return access;},scopeSet:()=>{if(active)scopeSets++;},scope:()=>{if(active)work.scopeReads++;},send:m=>{if(active){work.ipcMessages++;work.ipcBytes+=Buffer.byteLength(JSON.stringify(m));}},result:h=>{if(active)work.hits.push(...h.map(r=>r.id));},failure:e=>{console.error('isolated-send-failure',String(e?.stack??e));return fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'recall-admission-failure.txt'),String(e?.stack??e));}};
    const {registerHooks}=await import('node:module');registerHooks({load(u,c,next){const r=next(u,c);if(typeof r.source!=='string'&&!Buffer.isBuffer(r.source))return r;let s=String(r.source);
      if(u.endsWith('/memory/scope-set.ts'))s=s.replace('if (input.view)',"const originalSend=send;send=m=>{globalThis.__recallViewProbe.send(m);originalSend(m);};if (input.view)");
      if(u.endsWith('/server/index.ts'))s=s.replaceAll('throw sendNoticeError("notRecorded", 503);','{globalThis.__recallViewProbe.failure(typeof error==="undefined"?new Error("isolated notice origin"):error);throw sendNoticeError("notRecorded", 503);}');
      if(${late||upgrade||warmAdd||hide}&&u.endsWith('/server/index.ts')){
        const at=/(function turnMemoryAccess[^\\n]+\\n  const token = [^\\n]+\\n)  return (memoryAccess[^\\n]+);/;
        if(!at.test(s))throw new Error('turn access observation moved');
        s=s.replace(at,'$1  return globalThis.__recallViewProbe.hold($2,token);');
      }
      if(${mount}&&u.endsWith('/server/index.ts')){
        const at='recallThreadsAvailable(turnMemoryAccess(botId, threadId, generation))';
        if(!s.includes(at))throw new Error('thread mount observation moved');
        s=s.replace(at,'globalThis.__recallViewProbe.mount(()=>'+at+')');
      }
      if(${upgrade}&&u.endsWith('/memory/policy.ts')){
        const at='    const required: Array<[MemoryScopeKind, string]> =';
        if(s.includes(at))s=s.replace(at,'    globalThis.__recallViewProbe.reconcile();\\n'+at);
      }
      if(${busyBearing}&&u.endsWith('/memory/recall-bearing.ts'))s=s.replace('await nextSlice();','await nextSlice(); await globalThis.__recallViewProbe.loadGate();');
      if(${late}&&u.endsWith('/memory/deny-read.ts'))s=s.replace('function lineageAudienceHasScope(','export function lineageAudienceHasScope(');
      if(u.endsWith('/memory/oneindex.ts')){const at='const steps=recallMembershipSteps(';if(s.split(at).length!==2)throw new Error('scope walk anchor moved');s=s.replace(at,'globalThis.__recallViewProbe.scopeSet();'+at);}
      if(u.endsWith('/memory/search.ts'))s=s.replace('return {hits:selected,','globalThis.__recallViewProbe.result(selected);return {hits:selected,');
      if(${burst}&&u.endsWith('/memory/bundle.ts')){
        const anchor='turnTrace(access.threadId).mark("memory.bundle.built");';
        if(!s.includes(anchor))throw new Error('memory bundle observation moved');
        s=s.replace(anchor,anchor+'globalThis.__observeRecallBundle(bundle);');
      }
      return {...r,source:s};}});
    globalThis.__observeRecallBundle=bundle=>{if(active)recallBundle={degradedReason:bundle.degradedReason};};
    const {Store}=await import(${source('store.ts')});const {database}=await import(${source('database.ts')});
    if(${mount})for(const name of ['deskTasks','teamTasks']){
      const read=Store.prototype[name];
      if(read)Store.prototype[name]=function(...args){
        return new Proxy(read.apply(this,args),{get(tasks,key,receiver){
          if(active&&mountDepth&&typeof key==='string'&&/^[0-9]+$/.test(key))mountReads++;
          return Reflect.get(tasks,key,receiver);
        }});
      };
    }
    if(${sample==='afterEdit'||sample==='ownEdit'||sample==='otherEdit'}){
      const taskIndex=Store.prototype.taskIndex;
      Store.prototype.taskIndex=function(...args){
        const index=taskIndex.apply(this,args);
        if(!active||!index||!String(new Error().stack).includes('Store.threadHolder'))return index;
        const threadIds=new Proxy(index.threadIds,{get(target,key,receiver){
          if(typeof key==='string'&&/^\\d+$/.test(key))holderReads++;
          return Reflect.get(target,key,receiver);
        }});
        return {...index,threadIds};
      };
    }
    const views=await import(${source('memory/recall-view.ts')});const {bootSettled}=await import(${source('after-listen.ts')});const {ensureScope}=await import(${source('memory/policy.ts')});const {scopeRow}=await import(${source('memory/scope-id.ts')});
    const policy=await import(${source('memory/policy.ts')});
    const {hydrateMemoryRecord}=await import(${source('memory/bundle.ts')});
    const {LineageAllowance}=await import(${source('memory/lineage-allowance.ts')});
    const {lineageAudienceHasScope}=await import(${source('memory/deny-read.ts')});
    const {proveRetainedSession}=await import(${source('memory/session-proof.ts')});
    const {stampFreshSession,WritetimeFixture}=await import(${source('memory/testing/writetime-fixture.ts')});
    const {captureSendReplayProof,confirmFreshReplaySession}=await import(${source('memory/replay-lineage.ts')});
    const memoryGet=async refs=>{
      if(!held)throw new Error('the real turn did not issue an access');
      const response=await fetch('http://127.0.0.1:'+process.env.MURAGE_PORT+'/api/internal/memory/get',{
        method:'POST',headers:{authorization:'Bearer '+held.token,'content-type':'application/json'},
        body:JSON.stringify({handles:refs.map(id=>({id,version:1}))}),
      });
      if(!response.ok)return [response.status,await response.text()];
      const answer=await response.json();
      return [response.status,answer.records?.map(record=>record.id)];
    };
    const footprint=(access,scopes,priorDigest='fixture-different-view')=>{
      const db=database(),threadId=access.threadId,driverInstance='verification',nativeSession='fixture-cited-session';
      stampFreshSession(db,threadId,driverInstance,nativeSession);
      confirmFreshReplaySession(threadId,driverInstance,nativeSession,captureSendReplayProof(threadId,[]));
      db.prepare('INSERT OR REPLACE INTO memory_session_state VALUES(?,?,?,0)').run(threadId,driverInstance,nativeSession);
      const seq=Number(db.prepare("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='memory_session_change_log'),0) AS seq").get().seq);
      const dg=Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='deny_generation'").get()?.value??0);
      const readerKey=JSON.stringify([access.botId,access.humanPrincipal,policy.memoryAccessIsOwnerAudience(access),policy.memoryAccessNotOwnerAudience(access),access.policyRevision,access.deletionEpoch]);
      db.prepare("INSERT OR REPLACE INTO memory_session_checks VALUES(?,?,?,?,0,?,0,?,?,?, ?,?,?,0,0,1)").run(threadId,driverInstance,nativeSession,readerKey,seq,
        access.view.viewId,access.view.generation,priorDigest,access.policyRevision,access.deletionEpoch,JSON.stringify({v:4,s:scopes,dg}));
      return proveRetainedSession(LineageAllowance.tool(),{threadId,driverInstance,nativeSession},{access,checkpoint:false});
    };
    const {spawnSync}=await import('node:child_process');
    const foreignForget=()=>{
      const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',
        'import {forgetMemory} from '+JSON.stringify(${source('memory/forget.ts')})+
        ';import {ownerMemoryTicket} from '+JSON.stringify(${source('memory/authority.ts')})+
        ';import {closeDatabase} from '+JSON.stringify(${source('database.ts')})+
        ';forgetMemory(ownerMemoryTicket(),{kind:"record",id:"fixture-recall-old"});closeDatabase();process.exit(0)'],{encoding:'utf8',timeout:20000});
      if(child.status!==0)throw new Error('fixture second-connection Forget failed: '+String(child.error?.message??child.stderr).slice(-1800));
    };
    const {transaction}=await import(${source('database.ts')});
    const {saveMemoryCandidate,approveMemory,ownerMemoryTicket}=await import(${source('memory/authority.ts')});
    const notifyOwnerSave=${indexedFixture}?(await import(${source('memory/jobs.ts')})).notifyOwnerSave:undefined;
    const forgetBurstNote=${burst}?(await import(${source('memory/forget.ts')})).forgetMemory:undefined;
    const bearingPath=${source('memory/recall-bearing.ts')};
    const bearingStatus=${burst}&&fs.existsSync(new URL(bearingPath))?(await import(bearingPath)).recallBearingStatus:undefined;
    const {setMemoryMode}=await import(${source('memory/repository.ts')});setMemoryMode('active');
    const {SendStore}=await import(${source('send-store.ts')});const accept=SendStore.prototype.accept;SendStore.prototype.accept=function(...a){try{return accept.apply(this,a);}catch(error){fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'recall-admission-failure.txt'),String(error?.stack??error));throw error;}};
    const finish=Store.prototype.finishSharingBoot;Store.prototype.finishSharingBoot=function(...a){store=this;return finish.apply(this,a);};
    const patch=Store.prototype.patchBot;Store.prototype.patchBot=function(id,p,...a){const r=patch.call(this,id,p,...a);if(p.unread===true&&Object.keys(p).length===1&&String(new Error().stack).includes('foldRuntimeEvent'))finished=true;return r;};
    const patchTask=Store.prototype.patchTask;Store.prototype.patchTask=function(id,thread,p,...a){const result=patchTask.call(this,id,thread,p,...a);if(p.unread===true&&Object.keys(p).length===1&&String(new Error().stack).includes('foldRuntimeEvent'))finished=true;return result;};
    ${countControlSource(`c=>{
      const dir=process.env.MURAGE_DATA_DIR;try{
      if(c.prepare){statements=0;nominationSeeks=0;const bot=store.bot(c.bot);const db=database();
        if(c.seed!==false){const scope=ensureScope('conversation',bot.tasks[${upgrade?1:0}].threadId);
        if(!${sample==='emptyRow'||mount})db.prepare("INSERT OR REPLACE INTO memory_records VALUES('fixture-recall-expected',1,?,'constraint','zephyr fixture reference','owner-statement','active',1,1,NULL,NULL,1)").run(scope);
        if(${row && sample!=='emptyRow' && !mount && !upgrade})for(const [id,kind,thread] of [['fixture-recall-old','conversation',c.old],['fixture-recall-side','conversation',c.side],['fixture-recall-foreign','conversation',c.foreign],['fixture-recall-alias','conversation',c.alias],...(c.projectFixture?[['fixture-recall-room','conversation',c.room]]:[])])
          db.prepare("INSERT OR REPLACE INTO memory_records VALUES(?,1,?,'constraint','zephyr fixture '||?,'owner-statement','active',1,1,NULL,NULL,1)").run(id,ensureScope(kind,thread),id);
        if(${burst}){
          const note=db.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','zephyr fixture '||?,'owner-statement','active',1,1,NULL,NULL,1)");
          for(const [id,thread] of [['fixture-recall-forgotten',c.old],['fixture-recall-excluded','fixture-owned-4'],['fixture-recall-removed',c.removed]])
            note.run(id,ensureScope('conversation',thread),id);
          forgetBurstNote(ownerMemoryTicket(),{kind:'record',id:'fixture-recall-forgotten'});
        }
        if(${indexedFixture}){
          const project=db.prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL)");
          for(const {id,version} of db.prepare("SELECT id,version FROM memory_records WHERE id GLOB 'fixture-recall-*' AND state='active'").all()){
            project.run(id,version);
            notifyOwnerSave(id,version);
          }
        }
        for(let n=0;n<c.personThreads;n++){
          const thread='fixture-person-'+n,scope=ensureScope('conversation',thread);
          db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'human-thread',?,1,'granted',?)").run('human-thread:'+thread,scope,thread,JSON.stringify({personId:'fixture-guest',bindingId:'fixture-binding',revision:1}));
        }
        if(${hide}){
          hiddenScope=ensureScope('room',c.sideId);
          db.prepare("INSERT INTO memory_records VALUES('fixture-hidden-room-note',1,?,'constraint','zephyr fixture room note','owner-statement','active',0,1,NULL,NULL,1)").run(hiddenScope);
        }
        // Rows F and K: memory-holding threads whose notes do not match the turn's query, so recall stays C, O, R and only the work can grow.
        if(c.bearing)transaction(writer=>{
          const insert=writer.prepare("INSERT OR REPLACE INTO memory_records VALUES(?,1,?,'constraint','quartz filler','owner-statement','active',0,1,NULL,NULL,1)");
          for(const t of store.bot(c.bearing).tasks.slice(c.bearing===c.bot?3:0))
            if(t.threadId!==c.alias)insert.run('fixture-bearing-'+t.threadId,ensureScope('conversation',t.threadId));
        });
        }
        const wrap=tasks=>new Proxy(tasks,{get(t,k,r){
          if(active&&typeof k==='string'&&/^[0-9]+$/.test(k)){
            work.scopeReads++;
            if(${mount}){if(mountDepth)mountReads++;}
            else if(${row}&&String(new Error().stack).includes('at recallMembershipSteps '))membershipReads++;
          }return Reflect.get(t,k,r);
        }});
        for(const bot0 of store.bots){bot0.tasks=wrap(bot0.tasks);store.taskActivityCounts(bot0);store.threadIdsForBot(bot0.id);store.threadHolder(bot0.threadId);store.taskByThread(bot0.id,bot0.threadId);}
        if(${mount})for(const group of store.groups){if(group.tasks)group.tasks=wrap(group.tasks);store.groupByThread(group.threadId);}
        void (c.early?Promise.resolve():bootSettled()).then(()=>{
          if(${upgrade}){
            const threads=bot.tasks.map(task=>task.threadId).filter(thread=>thread!==bot.threadId);
            allocated=new Set(db.prepare("SELECT id FROM memory_scopes s WHERE kind='conversation' AND owner_key IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM memory_records WHERE scope_id=s.id)").all(JSON.stringify(threads)).map(row=>row.id));
          }
          fs.writeFileSync(path.join(dir,'recall-ready.json'),JSON.stringify({allocated:allocated.size}));
        });}

      // Rows 1, 3a, 4d, 6, F and DR-desk compare U2 across sizes: the per-connection scope-id cache (memory/scope-id.ts) may or may not already hold a
      // bot's own scope when the turn starts (1 statement or 3, in either sample), so each bot's existing scope is resolved here first.
      if(c.arm&&${['foreignMem','coldRow','emptyRow','desk','lateBurst','upgrade','ownEdit'].includes(sample)})for(const b of store.bots)scopeRow(database(),'bot',b.id);
      if(c.arm)recallBundle=undefined;
      if(c.arm){held=undefined;reconcileCalls=0;listRows=0;anchorRows=0;nonemptyPages=0;sourcePage=0;sqlCounts={};schemas=${upgrade}?database().prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row=>row.name):[];finished=false;scopeSets=0;holderReads=0;membershipReads=0;statements=0;nominationSeeks=0;hideRows=0;mountReads=0;mountStatements=0;mountAnswer=undefined;work={scopeReads:0,ipcBytes:0,ipcMessages:0,hits:[],probes:0,candidates:0};globalThis.__recallBefore=views.recallViewCounters();active=true;fs.writeFileSync(path.join(dir,'recall-armed.json'),'true');}
      // Row 1 empty roster: where each recalled record lives (record kind, scope kind and scope owner), so the room route can show it is the room's own.
      if(c.finish&&${sample==='emptyRow'})fs.writeFileSync(path.join(dir,'recall-hit-scopes.json'),JSON.stringify(work.hits.map(id=>database().prepare("SELECT r.id,r.kind,r.assertion,s.kind AS scopeKind,s.owner_key AS owner FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.id=?").get(id)??{id})));
      if(c.finish&&${burst})fs.writeFileSync(path.join(dir,'recall-bundle.json'),JSON.stringify({bundle:recallBundle,bearingPartial:bearingStatus?.(database())?.partial}));
      if(c.finish){active=false;if(${warmAdd}&&c.cold)previousDigest=held?.access.view.digest;const sameTables=!${upgrade}||JSON.stringify(schemas)===JSON.stringify(database().prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row=>row.name));const n=views.recallViewCounters(),b=globalThis.__recallBefore;work.probes=n.membershipProbes-b.membershipProbes;work.candidates=n.candidateVisits-b.candidateVisits;fs.writeFileSync(path.join(dir,'recall-counts.json'),JSON.stringify(${row}?{...work,scopeSets,holderReads,membershipReads,statements,nominationSeeks,hideRows,mountReads,mountStatements,mountAnswer,u4,issuedEmpty,reconcileCalls,sameTables,listRows,anchorRows,nonemptyPages,sqlCounts,hiddenIssued:held?.access.scopeIds.includes(hiddenScope)}:c.cold?{...work,scopeSets,...${sample==='afterEdit'}?{holderReads}:{}}:work));}
      if(c.mountTeam){
        void import(${source('team-identities.ts')}).then(({teamIdFor})=>{
          fs.writeFileSync(path.join(dir,'recall-team.json'),JSON.stringify(teamIdFor('Fixture team')));
        }).catch(error=>fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error)));
      }
      if(c.moveProject){
        foreignWrite("INSERT INTO project_settings(group_id,mode,parts,work_roots,work_profile,run_state,updated_at) VALUES(?,'ongoing','{}','[]','ask','running',1)",c.moveProject);
        fs.writeFileSync(path.join(dir,'recall-project.json'),'true');
      }
      if(c.clearProject){
        foreignWrite("DELETE FROM project_settings WHERE group_id=?",c.clearProject);
        fs.writeFileSync(path.join(dir,'recall-cleared.json'),'true');
      }
      if(c.wide){
        const access=held.access;
        if(!previousDigest)throw new Error('ordinary warm turn supplied no first digest');
        fs.writeFileSync(path.join(dir,'recall-wide.json'),JSON.stringify({
          moved:previousDigest!==access.view.digest,proof:footprint(access,'wide',previousDigest),
        }));
      }
      // Row 5c: the newest record row (a candidate) is deleted by another connection and two rows are committed after it, so the
      // bearing list's anchor row now holds a different record and its next catch-up reloads (design 2.3, 2.4).
      if(c.anchorCandidate){
        foreignWrite("INSERT INTO memory_records VALUES('fixture-anchor-candidate',1,?,'constraint','quartz candidate','owner-statement','candidate',0,1,NULL,NULL,1)",ensureScope('conversation',c.anchorCandidate));
        fs.writeFileSync(path.join(dir,'recall-anchor.json'),'true');
      }
      if(c.anchorMove){
        const scope=ensureScope('conversation',c.anchorMove);
        const newest=database().prepare('SELECT id FROM memory_records ORDER BY rowid DESC LIMIT 1').get()?.id;
        foreignAction(other=>{
          other.exec('BEGIN IMMEDIATE');
          other.prepare("DELETE FROM memory_records WHERE id='fixture-anchor-candidate'").run();
          const insert=other.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','quartz filler','owner-statement','active',0,1,NULL,NULL,1)");
          for(const id of ['fixture-anchor-1','fixture-anchor-2'])insert.run(id,scope);
          other.exec('COMMIT');
        });
        fs.writeFileSync(path.join(dir,'recall-anchor.json'),JSON.stringify({newest}));
      }
      if(c.bearingStatus)void (async()=>{
        const bearingPath=${source('memory/recall-bearing.ts')};
        if(fs.existsSync(new URL(bearingPath))){
          const {recallBearingStatus}=await import(bearingPath);
          while(recallBearingStatus(database())?.partial)await new Promise(resolve=>setTimeout(resolve,10));
        }
        fs.writeFileSync(path.join(dir,'recall-bearing-ready.json'),'true');
      })().catch(error=>fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error)));
      if(c.wordsReady)void (async()=>{
        const {lexicalPage}=await import(${source('memory/index-reader.ts')});
        const id='fixture-recall-expected';
        const scope=database().prepare('SELECT scope_id FROM memory_records WHERE id=? AND version=1').get(id).scope_id;
        while(!lexicalPage('reference',[scope],1)?.hits.some(hit=>hit.id===id))await new Promise(resolve=>setTimeout(resolve,10));
        fs.writeFileSync(path.join(dir,'recall-words-ready.json'),'true');
      })().catch(error=>fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error)));
      if(c.pendingCites){
        const db=database(),scope=ensureScope('conversation',c.thread);
        const scopes=store.bot(c.bot).tasks.filter(task=>task.threadId!==c.alias&&task.threadId!==c.thread).slice(0,100).map(task=>ensureScope('conversation',task.threadId));
        foreignAction(other=>{
          other.exec('BEGIN IMMEDIATE');
          const source=other.prepare("INSERT INTO memory_sources VALUES(?,?,?,NULL,NULL,1,'fixture','text','owner','ok',NULL,'active')");
          const record=other.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','quartz fixture cite','owner-statement','active',0,1,NULL,NULL,1)");
          for(let n=0;n<150;n++){
            source.run('fixture-cite-source-'+n,scope,c.thread);
            record.run('fixture-cite-record-'+n,scopes[n]??scope);
          }
          other.exec('COMMIT');
        });
        fs.writeFileSync(path.join(dir,'recall-pending.json'),JSON.stringify(scopes));
      }
      if(c.citeCommit){
        const scope=ensureScope('conversation',c.thread);
        foreignWrite("INSERT INTO memory_records VALUES(?,1,?,'constraint','quartz later cite','owner-statement','active',0,1,NULL,NULL,1)",'fixture-cite-commit-'+c.citeCommit,scope);
        fs.writeFileSync(path.join(dir,'recall-cite-commit.json'),'true');
      }
      if(c.citeRead)void (async()=>{
        const outcome=await memoryGet(c.citeRead.ids);
        const proof=c.citeRead.scopes?footprint(held.access,c.citeRead.scopes):undefined;
        fs.writeFileSync(path.join(dir,'recall-cite-read.json'),JSON.stringify({outcome,proof}));
      })().catch(error=>fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error)));
      if(c.burst){
        const peer=store.bot(c.peer),db=database();
        const scopes=peer.tasks.map(task=>ensureScope('conversation',task.threadId));
        const last=ensureScope('conversation','fixture-owned-3');
        foreignAction(other=>{
          other.exec('BEGIN IMMEDIATE');
          const fill=other.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','quartz burst filler','owner-statement','active',0,1,NULL,NULL,1)");
          for(let i=0;i<512;i++)fill.run('fixture-backlog-'+i,scopes[0]);
          for(const [i,scope] of scopes.entries())fill.run('fixture-burst-'+i,scope);
          other.prepare("INSERT INTO memory_records VALUES('fixture-recall-late',1,?,'constraint','zephyr fixture late','owner-statement','active',0,1,NULL,NULL,1)").run(last);
          other.exec('COMMIT');
        });
        fs.writeFileSync(path.join(dir,'recall-burst.json'),JSON.stringify(last));
      }
      if(c.rollback){
        const db=database(),scope=ensureScope('conversation','fixture-owned-3'),committed=ensureScope('conversation','fixture-owned-4'),note=(writer,id,place)=>{
          writer.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','zephyr transaction record','owner-statement','active',0,1,NULL,NULL,1)").run(id,place);
        };
        let hydration,reads;
        db.exec('BEGIN');
        try{
          note(db,'fixture-rollback-note',scope);
          db.prepare("INSERT INTO memory_scope_bindings VALUES('fixture-transaction-grant',?,'bot',?,1,'granted','{}')").run(scope,c.rollback);
          const before=listRows,access=policy.revalidateMemoryAccess(held.access);
          hydration=hydrateMemoryRecord('fixture-rollback-note',1,access,{allowance:LineageAllowance.tool(),agent:true}).id;
          reads=listRows-before;
        }finally{db.exec('ROLLBACK');}
        foreignAction(other=>note(other,'fixture-recall-late',committed));
        fs.writeFileSync(path.join(dir,'recall-rollback.json'),JSON.stringify({hydration,reads}));
      }
      if(c.saveTx){
        const thread='fixture-owned-3',scope=ensureScope('conversation',thread);
        let id,saved,after;
        const first=scopeSets,before=listRows;
        transaction(writer=>{
          writer.prepare("INSERT INTO memory_scope_bindings VALUES('fixture-save-grant',?,'bot',?,1,'granted','{}')").run(scope,c.saveTx);
          const fresh=policy.revalidateMemoryAccess(held.access);
          const fixture=new WritetimeFixture(writer);
          fixture.source('fixture-save-evidence',scope,{kind:'import'});
          id=saveMemoryCandidate('words',[{sourceId:'fixture-save-evidence',revision:1,startByte:0,endByte:5}],'fixture-transaction',fresh);
          policy.assertMemoryAccess(fresh,scope);
          approveMemory(ownerMemoryTicket(),id,1);
          saved=hydrateMemoryRecord(id,1,fresh,{allowance:LineageAllowance.tool(),agent:true}).id===id;
        });
        const constructs=scopeSets-first;
        transaction(()=>{policy.accessIncludesRoom(held.access);after=scopeSets-first;});
        fs.writeFileSync(path.join(dir,'recall-save-tx.json'),JSON.stringify({saved,constructs,after,reads:listRows-before}));
      }
      if(c.lateWrite){
        const scope=database().prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(c.lateWrite)?.id;
        if(!scope)throw new Error('late fixture scope did not exist');
        foreignWrite("INSERT INTO memory_records VALUES('fixture-recall-late',1,?,'constraint','zephyr fixture late','owner-statement','active',1,1,NULL,NULL,1)",scope);
        fs.writeFileSync(path.join(dir,'recall-written.json'),JSON.stringify(scope));
      }
      if(c.grant){
        const scope=ensureScope('bot',c.grant);
        foreignWrite("INSERT INTO memory_scope_bindings VALUES('fixture-late-grant',?,'bot',?,1,'granted','{}')",scope,c.grant);
        fs.writeFileSync(path.join(dir,'recall-grant.json'),'true');
      }
      if(c.forgetHeld){
        foreignForget();
        fs.writeFileSync(path.join(dir,'recall-forgotten.json'),'true');
      }
      if(c.lateCheck)void (async()=>{
        if(!held)throw new Error('the real turn did not issue an access');
        const result={},record={kind:'record',id:c.lateCheck.id,version:1};
        const tryRead=fn=>{try{return fn();}catch(error){return String(error.message);}};
        result.original=tryRead(()=>policy.memoryAccessHasScope(held.access,c.lateCheck.scope));
        let access=held.access;
        if(c.lateCheck.recert)access=policy.revalidateMemoryAccess(access);
        result.listed=access.scopeIds.includes(c.lateCheck.scope);
        result.held=tryRead(()=>policy.memoryAccessHasScope(access,c.lateCheck.scope));
        result.hydration=tryRead(()=>hydrateMemoryRecord(record.id,record.version,access,{allowance:LineageAllowance.tool(),agent:true}).id);
        result.lineage=tryRead(()=>lineageAudienceHasScope(database(),policy.lineageReaderAudience(access),c.lateCheck.scope));
        if(c.lateCheck.tool)result.tool=await memoryGet([record.id]);
        if(c.lateCheck.proof)result.proof=footprint(access,[c.lateCheck.scope]);
        fs.writeFileSync(path.join(dir,'recall-late.json'),JSON.stringify(result));
      })().catch(error=>fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error)));
      if(c.foreign==='add')foreignWrite("INSERT INTO memory_records VALUES('fixture-recall-first',1,?,'constraint','zephyr fixture first','owner-statement','active',1,1,NULL,NULL,1)",c.scope);
      if(c.foreign==='forget')foreignForget();
      if(c.foreign)fs.writeFileSync(path.join(dir,'recall-foreign.json'),'true');
      if(c.scopeOf)fs.writeFileSync(path.join(dir,'recall-scope.json'),JSON.stringify(ensureScope('conversation',c.scopeOf)));
      if(c.poll)fs.writeFileSync(path.join(dir,'recall-finished.json'),JSON.stringify(finished));
      }catch(error){fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error));}
    }`)}
  `;
  const tip=await launchVerificationServer(indexedFixture?process.env:{},undefined,{instrumentationSource:instrumentation});
  let fixture=tip, legacy:typeof tip|undefined;
  let headers:Record<string,string>={};
  const api=async(method:string,path:string,body?:unknown)=>{const response=await fetch(fixture.info.url+path,{method,headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {status:response.status,body:await response.json() as any};};
  const file=(name:string)=>join(fixture.info.dataDir,name);
  const control=async(command:object,name:string)=>{writeFileSync(file(name),'null');sendCountCommand(fixture.info.dataDir,command);const failed=()=>existsSync(file('recall-control-error.txt'))?readFileSync(file('recall-control-error.txt'),'utf8'):'';
    try{await expect.poll(()=>failed()||JSON.parse(readFileSync(file(name),'utf8')),{timeout:20_000}).not.toBeNull();}catch(error){console.error('isolated control diagnostics',readFileSync(fixture.info.logPath,'utf8').slice(-5000));throw error;}
    expect(failed(),'control command threw in the server').toBe('');};
  const transfer=async(to:typeof tip)=>{
    await fixture.stop();
    for(const name of ['bots.json','groups.json','messages.db','messages.db-wal','messages.db-shm','skill-state']){
      const from=file(name), dest=join(to.info.dataDir,name);
      if(existsSync(from))cpSync(from,dest,{recursive:name==='skill-state',verbatimSymlinks:true});
      else if(name!=='skill-state')rmSync(dest,{force:true});
    }
    fixture=to;
  };
  try {
    if(upgrade){
      const root=process.env.MURAGE_TEST_R25_ROOT;
      if(!root||!existsSync(join(root,'node_modules')))throw new Error('row 6 requires the exact 1.0.25 verification checkout');
      const old=await import(pathToFileURL(join(root,'scripts','control-murage.ts')).href) as typeof import('../../scripts/control-murage.ts');
      const legacyInstrumentation=instrumentation.replaceAll(new URL('../',import.meta.url).href,pathToFileURL(join(root,'server')+'/').href);
      legacy=await old.launchVerificationServer({},undefined,{instrumentationSource:legacyInstrumentation});
      await tip.stop();
      fixture=legacy;
    }
    headers={'x-murage-surface':'desktop','x-murage-surface-secret':(await api('GET','/api/desktop-secret')).body.secret};
    const model=(await api('GET','/api/instances')).body.instances.find((i:any)=>i.instanceId==='verification').models.options[0].id;
    const bot=(await api('POST','/api/bots',{name:'Reader',modelSelection:{instanceId:'verification',model}})).body.bot;
    const room=(await api('POST','/api/groups',{name:'Room',memberIds:[bot.id],setup:{bulletin:'',defaultResponder:{kind:'member',botId:bot.id}}})).body.group;
    const other=row?(await api('POST','/api/bots',{name:'Other',modelSelection:{instanceId:'verification',model}})).body.bot:undefined;
    const side=row?(await api('POST','/api/groups',{name:'Side',memberIds:sample==='lateJoin'||sample==='lateRecertJoin'?[other.id]:[bot.id,other.id],setup:{bulletin:'',defaultResponder:{kind:'member',botId:other.id}}})).body.group:undefined;
    const elsewhere=row?(await api('POST','/api/groups',{name:'Elsewhere',memberIds:[other.id],setup:{bulletin:'',defaultResponder:{kind:'member',botId:other.id}}})).body.group:undefined;
    const removed=burst?(await api('POST','/api/groups',{name:'Removed',memberIds:[bot.id,other.id],setup:{bulletin:'',defaultResponder:{kind:'member',botId:other.id}}})).body.group:undefined;
    let mountTeam: string|undefined;
    if(sample==='mountTeam'){
      await control({mountTeam:true},'recall-team.json');
      mountTeam=JSON.parse(readFileSync(file('recall-team.json'),'utf8'));
    }
    await fixture.stop();const bots=JSON.parse(readFileSync(file('bots.json'),'utf8')),target=bots.find((b:any)=>b.id===bot.id),template=target.tasks[0];
    // Row fixtures: task 1 is the oldest task thread (O) and task 2 is also Elsewhere's thread (X5, held by a room the bot is not in).
    // Row F holds this bot at 10 tasks and gives the other bot `count` task threads instead.
    const own=sample==='foreignMem'?10:cites?110:sample==='lateBurst'?5_000:count+(upgrade?1:0);
    target.tasks=Array.from({length:own},(_,n)=>({...template,threadId:n?row&&!upgrade&&!mount&&(!late||burst)&&n===2?elsewhere.threadId:`fixture-owned-${n}`:bot.threadId}));
    const personThreads=sample==='hide'?1:sample==='personCount'?count:0;
    const joining=sample==='lateJoin'||sample==='lateRecertJoin';
    const partition=sample==='latePartition';
    if(partition)target.partitionedAt=1;
    if(mount&&sample!=='mountPlain')target.partitionedAt=1;
    if(personThreads||sample==='desk'||joining||mount||partition){
      const groups=JSON.parse(readFileSync(file('groups.json'),'utf8'));
      const related=groups.find((item:any)=>item.id===side.id);
      if(mount)related.tasks=Array.from({length:count},(_,n)=>({...related.tasks[0],threadId:`fixture-room-mount-${n}`}));
      if(mountTeam){
        target.section='Fixture home';
        target.sharedWith={mode:'all',teams:[]};
        target.tasks[0].sharedWork={teamId:mountTeam,createdAt:1};
        bots.find((item:any)=>item.id===other.id).section='Fixture team';
      }
      if(joining||partition&&venue==='direct')related.tasks=[...related.tasks,{...related.tasks[0],threadId:'fixture-joined-thread'}];
      if(personThreads)related.tasks=Array.from({length:personThreads},(_,n)=>({...related.tasks[0],threadId:`fixture-person-${n}`}));
      if(sample==='desk'||sample==='mountProject'){
        if(sample==='mountProject')related.section='Fixture project';
        related.channelProject={goal:'Fixture goal',status:'active',startedAt:1,updatedAt:1};
        target.tasks[sample==='desk'?4:0].channelProjectDesk={groupId:side.id};
      }
      if(partition){
        const project=venue==='direct'?related:groups.find((item:any)=>item.id===room.id);
        project.section='Fixture project';
        if(venue==='direct')project.channelProject={goal:'Fixture goal',status:'active',startedAt:1,updatedAt:1};
        target.tasks[venue==='direct'?4:3].channelProjectDesk={groupId:project.id};
      }
      writeFileSync(file('groups.json'),JSON.stringify(groups));
    }
    if(sample==='foreignMem'||sample==='lateBurst'){const peer=bots.find((b:any)=>b.id===other.id);peer.tasks=Array.from({length:count},(_,n)=>({...peer.tasks[0],threadId:n?`fixture-peer-${n}`:other.threadId}));}
    writeFileSync(file('bots.json'),JSON.stringify(bots));
    const boot=async(seed=true,early=false)=>{
      // A restarted server must not replay the previous process's last control command before its Store exists.
      rmSync(file('count-control.json'),{force:true});
      try{await fixture.restart();}catch(error){
        console.error('recall boot diagnostics',readFileSync(fixture.info.logPath,'utf8').split('\n').filter(line=>/Error:|ERR_/.test(line)).slice(-10).join('\n'));
        throw error;
      }
      headers={'x-murage-surface':'desktop','x-murage-surface-secret':(await api('GET','/api/desktop-secret')).body.secret};
      await control({prepare:true,seed,early,bot:bot.id,room:room.threadId,old:'fixture-owned-1',side:side?.threadId,sideId:side?.id,foreign:other?.threadId,alias:elsewhere?.threadId,removed:removed?.threadId,bearing:sample==='foreignMem'?other.id:sample==='shape'||sample==='budget'||busyBearing&&heavy?bot.id:undefined,personThreads,projectFixture:!!personThreads||sample==='desk'},'recall-ready.json');
      if(indexedFixture&&seed)await expect.poll(()=>{
        const db=new DatabaseSync(file('messages.db'),{readOnly:true});
        try {
          return db.prepare(`SELECT r.id FROM memory_records r WHERE r.id GLOB 'fixture-recall-*' AND r.state='active'
            AND NOT EXISTS (SELECT 1 FROM memory_projection_receipts p WHERE p.record_id=r.id AND p.record_version=r.version AND p.lexical_status='indexed')`).all();
        } finally { db.close(); }
      },{timeout:20_000,message:'the preexisting fixture notes have reached the word index'}).toEqual([]);
      if(upgrade)expect(JSON.parse(readFileSync(file('recall-ready.json'),'utf8')).allocated,"allocated empty past-task scopes").toBe(count-1);
    };
    await boot();
    if(burst){
      expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds:['fixture-owned-4']})).status).toBe(200);
      expect((await api('PATCH',`/api/groups/${removed.id}`,{memberIds:[other.id]})).status).toBe(200);
    }
    if(legacy){await transfer(tip);await boot(false);}
    if(partition&&venue==='direct')await control({clearProject:side.id},'recall-cleared.json');

    if(sample==='foreignMem'||sample==='shape'||sample==='budget'||sample==='lateBurst'||warmAdd){await fixture.stop();await boot(false);}
    if(sample==='lateEarly'){
      await fixture.stop();writeFileSync(file('recall-load-hold'),'true');await boot(false,true);
    }
    if(burst)writeFileSync(file('recall-load-hold'),'true');
    let citationScopes: string[]=[];
    if(cites){
      await fixture.stop();await boot(false);
      expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds:[venue==='direct'?bot.threadId:room.threadId]})).status).toBe(200);
      await control({pendingCites:true,thread:bot.threadId,bot:bot.id,alias:elsewhere.threadId},'recall-pending.json');
      citationScopes=JSON.parse(readFileSync(file('recall-pending.json'),'utf8'));
    }
    if(warmAdd)expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds:[venue==='direct'?bot.threadId:room.threadId]})).status).toBe(200);
    if(burst){
      await control({burst:true,peer:other.id},'recall-burst.json');
      // The restarted reader can open the indexed notes while the bearing catch-up remains held.
      await control({wordsReady:true},'recall-words-ready.json');
    }

    if(sample==='mountHome'||sample==='mountHomeMany'||sample==='mountProject'||sample==='mountTeam'){
      const excludedThreadIds=[bot.threadId];
      if(sample==='mountHomeMany')for(let n=1;n<=5;n++)excludedThreadIds.push('fixture-owned-'+n);
      expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds})).status).toBe(200);
    }
    if(sample==='lateSettings')expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds:['fixture-owned-3']})).status).toBe(200);
    if(sample==='afterEdit'||sample==='ownEdit')expect((await api('POST',`/api/bots/${bot.id}/tasks`,{title:'Another task'})).status).toBe(201);
    if(sample==='otherEdit')expect((await api('POST',`/api/bots/${other.id}/tasks`,{title:'Another task'})).status).toBe(201);
    // Row 5 (design: stop, start, wait boot settled, turn): the turn waits for the bearing index load; an early turn is row 5b.
    // Like every other restart here it does not seed again: INSERT OR REPLACE of the fixture notes would delete the bearing
    // list's anchor row after the load, so the turn's catch-up would reload (design 2.3), which a real restart never does.
    if(sample==='restart'){await fixture.stop();await boot(false);await control({bearingStatus:true},'recall-bearing-ready.json');}
    if(sample==='restartAnchor'){
      await control({anchorCandidate:other.threadId},'recall-anchor.json');
      await fixture.stop();await boot(false);await control({bearingStatus:true},'recall-bearing-ready.json');
      await control({anchorMove:other.threadId},'recall-anchor.json');
      expect(JSON.parse(readFileSync(file('recall-anchor.json'),'utf8')).newest,'the deleted candidate was the newest record row').toBe('fixture-anchor-candidate');
    }
    const directThread=sample==='desk'||partition?'fixture-owned-4':bot.threadId;
    const messages = async () => {
      const threadId = venue === 'room' ? room.threadId : directThread;
      const response = await api('GET', `/api/threads/${threadId}/messages?limit=20`);
      expect(response.status).toBe(200);
      return response.body.messages as Array<{role: string; kind: string; text?: string; tool?: {name?: string; ok?: boolean}}>;
    };
    let lateResult: unknown;
    const exerciseHeldAccess = async () => {
      await expect.poll(()=>existsSync(file('recall-held')),{timeout:30_000}).toBe(true);
      if(cites){
        const num=sample==='lateCiteMany'?100:1,proofScopes=sample.startsWith('lateFoot')?citationScopes.slice(0,sample==='lateFootMany'?32:1):undefined;
        const outcomes=[];
        for(let i=1;i<=10;i++){
          await control({citeCommit:i,thread:bot.threadId},'recall-cite-commit.json');
          if(num===100&&i%2===1){
            const ids=Array.from({length:20},(_,n)=>'fixture-cite-record-'+((i-1)*10+n));
            await control({citeRead:{ids}},'recall-cite-read.json');
            outcomes.push(JSON.parse(readFileSync(file('recall-cite-read.json'),'utf8')));
          }
        }
        await control({citeRead:{ids:['fixture-cite-record-0'],scopes:proofScopes}},'recall-cite-read.json');
        outcomes.push(JSON.parse(readFileSync(file('recall-cite-read.json'),'utf8')));
        lateResult=outcomes;
        writeFileSync(file('recall-release'),'true');
        return;
      }
      if(sample==='lateSaveTx'){
        await control({saveTx:other.id},'recall-save-tx.json');
        lateResult=JSON.parse(readFileSync(file('recall-save-tx.json'),'utf8'));
        writeFileSync(file('recall-release'),'true');
        return;
      }
      if(sample==='lateRollback'){
        await control({rollback:other.id},'recall-rollback.json');
        lateResult=JSON.parse(readFileSync(file('recall-rollback.json'),'utf8'));
        writeFileSync(file('recall-release'),'true');
        return;
      }
      if(busyBearing){
        if(!burst)await control({scopeOf:'fixture-owned-1'},'recall-scope.json');
        const scope=JSON.parse(readFileSync(file(burst?'recall-burst.json':'recall-scope.json'),'utf8'));
        await control({lateCheck:{scope,id:burst?'fixture-recall-late':'fixture-recall-old',tool:true}},'recall-late.json');
        lateResult=JSON.parse(readFileSync(file('recall-late.json'),'utf8'));
        writeFileSync(file('recall-release'),'true');
        return;
      }
      let target='fixture-owned-3';
      if(sample==='lateOtherTask'||sample==='lateOwnTask'||sample==='lateNewThread'){
        const created=await api('POST',`/api/bots/${sample==='lateOtherTask'?other.id:bot.id}/tasks`,{title:'Another task'});
        expect(created.status).toBe(201);
        if(sample==='lateNewThread')target=created.body.task.threadId;
      }
      if(sample==='lateJoin'||sample==='lateRecertJoin'){
        expect((await api('PATCH',`/api/groups/${side.id}`,{memberIds:[bot.id,other.id]})).status).toBe(200);
        target='fixture-joined-thread';
      }
      if(sample==='lateEpoch'||sample==='lateRecert'||sample==='lateRecertJoin')await control({grant:other.id},'recall-grant.json');
      if(partition){
        target=venue==='direct'?'fixture-joined-thread':'fixture-owned-3';
        await control({moveProject:venue==='direct'?side.id:room.id},'recall-project.json');
      }
      if(sample==='lateSettings')expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds:[]})).status).toBe(200);
      const forget=sample==='lateForget';
      let scope;
      if(forget){
        await control({scopeOf:'fixture-owned-1'},'recall-scope.json');
        scope=JSON.parse(readFileSync(file('recall-scope.json'),'utf8'));
        await control({forgetHeld:true},'recall-forgotten.json');
      }else{
        await control({lateWrite:target},'recall-written.json');
        scope=JSON.parse(readFileSync(file('recall-written.json'),'utf8'));
      }
      await control({lateCheck:{scope,id:forget?'fixture-recall-old':'fixture-recall-late',
        recert:sample==='lateRecert'||sample==='lateRecertJoin',tool:sample==='late'||forget,proof:sample==='late'}},'recall-late.json');
      lateResult=JSON.parse(readFileSync(file('recall-late.json'),'utf8'));
      writeFileSync(file('recall-release'),'true');
    };
    let started=0,firstReplyMs=0,refused=false;
    const refusal = (row: {role: string; kind: string; text?: string}) => row.role === 'bot' && row.kind === 'text' && row.text === LEDGER_REFUSAL_LINE;
    const turn = async (replies: number) => {
      writeFileSync(file('recall-finished.json'), 'false');
      await control({arm:true}, 'recall-armed.json');
      if(replies===1)started=performance.now();
      const sent=await api('POST',venue==='room'?`/api/groups/${room.id}/messages`:`/api/bots/${bot.id}/messages`,{text:(late&&replies===1||warmAdd&&replies===2)?'zephyr late recall fixture':upgrade?'zephyr recall phase '+replies:'zephyr',...venue==='direct'?{threadId:directThread}:{}});
      if(sent.status!==202)console.error('isolated admission diagnostics',readFileSync(fixture.info.logPath,'utf8').slice(-10000));
      expect(sent.status,JSON.stringify(sent.body)+(existsSync(file('recall-admission-failure.txt'))?readFileSync(file('recall-admission-failure.txt'),'utf8'):'')).toBe(202);
      if(late&&replies===1)await exerciseHeldAccess();
      if(warmAdd&&replies===2){
        await expect.poll(()=>existsSync(file('recall-held')),{timeout:30_000}).toBe(true);
        await control({wide:true},'recall-wide.json');
        lateResult=JSON.parse(readFileSync(file('recall-wide.json'),'utf8'));
        writeFileSync(file('recall-release'),'true');
      }
      const prior = refused ? 1 : 0;
      await expect.poll(async () => {
        sendCountCommand(fixture.info.dataDir, {poll:true});
        await new Promise(resolve => setTimeout(resolve, 100));
        if (JSON.parse(readFileSync(file('recall-finished.json'), 'utf8'))) return true;
        const rows = await messages();
        return rows.filter(refusal).length > prior || rows.some(row => row.role === 'bot' && row.tool?.ok === false &&
          (row.tool.name?.startsWith('error: ') || row.tool.name?.startsWith(`${bot.name} could not answer: `)));
      }, {timeout:90_000}).toBe(true);
      const rows = await messages(), answers = rows.filter(row => row.role === 'bot' && row.kind === 'text' && row.text === 'hello from fake claude');
      // 4b mid-turn: a turn whose prompt already showed the record Forget removes is ended by the retained fence with the refusal line
      // (send-fence.ts). Only the held turn of that row may end so, and then it delivers no reply; every other turn must answer.
      const refusals = rows.filter(refusal).length;
      expect(refusals - prior, 'refusal lines on this turn').toBe(sample === 'lateForget' && replies === 1 ? Math.min(refusals, 1) : 0);
      if (refusals > prior) refused = true;
      expect(answers).toHaveLength(replies - refusals);
      await control({finish:true,cold:replies===1}, 'recall-counts.json');
      if(replies===1)firstReplyMs=performance.now()-started;
      const counts = JSON.parse(readFileSync(file('recall-counts.json'), 'utf8'));
      if(burst){
        const status=await api('GET','/api/memory/status');
        expect(status.status).toBe(200);
        Object.assign(counts,JSON.parse(readFileSync(file('recall-bundle.json'),'utf8')),{recallHealth:status.body.semantic?.lastRecall});
      }
      if(sample==='emptyRow')counts.hitScopes=JSON.parse(readFileSync(file('recall-hit-scopes.json'),'utf8')),counts.roomId=room.id;
      return counts;
    };
    const cold=await turn(1);
    if(legacy){
      await transfer(legacy);
      const down=spawnSync(process.execPath,['--experimental-strip-types',fileURLToPath(new URL('../../scripts/installation-recovery.ts',import.meta.url)),
        'memory-downgrade','--data-dir',fixture.info.dataDir,'--to','15'],{encoding:'utf8',env:{...process.env,NODE_ENV:'test'},timeout:30_000});
      expect(down.status,'step back to 1.0.25').toBe(0);
      await boot(false);
      const rolledBack=await turn(2);
      await transfer(tip);
      await boot(false);
      return {upgraded:cold,rolledBack,upgradedAgain:await turn(3)};
    }
    if(busyBearing){
      rmSync(file('recall-load-hold'),{force:true});
      await control({bearingStatus:true},'recall-bearing-ready.json');
      const incompleteMs=performance.now()-started;
      return {lateResult,cold,incompleteMs,replyMs:firstReplyMs,...await turn(2)};
    }
    if(cites)return {lateResult,...cold};
    if(late){const next=await turn(2);return {lateResult,before:cold.hits,refused,...next};}
    if(sample==='exclude'){expect((await api('POST','/api/memory/action',{action:'configure',excludedThreadIds:['fixture-owned-1']})).status).toBe(200);return {before:cold.hits,...await turn(2)};}
    // Row 4a: a foreign connection commits the first memory of an old own thread (task 3, memoryless); 4b: a foreign Forget of O.
    if(sample==='foreignAdd'||sample==='warmAdd'){await control({scopeOf:'fixture-owned-3'},'recall-scope.json');await control({foreign:'add',scope:JSON.parse(readFileSync(file('recall-scope.json'),'utf8'))},'recall-foreign.json');return {...await turn(2),before:cold.hits,lateResult};}
    if(sample==='foreignForget'){await control({foreign:'forget'},'recall-foreign.json');return {before:cold.hits,...await turn(2)};}
    if(sample==='member'){expect((await api('PATCH',`/api/groups/${side.id}`,{memberIds:[other.id]})).status).toBe(200);return {before:cold.hits,...await turn(2)};}
    return sample==='warm'||sample==='warmRow'?await turn(2):cold;
  } finally {await Promise.all([tip.close(),legacy?.close()]);}
}
