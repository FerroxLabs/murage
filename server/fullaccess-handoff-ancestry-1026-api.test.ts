// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-fullaccess WITNESS (ASTRA a07782c744, QFM:13784): the owner's attended hand-off ends a teammate's unattended mark (r3), and
// that teammate's turn still counts as automation (its recorded ancestry, r4). Before this fix the next hop did not read that record: the
// teammate's turn, now unmarked, asked or delegated to a second marked teammate and ended that mark too, so the second teammate's command
// ran at Full access with no card although nobody proved the owner sent the first words. The hand-off ends a mark only when its source
// turn's recorded ancestry is the owner's own (false); automation or no record keeps the mark (fail closed).
// Real server, real path: the owner's desktop send on C -> C's turn asks A (POST /api/internal/ask-bot with C's comms token) -> A's turn
// asks B (ask route, B starts now) or delegates to B (POST /api/internal/delegate-bot, B starts once A's turn ends) with A's comms token ->
// B's turn in B's main chat -> the fake engine asks the permission prompt tool about one command -> autoVerdict -> GET /api/decisions.
// The marks are set by POST /api/bots/:id/messages with no surface proof (requestOrigin = "unproven").
// Rows A0, A1, A2 are W0, W1, W2 of _small/DESIGN-FULLACCESS-ANCESTRY-1026.md (the ask states its source turn's ancestry when it is made, as a
// hand-off does: hopAutomationAncestry). W4: the ledger keeps the newest 1,024 chats; when the asker's own record has been evicted the ask
// cannot say the source was the owner, so it counts as automation and the marked teammate keeps its card (P3, fail closed).
// Not reached here: a shared request's start (left as it was), channel-bound chats, Windows hosts, No limits.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { withTurnSecrets } from './testing/fixture-dump.ts';
import { raiseLevel } from './testing/raise-level.ts';

