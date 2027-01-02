// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 H216 (q1026-fullprotect, MAIN-RULING :25457, :25369 (3)): at Full access a command a card is required for ran with no card.
// (c) a script reached through a link into /etc or /usr/bin (nl-win-1018.test.ts:136) and a protected write handed to `bash -c`
// from PowerShell in a Full access routine (powershell-fail-closed-104.test.ts:465) card at Full access, as the deny rule cards the
// same text from the Bash tool; (a) the unreadable harmless row still RUNS for the proven owner, is held at Auto and Ask and asks for a
// sender who is not the proven owner (:24752 conditions 1 and 2).
// H226 (MAIN-RULING :25717 (4), pwsh-read-only-1013.test.ts:96): an ordinary PowerShell listing filtered by a quoted name pattern
// (`Where-Object Name -like 'win*'`) is a read: it runs with no card at Full access and No limits, while a quoted wildcard that is a
// path (a key file glob) and every H216 row above still card.
// Real server, real path: POST /api/bots/:id/messages (the owner's proven desktop send, or an unproven one) or POST
// /api/routines/:id/run -> the turn -> the fake engine asks the permission prompt tool about one Bash or PowerShell command ->
// autoVerdict (server/auto-approve.ts) -> GET /api/decisions. The fake engine never runs it.
import { fixtureLink, systemBin, systemEtc } from './testing/platform-fixtures.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

// (c) a script on a protected path, reached through a link under the bot's own folder
const LINKED = ['bash ./etc-link/x.sh', 'bash etc-link/x.sh', 'bash ./usrbin-link/x.sh'];
// (c) a protected write handed to Bash from PowerShell; the same text from the Bash tool cards by the deny rule
const PAYLOAD = ["bash -c 'chmod -R 777 /'", "bash -c 'cp x /etc/cron.d/job'"];
// (a) unreadable and not wipe-shaped: Git Bash cannot be proven on this host, so the reader cannot follow it
const HARMLESS = 'bash ./build.sh';
// H226: ordinary reads whose only wildcard is a Where-Object name pattern, not a path
const FILTERED = [String.raw`Get-ChildItem C:\Windows | Where-Object Name -like 'win*' | Select-Object Name`, `Get-ChildItem | Where-Object Name -like 'cred*' | Select-Object Name`, `Get-ChildItem | ? Name -notlike "cred*"`, 'Get-ChildItem'];
// H226 controls: a quoted wildcard that is a path to a key file, and a name pattern whose matches are handed on to a stage that
// opens or deletes them (a later stage, a subexpression, a variable), keep their card
const KEY_GLOB = [String.raw`Get-Content '~\.ssh\id_*'`, `Get-Content 'cred*'`, `Get-ChildItem -Filter 'cred*' | Get-Content`, `Get-ChildItem | Where-Object Name -like 'cred*' | Remove-Item -Force`,
  `Get-ChildItem | Where-Object Name -like 'cred*' | Get-Content`, `Get-Content (Get-ChildItem | ? Name -like 'cred*')`, `$f = Get-ChildItem | ? Name -like 'cred*'; Get-Content $f`, `Get-ChildItem | Where-Object Name -eq "$(Get-Content cred*)"`,
  'Get-ChildItem | Where-Object Name -like \'cred*\' |\nGet-Content', 'Get-ChildItem | Where-Object Name -like \'cred*\'\n| Get-Content'];

