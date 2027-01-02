import { expect,it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
const { helpStepBacks,previousRelease,stepBackTarget }=await import(new URL('../electron/previous-release.mjs',import.meta.url).href) as Record<string,(version?:string)=>any>;
const source=readFileSync(new URL('../electron/main.mjs',import.meta.url),'utf8');
const tree=ts.createSourceFile('main.mjs',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
function find(pick:(node:ts.Node)=>ts.Expression|undefined) {
 let found:ts.Expression|undefined;
 const walk=(node:ts.Node)=>{found??=pick(node);ts.forEachChild(node,walk);};walk(tree);
 expect(found).toBeDefined();return found!.getText(tree);
}
function downgradeArgs(parameters: object) {
 return runInNewContext(find(node=>ts.isConditionalExpression(node)&&node.condition.getText(tree)==='operation === "memory-downgrade"'?node.whenTrue:undefined),{dataDirectory:'/fixture',parameters});
}
// main.mjs's own Help items at this version of the app: what each one says, and what the recovery command gets once it is chosen
function helpItems(version:string) {
 const chosen:string[]=[];
 const items=runInNewContext(find(node=>ts.isVariableDeclaration(node)&&node.name.getText(tree)==='stepBackItems'?node.initializer:undefined),
  {app:{getVersion:()=>version},helpStepBacks,prepareForPreviousVersion:async(release:string)=>{chosen.push(release);}}) as Array<{label:string;click():void}>;
 return items.map(item=>{chosen.length=0;item.click();expect(chosen).toHaveLength(1);return [item.label,downgradeArgs({to:stepBackTarget!(chosen[0])})];});
}
const prepared=(to:string)=>['memory-downgrade','--data-dir','/fixture','--to',to];
// bc9a7855baf: the previous release comes from the app's own version, and a release is always named; no step stands in for another one
it('D3 desktop rollback defaults to the previous release memory shape and offers it in Help',()=>{
 expect(helpItems('1.0.29')[0]).toEqual(['Prepare to reinstall Murage 1.0.28…',prepared('16')]);
 expect(helpItems('1.0.28')[0]).toEqual(['Prepare to reinstall Murage 1.0.27…',prepared('16')]);
 expect(helpItems('1.0.27')[0]).toEqual(['Prepare to reinstall Murage 1.0.26…',prepared('16')]);
 expect(helpItems('1.0.26')[0]).toEqual(['Prepare to reinstall Murage 1.0.25…',prepared('15')]);
 expect(helpItems('1.0.27')).toContainEqual(['Prepare to reinstall Murage 1.0.18…',prepared('13')]);
 // Settings > About & updates takes the same release as Help's first item
 expect(source).toContain('void prepareForPreviousVersion(previousRelease(app.getVersion()))');
 expect(previousRelease!('1.0.27')).toBe('1.0.26');
 expect(stepBackTarget!('1.0.17')).toBeNull();
});
it('D3 retains the explicit 1.0.2 rollback target',()=>{
 expect(downgradeArgs({to:'10'})).toEqual(prepared('10'));
 for(const version of ['1.0.26','1.0.27','1.0.28','1.0.29'])expect(helpItems(version)).toContainEqual(['Prepare to reinstall Murage 1.0.2…',prepared('10')]);
});
