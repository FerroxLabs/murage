// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Fixture for the room sibling-forget witnesses that run the REAL Claude driver (server/drivers/claude.ts)
// over the fake Claude CLI process (server/testing/fake-claude-cli.ts). Two captures:
//   - what the harness hands the driver: turn.resumeCursor, turn.sessionReset and the prompt parts (contracts.ts), recorded by wrapping
//     the driver's sendTurn;
//   - what each CLI process got: its pid, its argv (--resume / --session-id) and every prompt it was sent.
// The engine's context for a CLI turn is every prompt and system prompt earlier sent to the same CLI process, or to a process on the same
// native session id, or on a session that compacted into it (the fake CLI's __fixture_compact_new_id__ reports a new id after compacting).
// The saves are made by the bot's own memory tool inside its turn (the driver wrapper calls it with the turn's memory credential before the
// CLI is given the prompt), as in test/forget-sibling/room.ts. Test-only: it lives under test/, outside server/, so no product module (the
// Cloud-home supervisor's import closure included) can load it.
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'vitest';
import { launchVerificationServer } from '../../scripts/control-murage.ts';
import { raiseLevel } from '../../server/testing/raise-level.ts';

// Collect only session flags and prompt text. The general CLI dump also includes its environment and mounts.
const fake = new URL('../../server/testing/fake-claude-cli.ts', import.meta.url);
const capture = String.raw`
  const history = process.env.FORGETSIB_HISTORY;
  const systemFile = argAfter('--append-system-prompt-file');
  const systemPrompt = systemFile && existsSync(systemFile) ? readFileSync(systemFile,'utf8') : '';
  const session = {pid: process.pid, sessionId, resume: argAfter('--resume')};
  appendFileSync(history, JSON.stringify({...session, prompt, systemPrompt}) + '\n');
`;
const compact = String.raw`
  const prior = readFileSync(history, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.pid === process.pid || row.sessionId === sessionId);
  const summary = JSON.stringify(prior).match(/The room fixture marker [^.]+\./g) ?? [];
  appendFileSync(history, JSON.stringify({...session, summary}) + '\n');
`;
const launcher = `#!/usr/bin/env node
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
const fake = ${JSON.stringify(fake.href)};
registerHooks({load(url, context, next) {
  if (url !== fake) return next(url,context);
  const source = readFileSync(new URL(url),'utf8')
    .replace('turnRunning = true;', 'turnRunning = true;' + ${JSON.stringify(capture)})
    .replace('const compacted = () => {', 'const compacted = () => {' + ${JSON.stringify(compact)});
  return {format:'module-typescript',shortCircuit:true,source};
}});
await import(fake);
`;
export const COMPACT_MARKER = '__fixture_compact_new_id__';
/** The session id the fake CLI reports after a compaction (fake-claude-cli.ts). */
const COMPACTED_SESSION = 'fake-compacted-session';

export type DriverTurn = { threadId: string; resumeCursor: string | null; sessionReset: boolean; prewarm: boolean; parts: { system: string; memoryContext: string; text: string }; saved?: Array<{ status: number; result: any }> };
const lines = (file: string): any[] => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const promptOf = (entry: any) => JSON.stringify([entry.systemPrompt, entry.prompt, entry.summary]);
/** What the engine holds when it plays CLI dump `index`: everything sent before to the same process, the same native session or a session
 * that compacted into its own, and its own prompt. */
export function engineContext(all: any[], index: number): string {
  const held = new Set<number>([all[index]!.pid]), sessions = new Set<string>();
  const own = all[index].sessionId;
  if (own) sessions.add(own);
  // a session reached by compaction carries what the compacting process held
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of all.slice(0, index + 1)) {
      const session = entry.sessionId;
      const joins = held.has(entry.pid) || (session !== null && sessions.has(session)) || (sessions.has(COMPACTED_SESSION) && entry.summary !== undefined);
      if (!joins) continue;
      if (!held.has(entry.pid)) { held.add(entry.pid); grew = true; }
      if (session !== null && !sessions.has(session)) { sessions.add(session); grew = true; }
    }
  }
  return all.slice(0, index + 1).filter(entry => held.has(entry.pid)).map(promptOf).join('\n');
}

