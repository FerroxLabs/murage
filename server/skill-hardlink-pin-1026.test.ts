// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 MAIN-RULING q1026-skilllink: a skill file with a second hard link (nlink 2, as a hard-linking backup restore leaves a data
// folder) is refused by the pin walker (procedure-bundles.ts regularBytes), and before this the refusal failed setup for EVERY turn of
// every bot ("pinned-procedures"): one hard-linked chief-of-staff/SKILL.md stopped the whole app. The nlink refusal stays (a second
// name could change the bytes after they were checked); it now leaves out THAT skill only, with one visible notice naming it and how
// to fix it, and the turn and every other skill go on. Each row runs a real turn on a booted server (POST /api/bots/:id/messages, or
// the owner's room send), one row per site in SITES.md: a shipped skill and a user skill (createProcedurePin catalogue walk), an
// installed skill (createProcedurePin imported walk, skills.ts snapshotSkillSource), each on a direct turn, and the room turn.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fakeEngineServerArgs } from './testing/fake-engine-server.ts';
import { freePortBlock } from './testing/ports.ts';
import { removeTempDir, waitForExit } from './testing/cleanup.ts';

const serverDir = dirname(fileURLToPath(import.meta.url)), cli = join(serverDir, 'testing/fake-acp-cli.ts');
const library = readdirSync(join(serverDir, '..', 'skills-library')).filter(name => existsSync(join(serverDir, '..', 'skills-library', name, 'SKILL.md'))).sort();
let root: string, base: string, shipped: string, child: ChildProcess | undefined, headers: Record<string, string>, output = '';
const companionToken = randomBytes(32).toString('hex');
const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as any };
};
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'skill-hardlink-')));
  chmodSync(cli, 0o755);
  mkdirSync(join(root, '.murage')); mkdirSync(join(root, '.fuigo')); mkdirSync(join(root, 'elsewhere'));
  writeFileSync(join(root, '.fuigo/auth.json'), '{}');
  // the shipped skills, copied as packaging copies them (electron-builder.yml extraResources), so a row can link one of its files
  shipped = join(root, 'shipped-skills');
  cpSync(join(serverDir, '..', 'skills'), shipped, { recursive: true });
  // a user skill (the owner's own folder under the data dir), made from a shipped one under an id the app does not ship
  const user = join(root, '.murage', 'skills', 'fixture-notes');
  cpSync(join(shipped, 'create-verification-skill'), user, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(user, 'manifest.json'), 'utf8'));
  writeFileSync(join(user, 'manifest.json'), JSON.stringify({ ...manifest, id: 'fixture-notes', name: 'Fixture notes' }));
  const engine = { driver: 'fuigoAgent', environment: { FAKE_ACP_VERSION: '1.0.62', FAKE_ACP_MODE: 'folder-trust', FAKE_ACP_TRUST_V: '2', FAKE_ACP_MCP_READY: '1', FAKE_ACP_TRUST_LOG: join(root, 'wire.jsonl') }, config: { cli, fullAuto: false } };
  writeFileSync(join(root, '.murage/config.json'), JSON.stringify({ defaultModel: { instanceId: 'fixture', model: 'fake-acp-model' }, instances: { fixture: engine } }));
  const port = await freePortBlock([0, 1]); base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, fakeEngineServerArgs(join(serverDir, 'index.ts')), { cwd: join(serverDir, '..'), windowsHide: true,
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: 'test', MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: '1', MURAGE_ACP_POOL: '1', MURAGE_COMPANION_TOKEN: companionToken, MURAGE_SKILLS_DIR: shipped },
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

