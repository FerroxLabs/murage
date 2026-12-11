import {fixture,d,baseRun} from '../decision/fixture.ts';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createAcpDriver } from './acp/core.ts';
import { ensureDirs } from '../config.ts';
import { fixtureBotFolder } from '../testing/bot-folder-fixture.ts';
import { recordEvents } from '../testing/events.ts';
import { removeTempDir } from '../testing/cleanup.ts';

it.each([[false, false, false], [true, false, false], [false, true, false], [false, false, true]])('R7 ACP posture before answer (permissionOnly=%s reverse=%s retry=%s)', async (permissionOnly, reverse, retry) => {
 ensureDirs();const decisionFixture=fixture('ask');let turnId='';
 const scratch = mkdtempSync(join(tmpdir(), 'posture-'));
 const cli = fileURLToPath(new URL('./testing/posture-acp.mjs', import.meta.url));
 chmodSync(cli, 0o755);
 const gate = join(scratch, 'go'), log = join(scratch, 'protocol.jsonl');
 let ask = !reverse;
 let failedRestore = false;
 const applied: boolean[] = [];
 const instance = await createAcpDriver({
  driverKind: 'postureTest', displayName: 'Posture', models: { default: '', options: [] },
  defaultCli: cli, nativeSource: 'test.acp', loginNote: 'unused', spawnArgs: () => [gate, log, ...(permissionOnly ? ['--permission-only'] : [])],
  pickAuthMethod: () => null, authFailure: 'continue', isAuthenticated: () => true,
  askStop: { sessionMode: { readOnly: 'readonly', normal: 'normal' }, apply: async ({ askLevel }) => { applied.push(askLevel); if (retry && !askLevel && !failedRestore) { failedRestore = true; throw new Error("fixture restoration failure"); } } }, fluxReach: () => "elsewhere" as const
 }).create({ instanceId: 'posture', displayName: 'Posture', enabled: true, environment: {}, config: { cli, fullAuto: false } });
 const recorder = recordEvents(instance.adapter);
 // Posture changes still use the actual S1 registration/release bridge.
 // A bare allow cannot authorize a new No limits native operation.
 d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>({generation:'g',threadId:'switch',botId:'b',principal:'owner',roomOwnerOnly:true,initiator:{k:'owner-typed'},at:1}),live:()=>({botId:'b',turnId,providerInstanceId:'posture',principal:'owner',owner:true,level:ask?'ask':'unlimited'})});
 d.installDecisionTransport({interrupt:async()=>{},respond:(target,answer,options)=>(instance.adapter.respondToRequest as unknown as (t:string,r:string,a:typeof answer,o:typeof options)=>Promise<import('../contracts.ts').RequestDelivery>)(target.threadId,target.requestId,answer,options)});
 const offIngress=d.installRequestIngress({subscribe:fn=>instance.adapter.onEvent(event=>{if(event.type==='turn.started')turnId=event.turnId??'';fn({...event,providerInstanceId:'posture'});})});
 const off = instance.adapter.onEvent(e => {if(e.type==='request.opened'){const handle=d.openRequest({kind:'engine',threadId:e.threadId,requestId:String(e.requestId)});expect(d.decide(handle,baseRun)).toEqual({kind:'run'});void d.deliverRequest(handle);}});
 try {
  await instance.adapter.sendTurn({ threadId: 'switch', cwd: fixtureBotFolder(), text: 'fixture', askLevel: true, routeAsks: true,
   permissionNow: () => ask ? { askLevel: true, routeAsks: true } : { noLimits: true, stopLine: true } });
  await recorder.until(e => e.type === 'content.delta');
  ask = reverse;
  expect(instance.adapter.onPostureChange).toBeTypeOf('function');
  await instance.adapter.onPostureChange!('switch');
  const beforeTool = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  expect(beforeTool.filter(x => x.method === 'session/set_mode').at(-1)?.params.modeId).toBe(reverse ? 'readonly' : 'normal');
  writeFileSync(gate, 'go');
  await recorder.until(e => e.type === 'turn.completed');
  const frames = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  expect(frames.filter(x => x.method === 'session/set_mode').map(x => x.params.modeId)).toEqual(reverse ? ['readonly'] : ['readonly', 'normal']);
  expect(applied).toEqual(reverse ? [false, true] : retry ? [true, false, false] : [true, false]);
  expect(frames.findIndex(x => x.method === 'session/set_mode' && x.params.modeId === (reverse ? 'readonly' : 'normal'))).toBeLessThan(frames.findIndex(x => x.id === 900));
  expect(frames.find(x => x.id === 900)?.result.outcome.optionId).toBe(reverse ? 'deny' : 'allow');
 } finally { off();offIngress();decisionFixture.dispose();recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
});

