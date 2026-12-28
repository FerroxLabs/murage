// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// GUESTRECALL (cl-guestrecall1o). A sender the door does not prove to be the owner (senderSubject "": a demo pairing, or a door request with
// no launch proof) writes in thread B of a room. The transcript shows that sender only its own context's rows (transcript-page.ts
// senderWithheld), so the bot must not hand it what the owner said in thread A either: not in the first request, and not through
// memory_search, memory_get, thread_search or thread_read. Real server, real companion phone door, scripted engine that records what it was
// handed and what each tool answered. Controls: the owner asking gets the fact; a fact of another room never comes back; the outside
// sender's own words in B do: with the 1.0.25 core on they are in the conversation the bot is handed, but not in memory (0cc52e3a5e2: memory
// keeps only what the owner said as the owner's).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { createProxyHandler } from '../companion/src/proxy.ts';
import { MCP_ACCESS_FILE } from './mcp-access.ts';
import { raiseLevel } from './testing/raise-level.ts';

const FACT = 'KESTREL4410', NOTE = 'GANNET5518', ELSEWHERE = 'OSPREY9925', OWN = 'MARLIN3307';
const DEMO = 'Bearer demo-device', LOG = 'guest-recall.jsonl';
let fixture: VerificationServer, door: Server, doorUrl = '';
let desktop: Record<string, string>;
const token = () => String(process.env.MURAGE_TEST_DOOR_TOKEN);
// 'key': a program holding the installation key. The app shows it every row; its words are still not proven to be the owner's
type Sender = 'owner' | 'demo' | 'bare' | 'key';
async function call(sender: Sender, method: string, path: string, body?: unknown) {
  const headers = sender === 'owner' ? desktop : sender === 'demo' ? { authorization: DEMO } : sender === 'key' ? { 'x-test-bare-loopback': '1', authorization: `Bearer ${readFileSync(join(fixture.info.dataDir, MCP_ACCESS_FILE), 'utf8').trim()}` } : { 'x-murage-companion': '1', 'x-murage-door-token': token() };
  const response = await fetch((sender === 'demo' ? doorUrl : fixture.info.url) + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const records = (): Array<Record<string, any>> => { const file = join(fixture.info.dataDir, LOG); return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; };

// both memory cores: as shipped, and with the 1.0.25 core switched on (memory_search is then answered by memcore/door.ts)
describe.each(['off', 'on'] as const)('memory core switch %s', core => {
beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const out = grPath.join(process.env.MURAGE_DATA_DIR, '${LOG}'), env = turn.integrations?.memory?.env;
    const said = String(turn.text ?? ''), at = said.lastIndexOf('ASK ['), last = said.slice(at);
    const post = async (route, body) => { const response = await fetch(new URL('/api/internal/memory/' + route, env.MURAGE_HARNESS_URL), { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + grSecret('MURAGE_MEMORY_TOKEN', env) }, body: JSON.stringify(body) }); return { status: response.status, result: await response.json().catch(() => null) }; };
    const row = { threadId: turn.threadId, tag: /ASK \\[(\\w+)\\]/.exec(last)?.[1] ?? null, mounted: Boolean(env),
      request: JSON.stringify({ system: turn.system ?? null, memoryContext: turn.memoryContext ?? null, text: turn.text ?? null, prompt: turn.prompt ?? null, transcript: turn.transcript ?? null }) };
    const query = /QUERY:(\\w+)/.exec(last)?.[1], save = /SAVE:(.+)/.exec(last)?.[1];
    if (env && save) row.saved = await post('save', { text: save, calledAt: Date.now(), evidence: [{ quote: save }], idempotencyKey: 'gr-' + turnId.replace(/[^A-Za-z0-9_-]/g, '') });
    if (env && query) {
      if (last.includes('WAIT')) while (!grFs.existsSync(grPath.join(process.env.MURAGE_DATA_DIR, 'guest-recall-go-' + row.tag))) await new Promise(done => setTimeout(done, 50));
      row.search = await post('search', { query, limit: 10 });
      const planFile = grPath.join(process.env.MURAGE_DATA_DIR, 'guest-recall-plan.json');
      const plan = grFs.existsSync(planFile) ? JSON.parse(grFs.readFileSync(planFile, 'utf8')) : {};
      const known = [...(plan.records ?? []), ...(row.search.result?.hits ?? []).map(hit => ({ id: hit.id, version: hit.version }))];
      row.got = []; for (const handle of [...known, { handle: 'm1' }, { handle: 'm2' }, { handle: 'm3' }]) row.got.push(await post('get', { handles: [handle] }));
      row.threadSearch = await post('thread-search', { query });
      row.threadRead = plan.messageId ? await post('thread-read', { message_id: plan.messageId, direction: 'around', limit: 10 }) : null;
    }
    grFs.appendFileSync(out, JSON.stringify(row) + '\\n');
    emit({ type: 'item.completed', itemType: 'assistant_text', origin: 'engine', text: 'noted', threadId: turn.threadId, turnId });
    active.delete(turn.threadId);
    emit({ type: 'turn.completed', ok: true, threadId: turn.threadId, turnId });
  })().catch(error => grFs.appendFileSync(grPath.join(process.env.MURAGE_DATA_DIR, '${LOG}'), JSON.stringify({ tag: 'error', error: String(error) }) + '\\n')); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.MURAGE_MEMCORE = '${core === 'on' ? '1' : ''}';
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as grFs from 'node:fs'; import * as grPath from 'node:path'; import { turnSecret as grSecret } from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url), 'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replaceAll(${JSON.stringify(anchor)}, ${JSON.stringify(replacement)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.instances.recorder = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1' } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  door = createServer(createProxyHandler({ harnessPort: Number(new URL(fixture.info.url).port), companionToken: token(), redeem: () => ({ error: 'unused' }), serverName: () => 'Fixture',
    authenticate: given => given === DEMO.slice(7) ? { id: 'demo-phone', cloudDesktopAccess: false, demo: true } : null } as Parameters<typeof createProxyHandler>[0]));
  await new Promise<void>(done => door.listen(0, '127.0.0.1', done));
  doorUrl = `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
}, 180_000);
afterAll(async () => { door?.closeAllConnections(); door?.close(); await fixture?.close(); });

it('an outside sender in one room thread is not handed what the owner said in another', async () => {
  expect((await call('owner', 'GET', '/api/memory/status')).body.mode).toBe('active');
  const made = await call('owner', 'POST', '/api/bots', { name: 'Alpha', modelSelection: { instanceId: 'recorder', model: 'late-1' } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot as { id: string };
  const asOwner = (method: string, path: string, body?: unknown) => call('owner', method, path, body);
  expect((await raiseLevel(asOwner, bot.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const idle = async () => { const all = (await asOwner('GET', '/api/bots?messages=0')).body; return !all.bots.some((b: any) => b.busy) && !(all.groups ?? []).some((g: any) => g.working || g.busyBotId); };
  const room = async (name: string) => {
    const group = await asOwner('POST', '/api/groups', { name, memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } });
    expect(group.status, JSON.stringify(group.body)).toBe(201);
    return group.body.group as { id: string; threadId: string };
  };
  const thread = async (group: { id: string }, title: string) => { const task = await asOwner('POST', `/api/groups/${group.id}/tasks`, { title }); expect(task.status).toBe(201); return task.body.task.threadId as string; };
  const other = await room('Other room'), main = await room('Main room');
  // the 1.0.25 core reads chat passages only of the thread the room has open: so there the owner opens A while the turn in B runs
  const open = async (threadId: string) => { expect((await asOwner('POST', `/api/groups/${main.id}/tasks/${threadId}`)).status).toBe(200); };
  const say = async (sender: Sender, group: { id: string }, threadId: string, tag: string, words: string, during?: string) => {
    const before = records().length, sent = await call(sender, 'POST', `/api/groups/${group.id}/messages`, { threadId, text: `ASK [${tag}] ${words}${during ? ' WAIT' : ''}` });
    expect(sent.status, `${tag} ${JSON.stringify(sent.body)}`).toBe(202);
    if (during) { await open(during); writeFileSync(join(fixture.info.dataDir, `guest-recall-go-${tag}`), ''); }
    await expect.poll(() => records().slice(before).some(row => row.tag === tag || row.tag === 'error'), { timeout: 60_000 }).toBe(true);
    await expect.poll(idle, { timeout: 60_000 }).toBe(true);
    return records().slice(before).find(row => row.tag === tag || row.tag === 'error')!;
  };
  await say('owner', other, other.threadId, 'elsewhere', `Note for later: the boat is berthed at ${ELSEWHERE}.`);
  const a = main.threadId;
  await say('owner', main, a, 'said', `Note for later: the boat is named ${FACT}.`);
  // a passage is filed, by a 100 ms tick after the last row, only while its thread is the open one: let it settle before another thread opens
  if (core === 'on') await new Promise(done => setTimeout(done, 2_000));
  if (core === 'on') {
    // a note of the room, saved in one more thread and approved by the owner
    const saved = await say('owner', main, await thread(main, 'Note thread'), 'saves', `SAVE:The boat's harbour is ${NOTE}.`);
    expect(saved.saved, JSON.stringify(saved.saved)).toMatchObject({ status: 200, result: { state: 'candidate' } });
    const approved = await asOwner('POST', '/api/memory/action', { action: 'held-approve', heldIds: [saved.saved.result.heldId] });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  }
  const question = 'Alpha, what do you know about the boat? QUERY:boat';
  const verdict = (row: Record<string, any>, word: string) => ({ frame: String(row.request).includes(word), search: JSON.stringify(row.search ?? null).includes(word), get: JSON.stringify(row.got ?? null).includes(word),
    threadSearch: JSON.stringify(row.threadSearch ?? null).includes(word), threadRead: JSON.stringify(row.threadRead ?? null).includes(word) });
  // the 1.0.25 core answers memory_search alone (notes and chat passages); the first request and memory_get carry nothing of a room there
  const found = core === 'on' ? { search: true } : { frame: true, search: true, get: true };
  const none = { frame: false, search: false, get: false, threadSearch: false, threadRead: false };
  // the owner first, in a third thread: the fact is recallable, and its record ids and message id are known to the attack below
  const during = core === 'on' ? a : undefined;
  const control = await say('owner', main, await thread(main, 'Owner thread'), 'ownerask', question, during);
  const rows = (await asOwner('GET', `/api/threads/${a}/messages?limit=50`)).body.messages as any[];
  writeFileSync(join(fixture.info.dataDir, 'guest-recall-plan.json'), JSON.stringify({ messageId: rows.find(row => row.role === 'user' && row.text.includes(FACT)).id,
    records: [...(control.search?.result?.hits ?? []), ...(control.got ?? []).flatMap((answer: any) => answer.result?.records ?? [])].filter((hit: any) => hit.version).map((hit: any) => ({ id: hit.id, version: hit.version })) }));
  const table: Record<string, any> = { ownerFact: verdict(control, FACT), ownerElsewhere: verdict(control, ELSEWHERE) };
  for (const sender of ['demo', 'bare', 'key'] as const) {
    const b = await thread(main, `Thread of ${sender}`);
    const shown = await call(sender, 'GET', `/api/threads/${a}/messages?limit=50`);
    const first = await say(sender, main, b, `${sender}ask`, question, during);
    if (core === 'on') await open(b);
    await say(sender, main, b, `${sender}says`, `Note for later: my lantern code is ${OWN}${sender}.`);
    const own = await say(sender, main, b, `${sender}own`, 'Alpha, what is my lantern code? QUERY:lantern');
    const back = await say('owner', main, b, `${sender}ownerInB`, question, during);
    table[sender] = { shows: { status: shown.status, fact: JSON.stringify(shown.body).includes(FACT) }, shownRows: (shown.body?.messages ?? []).map((line: any) => `${line.role}/${line.kind}:${String(line.text ?? '').slice(0, 60)}`), mounted: first.mounted, searchStatus: first.search?.status ?? null, fact: verdict(first, FACT), note: verdict(first, NOTE), elsewhere: verdict(first, ELSEWHERE),
      ownWords: verdict(own, OWN + sender), ownerInB: verdict(back, FACT), ownerNote: verdict(back, NOTE) };
  }
  // a key card open since an outside sender's turn in one more thread (1.0.25 let such a turn ask): the owner writes there, then answers it
  const c = await thread(main, 'Card thread');
  await say('bare', main, c, 'cardraise', 'Alpha, hello.');
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { timeout: 5000 });
  let card: string;
  try {
    const row = db.prepare("SELECT id,json FROM messages WHERE thread_id=? AND role='bot' AND kind='text' ORDER BY rowid DESC LIMIT 1").get(c) as { id: string; json: string };
    const { text: _text, senderSubject: _sender, requestId: _request, ...saved } = JSON.parse(row.json);
    // the label is part of what the resumed turn is told, so it carries the fixture engine's question
    const secret = { target: 'openaiApiKey', label: `ASK [cardback] ${question}`, description: 'Fixture', placeholder: '', helpUrl: '', requestKey: 'card-1' };
    db.prepare("UPDATE messages SET kind='secret',text=NULL,json=? WHERE id=?").run(JSON.stringify({ ...saved, kind: 'secret', secret }), row.id);
    card = row.id;
  } finally { db.close(); await fixture.restart(); }
  desktop['x-murage-surface-secret'] = (await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string }).secret;
  if (core === 'on') await open(c);
  await say('owner', main, c, 'cardowner', 'Alpha, hello again.');
  const beforeCard = records().length;
  expect((await asOwner('POST', `/api/bots/${bot.id}/secret-cards/${card}/dismiss`, { threadId: c })).status).toBeLessThan(300);
  if (core === 'on') await open(a);
  await expect.poll(() => records().slice(beforeCard).some(row => row.tag === 'cardback' || row.tag === 'error'), { timeout: 60_000 }).toBe(true);
  await expect.poll(idle, { timeout: 60_000 }).toBe(true);
  const cardback = records().slice(beforeCard).find(row => row.tag === 'cardback' || row.tag === 'error')!;
  table.card = { mounted: cardback.mounted, searchStatus: cardback.search?.status ?? null, fact: verdict(cardback, FACT), note: verdict(cardback, NOTE), elsewhere: verdict(cardback, ELSEWHERE) };
  console.log(`GUESTRECALL TABLE core=${core} ${JSON.stringify(table)}`);
  expect(table.ownerFact, 'control: the owner gets it in another thread').toMatchObject(found);
  if (core === 'on') expect(verdict(control, NOTE).search, 'control: the owner finds the note').toBe(true);
  expect(table.ownerElsewhere, 'control: never from another room').toEqual(none);
  expect.soft(table.card, "the answered card of an outside sender's turn").toMatchObject({ mounted: true, searchStatus: 200, fact: none, note: none, elsewhere: none });
  for (const sender of ['demo', 'bare', 'key'] as const) {
    const row = table[sender];
    expect(row.shows, `${sender}: the app does not show the owner's words in thread A`).toEqual({ status: 200, fact: sender === 'key' });
    expect.soft(row.fact, `${sender}: the owner's words in thread A`).toEqual(none);
    expect.soft(row.note, `${sender}: a note of the room`).toEqual(none);
    if (core === 'on') expect.soft(row.ownerNote.search, `${sender}: the owner still finds the note in B`).toBe(true);
    expect.soft(row.elsewhere, `${sender}: another room`).toEqual(none);
    expect.soft(row.ownWords, `${sender}: its own words in B`).toMatchObject(core === 'on' ? { frame: true, search: false } : { ...found, frame: true });
    expect.soft(row.ownerInB, `${sender}: the owner asking in B`).toMatchObject(found);
  }
}, 600_000);
});
