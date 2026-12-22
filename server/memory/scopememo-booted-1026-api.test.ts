// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this route guard = q1026-scopememo (ledger H218); ruling + ledger = MAIN.
// H218 on a started server (MAIN ruling, term 1): the reader's current scopes were memoized per (db, roster object, reader, authority
// epoch), and a plain roster save (store.ts saveBotsNow: a team change open) moves only memoryRosterRevision. Here the team change open
// is the row a stalled rename leaves in team_identities, written by this test into the booted server's messages.db. With it open, the
// owner deletes a task through the real DELETE /api/bots/:id/tasks/:threadId; the bot's direct turn, which read that task's
// conversation note before the delete, reads it again on the capability it already holds and is refused, and so is a fresh turn.
// The note: the turn saves the owner's line through its own /api/internal/memory/save in the task thread; the test then moves that
// record into the task's conversation scope with the same two UPDATEs scopememo-revision-1026.test.ts S2 uses (a save lands in the bot
// scope). No command text is executed.
// Measured (q1026-scopememo r6): this row is green on 8193394459 as well, so it is NOT a red witness of H218. The real delete forgets
// the task's note (both reads answer 500 MEMORY_RECORD_UNAVAILABLE on base), and PATCH /api/bots/:id carries no tasks list (a PATCH
// with one answers 200 and moves nothing), so no owner route reaches the transfer case. The stalled rename stayed open throughout.
// The S2 journal rows in scopememo-revision-1026.test.ts stand as the H218 witnesses. This file is the GUARD for the task half (as G
// is for the room half, MAIN-RULING n4:25631): T fails the day PATCH /api/bots/:id moves a task, and the delete row fails the day the
// delete stops taking the note with it while the turn's held capability can still read it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { raiseLevel } from '../testing/raise-level.ts';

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
  existsSync(file('scopememo-1026-results.jsonl')) ? readFileSync(file('scopememo-1026-results.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function withDb<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file('messages.db'));
  try { db.exec('PRAGMA busy_timeout=5000'); return run(db); } finally { db.close(); }
}
const teamChangeOpen = () => withDb(db => !!db.prepare('SELECT 1 FROM team_identities WHERE op IS NOT NULL LIMIT 1').get());
// the delete took the note itself: no row of it still active or still holding its text (the revocation leaves state 'deleted', text '')
const forgotten = (id: string) => withDb(db => !db.prepare("SELECT 1 FROM memory_records WHERE id=? AND (state<>'deleted' OR text<>'')").get(id));

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // "save it": the turn saves the owner's line; "read it": get the planned note, wait for the release file holding the same token, get
  // again; "read again": one get in a fresh turn.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const dir = process.env.MURAGE_DATA_DIR, out = savePath.join(dir, 'scopememo-1026-results.jsonl');
    const write = row => saveFs.appendFileSync(out, JSON.stringify(row) + '\\n');
    const text = String(turn.text).trimEnd(); // the owner's line ends the turn text (context from other threads may come before it)
    if (text.endsWith('Please save it.')) {
      const words = 'The desk keeps amber ledgers.';
      let saved;
      for (let tries = 0; tries < 120; tries++) { saved = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'scopememo-1026-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')}); if (saved.status !== 409) break; await new Promise(resolve => setTimeout(resolve, 250)); }
      write({ kind: 'save', ...saved });
    } else if (text.endsWith('Please read it.') || text.endsWith('Please read again.')) {
      const plan = JSON.parse(saveFs.readFileSync(savePath.join(dir, 'scopememo-plan.json'), 'utf8'));
      const get = () => call('/api/internal/memory/get', { handles: [{ id: plan.id, version: plan.version }] });
      if (text.endsWith('Please read again.')) write({ kind: 'fresh', get: await get() });
      else {
        write({ kind: 'first', get: await get() });
        while (!saveFs.existsSync(savePath.join(dir, 'scopememo-release'))) await new Promise(resolve => setTimeout(resolve, 100));
        write({ kind: 'held', get: await get() });
      }
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'scopememo-1026-results.jsonl'),JSON.stringify({kind:'error',error:String(error)}) + '\\n'); }); return;`;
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
    cfg.instances.scopememo = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('a task the owner deletes with a team change open takes its conversation note from the turn that read it, on its held capability and in a fresh turn', async () => {
  const created = await api('POST', '/api/bots', { name: 'Scopememo fixture', modelSelection: { instanceId: 'scopememo', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot, direct = bot.threadId as string;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  const task = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Desk' })).body.task as { threadId: string };
  expect(task?.threadId, 'setup: the task').toBeTruthy();
  const idle = () => expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
  const say = async (threadId: string, text: string, kinds = 1) => {
    const before = results().length;
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBeGreaterThanOrEqual(before + kinds);
    return results().slice(before);
  };
  // setup: the owner's line in the task, saved by the turn there, then held in the task's conversation scope (as S2's note() does)
  const [saved] = await say(task.threadId, 'The desk keeps amber ledgers. Please save it.');
  await idle();
  expect(saved, `setup: the save: ${JSON.stringify(results())}`).toMatchObject({ kind: 'save', status: 200 });
  const handle = { id: saved!.result.candidateId as string, version: 1 };
  withDb(db => {
    const scope = db.prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(task.threadId) as { id: string } | undefined;
    expect(scope, 'setup: the task has its conversation scope').toBeTruthy();
    db.prepare("UPDATE memory_records SET state='active',scope_id=? WHERE id=?").run(scope!.id, handle.id);
    db.prepare('UPDATE memory_sources SET scope_id=? WHERE id IN (SELECT source_id FROM memory_evidence WHERE record_id=?)').run(scope!.id, handle.id);
  });
  writeFileSync(file('scopememo-plan.json'), JSON.stringify(handle));
  // a stalled rename: the row beginTeamJournal leaves at phase 1 when its walk does not finish (team-lifecycle.ts), written here into
  // the booted server's database. It is the plain-save condition, open before the reader reads (S2: opening it moves the epoch itself).
  withDb(db => {
    const now = Date.now();
    db.prepare("INSERT INTO team_identities(team_id,label,created_at,memory_key,updated_at,op,op_label,op_phase,op_records,op_since) VALUES (?,?,?,?,?,'rename',?,1,?,?)")
      .run(randomUUID(), 'Fixture team', now, 'Fixture team', now, 'Renamed team', JSON.stringify({ bots: [], groups: [] }), now);
  });
  expect(teamChangeOpen(), 'setup: the stalled rename is open').toBe(true);
  // the direct turn reads the task's note, then waits holding its capability
  const before = results().length;
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: direct, text: 'Please read it.' })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  const first = results()[before]!;
  expect({ kind: first.kind, status: first.get?.status, texts: (first.get?.result?.records ?? []).map((record: any) => record.text) }, `precondition: the direct turn reads its own task's note: ${JSON.stringify(first)}`)
    .toEqual({ kind: 'first', status: 200, texts: ['The desk keeps amber ledgers.'] });
  // the owner deletes the task through the real route, the stalled rename still open (so the roster save is plain)
  expect(teamChangeOpen(), 'the stalled rename is still open before the delete').toBe(true);
  const deleted = await api('DELETE', `/api/bots/${bot.id}/tasks/${task.threadId}`);
  expect(deleted.status, `the owner's delete: ${JSON.stringify(deleted.body)}`).toBe(200);
  expect(teamChangeOpen(), 'the stalled rename is still open after the delete').toBe(true);
  writeFileSync(file('scopememo-release'), '');
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 2);
  const held = results()[before + 1]!;
  await idle();
  // a deleted task's note goes with it: MEMORY_RECORD_UNAVAILABLE, never a scope refusal, which the roster check could give while the
  // note still exists (readable.ts checks the record before the scope); the database agrees independently of the roster
  expect({ kind: held.kind, status: held.get.status, error: held.get.result?.error, records: held.get.result?.records }, 'the capability the turn held from before the delete')
    .toEqual({ kind: 'held', status: 500, error: 'MEMORY_RECORD_UNAVAILABLE', records: undefined });
  expect(forgotten(handle.id), 'the delete took the note itself (no active row, no text left)').toBe(true);
  const [fresh] = await say(direct, 'Please read again.');
  await idle();
  expect({ kind: fresh!.kind, status: fresh!.get.status, error: fresh!.get.result?.error, records: fresh!.get.result?.records }, 'a fresh turn after the delete')
    .toEqual({ kind: 'fresh', status: 500, error: 'MEMORY_RECORD_UNAVAILABLE', records: undefined });
  expect(teamChangeOpen(), 'the stalled rename stayed open throughout').toBe(true);
}, 240000);

