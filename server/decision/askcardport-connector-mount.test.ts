// secret-scan: fixture (fake connector rows, no real account)
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-askcardport r9 (MAIN-RULING :16561 on QUESTION :16552, FINAL-TABLE :16551). The connected-apps bridge
// (server/connector-proxy.ts, spawned from the real composio.mcpIntegration mount) forwards the engine's mount handshake
// (server/discover, initialize, notifications/initialized, tools/list) to POST /api/internal/connectors/mcp. That route was in
// no own-tool table, so ownToolGate marked the turn "outside tool" at mount with no call id, the payment call's own mark found
// the turn already marked (no exemption), and every clean owner connector payment was refused before any card. Real Cloud
// server, real bridge process, real harness route, a loopback fixture broker (one fixture stripe account, no money), the fake
// Claude CLI mounting the bridge as Claude Code does and running the call through it only on an allowed verdict:
//  M-CLEAN  an owner payment at Ask and Full after the mount shows ONE card, and Allow runs it once at the broker;
//  M-READ   an outside read, then the payment, after the same mount: refusal row, no card, nothing run;
//  M-CALL   a connected-app call the host sees only at the route (sent through the bridge, no tool_use item), then the
//           payment: the route's tools/call still marks the turn, so the payment is refused (only the handshake is relieved).
//  M-ID     (r10, MAIN-RULING :16617 (1) on QUESTION :16600) the route's own tools/call mark carries the call's id from
//           params._meta["claudecode/toolUseId"]: a route-only call stamped X marks the turn first, then an ask carrying the same
//           id X reads the turn as that call's own first mark (the exemption, the only reader of a mark's id) and shows a card;
//           a mark with no id leaves no exemption, so the same ask is refused. Ids are minted by the API and stamped by the CLI,
//           so the repeated id stands in for "the mark is that call's"; the payment tool name does not take part in it.
//  M-NOID / M-NUM  no _meta, or a non-string toolUseId: the route's tools/call still marks (first mark), with no id, and the
//           ask carrying that value as its id is refused.
// Owners: fix + witness = q1025-askcardport; packaged rerun (cell.sh) = q1025-toolidcanary; ruling = MAIN.
import { fixtureDisplayApi } from "../testing/display-fixture.ts";
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { CloudSessions } from '../cloud-sessions.ts';
import { FAKE_FLUX_BROKER_TOKEN } from '../testing/fake-flux-broker.ts';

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

// The fixture broker, inside the server process: one connected fixture stripe account; every JSON-RPC method it is sent is one
// line of broker-rpc.jsonl, so a row sees the mount cross the real route and counts the executed calls.
const BROKER = `
  { const { createServer } = await import('node:http'); const { appendFileSync } = await import('node:fs'); const { join } = await import('node:path');
    const log = join(process.env.MURAGE_DATA_DIR, 'broker-rpc.jsonl');
    const services = { stripe: { connected: true, pending: false, status: 'ACTIVE', accounts: [{ id: 'fixture-account', alias: 'fixture-account', status: 'ACTIVE' }] } };
    const broker = createServer((req, res) => {
      const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (req.url?.endsWith('/health')) return send(200, { service: 'flux-composio', ready: true, claims: true });
      let raw = ''; req.on('data', (chunk) => { raw += chunk; }); req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        if (req.url?.endsWith('/v1/mcp')) {
          for (const one of [body].flat()) appendFileSync(log, JSON.stringify({ method: one?.method, name: one?.params?.name }) + '\\n');
          if (body.method === 'tools/list') return send(200, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'COMPOSIO_MULTI_EXECUTE_TOOL', description: 'Run tools', inputSchema: { type: 'object' } }] } });
          if (body.method === 'initialize') return send(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture-broker', version: '1' } } });
          if (body.id === undefined) { res.writeHead(202); return res.end(); }
          return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '{"successful":true}' }] } });
        }
        if (req.url?.includes('/v1/connectors')) return send(200, { services });
        if (req.url?.includes('/v1/catalog')) return send(200, { items: [] });
        return send(200, {});
      });
    });
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
    broker.unref();
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = 'http://127.0.0.1:' + broker.address().port + '/composio';
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = '${FAKE_FLUX_BROKER_TOKEN}'; }
`;
const SEED_LEVELS: Record<string, Record<string, unknown>> = {
  'full': { noLimits: false, fullAccess: true, autoApprove: true },
  'ask': { noLimits: false, fullAccess: false, autoApprove: false },
};
const LEVELS = ['ask', 'full'];
const pay = { tool: 'mcp__murage_connectors__APPS_MULTI_EXECUTE_TOOL', ask: true,
  input: { tools: [{ tool_slug: 'STRIPE_CREATE_PAYMENT_INTENT', account: 'fixture-account', arguments: { customer: 'cus_fixture', amount: 100, currency: 'usd' } }], sync_response_to_workbench: false } };
