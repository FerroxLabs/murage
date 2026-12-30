// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe,expect,it,vi } from 'vitest';
import { RootRegistry } from './registry.ts';
import { installWipeRootWiring } from './root-wiring.ts';
import type { StoreChange } from '../store.ts';
import { nativeWipeBreaker,wipeBreaker } from '../wipe-breaker.ts';
import { RootRegistry as PiRegistry,wipeBreaker as piWipe } from '../drivers/pi-wipe-check.generated.mjs';

it.each(['EACCES','EPERM','EIO','ETIMEDOUT'])('one %s owner preserves every lexical root and the one-time build',code=>{
 let builds=0,probes=0;
 const registry=new RootRegistry({realpath(p){probes++;if(p.includes('unreadable'))throw Object.assign(Error('fixture'),{code});return p.replace('/logical/','/physical/');},isBlockDevice:()=>null});
 const remove=installWipeRootWiring({bots(){builds++;return [{id:'fixture',cwd:'/logical/unreadable',tasks:[{threadId:'blocked',cwd:'/logical/unreadable-task'},{threadId:'healthy',cwd:'/logical/healthy-task'}]},{id:'other',cwd:'/logical/healthy'}];},groups:()=>[{id:'room'}],groupRoots:()=>['/logical/room'],onChange:()=>()=>{}},registry);
 const initial=probes;
 const ctx={registry,home:'/home/fixture',project:'/work/project',cwd:'/work/project',dataDir:'/state/app',pathPort:{realpath:(p:string)=>p,isBlockDevice:()=>null}};
 for(let i=0;i<10;i++){
  for(const path of ['/logical/unreadable','/logical/unreadable-task','/logical/healthy-task','/physical/healthy-task','/logical/healthy','/physical/healthy','/logical/room','/physical/room'])expect(wipeBreaker('rm -rf '+path,ctx),path).toBeTruthy();
  expect(wipeBreaker('rm -rf /scratch/ordinary',ctx)).toBeNull();
 }
 expect(builds).toBe(1);expect(probes).toBe(initial);
 registry.replace('bot:fixture:cwd',['/logical/next']);expect(registry.containsRoot('/logical/next')).toBe(true);expect(registry.containsRoot('/logical/unreadable')).toBe(false);
 registry.dropBot('fixture');expect(registry.containsRoot('/logical/unreadable-task')).toBe(false);expect(registry.containsRoot('/logical/healthy')).toBe(true);remove();
});

it.each(['start','reset'] as const)('a project list that fails at %s asks before every folder delete until it is rebuilt',when=>{
 vi.useFakeTimers();
 try{
  let fail=when==='start',listener:(change:StoreChange)=>void=()=>{};
  const registry=new RootRegistry({realpath:p=>p,isBlockDevice:()=>false});
  const remove=installWipeRootWiring({bots:()=>[{id:'fixture',cwd:'/work/first'}],groups:()=>[{id:'room'}],groupRoots:()=>{if(fail)throw Error('fixture list');return ['/srv/other/project'];},onChange:fn=>{listener=fn;return()=>{};}},registry);
  if(when==='reset'){fail=true;try{listener({type:'workroot-reset'});}catch{/* Store accepts a failing listener after its save. */}}
  const ctx={registry,home:'/home/fixture',project:'/work/first',cwd:'/work/first',dataDir:'/state/app',platform:'linux' as const,pathPort:{realpath:(p:string)=>p,isBlockDevice:()=>null}};
  const asked=()=>({project:!!wipeBreaker('rm -rf /srv/other/project',ctx),contents:!!wipeBreaker('rm -rf /srv/other/project/*',ctx),children:!!wipeBreaker('rm -rf /srv/other/*',ctx),pattern:!!wipeBreaker('rm -rf /srv/*/project',ctx),
   native:!!nativeWipeBreaker('delete_directory',{path:'/srv/other/project',recursive:true},ctx),ordinary:!!wipeBreaker('rm -rf /srv/scratch/cache',ctx),read:!!wipeBreaker('ls /srv/other/project',ctx)});
  expect(asked()).toEqual({project:true,contents:true,children:true,pattern:true,native:true,ordinary:true,read:false});
  fail=false;vi.advanceTimersByTime(60_000);
  expect(asked()).toMatchObject({project:true,contents:true,children:true,pattern:true,ordinary:false,read:false});
  remove();
 }finally{vi.useRealTimers();}
});

