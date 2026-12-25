// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A room with a note the owner pinned in Settings > Memory: everyone who may write in that room gets an answer. Real server, real companion
// door, scripted engine that records what it was handed.
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { createProxyHandler } from '../companion/src/proxy.ts';
import { raiseLevel } from './testing/raise-level.ts';

const NOTE = 'GANNET5518', SPOKEN = 'MARLIN3307', DEMO = 'Bearer demo-device', LOG = 'room-pins.jsonl';
let fixture: VerificationServer, door: Server, doorUrl = '';
let desktop: Record<string, string>;
type Sender = 'owner' | 'demo' | 'bare';
async function call(sender: Sender, method: string, path: string, body?: unknown) {
  const headers = sender === 'owner' ? desktop : sender === 'demo' ? { authorization: DEMO } : { 'x-murage-companion': '1', 'x-murage-door-token': String(process.env.MURAGE_TEST_DOOR_TOKEN) };
  const response = await fetch((sender === 'demo' ? doorUrl : fixture.info.url) + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const records = (): Array<{ tag: string | null; request: string }> => { const file = join(fixture.info.dataDir, LOG); return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; };
const read = <T>(query: string, ...args: string[]): T[] => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(query).all(...args) as T[]; } finally { db.close(); } };

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `rpFs.appendFileSync(rpPath.join(process.env.MURAGE_DATA_DIR, '${LOG}'), JSON.stringify({ tag: /.*ASK \\[(\\w+)\\]/s.exec(String(turn.text ?? ''))?.[1] ?? null,
      request: JSON.stringify({ system: turn.system ?? null, memoryContext: turn.memoryContext ?? null, text: turn.text ?? null, prompt: turn.prompt ?? null, transcript: turn.transcript ?? null }) }) + '\\n');
    emit({ type: 'item.completed', itemType: 'assistant_text', origin: 'engine', text: 'noted', threadId: turn.threadId, turnId });
    active.delete(turn.threadId);
    emit({ type: 'turn.completed', ok: true, threadId: turn.threadId, turnId }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as rpFs from 'node:fs'; import * as rpPath from 'node:path';\\n" + fs.readFileSync(new URL(url), 'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replaceAll(${JSON.stringify(anchor)}, ${JSON.stringify(replacement)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.instances.recorder = { driver: 'fakeLateTerminal' };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  door = createServer(createProxyHandler({ harnessPort: Number(new URL(fixture.info.url).port), companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN), redeem: () => ({ error: 'unused' }), serverName: () => 'Fixture',
    authenticate: given => given === DEMO.slice(7) ? { id: 'demo-phone', cloudDesktopAccess: false, demo: true } : null } as Parameters<typeof createProxyHandler>[0]));
  await new Promise<void>(done => door.listen(0, '127.0.0.1', done));
  doorUrl = `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
}, 180_000);
afterAll(async () => { door?.closeAllConnections(); door?.close(); await fixture?.close(); });

it('a room with a pinned note answers everyone who writes there', async () => {
  const asOwner = (method: string, path: string, body?: unknown) => call('owner', method, path, body);
  const bot = (await asOwner('POST', '/api/bots', { name: 'Alpha', modelSelection: { instanceId: 'recorder', model: 'late-1' } })).body.bot as { id: string };
  expect((await raiseLevel(asOwner, bot.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const made = await asOwner('POST', '/api/projects', { clientId: 'room-pins-fixture-01', purpose: 'Main room', mode: 'chat', members: [bot.id], leadBotId: bot.id });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const group = made.body.group as { id: string; threadId: string };
  const thread = async (title: string) => { const task = await asOwner('POST', `/api/groups/${group.id}/tasks`, { title }); expect(task.status).toBe(201); return task.body.task.threadId as string; };
  const idle = async () => { const all = (await asOwner('GET', '/api/bots?messages=0')).body; return !all.bots.some((b: any) => b.busy) && !(all.groups ?? []).some((g: any) => g.working || g.busyBotId); };
  /** One line to the end of its turn: what the engine was handed (none: no turn started) and the lines the room shows, less the fixture
   * engine's own notice about its missing web tool. */
  const say = async (sender: Sender, threadId: string, tag: string, words: string) => {
    const lines = () => read<{ json: string }>("SELECT json FROM messages WHERE thread_id=? AND role!='user' ORDER BY rowid", threadId).map(row => JSON.parse(row.json));
    const before = lines().length, sent = await call(sender, 'POST', `/api/groups/${group.id}/messages`, { threadId, text: `ASK [${tag}] ${words}` });
    expect(sent.status, `${tag} ${JSON.stringify(sent.body)}`).toBe(202);
    await expect.poll(async () => lines().length > before && await idle(), { timeout: 60_000 }).toBe(true);
    const added = lines().slice(before);
    return { given: records().filter(row => row.tag === tag).map(row => row.request), shown: added.filter(line => !String(line.tool?.name ?? '').endsWith(':fakeLateTerminal')).map(line => String(line.text ?? line.tool?.name)) };
  };
  await say('owner', group.threadId, 'first', 'Alpha, hello.');
  let scope = '';
  await expect.poll(() => (scope = read<{ id: string }>("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?", group.id)[0]?.id ?? ''), { timeout: 30_000 }).not.toBe('');
  const pin = async (record: { id: string; version: number }) => { const answer = await asOwner('POST', '/api/memory/action', { action: 'pin', id: record.id, version: record.version, pinned: true }); expect(answer.status, JSON.stringify(answer.body)).toBe(200); };
  const kept = await asOwner('POST', '/api/memory/action', { action: 'remember', actionId: 'room-pins-0001', scopeId: scope, text: `The harbour is ${NOTE}.` });
  expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  await pin(kept.body.record);
  const b = await thread('Shared thread');
  const own = await say('owner', b, 'ownerask', 'Alpha, where is the harbour?');
  expect(own.given.map(request => request.includes(NOTE)), 'control: the owner gets the pinned note').toEqual([true]);
  for (const sender of ['demo', 'bare'] as const) {
    const answer = await say(sender, await thread(`Thread of ${sender}`), `${sender}ask`, 'Alpha, where is the harbour?');
    // answered as any other line there: one turn, one reply, no line about memory, and nothing it may not read
    expect.soft({ sender, turns: answer.given.length, note: answer.given.some(request => request.includes(NOTE)), shown: answer.shown }).toEqual({ sender, turns: 1, note: false, shown: ['noted'] });
  }
  expect((await say('owner', b, 'ownerlast', 'Alpha, and the harbour once more?')).given.map(request => request.includes(NOTE)), 'the owner still gets it').toEqual([true]);
  // a pinned note that rests on that thread alone is still handed to whoever writes there
  const c = await thread('Own thread');
  await say('demo', c, 'demosays', `Note for later: my lantern code is ${SPOKEN}.`);
  const ofThread = read<{ id: string; version: number }>("SELECT DISTINCT r.id,r.version FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version JOIN memory_sources s ON s.id=e.source_id WHERE r.state='active' AND s.thread_id=? AND r.text LIKE ?", c, `%${SPOKEN}%`);
  expect(ofThread.length, 'setup: that line was kept').toBeGreaterThan(0);
  await pin(ofThread[0]!);
  const again = await say('demo', c, 'demoagain', 'Alpha, what did I say?');
  expect(again.given.length).toBe(1);
  const remembered = Object.values<string | null>(JSON.parse(again.given[0]!)).join('\n').split('\n').filter(line => line.includes('pinned by the owner'));
  expect(remembered, 'the pinned line is in what the bot remembers').toEqual([expect.stringContaining(SPOKEN)]);
}, 300_000);
