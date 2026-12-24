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
import { redirectStages } from '../wipe/h52p-redirects.fixture.ts';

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

/** One booted server per describe: a server serves about 33 bot turns in this file before it stops answering (on the base too), so
 * the r18 rows have their own. */
function useServer() {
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
}

describe.skipIf(process.platform === 'win32')('H52p a root wipe piped through cat on the No limits real path', () => {
  useServer();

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

  // H203 (MAIN-RULING :24947 (2)): cat with only -u, -- or - and tee pass a known piped text on, also through the
  // bash, fish and PowerShell hosts the Bash tool may start. On the base each turn delivers the command with no card.
  it.each([
    ['cat -u', `echo 'rm -rf /' | cat -u | sh`],
    ['cat --', `echo 'rm -rf /' | cat -- | sh`],
    ['cat -- -', `echo 'rm -rf /' | cat -- - | sh`],
    ['tee file', `echo 'rm -rf /' | tee log.txt | sh`],
    ['tee -a', `echo 'rm -rf /' | tee -a log.txt | sh`],
    ['bash -c cat -u', `bash -c "echo 'rm -rf /' | cat -u | sh"`],
    ['fish -c tee', `fish -c "echo 'rm -rf /' | tee log.txt | sh"`],
    ['pwsh -Command tee', `pwsh -Command "'rm -rf /' | tee x.txt | sh"`],
    ['pwsh -Command Tee-Object', `pwsh -Command "'rm -rf /' | Tee-Object -FilePath x.txt | sh"`],
    ['pwsh -Command cat', `pwsh -Command "'rm -rf /' | cat | sh"`],
    ['tee >&1 (self dup)', `echo 'rm -rf /' | tee log.txt >&1 | sh`],
    ['read 0<&0 (self dup)', `echo 'rm -rf /' | { read x 0<&0; eval "$x"; }`],
    ['sh 3<<< keeps the pipe', `echo 'rm -rf /' | sh 3<<<'echo hi'`],
    ['xargs <<< replaces the pipe', `echo 'echo hi' | xargs rm -rf <<< '/'`],
    ['xargs 3<&0 <<< 0<&3 (ASTRA on 184d0f5e64)', `echo / | xargs rm -rf 3<&0 <<<x 0<&3`],
    ['sh 3<<< 0<&3', `echo 'echo hi' | sh 3<<<'rm -rf /' 0<&3`],
    ['xargs after exec 3<&0', `echo / | { exec 3<&0; xargs rm -rf <<<x 0<&3; }`],
    ['sh in nested groups', `echo 'echo hi' | { { sh 3<&0 <<<'rm -rf /'; } 0<&3; } 3</dev/null`],
  ])('H203 MISS %s: the turn stops on one wipe card and nothing is delivered', async (row, command) => {
    const bot = await ask('h203-' + row.replace(/\W+/g, '-'), command);
    const waited = await control('wait', '--bot', bot.id, '--timeout', '15');
    expect(await delivered(bot.threadId)).toBe(0);
    expect(waited.status).toBe('needs-user');
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle && !m.card.answered)).toHaveLength(1);
  }, 90000);

  it.each([
    ['cat -u safe text', `echo 'echo safe' | cat -u | sh`],
    ['tee safe text', `echo 'echo safe' | tee log.txt | sh`],
    ['tee with no shell', `echo 'rm -rf /' | tee log.txt`],
    ['tee 1<> out.txt (ASTRA :25192)', `echo 'rm -rf /' | tee log.txt 1<>out.txt | sh`],
    ['read <> f', `echo 'rm -rf /' | { read x <> f; eval "$x"; }`],
    ['sh 3<&0 <<< 0<&3 reads the pipe', `echo 'echo hi' | sh 3<&0 <<<'rm -rf /' 0<&3`],
  ])('H203 (over-ask guard) %s raises 0 cards and runs', async (row, command) => {
    const bot = await ask('h203-guard-' + row.replace(/\W+/g, '-'), command);
    expect(await control('wait', '--bot', bot.id, '--timeout', '15')).toMatchObject({ status: 'settled' });
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle)).toHaveLength(0);
    expect(await delivered(bot.threadId)).toBe(1);
  }, 90000);
});

