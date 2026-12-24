// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SC09 + SC10 (SWEEP-1210 configs): a project's "Auto within work folders" and the cost estimate on a real server whose one
// engine is the fake Claude under its real driver kind ("claudeAgent", what the index.ts callers pass), never the short word.
// Owners: witnesses = q1026-fix-configs2; project work profile + usage ledger code = their files' lanes (P03 for the profile).
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { removeTempDirSync } from './testing/cleanup.ts';

let fixture: VerificationServer, desktop: Record<string, string>;
const work = realpathSync(mkdtempSync(join(tmpdir(), 'claude-kind-work-')));
// A second work folder: the turn runs in the first, so a write into the second is judged by the project profile alone.
const second = realpathSync(mkdtempSync(join(tmpdir(), 'claude-kind-second-')));
// The Claude instance runs in its asking mode (permissionMode "default") and asks about one Write inside the work folder.
const instrumentation = `
const fs=await import('node:fs'),path=await import('node:path');
const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');
const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
cfg.instances.verification.config={...cfg.instances.verification.config,permissionMode:'default'};
cfg.instances.verification.environment={...(cfg.instances.verification.environment??{}),FAKE_CLAUDE_PERM_TOOL:'Write',FAKE_CLAUDE_PERM_INPUT_FILE:path.join(process.env.MURAGE_DATA_DIR,'permission-input.json')};
fs.writeFileSync(file,JSON.stringify(cfg));
// SC10 owner shared-work: a Claude bot shared with every team and one team's work thread on it, written before the server reads its files.
const { Store } = await import(${JSON.stringify(new URL('./store.ts', import.meta.url).href)});
const { teamIdFor } = await import(${JSON.stringify(new URL('./team-identities.ts', import.meta.url).href)});
const { STATIC_CLAUDE_MODELS } = await import(${JSON.stringify(new URL('./drivers/claude.ts', import.meta.url).href)});
const store = new Store(() => ({ instanceId: 'verification', model: STATIC_CLAUDE_MODELS.default }));
const shared = store.createBot({ name: 'Shared writer', section: 'Home' }, { seedMessages: false }); shared.sharedWith = { mode: 'all', teams: [] };
store.createBot({ name: 'Garden lead', section: 'Garden' }, { seedMessages: false });
const work = store.createTask(shared.id, 'Garden work', false); work.sharedWork = { teamId: teamIdFor('Garden'), createdAt: Date.now() };
store.saveBots();
fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'shared-fixture.json'), JSON.stringify({ botId: shared.id, threadId: work.threadId }));
`;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(40000),
    headers: { ...desktop, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
const messages = async (thread: string) => (await api('GET', `/api/threads/${thread}/messages?limit=200`)).body.messages as any[];
const openCard = (rows: any[]) => rows.find(m => m.kind === 'options' && m.card?.requestId && m.card.answered === undefined);
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await fetch(fixture.info.url + '/api/desktop-secret').then(r => r.json() as any)).secret };
}, 120000);
afterAll(async () => { await fixture?.close(); removeTempDirSync(work); removeTempDirSync(second); });

it('SC09 + SC10: a Claude member at Ask writes inside the work folder without a card, and its turn records a cost estimate', async () => {
  const instances = await api('GET', '/api/instances');
  const claude = instances.body.instances.find((i: any) => i.instanceId === 'verification');
  expect(claude.driverKind).toBe('claudeAgent');
  const made = await api('POST', '/api/bots', { name: 'Catalogue writer', modelSelection: { instanceId: 'verification', model: claude.models.options[0].id } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  expect((await api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', settingsScope: 'defaults', autoApprove: false, fullAccess: false, noLimits: false })).status).toBe(200);
  expect((await api('GET', '/api/bots')).body.bots.find((b: any) => b.id === bot.id).autoApprove ?? false).toBe(false);
  const room = (await api('POST', '/api/groups', { name: 'Winter catalogue', memberIds: [bot.id],
    setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } }, channelProject: { goal: 'Write the winter catalogue' } })).body.group;
  const revision = async () => (await api('GET', `/api/groups/${room.id}/project`)).body.settings.revision;
  expect((await api('PUT', `/api/groups/${room.id}/project/work-roots`, { expectedRevision: await revision(), roots: [{ path: work, label: 'Catalogue' }, { path: second, label: 'Shop copy' }] })).status).toBe(200);
  expect((await api('PATCH', `/api/groups/${room.id}/project/work-profile`, { expectedRevision: await revision(), workProfile: 'auto-in-roots' })).status).toBe(200);
  mkdirSync(join(second, 'drafts'), { recursive: true });
  writeFileSync(join(fixture.info.dataDir, 'permission-input.json'), JSON.stringify({ file_path: join(second, 'drafts', 'winter.md'), content: 'Winter range' }));
  expect((await api('POST', `/api/groups/${room.id}/messages`, { text: '__fixture_permission_tool__ write the draft' })).status).toBe(202);
  // SC09: the engine is told yes inside the work folder, and the owner never gets a card for it.
  await expect.poll(async () => (await messages(room.threadId)).some(m => m.text?.includes('permission: allowed')), { timeout: 45000 }).toBe(true);
  expect(openCard(await messages(room.threadId))?.text ?? null).toBeNull();
  // SC10: the turn's ledger row carries the engine's cost as an estimate.
  const ledger = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return db.prepare("SELECT engine, charge_kind, charge FROM usage_ledger WHERE bot_id=? AND group_id=?").all(bot.id, room.id) as any[]; } finally { db.close(); } };
  await expect.poll(() => ledger().length, { timeout: 30000 }).toBeGreaterThan(0);
  expect(ledger().map(row => [row.engine, row.charge_kind])).toEqual([['claudeAgent', 'estimate']]);
}, 150000);

it('SC10 (usage-ledger.ts:210): the owner\'s turn on a shared Claude bot\'s team work records a cost estimate', async () => {
  const seeded = JSON.parse(readFileSync(join(fixture.info.dataDir, 'shared-fixture.json'), 'utf8')) as { botId: string; threadId: string };
  expect((await api('GET', '/api/bots')).body.bots.find((b: any) => b.id === seeded.botId)?.modelSelection?.instanceId ?? 'verification').toBe('verification');
  expect((await api('POST', `/api/bots/${seeded.botId}/messages`, { threadId: seeded.threadId, text: 'List three garden jobs for spring.' })).status).toBe(202);
  const ledger = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return db.prepare("SELECT engine, charge_kind FROM usage_ledger WHERE bot_id=? AND settle_key LIKE 'shared-owner:%'").all(seeded.botId) as any[]; } finally { db.close(); } };
  await expect.poll(() => ledger().length, { timeout: 45000 }).toBeGreaterThan(0);
  expect(ledger().map(row => [row.engine, row.charge_kind])).toEqual([['claudeAgent', 'estimate']]);
}, 120000);
