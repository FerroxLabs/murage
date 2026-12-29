// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (MAIN r343). A chat is deleted; a room's kept reply carries its words, and a room member's engine may still hold them in the native
// session it keeps across turns. The room's next turn starts a fresh session without the words, and so does the owner's own chat with the bot.
// Real server, the kept-session stand-in of memory-off-room-session-api.test.ts (server/testing/fake-keeping-driver.ts), which here
// also repeats a word its session holds. Synthetic text only.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
const NAMES: Record<string, string> = { a: 'QUILL7731', b: 'TERN4410', c: 'HERON5150', d: 'PLOVER6604', e: 'GODWIT8821', g: 'AVOCET3097' };
let fixture: VerificationServer; let headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
type Row = { threadId: string; tag?: string; session?: string; fresh?: boolean; prompt?: string; context?: string[]; reset?: boolean; refused?: boolean; reply?: string };
const rows = (): Row[] => { const file = join(fixture.info.dataDir, 'keep-dump'); return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; };
beforeAll(async () => {
  const swaps: Array<[string, string]> = [
    ['capabilities: { sessionModelSwitch: "unsupported", fencedWrites: true }', 'capabilities: { sessionModelSwitch: "unsupported", fencedWrites: true, memoryMcp: true, agentsMcp: true }'],
    ['session.context.push(turn.text);', 'handedText = [turn.system, JSON.stringify(turn.memoryContext ?? null), turn.text].join("\\n"); session.context.push(handedText);'],
    // an engine that reports its session late: while <data>/late-arm exists, after the prompt was written and once <data>/late-go is there
    ['if (!kept || input.environment.FAKE_KEEP_REPORT_ONCE !== "1") emit({ type: "session.started"', 'const late = existsSync(join(input.environment.FAKE_KEEP_LATE!, "late-arm")), report = () => emit({ type: "session.started"'],
    ['await new Promise(resolve => setTimeout(resolve, 60));', 'if (!late) report(); await new Promise(resolve => setTimeout(resolve, 60));'],
    ['turn.onEngineWrite?.();', `turn.onEngineWrite?.();
      if (late) { const at = (name: string) => join(input.environment.FAKE_KEEP_LATE!, name); rmSync(at("late-arm")); writeFileSync(at("late-waiting"), ""); await waitForFile(at("late-go")); report(); }`],
    ['let writing = false;', 'let writing = false, handedText = "";'],
    ['prompt: turn.text, context: session.context });', 'prompt: handedText, context: session.context, tag: [...String(turn.text).matchAll(/(TEACH|KEEP|NEXT) \\[([\\w.]+)\\]/g)].at(-1)?.[2] });'],
    ['emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: KEPT_REPLY, threadId: turn.threadId, turnId });', `
      const asked = [...String(turn.text).matchAll(/(TEACH|KEEP|NEXT) \\[([\\w.]+)\\]/g)].at(-1) ?? [], word = (${JSON.stringify(NAMES)})[String(asked[2]).split('.')[0]];
      const reply = asked[1] === 'TEACH' ? 'For the bakery stand I would call it **' + word + '**.' : asked[1] === 'KEEP' ? (session.context.join().includes(word) ? 'Earlier I picked ' + word + ' for the bakery stand.' : 'I do not know.') : 'noted';
      note({ threadId: turn.threadId, session: session.id, reply });
      emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: reply, threadId: turn.threadId, turnId });`],
  ];
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-keeping-driver.ts')) return next(url, context);
      let source = fs.readFileSync(new URL(url), 'utf8');
      for (const [from, to] of ${JSON.stringify(swaps)}) { if (source.split(from).length !== 2) throw Error('kept-session stand-in changed: ' + from); source = source.replace(from, () => to); }
      return { format: 'module-typescript', shortCircuit: true, source };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const { makeKeepingDriver } = await import(${JSON.stringify(new URL('./testing/fake-keeping-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeKeepingDriver());
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.keep = { driver: 'fakeKeeping', environment: { FAKE_KEEP_DUMP: path.join(dir, 'keep-dump'), FAKE_KEEP_LATE: dir } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 180000);
afterAll(async () => { await fixture?.close(); });
const memory = async (mode: string) => expect((await api('POST', '/api/memory/action', { action: 'configure', mode })).status).toBe(200);
const makeBot = async (name: string) => {
  const made = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'keep', model: 'keep-1' } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await raiseLevel(api, made.body.bot.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  return { id: made.body.bot.id as string, name };
};
type Bot = { id: string; name: string };
const makeRoom = async (name: string, bot: Bot) => {
  const made = await api('POST', '/api/groups', { name, memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201); return made.body.group as { id: string; threadId: string };
};
const newChat = async (bot: Bot) => (await api('POST', `/api/bots/${bot.id}/tasks`, {})).body.task.threadId as string;
const busy = async () => { const all = (await api('GET', '/api/bots?messages=0')).body; return all.bots.some((one: any) => one.busy) || (all.groups ?? []).some((one: any) => one.working || one.busyBotId); };
const messages = async (threadId: string) => (await api('GET', `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
/** One owner turn to its end; what the engine was handed, and in which session. */
const turn = async (path: string, body: Record<string, unknown>, tag: string) => {
  const sent = await api('POST', path, body); expect(sent.status, `SETUP ${tag} ${JSON.stringify(sent.body).slice(0, 200)}`).toBeLessThan(300);
  await expect.poll(() => rows().some(row => row.tag === tag), { timeout: 45000, interval: 150, message: `SETUP ${tag} reached the engine` }).toBe(true);
  await expect.poll(busy, { timeout: 30000, interval: 150 }).toBe(false);
  const row = rows().filter(one => one.tag === tag).at(-1)!, word = NAMES[tag.split('.')[0]!]!;
  const out = { session: row.session!, fresh: row.fresh === true, inPrompt: row.prompt!.includes(word), inSession: row.context!.join('\n').includes(word) };
  return out;
};
const inDirect = (bot: Bot, threadId: string, tag: string, text: string) => turn(`/api/bots/${bot.id}/messages`, { threadId, text: text.replace('[]', `[${tag}]`) }, tag);
const inRoom = (room: { id: string }, bot: Bot, tag: string, text: string) => turn(`/api/groups/${room.id}/messages`, { text: `@${bot.name} ${text.replace('[]', `[${tag}]`)}` }, tag);
const said = async (threadId: string, w: string) => expect((await messages(threadId)).some(row => row.role === 'bot' && String(row.text ?? '').includes(NAMES[w]!)), 'SETUP the kept reply repeats the words').toBe(true);
const TEACH = 'TEACH [] I need a name for a small bakery stand.', KEEP = 'KEEP [] Remind me of the stand name.', NEXT = 'NEXT [] What else is open?';
type Turn = Awaited<ReturnType<typeof turn>>;
/** SETUP: before the delete the engine really continues one session, and that session holds the words. */
const held = (before: Turn, last: Turn) => expect({ kept: last.session === before.session, fresh: last.fresh, inSession: last.inSession }, 'SETUP the kept session holds the words before the delete').toEqual({ kept: true, fresh: false, inSession: true });
const ended = (last: Turn, after: Turn) => expect({ sameSession: after.session === last.session, fresh: after.fresh, inPrompt: after.inPrompt, inSession: after.inSession }, 'after the delete the chat starts a fresh session without the words').toEqual({ sameSession: false, fresh: true, inPrompt: false, inSession: false });

it('memory off, owner room, the words of a direct chat; the session began after the kept reply', async () => {
  await memory('active');
  const bot = await makeBot('Alder'), room = await makeRoom('Desk A', bot), gone = await newChat(bot), spare = await newChat(bot);
  await inDirect(bot, gone, 'a.teach', TEACH);
  const made = await inRoom(room, bot, 'a.keep', KEEP); await said(room.threadId, 'a');
  await memory('off');
  const one = await inRoom(room, bot, 'a.off1', NEXT), two = await inRoom(room, bot, 'a.off2', NEXT); held(one, two);
  expect({ sameSession: one.session === made.session, fresh: one.fresh, inPrompt: one.inPrompt }, 'SETUP this session began after the kept reply, and its first prompt replayed it').toEqual({ sameSession: false, fresh: true, inPrompt: true });
  // CONTROL: deleting a chat the room never used keeps the session
  expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${spare}`)).status).toBeLessThan(300);
  const control = await inRoom(room, bot, 'a.control', NEXT); held(two, control);
  expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${gone}`)).status).toBeLessThan(300);
  const after = await inRoom(room, bot, 'a.after', NEXT);
  ended(control, after);
}, 300000);
it('memory on, owner room, the words of a direct chat', async () => {
  await memory('active');
  const bot = await makeBot('Cedar'), room = await makeRoom('Desk C', bot), gone = await newChat(bot);
  await inDirect(bot, gone, 'c.teach', TEACH);
  await inRoom(room, bot, 'c.keep', KEEP); await said(room.threadId, 'c');
  const two = await inRoom(room, bot, 'c.on2', NEXT); expect(two.inSession, 'SETUP the session holds the words before the delete').toBe(true);
  expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${gone}`)).status).toBeLessThan(300);
  const after = await inRoom(room, bot, 'c.after', NEXT);
  ended(two, after);
}, 300000);
it('memory off, the owner\'s direct chat with the bot starts a fresh session without the words', async () => {
  await memory('active');
  const bot = await makeBot('Dogwood'), gone = await newChat(bot), kept = await newChat(bot);
  await inDirect(bot, gone, 'd.teach', TEACH);
  await inDirect(bot, kept, 'd.keep', KEEP); await said(kept, 'd');
  await memory('off');
  const one = await inDirect(bot, kept, 'd.off1', NEXT), two = await inDirect(bot, kept, 'd.off2', NEXT); held(one, two);
  expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${gone}`)).status).toBeLessThan(300);
  const after = await inDirect(bot, kept, 'd.after', NEXT);
  ended(two, after);
}, 300000);
it('memory off, owner room, an engine that reports its first session only after the delete', async () => {
  await memory('active');
  const bot = await makeBot('Elder'), room = await makeRoom('Desk E', bot), gone = await newChat(bot), at = (name: string) => join(fixture.info.dataDir, name);
  await inDirect(bot, gone, 'e.teach', TEACH);
  await inRoom(room, bot, 'e.keep', KEEP); await said(room.threadId, 'e');
  await memory('off');
  writeFileSync(at('late-arm'), '');
  const running = inRoom(room, bot, 'e.off1', NEXT);
  await expect.poll(() => existsSync(at('late-waiting')), { timeout: 45000, interval: 100, message: 'SETUP the turn runs, its session is not reported yet' }).toBe(true);
  expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${gone}`)).status).toBeLessThan(300);
  writeFileSync(at('late-go'), '');
  const last = await running;
  expect({ fresh: last.fresh, inSession: last.inSession }, 'SETUP the late session holds the words').toEqual({ fresh: true, inSession: true });
  const after = await inRoom(room, bot, 'e.after', NEXT);
  ended(last, after);
}, 300000);
/** The row that says a chat belongs to a linked person (human-principals.ts bindHumanThread), written straight into the file: the owner cannot
 * send into such a chat, so the turns around the delete run as the owner's and only the delete itself sees the person's chat. */
