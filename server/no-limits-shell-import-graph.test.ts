// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { expect, it } from 'vitest';
import ts from 'typescript';
const root = fileURLToPath(new URL('../', import.meta.url));
const source = (file: string) => readFileSync(join(root, file), 'utf8');
const imports = (text: string): string[] => {
  const tree = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true);
  const paths: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) paths.push(node.moduleSpecifier.text);
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) paths.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) paths.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return paths;
};
function files(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(posix.join(dir, entry.name)) : [posix.join(dir, entry.name)]);
}
it('FA-IMPORT: Full access shell readers cannot reach No limits role modules', () => {
  const seen = new Set<string>();
  const queue = ['server/always-ask.ts', 'server/shell/walk.ts'];
  for (const file of queue) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const dependency of imports(source(file))) {
      if (dependency.startsWith('.') && dependency.endsWith('.ts')) queue.push(posix.join(posix.dirname(file), dependency));
    }
  }
  // MAIN RULING 1115-DIGEST-ADOPTED D30; no-limits-shell.ts:9 and no-limits-archives.ts:5.
  expect([...seen].filter(file => /server\/shell\/(?:segments|roles|archive-roles)\.ts$/.test(file)).sort()).toEqual([
    'server/shell/archive-roles.ts', 'server/shell/roles.ts',
  ]);
});
it('M-ONE: legacy call graph cannot reach owner readers or role modules',()=>{
 const modules=new Map<string,{nodes:Map<string,ts.Node>;bindings:Map<string,{file:string;name:string}>}>();
 function module(file:string){
  if(modules.has(file))return modules.get(file)!;
  const nodes=new Map<string,ts.Node>(),bindings=new Map<string,{file:string;name:string}>();
  const tree=ts.createSourceFile(file,source(file),ts.ScriptTarget.Latest,true);
  for(const node of tree.statements){
   if((ts.isFunctionDeclaration(node)||ts.isClassDeclaration(node))&&node.name)nodes.set(node.name.text,node);
   if(ts.isVariableStatement(node))for(const d of node.declarationList.declarations)if(ts.isIdentifier(d.name))nodes.set(d.name.text,d);
   if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)&&node.moduleSpecifier.text.startsWith('.')&&!node.importClause?.isTypeOnly){
    const named=node.importClause?.namedBindings;
    if(named&&ts.isNamedImports(named))for(const b of named.elements)if(!b.isTypeOnly)bindings.set(b.name.text,{file:posix.join(posix.dirname(file),node.moduleSpecifier.text),name:(b.propertyName??b.name).text});
   }
  }
  const entry={nodes,bindings};modules.set(file,entry);return entry;
 }
 const queue=[{file:'server/decision/implementation.ts',name:'describeAction'}],seen=new Set<string>();
 for(const item of queue){
  const key=item.file+':'+item.name;if(seen.has(key))continue;seen.add(key);
  expect(item.file).not.toMatch(/server\/shell\/(?:segments|roles|archive-roles)\.ts$/);
  expect(item.name).not.toMatch(/OwnerNl$/);
  const m=module(item.file),imported=m.bindings.get(item.name);
  if(imported){queue.push(imported);continue;}
  const node=m.nodes.get(item.name);if(!node)continue;
  const visit=(child:ts.Node)=>{
   if(ts.isIdentifier(child)&&child!==('name' in node?(node as any).name:undefined)){
    if(m.bindings.has(child.text)||m.nodes.has(child.text))queue.push({file:item.file,name:child.text});
   }
   ts.forEachChild(child,visit);
  };ts.forEachChild(node,visit);
 }
 // MAIN r2.1 int-A keeps 3b6e50f868: its legacy reader had no archive projection.
 expect(seen.has('server/no-limits-archives.ts:legacyArchiveWrites')).toBe(false);
 expect(seen.has('server/no-limits-shell.ts:simpleCommands')).toBe(true);
});
const FIND_EXEC_LOOP="for(let i=0;i<plain.length;i++)if(plain[i]==='-exec'||plain[i]==='-execdir'){\n      const end=plain.findIndex((p,j)=>j>i&&(p===';'||p==='+'&&plain[j-1]==='{}'));\n      let executableScope=scope;\n      if(plain[i]==='-execdir'){\n        executableScope=child(scope,`${id}/execdir${i}`,'nested');\n        executableScope.context.bound.set('MURAGE_COLLECTOR_UNKNOWN_CWD',null);\n        record('cd',[{parts:[{kind:'var',name:'MURAGE_COLLECTOR_UNKNOWN_CWD',quote:'double'}]}],executableScope,`${id}/execdir-cwd${i}`,'posix','success');\n      }\n      executable(args.slice(i+1,end<0?undefined:end),executableScope,`${id}/exec${i}`,next);\n    }";
// MAIN r4 q1026-green2 item 3: compileProducerGlob's component loop (and the class loop inside it) reads one '/'-split
// component of an already expanded path word with its quote mask (only caller: no-limits-producer-values.ts PRODUCER_GLOB_CALL);
// the '&' it holds is the regexp replacement '\\$&', not an operator scan. Exempt by its exact text.
const GLOB_COMPONENT_LOOP="for (let i = 0; i < text.length;) {\n    const char = String.fromCodePoint(text.codePointAt(i)!);\n    if (active[i] && char === '*') {\n      if (tokens.at(-1)?.kind === 'star') globstar = true;\n      else tokens.push(Object.freeze({ kind: 'star' }));\n      i++; continue;\n    }\n    if (active[i] && char === '?') { tokens.push(Object.freeze({ kind: 'any' })); i++; continue; }\n    if (active[i] && char === '[') {\n      if (text[i + 1] === '[' && [':', '.', '='].includes(text[i + 2] ?? '')) throw new Error('locale-dependent-glob-class');\n      let end = i + 1;\n      if (text[end] === '!' || text[end] === '^') end++;\n      if (text[end] === ']') end++;\n      while (end < text.length && !(text[end] === ']' && active[end])) end++;\n      if (end < text.length) {\n        let body = '';\n        for (let at = i + 1; at < end; at++) {\n          const value = text[at]!;\n          if (at === i + 1 && active[at] && value === '!') body += '^';\n          else if (!active[at] || value === '\\\\' || value === '[' || value === ']') body += value.replace(/[\\\\\\]\\[\\^-]/g, '\\\\$&');\n          else body += value;\n        }\n        if (!body || body === '^') throw new Error('empty-glob-class');\n        const value = '[' + body + ']';\n        new RegExp('^' + value + '$', 'u');\n        tokens.push(Object.freeze({ kind: 'class', value })); i = end + 1; continue;\n      }\n    }\n    tokens.push(Object.freeze({ kind: 'literal', value: char })); i += char.length;\n  }";
const PRODUCER_GLOB_CALL='components = parts.slice(first).map((part, index) => compileProducerGlob(part, masks[first + index]!));';
const PLAIN_SOURCE=',args=words.slice(1),plain=args.map(literalText);';
it('M-ONE: no private operator scanner is added outside the frozen legacy readers',()=>{
 for(const file of files('server').filter(file=>/^server\/no-limits-[^/]+\.ts$/.test(file)&&!file.endsWith('.test.ts')&&!/no-limits-(?:python|javascript)\.ts$/.test(file))){
  const tree=ts.createSourceFile(file,source(file),ts.ScriptTarget.Latest,true);
  const visit=(node:ts.Node,owner='')=>{
   const name=ts.isFunctionDeclaration(node)&&node.name?node.name.text:owner;
   if(ts.isForStatement(node)||ts.isWhileStatement(node)){
    const operators:ts.StringLiteral[]=[];
    let indexing=false;
    const inspect=(part:ts.Node)=>{
     if(ts.isStringLiteral(part)&&/[;|&]/.test(part.text))operators.push(part);
     if(ts.isElementAccessExpression(part))indexing=true;
     ts.forEachChild(part,inspect);
    };inspect(node);
    if(operators.length&&indexing){
     const frozen=file==='server/no-limits-shell.ts'&&node.end<source(file).indexOf('/** Quote-aware executable segments.');
     // MAIN r3 q1026-green2 item 7: find's -exec/-execdir loop reads only parsed words (plain = args.map(literalText),
     // no-limits-collect.ts:190); ';' there is find's own terminator word, not an operator scan of command text. Exempt
     // by its exact text, so any change to that loop is checked again.
     const parsedFindExec=file==='server/no-limits-collect.ts'&&source(file).slice(node.getStart(tree),node.end)===FIND_EXEC_LOOP;
     const globLoopAt=file==='server/no-limits-glob.ts'?source(file).indexOf(GLOB_COMPONENT_LOOP):-1;
     const globComponent=globLoopAt>=0&&node.getStart(tree)>=globLoopAt&&node.end<=globLoopAt+GLOB_COMPONENT_LOOP.length;
     expect(frozen||parsedFindExec||globComponent,file+':'+name).toBe(true);
    }
   }
   ts.forEachChild(node,child=>visit(child,name));
  };visit(tree);
 }
 // The two exemptions hold only while their inputs are parsed words: find's plain is the literal text of the parsed
 // arguments and is set nowhere else, and the glob compiler's one caller hands it a path component of an expanded word.
 const collect=source('server/no-limits-collect.ts');
 expect({plainSource:collect.split(PLAIN_SOURCE).length-1,plainSet:collect.match(/\bplain\s*=(?!=)/g)?.length}).toEqual({plainSource:1,plainSet:1});
 const globCalls=files('server').filter(file=>file.endsWith('.ts')&&!file.endsWith('.test.ts')&&file!=='server/no-limits-glob.ts').flatMap(file=>source(file).split('compileProducerGlob(').slice(1).map(()=>file));
 expect({globCalls,call:source('server/no-limits-producer-values.ts').includes(PRODUCER_GLOB_CALL)}).toEqual({globCalls:['server/no-limits-producer-values.ts'],call:true});
});
