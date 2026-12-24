// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness and the core-on refusal in server/memory/settings.ts (remember with a scopeId while the 1.0.25 memory core is
// switched on) = q1026-proj-ui (merge of the P16 save into the core path); the P16 save itself = q1026-l3memcore; the core = its lanes;
// rulings = MAIN (MAIN-RULING :19952, ledger rows P05/P16).
//
// P05-C1 with the memory core switched on, the owner's remember goes to the core, which keeps every owner line in one place and has no
// project. Add a memory in a project (remember with the project's scopeId) is then refused 403 with nothing written, never kept as a
// general owner note. A plain remember (no scopeId) still lands in the core, so the switch is really on.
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
function rows(sql: string, ...args: string[]): Array<Record<string, unknown>> {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=10000'); return db.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { db.close(); }
}
const notes = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Array<{ text: string }>;
const remember = (text: string, scopeId?: string) =>
  api('POST', '/api/memory/action', { action: 'remember', actionId: 'p05-core-' + randomUUID(), text, ...(scopeId === undefined ? {} : { scopeId }) });

posixOnly('P05 Add with the memory core switched on', () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: '1' }, undefined, { instrumentationSource: `process.env.MURAGE_MEMCORE = '1';` });
    const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
    headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it('P05-C1 a project Add is refused with nothing written; a plain remember still lands in the core', { timeout: 120_000 }, async () => {
    expect((await api('GET', '/api/memory/status')).body.mode, 'setup: memory is on').toBe('active');
    const model = (await api('GET', '/api/instances')).body.instances.find((engine: any) => engine.instanceId === 'verification').models.options[0].id;
    const bot = await api('POST', '/api/bots', { name: 'Fixture member', modelSelection: { instanceId: 'verification', model } });
    expect(bot.status, 'setup: bot made').toBe(201);
    const made = await api('POST', '/api/projects', { clientId: `fixture-p05-core-${randomUUID().slice(0, 8)}`, purpose: 'Fixture core project', mode: 'chat', members: [bot.body.bot.id], leadBotId: bot.body.bot.id });
    expect(made.status, `setup: project made: ${JSON.stringify(made.body)}`).toBe(200);
    let room: string | undefined;
    await expect.poll(() => (room = rows("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?", made.body.group.id)[0]?.id as string | undefined), { timeout: 30_000, message: 'setup: the project has its room scope' }).toBeTruthy();
    const plainText = 'Fixture plain line kept in the core.';
    expect((await remember(plainText)).status, 'setup: the core keeps a plain remember').toBe(200);
    expect((await notes()).some(note => note.text === plainText), 'setup: the core is switched on').toBe(true);
    const text = 'The venue deposit is due on the 9th.';
    const added = await remember(text, room);
    // one comparison: the answer, the core's notes and the old store, all read first
    expect({ status: added.status, inCore: (await notes()).some(note => note.text === text), inRecords: rows('SELECT scope_id FROM memory_records WHERE text=?', text).length }, JSON.stringify(added.body))
      .toEqual({ status: 403, inCore: false, inRecords: 0 });
  });
});
