// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner Pi gate: c3-drivers; owner review regression: c3-nl-b.
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mountPathId,readMountPaths} from '../wipe/mounts.ts';
import {removeTempDirSync} from '../testing/cleanup.ts';
import piPermissionGate from './pi-permission-gate.ts';
// Owners: inventory producer fixture and offline consumer — pi-roots-b.
let dir:string;
beforeEach(()=>{
 dir=mkdtempSync(join(tmpdir(),'pi-review-'));const inventoryPath=join(dir,'inventory'),descriptor=join(dir,'context');
 writeFileSync(inventoryPath,'MURAGE-PI-ROOTS 1 R 00000000-0000-4000-8000-000000000001\n[]');
 writeFileSync(descriptor,JSON.stringify({context:{},inventoryPath}));vi.stubEnv('MURAGE_PI_WIPE_CONTEXT_FILE',descriptor);
});
afterEach(()=>{removeTempDirSync(dir);
 vi.unstubAllEnvs();
 delete (globalThis as Record<symbol,unknown>)[Symbol.for('murage.piGate')];
});

it.each([false,true])('BLOCK-PI home contents block through the disconnected hook, missing secret=%s',async missing=>{
 vi.stubEnv('MURAGE_PI_GATE',missing?'':'fixture-gate');
 vi.stubEnv('MURAGE_PI_NO_LIMITS','1');
 const handlers=new Map<string,(event:any,context:any)=>unknown>();
 piPermissionGate({on:(name:string,handler:any)=>handlers.set(name,handler)} as never);
 const call=handlers.get('tool_call')!;
 const context={cwd:'/work/project/pkg',hasUI:false,ui:{}};
 expect(await call({toolName:'bash',input:{command:'rm -rf ~/*'}},context)).toMatchObject({block:true});
 expect(await call({toolName:'bash',input:{command:'rm -rf /usr/*'}},context)).toMatchObject({block:true});
 expect(await call({toolName:'bash',input:{command:'rm -rf /*'}},context)).toMatchObject({block:true});
 expect(await call({toolName:'bash',input:{command:'rm -rf /work/project/pkg/build/*'}},context)).toBeUndefined();
 expect(await call({toolName:'bash',input:{command:'printf "rm -rf ~/*"'}},context)).toBeUndefined();
});

it.each([true,false])('Pi alone holds a cleanup of the drive this folder is on, project on that drive=%s',async listed=>{
 const folder=dirname(fileURLToPath(import.meta.url)).replaceAll('\\','/'),paths=readMountPaths(process.platform,()=>readFileSync('/proc/self/mountinfo','utf8'),(file,args)=>execFileSync(file,args,{encoding:'utf8'}));
 const drive=mountPathId(folder,paths,process.platform)!;expect(drive).toBeTruthy();
 writeFileSync(join(dir,'inventory'),'MURAGE-PI-ROOTS 1 R 00000000-0000-4000-8000-000000000002\n'+JSON.stringify(listed?[folder]:[]));
 vi.stubEnv('MURAGE_PI_GATE','');vi.stubEnv('MURAGE_PI_NO_LIMITS','1');
 const handlers=new Map<string,(event:any,context:any)=>unknown>();
 piPermissionGate({on:(name:string,handler:any)=>handlers.set(name,handler)} as never);
 const call=(command:string)=>handlers.get('tool_call')!({toolName:'bash',input:{command}},{cwd:folder,hasUI:false,ui:{}});
 // The commands are only read, never run.
 expect(await call(`cd "${drive.replace(/\/$/, "")}/" && rm -rf */`)).toMatchObject({block:true});
 expect(await call(`cd "${folder}" && rm -rf */`)).toBeUndefined();
 expect(await call('git clean -fdx')).toBeUndefined();
 expect(await call('rm -rf build')).toBeUndefined();
});

it.each([true,false])('Pi alone holds a repository cleanup where the working folder is the whole drive, project list readable=%s',async readable=>{
 const paths=readMountPaths(process.platform,()=>readFileSync('/proc/self/mountinfo','utf8'),(file,args)=>execFileSync(file,args,{encoding:'utf8'}));
 const drive=mountPathId(dirname(fileURLToPath(import.meta.url)).replaceAll('\\','/'),paths,process.platform)!.replace(/\/$/,'')+'/';
 writeFileSync(join(dir,'inventory'),readable?'MURAGE-PI-ROOTS 1 R 00000000-0000-4000-8000-000000000003\n'+JSON.stringify([drive]):'MURAGE-PI-ROOTS 1 R 00000000-0000-4000-8000-000000000003\nunread');
 // As the Pi driver hands it over: the bot's own project folder is the drive itself.
 writeFileSync(join(dir,'context'),JSON.stringify({context:{project:drive},inventoryPath:join(dir,'inventory')}));
 vi.stubEnv('MURAGE_PI_GATE','');vi.stubEnv('MURAGE_PI_NO_LIMITS','1');
 const handlers=new Map<string,(event:any,context:any)=>unknown>();
 piPermissionGate({on:(name:string,handler:any)=>handlers.set(name,handler)} as never);
 // The command is only read, never run.
 expect(await handlers.get('tool_call')!({toolName:'bash',input:{command:'git clean -fdx'}},{cwd:drive,hasUI:false,ui:{}})).toMatchObject({block:true});
});
