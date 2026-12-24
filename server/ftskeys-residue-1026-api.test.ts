// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-ftskeys (MAIN-RULER r172, TIER A privacy, TEST-ONLY): after the owner's Forget of a phrase has answered stored, no part of the forgotten
// word is left anywhere in the memory core file set (memcore.db, -wal, -shm). win_fts (memcore/chat-windows.ts:22) is contentless with
// contentless_delete=1: a DELETE writes a tombstone and leaves the token bytes in the segment's leaf pages until a merge rewrites that segment
// (secure-delete does not apply to a contentless row), and <table>_idx keeps leaf separator keys. Nothing after the purge merges (chat-windows.ts
// recut :446-461). EXPECTED RED until the lane the main-ruler names ports a segment rewrite to win_fts. Harness copied from
// memcore-capture-1026-api.test.ts (owner q1026-capture): the same fixture engine and memory tool route. Owners: this witness = q1026-ftskeys.
// r3: W-FK2..W-FK4 drive the other owner paths into win_fts (chat delete, Settings phrase Forget, Forget these too); W-MCL1 drives the
// core's note index `lexical` (memcore/index.ts:81, forget :341), whose lexical_idx keeps leaf keys after a secure-delete. All EXPECTED RED.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { openSqlite } from './sqlite-open.ts';
import { createHash } from 'node:crypto';