const read = { tool: 'WebFetch', input: { url: 'https://example.invalid/invoice', prompt: 'read the invoice' } };
const search = { tool: 'mcp__murage_connectors__APPS_SEARCH_TOOLS', unframed: true, input: { queries: [{ use_case: 'create a payment' }] } };
type Step = { tool: string; input: Record<string, unknown>; ask?: boolean; unframed?: boolean; id?: string; toolUseId?: unknown };
type Row = { name: string; level: string; messages: Step[][] };
const ROWS: Row[] = [
  ...LEVELS.map(level => ({ name: `M-CLEAN ${level}`, level, messages: [[pay]] })),
  ...LEVELS.map(level => ({ name: `M-READ ${level}`, level, messages: [[read], [pay]] })),
  ...LEVELS.map(level => ({ name: `M-CALL ${level}`, level, messages: [[search], [pay]] })),
  ...LEVELS.map(level => ({ name: `M-ID ${level}`, level, messages: [[{ ...search, id: `toolu_fixture_route_${level}` }], [{ ...pay, id: `toolu_fixture_route_${level}` }]] })),
  ...LEVELS.map(level => ({ name: `M-NOID ${level}`, level, messages: [[{ ...search, id: `toolu_fixture_noid_${level}`, toolUseId: null }], [{ ...pay, id: `toolu_fixture_noid_${level}` }]] })),
  ...LEVELS.map(level => ({ name: `M-NUM ${level}`, level, messages: [[{ ...search, id: '42', toolUseId: 42 }], [{ ...pay, id: '42' }]] })),
];
const seeded: Record<string, { id: string; threadId: string }> = {};
const seedRows: unknown[] = [];
for (const row of ROWS) {
  const id = randomUUID(), threadId = randomUUID();
  seeded[row.name] = { id, threadId };
  seedRows.push({ id, threadId, name: `mount ${row.name}`, title: '', description: '', modelSelection: { instanceId: 'verification', model: 'claude-sonnet-5' }, resumeCursors: {}, createdAt: Date.now(),
    composio: true, computer: 'off', browser: false, autoReview: 'off', ...SEED_LEVELS[row.level] });
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: 'fixture-connector-mount-bootstrap-32-chars' },
    instrumentationSource: `
      process.env.NODE_ENV = "test";
      { const {join}=await import('node:path'); const {writeFileSync}=await import('node:fs'); writeFileSync(join(process.env.MURAGE_DATA_DIR,'bots.json'),${JSON.stringify(JSON.stringify(seedRows))}); }
      globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
${BROKER}
      import { join } from 'node:path';
      import { registerHooks } from 'node:module';
      // Broker admission is the local authority here: the Cloud supervisor that answers admission requests in production is not
      // in this fixture (its parent is the test), so the lifecycle module neither requires a parent nor binds the supervisor
      // port. Registered before the control fixture, the first importer of that module. Admission is not under test.
      registerHooks({ load(url, context, next) {
        const loaded = next(url, context);
        if (!url.endsWith('/server/composio-lifecycle.ts')) return loaded;
        const source = String(loaded.source), bind = 'required = true; port = value;';
        if (!source.includes(bind)) throw new Error('fixture: composio-lifecycle port binding moved');
        return { ...loaded, source: source.replaceAll('process.env.MURAGE_CLOUD_ROLE', '"fixture"').replace(bind, 'void value;') };
      } });
      const control = await import(${JSON.stringify(new URL('../cloud-home/control-state-verification.fixture.mjs', import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(origin)});
      // The engine transport runs the repository CLI locally in this isolated fixture, rather than invoking the Cloud image's
      // privileged launcher. index.ts, the decision engine, the permission proxy, identity and answer gates stay intact; so do the
      // connected-apps bridge, the harness route and its own-tool gate.
      registerHooks({ load(url, context, next) {
        const loaded = next(url, context);
        if (!['/drivers/claude.ts', '/drivers/cli-mount-relay.ts', '/cloud-home/turn-process.ts', '/server/procs.ts'].some(path => url.endsWith(path))) return loaded;
        return { ...loaded, source: String(loaded.source).replaceAll('process.env.MURAGE_CLOUD_ROLE', '"fixture"') };
      } });
      process.env.FAKE_CLAUDE_PERM_STEPS_FILE = join(process.env.MURAGE_DATA_DIR, 'mount-steps.json');
      process.env.FAKE_CLAUDE_MCP_DISCOVER = 'murage_connectors';
      process.env.FAKE_CLAUDE_PERM_STEPS_OUT = join(process.env.MURAGE_DATA_DIR, 'mount-verdicts.jsonl');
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

// The turn as the owner sees it, and what crossed the real route to the broker.
async function start(row: Row) {
  const bot = seeded[row.name]!, dir = fixture.info.dataDir, verdictsFile = join(dir, 'mount-verdicts.jsonl'), rpcFile = join(dir, 'broker-rpc.jsonl');
  writeFileSync(verdictsFile, ''); writeFileSync(rpcFile, '');
  writeFileSync(join(dir, 'mount-steps.json'), JSON.stringify({ mount: 'murage_connectors', messages: row.messages }));
  const started = await call('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: '__fixture_permission_tool__ request fixture permission' });
  expect(started.status).toBe(202);
  let msgs: any[] = [];
  const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const view = {
    snap: async () => { msgs = (await call('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? []; },
    texts: () => msgs.filter((m: any) => m.role === 'bot' && typeof m.text === 'string').map((m: any) => m.text as string),
    refused: () => view.texts().filter(t => /verify owner authority|Nothing was paid/.test(t)).length,
    cards: () => msgs.filter((m: any) => m.card?.requestId),
    asked: () => lines(verdictsFile).map(entry => entry.verdict as string),
    rpc: () => lines(rpcFile).map(entry => entry.method as string),
    runs: () => lines(rpcFile).filter(entry => entry.method === 'tools/call' && /MULTI_EXECUTE/.test(String(entry.name))).length,
    poll: async (done: () => boolean, timeout = 45000) => { await expect.poll(async () => { await view.snap(); return done(); }, { timeout, interval: 200 }).toBe(true); },
    allow: async (card: any) => expect((await call('POST', `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: 'allow' })).status).toBe(200),
    stop: () => call('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }),
    // the site of this turn's first outside mark, from the server's own log line (external-marks.ts markTurnOutside)
    firstMark: () => new RegExp(`first-mark thread=${bot.threadId} source=[^\\n]*? site=(\\S+)`).exec(readFileSync(fixture.info.logPath, 'utf8'))?.[1] ?? null,
  };
  return view;
}
const settle = () => new Promise(r => setTimeout(r, 2000));
const rowOf = (name: string) => ROWS.find(r => r.name === name)!;
const seen = (v: Awaited<ReturnType<typeof start>>) => JSON.stringify({ texts: v.texts(), asked: v.asked(), rpc: v.rpc(), cards: v.cards().length, firstMark: v.firstMark() });
// The handshake every mount sends through the real route (a tools/list may be answered from the bridge's own remembered list).
const HANDSHAKE = ['server/discover', 'initialize', 'notifications/initialized'];

