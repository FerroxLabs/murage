// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// PEERS 6 (q1024-memsupersede): the project-close lesson keeps the `until` the bot gave it, through the booted HTTP path: the owner's
// goal sign-off (PATCH /api/groups/<id>/project/goals/<goal>, 1.0.26 P04: Archive has no lesson) queues the lead's lesson turn, the engine's turn calls /api/internal/memory/save with `until`
// MAIN-RULING :32392 (1.0.26): goal sign-off is retired (409, :31925), so new close lessons end with it. A lesson 1.0.25 already stored
// must still end at its date: the row is made through 1.0.25's sign-off route (restored by a test hook only while <data>/as-1025 exists)
// and 1.0.25's writer (saveProjectCloseLesson, unchanged since 685e4130ed), and past its until the lead's search no longer finds it.
// (as the bot's memory_save tool does), the internal route resolves the executing close-lesson request from the turn generation and
// the lesson save writes valid_to. A build without `until` refuses the field; the engine then saves the same words with no end date
// (what a bot on such a build does). The fake engine is the one of memsupersede-until-1024-api. Owner: q1024-memsupersede.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const resultsPath = () => join(fixture.info.dataDir, 'memsupersede-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const plan = (value: Record<string, unknown>) => writeFileSync(join(fixture.info.dataDir, 'memsupersede-plan.json'), JSON.stringify(value));
const hitIds = (answer: any) => (answer?.result?.hits ?? []).map((hit: any) => String(hit.id));
const read = (sql: string, ...args: string[]) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as Array<Record<string, any>>; } finally { db.close(); }
};