const personsChat = (threadId: string, on: boolean) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); db.exec('PRAGMA busy_timeout=10000');
  try {
    if (!on) return db.prepare("DELETE FROM memory_scope_bindings WHERE id=?").run('human-thread:' + threadId).changes;
    return db.prepare("INSERT INTO memory_scope_bindings SELECT ?,min(id),'human-thread',?,1,'granted',? FROM memory_scopes").run('human-thread:' + threadId, threadId, JSON.stringify({ personId: 'guest', bindingId: 'b-guest', revision: 1 })).changes;
  } finally { db.close(); }
};
it('a bot\'s chat with a person who is not the owner; the session began after the kept reply', async () => {
  await memory('active');
  const bot = await makeBot('Ginkgo'), gone = await newChat(bot), kept = await newChat(bot);
  await inDirect(bot, gone, 'g.teach', TEACH);
  await inDirect(bot, kept, 'g.keep', KEEP); await said(kept, 'g');
  await memory('off');
  const one = await inDirect(bot, kept, 'g.off1', NEXT), two = await inDirect(bot, kept, 'g.off2', NEXT); held(one, two);
  expect(one.fresh, 'SETUP this session began after the kept reply').toBe(true);
  expect(personsChat(kept, true), 'SETUP the chat is a person\'s').toBe(1);
  expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${gone}`)).status).toBeLessThan(300);
  expect(personsChat(kept, false)).toBe(1);
  const after = await inDirect(bot, kept, 'g.after', NEXT);
  ended(two, after);
}, 300000);
