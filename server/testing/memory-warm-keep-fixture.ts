// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: cl-notrun8 owns fixture scheduling. Warm-keep owns the continuation matrix.
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'vitest';
import type { VerificationServer } from '../../scripts/control-murage.ts';
import { launchMemoryVerificationServer as launchVerificationServer } from './memory-verification-fixture.ts';
import { POWER_BLOCK_UNWRAP_SOURCE } from './power-block-test.ts';
import type { Message } from '../store.ts';
import { isMurageVoice } from '../murage-voice.ts';

const fixtureEnv = { NODE_ENV: 'test', NODE_COMPILE_CACHE: join(tmpdir(), 'warm-keep-compile') };

// The verification launcher names its logs by worker PID and boot time.
let bootDone = Promise.resolve();
function orderedBoot<T>(start: () => Promise<T>): Promise<T> {
  const boot = bootDone.then(start);
  bootDone = boot.then(() => {}, () => {});
  return boot;
}

export async function world({ expect, onTestFailed }: Pick<TestContext, 'expect' | 'onTestFailed'>, engine: 'claude' | 'acp', forceRecovery: 'none' | 'readiness' | 'checking' = 'none', holdCapture = false) {
  const url = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
  const fixture: VerificationServer = await orderedBoot(() => launchVerificationServer(process.env, undefined, { dumpLog: true, env: fixtureEnv, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    const {registerHooks}=await import('node:module');
    registerHooks({load(url,context,next){
      const result=next(url,context);let source=String(result.source);
      if (${JSON.stringify(holdCapture)} && url.endsWith('/server/memory/worker-controller.ts')) {
        const needle='claimMemoryJob(this.owner)';
        if(!source.includes(needle))throw new Error('capture claim boundary moved');
        source=source.replaceAll(needle,'null');
      }
      // The live turn's terminal capture claims the same reply job; hold it too so the capture stays owed until the next ingress.
      if (${JSON.stringify(holdCapture)} && url.endsWith('/server/memory/terminal.ts')) {
        const needle='claimMemoryJob(claim.generation, Date.now(), undefined, { jobId: String(job.id), busyMs: 0 })';
        if(!source.includes(needle))throw new Error('terminal capture claim boundary moved');
        source=source.replaceAll(needle,'null');
      }
      // MAIN RULING 1115-RECALL-R6 (GrokBuild)
      // Persist a real unavailable-view condition throughout this message's
      // recovery probes; the next owner message releases the fixture fault.
      if (${JSON.stringify(forceRecovery !== 'none')} && url.endsWith('/server/index.ts')) {
        const needle='let earlyBundle: EarlyBundle<';
        if(!source.includes(needle))throw new Error('recovery message boundary moved');
        source=source.replace(needle,\`if (globalThis.fixtureRecoveryMessage!==userMessage.id) {
          globalThis.fixtureRecoveryMessage=userMessage.id;
          globalThis.fixtureRecallHeld=/Owner turn (3|6|9):/.test(text);
          if(globalThis.fixtureRecallHeld)console.warn('fixture forced recall ${forceRecovery}');
        }\`+needle);
      }
      // ONEINDEX issues every access from the scope set at the current authority epoch (policy.ts memoryAccess), so the
      // unavailable condition is that epoch read's own typed refusal, not a deleted view context row nothing reads any more.
      if (${JSON.stringify(forceRecovery !== 'none')} && url.endsWith('/server/memory/recall-view.ts')) {
        const needle='export function recallAuthorityEpoch(db: DatabaseSync): number {';
        if(!source.includes(needle))throw new Error('recall authority epoch boundary moved');
        source=source.replace(needle,needle+'if(globalThis.fixtureRecallHeld)throw new RecallPreparationPending();');
      }
      return {...result,source};
    }});
    // Foreign fixture writes do not raise a wake, so send the server's projection topic over its private IPC channel.
    process.on('message',async message=>{if(message?.fixtureWake!=='projection')return;const {raise}=await import(${url('server/memory/wake.ts')});raise('projection');});
    await import(${url('server/testing/fake-engine-env-preload.mjs')});
    // Deterministic idle host: normal capture must not wait on unrelated CI-machine load.
    await import(${url('server/testing/idle-load-preload.mjs')});
    process.env.MURAGE_TURN_TRACE='1';
    const fs=await import('node:fs'),path=await import('node:path');
    const {fileURLToPath}=await import('node:url');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),config=JSON.parse(fs.readFileSync(file,'utf8'));
    if (${JSON.stringify(engine)}==='acp') config.instances.verification={driver:'grokAgent',config:{cli:fileURLToPath(${url('server/testing/fake-acp-cli.ts')})},environment:{
      FAKE_ACP_UNIQUE_SESSIONS:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',
      FAKE_ACP_RPC_FULL_LOG:path.join(process.env.MURAGE_DATA_DIR,'warm-rpc.jsonl')}};
    fs.writeFileSync(file,JSON.stringify(config));
  ` }));
  onTestFailed(() => console.error(readFileSync(fixture.info.logPath, 'utf8').slice(-12_000)));
  let headers: Record<string, string> = {};
  const login = async () => {
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  };
  await login();
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(fixture.info.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const read = <T>(fn: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return fn(db); } finally { db.close(); } };
  const write = (fn: (db: DatabaseSync) => void) => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); try { db.exec('PRAGMA busy_timeout=10000'); fn(db); } finally { db.close(); } };
  const log = () => readFileSync(fixture.info.logPath, 'utf8');
  // MAIN RULING 1115-RECALL-DESIGN-GROK: observe the actual current session even on a held turn, which writes no frame receipt.
  const session = (thread: string) => read(db => String(db.prepare("SELECT native_session FROM memory_session_lineage WHERE thread_id=? ORDER BY last_lsn DESC LIMIT 1").get(thread)?.native_session ?? ''));
  const bot = async () => {
    const { bot } = await api('POST', '/api/bots', { name: 'Warm fixture' });
    await api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
    return bot as { id: string; threadId: string };
  };
  // Capture is setup for revocation controls, not an admission barrier between ordinary turns.
  const capture = async (bot: { threadId: string }) => {
    await expect.poll(() => read(db => Number(db.prepare("SELECT count(*) AS n FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=? AND j.status NOT IN ('complete','cancelled','failed')").get(bot.threadId)!.n)), { timeout: 30_000 }).toBe(0);
    // Derive the expected sources from the conversation, so absent jobs cannot pass.
    const messages: Message[] = (await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).messages;
    const expected = messages.filter(m => !isMurageVoice(m) && m.kind === 'text' && (
      m.role === 'user' && !m.queued || m.role === 'bot' && (m.turnTerminal || !m.turnId)
    ));
    expect(expected.some(m => m.role === 'user')).toBe(true);
    expect(expected.some(m => m.role === 'bot')).toBe(true);
    // Historical working revisions may be cancelled; each expected current capture must succeed.
    expect(read(db => expected.map(m => db.prepare(
      "SELECT j.status FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' WHERE s.id=? AND s.thread_id=?"
    ).get(`message:${bot.threadId}:${m.id}`, bot.threadId)?.status))).toEqual(expected.map(() => 'complete'));
  };
  // MAIN RULING 1114-RECALL-S1-TYPED-AVAILABILITY: drive warm-keep's original owner send/capture sequence; recall readiness can remain held.
  const acceptedTurn = async (bot: { id: string; threadId: string }, text: string, capture: 'expected' | 'excluded' = 'expected') => {
    const replies = async () => (await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).messages.filter((m: any) => m.role === 'bot' && m.kind === 'text' && m.text).length;
    const before = await replies(), logStart = log().length;
    const accepted = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    expect(accepted.message?.id, 'the owner send returns its exact message identity').toBeTruthy();
    await expect.poll(replies, { timeout: 45_000 }).toBeGreaterThan(before);
    await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 15_000 }).not.toBe(true);
    expect(log().slice(logStart)).not.toContain('starting turn without recalled memory');
    // MAIN RULING 1115-WARM-MATRIX: a forget may erase old rows, so a total
    // count is not a capture witness. Require this accepted owner's actual source.
    const source = () => read(db => Boolean(db.prepare("SELECT 1 FROM memory_sources WHERE thread_id=? AND message_id=? AND kind='text' AND speaker='owner'").get(bot.threadId, accepted.message.id)));
    if (capture === 'excluded') expect(source()).toBe(false);
    else await expect.poll(source, { timeout: 225_000, interval: 250 }).toBe(true);
  };
  const pendingReply = (thread: string) => read(db => db.prepare("SELECT j.id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE s.thread_id=? AND s.message_id=(SELECT id FROM messages WHERE thread_id=? AND role='bot' AND kind='text' AND text!='' ORDER BY rowid DESC LIMIT 1) AND j.status IN ('pending','leased')").get(thread, thread)?.id);
  const waitCapture = async (thread: string, timeout = 225_000) => {
    // MAIN RULING 1115-WARM-MATRIX: require every actual current-revision capture
    // to succeed. A settled turn supersedes its born-cancelled working revision.
    await expect.poll(() => read(db => db.prepare("SELECT j.status FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE s.thread_id=? AND j.stage='capture'").all(thread).map(row => String(row.status))), { timeout, interval: 250 }).toSatisfy((statuses: string[]) => statuses.length > 0 && statuses.every(status => status === 'complete'));
  };
  const turn = async (bot: { id: string; threadId: string }, text: string, capturedSetup = true) => {
    await acceptedTurn(bot, text);
    if (capturedSetup) await capture(bot);
  };
  const rpc = (): any[] => { const file = join(fixture.info.dataDir, 'warm-rpc.jsonl'); return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; };
  const restart = async () => { await orderedBoot(() => fixture.restart()); await login(); };
  return { fixture, restart, api, read, write, log, session, bot, turn, acceptedTurn, capture, rpc, pendingReply, waitCapture };
}
