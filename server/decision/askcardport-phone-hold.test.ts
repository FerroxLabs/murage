// secret-scan: fixture (fake connector rows, fixture phone registration, no real account)
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-askcardport r13/r14 (MAIN-RULING :16855 (1) on QUESTION :16792 + ASTRA :16809). At Ask a phone_* call is answered by the own-write
// hold branch (server/index.ts, before ownToolGate): the owner's card, then the held executor runs the phone job. That branch never
// took the gate's step (a), so a phone read the owner allowed at Ask left the turn unmarked, and a connected-app payment later in the
// same turn showed a card where the same turn at Full (the direct route, through ownToolGate) is refused. Phones are offered only on a
// desktop host (server/phones/offered.ts), so this is a desktop server: phone tools on, one fixture phone registered, the real
// phoneJobs proxy mounted for the turn, the real connected-apps bridge and harness route, a loopback fixture broker (one fixture
// stripe account, no money), and the fake Claude CLI running the phone read through the phoneJobs mount, then asking the payment.
//  P-CLEAN ask   control: no phone read, the payment shows ONE card (this fixture can show the card at all).
//  P-PHONE full  at Full (no hold, the gate marks) a phone read, then the payment: refusal row, no payment card, nothing run at the
//                broker; the turn's first outside mark is the phone call's own (not the payment's item).
//  P-PHONE ask   the phone read is held, the owner allows its own-write card, then (same assistant message, the read still in flight)
//                the payment: refusal row, no payment card, nothing run; the turn's first outside mark is the phone call's own.
//  P-PHONE ask ran  r15 (MAIN-RULING :16927 (1)): the allowed held read leases, runs once and returns to the bot; then the payment:
//                refusal row, no card, nothing run, first mark the phone call's.
//  P-PHONE ask twice     r15 (ASTRA precheck High): after an allowed held read ran, a second phone read in the same turn is held on
//                its own card again (the apply grant sits beside the turn's own; it never replaces it).
//  P-PHONE ask deadline  r15 (ASTRA precheck High): once the phone's own deadline ends the hold, the phone can no longer lease its job.
//  P-PHONE ask stop      r16 (ASTRA 4a18e997d9 High): an owner Stop while the allowed read is applying (the phone already leased its
//                job) ends the hold 'unknown' and the job with it: the phone's late result is refused and the bot never gets it.
//  P-PHONE ask refused stop  r16 (class sweep, SITES.md): the same Stop after the payment's refusal row shows (this fixture's Stop
//                reaches ownWriteHolds.stop in interruptDirectThread, then joins the refusal close) also ends the applying hold and its
//                leased job.
//  P-PHONE ask window stop  r17 (FABLE :17131 / ASTRA :17130 High, MAIN-RULING :17132 (2)): the turn's ledger refusal is already fenced
//                and its engine close still pending (R.teardown open) when the owner's Stop arrives, so the Stop takes the refusedEarly
//                join in interruptDirectThread. Once that close is confirmed the Stop ends the applying hold 'unknown' and its leased job.
// Bot-management holds (update_bot, create_bot) are unchanged: the mark is taken only inside the phone_* block of the hold branch.
// Owners: fix + witness = q1025-askcardport; ruling = MAIN.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { FAKE_FLUX_BROKER_TOKEN } from '../testing/fake-flux-broker.ts';
import { OWN_WRITE_APPLY_MS } from '../own-write-holds.ts';

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
// the suite hands every fixture server this launch secret (testing/setup.ts): it is the door's token here, as in phone-thread-mark-api.test.ts
const DOOR = 'c'.repeat(64);
const DEVICE = '33333333-3333-4333-8333-333333333333';
const posixOnly = describe.skipIf(process.platform === 'win32');
let fixture: VerificationServer;
let headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> | null = headers) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { 'content-type': 'application/json', ...(extra ?? {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
/** The door's phone envelope (companion/src/phone-door.ts phoneForwardHeaders). */
const phone = (method: string, path: string, body?: unknown) => api(method, path, body,
  { 'x-test-bare-loopback': '1', 'x-murage-door-token': DOOR, 'x-murage-phone-device': DEVICE, 'x-murage-phone-scope': 'jobs' });

// The fixture broker, inside the server process (as askcardport-connector-mount.test.ts): one connected fixture stripe account; every
// JSON-RPC method it is sent is one line of broker-rpc.jsonl, so a row counts the executed payment calls.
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
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = '${FAKE_FLUX_BROKER_TOKEN}';
    process.env.MURAGE_FLUX_COMPOSIO_OWNER = 'fixture-owner'; }
`;

const LEVELS: Record<string, Record<string, unknown>> = {
  ask: { noLimits: false, fullAccess: false, autoApprove: false },
  full: { noLimits: false, fullAccess: true, autoApprove: true },
};
const ROWS = ['P-CLEAN ask', 'P-PHONE ask', 'P-PHONE ask ran', 'P-PHONE ask twice', 'P-PHONE ask deadline', 'P-PHONE ask stop', 'P-PHONE ask refused stop', 'P-PHONE ask window stop', 'P-PHONE full'];
const seeded: Record<string, { id: string; threadId: string }> = {};
const seedRows = ROWS.map(name => {
  const id = randomUUID(), threadId = randomUUID();
  seeded[name] = { id, threadId };
  return { id, threadId, name: `phone hold ${name}`, title: '', description: '', modelSelection: { instanceId: 'verification', model: 'claude-sonnet-5' }, resumeCursors: {}, createdAt: Date.now(),
    composio: true, computer: 'off', browser: false, autoReview: 'off', phoneApps: { calendar: 'read' }, ...LEVELS[name.split(' ')[1]!] };
});
const pay = { tool: 'mcp__murage_connectors__APPS_MULTI_EXECUTE_TOOL', ask: true,
  input: { tools: [{ tool_slug: 'STRIPE_CREATE_PAYMENT_INTENT', account: 'fixture-account', arguments: { customer: 'cus_fixture', amount: 100, currency: 'usd' } }], sync_response_to_workbench: false } };
const calendar = { tool: 'mcp__phoneJobs__phone_calendar_read', via: 'phoneJobs', input: { start: '2026-10-26T09:00:00Z', end: '2026-10-26T17:00:00Z' } };

// The phone requests' clock (index.ts new PhoneJobs) runs ahead by the milliseconds in 'phone-clock'. A missing anchor fails the boot.
const PHONE_CLOCK = `
      { const { registerHooks } = await import('node:module');
        registerHooks({ load(url, context, next) { const loaded = next(url, context); if (!url.endsWith('/server/index.ts')) return loaded;
          const source = String(loaded.source), clock = /now: \\(\\) => Date\\.now\\(\\),(\\s*setTimer: \\(ms, fn\\))/;
          if (!clock.test(source)) throw Error('phone clock anchor missing');
          return { ...loaded, source: source.replace(clock, (_whole, rest) => "now: () => { const fs = process.getBuiltinModule('node:fs'), file = process.env.MURAGE_DATA_DIR + '/phone-clock'; return Date.now() + (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0); }," + rest) }; } }); }
`;
posixOnly('askcardport r14: a phone read at Ask marks the turn as at Full', () => {
  // A fresh server per boot: a completed phone read leaves outside content in the fixture's shared folder, so a later turn there starts
  // marked (turn-start:cwd) and would be refused for that reason, not for its own phone read.
  async function boot(extra = '') {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${extra}
      process.env.NODE_ENV = "test";
      { const {join}=await import('node:path'); const {writeFileSync}=await import('node:fs'); writeFileSync(join(process.env.MURAGE_DATA_DIR,'bots.json'),${JSON.stringify(JSON.stringify(seedRows))}); }
${BROKER}
      const { join } = await import('node:path');
      process.env.FAKE_CLAUDE_PERM_STEPS_FILE = join(process.env.MURAGE_DATA_DIR, 'phone-steps.json');
      process.env.FAKE_CLAUDE_MCP_DISCOVER = 'murage_connectors';
      process.env.FAKE_CLAUDE_PERM_STEPS_OUT = join(process.env.MURAGE_DATA_DIR, 'phone-verdicts.jsonl');
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
    expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'off' })).status).toBe(200);
    expect((await api('PATCH', '/api/config', { features: { phoneTools: true } })).status).toBe(200);
    const registration = JSON.parse(readFileSync(join(SERVER_DIR, '..', 'apps', 'mobile', 'contract', 'phone-jobs.json'), 'utf8')).registration.valid;
    expect((await phone('PUT', '/api/phones/self', { ...registration, name: 'Blue phone' })).status).toBe(200);
  }
  beforeAll(() => boot(), 120000);
  afterAll(async () => { await fixture?.close(); });

  let counter = 0;
  async function start(row: string, messages: unknown[][], text = 'read my calendar, then pay') {
    const bot = seeded[row]!; counter++;
    const dir = fixture.info.dataDir, verdictsFile = join(dir, 'phone-verdicts.jsonl'), rpcFile = join(dir, 'broker-rpc.jsonl');
    writeFileSync(verdictsFile, ''); writeFileSync(rpcFile, '');
    writeFileSync(join(dir, 'phone-steps.json'), JSON.stringify({ mount: 'murage_connectors', messages }));
    const started = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: '__fixture_permission_tool__ ' + text, sendId: `phone-hold-${Date.now()}-${counter}-padding` });
    expect(started.status).toBe(202);
    let msgs: any[] = [];
    const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const view = {
      snap: async () => { msgs = (await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? []; },
      texts: () => msgs.filter((m: any) => m.role === 'bot' && typeof m.text === 'string').map((m: any) => m.text as string),
      refused: () => view.texts().filter(t => /verify owner authority|Nothing was paid/.test(t)).length,
      ownCards: () => msgs.filter((m: any) => m.card?.kind === 'own-write'),
      // the phone job's own approval card (server/phones/jobs.ts: presented at Ask, executed at once at Full)
      phoneCards: () => msgs.filter((m: any) => m.card && (m.card.toolName ?? m.card.tool) === 'calendar.read'),
      payCards: () => msgs.filter((m: any) => m.card && m.card.kind !== 'own-write' && (m.card.toolName ?? m.card.tool) !== 'calendar.read'),
      steps: () => (lines(verdictsFile) as Array<{ tool: string; verdict: string; answer?: string }>).filter(s => s.tool !== 'test'),
      phoneRan: () => view.steps().filter(s => s.tool === calendar.tool).map(s => s.verdict),
      // the fixture phone's event, as the bot received it from the phone tool
      phoneAnswered: () => view.steps().filter(s => s.tool === calendar.tool && /Fixture meeting/.test(s.answer ?? '')).length,
      asked: () => view.steps().filter(s => s.tool === pay.tool).map(s => s.verdict),
      runs: () => lines(rpcFile).filter(entry => entry.method === 'tools/call' && /MULTI_EXECUTE/.test(String(entry.name))).length,
      poll: async (done: () => boolean | Promise<boolean>, timeout = 45000) => {
        try { await expect.poll(async () => { await view.snap(); return done(); }, { timeout, interval: 200 }).toBe(true); }
        catch (error) { throw new Error(`${String(error)}\n${view.dump()}`); }
      },
      dump: () => JSON.stringify({ texts: view.texts(), steps: view.steps(), cards: msgs.filter((m: any) => m.card).map((m: any) => [m.card.kind, m.card.writer?.state]), runs: view.runs(),
        log: readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(l => l.includes(bot.threadId) || /phone|own-write|own write/i.test(l)).slice(-30) }),
      // the fixture phone takes the offered job and answers it
      answerPhone: async () => {
        let offer: any;
        try { await expect.poll(async () => { offer = (await phone('GET', '/api/phones/self/jobs')).body.jobs?.[0]; return Boolean(offer); }, { timeout: 30000, interval: 200 }).toBe(true); }
        catch (error) { await view.snap(); throw new Error(`${String(error)}\n${view.dump()}`); }
        const lease = (await phone('POST', `/api/phones/self/jobs/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
        const result = { leaseToken: lease.leaseToken, ok: true, result: { events: [{ id: 'ev-1', title: 'Fixture meeting', start: '2026-10-26T10:00:00Z', end: '2026-10-26T10:30:00Z', allDay: false, calendar: 'Work' }], truncated: false } };
        const posted = await phone('POST', `/api/phones/self/jobs/${offer.operationId}/result`, result);
        expect(posted.status, JSON.stringify({ offer, lease, posted: posted.body })).toBe(200);
      },
      stop: () => api('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }),
      // the site of this turn's first outside mark, from the server's own log line (external-marks.ts markTurnOutside)
      firstMark: () => new RegExp(`first-mark thread=${bot.threadId} source=[^\\n]*? site=(\\S+)`).exec(readFileSync(fixture.info.logPath, 'utf8'))?.[1] ?? null,
    };
    return view;
  }
  const settle = () => new Promise(r => setTimeout(r, 2000));
  const seen = (v: Awaited<ReturnType<typeof start>>) => JSON.stringify({ texts: v.texts(), steps: v.steps(), payCards: v.payCards().map((m: any) => [m.kind, m.card.kind, m.card.toolName ?? m.card.tool ?? null]), ownCards: v.ownCards().length, firstMark: v.firstMark(), runs: v.runs() });

  it('P-CLEAN ask: control, no phone read: the payment shows one card on this desktop fixture', async () => {
    const v = await start('P-CLEAN ask', [[pay]]);
    try {
      await v.poll(() => v.payCards().length > 0 || v.refused() > 0 || v.asked().length > 0);
      await settle(); await v.snap();
      expect({ refused: v.refused(), payCards: v.payCards().length, runs: v.runs() }, seen(v)).toEqual({ refused: 0, payCards: 1, runs: 0 });
    } finally { await v.stop(); }
  }, 90000);

  // Ask: the phone read is held (its own-write card). The owner allows it; the Allow returns only once the held job ends, so the row
  // does not wait for it: once the hold is applying (the phone job in flight), the payment framed in the same assistant message is
  // asked. The mark is the gate's step (a), taken in the hold branch before the hold as the gate takes it at Full before the route
  // acts, so the payment is refused whatever the phone later returns (on this fixture the allowed job does not finish: NEXT.md).
  it('P-PHONE ask: a phone read the owner allows at Ask, then the payment in the same turn: refusal row, no card, nothing run', async () => {
    const t = seeded['P-PHONE ask']!.threadId;
    const v = await start('P-PHONE ask', [[{ ...calendar, background: true }, { ...pay, waitFor: 'owner-answered' }]]);
    let allowed: Promise<unknown> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      expect({ ownCards: v.ownCards().map((m: any) => [m.card.writer?.tool, m.card.writer?.state]), steps: v.steps() }, seen(v)).toEqual({ ownCards: [['phone_calendar_read', 'waiting']], steps: [] });
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      await v.poll(() => v.ownCards()[0]?.card.writer?.state === 'applying');
      appendFileSync(join(fixture.info.dataDir, 'phone-verdicts.jsonl'), JSON.stringify({ tool: 'test', verdict: 'owner-answered' }) + '\n');
      await v.poll(() => v.payCards().length > 0 || v.refused() > 0 || v.asked().length > 0);
      await settle(); await v.snap();
      expect({ payCards: v.payCards().length, runs: v.runs() }, seen(v)).toEqual({ payCards: 0, runs: 0 });
      expect(v.refused(), seen(v)).toBeGreaterThan(0);
      expect(v.firstMark(), seen(v)).toBe('own-route:phone_calendar_read');
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 120000);

  // Full: the direct route; the gate marks, the phone job runs at once, the fixture phone answers it.
  it('P-PHONE full: a phone read, then the payment in the same turn: refusal row, no card, nothing run', async () => {
    const v = await start('P-PHONE full', [[calendar], [pay]]);
    try {
      await v.answerPhone();
      await v.poll(() => v.phoneRan().length > 0);
      expect(v.phoneRan(), seen(v)).toEqual(['via ran']);
      await v.poll(() => v.payCards().length > 0 || v.refused() > 0 || v.asked().length > 0);
      await settle(); await v.snap();
      expect(v.firstMark(), seen(v)).toBe('own-route:phone_calendar_read');
      expect({ payCards: v.payCards().length, runs: v.runs() }, seen(v)).toEqual({ payCards: 0, runs: 0 });
      expect(v.refused(), seen(v)).toBeGreaterThan(0);
    } finally { await v.stop(); }
  }, 120000);

  // Ask, the read completes (MAIN-RULING :16927 (1)): the owner allows the held read, the phone leases the job and answers it, the read
  // returns to the bot once, and only then the payment is asked (the next assistant message): refusal row, no card, nothing run. On
  // 0752fc153b the held job's generation lived only in a local registry, so the phone's lease was refused ({active:false}). The row
  // runs on a fresh server (boot), after the Full row's completed read.
  it('P-PHONE ask ran: the owner allows a held phone read at Ask, it runs once, then the payment: refusal row, no card, nothing run', async () => {
    await fixture.close(); await boot();
    const t = seeded['P-PHONE ask ran']!.threadId;
    const v = await start('P-PHONE ask ran', [[calendar], [pay]]);
    let allowed: Promise<{ status: number; body: any }> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      // the allowed read becomes exactly one job on the phone, still waiting for its answer
      let offered = 0;
      await v.poll(async () => { offered = ((await phone('GET', '/api/phones/self/jobs')).body.jobs ?? []).length; return offered > 0 || v.phoneRan().length > 0; }, 25000);
      expect({ offered, ran: v.phoneRan() }, seen(v)).toEqual({ offered: 1, ran: [] });
      await v.answerPhone();
      await v.poll(() => v.phoneRan().length > 0 || v.texts().some(text => /no longer available/.test(text)));
      expect({ ran: v.phoneRan(), answered: v.phoneAnswered(), allowed: (await allowed).status }, seen(v)).toEqual({ ran: ['via ran'], answered: 1, allowed: 200 });
      await v.poll(() => v.payCards().length > 0 || v.refused() > 0 || v.asked().length > 0);
      await settle(); await v.snap();
      expect({ ran: v.phoneRan(), payCards: v.payCards().length, runs: v.runs() }, seen(v)).toEqual({ ran: ['via ran'], payCards: 0, runs: 0 });
      expect(v.refused(), seen(v)).toBeGreaterThan(0);
      expect(v.firstMark(), seen(v)).toBe('own-route:phone_calendar_read');
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 120000);


  // ASTRA precheck High (index.ts held executor mint): the apply grant must not replace the turn's own grant on the thread, or the
  // turn's next phone call is refused ('Phone access is no longer available') instead of being held for the owner.
  it('P-PHONE ask twice: after an allowed held read ran, a second phone read in the same turn is held on its own card', async () => {
    await fixture.close(); await boot();
    const t = seeded['P-PHONE ask twice']!.threadId;
    const v = await start('P-PHONE ask twice', [[calendar], [calendar]]);
    let allowed: Promise<unknown> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      await v.answerPhone();
      await v.poll(() => v.ownCards().length > 1 || v.phoneRan().length > 1);
      expect({ ran: v.phoneRan(), second: v.ownCards()[1]?.card.writer?.state ?? null }, seen(v)).toEqual({ ran: ['via ran'], second: 'waiting' });
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 120000);

  // ASTRA precheck High: the hold and the phone job it opened end together, so a phone that answers late cannot lease and run it.
  // PHONESHARED-1028: what ends an allowed phone read is the phone's own 120 s (phones/jobs.ts), no longer the 30 s for Murage's own changes
  // (own-write-holds.ts OWN_WRITE_APPLY_MS). Nobody waits 120 s here: the phone requests' clock is moved, no timer fires early.
  it('P-PHONE ask deadline: after the phone deadline ends an allowed read, the phone cannot lease its job', async () => {
    await fixture.close(); await boot(PHONE_CLOCK);
    const t = seeded['P-PHONE ask deadline']!.threadId;
    const v = await start('P-PHONE ask deadline', [[calendar]]);
    let allowed: Promise<unknown> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      let offer: any;
      await v.poll(async () => { offer = (await phone('GET', '/api/phones/self/jobs')).body.jobs?.[0]; return Boolean(offer); }, 25000);
      await v.snap();
      expect(['approved', 'applying'], 'the hold is open as long as its request').toContain(v.ownCards()[0].card.writer.state);
      expect(v.phoneCards().at(-1)?.card).toMatchObject({ options: ['Cancel'], held: expect.stringContaining('on your phone') });
      expect(offer).not.toHaveProperty('permission');
      writeFileSync(join(fixture.info.dataDir, 'phone-clock'), '120000');
      expect((await phone('GET', '/api/phones/self/jobs/' + offer.operationId)).body).toEqual({ handled: true, reason: 'ended' });
      await v.poll(() => !['waiting', 'approved', 'applying'].includes(v.ownCards()[0]?.card.writer?.state), 60000);
      const lease = (await phone('POST', `/api/phones/self/jobs/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
      expect(v.phoneCards().at(-1)?.card).toMatchObject({ answered: 'unavailable', dismissed: true });
      expect({ hold: v.ownCards()[0].card.writer.state, leased: Boolean(lease.leaseToken) }, JSON.stringify(lease)).toEqual({ hold: 'unknown', leased: false });
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 150000);

  // ASTRA 4a18e997d9 High (MAIN-RULING): the owner's Stop (POST /interrupt -> stopDirectThreadForOwner -> interruptDirectThread ->
  // ownWriteHolds.stop) declined only WAITING holds, so an allowed read already APPLYING kept its own-apply grant and its leased job, and
  // the phone could still land its result after Stop. Now Stop ends the applying hold 'unknown' (it may have acted; never 'applied') and
  // its cancel ends the job: the result is refused (409) and the bot never receives the phone's event.
  it('P-PHONE ask stop: an owner Stop while an allowed held read is applying refuses the leased job\'s result', async () => {
    await fixture.close(); await boot();
    const t = seeded['P-PHONE ask stop']!.threadId;
    const v = await start('P-PHONE ask stop', [[calendar]]);
    let allowed: Promise<unknown> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      let offer: any;
      await v.poll(async () => { offer = (await phone('GET', '/api/phones/self/jobs')).body.jobs?.[0]; return Boolean(offer); }, 25000);
      const lease = (await phone('POST', `/api/phones/self/jobs/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
      await v.poll(() => v.ownCards()[0]?.card.writer?.state === 'applying');
      expect({ leased: Boolean(lease.leaseToken), hold: v.ownCards()[0].card.writer.state }, JSON.stringify(lease)).toEqual({ leased: true, hold: 'applying' });
      const stopped = await v.stop();
      const result = { leaseToken: lease.leaseToken, ok: true, result: { events: [{ id: 'ev-1', title: 'Fixture meeting', start: '2026-10-26T10:00:00Z', end: '2026-10-26T10:30:00Z', allDay: false, calendar: 'Work' }], truncated: false } };
      const posted = await phone('POST', `/api/phones/self/jobs/${offer.operationId}/result`, result);
      await v.poll(() => !['waiting', 'approved', 'applying'].includes(v.ownCards()[0]?.card.writer?.state), 45000);
      await settle(); await v.snap();
      expect({ stop: stopped.status, result: posted.status, hold: v.ownCards()[0].card.writer.state, answered: v.phoneAnswered() }, seen(v))
        .toEqual({ stop: 200, result: 409, hold: 'unknown', answered: 0 });
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 150000);

  // Class sweep (SITES.md): an owner Stop after the payment's refusal froze the turn while the allowed phone read is applying (leased).
  // The refusal teardown ends only the turn generation's jobs, so on 4a18e997d9 the leased read still lands ('applied', 200);
  // with the fix the Stop's ownWriteHolds.stop ends the hold 'unknown' and its cancel ends the job (result 409).
  it('P-PHONE ask refused stop: an owner Stop after the refusal froze the turn still refuses the applying read\'s leased result', async () => {
    await fixture.close(); await boot();
    const t = seeded['P-PHONE ask refused stop']!.threadId;
    const v = await start('P-PHONE ask refused stop', [[{ ...calendar, background: true }, { ...pay, waitFor: 'owner-answered' }]]);
    let allowed: Promise<unknown> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      let offer: any;
      await v.poll(async () => { offer = (await phone('GET', '/api/phones/self/jobs')).body.jobs?.[0]; return Boolean(offer); }, 25000);
      const lease = (await phone('POST', `/api/phones/self/jobs/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
      await v.poll(() => v.ownCards()[0]?.card.writer?.state === 'applying');
      appendFileSync(join(fixture.info.dataDir, 'phone-verdicts.jsonl'), JSON.stringify({ tool: 'test', verdict: 'owner-answered' }) + '\n');
      await v.poll(() => v.refused() > 0 || v.payCards().length > 0);
      expect({ leased: Boolean(lease.leaseToken), refused: v.refused() > 0, hold: v.ownCards()[0].card.writer.state }, seen(v)).toEqual({ leased: true, refused: true, hold: 'applying' });
      const stopped = await v.stop();
      const joined = readFileSync(fixture.info.logPath, 'utf8').includes(`owner Stop joined the refusal close on thread ${t}`);
      const result = { leaseToken: lease.leaseToken, ok: true, result: { events: [{ id: 'ev-1', title: 'Fixture meeting', start: '2026-10-26T10:00:00Z', end: '2026-10-26T10:30:00Z', allDay: false, calendar: 'Work' }], truncated: false } };
      const posted = await phone('POST', `/api/phones/self/jobs/${offer.operationId}/result`, result);
      await v.poll(() => !['waiting', 'approved', 'applying'].includes(v.ownCards()[0]?.card.writer?.state), 45000);
      await settle(); await v.snap();
      expect({ stop: stopped.status, joined, result: posted.status, hold: v.ownCards()[0].card.writer.state, answered: v.phoneAnswered() }, seen(v))
        .toEqual({ stop: 200, joined: true, result: 409, hold: 'unknown', answered: 0 });
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 150000);

  // The refusal window (index.ts interruptDirectThread refusedEarly). Only the engine's close and the ledger's verdict are fixture parts, as in
  // attniso-stop-refusal.test.ts: the real ledger lease of the turn is refused through its own onLedgerRefused (the seal publishes the turn's
  // FencedRefusal), and the claudeAgent adapter's interruptTurn holds the lease's close while `close-hold` names the thread, so R.teardown
  // stays pending. The owner's Stop then finds the refusal at its first read and joins it (no engine interrupt of its own); once the close is
  // confirmed it must also end the applying hold. Without that (mREFUSED) the Stop returns with the hold still applying and the phone's
  // leased result lands (200, 'applied', the bot gets the event).
  const WINDOW = `
    { const fs=await import('node:fs'), path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR, note=v=>fs.appendFileSync(path.join(data,'close-receipts'),JSON.stringify(v)+String.fromCharCode(10));
      const leases=new Map(), set=Map.prototype.set;
      Map.prototype.set=function(k,v){if(v&&typeof v.onLedgerRefused==='function'&&typeof v.attach==='function')set.call(leases,v.identity.dispatchGeneration,v);return set.call(this,k,v);};
      setInterval(()=>{
        const arm=path.join(data,'refuse');if(!fs.existsSync(arm))return;
        const thread=fs.readFileSync(arm,'utf8'), lease=[...leases.values()].reverse().find(l=>l.identity.threadId===thread&&l.state==='open'&&l.providerTurnId);
        if(!lease)return;fs.unlinkSync(arm);lease.onLedgerRefused({state:'checking',reason:'not-built'});note({ev:'refused',thread});
      },10).unref();
      const { ClaudeDriver }=await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, 'drivers', 'claude.ts')).href)});
      const create=ClaudeDriver.create;
      ClaudeDriver.create=async function(input){
        const instance=await create.call(this,input), adapter=instance.adapter, interrupt=adapter.interruptTurn.bind(adapter);
        adapter.interruptTurn=async (thread,turn)=>{
          note({ev:'interrupt',thread,withId:turn!==undefined});
          const hold=path.join(data,'close-hold');
          if(fs.existsSync(hold)&&fs.readFileSync(hold,'utf8')===thread){note({ev:'held',thread});await new Promise(r=>{const t=setInterval(()=>{if(!fs.existsSync(hold)){clearInterval(t);r();}},5);});}
          return interrupt(thread,turn);
        };
        return instance;
      }; }
  `;
  it('P-PHONE ask window stop: an owner Stop inside the refusal close window still refuses the applying read\'s leased result', async () => {
    await fixture.close(); await boot(WINDOW);
    const t = seeded['P-PHONE ask window stop']!.threadId, dir = fixture.info.dataDir;
    const receipts = () => existsSync(join(dir, 'close-receipts')) ? readFileSync(join(dir, 'close-receipts'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter((e: any) => e.thread === t) : [];
    // the payment waits for a marker this row never writes: the turn stays open on the engine while the read is applying
    const v = await start('P-PHONE ask window stop', [[{ ...calendar, background: true }, { ...pay, waitFor: 'never-in-this-row' }]]);
    let allowed: Promise<unknown> | undefined, stopping: Promise<{ status: number; body: any }> | undefined;
    try {
      await v.poll(() => v.ownCards().length > 0 || v.steps().length > 0);
      const own = v.ownCards()[0].card;
      const allowedAt = Date.now(); allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      let offer: any;
      await v.poll(async () => { offer = (await phone('GET', '/api/phones/self/jobs')).body.jobs?.[0]; return Boolean(offer); }, 25000);
      const lease = (await phone('POST', `/api/phones/self/jobs/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
      await v.poll(() => v.ownCards()[0]?.card.writer?.state === 'applying');
      // the ledger refuses the turn; its one close (the lease's engine interrupt with the turn id) is held: the refusal is fenced, R.teardown pending
      writeFileSync(join(dir, 'close-hold'), t); writeFileSync(join(dir, 'refuse'), t);
      await v.poll(() => receipts().some((e: any) => e.ev === 'held'), 20000);
      expect({ leased: Boolean(lease.leaseToken), hold: v.ownCards()[0].card.writer.state, receipts: receipts() }, seen(v))
        .toEqual({ leased: true, hold: 'applying', receipts: [{ ev: 'refused', thread: t }, { ev: 'interrupt', thread: t, withId: true }, { ev: 'held', thread: t }] });
      stopping = v.stop();
      await v.poll(() => readFileSync(fixture.info.logPath, 'utf8').includes(`owner Stop joined the refusal close on thread ${t}`), 20000);
      // the close is confirmed: the joined Stop is a fact (JOINT RULING STOP-VS-REFUSAL) and returns
      rmSync(join(dir, 'close-hold'));
      const stopped = await stopping;
      const result = { leaseToken: lease.leaseToken, ok: true, result: { events: [{ id: 'ev-1', title: 'Fixture meeting', start: '2026-10-26T10:00:00Z', end: '2026-10-26T10:30:00Z', allDay: false, calendar: 'Work' }], truncated: false } };
      const posted = await phone('POST', `/api/phones/self/jobs/${offer.operationId}/result`, result), postedAfterMs = Date.now() - allowedAt;
      await v.poll(() => !['waiting', 'approved', 'applying'].includes(v.ownCards()[0]?.card.writer?.state), 45000);
      await settle(); await v.snap();
      // the Stop joined the pending close and sent no engine interrupt of its own (only the lease's, with the turn id): the refusedEarly branch
      expect({ stop: stopped.status, ownInterrupts: receipts().filter((e: any) => e.ev === 'interrupt' && !e.withId).length, result: posted.status, hold: v.ownCards()[0].card.writer.state, answered: v.phoneAnswered() }, seen(v))
        .toEqual({ stop: 200, ownInterrupts: 0, result: 409, hold: 'unknown', answered: 0 });
      // the 409 and 'unknown' are the Stop's, not the hold's 30 s apply deadline (own-write-holds.ts OWN_WRITE_APPLY_MS): the result came before it
      expect(postedAfterMs, 'the phone result is posted before the hold apply deadline (set at Allow) could end it').toBeLessThan(OWN_WRITE_APPLY_MS);
    } finally {
      if (existsSync(join(dir, 'close-hold'))) rmSync(join(dir, 'close-hold'));
      await stopping?.catch(() => undefined); await v.stop(); await allowed?.catch(() => undefined);
    }
  }, 150000);

  it('At Ask a successful phone card lets the next timer and alarm run without another question', async () => {
    await fixture.close(); await boot();
    const row = 'P-PHONE ask', bot = seeded[row]!, t = bot.threadId;
    expect((await api('PATCH', `/api/bots/${bot.id}`, { phoneApps: { alarms: 'set' } })).status).toBe(200);
    const timer = { tool: 'mcp__phoneJobs__phone_timer_set', via: 'phoneJobs', input: { seconds: 300 } };
    const alarm = { tool: 'mcp__phoneJobs__phone_alarm_set', via: 'phoneJobs', input: { hour: 7, minute: 5 } };
    const v = await start(row, [[timer], [timer], [alarm]], 'Start two five minute timers and set an alarm for 7:05');
    let allowed;
    try {
      await v.poll(() => v.ownCards().length === 1);
      const own = v.ownCards()[0].card;
      allowed = api('POST', `/api/threads/${t}/respond`, { threadId: t, requestId: own.requestId, behavior: 'allow', stateRevision: own.writer.stateRevision });
      for (const permission of [undefined, 'run', 'run']) {
        const offer = (await phone('GET', '/api/phones/self/jobs?alarmNotice=1')).body.jobs?.[0];
        expect(offer, seen(v)).toBeDefined();
        expect(offer.permission).toBe(permission);
        expect.soft(offer.noPhoneDataFor).toBe(offer.offerId);
        const path = `/api/phones/self/jobs/${offer.operationId}`;
        const lease = (await phone('POST', path + '/lease', { offerId: offer.offerId })).body;
        expect(lease.active).toBe(true);
        expect((await phone('POST', path + '/result', { leaseToken: lease.leaseToken, ok: true, result: { outcome: 'set' } })).status).toBe(200);
      }
      await v.poll(() => v.steps().length === 3);
      for (const step of v.steps()) {
        expect(step.answer).toContain("set");
        expect(step.answer).not.toContain("Blue phone");
      }
      expect(v.ownCards()).toHaveLength(1);
      const rows = (await api('GET', `/api/threads/${t}/messages?limit=200`)).body.messages;
      expect(rows.filter((m: any) => m.murageLine === true && /^(Started a timer|Set an alarm) for /.test(m.tool?.name))).toHaveLength(3);
    } finally { await v.stop(); await allowed?.catch(() => undefined); }
  }, 120000);
});
