// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CHIEF-TRIAGE-1023 section 5, W12: a Chief turn below No limits that read outside content cannot post a card suggestion. Every row
// boots the real server, starts a real turn on the entry point it names, takes that turn's own capability from the
// engine it was handed to, marks the turn through a real own route (GET /api/internal/skills, a reader that marks),
// and calls POST /api/internal/propose-card-triage. Nothing is injected into server state.
//
// HEADLESS ONLY: launchVerificationServer uses a throwaway data folder and fake engines.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { APPROVE_ALL_THREAD, approvalBatchDigest } from '../shared/approval-digest.ts';
import { proofMessage } from './approval-fresh-auth.ts';
import { OWNER_TURN_ONLY_TEXT } from './chief-triage.ts';
import { OUTSIDE_WRITE_REFUSAL } from './outside-own.ts';
import { statesAround } from './testing/line-source.ts';
import { withTurnSecrets } from './testing/fixture-dump.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer, desktop: Record<string, string>;
const HOLD = '__fixture_hold_authority__';
// The fake engine holds every turn open, so each turn's own capability stays live for the calls below.
const instrumentation = `
const { existsSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const { registerHooks } = await import('node:module');
const { setTimeout: delay } = await import('node:timers/promises');
const dataDir = process.env.MURAGE_DATA_DIR;
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
process.env.FAKE_CLAUDE_MODE = 'hang';
process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: 'npm run build' });
process.env.FAKE_TELEGRAM_DIR = join(dataDir, 'telegram-fixture');
await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'testing/telegram-fetch-preload.mjs')).href)});

// Pause an actual dependency while respondToCard is awaiting it. The real
// resolver still runs. The test changes the roster through the desktop route.
globalThis.waitForTriageFixture = async (requestId) => {
  const control = join(dataDir, 'triage-answer-gates', Buffer.from(requestId).toString('base64url'));
  if (!existsSync(control)) return;
  writeFileSync(control + '.entered', '');
  for (let elapsed = 0; elapsed < 20000; elapsed += 20) {
    if (existsSync(control + '.release')) return;
    await delay(20);
  }
  throw new Error('Fixture never released the approval');
};
globalThis.noteTriageFixtureBody = (id) => writeFileSync(join(dataDir, 'triage-body-' + id), '');
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url.endsWith('/server/decision/dispatch.ts')) return pauseDecisionDispatch(loaded);
  if (url.endsWith('/server/read-body.ts')) {
    const anchor = 'signal?: AbortSignal): Promise<any> {';
    const source = String(loaded.source);
    if (!source.includes(anchor)) throw new Error('Fixture body reader missing');
    return { ...loaded, source: source.replace(anchor, anchor +
      " const fixtureRead = req.headers['x-fixture-triage-read'];" +
      " if (typeof fixtureRead === 'string' && /^[a-f0-9-]{36}$/.test(fixtureRead)) globalThis.noteTriageFixtureBody(fixtureRead);") };
  }
  if (url.endsWith('/server/chief-triage.ts')) {
    const cap = 'TRIAGE_MAX_PROPOSALS = 64';
    if (!String(loaded.source).includes(cap)) throw new Error('Fixture proposal cap anchor missing');
    return { ...loaded, source: stripParamProps(String(loaded.source).replace(cap, 'TRIAGE_MAX_PROPOSALS = 2')) };
  }
  if (!url.endsWith('/server/host-computer-consent.ts')) return loaded;
  const anchor = 'export function resolveHostComputerConsent(';
  const source = String(loaded.source);
  if (!source.includes(anchor)) throw new Error('Fixture answer dependency missing');
  return { ...loaded, source: source.replace(anchor, 'function resolveHostComputerConsentNow(') +
    '\\nexport async function resolveHostComputerConsent(requestId, ...args) {' +
    ' await globalThis.waitForTriageFixture(requestId); return resolveHostComputerConsentNow(requestId, ...args); }' };
} });
// Boot shim for the pre-r2 tree 668968b9a8 only (W15-PRIV base run): it applies the eb4bd1e2e8 strippable-constructor
// rewrite (W-STRIP-1) so type stripping can load chief-triage.ts. Every tree from eb4bd1e2e8 on has no such text: no-op.
function stripParamProps(src) {
  src = src.replace('constructor(readonly status: number, readonly code: string, message: string) { super(message); }',
    'readonly status: number; readonly code: string; constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }');
  for (const [first, type] of [['now', '() => number'], ['host', 'ProposalHost']]) {
    const head = 'constructor(private readonly ' + first + ': ' + type + ', private readonly newId: () => string = ';
    const at = src.indexOf(head);
    if (at < 0) continue;
    const end = src.indexOf(') {}', at);
    src = src.slice(0, at) + 'private readonly ' + first + ': ' + type + '; private readonly newId: () => string; constructor(' + first + ': ' + type + ', newId: () => string = ' +
      src.slice(at + head.length, end) + ') { this.' + first + ' = ' + first + '; this.newId = newId; }' + src.slice(end + 4);
  }
  return src;
}
function pauseDecisionDispatch(loaded) { const source = String(loaded.source); const anchor = 'return Promise.resolve().then(dispatch);'; if (!source.includes(anchor)) throw new Error('Fixture scheduler missing'); return { ...loaded, source: source.replace(anchor, 'return globalThis.waitForTriageFixture("native-dispatch").then(() => Promise.resolve().then(dispatch));') }; }
`;
type Auth = { authorization: string };
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) as any }; }
  catch { return { status: res.status, body: text }; }
}
const messages = async (threadId: string) => ((await api('GET', `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
/** The Chief's suggestion lines in a thread: by the triage payload, or by the fixed sentence the line always carries. */
const suggestions = async (threadId: string) => (await messages(threadId)).filter((m) => m.triage || (typeof m.text === 'string' && m.text.startsWith('Your Chief suggested reviewing')));
let serial = 0;
const teammateTurns: { id: string; threadId: string }[] = [];
const waiting = async (threadId: string) => (await messages(threadId)).filter((m) => (m.card?.requestId || m.card?.requestHandle) && (m.card.answered === undefined || m.card.answered === null) && !m.card.dismissed);
/** A team of its own: a Chief and a teammate, both on the fake engine that holds its turn; the teammate waits on one card. */
async function team(tag: string, level: 'ask' | 'no-limits', withQuestion = true) {
  const section = `Tri ${tag} ${++serial}`;
  const model = (await api('GET', '/api/instances')).body.instances.find((x: any) => x.instanceId === 'verification').models.options[0].id;
  const chiefMade = await api('POST', '/api/bots', { name: `Chief ${tag} ${serial}`, modelSelection: { instanceId: 'verification', model } });
  expect(chiefMade.status).toBe(201);
  const chief = chiefMade.body.bot as { id: string; threadId: string; name: string };
  expect((await api('PATCH', `/api/bots/${chief.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', autoApprove: false, fullAccess: false, noLimits: false })).status).toBe(200);
  expect((await api('PATCH', `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: 'section', section })).status).toBe(200);
  if (level === 'no-limits') expect((await raiseLevel(api, chief.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const mateMade = await api('POST', '/api/bots', { name: `Mate ${tag} ${serial}`, modelSelection: { instanceId: 'verification', model } });
  expect(mateMade.status).toBe(201);
  const mate = mateMade.body.bot as { id: string; threadId: string };
  expect((await api('PATCH', `/api/bots/${mate.id}`, { computer: 'off', browser: false, composio: false, autoReview: 'off', autoApprove: false, fullAccess: false, noLimits: false, section })).status).toBe(200);
  if (!withQuestion) return { chief, mate, section, mateAuth: undefined };
  // the teammate's own held turn asks the owner a question through the real ask_user route: the waiting card
  expect((await api('POST', `/api/bots/${mate.id}/messages`, { threadId: mate.threadId, text: `${HOLD} mate ${section}` })).status).toBe(202);
  teammateTurns.push(mate);
  const mateAuth = await turnAuth(`mate ${section}`);
  const asked = await api('POST', '/api/internal/ask-user', { questions: [{ question: 'Which fixture?', options: [{ label: 'One' }, { label: 'Two' }] }] }, mateAuth);
  expect(asked.status, JSON.stringify(asked.body)).toBe(201);
  expect(await waiting(mate.threadId), JSON.stringify((await messages(mate.threadId)).slice(-3))).toHaveLength(1);
  return { chief, mate, mateAuth, section };
}
/** The capability of the held turn whose prompt carries `marker`: read from what the engine was handed. */
async function turnAuth(marker: string, after = 0): Promise<Auth> {
  let token = '';
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture.fixtureDumpLogPath, 'utf8').trim().split('\n').slice(after).reverse().find((value) => value.includes(marker));
      if (!line) return false;
      token = withTurnSecrets(JSON.parse(line)).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN ?? '';
      return token !== '';
    } catch { return false; }
  }, { timeout: 30000, interval: 250 }).toBe(true);
  return { authorization: 'Bearer ' + token };
}
/** The owner's own new line in the Chief's direct chat. */
async function directTurn(chief: { id: string; threadId: string }, marker: string): Promise<Auth> {
  expect((await api('POST', `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: `${HOLD} ${marker}` })).status).toBe(202);
  return turnAuth(marker);
}
const list = (auth: Auth) => api('POST', '/api/internal/list-teammate-cards', {}, auth);
const propose = (auth: Auth, refs: string[]) => api('POST', '/api/internal/propose-card-triage', { groups: [{ label: 'Fixture group', refs }], note: 'Fixture note' }, auth);
/** The turn reads through an own tool that marks (skills_list, OWN_MARKS): the real route, the real mark. */
async function readOutside(auth: Auth) { expect((await api('GET', '/api/internal/skills', undefined, auth)).status).toBe(200); }
// Send headers first. The real reader acknowledges reaching the body boundary; the test can mark the turn before sending it.
function stagedProposal(auth: Auth, ref: string, onRead?: () => Promise<void>) {
  const tag = randomUUID();
  const path = join(fixture.info.dataDir, 'triage-body-' + tag);
  const body = JSON.stringify({ groups: [{ label: 'Fixture group', refs: [ref] }] });
  return new Promise<{ status: number; bodySent: boolean; error?: string }>((resolve, reject) => {
    let bodySent = false;
    const req = httpRequest(fixture.info.url + '/api/internal/propose-card-triage', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-fixture-triage-read': tag },
    }, (res) => {
      clearInterval(waitForBody);
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, bodySent, error: JSON.parse(text).error }); }
        catch (error) { reject(error); }
        req.destroy();
      });
    });
    const waitForBody = setInterval(() => {
      if (!existsSync(path)) return;
      clearInterval(waitForBody);
      void Promise.resolve().then(onRead).then(() => { bodySent = true; req.end(body); }, (error) => req.destroy(error));
    }, 20);
    req.setTimeout(15000, () => req.destroy(new Error('Fixture did not reach the internal request body')));
    req.on('error', (error) => { clearInterval(waitForBody); reject(error); });
    req.flushHeaders();
  });
}
const stop = (chief: { id: string; threadId: string }, threadId = chief.threadId) =>
  api('POST', `/api/bots/${chief.id}/interrupt`, { threadId });
