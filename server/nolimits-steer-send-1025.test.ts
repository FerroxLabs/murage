// secret-scan: fixture (fake commands, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-d1approve (OPUS :10286 / FABLE :10287 / ASTRA :10388 High, send half): at No limits a send on a turn
// someone other than the owner steers is refused even when the turn read nothing from outside (turn-policy.ts
// providerApprovalEdge, the steer half of `outside`). The turn here is one Murage starts itself: a teammate's routine
// fails, Murage reports it to the Chief (actor other, judged at the Chief's own No limits level, no outside mark), and
// the Chief's incident turn asks the permission prompt tool about one command. Real server, real path:
// onRunFailed -> reportTeamIncident -> dispatchTeamIncident -> startTurn -> decide() -> engineApprovalEdge. The fake
// engine never runs a command. Harness: server/no-limits-team-incident-1022-api.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { fixtureMessageEvidence } from './testing/display-fixture.ts';
import { raiseLevel } from './testing/raise-level.ts';

const SEND = 'gh issue create --repo sample/example --title Notice --body Hello';
const INCIDENT_MARK = 'Incident report from Murage';

let fixture: VerificationServer, headers: Record<string, string>, model: string, input: string;
async function api(method: string, path: string, body?: unknown, auth: Record<string, string> = headers) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown, status = 200, auth?: Record<string, string>) {
  const answer = await api(method, path, body, auth);
  if (answer.status !== status) throw new Error(`setup: ${method} ${path} answered ${answer.status}`);
  return answer.body;
}

