// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-delegfail (this witness, the SR21 coordination fix in coordination-budget.ts and any held-record fix); the admitted-ask harness =
// gnl-mounts-room-api.test.ts owners; the staged-bot seed = bot-create-outside-1019.review-api.test.ts owners; MAIN rules (MAIN-RULING :21290).
// SR21: a bot whose turn runs under a request admitted at No limits (room_requests.execution_audience carries `admission`, written by
// issueWorkAudience) asks a bot whose work is HELD (staged, owner review). The held record keeps the source's audience in a strict, versioned
// shape with no admission field (held-peer-authority.ts), so the hand-off must be held without the admission proof; released work takes the
// bot's level at release time, never a level carried in the held record.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { withTurnSecrets } from './testing/fixture-dump.ts';
import { raiseLevel } from './testing/raise-level.ts';

describe.skipIf(process.platform === 'win32')('SR21 held hand-off under a request admitted at No limits', () => {
  let fixture!: VerificationServer, desktop: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
    const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(40000), headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const bot = async (name: string, noLimits = false) => {
    const model = (await api('GET', '/api/instances')).body.instances.find((i: any) => i.instanceId === 'verification').models.options[0].id;
    const made = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } });
    expect(made.status).toBe(201);
    const b = made.body.bot;
    expect((await api('PATCH', `/api/bots/${b.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', section: name, sharedWith: { mode: 'none', teams: [] } })).status).toBe(200);
    if (noLimits) expect((await raiseLevel(api, b.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    return b;
  };
  const findDump = (marker: string): any => {
    try { const line = readFileSync(fixture.fixtureDumpLogPath, 'utf8').trim().split('\n').findLast(l => l.includes(marker)); return line && withTurnSecrets(JSON.parse(line)); } catch { return undefined; }
  };
  const dump = async (marker: string) => { await expect.poll(() => Boolean(findDump(marker)), { timeout: 25000 }).toBe(true); return findDump(marker); };
  const finish = (turn: any) => { if (turn) writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), 'finish'); };
  const request = (id: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return db.prepare('SELECT * FROM room_requests WHERE id=?').get(id) as any; } finally { db.close(); }
  };
  const staged = async (row: string) => (await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.name === `Held C ${row}`);

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, portRange: { from: 47_000, span: 900 }, instrumentationSource: `
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
      const fs = await import('node:fs'), path = await import('node:path');
      // every fixture turn stays open until the test finishes it (the hold marker reads only a prompt's last line, and an admitted ask's is not the owner's)
      const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.instances.verification.environment = { ...(config.instances.verification.environment ?? {}), FAKE_CLAUDE_MODE: 'hang' };
      fs.writeFileSync(file, JSON.stringify(config));
      const { CoordinationBudget } = await import(${JSON.stringify(new URL('./coordination-budget.ts', import.meta.url).href)});
      const advance = CoordinationBudget.prototype.advance;
      CoordinationBudget.prototype.advance = function (trace, sender, target, noLimits) {
        try { return advance.call(this, trace, sender, target, noLimits); }
        catch (error) { fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'sr21-coordination.log'), JSON.stringify({ error: String(error?.message), trace, noLimits: noLimits === true, stack: String(error?.stack).split(String.fromCharCode(10)).slice(1, 6) }) + String.fromCharCode(10)); throw error; }
      };
      const { Store } = await import(${JSON.stringify(new URL('./store.ts', import.meta.url).href)});
      const store = new Store(() => ({ instanceId: 'verification', model: 'claude-sonnet-5' }));
      for (const row of ['ask, ask', 'ask, delegate', 'delegate, delegate'])
        store.createBot({ name: 'Held C ' + row, section: 'SR21 admitted ' + row }, { seedMessages: false, staged: { rev: 1, at: Date.now(), generation: 'fixture-original', reason: 'outside', byThreadId: 'fixture-original-thread', byBotId: 'fixture-original-bot', intended: { autoApprove: false, fullAccess: false, noLimits: false, lead: false }, heldWork: [] } });
    ` });
    desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await api('GET', '/api/desktop-secret', undefined, {})).body.secret };
  }, 120000);
  afterAll(async () => { try { console.log('SR21-COORD', readFileSync(join(fixture.info.dataDir, 'sr21-coordination.log'), 'utf8')); } catch { console.log('SR21-COORD none'); } await fixture?.close(); });

  // One row per production hand-off route (SITES.md SR21: askBotRoute handoff-boundary.ts:665/:706, delegateBotRoute :1133/:1161): A's No limits hop to the busy
  // bot B, then B's hop, under A's admitted request, to the held bot C.
  it.each([
    { row: 'ask, ask', first: 'ask-bot', second: 'ask-bot', heldKind: 'ask' },
    { row: 'ask, delegate', first: 'ask-bot', second: 'delegate-bot', heldKind: 'delegate' },
    { row: 'delegate, delegate', first: 'delegate-bot', second: 'delegate-bot', heldKind: 'delegate' },
  ])('SR21-held ($row) the admitted bot\'s hand-off to a held bot is held, not refused at capture', async ({ row, first, second, heldKind }) => {
    const k = row.replace(/\W/g, '');
    const a = await bot(`SR21 source ${row}`, true), b = await bot(`SR21 admitted ${row}`);
    const room = (await api('POST', '/api/groups', { name: `SR21 room ${row}`, memberIds: [a.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: a.id } } })).body.group;
    const held = await staged(row);
    expect(held?.staged, 'setup: C is held for owner review').toBeTruthy();
    // B is busy, so A's ask is queued with A's No limits admission and drains when B is free (gnl-mounts-room H2)
    expect((await api('POST', `/api/bots/${b.id}/messages`, { text: `__fixture_hold_authority__ SR21_BUSY_B_${k}` })).status).toBe(202);
    const busy = await dump(`SR21_BUSY_B_${k}`);
    expect((await api('POST', `/api/groups/${room.id}/messages`, { text: `__fixture_hold_authority__ SR21_SOURCE_A_${k}` })).status).toBe(202);
    const source = await dump(`SR21_SOURCE_A_${k}`);
    let drained: any, released: any;
    try {
      const queued = await api('POST', `/api/internal/${first}`, { fromBotId: a.id, fromThreadId: room.threadId, toBotId: b.id, message: `__fixture_hold_authority__ SR21_DRAINED_B_${k}` },
        { authorization: 'Bearer ' + source.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN });
      expect(queued.body.busy ?? queued.body.queued, JSON.stringify(queued.body)).toBe(true);
      expect(JSON.parse(String(request(queued.body.taskId)?.execution_audience)).admission?.kind, 'setup: the ask is admitted at No limits').toBe('owner-no-limits-admitted');
      finish(source); finish(busy);
      drained = await dump(`SR21_DRAINED_B_${k}`);
      expect(request(queued.body.taskId)?.state).toBe('running');
      // the admitted turn of B asks the held bot C through B's own agents tool
      const out = await api('POST', `/api/internal/${second}`, { fromBotId: b.id, fromThreadId: drained.mcpConfig.mcpServers.agents.env.MURAGE_THREAD_ID, toBotId: held.id, message: `__fixture_hold_authority__ SR21_RELEASED_C_${k}` },
        { authorization: 'Bearer ' + drained.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN });
      // the behaviour: the hand-off is held for C (base: refused, the held record could not take the admitted audience)
      expect({ status: out.status, held: out.body?.held, error: out.body?.error }, JSON.stringify(out.body)).toEqual({ status: 200, held: true, error: undefined });
      const work = (await staged(row))?.staged?.heldWork ?? [];
      const audience = JSON.parse(String(request(queued.body.taskId)?.execution_audience));
      expect(work.map((w: any) => ({ kind: w.kind, fromBotId: w.fromBotId, text: w.text, audience: w.peer?.executionAudience?.kind, root: w.peer?.executionAudience?.rootRequestId, admission: w.peer?.executionAudience?.admission })),
        'C holds the work with the source audience, without the admission proof').toEqual([{ kind: heldKind, fromBotId: b.id, text: `__fixture_hold_authority__ SR21_RELEASED_C_${k}`, audience: audience.kind, root: audience.rootRequestId, admission: undefined }]);
      // release: the owner switches C on; the held ask runs as C's own turn at C's level now, never at the admitted No limits of B's request
      console.log('SR21-LEVELS', JSON.stringify({ drainedB: drained.argv?.includes('bypassPermissions') }));
      const review = await api('GET', `/api/bots/${held.id}/review`);
      const activated = await api('POST', `/api/bots/${held.id}/review`, { action: 'activate', seen: { renderer: 'bot-review@1', digest: review.body?.digest } });
      expect(activated.status, 'setup: the owner switches C on ' + JSON.stringify(activated.body)).toBe(200);
      finish(drained); // B's turn ends; its released ask to C is delivered from the queue
      await expect.poll(() => Boolean(findDump(`SR21_RELEASED_C_${k}`)), { timeout: 25000, message: 'the released ask runs as C\'s turn' }).toBe(true);
      released = findDump(`SR21_RELEASED_C_${k}`);
      const c = (await api('GET', `/api/bots/${held.id}`)).body.bot;
      const cThreads = [c.threadId, ...(c.tasks ?? []).map((task: any) => task.threadId)];
      expect({ runsAsC: cThreads.includes(released.mcpConfig?.mcpServers?.agents?.env?.MURAGE_THREAD_ID), noLimits: released.argv.includes('bypassPermissions') },
        'C runs the released work at its own level').toEqual({ runsAsC: true, noLimits: false });
    } finally { finish(released); finish(drained); finish(source); finish(busy); }
  }, 120000);
});
