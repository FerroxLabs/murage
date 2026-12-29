// SPDX-License-Identifier: AGPL-3.0-or-later
// H52 part 2 (MAIN-RULING :24018 (C), page _small/DESIGN-CARRIED-A-1026.md 'H52 part 2'): a project's work folder is
// wipe-protected from the moment its create commits, without a restart. Owner: q1026-carried-a.
// Isolated server, temporary data/home, fake engine only. Never execute wipes. Harness = wipe-project-roots-api.test.ts.
import { mkdirSync, mkdtempSync, rmSync, realpathSync, readFileSync, writeFileSync, existsSync, renameSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { expectedInventoryRoot } from './testing/platform-fixtures.ts';
import { launchVerificationServer } from '../scripts/control-murage.ts';

type Probe = { seq:number; protected:boolean; ready:boolean; generation:string; listed:boolean; armed?:boolean };

it('H52 part 2 root fence: a project created with a work folder protects that folder at once, not only after a restart',async()=>{
 const fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:`
  const fs=await import('node:fs'),path=await import('node:path');
  const {registeredWipeProjects}=await import(${JSON.stringify(new URL('./wipe/registry.ts',import.meta.url).href)});
  const {inventoryPath}=await import(${JSON.stringify(new URL('./pi-root-inventory.ts',import.meta.url).href)});
  const {database}=await import(${JSON.stringify(new URL('./database.ts',import.meta.url).href)});
  const query=path.join(process.env.MURAGE_DATA_DIR,'root-query.json'),result=path.join(process.env.MURAGE_DATA_DIR,'root-result.json');
  let seen=0;
  setInterval(()=>{if(!fs.existsSync(query))return;const input=JSON.parse(fs.readFileSync(query,'utf8'));if(input.seq===seen)return;seen=input.seq;
   let armed;
   // Fault injection for the rollback row: the create's last statement fails after its work_roots write (project-new.ts).
   if(input.arm){database().exec("CREATE TEMP TRIGGER IF NOT EXISTS rootfence_abort BEFORE INSERT ON main.project_activity WHEN NEW.group_id='"+input.arm+"' BEGIN SELECT RAISE(ABORT,'rootfence rollback fixture'); END;");armed=true;}
   let text='';try{text=fs.readFileSync(inventoryPath(),'utf8');}catch{}
   const header=text.split('\\n',1)[0].split(' '),body=text.slice(text.indexOf('\\n')+1);
   let listed=false;try{listed=header[2]==='R'&&JSON.parse(body).includes(input.inventoryRoot);}catch{}
   fs.writeFileSync(result+'.next',JSON.stringify({seq:seen,protected:registeredWipeProjects.containsRoot(input.target),ready:header[2]==='R',generation:header[3]??'',listed,...(armed?{armed}:{})}));fs.renameSync(result+'.next',result);},10).unref();
 `}).catch(error=>{
  const destination=process.env.WIPE_FIXTURE_EVIDENCE;
  if(destination){mkdirSync(destination,{recursive:true});for(const name of readdirSync('/tmp/murage-verification-evidence'))copyFileSync(join('/tmp/murage-verification-evidence',name),join(destination,name));}
  throw error;
 });
 const observations:unknown[]=[];
 let seq=0;
 try{
  const secret=async()=>((await(await fetch(fixture.info.url+'/api/desktop-secret')).json()) as {secret:string}).secret;
  let headers={'content-type':'application/json','x-murage-surface':'desktop','x-murage-surface-secret':await secret()};
  const send=async(method:string,path:string,body?:unknown)=>{
   const response=await fetch(fixture.info.url+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
   const result=await response.json();observations.push({method,path,status:response.status});return {response,result:result as any};
  };
  const api=async(method:string,path:string,body?:unknown)=>{const {response,result}=await send(method,path,body);expect(response.ok,`${method} ${path} ${response.status} ${JSON.stringify(result)}`).toBe(true);return result;};
  const probe=async(target:string,arm?:string):Promise<Probe>=>{
   const current=++seq;writeFileSync(join(fixture.info.dataDir,'root-query.next'),JSON.stringify({seq:current,target,inventoryRoot:expectedInventoryRoot(target),...(arm?{arm}:{})}));
   renameSync(join(fixture.info.dataDir,'root-query.next'),join(fixture.info.dataDir,'root-query.json'));
   let seen:Probe|null=null;
   await expect.poll(()=>{const file=join(fixture.info.dataDir,'root-result.json');seen=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;return seen?.seq;},{timeout:10000,interval:25}).toBe(current);
   observations.push(seen);return seen!;
  };
  const control=mkdtempSync(join(tmpdir(),'rootfence-put-')),folder=mkdtempSync(join(tmpdir(),'rootfence-')),rolled=mkdtempSync(join(tmpdir(),'rootfence-rollback-'));
  try{
   const {bot}=await api('POST','/api/bots',{name:'Root fence fixture',modelSelection:{instanceId:'verification',model:'fixture'}});
   // W-P2b control: a folder set through the work-roots route (server/project-routes.ts:192-193) is protected at once.
   expect((await probe(control)).protected).toBe(false);
   const room=await api('POST','/api/projects',{clientId:'rootfence-put',purpose:'Root fence control',mode:'bots',members:[bot.id]});
   await api('PUT',`/api/groups/${room.group.id}/project/work-roots`,{expectedRevision:room.settings.revision,roots:[{path:control}]});
   expect((await probe(control)).protected).toBe(true);
   // W-P2d: a create without a folder publishes no workroot change (the Pi inventory keeps its generation) and stores no root.
   const before=await probe(folder);
   const plain=await api('POST','/api/projects',{clientId:'rootfence-plain',purpose:'Root fence plain',mode:'bots',members:[bot.id]});
   expect(plain.settings.workRoots).toEqual([]);
   expect((await probe(folder)).generation).toBe(before.generation);
   // Rollback row: the create fails after its work_roots write; nothing it wrote may be protected or published.
   expect((await probe(rolled,'rootfence-rollback')).armed).toBe(true);
   const failed=await send('POST','/api/projects',{clientId:'rootfence-rollback',purpose:'Root fence rollback',mode:'bots',members:[bot.id],folder:rolled});
   expect(failed.response.ok).toBe(false);
   const afterRollback=await probe(rolled);
   expect(afterRollback.protected).toBe(false);
   expect(afterRollback.listed).toBe(false);
   // W-P2a, the harm: the folder given at create is the project's work root and is protected at once.
   expect((await probe(folder)).protected).toBe(false);
   const created=await api('POST','/api/projects',{clientId:'rootfence',purpose:'Root fence fixture',mode:'bots',members:[bot.id],folder});
   expect(created.settings.workRoots.map((root:{path:string})=>root.path)).toEqual([realpathSync(folder)]);
   const live=await probe(realpathSync(folder));
   expect(live.protected).toBe(true);
   // Pi row: the same publish wrote a ready inventory that lists the canonical folder.
   expect(live.ready).toBe(true);
   expect(live.listed).toBe(true);
   // W-P2c: after a restart over the same data the folder is still protected (boot rebuild).
   await fixture.restart();
   headers={...headers,'x-murage-surface-secret':await secret()};
   const rebooted=await probe(realpathSync(folder));
   expect(rebooted.protected).toBe(true);
   expect(rebooted.listed).toBe(true);
  }finally{rmSync(folder,{recursive:true,force:true});rmSync(control,{recursive:true,force:true});rmSync(rolled,{recursive:true,force:true});}
 }finally{
  // The capture belongs to the disposable fixture, outside the repository.
  writeFileSync(join(fixture.info.dataDir,'root-observations.json'),JSON.stringify(observations));
  if(process.env.WIPE_FIXTURE_EVIDENCE){const out=process.env.WIPE_FIXTURE_EVIDENCE;mkdirSync(out,{recursive:true});copyFileSync(fixture.info.logPath,join(out,'server-fixture.log'));writeFileSync(join(out,'root-observations.json'),JSON.stringify(observations));}
  console.log('isolated root registry verification',JSON.stringify({observations:observations.length,probes:seq}));
  await fixture.close();
  expect(existsSync(fixture.info.dataDir)).toBe(false);
 }
},90000);