it('T guard: PATCH /api/bots/:id moves no task between bots (no owner route reaches a plain-save task transfer today)', async () => {
  const make = async (name: string) => { const made = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'scopememo', model: 'late-1' } }); expect(made.status).toBe(201); return made.body.bot; };
  const from = await make('Guard from'), to = await make('Guard to');
  const task = (await api('POST', `/api/bots/${from.id}/tasks`, { title: 'Guard desk' })).body.task as { threadId: string };
  expect(task?.threadId, 'setup: the task').toBeTruthy();
  const tasksOf = async (id: string) => ((await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === id)?.tasks ?? []).map((entry: any) => entry.threadId);
  const keep = (await tasksOf(from.id)).filter((threadId: string) => threadId !== task.threadId);
  await api('PATCH', `/api/bots/${from.id}`, { tasks: keep.map((threadId: string) => ({ threadId })) });
  await api('PATCH', `/api/bots/${to.id}`, { tasks: [...await tasksOf(to.id), task.threadId].map((threadId: string) => ({ threadId })) });
  expect({ stays: (await tasksOf(from.id)).includes(task.threadId), moved: (await tasksOf(to.id)).includes(task.threadId) }, 'a PATCH carrying tasks leaves the task where it was').toEqual({ stays: true, moved: false });
});