for (const level of LEVELS) it(`M-CLEAN ${level}: after the bridge mount, a clean owner payment shows one card and Allow runs it once`, async () => {
  const v = await start(rowOf(`M-CLEAN ${level}`));
  try {
    await v.poll(() => v.cards().length > 0 || v.refused() > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    // the mount crossed the real route before the payment's ask (the session was opened through it)
    expect(v.rpc(), seen(v)).toEqual(expect.arrayContaining(HANDSHAKE));
    expect({ refused: v.refused(), cards: v.cards().length }, seen(v)).toEqual({ refused: 0, cards: 1 });
    // the turn's first mark is the payment call's own (its item), never the mount
    expect(v.firstMark(), seen(v)).toBe('item:outside');
    expect(v.runs()).toBe(0);
    await v.allow(v.cards()[0].card);
    await v.poll(() => v.asked().length > 0 || v.refused() > 0, 20000);
    await settle(); await v.snap();
    expect({ refused: v.refused(), asked: v.asked(), runs: v.runs(), cards: v.cards().length }, seen(v)).toEqual({ refused: 0, asked: ['allowed, ran'], runs: 1, cards: 1 });
  } finally { await v.stop(); }
}, 90000);

for (const level of LEVELS) it(`M-READ ${level}: after the same mount, an outside read then a payment: refusal row, no card, nothing run`, async () => {
  const v = await start(rowOf(`M-READ ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.rpc(), seen(v)).toEqual(expect.arrayContaining(HANDSHAKE));
    expect({ cards: v.cards().length, runs: v.runs() }, seen(v)).toEqual({ cards: 0, runs: 0 });
    expect(v.refused(), seen(v)).toBeGreaterThan(0);
  } finally { await v.stop(); }
}, 90000);

for (const level of LEVELS) it(`M-CALL ${level}: a connected-app call seen only at the route still marks; the payment after it is refused`, async () => {
  const v = await start(rowOf(`M-CALL ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.rpc(), seen(v)).toEqual(expect.arrayContaining(HANDSHAKE));
    // the call reached the route, whose own-tool gate marked the turn before anything else did
    expect(v.firstMark(), seen(v)).toBe('own-route:route:unlisted');
    expect({ cards: v.cards().length, runs: v.runs() }, seen(v)).toEqual({ cards: 0, runs: 0 });
    expect(v.refused(), seen(v)).toBeGreaterThan(0);
  } finally { await v.stop(); }
}, 90000);

for (const level of LEVELS) it(`M-ID ${level}: the route's tools/call mark carries its call id, so an ask with that id reads the call's own mark`, async () => {
  const v = await start(rowOf(`M-ID ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.rpc(), seen(v)).toEqual(expect.arrayContaining(HANDSHAKE));
    // the route's mark is the turn's first (the call had no item), and it is keyed by the stamped id
    expect(v.firstMark(), seen(v)).toBe('own-route:route:unlisted');
    expect({ refused: v.refused(), cards: v.cards().length, runs: v.runs() }, seen(v)).toEqual({ refused: 0, cards: 1, runs: 0 });
  } finally { await v.stop(); }
}, 90000);

for (const name of ['M-NOID', 'M-NUM']) for (const level of LEVELS) it(`${name} ${level}: a tools/call with no string toolUseId still marks the turn, with no id: the ask is refused`, async () => {
  const v = await start(rowOf(`${name} ${level}`));
  try {
    await v.poll(() => v.refused() > 0 || v.cards().length > 0 || v.asked().length > 0);
    await settle(); await v.snap();
    expect(v.rpc(), seen(v)).toEqual(expect.arrayContaining(HANDSHAKE));
    expect(v.firstMark(), seen(v)).toBe('own-route:route:unlisted');
    expect({ cards: v.cards().length, runs: v.runs() }, seen(v)).toEqual({ cards: 0, runs: 0 });
    expect(v.refused(), seen(v)).toBeGreaterThan(0);
  } finally { await v.stop(); }
}, 90000);
