import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawn} from 'node:child_process';
import {readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {launchVerificationServer,type VerificationServer} from '../scripts/control-murage.ts';
import {withTurnSecrets} from './testing/fixture-dump.ts';
import {USER_CHROME_ALLOW_REASON} from '../shared/browser-unavailable.ts';
const instrumentation=`
import {registerHooks} from 'node:module';import {readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
const dir=process.env.MURAGE_DATA_DIR,binary=join(dir,'fixture-engine');writeFileSync(binary,'#!/bin/sh\\nexit 0\\n',{mode:0o755});// Windows also compares the closing process's program with the engine's (browser-daemon-identity.ts), so there the engine is the idle process's own program.
process.env.MURAGE_AGENT_BROWSER_PATH=process.platform==='win32'?process.execPath:binary;
const cfg=JSON.parse(readFileSync(join(dir,'config.json'),'utf8'));cfg.features={browser:true};cfg.instances.verification.environment={...cfg.instances.verification.environment,FAKE_CLAUDE_DUMP_EACH_TURN:'1'};writeFileSync(join(dir,'config.json'),JSON.stringify(cfg));
writeFileSync(join(dir,'bots.json'),JSON.stringify([{id:'direct',name:'Ava',threadId:'thread-direct',tasks:[],useMyChrome:true,modelSelection:{instanceId:'verification',model:'fake-model'}}]));writeFileSync(join(dir,'endpoint'),'one');
registerHooks({load(url,context,next){
 if(url.endsWith('/browser-direct-readiness.ts'))return{format:'module',shortCircuit:true,source:'import {readFileSync} from \"node:fs\";export function directConnectionState(proxy,endpoint){return proxy?.chromeEndpoint===endpoint?proxy.state:\"absent\";}export async function observeDirectReadiness(){return readFileSync(process.env.MURAGE_DATA_DIR+\"/readiness\",\"utf8\");}'};
 if(url.endsWith('/user-chrome.ts')){let source=readFileSync(new URL(url),'utf8');source=source.replace('export async function userChromeListening(dataDir: string = userChromeDataDir(), timeoutMs = 1000): Promise<\"listening\" | \"off\"> {','export async function userChromeListening(dataDir: string = userChromeDataDir(), timeoutMs = 1000): Promise<\"listening\" | \"off\"> { return \"listening\";');source=source.replace('export function readUserChromeEndpoint(dataDir: string = userChromeDataDir()): string | null {','export function readUserChromeEndpoint(dataDir: string = userChromeDataDir()): string | null { return "ws://127.0.0.1:9222/devtools/browser/"+readFileSync(process.env.MURAGE_DATA_DIR+"/endpoint","utf8");');return{format:'module-typescript',shortCircuit:true,source:'import {readFileSync} from "node:fs";\\n'+source};}
 if(url.endsWith('/user-chrome-proxy.ts'))return{format:'module',shortCircuit:true,source:'export class UserChromeProxy {static dials=0;static async start(endpoint){if(endpoint.endsWith("b14-slow"))await new Promise(r=>setTimeout(r,3500));return {chromeEndpoint:endpoint,connection:++this.dials,state:endpoint.endsWith("new-waiting")?"idle":endpoint.endsWith("now-asking")?"waiting":"allowed",engineUrl:endpoint,guardUrl:endpoint,botScope:()=>new Set(),async close(){this.state="closed";}};}}'};
 if(url.endsWith('/browser-native-relay.ts'))return{format:'module',shortCircuit:true,source:'export function createNativeBrowser(){return {get daemonIdentity(){try{return JSON.parse(process.getBuiltinModule("node:fs").readFileSync(process.env.MURAGE_DATA_DIR+"/identity.json","utf8"));}catch{return undefined;}},protected:async()=>false,request:async(method)=>{if(method==="tools/call"&&process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/slowstep"))await new Promise(r=>setTimeout(r,5000));return {tools:[]};},command:async()=>({}),connect:async()=>{if(process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/slowconnect"))await new Promise(r=>setTimeout(r,1500));return "stream";},input(){},resetStream(){},close:async()=>{if(process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/failclose"))throw new Error("close timeout");if(process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/slowclose"))await new Promise(r=>setTimeout(r,3000));}};}'};
 if(url.endsWith('/browser-engine.ts')){const source=readFileSync(new URL(url),'utf8').replace('if (browserHostRequiresSandboxBypass({','if (false && browserHostRequiresSandboxBypass({').replace('if (status.kind !== \\"unavailable\\" || !status.checking) return status;','if (process.getBuiltinModule(\\"node:fs\\").existsSync(process.env.MURAGE_DATA_DIR+\\"/checking\\")) { settle.onChecking?.(\\"fixture: the browser is being checked\\"); return status; } if (status.kind !== \\"unavailable\\" || !status.checking) return status;'),a=source.indexOf('export async function verifyAgentBrowserBinary('),b=source.indexOf('export async function ensureChrome(',a);return{format:'module-typescript',shortCircuit:true,source:source.slice(0,a)+'export async function verifyAgentBrowserBinary() {}\\n'+source.slice(b)};}
 if(url.endsWith('/server/index.ts')){let source=readFileSync(new URL(url),'utf8');source=source.replace('try { await unifiedBrowser.forgetEntry(key); }','try { const fixtureRace=readFileSync(process.env.MURAGE_DATA_DIR+"/endpoint","utf8");if(fixtureRace.startsWith("race-")){await unifiedBrowser.take(key,fixtureOwner);if(["race-proxy","race-both"].includes(fixtureRace))userChromeProxies.set(botId,{...withdrawn.proxy,chromeEndpoint:"successor-"+fixtureRace});if(["race-binding","race-both"].includes(fixtureRace))for(const [memo,binding] of withdrawn.bindings)unifiedBrowserBindings.set(memo,{...binding,fixtureSuccessor:true});} await unifiedBrowser.forgetEntry(key); }');source=source.replace('const rebindAfterHold = new Set<string>();','let fixtureOwner=""; const rebindAfterHold = new Set<string>();');source=source.replace('    if (path === \"/api/browser-extension/clients\") {','    if(path === \"/api/fixture/capture-owner\") {fixtureOwner=unifiedBrowser.status(currentSessionKey(\"direct\")).owner;return json(res,200,{captured:!!fixtureOwner});}\\n    if (path === \"/api/browser-extension/clients\") {');const anchor='    if (path === "/api/browser-extension/clients") {';source=source.replace(anchor,'    if(path === "/api/fixture/admission") {const threadId=store.bot("direct").threadId,generation=randomUUID();beginInternalTurn({botId:"direct",threadId,generation,principal:"owner",roomOwnerOnly:true,at:1,initiator:{k:"owner-typed"}},"direct",threadId,generation,0,false);const result=await browserIntegration("direct",undefined,threadId,()=>true,generation);const snapshot=turnBrowsers.get(threadId)?.snapshot;await releaseBrowserCapabilityForThread(threadId);return json(res,200,{result,snapshot});}\\n'+anchor);source=source.replace(anchor,'    if(path === "/api/fixture/direct-state") return json(res,200,{endpoint:userChromeProxies.get("direct")?.chromeEndpoint,published:!!unifiedBrowserBindings.size,state:userChromeProxies.get("direct")?.state,successorBinding:[...unifiedBrowserBindings.values()].some(value=>value.fixtureSuccessor)});\\n    if(path === "/api/fixture/direct-bind") { const binding=await unifiedBrowserBinding("direct",undefined); return json(res,200,{key:binding.key,endpoint:userChromeProxies.get("direct")?.chromeEndpoint,published:!!unifiedBrowserBindings.size,state:userChromeProxies.get("direct")?.state,successorBinding:[...unifiedBrowserBindings.values()].some(value=>value.fixtureSuccessor)}); }\\n'+anchor);return{format:'module-typescript',shortCircuit:true,source};}
 return next(url,context);
}});
`;
// FAKE_CLAUDE_DUMP_EACH_TURN (above): warm S2-R is on by default (warm-s2r-flag.ts, MAIN-RULING :19564), so a mounted turn may reuse
// the previous turn's engine, which writes the fixture dump only when it starts. B14-W1 reads its own turn's browser token from the dump.
let fixture:VerificationServer,headers:Record<string,string>;
/** A real process that only waits, as the browser process of a close that is still running (Windows has no /bin/sleep). */
const idleProcess=()=>spawn(process.execPath,['-e','setTimeout(()=>{},600000)'],{stdio:'ignore',windowsHide:true});
const call=async(path:string,body?:unknown)=>{const response=await fetch(fixture.info.url+path,{headers:{...headers,'content-type':'application/json'},...(body?{method:'POST',body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json() as any};};
const directMessages = async () => ((await call('/api/threads/thread-direct/messages?limit=200')).body.messages ?? []) as { id: string; tool?: { name?: string } }[];
const stopDirect = () => call('/api/bots/direct/interrupt', { threadId: 'thread-direct' });
const startDirect = async (label: string) => {
  await expect.poll(async () => (await call('/api/bots?messages=0')).body.bots.find((bot: { id: string }) => bot.id === 'direct')?.busy === true, { timeout: 30_000 }).toBe(false);
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await call('/api/bots/direct/messages', { threadId: 'thread-direct', text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
  let token: string | undefined;
  await expect.poll(() => {
    try { token = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, 'utf8'))).mcpConfig?.mcpServers?.browser?.env.MURAGE_CONTROL_TOKEN; } catch { token = undefined; }
    return Boolean(token);
  }, { timeout: 20_000, message: 'the live turn has its browser mount' }).toBe(true);
  return token!;
};
const snapshot = (token: string) => fetch(fixture.info.url + '/api/internal/unified-browser', {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ method: 'tools/call', params: { name: 'agent_browser_snapshot', arguments: {} } }),
});
beforeAll(async()=>{fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:instrumentation});const proof=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};headers={'x-murage-surface':'desktop','x-murage-surface-secret':proof.secret};console.log('S3 direct HTTP fixture',JSON.stringify(fixture.info));},60000);
afterAll(async()=>{await fixture?.close();});
it('B11c a Chrome endpoint change advances the live panel generation', async () => {
  const panel = '/api/bots/direct/browser';
  await expect.poll(async () => (await call(panel)).body.connected).toBe(true);
  const first = await call(panel);
  expect(first).toMatchObject({ status: 200, body: { connected: true, held: false } });
  const held = await call(panel, { action: 'take', expectedKey: first.body.sessionKey, expectedRevision: first.body.selectionRevision });
  expect(held).toMatchObject({ status: 200, body: { held: true } });
  const previous = await call(panel, { action: 'release', expectedKey: held.body.sessionKey, expectedRevision: held.body.selectionRevision, control: held.body.control });
  expect(previous).toMatchObject({ status: 200, body: { held: false } });
  const endpoint = join(fixture.info.dataDir, 'endpoint');
  const original = readFileSync(endpoint, 'utf8');
  writeFileSync(endpoint, 'resumed-chrome');
  try {
    await expect.poll(async () => (await call(panel)).body.connected).toBe(true);
    const next = await call(panel);
    expect(next).toMatchObject({ status: 200, body: { connected: true, sessionKey: previous.body.sessionKey } });
    expect(next.body.generation).toBeGreaterThan(previous.body.generation);
    expect((await call(panel+'/frame?generation='+previous.body.generation)).status).toBe(409);
    expect((await call(panel+'/frame?generation='+next.body.generation)).status).toBe(200);
  } finally { writeFileSync(endpoint, original); }
});

