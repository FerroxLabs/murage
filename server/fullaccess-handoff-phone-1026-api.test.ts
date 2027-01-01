// secret-scan: fixture (fake device id, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-fullaccess WITNESS (ASTRA f6cb00d69c High, index.ts:18038/:18047/:19010): the owner's attended hand-off that ends an
// earlier unattended mark in a teammate's main chat ends the window as the owner's words do (no card at Full access), but the mark still
// counts for the turn's automation ancestry, which gates the owner's phone (and email and venue mounts): before the fix, ending the mark
// also made the hand-off a phone owner turn, so a No limits teammate mounted the owner's phone jobs from a chat words nobody proved the
// owner sent had just marked. P1 pins that it does not; P0 (unmarked chat, the same hand-off mounts phone jobs) shows the reading works.
// Real server, real path: the owner's desktop send on A -> the turn's own comms token -> POST /api/internal/delegate-bot (P1) or
// POST /api/internal/ask-bot (P2, the other start that names its source thread, index.ts askBotAndWait) -> B's turn in
// B's main chat -> startTurn mounts (index.ts noLimitsPhone) -> the fake engine's dump of B's MCP servers. The mark is set by a
// POST /api/bots/:id/messages with no surface proof. Fixture only: one paired phone in the registry and the phone feature on.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { withTurnSecrets } from './testing/fixture-dump.ts';
import { raiseLevel } from './testing/raise-level.ts';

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

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs=await import('node:fs'),path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.features={...cfg.features,phoneTools:true};fs.writeFileSync(file,JSON.stringify(cfg));
    const {registerHooks}=await import('node:module');
    registerHooks({load(url,context,next){
      if(!url.endsWith('/server/index.ts'))return next(url,context);
      const anchor='return phoneRegistryOnce ??= new PhoneRegistry(database(), () => Date.now());';
      let source=fs.readFileSync(new URL(url),'utf8');if(!source.includes(anchor))throw Error('fixture phone anchor missing');
      source=source.replace(anchor,"if (phoneRegistryOnce) return phoneRegistryOnce;phoneRegistryOnce = new PhoneRegistry(database(), () => Date.now());phoneRegistryOnce.put('11111111-1111-4111-8111-111111111111',{...JSON.parse(fsForFixture.readFileSync(new URL('../apps/mobile/contract/phone-jobs.json',import.meta.url),'utf8')).registration.valid,name:'Fixture phone'});return phoneRegistryOnce;");
      return {format:'module-typescript',shortCircuit:true,source:"import * as fsForFixture from 'node:fs';\\n"+source};
    }});
  ` });
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret', undefined, 200, {})).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  model = (await ok('GET', '/api/instances')).instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
}, 120000);
afterAll(async () => { await fixture?.close(); });

async function noLimitsBot(name: string) {
  const bot = (await ok('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', phoneApps: { calendar: 'read' } });
  const raised = await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true });
  if (raised.status !== 200) throw new Error(`setup: raising to No limits answered ${raised.status}`);
  return bot;
}
const idle = (botId: string) => expect.poll(async () => (await ok('GET', '/api/bots?messages=0')).bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 30000 }).toBe(false);
/** The newest dumped turn whose prompt carries `text`, once its MCP servers are written. */
async function dumpOf(text: string, at = -1): Promise<any> {
  let dump: any;
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture.fixtureDumpLogPath, 'utf8').trim().split('\n').filter((l) => l.includes(text)).at(at);
      dump = line ? withTurnSecrets(JSON.parse(line)) : undefined;
      return Boolean(dump?.mcpConfig?.mcpServers?.agents);
    } catch { return false; }
  }, { timeout: 30000 }).toBe(true);
  return dump;
}
/** The owner's desktop send on A's main chat; its held turn delegates to (or asks) B's main chat. Returns B's turn's MCP server names. */
async function handoffMounts(a: any, b: any, label: string, route: 'delegate' | 'ask' = 'delegate'): Promise<string[]> {
  const text = `__fixture_hold_authority__ ${label} source`;
  await ok('POST', `/api/bots/${a.id}/messages`, { threadId: a.threadId, text }, 202);
  const source = await dumpOf(text);
  const token = source.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN as string;
  if (!/^[a-f0-9]{48}$/.test(token ?? '')) throw new Error('setup: the source turn has no comms token');
  const handed = `${label} handed`;
  const call = fetch(`${fixture.info.url}/api/internal/${route}-bot`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fromBotId: a.id, fromThreadId: a.threadId, toBotId: b.id, message: handed, depth: 0 }),
  });
  const release = () => writeFileSync(join(fixture.fixtureFinishGateDir, String(source.pid)), 'finish');
  if (route === 'delegate') {
    const queued = await call;
    if (queued.status !== 200) throw new Error(`setup: delegate answered ${queued.status} ${await queued.text()}`);
    release();
  } else void call.catch(() => undefined);
  const target = await dumpOf(handed);
  await idle(b.id);
  if (route === 'ask') release();
  await idle(a.id);
  return Object.keys(target.mcpConfig.mcpServers).sort();
}

// PHONESHARED-1028 (the owner's answer 2, "stop it"): a hand-off is never the owner's own line, so no phone tools; the lead's own turn has them.
it('P0 the owner\'s attended hand-off into an unmarked No limits teammate\'s main chat: the lead\'s turn has the owner\'s phone jobs, the teammate\'s has none', async () => {
  const [a, b] = [await noLimitsBot('Q26 P0 lead'), await noLimitsBot('Q26 P0 mate')];
  const mounts = await handoffMounts(a, b, 'q26 p0');
  expect(mounts).toContain('agents');
  expect(mounts).not.toContain('phoneJobs');
  // the lead's own turn, not the later one that brings the teammate's answer
  expect(Object.keys((await dumpOf('q26 p0 source', 0)).mcpConfig.mcpServers)).toContain('phoneJobs');
}, 120000);

it('P1 the same hand-off into a main chat an earlier unproven send marked ends the mark but not its ancestry: no phone jobs', async () => {
  const [a, b] = [await noLimitsBot('Q26 P1 lead'), await noLimitsBot('Q26 P1 mate')];
  await ok('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: 'q26 p1 words nobody proved' }, 202, {});
  await idle(b.id);
  const mounts = await handoffMounts(a, b, 'q26 p1');
  expect(mounts).toContain('agents');
  expect(mounts).not.toContain('phoneJobs');
}, 120000);

it('P2 the owner\'s attended ask (the ask route) into a marked No limits teammate\'s main chat: no phone jobs either', async () => {
  const [a, b] = [await noLimitsBot('Q26 P2 lead'), await noLimitsBot('Q26 P2 mate')];
  await ok('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: 'q26 p2 words nobody proved' }, 202, {});
  await idle(b.id);
  const mounts = await handoffMounts(a, b, 'q26 p2', 'ask');
  expect(mounts).toContain('agents');
  expect(mounts).not.toContain('phoneJobs');
}, 120000);
