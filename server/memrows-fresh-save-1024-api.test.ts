// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-s-memrows. Code owner of the rule (server/memory/search.ts, recent.ts pendingOwnerSaves): q1024-s-memrows; the word
// index and its helper = the memory worker lanes; the gate rig (row new1) = q1024-memgate; ruling owner: MAIN
// (MAIN-RULING 2026-11-28T17:46:44Z, s-memrows row 1, option Z).
//
// W-FRESH-SAVE, the gate's row new1 through the shipped doors on a started server: the bot saves the owner's line with its own memory
// tool route, and at once, with nothing waited for, a NATURAL question (no fixture token in it) asked in a brand-new thread of the same bot
// finds it, and the answer is a FULL one. The store already holds older saves that the word index ranks for that question and that fill
// the search's limit, as an owner's real store does. The helper process is held (SIGSTOP, as when it is deep in a background batch) from
// just before the save, so the save's receipt is still pending when the question is asked: the state the gate asks in.
// Before: the ranked list filled the limit, the fresh save had no place and the answer did not hold it.
// The engine is the fake engine of memsupersede-until-1024-api (its turn calls /api/internal/memory/save and /search, as the bot's own
// tools do). No command text is executed.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
let held: number[] = [];
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const resultsPath = () => join(fixture.info.dataDir, 'memrows-fresh-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const plan = (value: Record<string, unknown>) => writeFileSync(join(fixture.info.dataDir, 'memrows-fresh-plan.json'), JSON.stringify(value));
function receipts(): Record<string, string> {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=10000');
    return Object.fromEntries((db.prepare("SELECT p.record_id AS id,p.lexical_status AS status FROM memory_projection_receipts p JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version WHERE r.kind='fact'").all() as Array<{ id: string; status: string }>).map(row => [row.id, row.status]));
  } finally { db.close(); }
}
/** Live memory helper processes under the started server (any depth), by pid. */
function helpers(): number[] {
  const parent = new Map<number, number>(), worker: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      parent.set(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').some(part => /memory[\\/]worker/.test(part))) worker.push(Number(name));
    } catch { /* the process ended while it was read */ }
  }
  const under = (pid: number) => { for (let at = pid, hops = 0; at > 1 && hops < 64; at = parent.get(at) ?? 0, hops++) if (at === fixture.info.pid) return true; return false; };
  return worker.filter(under).sort((a, b) => a - b);
}
const resume = () => { for (const pid of held) { try { process.kill(pid, 'SIGCONT'); } catch { /* it ended */ } } held = []; };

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
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memrows-fresh-results.jsonl');
    const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memrows-fresh-plan.json'), 'utf8'));
    if (typeof plan.query === 'string') {
      const current = await call('/api/internal/memory/search', { query: plan.query, limit: plan.limit });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'find', current }) + '\\n');
    } else {
      const words = plan.words;
      let saved, tries = 0;
      for (;;) {
        tries++;
        saved = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'memrows-fresh-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')});
        if (saved.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', text: words, tries, ...saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memrows-fresh-results.jsonl'),JSON.stringify({kind:'error',status:-1,result:{error:String(error)}}) + '\\n'); }); return;`;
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
    cfg.instances.memrowsfresh = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { resume(); await fixture?.close(); });

async function bot(name: string) {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memrowsfresh', model: 'late-1' } });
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
  const thread = async () => String((await api('POST', `/api/bots/${made.id}/tasks`, { title: 'Memrows second thread' })).body?.task?.threadId ?? '');
  return { say, thread };
}

it.skipIf(process.platform !== 'linux')('W-FRESH-SAVE a save, then a natural question in a new thread with nothing waited for: the save is in a FULL answer, after the ranked hits and never in their place', async () => {
  const { say, thread } = await bot('Memrows fresh fixture');
  const QUESTION = 'Which marker did I say stands for the late shipment?';
  // a first search, in a thread of its own, starts the memory helper, so the saves below are handed to a running one
  plan({ query: QUESTION, limit: 2 });
  expect((await say('Please find it: anything yet?', await thread())).current?.status, 'setup: a first search answers').toBe(200);
  await expect.poll(() => helpers().length, { timeout: 60000, interval: 100, message: 'setup: the memory helper is running' }).toBe(1);
  // the owner's older saves: the word index ranks them for the question and they fill the search's limit
  const older: string[] = [];
  for (const words of ['Which marker stands for the late shipment was asked on the first day.', 'I did say a marker stands for the late shipment of the second day.', 'The late shipment marker I say stands for which crate, day three.', 'Which late shipment marker did I say stands for the fourth day.', 'I say the fifth day marker stands for which late shipment.']) {
    plan({ words });
    const saved = await say(words);
    expect(saved, `setup: an older save: ${JSON.stringify(saved)}`).toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
    older.push(String(saved.result.candidateId));
  }
  // (a save can wait for a background run of the index: two in the index fill the limit of 2, and any still waiting are owner saves too)
  const indexed = () => older.filter(id => receipts()[id] === 'indexed');
  await expect.poll(() => indexed().length >= 2, { timeout: 240000, interval: 250, message: 'setup: at least two older saves are in the word index' }).toBe(true);
  // the helper is held from here, as when it is deep in a background batch: the fresh save stays pending
  held = helpers();
  expect(held.length, 'setup: one memory helper is running').toBe(1);
  for (const pid of held) process.kill(pid, 'SIGSTOP');
  try {
    const threadB = await thread();
    expect(threadB, 'setup: a second thread was made').not.toBe('');
    const request = 'Please find it: which marker was it?';
    plan({ query: QUESTION, limit: 2 });
    const before = await say(request, threadB);
    expect(before.current?.status, 'setup: the search before the fresh save answered').toBe(200);
    // The ranked list can include captured owner lines as well as explicit saves.
    const rankedIds = (before.current?.result?.hits ?? []).slice(0, 2).map((hit: { id: string }) => String(hit.id));
    expect(new Set(rankedIds).size, 'setup: two ranked hits fill the limit').toBe(2);

    const words = 'The gate fixture marker marlin8830 means the late shipment.';
    plan({ words });
    const saved = await say(words);
    expect(saved, `setup: the fresh save: ${JSON.stringify(saved)}`).toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
    const id = String(saved.result.candidateId);
    // a brand-new thread of the same bot, the natural question, nothing waited for
    const threadC = await thread();
    expect(threadC, 'setup: a fresh search thread was made').not.toBe('');
    plan({ query: QUESTION, limit: 2 });
    const found = await say(request, threadC);
    const answer = found.current?.result ?? {}, hits: string[] = (answer.hits ?? []).map((hit: any) => String(hit.id));
    expect(receipts()[id], 'setup: the fresh save was still waiting for the word index when it was asked for').toBe('pending');
    expect(found.current?.status, `setup: the search answered: ${JSON.stringify(found.current)}`).toBe(200);
    expect(hits.includes(id), `the fresh save is in the new thread's answer: ${JSON.stringify(answer)}`).toBe(true);
    expect({ partial: answer.partial === true, keyword: answer.recallMode !== undefined, missed: answer.missed === true, paged: answer.nextCursor !== undefined, fallback: answer.recentFallback === true, incomplete: answer.coverageComplete === false },
      `the answer is a FULL one: ${JSON.stringify({ ...answer, hits: hits.length })}`).toEqual({ partial: false, keyword: false, missed: false, paged: false, fallback: false, incomplete: false });
    expect({ ranked: hits.slice(0, 2), after: hits.indexOf(id) >= 2, added: hits.slice(2).every(hit => receipts()[hit] === 'pending'), extra: hits.length - 2 <= 5 },
      'the ranked hits keep their exact places and the fresh save comes after them').toEqual({ ranked: rankedIds, after: true, added: true, extra: true });
    expect(JSON.stringify(answer.hits).includes('marlin8830'), 'the answer carries the saved words').toBe(true);
  } finally { resume(); }
}, 420000);