it('1024 a turn that binds the owner Chrome while Restart browser is still closing it waits for the close (real HTTP)',async()=>{
 const first=await call('/api/fixture/direct-bind');expect(first.status).toBe(200);
 writeFileSync(join(fixture.info.dataDir,'readiness'),'ready');
 const admitted=await call('/api/fixture/admission');expect(admitted.body.result.integration,JSON.stringify(admitted.body)).toBeTruthy();
 // The first Restart browser starts the engine the second one closes.
 expect((await call('/api/bots/direct/browser',{action:'restart',expectedKey:first.body.key,expectedRevision:0})).status).toBe(200);
 writeFileSync(join(fixture.info.dataDir,'slowclose'),'1');
 try{
  // The owner's Restart browser is answered when its close ends (3s in the fixture); the turn arrives while the close runs.
  let closed=false;
  const restarting=call('/api/bots/direct/browser',{action:'restart',expectedKey:first.body.key,expectedRevision:0}).then(r=>{closed=true;return r;});
  await new Promise(r=>setTimeout(r,700));expect(closed,'the fixture close ended before the turn arrived').toBe(false);
  const t0=Date.now(),turn=await call('/api/fixture/direct-bind');
  expect(Date.now()-t0,'the turn was handed the browser while its close was still running').toBeGreaterThanOrEqual(1500);
  expect(turn).toMatchObject({status:200,body:{key:first.body.key}});
  expect((await restarting).status).toBe(200);
 }finally{rmSync(join(fixture.info.dataDir,'slowclose'),{force:true});}
},30000);

