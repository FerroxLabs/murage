// Owners: q1025-trustemit owns these witnesses and server/decision/trust-capture.ts; the tap/assembler that read the lines: q1024-trustcapture.
// TRUST-DESIGN-1024 rev3 section 7: W1 (switch off writes nothing), W2 (one `process` line per answered session, carrying the receipt),
// W3 (receipt equals the decision's registered actor/level), W8 (no message text). Real path: booted server, POST /api/bots/:id/messages,
// fake Fuigo ACP CLI; the receipt is read back from the file the emitter wrote, never from a helper.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { readTurnAuthority } from './decision/api.ts';
import { proofWorld } from './session-proof-world.ts';

const MARKER = 'trustcapture-prompt-marker-7f3a91';
const STOP_SENTINEL = 'trustcapture raw engine stop text 5c2e';
const captureSource = (marker: 'file' | 'none' | 'directory', env: Record<string, string> = { FAKE_ACP_MODE: 'permission' }) => `
  const captureFs=await import('node:fs'),capturePath=await import('node:path');
  const captureDir=capturePath.join(process.env.MURAGE_DATA_DIR,'trust-capture');
  captureFs.mkdirSync(captureDir,{recursive:true});
  if (${JSON.stringify(marker)}==='file') captureFs.writeFileSync(capturePath.join(captureDir,'CAPTURE'),'');
  if (${JSON.stringify(marker)}==='directory') captureFs.mkdirSync(capturePath.join(captureDir,'CAPTURE'));
  process.env.MURAGE_TRUST_CAPTURE_DIR=captureDir;
  Object.assign(process.env,${JSON.stringify(env)});
  process.env.MURAGE_GATE_TAP='1';
`;
// Synchronise on the decision host's own observer log (MURAGE_GATE_TAP, present before this lane), never on the emitter under test.
const decided = (dataDir: string, threadId: string) => { const f = join(dataDir, 'decision-gate.jsonl'); return existsSync(f) && readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).some(e => e.type === 'registered' && e.threadId === threadId); };
const lines = (dir: string) => readdirSync(dir).filter(f => f.endsWith('.jsonl'))
  .flatMap(f => readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)));

