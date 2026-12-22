// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-mcscrub (MAIN-RULER r173 :43885 :43886 and its 01:40:36Z addendum, TIER A privacy): KILL AND REPLAY rows for the segment rewrite that
// runs inside the Forget's own transaction (memcore/chat-windows.ts recut and memcore/index.ts MemoryIndex.forget -> rewriteFtsSegments).
// The real server process dies by SIGKILL (no handler runs) at a named point of the owner's call: 'precommit' = just before the transaction's
// COMMIT (the delete and, on the fixed build, the rewrite are written but not committed), 'pretruncate' = just after the COMMIT and before the
// truncate checkpoint, 'prerewrite' = at the segment rewrite (FTS5 optimize) itself: on the fixed build it runs inside the transaction, so this
// kill must leave nothing done (a rewrite moved after the COMMIT would leave the delete committed and its tokens on disk until a replay). The server starts again on the same data folder, the owner's call is made again (the same idempotency key; a chat delete
// is pressed again), and no byte of the forgotten word may be left in memcore.db, -wal or -shm, nor a key of it in win_fts_idx / lexical_idx.
// One row per operation (a Settings phrase Forget, a chat delete, a Settings Forget of a note by id) and kill point. Harness copied from
// ftskeys-residue-1026-api.test.ts (owner q1026-ftskeys), which is copied from memcore-capture-1026-api.test.ts (owner q1026-capture).
// Owners: these rows = q1026-mcscrub.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { openSqlite } from './sqlite-open.ts';
import { createHash } from 'node:crypto';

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
    // q1026-mcscrub kill rows: while the data folder holds mcscrub-kill (its text '<point> <site>'), the process dies by SIGKILL at that point of
    // the named site's next transaction: site 'recut' (chat-windows.ts) or 'MemoryIndex.forget' (memcore/index.ts), found on the call stack
    { const sqlite = await import('node:sqlite'); const killFile = path.join(process.env.MURAGE_DATA_DIR,'mcscrub-kill');
      const due = (point) => { if (!fs.existsSync(killFile)) return false; const [at, site] = fs.readFileSync(killFile,'utf8').split(' ');
        return at === point && String(new Error().stack).includes(site); };
      const die = () => { fs.rmSync(killFile, { force: true }); process.kill(process.pid, 'SIGKILL'); };
      const exec = sqlite.DatabaseSync.prototype.exec, prepare = sqlite.DatabaseSync.prototype.prepare;
      // D-OWED rows: while the data folder holds mcscrub-optimize-fault, the win_fts segment rewrite fails (as a full disk or an I/O error makes it)
      // (empty file: every process; a pid in it: only that process, so the next start runs without the fault)
      const faultFile = path.join(process.env.MURAGE_DATA_DIR,'mcscrub-optimize-fault');
      const faulted = (sql) => sql === "INSERT INTO win_fts(win_fts) VALUES('optimize')" && fs.existsSync(faultFile) && [ '', String(process.pid) ].includes(fs.readFileSync(faultFile,'utf8'));
      // D-OWED-RESTART-BEGIN: while mcscrub-begin-fault holds this process's pid, recut's transaction cannot start (as a busy or broken core makes it);
      // D-OWED-RESTART-OTHER: while it holds 'tick', only a recut run from the tick (the start sweep) cannot start, an owner's chat delete still can
      const beginFile = path.join(process.env.MURAGE_DATA_DIR,'mcscrub-begin-fault');
      const beginFaulted = (sql) => { if (sql !== 'BEGIN IMMEDIATE' || !fs.existsSync(beginFile)) return false; const who = fs.readFileSync(beginFile,'utf8'), stack = String(new Error().stack);
        const hit = stack.includes('recut') && (who === String(process.pid) || (who === 'tick' && /\\btick\\b/.test(stack)));
        if (hit && who === 'tick') fs.appendFileSync(beginFile + '.seen', process.pid + '\\n');
        return hit; };
      // R-REPEAT rows: while the data folder holds mcscrub-lexical-fault, the lexical segment rewrite does nothing, so its proof fails (empty file:
      // every process; a pid in it: only that process)
      const lexFile = path.join(process.env.MURAGE_DATA_DIR,'mcscrub-lexical-fault');
      const lexFaulted = (sql) => sql === "INSERT INTO lexical(lexical) VALUES('optimize')" && fs.existsSync(lexFile) && [ '', String(process.pid) ].includes(fs.readFileSync(lexFile,'utf8'));
      sqlite.DatabaseSync.prototype.exec = function (sql) { if ((sql === 'COMMIT' && due('precommit')) || (String(sql).endsWith("VALUES('optimize')") && due('prerewrite'))) die(); if (lexFaulted(sql)) return undefined; if (faulted(sql)) throw Error('fixture optimize fault'); if (beginFaulted(sql)) throw Error('fixture begin fault'); return exec.call(this, sql); };
      sqlite.DatabaseSync.prototype.prepare = function (sql, ...rest) { if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)' && due('pretruncate')) die(); return prepare.call(this, sql, ...rest); }; }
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
  ` });
  await proveOwner();
}, 120000);
async function proveOwner() {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}

afterAll(async () => { await fixture?.close(); });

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


const ownerAnswer = (answer: { status: number; body: any }) => [answer.status, answer.body?.result?.stored ?? answer.body?.stored];
/** The owner's call made with the kill armed: the server process dies by SIGKILL at `at` inside `site`, so the call gets no answer; the server then
 * starts again on the same data folder. `died` is true only when the hook fired (it removes its file as it fires) and the call got no answer. */
async function killedDuring(at: typeof KILL_POINTS[number], site: string, call: () => Promise<unknown>): Promise<boolean> {
  const file = join(fixture.info.dataDir, 'mcscrub-kill');
  writeFileSync(file, `${at} ${site}`);
  const pid = fixture.info.pid;
  let answered = true;
  try { await call(); } catch { answered = false; }
  const gone = !existsSync(file);
  const until = Date.now() + 10000;
  while (Date.now() < until) { try { process.kill(pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 50)); }
  // a kill that never fired is disarmed before the start, so it cannot kill the next server instead (`died` stays false and the row is RED)
  rmSync(file, { force: true });
  await fixture.restart(); await proveOwner();
  return gone && !answered;
}
/** Segments of an FTS5 table of the core (every segment has at least one row in <table>_idx); -1 when the table is not there. */
function segments(table: 'win_fts' | 'lexical'): number {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return -1;
  const db = openSqlite(file, { readOnly: true });
  try { return Number((db.prepare(`SELECT count(DISTINCT segid) AS n FROM ${table}_idx`).get() as { n: number }).n); }
  catch { return -1; }
  finally { db.close(); }
}
// SHAPE row (MAIN-RULER r173: the one-segment and the many-segment shape). This one runs first, on the fresh data folder, so the table holds ONE
// segment when the owner forgets (control `segments: 1`); the kill rows below run with many. One segment is the case a merge of "every segment"
// could skip: FTS5 optimize must still rewrite a lone segment that holds the tombstone (win_fts), and the rev 4 seed gives lexical a second input.
it("S1-WIN one segment: a Settings phrase Forget of a word in the only win_fts segment answers stored and leaves no byte of its token in the core file set", async () => {
  const word = 'zqsolumbrin3391';
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Mcscrub one segment', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0, segments: segments('win_fts') };
  const done = ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-mcscrub-s1win` }));
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word), idxKeys: idxKeysReading(`direct:${bot.id}`, word) };
  expect({ unsettled, indexed, done, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true, segments: 1 }, done: [200, true], postings: 0, files: [], plain: [], idxKeys: 0 });
}, 300000);
const KILL_POINTS = ['precommit', 'pretruncate', 'prerewrite'] as const;
// win_fts: the Settings phrase Forget (POST /api/memory/action notes-forget phrase -> memory/settings.ts -> chatWindowsRepurged -> recut) and the
// chat delete (DELETE /api/bots/:id/tasks/:threadId -> message-db.ts -> chatWindowsPurged -> recut); each made again after the start, as the owner
// whose call got no answer does (the same idempotency key)
const KILL_WIN: Array<{ name: string; word: string; door: (bot: Bot, chat: Bot, word: string, key: string) => Promise<unknown[]>; again: unknown[] }> = [
  { name: 'K-WIN-FORGET Settings phrase Forget', word: 'zqvantorel4417', again: [200, true],
    door: async (_bot, _chat, word, key) => ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: key })) },
  // the kill rolls the chat delete back with its messages.db transaction (the rewrite runs inside it), so the chat is there and the press again deletes it
  { name: 'K-WIN-DELETE chat delete', word: 'zqborimuth5528', again: [200],
    door: async (bot, chat) => [(await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`)).status] },
];
for (const row of KILL_WIN) for (const at of KILL_POINTS) it(`${row.name} killed ${at} in recut: after the start and the owner's call made again, no byte of the word's win_fts token is left in the core file set and no win_fts_idx key reads it`, async () => {
  const word = `${row.word}${'abc'[KILL_POINTS.indexOf(at)]}`;
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make(`Mcscrub ${row.name.slice(0, 12)} ${at}`, 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, `Mcscrub ${at} chat`);
  await run(chat, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  for (let k = 0; k < 4; k++) await run(await newChat(bot, `Mcscrub ${at} other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const key = `${Date.now()}-mcscrub-${at}`;
  const died = await killedDuring(at, 'recut', () => row.door(bot, chat, word, key));
  const again = await row.door(bot, chat, word, key);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word), idxKeys: idxKeysReading(`direct:${bot.id}`, word) };
  expect({ unsettled, indexed, died, again, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, died: true, again: row.again, postings: 0, files: [], plain: [], idxKeys: 0 });
}, 300000);