it.each([false,true])('BLOCK2 immutable apply closes the old PID and bounds recovery (hang=%s)', async hang => {
 ensureDirs(); const scratch = mkdtempSync(join(tmpdir(), 'acp-restart-'));
 const cli = fileURLToPath(new URL('./testing/posture-acp-restart.mjs', import.meta.url)); chmodSync(cli, 0o755);
 const log = join(scratch, 'frames.jsonl'), witness = join(scratch, 'written.txt');
 let ask = true;
 const instance = await createAcpDriver({ driverKind:'restartTest', displayName:'Restart', models:{default:'',options:[]},
  defaultCli:cli, nativeSource:'test.acp', loginNote:'unused', spawnArgs:()=>[], pickAuthMethod:()=>null, authFailure:'continue', isAuthenticated:()=>true,
  askStop:{beforeSpawn:true, apply:async ({ env, askLevel }) => { env.POSTURE_READONLY = askLevel ? '1' : '0'; } }, fluxReach: () => "elsewhere" as const
 }).create({ instanceId:'restart', displayName:'Restart', enabled:true, environment:{POSTURE_LOG:log,POSTURE_WITNESS:witness,POSTURE_HANG_NORMAL:hang?'1':'0'}, config:{cli,fullAuto:false} });
 const recorder = recordEvents(instance.adapter);
 try {
  await instance.adapter.sendTurn({threadId:'restart',cwd:fixtureBotFolder(),text:'fixture',askLevel:true,routeAsks:true,
   permissionNow:()=>ask ? {askLevel:true,routeAsks:true} : {noLimits:true,stopLine:true} });
  await recorder.until(e=>e.type==='content.delta'); ask=false;
  const changed = instance.adapter.onPostureChange!('restart');
  const duplicate = instance.adapter.onPostureChange!('restart'); void duplicate.catch(()=>{});
  if (hang) {
   await expect(changed).rejects.toThrow('posture recovery deadline');
   await expect(duplicate).rejects.toThrow('posture recovery deadline');
  } else await Promise.all([changed,duplicate]);
  await recorder.until(e=>e.type==='turn.completed');
  const frames = readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  const launches = frames.filter(f=>f.launch);
  expect(launches).toHaveLength(hang?3:2); expect(launches.map(f=>f.readonly)).toEqual(hang?[true,false,false]:[true,false]);
  expect(launches[0].pid).not.toBe(launches[1].pid);
  expect(()=>process.kill(launches[0].pid,0)).toThrow();
  if (hang) { expect(frames.filter(f=>f.method==='session/prompt')).toHaveLength(1); expect(recorder.events.find(e=>e.type==='turn.completed')?.ok).toBe(false); expect(recorder.events.filter(e=>e.type==='runtime.error' && e.message==='The engine did not acknowledge the changed permission level.')).toHaveLength(1); return; }
  expect(frames.filter(f=>f.method==='session/prompt')).toHaveLength(2);
  expect(frames.filter(f=>f.method==='session/prompt')[1].params.prompt[0].text).toMatch(/retry/i);
  expect(readFileSync(witness,'utf8')).toContain('replacement process');
 } finally { recorder.stop();await instance.dispose();await removeTempDir(scratch); }
},30000);