// 1.0.25 U6: the two "Use my Chrome" binds (index.ts:4561 closing remembered binding; :4589 shares the same default and is not reached with a closing entry, a changed endpoint forgets the old one first, which took 37 ms with no wait in a probe) wait for a browser still closing (a close failed, its helper process is still up) as long as a turn waits for the engine check (20 s), longer than the old 5 s.
it.each([['rebind of the closing binding (index.ts:4561)','one']])('U6 a turn that binds the owner Chrome while its browser is still closing for 8 s gets it: %s',async(_name,endpoint)=>{
 const dir=fixture.info.dataDir;
 const first=await call('/api/fixture/direct-bind');expect(first.status).toBe(200);
 writeFileSync(join(dir,'readiness'),'ready');
 expect((await call('/api/fixture/admission')).body.result.integration).toBeTruthy();
 expect((await call('/api/bots/direct/browser',{action:'restart',expectedKey:first.body.key,expectedRevision:0})).status).toBe(200);
 const helper=idleProcess();
 try{
  const {captureDaemonIdentity}=await import('./browser-daemon-identity.ts');writeFileSync(join(dir,'identity.json'),JSON.stringify(await captureDaemonIdentity(helper.pid!,process.execPath)));writeFileSync(join(dir,'failclose'),'1');
  expect((await call('/api/bots/direct/browser',{action:'restart',expectedKey:first.body.key,expectedRevision:0})).status).toBe(503);
  expect((await call('/api/bots/direct/browser')).body).toMatchObject({closing:true});
  rmSync(join(dir,'failclose'));writeFileSync(join(dir,'endpoint'),endpoint);
  const token = await startDirect('Wait for the closing Chrome');
  setTimeout(()=>helper.kill('SIGKILL'),8000);
  expect((await snapshot(token)).status).toBe(200);
 }finally{await stopDirect();helper.kill('SIGKILL');rmSync(join(dir,'failclose'),{force:true});rmSync(join(dir,'identity.json'),{force:true});writeFileSync(join(dir,'endpoint'),'one');}
},60000);

