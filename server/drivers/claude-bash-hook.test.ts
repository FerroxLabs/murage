// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createPermissionBroker } from './claude.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { relayClaudeBash } from './claude-bash-hook.ts';

import { broker, fixtureBrokerPath } from '../testing/claude-bash-broker.ts';

it('W4 relays the exact Bash input and delivers a narrowed allow once', async () => {
  const input = { command: 'echo ok', timeout: 30 };
  const { path } = await broker((socket, ask) => {
    expect(ask).toMatchObject({ t: 'ask', tool: 'Bash', input });
    socket.write(JSON.stringify({ t: 'answer', id: ask.id, behavior: 'allow', updatedInput: input }) + '\n');
  });
  expect(await relayClaudeBash(path, input, new AbortController().signal)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: input } });
});
it('W4 keeps a wipe denied when the owner declines', async () => {
  const { path } = await broker((socket, ask) => socket.write(JSON.stringify({ t: 'answer', id: ask.id, behavior: 'deny' }) + '\n'));
  expect(await relayClaudeBash(path, { command: 'rm -rf backups' }, new AbortController().signal)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
});
it('W4 a cancelled callback denies and closes its pending broker connection', async () => {
  const abort = new AbortController();
  const { path } = await broker(() => abort.abort());
  expect(await relayClaudeBash(path, { command: 'rm -rf backups' }, abort.signal)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
});
it('W4 a lost broker fails closed', async () => {
 // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).
  const { path } = await broker(socket => socket.destroy());
  expect(await relayClaudeBash(path, { command: 'rm -rf backups' }, new AbortController().signal)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
});
it('W4 a lost broker keeps a visible home wipe denied', async () => {
  const { path } = await broker(socket => socket.destroy());
  expect(await relayClaudeBash(path, { command: 'rm -rf ~' }, new AbortController().signal)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
});

for(const fault of ['close','malformed','wrong-id','invalid-behavior','oversize','connect-error'])it.each([false,true])(`R6 ${fault} recovers ordinary work and retains visible wipe=%s`,async wipe=>{
 const { path }=await broker((socket,ask)=>{
  if(fault==='close')socket.destroy();
  else if(fault==='malformed')socket.end('not-json\n');
  else if(fault==='wrong-id')socket.end(JSON.stringify({t:'answer',id:'other',behavior:'deny'})+'\n');
  else if(fault==='invalid-behavior')socket.end(JSON.stringify({t:'answer',id:ask.id,behavior:'invalid'})+'\n');
  else if(fault==='oversize')socket.end('x'.repeat(4*1024*1024+1));
 });
 const result=await relayClaudeBash(fault==='connect-error'?path+'-absent':path,{command:wipe?'rm -rf ~':'echo ordinary'},new AbortController().signal);
 expect(result).toMatchObject({hookSpecificOutput:{permissionDecision:wipe?'deny':'allow'}});
});

it('R6 local recovery keeps the actual project cwd for a whole-project wipe',async()=>{
 const { path }=await broker(socket=>socket.destroy());
 expect(await relayClaudeBash(path,{command:'rm -rf .'},new AbortController().signal,{cwd:'/fixture/project',project:'/fixture/project'})).toMatchObject({hookSpecificOutput:{permissionDecision:'deny'}});
});

it.each(['close','malformed','mismatched','invalid-behavior'] as const)('H4 transport %s runs a non-wipe and retains a wipe',async fault=>{
 const { path }=await broker((socket,ask)=>{
  if(fault==='close')socket.destroy();
  else socket.write(fault==='malformed'?'not json\n':JSON.stringify({t:'answer',id:fault==='mismatched'?'wrong':ask.id,behavior:'invalid'})+'\n');
 });
 // MAIN RULING: REDESIGN-WIPE-NARROW §0/§7 F5: ordinary commands run; a context fault denies.
 for(const [command,decision] of [['printf ok','allow'],['echo ok','allow'],['rm -rf ~','deny']] as const)
  expect(await relayClaudeBash(path,{command},new AbortController().signal)).toMatchObject({hookSpecificOutput:{permissionDecision:decision}});
});
it('R6 transport recovery honors a current downgrade from No limits',async()=>{
 let noLimits=true;
 const { path }=await broker(socket=>{noLimits=false;socket.destroy();});
 const result=await relayClaudeBash(path,{command:'echo ordinary'},new AbortController().signal,{},()=>noLimits);
 expect(result).toMatchObject({hookSpecificOutput:{permissionDecision:'deny'}});
});

it('No limits managed 1000: changed Bash input uses the existing SDK out-of-band reply', async () => {
  const directory=mkdtempSync(join(tmpdir(),'permission-hook-limit-'));
  const input={command:'echo before'};
  const updatedInput={command:'echo approved',description:'✓'.repeat(10000)};
  let fit=false;
  const host=await createPermissionBroker({socketPaths:[fixtureBrokerPath(directory)],permissionOutputTokenLimit:1000,
    onAsk:ask=>{fit=host.allowFits(ask.id,updatedInput);host.answer(ask.id,fit?'allow':'deny',undefined,undefined,updatedInput);},onResolve:()=>{}});
  try {
    const result=await relayClaudeBash(host.socketPath,input,new AbortController().signal,{},()=>true,undefined,id=>host.registerOutOfBand(id));
    expect(fit).toBe(true);
    expect(result).toMatchObject({hookSpecificOutput:{permissionDecision:'allow',updatedInput}});
  } finally {host.close();removeTempDirSync(directory);}
});
