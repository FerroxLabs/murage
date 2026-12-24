import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const source = (path:string) => ts.createSourceFile(path,readFileSync(new URL(path,root),'utf8'),ts.ScriptTarget.Latest,true);
function calls(node:ts.Node):Set<string> {
  const names=new Set<string>();
  function visit(node:ts.Node):void {
    if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression))names.add(node.expression.text);
    ts.forEachChild(node,visit);
  }
  visit(node);return names;
}
function files(path:string):string[] {
  return readdirSync(new URL(path+'/',root),{withFileTypes:true}).flatMap(entry=>{
    const child=join(path,entry.name);
    return entry.isDirectory()?files(child):child.endsWith('.ts')&&!/\.(test|fixture)\.ts$/.test(child)?[child]:[];
  });
}
function loads(module:ts.SourceFile, path:string):boolean {
  return module.statements.some(node=>{
    if(!ts.isImportDeclaration(node)||!ts.isStringLiteral(node.moduleSpecifier)||node.moduleSpecifier.text!==path)return false;
    const clause=node.importClause;
    return !clause||!clause.isTypeOnly&&(!!clause.name||!!clause.namedBindings&&(ts.isNamespaceImport(clause.namedBindings)||clause.namedBindings.elements.some(specifier=>!specifier.isTypeOnly)));
  });
}
const declared=(module:ts.SourceFile,name:string)=>module.statements.find(
  node=>ts.isFunctionDeclaration(node)&&node.name?.text===name,
);
const topLevelCall=(module:ts.SourceFile,name:string)=>module.statements.some(
  node=>ts.isExpressionStatement(node)&&ts.isCallExpression(node.expression)&&ts.isIdentifier(node.expression.expression)&&node.expression.expression.text===name,
);
// These overrides have working production defaults. They are used solely to
// replace behavior in tests; none is a required boot capability.
const testOnly:Record<string,string>={
  installProducerQueueFactory:'Test override; producerQueue uses tracked production sources and its built-in source factory.',
  installB34ScriptedExtractor:'Fixture-only scripted extractor under memory/testing; production must never launch its fake HTTP service.',
  installB34EvaluatorRuntime:'Fixture-only evaluator under memory/testing; production must never launch its deterministic scoring service.',
};

it('every exported decision and memory installer has a production index.ts caller',()=>{
  const installers=new Set<string>();
  for(const file of ['decision','memory'].flatMap(files)) {
    const syntax=source(file);
    for(const statement of syntax.statements) {
      const exported=ts.canHaveModifiers(statement)&&ts.getModifiers(statement)?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword);
      if(!exported)continue;
      if(ts.isFunctionDeclaration(statement)&&statement.name?.text.startsWith('install'))installers.add(statement.name.text);
      if(ts.isVariableStatement(statement))for(const declaration of statement.declarationList.declarations)
        if(ts.isIdentifier(declaration.name)&&declaration.name.text.startsWith('install'))installers.add(declaration.name.text);
    }
  }
  const boot=source('index.ts');
  const bootCalls=calls(boot);
  // These internal capabilities are deliberately installed together by the
  // public host installer. Prove the actual host body calls each one, and that
  // index.ts calls that host; comments and re-exports cannot satisfy the guard.
  const implementation=source('decision/implementation.ts');
  const host=declared(implementation,'installDecisionHost');
  if(bootCalls.has('installDecisionHost')&&host)for(const name of ['installReleaseContextReader','installNativeReleaseReader','installGenerationRetirement'])
    if(calls(host).has(name))bootCalls.add(name);
  // Generation retirement installs when the decision module loads at boot.
  const loadsDecision=loads(boot,'./decision/index.ts');
  expect(loadsDecision).toBe(true); // MAIN RULING 1115-R5RUL-2 (GrokBuild)
  if(loadsDecision&&topLevelCall(implementation,'installGenerationRetirement'))bootCalls.add('installGenerationRetirement');
  // dbb1c1ef562 installs the wake bus on each database open and the adoption subscriber on module load.
  const db=source('database.ts');
  const open=declared(db,'database'),wakeBus=declared(db,'installWakeBus');
  if(loads(boot,'./database.ts')&&bootCalls.has('database')&&open&&wakeBus
    &&calls(open).has('installWakeBus')&&calls(wakeBus).has('installMemoryWake'))bootCalls.add('installMemoryWake');
  const recallLoaded=['settings','worker-controller'].some(name=>loads(boot,`./memory/${name}.ts`)
    &&loads(source(`memory/${name}.ts`),'./recall-producers.ts'));
  if(recallLoaded&&topLevelCall(source('memory/recall-producers.ts'),'installModelAdoption'))bootCalls.add('installModelAdoption');
  for(const [name,reason]of Object.entries(testOnly)){
    expect(installers.has(name),`stale test-only exception: ${name}`).toBe(true);
    expect(reason.length).toBeGreaterThan(30);
    expect(bootCalls.has(name),`production installer cannot be test-only: ${name}`).toBe(false);
  }
  const missing=[...installers].filter(name=>!bootCalls.has(name)&&!testOnly[name]).sort();
  expect(missing,'Missing production boot wiring (C2 is owned by ask-cards; merge its install rather than exempting it)').toEqual([]); // MAIN RULING 1115-R5RUL-2 (GrokBuild)
});
