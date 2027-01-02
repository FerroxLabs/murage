// C02 store moved (MAIN-RULING :20903, ledger C02), production path: a booted server, a Fuigo bot at No limits on a folder the
// owner picked, a real direct turn through POST /api/bots/:id/messages. In the window between the turn's setup and its engine
// start the owner saves Trust or Don't trust on the server's live folder-trust store (server/testing/c02-store-moved-preload.mjs,
// the card answer's store call). The turn must run once, on the gate the server's own builder rebuilds from the store as it is
// now (index.ts folderTrustRebuild), and never bounce "Folder settings changed. Send your message again." to the owner.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fakeEngineServerArgs } from './testing/fake-engine-server.ts';
import { freePortBlock } from './testing/ports.ts';
import { FOLDER_TRUST_OPTIONS } from '../shared/folder-trust.ts';
import { removeTempDir, waitForExit } from './testing/cleanup.ts';

const serverDir = dirname(fileURLToPath(import.meta.url)), cli = join(serverDir, 'testing/fake-acp-cli.ts');
const preload = join(serverDir, 'testing/c02-store-moved-preload.mjs');
let root: string, base: string, child: ChildProcess | undefined, headers: Record<string, string>, output = '';
const key = (name: string) => join(root, name);
const cutFile = () => key('c02-cut.json');
const postFile = () => key('c02-post-spawn.json');
const afterFile = () => key('c02-after-prompt.json');
/** No instruction left over by an earlier row (a queue a pre-fix server never reached the end of) may fire in the next row's turn. */
const clearCuts = () => { for (const file of [cutFile(), postFile(), afterFile()]) for (const name of [file, `${file}.done`]) rmSync(name, { force: true }); };
const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as any };
};
const wire = () => existsSync(key('wire.jsonl')) ? readFileSync(key('wire.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'c02-store-moved-')));
  chmodSync(cli, 0o755);
  mkdirSync(key('.murage')); mkdirSync(key('.fuigo'));
  writeFileSync(key('.fuigo/auth.json'), '{}');
  for (const name of ['saves-trust', 'saves-reject', 'post-spawn-trust', 'post-spawn-reject', 'post-spawn-twice', 'post-spawn-again', 'after-prompt', 'asked-before-prompt', 'retry-then-setup']) { mkdirSync(key(name)); writeFileSync(join(key(name), 'AGENTS.md'), `configuration-marker-${name}`); }
  const engine = { driver: 'fuigoAgent', environment: { FAKE_ACP_VERSION: '1.0.62', FAKE_ACP_MODE: 'folder-trust', FAKE_ACP_TRUST_V: '2', FAKE_ACP_MCP_READY: '1', FAKE_ACP_TRUST_LOG: key('wire.jsonl') }, config: { cli, fullAuto: false } };
  writeFileSync(key('.murage/config.json'), JSON.stringify({ defaultModel: { instanceId: 'fixture', model: 'fake-acp-model' }, instances: { fixture: engine, asksOnPrompt: { ...engine, environment: { ...engine.environment, FAKE_ACP_TRUST_ON_PROMPT: '1' } }, heldAsk: { ...engine, environment: { ...engine.environment, FAKE_ACP_REQUEST_GATE: key('level-lowered-ask') } }, heldAskMoved: { ...engine, environment: { ...engine.environment, FAKE_ACP_REQUEST_GATE: key('folder-moved-ask') } }, heldAskAuthReject: { ...engine, environment: { ...engine.environment, FAKE_ACP_REQUEST_GATE: key('authority-only-ask-reject') } }, heldAskAuthTrust: { ...engine, environment: { ...engine.environment, FAKE_ACP_REQUEST_GATE: key('authority-only-ask-trust') } }, engineDecline: { ...engine, environment: { ...engine.environment, FAKE_ACP_TRUST_DECLINE_FILE: key('.fuigo/trusted_folders.toml'), FAKE_ACP_TRUST_DECLINE_KEY: key('engine-file-only') } } } }));
  const port = await freePortBlock([0, 1]); base = `http://127.0.0.1:${port}`;
  const [importFlag, fakeEnginePreload, entry] = fakeEngineServerArgs(join(serverDir, 'index.ts'));
  child = spawn(process.execPath, [importFlag, fakeEnginePreload, '--import', pathToFileURL(preload).href, entry], { cwd: join(serverDir, '..'), windowsHide: true,
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: 'test', MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: '1', MURAGE_ACP_POOL: '1', MURAGE_COMPANION_TOKEN: randomBytes(32).toString('hex'), C02_CUT_FILE: cutFile(), C02_POST_SPAWN_FILE: postFile(), C02_AFTER_PROMPT_FILE: afterFile() }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  expect((await request('POST', '/api/no-limits/terms', { acknowledgeNoLimits: true })).status).toBe(200);
}, 45_000);
afterAll(async () => { if (child) await waitForExit(child, { signal: 'SIGTERM' }); if (root) await removeTempDir(root); });

async function bot(folder: string, instanceId = 'fixture') {
  const created = await request('POST', '/api/bots', { name: 'C02 fixture', modelSelection: { instanceId, model: 'fake-acp-model' } });
  expect(created.status).toBe(201); const value = created.body.bot;
  expect((await request('PATCH', `/api/bots/${value.id}`, { autoApprove: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  const review = await request('POST', `/api/bots/${value.id}/permissions/refresh`, { scope: 'open', targetLevel: 'no-limits' });
  const saved = await request('PATCH', `/api/bots/${value.id}`, { settingsScope: 'defaults', previewId: review.body.previewId, ifRev: review.body.botRev, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  expect(saved.status).toBe(200);
  expect((await request('POST', `/api/bots/${value.id}/permissions/refresh`, { scope: 'open', rosterId: review.body.rosterId, targetLevel: review.body.targetLevel, afterRev: saved.body.bot?.permissionRev ?? saved.body.permissionRev })).status).toBe(200);
  expect((await request('PATCH', `/api/bots/${value.id}`, { cwd: folder })).status).toBe(200);
  return value as { id: string; threadId: string };
}

it.each([['trust', 'saves-trust'], ['reject', 'saves-reject']] as const)('C02 store moved on the real server: the owner saves %s between setup and start, the turn runs once on the rebuilt gate and never bounces', async (decision, name) => {
  const folder = key(name), value = await bot(folder), from = wire().length;
  rmSync(`${cutFile()}.done`, { force: true });
  // the owner's save lands as this turn makes its private Fuigo home: after the turn read the store, before the engine starts
  writeFileSync(cutFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision }));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${cutFile()}.done`), 'the owner\'s save landed inside the turn\'s setup window').toBe(true);
  const text = JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  expect(text, 'a choice saved between setup and start never bounces to the owner').not.toContain('Send your message again');
  const asked = wire().slice(from).filter(event => event.event === 'request' && event.params?.workspace === folder);
  expect(new Set(asked.map(event => event.pid)).size, 'one engine for the turn').toBe(1);
  const reply = JSON.parse(wire().slice(from).filter(event => event.event === 'reply' && event.pid === asked[0].pid).at(-1).raw).result;
  if (decision === 'reject') {
    // the saved Don't trust wins: the retry never starts trusted
    expect(reply, 'the engine hears the owner\'s saved Don\'t trust').toEqual({ outcome: 'reject' });
    expect(text).not.toContain(`configuration-marker-${name}`);
  } else {
    expect(reply).toEqual({ outcome: 'trust', scope: 'configAndCommands', duration: 'process' });
    expect(text, 'the trusted folder configuration reaches the turn').toContain(`configuration-marker-${name}`);
  }
}, 60_000);
// The room path has its own gate builder (runGroupMemberTurnDispatch): a room turn through POST /api/groups/:id/messages, the owner
// saves Trust or Don't trust in the same window. The member's turn runs once on the rebuilt gate and the room hears no bounce.
// Only Don't trust, and this row proves the room hook-up, not the rebuilt gate's freshness: a room member's turn here is withheld
// whatever the owner saved (a saved Trust also answered reject on the rebuilt gate), so no room row can tell rebuilt from frozen.
it.each(['reject'] as const)('C02 store moved on the real server, room turn: the owner saves %s between setup and start, the member runs once and never bounces', async decision => {
  const folder = key(`room-saves-${decision}`);
  mkdirSync(folder); writeFileSync(join(folder, 'AGENTS.md'), `configuration-marker-room-saves-${decision}`);
  const member = await bot(folder), from = wire().length;
  const made = await request('POST', '/api/groups', { name: 'C02 room', memberIds: [member.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: member.id } } });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const room = made.body.group as { id: string; threadId: string };
  expect((await request('PATCH', `/api/groups/${room.id}`, { cwd: folder })).status).toBe(200);
  rmSync(`${cutFile()}.done`, { force: true });
  writeFileSync(cutFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision }));
  expect((await request('POST', `/api/groups/${room.id}/messages`, { text: 'go' })).status).toBeLessThan(300);
  const roomText = async () => JSON.stringify((await request('GET', `/api/threads/${room.threadId}/messages?limit=200`)).body.messages);
  const replied = () => wire().slice(from).some(event => event.event === 'reply' && wire().slice(from).some(asked => asked.event === 'request' && asked.pid === event.pid && asked.params?.workspace === folder));
  // the member's turn ends either way: its engine answered the folder question, or the room shows the turn's error
  await expect.poll(async () => replied() || /Send your message again|could not/.test(await roomText()), { timeout: 30_000, message: output.slice(-2000) }).toBe(true);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === member.id)?.busy, { timeout: 30_000 }).toBe(false);
  expect(existsSync(`${cutFile()}.done`), 'the owner\'s save landed inside the room turn\'s setup window').toBe(true);
  expect(await roomText(), 'a choice saved between setup and start never bounces to the room').not.toContain('Send your message again');
  const asked = wire().slice(from).filter(event => event.event === 'request' && event.params?.workspace === folder);
  expect(new Set(asked.map(event => event.pid)).size, 'one engine for the member turn').toBe(1);
  const reply = JSON.parse(wire().slice(from).filter(event => event.event === 'reply' && event.pid === asked[0].pid).at(-1).raw).result;
  expect(reply, 'the engine hears the owner\'s saved choice').toEqual(decision === 'reject' ? { outcome: 'reject' } : { outcome: 'trust', scope: 'configAndCommands', duration: 'process' });
}, 60_000);
// C02 post-spawn window (MAIN-RULING :20986, ledger C02): the owner saves Trust or Don't trust AFTER the engine started and the turn was
// handed back, before the first prompt write (C02_POST_SPAWN_FILE). No prompt byte reached the engine, so the turn is set up once more on
// the gate the server's own builder rebuilds: it never bounces "Send your message again", and the owner's message is written exactly once.
it.each([['trust', 'post-spawn-trust'], ['reject', 'post-spawn-reject']] as const)('C02 post-spawn on the real server: the owner saves %s after the engine started, before the first prompt, the turn runs once on the rebuilt gate and never bounces', async (decision, name) => {
  const folder = key(name), value = await bot(folder), from = wire().length;
  rmSync(`${postFile()}.done`, { force: true });
  writeFileSync(postFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision }));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${postFile()}.done`), 'the owner\'s save landed after the engine started, before the first prompt').toBe(true);
  const text = JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  expect(text, 'a choice saved before the first prompt write never bounces to the owner').not.toContain('Send your message again');
  const prompts = wire().slice(from).filter(event => event.event === 'prompt');
  expect(prompts.length, 'the owner\'s message is written to an engine exactly once').toBe(1);
  const reply = JSON.parse(wire().slice(from).filter(event => event.event === 'reply' && event.pid === prompts[0].pid).at(-1).raw).result;
  if (decision === 'reject') {
    expect(reply, 'the prompted engine heard the owner\'s saved Don\'t trust').toEqual({ outcome: 'reject' });
    expect(text).not.toContain(`configuration-marker-${name}`);
  } else {
    expect(reply, 'the prompted engine heard the owner\'s saved Trust').toEqual({ outcome: 'trust', scope: 'configAndCommands', duration: 'process' });
    expect(text, 'the trusted folder configuration reaches the turn').toContain(`configuration-marker-${name}`);
  }
}, 60_000);
// The room path (runGroupMemberTurnDispatch) in the same post-spawn window: the member's turn is prepared once more on the gate the room's
// own builder rebuilds, the room hears no bounce, and the member's prompt reaches an engine exactly once. Only Don't trust, as above.
it.each(['reject'] as const)('C02 post-spawn on the real server, room turn: the owner saves %s after the engine started, before the first prompt, the member runs once and never bounces', async decision => {
  const folder = key(`room-post-spawn-${decision}`);
  mkdirSync(folder); writeFileSync(join(folder, 'AGENTS.md'), `configuration-marker-room-post-spawn-${decision}`);
  const member = await bot(folder), from = wire().length;
  const made = await request('POST', '/api/groups', { name: 'C02 post-spawn room', memberIds: [member.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: member.id } } });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const room = made.body.group as { id: string; threadId: string };
  expect((await request('PATCH', `/api/groups/${room.id}`, { cwd: folder })).status).toBe(200);
  rmSync(`${postFile()}.done`, { force: true });
  writeFileSync(postFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision }));
  expect((await request('POST', `/api/groups/${room.id}/messages`, { text: 'go' })).status).toBeLessThan(300);
  const roomText = async () => JSON.stringify((await request('GET', `/api/threads/${room.threadId}/messages?limit=200`)).body.messages);
  const prompted = () => wire().slice(from).some(event => event.event === 'prompt');
  // the member's turn ends either way: an engine took its prompt, or the room shows the turn's error
  await expect.poll(async () => prompted() || /Send your message again|could not/.test(await roomText()), { timeout: 30_000, message: output.slice(-2000) }).toBe(true);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === member.id)?.busy, { timeout: 30_000 }).toBe(false);
  expect(existsSync(`${postFile()}.done`), 'the owner\'s save landed after the member\'s engine started, before its first prompt').toBe(true);
  expect(await roomText(), 'a choice saved before the first prompt write never bounces to the room').not.toContain('Send your message again');
  const prompts = wire().slice(from).filter(event => event.event === 'prompt');
  expect(prompts.length, 'the member\'s prompt is written to an engine exactly once').toBe(1);
  const reply = JSON.parse(wire().slice(from).filter(event => event.event === 'reply' && event.pid === prompts[0].pid).at(-1).raw).result;
  expect(reply, 'the prompted engine heard the owner\'s saved choice').toEqual({ outcome: 'reject' });
}, 60_000);
// Exactly ONE automatic retry (MAIN-RULING :20986), GUARD row: the owner saves before the engine starts (the driver's own retry) AND again on
// that retry after its engine started, before its first prompt. The second change is reported as today and the owner's message is never
// written; a second automatic retry would run the turn and drop the line. Green on the pre-fix base by design (it never retried post-spawn).
it('C02 exactly one retry on the real server: a second change after the retry\'s engine started is reported, never retried again', async () => {
  const folder = key('post-spawn-twice'), value = await bot(folder), from = wire().length;
  clearCuts();
  writeFileSync(cutFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision: 'reject' }));
  writeFileSync(postFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision: 'trust' }));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${cutFile()}.done`) && existsSync(`${postFile()}.done`), 'both of the owner\'s saves landed').toBe(true);
  const text = JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  expect(text, 'the second change is told to the owner, not retried a second time').toContain('Send your message again');
  expect(wire().slice(from).filter(event => event.event === 'prompt').length, 'the owner\'s message is never written').toBe(0);
}, 60_000);
// The same on the server's side, GUARD row: the owner saves after the engine started (the server's one retry, setupRetried) AND again
// after the retry's engine started. The second change is reported; the server never re-runs the turn a second time.
it('C02 exactly one server retry on the real server: a second change after the server retry\'s engine started is reported, never retried again', async () => {
  const folder = key('post-spawn-again'), value = await bot(folder), from = wire().length;
  clearCuts();
  writeFileSync(postFile(), JSON.stringify([{ store: key('.murage/folder-trust.json'), folder, decision: 'reject' }, { store: key('.murage/folder-trust.json'), folder, decision: 'trust' }]));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${postFile()}.done`), 'both of the owner\'s saves landed, one per engine').toBe(true);
  const text = JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  expect(text, 'the second change is told to the owner, not retried by the server a second time').toContain('Send your message again');
  expect(wire().slice(from).filter(event => event.event === 'prompt').length, 'the owner\'s message is never written').toBe(0);
}, 60_000);
// The prompt is already out (MAIN-RULING :20986 RULED-REFUSAL), GUARD row: an engine that asks its folder question only once the prompt
// arrived; the owner saves Don't trust as the driver answers it. The turn is not retried (one engine, one prompt write) and the engine gets
// no answer computed before the change. Green on the pre-fix base by design: this refusal is unchanged.
it('C02 after the prompt is out on the real server: the change stays a refusal, one prompt write, no retry, no stale answer', async () => {
  const folder = key('after-prompt'), value = await bot(folder, 'asksOnPrompt'), from = wire().length;
  clearCuts();
  writeFileSync(afterFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision: 'reject' }));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${afterFile()}.done`), 'the owner\'s save landed after the prompt went out').toBe(true);
  const events = wire().slice(from);
  expect(events.filter(event => event.event === 'prompt').length, 'one prompt write, never re-sent').toBe(1);
  expect(new Set(events.filter(event => event.event === 'start').map(event => event.pid)).size, 'no retry: one engine').toBe(1);
  expect(events.filter(event => event.event === 'reply').length, 'the change refuses the answer: the engine\'s folder question asked after the prompt gets no stale reply').toBe(0);
}, 60_000);
// The engine asks its folder question before the first prompt (the trust hold) and the owner saves Don't trust as the driver answers it
// (C02_AFTER_PROMPT_FILE on an engine that asks at once). No prompt byte went: the turn is set up once more, never bounced.
it('C02 post-spawn on the real server: the owner saves while the engine asks before the first prompt, the turn runs once on the rebuilt gate', async () => {
  clearCuts();
  const folder = key('asked-before-prompt'), value = await bot(folder), from = wire().length;
  writeFileSync(afterFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision: 'reject' }));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${afterFile()}.done`), 'the owner\'s save landed as the driver answered the engine').toBe(true);
  const prompts = wire().slice(from).filter(event => event.event === 'prompt');
  expect(prompts.length, 'the turn runs: the owner\'s message is written to an engine exactly once').toBe(1);
  const text = JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  expect(text, 'a choice saved before the first prompt write never bounces to the owner').not.toContain('Send your message again');
  const reply = JSON.parse(wire().slice(from).filter(event => event.event === 'reply' && event.pid === prompts[0].pid).at(-1).raw).result;
  expect(reply, 'the prompted engine heard the owner\'s saved Don\'t trust').toEqual({ outcome: 'reject' });
}, 60_000);
// Exactly ONE retry, reverse order, GUARD row: the owner saves after the engine started (the server's retry), then again during that retry's
// setup before its engine starts. The second change is reported; the driver takes no retry of its own on the server's retry.
it('C02 exactly one retry on the real server: a change during the server retry\'s setup is reported, never retried again', async () => {
  clearCuts();
  const folder = key('retry-then-setup'), value = await bot(folder), from = wire().length;
  writeFileSync(cutFile(), JSON.stringify([{ skip: true }, { store: key('.murage/folder-trust.json'), folder, decision: 'trust' }]));
  writeFileSync(postFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder, decision: 'reject' }));
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${cutFile()}.done`) && existsSync(`${postFile()}.done`), 'both of the owner\'s saves landed').toBe(true);
  const text = JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  expect(text, 'the change during the retry\'s setup is told to the owner, not retried again').toContain('Send your message again');
  expect(wire().slice(from).filter(event => event.event === 'prompt').length, 'the owner\'s message is never written').toBe(0);
}, 60_000);
// C02 folder moved in the trust hold (r9 F4 / FABLE :21443 M3 follow-up): the engine started and its folder question is still to come
// (FAKE_ACP_REQUEST_GATE holds it), and the owner moves the bot to another folder through the real PATCH /api/bots/:id route. The level
// stays No limits; the folder authority moves (index.ts folderConfigurationAuthorityNow hashes bot.cwd) and the desktop pick records the
// new folder (rememberPickedFolder), so the store moves with it (a target holding a saved answer moves the authority alone: the row below).
// Nothing reached the engine: at the first prompt write (core.ts handOverUnwritten) the turn is set up once more by the server, never
// "Send your message again", and the message is written exactly once. Kept above the level-lowered row: after that row a new No limits
// bot's first prompt no longer waits for the folder question (no trust hold), so a later folder move lands after the prompt (r10 G3).
it('C02 folder moved on the real server while the engine is still to ask before the first prompt: the turn is set up again, never bounced', async () => {
  clearCuts();
  const folder = key('folder-moved'), moved = key('folder-moved-to'), gate = key('folder-moved-ask');
  for (const name of [folder, moved]) { mkdirSync(name); writeFileSync(join(name, 'AGENTS.md'), 'configuration-marker-folder-moved'); }
  const value = await bot(folder, 'heldAskMoved'), from = wire().length, logFrom = output.length;
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  const starts = () => wire().slice(from).filter(event => event.event === 'start' && (event.key === folder || event.key === moved));
  // the engine is up and its session is built: the driver is now in its trust hold, before any prompt write
  await expect.poll(() => starts().length, { timeout: 30_000, interval: 20, message: output.slice(-2000) }).toBe(1);
  expect((await request('PATCH', `/api/bots/${value.id}`, { cwd: moved })).status).toBe(200);
  const busy = async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy;
  const messages = async () => JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  // the turn either is set up again (a second engine) or ends
  await expect.poll(async () => starts().length > 1 || (await busy()) === false, { timeout: 30_000, message: output.slice(logFrom).slice(-3000) }).toBe(true);
  expect(await messages(), 'a folder moved before the first prompt never bounces to the owner').not.toContain('Send your message again');
  expect(new Set(starts().map(event => event.pid)).size, 'the turn is set up once more, not dropped').toBe(2);
  writeFileSync(gate, '');
  await expect.poll(busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  const prompts = wire().slice(from).filter(event => event.event === 'prompt');
  expect(prompts.length, 'the owner\'s message is written to an engine exactly once').toBe(1);
  expect(prompts[0].pid, 'and only to the engine the server set up again').toBe(starts().at(-1).pid);
  expect(await messages()).not.toContain('Send your message again');
  // FABLE :21354 M3: the server log names the folder move, not a memory context revoked
  const log = output.slice(logFrom);
  expect(log, 'the retry is logged as a folder-settings move').toContain(`[turn] folder settings changed before the first prompt on thread ${value.threadId}`);
  expect(log, 'and never as a memory context revoked').not.toContain(`[memory] context revoked at a late submission on thread ${value.threadId}`);
  // observed: the retry runs the message in the folder it was sent in, on a gate rebuilt now (MAIN-RULING :21658: KEEP)
  expect(starts().at(-1).key, 'the turn set up again runs in the folder the message was sent in').toBe(folder);
}, 90_000);
// C02 folder authority moved alone in the trust hold (ASTRA :21612 High): the owner moves the bot onto a folder that already holds a saved
// Don't trust or a consent-2 Trust. The desktop pick never rewrites either (folder-trust.ts remember, FOLDER-PICK-KEEPS-CONSENT), so the
// saved-folder store stays where the turn read it and only the folder authority moves (index.ts folderConfigurationAuthorityNow). Nothing
// reached the engine: the turn is set up once more by the server, never "Send your message again". The saved answer is seeded first by a
// throwaway turn through the card answer's store call (the preload cut), so this row's own turn reads it at launch.
it.each([['reject', 'heldAskAuthReject'], ['trust', 'heldAskAuthTrust']] as const)('C02 folder authority moved alone on the real server (target folder holds a saved %s): the turn is set up again, never bounced', async (decision, instanceId) => {
  clearCuts();
  const folder = key(`authority-only-${decision}`), moved = key(`authority-only-${decision}-to`), seed = key(`authority-only-${decision}-seed`), gate = key(`authority-only-ask-${decision}`);
  for (const name of [folder, moved, seed]) { mkdirSync(name); writeFileSync(join(name, 'AGENTS.md'), `configuration-marker-authority-only-${decision}`); }
  const seeder = await bot(seed);
  writeFileSync(cutFile(), JSON.stringify({ store: key('.murage/folder-trust.json'), folder: moved, decision }));
  expect((await request('POST', `/api/bots/${seeder.id}/messages`, { threadId: seeder.threadId, text: 'go' })).status).toBe(202);
  await expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === seeder.id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(existsSync(`${cutFile()}.done`), 'the saved answer for the target folder is in the store before the turn').toBe(true);
  const saved = async () => (await request('GET', '/api/folder-trust?saved=1')).body;
  const before = await saved();
  expect(before.records.find((record: any) => record.key === moved)?.decision, 'the target folder holds the saved answer').toBe(decision);
  const value = await bot(folder, instanceId), from = wire().length;
  const revision = (await saved()).recordsRevision;
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  const starts = () => wire().slice(from).filter(event => event.event === 'start' && (event.key === folder || event.key === moved));
  await expect.poll(() => starts().length, { timeout: 30_000, interval: 20, message: output.slice(-2000) }).toBe(1);
  expect((await request('PATCH', `/api/bots/${value.id}`, { cwd: moved })).status).toBe(200);
  // the pick kept the saved answer: the store did not move, only the folder authority did
  expect((await saved()).recordsRevision, 'the desktop pick left the saved-folder store unchanged').toBe(revision);
  const busy = async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy;
  const messages = async () => JSON.stringify((await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages);
  await expect.poll(async () => starts().length > 1 || (await busy()) === false, { timeout: 30_000, message: output.slice(-3000) }).toBe(true);
  expect(await messages(), 'a folder authority moved alone before the first prompt never bounces to the owner').not.toContain('Send your message again');
  expect(new Set(starts().map(event => event.pid)).size, 'the turn is set up once more, not dropped').toBe(2);
  writeFileSync(gate, '');
  await expect.poll(busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(wire().slice(from).filter(event => event.event === 'prompt').length, 'the owner\'s message is written to an engine exactly once').toBe(1);
  expect(await messages()).not.toContain('Send your message again');
  // as in the folder-moved row: the retry runs the message in the folder it was sent in (MAIN-RULING :21658)
  expect(starts().at(-1).key, 'the turn set up again runs in the folder the message was sent in').toBe(folder);
}, 120_000);
// C02 level lowered in the trust hold (ASTRA :21353 H2, MAIN-RULING :20986): the engine started and its folder question is still to come
// (FAKE_ACP_REQUEST_GATE holds it), so the driver waits in its trust hold with no prompt byte written. The owner lowers the bot from No
// limits through the real PATCH route (changeDecisionLevel -> onPostureChange). Nothing reached the engine: the turn is set up once more on
// the server's rebuilt gate at the NEW level (a second engine), never a silent cancel, never "Send your message again". At that level the
// engine's own folder question is the owner's ordinary folder card; answered Trust, the owner's message has been written exactly once.
it('C02 level lowered on the real server while the engine is still to ask before the first prompt: the turn is set up again at the new level, never dropped', async () => {
  clearCuts();
  const folder = key('level-lowered'), gate = key('level-lowered-ask');
  mkdirSync(folder); writeFileSync(join(folder, 'AGENTS.md'), 'configuration-marker-level-lowered');
  const value = await bot(folder, 'heldAsk'), from = wire().length;
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  const starts = () => wire().slice(from).filter(event => event.event === 'start' && event.key === folder);
  // the engine is up and its session is built: the driver is now in its trust hold, before any prompt write
  await expect.poll(() => starts().length, { timeout: 30_000, interval: 20, message: output.slice(-2000) }).toBe(1);
  expect((await request('PATCH', `/api/bots/${value.id}`, { noLimits: false, fullAccess: false })).status).toBe(200);
  const busy = async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === value.id)?.busy;
  const messages = async () => (await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages as any[];
  // the turn either is set up again (a second engine) or ends
  await expect.poll(async () => starts().length > 1 || (await busy()) === false, { timeout: 30_000 }).toBe(true);
  expect(JSON.stringify(await messages()), 'a lowered level before the first prompt never bounces to the owner').not.toContain('Send your message again');
  expect(new Set(starts().map(event => event.pid)).size, 'the turn is set up once more at the lowered level, not dropped').toBe(2);
  writeFileSync(gate, '');
  const openCard = async () => (await messages()).filter(entry => entry.card?.folderTrust && !entry.card.answered).at(-1);
  await expect.poll(async () => Boolean(await openCard()) || (await busy()) === false, { timeout: 30_000 }).toBe(true);
  const card = await openCard();
  expect(card, 'at the lowered level the folder question is the owner\'s card').toBeTruthy();
  const answered = await request('POST', `/api/threads/${value.threadId}/respond`, { requestHandle: card.card.requestHandle, action: 'answer', answers: [{ questionHandle: 'q.0', optionHandles: [card.card.questions[0].options.find((option: any) => option.label === FOLDER_TRUST_OPTIONS.trust).handle] }] });
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  await expect.poll(busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  expect(wire().slice(from).filter(event => event.event === 'prompt').length, 'the owner\'s message is written to an engine exactly once').toBe(1);
  expect(JSON.stringify(await messages())).not.toContain('Send your message again');
}, 90_000);
// C02 engine-file-only move (MAIN-RULING :21525 (2)): only the engine's own trust file moved before the first prompt (the engine writes a
// "no" for the folder into its trusted_folders.toml just before it asks, FAKE_ACP_TRUST_DECLINE_*); nothing the owner can move in Murage
// moved. The turn is not set up again (one engine), nothing is granted on the stale answer, and it ends on a visible refusal. Observed (r11):
// the owner sees the turn's error row "... could not reply this time. Murage ended the turn so you can send your message again.", not
// "Folder settings changed. Send your message again." (the reply's fence throws that sentence, the driver ends the turn as
// folder-trust-write-failed). MAIN-RULING :21662 accepts this shipped failed-turn row as the outcome. Last in the file: the
// decline stays in the engine's trust file.
it('C02 engine-file-only move on the real server before the first prompt: no retry, no grant, the turn ends on a visible refusal', async () => {
  clearCuts();
  const folder = key('engine-file-only');
  mkdirSync(folder); writeFileSync(join(folder, 'AGENTS.md'), 'configuration-marker-engine-file-only');
  // turns ran on this engine home since its trust file last changed (an earlier row's card Trust writes it): the file is parsed and known
  // (r11 G3: the first turn after the engine's trust file changes reads it as not yet known, a fail-closed no, and holds nothing)
  const idle = async (id: string) => expect.poll(async () => (await request('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === id)?.busy, { timeout: 30_000, message: output.slice(-2000) }).toBe(false);
  const warm = await bot(key('saves-trust'));
  expect((await request('POST', `/api/bots/${warm.id}/messages`, { threadId: warm.threadId, text: 'go' })).status).toBe(202);
  await idle(warm.id);
  const value = await bot(folder, 'engineDecline'), from = wire().length;
  expect((await request('POST', `/api/bots/${value.id}/messages`, { threadId: value.threadId, text: 'go' })).status).toBe(202);
  await idle(value.id);
  const asked = wire().slice(from).filter(event => event.event === 'request' && event.params?.workspace === folder);
  expect(asked.length, 'the engine asked about the folder after its own decline was written').toBeGreaterThan(0);
  const replies = wire().slice(from).filter(event => event.event === 'reply' && asked.some(request => request.pid === event.pid)).map(event => JSON.parse(event.raw).result);
  expect(replies.filter(result => result?.outcome === 'trust'), 'nothing is granted on the answer from before the decline').toEqual([]);
  expect(new Set(wire().slice(from).filter(event => event.event === 'start' && event.key === folder).map(event => event.pid)).size, 'an engine-file-only move is not set up again').toBe(1);
  const messages = (await request('GET', `/api/threads/${value.threadId}/messages?limit=200`)).body.messages as any[];
  expect(messages.filter(message => message.tool?.ok === false).map(message => message.tool.name), 'the owner sees the refusal row').toEqual(['error: C02 fixture could not reply this time. Murage ended the turn so you can send your message again.']);
}, 90_000);
