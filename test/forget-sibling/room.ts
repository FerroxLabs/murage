// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Fixture for the room sibling-forget witnesses (server/room-forget-sibling-*-api.test.ts), the same shape as
// server/room-forget-sibling-replay-api.test.ts: a real started verification server, the late-terminal fake engine whose turn handler is
// replaced by a plan-driven one, and a capture of what the ENGINE receives on every dispatch (system, memory frame, text, the resume
// cursor and the session reset), written after the send fence passed. A dispatch refused at the fence never reaches the engine and is not
// captured. The plan decides what a turn does (saves, a reply text, a memory_search / memory_get), never the turn's text.
// Test-only: it lives under test/, outside server/, so no product module (the Cloud-home supervisor's import closure included) can load it.
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { raiseLevel } from '../../server/testing/raise-level.ts';

export type EngineParts = { system: string; memoryContext: string; text: string };
export type Dispatch = {
  kind: 'save' | 'answer' | 'error'; threadId: string; botId: string | null; instanceId: string; delegated?: { status: number; result: any }; parts: EngineParts; resumeCursor: string | null; sessionReset: boolean;
  memoryMounted: boolean; saved?: Array<{ status: number; result: any }>; list?: { status: number; result: any }; thread?: { status: number; result: any }; search?: { status: number; result: any }; get?: { status: number; result: any };
};
export type Plan = { saves?: string[]; saveFrom?: string; query?: string; threadQuery?: string; handles?: Array<{ id: string; version: number }>; reply?: string; delegate?: { toBotId: string; message: string }; limit?: string };
/** One plan for every bot, or (byBot) one per bot id, the rest falling back to the top level. */
export type Plans = Plan & { byBot?: Record<string, Plan> };

const ANCHOR = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
// Replaces the fake engine's reply. Runs on every dispatch that passed the send fence.
const REPLACEMENT = `void (async () => {
    const env = turn.integrations?.memory?.env, agents = turn.integrations?.agents?.env;
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-results.jsonl');
    const plans = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-plan.json'), 'utf8'));
    const botId = agents?.MURAGE_BOT_ID ?? null;
    const plan = (botId && plans.byBot && plans.byBot[botId]) || plans;
    const parts = { system: String(turn.system ?? ''), memoryContext: JSON.stringify(turn.memoryContext ?? null), text: String(turn.text ?? '') };
    const base = { threadId: turn.threadId, botId, instanceId: input.instanceId, parts, resumeCursor: typeof turn.resumeCursor === 'string' ? turn.resumeCursor : null, sessionReset: turn.sessionReset === true, memoryMounted: Boolean(env) };
    const call = async (route, body) => {
      if (!env) return { status: 0, result: { error: 'memory tools not mounted on this turn' } };
      // A 409 may be a terminal refusal. Keep every body, including plain text, before retrying.
      const retries = [];
      let answer;
      for (let tries = 0; tries < 120; tries++) {
        const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
        const text = await response.text();
        let result;
        try { result = JSON.parse(text); } catch { result = text; }
        answer = { status: response.status, result };
        if (answer.status !== 409) break;
        retries.push(answer);
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      return { ...answer, retries };
    };
    if (Array.isArray(plan.saves)) {
      if (!env) throw Error('fixture memory mount missing on a save turn');
      // saveFrom: the words are quoted from a message of another conversation, which this turn first reads with thread_read
      const read = typeof plan.saveFrom === 'string' ? await call('/api/internal/memory/thread-read', { message_id: plan.saveFrom, direction: 'around' }) : undefined;
      const saved = [];
      for (const [n, words] of plan.saves.entries()) saved.push(await call('/api/internal/memory/save', {text:words, evidence:[typeof plan.saveFrom === 'string' ? {quote:words, messageId:plan.saveFrom} : {quote:words}], idempotencyKey:'forgetsib-' + n + '-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')}));
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', ...base, read, saved }) + '\\n');
    } else {
      const search = typeof plan.query === 'string' ? await call('/api/internal/memory/search', { query: plan.query, limit: 10 }) : undefined;
      const thread = typeof plan.threadQuery === 'string' ? await call('/api/internal/memory/thread-search', { query: plan.threadQuery }) : undefined;
      const list = typeof plan.threadQuery === 'string' ? await call('/api/internal/memory/thread-list', {}) : undefined;
      const get = Array.isArray(plan.handles) ? await call('/api/internal/memory/get', { handles: plan.handles }) : undefined;
      // a hand-off to a teammate, through the agents tool's own route with this turn's credential
      let delegated;
      if (plan.delegate) {
        if (!agents) throw Error('fixture agents mount missing on a hand-off turn');
        // When the teammate reports back, answer it without handing the same job off again.
        saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-plan.json'), '{}');
        const response = await fetch(new URL('/api/internal/delegate-bot', agents.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', agents)}, body: JSON.stringify({ fromBotId: botId, fromThreadId: turn.threadId, toBotId: plan.delegate.toBotId, message: plan.delegate.message, depth: 0 }) });
        delegated = { status: response.status, result: await response.json().catch(() => null) };
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', ...base, search, thread, list, get, delegated }) + '\\n');
    }
    // limit: the engine ends this turn on its usage limit, after the prompt reached it (the owner's next message carries on)
    if (typeof plan.limit === 'string') {
      emit({type:'runtime.error',message:plan.limit,threadId:turn.threadId,turnId});
      active.delete(turn.threadId);
      emit({type:'turn.completed',ok:false,stopReason:'error',threadId:turn.threadId,turnId});
      return;
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:typeof plan.reply === 'string' ? plan.reply : 'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-results.jsonl'),JSON.stringify({kind:'error',threadId:turn.threadId,result:{error:String(error)}}) + '\\n'); }); return;`;

