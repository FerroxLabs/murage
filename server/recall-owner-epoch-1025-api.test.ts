// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-recall-owner row 7 (MAIN-RULING n4:12371 option B) through the shipped HTTP door on a started server (ASTRA n4:12513: the
// handler-level witnesses in server/memory/recall-owner-epoch-1025.test.ts leave server/index.ts authenticatedMemoryAgentRoute unwitnessed).
// Owners: these witnesses and policy.ts assertMemoryAccess = q1025-recall-owner; the authority epoch (recall-view.ts) = q1025-del-recallview S1.
// In the owner's own typed turn the engine calls POST /api/internal/memory/search with the turn's own memory credential. index.ts mints a
// fresh access for every request (memoryAccess at the top of the memory branch), so an epoch move BETWEEN two requests never reaches the
// compare row 7 changed (measured: green on base 57fbaa0695 too). The compare is reached when the epoch moves INSIDE one request: the search
// awaits its word page and then re-asserts the same access (search.ts assertMemoryAccess after `await lexicalSource`). The fixture parks
// the server at that await (a load hook on search.ts, policy.ts untouched) while the test moves the epoch over the public API:
// E1H a teammate bot is created (POST /api/bots: a roster write, nothing of this bot changes): the owner's search still answers.
// E2H the owner forgets another memory (POST /api/memory/action): Forget still wins, the same request is refused.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const resultsPath = () => dataFile('recall-owner-1025.jsonl');
const results = (): Array<{ turn: string; op: string; status: number; hit?: boolean; result: any }> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function epoch() {
  const db = new DatabaseSync(dataFile('messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return Number((db.prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get() as { epoch: number }).epoch); }
  finally { db.close(); }
}

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // the engine's script, chosen by the words of the turn (newest line first: the turn's text carries the conversation's earlier lines)
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    const dir = process.env.MURAGE_DATA_DIR, file = savePath.join(dir, 'recall-owner-1025.jsonl');
    const said = String(turn.text);
    const name = said.includes('Probe two') ? 'forget' : said.includes('Probe one') ? 'join' : said.includes('green ledgers') ? 'seed' : 'other';
    const log = row => saveFs.appendFileSync(file, JSON.stringify({turn:name, ...row}) + '\\n');
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
      if (!env) throw Error('fixture memory mount missing');
      const call = async (path, body) => {
        for (let tries = 1;; tries++) {
          const response = await fetch(new URL('/api/internal/memory/' + path, env.MURAGE_HARNESS_URL), {
            method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body)});
          const result = await response.json().catch(() => null);
          if (response.status !== 409 || tries >= 280) return {status: response.status, result};
          await sleep(250);
        }
      };
      const key = op => 'recall-owner-1025-' + op + '-' + turnId.replace(/[^A-Za-z0-9_-]/g,'');
      const rows = () => saveFs.readFileSync(file,'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line));
      const green = () => rows().find(row => row.turn === 'seed' && row.op === 'save-green')?.result?.candidateId;
      const find = async (op, rounds) => {
        let out, hit = false;
        for (let n = 0; n < rounds && !hit; n++) {
          if (n) await sleep(250);
          out = await call('search', {query:'green ledgers'});
          hit = out.status === 200 && Array.isArray(out.result?.hits) && out.result.hits.some(row => row.id === green());
        }
        log({op, status:out.status, hit, result:{error:out.result?.error ?? out.result?.code ?? null}});
      };
      const read = async op => { const out = await call('get', {handles:[{id:green(), version:1}]}); log({op, status:out.status, hit:out.status === 200 && out.result?.records?.[0]?.text === 'The fixture keeps green ledgers.', result:{error:out.result?.error ?? out.result?.code ?? null}}); };
      if (name === 'seed') {
        for (const [op, words] of [['save-green','The fixture keeps green ledgers.'], ['save-red','The fixture keeps red binders.']]) {
          const out = await call('save', {text:words, evidence:[{quote:words}], idempotencyKey:key(op)}); log({op, ...out});
        }
      }
      if (name === 'join' || name === 'forget') {
        await find('search-before', 80); await read('get-before');
        // the test arms the server-side park, then this request parks inside the search while the test moves the epoch
        saveFs.writeFileSync(savePath.join(dir, name + '-parked'), '');
        for (let n = 0; n < 600 && !saveFs.existsSync(savePath.join(dir, name + '-go')); n++) await sleep(100);
        await find('search-after', 1);
      }
    } catch (error) { log({op:'error', status:-1, result:{error:String(error)}}); }
    log({op:'done', status:0, result:null});
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory script done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })(); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // the server-side park: while search-park exists a search waits after its word page and before it re-asserts its access
    const parkAt = 'const direct=lexicalSource?await lexicalSource(query,[],RECALL_FIRST_PAGE):null;';
    globalThis.__recallOwnerPark = async () => {
      const armed = path.join(process.env.MURAGE_DATA_DIR, 'search-park');
      if (!fs.existsSync(armed)) return;
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'search-parked'), '');
      for (let n = 0; n < 600 && fs.existsSync(armed); n++) await new Promise(resolve => setTimeout(resolve, 100));
    };
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/search.ts')) {
        const source = fs.readFileSync(new URL(url),'utf8');
        if (source.split(parkAt).length !== 2) throw Error('search park fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:source.replace(parkAt, parkAt + 'await globalThis.__recallOwnerPark();')};
      }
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
  const created = await api('POST', '/api/bots', { name: 'Recall owner fixture', modelSelection: { instanceId: 'recallowner', model: 'late-1' } });
  if (created.status !== 201) throw new Error(`setup: bot create ${created.status}`);
  bot = created.body.bot;
  const raised = await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false });
  if (raised.status !== 200) throw new Error(`setup: raise level ${raised.status}`);
}, 180000);