it('T21/M57s/M60s real HTTP Hand back retains held direct publications and drains endpoint rebind',async()=>{
 const first=await call('/api/fixture/direct-bind');expect(first.status).toBe(200);
 const held=await call('/api/bots/direct/browser',{action:'take',expectedKey:first.body.key,expectedRevision:0});expect(held.status).toBe(200);
 writeFileSync(join(fixture.info.dataDir,'endpoint'),'two');
 expect(await call('/api/fixture/direct-bind')).toMatchObject({status:409,body:{error:'Paused for you · Hand back first'}});
 expect(await call('/api/bots/direct/browser')).toMatchObject({status:200,body:{held:true,sessionKey:first.body.key}});
 // The Browser tab reads this answer: a page the owner has taken keeps its Hand back though Chrome has a new endpoint.
 writeFileSync(join(fixture.info.dataDir,'readiness'),'allow_not_given');
 expect((await call('/api/bots/direct/browser-choice/open-chrome')).body).toEqual({readiness:'allow_not_given',myChrome:true,held:true});
 expect(await call('/api/bots/direct/browser',{action:'release',expectedKey:first.body.key,expectedRevision:0,control:held.body.control})).toMatchObject({status:200,body:{held:false}});
 await expect.poll(async()=>(await call('/api/fixture/direct-state')).body.endpoint,{timeout:2000}).toBe('ws://127.0.0.1:9222/devtools/browser/two');
 const next=await call('/api/fixture/direct-bind');expect(next).toMatchObject({status:200,body:{endpoint:'ws://127.0.0.1:9222/devtools/browser/two',published:true}});
 expect((await call('/api/bots/direct/browser-choice/open-chrome')).body,'handed back, and Chrome is not asking').toEqual({readiness:'allow_not_given',myChrome:true});
 writeFileSync(join(fixture.info.dataDir,'endpoint'),'now-asking');
 try{expect((await call('/api/fixture/direct-bind')).status).toBe(200);
  expect((await call('/api/bots/direct/browser-choice/open-chrome')).body,'Chrome shows its question').toEqual({readiness:'allow_not_given',myChrome:true,asked:true});
 }finally{writeFileSync(join(fixture.info.dataDir,'endpoint'),'two');}
},15000);

