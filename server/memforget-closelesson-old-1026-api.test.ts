// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-qapforget r30 (r29 NEXT 1, W-BOTOLD-D; owner: q1026-qapforget). The one real path where only the bot-scope half of
// forget-words-places.ts forgetInOldStore ends a version that holds a forgotten word: a project close lesson that 1.0.25 stored
// (saveProjectCloseLesson writes room evidence into each member's OWN bot scope as a candidate with a hashed, non-'legacy:' id), which the
// owner keeps and then edits the word out of (POST /api/memory/action correct, memory/authority.ts correctMemory plain path). The older
// version is left 'superseded' holding the word: the words forget's step 2 (forget-words.ts recordsHolding) takes active/candidate only,
// and the notebook pass's record sweep (restore.ts forgetNotebookLines) takes 'legacy:' ids only. The lesson is made through 1.0.25's
// sign-off route and writer exactly as memsupersede-close-lesson-until-1024-api.test.ts does (its fixture, unchanged, plus a forget turn).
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
// (the 1024 fixture's search-hit helper is not needed here: this row reads the old store directly)
const read = (sql: string, ...args: string[]) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as Array<Record<string, any>>; } finally { db.close(); }
};

// 1.0.25's goal sign-off route (685e4130ed project-routes.ts:224), only while the fixture's <data>/as-1025 file exists.
const SIGN_OFF_1025 = ['      if (goal.createdAt <= projectForgetCut(db)) return refused(records.LEGACY_PROJECT_TEXT_WITHHELD);\n      return refused(cards.BOARDS_REPLACED);',
  '      if (goal.createdAt <= projectForgetCut(db)) return refused(records.LEGACY_PROJECT_TEXT_WITHHELD);\n      if (body.action === "sign_off" && process.getBuiltinModule("node:fs").existsSync(process.getBuiltinModule("node:path").join(DATA_DIR, "as-1025"))) return outcome(goals.signOffProjectGoal(db, { goalId: goal.id, actor: owner, now }));\n      return refused(cards.BOARDS_REPLACED);'];