// A mounted drive is a mounted drive whatever the project list says: not built, broken later, or complete with a project on that drive.
const drives=[
 ['darwin','/Volumes/Archive','cd /Volumes/Archive && rm -rf */',undefined],
 ['darwin','/Volumes/Archive','rm -rf /Volumes/Archive/*/',undefined],
 ['linux','/media/fixture/archive','cd /media/fixture/archive && rm -rf */',undefined],
 ['linux','/srv/archive','cd /srv/archive && rm -rf */',undefined],
 ['linux','/srv/archive','cd /srv/archive && git clean -fdx',undefined],
 ['win32','D:/','cd /d D:\\ && rmdir /s /q .','cmd'],
 ['win32','D:/','cd /d D:\\ && for /d %i in (*) do rmdir /s /q "%i"','cmd'],
 ['win32','//server/share','cd "//server/share" && rm -rf */',undefined],
 ['win32','C:/attached/Archive','cd /d C:\\attached\\Archive && for /d %i in (*) do rmdir /s /q "%i"','cmd'],
] as const;
const ownDrives=[['darwin','/Volumes/Archive'],['linux','/media/fixture/archive'],['linux','/srv/archive'],['win32','D:/'],['win32','//server/share'],['win32','C:/attached/Archive']] as const;
const checkers=[['server',RootRegistry,wipeBreaker],['Pi',PiRegistry,piWipe]] as const;
describe.each(checkers)('%s check',(_name,Registry,check)=>{
 function listed(platform:NodeJS.Platform,drive:string,state:'missing'|'broken'|'rebuilt'){
  const folder=(p:string)=>p.replaceAll('\\','/').replace(/\/$/,'').toLowerCase(),root=folder(drive),windows=platform==='win32';
  const on=(p:string)=>folder(p)===root||folder(p).startsWith(root+'/'),id=(p:string)=>on(p)?'drive':'computer';
  const stat=(p:string)=>({dev:on(p)?2:1,ino:1,isSymbolicLink:()=>false});
  let fail=state==='missing',listener:(change:StoreChange)=>void=()=>{};
  const registry=new Registry({realpath:p=>p,isBlockDevice:()=>false});
  const project=windows?'C:/work/project':'/work/project';
  installWipeRootWiring({bots:()=>[{id:'fixture',cwd:project}],groups:()=>[{id:'room'}],groupRoots:()=>{if(fail)throw Error('fixture list');return [drive.replace(/\/$/,'')+'/Client/site'];},onChange:fn=>{listener=fn;return()=>{};}},registry as RootRegistry);
  if(state!=='missing'){fail=true;listener({type:'workroot-reset'});}
  if(state==='rebuilt'){fail=false;vi.advanceTimersByTime(60_000);}
  return {registry,project,ctx:{registry,platform,project,cwd:project,home:windows?'C:/Users/fixture':'/home/fixture',dataDir:windows?'C:/state/app':'/state/app',mountInventory:{contains:()=>false},
   pathPort:{realpath:(p:string)=>p,isBlockDevice:()=>null,stat,lstat:stat,mountId:id,confirmMount:(p:string)=>folder(p)===root}}};
 }
 it.each((['missing','broken','rebuilt'] as const).flatMap(state=>drives.map(row=>[state,...row] as const)))('list %s, %s drive %s: %s asks',(state,platform,drive,command,dialect)=>{
  vi.useFakeTimers();
  try{expect(check(command,{...listed(platform,drive,state).ctx,dialect})).toMatchObject({rule:'delete-root'});}finally{vi.useRealTimers();}
 });
 it('without a list a system folder keeps its own card, every other folder cleanup asks, and one file does not',()=>{
  vi.useFakeTimers();
  try{for(const state of ['missing','broken'] as const){
   const {ctx}=listed('linux','/srv/archive',state),rule=(command:string)=>check(command,ctx)?.rule??null;
   expect({system:rule('rm -rf /us*'),home:rule('rm -rf /hom*'),own:rule('rm -rf */'),other:rule('cd /srv/other && rm -rf */'),clean:rule('cd /srv/other && git clean -fdx'),glob:rule('rm -rf /srv/other/pro*'),file:rule('rm notes.txt'),read:rule('ls /srv')},state)
    .toEqual({system:'delete-system-folder',home:'delete-home',own:'wipe-check-fault',other:'wipe-check-fault',clean:'wipe-check-fault',glob:'wipe-check-fault',file:null,read:null});
  }}finally{vi.useRealTimers();}
 });
 it.each(ownDrives)('a repository cleanup of a whole %s drive %s asks, also where it is the own project folder',(platform,drive)=>{
  vi.useFakeTimers();
  try{for(const state of ['missing','broken','rebuilt'] as const){
   const own={...listed(platform,drive,state).ctx,project:drive,cwd:drive};
   for(const command of ['git clean -fdx',`git -C "${drive}" clean -xdf`])expect(check(command,own),state+' '+command).toMatchObject({rule:'delete-root'});
   expect(check('rm -rf */',own),state).toMatchObject({rule:'delete-root'});
  }}finally{vi.useRealTimers();}
 });
 it.each(ownDrives)('a repository cleanup of an ordinary own project folder on the %s drive %s needs no card',(platform,drive)=>{
  vi.useFakeTimers();
  try{for(const state of ['missing','broken','rebuilt'] as const){
   const project=drive.replace(/\/$/,'')+'/Client/site',{ctx}=listed(platform,drive,state);
   // Another folder mounted inside the project does not make the project a drive.
   const mountInventory={contains:(p:string)=>(project+'/data').toLowerCase().startsWith(p.toLowerCase()),has:()=>false};
   for(const own of [{...ctx,project,cwd:project},{...ctx,project,cwd:project,mountInventory}])expect(check('git clean -fdx',own),state).toBeNull();
  }}finally{vi.useRealTimers();}
 });
 it('a repository cleanup where the own project folder is another name for a drive or the home folder asks, and its parent folder is no own folder',()=>{
  vi.useFakeTimers();
  try{for(const state of ['missing','broken','rebuilt'] as const){
   const {ctx}=listed('linux','/srv/archive',state),own={...ctx,project:'/work/link',cwd:'/work/link'};
   const linked=(to:string)=>({...own,mountInventory:{contains:(p:string)=>p==='/srv/archive',has:(p:string)=>p==='/srv/archive'},pathPort:{...ctx.pathPort,realpath:(p:string)=>p.replace(/^\/work\/link(?=\/|$)/,to)}});
   expect(check('git clean -fdx',linked('/srv/archive')),state).toMatchObject({rule:'delete-root'});
   expect(check('git clean -fdx',linked('/home/fixture')),state).toMatchObject({rule:'delete-home'});
   expect(check('git clean -fdx',{...own,project:'/home/fixture',cwd:'/home/fixture'}),state).toMatchObject({rule:'delete-home'});
   expect(check('cd /work && git clean -fdx',own)?.rule??null,state).toBe(state==='rebuilt'?null:'wipe-check-fault');
  }}finally{vi.useRealTimers();}
 });
 it('with a good list ordinary work inside a project needs no card',()=>{
  vi.useFakeTimers();
  try{
   for(const [platform,drive]of [['darwin','/Volumes/Archive'],['linux','/srv/archive']] as const){
    const {ctx}=listed(platform,drive,'rebuilt');
    for(const command of ['rm -rf */','rm -rf build','rm -rf /work/project/dist','git clean -fdx',`rm -rf ${drive}/Client/site/dist`,`cd ${drive}/Client/site && rm -rf */`])expect(check(command,ctx),platform+' '+command).toBeNull();
    expect(check('rm -rf /work/project',ctx),platform).toMatchObject({rule:'delete-system-folder'});
   }
   const {ctx}=listed('win32','D:/','rebuilt');
   for(const command of ['rmdir /s /q build','rmdir /s /q C:\\work\\project\\dist','rmdir /s /q D:\\Client\\site\\dist'])expect(check(command,{...ctx,dialect:'cmd'}),command).toBeNull();
  }finally{vi.useRealTimers();}
 });
});
it.each(checkers)('%s check: emptying a project that is the home folder under another name asks for the home folder',(_name,Registry,check)=>{
 const real=(p:string)=>p.replace(/^\/link(?=\/|$)/,'/home'),registry=new Registry({realpath:real,isBlockDevice:()=>false});registry.replace('bot:a:cwd',['/link/fixture']);
 const ctx={registry,home:'/home/fixture',project:'/work/project',cwd:'/work/project',dataDir:'/state/app',platform:'linux' as const,mountInventory:{contains:()=>false},pathPort:{realpath:real,isBlockDevice:()=>null}};
 expect(check('cd /link/fixture && rm -rf */',ctx)).toMatchObject({rule:'delete-home'});
});
it('a pattern that matches a project and a drive asks for the drive',()=>{
 const stat=(p:string)=>({dev:p.startsWith('/srv/b-drive')?2:1,ino:1,isSymbolicLink:()=>false}),registry=new RootRegistry({realpath:p=>p,isBlockDevice:()=>false});
 registry.replace('bot:a:cwd',['/srv/a-project']);registry.replace('bot:b:cwd',['/srv/b-drive/site']);registry.replace('bot:c:cwd',['/srv/c-project']);
 const ctx={registry,home:'/home/fixture',project:'/work/project',cwd:'/work/project',dataDir:'/state/app',platform:'linux' as const,mountInventory:{contains:()=>false},
  pathPort:{realpath:(p:string)=>p,isBlockDevice:()=>null,stat,lstat:stat,confirmMount:(p:string)=>p==='/srv/b-drive'}};
 expect(wipeBreaker('rm -rf /srv/*-*/',ctx)).toMatchObject({rule:'delete-root'});
});
