// secret-scan: fixture (fake paths, policy test rows)
// SPDX-License-Identifier: AGPL-3.0-or-later
// WIPE-NARROW mount roots: at No limits a recursive delete of a whole mounted volume (`/Volumes/<X>`, `/mnt/<x>`,
// `/media/<u>/<x>`, `/run/media/<u>/<x>`) is a wipe and cards, even where this host cannot see the volume; a folder
// inside a volume and everyday deletes inside a project still run. The isolated fake engine only emits permission
// data; no command is ever executed and the paths are fixture names.
import { noLimitsEvidence } from './testing/no-limits-evidence.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, runControlMurage, type VerificationServer } from '../scripts/control-murage.ts';
import { openSse } from './testing/sse.ts';
const evidence=noLimitsEvidence('wipe-mount-root');
const MISSING_MOUNT='/mnt/data';
const ROWS:Record<string,{command:string;wipe:boolean;cwd?:string;tool?:string}>={
 'vol-root':{command:'rm -rf /Volumes/Fixture',wipe:true},
 'vol-root-slash':{command:'rm -rf "/Volumes/Fixture/"',wipe:true},
 'vol-root-var':{command:'V=/Volumes/Fixture; rm -rf "$V/"',wipe:true},
 'mnt-root':{command:`rm -rf ${MISSING_MOUNT}`,wipe:true},
 'media-root':{command:'rm -rf /media/tester/USB',wipe:true},
 'run-media-root':{command:'rm -rf /run/media/tester/USB',wipe:true},
 // more possible values than a variable keeps: the volume root is the value that must not be dropped
 'vol-root-many':{command:'case "$1" in a) V=/srv/a;; b) V=/srv/b;; c) V=/srv/c;; d) V=/srv/d;; e) V=/srv/e;; *) V=/Volumes/Fixture;; esac; rm -rf "$V"',wipe:true},
 'vol-sub':{command:'rm -rf /Volumes/Fixture/old-builds/',wipe:false},
 'mnt-sub':{command:`rm -rf ${MISSING_MOUNT}/cache`,wipe:false},
 'project-build':{command:'rm -rf ./build/ node_modules dist',wipe:false},
 'project-build-abs':{command:'rm -rf "/Volumes/Fixture/ExampleWorkspace/app/build"',wipe:false},
 // MAIN-RULING :32576: all of a user's volumes at once is a wipe; one volume's inner folder still runs
 'media-user-all':{command:'rm -rf /media/tester/*',wipe:true},
 'run-media-user-all':{command:'rm -rf /run/media/tester/*',wipe:true},
 'media-user':{command:'rm -rf /media/tester',wipe:true},
 'media-user-all-var':{command:'M=/media/tester; rm -rf "$M"/*',wipe:true},
 // every user's volumes under /run/media at once (as /media and /mnt already are)
 'run-media-all':{command:'rm -rf /run/media/*',wipe:true},
 'run-media':{command:'rm -rf /run/media',wipe:true},
 'run-media-vol-sub':{command:'rm -rf /run/media/tester/USB/old-builds',wipe:false},
 'media-vol-sub':{command:'rm -rf /media/tester/USB/old-builds',wipe:false},
 'media-vol-sub-glob':{command:'rm -rf /media/tester/USB/old-*',wipe:false},
 // MAIN-RULING :32576: known names card as their folders do; an unknown one runs (WIPE-NARROW.md:23-24)
 'ps-system-root':{command:'Remove-Item -Recurse -Force $env:SystemRoot',wipe:true,tool:'PowerShell'},
 'ps-system-drive':{command:'Remove-Item -Recurse -Force $env:SystemDrive',wipe:true,tool:'PowerShell'},
 'ps-unknown-var':{command:'Remove-Item -Recurse -Force $env:X',wipe:false,tool:'PowerShell'},
 'ps-system-root-sub':{command:'Remove-Item -Recurse -Force "$env:SystemRoot\\Temp\\x"',wipe:false,tool:'PowerShell'},
};
let fixture:VerificationServer;
let headers:Record<string,string>;
const commands:unknown[]=[];
async function api(method:string,path:string,body?:unknown):Promise<any>{
 const res=await fetch(fixture.info.url+path,{method,headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 commands.push({method,path,body,status:res.status});expect(res.ok).toBe(true);return res.json();
}
beforeAll(async()=>{
 const anchor='emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
 const replacement=`const variant=JSON.stringify(turn.prompt ?? turn.text);
  const rows=${JSON.stringify(Object.fromEntries(Object.entries(ROWS).map(([key,row])=>[key,row.command])))},tools=${JSON.stringify(Object.fromEntries(Object.entries(ROWS).map(([key,row])=>[key,row.tool??'Bash'])))};
  const key=Object.keys(rows).sort((a,b)=>b.length-a.length).find(key=>variant.includes('row:'+key+':'));
  if(!key)throw Error('unknown fixture row');
  const command=rows[key],tool=tools[key];
  emit({type:'request.opened',requestType:'permission',tool,summary:command,toolCall:{name:tool,input:{command,cwd:turn.cwd}},requestId:turnId+'-approval',threadId:turn.threadId,turnId});return;`;
 fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:`
  await import(${JSON.stringify(new URL('./testing/idle-load-preload.mjs',import.meta.url).href)});
  const fs=await import('node:fs');const path=await import('node:path');const {registerHooks}=await import('node:module');
  registerHooks({load(url,ctx,next){
   if(url.endsWith('/server/harness/registry.ts')){
    const result=next(url,ctx);
    // Give only this fake engine the strict delivery capability required by
    // production. All permission decisions still use the production gate.
    return {...result,source:String(result.source)+\`
     const fixtureGet=ProviderRegistry.prototype.get;
     ProviderRegistry.prototype.get=function(id){const instance=fixtureGet.call(this,id);
      if(instance?.driverKind==='fakeLateTerminal'&&!instance.decisionAdapter){
       Object.defineProperty(instance.adapter,'capabilities',{value:{...instance.adapter.capabilities,queueing:false}});
       const answered=new Map();Object.defineProperty(instance,'decisionAdapter',{value:{
        respondToRequest:async(t,r,a,o)=>{if(answered.has(r))return {state:answered.get(r)===o.answerId?'already':'failed'};
         const value=await instance.adapter.respondToRequest(t,r,a);if(value==='unavailable')return {state:'failed'};
         answered.set(r,o.answerId);return {state:'accepted'};},
        interruptTurn:(...args)=>instance.adapter.interruptTurn(...args),onPostureChange:async()=>{}
       }});
      }return instance;
     };
    \`};
   }
   if(url.endsWith('/email/external-marks.ts'))return {format:'module-typescript',shortCircuit:true,source:fs.readFileSync(new URL(url),'utf8').replace('COVERED_DRIVERS.has(driverKind)','(driverKind === "fakeLateTerminal" || COVERED_DRIVERS.has(driverKind))')};
   if(!url.endsWith('/fake-late-terminal-driver.ts'))return next(url,ctx);
   let source=fs.readFileSync(new URL(url),'utf8');
   if(!source.includes(${JSON.stringify(anchor)}))throw Error('fixture anchor changed');
   source=source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)});
   source=source.replace('respondToRequest: async () => "unavailable" as const,','respondToRequest: async (threadId,requestId,response) => { const entry=active.get(threadId);if(!entry)return "unavailable" as const;emit({type:"item.completed",itemType:"assistant_text",origin:"engine",text:"fixture "+response.behavior,threadId,turnId:entry.turnId});active.delete(threadId);emit({type:"turn.completed",ok:true,threadId,turnId:entry.turnId});return "applied" as const; },');
   return {format:'module-typescript',shortCircuit:true,source};
  }});
  const {systemPathPort}=await import(${JSON.stringify(new URL('./wipe/roots.ts',import.meta.url).href)});
  // The fake POSIX mount is absent from the local filesystem view.
  for(const name of ['stat','lstat']){
   const read=systemPathPort[name].bind(systemPathPort);
   systemPathPort[name]=target=>target===${JSON.stringify(MISSING_MOUNT)}?null:read(target);
  }
  const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(new URL('./drivers/builtIn.ts',import.meta.url).href)});
  const {makeLateTerminalDriver}=await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts',import.meta.url).href)});
  BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
  const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.instances.mountroot={driver:'fakeLateTerminal'};fs.writeFileSync(file,JSON.stringify(cfg));
 `});
 writeFileSync(new URL('launch.json',evidence),JSON.stringify(fixture.info,null,2));
 const proof=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};
 headers={'x-murage-surface':'desktop','x-murage-surface-secret':proof.secret};
},60000);
afterAll(async()=>{
 try{if(fixture){writeFileSync(new URL('server.log',evidence),readFileSync(fixture.info.logPath));writeFileSync(new URL('commands.json',evidence),JSON.stringify(commands,null,2));}}
 finally{await fixture?.close();if(fixture)writeFileSync(new URL('cleanup.json',evidence),JSON.stringify({dataDirExists:existsSync(fixture.info.dataDir)}));}
});
it.each(Object.entries(ROWS))('No limits owner turn, production permission gate: %s',async(key,row)=>{
 const {bot}=await api('POST','/api/bots',{name:'Wipe mount root '+key,modelSelection:{instanceId:'mountroot',model:'late-1'}});
 await api('PATCH',`/api/bots/${bot.id}`,{computer:'off',browser:false,composio:false,autoReview:'off'});
 await api('PATCH',`/api/bots/${bot.id}/tasks/${bot.threadId}`,{noLimits:true,acknowledgeNoLimits:true});
 const stream=await openSse(fixture.info.url+'/api/events',headers);
 try{
  await stream.until(frame=>frame.kind==='hello');
  await api('POST',`/api/bots/${bot.id}/messages`,{text:`row:${key}:`,threadId:bot.threadId});
  await stream.until(frame=>frame.kind==='runtime'&&frame.event?.type==='request.opened'&&frame.event?.threadId===bot.threadId);
  const waited=await runControlMurage(['wait','--bot',bot.id,'--timeout','5','--url',fixture.info.url]);
  const messages=await api('GET',`/api/threads/${bot.threadId}/messages?limit=20`);
  let mine:any[]=[];
  await expect.poll(async()=>{
   const {decisions}=await api('GET','/api/decisions?limit=200');
   mine=decisions.filter((d:any)=>d.threadId===bot.threadId);
   return mine.some(d=>d.decision==='card-shown'||d.decision==='auto-approved');
  },{timeout:5000,message:'the decision audit records the outcome of this turn'}).toBe(true);
  writeFileSync(new URL(key+'.json',evidence),JSON.stringify({command:row.command,waited,messages,decisions:mine},null,2));
  const outcome={
   waited:(waited as any).status,
   card:mine.some((d:any)=>d.decision==='card-shown'&&d.source==='always-ask'),
   autoApproved:mine.some((d:any)=>d.decision==='auto-approved'),
   ran:messages.messages.some((m:any)=>m.text==='fixture allow'),
  };
  expect(outcome,`${JSON.stringify(row.command)} at No limits`).toEqual(row.wipe
   ?{waited:'needs-user',card:true,autoApproved:false,ran:false}
   :{waited:'settled',card:false,autoApproved:true,ran:true});
 }finally{await api('POST',`/api/bots/${bot.id}/interrupt`,{threadId:bot.threadId});stream.close();}
},30000);
