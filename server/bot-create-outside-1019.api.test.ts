import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { launchVerificationServer, runControlMurage, type VerificationServer } from '../scripts/control-murage.ts';
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => { const res = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: res.status, body: await res.json() as any }; };
// One server per case, as the case titles say: an outside tool run by an earlier case's turn leaves a download span, and every later
// fuigoAgent turn is then marked 'downloaded file' at turn start by design (outside-wire.ts belowCwdInstructionMark, NOLIMITS F6), which
// stages its helper for owner review ('outside') instead of 'turn-open'. The owner-review case covers that path on purpose.
beforeEach(async () => {
  const cli = fileURLToPath(new URL('./testing/fake-acp-cli.ts', import.meta.url));
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 48500, span: 400 }, instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.noLimitsTermsVersion = 2;
    fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), {recursive:true});
    fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
    config.instances.creator = { driver: 'fuigoAgent', displayName: 'Bot creation fixture', environment: { FAKE_ACP_MODE: 'create-peer', FAKE_ACP_MCP_READY: '1', FAKE_BOTCREATE_TWO: '1', FAKE_BOTCREATE_NAME: 'Susan', FAKE_BOTCREATE_GATE: path.join(process.env.MURAGE_DATA_DIR, 'finish-create') }, config: { cli: ${JSON.stringify(cli)}, fullAuto: true } };
    config.instances.creatorAsk = { ...config.instances.creator, environment: { ...config.instances.creator.environment, FAKE_BOTCREATE_TWO: '0', FAKE_BOTCREATE_NAME: 'Reply helper', FAKE_BOTCREATE_TOOL: 'ask_bot', FAKE_BOTCREATE_GATE: path.join(process.env.MURAGE_DATA_DIR, 'finish-ask') } };
    config.instances.creatorGroup = { ...config.instances.creatorAsk, environment: { ...config.instances.creatorAsk.environment, FAKE_BOTCREATE_NAME: 'Room helper', FAKE_BOTCREATE_GATE: path.join(process.env.MURAGE_DATA_DIR, 'finish-group') } };
    config.instances.creatorReview = { ...config.instances.creatorAsk, environment: { ...config.instances.creatorAsk.environment, FAKE_BOTCREATE_NAME: 'Review helper', FAKE_BOTCREATE_OUTSIDE: '1', FAKE_BOTCREATE_GATE: path.join(process.env.MURAGE_DATA_DIR, 'finish-review') } };
    config.instances.creatorMarked = { ...config.instances.creatorAsk, environment: { ...config.instances.creatorAsk.environment, FAKE_BOTCREATE_NAME: 'Marked helper', FAKE_BOTCREATE_OUTSIDE_FIRST: '1', FAKE_BOTCREATE_GATE: path.join(process.env.MURAGE_DATA_DIR, 'finish-marked') } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret, 'content-type': 'application/json' };
}, 150_000);
afterEach(async () => { if (fixture) { try { console.info('BOTCREATE_SERVER_LOG', readFileSync(fixture.info.logPath, 'utf8')); } finally { await fixture.close(); } } });
it.each([['creator', 'Susan', 'finish-create', 2], ['creatorAsk', 'Reply helper', 'finish-ask', 1]] as const)('isolated server %s: held receipt stays clean, activates and dispatches all work', async (instanceId, name, gate, count) => {
  const instances = (await api('GET', '/api/instances')).body.instances;
  const creator = instances.find((i: any) => i.instanceId === instanceId); expect(creator).toBeDefined();
  const made = await api('POST', '/api/bots', { name: 'Studio lead ' + instanceId, section: 'Studio ' + instanceId, modelSelection: { instanceId, model: "fake-model" } }); expect(made.status, JSON.stringify(made.body)).toBe(201);
  const chief = made.body.bot;
  expect((await api('PATCH', `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: 'section', computer: 'off', browser: false, composio: false })).status).toBe(200);
  expect((await api('POST', `/api/bots/${chief.id}/messages`, { text: 'Create Susan.' })).status).toBe(202);
  const bots = () => JSON.parse(readFileSync(join(fixture.info.dataDir, 'bots.json'), 'utf8')) as any[];
  try { await expect.poll(() => bots().find(b => b.name === name)?.staged?.reason, { timeout: 20_000 }).toBe('turn-open'); } catch (error) { console.info('FIXTURE_MESSAGES', JSON.stringify((await api('GET', `/api/threads/${chief.threadId}/messages?limit=200`)).body)); throw error; }
  await expect.poll(() => bots().find(b => b.name === name)?.staged?.heldWork.length, { timeout: 20_000 }).toBe(count);
  const susan = bots().find(b => b.name === name);
  expect((await api('GET', '/api/inbox')).body.botReviews ?? []).toEqual([]);
  const blocked = await api('POST', `/api/bots/${susan.id}/messages`, { text: 'Should wait.' }); expect(blocked.status).toBe(409);
  writeFileSync(join(fixture.info.dataDir, gate), '1');
  const env = { ...process.env, MURAGE_DATA_DIR: fixture.info.dataDir };
  const wait = await runControlMurage(['wait', '--bot', chief.id, '--timeout', '15', '--url', fixture.info.url], {env});
  const messages = await runControlMurage(['messages', '--bot', chief.id, '--limit', '15', '--url', fixture.info.url], {env});
  const observation = {trace:'SUSAN-a', expected:'ACTIVE', observed:bots().find(b=>b.id===susan.id), blocked:blocked.status, wait, messages, fixture:fixture.info};
  console.info('SUSAN_A_OBSERVATION', JSON.stringify(observation));
  expect(bots().find(b => b.id === susan.id)?.staged ?? null).toBeNull();
  expect((await api('GET', `/api/bots/${susan.id}`)).status).toBe(200);
  await expect.poll(async () => { const result = await api('GET', `/api/threads/${chief.threadId}/messages?limit=200`); return result.body.messages.filter((m: any) => m.copyOf && m.from?.botId === susan.id).length; }, { timeout: 30_000 }).toBe(count);
  console.info('BOTCREATE_FIXTURE', JSON.stringify({ result: 'ACTIVE', name: 'Susan', blocked: blocked.status, logPath: fixture.info.logPath }));
}, 120_000);

it('group add waits for activation and then uses the current room', async () => {
  const made = await api('POST', '/api/bots', { name: 'Room lead', section: 'Room', modelSelection: { instanceId: 'creatorGroup', model: 'fake-model' } });
  const chief = made.body.bot;
  expect((await api('PATCH', `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: 'section', computer: 'off', browser: false, composio: false })).status).toBe(200);
  expect((await api('POST', `/api/bots/${chief.id}/messages`, { text: 'Create a room helper.' })).status).toBe(202);
  const bots = () => JSON.parse(readFileSync(join(fixture.info.dataDir, 'bots.json'), 'utf8')) as any[];
  await expect.poll(() => bots().find(b => b.name === 'Room helper')?.staged?.heldWork.length, {timeout:20_000}).toBe(1);
  const helper = bots().find(b => b.name === 'Room helper');
  const madeGroup = await api('POST', '/api/groups', {name:'Room for review', memberIds:[chief.id,helper.id]});
  expect(madeGroup.status).toBe(201);
  expect(madeGroup.body.group.memberIds).toEqual([chief.id]);
  expect(bots().find(b=>b.id===helper.id).staged.heldWork.map((w:any)=>w.kind)).toEqual(['ask','group-add']);
  writeFileSync(join(fixture.info.dataDir, 'finish-group'), '1');
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.groups.find((g:any)=>g.id===madeGroup.body.group.id)?.memberIds, {timeout:20_000}).toContain(helper.id);
}, 60_000);