// 1.0.25's goal sign-off route (685e4130ed project-routes.ts:224), only while the fixture's <data>/as-1025 file exists.
const SIGN_OFF_1025 = ['      if (goal.createdAt <= projectForgetCut(db)) return refused(records.LEGACY_PROJECT_TEXT_WITHHELD);\n      return refused(cards.BOARDS_REPLACED);',
  '      if (goal.createdAt <= projectForgetCut(db)) return refused(records.LEGACY_PROJECT_TEXT_WITHHELD);\n      if (body.action === "sign_off" && process.getBuiltinModule("node:fs").existsSync(process.getBuiltinModule("node:path").join(DATA_DIR, "as-1025"))) return outcome(goals.signOffProjectGoal(db, { goalId: goal.id, actor: owner, now }));\n      return refused(cards.BOARDS_REPLACED);'];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // The lesson turn (the goal sign-off's lesson prompt) saves those words with the plan's `until`, citing them;
  // every other turn (the close summary, any wake) only answers. A 400 for the field itself is answered by saving without it.
  const replacement = `void (async () => {
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-results.jsonl');
    if (String(turn.text).includes('find it')) {
      const env = turn.integrations?.memory?.env;
      const call = async (route, body) => {
        const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
        return { status: response.status, result: await response.json().catch(() => null) };
      };
      const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-plan.json'), 'utf8'));
      const current = await call('/api/internal/memory/search', { query: plan.query, limit: 5 });
      const history = await call('/api/internal/memory/search', { query: plan.query, limit: 5, historical: true });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'find', current, history }) + '\\n');
    } else if (String(turn.text).includes('what you learned from the signed-off goal')) {
      const env = turn.integrations?.memory?.env;
      if (!env) { saveFs.appendFileSync(out, JSON.stringify({ kind: 'nomount' }) + '\\n'); }
      else {
        const call = async (route, body) => {
          const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
          return { status: response.status, result: await response.json().catch(() => null) };
        };
        const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-plan.json'), 'utf8'));
        let saved, tries = 0, untilRefused = false;
        for (;;) {
          tries++;
          saved = await call('/api/internal/memory/save', {text:plan.words, evidence:[{quote:plan.quote}], idempotencyKey:'memsupersede-lesson-' + turnId.replace(/[^A-Za-z0-9_-]/g,''), ...(untilRefused ? {} : {until: plan.until})});
          if (saved.status === 400 && !untilRefused && /until|INVALID_MEMORY_ARGUMENTS/.test(JSON.stringify(saved.result))) { untilRefused = true; continue; }
          if (saved.status !== 409 || tries >= 40) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', tries, untilRefused, ...saved }) + '\\n');
      }
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'Project summary: done.',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-results.jsonl'),JSON.stringify({kind:'error',status:-1,result:{error:String(error)}}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    const signOff1025 = ${JSON.stringify(SIGN_OFF_1025)};
    registerHooks({load(url, context, next) {
      if (url.endsWith('/server/project-routes.ts')) {
        const loaded = next(url, context); const source = String(loaded.source);
        if (!source.includes(signOff1025[0])) throw Error('1.0.25 sign-off fixture anchor changed');
        return {...loaded, source: source.replace(signOff1025[0], signOff1025[1])};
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
    cfg.instances.memsupersede = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('W-UNTIL-CLOSE-LESSON-HTTP a close lesson 1.0.25 stored with `until` ends at its date; 1.0.26 sign-off makes no new lesson (Archive runs none either)', async () => {
  const created = await api('POST', '/api/bots', { name: 'Memsupersede close lead', modelSelection: { instanceId: 'memsupersede', model: 'late-1' } });
  expect(created.status, 'setup: the lead').toBe(201);
  const leadId = String(created.body.bot.id), leadThread = String(created.body.bot.threadId);
  expect((await raiseLevel(api, leadId, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status, 'setup: the lead\'s level').toBe(200);
  const project = await api('POST', '/api/projects', { clientId: 'memsupersede-close', purpose: 'Fixture launch review', mode: 'chat', members: [leadId], leadBotId: leadId });
  expect(project.status, `setup: the project ${JSON.stringify(project.body)}`).toBe(200);
  // the owner's line in the project room is the lesson's evidence (a save cites words of its own conversation)
  const quote = 'The fixture launch review ends with the beta.';
  const threadId = String(project.body.group.threadId);
  expect((await api('POST', '/api/groups/memsupersede-close/messages', { text: quote })).status, 'setup: the owner\'s line').toBeLessThan(300);
  await expect.poll(async () => ((await api('GET', `/api/threads/${threadId}/messages?limit=50`)).body?.messages ?? []).some((message: any) => message.text === 'Project summary: done.'), { timeout: 60000, interval: 250 }).toBe(true);
  await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === leadId)?.busy === true, { timeout: 30000 }).toBe(false);
  // an old goal waiting for sign-off, as 1.0.25 left it (1.0.26 makes no goal: POST project/goals is refused, :31925)
  const goalId = 'goal-memsupersede-close';
  { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); try {
    db.prepare("INSERT INTO project_goals (id, group_id, title, criteria, state, created_at, started_at) VALUES (?, 'memsupersede-close', 'Fixture launch review', ?, 'awaiting_signoff', ?, ?)")
      .run(goalId, JSON.stringify([{ id: 'k1', text: 'The review is written', setBy: 'owner', proposed: false, met: true }]), Date.now(), Date.now());
  } finally { db.close(); } }
  const goalRow = () => read("SELECT state, revision FROM project_goals WHERE id=?", goalId).map(row => ({ ...row }));
  const lessons = () => read("SELECT admission_key FROM room_requests WHERE group_id='memsupersede-close' AND admission_key LIKE 'goal-close-lesson:%'");
  const ready = (await api('GET', '/api/groups/memsupersede-close/project')).body.goal;
  expect(ready, 'setup: the project read shows the old goal').toMatchObject({ id: goalId, state: 'awaiting_signoff' });
  // 1.0.26: sign-off is the retired-goal refusal, the goal keeps its state and revision, and no new lesson turn is queued
  const before = goalRow();
  expect(await api('PATCH', `/api/groups/memsupersede-close/project/goals/${goalId}`, { action: 'sign_off', expectedRevision: ready.revision }))
    .toEqual({ status: 409, body: { error: 'not_allowed', reason: 'Boards were replaced by threads in this version' } });
  expect({ goal: goalRow(), lessons: lessons().length, saves: results().length }, 'no new close lesson in 1.0.26').toEqual({ goal: before, lessons: 0, saves: 0 });
  // 1.0.25: the owner signed off and the lead's lesson turn saved its lesson with an until (through 1.0.25's route and writer)
  const until = Date.now() + 45_000;
  plan({ words: `Project closed: what I learned: ${quote}`, quote, query: 'fixture launch review beta', until: new Date(until).toISOString() });
  writeFileSync(join(fixture.info.dataDir, 'as-1025'), '');
  try {
    const closed = await api('PATCH', `/api/groups/memsupersede-close/project/goals/${goalId}`, { action: 'sign_off', expectedRevision: ready.revision });
    expect(closed.status, `setup: the 1.0.25 sign-off ${JSON.stringify(closed.body)}`).toBe(200);
  } finally { rmSync(join(fixture.info.dataDir, 'as-1025'), { force: true }); }
  await expect.poll(() => results().length, { timeout: 90000, interval: 250 }).toBeGreaterThan(0);
  const saved = results()[0]!;
  expect(saved, `setup: the lesson turn saved ${JSON.stringify(saved)}`).toMatchObject({ kind: 'save', status: 200 });
  expect(lessons().length, 'setup: the sign-off queued one lesson turn').toBe(1);
  const id = String(saved.result.candidateId);
  // the lesson writer (saveProjectCloseLesson) puts room evidence into the lead's OWN bot scope as a waiting candidate; an ordinary
  // grounded save from the room turn would land in the room's scope
  expect(read('SELECT r.state,s.kind,s.owner_key FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.id=? AND r.version=1', id).map(row => ({ ...row })),
    'the booted save ran through the close-lesson writer (executingRequestId reached the route)').toEqual([{ state: 'candidate', kind: 'bot', owner_key: leadId }]);
  const rows = read('SELECT version,state,valid_to FROM memory_records WHERE id=? ORDER BY version', id).map(row => ({ version: Number(row.version), validTo: row.valid_to === null ? null : Number(row.valid_to) }));
  expect(rows, `the lesson record (untilRefused=${saved.untilRefused})`).toEqual([{ version: 1, validTo: until }]);
  // the owner kept the lesson; before its until the lead's own search finds it (control), after it only as history
  const kept = await api('POST', '/api/memory/action', { action: 'approve', id, version: 1 });
  expect(kept.status, `setup: the owner keeps the lesson ${JSON.stringify(kept.body)}`).toBe(200);
  const find = async (text: string) => {
    const count = results().length;
    expect((await api('POST', `/api/bots/${leadId}/messages`, { threadId: leadThread, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(count + 1);
    await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === leadId)?.busy === true, { timeout: 30000 }).toBe(false);
    const found = results()[count]!;
    return { current: hitIds(found.current).includes(id), history: hitIds(found.history).includes(id) };
  };
  expect(Date.now(), 'setup: the control runs before the until').toBeLessThan(until);
  expect((await find('Please find it: how does the launch review end?')).current, 'setup: the kept lesson is found before its until').toBe(true);
  await expect.poll(() => Date.now() > until + 1000, { timeout: 60000, interval: 500 }).toBe(true);
  expect(await find('Please find it again: how does the launch review end?'), 'the 1.0.25 lesson past its until').toEqual({ current: false, history: true });
}, 150000);
