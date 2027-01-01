// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-memfinal. Code owner of the rule (server/memory/revoke-commit.ts seedForgetSupport, forget-siblings.ts): q1024-memfinal
// for the line mark, q1024-memforget for the sibling rule; the gate rig (row sibling-survives-forget) = q1024-memgate; ruling owner: MAIN
// (MAIN-RULING 2026-11-29T00:45:02Z (2); MAIN-RULING memroot (2)).
//
// W-SIB, the gate's row sibling-survives-forget through the shipped doors on a started server: the owner says two things in ONE message, the
// bot saves each with its own memory tool route, and the owner forgets one of them on the Memory screen's route (POST /api/memory/action).
// A natural question asked in a brand-new thread of the same bot still finds the other one, at once and after the Forget's background walk
// is done; the forgotten one is never found; and the message line itself, which holds the forgotten words, stays withheld from bots.
// Before: the Forget's commit put a full deny mark on the message's line, and the read rule (deny-rule.ts) withheld every record resting
// on that line, the sibling included (its rows were intact, it was only never readable again).
// The engine is the fake engine of memrows-fresh-save-1024-api (its turn calls /api/internal/memory/save and /search, as the bot's own
// tools do). Synthetic fixture text only; loopback server, no network or credentials. No command text is executed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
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
const resultsPath = () => join(fixture.info.dataDir, 'memfinal-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const plan = (value: Record<string, unknown>) => writeFileSync(join(fixture.info.dataDir, 'memfinal-plan.json'), JSON.stringify(value));
const store = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=10000'); return work(db); } finally { db.close(); }
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A plan with a question: the turn makes the bot's memory_search with that question and limit. A plan with words: the turn saves the
  // owner's own line (only "capture is still pending", the queue, is asked again). The plan decides, not the turn's text: the text
  // of a turn can carry earlier lines of the bot's memory.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memfinal-results.jsonl');
    const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memfinal-plan.json'), 'utf8'));
    if (typeof plan.query === 'string') {
      const current = await call('/api/internal/memory/search', { query: plan.query, limit: plan.limit });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'find', current }) + '\\n');
    } else {
      const saved = [];
      for (const [n, words] of plan.saves.entries()) {
        let one, tries = 0;
        for (;;) {
          tries++;
          one = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'memfinal-' + n + '-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')});
          if (one.status !== 409 || tries >= 120) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        saved.push(one);
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memfinal-results.jsonl'),JSON.stringify({kind:'error',status:-1,result:{error:String(error)}}) + '\\n'); }); return;`;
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
    cfg.instances.memfinal = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'memfinal-dump.jsonl'),FAKE_LATE_DUMP_FRAME:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

