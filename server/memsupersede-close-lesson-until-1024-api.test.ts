// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// PEERS 6 (q1024-memsupersede): the project-close lesson keeps the `until` the bot gave it, through the booted HTTP path: the owner's
// goal sign-off (PATCH /api/groups/<id>/project/goals/<goal>, 1.0.26 P04: Archive has no lesson) queues the lead's lesson turn, the engine's turn calls /api/internal/memory/save with `until`
// (as the bot's memory_save tool does), the internal route resolves the executing close-lesson request from the turn generation and
// the lesson save writes valid_to. A build without `until` refuses the field; the engine then saves the same words with no end date
// (what a bot on such a build does). The fake engine is the one of memsupersede-until-1024-api. Owner: q1024-memsupersede.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
const read = (sql: string, ...args: string[]) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as Array<Record<string, any>>; } finally { db.close(); }
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // The lesson turn (the goal sign-off's lesson prompt) saves those words with the plan's `until`, citing them;
  // every other turn (the close summary, any wake) only answers. A 400 for the field itself is answered by saving without it.
  const replacement = `void (async () => {
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-results.jsonl');
    if (String(turn.text).includes('what you learned from the signed-off goal')) {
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
    cfg.instances.memsupersede = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('W-UNTIL-CLOSE-LESSON-HTTP the lead\'s close lesson saved with `until` through the owner\'s goal sign-off keeps its end on the record (1.0.26: Archive runs no lesson)', async () => {
  const created = await api('POST', '/api/bots', { name: 'Memsupersede close lead', modelSelection: { instanceId: 'memsupersede', model: 'late-1' } });
  expect(created.status, 'setup: the lead').toBe(201);
  const leadId = String(created.body.bot.id);
  expect((await raiseLevel(api, leadId, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status, 'setup: the lead\'s level').toBe(200);
  const project = await api('POST', '/api/projects', { clientId: 'memsupersede-close', purpose: 'Fixture launch review', mode: 'chat', members: [leadId], leadBotId: leadId });
  expect(project.status, `setup: the project ${JSON.stringify(project.body)}`).toBe(200);
  // the owner's line in the project room is the lesson's evidence (a save cites words of its own conversation)
  const quote = 'The fixture launch review ends with the beta.';
  const threadId = String(project.body.group.threadId);
  expect((await api('POST', '/api/groups/memsupersede-close/messages', { text: quote })).status, 'setup: the owner\'s line').toBeLessThan(300);
  await expect.poll(async () => ((await api('GET', `/api/threads/${threadId}/messages?limit=50`)).body?.messages ?? []).some((message: any) => message.text === 'Project summary: done.'), { timeout: 60000, interval: 250 }).toBe(true);
  await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === leadId)?.busy === true, { timeout: 30000 }).toBe(false);
  const until = Date.now() + 3 * 86_400_000;
  plan({ words: `Project closed: what I learned: ${quote}`, quote, until: new Date(until).toISOString() });
  // P04 (MAIN-RULING :22887 term 5): Archive runs no lesson turn in 1.0.26; the lesson is the goal sign-off's, through the owner's PATCH.
  const goal = await api('POST', '/api/groups/memsupersede-close/project/goals', { title: 'Fixture launch review' });
  expect(goal.status, `setup: the goal ${JSON.stringify(goal.body)}`).toBeLessThan(300);
  { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); try { db.prepare("UPDATE project_goals SET state='awaiting_signoff' WHERE id=?").run(String(goal.body.goal.id)); } finally { db.close(); } }
  const ready = (await api('GET', '/api/groups/memsupersede-close/project')).body.goal;
  const closed = await api('PATCH', `/api/groups/memsupersede-close/project/goals/${ready.id}`, { action: 'sign_off', expectedRevision: ready.revision });
  expect(closed.status, `setup: the sign-off ${JSON.stringify(closed.body)}`).toBe(200);
  await expect.poll(() => results().length, { timeout: 90000, interval: 250 }).toBeGreaterThan(0);
  const saved = results()[0]!;
  expect(saved, `setup: the lesson turn saved ${JSON.stringify(saved)}`).toMatchObject({ kind: 'save', status: 200 });
  const lesson = read("SELECT admission_key FROM room_requests WHERE group_id='memsupersede-close' AND admission_key LIKE 'goal-close-lesson:%'");
  expect(lesson.length, 'setup: the sign-off queued one lesson turn').toBe(1);
  const id = String(saved.result.candidateId);
  // the lesson writer (saveProjectCloseLesson) puts room evidence into the lead's OWN bot scope as a waiting candidate; an ordinary
  // grounded save from the room turn would land in the room's scope
  expect(read('SELECT r.state,s.kind,s.owner_key FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.id=? AND r.version=1', id).map(row => ({ ...row })),
    'the booted save ran through the close-lesson writer (executingRequestId reached the route)').toEqual([{ state: 'candidate', kind: 'bot', owner_key: leadId }]);
  const rows = read('SELECT version,state,valid_to FROM memory_records WHERE id=? ORDER BY version', id).map(row => ({ version: Number(row.version), validTo: row.valid_to === null ? null : Number(row.valid_to) }));
  expect(rows, `the lesson record (untilRefused=${saved.untilRefused})`).toEqual([{ version: 1, validTo: until }]);
}, 150000);