// lexical: the Settings Forget of a saved note by id (notes-forget noteIds -> MemoryIndex.forget), killed in MemoryIndex.forget, made again
const SAVE = '/api/internal/memory/save';
const letters = (n: number) => [2, 1, 0].map(p => String.fromCharCode(97 + Math.floor(n / 26 ** p) % 26)).join('');
function lexicalKeys(): string[] {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return [];
  const db = openSqlite(file, { readOnly: true });
  try { return (db.prepare('SELECT term FROM lexical_idx').all() as Array<{ term: Uint8Array }>).map(row => Buffer.from(row.term).subarray(1).toString('latin1')); }
  catch { return []; }
  finally { db.close(); }
}
for (const [n, at] of KILL_POINTS.entries()) it(`K-MCL note Forget by id killed ${at} in MemoryIndex.forget: after the start and the Forget made again, no lexical_idx key reads the note's words and none of its words is in the core file set`, async () => {
  const NOTES = 24, TERMS = 300;
  const noteWord = (note: number, k: number) => `qk${letters(note + 300 + n * 1000)}${letters(k)}vel`;
  const prefix = (note: number) => `qk${letters(note + 300 + n * 1000)}`;
  const bot = await make(`Mcscrub lexical ${at}`, 'no-limits', 'memcoreseen');
  const plan = Array.from({ length: NOTES }, (_, note) => ({ route: SAVE, body: { text: Array.from({ length: TERMS }, (_, k) => noteWord(note, k)).join(' '), calledAt: Date.now(), idempotencyKey: `${Date.now()}-mcscrub-mcl-${at}-${note}` } }));
  const saved = await run(bot, plan, undefined, 'Remember these word lists.');
  const ids = saved.map(call => call.result?.noteId);
  const keysBefore = lexicalKeys();
  const target = Array.from({ length: NOTES }, (_, note) => note).find(note => keysBefore.some(key => key.startsWith(prefix(note))));
  const indexed = { saved: saved.filter(call => call.status === 200 && typeof call.result?.noteId === 'string').length, keyed: target !== undefined };
  const forget = async () => target === undefined ? [] : ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [ids[target]] }));
  const died = target !== undefined && await killedDuring(at, 'MemoryIndex.forget', forget);
  // made again as the owner's Try again does: while the start's own pass for the killed call still runs, the answer is "not proven stored" (fail
  // closed), so the call is repeated until it answers stored, at most 30 s; the file set is read after that answer
  let again = await forget();
  for (const until = Date.now() + 30000; again[1] !== true && Date.now() < until;) { await new Promise(resolve => setTimeout(resolve, 500)); again = await forget(); }
  const words = target === undefined ? [] : Array.from({ length: TERMS }, (_, k) => noteWord(target, k));
  const after = { idxKeys: target === undefined ? -1 : lexicalKeys().filter(key => key.startsWith(prefix(target))).length, filesWithWords: words.filter(word => coreBytesHolding(word).length > 0).length };
  expect({ unsettled, indexed, died, again, ...after })
    .toEqual({ unsettled: 0, indexed: { saved: NOTES, keyed: true }, died: true, again: [200, true], idxKeys: 0, filesWithWords: 0 });
}, 300000);