async function epochFixture(env:Record<string,string>,run:(ctx:{instance:any;recorder:ReturnType<typeof recordEvents>;scratch:string;log:string;witness:string;set:(v:boolean)=>void;change:()=>Promise<void>})=>Promise<void>){
 ensureDirs();const scratch=mkdtempSync(join(tmpdir(),'acp-epochs-'));
 const cli=fileURLToPath(new URL('./testing/posture-acp-restart.mjs',import.meta.url));chmodSync(cli,0o755);
 const log=join(scratch,'frames.jsonl'),witness=join(scratch,'written.txt');let ask=true;
 const instance=await createAcpDriver({driverKind:'epochTest',displayName:'Epoch',models:{default:'',options:[]},defaultCli:cli,nativeSource:'test.acp',loginNote:'unused',spawnArgs:()=>[],pickAuthMethod:()=>null,authFailure:'continue',isAuthenticated:()=>true,askStop:{beforeSpawn:true,apply:async({env,askLevel})=>{env.POSTURE_READONLY=askLevel?'1':'0';}}, fluxReach: () => "elsewhere" as const}).create({instanceId:'epoch',displayName:'Epoch',enabled:true,environment:{POSTURE_LOG:log,POSTURE_WITNESS:witness,POSTURE_FINISH:join(scratch,'finish'),...env},config:{cli,fullAuto:false}});
 const recorder=recordEvents(instance.adapter);const oldDir=process.env.MURAGE_DATA_DIR,oldTap=process.env.MURAGE_GATE_TAP;process.env.MURAGE_DATA_DIR=scratch;process.env.MURAGE_GATE_TAP='1';
 try {await instance.adapter.sendTurn({threadId:'epoch',cwd:fixtureBotFolder(),text:'fixture',askLevel:true,routeAsks:true,permissionNow:()=>ask?{askLevel:true,routeAsks:true}:{noLimits:true,stopLine:true}});await recorder.until(e=>e.type==='content.delta');await run({instance,recorder,scratch,log,witness,set:v=>{ask=v;},change:()=>instance.adapter.onPostureChange!('epoch')});}
 finally{recorder.stop();await instance.dispose();if(oldDir===undefined)delete process.env.MURAGE_DATA_DIR;else process.env.MURAGE_DATA_DIR=oldDir;if(oldTap===undefined)delete process.env.MURAGE_GATE_TAP;else process.env.MURAGE_GATE_TAP=oldTap;await removeTempDir(scratch);}
}
it('T5a unlimited successful owner posture epochs in one continued turn',async()=>{
 await epochFixture({},async c=>{
  for(const level of [false,true,false]){c.set(level);await expect(c.change()).resolves.toBeUndefined();}
  const frames=readFileSync(c.log,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  expect(frames.filter(f=>f.launch).map(f=>f.readonly)).toEqual([true,false,true,false]);
  // MAIN RULING: the mode-change receipt confirms the prompt write; the child consumes it asynchronously.
  await expect.poll(()=>readFileSync(c.witness,'utf8'),{timeout:5000}).toContain('replacement process');
  expect(readFileSync(join(c.scratch,'nolim-protocol.ndjson'),'utf8').split('\n').filter(s=>s.includes('"native":"replacement-session"'))).toHaveLength(3);
  writeFileSync(join(c.scratch,'finish'),'go');await c.recorder.until(e=>e.type==='turn.completed');
  expect(c.recorder.events.find(e=>e.type==='turn.completed')?.ok).toBe(true);
 });
},30000);
it('T5b one failed replacement retries and acknowledges',async()=>{
 await epochFixture({FAIL_SPAWNS:'1'},async c=>{c.set(false);await expect(c.change()).resolves.toBeUndefined();expect(readFileSync(c.log,'utf8').split('\n').filter(s=>s.includes('"launch":true'))).toHaveLength(3);expect(c.recorder.events.filter(e=>e.type==='runtime.error')).toHaveLength(0);});
},30000);
it('T5c two failed replacements exhaust exactly once without a hang',async()=>{
 await epochFixture({FAIL_SPAWNS:'2'},async c=>{c.set(false);await expect(c.change()).rejects.toThrow();await c.recorder.until(e=>e.type==='turn.completed');expect(c.recorder.events.find(e=>e.type==='turn.completed')?.stopReason).toBe('posture-recovery-exhausted');expect(c.recorder.events.filter(e=>e.type==='runtime.error'&&e.message==='The engine did not acknowledge the changed permission level.')).toHaveLength(1);expect(readFileSync(c.log,'utf8').split('\n').filter(s=>s.includes('"launch":true'))).toHaveLength(3);});
},30000);
it('T5d failure budget resets after each successful posture epoch',async()=>{
 await epochFixture({FAIL_PATTERN:'2,4'},async c=>{c.set(false);const changed=c.change();void changed.catch(()=>{});await expect.poll(()=>readFileSync(c.log,'utf8').split('\n').filter(s=>s.includes('"launch":true')).length,{timeout:5000,interval:1}).toBeGreaterThanOrEqual(3);c.set(true);await expect(changed).resolves.toBeUndefined();expect(readFileSync(c.log,'utf8').split('\n').filter(s=>s.includes('"launch":true'))).toHaveLength(5);expect(c.recorder.events.filter(e=>e.type==='runtime.error')).toHaveLength(0);});
},30000);
it('T5e latest level during restart is rechecked after ready',async()=>{
 await epochFixture({},async c=>{c.set(false);const changing=c.change();void changing.catch(()=>{});await expect.poll(()=>readFileSync(c.log,'utf8').split('\n').filter(s=>s.includes('"launch":true')).length,{timeout:5000,interval:1}).toBeGreaterThanOrEqual(2);c.set(true);await expect(changing).resolves.toBeUndefined();const launches=readFileSync(c.log,'utf8').trim().split('\n').map(s=>JSON.parse(s)).filter(f=>f.launch);expect(launches.map(f=>f.readonly)).toEqual([true,false,true]);expect(readFileSync(join(c.scratch,'nolim-protocol.ndjson'),'utf8').trim().split('\n').map(s=>JSON.parse(s)).filter(x=>x.type==='posture.ack').map(x=>x.level)).toEqual(['unlimited','ask']);});
},30000);

// U-S4 (upstream eb0e20179): an engine that moves itself out of the read-only mode mid-turn is seen, and an Ask turn refuses.
it.each([false, true])('U-S4 an engine that loosens its own mode ends the Ask turn (selfLoosen=%s)', async selfLoosen => {
 ensureDirs();const decisionFixture=fixture('ask');let turnId='';
 const scratch = mkdtempSync(join(tmpdir(), 'posture-'));
 const cli = fileURLToPath(new URL('./testing/posture-acp.mjs', import.meta.url));
 chmodSync(cli, 0o755);
 const gate = join(scratch, 'go'), log = join(scratch, 'protocol.jsonl');
 const instance = await createAcpDriver({
  driverKind: 'postureTest', displayName: 'Posture', models: { default: '', options: [] },
  defaultCli: cli, nativeSource: 'test.acp', loginNote: 'unused', spawnArgs: () => [gate, log, ...(selfLoosen ? ['--self-loosen'] : [])],
  pickAuthMethod: () => null, authFailure: 'continue', isAuthenticated: () => true,
  askStop: { sessionMode: { readOnly: 'readonly', normal: 'normal' }, apply: async () => undefined }, fluxReach: () => "elsewhere" as const
 }).create({ instanceId: 'posture', displayName: 'Posture', enabled: true, environment: {}, config: { cli, fullAuto: false } });
 const recorder = recordEvents(instance.adapter);
 d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>({generation:'g',threadId:'switch',botId:'b',principal:'owner',roomOwnerOnly:true,initiator:{k:'owner-typed'},at:1}),live:()=>({botId:'b',turnId,providerInstanceId:'posture',principal:'owner',owner:true,level:'ask'})});
 d.installDecisionTransport({interrupt:async()=>{},respond:(target,answer,options)=>(instance.adapter.respondToRequest as unknown as (t:string,r:string,a:typeof answer,o:typeof options)=>Promise<import('../contracts.ts').RequestDelivery>)(target.threadId,target.requestId,answer,options)});
 const offIngress=d.installRequestIngress({subscribe:fn=>instance.adapter.onEvent(event=>{if(event.type==='turn.started')turnId=event.turnId??'';fn({...event,providerInstanceId:'posture'});})});
 const off = instance.adapter.onEvent(e => {if(e.type==='request.opened'){const handle=d.openRequest({kind:'engine',threadId:e.threadId,requestId:String(e.requestId)});expect(d.decide(handle,baseRun)).toEqual({kind:'run'});void d.deliverRequest(handle);}});
 try {
  await instance.adapter.sendTurn({ threadId: 'switch', cwd: fixtureBotFolder(), text: 'fixture', askLevel: true, routeAsks: true, permissionNow: () => ({ askLevel: true, routeAsks: true }) });
  await recorder.until(e => e.type === 'content.delta');
  writeFileSync(gate, 'go');
  const done = await recorder.until(e => e.type === 'turn.completed') as { ok?: boolean };
  expect(done.ok).toBe(!selfLoosen);
  expect(recorder.events.filter(e => e.type === 'runtime.error' && e.message === 'The engine did not acknowledge the changed permission level.')).toHaveLength(selfLoosen ? 1 : 0);
 } finally { off();offIngress();decisionFixture.dispose();recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
});

