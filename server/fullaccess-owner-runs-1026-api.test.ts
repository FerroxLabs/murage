// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-fullaccess GUARD (TOP7 GH#44/#30, MAIN-RULING FORGOTTEN-1202; rulebook 12: trust the owner, guard the edges).
// NOT a witness of a product change, and NOT a closure of TOP7. At 1.0.25 (d352563cfb), on Linux, through the owner's typed turn
// and a manual routine run only, the lane re-ran DEEPDIVE-approvals row 12 (the cmd/pwsh word) and SIMPLIFY-AUDIT-1024 rows 11
// (pre-1.0.19 routine downgrade) and 12 (routine waiver); none changed a verdict there (logs in the lane dir, not in the tree).
// DEEPDIVE rows 10, 11 (hand-off mark) and 13 and SIMPLIFY rows 10 and 13 were NOT run here. What these rows pin
// is the outcome the owner sees, so a later change cannot bring turn-by-turn cards back: the owner's typed turn (G1) and a
// manual run of the owner's own routine (G2) on a Full access bot run everyday, unread and cmd-folder commands with no card,
// and a Full access bot and routine stored in the pre-1.0.19 shape run like an edited twin (G3; it guards the load-time pin
// in routines.ts that makes the old routine explicit, NOT the no-limits-origin.ts legacy branch, which that pin bypasses).
// A delete outside the folder still cards (`no-grant`, the Stop line: "outranks every mode, Full access included").
// Not reached here: Windows hosts (a PowerShell dialect), scheduled/webhook/unattended routine starts, hand-offs, No limits.
// Real server, real path: POST /api/bots/:id/messages or POST /api/routines/:id/run -> the turn -> the fake engine asks the
// permission prompt tool about one command -> autoVerdict (server/auto-approve.ts) -> GET /api/decisions. Nothing runs.
// The pre-1.0.19 shape is a copied 1.0.18 record (as no-limits-upgrade-api.test.ts builds one): the bot is raised through the
// confirm card, then its level provenance and its routine's stored mode are removed from the data files before the next boot.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

