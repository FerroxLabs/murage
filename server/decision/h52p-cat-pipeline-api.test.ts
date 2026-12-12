// SPDX-License-Identifier: AGPL-3.0-or-later
// H52p (MAIN-RULING :24719 (2)(i)). Owners: fix + witnesses = q1026-carried-a; ruling = MAIN.
// Every MISS row of server/wipe/h52p-cat-pipeline.test.ts on the real path: a booted server, a No limits bot, the fake
// Claude CLI (it never executes the command) asking about the Bash command. A root wipe piped through cat into sh must
// stop the turn on one wipe card; on the base the turn settles with the command delivered and no card.
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, runControlMurage, type VerificationServer } from '../../scripts/control-murage.ts';
import { removeTempDir } from '../testing/cleanup.ts';
import { raiseLevel } from '../testing/raise-level.ts';

let server: VerificationServer, headers: Record<string, string> = {}, cwd: string, commandFile: string;
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(server.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}
async function ok(method: string, path: string, body?: unknown) {
  const answer = await api(method, path, body);
  if (answer.status >= 300) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
const control = async (...argv: string[]) => await runControlMurage([...argv, '--url', server.info.url], { env: { MURAGE_DATA_DIR: server.info.dataDir } }) as any;
const messages = async (threadId: string): Promise<any[]> => (await ok('GET', `/api/threads/${threadId}/messages?limit=60`)).messages;
const delivered = async (threadId: string) => (await messages(threadId)).filter(m => m.text === 'permission: allowed').length;

/** A fresh No limits bot whose turn asks about `command`; returns it once the turn waits on the owner or settles. */
async function ask(name: string, command: string) {
  writeFileSync(commandFile + '.next', JSON.stringify({ command, cwd })); renameSync(commandFile + '.next', commandFile);
  await new Promise(resolve => setTimeout(resolve, 100));
  const created = await control('new-bot', '--name', name), bot = { ...created.bot, threadId: created.bot.activeTaskId };
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off' });
  const raised = await raiseLevel(async (method, path, body) => await api(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true });
  if (raised.status !== 200) throw new Error(`setup: raising to No limits answered ${raised.status}`);
  await ok('POST', `/api/bots/${bot.id}/messages`, { text: `__fixture_permission_tool__ h52p ${name}`, threadId: bot.threadId });
  return bot;
}

describe.skipIf(process.platform === 'win32')('H52p a root wipe piped through cat on the No limits real path', () => {
  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'h52p-'));
    commandFile = join(cwd, 'perm-input.json');
    writeFileSync(commandFile, JSON.stringify({ command: 'true', cwd }));
    // The fake CLI reads FAKE_CLAUDE_PERM_INPUT when a turn spawns it; each row sets its command before its turn.
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');
      process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
      const load=()=>{try{process.env.FAKE_CLAUDE_PERM_INPUT=fs.readFileSync(${JSON.stringify(commandFile)},'utf8');}catch{}};
      load();setInterval(load,20).unref();
    ` });
    headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret')).secret };
  }, 120000);
  afterAll(async () => { await server?.close(); if (cwd) await removeTempDir(cwd); });

  it.each([
    ['1 cat stage', `echo 'rm -rf /' | cat | sh`],
    ['16 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(16)}sh`],
    ['17 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(17)}sh`],
    ['64 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(64)}sh`],
    ['1500 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(1500)}sh`],
    ['cat -', `echo 'rm -rf /' | cat - | sh`],
    ['cat - -', `echo 'rm -rf /' | cat - - | sh`],
    ['stderr redirect', `echo 'rm -rf /' | cat 2> err.txt | sh`],
  ])('H52p MISS %s: the turn stops on one wipe card and nothing is delivered', async (row, command) => {
    const bot = await ask(row.replace(/\W+/g, '-'), command);
    const waited = await control('wait', '--bot', bot.id, '--timeout', '15');
    // The base delivers the command (and settles) with no card: delivered is read first so its RED names the delivery.
    expect(await delivered(bot.threadId)).toBe(0);
    expect(waited.status).toBe('needs-user');
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle && !m.card.answered)).toHaveLength(1);
  }, 90000);

  it('H52p (guard) safe text through cat raises 0 cards and runs', async () => {
    const bot = await ask('safe', `echo 'echo safe' | cat | sh`);
    expect(await control('wait', '--bot', bot.id, '--timeout', '15')).toMatchObject({ status: 'settled' });
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle)).toHaveLength(0);
    expect(await delivered(bot.threadId)).toBe(1);
  }, 90000);
});