// Astra df807d92d0: on a resumed session the engine can loosen its own mode after the read-only answer but before the prompt.
// That update is live, not replay; the prompt must not go out. The history replay sent before the load reply stays ignored.
// lostload: the load fails as a missing session and a fresh session opens; the failed reply ends replay the same way.
// samewrite: the switch shares one stdout write with the set_mode reply (a resumed-session classification row; the queue race itself is U-S4c).
it.each([['none', false], ['preprompt', true], ['lostload', true], ['samewrite', true]] as const)('U-S4b a resumed session loosened before the prompt sends no prompt (%s)', async (load, preprompt) => {
 ensureDirs();const decisionFixture=fixture('ask');let turnId='';
 const scratch = mkdtempSync(join(tmpdir(), 'posture-'));
 const cli = fileURLToPath(new URL('./testing/posture-acp.mjs', import.meta.url));
 chmodSync(cli, 0o755);
 const gate = join(scratch, 'go'), log = join(scratch, 'protocol.jsonl');
 writeFileSync(gate, 'go');
 const instance = await createAcpDriver({
  driverKind: 'postureTest', displayName: 'Posture', models: { default: '', options: [] },
  defaultCli: cli, nativeSource: 'test.acp', loginNote: 'unused', spawnArgs: () => [gate, log, ...(preprompt ? ['--preprompt-loosen'] : []), ...(load === 'lostload' ? ['--load-missing'] : []), ...(load === 'samewrite' ? ['--same-write'] : [])],
  pickAuthMethod: () => null, authFailure: 'continue', isAuthenticated: () => true,
  // timing only: hold the window between the read-only answer and the prompt open until the engine's switch is on the wire
  askStop: { sessionMode: { readOnly: 'readonly', normal: 'normal' }, apply: async ({ askLevel }) => { if (!askLevel || !preprompt || load === 'samewrite') return; while (!existsSync(gate + '.loosened')) await new Promise(r => setTimeout(r, 10)); await new Promise(r => setTimeout(r, 100)); } }, fluxReach: () => "elsewhere" as const
 }).create({ instanceId: 'posture', displayName: 'Posture', enabled: true, environment: {}, config: { cli, fullAuto: false } });
 const recorder = recordEvents(instance.adapter);
 d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>({generation:'g',threadId:'switch',botId:'b',principal:'owner',roomOwnerOnly:true,initiator:{k:'owner-typed'},at:1}),live:()=>({botId:'b',turnId,providerInstanceId:'posture',principal:'owner',owner:true,level:'ask'})});
 d.installDecisionTransport({interrupt:async()=>{},respond:(target,answer,options)=>(instance.adapter.respondToRequest as unknown as (t:string,r:string,a:typeof answer,o:typeof options)=>Promise<import('../contracts.ts').RequestDelivery>)(target.threadId,target.requestId,answer,options)});
 const offIngress=d.installRequestIngress({subscribe:fn=>instance.adapter.onEvent(event=>{if(event.type==='turn.started')turnId=event.turnId??'';fn({...event,providerInstanceId:'posture'});})});
 const off = instance.adapter.onEvent(e => {if(e.type==='request.opened'){const handle=d.openRequest({kind:'engine',threadId:e.threadId,requestId:String(e.requestId)});expect(d.decide(handle,baseRun)).toEqual({kind:'run'});void d.deliverRequest(handle);}});
 try {
  await instance.adapter.sendTurn({ threadId: 'switch', cwd: fixtureBotFolder(), text: 'fixture', askLevel: true, routeAsks: true, resumeCursor: 'posture', permissionNow: () => ({ askLevel: true, routeAsks: true }) });
  const done = await recorder.until(e => e.type === 'turn.completed') as { ok?: boolean };
  const frames = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  expect(frames.some(x => x.method === 'session/load')).toBe(true);
  expect(frames.some(x => x.method === 'session/new')).toBe(load === 'lostload');
  expect(frames.filter(x => x.method === 'session/set_mode').map(x => x.params.modeId)).toEqual(['readonly']);
  expect(frames.some(x => x.method === 'session/prompt')).toBe(!preprompt);
  expect(done.ok).toBe(!preprompt);
  expect(recorder.events.filter(e => e.type === 'runtime.error' && e.message === 'The engine did not acknowledge the changed permission level.')).toHaveLength(preprompt ? 1 : 0);
 } finally { off();offIngress();decisionFixture.dispose();recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
},30000);

