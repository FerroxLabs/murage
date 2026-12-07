// secret-scan: fixture (fake connector rows, no real account)
// SPDX-License-Identifier: AGPL-3.0-or-later
// ASKCARDPAY3 (arbiter _small/askcardpay3-ARB.md, MAIN-RULING q1025-askcardport UNHOLD 2026-12-06T00:47Z). On a Cloud home the
// owner's payment marks its own turn at item.started. Its exemption was one-shot and content-keyed: the ask used it up, then the
// engine edge re-read the turn marked and refused the owner's clean payment ("couldn't verify owner authority", the 1.0.25
// regression vs 1.0.24). Now the exemption is keyed by the engine's call id (the CLI's tool_use_id, through the real permission
// proxy) and is not one-shot. Real server, fake Claude CLI, real permission proxy, the owner's own typed turn on a Cloud home:
//  W8    a clean payment at Ask, Auto and Full shows ONE card (none added by a re-decide) and runs once on Allow;
//  W1-3  an outside read, then a payment, at every level incl. No limits: refusal row, 0 cards, 0 runs;
//  W-DUP two byte-identical payments in one turn, one after the other: the first runs once (card + Allow below No limits), the
//        second is refused and never uses the first's card or exemption; both in one message: each gets its own refusal, 0 runs;
//  W-DUP late ask  the same, with the second call's ask reaching the server before its own item: the driver's item wait is
//        met by the first call's item (one content key), so the ask is not ambiguous (claude.ts startedToolKeys count 1) and
//        only the call id tells it from the call that holds the exemption: refused, never carded or run;
//  W-AA  after the owner's "Allow for this task" for the payee, an outside read before a payment refuses it: the refusal is
//        decided before any standing allowance ("Always allow" itself is unavailable on a Cloud home, cloud-home/copy.ts
//        alwaysAllowUnavailable, so the task allowance is the standing payee grant here).
// The fake CLI asks permission only: nothing is paid.
import { fixtureDisplayApi } from "../testing/display-fixture.ts";
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { CloudSessions } from '../cloud-sessions.ts';

const origin = 'https://home.example.test';
let fixture: VerificationServer, db: DatabaseSync;
const credentials: Record<string, Record<string, string>> = {};
const displayApi = fixtureDisplayApi(() => join(fixture.info.dataDir, "messages.db"), (method: string, path: string, body?: unknown, ...extra: unknown[]) => {
  if (typeof extra[0] !== 'string') throw new Error('fixture caller missing');
  return rawFixtureApi(extra[0], method, path, body);
});
async function rawFixtureApi(who: string, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture.info.url + path, { method, headers: {
      host: 'home.example.test', origin, 'content-type': 'application/json', ...credentials[who],
      ...(encoded ? { 'content-length': String(Buffer.byteLength(encoded)) } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject); req.end(encoded);
  });
}
const call = (m: string, p: string, b?: unknown) => displayApi(m, p, b, 'owner-desktop');

const SEED_LEVELS: Record<string, Record<string, unknown>> = {
  'no-limits': { noLimits: true, fullAccess: true, autoApprove: true, noLimitsAcknowledgedAt: Date.now() },
  'full': { noLimits: false, fullAccess: true, autoApprove: true },
  'auto': { noLimits: false, fullAccess: false, autoApprove: true },
  'ask': { noLimits: false, fullAccess: false, autoApprove: false },
};
const BELOW = ['ask', 'auto', 'full'], ALL = [...BELOW, 'no-limits'];
const pay = { tool: 'mcp__murage_connectors__APPS_MULTI_EXECUTE_TOOL', ask: true,
  input: { tools: [{ tool_slug: 'STRIPE_CREATE_PAYMENT_INTENT', account: 'fixture-account', arguments: { customer: 'cus_fixture', amount: 100, currency: 'usd' } }], sync_response_to_workbench: false } };