async function bot(name: string) {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memfinal', model: 'late-1' } });
  expect(created.status).toBe(201);
  const made = created.body.bot;
  expect((await raiseLevel(api, made.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  const say = async (text: string, threadId: string = made.threadId) => {
    const before = results().length;
    expect((await api('POST', `/api/bots/${made.id}/messages`, { threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === made.id)?.busy === true, { timeout: 30000 }).toBe(false);
    return results()[before]!;
  };
  const thread = async () => String((await api('POST', `/api/bots/${made.id}/tasks`, { title: 'Memfinal thread' })).body?.task?.threadId ?? '');
  return { say, thread };
}

it.skipIf(process.platform !== 'linux')('W-SIB two memories saved from ONE owner message: the owner forgets one, the other is still found from a new thread, the forgotten one never is', async () => {
  const { say, thread } = await bot('Memfinal sibling fixture');
  const GONE = 'The gate fixture marker plover6604 means the cellar code.', SIB = 'The gate fixture marker wren7712 means the attic lamp.';
  const threadG = await thread();
  plan({ saves: [GONE, SIB] });
  const saved = await say(`Please remember these notes. ${GONE} ${SIB}`, threadG);
  expect(saved.saved?.map((one: any) => [one.status, one.result?.state]), `setup: both saves are active: ${JSON.stringify(saved)}`).toEqual([[200, 'active'], [200, 'active']]);
  const [goneId, sibId] = saved.saved.map((one: any) => String(one.result.candidateId));
  // setup: the two saves rest on one source, the owner's message line, and that line has its place in the thread (the read rule's anchor)
  const sources = store(db => db.prepare("SELECT DISTINCT e.source_id AS id FROM memory_evidence e WHERE e.record_id IN (?,?)").all(goneId, sibId).map(row => String(row.id)));
  expect(sources.length, `setup: one shared source: ${sources.length}`).toBe(1);
  expect(sources[0]!.startsWith(`message:${threadG}:`), 'setup: the shared source is the owner message of that thread').toBe(true);
  // the owner forgets ONE of them on the Memory screen's own route
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: goneId })).status, 'setup: the Forget was accepted').toBe(200);
  const ask = async (query: string) => {
    plan({ query, limit: 10 });
    const found = await say('What do you remember about me?', await thread());
    expect(found.current?.status, `setup: the search answered: ${JSON.stringify(found.current).slice(0, 300)}`).toBe(200);
    const answer = found.current.result ?? {};
    return { ids: (answer.hits ?? []).map((hit: any) => String(hit.id)) as string[], text: JSON.stringify(answer.hits ?? []) };
  };
  // at once (the Forget's walk may still be in flight) ...
  const first = await ask('Which gate marker did I give you for the attic lamp?');
  expect({ sibling: first.ids.includes(sibId), words: first.text.includes('wren7712') }, 'the sibling memory is still found after the Forget of the other one').toEqual({ sibling: true, words: true });
  expect({ id: first.ids.includes(goneId), words: first.text.includes('plover6604') }, 'the forgotten memory is not in that answer').toEqual({ id: false, words: false });
  // ... and once the Forget's background work is done
  await expect.poll(() => store(db => Number(db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone')").get()!.n)), { timeout: 120000, interval: 250, message: 'setup: the Forget walk is done' }).toBe(0);
  const settled = await ask('Which gate marker did I give you for the attic lamp?');
  expect({ sibling: settled.ids.includes(sibId), words: settled.text.includes('wren7712') }, 'the sibling memory is still found once the Forget has settled').toEqual({ sibling: true, words: true });
  const gone = await ask('Which gate marker did I give you for the cellar?');
  expect({ id: gone.ids.includes(goneId), words: gone.text.includes('plover6604') }, 'the forgotten memory is never found again').toEqual({ id: false, words: false });
  // the owner's message line holds the forgotten words: it keeps a mark of that Forget (the door withholds the line from bots), and the
  // forgotten record keeps its tombstone and has lost its text
  const kept = store(db => ({
    line: Number(db.prepare('SELECT count(*) AS n FROM memory_deny_point WHERE thread_id=?').get(threadG)!.n),
    tombstone: Number(db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(goneId)!.n),
    text: Number(db.prepare("SELECT coalesce(max(length(text)),0) AS n FROM memory_records WHERE id=?").get(goneId)!.n),
    sibling: String(db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(sibId)!.state),
  }));
  expect(kept, 'the forgotten message line stays withheld, the forgotten record stays forgotten, the sibling stays active').toEqual({ line: 1, tombstone: 1, text: 0, sibling: 'active' });
}, 420000);

it.skipIf(process.platform !== 'linux')('W-SIB-INFLIGHT the same while another revoke is still in flight (an owner store with a backlog of them always has one): the sibling is still found', async () => {
  const { say, thread } = await bot('Memfinal in-flight fixture');
  const GONE = 'The gate fixture marker dunlin3308 means the boiler room.', SIB = 'The gate fixture marker pipit9041 means the garden gate.';
  plan({ saves: [GONE, SIB] });
  const threadG = await thread();
  const saved = await say(`Please remember these notes. ${GONE} ${SIB}`, threadG);
  expect(saved.saved?.map((one: any) => [one.status, one.result?.state]), `setup: both saves are active: ${JSON.stringify(saved)}`).toEqual([[200, 'active'], [200, 'active']]);
  const [goneId, sibId] = saved.saved.map((one: any) => String(one.result.candidateId));
  // setup, the one fact this test puts in the store itself: the pending window of ANOTHER revoke, over a scope nothing here is in. It stands
  // for the unfinished revokes of a large store (the owner's real one holds thousands), which no route of a small fixture can keep open:
  // the fixture's own Forget finishes its walk at once. This Forget and the search below go through the shipped routes.
  // Its job row stands with it, still collecting what it removes ('seeding'): Murage clears a pending window no job owns (clearOrphanPending).
  const other = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    other.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    other.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,1,1,'flow','','seeding')").run(987654321, JSON.stringify({ kind: 'bulk', cause: 'memfinal-another-revoke' }));
    other.prepare('INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,?,?)').run('memfinal-another-revoke-scope', 1, 987654321);
    other.exec('COMMIT');
  } finally { other.close(); }
  onTestFinished(() => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
    try { db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE; DELETE FROM memory_deny_pending_scope WHERE revoke_id=987654321; DELETE FROM memory_revoke_jobs WHERE revoke_id=987654321; COMMIT'); } finally { db.close(); }
  });
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: goneId })).status, 'setup: the Forget was accepted').toBe(200);
  plan({ query: 'Which gate marker did I give you for the garden gate?', limit: 10 });
  const found = await say('What do you remember about me?', await thread());
  expect(found.current?.status, `setup: the search answered: ${JSON.stringify(found.current).slice(0, 300)}`).toBe(200);
  expect(store(db => Number(db.prepare("SELECT count(*) AS n FROM memory_deny_pending_scope WHERE scope_id='memfinal-another-revoke-scope'").get()!.n)), 'setup: a revoke was still in flight when the turn asked').toBe(1);
  const hits = found.current.result?.hits ?? [], text = JSON.stringify(hits);
  expect({ sibling: hits.some((hit: any) => String(hit.id) === sibId), words: text.includes('pipit9041') }, 'the sibling memory is found while a revoke is still in flight').toEqual({ sibling: true, words: true });
  expect({ id: hits.some((hit: any) => String(hit.id) === goneId), words: text.includes('dunlin3308') }, `the forgotten memory is not in that answer: ${JSON.stringify(hits.filter((hit: any) => JSON.stringify(hit).includes('dunlin3308')).map((hit: any) => [hit.id === sibId, hit.id === goneId, hit.assertion, hit.state, String(hit.text).length, String(hit.text).slice(0, 60)]))} kinds=${JSON.stringify(store(db => db.prepare("SELECT r.kind,r.state,length(r.text) AS len,(SELECT count(*) FROM memory_tombstones t WHERE t.target_id=r.id) AS tomb FROM memory_records r WHERE r.text LIKE '%dunlin3308%'").all()))}`).toEqual({ id: false, words: false });
  // and the turn's own recall frame: the next turn of the thread the words were said in is given its thread notes without the line that
  // holds the forgotten words (a checkpoint is read by lines: readable.ts checkpointLineRefusal). A guard for this lane's own change: the
  // message's source is no longer withheld whole, so the line is left out by the rule that names it.
  plan({ query: 'Which gate marker did I give you for the garden gate?', limit: 10 });
  await say('And what else do you remember?', threadG);
  const frames = readFileSync(join(fixture.info.dataDir, 'memfinal-dump.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(line => line.threadId === threadG && typeof line.frame === 'string');
  const last = String(frames[frames.length - 1]?.frame ?? '');
  expect(frames.length >= 2 && last.length > 0, 'setup: the later turn of that thread was given a frame').toBe(true);
  // 71474cecf05: a line a sibling memory keeps is not replayed to the same chat's next turn while it holds forgotten words, so the later
  // turn's frame has the words nowhere. The owner's transcript itself is not edited.
  expect(last.split('dunlin3308').length - 1, "the forgotten words are nowhere in the later turn's frame").toBe(0);
}, 420000);