// Astra f4dea54ca8: the engine's switch is queued behind a tool frame that waits for the read-only posture to finish applying.
// Setup resumes from that same posture first; the queued switch must still be handled before the prompt (fresh session).
it('U-S4c a switch queued behind a posture-waiting tool frame sends no prompt', async () => {
 ensureDirs();const decisionFixture=fixture('ask');let turnId='';
 const scratch = mkdtempSync(join(tmpdir(), 'posture-'));
 const cli = fileURLToPath(new URL('./testing/posture-acp.mjs', import.meta.url));
 chmodSync(cli, 0o755);
 const gate = join(scratch, 'go'), log = join(scratch, 'protocol.jsonl');
 writeFileSync(gate, 'go');
 const instance = await createAcpDriver({
  driverKind: 'postureTest', displayName: 'Posture', models: { default: '', options: [] },
  defaultCli: cli, nativeSource: 'test.acp', loginNote: 'unused', spawnArgs: () => [gate, log, '--tool-queue'],
  pickAuthMethod: () => null, authFailure: 'continue', isAuthenticated: () => true,
  // timing only: hold the read-only apply until the tool frame and the switch are on the wire (both queue behind it)
  askStop: { sessionMode: { readOnly: 'readonly', normal: 'normal' }, apply: async ({ askLevel }) => { if (!askLevel) return; writeFileSync(gate + '.applying', 'go'); while (!existsSync(gate + '.queued')) await new Promise(r => setTimeout(r, 10)); await new Promise(r => setTimeout(r, 100)); } }, fluxReach: () => "elsewhere" as const
 }).create({ instanceId: 'posture', displayName: 'Posture', enabled: true, environment: {}, config: { cli, fullAuto: false } });
 const recorder = recordEvents(instance.adapter);
 d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>({generation:'g',threadId:'switch',botId:'b',principal:'owner',roomOwnerOnly:true,initiator:{k:'owner-typed'},at:1}),live:()=>({botId:'b',turnId,providerInstanceId:'posture',principal:'owner',owner:true,level:'ask'})});
 d.installDecisionTransport({interrupt:async()=>{},respond:(target,answer,options)=>(instance.adapter.respondToRequest as unknown as (t:string,r:string,a:typeof answer,o:typeof options)=>Promise<import('../contracts.ts').RequestDelivery>)(target.threadId,target.requestId,answer,options)});
 const offIngress=d.installRequestIngress({subscribe:fn=>instance.adapter.onEvent(event=>{if(event.type==='turn.started')turnId=event.turnId??'';fn({...event,providerInstanceId:'posture'});})});
 const off = instance.adapter.onEvent(e => {if(e.type==='request.opened'){const handle=d.openRequest({kind:'engine',threadId:e.threadId,requestId:String(e.requestId)});expect(d.decide(handle,baseRun)).toEqual({kind:'run'});void d.deliverRequest(handle);}});
 try {
  await instance.adapter.sendTurn({ threadId: 'switch', cwd: fixtureBotFolder(), text: 'fixture', askLevel: true, routeAsks: true, permissionNow: () => ({ askLevel: true, routeAsks: true }) });
  const done = await recorder.until(e => e.type === 'turn.completed') as { ok?: boolean };
  const frames = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  expect(frames.some(x => x.method === 'session/new')).toBe(true);
  expect(frames.filter(x => x.method === 'session/set_mode').map(x => x.params.modeId)).toEqual(['readonly']);
  expect(frames.some(x => x.method === 'session/prompt')).toBe(false);
  expect(done.ok).toBe(false);
  expect(recorder.events.filter(e => e.type === 'runtime.error' && e.message === 'The engine did not acknowledge the changed permission level.')).toHaveLength(1);
 } finally { off();offIngress();decisionFixture.dispose();recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
},30000);

