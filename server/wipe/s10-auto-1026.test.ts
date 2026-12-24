// SPDX-License-Identifier: AGPL-3.0-or-later
// H52 part 1 (DESIGN-CARRIED-A-1026 r4, GO MAIN-RULING 2026-12-11T08:34:52Z (B)): approving a wide
// find ... -delete is linear in its roots. Owners: producer + fingerprint = q1026-carried-a.
// Entry: the real checker (inspectWipe -> programs.ts -> find.ts) and the approval fingerprint
// (wipeFingerprint / inspectReleaseWipes -> approvedEvidenceCovers), as release-guard reads them.
import {afterEach,expect,it} from 'vitest';
import {mkdtempSync,mkdirSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {removeTempDir} from '../testing/cleanup.ts';
import {inspectWipe} from '../wipe-breaker.ts';
import {extractInspectedOperation} from '../no-limits-operation.ts';
import {wipeFingerprint} from '../decision/wipe-fingerprint.ts';
import {approvedEvidenceCovers,inspectReleaseWipes} from '../decision/release-guard.ts';
import type {WipeContext} from './types.ts';

const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))removeTempDir(dir);});
const scratch=()=>{const dir=mkdtempSync(join(tmpdir(),'s10-auto-'));dirs.push(dir);return dir;};
function operation(text:string,cwd:string){
 const result=extractInspectedOperation({tool:'Bash',input:{command:text,cwd}});
 if(result.kind==='incomplete')throw Error('issued operation required');return result.exactOperation;
}
/** A path port that answers every path and counts the filesystem reads the fingerprint makes. */
function counted(cwd:string){
 const reads={n:0};
 const context:WipeContext={cwd,env:{},pathPort:{realpath:path=>{reads.n++;return path;},isBlockDevice:()=>false,stat:()=>({dev:1,ino:2})}};
 return {reads,context};
}
const roots=(prefix:string,n:number)=>Array.from({length:n},(_,i)=>`${prefix}${i}`);
function fingerprintOf(text:string,cwd:string){
 const {reads,context}=counted(cwd),scan=inspectWipe(text,context);
 const before=reads.n,print=wipeFingerprint(operation(text,cwd),scan.hit?.rule??'wipe-cleared',context,scan.records);
 return {scan,print,reads:reads.n-before,parsed:JSON.parse(print.fingerprint)};
}

it.each([32,512])('A-W1 / FIND-ORIGIN-32: find over %i roots -delete is one origin, linear reads and bytes',n=>{
 const cwd=scratch(),{scan,print,reads,parsed}=fingerprintOf(`find ${roots('i',n).join(' ')} -delete`,cwd);
 expect(scan.records.filter(record=>record.effect.k==='delete')).toHaveLength(n);
 expect(print.fingerprint.length).toBeLessThan(2000*n+10_000);
 expect(reads).toBeLessThan(4*n+32);
 expect(new Set(scan.records.map(record=>record.origin)).size).toBe(1);
 expect(parsed.origins).toHaveLength(1);
},120_000);

it('A-W2: find ... -delete > out shares one origin across the redirect and the find',()=>{
 const cwd=scratch(),{scan,parsed}=fingerprintOf(`find ${roots('a',32).join(' ')} -delete > out`,cwd);
 expect(scan.records.some(record=>record.effect.k==='device-write')).toBe(true);
 expect(scan.records.filter(record=>record.effect.k==='delete')).toHaveLength(32);
 expect(new Set(scan.records.map(record=>record.origin)).size).toBe(1);
 expect(parsed.origins).toHaveLength(1);
});

it('A-W3 (guard): -exec children keep their own small origins and linear reads',()=>{
 const n=512,cwd=scratch(),{scan,reads,parsed}=fingerprintOf(`find ${roots('r',n).join(' ')} -exec rm -rf {} \\;`,cwd);
 expect(scan.records.length).toBeGreaterThan(0);
 expect(reads).toBeLessThan(8*n+64);
 expect(parsed.origins.length).toBeLessThanOrEqual(scan.records.length+1);
 for(const origin of parsed.origins)expect(origin.snapshot.argv.length).toBeLessThanOrEqual(4);
});

it.each([['-L',true],['-H',true],['',false]] as const)('A-W4 (guard): find %s follows on every record exactly when -L/-H is given',(flag,follow)=>{
 for(const n of [2,10_000]){
  const cwd=scratch(),text=`find ${flag} ${roots('f',n).join(' ')} -delete`.replace(/  +/g,' ');
  const deletes=inspectWipe(text,{cwd,env:{}}).records.filter(record=>record.effect.k==='delete');
  expect(deletes).toHaveLength(n);
  expect(deletes.every(record=>record.effect.k==='delete'&&record.effect.follow===follow)).toBe(true);
 }
},120_000);

it('A-W5: the fingerprint is v5, and an approval in the v4 shape never covers it (upgrade or rollback)',()=>{
 const cwd=scratch();for(const name of ['A','B'])mkdirSync(join(cwd,name));
 const op=operation('find A B -delete',cwd),fresh=inspectReleaseWipes(op,true);
 expect(fresh).toHaveLength(1);
 const v5=JSON.parse(fresh[0]!.fingerprint!);
 expect(v5.version).toBe(5);
 // The same evidence spelled as 1.0.25 (v4) wrote it: per-record origin, per-record commands.
 const v4={version:4,wipeClass:v5.wipeClass,completeness:v5.completeness,exactOperation:v5.exactOperation,
  commands:v5.records.map((record:{origin:number})=>({argv:v5.origins[record.origin].argv,objects:v5.origins[record.origin].objects})),
  records:v5.records.map((record:{origin:number})=>({...record,origin:v5.origins[record.origin].snapshot}))};
 const old=[{...fresh[0]!,fingerprint:JSON.stringify(v4)}];
 expect(approvedEvidenceCovers({decisions:[],wipes:fresh},{decisions:[],wipes:old})).toBe(false);
 expect(approvedEvidenceCovers({decisions:[],wipes:old},{decisions:[],wipes:fresh})).toBe(false);
 expect(approvedEvidenceCovers({decisions:[],wipes:inspectReleaseWipes(op,true)},{decisions:[],wipes:fresh})).toBe(true);
});