// OWED rows (Astra 51dc8e9857 High): a chat delete whose core purge did not finish (DELETE /api/bots/:id/tasks/:threadId -> message-db.ts
// chatWindowsPurged -> recut: the segment rewrite failed, or a reader held memcore.db so the truncate was busy) never answers clean while the
// word's token may still be in the core file set: the answer names the local memory leftover ("Murage retries automatically",
// conversation-deletion.ts), and once the fault is gone the next tick's retry takes the token out of every file. The control row deletes with
// nothing in the way and gets no such leftover, so the line is not always there.
const MEMORY_LEFT = { what: 'Removed; finishing cleanup', where: 'local memory; Murage retries automatically' };
const OWED: Array<{ name: string; word: string; owed: boolean; hold: () => () => void }> = [
  { name: 'D-OWED-REWRITE segment rewrite fails', word: 'zqmeltarovy6631', owed: true, hold: () => {
    const file = join(fixture.info.dataDir, 'mcscrub-optimize-fault');
    writeFileSync(file, '');
    return () => rmSync(file, { force: true });
  } },
  { name: 'D-OWED-BUSY a reader holds the core file', word: 'zqpendrovail7742', owed: true, hold: () => {
    const db = openSqlite(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
    db.exec('BEGIN'); db.prepare('SELECT count(*) AS n FROM win').get();
    return () => { db.exec('COMMIT'); db.close(); };
  } },
  { name: 'D-CLEAN control', word: 'zqsorbinatel8853', owed: false, hold: () => () => {} },
];
for (const row of OWED) it(`${row.name}: the chat delete ${row.owed ? 'answers with the local memory leftover while the purge is owed, then the retry takes the token out of the core file set' : 'answers with no local memory leftover and the token is out of the core file set'}`, async () => {
  const word = row.word;
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make(`Mcscrub ${row.name.slice(0, 14)}`, 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, `Mcscrub ${row.name.slice(0, 14)} chat`);
  await run(chat, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  for (let k = 0; k < 2; k++) await run(await newChat(bot, `Mcscrub owed other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  const release = row.hold();
  let answer: { status: number; body: any };
  try { answer = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`); } finally { release(); }
  const told = { status: answer.status, memory: (answer.body?.leftovers ?? []).some((item: any) => item?.what === MEMORY_LEFT.what && item?.where === MEMORY_LEFT.where) };
  await settle(() => coreBytesHolding(tail).length === 0 && coreBytesHolding(word).length === 0);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word) };
  expect({ unsettled, indexed, told, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, told: { status: 200, memory: row.owed }, postings: 0, files: [], plain: [] });
}, 300000);

