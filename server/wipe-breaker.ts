// SPDX-License-Identifier: AGPL-3.0-or-later
// The only call-site surface for the narrow whole-root/disk breaker.
import { alwaysAskCommand } from './always-ask.ts';
import { evidenceScan,coarseEvidence } from './wipe/evidence.ts';
import { homedir } from 'node:os';
import type { AlwaysAskHit } from './always-ask.ts';
import type { NativeEffect } from './no-limits-fs.ts';
import { known, opaque, type WipeContext, type WipeEffect, type Verdict, type Dialect, type WipeScan, type EffectRecord, type Invocation } from './wipe/types.ts';
import { cleanText } from './wipe/expand.ts';
import {interpreterEffects} from './wipe/interp.ts';
import { parse, walk,peel } from './wipe/invocation.ts';
import { effectRecord,invocationSnapshot } from './wipe/effect-records.ts';
import { effectRecordsOf } from './wipe/programs.ts';
import { fromNativeEffects, fromNativeInput } from './wipe/native.ts';
import { RootClassifier } from './wipe/roots.ts';
import { registeredWipeProjects } from './wipe/registry.ts';
import { decide, faultVerdict } from './wipe/decide.ts';
import { readScriptBody, writtenScriptRuns, SCRIPT_DEPTH_MAX } from './wipe/script-bodies.ts';
export type { WipeContext } from './wipe/types.ts';
export const wipeCheckFault=():AlwaysAskHit=>{const {rule,what}=faultVerdict();return {rule,what};};
const hit=(verdict:Verdict):AlwaysAskHit|null=>verdict.k==='run'?null:{rule:verdict.rule,what:verdict.what};
const nativePaths=(effects:WipeEffect[],ctx:WipeContext)=>{const home=ctx.home??ctx.env?.HOME??ctx.env?.USERPROFILE??homedir(),expand=(v:import('./wipe/types.ts').Value)=>v.k==='known'?{...v,s:v.s.replace(/^~(?=[\\/]|$)/,home)}:v;return effects.map((effect):WipeEffect=>effect.k==='move-away'?{...effect,source:expand(effect.source)}:effect.k==='sync-wipe'?{...effect,dest:expand(effect.dest)}:'target'in effect?{...effect,target:expand(effect.target)}:effect);};
// Shell and code text may run where this host cannot look (WSL, a container, Cloud exec): item 4(b) lexical homes apply.
// Native tools act on this host and keep their existing release semantics.
// Checker internals: wfp-b2. Breaker ingress and overflow guard: r2-wait-c4-misc-d2c.
// MAIN RULING 1115-C4D2-GROK H2: a saturated glob inventory cannot prove an ordinary delete.
// Keep the registry's bounded-array contract; consult the complete subtree when available.
class ProtectedGlobOverflow extends Error {}
const breakerClassifier=(ctx:WipeContext,lexicalHomes=false)=>{
 const registry:ConstructorParameters<typeof RootClassifier>[1]=ctx.registry??registeredWipeProjects;
 const classifier=new RootClassifier(ctx,{
  contains:path=>registry.contains(path),
  ...(registry.containsIdentity?{containsIdentity:(stat:Parameters<NonNullable<typeof registry.containsIdentity>>[0])=>registry.containsIdentity!(stat)}:{}),
  protectedSubtreeChildren:dir=>{
   const complete=registry.protectedSubtreeChildren;
   const children=complete?.call(registry,dir)??registry.protectedChildren?.(dir)??[];
   if(children!=='unknown'&&(children.length>256||(!complete&&children.length===256)))throw new ProtectedGlobOverflow('wipe-protected-glob-overflow');
   return children;
  },
 },lexicalHomes);
 if(ctx.sure){
  const classify=classifier.classify.bind(classifier);
  classifier.classify=(value,follow)=>{const root=classify(value,follow);
   return root==='project-root'&&value.k==='known'&&value.candidates?.some(s=>classify({...value,s,candidates:undefined},follow)===undefined)?undefined:root;};
 }
 return classifier;
};
const evaluate=(records:EffectRecord[],ctx:WipeContext):WipeScan=>{
 // Only a directly typed format can add a disk card here. Other disk effects must not outrank a project wipe.
 const applicable=ctx.sure&&ctx.platform==='win32'&&ctx.dialect==='sh'
  ?records.filter(({effect,origin})=>effect.k==='disk-tool'?effect.tool==='format'&&origin.dialect!=='cmd':effect.k!=='device-write')
  :records;
 try{return {hit:hit(decide(applicable.map(record=>record.effect),breakerClassifier(ctx,true))),records};}
 catch(error){if(error instanceof ProtectedGlobOverflow)return {hit:wipeCheckFault(),records};throw error;}
};
const emptyScan=(hit:AlwaysAskHit|null):WipeScan=>({hit,records:[]});
const faultScan=(hit:AlwaysAskHit|null):WipeScan=>({hit,records:[],fault:true});
// The recovery scanner neither tracks same-command assignments nor expands cmd variables: a variable the same
// text assigns, or a cmd variable, is undecided there. A variable the text never sets stays the scanner's own call.
const unreadVariable=(text:string)=>{for(const m of text.matchAll(/\$\{?([A-Za-z_]\w*)(?!\w)(?!\s*=(?!=))|%[A-Za-z_]\w*%/g))if(m[1]===undefined||new RegExp('(?:^|[\\s;&|({])\\$?'+m[1]+'\\s*=','i').test(text))return true;return false;};
/** OVERREACH #6: a session-written script this text runs has its body read, for the wipe check only.
 * MAIN-RULING c27 (S4): a body that cannot be read (depth max, unavailable) is not evidence of a wipe: the calling text's own scan stands.
 * Past the candidate-folder overflow the session-written bodies of that name are read with an unknown folder: a readable wipe still cards. */
function scriptBodyScan(scan:WipeScan,text:string,ctx:WipeContext,home:string):WipeScan {
 const depth=ctx.scriptDepth??0;
 if(depth>=SCRIPT_DEPTH_MAX)return scan;
 const runs=writtenScriptRuns(text,ctx,home);
 if(!runs.length)return scan;
 for(const run of runs){
  // bundlereview H1: a heredoc this text writes is read; a session-written file under the same name is read from disk too (Astra d31362c8a9)
  for(const body of [...(run.body!==undefined?[{text:run.body}]:[]),...(run.body===undefined||run.disk?[(ctx.sessionFile??readScriptBody)(run.path)]:[])]){
   if(body==='unavailable')continue;
   const inner=readAs(body.text,{...ctx,scriptDepth:depth+1,lang:run.lang,...(run.cwd?{cwd:run.cwd}:{}),...(run.overflow?{cwdOpaque:true}:{}),...(run.lang==='sh'?{dialect:'sh' as const}:{})});
   if(inner.hit)return inner.fault?faultScan(inner.hit):emptyScan(inner.hit);
  }
 }
 return scan;
}
function readAs(text:string,ctx:WipeContext,guessed=false,pwshArgs?:Set<string>):WipeScan {
 let state:import('./wipe/types.ts').ShellState|undefined;
 try{
  // MAIN RULING 23:15Z(c): retain the existing fork-bomb card.
  if((text.includes('(')||text.includes('function'))&&/(?:^|[^\w:])[\w:]+\s*\(\s*\)\s*\{|\bfunction\b/.test(text)){const bomb=alwaysAskCommand(text);if(bomb?.rule==='fork-bomb')return emptyScan(bomb);}
  const home=ctx.home??ctx.env?.HOME??ctx.env?.USERPROFILE??homedir();
  // MAIN RULING 1114-WIPE-FIXTURE-DIRECTION item 5: variable values come only from the caller's engine env.
  const env=new Map<string,string|undefined>();
  for(const [name,value]of Object.entries({HOME:home,USERPROFILE:home})){env.delete(name);env.set(name,value);}
  for(const [name,value]of Object.entries(ctx.env??{})){env.delete(name);env.set(name,value);}
  const cwd=ctx.cwd??ctx.workFolder??ctx.project;
  // A shell sets PWD to its own working directory at start.
  if(cwd&&!ctx.cwdOpaque){env.delete('PWD');env.set('PWD',cwd);}
  // Product retention asks the classifier itself (static roots, registered projects, lexical homes; no IO).
  let lexical:RootClassifier|undefined;const protect=(path:string)=>{try{return !!(lexical??=new RootClassifier(ctx,ctx.registry??registeredWipeProjects,true)).classifyLexical(path);}catch{return true;}};
  const dialect:Dialect=ctx.dialect??(ctx.shell==='pwsh'||ctx.lang==='pwsh'?'pwsh':/^\s*(?:[&.]\s+)?(?:Remove-Item|Move-Item|ri|mi|Set-Location|Push-Location|Pop-Location|sl|Get-ChildItem|gci|Format-Volume|Clear-Disk|Initialize-Disk|Rename-Item|Get-Item)\b/i.test(text)?'pwsh':/^\s*(?:rd|rmdir|del|erase|move|robocopy|format)\s+\//i.test(text)?'cmd':'sh');
  state={env,home,platform:ctx.platform,proc:{},exported:new Set(env.keys()),exportedFns:new Set(),noEnv:ctx.env===undefined,vars:new Map(),arrays:new Map(),functions:new Map(),links:new Map(),dirStack:[],drive:/^([a-z]:)/i.exec(cwd??'')?.[1],startCwd:cwd,lexicalProtected:protect,cwd:!ctx.cwdOpaque&&cwd?known(cwd):opaque('cwd'),dialect,depth:0,guessed,pwshArgs};
  if(ctx.lang==='py'||ctx.lang==='js'){const scan=interpreterEffects(text,env.get('HOME')??env.get('USERPROFILE')??home),nested=[...scan.shells.flatMap(body=>peel([known('sh'),known('-c'),known(body)],state!)),...scan.argv.flatMap(argv=>peel(argv,state!))];const origin:Invocation={program:ctx.lang,argv:[],rawArgv:[],redirects:[],...state};const snapshot=invocationSnapshot(origin);return evaluate([...scan.effects.map(effect=>effectRecord(effect,snapshot)),...nested.flatMap(effectRecordsOf)],ctx);}
  const invocations=walk(parse(cleanText(text),dialect),{...state,env:new Map(state.env)});
  const scan=evaluate(invocations.flatMap(effectRecordsOf),ctx);
  return scan.hit||dialect!=='sh'?scan:scriptBodyScan(scan,text,ctx,home);
 }catch{
  try{const recovery=evaluate(evidenceScan(cleanText(text),state??{home:homedir(),env:new Map(),cwd:opaque('cwd'),dialect:'sh',depth:0}).flatMap(effectRecordsOf),{...ctx,pathPort:{realpath:()=>null,isBlockDevice:()=>null}});return {...recovery,hit:recovery.hit??(unreadVariable(text)&&coarseEvidence(text)?wipeCheckFault():null),fault:true};} // recovery tracks no assignments: an unread variable is undecided
  catch{return faultScan(coarseEvidence(text)?wipeCheckFault():null);}
 }
}
// MAIN RULING 1114-WIPE-FIXTURE-DIRECTION item 4(a): a caller that names no dialect may be handing over
// PowerShell or cmd text. Text carrying their markers is also read in those dialects; any reading that cards, cards.
// Markers are command words and switches only: each shell expands only its own variable syntax, so a foreign
// variable (`%USERPROFILE%` after rm, `$HOME` after rd) never selects a reading. cmd switches rule out PowerShell.
const pwshMarker=/(?:^|[\s;|&({=])(?:[a-z]+-(?:item|childitem|location|content|volume|disk|partition|expression|itemproperty)|rd|del|erase|ri|rmdir|gci|iex|pwsh|powershell)(?:\.exe)?(?=[\s;|)]|$)|(?:^|\s)-(?:fo|for|forc|force|rec|recu|recur|recurs|recurse|literalpath|whatif)(?=\s|$)|^\s*&\s/i;
const cmdMarker=/(?:^|[\s&|(])(?:rd|rmdir|del|erase|format|cmd|robocopy|move|if\s+exist|for\s+\/?%)(?:\.exe)?(?=\s|$)/i;
const cmdSwitch=/(?:^|\s)\/[a-z?](?=\s|$)/i;
// A PowerShell host handed backslash-quoted text is the cmd / CreateProcess spelling of an inner quote.
const hostEscapedQuote=/(?:^|[\s&|(])(?:pwsh|powershell)(?:\.exe)?\s[^\n]*\\"/i;
export function inspectWipe(text:string,ctx:WipeContext={}):WipeScan {
 if(typeof text!=='string')return faultScan(wipeCheckFault());
 const pwshArgs=text.includes('\\"')?new Set<string>():undefined;
 const first=readAs(text,ctx,false,pwshArgs);
 if(first.hit||ctx.dialect||ctx.shell||ctx.lang||text.length>65536)return first;
 for(const dialect of [pwshMarker.test(text)&&!cmdSwitch.test(text)?'pwsh':undefined,cmdMarker.test(text)||hostEscapedQuote.test(text)?'cmd':undefined] as (Dialect|undefined)[]){
  if(!dialect)continue;
  const other=readAs(text,{...ctx,dialect},true,pwshArgs);if(other.hit)return other;
 }
 return first;
}
export function nativeWipeBreaker(tool:string,input:unknown,ctx:WipeContext={},filePaths?:readonly string[]):AlwaysAskHit|null {
 return inspectNativeWipe([],tool,input,ctx,filePaths).hit;
}
export function nativeEffectsWipe(effects:readonly NativeEffect[],ctx:WipeContext={}):AlwaysAskHit|null {
 return inspectNativeWipe(effects,'native',undefined,ctx).hit;
}

export function wipeBreaker(text:string,ctx:WipeContext,withRecords:true):WipeScan;
export function wipeBreaker(text:string,ctx?:WipeContext):AlwaysAskHit|null;
export function wipeBreaker(text:string,ctx:WipeContext={},withRecords=false):AlwaysAskHit|null|WipeScan {
 const scan=inspectWipe(text,ctx);return withRecords?scan:scan.hit;
}
/** Native effects use the same mandatory record constructor as shell effects. */
export function inspectNativeWipe(effects:readonly NativeEffect[],tool:string,input:unknown,ctx:WipeContext={},filePaths?:readonly string[]):WipeScan {
 try{
  const classifier=breakerClassifier(ctx);
  const values=nativePaths(effects.length?fromNativeEffects(effects,v=>classifier.isDevice(v)):fromNativeInput(tool,input,filePaths,v=>classifier.isDevice(v)),ctx);
  const origin:Invocation={program:tool||'native',argv:effects.flatMap(effect=>[known(effect.path),...(effect.source===undefined?[]:[known(effect.source)])]),rawArgv:[],redirects:[],cwd:ctx.cwd?known(ctx.cwd):opaque('cwd'),dialect:ctx.dialect??'sh',platform:ctx.platform,home:ctx.home,env:new Map(Object.entries(ctx.env??{}))};
  const snapshot=invocationSnapshot(origin);return {hit:hit(decide(values,classifier)),records:values.map(effect=>effectRecord(effect,snapshot))};
 }catch{return faultScan(wipeCheckFault());}
}
