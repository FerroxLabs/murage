// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-s1s2 (prepared facts); consumer owner: recall-smoke (provider boundary).
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, runControlMurage } from '../scripts/control-murage.ts';
import { desktopMessages } from './testing/desktop-messages.ts';

let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
beforeAll(async () => {
  const instrumentationSource = `
    const { registerHooks } = await import('node:module');
    registerHooks({load(url,context,next){
      const result=next(url,context);let text=String(result.source);
      if(url.endsWith('/server/index.ts')) {
        const needle='async function sendProjectUsageTurn(instance: ProviderInstance, built: BuiltSendTurnInput, fence: EngineFence,\\n  stopRoom?: (note?: string) => Promise<ProviderStopResult>) {';
        text=text.replace(needle,needle+\`
          const fault = built.prompt.text.match(/Fixture input (MemoryPinProjectionPending|MemoryPinSetTooLarge|RecallDispatchPending)/)?.[1];
          if (fault) {
            console.warn('fixture non-owner refusal');
            throw new globalThis.fixtureRefusals[fault]();
          }
          if (built.prompt.text.includes('Fixture follow-up')) {
            const [,field,venue] = built.prompt.text.match(/Fixture follow-up (system|tools|history) (bot|channel)/);
            built={...built,resumeCursor:undefined,sessionReset:true,recallPrepared:{...built.recallPrepared,historyPrepared:true,resumed:false}};
            if (field==='system') built={...built,system:''};
            else if (field==='tools') built={...built,integrations:{}};
            else if (venue==='bot') built={...built,transcript:[]};
            else built={...built,prompt:buildPrompt(undefined,[promptPart('Fixture follow-up',[noneRef('owner-turn')])])};
            console.warn('fixture cleared '+field);
          }
        \`);
      }
      return {...result,source:text};
    }});
    await import(${JSON.stringify(new URL('./memory/settle-target.ts',import.meta.url).href)});
    globalThis.fixtureRefusals = {
      ...await import(${JSON.stringify(new URL('./memory/recall-recovery.ts',import.meta.url).href)}),
      ...await import(${JSON.stringify(new URL('./memory/recall-readiness.ts',import.meta.url).href)}),
    };
  `;
  fixture=await launchVerificationServer(process.env,undefined,{separateHome:true,turnLog:{replies:Array(6).fill('Fixture first reply.')},instrumentationSource});
},60_000);
afterAll(async () => { await fixture?.close(); });

const run=(args:string[])=>runControlMurage([...args,'--url',fixture.info.url],{env:{MURAGE_DATA_DIR:fixture.info.dataDir}}) as Promise<any>;
const serverLog=()=>readFileSync(fixture.info.logPath,'utf8');
const providerLog=()=>existsSync(fixture.fixtureTurnLogPath)?readFileSync(fixture.fixtureTurnLogPath,'utf8'):'';
async function scenario(venue: 'bot' | 'channel', name: string) {
  const start=serverLog().length, sent=providerLog().length;
  const bot=(await run(['new-bot','--name',`Fixture persona ${venue} ${name}`])).bot;
  const id=venue==='bot'?bot.id:(await run(['new-channel','--name',`Fixture room ${name}`,'--members',bot.id])).channel.id;
  return { id, destination:[`--${venue}`,id], log:()=>serverLog().slice(start), provider:()=>providerLog().slice(sent).trim() };
}

for (const venue of ['bot','channel'] as const) for (const field of ['system','tools','history'] as const) {
  it(`S1-T10: ${venue} clearing only ${field} refuses before the provider`, async () => {
    const {id,destination,log:readLog,provider:readProvider}=await scenario(venue,field);
    for(const message of ['Fixture first input',`Fixture follow-up ${field} ${venue}`]) {
      const {secret}=await(await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};
      expect((await fetch(fixture.info.url+`/api/${venue==='bot'?'bots':'groups'}/${id}/messages`,{method:'POST',headers:{'content-type':'application/json','x-murage-surface':'desktop','x-murage-surface-secret':secret},body:JSON.stringify({text:message})})).status).toBe(202);
      await run(['wait',...destination,'--timeout','20']);
    }
    const provider=readProvider().split('\n').filter(Boolean);
    const log=readLog();
    expect(log).toContain(`fixture cleared ${field}`);
    expect(provider,log.slice(-12000)).toHaveLength(1);
    const rows=await desktopMessages(fixture,destination,30);
    expect(JSON.stringify(rows)).toContain('This reply is still being prepared, so this message was not sent. Send it again in a moment.');
    expect((log.match(/turn dispatch recall=/g)??[])).toHaveLength(1);
  },60_000);
}

for(const venue of ['bot','channel'] as const)for(const error of ['MemoryPinProjectionPending','MemoryPinSetTooLarge','RecallDispatchPending'] as const)it(`S1-T13 ${venue} non-owner ${error} gets only the generic refusal`,async()=>{
  const {destination,log:readLog,provider}=await scenario(venue,error);
  // The control surface is not the authenticated desktop owner audience.
  await run([venue==='bot'?'send':'send-channel',...destination,'--text',`Fixture input ${error}`]);
  await run(['wait',...destination,'--timeout','20']);
  const rows=JSON.stringify(await run(['messages',...destination,'--limit','30']));
  expect(rows).toContain(venue==='bot'?"Murage couldn't start this reply because this conversation's memory was not ready in time.":"Murage couldn't start this reply. Send it again.");
  expect(rows).not.toContain('pinned memory');expect(rows).not.toContain('pinned memories');expect(rows).not.toContain('still being prepared');
  const log=readLog();
  expect(log).toContain('fixture non-owner refusal');
  expect(log).not.toContain('turn dispatch recall=');
  expect(provider()).toBe('');
},60_000);