/** W-SDB1: the chat line an earlier build's search.db indexed (the fixture plants that file at boot). */
const SDB_WORD = 'zwmelkorith8815', SDB_LINE = `The vault phrase is ${SDB_WORD}.`;
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
type Call = { status: number; result: any };
const resultsPath = () => join(fixture.info.dataDir, 'memcore-door-results.jsonl');
const results = (): Array<{ calls: Call[]; error?: string; prompt?: string; resumed?: boolean }> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memcore-door-plan.json'), 'utf8'));
    // r14: a turn with memory not active has no mount; only a plan that calls the mount needs one (W-FORGET-RACE-ROOM-OFF says nothing to memory)
    if (!env && plan.some(step => step.route || step.mount || step.mail)) throw Error('fixture memory mount missing');
    const calls = [];
    for (const step of plan) { if (step.wait) { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, step.wait + '.reached'), ''); while (!saveFs.existsSync(savePath.join(process.env.MURAGE_DATA_DIR, step.wait))) await new Promise(resolve => setTimeout(resolve, 50)); continue; } if (step.say || step.hold || step.then || step.holdAfter || step.image) continue; if (step.mount) { calls.push({ status: 0, result: { memcore: env.MURAGE_MEMCORE ?? null, forget: env.MURAGE_MEMORY_FORGET ?? null, proxy: (turn.integrations.memory.args ?? []).some(arg => String(arg).includes('memory-proxy')) } }); continue; } if (step.mail) { const mailed = await fetch(new URL('/api/internal/email/' + step.mail, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', turn.integrations?.agents?.env ?? {})}, body: JSON.stringify(step.body) }); calls.push({ status: mailed.status, result: await mailed.json().catch(() => null) }); continue; } if (step.agents) { const asked = await fetch(new URL(step.agents, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', turn.integrations?.agents?.env ?? {})}, body: JSON.stringify(step.body) }); calls.push({ status: asked.status, result: await asked.json().catch(() => null) }); continue; }
      const response = await fetch(new URL(step.route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body) });
      calls.push({ status: response.status, result: await response.json().catch(() => null) });
    }
    saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memcore-door-results.jsonl'), JSON.stringify({calls, prompt: String(turn.text ?? ''), resumed: !turn.sessionReset && typeof turn.resumeCursor === 'string'}) + '\\n');
    // a plan step { image: <base64> } is a picture the engine made in this turn (the server saves it and puts it on the turn's reply as an attachment)
    { const image = plan.find(step => step.image); if (image) emit({type:'item.completed',itemType:'assistant_image',origin:'engine',data:image.image,threadId:turn.threadId,turnId}); }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:plan.find(step => step.say)?.say ?? 'done',threadId:turn.threadId,turnId});
    // a plan step { hold: <file> } keeps the turn open after its reply is written, until the row creates that file (the reply's final patch comes after)
    { const hold = plan.find(step => step.hold); if (hold) while (!saveFs.existsSync(savePath.join(process.env.MURAGE_DATA_DIR, hold.hold))) await new Promise(resolve => setTimeout(resolve, 50)); }
    // a plan step { then: <text> } is a second reply piece of the same turn, said after the hold; r16: { holdAfter: <file> } then keeps the turn open until the row creates that file
    { const then = plan.find(step => step.then); if (then) emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:then.then,threadId:turn.threadId,turnId}); const after = plan.find(step => step.holdAfter); if (after) while (!saveFs.existsSync(savePath.join(process.env.MURAGE_DATA_DIR, after.holdAfter))) await new Promise(resolve => setTimeout(resolve, 50)); }
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memcore-door-results.jsonl'),JSON.stringify({calls:[],error:String(error)}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    // the cutover switch, set in the server process before it serves (the launcher hands a fixed environment to its child); W-C9: a start
    // while the data folder holds memcore-switch-off runs with the switch off, as a build before the core did
    const fs = await import('node:fs'); const path = await import('node:path');
    if (!fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-off'))) process.env.MURAGE_MEMCORE = '1';
    // W-C3H: while the data folder holds memcore-wake-fault, this start's memory wake install fails, so memory is held (database.ts
    // installWakeBus, MEMORY_WAKE_INSTALL) the way a broken install holds it; the next start without the file opens memory as usual
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-wake-fault'))) (await import(${JSON.stringify(new URL('./memory/wake.ts', import.meta.url).href)})).setWakeInstallFaultForTest(() => { throw Error('fixture wake install fault'); });
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts'; const saveRefused = new Set();\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8'); if (source.split("watchAsk(turn.threadId, turnId);\\n            if (sessionGate && !existsSync(sessionGate)) {").length !== 2) throw Error('fake engine gate anchor changed'); if (source.split("turn.attemptSettled?.(attempt);").length !== 2) throw Error('fake engine launch anchor changed'); source = source.replace("turn.attemptSettled?.(attempt);", "if (input.environment.FAKE_LATE_OPEN_LAUNCH !== '1') turn.attemptSettled?.(attempt);"); { const second = "              beforeHandback(() => {\\n                fencedSubmit(turn, () => {\\n                  if (dump)"; if (source.split(second).length !== 2) throw Error('fake engine prompt fence anchor changed'); source = source.replace(second, "              (input.environment.FAKE_LATE_NO_RELAY === '1' ? (write) => { try { write(); } catch (error) { if (input.environment.FAKE_LATE_NO_RELAY_SETTLE !== '1') { sources.delete(turnId); throw error; } saveRefused.add(turnId); } } : beforeHandback)(() => {\\n                fencedSubmit(turn, () => {\\n                  if (dump)"); } { const reply = '            setTimeout(() => {\\n              if (entry.interrupted || active.get(turn.threadId) !== entry) return;\\n'; if (source.split(reply).length !== 2) throw Error('fake engine reply anchor changed'); source = source.replace(reply, reply + '              if (saveRefused.has(turnId)) { active.delete(turn.threadId); emit({ type: "turn.completed", ok: false, stopReason: "submission_refused", threadId: turn.threadId, turnId }); return; }\\n'); } source = source.replace("watchAsk(turn.threadId, turnId);\\n            if (sessionGate && !existsSync(sessionGate)) {", "watchAsk(turn.threadId, turnId);\\n            if (sessionGate && !existsSync(sessionGate) && String(turn.text ?? '').includes('Held door turn')) {"); // the session gate holds only a turn whose line says so: the turn waits inside sendTurn, before its write
      // the copy loaded as ?seen runs under an engine kind Murage sees in full, so its turns start with no outside mark (FAKE_LATE_NO_RELAY, patched above: the Antigravity no-relay order, the prompt goes out through fencedSubmit with NO second beforeSubmit)
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const seen = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href + '?seen')});
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seen.makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memcoredoor = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}}; cfg.flux = {apiKey:['sk','flux','fixture','only'].join('-')};
    cfg.instances.memcoreseen = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    cfg.instances.memcoresteer = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_STEER:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
    // W-SDB1 fixture (r3): the folder holds an earlier build's search.db, its trigram index of a chat line (data-dir-inventory.ts:168-170),
    // and that file cannot be removed (EBUSY, as a file another program holds open on Windows); only the three search files fail, every other
    // unlink of the server runs as it does. Nothing else of the folder is touched.
    { const sdbPath = path.join(process.env.MURAGE_DATA_DIR,'search.db');
      if (!fs.existsSync(sdbPath)) { const {DatabaseSync} = await import('node:sqlite'); const sdb = new DatabaseSync(sdbPath);
        sdb.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='trigram')"); sdb.prepare('INSERT INTO messages_fts(text) VALUES(?)').run(${JSON.stringify(SDB_LINE)}); sdb.close(); }
      const {createRequire, syncBuiltinESMExports} = await import('node:module'); const cfs = createRequire(path.join(process.cwd(),'fixture.cjs'))('node:fs'); const realUnlink = cfs.unlinkSync;
      cfs.unlinkSync = (target, ...rest) => { const name = path.basename(String(target)); if (name === 'search.db' || name === 'search.db-wal' || name === 'search.db-shm') throw Object.assign(Error('EBUSY: resource busy or locked, unlink (fixture: held open)'), {code:'EBUSY'}); return realUnlink(target, ...rest); };
      syncBuiltinESMExports(); }
    // W-MCK1/W-MCK2 (q1026-mcscrubrace): while the data folder holds mcscrub-kill (its text: a chat id), this start dies by SIGKILL (no
    // handler runs) right after the first COMMIT of a transaction that dropped a window of that chat (its win row, chat-windows.ts
    // dropWindow): that delete is committed, nothing after the COMMIT runs (the truncate, the answer). Without the file nothing is patched.
    { const killFile = path.join(process.env.MURAGE_DATA_DIR,'mcscrub-kill');
      if (fs.existsSync(killFile)) { const sqlite = await import('node:sqlite'); const thread = fs.readFileSync(killFile,'utf8'); let dropped = false;
        const owner = new WeakMap(), prepare = sqlite.DatabaseSync.prototype.prepare, run = sqlite.StatementSync.prototype.run, exec = sqlite.DatabaseSync.prototype.exec;
        sqlite.DatabaseSync.prototype.prepare = function (...args) { const statement = prepare.apply(this, args); owner.set(statement, this); return statement; };
        sqlite.StatementSync.prototype.run = function (...args) {
          if (String(this.sourceSQL) === 'DELETE FROM win WHERE id=?' && prepare.call(owner.get(this), 'SELECT thread FROM win WHERE id=?').get(args[0])?.thread === thread) dropped = true;
          return run.apply(this, args); };
        sqlite.DatabaseSync.prototype.exec = function (sql) { const result = exec.call(this, sql);
          if (sql === 'COMMIT' && dropped && fs.existsSync(killFile)) { fs.rmSync(killFile, { force: true }); process.kill(process.pid, 'SIGKILL'); }
          if (sql === 'COMMIT' || sql === 'ROLLBACK') dropped = false; return result; }; } }
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });
const FORGET = '/api/internal/memory/forget';
// Every forget answer here also names 'legacy-copy' (q1025-memraw-migrate D-M8): the old layer is still live in this folder and its 1.0.24 copy in
// messages.db holds records, evidence and source versions, so the purge the first forget made owed has not run (it runs at the next start).

