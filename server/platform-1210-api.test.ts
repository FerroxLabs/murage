// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SP14 + SP16 (lane q1026-fix-platform3), on a started server through the owner's message route and the real Claude driver
// (the fake CLI writes down the argv and prompt it was started with). Owners: these rows, server/bot-cwd.ts homeOrRoot and
// server/memcore/notes.ts noteLine = q1026-fix-platform3. No command text is executed.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

let fixture: VerificationServer, desktop: Record<string, string>;
const scratch = mkdtempSync(join(tmpdir(), 'murage-platform-1210-'));
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
const dumps = (): Array<{ argv: string[] } & Record<string, unknown>> => {
  try { return readFileSync(fixture.fixtureDumpLogPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
};
/** One owner message in the bot's own chat; the dump of the engine start that carried it. */
async function turn(bot: { id: string; threadId: string }, text: string) {
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBeLessThan(300);
  let found: ({ argv: string[] } & Record<string, unknown>) | undefined;
  await expect.poll(() => (found = dumps().find(dump => JSON.stringify(dump).includes(text))) !== undefined, { timeout: 60000 }).toBe(true);
  return found!;
}
const addDirs = (argv: string[]) => argv.flatMap((arg, i) => arg === '--add-dir' ? [argv[i + 1]!] : []);
async function bot(name: string, cwd?: string) {
  const instance = (await api('GET', '/api/instances')).body.instances.find((row: any) => row.instanceId === 'verification');
  const made = (await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: instance.models.options[0].id } })).body.bot;
  expect((await api('PATCH', `/api/bots/${made.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', ...(cwd ? { cwd } : {}) })).status).toBe(200);
  return made as { id: string; threadId: string; autoApprove?: boolean };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: "process.env.MURAGE_MEMCORE='1';process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';" });
  const secret = (await api('GET', '/api/desktop-secret', undefined, {})).body.secret;
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret };
  // Auto: the level where a bot's own folders are handed to the engine without an ask (index.ts grantedDirs)
  expect((await api('PATCH', '/api/config', { newBots: { permissionLevel: 'auto' } })).status).toBe(200);
}, 180000);
afterAll(async () => { await fixture?.close(); });

it('SP14 a bot folder that is the home folder under another spelling is never handed to the engine; an ordinary folder still is', async () => {
  // The server's home is its fixture HOME (the launcher gives the child HOME = its data folder). The other spelling here is a link to it:
  // on Linux that is the spelling a case-sensitive volume has; on a Mac or Windows `/Users/Owner` for `/Users/owner` resolves the same way.
  const home = realpathSync.native(fixture.info.dataDir);
  const alias = join(scratch, 'Home-Spelled-Another-Way');
  symlinkSync(home, alias, 'dir');
  const plain = join(scratch, 'plain-project'); mkdirSync(plain);
  const homeBot = await bot('SP14 home spelled', alias), plainBot = await bot('SP14 plain folder', plain);
  // each conversation runs in a folder of its own, so the bot's folder is a folder OUTSIDE the turn's and only the home rule decides
  for (const [made, name] of [[homeBot, 'home-chat'], [plainBot, 'plain-chat']] as const) {
    const chat = join(scratch, name); mkdirSync(chat);
    expect((await api('PATCH', `/api/bots/${made.id}/tasks/${made.threadId}`, { cwd: chat })).status).toBe(200);
  }
  const homeTurn = await turn(homeBot, 'SP14-home-alias-turn'), plainTurn = await turn(plainBot, 'SP14-plain-folder-turn');
  const granted = (argv: string[]) => addDirs(argv).map(dir => { try { return realpathSync.native(dir); } catch { return dir; } });
  expect({ home: granted(homeTurn.argv).includes(home), plain: granted(plainTurn.argv).includes(realpathSync.native(plain)) }, JSON.stringify({ home, homeDirs: addDirs(homeTurn.argv), plainDirs: addDirs(plainTurn.argv), cwd: [homeTurn.cwd, plainTurn.cwd] }))
    .toEqual({ home: false, plain: true });
}, 180000);

it('SP16 a pinned note carries its date in the owner\'s zone, the zone of the same prompt\'s clock line', async () => {
  // Pick an owner zone whose date differs from UTC right now (UTC+14 from 10:00Z, UTC-11 before 11:00Z), so the two dates cannot agree.
  const now = new Date(), utcDay = now.toISOString().slice(0, 10);
  const dayIn = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const zone = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'].find(candidate => dayIn(candidate) !== utcDay)!;
  expect((await api('PUT', '/api/owner/timezone', { timeZone: zone })).body.timeZone).toBe(zone);
  const text = 'The fixture keeps saffron lanterns for tomorrow.';
  const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'sp16-owner-zone', text });
  expect(kept.status).toBe(200);
  const noteBot = await bot('SP16 note date');
  const dump = JSON.stringify(await turn(noteBot, 'SP16-note-date-turn'));
  // the dump is JSON: the note line is `[<date>] <text>` inside a string
  const dates = [...dump.matchAll(/\[(\d{4}-\d{2}-\d{2})\] The fixture keeps saffron lanterns/g)].map(match => match[1]);
  const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now());
  expect({ zone, dates: [...new Set(dates)] }).toEqual({ zone, dates: [localDay] });
}, 180000);

// UTC-11 is a day behind UTC midnight (the read used to land on the 31st: the base-RED row); UTC+14 is a day ahead of UTC noon (an uncorrected
// noon lands on the 2nd): that row is GREEN on base by design and guards the fix's own offset term (mutants M16RU-OFFSET / M16RU-ZONE)
it.each(['Pacific/Pago_Pago', 'Pacific/Kiritimati'])('SP16-RE-UPGRADE %s a step-back notebook line comes back on its own date in the owner\'s zone: the note list and the prompt both say that day', async zone => {
  // Its own server: the bring-over reads the notebook only when the core file is made, so the core switch is off until the notebook is there.
  const SWITCH = 'memcore-switch-on', text = 'The fixture keeps indigo kites in the loft.', broken = 'The fixture keeps a hand-edited date.';
  // The owner CHOSE the zone in Settings; the computer stays on its own (UTC here). The notebook is read when the core opens, at the memory
  // routes' import (memory/routes.ts), before the server applies the chosen zone, so the read takes it from the saved config.
  const own = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';` });
  try {
    const owner = async () => ({ 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(own.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret });
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(own.info.url + path, { method, headers: { ...await owner(), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => null) as any };
    };
    expect((await call('PUT', '/api/owner/timezone', { timeZone: zone })).body?.timeZone).toBe(zone);
    const instance = (await call('GET', '/api/instances')).body.instances.find((row: any) => row.instanceId === 'verification');
    const made = (await call('POST', '/api/bots', { name: 'SP16 notebook', modelSelection: { instanceId: 'verification', model: instance.models.options[0].id } })).body.bot as { id: string; threadId: string };
    expect((await call('PATCH', `/api/bots/${made.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
    await own.stop();
    const memory = join(own.info.dataDir, 'workspaces', made.id, 'memory');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'from-1.0.25.md'), ['# Notes from Murage 1.0.25', `- ${text} (2026-11-01, direct:${made.id}, pinned)`, `- ${broken} (2026-13-01, direct:${made.id}, pinned)`, ''].join('\n'));
    writeFileSync(join(own.info.dataDir, SWITCH), '1');
    // a hand-edited line whose date is not a date (below) must never stop the server from starting (guards the fix's NaN path; base never threw)
    let started = true; try { await own.restart(); } catch { started = false; }
    expect(started, 'a notebook date that is not one never stops the server').toBe(true);
    expect((await call('GET', '/api/owner/timezone')).body, 'fixture: the chosen zone outlives the restart').toMatchObject({ timeZone: zone, chosen: true });
    const listed = ((await call('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).filter((note: any) => note.text === text);
    // a hand-edited line whose date is not a date still comes back (dated now): the core opens, nothing throws
    expect(((await call('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).filter((note: any) => note.text === broken).length, 'a date that is not one never stops the core').toBe(1);
    const ownerDay = (at: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    const prompt = 'SP16-re-upgrade-turn';
    expect((await call('POST', `/api/bots/${made.id}/messages`, { text: prompt, threadId: made.threadId })).status).toBeLessThan(300);
    let dump = '';
    await expect.poll(() => { try { dump = readFileSync(own.fixtureDumpLogPath, 'utf8').split('\n').find(line => line.includes(prompt)) ?? ''; } catch { dump = ''; } return dump !== ''; }, { timeout: 60000 }).toBe(true);
    const shown = [...dump.matchAll(/\[(\d{4}-\d{2}-\d{2})\] The fixture keeps indigo kites/g)].map(match => match[1]);
    expect({ listed: listed.map((note: any) => ownerDay(note.at)), shown: [...new Set(shown)] }).toEqual({ listed: ['2026-11-01'], shown: ['2026-11-01'] });
  } finally { await own.close(); }
}, 300000);
