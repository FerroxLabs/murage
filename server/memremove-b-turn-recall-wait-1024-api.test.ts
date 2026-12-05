// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 memremove-b R4 (MAIN-RULING simplify) + FABLE d9e9c11bde H3, through the shipped HTTP door on a started server. R4 gave a
// turn's recall the tool's deadlines, so its hydration ran up to 3.5 s, while the turn waits for its recall only RECALL_WAIT_MS (3 s,
// recall-budget.ts) and then drops the WHOLE recall. A hydration that runs to its own limit (a slow read while memory work runs: here a
// hook keeps hydration busy until its limit) then cost the owner every memory, even the ones already read. The one hydration limit now
// ends inside the turn's wait: the search answers what it read, flagged partial, and the turn carries it.
// No command text is executed.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const resultsPath = () => join(fixture.info.dataDir, 'memremove-b-wait-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A turn whose text says "just answer" records what memory the turn was given (the recall rides the memory frame or is prefixed to
  // the turn text, harness/memory-adapter.ts); any other turn saves the owner's own line once.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memremove-b-wait-results.jsonl');
    if (String(turn.text).includes('just answer')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', memory: String(turn.system ?? '') + '\\n' + JSON.stringify(turn.memoryContext ?? null) + '\\n' + String(turn.text ?? '') }) + '\\n');
    } else {
      const words = 'The fixture keeps green ledgers.';
      let saved, tries = 0;
      for (;;) {
        tries++;
        const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({text:words, evidence:[{quote:words}], idempotencyKey:'memremove-b-wait-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')}) });
        saved = { status: response.status, result: await response.json().catch(() => null) };
        if (saved.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', ...saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memremove-b-wait-results.jsonl'),JSON.stringify({kind:'error',result:{error:String(error)}}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // while the stall file exists, each hydration pass, once it has read its slice, stays busy until the search's own hydration limit
    globalThis.__memremoveStall = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-b-stall'));
    // the stall goes at the end of the hydration step; the anchor is the step's loop tail (older trees yield in place, newer ones release the loop)
    const tails = ['      if(at<survivors.length)await releaseLoop();\\n    }\\n', '      if(at<survivors.length){await yieldTurn();options.signal?.throwIfAborted();}\\n    }\\n'];
    const hold = '    while(globalThis.__memremoveStall()&&!overTime())await new Promise(resolve=>setTimeout(resolve,25));\\n';
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/search.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); const tail = tails.find(candidate => source.split(candidate).length === 2); if (!tail) throw Error('stall fixture anchor changed'); return {format:'module-typescript',shortCircuit:true,source:source.replace(tail, tail + hold)}; }
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memremove = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('H3 an owner turn whose recall hydration runs to its own limit still carries the memory it read: the limit ends inside the turn\'s recall wait', async () => {
  const created = await api('POST', '/api/bots', { name: 'Memremove fixture', modelSelection: { instanceId: 'memremove', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  const say = async (text: string): Promise<Record<string, any> & { skipped: number }> => {
    const before = results().length, logFrom = readFileSync(fixture.info.logPath, 'utf8').length;
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
    const log = readFileSync(fixture.info.logPath, 'utf8').slice(logFrom).split('\n');
    const result = { ...results()[before]!, skipped: log.filter(line => line.includes('memory recall skipped') && line.includes(`thread=${bot.threadId}`)).length };
    return result;
  };
  const saved = await say('The fixture keeps green ledgers.');
  expect(saved, 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  // control: with hydration free, the owner's turn carries the memory
  await expect.poll(async () => (await say('Please just answer: which ledgers?')).memory.includes('green ledgers'), { timeout: 60000, interval: 500 }).toBe(true);
  writeFileSync(join(fixture.info.dataDir, 'memremove-b-stall'), '');
  try {
    const stalled = await say('Please just answer again: which ledgers?');
    expect({ skipped: stalled.skipped, carried: stalled.memory.includes('green ledgers') }, 'a recall whose hydration ran to its limit reaches the owner\'s turn').toEqual({ skipped: 0, carried: true });
  } finally { rmSync(join(fixture.info.dataDir, 'memremove-b-stall'), { force: true }); }
}, 240000);