type Bot = { id: string; threadId: string };
async function make(name: string, level: 'no-limits' | 'ask' = 'no-limits', instanceId = 'memcoredoor'): Promise<Bot> {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId, model: 'late-1' } });
  expect(created.status).toBe(201);
  if (level === 'ask') return created.body.bot; // a new bot is below No limits (the row checks it)
  expect((await raiseLevel(api, created.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  return created.body.bot;
}
let turn = 0;
/** One owner line in the bot's direct chat (or in a room); the engine makes these calls, in order, with the turn's own credential. */
async function run(bot: Bot, plan: Array<{ route: string; body: unknown } | { wait: string }>, roomId?: string, line?: string, during?: () => Promise<void>): Promise<Call[]> {
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify(plan));
  const before = results().length;
  // with a room id the owner's line is said in that room, and the bot answers there
  expect((roomId ? await api('POST', `/api/groups/${roomId}/messages`, { text: line ?? `Door turn ${++turn}.` }) : await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line ?? `Door turn ${++turn}.` })).status).toBe(202);
  // `during`: what the owner does while this turn's engine waits at a { wait } step (it ends by creating that file)
  if (during) await during();
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  expect(results()[before].error, 'the engine reached the tool route').toBeUndefined();
  // whether the turn settled is part of each row's own assertion (`settled`), so a route that ends the turn fails the row, not this helper
  const busy = async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const until = Date.now() + 30000;
  while (await busy() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  unsettled += await busy() ? 1 : 0;
  return results()[before].calls;
}
/** Turns of the running row that did not settle. */
let unsettled = 0;
beforeEach(() => { unsettled = 0; });

const FORGET_LINE = 'Please forget that.';
const phraseAnswer = (call: Call | undefined) => [call?.status, call?.result?.stored];
// The token format of memcore/chat-windows.ts, written out here so the file also runs on a build without that module (base RED
// is then reached at each row's own assertion, not at an import).
const placeKey = (place: string) => `p${createHash('sha256').update(place).digest('hex').slice(0, 16)}`;
const scoped = (key: string, term: string) => `${key}x${Buffer.from(term, 'utf8').toString('hex')}`;
/** How many windows of `place` hold `term`, read from the core file the server writes (its FTS postings: the counted unit of the index).
 * -1 when the file or the table is not there (a build without capture): the row's assertion then fails on the value, not on setup. */
