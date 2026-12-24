// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-fullaccess WITNESS (TOP7 GH#44/#30; DEEPDIVE-approvals row 11, "Now" half): a teammate's main chat that an earlier
// unattended start marked (words nobody proved the owner sent) kept that mark for 30 minutes through a hand-off from the owner's own
// attended turn (a delegated start "keeps" the mark, unattended-mark.ts), so the teammate's turn read as origin "other" and Full
// access stopped covering it: a card for a command the same hand-off runs without one when the chat is unmarked. The hand-off from an
// attended, owner-audience source now clears the mark; a hand-off from a routine run (nobody at the keyboard) still cards (H3).
// Real server, real path: the owner's desktop send on A -> the turn's own call with its comms token, POST /api/internal/delegate-bot
// (B starts once the source turn ends) or POST /api/internal/ask-bot (H4, B starts at once) -> B's turn in B's main chat -> the fake
// engine asks the permission prompt tool about one command -> autoVerdict -> GET /api/decisions. The mark is set by a
// POST /api/bots/:id/messages with no surface proof (requestOrigin = "unproven"); H3's source is POST /api/routines/:id/run.
// Not reached here: a shared request's start (left as it was), channel-bound chats, Windows hosts, No limits.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { QUESTION_TIMEOUT_MS } from '../shared/questions.ts';
import { QUESTION_NOTES } from './question-normalize.ts';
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
    // Keep the real question expiry path, with a shorter wait in this fixture.
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (fn, delay, ...args) => timer(fn, delay === ${QUESTION_TIMEOUT_MS} ? 1_500 : delay, ...args);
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
/** The owner's desktop send on `source`'s main chat, or (`routine`) a manual run of `source`'s routine: its held turn hands work to
 * `target`'s main chat by the delegate route (B starts once the source turn ends) or the ask route (B starts now, the asker waits).
 * Returns B's first row as `decision:source`. */
async function handoffAsks(source: any, target: any, label: string, from: 'owner' | 'routine' = 'owner', route: 'delegate' | 'ask' = 'delegate'): Promise<string> {
  rmSync(fixture.fixtureDumpPath, { force: true });
  const text = `__fixture_hold_authority__ ${label} source`;
  let fromThreadId = source.threadId;
  if (from === 'owner') await ok('POST', `/api/bots/${source.id}/messages`, { threadId: source.threadId, text }, 202);
  else {
    const routine = (await ok('POST', '/api/routines', { botId: source.id, name: `${label} routine`, prompt: text, schedule: { type: 'once', at: Date.now() + 3_600_000 } }, 201)).routine;
    const runId = (await ok('POST', `/api/routines/${routine.id}/run`, {}, 201)).run.id;
    await expect.poll(async () => { fromThreadId = (await ok('GET', '/api/routines')).runs?.find((r: any) => r.id === runId)?.threadId; return Boolean(fromThreadId); }, { timeout: 20000 }).toBe(true);
  }
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, 'utf8').includes(text), { timeout: 15000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, 'utf8')));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  if (!/^[a-f0-9]{48}$/.test(token ?? '')) throw new Error('setup: the source turn has no comms token');
  const before = (await decisionsOf(target.id)).length;
  const release = () => writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), 'finish');
  const call = fetch(`${fixture.info.url}/api/internal/${route}-bot`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId, toBotId: target.id, message: `__fixture_permission_tool__ ${label} handed`, depth: 0 }),
  });
  if (route === 'delegate') {
    const queued = await call;
    if (queued.status !== 200) throw new Error(`setup: delegate answered ${queued.status} ${await queued.text()}`);
    release();
  } else void call.catch(() => undefined);
  let row: any;
  await expect.poll(async () => {
    row = (await decisionsOf(target.id)).slice(before).find((r: any) => r.threadId === target.threadId && (r.decision === 'card-shown' || r.decision === 'auto-approved'));
    return Boolean(row);
  }, { timeout: 30000, interval: 100 }).toBe(true);
  if (row.decision === 'card-shown') await ok('POST', `/api/bots/${target.id}/interrupt`, { threadId: row.threadId });
  await idle(target.id);
  if (route === 'ask') release();
  await idle(source.id);
  return `${row.decision}:${row.source}`;
}

it('H1 control: the owner\'s attended hand-off into an unmarked Full access teammate\'s main chat runs the command with no card', async () => {
  const [a, b] = [await fullAccessBot('Q26 H1 lead'), await fullAccessBot('Q26 H1 mate')];
  expect(await handoffAsks(a, b, 'q26 h1')).toMatch(/^auto-approved:/);
}, 120000);

it('H2 the same hand-off into a main chat an earlier unproven send marked runs like H1: the owner\'s attended hand-off ends the mark', async () => {
  const [a, b] = [await fullAccessBot('Q26 H2 lead'), await fullAccessBot('Q26 H2 mate')];
  await unprovenSend(b, 'q26 h2 words nobody proved');
  expect(await handoffAsks(a, b, 'q26 h2')).toMatch(/^auto-approved:/);
}, 120000);

it('H4 the owner\'s attended ask (the ask route) into a marked Full access teammate\'s main chat runs like H1', async () => {
  const [a, b] = [await fullAccessBot('Q26 H4 lead'), await fullAccessBot('Q26 H4 mate')];
  await unprovenSend(b, 'q26 h4 words nobody proved');
  expect(await handoffAsks(a, b, 'q26 h4', 'owner', 'ask')).toMatch(/^auto-approved:/);
}, 120000);

it('H3 edge: a hand-off from a run of the owner\'s routine still cards in the teammate\'s marked main chat (nobody is at the keyboard of a routine)', async () => {
  const [a, b] = [await fullAccessBot('Q26 H3 lead'), await fullAccessBot('Q26 H3 mate')];
  await unprovenSend(b, 'q26 h3 words nobody proved');
  expect(await handoffAsks(a, b, 'q26 h3', 'routine')).toMatch(/^card-shown:/);
}, 120000);

it('H3 routine question expires and sends the engine the non-answer', async () => {
  const bot = await fullAccessBot('Routine question');
  const prompt = '__fixture_ask_user_question__';
  const { routine } = await ok('POST', '/api/routines', {
    botId: bot.id, name: 'Ask a question', prompt, schedule: { type: 'once', at: Date.now() + 3_600_000 },
  }, 201);
  const { run } = await ok('POST', `/api/routines/${routine.id}/run`, {}, 201);
  const questionCard = async () => {
    const { runs } = await ok('GET', '/api/routines');
    const threadId = runs.find((row: { id: string }) => row.id === run.id)?.threadId;
    if (!threadId) return undefined;
    const { messages } = await ok('GET', `/api/threads/${threadId}/messages?limit=100`);
    const card = messages.find((row: any) => row.card?.questions?.length)?.card;
    if (!card) return undefined;
    const note = QUESTION_NOTES.timeout(QUESTION_TIMEOUT_MS / 60_000);
    return {
      expired: card.expired === true,
      delivered: messages.some((row: { text?: string }) => row.text === `AskUserQuestion result: ${note}`),
    };
  };
  await expect.poll(async () => Boolean(await questionCard()), { timeout: 15_000 }).toBe(true);
  await expect.poll(questionCard, { timeout: 8_000 }).toEqual({ expired: true, delivered: true });
}, 60_000);