afterAll(async () => { await fixture?.close(); });

const turnRows = async (turn: string) => {
  try { await expect.poll(() => results().some(row => row.turn === turn && row.op === 'done'), { timeout: 90000 }).toBe(true); }
  catch (error) { throw new Error(`setup: the ${turn} turn's engine script did not finish; rows=${JSON.stringify(results())}; log=${readFileSync(fixture.info.logPath, 'utf8').split('\n').slice(-25).join(' | ')}`, { cause: error }); }
  const rows = results().filter(row => row.turn === turn);
  return (op: string) => { const row = rows.find(entry => entry.op === op); return row ? { status: row.status, hit: row.hit, result: row.result } : rows.find(entry => entry.op === 'error') ?? null; };
};
const idle = () => expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
const say = async (text: string) => expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
let seeded: (op: string) => any;
async function seed() {
  if (seeded) return seeded;
  await say('The fixture keeps green ledgers. The fixture keeps red binders.');
  seeded = await turnRows('seed'); await idle();
  expect(seeded('save-green'), 'setup: the first save').toMatchObject({ status: 200, result: { state: 'active' } });
  expect(seeded('save-red'), 'setup: the second save').toMatchObject({ status: 200, result: { state: 'active' } });
  return seeded;
}
/** One owner turn: a search answers, then the next search request parks inside the server while `move` runs, then finishes. */
async function parkedTurn(turn: 'join' | 'forget', text: string, move: () => Promise<void>) {
  await say(text);
  try { await expect.poll(() => existsSync(dataFile(`${turn}-parked`)), { timeout: 90000 }).toBe(true); }
  catch (error) { throw new Error(`setup: the ${turn} turn never reached its second search; rows=${JSON.stringify(results())}`, { cause: error }); }
  rmSync(dataFile('search-parked'), { force: true });
  writeFileSync(dataFile('search-park'), '');
  writeFileSync(dataFile(`${turn}-go`), '');
  try { await expect.poll(() => existsSync(dataFile('search-parked')), { timeout: 60000 }).toBe(true); }
  catch (error) { rmSync(dataFile('search-park'), { force: true }); throw new Error(`setup: the ${turn} search never parked in the server; rows=${JSON.stringify(results())}`, { cause: error }); }
  const before = epoch();
  try { await move(); } finally { rmSync(dataFile('search-park'), { force: true }); }
  const after = epoch();
  const rows = await turnRows(turn); await idle();
  return { rows, before, after };
}

it('E1H over HTTP: the owner\'s own memory_search survives an unrelated authority-epoch move inside the request (a teammate is created)', async () => {
  await seed();
  const { rows, before, after } = await parkedTurn('join', 'Probe one: what do you remember about the green ledgers?', async () => {
    expect((await api('POST', '/api/bots', { name: 'Recall owner teammate', modelSelection: { instanceId: 'recallowner', model: 'late-1' } })).status, 'setup: the teammate is created').toBe(201);
  });
  expect(rows('search-before'), 'precondition: the owner\'s search answers before the move').toMatchObject({ status: 200, hit: true });
  expect(rows('get-before'), 'precondition: the owner\'s get answers before the move').toMatchObject({ status: 200, hit: true });
  expect(after, 'precondition: creating the teammate moved the authority epoch').toBeGreaterThan(before);
  expect(rows('search-after'), 'the owner\'s search still answers after an unrelated epoch move inside the request').toMatchObject({ status: 200, hit: true });
}, 400000);

it('E2H over HTTP: Forget still wins for the owner: the same request is refused when the owner forgets another memory inside it', async () => {
  const saves = await seed();
  const { rows } = await parkedTurn('forget', 'Probe two: what do you remember about the green ledgers?', async () => {
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: saves('save-red').result.candidateId })).status, 'setup: the owner forgets the other memory').toBe(200);
  });
  expect(rows('search-before'), 'precondition: the owner\'s search answers before the Forget').toMatchObject({ status: 200, hit: true });
  expect(rows('search-after'), 'a Forget inside the request refuses the access it was issued').toMatchObject({ hit: false, result: { error: 'MEMORY_CONTEXT_REVOKED' } });
}, 400000);