it.each(['empty','proxy','binding','both'])('T21 HTTP take during withdrawn teardown preserves %s slots',async slots=>{
 const first=await call('/api/fixture/direct-bind');const held=await call('/api/bots/direct/browser',{action:'take',expectedKey:first.body.key,expectedRevision:0});
 expect((await call('/api/fixture/capture-owner')).body.captured).toBe(true);
 expect((await call('/api/bots/direct/browser',{action:'release',expectedKey:first.body.key,expectedRevision:0,control:held.body.control})).status).toBe(200);
 writeFileSync(join(fixture.info.dataDir,'endpoint'),'race-'+slots);
 expect(await call('/api/fixture/direct-bind')).toMatchObject({status:409,body:{error:'Paused for you · Hand back first'}});
 expect(await call('/api/fixture/direct-state')).toMatchObject({status:200,body:{published:true,state:'allowed',successorBinding:['binding','both'].includes(slots),endpoint:['proxy','both'].includes(slots)?'successor-race-'+slots:first.body.endpoint}});
 const status=await call('/api/bots/direct/browser');expect(status).toMatchObject({status:200,body:{held:true,owned:true}});
 writeFileSync(join(fixture.info.dataDir,'endpoint'),'after-race-'+slots);
 expect((await call('/api/bots/direct/browser',{action:'release',expectedKey:first.body.key,expectedRevision:0,control:status.body.control})).status).toBe(200);
 await expect.poll(async()=>(await call('/api/fixture/direct-state')).body.endpoint,{timeout:2000}).toBe('ws://127.0.0.1:9222/devtools/browser/after-race-'+slots);
},15000);

it.each(['chrome_closed','debugging_off','chrome_status_unknown'])('direct reports %s on its first browser call',async cause=>{
 writeFileSync(join(fixture.info.dataDir,'readiness'),cause);
 const before = new Set((await directMessages()).map(message => message.id));
 const notes = async () => (await directMessages()).filter(message => !before.has(message.id) && message.tool?.name?.startsWith('browser unavailable:'));
 try {
  const token = await startDirect(`Browse with ${cause}`);
  expect(await notes()).toEqual([]);
  expect((await snapshot(token)).status).toBe(409);
  expect((await notes()).map(message => message.tool?.name)).toEqual([expect.stringContaining(`browser-cause:${cause}:0|`)]);
 } finally { await stopDirect(); }
});

// Flipped for ledger B13 (MAIN-NOTE 2026-12-09T18:12:19Z, Sean): Chrome's Allow is no longer asked for at admission. A Chrome that
// is open with remote debugging on but not yet Allowed (or a restarted Chrome needing a fresh Allow) mounts the browser; the turn's
// first browser step attaches and asks. Was: admission answered allow_not_given with no browser. Real-turn witness:
// browserfix-1026-api.test.ts B13.
it.each([['allow_not_given','one'],['ready','new-waiting']])('direct admission with %s (endpoint %s) mounts the browser and leaves the Allow to the first browser step',async(cause,endpoint)=>{
 writeFileSync(join(fixture.info.dataDir,'readiness'),cause);
 writeFileSync(join(fixture.info.dataDir,'endpoint'),endpoint);
 try{
  const result=await call('/api/fixture/admission');
  expect(result.body.result.unavailable,JSON.stringify(result)).toBeUndefined();
  expect(result.body.result.integration,JSON.stringify(result)).toBeTruthy();
 }finally{writeFileSync(join(fixture.info.dataDir,'endpoint'),'one');}
});