const FOLDER_PAIRS = [
  ['bash ./app/build.sh', 'bash ./cmd/build.sh'], ['cd app && bash ./build.sh', 'cd cmd && bash ./build.sh'],
  ['cp ./app/a "$DEST/x"', 'cp ./cmd/a "$DEST/x"'], ['touch "$D/app/x"', 'touch "$D/cmd/x"'], ['sh ./tools/node/setup.sh', 'sh ./tools/pwsh/setup.sh'],
] as const;
const RUNS = ['ls -la', 'cp ./app/a /usr/local/lib/x', 'eval "$X"', 'bash -c "$CMD"', ...FOLDER_PAIRS.flat()];
const STOP_LINE = ['rm -rf "$OUT/scripts"'];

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
async function authenticate() { headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret', undefined, 200, {})).secret }; }

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const dir=process.env.MURAGE_DATA_DIR;
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE=path.join(dir,'q26-input','command.json');
    // on the boot after the test names its bots: drop their level provenance and their routines' stored mode (the 1.0.18 shape)
    const marker=path.join(dir,'q26-legacy.json'), file=path.join(dir,'bots.json');
    if(fs.existsSync(marker)&&fs.existsSync(file)){
      const ids=JSON.parse(fs.readFileSync(marker,'utf8')); const saved=JSON.parse(fs.readFileSync(file,'utf8')); const bots=Array.isArray(saved)?saved:saved.bots;
      for(const bot of bots.filter(row=>ids.includes(row.id))) for(const holder of [bot,...(bot.tasks??[])]){ delete holder.permissionRev; delete holder.permissionPrev; delete holder.permissionExplicit; }
      fs.writeFileSync(file,JSON.stringify(saved));
      const rfile=path.join(dir,'routines.json');
      if(fs.existsSync(rfile)){ const rs=JSON.parse(fs.readFileSync(rfile,'utf8')); const list=Array.isArray(rs)?rs:rs.routines;
        for(const r of list.filter(row=>ids.includes(row.botId))){ delete r.permissionMode; delete r.permissionExplicit; delete r.permissionInherited; delete r.permissionPending; }
        fs.writeFileSync(rfile,JSON.stringify(rs)); }
      fs.rmSync(marker);
    }
  ` });
  await authenticate();
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  mkdirSync(join(fixture.info.dataDir, 'q26-input'), { recursive: true });
}, 120000);
afterAll(async () => { await fixture?.close(); });

/** A Full access bot with one routine. */
async function botWithRoutine(name: string) {
  const bot = (await ok('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
  const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
  if (raised.status !== 200) throw new Error(`setup: raising to Full access answered ${raised.status}`);
  const routine = (await ok('POST', '/api/routines', { botId: bot.id, name: `${name} routine`, prompt: '__fixture_permission_tool__ q26 routine', schedule: { type: 'once', at: Date.now() + 3_600_000 } }, 201)).routine;
  return { bot, routine };
}
const input = (command: string) => writeFileSync(join(fixture.info.dataDir, 'q26-input', 'command.json'), JSON.stringify({ command }));
const decisionsOf = async (botId: string): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === botId);
/** `decision:source` of the row the turn's one permission question got. */
async function firstRow(botId: string, before: number): Promise<string> {
  let row: any;
  await expect.poll(async () => { row = (await decisionsOf(botId)).slice(before).find((r: any) => r.decision === 'card-shown' || r.decision === 'auto-approved'); return Boolean(row); },
    { timeout: 30000, interval: 100 }).toBe(true);
  if (row.decision === 'card-shown') await ok('POST', `/api/bots/${botId}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 15000 }).toBe(false);
  return `${row.decision}:${row.source}`;
}
/** The owner's proven desktop send whose turn asks about `command`. */
async function typedAsks(bot: any, command: string, n: number): Promise<string> {
  input(command); const before = (await decisionsOf(bot.id)).length;
  await ok('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_permission_tool__ q26 typed ${n}` }, 202);
  return firstRow(bot.id, before);
}
/** A run of the owner's own routine whose turn asks about `command`. */
async function routineAsks(botId: string, routineId: string, command: string): Promise<string> {
  input(command); const before = (await decisionsOf(botId)).length;
  await ok('POST', `/api/routines/${routineId}/run`, {}, 201);
  return firstRow(botId, before);
}
const expected = (commands: readonly string[], outcome: string) => commands.map(command => `${command} => ${outcome}`);

it('G1 the owner\'s typed Full access turn runs everyday, unread and cmd-folder commands with no card; the Stop line still holds', async () => {
  const { bot } = await botWithRoutine('Q26 typed');
  const asked: string[] = [];
  for (const [n, command] of [...RUNS, ...STOP_LINE].entries()) asked.push(`${command} => ${await typedAsks(bot, command, n)}`);
  expect(asked).toEqual([...expected(RUNS, 'auto-approved:full-access'), ...expected(STOP_LINE, 'card-shown:no-grant')]);
}, 400000);

it('G2 a run of the owner\'s own routine on that bot runs the same commands; the Stop line still holds', async () => {
  const { bot, routine } = await botWithRoutine('Q26 routine');
  const asked: string[] = [];
  for (const command of [...RUNS, ...STOP_LINE]) asked.push(`${command} => ${await routineAsks(bot.id, routine.id, command)}`);
  expect(asked).toEqual([...expected(RUNS, 'auto-approved:full-access'), ...expected(STOP_LINE, 'card-shown:no-grant')]);
}, 400000);

it('G3 Full access set before 1.0.19 (no level provenance, routine without a stored mode): the owner\'s routine runs like its edited twin', async () => {
  const edited = await botWithRoutine('Q26 edited full');
  const legacy = await botWithRoutine('Q26 legacy full');
  writeFileSync(join(fixture.info.dataDir, 'q26-legacy.json'), JSON.stringify([legacy.bot.id]));
  await fixture.restart(); await authenticate();
  const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, 'bots.json'), 'utf8'));
  const profiles = Array.isArray(saved) ? saved : saved.bots;
  const shape = (id: string) => { const row = profiles.find((bot: any) => bot.id === id); return { fullAccess: row?.fullAccess, explicit: row?.permissionExplicit === true || (row?.permissionRev ?? 0) > 0 }; };
  // setup check: the legacy bot still shows Full access with no level provenance (explicitPermission false); the edited twin keeps it
  if (JSON.stringify([shape(legacy.bot.id), shape(edited.bot.id)]) !== JSON.stringify([{ fullAccess: true, explicit: false }, { fullAccess: true, explicit: true }])) {
    throw new Error(`setup: legacy shape not built ${JSON.stringify([shape(legacy.bot.id), shape(edited.bot.id)])}`);
  }
  const asked = [`edited => ${await routineAsks(edited.bot.id, edited.routine.id, 'ls -la')}`, `legacy => ${await routineAsks(legacy.bot.id, legacy.routine.id, 'ls -la')}`];
  expect(asked).toEqual(['edited => auto-approved:full-access', 'legacy => auto-approved:full-access']);
}, 240000);