it.each(['default', 'explicit'] as const)('W2/W3/W8 (%s home): one owner turn writes exactly one receipt-bearing process line joined by the engine sessionId', async (homeKind) => {
  const world = await proofWorld('fuigo', 'none', captureSource('file') + `
    process.env.FAKE_ACP_DUMP=capturePath.join(process.env.MURAGE_DATA_DIR,'engine-launch.json');
    delete process.env.FUIGO_HOME;
    if (${JSON.stringify(homeKind)}==='explicit') {
      process.env.FUIGO_HOME=capturePath.join(process.env.MURAGE_DATA_DIR,'fixture-fuigo-home');
      captureFs.mkdirSync(process.env.FUIGO_HOME,{recursive:true});
      captureFs.writeFileSync(capturePath.join(process.env.FUIGO_HOME,'auth.json'),'{}');
    }
  `);
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Owner turn ${MARKER}` });
    const prompt = () => world.rpc().find(r => r.method === 'session/prompt');
    await expect.poll(() => !!prompt(), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => decided(world.fixture.info.dataDir, bot.threadId), { timeout: 60_000 }).toBe(true);
    const all = lines(dir), proc = all.filter(l => l.kind === 'process');
    // W2: exactly one line for the one answered session, keyed by the sessionId the engine was prompted on.
    expect(proc.length).toBe(1);
    expect(all.filter(l => l.kind === 'boot').length).toBe(1);
    expect(proc[0].sessionId).toBe(prompt().params.sessionId);
    expect(proc[0]).toMatchObject({ threadId: bot.threadId, instanceId: 'verification', prewarm: false, method: 'session/new' });
    // Observed facts (Fable H3): an ordinary desktop owner turn runs in the owner's own home, not provider-routed, in the bot's Murage-managed desk folder.
    expect(proc[0]).toMatchObject({ key: expect.stringMatching(/^[0-9a-f]{64}$/), destination: 'own-local-home', providerRouted: false, managedDesk: true });
    expect(typeof proc[0].generation).toBe('string');
    expect(proc[0].authority).toMatchObject({ source: 'decision-host', threadId: bot.threadId, generation: proc[0].generation, turnId: proc[0].turnId, actor: 'owner', origin: 'owner-typed' });
    // W3: the receipt is what the decision host gave this turn's tool request.
    const reg = all.find(l => l.kind === 'registered' && l.threadId === bot.threadId);
    expect({ actor: proc[0].authority.actor, level: proc[0].authority.level }).toEqual({ actor: reg.actor, level: reg.level });
    // W8: no message text, tool input or hash reaches the file.
    const raw = readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => readFileSync(join(dir, f), 'utf8')).join('');
    expect(raw).not.toContain(MARKER);
    expect(raw).not.toContain('inputHash');
    // E1 card / turn-end: the permission card the UI opened and the turn's end, both on the answering turn.
    await expect.poll(async () => (await world.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy, { timeout: 60_000 }).not.toBe(true);
    expect(lines(dir).filter(l => l.kind === 'card').map(l => ({ threadId: l.threadId, turnId: l.turnId }))).toEqual([{ threadId: bot.threadId, turnId: proc[0].turnId }]);
    expect(lines(dir).filter(l => l.kind === 'turn-end').map(l => ({ threadId: l.threadId, turnId: l.turnId }))).toEqual([{ threadId: bot.threadId, turnId: proc[0].turnId }]);
    // E1 exit: the engine child this process line names closes; synchronised on the pid being gone, never on the emitter.
    const alive = () => { try { process.kill(proc[0].enginePid, 0); return true; } catch { return false; } };
    expect(typeof proc[0].enginePid).toBe('number');
    if (alive()) process.kill(proc[0].enginePid, 'SIGTERM');
    await expect.poll(alive, { timeout: 30_000 }).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(lines(dir).filter(l => l.kind === 'exit').map(l => l.sessionId)).toEqual([proc[0].sessionId]);
    // L3: compare with the spawned engine's own environment, independent of the emitter.
    const { env } = JSON.parse(readFileSync(join(world.fixture.info.dataDir, 'engine-launch.json'), 'utf8'));
    expect(env.FUIGO_HOME).toBe(homeKind === 'explicit' ? join(world.fixture.info.dataDir, 'fixture-fuigo-home') : undefined);
    const engineHome = env.FUIGO_HOME || join(process.platform === 'win32' ? env.USERPROFILE : env.HOME, '.fuigo');
    expect(proc[0].home).toBe(engineHome);
  } finally {
    await world.fixture.close();
  }
}, 240_000);

for (const marker of ['none', 'directory'] as const) it(`W1 (${marker}): variable set but no CAPTURE marker file: a full owner turn writes nothing and logs one off line`, async () => {
  const world = await proofWorld('fuigo', 'none', captureSource(marker));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn without capture marker.' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => decided(world.fixture.info.dataDir, bot.threadId), { timeout: 60_000 }).toBe(true);
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir).filter(f => f !== 'CAPTURE')).toEqual([]);
    expect(world.log().match(/\[trust-capture\] off: no CAPTURE marker/g)?.length).toBe(1);
  } finally {
    await world.fixture.close();
  }
}, 240_000);

it('H1 room turn: a live room turn writes a process line carrying the decision host receipt of that room turn', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file'));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    const { group: room } = await world.api('POST', '/api/groups', { name: 'Fixture room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } });
    await world.api('POST', `/api/groups/${room.id}/messages`, { text: 'Room owner turn.' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => decided(world.fixture.info.dataDir, room.threadId), { timeout: 60_000 }).toBe(true);
    const all = lines(dir), proc = all.filter(l => l.kind === 'process' && l.threadId === room.threadId);
    expect(proc.length).toBe(1);
    expect(proc[0].authority).toMatchObject({ source: 'decision-host', threadId: room.threadId, generation: proc[0].generation, turnId: proc[0].turnId, actor: 'owner' });
    const reg = all.find(l => l.kind === 'registered' && l.threadId === room.threadId);
    expect({ actor: proc[0].authority.actor, level: proc[0].authority.level }).toEqual({ actor: reg.actor, level: reg.level });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

it('H2 stopReason: an engine stopReason outside the ACP enum is written as `other`, never as the engine text', async () => {
  const script = [{ at: 0, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } } }, { at: 50, result: { stopReason: STOP_SENTINEL } }];
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'fuigo-script', FAKE_ACP_SCRIPT: JSON.stringify(script) }));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn with an odd stop.' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => (await world.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy, { timeout: 60_000 }).not.toBe(true);
    const ends = lines(dir).filter(l => l.kind === 'turn-end' && l.threadId === bot.threadId);
    expect(ends.map(l => l.stopReason)).toEqual(['other']);
    expect(readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => readFileSync(join(dir, f), 'utf8')).join('')).not.toContain(STOP_SENTINEL);
  } finally {
    await world.fixture.close();
  }
}, 240_000);

it('W6 write failure: the capture folder disappears mid-turn: the turn still ends and capture stops with exactly one log line', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file'));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn losing its capture folder.' });
    await expect.poll(() => decided(world.fixture.info.dataDir, bot.threadId), { timeout: 60_000 }).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    await expect.poll(async () => (await world.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy, { timeout: 60_000 }).not.toBe(true);
    expect(world.log().match(/\[trust-capture\] write failed, capture stopped: ENOENT/g)?.length).toBe(1);
    expect(existsSync(dir)).toBe(false);
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// W2/W3 other origins (OPUS :14597 / FABLE :14599 H1 class): routine and webhook turns are bound in internalCapabilities, not turnAttribution.
// Entry points as recall-fix-h-dispatch-kinds.test.ts drives them: POST /api/routines/:id/run and the webhook's own credential URL.
// Delegation: a second bot on the fake Grok ACP CLI (delegate-peer) hands the turn to the Fuigo bot, as recall-fix-h does.
const DELEGATOR = `
  const delegFs=await import('node:fs'),delegPath=await import('node:path');
  const delegFile=delegPath.join(process.env.MURAGE_DATA_DIR,'config.json'),delegConfig=JSON.parse(delegFs.readFileSync(delegFile,'utf8'));
  delegConfig.instances.delegator={driver:'grokAgent',config:{cli:${JSON.stringify(join(process.cwd(), 'server/testing/fake-acp-cli.ts'))}},environment:{FAKE_ACP_MODE:'delegate-peer',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'}};
  delegFs.writeFileSync(delegFile,JSON.stringify(delegConfig));
`;
for (const kind of ['routine', 'webhook', 'delegation'] as const) it(`W2/W3 ${kind}: the ${kind} turn writes one process line carrying the receipt its tool request registered`, async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file') + (kind === 'delegation' ? DELEGATOR : ''));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    if (kind === 'routine') {
      const { routine } = await world.api('POST', '/api/routines', { botId: bot.id, name: 'Capture fixture', prompt: 'Read the fixture file.', enabled: false, permissionMode: 'ask', schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
      await world.api('POST', `/api/routines/${routine.id}/run`, {});
    } else if (kind === 'delegation') {
      await world.api('PATCH', `/api/bots/${bot.id}`, { name: 'Helper' });
      const instance = (await world.api('GET', '/api/instances')).instances.find((row: { instanceId: string }) => row.instanceId === 'delegator');
      const { bot: sender } = await world.api('POST', '/api/bots', { name: 'Sender', modelSelection: { instanceId: 'delegator', model: instance.models.options[0].id } });
      await world.api('PATCH', `/api/bots/${sender.id}`, { computer: 'off', browser: false, composio: false });
      await world.api('POST', `/api/bots/${sender.id}/messages`, { text: 'Hey @Helper please pick this up.' });
    } else {
      const { credential } = await world.api('POST', '/api/webhooks', { name: 'Capture event', prompt: 'Read the fixture file.', botId: bot.id, runOn: 'ember' });
      expect((await fetch(credential.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'fixture' }) })).status).toBe(202);
    }
    // The turn's thread comes from the decision host's own gate log (registered), never from the emitter under test.
    const gate = () => { const f = join(world.fixture.info.dataDir, 'decision-gate.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.type === 'registered') : []; };
    await expect.poll(() => gate().length, { timeout: 60_000 }).toBeGreaterThan(0);
    const threadId = gate()[0].threadId;
    const all = lines(dir), proc = all.filter(l => l.kind === 'process' && l.threadId === threadId);
    expect(proc.length).toBe(1);
    expect(proc[0].authority).toMatchObject({ source: 'decision-host', threadId, generation: proc[0].generation, turnId: proc[0].turnId, origin: kind === 'routine' ? 'routine-run' : kind });
    const reg = all.find(l => l.kind === 'registered' && l.threadId === threadId);
    expect({ actor: proc[0].authority.actor, level: proc[0].authority.level }).toEqual({ actor: reg.actor, level: reg.level });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// W4 (design s7: readTurnAuthority via api.ts): with no decision host installed there is no receipt; the read throws, it never answers.
it('W4: no decision host, no receipt: readTurnAuthority throws decision-host-missing', () => {
  expect(() => readTurnAuthority({ threadId: 'fixture-thread', generation: 'fixture-generation' })).toThrow('decision-host-missing');
});

// MAIN-RULING :14627 (QUESTION :14620): the late-answer guard index.ts:24198 is defensive (core.ts:4167 drops late answers), so its witness is
// direct at the installed reader. In the booted server a fixture probe calls the server's own trustCaptureProcess (the readers index.ts
// installed) while turn A is live: with A's own turnId it carries A's receipt (control); with another turnId the thread's current
// generation (A's) is never lent to it.
const PROBE = `
  const probeFs=await import('node:fs'),probePath=await import('node:path');
  const probeFile=probePath.join(process.env.MURAGE_DATA_DIR,'late-probe.json');
  setInterval(async()=>{
    if(!probeFs.existsSync(probeFile))return;
    const req=JSON.parse(probeFs.readFileSync(probeFile,'utf8'));
    const {trustCaptureProcess}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'server/decision/trust-capture.ts')).href)});
    trustCaptureProcess({sessionId:req.sessionId,instanceId:'verification',threadId:req.threadId,turnId:req.turnId,prewarm:false,reused:false,cwd:'',method:'session/new',key:'',home:null,destination:'own-local-home',providerRouted:false,managedDesk:false});
    probeFs.rmSync(probeFile);
  },100).unref();
