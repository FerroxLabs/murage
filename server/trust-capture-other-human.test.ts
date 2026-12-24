// Owners: q1025-trustemit owns this witness and server/decision/trust-capture.ts; the checker that reads the lines: q1025-trustemit (MAIN-RULING :14850).
// TRUST-DESIGN-1024 rev3 section 7, W2 other-human row (r11 NEXT N3b): another human's turn writes exactly one `process` line for the
// session the engine answered, carrying the decision host receipt of that turn. Real path: booted server, fake Fuigo ACP CLI, the
// Telegram channel (test-process fetch fixture) delivering a DM from a paired account the owner linked as another person, so the
// turn is dispatched as other-human (server/decision/initiator.ts:26). No `guest` row: no production path dispatches a guest initiator (SITES.md).
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { proofWorld } from './session-proof-world.ts';

const SOURCE = `
  const captureFs=await import('node:fs'),capturePath=await import('node:path');
  const captureDir=capturePath.join(process.env.MURAGE_DATA_DIR,'trust-capture');
  captureFs.mkdirSync(captureDir,{recursive:true});
  captureFs.writeFileSync(capturePath.join(captureDir,'CAPTURE'),'');
  process.env.MURAGE_TRUST_CAPTURE_DIR=captureDir;
  process.env.FAKE_ACP_MODE='permission';
  process.env.MURAGE_GATE_TAP='1';
  process.env.FAKE_TELEGRAM_DIR=capturePath.join(process.env.MURAGE_DATA_DIR,'telegram-fixture');
  captureFs.mkdirSync(process.env.FAKE_TELEGRAM_DIR);
  await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'server/testing/telegram-fetch-preload.mjs')).href)});
`;
const PERSON = 4242;
// Synchronise on the decision host's own observer log (MURAGE_GATE_TAP, present before this lane), never on the emitter under test.
const gate = (dataDir: string) => { const f = join(dataDir, 'decision-gate.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };
const lines = (dir: string) => readdirSync(dir).filter(f => f.endsWith('.jsonl'))
  .flatMap(f => readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)));

it('W2 other-human: a Telegram DM from a person the owner linked as someone else writes one process line carrying that turn\'s other-human receipt', async () => {
  const world = await proofWorld('fuigo', 'none', SOURCE);
  try {
    const dataDir = world.fixture.info.dataDir, telegram = join(dataDir, 'telegram-fixture'), dir = join(dataDir, 'trust-capture');
    const updates: unknown[] = [];
    const arrives = (id: number, text: string) => {
      updates.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: PERSON, is_bot: false }, chat: { id: PERSON, type: 'private' } } });
      writeFileSync(join(telegram, 'updates.tmp'), JSON.stringify(updates));
      renameSync(join(telegram, 'updates.tmp'), join(telegram, 'updates.json'));
    };
    const bot = await world.bot();
    await world.api('PATCH', `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: 'workspace' });
    await world.api('PATCH', '/api/config', { telegram: { botToken: '123:abcdefghijklmnopqrstuvwxyz123456' } });
    const pair = await world.api('POST', '/api/telegram/pair', { targetBotId: bot.id });
    arrives(1, `/pair ${pair.code}`);
    await expect.poll(async () => (await world.api('GET', '/api/telegram/status')).paired, { timeout: 20_000 }).toBe(true);
    const [binding] = (await world.api('POST', '/api/memory/action', { action: 'humans' })).bindings;
    await world.api('POST', '/api/memory/action', { action: 'human-link', bindingId: binding.id, expectedRevision: binding.revision, as: 'person' });
    arrives(2, 'Read the fixture file.');
    // Setup guards: the DM became a channel run on its own thread, the engine was prompted, and the decision host registered the tool
    // request as another human's (actor other, level ask): the turn under test is the other-human turn, not an owner turn.
    const run = async () => (((await world.api('GET', '/api/routines')).runs ?? []) as any[]).find(r => r.triggerSource === 'channel' && r.botId === bot.id && r.threadId);
    await expect.poll(async () => !!(await run()), { timeout: 60_000 }).toBe(true);
    const threadId = (await run()).threadId as string;
    await expect.poll(() => world.rpc().some(r => r.method === 'session/prompt'), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => gate(dataDir).some(e => e.type === 'registered' && e.threadId === threadId), { timeout: 60_000 }).toBe(true);
    const reg = gate(dataDir).find(e => e.type === 'registered' && e.threadId === threadId);
    expect({ actor: reg.actor, level: reg.level }).toEqual({ actor: 'other', level: 'ask' });
    const prompted = world.rpc().filter(r => r.method === 'session/prompt').map(r => r.params.sessionId);
    // W2: exactly one process line for this thread, keyed by the session the engine was prompted on, carrying this turn's receipt.
    const proc = (existsSync(dir) ? lines(dir) : []).filter(l => l.kind === 'process' && l.threadId === threadId);
    expect(proc.map(l => ({ sessionId: prompted.includes(l.sessionId), source: l.authority?.source, threadId: l.authority?.threadId, turnId: l.authority?.turnId === l.turnId,
      actor: l.authority?.actor, level: l.authority?.level, origin: l.authority?.origin })))
      .toEqual([{ sessionId: true, source: 'decision-host', threadId, turnId: true, actor: reg.actor, level: reg.level, origin: 'other-human' }]);
  } finally {
    await world.fixture.close();
  }
}, 240_000);