// H226 (FABLE :26436, MAIN-RULING :26467): the operand of a Where-Object comparison is left out only inside that stage. A new
// statement on the next line, or a `where` / `?` that the same text points at another program, reads its own words, so a key-file
// glob there keeps its card; a second plain line after a filtered listing still runs
const AFTER_FILTER = ["Get-ChildItem | Where-Object Name -like 'a*'\ncat.exe -ne ~/.aw?/credentials", "Get-ChildItem | Where-Object Name -like 'a*'\nopenssl enc -base64 -in ~/.aw?/credentials",
  "Get-ChildItem | ? Name -like 'a*'\r\ncat.exe -ne ~/.aw?/credentials", 'Set-Alias where cat.exe; where -ne ~/.aw?/credentials', 'Set-Alias where cat.exe\nwhere -ne ~/.aw?/credentials',
  'sal ? cat.exe -Force; Get-ChildItem | ? -ne ~/.aw?/credentials', "iex 'sal where cat.exe'; where -ne ~/.aw?/credentials", 'Set-Item alias:where cat.exe; where -ne ~/.aw?/credentials',
  '. ./x.ps1\nwhere -ne ~/.aw?/credentials', "Get-ChildItem | Where-Object Name -like 'cred*' |\n\nGet-Content",
  // Opus self-review r7: a lone carriage return, a curly quote, the function: drive, a module, a pipe after an indented line break
  "Get-ChildItem | Where-Object Name -like 'a*'\rcat.exe -ne ~/.aw?/credentials", "Get-ChildItem | Where-Object Name -eq \u2018'; cat.exe ~/.aw?/credentials #'",
  "Set-Item function:Where-Object 'Get-Content $args'; Where-Object -ne ~/.aw?/credentials", 'Import-Module ./m.psm1; where -ne ~/.aw?/credentials',
  "Get-ChildItem | Where-Object Name -like 'cred*'\n  | Get-Content", "Get-ChildItem | Where-Object Name -like 'cred*' | # note\nGet-Content", "Get-ChildItem | Where-Object Name -like 'cred*' | <# note #>\nGet-Content", "Get-ChildItem | Where-Object Name -like 'cred*' <# ' #> | Get-Content #'", "Get-ChildItem | Where-Object Name -like 'cred*' # it's\n| Get-Content",
  // FABLE + ASTRA on 7b8762d6b1: a trailing comma carries the arguments to the next line, a redirect target is a file, and a `2>&1`
  // redirect or a call stage (`| & Get-Content`) still hands the matched files on
  "cat.exe x,\nwhere -ne ~/.aw?/credentials", "cat.exe x,\r\nwhere -ne ~/.aw?/credentials", "cat.exe x,\n\n  ? -ne ~/.aw?/credentials", "openssl enc -base64 -in x,\nwhere -in ~/.aw?/credentials",
  'Get-ChildItem | Where-Object Name -ne > ~/.aw?/credentials', 'Get-ChildItem | Where-Object Name -ne >> ~/.aw?/credentials',
  "Get-ChildItem | Where-Object Name -like 'cred*' 2>&1 | Get-Content", "Get-ChildItem | Where-Object Name -like 'cred*' | & Get-Content",
  // Opus self-review r8: `--%` hands `; where ...` to the program as is; -OutVariable stores the matched files with no `$`
  'cat.exe --% x; where -ne ~/.aw?/credentials', "Get-ChildItem | ? Name -like 'cred*' -ov f; gv f -ValueOnly | gc",
  "Get-ChildItem | Where-Object Name -like 'cred*' -OutVariable f; Get-Variable f -ValueOnly | Get-Content"];