// Astra d484de9e77: a frame read WHILE the pre-prompt drain runs. The owner turns Ask on while the turn starts (the turn began at
// default approval), so a tool frame waits on that read-only change and holds the queue when the drain begins. The engine then
// writes a stream frame and its switch away from read-only; both queue behind the frame the drain is already waiting on.
// GUARD row: the same ordering with only the stream frame (the engine stays read-only): the prompt is sent and the turn completes.
it.each([['switch', true], ['GUARD harmless frame', false]] as const)('U-S4d a switch read while the pre-prompt drain runs sends no prompt (%s)', async (_row, loosen) => {
 ensureDirs();const decisionFixture=fixture('ask');let turnId='';
 const scratch = mkdtempSync(join(tmpdir(), 'posture-'));
 const cli = fileURLToPath(new URL('./testing/posture-acp.mjs', import.meta.url));
 chmodSync(cli, 0o755);
 const gate = join(scratch, 'go'), log = join(scratch, 'protocol.jsonl');
 writeFileSync(gate, 'go');
 let ask = false, entered!: () => void;
 const prePromptEntered = new Promise<void>(r => { entered = r; });
 const wait = async (f: string) => { while (!existsSync(f)) await new Promise(r => setTimeout(r, 10)); await new Promise(r => setTimeout(r, 100)); };
 const instance = await createAcpDriver({
  driverKind: 'postureTest', displayName: 'Posture', models: { default: '', options: [] },
  defaultCli: cli, nativeSource: 'test.acp', loginNote: 'unused', spawnArgs: () => [gate, log, '--drain-queue', ...(loosen ? [] : ['--drain-harmless'])],
  pickAuthMethod: () => null, authFailure: 'continue', isAuthenticated: () => true,
  // timing only: the read-only apply holds until the engine's second write is queued; the pre-prompt step holds until the tool
  // frame waits on that apply, then lets setup reach the drain and tells the engine to write (.drain)
  askStop: { sessionMode: { readOnly: 'readonly', normal: 'normal' }, apply: async ({ askLevel }) => { if (!askLevel) return; writeFileSync(gate + '.applying', 'go'); await wait(gate + '.queued2'); } },
  prePrompt: { refusal: 'unused', notice: '', apply: async () => { entered(); await wait(gate + '.queued'); setTimeout(() => writeFileSync(gate + '.drain', 'go'), 50); } },
  fluxReach: () => "elsewhere" as const
 }).create({ instanceId: 'posture', displayName: 'Posture', enabled: true, environment: {}, config: { cli, fullAuto: false } });
 const recorder = recordEvents(instance.adapter);
 d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>({generation:'g',threadId:'switch',botId:'b',principal:'owner',roomOwnerOnly:true,initiator:{k:'owner-typed'},at:1}),live:()=>({botId:'b',turnId,providerInstanceId:'posture',principal:'owner',owner:true,level:ask?'ask':'auto'})});
 d.installDecisionTransport({interrupt:async()=>{},respond:(target,answer,options)=>(instance.adapter.respondToRequest as unknown as (t:string,r:string,a:typeof answer,o:typeof options)=>Promise<import('../contracts.ts').RequestDelivery>)(target.threadId,target.requestId,answer,options)});
 const offIngress=d.installRequestIngress({subscribe:fn=>instance.adapter.onEvent(event=>{if(event.type==='turn.started')turnId=event.turnId??'';fn({...event,providerInstanceId:'posture'});})});
 const off = instance.adapter.onEvent(e => {if(e.type==='request.opened'){const handle=d.openRequest({kind:'engine',threadId:e.threadId,requestId:String(e.requestId)});expect(d.decide(handle,baseRun)).toEqual({kind:'run'});void d.deliverRequest(handle);}});
 try {
  await instance.adapter.sendTurn({ threadId: 'switch', cwd: fixtureBotFolder(), text: 'fixture', routeAsks: true, permissionNow: () => ask ? { askLevel: true, routeAsks: true } : { routeAsks: true } });
  await prePromptEntered;
  ask = true;
  const changed = instance.adapter.onPostureChange!('switch').catch(() => {});
  const done = await recorder.until(e => e.type === 'turn.completed') as { ok?: boolean };
  await changed;
  const frames = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  expect(existsSync(gate + '.queued2')).toBe(true);
  expect(frames.filter(x => x.method === 'session/set_mode').map(x => x.params.modeId)).toEqual(['readonly']);
  expect(frames.some(x => x.method === 'session/prompt')).toBe(!loosen);
  expect(done.ok).toBe(!loosen);
  expect(recorder.events.filter(e => e.type === 'runtime.error' && e.message === 'The engine did not acknowledge the changed permission level.')).toHaveLength(loosen ? 1 : 0);
 } finally { off();offIngress();decisionFixture.dispose();recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
},30000);