const dumps = () => readFileSync(fixture.fixtureDumpLogPath, 'utf8').trimEnd().split('\n');
async function runThread(runId: string, timeout = 30000): Promise<string> {
  expect(typeof runId).toBe('string');
  let run: { status: string; threadId?: string; error?: string } | undefined;
  await expect.poll(async () => {
    run = (await api('GET', '/api/routines')).body.runs.find((r: any) => r.id === runId);
    return run?.threadId ? 'started' : run?.status === 'failed' ? run.error : 'queued';
  }, { timeout }).toBe('started');
  return run!.threadId!;
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation, dumpLog: true });
  mkdirSync(join(fixture.info.dataDir, 'triage-answer-gates'));
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await api('GET', '/api/desktop-secret', undefined, {})).body.secret };
}, 180000);
afterEach(async () => { for (const mate of teammateTurns.splice(0)) await stop(mate); });
afterAll(async () => { await fixture?.close(); });

describe('W12 direct chat: the owner asks, the Chief turn then reads outside content', () => {
  // Control: the same fixture posts on a clean turn, so a refusal below is the mark and nothing else.
  it.each(['ask', 'no-limits'] as const)('W12-CTL a clean owner-started Chief turn posts its suggestion (%s)', async (level) => {
    const t = await team(`ctl-${level}`, level);
    const auth = await directTurn(t.chief, `ctl ${t.section}`);
    try {
      const listed = await list(auth);
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect(listed.body.cards).toHaveLength(1);
      const posted = await propose(auth, [listed.body.cards[0].ref]);
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      expect(await suggestions(t.chief.threadId), JSON.stringify((await messages(t.chief.threadId)).slice(-2))).toHaveLength(1);
    } finally { await stop(t.chief); }
  }, 120000);

  // SITES rows D1 (below No limits: outside-own.ts lane branch, index.ts ownLaneTurn) and D2 (at No limits: the early return).
  it.each(['ask'] as const)('W12-D a marked owner-started Chief turn is refused and posts nothing (%s)', async (level) => {
    const t = await team(`d-${level}`, level);
    const auth = await directTurn(t.chief, `marked ${t.section}`);
    try {
      const listed = await list(auth);
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect(listed.body.cards).toHaveLength(1);
      await readOutside(auth);
      const refused = await propose(auth, [listed.body.cards[0].ref]);
      const shown = await suggestions(t.chief.threadId);
      expect({ status: refused.status, error: refused.body?.error, proposalId: refused.body?.proposalId, suggestions: shown.length })
        .toEqual({ status: 403, error: OUTSIDE_WRITE_REFUSAL, proposalId: undefined, suggestions: 0 });
      // the teammate's card is untouched and still waiting for the owner
      expect(await waiting(t.mate.threadId)).toHaveLength(1);
    } finally { await stop(t.chief); }
  }, 120000);

  it('W12-NL a marked No limits owner can post the same suggestion', async () => {
    const t = await team('marked-unlimited', 'no-limits');
    const auth = await directTurn(t.chief, `marked ${t.section}`);
    try {
      const listed = await list(auth);
      expect(listed.status).toBe(200);
      expect(listed.body.cards).toHaveLength(1);
      await readOutside(auth);
      const posted = await propose(auth, [listed.body.cards[0].ref]);
      const shown = await suggestions(t.chief.threadId);
      const receipt = posted.body?.proposalId ? await api('GET', `/api/triage/${posted.body.proposalId}`) : undefined;
      expect({ status: posted.status, proposals: shown.length, hasReceipt: receipt?.status === 200 })
        .toEqual({ status: 201, proposals: 1, hasReceipt: true });
      expect(await waiting(t.mate.threadId)).toHaveLength(1);
    } finally { await stop(t.chief); }
  }, 120000);

  it('W12-EARLY a marked Ask turn gets its refusal before it supplies a body', async () => {
    const ask = {
      status: 403, bodySent: false, error: OUTSIDE_WRITE_REFUSAL, suggestions: 0,
    };
    const noLimits = { status: 201, bodySent: true, error: undefined, suggestions: 1 };

    // The raw request sends headers first, then waits for either a response or the real body reader.
    // Ask must get its response first. No limits must reach the reader and post exactly once.
    const admission = await stagedPermissionResults('admission', 'before');

    expect(admission).toEqual([ask, noLimits]);
  }, 120000);

  it('W12-D3 a mark that lands while the call is in flight still refuses it', async () => {
    const ask = { status: 403, bodySent: true, error: OUTSIDE_WRITE_REFUSAL, suggestions: 0 };
    const noLimits = { status: 201, bodySent: true, error: undefined, suggestions: 1 };


    // Both calls enter the body reader before the outside mark is recorded.
    // Each reply and its durable result must reflect the effective level.
    const inflight = await stagedPermissionResults('d3', 'during');

    expect(inflight).toEqual([ask, noLimits]);
  }, 120000);
});