const readCore = (sql: string, ...args: string[]) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as Array<Record<string, any>>; } finally { db.close(); }
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // The lesson turn (the goal sign-off's lesson prompt) saves those words with the plan's `until`, citing them;
  // every other turn (the close summary, any wake) only answers. A 400 for the field itself is answered by saving without it.
  const replacement = `void (async () => {
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-results.jsonl');
    if (String(turn.text).includes('Please forget the word')) {
      const env = turn.integrations?.memory?.env;
      const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-plan.json'), 'utf8'));
      const response = await fetch(new URL('/api/internal/memory/forget', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({ words: [plan.forget] }) });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'forget', status: response.status, result: await response.json().catch(() => null) }) + '\\n');
    } else if (String(turn.text).includes('find it')) {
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
    // the lesson and the owner's edit are made with the memory core off (the old store, as 1.0.25 kept them); a start while the data folder
    // holds memcore-switch-on runs with it on, as 1.0.26 does, where a bot's words forget is answered (switch off: MEMORY_FORGET_WORDS_NEEDS_CORE)
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';
    const {registerHooks} = await import('node:module');
    const signOff1025 = ${JSON.stringify(SIGN_OFF_1025)};
    registerHooks({load(url, context, next) {
      if (url.endsWith('/server/project-routes.ts')) {
        const loaded = next(url, context); const source = String(loaded.source);
        if (!source.includes(signOff1025[0])) throw Error('1.0.25 sign-off fixture anchor changed');
        return {...loaded, source: source.replace(signOff1025[0], signOff1025[1])};
      }
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      // the copy loaded as ?seen runs under an engine kind Murage sees in full (as memcore-capture-1026-api.test.ts memcoreseen), so the owner's
      // turn starts with no outside mark and the bot's own forget is not refused MEMORY_FORGET_OUTSIDE_TURN
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const seen = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href + '?seen')});
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seen.makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memsupersede = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    cfg.instances.memforgetseen = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it("W-BOTOLD-D a bot's own memory_forget of words takes the word out of the older (superseded) version of its own 1.0.25 close lesson that the owner edited the word out of; the other member's superseded lesson and the shared project room keep it (forget-words-places.ts forgetInOldStore, bot-scope half)", async () => {
  const word = 'kelpstone41', groupId = 'memforget-close-old';
  const members: Array<{ id: string; threadId: string }> = [];
  for (const name of ['Close lesson own forget', 'Close lesson other member']) {
    const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memforgetseen', model: 'late-1' } });
    expect(created.status, 'setup: the member').toBe(201);
    expect((await raiseLevel(api, created.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status, 'setup: the member\'s level').toBe(200);
    members.push({ id: String(created.body.bot.id), threadId: String(created.body.bot.threadId) });
  }
  const [mine, other] = members as [{ id: string; threadId: string }, { id: string; threadId: string }];
  const project = await api('POST', '/api/projects', { clientId: groupId, purpose: 'Fixture harbour review', mode: 'chat', members: [mine.id, other.id], leadBotId: mine.id });
  expect(project.status, `setup: the project ${JSON.stringify(project.body)}`).toBe(200);
  const roomThread = String(project.body.group.threadId);
  // the owner's line in the project room is each lesson's evidence
  const quote = `The fixture harbour review ends at ${word}.`;
  expect((await api('POST', `/api/groups/${groupId}/messages`, { text: quote })).status, 'setup: the owner\'s line').toBeLessThan(300);
  await expect.poll(async () => ((await api('GET', `/api/threads/${roomThread}/messages?limit=50`)).body?.messages ?? []).some((message: any) => message.text === 'Project summary: done.'), { timeout: 60000, interval: 250 }).toBe(true);
  const idle = async () => { for (const member of members) await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === member.id)?.busy === true, { timeout: 30000 }).toBe(false); };
  await idle();
  // an old goal waiting for sign-off, as 1.0.25 left it; 1.0.25's sign-off queues each member's lesson turn (project-close.ts goal-close-lesson)
  const goalId = 'goal-memforget-close-old';
  // the server may hold the write lock for a moment (a room turn settling): this one fixture write waits for it (SQLite busy timeout)
  { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { timeout: 5000 }); try {
    db.prepare("INSERT INTO project_goals (id, group_id, title, criteria, state, created_at, started_at) VALUES (?, ?, 'Fixture harbour review', ?, 'awaiting_signoff', ?, ?)")
      .run(goalId, groupId, JSON.stringify([{ id: 'k1', text: 'The review is written', setBy: 'owner', proposed: false, met: true }]), Date.now(), Date.now());
  } finally { db.close(); } }
  const ready = (await api('GET', `/api/groups/${groupId}/project`)).body.goal;
  expect(ready, 'setup: the project read shows the old goal').toMatchObject({ id: goalId, state: 'awaiting_signoff' });
  plan({ words: `Project closed: what I learned: ${quote}`, quote, query: 'fixture harbour review', until: new Date(Date.now() + 3_600_000).toISOString(), forget: word });
  writeFileSync(join(fixture.info.dataDir, 'as-1025'), '');
  try {
    const closed = await api('PATCH', `/api/groups/${groupId}/project/goals/${goalId}`, { action: 'sign_off', expectedRevision: ready.revision });
    expect(closed.status, `setup: the 1.0.25 sign-off ${JSON.stringify(closed.body)}`).toBe(200);
  } finally { rmSync(join(fixture.info.dataDir, 'as-1025'), { force: true }); }
  await expect.poll(() => results().filter(row => row.kind === 'save').length, { timeout: 90000, interval: 250 }).toBe(2);
  await idle();
  const saves = results().filter(row => row.kind === 'save');
  expect(saves.map(row => row.status), `setup: each member's lesson turn saved ${JSON.stringify(saves)}`).toEqual([200, 200]);
  const lessonOf = (botId: string) => read("SELECT r.id FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.version=1 AND s.kind='bot' AND s.owner_key=? AND r.id IN (" + saves.map(() => '?').join(',') + ')', botId, ...saves.map(row => String(row.result.candidateId))).map(row => String(row.id));
  const lessons = members.map(member => lessonOf(member.id));
  expect(lessons.map(ids => ids.length), 'setup: one lesson in each member\'s OWN bot scope (the close-lesson writer), not the room\'s').toEqual([1, 1]);
  // the lessons carry the writer's hashed ids, not 'legacy:' ones (the notebook pass's legacy sweep would end those and hide the gap)
  expect(lessons.flat().filter(id => id.startsWith('legacy:')), 'setup: no lesson id is a legacy one').toEqual([]);
  // the owner keeps each lesson, then edits the word out of it: version 1 is left 'superseded' holding the word, version 2 does not hold it
  const edited: unknown[] = [];
  for (const [id] of lessons as Array<[string]>) {
    const kept = await api('POST', '/api/memory/action', { action: 'approve', id, version: 1 });
    expect(kept.status, `setup: the owner keeps the lesson ${JSON.stringify(kept.body)}`).toBe(200);
    const current = Number(read('SELECT max(version) AS v FROM memory_records WHERE id=?', id)[0]!.v);
    const fixed = await api('POST', '/api/memory/action', { action: 'correct', id, version: current, text: 'Project closed: the harbour review ended.' });
    edited.push([current, fixed.status, fixed.body?.record?.version ?? null]);
  }
  const channel = await api('POST', '/api/groups', { name: 'Shared delivery notes', memberIds: members.map(member => member.id),
    setup: { bulletin: '', defaultResponder: { kind: 'member', botId: other.id } } });
  expect(channel.status).toBe(201);
  const sharedGroup = channel.body.group as { id: string; threadId: string };
  const mainLine = `The shared delivery gate is ${word}.`;
  expect((await api('POST', `/api/groups/${sharedGroup.id}/messages`, { threadId: sharedGroup.threadId, text: mainLine })).status).toBe(202);
  await idle();
  const topic = await api('POST', `/api/groups/${sharedGroup.id}/tasks`, { title: 'Delivery check' });
  expect(topic.status).toBe(201);
  const topicThread: string = topic.body.task.threadId;
  const topicLine = `The delivery check also uses ${word}.`;
  expect((await api('POST', `/api/groups/${sharedGroup.id}/messages`, { threadId: topicThread, text: topicLine })).status).toBe(202);
  await idle();
  const sharedThreads = [sharedGroup.threadId, topicThread];
  const groupSources = () => sharedThreads.map(thread => Number(read(`SELECT COUNT(DISTINCT r.id) AS n
    FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version
    JOIN memory_sources s ON s.id=e.source_id WHERE s.thread_id=? AND instr(lower(r.text), ?)>0`, thread, word)[0]!.n));
  await expect.poll(() => groupSources().map(n => n > 0), { timeout: 30_000 }).toEqual([true, true]);
  const sharedBefore = groupSources();
  /** Versions of old-store records holding the word in `botId`'s own bot scope (by state), and in the project room's scopes (shared). */
  const held = (botId: string) => {
    const rows = read(`SELECT r.state AS state FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE instr(lower(r.text), ?)>0
      AND s.kind='bot' AND (s.owner_key=? OR s.owner_key LIKE ? || '#%')`, word, botId, botId);
    return { live: rows.filter(row => row.state === 'active' || row.state === 'candidate').length, old: rows.filter(row => row.state === 'superseded').length, all: rows.length };
  };
  const shared = () => Number(read(`SELECT COUNT(*) AS n FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE instr(lower(r.text), ?)>0 AND s.kind<>'bot'`, word)[0]!.n);
  const byKind = () => read(`SELECT s.kind AS kind,r.kind AS rkind,r.state AS state,COUNT(*) AS n FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE instr(lower(r.text), ?)>0 GROUP BY 1,2,3`, word).map(row => ({ ...row }));
  const before = { mine: held(mine.id), other: held(other.id), shared: shared() };
  console.info('W-BOTOLD-D before', JSON.stringify({ edited, before, byKind: byKind() }));
  // 1.0.26 starts on this data folder with the memory core on; then the lead's own forget of the word, in the owner's turn in its direct chat
  await fixture.stop();
  try { writeFileSync(join(fixture.info.dataDir, 'memcore-switch-on'), ''); } finally { await fixture.restart(); }
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  // the core's notes the first core start brought over, counted before the forget: the room's records carry no bot, so the bring-over keeps them
  // unplaced as 'legacy:room' (legacy-v14.ts bringOverLegacyV14 UNPLACED_BOT); only that place counts as the room's, not any other unplaced one
  const notesHolding = () => {
    const rows = readCore('SELECT bot, place FROM notes WHERE instr(lower(text), ?)>0', word);
    return { mine: rows.filter(row => row.bot === mine.id || row.place === `direct:${mine.id}`).length, room: rows.filter(row => row.place === 'legacy:room').length };
  };
  const notesBefore = notesHolding();
  expect(notesBefore.room, 'setup: the core holds the shared room\'s note with the word before the forget').toBeGreaterThan(0);
  const count = results().length;
  expect((await api('POST', `/api/bots/${mine.id}/messages`, { threadId: mine.threadId, text: 'Please forget the word.' })).status, 'setup: the owner\'s forget line').toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(count + 1);
  await idle();
  const forgot = results()[count]!;
  const after = { mine: held(mine.id).all, other: held(other.id).all, shared: shared() };
  console.info('W-BOTOLD-D after', JSON.stringify({ forgot, after, byKind: byKind() }));
  expect({ edited: edited.map(row => (row as unknown[])[2]), before: [before.mine, before.other].map(h => h.live === 0 && h.old === 1), shared: before.shared > 0 },
    "setup: each member's superseded lesson and the shared project room hold the word")
    .toEqual({ edited: [2, 2], before: [true, true], shared: true });
  expect([forgot.kind, forgot.status, forgot.result?.stopped], "TURNKEEP (:36240 item 3): the lead's Forget succeeds without stopping the owner")
    .toEqual(['forget', 200, []]);
  expect(groupSources(), 'a bot Forget preserves the ordinary channel and its separate topic').toEqual(sharedBefore);
  expect(after, "W-BOTOLD-D: the bot's own forget leaves no version of its own close lesson holding the word; the other member's superseded lesson and the shared project room keep every one")
    .toEqual({ mine: 0, other: before.other.all, shared: before.shared });
  // and a restart after the forget brings none of it back. On that start 1.0.26 purges the old store (the rollback copy: legacy-v14.ts
  // LEGACY_V14_CONTENT_TABLES), so it is empty for every scope by design; what is left is the core's notes the first core start brought over
  // (counted before the forget, above): none the lead reaches holds the word, and the shared room's note still does (the lead's forget did not reach the room)
  await fixture.stop();
  await fixture.restart();
  expect({ oldStore: Number(read('SELECT COUNT(*) AS n FROM memory_records')[0]!.n), notes: notesHolding() }, 'W-BOTOLD-D after a restart: the old store is purged and no core note the lead reaches holds the word; the room note keeps it')
    .toEqual({ oldStore: 0, notes: { mine: 0, room: notesBefore.room } });
  for (const text of [mainLine, topicLine]) {
    expect(readCore("SELECT text FROM notes WHERE text=? AND place='legacy:room'", text)).toHaveLength(1);
  }
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  const ownerForgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-shared-forget` });
  expect(ownerForgot.status).toBe(200);
  expect(notesHolding().room, 'the owner Forget reaches both shared threads').toBe(0);
  for (const [index, thread] of sharedThreads.entries()) {
    const chat = await api('GET', `/api/threads/${thread}/messages?limit=50`);
    expect(chat.status).toBe(200);
    expect(chat.body.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: [mainLine, topicLine][index] })]));
  }
}, 240000);
