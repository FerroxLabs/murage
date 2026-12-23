// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses and the scoped owner save (server/memory/settings.ts liveProjectRoom, server/memory/authority.ts rememberMemory) =
// q1026-l3memcore; the Add box that calls it = q1026-proj-ui; the design = DESIGN-PROJECTS-1026-r4.md 6.3; ruling = MAIN (MAIN-RULING :19952,
// ledger row P16).
//
// Add a memory in a project (P16): the owner action remember (POST /api/memory/action) takes ONE optional scopeId. It is accepted only for
// the room scope of a live project whose chat is the owner's; the scope is part of the action's receipt, so one action id never lands an
// item in two places; anything else is refused with nothing written. Every row runs on a started server through the real routes (projects
// made with POST /api/projects, closed with POST /api/groups/:id/project/close); the data folder is read only to find a project's room
// scope id and to count what was written.
// P16-W1 a live project: the item is in the project's room scope, the project's list shows it, and the owner's preferences do not.
// P16-W2 the receipt: the same action id again in the same project answers the same item; with another project's scope, or with no
//        scope, it is refused and writes nothing there.
// P16-W3 refused with nothing written: a closed project, a room that is not a project, the owner's preferences scope, a bot's scope and
//        an unknown id.
// P16-W5 an action kept while the project was live, sent again after the project closed: refused (not answered as accepted), still one
//        item (ASTRA r20 pass 1 High, authority.ts: the live check runs before the receipt replay).
// P16-W4 refused with nothing written: a project whose chat is bound to a channel person (not the owner's audience).
// Before (ae335f62a4): remember is .strict() with no scopeId, so every scoped call is refused at the schema (400) and nothing can be added
// to a project. W2, W3 and W5 take every answer first and assert one outcome, so base reaches the receipt, refusal and replay rows too.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