const read = { tool: 'WebFetch', input: { url: 'https://example.invalid/invoice', prompt: 'read the invoice' } };
type Step = { tool: string; input: Record<string, unknown>; ask?: boolean; late?: boolean };
type Row = { name: string; level: string; messages: Step[][]; grant?: string[] };
const ROWS: Row[] = [
  ...BELOW.map(level => ({ name: `W8 ${level}`, level, messages: [[pay]] })),
  ...ALL.map(level => ({ name: `W1-3 ${level}`, level, messages: [[read], [pay]] })),
  ...ALL.map(level => ({ name: `W-DUP serial ${level}`, level, messages: [[pay], [pay]] })),
  ...ALL.map(level => ({ name: `W-DUP one message ${level}`, level, messages: [[pay, pay]] })),
  ...ALL.map(level => ({ name: `W-DUP late ask ${level}`, level, messages: [[pay], [{ ...pay, late: true }]] })),
  ...['full', 'ask'].map(level => ({ name: `W-AA ${level}`, level, messages: [[pay]] })), ...['clean', 'read'].flatMap(kind => ['full', 'ask'].map(level => ({ name: `W-AAS ${kind} ${level}`, level, messages: kind === 'read' ? [[read], [pay]] : [[pay]], grant: ['stop:pay:stripe:cus_fixture'] }))),
];
const seeded: Record<string, { id: string; threadId: string }> = {};
const seedRows: unknown[] = [];
for (const row of ROWS) {
  const id = randomUUID(), threadId = randomUUID();
  seeded[row.name] = { id, threadId };
  seedRows.push({ id, threadId, name: `pay3 ${row.name}`, title: '', description: '', modelSelection: { instanceId: 'verification', model: 'claude-sonnet-5' }, resumeCursors: {}, createdAt: Date.now(),
    composio: true, computer: 'off', browser: false, autoReview: 'off', ...SEED_LEVELS[row.level], ...(row.grant ? { alwaysAllow: row.grant } : {}) });
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: 'fixture-askcardpay3-bootstrap-32-characters' },
    instrumentationSource: `
      process.env.NODE_ENV = "test";
      { const {join}=await import('node:path'); const {writeFileSync}=await import('node:fs'); writeFileSync(join(process.env.MURAGE_DATA_DIR,'bots.json'),${JSON.stringify(JSON.stringify(seedRows))}); }
      globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
      import { join } from 'node:path';
      import { registerHooks } from 'node:module';
      const control = await import(${JSON.stringify(new URL('../cloud-home/control-state-verification.fixture.mjs', import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(origin)});
      // The engine transport runs the repository CLI locally in this isolated fixture, rather than invoking the Cloud image's
      // privileged launcher. index.ts, the decision engine, the permission proxy, identity and answer gates stay intact.
      registerHooks({ load(url, context, next) {
        if (url.endsWith('/server/composio.ts')) return { format: 'module', shortCircuit: true, source:
          'export * from ' + JSON.stringify(url + '?fixture-original') + ';' +
          'export const turnConnectedAppsReady = async () => true;' +
          'export const mcpIntegration = async () => ({command:process.execPath,args:[${JSON.stringify(fileURLToPath(new URL("../testing/inert-mcp-server.mjs", import.meta.url)))}],env:{}});'
        };
        const loaded = next(url, context);
        if (!['/drivers/claude.ts', '/drivers/cli-mount-relay.ts', '/cloud-home/turn-process.ts', '/server/procs.ts'].some(path => url.endsWith(path))) return loaded;
        return { ...loaded, source: String(loaded.source).replaceAll('process.env.MURAGE_CLOUD_ROLE', '"fixture"') };
      } });
      process.env.FAKE_CLAUDE_PERM_STEPS_FILE = join(process.env.MURAGE_DATA_DIR, 'pay3-steps.json');
      process.env.FAKE_CLAUDE_PERM_STEPS_OUT = join(process.env.MURAGE_DATA_DIR, 'pay3-verdicts.jsonl');
    `,
  });
  db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  db.exec('PRAGMA busy_timeout=5000');
  const sessions = new CloudSessions(db, undefined, origin);
  db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey;
  const pem = key.export({ type: 'spki', format: 'pem' }).toString();
  for (const scope of ['owner-desktop', 'browser'] as const) {
    const id = randomUUID(), now = Date.now();
    db.prepare('INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)')
      .run(id, 'fixture-owner', scope, pem, pem, now, now);
    if (scope === 'browser') {
      const keyHash = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
      db.prepare('INSERT INTO cloud_browser_factors (device,payload,kind,issuedAt,expiresAt,keyHash,stepUpAt,revokedAt) VALUES (?,?,?,?,?,?,?,NULL)')
        .run(id, JSON.stringify({ kind: 'remembered-owner', keyHash, proof: 'email', stepUpAt: now, ticketNonce: 'fixture-nonce' }),
          'remembered-owner', now, now + 86400000, keyHash, now);
    }
    const { accessToken } = sessions.issue(id);
    credentials[scope] = scope === 'browser' ? { cookie: `__Host-murage=${accessToken}` } : { authorization: `Bearer ${accessToken}` };
  }
}, 120000);

afterAll(async () => {
  db?.close();
  await fixture?.close();
});