`;
it('LATE (MAIN-RULING :14627): an answer naming another turn while turn A holds the thread gets no generation and no receipt; A itself does', async () => {
  // Turn A stays live: the scripted engine answers its prompt only after 20 s.
  const script = [{ at: 0, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } } }, { at: 20_000, result: { stopReason: 'end_turn' } }];
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'fuigo-script', FAKE_ACP_SCRIPT: JSON.stringify(script) }) + PROBE);
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture'), probe = join(world.fixture.info.dataDir, 'late-probe.json');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn A.' });
    // Turn A is live: the engine holds its prompt (synchronised on the fake engine's own RPC log, never on the emitter).
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    const turnA = lines(dir).find(l => l.kind === 'process' && l.threadId === bot.threadId);
    const ask = async (sessionId: string, turnId: string) => {
      writeFileSync(probe, JSON.stringify({ sessionId, threadId: bot.threadId, turnId }));
      await expect.poll(() => existsSync(probe), { timeout: 10_000 }).toBe(false);
      return lines(dir).find(l => l.kind === 'process' && l.sessionId === sessionId);
    };
    // The late probe goes first: the control after it still finding A's generation proves A held the thread when the late one asked.
    const late = await ask('fixture-probe-late', 'fixture-replacement-turn'), same = await ask('fixture-probe-same', turnA?.turnId);
    expect({ turnA: typeof turnA?.generation, same: { generation: same?.generation, receiptTurn: same?.authority?.turnId }, late: { kind: late?.kind, generation: late?.generation, authority: late?.authority } })
      .toEqual({ turnA: 'string', same: { generation: turnA?.generation, receiptTurn: turnA?.turnId }, late: { kind: 'process', generation: null, authority: undefined } });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// ASTRA 82658e6569 (LATE High): W3 and W8 each reach their own assertion on base, not W2's line :36. The setup synchronises only on
// the fake engine's RPC log and the decision host's own gate-tap log (both exist before this lane) and asserts nothing about the emitter.
const ownerTurn = async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file'));
  const bot = await world.bot();
  await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Owner turn ${MARKER}` });
  await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
  await expect.poll(() => decided(world.fixture.info.dataDir, bot.threadId), { timeout: 60_000 }).toBe(true);
  // The host's own registration for this thread, read from its gate-tap log, never from the emitter's file.
  const hostReg = readFileSync(join(world.fixture.info.dataDir, 'decision-gate.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(e => e.type === 'registered' && e.threadId === bot.threadId);
  return { world, bot, hostReg, dir: join(world.fixture.info.dataDir, 'trust-capture') };
};
it('W3 alone: the process line receipt equals the actor/level the decision host registered for this turn', async () => {
  const { world, bot, hostReg, dir } = await ownerTurn();
  try {
    const receipts = lines(dir).filter(l => l.kind === 'process' && l.threadId === bot.threadId).map(l => ({ actor: l.authority?.actor, level: l.authority?.level }));
    expect(receipts).toEqual(hostReg.slice(0, 1).map(e => ({ actor: e.actor, level: e.level })));
  } finally {
    await world.fixture.close();
  }
}, 240_000);
it('W8 alone: the decision lines in the file carry only requestKey/threadId/actor/level (no inputHash) and no message text', async () => {
  const { world, bot, hostReg, dir } = await ownerTurn();
  try {
    const raw = readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => readFileSync(join(dir, f), 'utf8')).join('');
    expect({ registered: lines(dir).filter(l => l.kind === 'registered' && l.threadId === bot.threadId).map(l => Object.keys(l).sort()), text: raw.includes(MARKER), inputHash: raw.includes('inputHash') })
      .toEqual({ registered: hostReg.map(() => ['actor', 'at', 'kind', 'level', 'requestKey', 'threadId']), text: false, inputHash: false });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// E2 `stop` / W7 (design s3 + s7, JOINT RULING STOP-VS-REFUSAL): the owner's Stop on the real route (POST /api/bots/:id/interrupt) writes one
// `stop` line for the stopped turn once the engine CONFIRMS the close. The HELD row is W7 HELD below.
it('W7 confirmed: an owner Stop the engine confirms closed writes one `stop` line naming the stopped turn', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'cancel-ack' }));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn to stop.' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    // The stopped turn's id from its E1 process line (W2), not from the stop line under test; world.api fails unless the route answers 2xx.
    const turnId = lines(dir).find(l => l.kind === 'process' && l.threadId === bot.threadId)?.turnId;
    await world.api('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    expect({ turn: typeof turnId, stops: lines(dir).filter(l => l.kind === 'stop').map(l => ({ threadId: l.threadId, turnId: l.turnId })) })
      .toEqual({ turn: 'string', stops: [{ threadId: bot.threadId, turnId }] });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// ASTRA 78deb944c3 (MAIN-RULING :14703): the card, turn-end and exit rows each reach their own assertion on base, not W2's. The turn id comes
// from the pre-lane turn-state route (the provider turn the send-action stop matches), the engine pid from the fake engine's own pid file.
const turnState = async (world: Awaited<ReturnType<typeof proofWorld>>, botId: string, threadId: string, sendId: string) =>
  world.api('GET', `/api/bots/${botId}/turn-state?threadId=${threadId}&sendId=${sendId}`);
const notBusy = async (world: Awaited<ReturnType<typeof proofWorld>>, botId: string) =>
  expect.poll(async () => (await world.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === botId)?.busy, { timeout: 60_000 }).not.toBe(true);
const PIDFILE = `process.env.FAKE_ACP_PID_FILE=capturePath.join(process.env.MURAGE_DATA_DIR,'engine.pid');`;
for (const row of ['card', 'turn-end'] as const) it(`E1 ${row} alone: the ${row} line names the thread and the provider turn the turn-state route reports`, async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file'));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn with a card.', sendId: `fixture-send-${row}-0001` });
    await expect.poll(() => decided(world.fixture.info.dataDir, bot.threadId), { timeout: 60_000 }).toBe(true);
    await notBusy(world, bot.id);
    const { turnId } = await turnState(world, bot.id, bot.threadId, `fixture-send-${row}-0001`);
    expect({ turn: typeof turnId, lines: lines(dir).filter(l => l.kind === row).map(l => ({ threadId: l.threadId, turnId: l.turnId })) })
      .toEqual({ turn: 'string', lines: [{ threadId: bot.threadId, turnId }] });
  } finally {
    await world.fixture.close();
  }
}, 240_000);
it('E1 exit alone: the engine child that served the prompt closes -> one exit line for the session it was prompted on', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'cancel-ack' }) + PIDFILE);
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture'), pidFile = join(world.fixture.info.dataDir, 'engine.pid');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn whose engine exits.' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    const sessionId = world.rpc().find(r => r.method === 'session/prompt').params.sessionId, pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (alive()) process.kill(pid, 'SIGTERM');
    await expect.poll(alive, { timeout: 30_000 }).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect({ session: typeof sessionId, exits: lines(dir).filter(l => l.kind === 'exit').map(l => l.sessionId) }).toEqual({ session: 'string', exits: [sessionId] });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// W7 HELD (ASTRA 78deb944c3, MAIN-RULING :14703): the server never sees the engine child's close (a fixture hook in the server process withholds
