// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SC06 (SWEEP-1210 configs): in a plain room the turn's prompt offers ask_bot only for the room members the server lets the
// bot ask. Each co-member is one row: what the prompt offers is compared with what the real internal ask-bot route answers.
// Owners: witness = q1026-fix-configs2; room prompt (index.ts) and reach rule (execution-audience.ts) = their files' lanes.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { withTurnSecrets } from './testing/fixture-dump.ts';

let fixture: VerificationServer, desktop: Record<string, string>;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(40000),
    headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const dumpFor = async (tag: string) => {
  for (const started = Date.now(); Date.now() - started < 30000; await new Promise(resolve => setTimeout(resolve, 100))) {
    try { const text = readFileSync(fixture.fixtureDumpPath, 'utf8'); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { systemPrompt: string | null; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
  }
  throw new Error(`no turn for ${tag}`);
};
/** Whether the room prompt offers ask_bot for this member: the old line offers every teammate, the new one names them. */
const offers = (system: string, name: string) => {
  const line = system.split('\n').find(text => text.includes('ask_bot')) ?? '';
  return line.includes("To get a teammate's input") || line.includes(`@${name}`);
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await fetch(fixture.info.url + '/api/desktop-secret').then(r => r.json() as any)).secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

it('SC06: a plain-room turn offers ask_bot for exactly the members its ask can reach', async () => {
  const bot = async (name: string, section?: string) => {
    const made = await api('POST', '/api/bots', { name, ...(section ? { section } : {}) });
    expect(made.status).toBe(201);
    return made.body.bot as { id: string; name: string };
  };
  const sales = await bot('Sales lead', 'Sales');
  // rows: a no-team member, a member of another team, a member of the same team
  const rows = [await bot('Research', undefined), await bot('Ops planner', 'Ops'), await bot('Sales helper', 'Sales')];
  const room = (await api('POST', '/api/groups', { name: 'Spring launch', memberIds: [sales.id, ...rows.map(r => r.id)],
    setup: { bulletin: '', defaultResponder: { kind: 'member', botId: sales.id } } })).body.group as { id: string; threadId: string };
  expect((await api('POST', `/api/groups/${room.id}/messages`, { text: 'Get the others views. __fixture_hold_authority__ SC06_ROOM' })).status).toBe(202);
  const turn = await dumpFor('SC06_ROOM');
  const system = turn.systemPrompt ?? '';
  expect(system).toContain('ask_bot');
  const token = Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
  const table = [];
  for (const peer of rows) {
    const asked = await api('POST', '/api/internal/ask-bot', { fromBotId: sales.id, fromThreadId: room.threadId, toBotId: peer.id, message: 'What do you think of the launch plan?' },
      { authorization: `Bearer ${token}` });
    table.push({ peer: peer.name, offered: offers(system, peer.name), askRuns: asked.status === 200 });
  }
  // the same-team row is reachable (the control); every row offered is one the ask runs for, and the other way round
  expect(table.find(row => row.peer === 'Sales helper')?.askRuns).toBe(true);
  expect(table.filter(row => row.askRuns).length).toBeLessThan(rows.length);
  expect(table).toEqual(table.map(row => ({ ...row, offered: row.askRuns })));
}, 150000);

it('SC06: an owner No limits room turn with sharing across teams off is not offered the other-team member its ask is refused', async () => {
  const bot = async (name: string, section: string, patch: Record<string, unknown> = {}) => {
    const made = await api('POST', '/api/bots', { name, section });
    expect(made.status).toBe(201);
    if (Object.keys(patch).length) expect((await api('PATCH', `/api/bots/${made.body.bot.id}`, patch)).status).toBe(200);
    return made.body.bot as { id: string; name: string };
  };
  const lead = await bot('Desk lead', 'Sales'), partner = await bot('Design partner', 'Design');
  // No limits asks the owner on a card and sharing across teams is a Settings switch: both written while the server is stopped
  await fixture.stop();
  const file = join(fixture.info.dataDir, 'bots.json'), bots = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(bots.find((b: any) => b.id === lead.id), { noLimits: true });
  writeFileSync(file, JSON.stringify(bots));
  const cfgFile = join(fixture.info.dataDir, 'config.json'), cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, features: { ...(cfg.features ?? {}), botsSharedAcrossTeams: false } }));
  await fixture.restart();
  desktop = { ...desktop, 'x-murage-surface-secret': (await fetch(fixture.info.url + '/api/desktop-secret').then(r => r.json() as any)).secret };
  const turnIn = async (from: { id: string }, peer: { id: string; name: string }, tag: string) => {
    const room = (await api('POST', '/api/groups', { name: `Room ${tag}`, memberIds: [from.id, peer.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: from.id } } })).body.group as { id: string; threadId: string };
    expect((await api('POST', `/api/groups/${room.id}/messages`, { text: `Ask your teammate. __fixture_hold_authority__ ${tag}` })).status).toBe(202);
    const turn = await dumpFor(tag), system = turn.systemPrompt ?? '';
    const token = Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
    const asked = await api('POST', '/api/internal/ask-bot', { fromBotId: from.id, fromThreadId: room.threadId, toBotId: peer.id, message: 'Can you check this?' }, { authorization: `Bearer ${token}` });
    return { offered: offers(system, peer.name), askStatus: asked.status, toolsSlot: system.includes('An @name in your reply is only a reference') };
  };
  const paused = await turnIn(lead, partner, 'SC06_PAUSED');
  expect({ toolsSlot: paused.toolsSlot, refused: paused.askStatus !== 200 }, JSON.stringify(paused)).toEqual({ toolsSlot: true, refused: true });
  expect(paused.offered).toBe(false);
}, 180000);