it('a reaction to an older phone share preserves the Forget and the kept evidence', async () => {
  const { say, thread } = await bot('Shared notes'), chat = await thread();
  const gone = 'The red notebook is in the cupboard.', kept = 'The blue notebook is in the drawer.';
  plan({ saves: [gone, kept] });
  const saved = await say(`Please remember these notes. ${gone} ${kept}`, chat);
  expect(saved.saved.map((one: any) => one.result.state)).toEqual(['active', 'active']);
  const [first, second] = saved.saved.map((one: any) => one.result.candidateId);
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: first })).status).toBe(200);
  await expect.poll(() => store(db => db.prepare("SELECT 1 FROM memory_revoke_jobs WHERE state NOT IN ('done','undone')").get()), { timeout: 120000 }).toBeUndefined();

  // Before the upgrade a phone share was captured with exactly the same identity as a typed line.
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  let id: string;
  try {
    id = String(db.prepare("UPDATE messages SET json=json_set(json,'$.origin','companion','$.via','share') WHERE thread_id=? AND role='user' RETURNING id").get(chat)!.id);
  } finally { db.close(); }
  await fixture.restart();
  headers['x-murage-surface-secret'] = (await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string }).secret;
  const evidence = () => store(db => db.prepare(`SELECT s.revision, e.source_revision, json_extract(v.payload,'$.text') AS words
    FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
    WHERE e.record_id=? AND s.thread_id=? AND s.message_id=?`).get(second, chat, id));
  const before = evidence();
  expect(before).toMatchObject({ revision: 1, source_revision: 1, words: expect.stringContaining(kept) });
  expect(before!.words).not.toContain('cupboard');
  const reaction = await api('POST', `/api/threads/${chat}/messages/${id}/reactions`, { emoji: '👍' });
  expect(reaction.body.message).toMatchObject({ via: 'share', reactions: [{ emoji: '👍', by: 'user' }] });
  expect(evidence()).toEqual(before);
}, 420000);