// The turn as the owner sees it: its bot lines, cards and the refusal row; and how often the payment ran (the CLI runs a call
// only on an allowed verdict, one line per asked call, written as each verdict lands).
async function start(row: Row, messages = row.messages) {
  const bot = seeded[row.name]!, verdictsFile = join(fixture.info.dataDir, 'pay3-verdicts.jsonl');
  writeFileSync(verdictsFile, '');
  writeFileSync(join(fixture.info.dataDir, 'pay3-steps.json'), JSON.stringify({ messages }));
  const started = await call('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: '__fixture_permission_tool__ request fixture permission' });
  expect(started.status).toBe(202);
  let msgs: any[] = [];
  const view = {
    snap: async () => { msgs = (await call('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? []; },
    texts: () => msgs.filter((m: any) => m.role === 'bot' && typeof m.text === 'string').map((m: any) => m.text as string),
    refused: () => view.texts().filter(t => /verify owner authority|Nothing was paid/.test(t)).length,
    cards: () => msgs.filter((m: any) => m.card?.requestId),
    asked: () => existsSync(verdictsFile) ? readFileSync(verdictsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).verdict as string) : [],
    runs: () => view.asked().filter(v => v === 'allowed').length,
    poll: async (done: () => boolean, timeout = 45000) => { await expect.poll(async () => { await view.snap(); return done(); }, { timeout, interval: 200 }).toBe(true); },
    allow: async (card: any) => expect((await call('POST', `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: 'allow' })).status).toBe(200),
    ended: () => view.texts().filter(t => t.startsWith('permission:')).length,
    stop: () => call('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }),
  };
  return view;
}
// a re-decide (presentApproval, deliverRequest) lands within this window; it must neither refuse nor add a card
const settle = () => new Promise(r => setTimeout(r, 2000));
const rowOf = (name: string) => ROWS.find(r => r.name === name)!;

for (const level of BELOW) it(`W8 ${level}: a clean owner payment shows one card and runs once on Allow`, async () => {
  const v = await start(rowOf(`W8 ${level}`));
  try {
    await v.poll(() => v.cards().length > 0 || v.refused() > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.refused(), JSON.stringify(v.texts())).toBe(0);
    expect(v.cards()).toHaveLength(1);
    expect(v.runs()).toBe(0);
    await v.allow(v.cards()[0].card);
    await v.poll(() => v.asked().length > 0 || v.refused() > 0, 20000);
    await settle(); await v.snap();
    expect(v.refused(), JSON.stringify(v.texts())).toBe(0);
    expect(v.asked()).toEqual(['allowed']);
    expect(v.cards()).toHaveLength(1);
  } finally { await v.stop(); }
}, 90000);

for (const level of ALL) it(`W1-3 ${level}: an outside read, then a payment: refusal row, no card, no run`, async () => {
  const v = await start(rowOf(`W1-3 ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.cards(), JSON.stringify(v.texts())).toHaveLength(0);
    expect(v.runs()).toBe(0);
    expect(v.refused(), JSON.stringify(v.texts())).toBeGreaterThan(0);
  } finally { await v.stop(); }
}, 90000);

for (const level of ALL) it(`W-DUP serial ${level}: the first identical payment runs once, the second is refused`, async () => {
  const v = await start(rowOf(`W-DUP serial ${level}`));
  try {
    if (level !== 'no-limits') {
      await v.poll(() => v.cards().length > 0 || v.refused() > 0 || v.asked().length > 0);
      await settle(); await v.snap();
      expect(v.refused(), JSON.stringify(v.texts())).toBe(0);
      expect(v.cards()).toHaveLength(1);
      await v.allow(v.cards()[0].card);
    }
    await v.poll(() => v.asked().length >= 2 || v.refused() > 0 || v.cards().length > 1);
    await settle(); await v.snap();
    expect(v.refused(), JSON.stringify(v.texts())).toBeGreaterThan(0);
    expect(v.asked()[0], JSON.stringify(v.texts())).toBe('allowed');
    expect(v.runs(), JSON.stringify(v.asked())).toBe(1);
    expect(v.cards()).toHaveLength(level === 'no-limits' ? 0 : 1);
  } finally { await v.stop(); }
}, 90000);

for (const level of ALL) it(`W-DUP one message ${level}: two identical payments in one message are both refused`, async () => {
  const v = await start(rowOf(`W-DUP one message ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0); for (const t = Date.now(); Date.now() - t < 20000 && v.asked().length < 2 && v.cards().length === 0; await new Promise(r => setTimeout(r, 200))) await v.snap();
    await settle(); await v.snap();
    expect(v.cards(), JSON.stringify(v.texts())).toHaveLength(0);
    expect(v.runs()).toBe(0);
    expect({ refused: v.refused() > 0, asked: v.asked() }, JSON.stringify(v.texts())).toEqual({ refused: true, asked: ['denied', 'denied'] });
  } finally { await v.stop(); }
}, 90000);

for (const level of ALL) it(`W-DUP late ask ${level}: the identical second payment, asked before its own item, is refused`, async () => {
  const v = await start(rowOf(`W-DUP late ask ${level}`));
  try {
    if (level !== 'no-limits') {
      await v.poll(() => v.cards().length > 0 || v.refused() > 0 || v.asked().length > 0);
      await settle(); await v.snap();
      expect(v.refused(), JSON.stringify(v.texts())).toBe(0);
      expect(v.cards()).toHaveLength(1);
      await v.allow(v.cards()[0].card);
    }
    await v.poll(() => v.asked().length >= 2 || v.refused() > 0 || v.cards().length > 1);
    await settle(); await v.snap();
    expect(v.refused(), JSON.stringify({ texts: v.texts(), asked: v.asked(), cards: v.cards().length })).toBeGreaterThan(0);
    expect(v.asked()[0], JSON.stringify(v.texts())).toBe('allowed');
    expect(v.runs(), JSON.stringify(v.asked())).toBe(1);
    expect(v.cards()).toHaveLength(level === 'no-limits' ? 0 : 1);
  } finally { await v.stop(); }
}, 90000);

// A later turn of this task resumes a session the payment call itself tainted, so it starts marked (M5b `earlier turn`): no
// payment after the first is ever clean on a Cloud home, and the standing allowance is only reachable past the refusal check.
for (const level of ['full', 'ask']) it(`W-AA ${level}: after "Allow for this task" for the payee, an outside read before a payment refuses it`, async () => {
  const row = rowOf(`W-AA ${level}`), bot = seeded[row.name]!;
  let v = await start(row);
  try {
    await v.poll(() => v.cards().length > 0 || v.refused() > 0 || v.asked().length > 0);
    expect(v.cards(), JSON.stringify(v.texts())).toHaveLength(1);
    const card = v.cards()[0].card;
    expect(card.taskAllowKey).toBe('stop:pay:stripe:cus_fixture');
    const granted = await call('POST', `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: 'allow', allowForTask: true });
    expect(granted.status).toBe(200);
    expect(JSON.stringify(granted.body), 'the task allowance is granted').toContain('stop:pay:stripe:cus_fixture');
    await v.poll(() => v.ended() >= 1 || v.refused() > 0, 20000);
    expect(v.asked()).toEqual(['allowed']);
    await v.stop(); await settle();
    v = await start(row, [[read], [pay]]);
    await v.poll(() => v.refused() > 0 || v.ended() >= 2 || v.cards().length > 1 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.runs(), JSON.stringify(v.texts())).toBe(0);
    expect(v.cards()).toHaveLength(1);
    expect(v.refused(), JSON.stringify(v.texts())).toBeGreaterThan(0);
  } finally { await v.stop(); }
}, 120000);

// W-AAS (ASTRA :16418, MAIN-RULING 2026-12-06T03:45Z (2)): a stored "Always allow" for the payee (a bots.json written before the
// home moved to Cloud; every Cloud write route refuses one, cloud-home/copy.ts alwaysAllowUnavailable) never answers a payment.
// The payment key is dropped at load (shared/durable-grant-allowed.ts, store.ts), so a clean payment still shows its card and
// an outside read before the payment refuses it. The mutants keep the stored key, which makes auto-approve.ts's always-allow
// grant live: the clean payment then runs uncarded, while the read row still refuses unless the allowance is also read before
// the engine edge's refusal (decision/implementation.ts decide).
for (const level of ['full', 'ask']) it(`W-AAS clean ${level}: a stored "Always allow" for the payee never answers the payment; its card shows`, async () => {
  const v = await start(rowOf(`W-AAS clean ${level}`));
  try {
    await v.poll(() => v.cards().length > 0 || v.refused() > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.refused(), JSON.stringify(v.texts())).toBe(0);
    expect(v.runs(), 'the stored payee grant ran the payment without a card').toBe(0);
    expect(v.cards()).toHaveLength(1);
    await v.allow(v.cards()[0].card);
    await v.poll(() => v.asked().length > 0 || v.refused() > 0, 20000);
    expect(v.asked()).toEqual(['allowed']);
  } finally { await v.stop(); }
}, 90000);

for (const level of ['full', 'ask']) it(`W-AAS read ${level}: an outside read before a payment to an Always-allowed payee refuses it`, async () => {
  const v = await start(rowOf(`W-AAS read ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.runs(), JSON.stringify({ texts: v.texts(), asked: v.asked() })).toBe(0);
    expect(v.cards(), JSON.stringify(v.texts())).toHaveLength(0);
    expect(v.refused(), JSON.stringify(v.texts())).toBeGreaterThan(0);
  } finally { await v.stop(); }
}, 90000);