describe('W12/W23 entry routes', () => {
  const unknownRef = 'tr-' + '0'.repeat(32);
  const originRefusal = { status: 403, code: 'owner_turn_only', error: OWNER_TURN_ONLY_TEXT, proposalId: undefined, suggestions: 0 };
  const outcome = async (auth: Auth, threadId: string, ref = unknownRef) => {
    const reply = await propose(auth, [ref]);
    return { status: reply.status, code: reply.body?.code, error: reply.body?.error, proposalId: reply.body?.proposalId, suggestions: (await suggestions(threadId)).length };
  };
  const expectOriginRefused = async (auth: Auth, threadId: string) => {
    await readOutside(auth);
    expect(await outcome(auth, threadId)).toEqual(originRefusal);
    expect((await list(auth)).body?.code).toBe('owner_turn_only');
  };
  const expectAskRefused = async (auth: Auth, threadId: string, ref?: string) => {
    const clean = await outcome(auth, threadId, ref); expect(clean).toEqual(originRefusal);
    await readOutside(auth);
    expect(await outcome(auth, threadId, ref)).toEqual(originRefusal);
    expect((await list(auth)).body?.code).toBe('owner_turn_only');
  };

  it('G-ROUTINE a marked No limits routine still needs a direct owner start', async () => {
    const t = await team('routine', 'no-limits', false);
    const marker = `routine ${t.section}`;
    const made = await api('POST', '/api/routines', { botId: t.chief.id, name: marker, prompt: `${HOLD} ${marker}`, permissionMode: 'unlimited', enabled: false, schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() } });
    expect(made.status).toBe(201);
    const started = await api('POST', `/api/routines/${made.body.routine.id}/run`, {});
    expect(started.status).toBe(201);
    const threadId = await runThread(started.body.run.id);
    try { await expectOriginRefused(await turnAuth(marker), threadId); }
    finally { await stop(t.chief, threadId); }
    expect(await suggestions(t.chief.threadId)).toHaveLength(0);
  }, 120000);

  it('G-NOTCHIEF a teammate that is not the Chief', async () => {
    const t = await team('notchief', 'ask');
    const clean = await propose(t.mateAuth!, [unknownRef]);
    expect({ status: clean.status, code: clean.body?.code }).toEqual({ status: 403, code: 'not_chief' });
    await readOutside(t.mateAuth!);
    expect(await outcome(t.mateAuth!, t.mate.threadId)).toEqual({ ...originRefusal, code: 'not_chief', error: 'Only your Chief can sort cards.' });
  }, 120000);

  it('G-ROOM a marked Chief answering in a room still gets the origin refusal', async () => {
    const t = await team('room', 'ask', false);
    const marker = `room ${t.section}`;
    const room = (await api('POST', '/api/groups', { name: `Room ${t.section}`, memberIds: [t.chief.id, t.mate.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: t.chief.id } } })).body.group as { id: string; threadId: string };
    expect(room?.threadId).toBeTruthy();
    expect((await api('POST', `/api/groups/${room.id}/messages`, { text: `${HOLD} ${marker}`, responderId: t.chief.id, sendId: `room-${Date.now()}-fixture-pad` })).status).toBe(202);
    try { await expectAskRefused(await turnAuth(marker), room.threadId); }
    finally { await api('POST', `/api/groups/${room.id}/interrupt`, { threadId: room.threadId }); }
  }, 120000);

  it('G-WEBHOOK a real webhook delivery at No limits still needs a direct owner start', async () => {
    const t = await team('webhook', 'no-limits', false);
    const marker = `delivery ${t.section}`;
    const hook = await api('POST', '/api/webhooks', { name: 'Fixture delivery', prompt: `${HOLD} ${marker}`, botId: t.chief.id, runOn: 'ember' });
    expect(hook.status).toBe(201);
    const delivered = await fetch(hook.body.credential.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'fixture' }) });
    expect(delivered.status).toBe(202);
    const { runId } = await delivered.json() as { runId: string };
    // The scheduler waits up to 90 seconds for connected-app startup, then admits real deliveries.
    const threadId = await runThread(runId, 125000);
    try { await expectOriginRefused(await turnAuth(marker), threadId); }
    finally { await stop(t.chief, threadId); }
  }, 170000);

  it('G-CHANNEL a paired Telegram owner turn still needs a direct owner start', async () => {
    const t = await team('channel', 'no-limits', false);
    expect((await api('PATCH', `/api/bots/${t.chief.id}`, { chiefOfStaff: true, chiefScope: 'workspace' })).status).toBe(200);
    const dir = join(fixture.info.dataDir, 'telegram-fixture');
    mkdirSync(dir, { recursive: true });
    const send = (id: number, text: string) => {
      const from = { id: 301, is_bot: false };
      const chat = { id: from.id, type: 'private' };
      const incoming = join(dir, 'incoming.json');
      writeFileSync(incoming, JSON.stringify([{ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text, from, chat } }]));
      renameSync(incoming, join(dir, 'updates.json'));
    };
    expect((await api('PATCH', '/api/config', { telegram: { botToken: `123:${'f'.repeat(30)}` } })).status).toBe(200);
    const paired = await api('POST', '/api/telegram/pair', { targetBotId: t.chief.id });
    expect(paired.status, paired.body?.error).toBe(200);
    try {
      send(1, `/pair ${paired.body.code}`);
      await expect.poll(async () => (await api('GET', '/api/telegram/status')).body.paired, { timeout: 15000 }).toBe(true);
      const { bindings } = (await api('POST', '/api/memory/action', { action: 'humans' })).body;
      expect((await api('POST', '/api/memory/action', { action: 'human-link', bindingId: bindings[0].id, expectedRevision: bindings[0].revision, as: 'owner' })).status).toBe(200);
      const marker = `channel ${t.section}`;
      send(2, `${HOLD} ${marker}`);
      const auth = await turnAuth(marker);
      const run = (await api('GET', '/api/routines')).body.runs.find((r: any) => r.triggerSource === 'channel' && r.botId === t.chief.id);
      expect(run?.threadId).toBeTruthy();
      try { await expectOriginRefused(auth, run.threadId); }
      finally { await stop(t.chief, run.threadId); }
    } finally { await api('POST', '/api/telegram/revoke', {}); }
  }, 120000);

  // 1.0.24 retired the bot browser-setup card (f9bd128d6f, 410), so the owner's card answer here is a credential card decline; it
  // reaches the same continuation (dispatchSecretResume -> startTurn cardContinuation) the browser decline did. That start carries
  // no owner origin, so the continuation's own ownerOwnStartRuns record is what refuses it here; the cardContinuation mark itself
  // is pinned in owner-started.test.ts.
  it('G-CONTINUE a credential-card answer starts a new turn without inheriting direct owner start', async () => {
    const t = await team('continue', 'ask', false);
    await openPermission(t.mate);
    teammateTurns.push(t.mate);
    const marker = `setup ${t.section}`;
    const original = await directTurn(t.chief, marker);
    const listed = await list(original);
    expect(listed.status).toBe(200);
    expect(listed.body.cards).toHaveLength(1);
    const ref = listed.body.cards[0].ref;
    const card = await api('POST', '/api/internal/request-credential', { fromBotId: t.chief.id, fromThreadId: t.chief.threadId, credentialId: 'xaiApiKey', reason: 'Needed for the fixture.' }, original);
    expect(card.status, JSON.stringify(card.body)).toBe(201);
    expect(card.body?.messageId, JSON.stringify(card.body)).toBeTruthy();
    const position = dumps().length;
    const opened = JSON.parse(dumps().find((line) => line.includes(marker))!);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(opened.pid)), '');
    await expect.poll(async () => (await api('GET', `/api/bots/${t.chief.id}`)).body.bot.busy, { timeout: 15000 }).toBe(false);
    const declined = await api('POST', `/api/bots/${t.chief.id}/secret-cards/${card.body.messageId}/dismiss`, { threadId: t.chief.threadId });
    expect(declined.status, JSON.stringify(declined.body)).toBe(200);
    const auth = await turnAuth('the user declined to provide', position);
    expect(auth.authorization === original.authorization).toBe(false);
    try { await expectAskRefused(auth, t.chief.threadId, ref); }
    finally { await stop(t.chief); }
  }, 120000);
});

