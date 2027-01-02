// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: nl-backup owns this integration regression; tri3-g7-d owns accepted-write correlation.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';
import { proofWorld } from './session-proof-world.ts';
it('an exact correlated direct write confirms the native replay session, while duplicate write evidence does not', () => {
  const source=readFileSync(new URL('./index.ts',import.meta.url),'utf8'),ast=ts.createSourceFile('index.ts',source,ts.ScriptTarget.Latest,true);
  const start=source.indexOf('const validateDirectSubmission ='),end=source.indexOf('onEngineWrite:',start);
  let callback:ts.ArrowFunction|undefined;
  const visit=(node:ts.Node)=>{if(ts.isPropertyAssignment(node)&&node.name.getText(ast)==='attemptWritten'&&node.pos>start&&node.pos<end&&ts.isArrowFunction(node.initializer))callback=node.initializer;ts.forEachChild(node,visit);};visit(ast);
  expect(callback).toBeDefined();
  const recordWrite=ast.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='directAttemptWrite');
  expect(recordWrite).toBeDefined();
  let first=true;
  const generation='generation',batch={written:false,linkOwed:false};
  const written=vi.fn(),replay=vi.fn(),linkWrittenAttempts=vi.fn();
  const context=vm.createContext({databaseGeneration:()=>1,transaction:(run:()=>void)=>run(),BACKGROUND_BUSY_MS:50,submissionBoundary:{attemptWritten:()=>{const result=first;first=false;return result;},noteEngineWrite:written},directAttemptBatches:new Map([[generation,batch]]),linkWrittenAttempts,dispatchClaimId:generation,codexEffortAtWrite:undefined,replayConfirmation:{engineWritten:replay}});
  vm.runInContext(ts.transpileModule(`${recordWrite!.getText(ast)}\nglobalThis.write=${callback!.getText(ast)};`,{compilerOptions:{target:ts.ScriptTarget.ES2023}}).outputText,context);
  context.write('write');context.write('write');
  expect(written).toHaveBeenCalledOnce();
  expect(linkWrittenAttempts).toHaveBeenCalledExactlyOnceWith(generation,batch);
  expect(batch).toEqual({written:true,linkOwed:true});
  expect(replay).toHaveBeenCalledOnce();
});

it('records a duplicate Claude write receipt just once on a live owner turn', async () => {
  const world = await proofWorld('claude', 'none', `
    const {registerHooks: receiptHooks}=await import('node:module');
    const receiptLog=(await import('node:path')).join(process.env.MURAGE_DATA_DIR,'fixture-write-receipts');
    receiptHooks({load(url,context,next){
      const result=next(url,context);
      if(url.endsWith('/server/drivers/claude.ts')) {
        const call='input.attemptWritten?.(releaseAttempt);';
        const source=String(result.source);
        if(source.split(call).length!==2)throw new Error('fixture Claude write callback moved');
        return {...result,source:source.replace(call,call+call)};
      }
      if(url.endsWith('/server/memory/fresh-replay-session.ts')) {
        const confirmed='this.confirmed = true;';
        return {...result,source:"import {appendFileSync as observeReceipt} from 'node:fs';\\n"+String(result.source).replace(confirmed,confirmed+'observeReceipt('+JSON.stringify(receiptLog)+', "write\\\\n");')};
      }
      return result;
    }});
  `);
  try {
    const bot = await world.bot();
    await world.acceptedTurn(bot, 'A correlated receipt on a live owner turn.');
    const log = join(world.fixture.info.dataDir, 'fixture-write-receipts');
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe('write\n');
  } finally { await world.fixture.close(); }
}, 120_000);
