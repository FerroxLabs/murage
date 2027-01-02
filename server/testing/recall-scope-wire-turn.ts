// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-scope (view/query hooks). Consumer owner: recall-scope (isolated HTTP acceptance fixture).
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { launchVerificationServer } from '../../scripts/control-murage.ts';
import { countControlSource, sendCountCommand } from './bounded-reads.ts';
const source=(name:string)=>JSON.stringify(fileURLToPath(new URL(`../${name}`,import.meta.url)));
const bot = { id: '00000000-0000-4000-8000-000000000001', threadId: '00000000-0000-4000-8000-000000000002', name: 'Reader' };
const room = { id: '00000000-0000-4000-8000-000000000003', threadId: '00000000-0000-4000-8000-000000000004' };
const conversationScope = '00000000-0000-4000-8000-000000000005';
const roomScope = '00000000-0000-4000-8000-000000000006';
const sharedScope = '00000000-0000-4000-8000-000000000007';
const generalScope = '00000000-0000-4000-8000-000000000008';
export const sharedRecallTeam = 'Fixture shared team';

type Observation = { scopeReads: number; ipcBytes: number; ipcMessages: number; hits: string[]; probes: number; candidates: number };
type TransportObservation = Observation & {
  setSends: number; helperAnswered: number; helperRefused: number; helperIds: string[];
  handle: { viewId: string; generation: string }; helperPid: number; cancelled: boolean;
};
type Venue = 'direct' | 'room';
type FixtureTurns = {
  bot: typeof bot; room: typeof room;
  api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  turn(threadId?: string, query?: string, targetId?: string): Promise<TransportObservation>;
  seedRoomRecall(): Promise<void>;
  restartHelper(): Promise<void>;
  holdEmbedding(): void;
  releaseEmbedding(): void;
  embeddingHeld(): boolean;
  embeddingCancelled(): boolean;
};

/** A complete fake-engine turn on an isolated fixture, with a real nonempty recall. `sample`: the second (warm) turn, or the first (cold)
 * one, whose `scopeSets` counts the reader scope walks (oneindex.ts computeRecallScopes) the turn ran (MAIN :37641 (3), board :37667). */
export function recallViewTurnSample(count: number, venue: Venue, sample: 'warm' | 'cold' = 'warm') {
  return runRecallViewFixture(count, venue, sample);
}

export function withRecallViewTurns<T>(count: number, venue: Venue, run: (fixture: FixtureTurns) => Promise<T>, evictionLimit?: number): Promise<T> {
  return runRecallViewFixture(count, venue, 'warm', run, evictionLimit);
}