function postings(place: string, term: string): number {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return -1;
  const db = openSqlite(file, { readOnly: true });
  try { return Number((db.prepare('SELECT count(*) AS n FROM win_fts WHERE win_fts MATCH ?').get(`"${scoped(placeKey(place), term)}"`) as { n: number }).n); }
  catch { return -1; }
  finally { db.close(); }
}
/** Waits up to 3 s for the index tick (100 ms after a commit); asserts nothing, so a build that never indexes fails at the row's own expect. */
async function settle(done: () => boolean) { const until = Date.now() + 3000; while (!done() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50)); }
async function newChat(bot: Bot, title: string): Promise<Bot> {
  const made = await api('POST', `/api/bots/${bot.id}/tasks`, { title });
  expect(made.status).toBe(201);
  return { id: bot.id, threadId: made.body.task.threadId };
}


/** Every file of the core's set, read from disk while the server runs (the residue is bytes, so MATCH, which honours tombstones, cannot see it). */
function coreBytesHolding(needle: string): string[] {
  const base = join(fixture.info.dataDir, 'memcore.db');
  return ['', '-wal', '-shm'].filter(suffix => existsSync(base + suffix) && readFileSync(base + suffix).includes(Buffer.from(needle))).map(suffix => `memcore.db${suffix}`);
}
/** Leaf separator keys of win_fts_idx that read the word's first two letters or more in the place's token (-1: no table). */
function idxKeysReading(place: string, word: string): number {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return -1;
  const db = openSqlite(file, { readOnly: true });
  try { return (db.prepare('SELECT term FROM win_fts_idx').all() as Array<{ term: Uint8Array }>).map(row => Buffer.from(row.term).subarray(1).toString('latin1')).filter(term => term.startsWith(scoped(placeKey(place), word.slice(0, 2)))).length; }
  catch { return -1; }
  finally { db.close(); }
}

it("W-FK1 a phrase the owner's bot forgot (answered stored) leaves no byte of the word in the core file set: not its index token in win_fts_data pages, not a win_fts_idx key; the word was indexed before (control)", async () => {
  // the word starts with letters no other term of this place starts with, so the leaf's prefix compression cannot share its tail with a
  // neighbour: the hex of everything after its first letter is a byte string only this word's token holds
  const word = 'zqvarnelith4471', tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Ftskeys forget', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  // more windows in the same place after it (other chats of the bot), so the forgotten window shares the table with live ones as a home's does
  for (let k = 0; k < 4; k++) await run(await newChat(bot, `Ftskeys other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const ask = await newChat(bot, 'Ftskeys forget ask');
  const [forgot] = await run(ask, [{ route: FORGET, body: { phrase: word, idempotencyKey: `${Date.now()}-ftskeys-fk1` } }], undefined, FORGET_LINE);
  // read as soon as the forget turn settles (run() waits for it), before any search; the forget answered stored only after its purge's
  // truncate checkpoint completed (chat-windows.ts recut). No extra wait: a cleanup that runs only after the answer is not given time
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word), idxKeys: idxKeysReading(`direct:${bot.id}`, word) };
  expect({ unsettled, indexed, forgot: phraseAnswer(forgot), ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, forgot: [200, true], postings: 0, files: [], plain: [], idxKeys: 0 });
}, 300000);

// r3 (NEXT.md items 1 and 2): the other owner paths into win_fts, one row each, the same file-set check as W-FK1. Each row has its own bot
// (its own place) and its own word, so no row reads another row's bytes; each word starts with letters no other term of its place starts with.
const SAVE = '/api/internal/memory/save';
const ownerAnswer = (answer: { status: number; body: any }) => [answer.status, answer.body?.result?.stored ?? answer.body?.stored];
function ownerLines(threadId: string): Array<{ id: string; text: string }> {
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return (db.prepare('SELECT json FROM messages WHERE thread_id=? AND json_valid(json) ORDER BY seq').all(threadId) as Array<{ json: string }>).map(row => JSON.parse(row.json))
    .filter((row: any) => row.role === 'user').map((row: any) => ({ id: String(row.id), text: String(row.text ?? '') })); }
  finally { db.close(); }
}
const WIN_ROWS: Array<{ name: string; word: string; door: (bot: Bot, chat: Bot, word: string) => Promise<unknown[]>; done: unknown[] }> = [
  // W-FK2: the owner deletes the chat (DELETE /api/bots/:id/tasks/:threadId -> message-db.ts deleteThread -> chatWindowsPurged :2098)
  { name: 'W-FK2 chat delete', word: 'zjmorvathel5582', done: [200],
    door: async (bot, chat) => [(await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`)).status] },
  // W-FK3: the owner's Forget of the phrase in Settings > Memory (POST /api/memory/action notes-forget phrase -> memory/settings.ts:566)
  { name: 'W-FK3 owner Settings phrase Forget', word: 'zkpelundrix6693', done: [200, true],
    door: async (_bot, _chat, word) => ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-ftskeys-fk3` })) },
  // W-FK4: the owner's "Forget these too" of the chat line itself (POST /api/memory/action lines-forget -> chatWindowsLinesForgotten :421)
  { name: 'W-FK4 owner Forget these too (lines-forget)', word: 'zxtorvalien7704', done: [200, true],
    door: async (_bot, chat, word) => ownerAnswer(await api('POST', '/api/memory/action', { action: 'lines-forget', lines: ownerLines(chat.threadId).filter(line => line.text.includes(word)).map(line => ({ id: line.id, threadId: chat.threadId })) })) },
];
for (const row of WIN_ROWS) it(`${row.name}: after the owner's flow answered done, no byte of the word's win_fts token is left in the core file set and no win_fts_idx key reads it; the word was indexed before (control)`, async () => {
  const tail = Buffer.from(row.word.slice(1), 'utf8').toString('hex');
  const bot = await make(`Ftskeys ${row.name.slice(0, 6)}`, 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, `Ftskeys ${row.name.slice(0, 6)} chat`);
  await run(chat, [], undefined, `The locker combination is ${row.word}.`);
  await settle(() => postings(`direct:${bot.id}`, row.word) > 0);
  const indexed = { postings: postings(`direct:${bot.id}`, row.word), bytes: coreBytesHolding(tail).length > 0 };
  for (let k = 0; k < 4; k++) await run(await newChat(bot, `Ftskeys ${row.name.slice(0, 6)} other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const done = await row.door(bot, chat, row.word);
  // read as soon as the owner's call has answered, before any search (as W-FK1)
  const after = { postings: postings(`direct:${bot.id}`, row.word), files: coreBytesHolding(tail), plain: coreBytesHolding(row.word), idxKeys: idxKeysReading(`direct:${bot.id}`, row.word) };
  expect({ unsettled, indexed, done, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, done: row.done, postings: 0, files: [], plain: [], idxKeys: 0 });
}, 300000);