const COMMAND = 'npm run build';
let fixture: VerificationServer, headers: Record<string, string>, model: string;
async function api(method: string, path: string, body?: unknown, auth: Record<string, string> = headers) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown, status = 200, auth?: Record<string, string>) {
  const answer = await api(method, path, body, auth);
  if (answer.status !== status) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path=await import('node:path');
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE=path.join(process.env.MURAGE_DATA_DIR,'q26-input','command.json');
  ` });
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret', undefined, 200, {})).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  mkdirSync(join(fixture.info.dataDir, 'q26-input'), { recursive: true });
  writeFileSync(join(fixture.info.dataDir, 'q26-input', 'command.json'), JSON.stringify({ command: COMMAND }));
}, 120000);
afterAll(async () => { await fixture?.close(); });

async function fullAccessBot(name: string) {
  const bot = (await ok('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
  const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
  if (raised.status !== 200) throw new Error(`setup: raising to Full access answered ${raised.status}`);
  return bot;
}
const idle = (botId: string) => expect.poll(async () => (await ok('GET', '/api/bots?messages=0')).bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 30000 }).toBe(false);
const decisionsOf = async (botId: string): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === botId);
/** Words nobody proved the owner sent, into the bot's main chat: the turn marks that chat unattended. */
async function unprovenSend(bot: any, text: string) {
  await ok('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text }, 202, {});
  await idle(bot.id);
}
/** The held turn whose prompt carries `text`, once its fake engine has started: its comms token and its finish gate. */
async function heldTurn(text: string) {
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, 'utf8').includes(text), { timeout: 20000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, 'utf8')));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  if (!/^[a-f0-9]{48}$/.test(token ?? '')) throw new Error(`setup: the turn "${text}" has no comms token`);
  return { token, release: () => writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), 'finish') };
}
const handOff = (route: 'ask' | 'delegate', token: string, from: any, to: any, message: string, depth: number) => fetch(`${fixture.info.url}/api/internal/${route}-bot`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ fromBotId: from.id, fromThreadId: from.threadId, toBotId: to.id, message, depth }),
});

/** B's first approval row in its main chat after `before` rows; a card is answered by a Stop so B goes idle. */
async function firstRow(b: any, before: number): Promise<any> {
  let row: any;
  await expect.poll(async () => {
    row = (await decisionsOf(b.id)).slice(before).find((r: any) => r.threadId === b.threadId && (r.decision === 'card-shown' || r.decision === 'auto-approved'));
    return Boolean(row);
  }, { timeout: 30000, interval: 100 }).toBe(true);
  if (row.decision === 'card-shown') await ok('POST', `/api/bots/${b.id}/interrupt`, { threadId: row.threadId });
  await idle(b.id);
  return row;
}

/** The owner's desktop send on C; C's held turn asks A in A's main chat; A's held turn hands work to B's main chat by `route`.
 * Returns B's first row as `decision:source`. */
async function chain(c: any, a: any, b: any, label: string, route: 'ask' | 'delegate'): Promise<string> {
  rmSync(fixture.fixtureDumpPath, { force: true });
  const lead = `__fixture_hold_authority__ ${label} lead`;
  await ok('POST', `/api/bots/${c.id}/messages`, { threadId: c.threadId, text: lead }, 202);
  const cTurn = await heldTurn(lead);
  const mid = `__fixture_hold_authority__ ${label} mid`;
  void handOff('ask', cTurn.token, c, a, mid, 0).catch(() => undefined);
  const aTurn = await heldTurn(mid);
  const before = (await decisionsOf(b.id)).length;
  const handed = handOff(route, aTurn.token, a, b, `__fixture_permission_tool__ ${label} handed`, 1);
  if (route === 'delegate') {
    const queued = await handed;
    if (queued.status !== 200) throw new Error(`setup: delegate answered ${queued.status} ${await queued.text()}`);
    aTurn.release();
  } else void handed.catch(() => undefined);
  const row = await firstRow(b, before);
  if (route === 'ask') aTurn.release();
  await idle(a.id);
  cTurn.release();
  await idle(c.id);
  return `${row.decision}:${row.source}`;
}

it('A0 control: an owner chain whose middle teammate was never marked still ends the last teammate\'s mark (no card)', async () => {
  const [c, a, b] = [await fullAccessBot('Q26 A0 lead'), await fullAccessBot('Q26 A0 mid'), await fullAccessBot('Q26 A0 mate')];
  await unprovenSend(b, 'q26 a0 words nobody proved');
  expect(await chain(c, a, b, 'q26 a0', 'ask')).toMatch(/^auto-approved:/);
}, 150000);

it('A1 ask route: a teammate whose mark the owner\'s hand-off ended still counts as automation, so its ask keeps the next teammate\'s mark and cards', async () => {
  const [c, a, b] = [await fullAccessBot('Q26 A1 lead'), await fullAccessBot('Q26 A1 mid'), await fullAccessBot('Q26 A1 mate')];
  await unprovenSend(a, 'q26 a1 words nobody proved to the mid');
  await unprovenSend(b, 'q26 a1 words nobody proved to the mate');
  expect(await chain(c, a, b, 'q26 a1', 'ask')).toBe('card-shown:unattended-block');
}, 150000);

it('A2 delegate route: the same chain by a delegation keeps the next teammate\'s mark and cards', async () => {
  const [c, a, b] = [await fullAccessBot('Q26 A2 lead'), await fullAccessBot('Q26 A2 mid'), await fullAccessBot('Q26 A2 mate')];
  await unprovenSend(a, 'q26 a2 words nobody proved to the mid');
  await unprovenSend(b, 'q26 a2 words nobody proved to the mate');
  expect(await chain(c, a, b, 'q26 a2', 'delegate')).toBe('card-shown:unattended-block');
}, 150000);

it('W4 no record: the owner\'s own turn whose ledger record was evicted (1,024 newer chats) asks a marked teammate: the mark stays and cards', async () => {
  const [a, b] = [await fullAccessBot('Q26 W4 mid'), await fullAccessBot('Q26 W4 mate')];
  await unprovenSend(b, 'q26 w4 words nobody proved to the mate');
  const fillers: any[] = [];
  for (let i = 0; i < 4; i++) {
    const bot = (await ok('POST', '/api/bots', { name: `Q26 W4 fill ${i}`, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
    await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
    fillers.push(bot);
  }
  rmSync(fixture.fixtureDumpPath, { force: true });
  const lead = '__fixture_hold_authority__ q26 w4 lead';
  await ok('POST', `/api/bots/${a.id}/messages`, { threadId: a.threadId, text: lead }, 202);
  const aTurn = await heldTurn(lead);
  const ledger = () => Object.keys(JSON.parse(readFileSync(join(fixture.info.dataDir, 'automation-ancestry.json'), 'utf8')).threads ?? {});
  if (!ledger().includes(a.threadId)) throw new Error('setup: the held owner turn has no ledger record to evict');
  // The owner's sends admit one turn on each of 1,024 new chats, each newer than A's: the ledger keeps the newest 1,024 chats, so A's
  // record is dropped. Four senders, one per bot, take the next chat until 1,024 are answered; each send waits for its chat's reply
  // (a turn runs about a dozen engine and tool processes, so more at once exhausts the test container's memory).
  let next = 0;
  await Promise.all(fillers.map(async (bot) => {
    for (let i = next++; i < 1024; i = next++) {
      const task = (await ok('POST', `/api/bots/${bot.id}/tasks`, { title: `fill ${i}` }, 201)).task;
      const body = { threadId: task.threadId, text: `q26 w4 fill ${i}` };
      await expect.poll(async () => (await api('POST', `/api/bots/${bot.id}/messages`, body)).status, { timeout: 120000, interval: 250 }).toBe(202);
      await expect.poll(async () => (await ok('GET', `/api/threads/${task.threadId}/messages?limit=20`)).messages.some((m: any) => m.role === 'bot'), { timeout: 120000, interval: 250 }).toBe(true);
    }
  }));
  await Promise.all(fillers.map((bot) => idle(bot.id)));
  if (ledger().includes(a.threadId)) throw new Error('setup: 1,024 newer chats did not evict the held owner turn\'s ledger record');
  const before = (await decisionsOf(b.id)).length;
  void handOff('ask', aTurn.token, a, b, '__fixture_permission_tool__ q26 w4 handed', 0).catch(() => undefined);
  const row = await firstRow(b, before);
  aTurn.release();
  await idle(a.id);
  expect(`${row.decision}:${row.source}`).toBe('card-shown:unattended-block');
}, 1800000);