// RESTART row (Astra e4f1096aae High): the purge a chat delete still owed when the server stopped (the rewrite failed in that process) is
// finished by the next start with no call from the owner: owedPurge does not survive the stop, the tombstone in win_fts_data does
// (memory/routes.ts memcoreOpenAtStart -> chatWindowsSweepAtStart -> the first tick's recut).
it('D-OWED-RESTART: a chat delete whose rewrite failed answers with the local memory leftover, and after a restart the token leaves the core file set with no call from the owner', async () => {
  const word = 'zqlumarvesto9174';
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Mcscrub D-OWED-RESTART', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Mcscrub D-OWED-RESTART chat');
  await run(chat, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  for (let k = 0; k < 2; k++) await run(await newChat(bot, `Mcscrub restart other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  const fault = join(fixture.info.dataDir, 'mcscrub-optimize-fault');
  writeFileSync(fault, String(fixture.info.pid));
  let answer: { status: number; body: any };
  try {
    answer = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`);
    await fixture.restart(); await proveOwner();
  } finally { rmSync(fault, { force: true }); }
  const told = { status: answer.status, memory: (answer.body?.leftovers ?? []).some((item: any) => item?.what === MEMORY_LEFT.what && item?.where === MEMORY_LEFT.where) };
  await settle(() => coreBytesHolding(tail).length === 0 && coreBytesHolding(word).length === 0);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word) };
  expect({ unsettled, indexed, told, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, told: { status: 200, memory: true }, postings: 0, files: [], plain: [] });
}, 300000);
// the same, when the purge's transaction never started: nothing was dropped, so no tombstone is left; the deleted chat's windows are the mark
it('D-OWED-RESTART-BEGIN: a chat delete whose purge could not start answers with the local memory leftover, and after a restart the token leaves the core file set with no call from the owner', async () => {
  const word = 'zqtorvanelis5286';
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Mcscrub D-OWED-RESTART-BEGIN', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Mcscrub D-OWED-RESTART-BEGIN chat');
  await run(chat, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  for (let k = 0; k < 2; k++) await run(await newChat(bot, `Mcscrub restart other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  const fault = join(fixture.info.dataDir, 'mcscrub-begin-fault');
  writeFileSync(fault, String(fixture.info.pid));
  let answer: { status: number; body: any };
  try {
    answer = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`);
    await fixture.restart(); await proveOwner();
  } finally { rmSync(fault, { force: true }); }
  const told = { status: answer.status, memory: (answer.body?.leftovers ?? []).some((item: any) => item?.what === MEMORY_LEFT.what && item?.where === MEMORY_LEFT.where) };
  await settle(() => coreBytesHolding(tail).length === 0 && coreBytesHolding(word).length === 0);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word) };
  expect({ unsettled, indexed, told, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, told: { status: 200, memory: true }, postings: 0, files: [], plain: [] });
}, 300000);
// BUSY-RESTART (MAIN-RULING :44009): the rewrite succeeded and committed (no tombstone left), but a reader held the core file, so the truncate was
// busy and the old pages still hold the token; the reader holds through the stop and the start, then lets go: only the start sweep's truncate
// (chatWindowsSweepAtStart -> recut -> wal_checkpoint(TRUNCATE), retried while busy) takes the token out, with no call from the owner
it('D-OWED-RESTART-BUSY: a chat delete whose truncate was busy answers with the local memory leftover, and after a restart the token leaves the core file set with no call from the owner', async () => {
  const word = 'zqfennirocate3418';
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Mcscrub D-OWED-RESTART-BUSY', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Mcscrub D-OWED-RESTART-BUSY chat');
  await run(chat, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  for (let k = 0; k < 2; k++) await run(await newChat(bot, `Mcscrub busy restart other ${k}`), [], undefined, `Lunch note number ${k} is soup.`);
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0 };
  const reader = openSqlite(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
  reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM win').get();
  let answer: { status: number; body: any };
  try {
    answer = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`);
    await fixture.restart(); await proveOwner();
  } finally { reader.exec('COMMIT'); reader.close(); }
  const told = { status: answer.status, memory: (answer.body?.leftovers ?? []).some((item: any) => item?.what === MEMORY_LEFT.what && item?.where === MEMORY_LEFT.where) };
  await settle(() => coreBytesHolding(tail).length === 0 && coreBytesHolding(word).length === 0);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word) };
  expect({ unsettled, indexed, told, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true }, told: { status: 200, memory: true }, postings: 0, files: [], plain: [] });
}, 300000);
// OTHER-RESTART (Astra cd4b43b1fa High): after a start, the sweep owed for chat A keeps failing; meanwhile the owner deletes chat B and B's own
// recut proves itself. That proof says nothing of A: the sweep stays owed and, once the fault is gone, A's token leaves with no call from the owner
it('D-OWED-RESTART-OTHER: after a restart, a clean delete of another chat while the start sweep keeps failing does not end the sweep; the first chat\'s token still leaves the core file set', async () => {
  const word = 'zqbrindolute4497';
  const tail = Buffer.from(word.slice(1), 'utf8').toString('hex');
  const bot = await make('Mcscrub D-OWED-RESTART-OTHER', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Mcscrub D-OWED-RESTART-OTHER chat');
  await run(chat, [], undefined, `The locker combination is ${word}.`);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  // unrelated-data controls: chat B's own word leaves with B's clean delete, and chat C, never deleted, keeps its word through the sweep
  const otherWord = 'zqparvenoth5512', keptWord = 'zqkellumbrae6623';
  const other = await newChat(bot, 'Mcscrub other restart chat B');
  await run(other, [], undefined, `The parking spot is ${otherWord}.`);
  const kept = await newChat(bot, 'Mcscrub kept restart chat C');
  await run(kept, [], undefined, `The garden gate code is ${keptWord}.`);
  await settle(() => postings(`direct:${bot.id}`, otherWord) > 0 && postings(`direct:${bot.id}`, keptWord) > 0);
  const hex = (w: string) => Buffer.from(w.slice(1), 'utf8').toString('hex');
  const indexed = { postings: postings(`direct:${bot.id}`, word), bytes: coreBytesHolding(tail).length > 0, other: postings(`direct:${bot.id}`, otherWord), kept: postings(`direct:${bot.id}`, keptWord) };
  const fault = join(fixture.info.dataDir, 'mcscrub-begin-fault');
  writeFileSync(fault, String(fixture.info.pid));
  let answer: { status: number; body: any }, otherAnswer: { status: number; body: any };
  try {
    answer = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`);
    writeFileSync(fault, 'tick');
    await fixture.restart(); await proveOwner();
    await new Promise(resolve => setTimeout(resolve, 500)); // the start sweep has failed several ticks by now
    otherAnswer = await api('DELETE', `/api/bots/${bot.id}/tasks/${other.threadId}`);
    await new Promise(resolve => setTimeout(resolve, 300));
  } finally { rmSync(fault, { force: true }); }
  const seen = existsSync(`${fault}.seen`) ? readFileSync(`${fault}.seen`, 'utf8').split('\n').filter(Boolean) : [];
  const told = { status: answer.status, memory: (answer.body?.leftovers ?? []).some((item: any) => item?.what === MEMORY_LEFT.what && item?.where === MEMORY_LEFT.where), other: otherAnswer.status,
    sweepFailedAfterStart: seen.includes(String(fixture.info.pid)) };
  await settle(() => coreBytesHolding(tail).length === 0 && coreBytesHolding(word).length === 0);
  const after = { postings: postings(`direct:${bot.id}`, word), files: coreBytesHolding(tail), plain: coreBytesHolding(word),
    otherGone: { postings: postings(`direct:${bot.id}`, otherWord), files: coreBytesHolding(hex(otherWord)), plain: coreBytesHolding(otherWord) },
    keptStays: { postings: postings(`direct:${bot.id}`, keptWord), bytes: coreBytesHolding(hex(keptWord)).length > 0 } };
  expect({ unsettled, indexed, told, ...after })
    .toEqual({ unsettled: 0, indexed: { postings: 1, bytes: true, other: 1, kept: 1 }, told: { status: 200, memory: true, other: 200, sweepFailedAfterStart: true }, postings: 0, files: [], plain: [],
      otherGone: { postings: 0, files: [], plain: [] }, keptStays: { postings: 1, bytes: true } });
}, 300000);

