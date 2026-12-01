// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 RC12 blocker (real data): every Fuigo turn in a bot's own thread desk failed before dispatch with "the folder's trust checks did
// not settle after 64 rounds of file reads" (trust-fs.ts). The desk check (managed-workspace-trust.ts managedWorkspaceAutoTrust) walks every
// pinned skill link and stops at the first one it cannot prove; inside the trust snapshot an unread lstat is a placeholder that throws, so
// each round of off-thread reads learned the calls of about ONE link. Every installed skill is linked into three discovery folders, and
// each link takes about three dependent reads, so a bot with a handful of library skills needed more than 64 rounds: the turn was refused
// on a chain that does converge. Test fixtures had one skill. A real booted server runs a real Fuigo turn in a desk with a real count of
// library skills installed through the route an owner uses; the turn must reach the engine.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fakeEngineServerArgs } from './testing/fake-engine-server.ts';
import { freePortBlock } from './testing/ports.ts';
import { removeTempDir, waitForExit } from './testing/cleanup.ts';

const serverDir = dirname(fileURLToPath(import.meta.url)), cli = join(serverDir, 'testing/fake-acp-cli.ts');
const library = readdirSync(join(serverDir, '..', 'skills-library')).filter(name => existsSync(join(serverDir, '..', 'skills-library', name, 'SKILL.md'))).sort();
let root: string, base: string, child: ChildProcess | undefined, headers: Record<string, string>, output = '';
const companionToken = randomBytes(32).toString('hex');
const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as any };
};
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'trust-settle-')));
  chmodSync(cli, 0o755);
  mkdirSync(join(root, '.murage')); mkdirSync(join(root, '.fuigo'));
  writeFileSync(join(root, '.fuigo/auth.json'), '{}');
  const engine = { driver: 'fuigoAgent', environment: { FAKE_ACP_VERSION: '1.0.62', FAKE_ACP_MODE: 'folder-trust', FAKE_ACP_TRUST_V: '2', FAKE_ACP_MCP_READY: '1', FAKE_ACP_TRUST_LOG: join(root, 'wire.jsonl') }, config: { cli, fullAuto: false } };
  writeFileSync(join(root, '.murage/config.json'), JSON.stringify({ defaultModel: { instanceId: 'fixture', model: 'fake-acp-model' }, instances: { fixture: engine } }));
  const port = await freePortBlock([0, 1]); base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, fakeEngineServerArgs(join(serverDir, 'index.ts')), { cwd: join(serverDir, '..'), windowsHide: true,
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: 'test', MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: '1', MURAGE_ACP_POOL: '1', MURAGE_COMPANION_TOKEN: companionToken },
    stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', bytes => { output += bytes; }); child.stderr?.on('data', bytes => { output += bytes; });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* startup */ }
    if (Date.now() > deadline) throw new Error('Isolated fixture failed to start: ' + output.slice(-4000));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const proof = await fetch(base + '/api/desktop-secret').then(response => response.json()) as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  expect((await request('POST', '/api/memory/action', { action: 'configure', mode: 'off' })).status).toBe(200);
}, 60_000);
afterAll(async () => { if (child) await waitForExit(child, { signal: 'SIGTERM' }); if (root) await removeTempDir(root); });