// LEDGER B14 (MAIN-NOTE 2026-12-09T18:12:19Z, Sean br32): a plain owner turn on My Chrome raised 'Chrome is waiting for your permission';
// Chrome then connected and the card stayed.
// A direct turn no longer starts a browser check before browsing. It must leave the chat quiet even when the engine would have reported checking.
it('B14-W2 a direct turn reports no checking or waiting card before the first browser command',async()=>{
 const speed = 'checking';
 const dir=fixture.info.dataDir;writeFileSync(join(dir,'readiness'),'allow_not_given');writeFileSync(join(dir,'endpoint'),'b14-'+speed);
 writeFileSync(join(dir,'slowconnect'),'1');writeFileSync(join(dir,'checking'),'1');
 const messages=async()=>((await call('/api/threads/thread-direct/messages?limit=200')).body.messages??[]) as {id:string;tool?:{name?:string}}[];
 // the previous turn on this bot is over first, so this message starts its own turn (and its own admission)
 await expect.poll(async()=>!((await call('/api/bots?messages=0')).body.bots as {id:string;busy?:boolean}[]).find(b=>b.id==='direct')?.busy,{timeout:30000,message:'setup: the bot is idle'}).toBe(true);
 const before=new Set((await messages()).map(m=>m.id));
 const fresh=async()=>(await messages()).filter(m=>!before.has(m.id)&&/allow_not_given|the browser check finished|the browser is being checked/.test(m.tool?.name??''));
 try {
  const token = await startDirect('Tell me a short joke before checking Chrome');
  expect(await fresh()).toEqual([]);
  expect((await snapshot(token)).status).toBe(200);
  expect((await fresh()).map(m=>m.tool?.name).filter(name=>/allow_not_given/.test(name??''))).toEqual([]);
 } finally {
  await stopDirect();
  rmSync(join(dir,'slowconnect'),{force:true});rmSync(join(dir,'checking'),{force:true});writeFileSync(join(dir,'endpoint'),'one');
 }
},60000);
// B14-W1 after B13 (FABLE :20147/:20214, ASTRA :20215): a plain turn no longer writes the card at admission; the card is the turn's first
// browser step still waiting on Chrome after 3 s (index.ts unified-browser route, waitingNote). Row 'slow' drives that step
// through the real route with the turn's own token (POST /api/bots/:id/messages, then POST /api/internal/unified-browser); the fixture
// relay holds the step 5 s (slowstep), so the card is written while it waits.
// slow: the step itself reaches Chrome after the card (the Allow was given): the card must clear when the step answers.
// The old 'fast' row (Allow given before the card is written) is gone with the admission card: a step that reaches Chrome within 3 s
// clears its own timer (the route's finally) and writes no card at all, green before and after this fix; B13's plain-turn witness
// (browserfix-1026-api.test.ts, 'a plain turn left a browser card') already pins that no card is left.
it.each([['after the card is written','slow']])('B14-W1 Allow given %s (first browser step): no waiting card is left in the chat',async(_name,speed)=>{
 const bot='direct',thread='thread-direct';
 const dir=fixture.info.dataDir;writeFileSync(join(dir,'readiness'),'allow_not_given');writeFileSync(join(dir,'endpoint'),'b14-'+speed);rmSync(join(dir,'slowconnect'),{force:true});
 const messages=async()=>((await call(`/api/threads/${thread}/messages?limit=200`)).body.messages??[]) as {id:string;tool?:{name?:string}}[];
 const waiting=(name?:string)=>!!name&&(name.includes(USER_CHROME_ALLOW_REASON)||/allow_not_given/.test(name));
 await expect.poll(async()=>!((await call('/api/bots?messages=0')).body.bots as {id:string;busy?:boolean}[]).find(b=>b.id===bot)?.busy,{timeout:30000,message:'setup: the bot is idle'}).toBe(true);
 const before=new Set((await messages()).map(m=>m.id));
 rmSync(fixture.fixtureDumpPath,{force:true});
 try{
  const sent=await call(`/api/bots/${bot}/messages`,{threadId:thread,text:'__fixture_hold_authority__ b14 '+speed});
  expect(sent.status,JSON.stringify(sent.body)).toBeLessThan(300);
  await expect.poll(()=>{try{return !!withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath,'utf8'))).mcpConfig?.mcpServers?.browser;}catch{return false;}},{timeout:20000,message:'setup: the turn mounted its browser'}).toBe(true);
  const token=withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath,'utf8'))).mcpConfig.mcpServers.browser.env.MURAGE_CONTROL_TOKEN;
  // D12 trigger, explicit: the turn's proxy lists its tools first (a call that reads no page); that must not count as Chrome's Allow.
  const list=await fetch(fixture.info.url+'/api/internal/unified-browser',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({method:'tools/list',params:{}})});
  expect(list.status,'setup: the proxy listed its tools').toBe(200);
  writeFileSync(join(dir,'slowstep'),'1');
  const t0=Date.now();let answered='';
  const step=fetch(fixture.info.url+'/api/internal/unified-browser',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({method:'tools/call',params:{name:'agent_browser_snapshot',arguments:{}}})}).then(async r=>{answered=`${r.status} after ${Date.now()-t0} ms: ${(await r.clone().text()).slice(0,300)}`;return r;});
  const cards=async()=>(await messages()).filter(m=>!before.has(m.id)&&/^browser unavailable:/.test(m.tool?.name??''));
  await expect.poll(async()=>(await cards()).length?'card':answered?'no card; the step answered '+answered:'no card yet',{timeout:10000,message:'D12: the first browser step waiting on Chrome said so in the chat'}).toBe('card');
  expect((await step).status,'setup: the step reached Chrome').toBe(200);
  expect((await cards()).map(m=>m.tool?.name).filter(waiting),'B14: a waiting-for-permission card is left after Chrome connected').toEqual([]);
 }finally{
  rmSync(join(dir,'slowstep'),{force:true});
  await call(`/api/bots/${bot}/interrupt`,{threadId:thread}).catch(()=>undefined);
  writeFileSync(join(dir,'endpoint'),'one');
 }
},60000);
it('EP12 explicit direct always probes Chrome',async()=>{expect(await call('/api/bots/direct/browser-choice/preview?mode=your-chrome&route=chrome-direct')).toMatchObject({status:200,body:{listening:'listening'}});});
it('T21 a restored held direct entry registers without losing the owner’s Hand back',async()=>{
 await fixture.close();
 const seed=`const key='murage-uc-'+createHash('sha256').update(JSON.stringify(['original-installation',['user-chrome','direct']])).digest('hex').slice(0,32);writeFileSync(join(dir,'browser-control.json'),JSON.stringify([[key,{held:true,owner:createHash('sha256').update('original-installation:desktop').digest('hex').slice(0,32),generation:4}]]));`;
 fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:"import {createHash} from 'node:crypto';\n"+instrumentation.replace('registerHooks({load',seed+'\nregisterHooks({load')});
 const proof=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};headers={'x-murage-surface':'desktop','x-murage-surface-secret':proof.secret};console.log('S3 restored direct fixture',JSON.stringify(fixture.info));
 const held=await call('/api/bots/direct/browser');expect(held).toMatchObject({status:200,body:{held:true,owned:true}});
 writeFileSync(join(fixture.info.dataDir,'endpoint'),'two');expect((await call('/api/fixture/direct-bind')).status).toBe(409);
 expect(await call('/api/bots/direct/browser',{action:'release',expectedKey:held.body.sessionKey,expectedRevision:0,control:held.body.control})).toMatchObject({status:200,body:{held:false}});
 await expect.poll(async()=>(await call('/api/fixture/direct-state')).body.endpoint,{timeout:2000}).toBe('ws://127.0.0.1:9222/devtools/browser/two');
},60000);
it('builtin locked-page recovery and restart execute through owner HTTP with the current revision',async()=>{
 const preview=await call('/api/bots/direct/browser-choice/preview?mode=builtin');
 const switched=await fetch(fixture.info.url+'/api/bots/direct',{method:'PATCH',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({browserChoice:{mode:'builtin',baseRevision:preview.body.baseRevision,disclosureKey:preview.body.disclosure.disclosureKey}})});
 expect(switched.status).toBe(200);
 let status=(await call('/api/bots/direct/browser')).body;
 const act=async(action:string,extra:Record<string,unknown>={})=>call('/api/bots/direct/browser',{action,expectedKey:status.sessionKey,expectedRevision:status.selectionRevision,generation:status.generation,control:status.control,...extra});
 status=(await act('take')).body;
 expect((await act('input',{event:{type:'input_keyboard',eventType:'char',text:'fixture'}})).status).toBe(200);
 // Sean 1.0.20 ruling: the owner is never asked to hand a browser back. While the owner holds control the turn keeps its browser
 // (each step meets "the owner has taken control"), with no locked-page notice; the bot's new tab comes once control is back.
 const admission=await call('/api/fixture/admission');expect(admission.body.result.unavailable).toBeUndefined();expect(admission.body.result.integration,JSON.stringify(admission.body)).toBeTruthy();
 const reopened=await act('reopen');expect(reopened).toMatchObject({status:200,body:{protectedDocument:false}});status=reopened.body;
 const released=await act('release');expect(released.status).toBe(200);status=released.body;
 expect(await act('restart')).toMatchObject({status:200,body:{protectedDocument:false}});
 const ready=await call('/api/fixture/admission');expect(ready.body.result.integration,JSON.stringify(ready.body)).toBeTruthy();
},15000);
it('1024 a turn on the built-in browser while Restart browser is still closing it waits for the close (real HTTP)',async()=>{
 const status=(await call('/api/bots/direct/browser')).body;
 const warm=await call('/api/fixture/admission');expect(warm.body.result.integration,JSON.stringify(warm.body)).toBeTruthy();
 writeFileSync(join(fixture.info.dataDir,'slowclose'),'1');
 try{
  const restarting=call('/api/bots/direct/browser',{action:'restart',expectedKey:status.sessionKey,expectedRevision:status.selectionRevision,generation:status.generation,control:status.control});
  await new Promise(r=>setTimeout(r,700));
  const t0=Date.now(),turn=await call('/api/fixture/admission');
  expect(Date.now()-t0,'the turn was handed the browser while its close was still running').toBeGreaterThanOrEqual(1500);
  expect(turn.body.result.integration,JSON.stringify(turn.body)).toBeTruthy();
  expect((await restarting).status).toBe(200);
 }finally{rmSync(join(fixture.info.dataDir,'slowclose'),{force:true});}
},30000);