const posixOnly = describe.skipIf(process.platform === 'win32');
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function login() {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
function rows(sql: string, ...args: Array<string | number>): Array<Record<string, unknown>> {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=10000'); return db.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { db.close(); }
}
const scopeOf = (kind: string, owner: string) => rows('SELECT id FROM memory_scopes WHERE kind=? AND owner_key=?', kind, owner)[0]?.id as string | undefined;
/** Every record anywhere with these words (any scope, any state). */
const written = (text: string) => rows('SELECT scope_id FROM memory_records WHERE text=?', text).map(row => String(row.scope_id));
const preferences = () => scopeOf('preferences', 'person:workspace-owner') ?? 'no-preferences-scope';
let botId: string;
async function project(name: string): Promise<{ id: string; threadId: string; room: string }> {
  const made = await api('POST', '/api/projects', { clientId: `fixture-p16-${name}-${randomUUID().slice(0, 8)}`, purpose: `Fixture project ${name}`, mode: 'chat', members: [botId], leadBotId: botId });
  expect(made.status, `setup: project made: ${JSON.stringify(made.body)}`).toBe(200);
  const group = made.body.group as { id: string; threadId: string };
  let room: string | undefined;
  await expect.poll(() => (room = scopeOf('room', group.id)), { timeout: 30_000, message: 'setup: the roster gave the project its room scope' }).toBeTruthy();
  return { ...group, room: room! };
}
const remember = (text: string, scopeId?: string, actionId = 'p16-' + randomUUID()) =>
  api('POST', '/api/memory/action', { action: 'remember', actionId, text, ...(scopeId === undefined ? {} : { scopeId }) });

posixOnly('P16: Add a memory in a project (remember with one optional scopeId)', () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env);
    await login();
    expect((await api('GET', '/api/memory/status')).body.mode, 'setup: memory is on').toBe('active');
    const model = (await api('GET', '/api/instances')).body.instances.find((engine: any) => engine.instanceId === 'verification').models.options[0].id;
    const bot = await api('POST', '/api/bots', { name: 'Fixture member', modelSelection: { instanceId: 'verification', model } });
    expect(bot.status, 'setup: bot made').toBe(201);
    botId = bot.body.bot.id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it('P16-W1 a live project: the item is in its room scope and its list, not in the preferences', { timeout: 120_000 }, async () => {
    const live = await project('live');
    const text = 'The launch review moved to the 14th, in the north room.';
    const kept = await remember(text, live.room);
    expect(kept.status, `remember with the project's scope: ${JSON.stringify(kept.body)}`).toBe(200);
    expect(kept.body.record).toMatchObject({ scopeId: live.room, text, assertion: 'owner-statement', state: 'active' });
    expect(written(text), 'one item, in the project only').toEqual([live.room]);
    const list = await api('POST', '/api/memory/action', { action: 'list', scopeId: live.room });
    expect(list.status).toBe(200);
    expect((list.body.records as Array<{ text: string }>).map(record => record.text)).toContain(text);
  });

  it('P16-W2 the receipt: one action id never lands an item in two places', { timeout: 120_000 }, async () => {
    const first = await project('receipt-a'), second = await project('receipt-b');
    const text = 'Invoices for the fair go to the blue folder.', actionId = 'p16-receipt-' + randomUUID();
    // every answer taken first, then one comparison: the receipt rows are reached even where the first save is refused (base: 400)
    const kept = await remember(text, first.room, actionId);
    const again = await remember(text, first.room, actionId);
    const elsewhere = await remember(text, second.room, actionId);
    const unscoped = await remember(text, undefined, actionId);
    const answers = JSON.stringify({ kept: kept.body, again: again.body, elsewhere: elsewhere.body, unscoped: unscoped.body });
    expect({
      kept: kept.status, again: again.status,
      sameItem: kept.body?.record?.id !== undefined && again.body?.record?.id === kept.body?.record?.id,
      elsewhere: elsewhere.status, unscoped: unscoped.status, written: written(text),
    }, answers).toEqual({ kept: 200, again: 200, sameItem: true, elsewhere: 409, unscoped: 409, written: [first.room] });
  });

  it('P16-W3 refused with nothing written: closed project, a room that is not a project, preferences, a bot scope, an unknown id', { timeout: 180_000 }, async () => {
    const closed = await project('closed');
    const close = await api('POST', `/api/groups/${closed.id}/project/close`, {});
    expect(close.status, `setup: project close started: ${JSON.stringify(close.body)}`).toBe(200);
    // the close finishes in the background (resumeProjectCloses): the row is about a project that IS closed
    await expect.poll(() => rows('SELECT closed_at FROM project_settings WHERE group_id=?', closed.id)[0]?.closed_at ?? null, { timeout: 60_000, message: 'setup: the project is closed' }).not.toBeNull();
    const plain = await api('POST', '/api/groups', { name: 'Fixture plain room', memberIds: [botId], setup: { bulletin: '', defaultResponder: { kind: 'member', botId } } });
    expect(plain.status, `setup: plain room made: ${JSON.stringify(plain.body)}`).toBe(201);
    let plainRoom: string | undefined;
    await expect.poll(() => (plainRoom = scopeOf('room', plain.body.group.id)), { timeout: 30_000 }).toBeTruthy();
    await remember('Fixture line that makes the preferences scope.');
    let botScope: string | undefined;
    await expect.poll(() => (botScope = scopeOf('bot', botId)), { timeout: 30_000 }).toBeTruthy();
    const cases: Array<[string, string]> = [['closed project', closed.room], ['room that is not a project', plainRoom!], ['owner preferences', preferences()], ['bot scope', botScope!], ['unknown id', randomUUID()]];
    // every case answered first, then one comparison: a mutant that lets two cases through shows both
    const outcomes: Array<{ label: string; status: number; written: string[] }> = [];
    for (const [label, scopeId] of cases) {
      const text = `Fixture refused line for the ${label}.`;
      outcomes.push({ label, status: (await remember(text, scopeId)).status, written: written(text) });
    }
    expect(outcomes).toEqual(cases.map(([label]) => ({ label, status: 403, written: [] })));
  });

  it('P16-W5 the same kept action after the project closed is refused, not answered as accepted', { timeout: 120_000 }, async () => {
    const closing = await project('replay-after-close');
    const text = 'The stand opens at nine on both fair days.', actionId = 'p16-replay-' + randomUUID();
    const kept = await remember(text, closing.room, actionId);
    const keptWritten = written(text);
    expect((await api('POST', `/api/groups/${closing.id}/project/close`, {})).status, 'setup: project close started').toBe(200);
    await expect.poll(() => rows('SELECT closed_at FROM project_settings WHERE group_id=?', closing.id)[0]?.closed_at ?? null, { timeout: 60_000, message: 'setup: the project is closed' }).not.toBeNull();
    const replay = await remember(text, closing.room, actionId);
    // one comparison: the kept save and the replay after the close are both reached on base (base: 400 twice, nothing written)
    expect({ kept: kept.status, keptWritten, replay: replay.status, written: written(text) }, JSON.stringify({ kept: kept.body, replay: replay.body }))
      .toEqual({ kept: 200, keptWritten: [closing.room], replay: 403, written: [closing.room] });
  });

  it('P16-W4 refused with nothing written: a project whose chat is a channel person\'s', { timeout: 180_000 }, async () => {
    const bound = await project('channel-person');
    // fixture state: the project's chat bound to a channel person, as a channel binding records it (human-principals.ts bindHumanThread)
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
    try {
      const conversation = db.prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(bound.threadId)?.id;
      expect(conversation, 'setup: the chat has its conversation scope').toBeTruthy();
      db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'human-thread',?,1,'granted',?)").run('human-thread:' + bound.threadId, String(conversation), bound.threadId, JSON.stringify({ personId: 'person-fixture', bindingId: 'binding-fixture', revision: 1 }));
    } finally { db.close(); }
    await fixture.restart();
    await login();
    const text = 'Fixture line for a channel person\'s project.';
    const refused = await remember(text, bound.room);
    expect({ status: refused.status, written: written(text) }, JSON.stringify(refused.body)).toEqual({ status: 403, written: [] });
  });
});