// Node's `close` event for the fake engine once hold-close exists) and the close budget is short, so the owner's Stop answers 409
// provider_stop_unconfirmed. A HELD Stop is not a fact: no `stop` line (kills the EARLY mutant, a line written before the close is confirmed).
const HOLDCLOSE = `
  const holdCp=(await import('node:child_process')).default,holdModule=await import('node:module'),holdFs=await import('node:fs'),holdPath=await import('node:path');
  const holdGate=holdPath.join(process.env.MURAGE_DATA_DIR,'hold-close'),holdSpawn=holdCp.spawn;
  holdCp.spawn=function(file,args,...rest){
    const child=holdSpawn.call(this,file,args,...rest);
    if([file,...(Array.isArray(args)?args:[])].some(a=>String(a).includes('fake-acp-cli'))){
      const emit=child.emit;
      child.emit=function(event,...values){ return event==='close'&&holdFs.existsSync(holdGate)?true:emit.call(this,event,...values); };
    }
    return child;
  };
  holdModule.syncBuiltinESMExports();
`;
it('W7 HELD: an owner Stop whose close is never confirmed answers provider_stop_unconfirmed and writes no `stop` line', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'cancel-ignore', FAKE_ACP_TERM: 'ignore', MURAGE_PROVIDER_CLOSE_MS: '300' }) + HOLDCLOSE);
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn whose Stop is held.' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    writeFileSync(join(world.fixture.info.dataDir, 'hold-close'), '');
    const { secret } = await (await fetch(`${world.fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const stop = await fetch(`${world.fixture.info.url}/api/bots/${bot.id}/interrupt`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret }, body: JSON.stringify({ threadId: bot.threadId }) });
    const answer = { status: stop.status, code: ((await stop.json()) as { code?: string }).code };
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect({ answer, stops: lines(dir).filter(l => l.kind === 'stop') }).toEqual({ answer: { status: 409, code: 'provider_stop_unconfirmed' }, stops: [] });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// E2 `stop` at Stop All (POST /api/local-computer/interrupt, index.ts Stop All direct thread) and the send-action stop (POST /api/bots/:id/interrupt
// with the contract-1 scope) (MAIN-RULING :14703): the owner pressing Stop there writes one `stop` line once the close is confirmed.
for (const route of ['stop-all', 'send-action'] as const) it(`W7 ${route}: a confirmed ${route} Stop writes one \`stop\` line naming the stopped provider turn`, async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'cancel-ack' }));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture'), sendId = `fixture-send-${route}-0001`;
    const bot = await world.bot();
    // Stop All sweeps the bots this machine's screen is exposed to (botUsesHostComputer); the fixture bot starts with computer off.
    if (route === 'stop-all') await world.api('PATCH', `/api/bots/${bot.id}`, { computer: 'local', acknowledgeLocalAuto: true });
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn to stop.', sendId, noSteer: true });
    let target: { state?: string; turnId?: string; attemptId?: string; receiptRevision?: number; bindingEpoch?: number } = {};
    await expect.poll(async () => { target = await turnState(world, bot.id, bot.threadId, sendId); return target.state; }, { timeout: 60_000 }).toBe('running');
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    const answer = route === 'stop-all'
      ? await world.api('POST', '/api/local-computer/interrupt', {})
      : await world.api('POST', `/api/bots/${bot.id}/interrupt`, { contract: 1, actionId: 'fixture-stop-press', threadId: bot.threadId, sendId, attemptId: target.attemptId, receiptRevision: target.receiptRevision, bindingEpoch: target.bindingEpoch, turnId: target.turnId });
    // Each route's own answer: Stop All lists this turn's thread as stopped; the send-action stop answers ok + stopped (else the raw answer shows).
    expect({ turn: typeof target.turnId, swept: route === 'stop-all' ? answer.stopped : answer.ok === true && answer.stopped === true ? [{ botId: bot.id, threadId: bot.threadId }] : answer, stops: lines(dir).filter(l => l.kind === 'stop').map(l => ({ threadId: l.threadId, turnId: l.turnId })) })
      .toEqual({ turn: 'string', swept: [{ botId: bot.id, threadId: bot.threadId }], stops: [{ threadId: bot.threadId, turnId: target.turnId }] });
  } finally {
    await world.fixture.close();
  }
}, 240_000);
// E2 authority-read / seed (TRUST-DESIGN-1024 section 3 UNREADABLE and incomplete-seed). Entry points: server boot (the FolderTrustStore
// index.ts builds from <data>/folder-trust.json) and POST /api/bots/:id/messages (the generation 2 seed gate in core.ts). The store file is
// written before boot by the fixture, never through the emitter.
const STORE = (body: unknown) => `captureFs.writeFileSync(capturePath.join(process.env.MURAGE_DATA_DIR,'folder-trust.json'),${JSON.stringify(JSON.stringify(body))});`;
const DECLINES = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => {
  const key = `/fixture-declines/r-${String(i).padStart(4, '0')}`;
  return [key, { decision: 'reject', decidedAt: 1, folder: key }];
}));
for (const [error, folders] of [['folders-invalid', []], ['record-invalid', { '/fixture-saved/a': { decision: 'maybe', decidedAt: 1, folder: '/fixture-saved/a' } }]] as const) it(`E2 authority-read (${error}): saved answers that parse but cannot be read as answers -> one authority-read line naming the file`, async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file') + STORE({ version: 1, folders }));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    // The store is built while the server module loads, before it listens: the server answering is the synchronisation point.
    expect(lines(dir).filter(l => l.kind === 'authority-read').map(l => ({ path: l.path, error: l.error })))
      .toEqual([{ path: join(world.fixture.info.dataDir, 'folder-trust.json'), error }]);
  } finally {
    await world.fixture.close();
  }
}, 240_000);
// The checker grades every case at the owner's No limits (evidence-v3.mjs:156-157), where automatic choices skip the seed itself: the row runs there too.
for (const [count, complete, level] of [[1025, false, 'ask'], [1, true, 'ask'], [1025, false, 'no-limits']] as const) it(`E2 seed (${count} saved declines, ${level}): the owner turn's seed line carries complete=${complete} and the saved decline count`, async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file') + STORE({ version: 1, folders: DECLINES(count) }));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    if (level === 'no-limits') {
      // A raise to No limits goes through its review, as the app does (folder-trust-v2-api.test.ts raise()).
      const seen = await world.api('POST', `/api/bots/${bot.id}/permissions/refresh`, { scope: 'open', targetLevel: 'no-limits' });
      const saved = await world.api('PATCH', `/api/bots/${bot.id}`, { settingsScope: 'defaults', previewId: seen.previewId, ifRev: seen.botRev, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
      await world.api('POST', `/api/bots/${bot.id}/permissions/refresh`, { scope: 'open', rosterId: seen.rosterId, targetLevel: seen.targetLevel, afterRev: saved.bot?.permissionRev ?? saved.permissionRev });
      expect((await world.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.noLimits).toBe(true);
    }
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn with saved declines.', sendId: `fixture-send-seed-${count}-${level}` });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await notBusy(world, bot.id);
    const { turnId } = await turnState(world, bot.id, bot.threadId, `fixture-send-seed-${count}-${level}`);
    expect({ turn: typeof turnId, seed: lines(dir).filter(l => l.kind === 'seed').map(l => ({ threadId: l.threadId, turnId: l.turnId, complete: l.complete, rejectCount: l.rejectCount })),
      unreadable: lines(dir).filter(l => l.kind === 'authority-read') })
      .toEqual({ turn: 'string', seed: [{ threadId: bot.threadId, turnId, complete, rejectCount: count }], unreadable: [] });
  } finally {
    await world.fixture.close();
  }
}, 240_000);