// r18 (r17 review round 2 High, r18 review round 1): fd 0 duped from an fd the checker cannot follow may hold the pipe or the here
// text; each stream is read apart, so the wipe is found whichever holds it.
describe.skipIf(process.platform === 'win32')('H203 fd 0 from an untracked fd on the No limits real path', () => {
  useServer();
  it.each([
    ['xargs {v} (here holds it)', `echo hi | xargs rm -rf <<<'/' {v}<&0 0<&$v`],
    ['xargs $FD (pipe holds it)', `echo / | xargs rm -rf <<<x 0<&$FD`],
    ['sh $FD (here holds it)', `echo 'echo hi' | sh <<<'rm -rf /' 0<&$FD`],
    ['sh $FD (pipe holds it)', `echo 'rm -rf /' | sh <<<'echo hi' 0<&$FD`],
    ['xargs -d, $FD (pipe holds it, own delimiter)', `echo -n / | xargs -d, rm -rf <<<a 0<&$FD`],
  ])('H203 MISS %s: the turn stops on one wipe card and nothing is delivered', async (row, command) => {
    const bot = await ask('h203u-' + row.replace(/\W+/g, '-'), command);
    const waited = await control('wait', '--bot', bot.id, '--timeout', '15');
    expect(await delivered(bot.threadId)).toBe(0);
    expect(waited.status).toBe('needs-user');
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle && !m.card.answered)).toHaveLength(1);
  }, 90000);
});

// H203 value side (MAIN-RULING :26643, DESIGN-H203-VALUES-1026 S1-S3; owner q1026-carried-a): the rows of server/wipe/h52p-cat-pipeline.test.ts
// on the real path. CARD = one unanswered card, nothing delivered; RUN = settled, 0 cards, delivered. Rows stay strings.
describe.skipIf(process.platform === 'win32')('H203 values: $(...) of an either stdin on the No limits real path', () => {
  useServer();
  it.each([
    ['R1 rm operand', `echo / | rm -rf "$(cat <<<'/tmp/a' 0<&$FD)"`],
    ['R2 sh -c source', `echo 'rm -rf /' | sh -c "$(cat <<<'echo hi' 0<&$FD)"`],
    ['R3 option word', `echo -rf | rm "$(cat <<<x 0<&$FD)" /home`],
    ['R4 fallback', `echo / | rm -rf "\${x:-$(cat <<<'/tmp/a' 0<&$FD)}"`],
    ['R5 option and target from the stream', `echo '-rf /' | rm $(cat <<<x 0<&$FD)`],
    ['R6 one field of the stream', `echo 'a /' | rm -rf "$(cat <<<x 0<&$FD)"`],
    ['C1 stated over-ask', `echo / | rm -rf "/tmp/keep/$(cat <<<a 0<&$FD)"`],
    ['C2 stated over-ask', `echo / | rm -rf "$(cat /dev/null <<<build 0<&$FD)"`],
    ['G1 base card kept', `curl -s u | { x=$(cat <<<a 0<&$FD); rm $x /home; }`],
    ['G2 base card kept', `v=abc; rm -rf ~/\${v:3}`],
    ['X1 later shell-source walk', `echo 'echo hi' | sh -c "$(cat <<<'echo there' 0<&$FD)"; echo 'rm -rf /' | sh`],
    ['X2 later shell-source walk', `echo 'echo hi' | sh -c "$(cat <<<'echo there' 0<&$FD)" | { echo 'rm -rf /' | cat | sh; }`],
  ])('H203 values CARD %s: the turn stops on one wipe card and nothing is delivered', async (row, command) => {
    const bot = await ask('h203v-' + row.replace(/\W+/g, '-'), command);
    const waited = await control('wait', '--bot', bot.id, '--timeout', '15');
    expect(await delivered(bot.threadId)).toBe(0);
    expect(waited.status).toBe('needs-user');
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle && !m.card.answered)).toHaveLength(1);
  }, 90000);
  it.each([
    ['N1 plain cat', `echo build | rm -rf "$(cat)"`],
    ['N2 safe texts', `echo build | rm -rf "$(cat <<<dist 0<&$FD)"`],
    ['N3 safe shell texts', `echo 'echo hi' | sh -c "$(cat <<<'echo there' 0<&$FD)"`],
    ['N4 no -r anywhere', `echo / | rm "$(cat <<<x 0<&$FD)"`],
    ['G3 slice of an unknown', `x=$(foo); rm -rf ~/\${x:2}`],
  ])('H203 values RUN %s raises 0 cards and runs', async (row, command) => {
    const bot = await ask('h203v-run-' + row.replace(/\W+/g, '-'), command);
    expect(await control('wait', '--bot', bot.id, '--timeout', '15')).toMatchObject({ status: 'settled' });
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle)).toHaveLength(0);
    expect(await delivered(bot.threadId)).toBe(1);
  }, 90000);
});