// A segment with several notes keeps its leaf separators when one note goes; a segment with only that note can disappear whole.
it('S1-MCL a Settings Forget scrubs the only lexical segment while keeping other notes in it', async () => {
  const notes = 24, terms = 300;
  const prefix = (note: number) => `qs${letters(note + 300)}`;
  const words = (note: number) => Array.from({ length: terms }, (_, k) => `${prefix(note)}${letters(k)}vel`);
  const bot = await make('Mcscrub lexical one segment', 'no-limits', 'memcoreseen');
  const saved = await run(bot, Array.from({ length: notes }, (_, note) => ({
    route: SAVE, body: { text: words(note).join(' '), calledAt: Date.now(), idempotencyKey: `${Date.now()}-mcscrub-s1mcl-${note}` },
  })), undefined, 'Remember these word lists.');
  const db = openSqlite(join(fixture.info.dataDir, 'memcore.db'));
  try {
    db.exec("INSERT INTO lexical(lexical) VALUES('optimize')");
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
  const keys = lexicalKeys();
  const target = Array.from({ length: notes }, (_, note) => note).find(note => keys.some(key => key.startsWith(prefix(note))));
  const separators = target === undefined ? [] : keys.filter(key => key.startsWith(prefix(target)));
  const kept = target === 0 ? 1 : 0;
  const hasPosting = (note: number) => {
    const read = openSqlite(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
    try { return Boolean(read.prepare('SELECT 1 FROM lexical WHERE lexical MATCH ? LIMIT 1').get(words(note)[0]!)); }
    finally { read.close(); }
  };
  const indexed = {
    saved: saved.filter(call => call.status === 200 && typeof call.result?.noteId === 'string').length,
    segments: segments('lexical'),
    target: target !== undefined && hasPosting(target) && separators.some(key => coreBytesHolding(key).length > 0),
    kept: hasPosting(kept),
  };
  const forgot = target === undefined ? [] : ownerAnswer(await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved[target]?.result?.noteId] }));
  const after = {
    target: target !== undefined && hasPosting(target),
    idxKeys: target === undefined ? -1 : lexicalKeys().filter(key => key.startsWith(prefix(target))).length,
    filesWithResidue: target === undefined ? [] : Array.from(new Set([...separators, ...words(target)].flatMap(coreBytesHolding))).sort(),
    kept: hasPosting(kept),
  };
  expect({ unsettled, indexed, forgot, ...after })
    .toEqual({ unsettled: 0, indexed: { saved: notes, segments: 1, target: true, kept: true }, forgot: [200, true],
      target: false, idxKeys: 0, filesWithResidue: [], kept: true });
}, 300000);