it('owner review after the caller ended releases held peer work without another caller turn', async () => {
  const made = await api('POST', '/api/bots', { name: 'Review lead', section: 'Review team', modelSelection: { instanceId: 'creatorReview', model: 'fake-model' } });
  const chief = made.body.bot;
  expect((await api('PATCH', `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: 'section', computer: 'off', browser: false, composio: false })).status).toBe(200);
  expect((await api('POST', `/api/bots/${chief.id}/messages`, { text: 'Create a helper.' })).status).toBe(202);
  const bots = () => JSON.parse(readFileSync(join(fixture.info.dataDir, 'bots.json'), 'utf8')) as any[];
  await expect.poll(() => bots().find(b => b.name === 'Review helper')?.staged?.heldWork.length, { timeout: 20_000 }).toBe(1);
  const helper = bots().find(b => b.name === 'Review helper');
  writeFileSync(join(fixture.info.dataDir, 'finish-review'), '1');
  const env = { ...process.env, MURAGE_DATA_DIR: fixture.info.dataDir };
  const wait = await runControlMurage(['wait', '--bot', chief.id, '--timeout', '15', '--url', fixture.info.url], { env });
  await expect.poll(() => bots().find(b => b.id === helper.id)?.staged?.reason, { timeout: 20_000 }).toBe('outside');
  const inbox = async () => (await api('GET', '/api/inbox?view=decisions')).body;
  const before = await inbox();
  expect.soft(before.botReviews).toEqual([{ id: helper.id, name: helper.name }]);
  const unproven = await fetch(fixture.info.url + '/api/inbox');
  expect(await unproven.json()).not.toHaveProperty('botReviews');
  const review = await api('GET', `/api/bots/${helper.id}/review`);
  const activated = await api('POST', `/api/bots/${helper.id}/review`, { action: 'activate', seen: { renderer: 'bot-review@1', digest: review.body.digest } });
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  const after = await inbox();
  expect(after.botReviews ?? []).toEqual([]);
  expect.soft(after.questions).toBe(before.questions - 1);
  const repeat = await api('POST', `/api/bots/${helper.id}/review`, { action: 'activate', seen: { renderer: 'bot-review@1', digest: review.body.digest } });
  expect(repeat).toEqual({ status: 200, body: { ok: true, alreadyActive: true, message: 'This bot is already active.' } });
  await expect.poll(async () => (await api('GET', `/api/threads/${chief.threadId}/messages?limit=200`)).body.messages.filter((m: any) => m.copyOf && m.from?.botId === helper.id).length, { timeout: 30_000 }).toBe(1);
  const messages = await runControlMurage(['messages', '--bot', chief.id, '--limit', '30', '--url', fixture.info.url], { env });
  console.info('BOTCREATE_OWNER_REVIEW', JSON.stringify({ wait, review, activated, messages, fixture: fixture.info }));
}, 90_000);

// MAIN-RULING :35750 (4): an ordinary Auto creation on a turn that already read outside content. The bot-management call skips the
// own-tool gate (index.ts:37637) and the commit-time decision (index.ts:39132, outside-authority.ts:91) stages it for the owner's
// review: never active, before or after the turn ends.
it('an Auto Chief creating a bot on an already-marked turn gets a staged outside bot, never an active one', async () => {
  const made = await api('POST', '/api/bots', { name: 'Marked lead', section: 'Marked team', modelSelection: { instanceId: 'creatorMarked', model: 'fake-model' } });
  const chief = made.body.bot;
  expect((await api('PATCH', `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: 'section', computer: 'off', browser: false, composio: false, autoApprove: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === chief.id), 'the Chief is on Auto').toMatchObject({ autoApprove: true });
  expect((await api('POST', `/api/bots/${chief.id}/messages`, { text: 'Create a helper.' })).status).toBe(202);
  const bots = () => JSON.parse(readFileSync(join(fixture.info.dataDir, 'bots.json'), 'utf8')) as any[];
  await expect.poll(() => bots().find(b => b.name === 'Marked helper')?.staged?.reason, { timeout: 20_000 }).toBe('outside');
  const helper = bots().find(b => b.name === 'Marked helper');
  expect((await api('POST', `/api/bots/${helper.id}/messages`, { text: 'Should wait.' })).status, 'a staged bot takes no work').toBe(409);
  writeFileSync(join(fixture.info.dataDir, 'finish-marked'), '1');
  const env = { ...process.env, MURAGE_DATA_DIR: fixture.info.dataDir };
  await runControlMurage(['wait', '--bot', chief.id, '--timeout', '15', '--url', fixture.info.url], { env });
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === chief.id)?.busy, { timeout: 20_000 }).toBe(false);
  expect(bots().find(b => b.id === helper.id)?.staged?.reason, 'still staged for review once the turn ended').toBe('outside');
  expect((await api('POST', `/api/bots/${helper.id}/messages`, { text: 'Should still wait.' })).status, 'still takes no work once the turn ended').toBe(409);
}, 90_000);