it('W2 the published suggestion carries its review control in the real transcript', async () => {
  const t = await team('published', 'ask', false);
  await openPermission(t.mate);
  teammateTurns.push(t.mate);
  const auth = await directTurn(t.chief, `publish ${t.section}`);
  try {
    const listed = await list(auth);
    expect(listed.body.cards).toHaveLength(1);
    const posted = await propose(auth, [listed.body.cards[0].ref]);
    expect(posted.status).toBe(201);
    expect((await suggestions(t.chief.threadId)).map((row) => row.triage)).toEqual([
      { proposalId: posted.body.proposalId, proposed: 1, groups: [{ label: 'Fixture group', n: 1 }], note: 'Fixture note' },
    ]);
  } finally { await stop(t.chief); }
}, 120000);

it.each(['suggestion', 'routine', 'webhook'] as const)('W2 what Murage posts for a turn (%s) rests on what that turn read, and is never its reply', async (kind) => {
  const t = await team(`sources-${kind}`, 'no-limits');
  // The first chat's answer: a new chat's first turn is told of it (the Chief's recent work).
  await directTurn(t.chief, `first ${t.section}`);
  const pid = JSON.parse([...dumps()].reverse().find((line) => line.includes(`first ${t.section}`))!).pid;
  writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), '');
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((bot: any) => bot.id === t.chief.id).busy, { timeout: 20000 }).toBe(false);
  const task = await api('POST', `/api/bots/${t.chief.id}/tasks`, { title: 'Sorting' });
  expect(task.status).toBe(201);
  const { threadId } = task.body.task;
  const routine = await api('POST', '/api/routines', { botId: t.chief.id, name: 'Morning pictures', prompt: 'Draw the sunrise', enabled: false,
    schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() + 86_400_000 } });
  expect(routine.status).toBe(201);
  const auth = await directTurn({ id: t.chief.id, threadId }, `sort ${t.section}`);
  try {
    // One report per chat: a later row of the same turn would be covered by the first one.
    let row: any;
    if (kind === 'suggestion') {
      expect((await propose(auth, [(await list(auth)).body.cards[0].ref])).status).toBe(201);
      [row] = await suggestions(threadId);
    } else {
      const made = await api('POST', '/api/internal/routine-requests', { fromBotId: t.chief.id, fromThreadId: threadId,
        ...(kind === 'routine' ? { action: 'delete', routineId: routine.body.routine.id }
          : { kind: 'webhook', action: 'create', webhook: { name: 'Fixture event report', instructions: 'Summarize the event.' } }) }, auth);
      expect(made, JSON.stringify(made.body)).toMatchObject({ status: 201, body: { autoApproved: true } });
      row = (await messages(threadId)).find((message) => message.text === made.body.summary);
    }
    expect(row.murageLine).toBe(true);
    expect(row.turnId).toBeUndefined();
    expect(statesAround(fixture.info.dataDir, { kind: 'thread', threadId: t.chief.threadId, cause: 'delete-conversation' }, threadId, [row.id]))
      .toEqual({ before: { owner: ['shown'], bots: ['shown'] }, after: { owner: ['shown'], bots: ['withheld'] } });
  } finally { await stop(t.chief, threadId); }
}, 120000);

