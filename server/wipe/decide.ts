// SPDX-License-Identifier: AGPL-3.0-or-later
import type { RootClass, Value, Verdict, WipeEffect } from './types.ts';
// A disk erase stands above the project folder only: Full access knows the home, drive and system cards, not that one, so it may not replace them.
const SERIOUS:Record<RootClass|'disk',number>={'fs-root':7,'drive-root':6,home:5,'homes-parent':5,'os-dir':4,'murage-data':3,disk:2,'project-root':1,unknown:1};
/** Pure decision table: the injected classifier owns all path and device IO. */
export function decide(effects:WipeEffect[],classifier:{classify(v:Value,follow?:boolean,repository?:boolean):RootClass|undefined;isDevice(v:Value):boolean}):Verdict {
 // Every effect is read and the most serious hit is told, the first of equals: a smaller one never stands in for a larger one after it.
 let worst:Verdict={k:'run'},rank=0;
 for(const effect of effects)try{
  if(effect.k==='write'||effect.k==='delete'&&effect.recursive===false)continue;
  if(effect.k==='disk-tool'||effect.k==='device-write'&&classifier.isDevice(effect.target)){
   if(SERIOUS.disk>rank){rank=SERIOUS.disk;worst={k:'card',rule:'disk-erase',what:'This would erase or repartition a disk. Run it anyway?',effect};}
   continue;
  }
  if(effect.k==='device-write')continue;
  const targets=effect.k==='uncertain-operands'?effect.words:effect.k==='move-away'?[effect.source]:effect.k==='sync-wipe'?[effect.dest]:effect.k==='delete'||effect.k==='git-clean'?[effect.target]:[];
  for(const target of targets){
   const follow=effect.k==='uncertain-operands'&&effect.program==='rm'&&target.k==='known'&&(target.wholeDirGlob||/[\\/]$|[\\/]\.$/.test(target.s))?true:'follow'in effect?effect.follow:undefined;
   const root=classifier.classify(target,follow,effect.k==='git-clean');if(!root||effect.k==='git-clean'&&root==='project-root'||root==='project-root'&&target.k==='known'&&target.dirsOnly)continue;
   if(root==='unknown'){if(rank<SERIOUS.unknown){rank=SERIOUS.unknown;worst={...faultVerdict(),effect,root};}continue;}
   const rule=root==='fs-root'||root==='drive-root'?'delete-root':root==='home'||root==='homes-parent'?'delete-home':'delete-system-folder';
   const description=({'fs-root':'the whole filesystem','drive-root':'a whole drive','home':'your whole home folder','homes-parent':'the home folders','os-dir':'a whole operating system folder','murage-data':'all Murage data','project-root':'your whole project folder'} as const)[root];
   if(SERIOUS[root]<=rank)continue;
   rank=SERIOUS[root];worst={k:'card',rule,what:effect.k==='move-away'?`This would move ${description} away. Run it anyway?`:`This would wipe ${description}. Run it anyway?`,effect,root};
  }
 }catch(error){
  // What cannot be read after a hit does not take that hit away.
  if(!rank)throw error;
 }
 return worst;
}
export const faultVerdict=():Extract<Verdict,{k:'card'}>=>({k:'card',rule:'wipe-check-fault',what:"Murage couldn't finish checking this command for a whole-drive wipe. Run it anyway?"});
