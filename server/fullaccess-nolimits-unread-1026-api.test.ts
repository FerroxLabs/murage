// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-fullaccess SA-10 (SIMPLIFY-AUDIT-1024 row 10, KILLLIST R3), widened by MAIN-RULING c27 S4 (board :17658, v1.0.25 F5,
// kept by the q1026-basemerge merge): a script the wipe check cannot read (nested 2 deep, more than 32 cd folders, over 128 KB, not UTF-8)
// is read as a plain scan on every No limits turn, so it runs; wipe-shaped text it can read still cards. U3/U4R (the owner's routine)
// carded under SA-10 (QFM:13699) and run under S4.
// Real server, real path: the owner's proven desktop send (or a manual run of the owner's routine) -> the No limits bot's turn -> the
// fake engine asks the permission prompt tool about one command -> the decision layer's No limits wipe read (decision/implementation.ts
// describeNoLimits -> action.ts describeOwnerNoLimits and the exact-operation scan, both noLimitsWipe -> wipe-breaker.ts scriptBodyScan)
// -> GET /api/decisions. The fake engine never runs the command. Reached here: the nesting depth (wipe-breaker.ts depth branch) through
// a heredoc chain (U1-U3), the cd-overflow branch (U4, U4R) and a session-written file on disk over 128 KB or not UTF-8 (U5-U7; the
// engine's Write call puts the file on the session's edits, real bytes are read by readScriptBody).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

// three session-written scripts, each written by a heredoc and run by the one before: the third is past the read depth (2)
const chain = (last: string) => [
  "cat > ./q26a.sh <<'QA'", "cat > ./q26b.sh <<'QB'", "cat > ./q26c.sh <<'QC'", last, 'QC', 'bash ./q26c.sh', 'QB', 'bash ./q26b.sh', 'QA', 'bash ./q26a.sh',
].join('\n');
const NESTED = chain('echo q26 done');
// the same chain, with a wipe in the first body (read at depth 1): wipe-shaped text the check can read still cards
const NESTED_WIPE = NESTED.replace("cat > ./q26b.sh <<'QB'", "rm -rf ~\ncat > ./q26b.sh <<'QB'");
// a heredoc script, then 33 cd into distinct folders: the folders it may be in overflow (32), so the file it then runs cannot be located
const CD_OVERFLOW = ["cat > ./q26o.sh <<'QO'", 'echo q26 over', 'QO', ...Array.from({ length: 33 }, (_, i) => `cd q26d${i}`), 'bash ./q26o.sh'].join('\n');