export async function launchForgetSiblingClaudeRoom(environment: Record<string, string> = {}) {
  // The driver wrapper: every sendTurn the harness makes is recorded (resume cursor, reset, the prompt parts); a turn whose plan has saves
  // makes them with the turn's own memory credential first, then the real driver sends the turn to the CLI.
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {turnSecret} = await import(${JSON.stringify(new URL('../../server/turn-credential.ts', import.meta.url).href)});
    const {ClaudeDriver} = await import(${JSON.stringify(new URL('../../server/drivers/claude.ts', import.meta.url).href)});
    const dir = process.env.MURAGE_DATA_DIR;
    const cli = path.join(dir,'fake-claude.mjs');
    fs.writeFileSync(cli, ${JSON.stringify(launcher)}, { mode: 0o700 });
    const create = ClaudeDriver.create;
    ClaudeDriver.create = async function (input) {
      const instance = await create.call(this, input);
      if (input.instanceId !== 'forgetsib') return instance;
      const send = instance.adapter.sendTurn;
      instance.adapter.sendTurn = async function (turn, ...rest) {
        const plan = JSON.parse(fs.readFileSync(path.join(dir, 'forgetsib-plan.json'), 'utf8'));
        const env = turn.integrations?.memory?.env;
        const record = { threadId: turn.threadId, resumeCursor: typeof turn.resumeCursor === 'string' ? turn.resumeCursor : null, sessionReset: turn.sessionReset === true, prewarm: turn.prewarm === true, parts: { system: String(turn.system ?? ''), memoryContext: JSON.stringify(turn.memoryContext ?? null), text: String(turn.text ?? '') } };
        if (Array.isArray(plan.saves) && !turn.prewarm) {
          if (!env) throw Error('fixture memory mount missing on a save turn');
          record.saved = [];
          for (const [n, words] of plan.saves.entries()) {
            let one;
            for (let tries = 0; tries < 120; tries++) {
              const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + turnSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({text:words, evidence:[{quote:words}], idempotencyKey:'forgetsib-' + n + '-' + String(turn.threadId)}) });
              one = { status: response.status, result: await response.json().catch(() => null) };
              if (one.status !== 409) break;
              await new Promise(resolve => setTimeout(resolve, 250));
            }
            record.saved.push(one);
          }
          plan.saves = undefined;
          fs.writeFileSync(path.join(dir, 'forgetsib-plan.json'), JSON.stringify(plan));
        }
        fs.appendFileSync(path.join(dir, 'forgetsib-driver.jsonl'), JSON.stringify(record) + '\\n');
        return send.call(this, turn, ...rest);
      };
      return instance;
    };
    const file = path.join(dir,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.forgetsib = {driver:'claudeAgent',displayName:'Claude fixture',config:{cli},environment:{FAKE_CLAUDE_TEXT_ONLY:'1',FORGETSIB_HISTORY:path.join(dir,'forgetsib-cli.jsonl'),...${JSON.stringify(environment)}}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  const headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const data = (name: string) => join(fixture.info.dataDir, name);
  const turns = (): DriverTurn[] => lines(data('forgetsib-driver.jsonl'));
  const cli = () => lines(data('forgetsib-cli.jsonl'));
  const plan = (value: Record<string, unknown>) => writeFileSync(data('forgetsib-plan.json'), JSON.stringify(value));
  const store = <T>(work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(data('messages.db'), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=10000'); return work(db); } finally { db.close(); }
  };
  const newRoom = async (name: string) => {
    const created = await api('POST', '/api/bots', { name: `${name} bot`, modelSelection: { instanceId: 'forgetsib', model: 'claude-sonnet-5' } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot;
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
    const room = (await api('POST', '/api/groups', { name, memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string; threadId: string };
    expect(room?.threadId, 'setup: the room with the bot').toBeTruthy();
    return room;
  };
  /** One owner room message, answered: the driver turns and the index of the first CLI dump it made. */
  const say = async (room: { id: string; threadId: string }, text: string) => {
    const idle = async () => { const state = (await api('GET', '/api/bots?messages=0')).body.groups.find((group: any) => group.id === room.id); return !(state?.working || state?.busyBotId); };
    const replies = async () => ((await api('GET', `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[]).filter(m => m.role === 'bot' && m.kind === 'text' && m.actorKind !== 'murage').length;
    const before = { turns: turns().filter(one => !one.prewarm).length, cli: cli().length, replies: await replies() };
    expect((await api('POST', `/api/groups/${room.id}/messages`, { text })).status).toBe(202);
    await expect.poll(replies, { timeout: 150000 }).toBeGreaterThan(before.replies);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
    return { turns: turns().filter(one => !one.prewarm).slice(before.turns), cliFrom: before.cli };
  };
  const forgetRecord = async (id: string) => {
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id })).status, 'setup: the Forget was accepted').toBe(200);
    expect(store(db => db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(id)), 'setup: the Forget committed').toBeDefined();
  };
  return { fixture, api, turns, cli, plan, store, newRoom, say, forgetRecord, close: () => fixture.close() };
}

/** Every driver turn of the next room turn resets the session or carries no cursor, none carries the word, and no CLI turn it made holds
 * the word in its engine context. */
export function expectEngineWithout(next: { turns: DriverTurn[]; cliFrom: number }, all: any[], word: string) {
  expect(next.turns.length, 'setup: the next room turn reached the driver').toBeGreaterThan(0);
  const nextCli = all.map((_, index) => index).filter(index => index >= next.cliFrom);
  expect(nextCli.length, 'setup: the next room turn reached the CLI').toBeGreaterThan(0);
  for (const [n, one] of next.turns.entries()) {
    expect(one.sessionReset === true || one.resumeCursor === null, `dispatch ${n}: the next room turn resets the engine session or carries no resume cursor ${JSON.stringify({ resumeCursor: one.resumeCursor, sessionReset: one.sessionReset })}`).toBe(true);
    expect(`${one.parts.system}\n${one.parts.memoryContext}\n${one.parts.text}`.includes(word), `dispatch ${n}: the forgotten fact reaches the driver`).toBe(false);
  }
  for (const index of nextCli) {
    const context = engineContext(all, index), at = context.indexOf(word);
    expect(at < 0, `CLI turn ${index}: the engine's session still holds the forgotten fact ${at < 0 ? '' : JSON.stringify(context.slice(Math.max(0, at - 200), at + 80))}`).toBe(true);
  }
}