const previewPath = '/api/inbox/approve-all/preview';
const applyPath = '/api/inbox/approve-all/apply';

// The owner's paired phone app with an attested approval key. Signed (the default) carries the paired-profile proof, so it reads in
// the owner's own sender context like the desktop that opened these cards; unsigned reads outside it, and the sender boundary
// (transcript-page.ts senderWithheld, applied to the Chief suggestion preview at chief-triage.ts judge) keeps the desktop's cards
// out of its preview and batch. q1026-suitetimers owns that sender-scope behaviour (MAIN-RULING :32720).
function phoneFixture(signed = true) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const device = randomUUID();
  const proof = process.env.MURAGE_TEST_DOOR_TOKEN!;
  const headers = {
    'x-murage-companion': '1', 'x-murage-door-token': proof, 'x-murage-companion-token': proof,
    'x-murage-approval-device': device, 'x-murage-approval-class': 'app',
    'x-murage-approval-key': Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url'),
    // the owner's own signed phone: an unsigned door reader loses desktop-sent cards (transcript-page.ts senderWithheld, 886fc8766c)
    ...(signed ? { 'x-murage-paired-profile': proof } : {}),
  };
  return { device, privateKey, headers };
}

async function openPermission(bot: { id: string; threadId: string }) {
  expect((await api('PATCH', `/api/bots/${bot.id}`, { autoApprove: false, fullAccess: false, noLimits: false })).status).toBe(200);
  const sent = await api('POST', `/api/bots/${bot.id}/messages`, {
    threadId: bot.threadId, text: '__fixture_finish_turn__ __fixture_permission_tool__ verify a build',
  });
  expect(sent.status).toBe(202);
  await expect.poll(async () => (await waiting(bot.threadId)).length, { timeout: 30000 }).toBe(1);
}

describe('W15 live companion scope', () => {
  // W15-PRIV: GET and preview redaction on a LIVE proposal (no apply). Base for this High is the pre-r2 tree 668968b9a8
  // (companion-door leak, ASTRA 2485); on 57926887ed and later it is green.
  it('W15-PRIV a card whose thread leaves the door is counted but never named in GET or preview of a live proposal', async () => {
    const t = await team('priv', 'ask', false);
    const secondCreated = await api('POST', '/api/bots', { name: `Second ${t.section}`, modelSelection: (await api('GET', `/api/bots/${t.mate.id}`)).body.bot.modelSelection });
    expect(secondCreated.status).toBe(201);
    const second = secondCreated.body.bot as { id: string; threadId: string };
    const first = t.mate;
    for (const bot of [first, second]) {
      expect((await api('PATCH', `/api/bots/${bot.id}`, { section: t.section, computer: 'off', browser: false, composio: false })).status).toBe(200);
      await openPermission(bot);
    }
    const auth = await directTurn(t.chief, `review ${t.section}`);
    try {
      const listed = await list(auth);
      expect(listed.status).toBe(200);
      const refs = [first, second].map((bot) => listed.body.cards.find((row: any) => row.botId === bot.id && row.batchable)?.ref);
      expect(refs.every(Boolean), JSON.stringify(listed.body)).toBe(true);
      const posted = await propose(auth, refs);
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const proposalId: string = posted.body.proposalId;
      // the unsigned phone app reads outside the desktop's sender context: both cards are counted, never named, with no words and no batch
      // (q1026-suitetimers r8: as for a thread this door cannot see, so no thread or request id either)
      const refused = await api('POST', previewPath, { triage: { proposalId } }, phoneFixture(false).headers);
      expect({ status: refused.status, batchId: refused.body.batchId, eligible: refused.body.eligible, excluded: refused.body.excluded, more: refused.body.more, named: [first.threadId, second.threadId].filter((id) => JSON.stringify(refused.body).includes(id)) }, JSON.stringify(refused.body))
        .toEqual({ status: 200, batchId: null, eligible: [], excluded: [], more: 2, named: [] }); // TARGET:W15-UNSIGNED
      const { headers } = phoneFixture();
      const details = `/api/triage/${proposalId}`;
      expect((await api('GET', details, undefined, headers)).body.rows?.map((row: any) => row.botId)).toEqual([first.id, second.id]);
      const before = await api('POST', previewPath, { triage: { proposalId } }, headers);
      expect(before.body.eligible?.map((row: any) => row.threadId), JSON.stringify(before.body)).toEqual([first.threadId, second.threadId]);
      const hiddenDetails = [second.id, second.threadId, before.body.eligible[1].requestId];
      expect((await api('PATCH', `/api/bots/${second.id}`, { hidden: true })).status).toBe(200);
      const view = await api('GET', details, undefined, headers);
      expect.soft({ status: view.status, leaks: hiddenDetails.filter((key) => JSON.stringify(view.body).includes(key)) }).toEqual({ status: 200, leaks: [] });
      const preview = await api('POST', previewPath, { triage: { proposalId } }, headers);
      expect.soft({ status: preview.status, leaks: hiddenDetails.filter((key) => JSON.stringify(preview.body).includes(key)) }).toEqual({ status: 200, leaks: [] });
      expect.soft({ shown: preview.body.eligible?.map((row: any) => row.threadId), more: preview.body.more }).toEqual({ shown: [first.threadId], more: 1 });
    } finally {
      await stop(t.chief);
      await stop(first);
      await stop(second);
    }
  }, 180000);

  it.each(['next card', 'current card', 'queued card'] as const)('W15 the %s stays open when its thread leaves the door while apply is waiting', async (whose) => {
    const t = await team(whose, 'ask', false);
    const secondCreated = await api('POST', '/api/bots', { name: `Second ${t.section}`, modelSelection: (await api('GET', `/api/bots/${t.mate.id}`)).body.bot.modelSelection });
    expect(secondCreated.status).toBe(201);
    const second = secondCreated.body.bot as { id: string; threadId: string };
    const first = t.mate;
    for (const bot of [first, second]) {
      expect((await api('PATCH', `/api/bots/${bot.id}`, { section: t.section, computer: 'off', browser: false, composio: false })).status).toBe(200);
      await openPermission(bot);
    }
    const auth = await directTurn(t.chief, `review ${t.section}`);
    try {
      const listed = await list(auth);
      expect(listed.status).toBe(200);
      const refs = [first, second].map((bot) => listed.body.cards.find((row: any) => row.botId === bot.id && row.batchable)?.ref);
      expect(refs.every(Boolean), JSON.stringify(listed.body)).toBe(true);
      const posted = await propose(auth, refs);
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const proposalId: string = posted.body.proposalId;
      const { device, privateKey, headers } = phoneFixture();
      const details = `/api/triage/${proposalId}`;
      const initialView = await api('GET', details, undefined, headers);
      expect(initialView.body.rows?.map((row: any) => row.botId)).toEqual([first.id, second.id]);
      const preview = await api('POST', previewPath, { triage: { proposalId } }, headers);
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      const { batchId, eligible } = preview.body;
      expect(eligible.map((row: any) => row.threadId)).toEqual([first.threadId, second.threadId]);
      const requestIds: string[] = eligible.map((row: any) => row.requestId);
      const challenge = await api('POST', applyPath, { batchId, requestIds }, headers);
      expect(challenge.body?.code).toBe('fresh_auth');
      const ch = challenge.body.challenge;
      const digest = await approvalBatchDigest(batchId, device, eligible.map((row: any) => [row.threadId, row.requestId, row.digest]));
      expect(ch.digest).toBe(digest);
      const signature = sign('sha256', Buffer.from(proofMessage({ ...ch, threadId: APPROVE_ALL_THREAD, requestId: batchId })), privateKey).toString('base64url');
      const control = join(fixture.info.dataDir, 'triage-answer-gates', Buffer.from(whose === 'queued card' ? 'native-dispatch' : requestIds[0]).toString('base64url'));
      writeFileSync(control, '');
      const pending = api('POST', applyPath, { batchId, requestIds, freshAuth: { nonce: ch.nonce, signature } }, headers);
      const hidden = whose === 'next card' ? second : first;
      const shown = whose === 'next card' ? first : second;
      const hiddenId = requestIds[whose === 'next card' ? 1 : 0];
      try {
        await expect.poll(() => existsSync(control + '.entered'), { timeout: 15000 }).toBe(true);
        const archived = await api('PATCH', `/api/bots/${hidden.id}`, { hidden: true });
        expect(archived.status, JSON.stringify(archived.body)).toBe(200);
        if (whose !== 'queued card') expect((await waiting(hidden.threadId))).toHaveLength(1);
      } finally {
        writeFileSync(control + '.release', '');
      }
      const result = await pending;
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const skipped = result.body.results.find((row: any) => row.requestId === hiddenId);
      // expect.soft: the base run reports each assertion independently. WITNESSES (RED on 57926887ed): the skip row,
      // and the proposal staying live in GET and preview with the skipped card counted but unnamed. CONTROLS
      // (base-green by design, GET/preview projection unchanged since eb4bd1e2e8): no hidden id in GET or preview.
      expect.soft({ result: skipped?.result, reason: skipped?.reason, hiddenWaiting: (await waiting(hidden.threadId)).length, approved: result.body.approved, shownWaiting: (await waiting(shown.threadId)).length })
        .toEqual({ result: 'skipped', reason: 'out-of-scope', hiddenWaiting: 1, approved: 1, shownWaiting: 0 });
      expect((await api('POST', applyPath, { batchId, requestIds }, headers)).body.code).toBe('batch_used');
      const hiddenDetails = [hidden.id, hidden.threadId, hiddenId];
      const view = await api('GET', details, undefined, headers);
      expect.soft({ status: view.status, more: view.body.more }).toEqual({ status: 200, more: 1 });
      expect.soft({ leaks: hiddenDetails.filter((key) => JSON.stringify(view.body).includes(key)) }).toEqual({ leaks: [] });
      const refreshed = await api('POST', previewPath, { triage: { proposalId } }, headers);
      expect.soft({ status: refreshed.status, batch: refreshed.body.batchId, more: refreshed.body.more }).toEqual({ status: 200, batch: null, more: 1 });
      expect.soft({ leaks: hiddenDetails.filter((key) => JSON.stringify(refreshed.body).includes(key)) }).toEqual({ leaks: [] });
    } finally {
      await stop(t.chief);
      await stop(first);
      await stop(second);
    }
  }, 180000);
});