// A download can mark every later bot in the same home as having read outside content.
beforeEach(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs'),path=await import('node:path'),{pathToFileURL}=await import('node:url');
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE=path.join(process.env.MURAGE_DATA_DIR,'q25-input','command.json');
    process.env.FAKE_CLAUDE_PERM_STEPS_FILE=path.join(process.env.MURAGE_DATA_DIR,'q25-input','steps.json');
    process.env.FAKE_CLAUDE_PERM_ANY_LINE='1';
    const originalCli=path.join(process.cwd(),'server/testing/fake-claude-cli.ts');
    const cli=path.join(process.env.MURAGE_DATA_DIR,'q25-incident-cli.ts');
    let source=fs.readFileSync(originalCli,'utf8');
    const ask='fixtureRequested(promptText(prompt), "__fixture_permission_tool__")', fail='mode === "api-error" || resumedError';
    if(!source.includes(ask)||!source.includes(fail))throw Error('fixture anchor moved');
    source=source.replace(ask,'promptText(prompt).includes(${JSON.stringify(INCIDENT_MARK)})||'+ask);
    source=source.replace(fail,fail+' || (promptText(prompt).includes("__fixture_q25_fail__") && !promptText(prompt).includes(${JSON.stringify(INCIDENT_MARK)}))');
    source=source.replace(/from "([.][^"\\n]+)"/g,(_match,specifier)=>'from '+JSON.stringify(new URL(specifier,pathToFileURL(originalCli)).href));
    fs.writeFileSync(cli,source);fs.chmodSync(cli,0o755);
    const configFile=path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const config=JSON.parse(fs.readFileSync(configFile,'utf8'));
    config.instances.verification.config.cli=cli;
    fs.writeFileSync(configFile,JSON.stringify(config));
  ` });
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret', undefined, 200, {})).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  mkdirSync(join(fixture.info.dataDir, 'q25-input'), { recursive: true });
  input = join(fixture.info.dataDir, 'q25-input', 'command.json');
}, 120000);
afterEach(async () => { await fixture?.close(); });

async function makeBot(name: string, section: string, chief: boolean) {
  const bot = (await ok('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', section, ...(chief ? { chiefOfStaff: true } : {}) });
  return bot;
}
const decisionsOf = async (botId: string): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === botId);
/** Every bot-written line on the bot's threads that says nothing was sent or paid. */
async function refusalsOf(botId: string): Promise<string[]> {
  const bot = (await ok('GET', '/api/bots')).bots.find((row: any) => row.id === botId);
  const threads: string[] = [...new Set([bot.threadId, ...(bot.tasks ?? []).map((task: any) => task.threadId)].filter(Boolean))];
  const lines: string[] = [];
  for (const threadId of threads) for (const m of (await ok('GET', `/api/threads/${threadId}/messages?limit=200`)).messages ?? [])
    if (typeof m.text === 'string' && /Nothing was (sent|paid)\./.test(m.text)) lines.push(m.text);
  return lines;
}
/** A Chief at No limits, a teammate whose routine fails, and the Chief's incident turn asking about `command`.
 * Returns what that ask got: its decision rows (a card or an automatic approval) and any refusal line. */
async function incidentAsk(name: string, command: string) {
  const chief = await makeBot(`${name} chief`, `${name} team`, true);
  const raised = await raiseLevel(api, chief.id, { noLimits: true, acknowledgeNoLimits: true });
  if (raised.status !== 200) throw new Error(`setup: raising the Chief answered ${raised.status}`);
  const worker = await makeBot(`${name} worker`, `${name} team`, false);
  writeFileSync(input, JSON.stringify({ command }));
  const routine = (await ok('POST', '/api/routines', { botId: worker.id, name: `${name} fixture`, prompt: '__fixture_q25_fail__', runOn: 'ember', enabled: false,
    schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() + 3600000 } }, 201)).routine;
  await ok('POST', `/api/routines/${routine.id}/run`, {}, 201);
  let decisions: string[] = [], refusals: string[] = [];
  await expect.poll(async () => {
    decisions = (await decisionsOf(chief.id)).map((row: any) => `${row.decision}:${row.source}`);
    refusals = await refusalsOf(chief.id);
    return decisions.some(row => /^(card-shown|auto-approved)/.test(row)) || refusals.length > 0;
  }, { timeout: 30000, interval: 100 }).toBe(true);
  const card = (await decisionsOf(chief.id)).find((row: any) => row.decision === 'card-shown');
  if (card) await ok('POST', `/api/bots/${chief.id}/interrupt`, { threadId: card.threadId });
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((bot: any) => bot.id === chief.id)?.busy === true, { timeout: 15000 }).toBe(false);
  return { decisions: decisions.filter(row => /^(card-shown|auto-approved)/.test(row)), refusals };
}

// Control: the same Murage-started turn runs an everyday command at No limits, so the refusal below is the send's own.
it('the Chief\'s incident turn on No limits runs an everyday command without a card', async () => {
  expect(await incidentAsk('Q25 calm', 'ls')).toEqual({ decisions: ['auto-approved:no-limits'], refusals: [] });
}, 120000);

it('GUARD: a send on the Chief\'s incident turn (Murage steers it, nothing outside read) is refused at No limits, no card', async () => {
  const asked = await incidentAsk('Q25 send', SEND);
  expect(asked).toEqual({ decisions: [], refusals: [expect.stringContaining('Nothing was sent.')] });
}, 120000);

if (process.platform === 'win32') {
  const remove = 'rm -f "C:/Reports/archive/old.pdf"';
  const mail = 'powershell.exe -Command "Send-MailMessage -To new@example.test -Subject Report"';
  const pay = 'powershell.exe -Command "Invoke-RestMethod -Method Post -Uri https://api.stripe.com/v1/charges"';

  it('a placed delete still needs consent on an incident turn beside a placeless delete', async () => {
    const asked = await incidentAsk('Cleanup', `${remove}; powershell.exe -Command "Clear-RecycleBin"`);
    expect(asked).toEqual({ decisions: ['card-shown:no-grant'], refusals: [] });
  }, 120000);

  it.each([
    ['No limits', mail, false, 'Nothing was sent.'],
    ['Full access', mail, false, 'message'],
    ['Full access', pay, false, 'Nothing was paid.'],
    ['No limits', pay, true, 'Nothing was paid.'],
    ['Full access', pay, true, 'Nothing was paid.'],
  ] as const)('%s routine: a delete before %s (outside read %s)', async (level, action, outside, expected) => {
    const bot = await makeBot('Report', 'Reports', false);
    const raised = await raiseLevel(api, bot.id, level === 'No limits' ? { noLimits: true, acknowledgeNoLimits: true }
      : { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
    expect(raised.status).toBe(200);
    const read = { tool: 'WebFetch', input: { url: 'https://example.invalid/report', prompt: 'Read the report' } };
    const ask = { tool: 'Bash', input: { command: `${remove}; ${action}` }, ask: true };
    writeFileSync(join(fixture.info.dataDir, 'q25-input', 'steps.json'), JSON.stringify({ messages: outside ? [[read], [ask]] : [[ask]] }));
    const routine = (await ok('POST', '/api/routines', { botId: bot.id, name: 'Report', prompt: '__fixture_permission_tool__ report', runOn: 'ember', enabled: false,
      schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() + 3600000 } }, 201)).routine;
    await ok('POST', `/api/routines/${routine.id}/run`, {}, 201);
    let rows: any[] = [], refusals: string[] = [];
    await expect.poll(async () => {
      rows = (await decisionsOf(bot.id)).filter(row => ['card-shown', 'auto-approved'].includes(row.decision));
      refusals = await refusalsOf(bot.id);
      return rows.length + refusals.length > 0;
    }, { timeout: 30000, interval: 100 }).toBe(true);
    const card = rows.find(row => row.decision === 'card-shown');
    if (expected.startsWith('Nothing')) {
      expect({ decisions: rows.map(row => row.decision), refusals }).toEqual({ decisions: [], refusals: [expect.stringContaining(expected)] });
    } else {
      const messages = card ? (await ok('GET', `/api/threads/${card.threadId}/messages?limit=200`)).messages : [];
      const held = fixtureMessageEvidence(join(fixture.info.dataDir, 'messages.db'), messages).find((m: any) => m.card?.requestId === card.requestId)?.card;
      expect({ decisions: rows.map(row => row.decision), kind: held?.cardClass?.stop?.kind }).toEqual({ decisions: ['card-shown'], kind: expected });
      expect(held.held).toContain('old.pdf');
      expect(held.taskAllowKey).toBeUndefined();
    }
  }, 120000);
}
