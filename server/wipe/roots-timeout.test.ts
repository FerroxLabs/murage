// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect,it,vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { systemPathPort } from './roots.ts';
vi.hoisted(()=>vi.resetModules());
const fixture=vi.hoisted(()=>{
 let resolveWarm!:()=>void;
 const warm=new Promise<void>(resolve=>{resolveWarm=resolve;});
 return {entered:new SharedArrayBuffer(4),warm,resolveWarm};
});
vi.mock('node:worker_threads',async original=>{
 const real=await original<typeof import('node:worker_threads')>();
 return {...real,Worker:class extends real.Worker {
  constructor(source:string|URL,options:import('node:worker_threads').WorkerOptions){
   if(options.workerData?.port){
    options={...options,workerData:{...options.workerData,entered:fixture.entered}};
    source=`
const fixtureThreads=require('node:worker_threads');
fixtureThreads.workerData.port.once('message',()=>setImmediate(()=>fixtureThreads.parentPort.postMessage('warm')));
const native=require('node:fs').realpathSync.native;
require('node:fs').realpathSync.native=p=>{
 if(p!=='/fixture/slow-probe')return native(p);
 const entered=new Int32Array(fixtureThreads.workerData.entered);
 Atomics.store(entered,0,1);
 Atomics.wait(entered,0,1,700);
 return p;
};
`+source;
   }
   super(source,options);
   if(options.workerData?.port)this.once('message',fixture.resolveWarm);
  }
 }};
});
it('the shipped physical probe returns before a slow filesystem call finishes',async()=>{
 const original=realpathSync.native;
 const spy=vi.spyOn(realpathSync,'native').mockImplementation(((p:string)=>{
  if(p==='/fixture/slow-probe'){const entered=new Int32Array(fixture.entered);Atomics.store(entered,0,1);Atomics.wait(entered,0,1,700);return p;}
  return original(p);
 }) as typeof original);
 try{
  // The warm request can time out while the worker is starting.
  try{systemPathPort.realpath('/fixture/not-present');}catch(error){expect(String(error)).toMatch(/wipe-path-probe-timeout/);}
  await fixture.warm;
  const start=performance.now();
  expect(()=>systemPathPort.realpath('/fixture/slow-probe')).toThrow('wipe-path-probe-timeout');
  expect(Atomics.load(new Int32Array(fixture.entered),0)).toBe(1);
  expect(performance.now()-start).toBeLessThan(400);
 }finally{spy.mockRestore();if('close' in systemPathPort)await (systemPathPort as typeof systemPathPort & {close():Promise<void>}).close();}
});