it('W27 HTTP eviction expires the oldest idle proposal while an earlier apply is in flight', async () => {
  const chiefs: { id: string; threadId: string }[] = [];
  async function prepare(tag: string) {
    const t = await team(tag, 'ask', false);
    chiefs.push(t.chief);
    return t;
  }
  async function issue(t: Awaited<ReturnType<typeof prepare>>) {
    const auth = await directTurn(t.chief, `eviction ${t.section}`);
    const listed = await list(auth);
    expect(listed.status).toBe(200);
    expect(listed.body.cards).toHaveLength(1);
    return { chief: t.chief, posted: await propose(auth, [listed.body.cards[0].ref]) };
  }
  try {
    const firstTeam = await prepare('applying');
    const secondTeam = await prepare('idle');
    const thirdTeam = await prepare('newest');
    for (const t of [firstTeam, secondTeam, thirdTeam]) {
      await openPermission(t.mate);
      teammateTurns.push(t.mate);
    }
    const oldest = await issue(firstTeam);
    const idle = await issue(secondTeam);
    const first = oldest.posted;
    const second = idle.posted;
    expect([first.status, second.status], JSON.stringify([first.body, second.body])).toEqual([201, 201]);
    const prepared = await api('POST', previewPath, { triage: { proposalId: first.body.proposalId } });
    expect(prepared.body.eligible).toHaveLength(1);
    const requestId = prepared.body.eligible[0].requestId;
    const control = join(fixture.info.dataDir, 'triage-answer-gates', Buffer.from(requestId).toString('base64url'));
    writeFileSync(control, '');
    const pending = api('POST', applyPath, { batchId: prepared.body.batchId, requestIds: [requestId] });
    try {
      await expect.poll(() => existsSync(control + '.entered'), { timeout: 15000 }).toBe(true);
      const { posted: third } = await issue(thirdTeam);
      const view = (proposalId: string) => api('GET', `/api/triage/${proposalId}`);
      const dropped = (await suggestions(idle.chief.threadId)).find((row) => row.triage?.proposalId === second.body.proposalId);
      // CONTROL (base-green by design): the bounded eviction pass has returned these statuses since eb4bd1e2e8.
      expect.soft({
        posted: third.status,
        newest: (await view(third.body?.proposalId)).status,
        oldest: (await view(first.body.proposalId)).status,
        evicted: (await view(second.body.proposalId)).status,
      }).toEqual({ posted: 201, newest: 200, oldest: 200, evicted: 410 });
      // WITNESS: the evicted proposal's card carries its durable close receipt on the transcript wire.
      expect.soft({ closed: dropped?.triage?.closed?.reason }).toEqual({ closed: 'expired' });
    } finally {
      writeFileSync(control + '.release', '');
      await pending;
    }
    const applied = await pending;
    expect(applied.body, JSON.stringify(applied.body)).toMatchObject({ ok: true, approved: 1 });
  } finally {
    for (const chief of chiefs) await stop(chief);
  }
}, 180000);