// 1.0.25 U6 (index.ts:4617 bindUserChromeFenced): after a restart a failed close is restored as closing while the in-memory bindings and proxies are empty, so the first
// Use-my-Chrome turn takes the FRESH bind into a closing entry. It waits for the close (here the old helper exits 8 s later) and gets the browser, no unavailable note.
it('U6d a restart with a failed close still running: the first Use-my-Chrome turn waits for it and gets the browser (fresh bind, index.ts:4617)',async()=>{
 await fixture.close();
 const helper=idleProcess();
 try{
  const {captureDaemonIdentity}=await import('./browser-daemon-identity.ts');
  const identity=await captureDaemonIdentity(helper.pid!,process.execPath);
  const seed=`import {createHash} from 'node:crypto';\nconst dir0=process.env.MURAGE_DATA_DIR;const key='murage-uc-'+createHash('sha256').update(JSON.stringify(['original-installation',['user-chrome','direct']])).digest('hex').slice(0,32);writeFileSync(join(dir0,'browser-control.json'),JSON.stringify([[key,{held:false,owner:null,generation:4,protectedDocument:false,protectedReason:null,closeFailed:true,closeRefused:false,daemonIdentity:${JSON.stringify(identity)},closeTarget:{botId:'direct',command:${JSON.stringify(process.execPath)},socketDir:'/tmp/u6d-sock',session:'u6d'}}]]));writeFileSync(join(dir0,'readiness'),'ready');\n`;
  fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:seed+instrumentation});
  const proof=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};headers={'x-murage-surface':'desktop','x-murage-surface-secret':proof.secret};
  writeFileSync(join(fixture.info.dataDir,'readiness'),'ready');
  const status=await call('/api/bots/direct/browser');
  expect(status.body,JSON.stringify(status.body)).toMatchObject({closing:true});
  const token = await startDirect('Wait for the restored Chrome close');
  setTimeout(()=>helper.kill('SIGKILL'),8000);
  const t0=Date.now();
  expect((await snapshot(token)).status).toBe(200);
  expect(Date.now()-t0,'the first browser command did not wait for the close').toBeGreaterThanOrEqual(5000);
 }finally{await stopDirect();helper.kill('SIGKILL');}
},90000);