let fixture: VerificationServer, headers: Record<string, string>, model: string, input: string, toolFile: string;
async function api(method: string, path: string, body?: unknown, auth: Record<string, string> = headers) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown, status = 200, auth?: Record<string, string>) {
  const answer = await api(method, path, body, auth);
  if (answer.status !== status) throw new Error(`setup: ${method} ${path} answered ${answer.status}`);
  return answer.body;
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path=await import('node:path');
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE=path.join(process.env.MURAGE_DATA_DIR,'q26u-input','command.json');
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE=path.join(process.env.MURAGE_DATA_DIR,'q26u-input','tool.txt');
  ` });
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret', undefined, 200, {})).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  mkdirSync(join(fixture.info.dataDir, 'q26u-input'), { recursive: true });
  input = join(fixture.info.dataDir, 'q26u-input', 'command.json');
  toolFile = join(fixture.info.dataDir, 'q26u-input', 'tool.txt');
}, 120000);
afterAll(async () => { await fixture?.close(); });

/** A bot at No limits with one routine. */
async function noLimitsBot(name: string) {
  const bot = (await ok('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
  const raised = await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true });
  if (raised.status !== 200) throw new Error(`setup: raising to No limits answered ${raised.status}`);
  const routine = (await ok('POST', '/api/routines', { botId: bot.id, name: `${name} routine`, prompt: '__fixture_permission_tool__ q26u routine', schedule: { type: 'once', at: Date.now() + 3_600_000 } }, 201)).routine;
  return { bot, routine };
}
const decisionsOf = async (botId: string): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === botId);
/** `decision:source` of the row the turn's one permission question got; a card holds the turn, so it is ended. */
async function firstRow(botId: string, before: number): Promise<string> {
  let row: any;
  await expect.poll(async () => { row = (await decisionsOf(botId)).slice(before).find((r: any) => r.decision === 'card-shown' || r.decision === 'auto-approved'); return Boolean(row); },
    { timeout: 30000, interval: 100 }).toBe(true);
  if (row.decision === 'card-shown') await ok('POST', `/api/bots/${botId}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 15000 }).toBe(false);
  return `${row.decision}:${row.source}`;
}
async function typedAsks(bot: any, command: string, n: number): Promise<string> {
  writeFileSync(toolFile, 'Bash'); writeFileSync(input, JSON.stringify({ command })); const before = (await decisionsOf(bot.id)).length;
  await ok('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_permission_tool__ q26u typed ${n}` }, 202);
  return firstRow(bot.id, before);
}
async function routineAsks(botId: string, routineId: string, command: string): Promise<string> {
  writeFileSync(toolFile, 'Bash'); writeFileSync(input, JSON.stringify({ command })); const before = (await decisionsOf(botId)).length;
  await ok('POST', `/api/routines/${routineId}/run`, {}, 201);
  return firstRow(botId, before);
}

it('U1 the owner\'s own No limits turn runs a script chain nested past the read depth with no card', async () => {
  const { bot } = await noLimitsBot('Q26 unread owner');
  expect(await typedAsks(bot, NESTED, 1)).toBe('auto-approved:no-limits');
}, 180000);

it('U2 the same chain with a wipe in a body the check can read still cards on the owner\'s turn', async () => {
  const { bot } = await noLimitsBot('Q26 unread wipe');
  expect(await typedAsks(bot, NESTED_WIPE, 2)).toMatch(/^card-shown:/);
}, 180000);

it('U3 a run of the owner\'s routine runs the unreadable chain with no card (S4 :17658)', async () => {
  const { bot, routine } = await noLimitsBot('Q26 unread routine');
  expect(await routineAsks(bot.id, routine.id, NESTED)).toBe('auto-approved:no-limits');
}, 180000);

it('U4 the owner\'s own No limits turn runs a heredoc script past 32 cd folders with no card', async () => {
  const { bot } = await noLimitsBot('Q26 cd overflow owner');
  expect(await typedAsks(bot, CD_OVERFLOW, 4)).toBe('auto-approved:no-limits');
}, 180000);

it('U4R a run of the owner\'s routine runs a heredoc script past 32 cd folders with no card (S4 :17658)', async () => {
  const { bot, routine } = await noLimitsBot('Q26 cd overflow routine');
  expect(await routineAsks(bot.id, routine.id, CD_OVERFLOW)).toBe('auto-approved:no-limits');
}, 180000);

/** The engine's Write call names `file` (the session's edits get it), then the file on disk holds `bytes`; the next turn runs it. */
async function writtenThenRun(bot: any, file: string, bytes: Buffer, n: number): Promise<string> {
  writeFileSync(toolFile, 'Write'); writeFileSync(input, JSON.stringify({ file_path: file, content: 'echo q26' }));
  const before = (await decisionsOf(bot.id)).length;
  await ok('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_permission_tool__ q26u write ${n}` }, 202);
  await firstRow(bot.id, before);
  writeFileSync(file, bytes);
  return typedAsks(bot, `bash ${file}`, n);
}
const scriptFile = (name: string) => join(fixture.info.dataDir, 'q26u-input', name);

it('U5 the owner\'s own No limits turn runs a session-written script over 128 KB with no card', async () => {
  const { bot } = await noLimitsBot('Q26 big owner');
  const big = Buffer.from(`${'# q26 pad\n'.repeat(14_000)}echo q26 big\n`);
  expect(big.length).toBeGreaterThan(131_072);
  expect(await writtenThenRun(bot, scriptFile('q26big.sh'), big, 5)).toBe('auto-approved:no-limits');
}, 180000);

it('U6 the owner\'s own No limits turn runs a session-written script that is not UTF-8 with no card', async () => {
  const { bot } = await noLimitsBot('Q26 latin owner');
  expect(await writtenThenRun(bot, scriptFile('q26latin.sh'), Buffer.from([0x65, 0x63, 0x68, 0x6f, 0x20, 0xe9, 0xff, 0x0a]), 6)).toBe('auto-approved:no-limits');
}, 180000);

it('U7 a session-written script whose body on disk is a readable wipe still cards on the owner\'s turn', async () => {
  const { bot } = await noLimitsBot('Q26 disk wipe owner');
  expect(await writtenThenRun(bot, scriptFile('q26wipe.sh'), Buffer.from('rm -rf ~\n'), 7)).toMatch(/^card-shown:/);
}, 180000);