it('W27 CAP trims a partial proposal after a full set of in-flight applies opens a slot', async () => {
  const first = await team('cap-first', 'ask', false);
  const second = await team('cap-second', 'ask', false);
  const latest = await team('cap-latest', 'ask', false);
  const modelSelection = (await api('GET', `/api/bots/${first.mate.id}`)).body.bot.modelSelection;
  const extra = (await api('POST', '/api/bots', { name: 'Fixture extra card', modelSelection })).body.bot as { id: string; threadId: string };
  expect((await api('PATCH', `/api/bots/${extra.id}`, { section: first.section, computer: 'off', browser: false, composio: false })).status).toBe(200);
  for (const bot of [first.mate, second.mate, latest.mate, extra]) {
    await openPermission(bot);
    teammateTurns.push(bot);
  }
  const issue = async (t: typeof first, count: number) => {
    const auth = await directTurn(t.chief, `cap ${t.section}`);
    const listed = await list(auth);
    expect(listed.body.cards).toHaveLength(count);
    const posted = await propose(auth, listed.body.cards.map((row: any) => row.ref));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    return posted.body.proposalId as string;
  };
  const active: Array<{ control: string; pending: ReturnType<typeof api> }> = [];
  const pause = async (proposalId: string) => {
    const preview = await api('POST', previewPath, { triage: { proposalId } });
    expect(preview.status).toBe(200);
    const requestId = preview.body.eligible[0].requestId;
    const control = join(fixture.info.dataDir, 'triage-answer-gates', Buffer.from(requestId).toString('base64url'));
    writeFileSync(control, '');
    const pending = api('POST', applyPath, { batchId: preview.body.batchId, requestIds: [requestId] });
    active.push({ control, pending });
    await expect.poll(() => existsSync(control + '.entered'), { timeout: 15000 }).toBe(true);
    return { control, pending };
  };
  const view = (proposalId: string) => api('GET', `/api/triage/${proposalId}`);
  try {
    const oldest = await issue(first, 2);
    const middle = await issue(second, 1);
    const pressed = await pause(oldest);
    await pause(middle);
    const newest = await issue(latest, 1);
    expect([(await view(oldest)).status, (await view(middle)).status, (await view(newest)).status]).toEqual([200, 200, 200]);
    writeFileSync(pressed.control + '.release', '');
    expect((await pressed.pending).body).toMatchObject({ ok: true, approved: 1 });
    expect((await waiting(first.mate.threadId)).length + (await waiting(extra.threadId)).length).toBe(1);
    expect([(await view(oldest)).status, (await view(middle)).status, (await view(newest)).status]).toEqual([410, 200, 200]);
  } finally {
    for (const { control } of active) writeFileSync(control + '.release', '');
    await Promise.allSettled(active.map(({ pending }) => pending));
    for (const { chief } of [first, second, latest]) await stop(chief);
  }
}, 180000);

// H59 kill list (KILLLIST-1025, "approve-all cap 25"): the 25-card cap left in chief-triage after F5 removed APPROVE_ALL_CAP.
// 26 waiting teammate cards, one suggestion naming all of them, one review that freezes all of them. The kept bound is the
// refs the Chief holds (TRIAGE_MAX_REFS): an unheld ref is still refused.
it('W-H59 one suggestion names 26 waiting cards and its review freezes all 26', async () => {
  const t = await team('h59', 'ask', false);
  const modelSelection = (await api('GET', `/api/bots/${t.mate.id}`)).body.bot.modelSelection;
  const mates = [t.mate];
  for (let i = 1; i < 26; i++) {
    const made = (await api('POST', '/api/bots', { name: `Fixture h59 card ${i}`, modelSelection })).body.bot as { id: string; threadId: string };
    expect((await api('PATCH', `/api/bots/${made.id}`, { section: t.section, computer: 'off', browser: false, composio: false })).status).toBe(200);
    mates.push(made);
  }
  for (const bot of mates) { await openPermission(bot); teammateTurns.push(bot); }
  const auth = await directTurn(t.chief, `h59 ${t.section}`);
  try {
    const listed = await list(auth);
    expect(listed.body.cards).toHaveLength(26);
    const refs = listed.body.cards.map((row: any) => row.ref);
    expect(await outcomeOf(propose(auth, ['tr-' + '0'.repeat(32)]))).toEqual({ status: 400, code: 'bad_ref' });
    const posted = await propose(auth, refs);
    expect({ status: posted.status, code: posted.body?.code, proposed: posted.body?.proposed }).toEqual({ status: 201, code: undefined, proposed: 26 });
    const preview = await api('POST', previewPath, { triage: { proposalId: posted.body.proposalId } });
    expect({ status: preview.status, eligible: preview.body?.eligible?.length }).toEqual({ status: 200, eligible: 26 });
  } finally { await stop(t.chief); }
}, 300000);
// H59 item 2 (MAIN-RULING :23806): refs are counted as sent, repeats included, across groups. One waiting card, its one
// ref repeated: 201 copies in one group and 101 + 101 across two groups are refused; 200 copies (TRIAGE_MAX_REFS) still post.
it('W-H59-REFS a suggestion naming more than 200 refs, repeats counted, is refused before it posts', async () => {
  const t = await team('h59r', 'ask', false);
  await openPermission(t.mate); teammateTurns.push(t.mate);
  const auth = await directTurn(t.chief, `h59r ${t.section}`);
  let ref = '';
  const groups = (...sizes: number[]) => api('POST', '/api/internal/propose-card-triage', { groups: sizes.map((n, i) => ({ label: `Fixture group ${i}`, refs: Array(n).fill(ref) })), note: 'Fixture note' }, auth);
  try {
    const listed = await list(auth);
    expect(listed.body.cards).toHaveLength(1);
    ref = listed.body.cards[0].ref;
    expect(await outcomeOf(groups(201))).toEqual({ status: 400, code: 'bad_groups' });
    expect(await outcomeOf(groups(101, 101))).toEqual({ status: 400, code: 'bad_groups' });
    const posted = await groups(200);
    expect({ status: posted.status, proposed: posted.body?.proposed }).toEqual({ status: 201, proposed: 1 });
  } finally { await stop(t.chief); }
}, 300000);
async function outcomeOf(reply: ReturnType<typeof api>) { const r = await reply; return { status: r.status, code: r.body?.code }; }

async function stagedPermissionResults(tag: string, mark: 'before' | 'during') {
  const results = [];
  for (const level of ['ask', 'no-limits'] as const) {
    const t = await team(tag, level);
    const auth = await directTurn(t.chief, `staged ${t.section}`);
    try {
      const listed = await list(auth);
      expect(listed.body.cards).toHaveLength(1);
      if (mark === 'before') await readOutside(auth);
      const reply = await stagedProposal(auth, listed.body.cards[0].ref, mark === 'during' ? () => readOutside(auth) : undefined);
      results.push({ ...reply, suggestions: (await suggestions(t.chief.threadId)).length });
    } finally { await stop(t.chief); }
  }
  return results;
}