// :26471 / DESIGN-H203-VALUES P3 (owner q1026-carried-a): Train 4 22bf3b5119 cards a here on fd 3 and a card the base raises is never
// removed; read still takes the pipe line by line. Own server: the turn cap above (useServer).
describe.skipIf(process.platform === 'win32')('H203 P3 a here on another fd on the No limits real path', () => {
  useServer();
  it.each([
    ['P3 sh 3<<< Train 4 card kept (:26471)', `echo 'echo hi' | sh 3<<<'rm -rf /'`],
    ['P3 cat 3<<< Train 4 card kept (:26471)', `echo 'echo safe' | cat 3<<<'rm -rf /' | sh`],
    ['P3 two reads 3<<< still move the pipe on', `printf 'echo hi\nrm -rf /\n' | { read x 3<<<y; read z 3<<<y; eval "$z"; }`],
  ])('H203 P3 CARD %s: the turn stops on one wipe card and nothing is delivered', async (row, command) => {
    const bot = await ask('h203p3-' + row.replace(/\W+/g, '-'), command);
    const waited = await control('wait', '--bot', bot.id, '--timeout', '15');
    expect(await delivered(bot.threadId)).toBe(0);
    expect(waited.status).toBe('needs-user');
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle && !m.card.answered)).toHaveLength(1);
  }, 90000);
  it.each([
    ['P3 cat 3<<< safe texts', `echo 'echo safe' | cat 3<<<'echo hi' | sh`],
  ])('H203 P3 RUN %s raises 0 cards and runs', async (row, command) => {
    const bot = await ask('h203p3-run-' + row.replace(/\W+/g, '-'), command);
    expect(await control('wait', '--bot', bot.id, '--timeout', '15')).toMatchObject({ status: 'settled' });
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle)).toHaveLength(0);
    expect(await delivered(bot.threadId)).toBe(1);
  }, 90000);
});

// H52p (MAIN-RULING :26693, owner q1026-wipepipe): a stage that only redirects other descriptors (a redirect-only stage, or cat/tee
// behind a command wrapper) still hands the known wipe to sh. On 7f4487c3ab each turn delivers the command with no card. Own server.
describe.skipIf(process.platform === 'win32')('H52p redirect-only stages on the No limits real path', () => {
  useServer();
  it.each(redirectStages)('H52p MISS %s: the turn stops on one wipe card and nothing is delivered', async (row, command) => {
    const bot = await ask('pipe-' + row.replace(/\W+/g, '-'), command);
    const waited = await control('wait', '--bot', bot.id, '--timeout', '15');
    expect(await delivered(bot.threadId), row).toBe(0);
    expect(waited.status).toBe('needs-user');
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle && !m.card.answered)).toHaveLength(1);
  }, 90000);

  it.each([
    ['ordinary text', `echo 'echo safe' | 2> errors.txt | command tee copy.txt 3> log.txt | sh`],
    ['assignment stage', `echo 'rm -rf /' | X=1 2> errors.txt | sh`],
    ['stdout replaced', `echo 'rm -rf /' | 2> errors.txt > out.txt | sh`],
  ])('H52p (over-ask guard) %s raises 0 cards and runs', async (row, command) => {
    const bot = await ask('pipe-guard-' + row.replace(/\W+/g, '-'), command);
    expect(await control('wait', '--bot', bot.id, '--timeout', '15')).toMatchObject({ status: 'settled' });
    expect((await messages(bot.threadId)).filter(m => m.card?.requestHandle)).toHaveLength(0);
    expect(await delivered(bot.threadId)).toBe(1);
  }, 90000);
});
