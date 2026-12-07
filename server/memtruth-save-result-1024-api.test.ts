// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-memtruth (ASTRA-MEMCLAIMS row 2), through the shipped HTTP door on a started server: the fake engine calls
// POST /api/internal/memory/save once per turn with the turn's own memory credential, quoting the owner's line, and records what the
// door answered. The bot may say "remembered" only when the answer says the record is active; a save held for the owner says it is
// pending review and why. No command text is executed.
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
const dataFile = (name: string) => join(fixture.info.dataDir, name);

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const order = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memtruth-order.json'), 'utf8'));
    const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), {
      method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)},
      body: JSON.stringify(order.body)
    });
    const result = await response.json();
    saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, order.out), JSON.stringify({status:response.status, result}));
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'save HTTP ' + response.status,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memtruth-error.json'),JSON.stringify({error:String(error)})); }); return;`;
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
    cfg.instances.memtruth = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

/** A bot at the given level; the owner says `line` and the turn's one save quotes it. Returns what the save door answered. */
async function savedAt(name: string, level: Record<string, unknown>, line: string, key: string, saveText = line) {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memtruth', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, level)).status).toBe(200);
  return { bot, ...await saveOnce(bot, line, key, 'first', saveText) };
}
async function saveOnce(bot: { id: string; threadId: string }, line: string, key: string, run: string, saveText = line) {
  const out = `memtruth-${key}-${run}.json`;
  rmSync(dataFile(out), { force: true });
  writeFileSync(dataFile('memtruth-order.json'), JSON.stringify({ out, body: { text: saveText, evidence: [{ quote: line }], idempotencyKey: key } }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line })).status).toBe(202);
  await expect.poll(() => existsSync(dataFile(out)) || existsSync(dataFile('memtruth-error.json')), { timeout: 30000 }).toBe(true);
  expect(existsSync(dataFile('memtruth-error.json')) ? readFileSync(dataFile('memtruth-error.json'), 'utf8') : '').toBe('');
  return JSON.parse(readFileSync(dataFile(out), 'utf8')) as { status: number; result: Record<string, unknown> };
}
const LEVEL_NO_LIMITS = { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false };

it('W2-ACTIVE a save that lands active answers remembered: true', async () => {
  const saved = await savedAt('Memtruth active', LEVEL_NO_LIMITS, 'The fixture uses green folders.', 'memtruth-active');
  expect(saved.status).toBe(200);
  expect({ state: saved.result.state, remembered: saved.result.remembered, pendingReview: saved.result.pendingReview }).toEqual({ state: 'active', remembered: true, pendingReview: false });
}, 120000);

it('W2-PENDING a save held for the owner answers remembered: false and says it waits for review', async () => {
  // the bot words the memory itself (not the owner's exact line), so it waits for the owner's OK rather than landing active
  const saved = await savedAt('Memtruth pending', { fullAccess: true, acknowledgeFullAccess: true }, 'The fixture uses red folders.', 'memtruth-pending', 'Red folders are what the fixture uses.');
  expect(saved.status).toBe(200);
  expect({ state: saved.result.state, remembered: saved.result.remembered, pendingReview: saved.result.pendingReview }).toEqual({ state: 'candidate', remembered: false, pendingReview: true });
  // the held note follows memhonest's GAPCHECK 14 copy: not saved yet, waits for the owner in Needs you (OPUS :9446 asked this witness to follow it)
  expect(String(saved.result.note)).toMatch(/^NOT saved yet: waiting for your OK\. Tell the owner it waits for them in Needs you/);
}, 120000);

// GUARD (green on base too, not a base-RED witness): a save the door cannot keep (a retry of a record the owner archived) answers an
// error, so nothing tells the bot it was remembered; memory-proxy.ts hands that error to the bot as a tool error.
it('W2-UNAVAILABLE a retried save whose record the owner archived is answered as an error, never remembered', async () => {
  const line = 'The fixture uses grey folders.';
  const first = await savedAt('Memtruth unavailable', LEVEL_NO_LIMITS, line, 'memtruth-gone');
  expect(first.result.state).toBe('active');
  const archived = await api('POST', '/api/memory/action', { action: 'archive', id: first.result.candidateId, version: 1 });
  expect(archived.status).toBe(200);
  const again = await saveOnce(first.bot, line, 'memtruth-gone', 'retry');
  expect({ ok: again.status === 200, remembered: again.result.remembered }).toEqual({ ok: false, remembered: undefined });
}, 120000);