// W15-PRIV-UNK (ASTRA 3321): the index-unknown clause (chief-triage.ts:311) over HTTP, with the card index, the store and the message tables loaded as
// shipped and every read limit at its production value (the load hook above touches none of them: proposal cap and three pauses for other rows). The data folder is the one an upgrade leaves: a long history, and an open-card index whose walk has not begun (transcript_index_state
// open_card done=0, cursor 0). The server starts on it and the owner's direct turn with the Chief is live from then on, so the background walk runs no slice
// (server/index.ts startBackgroundUpgrade busy; memory/upgrade-background.ts tick) and threadCardsReady stays false for every thread. The hidden bot's
// card then sinks more than OPEN_CARD_SLICE_ROWS (500) rows deep in its own thread, each row written by the owner's message route, so the bounded
// look at the newest rows misses it and Store.openCardForRequest answers { unknown: true }. The file is read back after the requests: the walk had
// not moved since the turn began, and the open card lay deeper than the look reaches.
// DEPTH (r11, ASTRA 888be12300): 520 rows is past the 500-row look but inside the 5000-row fallback scan of resolveCard, so here the scan still hands
// back the row and deleting :311 outright is hidden by :314. A still-waiting card cannot be put past that scan through this server's routes while its
// turn is held, measured twice: owner lines are steered into the held turn and after about 840 the server stops the turn and cancels its card
// (bld1023-chief-triage-r11/ev/probe1.log); rows the turn writes itself (POST /api/internal/show-widget with its own capability) are refused from
// the 1750th on with the same stop (ev/probe2.log). The scan-miss depth (5040 rows) is witnessed on the real Store adapter in
// chief-triage-store.test.ts W-VIS-UNK-DEEP, where deleting :311 is RED.
// LAST in this file: it restarts the fixture on the upgraded folder.
const HISTORY_ROWS = 1_000_000;
const LATER_ROWS = 520;
describe('W15 companion scope on an upgraded file whose card index is still being walked', () => {
  it('W15-PRIV-UNK a hidden thread the card index cannot answer for is counted but never named in GET or preview of a live proposal', async () => {
    const t = await team('privunk', 'ask', false);
    const modelSelection = (await api('GET', `/api/bots/${t.mate.id}`)).body.bot.modelSelection;
    const secondCreated = await api('POST', '/api/bots', { name: `Second ${t.section}`, modelSelection });
    expect(secondCreated.status).toBe(201);
    const second = secondCreated.body.bot as { id: string; threadId: string };
    const first = t.mate;
    for (const bot of [first, second]) expect((await api('PATCH', `/api/bots/${bot.id}`, { section: t.section, computer: 'off', browser: false, composio: false })).status).toBe(200);
    const archiveCreated = await api('POST', '/api/bots', { name: `Archive ${t.section}`, modelSelection });
    expect(archiveCreated.status).toBe(201);
    const archive = archiveCreated.body.bot as { id: string; threadId: string };
    const file = join(fixture.info.dataDir, 'messages.db');
    // the upgraded folder: written with the server stopped, then the server is started on it
    await fixture.stop();
    const seed = new DatabaseSync(file);
    try {
      seed.exec('BEGIN IMMEDIATE');
      seed.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
        INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT ?,'history-'||v,2,'user','text','older line',json_object('id','history-'||v,'at',2,'role','user','kind','text','text','older line') FROM n`).run(HISTORY_ROWS, archive.threadId);
      seed.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES ('open_card', 0, 0, 0)").run();
      seed.exec('COMMIT');
    } finally { seed.close(); }
    await fixture.restart();
    desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await api('GET', '/api/desktop-secret', undefined, {})).body.secret };
    // the owner's direct turn is live from here to the end: the walk is held
    const auth = await directTurn(t.chief, `review ${t.section}`);
    const walked = () => {
      const read = new DatabaseSync(file, { readOnly: true });
      try { return read.prepare("SELECT done, cursor FROM transcript_index_state WHERE name = 'open_card'").get() as { done: number; cursor: number }; } finally { read.close(); }
    };
    const heldAt = walked();
    try {
      for (const bot of [first, second]) await openPermission(bot);
      const listed = await list(auth);
      const refs = [first, second].map((bot) => listed.body.cards.find((row: any) => row.botId === bot.id && row.batchable)?.ref);
      expect(refs.every(Boolean), JSON.stringify(listed.body)).toBe(true);
      const posted = await propose(auth, refs);
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const proposalId: string = posted.body.proposalId;
      const { headers } = phoneFixture();
      const details = `/api/triage/${proposalId}`;
      const before = await api('POST', previewPath, { triage: { proposalId } }, headers);
      expect(before.body.eligible?.map((row: any) => row.threadId), JSON.stringify(before.body)).toEqual([first.threadId, second.threadId]);
      const requestId: string = before.body.eligible[1].requestId;
      const hiddenDetails = [second.id, second.threadId, requestId];
      // the owner keeps writing to the second bot while its card waits: the card sinks below the newest 500 rows of its thread
      for (let n = 0; n < LATER_ROWS; n++) {
        const sent = await api('POST', `/api/bots/${second.id}/messages`, { threadId: second.threadId, text: `later line ${n}` });
        expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      }
      expect((await api('PATCH', `/api/bots/${second.id}`, { hidden: true })).status).toBe(200);
      const view = await api('GET', details, undefined, headers);
      const preview = await api('POST', previewPath, { triage: { proposalId } }, headers);
      // what the file says once both requests were answered: the index was still not built, and the open card lay deeper than the bounded look reaches
      const read = new DatabaseSync(file, { readOnly: true });
      let state: unknown;
      try {
        const card = read.prepare("SELECT rowid AS position, json FROM messages WHERE thread_id = ? AND json_extract(json, '$.card.requestId') = ?").get(second.threadId, requestId) as { position: number; json: string };
        const stored = JSON.parse(card.json).card;
        state = {
          walk: walked(),
          deeperThanTheLook: Number((read.prepare('SELECT count(*) AS n FROM messages WHERE thread_id = ? AND rowid > ?').get(second.threadId, card.position) as { n: number }).n) > 500,
          cardOpen: (stored.answered === undefined || stored.answered === null) && !stored.dismissed && !stored.expired,
        };
      } finally { read.close(); }
      expect(state).toEqual({ walk: { done: 0, cursor: heldAt.cursor }, deeperThanTheLook: true, cardOpen: true });
      expect(heldAt.cursor).toBeLessThan(HISTORY_ROWS);
      expect.soft({ status: view.status, leaks: hiddenDetails.filter((key) => JSON.stringify(view.body).includes(key)) }).toEqual({ status: 200, leaks: [] });
      expect.soft({ more: view.body.more, own: view.body.own, rows: view.body.rows?.map((row: any) => row.botId) }).toEqual({ more: 1, own: 0, rows: [first.id] });
      expect.soft({ status: preview.status, code: preview.body.code, leaks: hiddenDetails.filter((key) => JSON.stringify(preview.body).includes(key)) }).toEqual({ status: 200, code: undefined, leaks: [] });
      expect.soft({ shown: preview.body.eligible?.map((row: any) => row.threadId), more: preview.body.more }).toEqual({ shown: [first.threadId], more: 1 });
    } finally {
      await stop(t.chief);
      await stop(first);
      await stop(second);
    }
  }, 900000);
});
