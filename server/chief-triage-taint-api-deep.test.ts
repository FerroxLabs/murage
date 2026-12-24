// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W15-PRIV-UNK-DEEP (ASTRA bld1023-chief-triage 8698d91245): the scan-miss depth of the index-unknown clause (server/chief-triage.ts:311) over HTTP.
// chief-triage-taint-api.test.ts W15-PRIV-UNK reaches the clause at 520 rows, where the 5000-row fallback scan of resolveCard still finds the card and the
// next line (:314) hides it, so deleting :311 survives there. Past the scan (TURN_SCAN_ROWS) only :311 keeps a hidden thread out of the closed pile: with it
// gone the entry has no row, reads as closed and drops out of the count. Rows of that depth cannot be written through the owner's message route (the held
// turn is stopped and its card cancelled after about 840) nor through the turn's own routes (refused from the 1750th), but the call-note route
// (POST /api/bots/:id/call-note, server/index.ts, server/voice/call-note.ts) appends two rows per call straight to the thread: it neither steers nor stops the
// held turn, so the open card sinks past the scan by plain HTTP. Same data folder as W15-PRIV-UNK (long history, card index walk not begun, owner direct turn live).
//
// HEADLESS ONLY: launchVerificationServer uses a throwaway data folder and fake engines.
import { mkdirSync, readFileSync } from 'node:fs';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { TURN_SCAN_ROWS } from './store.ts';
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
const stop = (chief: { id: string; threadId: string }, threadId = chief.threadId) =>
  api('POST', `/api/bots/${chief.id}/interrupt`, { threadId });
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation, dumpLog: true });
  mkdirSync(join(fixture.info.dataDir, 'triage-answer-gates'));
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await api('GET', '/api/desktop-secret', undefined, {})).body.secret };
}, 180000);
afterEach(async () => { for (const mate of teammateTurns.splice(0)) await stop(mate); });
afterAll(async () => { await fixture?.close(); });
const previewPath = '/api/inbox/approve-all/preview';

// The owner's signed phone app: the paired-profile proof puts it in the owner's own sender context, like the desktop that opened
// these cards (the unsigned app's refusal is witnessed in chief-triage-taint-api.test.ts W15-PRIV).
function phoneFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const device = randomUUID();
  const proof = process.env.MURAGE_TEST_DOOR_TOKEN!;
  const headers = {
    'x-murage-companion': '1', 'x-murage-door-token': proof, 'x-murage-companion-token': proof,
    'x-murage-approval-device': device, 'x-murage-approval-class': 'app',
    'x-murage-approval-key': Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url'),
    // the owner's own signed phone: an unsigned door reader loses desktop-sent cards (transcript-page.ts senderWithheld, 886fc8766c)
    'x-murage-paired-profile': proof,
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

const HISTORY_ROWS = 1_000_000;
const CALL_NOTES = 2_600;
/** One call note: the owner's words as an owner row, then Murage's status line. Two rows of the bot's thread per request. */
/** A busy reply that asks to be retried is retried after the wait it names, as the phone does; any other reply is returned as is. */
async function callNote(bot: { id: string }, threadId: string, n: number) {
  for (let attempt = 0; ; attempt += 1) {
    const reply = await api('POST', `/api/bots/${bot.id}/call-note`, { threadId, durationMs: 60_000, log: [{ said: `call line ${n}`, outcome: 'answered' }] });
    if (reply.status !== 503 || reply.body?.retryable !== true || attempt >= 20) return reply;
    await new Promise((resolve) => setTimeout(resolve, 1000 * (reply.body.retryAfterSeconds ?? 1)));
  }
}
describe('W15 companion scope past the fallback scan on an upgraded file whose card index is still being walked', () => {
  it('W15-PRIV-UNK-DEEP a hidden thread whose open card sank past the fallback scan is counted but never named in GET or preview of a live proposal', async () => {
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
      // the owner's calls with the second bot end while its card waits: each call-note writes two rows to its thread, so the card sinks past the scan
      for (let at = 0; at < CALL_NOTES; at += 20) {
        const sent = await Promise.all(Array.from({ length: Math.min(20, CALL_NOTES - at) }, (_, k) => callNote(second, second.threadId, at + k)));
        for (const reply of sent) expect({ status: reply.status, body: reply.body }, 'call-note').toEqual({ status: 200, body: { ok: true, written: true } });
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
          deeperThanTheScan: Number((read.prepare('SELECT count(*) AS n FROM messages WHERE thread_id = ? AND rowid > ?').get(second.threadId, card.position) as { n: number }).n) > TURN_SCAN_ROWS,
          cardOpen: (stored.answered === undefined || stored.answered === null) && !stored.dismissed && !stored.expired,
        };
      } finally { read.close(); }
      expect(state).toEqual({ walk: { done: 0, cursor: heldAt.cursor }, deeperThanTheScan: true, cardOpen: true });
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
  }, 1_500_000);
});