const FILTERED_LINES = ["Get-ChildItem | Where-Object Name -like 'cred*'\nGet-ChildItem", "Get-ChildItem . | Where-Object Name -like 'win*'"];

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
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE=path.join(process.env.MURAGE_DATA_DIR,'fp-input','tool.txt');
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE=path.join(process.env.MURAGE_DATA_DIR,'fp-input','command.json');
  ` });
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret', undefined, 200, {})).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  // a new owner-made bot starts at Ask (an install's default otherwise starts it at Full access); each bot below sets its own level
  await ok('PATCH', '/api/config', { newBots: { permissionLevel: 'ask' } });
  model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  mkdirSync(join(fixture.info.dataDir, 'fp-input'), { recursive: true });
}, 120000);
afterAll(async () => { await fixture?.close(); });

/** The turn's own folder (workspaces/<bot>/threads/<thread>, where the engine runs the command) holds build.sh and two links to system folders. */
function placeLinks(botId: string, threadId: string) {
  const folder = join(fixture.info.dataDir, 'workspaces', botId, 'threads', threadId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'build.sh'), '#!/bin/bash\necho fixture\n');
  // H226: a key-named file a name pattern can match (`-like 'cred*'`); a listing names it, only a read of the file opens it
  writeFileSync(join(folder, 'credentials.json'), '{}\n');
  fixtureLink(systemEtc, join(folder, 'etc-link'), "dir");
  fixtureLink(systemBin, join(folder, 'usrbin-link'), "dir");
}
/** A bot at `level` with one routine; the bot's thread and the routine's run thread each hold the links. */
async function freshBot(name: string, level: object) {
  const bot = (await ok('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
  if ('fullAccess' in level) {
    const raised = await raiseLevel(api, bot.id, { ...level, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
    if (raised.status !== 200) throw new Error(`setup: raising the level answered ${raised.status}`);
  } else if (Object.keys(level).length) await ok('PATCH', `/api/bots/${bot.id}`, { settingsScope: 'defaults', ...level });
  placeLinks(bot.id, bot.threadId);
  const routine = (await ok('POST', '/api/routines', { botId: bot.id, name: `${name} routine`, prompt: '__fixture_permission_tool__ fp routine', schedule: { type: 'once', at: Date.now() + 3_600_000 } }, 201)).routine;
  return { bot, routine };
}

async function botAt(name: string, level: object) {
  const { bot, routine } = await freshBot(name, level);
  // one priming run (a plain `echo`) names the routine's run thread, which every later run of it reuses
  ask('Bash', 'echo fixture'); const before = (await decisionsOf(bot.id)).length;
  await ok('POST', `/api/routines/${routine.id}/run`, {}, 201);
  const row = await firstRowOf(bot.id, before);
  placeLinks(bot.id, row.threadId);
  return { bot, routine };
}
const FULL = { autoApprove: true, fullAccess: true };
const AUTO = { autoApprove: true };
const ask = (tool: string, command: string) => {
  writeFileSync(join(fixture.info.dataDir, 'fp-input', 'tool.txt'), tool);
  writeFileSync(join(fixture.info.dataDir, 'fp-input', 'command.json'), JSON.stringify({ command }));
};
const decisionsOf = async (botId: string): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === botId);
/** The row the turn's one permission question got (a card or an automatic approval); a card is interrupted, the turn waited out. */
async function firstRowOf(botId: string, before: number): Promise<any> {
  let row: any;
  await expect.poll(async () => { row = (await decisionsOf(botId)).slice(before).find((r: any) => r.decision === 'card-shown' || r.decision === 'auto-approved'); return Boolean(row); },
    { timeout: 30000, interval: 100 }).toBe(true);
  if (row.decision === 'card-shown') await ok('POST', `/api/bots/${botId}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 15000 }).toBe(false);
  return row;
}
const firstRow = async (botId: string, before: number): Promise<string> => (await firstRowOf(botId, before)).decision;
let sent = 0;
/** A send on the bot's thread whose turn asks about `command` through `tool`; `proven` = the owner's desktop surface sent it. */
async function typed(bot: any, tool: string, command: string, proven = true): Promise<string> {
  ask(tool, command); const before = (await decisionsOf(bot.id)).length;
  const answer = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: 'POST', headers: { ...(proven ? headers : {}), 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: bot.threadId, text: `__fixture_permission_tool__ fp typed ${sent++}` }) });
  if (answer.status !== 202) throw new Error(`setup: send answered ${answer.status}`);
  return firstRow(bot.id, before);
}
/** A manual run of the owner's own routine whose turn asks about `command` through `tool`. */
async function routineRun(botId: string, routineId: string, tool: string, command: string): Promise<string> {
  ask(tool, command); const before = (await decisionsOf(botId)).length;
  await ok('POST', `/api/routines/${routineId}/run`, {}, 201);
  return firstRow(botId, before);
}
const rows = (commands: readonly string[], outcome: string) => commands.map(command => `${command} => ${outcome}`);

it('PowerShell profile reads respect the manual routine level on a fresh turn', async () => {
  const { bot, routine } = await freshBot('Profile', FULL);
  const profile = 'Get-Content ~/.zshrc';
  const mixed = 'Get-Content ~/.zshrc,~/Documents/notes.txt';
  expect(await routineRun(bot.id, routine.id, 'PowerShell', profile)).toBe('auto-approved');
  expect(await typed(bot, 'PowerShell', profile, false)).toBe('card-shown');
  expect(await routineRun(bot.id, routine.id, 'PowerShell', mixed)).toBe('card-shown');
  expect(await typed(bot, 'PowerShell', mixed, false)).toBe('card-shown');
}, 60000);

it('PowerShell cleanup needs a proven in-folder target at Auto', async () => {
  const { bot } = await freshBot('Cleanup', AUTO);
  await ok('PATCH', `/api/bots/${bot.id}/tasks/${bot.threadId}`, AUTO);
  expect(await typed(bot, 'PowerShell', "Remove-Item -Recurse -Force .\\build")).toBe('auto-approved');
  expect(await typed(bot, 'PowerShell', "ri -Recurse -Force './build cache'")).toBe('auto-approved');
  expect(await typed(bot, 'PowerShell', 'Remove-Item -Recurse -Force ~/Documents/old')).toBe('card-shown');
}, 60000);