export const SOLO = 'The room fixture marker heron5150 means the loft key.';
export const GONE = 'The room fixture marker plover6604 means the cellar code.';
export const SIB = 'The room fixture marker wren7712 means the attic lamp.';
export const GONE_WORD = 'plover6604', SIB_WORD = 'wren7712', SOLO_WORD = 'heron5150';
export const PAIR_LINE = `Please remember these notes. ${GONE} ${SIB}`;

export async function launchForgetSiblingRoom(environment: Record<string, string> = {}, instrumentation = '') {
  const fixture: VerificationServer = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    ${instrumentation}
    registerHooks({load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(ANCHOR)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(ANCHOR)},${JSON.stringify(REPLACEMENT)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'server/drivers/builtIn.ts')).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'server/testing/fake-late-terminal-driver.ts')).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    // a value that starts with $DATA/ names a file in the fixture's data folder (a gate)
    const environment = ${JSON.stringify({ FAKE_LATE_MEMORY_MCP: '1', FAKE_LATE_DUMP: '$DATA/writes.jsonl', FAKE_LATE_DUMP_FRAME: '1', ...environment })};
    for (const key of Object.keys(environment)) if (environment[key].startsWith('$DATA/')) environment[key] = path.join(process.env.MURAGE_DATA_DIR, environment[key].slice(6));
    cfg.instances.forgetsib = {driver:'fakeLateTerminal',environment};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const surface = async () => ({ 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret });
  let headers = await surface();
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const dataDir = fixture.info.dataDir;
  const resultsPath = join(dataDir, 'forgetsib-results.jsonl');
  const results = (): Dispatch[] => existsSync(resultsPath) ? readFileSync(resultsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  // The fake records writes before its reply callback. A refusal can make the room idle while a tool is still returning.
  const writes = () => readFileSync(join(dataDir, 'writes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(one => one.prompt);
  const completed = async (before: number) => {
    await expect.poll(() => results().length === writes().length, { timeout: 60000 }).toBe(true);
    const sent = writes().slice(before), captured = results().slice(before);
    expect(captured.map(frameOf).sort(), 'every engine write has a matching capture').toEqual(sent.map(one => one.frame).sort());
    return captured;
  };
  const plan = (value: Plans) => writeFileSync(join(dataDir, 'forgetsib-plan.json'), JSON.stringify(value));
  const store = <T>(work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(dataDir, 'messages.db'), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=10000'); return work(db); } finally { db.close(); }
  };
  const idle = async (roomId: string) => { const state = (await api('GET', '/api/bots?messages=0')).body.groups.find((group: any) => group.id === roomId); return !(state?.working || state?.busyBotId); };
  /** A room with one bot answering on the fixture engine. */
  const newBot = async (name: string) => {
    const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'forgetsib', model: 'late-1' } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  /** A room whose first bot answers by default; `teammates` more bots on the same engine are members too. */
  const newRoom = async (name: string, teammates = 0) => {
    const bot = await newBot(`${name} bot`);
    const others = [];
    for (let n = 0; n < teammates; n++) others.push(await newBot(`${name} teammate ${n + 1}`));
    const room = (await api('POST', '/api/groups', { name, memberIds: [bot.id, ...others.map(other => other.id)], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string; threadId: string };
    expect(room?.threadId, 'setup: the room with the bot').toBeTruthy();
    return { bot, room, others };
  };
  /** One owner room message; waits until the turn ran and the room is idle. EVERY dispatch the engine got for it is returned (Opus 5). */
  const say = async (room: { id: string; threadId: string }, text: string, posted?: () => Promise<void>, options: { mayEndUnsent?: boolean; until?: (since: Dispatch[]) => boolean } = {}) => {
    const before = results().length, logFrom = readFileSync(fixture.info.logPath, 'utf8').length;
    expect((await api('POST', `/api/groups/${room.id}/messages`, { text })).status).toBe(202);
    if (posted) await posted();
    // a turn that may end refused without reaching the engine: wait for the room to settle instead (a reply or a refusal row)
    try {
      if (options.mayEndUnsent) await expect.poll(async () => results().length > before || (await idle(room.id) && (await api('GET', `/api/threads/${room.threadId}/messages?limit=200`)).body.messages.at(-1)?.role !== 'user'), { timeout: 150000 }).toBe(true);
      else await expect.poll(() => results().length > before && (!options.until || options.until(results().slice(before))), { timeout: 150000 }).toBe(true);
    } catch (error) {
      // what the room shows and what the server logged, so a turn that never reached the engine says why
      const rows = ((await api('GET', `/api/threads/${room.threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
      const log = readFileSync(fixture.info.logPath, 'utf8').slice(logFrom).split('\n').filter(line => !/index build/.test(line)).slice(-60);
      throw new Error(`the room turn never reached the engine: rows ${JSON.stringify(rows.slice(-4)).slice(0, 4000)} busy ${JSON.stringify(!(await idle(room.id)))} log ${JSON.stringify(log)}`, { cause: error });
    }
    await expect.poll(() => idle(room.id), { timeout: 60000 }).toBe(true);
    return completed(before);
  };
  /** One owner line in the bot's own direct chat; waits until the turn ran and the chat is idle. */
  const sayDirect = async (bot: { id: string; threadId: string }, text: string) => {
    const before = results().length;
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 150000 }).toBeGreaterThan(before);
    await expect.poll(async () => (await api('GET', `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body?.task?.busy === true, { timeout: 60000 }).toBe(false);
    return completed(before);
  };
  /** The Memory screen's Forget commits a tombstone before the room can replay. */
  const forgetRecord = async (id: string) => {
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id })).status, 'setup: the Forget was accepted').toBe(200);
    expect(store(db => db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(id)), 'setup: the Forget committed').toBeDefined();
  };
  /** The owner's two-fact line in the room, each fact saved as its own memory by the bot; `reply` is what the bot answers in that turn. */
  const savePair = async (room: { id: string; threadId: string }, reply?: string) => {
    plan({ saves: [GONE, SIB], ...(reply !== undefined ? { reply } : {}) });
    const [pair] = await say(room, PAIR_LINE);
    expect(pair?.saved?.map(one => [one.status, one.result?.state]), `setup: both saves are active: ${JSON.stringify(pair)}`).toEqual([[200, 'active'], [200, 'active']]);
    expect(pair!.threadId, 'setup: the saves ran in the room').toBe(room.threadId);
    const [goneId, sibId] = pair!.saved!.map(one => String(one.result.candidateId));
    const sources = store(db => db.prepare('SELECT DISTINCT source_id AS id FROM memory_evidence WHERE record_id IN (?,?)').all(goneId!, sibId!).map(row => String(row.id)));
    expect(sources.length === 1 && sources[0]!.startsWith(`message:${room.threadId}:`), `setup: the pair rests on one owner message of the room: ${JSON.stringify(sources)}`).toBe(true);
    return { goneId: goneId!, sibId: sibId!, source: sources[0]! };
  };
  const forgetKept = (threadId: string) => store(db => db.prepare('SELECT reason FROM memory_deny_point WHERE thread_id=? ORDER BY lsn').all(threadId).map(row => String(row.reason))).includes('forget-kept');
  const close = async () => { await fixture.close(); };
  /** The server restarts on the same data; the desktop surface proves itself again. */
  const restart = async () => { await fixture.restart(); headers = await surface(); };
  const gate = (name: string) => join(dataDir, name);
  const clearGate = (name: string) => { rmSync(gate(name), { force: true }); rmSync(`${gate(name)}.waiting`, { force: true }); };
  return { fixture, api, results, completed, plan, store, newBot, newRoom, say, sayDirect, forgetRecord, savePair, forgetKept, idle, close, restart, gate, clearGate };
}

/** The whole input one dispatch gave the engine, and where `word` sits in it (for a failure message). */
export const frameOf = (one: Dispatch) => `${one.parts.system}\n${one.parts.memoryContext}\n${one.parts.text}`;
export const reached = (one: Dispatch, word: string) => ({ system: one.parts.system.includes(word), memoryContext: one.parts.memoryContext.includes(word), text: one.parts.text.includes(word) });
export const near = (one: Dispatch, word: string) => { const frame = frameOf(one), at = frame.indexOf(word); return at < 0 ? '' : JSON.stringify(frame.slice(Math.max(0, at - 200), at + 80)); };
export const NONE = { system: false, memoryContext: false, text: false };
/** Every dispatch of a turn: the forgotten words reach the engine by no part, and the pair's owner line is withheld whole (MAIN ruling). */
export function expectWithheld(dispatches: Dispatch[], label: string) {
  expect(dispatches.length, `${label}: the turn reached the engine`).toBeGreaterThan(0);
  for (const [n, one] of dispatches.entries()) {
    expect(one.kind, `${label} dispatch ${n}: ${JSON.stringify(one).slice(0, 300)}`).toBe('answer');
    expect(reached(one, GONE_WORD), `${label} dispatch ${n}/${dispatches.length}: the forgotten fact reaches the engine ${near(one, GONE_WORD)}`).toEqual(NONE);
    expect(one.parts.text.includes('Please remember these notes.'), `${label} dispatch ${n}: the pair's owner line is withheld whole ${near(one, 'Please remember these notes.')}`).toBe(false);
  }
}
