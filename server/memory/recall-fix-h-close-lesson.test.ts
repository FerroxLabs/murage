import { useOutsideStoreFixture } from '../testing/outside-store-fixture.ts';
// Producer owner: recall-fix-h (memory route); consumer owner: recall-fix-h (withdrawn close-lesson refusal).
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { fixtureMemoryAccess as memoryAccess } from '../testing/recall-access-fixture.ts';
import { settleTestHandles } from '../test-handle-registry.ts';
import { captureSource } from './capture.ts';
import { reconcileMemoryRoster } from './policy.ts';
import { RecallViewLost } from './recall-recovery.ts';
import { setMemoryMode } from './repository.ts';
import { memoryAgentRoute } from './routes.ts';
import { setMemoryCaptureRoster } from './capture-scope.ts';
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { setMemoryCaptureRoster(null); await settleTestHandles(DATA_DIR); });
it('C7 close lesson saves a bot-scoped candidate backed by the project, without grounding activation', async () => {
  const roster={bots:[{id:'bot',threadId:'direct'}],groups:[{id:'project',threadId:'room',memberIds:['bot']}]};
  reconcileMemoryRoster(roster);setMemoryMode('active');
  setMemoryCaptureRoster(()=>roster);
  captureSource(database(),{id:'project-evidence',threadId:'room',kind:'text',speaker:'owner',outcome:'recorded',text:'Project closed: what I learned'});
  const {channelToProjectRows}=await import('../project-settings.ts');const {startGoalCloseSummary,resumeGoalCloseSummaries,resumeProjectCloses}=await import('../project-close.ts');const {markRequestDispatched}=await import('../room-requests.ts');
  channelToProjectRows(database(),{groupId:'project',bulletin:'',leadBotId:null,now:1});
  const deps={groupId:'project',threadId:'room',memberIds:['bot'],now:2,lineage:{rootThreadId:'room',origin:'desktop' as const,audienceFingerprint:'owner',notOwnerAudience:false,unattended:false},deliverables:()=>[],routineNames:()=>[],pauseRoutines:()=>{},post:()=>{},summary:()=>null,sync:()=>{}};
  // P04 (MAIN-RULING :22887 term 5): Archive runs no lesson turn in 1.0.26; the lesson is the goal sign-off's (index.ts wakeLeadForGoalAction).
  const {createProjectGoal,signOffProjectGoal}=await import('../project-goals.ts');const goal=(createProjectGoal(database(),{groupId:'project',title:'Fixture goal',now:2}) as {goal:{id:string}}).goal.id;database().prepare("UPDATE project_goals SET state='awaiting_signoff' WHERE id=?").run(goal);expect(signOffProjectGoal(database(),{goalId:goal,actor:{kind:'owner'},now:2}),'setup: the owner signs the goal off').toMatchObject({ok:true});startGoalCloseSummary(database(),deps,goal);resumeGoalCloseSummaries(database(),deps);
  setMemoryCaptureRoster(null);
  const requestId=String(database().prepare("SELECT id FROM room_requests WHERE admission_key LIKE 'goal-close-lesson:%'").get()!.id);markRequestDispatched(database(),requestId,{now:3,targetThreadId:'room'});
  const registry=new InternalCapabilities();registry.begin('bot','room','lesson');const token=registry.mint({botId:'bot',threadId:'room',generation:'lesson',depth:0,kind:'memory',skillAuthoring:false});
  const access=memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roster);
  const evidence=[{sourceId:'project-evidence',revision:1,startByte:0,endByte:Buffer.byteLength('Project closed: what I learned')}];
  const body={text:'Project closed: what I learned',evidence,idempotencyKey:'close-lesson',claimType:'owner-statement'};
  // MEMSAVE-1024 (was R7-9, which pinned the refusal "Source capture is still pending..." here): the lesson path runs the same
  // capture step every other save runs, and a capture that is only waiting never refuses the save: the cited source is captured now.
  expect(database().prepare("SELECT status FROM memory_jobs WHERE source_id='project-evidence' AND stage='capture'").get()).toEqual({status:'pending'});
  const result=await memoryAgentRoute('/api/internal/memory/save',body,access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:requestId}) as {candidateId:string};
  expect(database().prepare('SELECT s.kind,s.owner_key,r.state FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.id=?').get(result.candidateId)).toEqual({kind:'bot',owner_key:'bot',state:'candidate'});
  expect(database().prepare('SELECT source_id FROM memory_evidence WHERE record_id=?').all(result.candidateId)).toEqual([{source_id:'project-evidence'}]);
  expect(database().prepare("SELECT status FROM memory_jobs WHERE source_id='project-evidence' AND stage='capture'").get()).toEqual({status:'complete'});
  expect(await memoryAgentRoute('/api/internal/memory/save',body,access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:requestId})).toMatchObject({candidateId:result.candidateId,state:'candidate'});
  // R5: a Reopen while the lesson body is read revokes the lesson path; the save never
  // falls through to an ordinary grounded (project-scoped, possibly active) save.
  // Only a project close has a Reopen. In 1.0.26 its lesson comes only from a 1.0.25 close left at step 1 (step 1 as 1.0.25 recorded it), resumed here.
  const {startProjectClose1025}=await import('../testing/project-close-1025.ts');
  startProjectClose1025(database(),deps);resumeProjectCloses(database(),deps);
  const closeLessonId=String(database().prepare("SELECT id FROM room_requests WHERE admission_key LIKE 'close-lesson:%'").get()!.id);markRequestDispatched(database(),closeLessonId,{now:3,targetThreadId:'room'});
  // as on 1.0.25: the close lesson's own save succeeds first, so the after-Reopen checks replay a save made under this same request
  expect(await memoryAgentRoute('/api/internal/memory/save',body,access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId})).toMatchObject({state:'candidate'});await expect(memoryAgentRoute('/api/internal/memory/search',{query:'closed lesson'},access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId}),'C7: the live close lesson still reads').resolves.toMatchObject({hits:expect.any(Array)});
  const {reopenProject}=await import('../project-close.ts');
  reopenProject(database(),{groupId:'project',now:4,sync:()=>{}});
  const before=Number(database().prepare('SELECT COUNT(*) AS n FROM memory_records').get()!.n);
  await expect(memoryAgentRoute('/api/internal/memory/save',{...body,idempotencyKey:'after-reopen'},access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId})).rejects.toThrow('MEMORY_CLOSE_LESSON_REQUIRED');
  expect(Number(database().prepare('SELECT COUNT(*) AS n FROM memory_records').get()!.n)).toBe(before);
  await expect(memoryAgentRoute('/api/internal/memory/save',body,{...access},{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId})).rejects.toThrow('MEMORY_UNAUTHORIZED');
  await expect(memoryAgentRoute('/api/internal/memory/search',{query:'closed lesson'},access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId})).rejects.toBeInstanceOf(RecallViewLost);
  // C7 (MAIN-RULING :39468 (2)(b)): a get under the withdrawn request is refused the same way, and the refusal is the request's, not the
  // bot's: an ordinary turn of the same bot in the reopened project still finds the project's note.
  const note=database().prepare("SELECT r.id,r.version FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE s.kind='room' AND r.state='active'").get() as {id:string;version:number};
  await expect(memoryAgentRoute('/api/internal/memory/get',{handles:[{id:note.id,version:Number(note.version)}]},access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId})).rejects.toBeInstanceOf(RecallViewLost);
  // the same refusal with the 1.0.25 core on (MURAGE_MEMCORE=1, memcore/door.ts): the withdrawn request is refused before the core door answers
  const memcoreWas=process.env.MURAGE_MEMCORE;process.env.MURAGE_MEMCORE='1';
  try { await expect(memoryAgentRoute('/api/internal/memory/search',{query:'closed lesson'},access,{search:async()=>({hits:[],vectorRows:0})},undefined,null,{executingRequestId:closeLessonId}),'C7: the core door never answers the withdrawn request').rejects.toBeInstanceOf(RecallViewLost); }
  finally { if(memcoreWas===undefined)delete process.env.MURAGE_MEMCORE;else process.env.MURAGE_MEMCORE=memcoreWas; }
  registry.begin('bot','room','ordinary');const ordinaryToken=registry.mint({botId:'bot',threadId:'room',generation:'ordinary',depth:0,kind:'memory',skillAuthoring:false});
  const ordinary=memoryAgentRoute('/api/internal/memory/search',{query:'closed lesson'},memoryAccess(registry,registry.resolve(`Bearer ${ordinaryToken}`)!,()=>roster),{search:async()=>({hits:[],vectorRows:0})},undefined,null,{}) as Promise<{hits:Array<{id:string}>}>;
  await expect(ordinary.then(found=>found.hits.map(hit=>hit.id)),'an ordinary turn of the same bot still reads the reopened project').resolves.toEqual([note.id]);
});
useOutsideStoreFixture();