// N3 W2 resume (SITES I1, core.ts:7755): the thread's first engine child is gone, so the owner's next turn opens a fresh child that resumes the
// thread's session with session/load. That ANSWERED load writes one `process` line for the reloaded session, on the second turn, carrying that
// turn's receipt. Turn ids come from the pre-lane turn-state route, the session id and the load from the fake engine's own RPC log.
it('W2 resume: the next owner turn on a fresh engine child answers session/load -> one process line for the reloaded session on that turn', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file') + PIDFILE + `
    process.env.FAKE_ACP_DUMP=capturePath.join(process.env.MURAGE_DATA_DIR,'engine-launch.json');
    delete process.env.FUIGO_HOME;
  `);
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture'), pidFile = join(world.fixture.info.dataDir, 'engine.pid');
    const bot = await world.bot();
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn one.', sendId: 'fixture-send-resume-0001' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await notBusy(world, bot.id);
    const cursor = world.rpc().find(r => r.method === 'session/prompt').params.sessionId, pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (alive()) process.kill(pid, 'SIGTERM');
    await expect.poll(alive, { timeout: 30_000 }).toBe(false);
    const before = world.rpc().length;
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn two.', sendId: 'fixture-send-resume-0002' });
    await expect.poll(() => world.rpc().slice(before).some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await notBusy(world, bot.id);
    const first = (await turnState(world, bot.id, bot.threadId, 'fixture-send-resume-0001')).turnId;
    const second = (await turnState(world, bot.id, bot.threadId, 'fixture-send-resume-0002')).turnId;
    // Setup guard: the second turn really resumed the first turn's session on a new child (not a reused child, not a fresh session).
    expect({ load: world.rpc().slice(before).filter(r => r.method === 'session/load').map(r => r.params.sessionId), fresh: world.rpc().slice(before).some(r => r.method === 'session/new'), turns: typeof first === 'string' && typeof second === 'string' && first !== second })
      .toEqual({ load: [cursor], fresh: false, turns: true });
    // The line names the NEW child (its own pid file), never the first child that is gone (self-review Medium).
    const pid2 = Number(readFileSync(pidFile, 'utf8'));
    expect(lines(dir).filter(l => l.kind === 'process' && l.method === 'session/load').map(l => ({ sessionId: l.sessionId, threadId: l.threadId, turnId: l.turnId, reused: l.reused, enginePid: l.enginePid, receiptTurn: l.authority?.turnId, actor: l.authority?.actor })))
      .toEqual([{ sessionId: cursor, threadId: bot.threadId, turnId: second, reused: false, enginePid: pid2 !== pid ? pid2 : -1, receiptTurn: second, actor: 'owner' }]);
    const { env } = JSON.parse(readFileSync(join(world.fixture.info.dataDir, 'engine-launch.json'), 'utf8'));
    const engineHome = env.FUIGO_HOME || join(process.platform === 'win32' ? env.USERPROFILE : env.HOME, '.fuigo');
    expect(lines(dir).find(l => l.kind === 'process' && l.method === 'session/load')?.home).toBe(engineHome);
  } finally {
    await world.fixture.close();
  }
}, 240_000);

it.each([false, true])('sidebar Stop in a different routine thread, close withheld=%s', async held => {
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'cancel-ignore', FAKE_ACP_TERM: 'ignore', MURAGE_PROVIDER_CLOSE_MS: '300' }) + HOLDCLOSE);
  try {
    const bot = await world.bot();
    const { routine } = await world.api('POST', '/api/routines', {
      name: 'Report', prompt: 'Prepare a short report', botId: bot.id, permissionMode: 'auto',
      schedule: { type: 'once', at: Date.now() - 1000 }, runNow: true,
    });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    const run = async () => (await world.api('GET', '/api/routines')).runs.find((r: any) => r.routineId === routine.id);
    const { threadId } = await run();
    expect(threadId).toBeTruthy();
    expect(threadId).not.toBe(bot.threadId);
    if (held) writeFileSync(join(world.fixture.info.dataDir, 'hold-close'), '');
    const { secret } = await (await fetch(world.fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
    const stop = await fetch(world.fixture.info.url + '/api/bots/' + bot.id + '/interrupt', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret },
      body: JSON.stringify({ threadId }),
    });
    expect(world.rpc().some(r => r.method === 'session/cancel')).toBe(true);
    expect((await run()).status).toBe('cancelled');
    expect({ status: stop.status, code: (await stop.json() as any).code }).toEqual(held
      ? { status: 409, code: 'provider_stop_unconfirmed' } : { status: 200 });
    const presses = readFileSync(world.fixture.info.logPath, 'utf8').split('\n').filter(line => line.includes('[stop]'));
    expect(presses).toEqual([`[stop] actor=desktop bot=${bot.id} thread=${threadId} result=${held ? 'unconfirmed' : 'ok'}`]);
  } finally { await world.fixture.close(); }
}, 120_000);

it('room Stop names the speaker turn and reports a withheld engine close', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource('file', { FAKE_ACP_MODE: 'cancel-ignore', FAKE_ACP_TERM: 'ignore', MURAGE_PROVIDER_CLOSE_MS: '300' }) + HOLDCLOSE);
  try {
    const bot = await world.bot();
    const { group } = await world.api('POST', '/api/groups', { name: 'Report', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } });
    await world.api('POST', '/api/groups/' + group.id + '/messages', { text: 'Write a report' });
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    const { threadId } = group;
    const room = (await world.api('GET', '/api/bots?messages=0')).groups.find((g: any) => g.id === group.id);
    const lane = room.workingThreads[threadId];
    expect(lane.botId).toBe(bot.id);
    expect(lane.startedAt).toBeGreaterThan(1);
    const { secret } = await (await fetch(world.fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
    const stop = async (turnStartedAt: number) => {
      const r = await fetch(world.fixture.info.url + '/api/groups/' + group.id + '/interrupt', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret },
        body: JSON.stringify({ threadId, turnStartedAt }),
      });
      return { status: r.status, body: await r.json() };
    };
    writeFileSync(join(world.fixture.info.dataDir, 'hold-close'), '');
    expect.soft(await stop(1)).toMatchObject({ status: 200, body: { stopped: false } });
    expect.soft(world.rpc().some(r => r.method === 'session/cancel')).toBe(false);
    expect(await stop(lane.startedAt)).toMatchObject({ status: 409, body: { code: 'provider_stop_unconfirmed' } });
    expect(world.rpc().some(r => r.method === 'session/cancel')).toBe(true);
    const presses = readFileSync(world.fixture.info.logPath, 'utf8').split('\n').filter(line => line.includes('[stop]'));
    expect(presses).toEqual(['stale', 'unconfirmed'].map(result => `[stop] actor=desktop group=${group.id} thread=${threadId} result=${result}`));
  } finally { await world.fixture.close(); }
}, 120_000);
