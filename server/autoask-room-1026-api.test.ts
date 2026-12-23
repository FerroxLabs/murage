// secret-scan: fixture (fake file names, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-autoask (F4, MAIN-RULING r168, image 19): a bot on Automatic (Full access) in a project room was asked about a
// read-only look, "[ -f dummy.txt ] && cat dummy.txt", with the prompt-guard card ("may wait for a password or input
// nobody would see"). A room turn reads as "other" to Full access (server/index.ts fullAccessTurnOrigin, RULING-R3 R3),
// so the prompt guard runs there; the guard read the shell test word `[` as a filename wildcard standing as the program.
// Real path: the owner's proven desktop send in the project room (POST /api/groups/:id/messages) -> the member's turn ->
// the fake engine's permission question for Bash -> the decision layer -> GET /api/decisions.
// Owners: witness and shared/prompt-capable.ts reader = q1026-autoask; the room origin rule (RULING-R3) = MAIN.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer, desktop: Record<string, string>, room: any, bot: any;
const instrumentation = `
const fs=await import('node:fs'),path=await import('node:path');
const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');
const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
cfg.instances.verification.environment={...(cfg.instances.verification.environment??{}),FAKE_CLAUDE_PERM_TOOL:'Bash',FAKE_CLAUDE_PERM_INPUT_FILE:path.join(process.env.MURAGE_DATA_DIR,'permission-input.json')};
fs.writeFileSync(file,JSON.stringify(cfg));
`;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(40000),
    headers: { ...desktop, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown, status = 200) {
  const answer = await api(method, path, body);
  if (answer.status !== status) throw new Error(`setup: ${method} ${path} answered ${answer.status}`);
  return answer.body;
}
const decisions = async (): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === bot.id);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await fetch(fixture.info.url + '/api/desktop-secret').then(r => r.json() as any)).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  const model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  bot = (await ok('POST', '/api/bots', { name: 'Fixture lead', modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
  // the desktop's "Automatic" level (src/components/BotPermissionDefault.tsx) is Full access
  const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
  if (raised.status !== 200) throw new Error(`setup: raising answered ${raised.status}`);
  room = (await ok('POST', '/api/groups', { name: 'Fixture bench', memberIds: [bot.id],
    setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } }, channelProject: { goal: 'Keep two fixture notes' } }, 201)).group;
}, 120000);
afterAll(async () => { await fixture?.close(); });

const openCard = async () => ((await ok('GET', `/api/threads/${room.threadId}/messages?limit=200`)).messages as any[])
  .find(m => m.kind === 'options' && m.card?.cardClass && m.card.answered === undefined && !m.card.dismissed)?.card;
/** One owner send in the room whose member turn asks about `command`: `command => auto-approved:<source>` when it runs with
 *  no card, `command => card:<reason>` for the card the owner is shown (its reason picks the card's "why" line). */
async function ask(command: string, n: number): Promise<string> {
  writeFileSync(join(fixture.info.dataDir, 'permission-input.json'), JSON.stringify({ command }));
  const before = (await decisions()).length;
  await ok('POST', `/api/groups/${room.id}/messages`, { text: `__fixture_permission_tool__ autoask room ${n}` }, 202);
  let row: any;
  await expect.poll(async () => { row = (await decisions()).slice(before).find(r => r.decision === 'card-shown' || r.decision === 'auto-approved'); return Boolean(row); },
    { timeout: 30000, interval: 100 }).toBe(true);
  let outcome = `${row.decision}:${row.source}`;
  if (row.decision === 'card-shown') {
    let card: any;
    await expect.poll(async () => Boolean(card = await openCard()), { timeout: 15000 }).toBe(true);
    outcome = `card:${card.cardClass?.reason}`;
    // a card holds the turn; end it so the next send is not queued behind it
    await ok('POST', `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    await expect.poll(async () => Boolean(await openCard()), { timeout: 15000 }).toBe(false);
  }
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((b: any) => b.id === bot.id)?.busy === true, { timeout: 15000 }).toBe(false);
  return `${command} => ${outcome}`;
}

const LOOKS = [
  '[ -f dummy.txt ] && cat dummy.txt',
  '[[ -f dummy2.txt ]] && cat dummy2.txt',
  'ls -la; [ -f dummy.txt ] && cat dummy.txt; [ -f dummy2.txt ] && cat dummy2.txt',
];
const WAITS = ['[ -f dummy.txt ] && sudo cat dummy.txt', 'X=ls; [ -f dummy.txt ] && $X'];

it('W1 image 19: Automatic in a project room, a read-only look that uses the shell test word runs with no card', async () => {
  const rows: string[] = [];
  for (const [n, command] of LOOKS.entries()) rows.push(await ask(command, n));
  expect(rows).toEqual(LOOKS.map(command => `${command} => auto-approved:auto-mode`));
}, 240000);

it('W2 the guard stays for true interactive waits in the same room', async () => {
  const rows: string[] = [];
  for (const [n, command] of WAITS.entries()) rows.push(await ask(command, 10 + n));
  expect(rows).toEqual(WAITS.map(command => `${command} => card:prompt-guard`));
}, 240000);