/** A bot in its own thread desk (no working folder) with the first `count` library skills installed the way the owner installs them. */
async function deskBot(count: number) {
  const created = await request('POST', '/api/bots', { name: `Desk ${count}`, modelSelection: { instanceId: 'fixture', model: 'fake-acp-model' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const ids = library.slice(0, count);
  expect(ids).toHaveLength(count);
  for (let at = 0; at < ids.length; at += 25) { // the route takes at most 25 names per call
    const installed = await request('POST', `/api/bots/${bot.id}/skills/library`, { ids: ids.slice(at, at + 25) });
    expect(installed.status, JSON.stringify(installed.body).slice(0, 2000)).toBe(201);
  }
  return bot;
}
async function turn(bot: { id: string; threadId: string }) {
  expect((await request('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy, { timeout: 60_000, message: output.slice(-2000) }).toBe(false);
  return (await request('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
}
const desk = (bot: { id: string; threadId: string }) => join(root, '.murage', 'workspaces', bot.id, 'threads', bot.threadId);
/** The engine's own text after the owner's message (Murage's own lines carry murageLine). */
const reply = (messages: any[]) => messages.slice(messages.findIndex((message: any) => message.role === 'user') + 1)
  .filter((message: any) => message.role === 'bot' && message.kind === 'text' && !message.murageLine).map((message: any) => message.text ?? '').join('\n');
const failures = (messages: any[]) => messages.filter((message: any) => message.tool?.ok === false).map((message: any) => message.tool.name);

// one row per real count: 1 (what the fixtures had), 12 and 40 library skills (each linked into three discovery folders: 36 and 120 links)
for (const count of [1, 12, 40]) {
  it(`a Fuigo turn in a thread desk with ${count} installed library skill(s) settles its trust checks and reaches the engine`, async () => {
    const bot = await deskBot(count);
    const messages = await turn(bot);
    // the links are really there: every skill in each discovery folder Murage links into
    for (const dir of ['.claude/skills', '.agents/skills', '.grok/skills']) {
      const links = readdirSync(join(desk(bot), dir)).filter(name => lstatSync(join(desk(bot), dir, name)).isSymbolicLink());
      expect(links, `${dir} holds a link per installed skill`).toHaveLength(count);
    }
    const text = JSON.stringify(messages);
    expect(text, 'the turn was refused at dispatch preparation on a trust chain that converges').not.toMatch(/did not settle/);
    expect(output, 'the server refused the turn on a trust chain that converges').not.toMatch(/did not settle/);
    expect(failures(messages), 'the turn ended on an error row').toEqual([]);
    expect(reply(messages), `the engine answered the turn: ${text.slice(-1500)}`).toMatch(/\S/);
  }, 180_000);
}

// The room turn (index.ts runGroupMemberTurnDispatch: roomFolderTrustFs -> answerFromTrustFs) prepares the same desk walk for the
// member's own room desk (ensureTaskWorkspace(bot, room thread) + preparePinnedProcedures link every installed skill there), so a
// member with a real count of library skills was refused the same way. One row per count, entered through the owner's room send.
async function roomTurn(bot: { id: string; threadId: string }) {
  const created = await request('POST', '/api/groups', { name: `Room ${bot.id.slice(0, 6)}`, memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'everyone' } } });
  expect(created.status, JSON.stringify(created.body).slice(0, 2000)).toBe(201);
  const group = created.body.group as { id: string; threadId: string };
  expect((await request('POST', `/api/groups/${group.id}/messages`, { text: 'go' })).status).toBe(202);
  const thread = async () => (await request('GET', `/api/threads/${group.threadId}/messages?limit=200`)).body.messages as any[];
  // the member either answered or the turn ended on a Murage error row
  await expect.poll(async () => (await thread()).some((message: any) => (message.from?.botId === bot.id && message.kind === 'text' && /\S/.test(message.text ?? '')) || message.tool?.ok === false),
    { timeout: 60_000, message: output.slice(-2000) }).toBe(true);
  await expect.poll(async () => { const state = (await request('GET', '/api/bots?messages=0')).body.groups.find((entry: any) => entry.id === group.id); return Boolean(state) && !state.working && !state.busyBotId; }, { timeout: 60_000 }).toBe(true);
  return { group, messages: await thread() };
}
for (const count of [1, 12, 40]) {
  it(`a Fuigo member's room turn with ${count} installed library skill(s) settles its trust checks and reaches the engine`, async () => {
    const bot = await deskBot(count);
    const mark = output.length;
    const { group, messages } = await roomTurn(bot);
    const roomDesk = join(root, '.murage', 'workspaces', bot.id, 'threads', group.threadId);
    for (const dir of ['.claude/skills', '.agents/skills', '.grok/skills']) {
      const links = readdirSync(join(roomDesk, dir)).filter(name => lstatSync(join(roomDesk, dir, name)).isSymbolicLink());
      expect(links, `the room desk's ${dir} holds a link per installed skill`).toHaveLength(count);
    }
    const text = JSON.stringify(messages);
    expect(text, 'the room turn was refused at dispatch preparation on a trust chain that converges').not.toMatch(/did not settle/);
    expect(output.slice(mark), 'the server refused the room turn on a trust chain that converges').not.toMatch(/did not settle/);
    expect(failures(messages), 'the room turn ended on an error row').toEqual([]);
    expect(messages.filter((message: any) => message.from?.botId === bot.id && message.kind === 'text' && !message.murageLine).map((message: any) => message.text ?? '').join('\n'),
      `the engine answered the room turn: ${text.slice(-1500)}`).toMatch(/\S/);
  }, 180_000);
}