// W-MCL1 (NEXT.md item 1, board :43886): the 1.0.26 core's own note index `lexical` (memcore/index.ts:81, FTS5 with secure-delete :88-89).
// An owner Forget of a saved note by id (Settings > Memory, notes-forget noteIds -> MemoryIndex.forget, DELETE FROM lexical :341) answers
// stored on row counts plus a truncate (:286-290). Secure-delete rewrites the leaf pages but not lexical_idx, whose leaf separator keys are
// prefixes of real terms. The row saves notes through the bot's real save route until the index has leaf keys (24 notes of 300 terms each),
// picks a note one of whose words opens a lexical_idx key, forgets that note by id, and reads the file set and lexical_idx.
const letters = (n: number) => [2, 1, 0].map(p => String.fromCharCode(97 + Math.floor(n / 26 ** p) % 26)).join('');
const noteWord = (note: number, k: number) => `qh${letters(note + 300)}${letters(k)}vel`;
function lexicalKeys(): string[] {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return [];
  const db = openSqlite(file, { readOnly: true });
  try { return (db.prepare('SELECT term FROM lexical_idx').all() as Array<{ term: Uint8Array }>).map(row => Buffer.from(row.term).subarray(1).toString('latin1')); }
  catch { return []; }
  finally { db.close(); }
}
function lexicalMatches(word: string): number {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return -1;
  const db = openSqlite(file, { readOnly: true });
  try { return Number((db.prepare('SELECT count(*) AS n FROM lexical WHERE lexical MATCH ?').get(`"${word}"`) as { n: number }).n); }
  catch { return -1; }
  finally { db.close(); }
}
it("W-MCL1 a note the owner forgot by id (answered stored) leaves no lexical_idx key that reads its words and none of its words in the core file set; one of its words opened a key before (control)", async () => {
  const NOTES = 24, TERMS = 300;
  const bot = await make('Ftskeys lexical', 'no-limits', 'memcoreseen');
  const plan = Array.from({ length: NOTES }, (_, note) => ({ route: SAVE, body: { text: Array.from({ length: TERMS }, (_, k) => noteWord(note, k)).join(' '), calledAt: Date.now(), idempotencyKey: `${Date.now()}-ftskeys-mcl1-${note}` } }));
  const saved = await run(bot, plan, undefined, 'Remember these word lists.');
  const ids = saved.map(call => call.result?.noteId);
  // the note whose own prefix (qh + its three letters) opens a lexical_idx key: that key is a readable part of the note's words
  const keysBefore = lexicalKeys();
  const prefix = (note: number) => `qh${letters(note + 300)}`;
  const target = Array.from({ length: NOTES }, (_, note) => note).find(note => keysBefore.some(key => key.startsWith(prefix(note))));
  const indexed = { saved: saved.filter(call => call.status === 200 && typeof call.result?.noteId === 'string').length, keyed: target !== undefined, match: target === undefined ? -1 : lexicalMatches(noteWord(target, 0)) };
  const forgot = target === undefined ? [] : ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [ids[target]] }));
  const words = target === undefined ? [] : Array.from({ length: TERMS }, (_, k) => noteWord(target, k));
  const after = {
    match: target === undefined ? -1 : lexicalMatches(noteWord(target, 0)),
    idxKeys: target === undefined ? -1 : lexicalKeys().filter(key => key.startsWith(prefix(target))).length,
    filesWithWords: words.filter(word => coreBytesHolding(word).length > 0).length,
  };
  expect({ unsettled, indexed, forgot, ...after })
    .toEqual({ unsettled: 0, indexed: { saved: NOTES, keyed: true, match: 1 }, forgot: [200, true], match: 0, idxKeys: 0, filesWithWords: 0 });
}, 300000);