type Bot = { id: string; threadId: string };
async function newBot(install: string[] = []): Promise<Bot> {
  const created = await request('POST', '/api/bots', { name: `Link ${randomBytes(3).toString('hex')}`, modelSelection: { instanceId: 'fixture', model: 'fake-acp-model' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as Bot;
  if (install.length) {
    const installed = await request('POST', `/api/bots/${bot.id}/skills/library`, { ids: install });
    expect(installed.status, JSON.stringify(installed.body).slice(0, 2000)).toBe(201);
  }
  return bot;
}
async function directTurn(bot: Bot) {
  expect((await request('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy, { timeout: 60_000, message: output.slice(-2000) }).toBe(false);
  const messages = (await request('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
  // this turn's lines only: everything after the owner's last message
  const at = messages.map((message: any) => message.role).lastIndexOf('user');
  return { threadId: bot.threadId, messages: messages.slice(at + 1), answered: (rows: any[]) => rows.filter((message: any) => message.role === 'bot' && message.kind === 'text' && !message.murageLine && !message.murage) };
}
async function roomTurn(bot: Bot) {
  const created = await request('POST', '/api/groups', { name: `Room ${bot.id.slice(0, 6)}`, memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'everyone' } } });
  expect(created.status, JSON.stringify(created.body).slice(0, 2000)).toBe(201);
  const group = created.body.group as { id: string; threadId: string };
  expect((await request('POST', `/api/groups/${group.id}/messages`, { text: 'go' })).status).toBe(202);
  const thread = async () => (await request('GET', `/api/threads/${group.threadId}/messages?limit=200`)).body.messages as any[];
  await expect.poll(async () => (await thread()).some((message: any) => (message.from?.botId === bot.id && message.kind === 'text' && !message.murageLine && !message.murage && /\S/.test(message.text ?? '')) || message.tool?.ok === false || /pinned|procedures/i.test(message.text ?? '')),
    { timeout: 60_000, message: output.slice(-2000) }).toBe(true);
  await expect.poll(async () => { const state = (await request('GET', '/api/bots?messages=0')).body.groups.find((entry: any) => entry.id === group.id); return Boolean(state) && !state.working && !state.busyBotId; }, { timeout: 60_000 }).toBe(true);
  return { threadId: group.threadId, messages: await thread(), answered: (rows: any[]) => rows.filter((message: any) => message.from?.botId === bot.id && message.kind === 'text' && !message.murageLine && !message.murage) };
}
/** The pin the last turn read: the newest bundle written for this bot's thread. */
function lastPin(botId: string, threadId: string): { catalogue: string[]; imported: string[]; files: string[] } {
  const dir = join(root, '.murage', 'skill-state', botId, 'task-bundles', threadId);
  const newest = readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => join(dir, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
  const bundle = JSON.parse(readFileSync(newest, 'utf8'));
  return { catalogue: bundle.catalogue.map((skill: any) => skill.manifest.id), imported: bundle.imported.map((skill: any) => skill.name), files: bundle.files.map((file: any) => file.path) };
}
/** The installed copy of a library skill a bot reads (skills.ts skillDirectory), found on disk. */
function installedSkillFile(botId: string, id: string): string {
  const found: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name);
    if (name.isDirectory() && !['.murage-procedures', 'task-bundles', '.claude', '.agents', '.grok'].includes(name.name)) walk(path);
    else if (name.isFile() && name.name === 'SKILL.md' && path.includes(`${id}`)) found.push(path);
  } };
  for (const top of [join(root, '.murage', 'skill-state', botId), join(root, '.murage', 'workspaces', botId)]) if (existsSync(top)) walk(top);
  expect(found, `one installed SKILL.md for ${id}`).toHaveLength(1);
  return found[0]!;
}
/** Gives `file` a second name outside its folder (what a hard-linking backup restore leaves) for the length of `run`. */
async function hardLinked<T>(file: string, run: () => Promise<T>): Promise<T> {
  const other = join(root, 'elsewhere', randomBytes(6).toString('hex'));
  linkSync(file, other);
  expect(statSync(file).nlink).toBe(2);
  try { return await run(); } finally { unlinkSync(other); }
}
/** Murage's lines that name a hard link: a direct turn's status text, or a room's status row (its words are the row's name). */
const words = (message: any): string => message.text ?? message.tool?.name ?? '';
const notices = (messages: any[]) => messages.filter((message: any) => message.actorKind === 'murage' && /hard link/i.test(words(message))).map(words);
const refusals = (messages: any[]) => JSON.stringify(messages).match(/Pinned procedures are unavailable|pinned-procedures|Selected installed skill could not be exported|could not get ready/g) ?? [];

// One row per SITES.md site, each through a real turn: [row, the skill's display name, how to find the linked file, the turn, where it is pinned]
const ROWS: ReadonlyArray<readonly [row: string, name: string, install: string[], file: (bot: Bot) => string, turn: (bot: Bot) => ReturnType<typeof directTurn>, kind: 'catalogue' | 'imported', id: string]> = [
  ['S1 shipped skill, direct turn', 'Chief of Staff', [], () => join(shipped, 'chief-of-staff', 'SKILL.md'), directTurn, 'catalogue', 'chief-of-staff'],
  ['S1 shipped skill, room turn', 'Chief of Staff', [], () => join(shipped, 'chief-of-staff', 'SKILL.md'), roomTurn, 'catalogue', 'chief-of-staff'],
  // a file that sorts after SKILL.md: the skill's earlier files were already read when the linked one is refused
  ['S1 shipped skill, a later file, direct turn', 'Chief of Staff', [], () => join(shipped, 'chief-of-staff', 'manifest.json'), directTurn, 'catalogue', 'chief-of-staff'],
  ['S1 user skill, direct turn', 'Fixture notes', [], () => join(root, '.murage', 'skills', 'fixture-notes', 'SKILL.md'), directTurn, 'catalogue', 'fixture-notes'],
  ['S2 installed skill, direct turn', library[0]!, [library[0]!], bot => installedSkillFile(bot.id, library[0]!), directTurn, 'imported', library[0]!],
];
for (const [row, name, install, file, turn, kind, id] of ROWS) {
  it(`${row}: a hard-linked skill file leaves out that skill only, says so once, and the turn runs`, async () => {
    const bot = await newBot(install);
    const path = file(bot);
    const linked = await hardLinked(path, () => turn(bot));
    // the turn ran: no setup refusal, and the engine answered
    expect(refusals(linked.messages), `the turn failed setup on one linked skill file: ${JSON.stringify(linked.messages).slice(-1500)}`).toEqual([]);
    expect(linked.answered(linked.messages).map((message: any) => message.text).join('\n'), `the engine answered: ${JSON.stringify(linked.messages).slice(-2500)}`).toMatch(/\S/);
    // one notice, naming the skill and the fix
    const said = notices(linked.messages);
    expect(said, `one notice for the left-out skill: ${JSON.stringify(linked.messages).slice(-3000)}`).toHaveLength(1);
    expect(said[0]).toContain(`"${name}"`);
    expect(said[0]).toContain(`"${basename(path)}"`);
    expect(said[0]).toMatch(/copy/i);
    // that skill is absent from what the turn read, and the rest are there
    const pinned = lastPin(bot.id, linked.threadId);
    expect(pinned[kind], `${id} was pinned from a linked file`).not.toContain(id);
    expect(pinned.files.filter(file => file.split('/')[1] === id), `files of ${id} rode the pin`).toEqual([]);
    expect(pinned.catalogue, 'the other shipped skills were kept').toContain('image-generation');
    // once the second name is gone (the file saved again as one file), the next turn has the skill back and says nothing
    const fixed = await turn(bot);
    expect(refusals(fixed.messages)).toEqual([]);
    expect(notices(fixed.messages), 'no notice once the file is one file again').toEqual([]);
    expect(lastPin(bot.id, fixed.threadId)[kind], `${id} is back once its file is one file again`).toContain(id);
  }, 240_000);
}