// GUARD, not a witness: GREEN on 41a74205ab and 86ed1c00b7 too, so the server half does not reproduce on the owner's HTTP path.
// LEDGER B15 server half (MAIN-NOTE :19583, Sean br33.png): Use my Chrome (connected, a turn admitted) -> switch back to the own
// browser through the owner's PATCH. Within 2 s the Browser tab's status has no problem (the panel's 'Unavailable' / 'Chrome did not
// connect'), the old connection's release has settled (no release_pending), and the next switch is not refused as still closing.
it('B15 switching from the owner Chrome back to the own browser settles in 2 s with no problem and no release pending (real HTTP)',async()=>{
 await fixture.close();
 fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:instrumentation});
 const proof=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};headers={'x-murage-surface':'desktop','x-murage-surface-secret':proof.secret};
 writeFileSync(join(fixture.info.dataDir,'readiness'),'ready');
 expect((await call('/api/fixture/direct-bind')).status).toBe(200);
 const turn=await call('/api/fixture/admission');expect(turn.body.result.integration,JSON.stringify(turn.body)).toBeTruthy();
 const patch=async(mode:string)=>{const preview=await call('/api/bots/direct/browser-choice/preview?mode='+mode);
  const r=await fetch(fixture.info.url+'/api/bots/direct',{method:'PATCH',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({browserChoice:{mode,baseRevision:preview.body.baseRevision,disclosureKey:preview.body.disclosure.disclosureKey}})});
  return {status:r.status,body:await r.json()};};
 const t0=Date.now(),switched=await patch('builtin');
 expect(switched.status,JSON.stringify(switched.body)).toBe(200);
 let status:any,bot:any;
 for(;;){status=(await call('/api/bots/direct/browser')).body;bot=(await call('/api/bots/direct')).body;
  if((!status.problem&&!(bot.bot??bot).browserRelease)||Date.now()-t0>2000)break;await new Promise(r=>setTimeout(r,100));}
 expect(Date.now()-t0,'the switch back did not settle within 2 s').toBeLessThan(2000);
 expect(status.problem??null,JSON.stringify(status)).toBeNull();
 expect((bot.bot??bot).browserRelease??null,JSON.stringify((bot.bot??bot).browserRelease)).toBeNull();
 const back=await patch('chrome-direct');
 expect(back.status,JSON.stringify(back.body)).toBe(200);
},30000);
