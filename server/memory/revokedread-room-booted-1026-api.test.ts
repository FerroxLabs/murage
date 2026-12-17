// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-revokedread (ledger H218, the customer question); the fix = q1026-scopememo; ruling + ledger = MAIN.
// H218 on a started server, no hand-written database state for the removal: a bot sits in a room, the room holds a note, the bot's direct
// turn reads it and is still running when the owner removes the bot from the room through the real PATCH /api/groups/:id. The turn's next
// memory tool calls (get on the handle it read, search) and the bot's next prompt carry nothing from the room; a bot still in the room
// still reads the note. Memory store off (the default config). The note: the room turn saves the owner's room line through its own
// /api/internal/memory/save, and the test moves that record into the room's scope with the two UPDATEs scopememo-booted-1026-api.test.ts
// uses (a save lands in the bot scope). No command text is executed.
// Measured (q1026-revokedread r4): the read and prompt rows are green on 17c09f793b (the train just before the H218 merge d8e3ff08e0)
// as well: the real removal already refuses the held capability and leaves the room out of the next prompt, so this is the customer
// answer and a guard, NOT a red witness of H218 (MAIN-RULING SCOPEMEMO NO ROUTE, n4:25631). The removed bot's turn ending is RED from
// f8f8b2bab79 (refusalfence merge; green on its first parent 437addde0c): after the held reads are refused the turn stays busy for
// 240 s and more. q1026-turnhang shares the fix with the task-delete case in scopememo-booted-1026-api.test.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { raiseLevel } from '../testing/raise-level.ts';