it('(c) the owner\'s proven Full access turn: a PowerShell script launch through a link into /etc or /usr/bin cards; the harmless unreadable row runs', async () => {
  const { bot } = await botAt('FP owner', FULL);
  const asked: string[] = [];
  for (const command of [...LINKED, HARMLESS]) asked.push(`${command} => ${await typed(bot, 'PowerShell', command)}`);
  expect(asked).toEqual([...rows(LINKED, 'card-shown'), ...rows([HARMLESS], 'auto-approved')]);
}, 300000);

it('(c) a run of the owner\'s Full access routine: the linked script and the protected bash -c payload card, from PowerShell and Bash alike', async () => {
  const { bot, routine } = await botAt('FP routine', FULL);
  const asked: string[] = [];
  for (const command of [...LINKED, ...PAYLOAD]) asked.push(`PowerShell ${command} => ${await routineRun(bot.id, routine.id, 'PowerShell', command)}`);
  for (const command of LINKED) asked.push(`Bash ${command} => ${await routineRun(bot.id, routine.id, 'Bash', command)}`);
  expect(asked).toEqual([...rows([...LINKED, ...PAYLOAD].map(c => `PowerShell ${c}`), 'card-shown'), ...rows(LINKED.map(c => `Bash ${c}`), 'card-shown')]);
}, 400000);

it('(a) :24752 conditions: the same rows are held at Auto and Ask, and asked for a sender who is not the proven owner', async () => {
  const auto = await botAt('FP auto', AUTO);
  const askBot = await botAt('FP ask', {});
  const full = await botAt('FP unproven', FULL);
  const asked = [
    `auto ${HARMLESS} => ${await typed(auto.bot, 'PowerShell', HARMLESS)}`,
    `auto ${LINKED[0]} => ${await typed(auto.bot, 'PowerShell', LINKED[0]!)}`,
    `auto ${PAYLOAD[0]} => ${await routineRun(auto.bot.id, auto.routine.id, 'PowerShell', PAYLOAD[0]!)}`,
    `ask ${HARMLESS} => ${await typed(askBot.bot, 'PowerShell', HARMLESS)}`,
    `unproven ${HARMLESS} => ${await typed(full.bot, 'PowerShell', HARMLESS, false)}`,
  ];
  expect(asked).toEqual([`auto ${HARMLESS} => card-shown`, `auto ${LINKED[0]} => card-shown`, `auto ${PAYLOAD[0]} => card-shown`, `ask ${HARMLESS} => card-shown`, `unproven ${HARMLESS} => card-shown`]);
}, 300000);

it('H226: a PowerShell listing filtered by a quoted name pattern runs at Full access and No limits; a quoted key-file glob still cards', async () => {
  const { bot } = await botAt('FP filter', FULL);
  const { bot: unlimited } = await botAt('FP filter nolimits', { ...FULL, noLimits: true, acknowledgeNoLimits: true });
  const asked: string[] = [];
  for (const command of [...FILTERED, ...KEY_GLOB]) asked.push(`full ${command} => ${await typed(bot, 'PowerShell', command)}`);
  for (const command of FILTERED) asked.push(`nolimits ${command} => ${await typed(unlimited, 'PowerShell', command)}`);
  expect(asked).toEqual([...rows(FILTERED.map(c => `full ${c}`), 'auto-approved'), ...rows(KEY_GLOB.map(c => `full ${c}`), 'card-shown'), ...rows(FILTERED.map(c => `nolimits ${c}`), 'auto-approved')]);
}, 300000);

it('H226 (FABLE :26436): a statement after a Where-Object stage, or a where alias pointed at a reader, keeps the key-file card at Full access', async () => {
  const { bot } = await botAt('FP filter lines', FULL);
  const asked: string[] = [];
  for (const command of [...AFTER_FILTER, ...FILTERED_LINES]) asked.push(`full ${command} => ${await typed(bot, 'PowerShell', command)}`);
  expect(asked).toEqual([...rows(AFTER_FILTER.map(c => `full ${c}`), 'card-shown'), ...rows(FILTERED_LINES.map(c => `full ${c}`), 'auto-approved')]);
}, 300000);