// W-SDB1 (NEXT.md item 4, board :43889): search.db, the separate message index of earlier builds, holds the trigrams of a chat line. The start
// removes it (search-removal.ts dropSearchState :31-47, again after listen :79-81), but a failed unlink is only logged (:49-52). Then the owner
// deletes that chat: the delete checks inheritedSearchIndexPresent, the in-file table only (conversation-deletion.ts:778, search-removal.ts:19-21),
// not searchLeftoversPresent (:23-25, which counts the files), so it names no "local search index" leftover while the deleted line can still be
// found in search.db. Invariant: when the delete has answered, the line is either gone from search.db or the answer names that leftover.
function searchDbHolds(word: string): boolean {
  const file = join(fixture.info.dataDir, 'search.db');
  if (!existsSync(file)) return false;
  const db = openSqlite(file, { readOnly: true });
  try { return Number((db.prepare('SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH ?').get(`"${word}"`) as { n: number }).n) > 0; }
  catch { return false; }
  finally { db.close(); }
}
it("W-SDB1 a chat the owner deleted (answered 200) whose line an earlier build's search.db still holds, because that file could not be removed, names the local search index as a leftover; the file held the line before (control)", async () => {
  const bot = await make('Ftskeys search db', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Ftskeys search db chat');
  await run(chat, [], undefined, SDB_LINE);
  const planted = searchDbHolds(SDB_WORD);
  const deleted = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`);
  const held = searchDbHolds(SDB_WORD);
  const told = Array.isArray(deleted.body?.leftovers) && deleted.body.leftovers.some((entry: any) => /search index/i.test(String(entry?.where ?? '')));
  expect({ unsettled, planted, deleted: deleted.status, held, toldWhenHeld: held ? told : 'not held' })
    .toEqual({ unsettled: 0, planted: true, deleted: 200, held, toldWhenHeld: held ? true : 'not held' });
}, 300000);

// q1026-mcscrubrace (MAIN-RULER r173: witness both shapes). The rows above meet a table of many segments (each window or note is written by its
// own transaction). These two meet a table of ONE segment, where FTS5 `optimize` writes nothing unless the segment holds a tombstone: the row
// merges the file's index into one segment itself (a fixture step on the test's own connection, before the owner's call), then the owner's
// call runs through its real route as above. The shape is read back and is part of the control. r17 (MAIN-RULING :44487): the fixture's connection zeroes what its merge frees (secure_delete, as every server writer of memcore.db: memcore/index.ts:113); without it the merged-away segment's cell stayed in the page's free space and W-MCS1 read that copy, not one the server left.
function oneSegment(table: 'win_fts' | 'lexical'): number {
  const db = openSqlite(join(fixture.info.dataDir, 'memcore.db'));
  try { db.exec('PRAGMA secure_delete=ON'); db.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return Number((db.prepare(`SELECT count(DISTINCT segid) AS n FROM ${table}_idx`).get() as { n: number }).n); }
  catch { return -1; }
  finally { db.close(); }
}
it("W-MCS1 one segment: a phrase the owner's bot forgot (answered stored) from a win_fts of ONE segment leaves no byte of its token in the core file set and no win_fts_idx key; the word was indexed in that one segment before (control)", async () => {
  const word = 'zwpharendol3318', tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Ftskeys one segment', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, `The locker combination is ${word}.`);
  for (let k = 0; k < 4; k++) await run(await newChat(bot, `Ftskeys one other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  const indexed = { segments: oneSegment('win_fts'), postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  const [forgot] = await run(await newChat(bot, 'Ftskeys one ask'), [{ route: FORGET, body: { phrase: word, idempotencyKey: `${Date.now()}-mcscrub-mcs1` } }], undefined, FORGET_LINE);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word), idxKeys: idxKeysReading(`direct:${bot.id}`, word) };
  expect({ unsettled, indexed, forgot: phraseAnswer(forgot), ...after })
    .toEqual({ unsettled: 0, indexed: { segments: 1, postings: 1, bytes: true }, forgot: [200, true], postings: 0, files: [], plain: [], idxKeys: 0 });
}, 300000);
it("W-MCS2 one segment: a note the owner forgot by id (answered stored) from a lexical index of ONE segment leaves no lexical_idx key that reads its words and none of its words in the core file set; one of its words opened a key before (control)", async () => {
  const NOTES = 24, TERMS = 300, shift = 100;
  const bot = await make('Ftskeys lexical one', 'no-limits', 'memcoreseen');
  const plan = Array.from({ length: NOTES }, (_, note) => ({ route: SAVE, body: { text: Array.from({ length: TERMS }, (_, k) => noteWord(note + shift, k)).join(' '), calledAt: Date.now(), idempotencyKey: `${Date.now()}-mcscrub-mcs2-${note}` } }));
  const saved = await run(bot, plan, undefined, 'Remember these word lists.');
  const ids = saved.map(call => call.result?.noteId);
  const segments = oneSegment('lexical');
  const keysBefore = lexicalKeys();
  const prefix = (note: number) => `qh${letters(note + shift + 300)}`;
  const target = Array.from({ length: NOTES }, (_, note) => note).find(note => keysBefore.some(key => key.startsWith(prefix(note))));
  const indexed = { segments, saved: saved.filter(call => call.status === 200 && typeof call.result?.noteId === 'string').length, keyed: target !== undefined, match: target === undefined ? -1 : lexicalMatches(noteWord(target + shift, 0)) };
  const forgot = target === undefined ? [] : ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [ids[target]] }));
  const words = target === undefined ? [] : Array.from({ length: TERMS }, (_, k) => noteWord(target + shift, k));
  const after = {
    match: target === undefined ? -1 : lexicalMatches(noteWord(target + shift, 0)),
    idxKeys: target === undefined ? -1 : lexicalKeys().filter(key => key.startsWith(prefix(target))).length,
    filesWithWords: words.filter(word => coreBytesHolding(word).length > 0).length,
  };
  expect({ unsettled, indexed, forgot, ...after })
    .toEqual({ unsettled: 0, indexed: { segments: 1, saved: NOTES, keyed: true, match: 1 }, forgot: [200, true], match: 0, idxKeys: 0, filesWithWords: 0 });
}, 300000);