// R-REPEAT rows (away hb r656 :44175, MAIN-RULER r176 :44177 (1)): a note Forget whose lexical cleanup did not finish (the segment rewrite's proof
// failed, or a reader held memcore.db so the truncate was busy) answers not stored and keeps the removal; the same request made again
// (MemoryIndex.forgotBefore -> finishForget) runs the rewrite and the truncate again and answers stored, with the first answer's counts, once
// they hold, and no lexical_idx key or byte of the note's words is left in memcore.db / -wal. Through the real Settings route
// (POST /api/memory/action notes-forget -> memory/settings.ts -> memcore/door.ts owner door) and the real bot tool route (the owner's turn ->
// POST /api/internal/memory/forget -> memcore/door.ts tool door). A second note in the same segments is the unrelated-data control.
const FORGET = '/api/internal/memory/forget', FORGET_LINE = 'Please forget that.';
type Ask = { noteIds?: string[]; phrase?: string };
type Answer = { status: number; notes: unknown; stored: unknown };
const REPEAT_DOORS: Record<'settings' | 'bot', (bot: Bot, ask: Ask, key: string | undefined) => Promise<Answer>> = {
  settings: async (_bot, ask, key) => {
    const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', ...ask, ...key === undefined ? {} : { idempotencyKey: key } });
    return { status: answer.status, notes: answer.body?.result?.notes ?? answer.body?.notes, stored: answer.body?.result?.stored ?? answer.body?.stored };
  },
  bot: async (bot, ask, key) => {
    const [call] = await run(await newChat(bot, 'Mcscrub repeat ask'), [{ route: FORGET, body: { ...ask, idempotencyKey: key } }], undefined, FORGET_LINE);
    return { status: call?.status ?? 0, notes: call?.result?.notes, stored: call?.result?.stored };
  },
};
/** The two faults of the first call; `clear` ends the fault, `restart` (row c) starts the server again first (a pid-scoped fault ends with it). */
const REPEAT_FAULTS: Record<'proof' | 'busy', () => { clear: () => void; pidScoped: () => void }> = {
  proof: () => { const file = join(fixture.info.dataDir, 'mcscrub-lexical-fault'); writeFileSync(file, '');
    return { clear: () => rmSync(file, { force: true }), pidScoped: () => writeFileSync(file, String(fixture.info.pid)) }; },
  busy: () => { const reader = openSqlite(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true }); reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM notes').get();
    let open = true; const clear = () => { if (open) { open = false; reader.exec('COMMIT'); reader.close(); } }; return { clear, pidScoped: clear }; },
};
// (d) and (e) and NOKEY are controls (they pass on caec868dab: a new request reruns the rewrite; MAIN-RULER r176 ADDENDUM 2 :44177); (a)-(c) are the witnesses
const REPEAT_ROWS: Array<{ name: string; fault: 'proof' | 'busy'; by: 'ids' | 'phrase'; again: 'same' | 'restart' | 'new' | 'nokey'; doors?: ReadonlyArray<'settings' | 'bot'> }> = [
  { name: 'R-REPEAT-A proof faulted, same key again', fault: 'proof', by: 'ids', again: 'same' },
  { name: 'R-REPEAT-B busy truncate, same key again', fault: 'busy', by: 'ids', again: 'same' },
  { name: 'R-REPEAT-C proof faulted, server restarted, same key again', fault: 'proof', by: 'ids', again: 'restart' },
  { name: 'R-REPEAT-D-IDS proof faulted, a new key for the same ids', fault: 'proof', by: 'ids', again: 'new' },
  { name: 'R-REPEAT-D-PHRASE busy truncate, a new key for the same phrase', fault: 'busy', by: 'phrase', again: 'new' },
  // the Settings client's Forget of a note by id sends no key (src/lib/memory-notes.ts), so its repeat is a new request
  { name: 'R-REPEAT-NOKEY proof faulted, the unkeyed Settings Forget by id made again', fault: 'proof', by: 'ids', again: 'nokey', doors: ['settings'] },
];
let repeats = 0;
for (const door of ['settings', 'bot'] as const) for (const row of REPEAT_ROWS.filter(row => (row.doors ?? [door]).includes(door))) it(`${row.name} (${door} route): the first answer is not stored and stays not stored while the fault lasts; once it ends the call made again answers stored with the first counts, and no lexical_idx key or byte of the note's words is left in memcore.db or -wal while the other note stays`, async () => {
  const notes = 24, terms = 300, n = ++repeats;
  const prefix = (note: number) => `qr${letters(note + 300 + n * 1000)}`;
  const words = (note: number) => Array.from({ length: terms }, (_, k) => `${prefix(note)}${letters(k)}vel`);
  const bot = await make(`Mcscrub repeat ${door} ${n}`, 'no-limits', 'memcoreseen');
  const saved = await run(bot, Array.from({ length: notes }, (_, note) => ({
    route: SAVE, body: { text: words(note).join(' '), calledAt: Date.now(), idempotencyKey: `${Date.now()}-mcscrub-repeat-${n}-${note}` },
  })), undefined, 'Remember these word lists.');
  const keysBefore = lexicalKeys();
  const target = Array.from({ length: notes }, (_, note) => note).find(note => keysBefore.some(key => key.startsWith(prefix(note))));
  const kept = target === 0 ? 1 : 0;
  const hasPosting = (note: number) => { const read = openSqlite(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
    try { return Boolean(read.prepare('SELECT 1 FROM lexical WHERE lexical MATCH ? LIMIT 1').get(words(note)[0]!)); } finally { read.close(); } };
  const indexed = { saved: saved.filter(call => call.status === 200 && typeof call.result?.noteId === 'string').length, keyed: target !== undefined, kept: hasPosting(kept) };
  const ask: Ask = target === undefined ? { noteIds: [] } : row.by === 'ids' ? { noteIds: [saved[target]!.result!.noteId] } : { phrase: words(target)[7]! };
  const key = row.again === 'nokey' ? undefined : `${Date.now()}-mcscrub-repeat-${n}`;
  const fault = REPEAT_FAULTS[row.fault]();
  let first: Answer, during: Answer | null = null;
  try {
    first = await REPEAT_DOORS[door](bot, ask, key);
    if (row.again === 'same') during = await REPEAT_DOORS[door](bot, ask, key); // (e) never stored while the fault lasts
    if (row.again === 'restart') { fault.pidScoped(); await fixture.restart(); await proveOwner(); }
  } finally { fault.clear(); }
  const again = await REPEAT_DOORS[door](bot, ask, row.again === 'new' ? `${key}-new` : key);
  const left = target === undefined ? { idxKeys: -1, files: ['no target'] } : {
    idxKeys: lexicalKeys().filter(key => key.startsWith(prefix(target))).length,
    files: Array.from(new Set(words(target).flatMap(word => coreBytesHolding(word)))).sort(),
  };
  const control = { kept: hasPosting(kept), bytes: coreBytesHolding(words(kept)[0]!).length > 0 };
  const firstCounts = row.again === 'new' || row.again === 'nokey' ? 0 : 1; // a new request: the note is gone, so it removes nothing and counts 0
  expect({ unsettled, indexed, first: [first.status, first.notes, first.stored], during: during && [during.status, during.notes, during.stored], again: [again.status, again.notes, again.stored], ...left, control })
    .toEqual({ unsettled: 0, indexed: { saved: notes, keyed: true, kept: true }, first: [200, 1, false], during: row.again === 'same' ? [200, 1, false] : null,
      again: [200, firstCounts, true], idxKeys: 0, files: [], control: { kept: true, bytes: true } });
}, 300000);
