// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 q1025-recall-owner W-HYD (BUILD-PLAN-1025 S2 (a), SIMPLIFY row 6, MAIN-RULING local-memory-budget), through the shipped HTTP door on
// a started server. A turn's recall hydration stopped at a WALL-CLOCK limit, and that clock also runs while the thread is held by other work
// (another turn, view upkeep, a collection): Sean's log showed 115 empty owner recalls at ~1 s with the index ready. The turn's own recall wait
// (recall-budget.ts withRecallBudget) only counts recall's own work, so the wait still held but hydration had already given up on the hits it
// found. Here a hook holds the thread (synchronously, 2.8 s) as hydration starts: the owner's turn must still carry the memory. The hydration
// limit is now read on recall's own work (recallWorkClock); a slow read on a free thread still stops inside the wait
// (memremove-b-turn-recall-wait-1024-api.test.ts H3).
// W-DATE (S2 (b), MEMBENCH): the bot's memory_search through the shipped /api/internal/memory/search door: words holding a yyyy/mm/dd date
// answer the dated record (relevance.ts read "/05/23" as a file path every hit must contain). No command text is executed.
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
const resultsPath = () => join(fixture.info.dataDir, 'recall-owner-hold-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A turn whose text says "just answer" records what memory the turn was given (the recall rides the memory frame or is prefixed to
  // the turn text, harness/memory-adapter.ts); any other turn saves the owner's own line once.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'recall-owner-hold-results.jsonl');
    const searchFor = [...String(turn.text).matchAll(/just search: ([^\\n]*)/g)].pop(); // the latest line (the text replays the thread)
    if (searchFor) {
      const response = await fetch(new URL('/api/internal/memory/search', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({query:searchFor[1]}) });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'search', status: response.status, result: await response.json().catch(() => null) }) + '\\n');
    } else if (String(turn.text).includes('just answer')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', memory: String(turn.system ?? '') + '\\n' + JSON.stringify(turn.memoryContext ?? null) + '\\n' + String(turn.text ?? '') }) + '\\n');
    } else {
      const words = String(turn.text).includes('repainted') ? 'On 2023/05/23 I repainted the shed.' : 'The fixture keeps green ledgers.';
      let saved, tries = 0;
      for (;;) {
        tries++;
        const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({text:words, evidence:[{quote:words}], idempotencyKey:'recall-owner-hold-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')}) });
        saved = { status: response.status, result: await response.json().catch(() => null) };
        if (saved.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', ...saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'recall-owner-hold-results.jsonl'),JSON.stringify({kind:'error',result:{error:String(error)}}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // while the hold file exists, the next hydration step (search.ts authorizeAll, once it has candidates) first finds the thread held by
    // other work for 2.8 s, once: a synchronous hold, so no timer and no continuation of recall runs meanwhile
    globalThis.__recallOwnerHold = () => { const file = path.join(process.env.MURAGE_DATA_DIR, 'recall-owner-hold'); if (!fs.existsSync(file)) return false; fs.rmSync(file, {force:true}); return true; };
    const tail = '    if(!todo.length)return;\\n';
    const hold = '    if(globalThis.__recallOwnerHold()){const heldFrom=performance.now();while(performance.now()-heldFrom<2800);}\\n';
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/search.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); if (source.split(tail).length !== 2) throw Error('hold fixture anchor changed'); return {format:'module-typescript',shortCircuit:true,source:source.replace(tail, tail + hold)}; }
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
    cfg.instances.recallowner = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('W-HYD an owner turn whose thread is held 2.8 s by other work as hydration starts still carries the memory it found', async () => {
  const created = await api('POST', '/api/bots', { name: 'Recall owner fixture', modelSelection: { instanceId: 'recallowner', model: 'late-1' } });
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
  // The recalled record is its own remembered-context line. The same words also reach the turn through the thread's working-notes checkpoint
  // and the transcript replay, so neither of those counts as the search's hit.
  const recalled = (memory: string) => /^- m\d+ \([^)\n]*\) "The fixture keeps green ledgers\."$/m.test(memory);
  const saved = await say('The fixture keeps green ledgers.');
  expect(saved, 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  // control: with the thread free, the owner's turn carries the recalled record
  await expect.poll(async () => recalled((await say('Please just answer: which ledgers?')).memory), { timeout: 60000, interval: 500 }).toBe(true);
  writeFileSync(join(fixture.info.dataDir, 'recall-owner-hold'), '');
  try {
    const held = await say('Please just answer again: which ledgers?');
    expect(existsSync(join(fixture.info.dataDir, 'recall-owner-hold')), 'setup: the hold ran in this turn\'s hydration').toBe(false);
    expect({ skipped: held.skipped, carried: recalled(held.memory) }, 'a recall whose thread was held by other work as hydration started reaches the owner\'s turn').toEqual({ skipped: 0, carried: true });
  } finally { rmSync(join(fixture.info.dataDir, 'recall-owner-hold'), { force: true }); }
}, 240000);

it('W-DATE a memory_search whose words hold a yyyy/mm/dd date answers the dated record (a date is not a path)', async () => {
  const created = await api('POST', '/api/bots', { name: 'Recall owner date fixture', modelSelection: { instanceId: 'recallowner', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  const say = async (text: string): Promise<Record<string, any>> => {
    const before = results().length;
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
    return results()[before]!;
  };
  const texts = (found: Record<string, any>): string[] => (found.result?.hits ?? []).map((hit: any) => String(hit.text));
  expect(await say('On 2023/05/23 I repainted the shed.'), 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  // control: the same record is found by its words once it is indexed
  await expect.poll(async () => texts(await say('just search: repainted shed')), { timeout: 60000, interval: 500 }).toContain('On 2023/05/23 I repainted the shed.');
  const dated = await say('just search: what did I do on 2023/05/23');
  expect(dated.status, 'setup: the search door answered').toBe(200);
  expect(texts(dated), 'a query holding a yyyy/mm/dd date answers the dated record').toContain('On 2023/05/23 I repainted the shed.');
}, 240000);