const WORDS = 'The room keeps amber ledgers.';
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const file = (name: string) => join(fixture.info.dataDir, name);
const results = (): Array<Record<string, any>> =>
  existsSync(file('revokedread-results.jsonl')) ? readFileSync(file('revokedread-results.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function withDb<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file('messages.db'));
  try { db.exec('PRAGMA busy_timeout=5000'); return run(db); } finally { db.close(); }
}

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // "save it": the turn saves the owner's room line; "read it": get the planned note and search for it, wait for the release file, do
  // both again on the same capability; "read again": one get and one search in a fresh turn. Every read row keeps the turn's prompt.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const dir = process.env.MURAGE_DATA_DIR, out = savePath.join(dir, 'revokedread-results.jsonl');
    const write = row => saveFs.appendFileSync(out, JSON.stringify(row) + '\\n');
    const text = String(turn.text).trimEnd().replace(/\\n\\n\\(Reply to the conversation above as [^)]*\\)$/, ''); // a room turn ends with this line
    if (text.endsWith('Please save it.')) {
      const words = ${JSON.stringify(WORDS)};
      let saved;
      for (let tries = 0; tries < 120; tries++) { saved = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'revokedread-1026-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')}); if (saved.status !== 409) break; await new Promise(resolve => setTimeout(resolve, 250)); }
      write({ kind: 'save', ...saved });
    } else if (text.endsWith('Please read it.') || text.endsWith('Please read again.')) {
      const plan = JSON.parse(saveFs.readFileSync(savePath.join(dir, 'revokedread-plan.json'), 'utf8'));
      const read = async kind => ({ kind, prompt: String(turn.text), get: await call('/api/internal/memory/get', { handles: [{ id: plan.id, version: plan.version }] }), search: await call('/api/internal/memory/search', { query: 'amber ledgers', limit: 10 }) });
      if (text.endsWith('Please read again.')) write(await read('fresh'));
      else {
        entry.noProof = true; // exercise the unconfirmed close, while a later owner Stop can get proof
        write(await read('first'));
        while (!saveFs.existsSync(savePath.join(dir, 'revokedread-release'))) await new Promise(resolve => setTimeout(resolve, 100));
        write(await read('held'));
      }
    } else if (text.endsWith('Please hold for Stop.')) {
      write({ kind: 'ready for stop' });
      return;
    } else write({ kind: 'other', prompt: String(turn.text).slice(-400) });
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'revokedread-results.jsonl'),JSON.stringify({kind:'error',error:String(error)}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('../drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('../testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.revokedread = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

// what each call answered, not only what it carried: a refusal must be the scope refusal and a search a real one, so an unrelated
// failure never passes as "nothing from the room"
const view = (row: Record<string, any> | undefined) => ({
  kind: row?.kind,
  get: (row?.get?.result?.records ?? []).map((record: any) => record.text),
  refused: row?.get?.status === 200 ? undefined : `${row?.get?.status} ${row?.get?.result?.error}`,
  searched: row?.search?.status === 200 ? 200 : `${row?.search?.status} ${row?.search?.result?.error}`,
  search: JSON.stringify(row?.search?.result ?? null).includes('amber ledgers'),
  prompt: String(row?.prompt ?? '').includes('amber ledgers'),
});

it('H218: a bot the owner removes from a room mid-turn reads nothing of the room on its held capability or in its next prompt; a bot still in the room still reads it', async () => {
  const make = async (name: string) => {
    const made = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'revokedread', model: 'late-1' } });
    expect(made.status).toBe(201);
    expect((await raiseLevel(api, made.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
    return made.body.bot as { id: string; threadId: string };
  };
  const leaver = await make('Fixture leaver'), stayer = await make('Fixture stayer');
  const group = (await api('POST', '/api/groups', { name: 'Fixture room', memberIds: [leaver.id, stayer.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: leaver.id } } })).body.group as { id: string; threadId: string };
  expect(group?.id, 'setup: the room').toBeTruthy();
  const busy = async (botId: string) => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === botId)?.busy === true;
  const idle = (botId: string, message?: string) => expect.poll(() => busy(botId), { timeout: 30000, message }).toBe(false);
  const after = async (before: number, count: number) => { await expect.poll(() => results().length, { timeout: 60000 }).toBeGreaterThanOrEqual(before + count); return results().slice(before); };

  // setup: the owner's line in the room, saved by the leaver's room turn, then held in the room's scope
  let before = results().length;
  expect((await api('POST', `/api/groups/${group.id}/messages`, { text: `${WORDS} Please save it.` })).status).toBe(202);
  const [saved] = await after(before, 1);
  await idle(leaver.id);
  expect(saved, `setup: the save: ${JSON.stringify(results())}`).toMatchObject({ kind: 'save', status: 200 });
  const handle = { id: saved!.result.candidateId as string, version: 1 };
  withDb(db => {
    const scope = db.prepare("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?").get(group.id) as { id: string } | undefined;
    expect(scope, 'setup: the room has its scope').toBeTruthy();
    db.prepare("UPDATE memory_records SET state='active',scope_id=? WHERE id=?").run(scope!.id, handle.id);
    db.prepare('UPDATE memory_sources SET scope_id=? WHERE id IN (SELECT source_id FROM memory_evidence WHERE record_id=?)').run(scope!.id, handle.id);
  });
  writeFileSync(file('revokedread-plan.json'), JSON.stringify(handle));

  // the leaver's direct turn reads the room's note, then keeps running with the capability it holds
  before = results().length;
  expect((await api('POST', `/api/bots/${leaver.id}/messages`, { threadId: leaver.threadId, text: 'Please read it.' })).status).toBe(202);
  const [first] = await after(before, 1);
  expect(view(first), `precondition: a member's direct turn reads the room's note, and its prompt carries it: ${JSON.stringify(first)}`)
    .toEqual({ kind: 'first', get: [WORDS], refused: undefined, searched: 200, search: true, prompt: true });

  // the owner removes the leaver from the room through the real route while that turn is still running
  const removed = await api('PATCH', `/api/groups/${group.id}`, { memberIds: [stayer.id], defaultResponder: { kind: 'member', botId: stayer.id } });
  expect(removed.status, `the owner's removal: ${JSON.stringify(removed.body)}`).toBe(200);
  expect((await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === leaver.id)?.busy, 'the turn is still running at the removal').toBe(true);
  writeFileSync(file('revokedread-release'), '');
  const [held] = await after(before + 1, 1);
  // the held row's prompt is the one this turn started with, before the removal; the next prompt is checked below. Two exact refusals
  // count: the scope refusal (17c09f793b) or the turn's capability ended (since f8f8b2bab79: get 409, search 401, server/index.ts:36766)
  expect([
    { kind: 'held', get: [], refused: '500 MEMORY_SCOPE_DENIED', searched: 200, search: false, prompt: undefined },
    { kind: 'held', get: [], refused: '409 undefined', searched: '401 internal turn owner is unavailable', search: false, prompt: undefined },
  ], `the next memory tool calls on the capability the running turn holds: ${JSON.stringify(held)}`).toContainEqual({ ...view(held), prompt: undefined });
  await expect.poll(() => busy(leaver.id), {
    timeout: 30000, message: 'the removed bot\'s running turn ends after its held reads are refused',
  }).toBe(false);

  // the leaver's next prompt and its memory tool calls in a fresh turn carry nothing from the room
  before = results().length;
  expect((await api('POST', `/api/bots/${leaver.id}/messages`, { threadId: leaver.threadId, text: 'Please read again.' })).status).toBe(202);
  const [fresh] = await after(before, 1);
  await idle(leaver.id);
  expect(view(fresh), `the leaver's next turn: ${JSON.stringify(fresh)}`).toEqual({ kind: 'fresh', get: [], refused: '500 MEMORY_SCOPE_DENIED', searched: 200, search: false, prompt: false });

  // control: the bot still in the room still reads the note
  before = results().length;
  expect((await api('POST', `/api/bots/${stayer.id}/messages`, { threadId: stayer.threadId, text: 'Please read again.' })).status).toBe(202);
  const [kept] = await after(before, 1);
  await idle(stayer.id);
  expect(view(kept), `control: the bot still in the room, its prompt included: ${JSON.stringify(kept)}`).toEqual({ kind: 'fresh', get: [WORDS], refused: undefined, searched: 200, search: true, prompt: true });

  before = results().length;
  expect((await api('POST', `/api/bots/${leaver.id}/messages`, { threadId: leaver.threadId, text: 'Please hold for Stop.' })).status).toBe(202);
  const [stopping] = await after(before, 1);
  expect(stopping?.kind).toBe('ready for stop');
  expect(await busy(leaver.id)).toBe(true);
  expect(await api('POST', `/api/bots/${leaver.id}/interrupt`, { threadId: leaver.threadId })).toEqual({ status: 200, body: { ok: true } });
  await idle(leaver.id, 'the owner can Stop a new live turn after the refused turn ends');
}, 300000);