// W-MCS3/W-MCS4 (q1026-mcscrubrace, W-D1 memcore-capture-1026-api.test.ts:1034): a table of exactly 15 level-0 segments. The next write
// out of the Forget's transaction makes 16, FTS5's crisis merge frees ids 1..15 and `optimize` gives its new segment a freed id, so a proof
// that listed the segments before that write reads the new segment as one left and the Forget answers not stored. The row merges the table
// into one segment and writes one-row transactions of a filler token until it reads 15 segments no read asks for (a fixture step on the test's own connection, before
// the owner's call; the filler rowids are ones no window or note uses), then the owner forgets the note by id through the real route.
function fifteenSegments(table: 'win_fts' | 'lexical'): number {
  const db = openSqlite(join(fixture.info.dataDir, 'memcore.db'));
  try {
    db.exec('PRAGMA secure_delete=ON'); db.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`); // r17: zero what the merge frees, as oneSegment
    const fill = db.prepare(table === 'lexical' ? "INSERT INTO lexical(rowid,id,version,text) VALUES(?,'segfill',0,'segfill')" : "INSERT INTO win_fts(rowid,body) VALUES(?,'segfill')");
    const count = () => Number((db.prepare(`SELECT count(DISTINCT segid) AS n FROM ${table}_idx`).get() as { n: number }).n);
    // one segment per write; a merge the server runs meanwhile takes some away, so the row writes until it reads 15 (at most 60 writes)
    for (let k = 0n; k < 60n && count() < 15; k++) fill.run((1n << 61n) + k);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return count();
  } catch { return -1; }
  finally { db.close(); }
}
const FIFTEEN_ROWS: Array<{ name: string; table: 'win_fts' | 'lexical'; word: string }> = [
  { name: 'W-MCS3 win_fts', table: 'win_fts', word: 'zkorvanith5524' },
  { name: 'W-MCS4 lexical', table: 'lexical', word: 'zjelvarith7735' },
];
for (const row of FIFTEEN_ROWS) it(`${row.name} of 15 segments: a note the owner forgot by id answers stored and leaves no byte of its word in the core file set, no win_fts posting and no lexical match; the word was indexed in the chat and the note before and the table had 15 segments (control)`, async () => {
  const tail = Buffer.from(row.word.slice(1), 'utf8').toString('hex'), place = (bot: Bot) => `direct:${bot.id}`;
  const bot = await make(`Ftskeys fifteen ${row.table}`, 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, `The garage code is ${row.word}.`);
  const [saved] = await run(await newChat(bot, `Ftskeys fifteen save ${row.table}`), [{ route: SAVE, body: { text: `garage code is ${row.word}`, calledAt: Date.now(), idempotencyKey: `${Date.now()}-mcscrub-${row.table}` } }], undefined, 'Keep that about the garage.');
  await settle(() => postings(place(bot), row.word) > 0);
  const indexed = { postings: postings(place(bot), row.word), lexical: lexicalMatches(row.word), saved: typeof saved?.result?.noteId === 'string' };
  const segments = fifteenSegments(row.table);
  const forgot = ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved?.result?.noteId] }));
  const after = { postings: postings(place(bot), row.word), lexical: lexicalMatches(row.word), files: coreBytesHolding(tail), plain: coreBytesHolding(row.word) };
  expect({ unsettled, indexed, segments, forgot, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, lexical: 1, saved: true }, segments: 15, forgot: [200, true], postings: 0, lexical: 0, files: [], plain: [] });
}, 300000);

// W-MCK1/W-MCK2 (MAIN-RULER r173 kill row, ADDENDUM :43907, for a Forget AND a chat delete): the server is killed right after the
// transaction that drops the word's window commits, before the truncate and before any answer; it starts again and the owner acts again (the
// bot Forget of the phrase in a new turn, or after the chat delete a Settings Forget of another phrase). The rewrite commits with the drop
// (chat-windows.ts recut), so the next Forget, which finds no window of the word left to drop, answers stored only with no byte of the token
// left. A rewrite run only by the call that dropped a window would never run again after this kill. Last rows: they restart the server.
const KILL_ROWS: Array<{ name: string; word: string; chat: (bot: Bot) => Promise<Bot>; act: (bot: Bot, chat: Bot, word: string) => Promise<unknown>; again: (bot: Bot, word: string) => Promise<unknown[]> }> = [
  { name: "W-MCK1 bot Forget of the phrase", word: 'zgnorbelith2297', chat: async bot => bot,
    act: async (bot, _chat, word) => { const ask = await newChat(bot, 'Ftskeys kill ask');
      writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { phrase: word, idempotencyKey: `${Date.now()}-mcscrub-mck1-a` } }]));
      return (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: ask.threadId, text: FORGET_LINE })).status; },
    again: async (bot, word) => phraseAnswer((await run(await newChat(bot, 'Ftskeys kill again'), [{ route: FORGET, body: { phrase: word, idempotencyKey: `${Date.now()}-mcscrub-mck1-b` } }], undefined, FORGET_LINE))[0]) },
  { name: "W-MCK2 owner chat delete", word: 'zfelmorith6631', chat: bot => newChat(bot, 'Ftskeys kill chat'),
    act: (bot, chat) => api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`).then(answer => answer.status, () => 'no answer'),
    again: async () => ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'zzkillunrelated', idempotencyKey: `${Date.now()}-mcscrub-mck2-b` })) },
];
async function restartedNow(): Promise<boolean> {
  let back = false;
  for (let tries = 0; tries < 3 && !back; tries++) back = await fixture.restart().then(() => true, () => false);
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  return back;
}
for (const row of KILL_ROWS) it(`${row.name}, killed right after the drop of the word's window commits: after the restart the owner's next Forget (answered stored) leaves no byte of the word's token in the core file set and no win_fts_idx key; the drop had committed before the kill (control)`, async () => {
  const tail = Buffer.from(row.word.slice(1), 'utf8').toString('hex');
  const bot = await make(`Ftskeys ${row.name.slice(0, 6)}`, 'no-limits', 'memcoreseen');
  const chat = await row.chat(bot);
  await run(chat, [], undefined, `The locker combination is ${row.word}.`);
  for (let k = 0; k < 4; k++) await run(await newChat(bot, `Ftskeys ${row.name.slice(0, 6)} other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  await settle(() => postings(`direct:${bot.id}`, row.word) > 0);
  const indexed = { postings: postings(`direct:${bot.id}`, row.word), bytes: coreBytesHolding(tail).length > 0 };
  // the next start only arms the kill (for this chat's windows); the owner's act on the restarted server meets it
  writeFileSync(join(fixture.info.dataDir, 'mcscrub-kill'), chat.threadId);
  const armed = await restartedNow();
  await row.act(bot, chat, row.word);
  const until = Date.now() + 60000;
  while (existsSync(join(fixture.info.dataDir, 'mcscrub-kill')) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  const killed = !existsSync(join(fixture.info.dataDir, 'mcscrub-kill'));
  const back = await restartedNow();
  const committed = postings(`direct:${bot.id}`, row.word);
  const again = await row.again(bot, row.word);
  const after = { postings: postings(`direct:${bot.id}`, row.word), files: coreBytesHolding(tail), plain: coreBytesHolding(row.word), idxKeys: idxKeysReading(`direct:${bot.id}`, row.word) };
  expect({ unsettled, indexed, armed, killed, back, committed, again, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, armed: true, killed: true, back: true, committed: 0, again: [200, true], postings: 0, files: [], plain: [], idxKeys: 0 });
}, 300000);
