// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-owncorr (MAIN-RULING 2026-12-16T00:16:43Z): through the shipped HTTP door on a started server, the engine calls
// POST /api/internal/memory/{save,get,propose-correction} with the turn's own memory credential.
// R2: the owner forgets a memory from the Memory screen while the owner's direct turn holds it; that turn's next memory reply never returns
// the forgotten words, the turn is not refused (MAIN-RULING :32378, revokekeep), it ends and frees the bot, and the next message is answered.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
const resultsPath = () => join(fixture.info.dataDir, 'owncorr-1026.jsonl');
const results = (): Array<{ turn: string; op: string; status: number; hit?: boolean; result: any }> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // the engine's script, chosen by the newest marker in the turn's words (each marker first appears in its own turn)
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    const dir = process.env.MURAGE_DATA_DIR, file = savePath.join(dir, 'owncorr-1026.jsonl');
    const said = String(turn.text);
    // newest first: the turn's text carries the conversation's earlier lines and stored memories around the new one (amber, hold, next)
    const name = said.includes('after the forget') ? 'next' : said.includes('Hold the amber') ? 'hold' : said.includes('amber cards') ? 'amber' : 'other';
    const log = row => saveFs.appendFileSync(file, JSON.stringify({turn:name, ...row}) + '\\n');
    const rows = () => saveFs.existsSync(file) ? saveFs.readFileSync(file,'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    try {
      if (!env) throw Error('fixture memory mount missing');
      const call = async (path, body) => {
        for (let tries = 1;; tries++) {
          const response = await fetch(new URL('/api/internal/memory/' + path, env.MURAGE_HARNESS_URL), {
            method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body)});
          const text = await response.text();
          let result = null; try { result = JSON.parse(text); } catch { result = {raw: text.slice(0, 200)}; }
          if (response.status !== 409 || tries >= 120 || !/pending/i.test(text)) return {status: response.status, result};
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      };
      const key = op => 'owncorr-1026-' + op + '-' + turnId.replace(/[^A-Za-z0-9_-]/g,'');
      const save = async words => { const out = await call('save', {text:words, evidence:[{quote:words}], idempotencyKey:key('save')}); log({op:'save', ...out}); return out; };
      const read = async (op, id) => { const out = await call('get', {handles:[{id, version:1}]}); log({op, status:out.status, hit:out.status === 200 && out.result?.records?.[0]?.id === id, result:{text:out.result?.records?.[0]?.text ?? null, raw:out.result?.raw ?? null}}); return out; };
      const saved = turn => rows().find(row => row.turn === turn && row.op === 'save')?.result?.candidateId;
      if (name === 'amber') await save('The fixture keeps amber cards.');
      if (name === 'hold') {
        await read('get-before', saved('amber'));
        saveFs.writeFileSync(savePath.join(dir, 'owncorr-hold.waiting'), '');
        for (let n = 0; n < 240 && !saveFs.existsSync(savePath.join(dir, 'owncorr-hold.go')); n++) await new Promise(resolve => setTimeout(resolve, 250));
        await read('get-after', saved('amber'));
      }
    } catch (error) { log({op:'error', status:-1, result:{error:String(error)}}); }
    log({op:'done', status:0, result:null});
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory script done ' + name,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })(); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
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
    cfg.instances.owncorr = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

let holder: { id: string; threadId: string };
const busyOf = async (one: { id: string }) => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === one.id)?.busy === true;
const turnRows = async (turn: string) => {
  try { await expect.poll(() => results().some(row => row.turn === turn && row.op === 'done'), { timeout: 90000 }).toBe(true); }
  catch (error) { throw new Error(`setup: the ${turn} turn's engine script did not finish; rows=${JSON.stringify(results())}`, { cause: error }); }
  const rows = results().filter(row => row.turn === turn);
  return (op: string) => { const row = rows.find(entry => entry.op === op); return row ? { status: row.status, hit: row.hit, result: row.result } : rows.find(entry => entry.op === 'error') ?? null; };
};
const sendTo = async (one: { id: string; threadId: string }, text: string) => expect((await api('POST', `/api/bots/${one.id}/messages`, { threadId: one.threadId, text })).status).toBe(202);
const freedOf = (one: { id: string }, what: string) => expect.poll(() => busyOf(one), { timeout: 30000, message: what }).toBe(false);
const ledgerRefusals = () => readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(line => line.includes('[memory] ledger refusal cause=')).length;

it('setup: a bot in the owner\'s direct chat saves a memory', async () => {
  const created = await api('POST', '/api/bots', { name: 'Held memory fixture', modelSelection: { instanceId: 'owncorr', model: 'late-1' } });
  expect(created.status).toBe(201);
  expect((await raiseLevel(api, created.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  holder = created.body.bot;
  await sendTo(holder, 'The fixture keeps amber cards.');
  expect((await turnRows('amber'))('save'), 'setup: the save').toMatchObject({ status: 200, result: { state: 'active' } });
  await freedOf(holder, 'setup: the amber turn ended');
}, 300000);

it('R2 a Forget from the Memory screen while a turn holds the memory: the words never come back, the turn ends and frees the bot', async () => {
  const amberId = results().find(row => row.turn === 'amber' && row.op === 'save')!.result.candidateId as string;
  const refusalsBefore = ledgerRefusals();
  await sendTo(holder, 'Hold the amber cards.');
  await expect.poll(() => existsSync(join(fixture.info.dataDir, 'owncorr-hold.waiting')), { timeout: 60000, message: 'setup: the hold turn read the memory and waits' }).toBe(true);
  expect(results().find(row => row.turn === 'hold' && row.op === 'get-before'), 'setup: the hold turn read the memory').toMatchObject({ status: 200, hit: true });
  // the owner forgets it from the Memory screen: a revocation that is not this turn's own act
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: amberId })).status, 'setup: the owner forgets the memory').toBe(200);
  writeFileSync(join(fixture.info.dataDir, 'owncorr-hold.go'), '');
  const hold = await turnRows('hold');
  // the behaviour (fence kept): the forgotten words never reach the engine again
  expect(hold('get-after')?.result?.text ?? null, 'R2 the forgotten memory is not returned to the turn that held it').toBeNull();
  expect(hold('get-after')?.status, 'R2 the held turn\'s next memory reply does not return the forgotten record').not.toBe(200);
  // MAIN-RULING 2026-12-16T04:10:04Z (:32378, SEAN RULING 1.0.20 revokekeep, 685e4130ed): "the owner's direct chat turn CONTINUES after a
  // Forget"; 1.0.25 refuses nothing here. The forgotten words still never come back (above); the turn is not refused at the ledger.
  expect(ledgerRefusals() - refusalsBefore, 'R2 the owner\'s direct turn is not refused at the ledger').toBe(0);
  // the behaviour (release): the refused turn ends and frees the bot, and the owner's next message is answered
  await freedOf(holder, 'R2 the refused turn ends and frees the bot');
  await sendTo(holder, 'Anything new after the forget?');
  expect((await turnRows('next'))('done'), 'R2 the owner\'s next message is answered').toMatchObject({ status: 0 });
  await freedOf(holder, 'R2 the next turn ends');
}, 300000);