// A-W9 rows, one per record shape that v5 dedups (q1026-carried-a-r9 SITES.md): find roots, a find -exec child,
// an xargs child fed by a pipeline, and a cd-scoped rm. Each replaces only the LAST target, so a dedup that kept
// the first record's target evidence for every record would still cover the replaced one.
const retargets:[string,(names:string[])=>string][]=[
 ['find roots',names=>`find ${names.join(' ')} -delete`],
 ['find -exec child',names=>`find ${names.join(' ')} -exec rm -rf {} +`],
 ['xargs child of a pipeline',names=>`ls -d ${names.join(' ')} | xargs rm -rf`],
 ['cd-scoped rm',names=>`cd sub && rm -rf ${names.join(' ')}`],
];
it.each(retargets)('A-W9 (guard) %s: a saved v5 approval does not cover the same operation after its last target is replaced',(_shape,command)=>{
 const cwd=scratch(),names=roots('d',8),at=command(['x']).startsWith('cd sub')?join(cwd,'sub'):cwd;
 mkdirSync(join(cwd,'sub'));for(const name of names)mkdirSync(join(at,name));
 const op=operation(command(names),cwd),approved=inspectReleaseWipes(op,true);
 expect(approvedEvidenceCovers({decisions:[],wipes:inspectReleaseWipes(op,true)},{decisions:[],wipes:approved})).toBe(true);
 // The old directory stays (renamed), so the new d7 cannot reuse its inode.
 renameSync(join(at,'d7'),join(at,'d7-old'));mkdirSync(join(at,'d7'));
 expect(approvedEvidenceCovers({decisions:[],wipes:inspectReleaseWipes(op,true)},{decisions:[],wipes:approved})).toBe(false);
});
// Self-review r9 (High): `find -delete` with no root binds the cwd itself (server/wipe/find.ts:25). No argv token names it,
// so only the record's own target evidence (`bound`) carries its identity; replacing the cwd must not stay covered.
it('A-W9 (guard) implicit find root: a saved v5 approval does not cover find -delete after its cwd is replaced',()=>{
 const base=scratch(),cwd=join(base,'w');mkdirSync(cwd);
 const op=operation('find -delete',cwd),approved=inspectReleaseWipes(op,true);
 expect(approvedEvidenceCovers({decisions:[],wipes:inspectReleaseWipes(op,true)},{decisions:[],wipes:approved})).toBe(true);
 renameSync(cwd,join(base,'w-old'));mkdirSync(cwd);
 expect(approvedEvidenceCovers({decisions:[],wipes:inspectReleaseWipes(op,true)},{decisions:[],wipes:approved})).toBe(false);
});
// FIXR q1026-foldk :25448 pass3 (b): at 10000 roots the pre-fix base (852af7b1e6) gives every root its own origin holding
// all 10000 argv, so the scan and its fingerprint grow as n² (180 MB of fingerprint at 1000 roots) and the worker dies out of
// memory before any assertion. This row runs the same checker in a worker capped at a 1 GB heap: base returns the
// out-of-memory code and fails at the toEqual, the fix fits with one origin, linear reads and bytes.
it('A-W1 / FIND-ORIGIN-32: find over 10000 roots -delete fits a 1 GB heap: one origin, linear reads and bytes',async()=>{
 const {Worker}=await import('node:worker_threads'),n=10_000,cwd=scratch(),urls=['../wipe-breaker.ts','../no-limits-operation.ts','../decision/wipe-fingerprint.ts'].map(p=>new URL(p,import.meta.url).href);
 const source=`const {workerData:{n,cwd,urls},parentPort}=require('node:worker_threads');(async()=>{
  const [{inspectWipe},{extractInspectedOperation},{wipeFingerprint}]=await Promise.all(urls.map(u=>import(u)));
  const text='find '+Array.from({length:n},(_,i)=>'i'+i).join(' ')+' -delete',reads={n:0};
  const context={cwd,env:{},pathPort:{realpath:p=>{reads.n++;return p;},isBlockDevice:()=>false,stat:()=>({dev:1,ino:2})}};
  const scan=inspectWipe(text,context),before=reads.n,op=extractInspectedOperation({tool:'Bash',input:{command:text,cwd}}).exactOperation;
  const print=wipeFingerprint(op,scan.hit?.rule??'wipe-cleared',context,scan.records);
  parentPort.postMessage({deletes:scan.records.filter(r=>r.effect.k==='delete').length,origins:new Set(scan.records.map(r=>r.origin)).size,
   bytes:print.fingerprint.length,reads:reads.n-before,printOrigins:JSON.parse(print.fingerprint).origins.length});})();`;
 const result=await new Promise<Record<string,unknown>>(done=>{
  const worker=new Worker(source,{eval:true,workerData:{n,cwd,urls},resourceLimits:{maxOldGenerationSizeMb:1024}});
  worker.once('message',message=>{done(message);void worker.terminate();});worker.once('error',error=>done({error:(error as {code?:string}).code??String(error)}));});
 expect(result).toEqual({deletes:n,origins:1,bytes:expect.any(Number),reads:expect.any(Number),printOrigins:1});
 expect(result.bytes).toBeLessThan(2000*n+10_000);
 expect(result.reads).toBeLessThan(4*n+32);
},120_000);