async function runRecallViewFixture<T>(count: number, venue: Venue, sample: 'warm' | 'cold', run?: (fixture: FixtureTurns) => Promise<T>, evictionLimit?: number) {
  const instrumentation=`
    const fs=await import('node:fs'),path=await import('node:path'),{pathToFileURL}=await import('node:url');let store,active=false,finished=false;
    let work={scopeReads:0,ipcBytes:0,ipcMessages:0,hits:[],probes:0,candidates:0},scopeSets=0;
    const trace=${Boolean(run)},dir=process.env.MURAGE_DATA_DIR;
    let child,transport;
    const helperPreload=path.join(dir,'recall-helper.mjs');
    if(trace)fs.writeFileSync(helperPreload,${JSON.stringify(`
      import { registerHooks } from 'node:module';
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const dir = process.env.MURAGE_DATA_DIR;
      const gate = join(dir, 'recall-hold-embedding');
      globalThis.recallFixtureHoldEmbedding = async () => {
        if (!existsSync(gate)) return;
        writeFileSync(join(dir, 'recall-embedding-held'), 'true');
        while (existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
      };
      globalThis.recallFixtureConfirmCancel = () => {
        if (existsSync(gate)) writeFileSync(join(dir, 'recall-embedding-cancelled'), 'true');
      };
      registerHooks({load(url, context, next) {
        const loaded = next(url, context);
        if (url.endsWith('/memory/worker.ts')) {
          const anchor = 'if(batch.some(q=>q.input.semantic))';
          const cancel = 'if(message.type==="cancel"&&message.requestId){';
          const source = String(loaded.source);
          if (!source.includes(anchor) || !source.includes(cancel)) throw new Error('helper embedding anchor moved');
          return {...loaded, source: source.replace(anchor, 'await globalThis.recallFixtureHoldEmbedding();' + anchor)
            .replace(cancel, cancel + 'globalThis.recallFixtureConfirmCancel();')};
        }
        if (${evictionLimit ?? 0} && url.endsWith('/memory/oneindex.ts')) {
          const anchor = 'scopeSets.size>SCOPE_SET_HANDLES_MAX';
          const source = String(loaded.source);
          if (!source.includes(anchor)) throw new Error('helper limit anchor moved');
          return {...loaded, source: source.replace(anchor, 'scopeSets.size>${evictionLimit ?? 0}')};
        }
        return loaded;
      }});
    `)});
    globalThis.__recallWatchChild=(worker)=>{
      worker.on('message',message=>{
        if(message.type==='initialised')fs.writeFileSync(path.join(dir,'recall-helper-ready'),String(worker.pid));
      });
      if(!trace)return;
      child=worker;
      const send=child.send;
      child.send=function(message,...args){
        if(active&&message.type==='query') {
          transport.handle=message.input.view;
          transport.requestId=message.requestId;
          transport.helperPid=this.pid;
          if(message.input.scopeSet)transport.setSends++;
        }
        if(active&&message.type==='cancel'&&message.requestId===transport.requestId)transport.cancelled=true;
        return send.call(this,message,...args);
      };
      child.on('message',message=>{
        if(!active||message.requestId!==transport.requestId)return;
        if(message.type==='error')transport.helperRefused++;
        if(message.type!=='query-result')return;
        if(message.result.degradedReason==='MEMORY_RECALL_UNAVAILABLE')transport.helperRefused++;
        else transport.helperAnswered++;
        for(const hit of message.result.hits??[])transport.helperIds.push(hit.id);
        for(const key of ['lexicalRanked','vectorRanked','unvectored'])for(const hit of message.result[key]??[])transport.helperIds.push(hit[0]);
      });
    };
    globalThis.__recallViewProbe={scopeSet:()=>{if(active)scopeSets++;},scope:()=>{if(active)work.scopeReads++;},send:m=>{if(active){work.ipcMessages++;work.ipcBytes+=Buffer.byteLength(JSON.stringify(m));}},result:h=>{if(active)work.hits.push(...h.map(r=>r.id));},failure:e=>{console.error('isolated-send-failure',String(e?.stack??e));return fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'recall-admission-failure.txt'),String(e?.stack??e));}};
    const {registerHooks}=await import('node:module');registerHooks({load(u,c,next){const r=next(u,c);if(typeof r.source!=='string'&&!Buffer.isBuffer(r.source))return r;let s=String(r.source);
      if(u.endsWith('/memory/scope-set.ts'))s=s.replace('if (input.view)',"const originalSend=send;send=m=>{globalThis.__recallViewProbe.send(m);originalSend(m);};if (input.view)");
      // Some refusal branches are unbraced; keep the trace and throw under the same condition.
      if(u.endsWith('/server/index.ts'))s=s.replaceAll('throw sendNoticeError("notRecorded", 503);','{globalThis.__recallViewProbe.failure(typeof error==="undefined"?new Error("isolated notice origin"):error);throw sendNoticeError("notRecorded", 503);}');
      if(u.endsWith('/memory/oneindex.ts')){const at='const steps=recallMembershipSteps(';if(s.split(at).length!==2)throw new Error('scope walk anchor moved');s=s.replace(at,'globalThis.__recallViewProbe.scopeSet();'+at);}
      if(u.endsWith('/memory/search.ts'))s=s.replace('return {hits:selected,','globalThis.__recallViewProbe.result(selected);return {hits:selected,');
      // The timed recall reads the seeded corpus while new capture jobs stay pending.
      if(!trace&&u.endsWith('/memory/jobs.ts')){
        const anchor='export function claimMemoryJob(worker: string, now = Date.now(), recentScopes?: readonly string[] | RecallViewHandle, options: ClaimOptions = {}): MemoryWork | null {';
        if(!s.includes(anchor))throw new Error('capture job claim anchor moved');
        s=s.replace(anchor,anchor+'return null;');
      }
      if(u.endsWith('/memory/worker-controller.ts')){
        const fork='execArgv:["--experimental-strip-types"]';
        const watch='child.on("message", (message: unknown)=>this.receiveWorkerMessage(child,message));';
        if(!s.includes(fork)||!s.includes(watch))throw new Error('helper observation anchor moved');
        if(trace)s=s.replace(fork,'execArgv:["--experimental-strip-types","--import",'+JSON.stringify(pathToFileURL(helperPreload).href)+']');
        s=s.replace(watch,'globalThis.__recallWatchChild(child);'+watch);
      }
      return {...r,source:s};}});
    const {Store}=await import(${source('store.ts')});const {database}=await import(${source('database.ts')});
    const views=await import(${source('memory/recall-view.ts')});const {bootSettled}=await import(${source('after-listen.ts')});const {insertScope}=await import(${source('memory/scope-insert.ts')});
    const {setMemoryMode}=await import(${source('memory/repository.ts')});setMemoryMode('active');
    const conversationScope=${JSON.stringify(conversationScope)};
    insertScope(database(),conversationScope,'conversation',${JSON.stringify(bot.threadId)},true);
    insertScope(database(),${JSON.stringify(roomScope)},'room',${JSON.stringify(room.id)},true);
    if(trace){
      insertScope(database(),${JSON.stringify(sharedScope)},'team',${JSON.stringify(sharedRecallTeam)},true);
      insertScope(database(),${JSON.stringify(generalScope)},'bot',${JSON.stringify(`${bot.id}#general`)},true);
    }
    const {SendStore}=await import(${source('send-store.ts')});const accept=SendStore.prototype.accept;SendStore.prototype.accept=function(...a){try{return accept.apply(this,a);}catch(error){fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'recall-admission-failure.txt'),String(error?.stack??error));throw error;}};
    const finish=Store.prototype.finishSharingBoot;Store.prototype.finishSharingBoot=function(...a){store=this;return finish.apply(this,a);};
    const patch=Store.prototype.patchBot;Store.prototype.patchBot=function(id,p,...a){const r=patch.call(this,id,p,...a);if(p.unread===true&&Object.keys(p).length===1&&String(new Error().stack).includes('foldRuntimeEvent'))finished=true;return r;};
    const patchTask=Store.prototype.patchTask;Store.prototype.patchTask=function(id,thread,p,...a){const result=patchTask.call(this,id,thread,p,...a);if(p.unread===true&&Object.keys(p).length===1&&String(new Error().stack).includes('foldRuntimeEvent'))finished=true;return result;};
    ${countControlSource(`c=>{
      const dir=process.env.MURAGE_DATA_DIR;try{
      if(c.prepare){const db=database();
        const add=db.prepare("INSERT OR REPLACE INTO memory_records VALUES(?,1,?,'constraint',?,'owner-statement','active',1,1,NULL,NULL,1)");
        add.run('fixture-recall-expected',conversationScope,'zephyr almanac fixture reference');
        if(trace){
          add.run('fixture-shared-recall',${JSON.stringify(sharedScope)},'zephyr shared reference');
          add.run('fixture-general-recall',${JSON.stringify(generalScope)},'zephyr general reference');
        }
        for(const bot0 of store.bots){bot0.tasks=new Proxy(bot0.tasks,{get(t,k,r){if(active&&typeof k==='string'&&/^[0-9]+$/.test(k)){work.scopeReads++;if(work.scopeReads<=20)console.error('isolated task read',String(new Error().stack).split('\\n').slice(2,7).join(' | '));}return Reflect.get(t,k,r);}});store.taskActivityCounts(bot0);store.threadIdsForBot(bot0.id);store.threadHolder(bot0.threadId);store.taskByThread(bot0.id,bot0.threadId);}
        void bootSettled().then(()=>fs.writeFileSync(path.join(dir,'recall-ready.json'),'true'));}
      if(c.seedRoomRecall){
        database().prepare("INSERT INTO memory_records VALUES('fixture-room-recall',1,?,'constraint','zephyr room reference','owner-statement','active',1,1,NULL,NULL,1)").run(${JSON.stringify(roomScope)});
        fs.writeFileSync(path.join(dir,'recall-room-seeded.json'),'true');
      }
      if(c.arm){finished=false;scopeSets=0;work={scopeReads:0,ipcBytes:0,ipcMessages:0,hits:[],probes:0,candidates:0};transport={setSends:0,helperAnswered:0,helperRefused:0,helperIds:[],cancelled:false};globalThis.__recallBefore=views.recallViewCounters();active=true;fs.writeFileSync(path.join(dir,'recall-armed.json'),'true');}
      if(c.finish){active=false;const n=views.recallViewCounters(),b=globalThis.__recallBefore;work.probes=n.membershipProbes-b.membershipProbes;work.candidates=n.candidateVisits-b.candidateVisits;fs.writeFileSync(path.join(dir,'recall-counts.json'),JSON.stringify(trace?{...work,...transport}:c.cold?{...work,scopeSets}:work));}
      if(c.restart){if(!child?.pid)throw new Error('fixture has no helper');child.once('exit',()=>fs.writeFileSync(path.join(dir,'recall-helper-exited.json'),'true'));if(!child.kill('SIGKILL'))throw new Error('fixture helper did not stop');}
      if(c.poll)fs.writeFileSync(path.join(dir,'recall-finished.json'),JSON.stringify(finished));
      }catch(error){fs.writeFileSync(path.join(dir,'recall-control-error.txt'),String(error?.stack??error));}
    }`)}
  `;
  // Keep the corpus comparable across separately booted fixtures. Captured records and checkpoints inherit these identities.
  const task = { title: 'Untitled', createdAt: 1 };
  const fixture = await launchVerificationServer({}, undefined, {
    instrumentationSource: instrumentation,
    seedFiles: {
      'bots.json': JSON.stringify([{
        ...bot, title: '', description: '', notifications: true, color: 'blue', unread: false, createdAt: 1,
        modelSelection: { instanceId: 'verification', model: 'claude-sonnet-5' }, resumeCursors: {},
        tasks: Array.from({ length: count }, (_, n) => ({ ...task, threadId: n ? `fixture-owned-${n}` : bot.threadId })),
      }]),
      'groups.json': JSON.stringify([{
        ...room, name: 'Room', memberIds: [bot.id], defaultResponder: { kind: 'member', botId: bot.id },
        bulletin: '', unread: false, createdAt: 1, mentionChain: false, tasks: [{ ...task, threadId: room.threadId }],
      }]),
    },
  });
  let headers:Record<string,string>={};
  const api=async(method:string,path:string,body?:unknown)=>{const response=await fetch(fixture.info.url+path,{method,headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {status:response.status,body:await response.json() as any};};
  const file=(name:string)=>join(fixture.info.dataDir,name);
  const control=async(command:object,name:string)=>{writeFileSync(file(name),'null');sendCountCommand(fixture.info.dataDir,command);const failed=()=>existsSync(file('recall-control-error.txt'))?readFileSync(file('recall-control-error.txt'),'utf8'):'';
    try{await expect.poll(()=>failed()||JSON.parse(readFileSync(file(name),'utf8')),{timeout:20_000}).not.toBeNull();}catch(error){console.error('isolated control diagnostics',readFileSync(fixture.info.logPath,'utf8').slice(-5000));throw error;}
    expect(failed(),'control command threw in the server').toBe('');};
  try {
    headers={'x-murage-surface':'desktop','x-murage-surface-secret':(await api('GET','/api/desktop-secret')).body.secret};
    await control({prepare:true},'recall-ready.json');
    const helperReady = async () => {
      await expect.poll(async () => {
        if (existsSync(file('recall-helper-ready')) && Number(readFileSync(file('recall-helper-ready'), 'utf8')) > 0) return true;
        // The real controller throttles warm starts after the helper exits.
        const typing = await api('POST', `/api/bots/${bot.id}/typing`, {});
        expect(typing.status).toBe(200);
        return false;
      }, {timeout: 30_000, interval: 1_000}).toBe(true);
    };
    // Typing starts the helper without issuing a recall. The first turn still establishes its scope handle.
    if (count <= 5_000) await helperReady();
    const activeThread = venue === 'room' ? room.threadId : bot.threadId;
    const messages = async (threadId: string) => {
      const response = await api('GET', `/api/threads/${threadId}/messages?limit=20`);
      expect(response.status).toBe(200);
      return response.body.messages as Array<{id: string; role: string; kind: string; text?: string; tool?: {name?: string; ok?: boolean}}>;
    };
    let serial = 0;
    const turn = async (replies: number, threadId = activeThread, text = replies === 1 ? 'zephyr' : 'almanac', targetId = venue === 'room' ? room.id : bot.id) => {
      const prior = run ? new Set((await messages(threadId)).map(row => row.id)) : null;
      writeFileSync(file('recall-finished.json'), 'false');
      await control({arm:true}, 'recall-armed.json');
      const sent=await api('POST',`/api/${venue==='room'?'groups':'bots'}/${targetId}/messages`,{text,sendId:`fixture-recall-send-${++serial}`,...run||venue==='direct'?{threadId}:{}});
      if(sent.status!==202)console.error('isolated admission diagnostics',readFileSync(fixture.info.logPath,'utf8').slice(-10000));
      expect(sent.status,JSON.stringify(sent.body)+(existsSync(file('recall-admission-failure.txt'))?readFileSync(file('recall-admission-failure.txt'),'utf8'):'')).toBe(202);
      await expect.poll(async () => {
        sendCountCommand(fixture.info.dataDir, {poll:true});
        await new Promise(resolve => setTimeout(resolve, 100));
        if (JSON.parse(readFileSync(file('recall-finished.json'), 'utf8'))) return true;
        return (await messages(threadId)).some(row => !prior?.has(row.id) && row.role === 'bot' && row.tool?.ok === false &&
          (row.tool.name?.startsWith('error: ') || row.tool.name?.startsWith(`${bot.name} could not answer: `)));
      }, {timeout:90_000}).toBe(true);
      const answers = (await messages(threadId)).filter(row => !prior?.has(row.id) && row.role === 'bot' && row.kind === 'text' && row.text === 'hello from fake claude');
      expect(answers).toHaveLength(replies);
      await control({finish:true,cold:replies===1}, 'recall-counts.json');
      return JSON.parse(readFileSync(file('recall-counts.json'), 'utf8'));
    };
    if (run) return await run({
      bot, room, api,
      turn: (threadId, text, targetId) => turn(1, threadId, text ?? `zephyr trial${String(serial + 1).padStart(3, '0')}`, targetId),
      seedRoomRecall: () => control({seedRoomRecall:true}, 'recall-room-seeded.json'),
      restartHelper: async () => {
        writeFileSync(file('recall-helper-ready'), '');
        await control({restart:true}, 'recall-helper-exited.json');
        await helperReady();
      },
      holdEmbedding: () => writeFileSync(file('recall-hold-embedding'), 'true'),
      releaseEmbedding: () => unlinkSync(file('recall-hold-embedding')),
      embeddingHeld: () => existsSync(file('recall-embedding-held')),
      embeddingCancelled: () => existsSync(file('recall-embedding-cancelled')),
    });
    const cold=await turn(1);
    return sample==='cold'?cold:await turn(2);
  } finally {await fixture.close();}
}
