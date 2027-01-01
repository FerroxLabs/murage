// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-capture: chat text indexed into the 1.0.26 core for recall (_small/DESIGN-CAPTURECORE-1026.md rev5, DECISIONS.md of the lane), through a
// started server with MURAGE_MEMCORE=1: the owner's lines go in through POST /api/bots/:id/messages (message-db.ts -> memcore/chat-windows.ts),
// recall comes out through the memory tool route only (memory/routes.ts -> memcore/door.ts search, field `passages`; no chat passage in the
// prompt, DECISIONS D7). Pause is the owner's Settings action; forget is the bot's memory_forget in the owner's typed turn;
// delete is DELETE /api/bots/:id/tasks/:threadId. The fixture engine (testing/fake-late-terminal-driver.ts, the same patch as
// memcore-door-1025-api.test.ts) writes down the prompt it was handed and the tool answers. Owners: this witness and chat-windows.ts = q1026-capture.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { openSqlite } from './sqlite-open.ts';
import { FORGET_OWED, forgetRows, FORGOTTEN_PHRASE_KEY } from './memory/forgotten-phrases.ts';
import { createHash, randomUUID } from 'node:crypto';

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
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });
const SEARCH = '/api/internal/memory/search', FORGET = '/api/internal/memory/forget', SAVE = '/api/internal/memory/save';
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
const find = (query: string) => ({ route: SEARCH, body: { query } });

const FORGET_LINE = 'Please forget that.';
const phraseAnswer = (call: Call | undefined) => [call?.status, call?.result?.stored];
const wordsAnswer = (call: Call | undefined) => [call?.status, call?.result?.messages, call?.result?.stopped];
// The heading and the token format of memcore/chat-windows.ts, written out here so the file also runs on a build without that module (base RED
// is then reached at each row's own assertion, not at an import).
const PASSAGES_HEADING = 'From your earlier chats (newest wins when two disagree):';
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
/** Windows of one chat in the core file (-1: no table). */
function windowsOf(threadId: string): number {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return -1;
  const db = openSqlite(file, { readOnly: true });
  try { return Number((db.prepare('SELECT count(*) AS n FROM win WHERE thread=?').get(threadId) as { n: number }).n); }
  catch { return -1; }
  finally { db.close(); }
}
/** Waits up to 3 s for the index tick (100 ms after a commit); asserts nothing, so a build that never indexes fails at the row's own expect. */
async function settle(done: () => boolean) { const until = Date.now() + 3000; while (!done() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50)); }
async function turnOf(bot: Bot, plan: Array<{ route: string; body: unknown }>, line: string): Promise<{ prompt: string; calls: Call[] }> {
  const before = results().length, calls = await run(bot, plan, undefined, line);
  return { prompt: results()[before]?.prompt ?? '', calls };
}
const hitTexts = (call: Call | undefined): string[] => (call?.result?.passages ?? []).map((hit: any) => String(hit.text));
async function newChat(bot: Bot, title: string): Promise<Bot> {
  const made = await api('POST', `/api/bots/${bot.id}/tasks`, { title });
  expect(made.status).toBe(201);
  return { id: bot.id, threadId: made.body.task.threadId };
}

it('W-C1 a fact the owner said in one chat and never saved is found by memory_search in a new chat of the same bot, with its chat; no chat passage is put in the prompt (DECISIONS D7); the bot reply is not indexed', async () => {
  const bot = await make('Capture recall', 'no-limits', 'memcoreseen');
  // the bot's reply is not indexed in this slice (it may rest on outside content whose mark is per turn): its word must have no posting
  await run(bot, [{ say: 'Noted, the zephyrine sloop.' } as unknown as { route: string; body: unknown }], undefined, 'My cousin keeps a vermilion sloop named Tidewater at the north quay.');
  await settle(() => postings(`direct:${bot.id}`, 'tidewater') > 0);
  const asked = await turnOf(await newChat(bot, 'Capture recall ask'), [find('vermilion sloop')], 'Where does my cousin keep the vermilion sloop?');
  expect({ unsettled, prompt: asked.prompt.includes('Where does my cousin keep the vermilion sloop'), heading: asked.prompt.includes(PASSAGES_HEADING), passage: asked.prompt.includes('vermilion sloop named Tidewater'),
    hit: (asked.calls[0]?.result?.passages ?? []).some((hit: any) => hit.threadId === bot.threadId && String(hit.text).includes('named Tidewater')),
    reply: postings(`direct:${bot.id}`, 'zephyrine') })
    .toEqual({ unsettled: 0, prompt: true, heading: false, passage: false, hit: true, reply: 0 });
}, 240000);

it('W-C3 a line said while memory is paused is never indexed or recalled; a line said while active is (control)', async () => {
  const bot = await make('Capture paused', 'no-limits', 'memcoreseen');
  const set = async (mode: string) => (await api('POST', '/api/memory/action', { action: 'configure', mode })).status;
  await run(bot, [], undefined, 'The spare key sits under the cobalt planter.');
  const modes: number[] = [];
  try { modes.push(await set('paused')); await run(bot, [], undefined, 'The alarm code hides under the saffron planter.'); }
  finally { modes.push(await set('active')); }
  await settle(() => postings(`direct:${bot.id}`, 'cobalt') > 0);
  // the asking line names neither colour: it is indexed too, and must not be what the search finds
  const asked = await turnOf(await newChat(bot, 'Capture paused ask'), [find('planter')], 'Which planter hides things?');
  expect({ unsettled, modes, active: hitTexts(asked.calls[0]).some(text => text.includes('under the cobalt planter')), paused: asked.prompt.includes('saffron planter'),
    pausedHit: hitTexts(asked.calls[0]).some(text => text.includes('saffron')), pausedPostings: postings(`direct:${bot.id}`, 'saffron') })
    .toEqual({ unsettled: 0, modes: [200, 200], active: true, paused: false, pausedHit: false, pausedPostings: 0 });
}, 240000);

it("W-C4 the owner's phrase forget takes the words out of the chat index in the same forget; before it they were found (control)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture forget', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, 'The locker combination is quillwort4471.');
  await settle(() => postings(`direct:${bot.id}`, 'quillwort4471') > 0);
  // asked and forgotten from ANOTHER chat of the bot: no later row lands in the fact's own window, so only the forget's purge can take it out
  const ask = await newChat(bot, 'Capture forget ask');
  const [before] = await run(ask, [find('quillwort4471')], undefined, 'What is the locker combination?');
  const [forgot] = await run(ask, [{ route: FORGET, body: { phrase: 'quillwort4471', idempotencyKey: `${Date.now()}-capture-c4` } }], undefined, FORGET_LINE);
  await new Promise(resolve => setTimeout(resolve, 500)); // the re-cut tick of the rewritten rows
  const left = postings(`direct:${bot.id}`, 'quillwort4471');
  const [after] = await run(ask, [find('quillwort4471')], undefined, 'Is the locker combination still known?');
  expect({ unsettled, before: hitTexts(before).some(text => text.includes('quillwort4471')), forgot: phraseAnswer(forgot), left, after: hitTexts(after).some(text => text.includes('quillwort4471')) })
    .toEqual({ unsettled: 0, before: true, forgot: [200, true], left: 0, after: false });
}, 240000);

it('W-C5 deleting a chat takes its windows out of the core file; before it the line was found from another chat (control)', async () => {
  const bot = await make('Capture delete', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Capture delete chat');
  await run(chat, [], undefined, 'Our burrow password is marigoldvex.');
  await settle(() => postings(`direct:${bot.id}`, 'marigoldvex') > 0);
  const [before] = await run(bot, [find('marigoldvex')], undefined, 'What is the burrow password?');
  const deleted = await api('DELETE', `/api/bots/${bot.id}/tasks/${chat.threadId}`);
  // read at once, before any search: a search would find the stale window, and its hydrate would mark it for a re-cut that drops it
  const gone = { postings: postings(`direct:${bot.id}`, 'marigoldvex'), windows: windowsOf(chat.threadId) };
  const [after] = await run(bot, [find('marigoldvex')], undefined, 'Is the burrow password still known?');
  expect({ unsettled, before: hitTexts(before).some(text => text.includes('marigoldvex')), deleted: deleted.status, ...gone, after: hitTexts(after).some(text => text.includes('marigoldvex')) })
    .toEqual({ unsettled: 0, before: true, deleted: 200, postings: 0, windows: 0, after: false });
}, 240000);

/** A fault in the core file the server writes, made by this test (a fixture, never product code): every delete of a chat window aborts, so the
 * chat-window purge cannot run, as a broken or locked core makes it. false when there is no window table (a build without capture). */
function purgeFault(on: boolean): boolean {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return false;
  const db = openSqlite(file);
  try { db.exec('PRAGMA busy_timeout=5000'); db.exec(on ? "CREATE TRIGGER capture_fixture_fault BEFORE DELETE ON win BEGIN SELECT RAISE(ABORT,'fixture purge fault'); END" : 'DROP TRIGGER capture_fixture_fault'); return true; }
  catch { return false; }
  finally { db.close(); }
}

it("W-C6 a phrase forget whose chat-window purge cannot run does not answer stored (Astra a2379b81ea High 1, door.ts forget answer); the purge then runs and the words leave the index; a forget whose purge runs answers stored (control)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture owed', 'no-limits', 'memcoreseen');
  // two lines: a Forget leaves an affected line out of the index whole (_small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 3 item 1), so a control
  // phrase on the faulted phrase's own line would take that line out before the fault is planted and nothing would be left owed
  await run(bot, [], undefined, 'The vault phrase is corvidmesa88.');
  await run(bot, [], undefined, 'The gate phrase is lunarbrisk31.');
  await settle(() => postings(`direct:${bot.id}`, 'corvidmesa88') > 0 && postings(`direct:${bot.id}`, 'lunarbrisk31') > 0);
  const ask = await newChat(bot, 'Capture owed ask');
  const [control] = await run(ask, [{ route: FORGET, body: { phrase: 'lunarbrisk31', idempotencyKey: `${Date.now()}-capture-c6a` } }], undefined, FORGET_LINE);
  await settle(() => postings(`direct:${bot.id}`, 'corvidmesa88') > 0); // the re-cut without the control line
  const controlLeft = postings(`direct:${bot.id}`, 'lunarbrisk31'); // the control forget's purge ran: its phrase left the index
  const planted = purgeFault(true);
  let faulted: Call | undefined, replay: Call | undefined;
  // the same forget sent again with its key (its answer was lost) while the purge still cannot run: the replay answer is not stored either
  const owedForget = { route: FORGET, body: { phrase: 'corvidmesa88', idempotencyKey: `${Date.now()}-capture-c6b` } };
  let owed = -1, during: Call | undefined;
  // while the purge cannot run the stale window still holds the word, and it is never answered from (chat-windows.ts searchWindows owedPurge)
  try { [faulted] = await run(ask, [owedForget], undefined, FORGET_LINE); [replay] = await run(ask, [owedForget], undefined, FORGET_LINE); owed = postings(`direct:${bot.id}`, 'corvidmesa88'); [during] = await run(ask, [find('corvidmesa88')], undefined, 'What is the vault phrase?'); }
  finally { purgeFault(false); }
  await settle(() => postings(`direct:${bot.id}`, 'corvidmesa88') === 0); // the owed purge, run by the next tick
  expect({ unsettled, control: phraseAnswer(control), controlLeft, planted, faulted: phraseAnswer(faulted), replay: phraseAnswer(replay), owed, during: hitTexts(during).some(text => text.includes('corvidmesa88')), left: postings(`direct:${bot.id}`, 'corvidmesa88') })
    .toEqual({ unsettled: 0, control: [200, true], controlLeft: 0, planted: true, faulted: [200, false], replay: [200, false], owed: 1, during: false, left: 0 });
}, 240000);

it('W-C8 memory_search answers chat passages only in the room the notes leave (d2904cf9ed, door.ts passages): limit 1 with a note found has no passage; limit 2 has one (control)', async () => {
  const bot = await make('Capture room', 'no-limits', 'memcoreseen');
  await run(await newChat(bot, 'Capture room fact'), [], undefined, 'The ferry token brambleoak62 is kept at pier nine.');
  await settle(() => postings(`direct:${bot.id}`, 'brambleoak62') > 0);
  const line = 'Please remember that the ferry token is brambleoak62.';
  const [saved, one, two] = await run(bot, [{ route: SAVE, body: { text: 'The ferry token is brambleoak62.', calledAt: Date.now(), evidence: [{ quote: 'the ferry token is brambleoak62' }], idempotencyKey: `${Date.now()}-capture-c8` } },
    { route: SEARCH, body: { query: 'brambleoak62', limit: 1 } }, { route: SEARCH, body: { query: 'brambleoak62', limit: 2 } }], undefined, line);
  expect({ unsettled, saved: [saved?.status, saved?.result?.saved], one: [one?.result?.hits?.length, hitTexts(one).length], two: [two?.result?.hits?.length, hitTexts(two).length] })
    .toEqual({ unsettled: 0, saved: [200, true], one: [1, 0], two: [1, 1] });
}, 240000);

it("W-C6S the owner's Settings phrase forget whose chat-window purge cannot run does not answer stored (door.ts owner door); the purge then runs; one whose purge runs answers stored (control)", async () => {
  const bot = await make('Capture owed settings', 'no-limits', 'memcoreseen');
  // two lines, as W-C6 (ADDENDUM 3 item 1: the control forget takes its whole line out of the index)
  await run(bot, [], undefined, 'The dock phrase is pelicanfern57.');
  await run(bot, [], undefined, 'The shed phrase is mosswhistle19.');
  await settle(() => postings(`direct:${bot.id}`, 'pelicanfern57') > 0 && postings(`direct:${bot.id}`, 'mosswhistle19') > 0);
  const key = `${Date.now()}-capture-c6s`;
  const forget = async (phrase: string) => { const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${key}-${phrase}` }); return [answer.status, answer.body?.result?.stored ?? answer.body?.stored]; };
  const control = await forget('mosswhistle19');
  await settle(() => postings(`direct:${bot.id}`, 'pelicanfern57') > 0); // the re-cut without the control line
  const planted = purgeFault(true);
  let faulted: unknown[] = [], replay: unknown[] = [], owed = -1;
  // the same forget sent again with its key while the purge still cannot run: the replay answer is not stored either
  try { faulted = await forget('pelicanfern57'); replay = await forget('pelicanfern57'); owed = postings(`direct:${bot.id}`, 'pelicanfern57'); }
  finally { purgeFault(false); }
  await settle(() => postings(`direct:${bot.id}`, 'pelicanfern57') === 0);
  expect({ unsettled, control, controlLeft: postings(`direct:${bot.id}`, 'mosswhistle19'), planted, faulted, replay, owed, left: postings(`direct:${bot.id}`, 'pelicanfern57') })
    .toEqual({ unsettled: 0, control: [200, true], controlLeft: 0, planted: true, faulted: [200, false], replay: [200, false], owed: 1, left: 0 });
}, 240000);

/** Stops and starts the same server on the same data folder (scripts/control-murage.ts restart); the surface secret is asked again. */
async function restart() {
  await fixture.restart();
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
it("W-C9 the owner's reaction to a line said before the core was switched on (a patch of an old row) never seeds the chat's capture fence: the lines said then stay out of the index; a line said after is indexed (control) (Astra a2379b81ea High 2, chat-windows.ts:98)", async () => {
  const off = join(fixture.info.dataDir, 'memcore-switch-off'), core = join(fixture.info.dataDir, 'memcore.db');
  let bot: Bot | undefined;
  // before the core was switched on there is no core file: a switch-off start beside one is refused (DESIGN-MEMINT-SWITCHOFF-1026 R1,
  // memory/routes.ts memcoreOpenAtStart), so this shared fixture's core file is set aside while the switch is off and put back after
  const move = (from: string, to: string) => { for (const end of ['', '-wal', '-shm']) if (existsSync(from + end)) renameSync(from + end, to + end); };
  await whileStopped(() => { move(core, `${core}.w-c9`); writeFileSync(off, '1'); });
  try {
    bot = await make('Capture fence', 'no-limits', 'memcoreseen');
    await run(bot, [], undefined, 'The boathouse key is ochreplume23.');
    await run(bot, [], undefined, 'The canoe lock is tealvarnish58.');
  } finally { await whileStopped(() => { rmSync(off, { force: true }); move(`${core}.w-c9`, core); }); }
  // before the reaction: no posting (0, or -1 when no window table exists yet because this row runs alone)
  const place = `direct:${bot!.id}`, before = [postings(place, 'ochreplume23') > 0, postings(place, 'tealvarnish58') > 0];
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  let id: string;
  try { id = String((db.prepare("SELECT json_extract(json,'$.id') AS id FROM messages WHERE thread_id=? AND text LIKE '%ochreplume23%'").get(bot!.threadId) as { id: unknown }).id); }
  finally { db.close(); }
  // the reaction patches the old row in place (store.toggleReaction -> patchMessage -> message-db.ts updateMessage, a patch commit)
  const reacted = (await api('POST', `/api/threads/${bot!.threadId}/messages/${id}/reactions`, { emoji: '👍' })).status;
  await settle(() => postings(place, 'ochreplume23') > 0 || postings(place, 'tealvarnish58') > 0); // the tick of the patched bucket
  const patched = [postings(place, 'ochreplume23'), postings(place, 'tealvarnish58')];
  await run(bot!, [], undefined, 'The paddle shed code is russetquill40.');
  await settle(() => postings(place, 'russetquill40') > 0);
  expect({ unsettled, before, reacted, patched, after: [postings(place, 'ochreplume23'), postings(place, 'tealvarnish58')], control: postings(place, 'russetquill40') > 0 })
    .toEqual({ unsettled: 0, before: [false, false], reacted: 200, patched: [0, 0], after: [0, 0], control: true });
}, 300000);
// Q-C4 (MAIN-RULING :13400, pick (c)): one row per forget answer that says stored (SITES.md: door.ts tool door replay and first run, owner Settings
// door replay and first run), each driven through its own door, each word in its own chat so one row's purge cannot reach another row's window.
it("W-C4R a forget after a restart, replayed with its key or sent again with a new key, answers stored only after the windows holding its words are purged again in the same request: the first purge could not run and its owed mark went with the restart (MAIN-RULING Q-C4 (c), chat-windows.ts owedPurge)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture replay', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  // word: the token the chat line put in the index; phrase: what is forgotten, a whole word (dev/1026 forget-match.ts rewrites whole words only)
  const rows = [
    { name: 'tool-replay', line: 'The cellar phrase is hazelquartz34.', word: 'hazelquartz34', phrase: 'hazelquartz34', door: 'tool', newKey: false },
    { name: 'owner-replay', line: 'The loft phrase is cobaltfinch72.', word: 'cobaltfinch72', phrase: 'cobaltfinch72', door: 'owner', newKey: false },
    { name: 'tool-new-key', line: 'The mooring phrase is harborkite4472.', word: 'harborkite4472', phrase: 'harborkite4472', door: 'tool', newKey: true },
    { name: 'owner-new-key', line: 'The attic phrase is saffronmoth16.', word: 'saffronmoth16', phrase: 'saffronmoth16', door: 'owner', newKey: true },
    // the said text is not the token: a decomposed accent makes the token "cafénoir5" (NFKC) (Astra c6ff7e9a06)
    { name: 'tool-nfkc', line: 'The tea phrase is cafe\u0301noir5.', word: 'cafénoir5', phrase: 'cafe\u0301noir5', door: 'tool', newKey: true },
    // lower case of a sigma depends on the letters around it: the said word "zkraΣʹbq9" is the token "zkraσʹbq9" (Astra 468156d670)
    { name: 'tool-sigma', line: 'The rune word is zkraΣʹbq9.', word: 'zkraσʹbq9', phrase: 'zkraΣʹbq9', door: 'tool', newKey: true },
    // every Han character is its own term: no inner characters to look up, every chat with a window is purged (last: it reaches every row's chat)
    { name: 'owner-cjk', line: 'The gate glyphs are 鵺鶫鷽.', word: '鶫', phrase: '鵺鶫鷽', door: 'owner', newKey: true },
  ] as const;
  for (const row of rows) await run(await newChat(bot, `Capture replay ${row.name}`), [], undefined, row.line);
  await settle(() => rows.every(row => postings(place, row.word) > 0));
  const ask = await newChat(bot, 'Capture replay ask'), stamp = Date.now();
  const forget = async (row: (typeof rows)[number], key: string) => {
    if (row.door === 'owner') { const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: row.phrase, idempotencyKey: key }); return [answer.status, answer.body?.result?.stored ?? answer.body?.stored]; }
    const [answer] = await run(ask, [{ route: FORGET, body: { phrase: row.phrase, idempotencyKey: key } }], undefined, FORGET_LINE);
    return phraseAnswer(answer);
  };
  const planted = purgeFault(true);
  const first: unknown[] = [];
  // every forget runs while the purge cannot: each answers not stored and leaves its chat owed, in process memory only
  try { for (const row of rows) first.push(await forget(row, `${stamp}-capture-c4r-${row.name}`)); await restart(); }
  finally { purgeFault(false); }
  // after the restart nothing is owed any more, yet the stale windows still hold every word (read before any search or tick could touch them)
  const stale = rows.map(row => postings(place, row.word));
  const again: unknown[] = [], left: number[] = [];
  for (const row of rows) { again.push(await forget(row, `${stamp}-capture-c4r-${row.name}${row.newKey ? '-again' : ''}`)); left.push(postings(place, row.word)); }
  expect({ unsettled, planted, first, stale, again, left })
    .toEqual({ unsettled: 0, planted: true, first: rows.map(() => [200, false]), stale: rows.map(() => 1), again: rows.map(() => [200, true]), left: rows.map(() => 0) });
}, 300000);
// Astra fe9dee5cd9 High (chat-windows.ts:179/:197) + MAIN-RULING :13473: a forget with no inner characters to look up reaches every chat with a
// window, the other bot's too. It must touch only the forgotten chat's windows (a fixture trigger in the core file logs every window deleted),
// and no rebuild may be left to the in-memory dirty set, which a restart loses (nothing re-indexes at core open).
function dropLog(on: boolean): string[] {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return ['no core file'];
  const db = openSqlite(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (on) { db.exec('CREATE TABLE capture_fixture_dropped(thread TEXT); CREATE TRIGGER capture_fixture_drop_log AFTER DELETE ON win BEGIN INSERT INTO capture_fixture_dropped VALUES(old.thread); END'); return []; }
    const threads = (db.prepare('SELECT DISTINCT thread FROM capture_fixture_dropped ORDER BY thread').all() as Array<{ thread: string }>).map(row => row.thread);
    db.exec('DROP TRIGGER capture_fixture_drop_log; DROP TABLE capture_fixture_dropped');
    return threads;
  } catch (error) { return [`fixture: ${String(error)}`]; }
  finally { db.close(); }
}
it("W-C4K a forget that reaches every chat with a window (a Han phrase) touches only the forgotten chat's windows: the same bot's other chat and another bot's chat keep theirs untouched, when it answers and after a restart; the forgotten words are gone (Astra fe9dee5cd9, MAIN-RULING :13473, chat-windows.ts purge)", async () => {
  const bot = await make('Capture keep', 'no-limits', 'memcoreseen'), other = await make('Capture keep other', 'no-limits', 'memcoreseen');
  const keep = [{ place: `direct:${bot.id}`, word: 'umberlatch81' }, { place: `direct:${other.id}`, word: 'slatefern29' }] as const;
  await run(await newChat(bot, 'Capture keep same bot'), [], undefined, 'The quay word is umberlatch81.');
  await run(await newChat(other, 'Capture keep other bot'), [], undefined, 'The vault word is slatefern29.');
  const glyphs = await newChat(bot, 'Capture keep glyphs');
  await run(glyphs, [], undefined, 'The bell glyphs are 鸛鷲鷺.');
  await settle(() => keep.every(row => postings(row.place, row.word) > 0) && postings(`direct:${bot.id}`, '鷲') > 0);
  const before = keep.map(row => postings(row.place, row.word));
  const logging = dropLog(true);
  const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: '鸛鷲鷺', idempotencyKey: `${Date.now()}-capture-c4k` });
  // read at once, before the 100 ms tick could re-cut anything from the dirty set
  const answered = keep.map(row => postings(row.place, row.word)), gone = postings(`direct:${bot.id}`, '鷲'), touched = dropLog(false);
  await restart();
  const restarted = keep.map(row => postings(row.place, row.word));
  expect({ unsettled, before, logging, stored: [answer.status, answer.body?.result?.stored ?? answer.body?.stored], touched, answered, gone, restarted, goneAfter: postings(`direct:${bot.id}`, '鷲') })
    .toEqual({ unsettled: 0, before: [1, 1], logging: [], stored: [200, true], touched: [glyphs.threadId], answered: [1, 1], gone: 0, restarted: [1, 1], goneAfter: 0 });
}, 300000);
// Astra :13496 + MAIN-RULING :13505: a later line of an unrelated chat still waiting for its tick never makes a phrase forget rewrite that chat's
// window: a fixture trigger in the core file stops every window write of that chat, so its tick cannot run and the line keeps waiting.
function tickBlock(thread: string | null): boolean {
  const file = join(fixture.info.dataDir, 'memcore.db');
  if (!existsSync(file)) return false;
  const db = openSqlite(file);
  try { db.exec('PRAGMA busy_timeout=5000'); db.exec(thread ? `CREATE TRIGGER capture_fixture_tick_block BEFORE INSERT ON win WHEN NEW.thread='${thread.replaceAll("'", "''")}' BEGIN SELECT RAISE(ABORT,'fixture tick block'); END` : 'DROP TRIGGER capture_fixture_tick_block'); return true; }
  catch { return false; }
  finally { db.close(); }
}
it("W-C4P a phrase forget that reaches every chat (a Han phrase) leaves the window of a chat whose later line still waits for its tick untouched: it answers stored and only the forgotten chat's window is deleted; the waiting line is cut by its own tick, and after a restart the kept window is there (Astra :13496, MAIN-RULING :13505, chat-windows.ts purge)", async () => {
  const bot = await make('Capture pending', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const waiting = await newChat(bot, 'Capture pending chat');
  await run(waiting, [], undefined, 'The pier word is ochrewhistle57.');
  const glyphs = await newChat(bot, 'Capture pending glyphs');
  await run(glyphs, [], undefined, 'The lamp glyphs are 鵜鶴鷗.');
  await settle(() => postings(place, 'ochrewhistle57') > 0 && postings(place, '鶴') > 0);
  const blocked = tickBlock(waiting.threadId);
  await run(waiting, [], undefined, 'The pier lamp is cobaltwick12.'); // same bucket; its tick cannot write, so the line waits
  await new Promise(resolve => setTimeout(resolve, 400));
  const logging = dropLog(true);
  const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: '鵜鶴鷗', idempotencyKey: `${Date.now()}-capture-c4p` });
  const touched = dropLog(false), kept = postings(place, 'ochrewhistle57'), gone = postings(place, '鶴');
  tickBlock(null);
  await settle(() => postings(place, 'cobaltwick12') > 0); // the waiting line, cut by its own tick once it can write
  const caught = postings(place, 'cobaltwick12');
  await restart();
  expect({ unsettled, blocked, logging, stored: [answer.status, answer.body?.result?.stored ?? answer.body?.stored], touched, kept, gone, caught, restarted: postings(place, 'ochrewhistle57'), goneAfter: postings(place, '鶴') })
    .toEqual({ unsettled: 0, blocked: true, logging: [], stored: [200, true], touched: [glyphs.threadId], kept: 1, gone: 0, caught: 1, restarted: 1, goneAfter: 0 });
}, 300000);

// MAIN-RULING :13505 Q-C3: a note forgotten by id stops being answerable anywhere: every chat window passage holding it (here the owner's line
// that asked for the save) goes in the same request, before stored; a later line in that window's bucket (its tick cuts the bucket again) and a
// restart do not bring it back. One row per forget-by-id answer: the owner's Settings door (door.ts owner) and the bot's memory_forget (door.ts tool).
it("W-C3F a note forgotten by id (owner Settings door and the bot's memory_forget) takes the chat passage holding it out in the same forget: memory_search finds no passage when it answers stored, after a later line of that chat, and after a restart; before it the passage was found (control) (MAIN-RULING :13505 Q-C3)", async () => {
  const bot = await make('Capture note forget', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const ask = await newChat(bot, 'Capture note ask');
  // row 'fault': the hide cannot commit (a fixture trigger fails every window delete): nothing is forgotten and the forget says so; the same
  // request sent again (same key) then hides the passage. A forget that removed the note first could never find its windows again.
  const rows = [{ door: 'owner', word: 'gorsequill58', thing: 'harbour locker code' }, { door: 'tool', word: 'tamarindvex34', thing: 'garden shed code' }, { door: 'fault', word: 'quincemarl76', thing: 'boathouse code' }] as const;
  const passage = (call: Call | undefined, word: string) => hitTexts(call).some(text => text.includes(word));
  const seen: Record<string, unknown> = {};
  const chats: Bot[] = [];
  for (const row of rows) {
    const chat = await newChat(bot, `Capture note ${row.door}`); chats.push(chat);
    const [saved] = await run(chat, [{ route: SAVE, body: { text: `The ${row.thing} is ${row.word}.`, calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3f-${row.door}` } }], undefined, `Remember that my ${row.thing} is ${row.word}.`);
    await settle(() => postings(place, row.word) > 0);
    const [before] = await run(ask, [find(row.word)], undefined, `What is my ${row.thing}?`);
    const noteId = saved?.result?.noteId;
    if (row.door === 'fault') {
      const request = { action: 'notes-forget', noteIds: [noteId], idempotencyKey: `${Date.now()}-capture-c3f-fault` };
      const planted = purgeFault(true);
      let faulted: unknown[] = [];
      try { const answer = await api('POST', '/api/memory/action', request); faulted = [planted, answer.status, postings(place, row.word)]; } finally { purgeFault(false); }
      const again = await api('POST', '/api/memory/action', request);
      const answered = postings(place, row.word);
      const [after] = await run(ask, [find(row.word)], undefined, `Is my ${row.thing} still known?`);
      seen[row.door] = { saved: saved?.result?.saved, before: passage(before, row.word), faulted, forgot: [again.status, again.body?.result?.stored ?? again.body?.stored], answered, after: passage(after, row.word) };
      continue;
    }
    const forgot = row.door === 'owner'
      ? await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [noteId] }).then(answer => [answer.status, answer.body?.result?.stored ?? answer.body?.stored])
      : await run(ask, [{ route: FORGET, body: { noteIds: [noteId] } }], undefined, FORGET_LINE).then(([call]) => [call?.status, call?.result?.stored]);
    const answered = postings(place, row.word);
    const [after] = await run(ask, [find(row.word)], undefined, `Is my ${row.thing} still known?`);
    seen[row.door] = { saved: saved?.result?.saved, before: passage(before, row.word), forgot, answered, after: passage(after, row.word) };
  }
  // a later line in each saved chat (same bucket): its tick cuts the bucket again, and the forgotten passage stays out
  for (const chat of chats) await run(chat, [], undefined, 'The harbour gate opens at ninefold bells.');
  await settle(() => postings(place, 'ninefold') >= chats.length);
  const later = await run(ask, rows.map(row => find(row.word)), undefined, 'Are the codes still known?');
  const laterCut = postings(place, 'ninefold');
  await restart();
  const restarted = await run(ask, rows.map(row => find(row.word)), undefined, 'Are the codes known after the restart?');
  expect({ unsettled, seen, laterCut, later: rows.map((row, at) => [passage(later[at], row.word), postings(place, row.word)]), restarted: rows.map((row, at) => passage(restarted[at], row.word)) })
    .toEqual({ unsettled: 0, seen: { owner: { saved: true, before: true, forgot: [200, true], answered: 0, after: false }, tool: { saved: true, before: true, forgot: [200, true], answered: 0, after: false }, fault: { saved: true, before: true, faulted: [true, 503, 1], forgot: [200, true], answered: 0, after: false } }, laterCut: 3, later: [[false, 0], [false, 0], [false, 0]], restarted: [false, false, false] });
}, 400000);
const has = (call: Call | undefined, word: string) => hitTexts(call).some(text => text.includes(word));
const ownerForgetIds = (noteIds: unknown[]) => api('POST', '/api/memory/action', { action: 'notes-forget', noteIds }).then(answer => [answer.status, answer.body?.result?.stored ?? answer.body?.stored]);
// MAIN-RULING :13576 Q-C3b (a): a note saved directly in the owner's typed turn keeps the ids of that turn's owner lines (memcore/door.ts save ->
// chat-windows.ts chatWindowsNoteSaved); forgetting it by id hides them though the note shares no word with the line (a paraphrase).
it("W-C3S a note saved directly in the owner's turn and forgotten by id takes the owner's line it was said in out of recall, also when the note's words are not the line's (MAIN-RULING :13576 Q-C3b (a))", async () => {
  const bot = await make('Capture note source', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const chat = await newChat(bot, 'Capture source said'), ask = await newChat(bot, 'Capture source ask');
  const [saved] = await run(chat, [{ route: SAVE, body: { text: 'Cycle padlock: fern vault ninety three.', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3s` } }], undefined, 'My bike lock opens with fernvault93.');
  await settle(() => postings(place, 'fernvault93') > 0);
  const [before] = await run(ask, [find('fernvault93')], undefined, 'What opens my bike lock?');
  // read when the forget answers, before any later search could re-cut the window: the forget itself took it out
  const forgot = await ownerForgetIds([saved?.result?.noteId]), left = postings(place, 'fernvault93');
  const [after] = await run(ask, [find('fernvault93')], undefined, 'Is my bike lock still known?');
  expect({ unsettled, saved: saved?.result?.saved, before: has(before, 'fernvault93'), forgot, left, after: has(after, 'fernvault93') })
    .toEqual({ unsettled: 0, saved: true, before: true, forgot: [200, true], left: 0, after: false });
}, 240000);
// FABLE :13552 NEW HIGH 1: a note of short words only ("dog is Rex") is found by every one of its words, short ones too. The note is saved in a
// later turn of another chat, so only the word match can find the line that said it.
it('W-C3W a note of short words forgotten by id takes the line holding all its words out of recall (FABLE :13552 NEW HIGH 1, chat-windows.ts chatWindowsNotesForgotten)', async () => {
  const bot = await make('Capture note short', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const said = await newChat(bot, 'Capture short said'), other = await newChat(bot, 'Capture short save'), ask = await newChat(bot, 'Capture short ask');
  await run(said, [], undefined, 'My dog is Rex.');
  await settle(() => postings(place, 'rex') > 0);
  const [saved] = await run(other, [{ route: SAVE, body: { text: 'dog is Rex', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3w` } }], undefined, 'Save that for me.');
  const [before] = await run(ask, [find('Rex')], undefined, 'What is my dog called?');
  const forgot = await ownerForgetIds([saved?.result?.noteId]), left = postings(place, 'rex');
  const [after] = await run(ask, [find('Rex')], undefined, 'Is my dog still known?');
  expect({ unsettled, saved: saved?.result?.saved, before: has(before, 'dog is Rex'), forgot, left, after: has(after, 'dog is Rex') })
    .toEqual({ unsettled: 0, saved: true, before: true, forgot: [200, true], left: 0, after: false });
}, 240000);
// FABLE :13552 NEW HIGH 2 + ASTRA :13550 (:231): a forget by id hides only the lines that hold the note's words, in the note's own place: the
// same window's other line and another bot's line with the same words stay recallable.
it("W-C3X a note forgotten by id hides only the lines holding all its words in the note's own place: the same window's other line and another bot's same line stay recallable (FABLE :13552 NEW HIGH 2, ASTRA :13550)", async () => {
  const bot = await make('Capture note scope', 'no-limits', 'memcoreseen'), twin = await make('Capture note scope twin', 'no-limits', 'memcoreseen');
  const said = await newChat(bot, 'Capture scope said'), other = await newChat(bot, 'Capture scope save'), ask = await newChat(bot, 'Capture scope ask');
  await run(said, [], undefined, 'My harbour ferret is pellmint.');
  await run(said, [], undefined, 'The ferry leaves the harbour at noon.');
  await run(twin, [], undefined, 'Our harbour ferret is pellmint too.');
  await settle(() => postings(`direct:${bot.id}`, 'ferry') > 0 && postings(`direct:${twin.id}`, 'pellmint') > 0);
  const [saved] = await run(other, [{ route: SAVE, body: { text: 'harbour ferret is pellmint', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3x` } }], undefined, 'Keep that in mind.');
  const [before, beforeFerry] = await run(ask, [find('pellmint'), find('ferry')], undefined, 'What do you know about the harbour?');
  const forgot = await ownerForgetIds([saved?.result?.noteId]);
  const [gone, kept] = await run(ask, [find('pellmint'), find('ferry')], undefined, 'What is still known about the harbour?');
  const [twinFound] = await run(twin, [find('pellmint')], undefined, 'What is our ferret called?');
  expect({ unsettled, saved: saved?.result?.saved, before: [has(before, 'My harbour ferret is pellmint'), has(beforeFerry, 'ferry leaves')], forgot, gone: has(gone, 'My harbour ferret is pellmint'), kept: has(kept, 'ferry leaves'), twin: has(twinFound, 'pellmint too') })
    .toEqual({ unsettled: 0, saved: true, before: [true, true], forgot: [200, true], gone: false, kept: true, twin: true });
}, 300000);
// Astra 089809d74f High 1: a save sent again under its key from a later turn is the note the first turn wrote; the later turn's lines are not
// that note's, so forgetting it leaves them recallable.
it("W-C3R a direct save sent again under its key from a later turn keeps the first turn's lines as its own: forgetting the note by id takes the first turn's line out and leaves the later turn's line recallable (Astra 089809d74f High 1)", async () => {
  const bot = await make('Capture note retry', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const first = await newChat(bot, 'Capture retry first'), later = await newChat(bot, 'Capture retry later'), ask = await newChat(bot, 'Capture retry ask');
  const save = { route: SAVE, body: { text: 'Kiln setting noted.', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3r` } };
  const [saved] = await run(first, [save], undefined, 'Remember the kiln runs at emberloft12.');
  const [again] = await run(later, [save], undefined, 'The bread recipe uses sorrelwheat55.');
  await settle(() => postings(place, 'emberloft12') > 0 && postings(place, 'sorrelwheat55') > 0);
  const forgot = await ownerForgetIds([saved?.result?.noteId]);
  const [gone, kept] = await run(ask, [find('emberloft12'), find('sorrelwheat55')], undefined, 'What do you know about the kiln and the bread?');
  expect({ unsettled, same: again?.result?.noteId === saved?.result?.noteId, forgot, gone: has(gone, 'emberloft12'), kept: has(kept, 'sorrelwheat55') })
    .toEqual({ unsettled: 0, same: true, forgot: [200, true], gone: false, kept: true });
}, 240000);
// Astra 089809d74f High 2: a line holding all the note's words that still waits for its tick (here: the tick of the chat cannot write, a fixture
// trigger on the core file) is not in the index when the note is forgotten; it must not be written into it afterwards.
it("W-C3P a line holding all the words of a note forgotten by id that still waits for its tick is never indexed after the forget answers; a later line of that chat is (control) (Astra 089809d74f High 2)", async () => {
  const bot = await make('Capture note pending', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const said = await newChat(bot, 'Capture pending said'), other = await newChat(bot, 'Capture pending save'), ask = await newChat(bot, 'Capture pending ask');
  await run(said, [], undefined, 'Hello there.');
  await settle(() => windowsOf(said.threadId) > 0);
  const blocked = tickBlock(said.threadId);
  let forgot: unknown[] = [], waiting = -1;
  try {
    await run(said, [], undefined, 'My cat is Tomkin.');
    const [saved] = await run(other, [{ route: SAVE, body: { text: 'cat is Tomkin', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3p` } }], undefined, 'Keep this one.');
    waiting = postings(place, 'tomkin');
    forgot = await ownerForgetIds([saved?.result?.noteId]);
  } finally { tickBlock(null); }
  await run(said, [], undefined, 'The kettle is blue.');
  await settle(() => postings(place, 'kettle') > 0);
  const [after] = await run(ask, [find('Tomkin')], undefined, 'What is my cat called?');
  expect({ unsettled, blocked, waiting, forgot, left: postings(place, 'tomkin'), control: postings(place, 'kettle'), after: has(after, 'Tomkin') })
    .toEqual({ unsettled: 0, blocked: true, waiting: 0, forgot: [200, true], left: 0, control: 1, after: false });
}, 240000);
// Astra c8fbc06e23 High: a note of more than 32 words is matched by all of them; a line holding only its first 32 is not that note.
it("W-C3L a note of 40 words forgotten by id leaves a line holding only 32 of them recallable (Astra c8fbc06e23 High, chat-windows.ts chatWindowsNotesForgotten)", async () => {
  const bot = await make('Capture note long', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const said = await newChat(bot, 'Capture long said'), other = await newChat(bot, 'Capture long save'), ask = await newChat(bot, 'Capture long ask');
  const words = Array.from({ length: 40 }, (_, at) => `lumenword${at + 1}`);
  await run(said, [], undefined, words.slice(0, 32).join(' '));
  await settle(() => postings(place, 'lumenword7') > 0);
  const [saved] = await run(other, [{ route: SAVE, body: { text: words.join(' '), calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-c3l` } }], undefined, 'Keep the list.');
  const forgot = await ownerForgetIds([saved?.result?.noteId]);
  const [kept] = await run(ask, [find('lumenword7')], undefined, 'Which words do you know?');
  expect({ unsettled, saved: saved?.result?.saved, forgot, left: postings(place, 'lumenword7'), kept: has(kept, 'lumenword32') })
    .toEqual({ unsettled: 0, saved: true, forgot: [200, true], left: 1, kept: true });
}, 240000);
// C4d (FABLE :13552 carried, ASTRA :13550 :70): a phrase the owner had the bot forget by words (memory/forget-one.ts, the bot's forgotten-phrase
// list) is not indexed again when the owner says it later, as background learning never saves it again (MAIN-RULING 2026-12-01T08:08Z (5)).
it("W-C4D a phrase forgotten by words and said again later is not indexed again; the same line's other words are not either, a later line without it is (control) (C4d, chat-windows.ts writeBucket)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture forgotten again', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const said = await newChat(bot, 'Capture again said'), ask = await newChat(bot, 'Capture again ask');
  await run(said, [], undefined, 'The pier code is mossgrain61.');
  await settle(() => postings(place, 'mossgrain61') > 0);
  const [forgot] = await run(ask, [{ route: FORGET, body: { words: ['mossgrain61'] } }], undefined, FORGET_LINE);
  await settle(() => postings(place, 'mossgrain61') === 0);
  const gone = postings(place, 'mossgrain61');
  await run(said, [], undefined, 'Again, the pier code is mossgrain61 by the slipway.');
  await run(said, [], undefined, 'The dock code is tidewhelk22.');
  await settle(() => postings(place, 'tidewhelk22') > 0);
  const [after] = await run(ask, [find('mossgrain61')], undefined, 'What is the pier code?');
  expect({ unsettled, forgot: wordsAnswer(forgot), gone, again: postings(place, 'mossgrain61'), slipway: postings(place, 'slipway'), control: postings(place, 'tidewhelk22'), after: has(after, 'mossgrain61') })
    .toEqual({ unsettled: 0, forgot: [200, 1, []], gone: 0, again: 0, slipway: 0, control: 1, after: false });
}, 240000);
const roomOf = async (name: string, member: Bot, project = false) => (await api('POST', '/api/groups', { name, memberIds: [member.id],
  setup: { bulletin: '', defaultResponder: { kind: 'member', botId: member.id } }, ...project ? { channelProject: { goal: 'Keep the fixture desk' } } : {} })).body.group as { id: string; threadId: string };
it("W-CR a line the owner says in a room is indexed to that room's place only and its member finds it there; the member's direct place holds none of it, a bot outside the room finds nothing, the owner's direct line is not answered in the room, and a project room's line is not indexed (MAIN-RULING :13488 (1), memcore/chat-place.ts)", async () => {
  const bot = await make('Capture room member', 'no-limits', 'memcoreseen'), outside = await make('Capture room outsider', 'no-limits', 'memcoreseen');
  const room = await roomOf('Capture family room', bot), desk = await roomOf('Capture project room', bot, true);
  await run(bot, [], undefined, 'My own locker code is quartzfennel58.');
  await settle(() => postings(`direct:${bot.id}`, 'quartzfennel58') > 0);
  await run(bot, [], desk.id, 'The desk keeps the copperwick ledger.');
  await run(bot, [], room.id, 'The family boat Saltmarrow is moored at slip forty one.');
  await settle(() => postings(`room:${room.id}`, 'saltmarrow') > 0);
  const [found, secret] = await run(bot, [find('saltmarrow boat'), find('quartzfennel58')], room.id, 'Where is the family boat moored?');
  const [far] = await run(outside, [find('saltmarrow boat')]);
  expect({ unsettled, room: postings(`room:${room.id}`, 'saltmarrow'), direct: postings(`direct:${bot.id}`, 'saltmarrow'), desk: [postings(`room:${desk.id}`, 'copperwick'), postings(`project:${desk.id}`, 'copperwick'), postings(`direct:${bot.id}`, 'copperwick')],
    found: hitTexts(found).some(text => text.includes('slip forty one')), secret: hitTexts(secret).length, far: hitTexts(far).length })
    .toEqual({ unsettled: 0, room: 1, direct: 0, desk: [0, 0, 0], found: true, secret: 0, far: 0 });
}, 240000);
it("W-CRD a phrase a room member forgot by words is not indexed from that room; the room's later line without it is (control) (C4d for rooms, memcore/chat-place.ts chatWindowBotsIn)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture room forgot', 'no-limits', 'memcoreseen'), room = await roomOf('Capture forgot room', bot), place = `room:${room.id}`;
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['sablethorn37'] } }], undefined, FORGET_LINE);
  await run(bot, [], room.id, 'The shed key is sablethorn37 by the gate.');
  await run(bot, [], room.id, 'The barn key is hollowmere45.');
  await settle(() => postings(place, 'hollowmere45') > 0);
  expect({ unsettled, forgot: wordsAnswer(forgot), again: postings(place, 'sablethorn37'), shed: postings(place, 'shed'), control: postings(place, 'hollowmere45') })
    .toEqual({ unsettled: 0, forgot: [200, 0, []], again: 0, shed: 0, control: 1 });
}, 240000);
it("W-CRF a room line indexed before a member forgets its words by memory_forget leaves the core file and memory_search; the room's other line stays (control) (Astra/Opus 2364edb1d6 High, chat-windows.ts ownRows + forget-one.ts 3b)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture room forget after', 'no-limits', 'memcoreseen'), room = await roomOf('Capture forget after room', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, 'The cellar key is ravenloft83 under the mat.');
  await run(bot, [], room.id, 'The attic key is copperleaf29.');
  await settle(() => postings(place, 'ravenloft83') > 0 && postings(place, 'copperleaf29') > 0);
  const before = postings(place, 'ravenloft83');
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['ravenloft83'] } }], undefined, FORGET_LINE);
  await settle(() => postings(place, 'ravenloft83') === 0);
  const gone = postings(place, 'ravenloft83'), cellar = postings(place, 'cellar');
  const [after] = await run(bot, [find('ravenloft83 cellar key')], room.id, 'Where is that key kept?');
  expect({ unsettled, before, forgot: wordsAnswer(forgot), gone, cellar, control: postings(place, 'copperleaf29'), after: [has(after, 'ravenloft83'), has(after, 'cellar key')] })
    .toEqual({ unsettled: 0, before: 1, forgot: [200, 0, []], gone: 0, cellar: 0, control: 1, after: [false, false] });
}, 240000);
it("W-CRF pasted message: a room line indexed before a member forgets its words leaves the core file; the room's other line stays (control)", async () => {
  const bot = await make('Capture room pasted', 'no-limits', 'memcoreseen'), room = await roomOf('Capture pasted room', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, 'The cellar plan is {"stop":"Visit\\nlarkhollow62"}.');
  await run(bot, [], room.id, 'The attic key is copperleaf47.');
  await settle(() => postings(place, 'cellar') > 0 && postings(place, 'copperleaf47') > 0);
  const before = postings(place, 'cellar');
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['larkhollow62'] } }], undefined, FORGET_LINE);
  await settle(() => postings(place, 'cellar') === 0);
  expect({ unsettled, before, forgot: wordsAnswer(forgot), cellar: postings(place, 'cellar'), control: postings(place, 'copperleaf47') })
    .toEqual({ unsettled: 0, before: 1, forgot: [200, 0, []], cellar: 0, control: 1 });
}, 240000);
it("W-CRA a member's words forget spelled with another apostrophe (U+02BC) than the room line's takes the line's window out of the core file; the room's other line stays (control) (Astra 032b154686 H1, chat-windows.ts chatWindowsRepurged every)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture room apostrophe', 'no-limits', 'memcoreseen'), room = await roomOf('Capture apostrophe room', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, "The rowboat belongs to O'Brienvale at quay nine.");
  await run(bot, [], room.id, 'The skiff is moored by kelpmoor19.');
  await settle(() => postings(place, 'brienvale') > 0 && postings(place, 'kelpmoor19') > 0);
  const before = postings(place, 'brienvale');
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['O\u02BCBrienvale'] } }], undefined, FORGET_LINE);
  await settle(() => postings(place, 'brienvale') === 0);
  expect({ unsettled, before, forgot: wordsAnswer(forgot), gone: postings(place, 'brienvale'), rowboat: postings(place, 'rowboat'), control: postings(place, 'kelpmoor19') })
    .toEqual({ unsettled: 0, before: 1, forgot: [200, 0, []], gone: 0, rowboat: 0, control: 1 });
}, 240000);
it("W-CRR a member's words forget whose window purge cannot run leaves the room line's window owed: the next start re-purges it before any turn; the room's other line stays (control) (Astra 032b154686 H2, forget-one.ts 3b + finishOwedForgets)", async () => {
  const bot = await make('Capture room owed', 'no-limits', 'memcoreseen'), room = await roomOf('Capture owed room', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, 'The gate code is fernlatch52 by the well.');
  await run(bot, [], room.id, 'The shed code is mirrowisp74.');
  await settle(() => postings(place, 'fernlatch52') > 0 && postings(place, 'mirrowisp74') > 0);
  const before = postings(place, 'fernlatch52'), faulted = purgeFault(true);
  let held = -1;
  try {
    await run(bot, [{ route: FORGET, body: { words: ['fernlatch52'] } }], undefined, FORGET_LINE);
    await new Promise(resolve => setTimeout(resolve, 1500));
    held = postings(place, 'fernlatch52');
  } finally { purgeFault(false); }
  await restart();
  expect({ unsettled, before, faulted, held, gone: postings(place, 'fernlatch52'), well: postings(place, 'well'), control: postings(place, 'mirrowisp74') })
    .toEqual({ unsettled: 0, before: 1, faulted: true, held: 1, gone: 0, well: 0, control: 1 });
}, 240000);
it("W-CRP a member's phrase forget (memory_forget {phrase}) takes an indexed room line holding the phrase out of the core file; the room's other line stays (control) (class of Astra 2364edb1d6 High: the phrase path)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture room phrase', 'no-limits', 'memcoreseen'), room = await roomOf('Capture phrase room', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, 'The boathouse code is tallowreed66 by the ramp.');
  await run(bot, [], room.id, 'The pantry code is quillstone31.');
  // a second room line, forgotten by a phrase spelled with another apostrophe (U+02BC, one token) than its own (two tokens) (Astra a725ab79ad)
  await run(bot, [], room.id, "The dinghy belongs to O'Brienmoss.");
  await settle(() => postings(place, 'tallowreed66') > 0 && postings(place, 'quillstone31') > 0 && postings(place, 'brienmoss') > 0);
  const before = [postings(place, 'tallowreed66'), postings(place, 'brienmoss')];
  const [forgot] = await run(bot, [{ route: FORGET, body: { phrase: 'tallowreed66', idempotencyKey: `${Date.now()}-capture-crp` } }], undefined, FORGET_LINE);
  const [variant] = await run(bot, [{ route: FORGET, body: { phrase: 'O\u02BCBrienmoss', idempotencyKey: `${Date.now()}-capture-crp2` } }], undefined, FORGET_LINE);
  await settle(() => postings(place, 'tallowreed66') === 0 && postings(place, 'brienmoss') === 0);
  expect({ unsettled, before, forgot: [phraseAnswer(forgot), phraseAnswer(variant)], gone: [postings(place, 'tallowreed66'), postings(place, 'brienmoss')], ramp: postings(place, 'ramp'), dinghy: postings(place, 'dinghy'), control: postings(place, 'quillstone31') })
    .toEqual({ unsettled: 0, before: [1, 1], forgot: [[200, true], [200, true]], gone: [0, 0], ramp: 0, dinghy: 0, control: 1 });
}, 240000);
it("W-CRO a member's words forget whose window purge cannot run stays owed across a start with the core off, which is refused beside the core file: the next start with the core on re-purges the room line's window; the room's other line stays (control) (Astra 120d108b32 High, forget-one.ts finishOwedForgets)", async () => {
  const bot = await make('Capture room owed off', 'no-limits', 'memcoreseen'), room = await roomOf('Capture owed off room', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, 'The pump code is cindermoth47 by the barn.');
  await run(bot, [], room.id, 'The hatch code is dovesorrel26.');
  await settle(() => postings(place, 'cindermoth47') > 0 && postings(place, 'dovesorrel26') > 0);
  const before = postings(place, 'cindermoth47'), faulted = purgeFault(true);
  let held = -1, offHeld = -1;
  try {
    await run(bot, [{ route: FORGET, body: { words: ['cindermoth47'] } }], undefined, FORGET_LINE);
    await new Promise(resolve => setTimeout(resolve, 1500));
    held = postings(place, 'cindermoth47');
  } finally { purgeFault(false); }
  // one start with the core switched off: beside the core file it is refused before any turn and changes nothing (DESIGN-MEMINT-SWITCHOFF-1026
  // R1, memory/routes.ts memcoreOpenAtStart, before finishOwedForgets), then the core is on again
  const off = join(fixture.info.dataDir, 'memcore-switch-off');
  let refused = '';
  writeFileSync(off, '1');
  try { await restart(); refused = 'started'; } catch { refused = readFileSync(fixture.info.logPath, 'utf8').includes('MEMORY_CORE_NEEDS_SWITCH') ? 'MEMORY_CORE_NEEDS_SWITCH' : 'other'; }
  finally { offHeld = postings(place, 'cindermoth47'); rmSync(off, { force: true }); await restart(); }
  // the owed rows are gone once the core-on start finished them (a build that never deletes them would redo the forget at every start)
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  let owedLeft = -1;
  try { owedLeft = Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)}`).get() as { n: number }).n); } finally { db.close(); }
  expect({ unsettled, before, faulted, held, refused, offHeld, gone: postings(place, 'cindermoth47'), barn: postings(place, 'barn'), control: postings(place, 'dovesorrel26'), owedLeft })
    .toEqual({ unsettled: 0, before: 1, faulted: true, held: 1, refused: 'MEMORY_CORE_NEEDS_SWITCH', offHeld: 1, gone: 0, barn: 0, control: 1, owedLeft: 0 });
}, 300000);
const roomWith = async (name: string, members: Bot[]) => (await api('POST', '/api/groups', { name, memberIds: members.map(member => member.id),
  setup: { bulletin: '', defaultResponder: { kind: 'member', botId: members[0]!.id } } })).body.group as { id: string; threadId: string };
it('owner recall flags keep the first member’s flagged lines out of the second member’s memory_search', async () => {
  const first = await make('Birch', 'no-limits', 'memcoreseen'), second = await make('Elm', 'no-limits', 'memcoreseen');
  const room = await roomWith('Recall flags', [first, second]);
  await run(first, [], room.id, '@Birch note the copperorchid.');
  await run(first, [], room.id, '@Birch note the copperdaisy.');
  const ask = () => run(second, [find('copperorchid copperdaisy')], room.id, '@Elm which flowers?');
  await settle(() => postings(`room:${room.id}`, 'copperdaisy') > 0);
  const [before] = await ask();
  expect([has(before, 'copperorchid'), has(before, 'copperdaisy')]).toEqual([true, true]);
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'));
  try {
    const replies = db.prepare("SELECT json_extract(json,'$.from.botId') AS bot FROM messages WHERE thread_id=? AND role='bot' AND kind='text' ORDER BY seq");
    expect(replies.all(room.threadId).map(row => row.bot)).toEqual([first.id, first.id, second.id]);
    const flag = db.prepare("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json(?)) WHERE thread_id=? AND role='user' AND text LIKE ?");
    expect(flag.run('true', room.threadId, '%copperorchid%').changes).toBe(1);
    expect(flag.run('"forgotten"', room.threadId, '%copperdaisy%').changes).toBe(1);
  } finally { db.close(); }
  const [after] = await ask();
  expect(unsettled).toBe(0);
  expect(after).toMatchObject({ status: 200, result: { hits: [] } });
  expect(hitTexts(after)).toEqual([]);
}, 240000);

/** Stops the server, edits its data folder (a fixture: the room shapes no owner route makes on its own), starts it again. */
async function whileStopped(edit: () => void) {
  await fixture.stop();
  try { edit(); } finally { await restart(); }
}
it("W-CRX a line the owner says in a room that is not heard in full by every member is not indexed anywhere: a pair room, a room with a restricted audience, a room split per member, a room task that is not the room's chat; an ordinary room's line is (control) (Astra 120d108b32 High, memcore/chat-place.ts sharedRoom + ownerChat)", async () => {
  const bot = await make('Capture audience', 'no-limits', 'memcoreseen'), peer = await make('Capture audience peer', 'no-limits', 'memcoreseen');
  const open = await roomOf('Capture audience open', bot), pair = await roomWith('Capture audience pair', [bot, peer]);
  const restricted = await roomOf('Capture audience restricted', bot), split = await roomOf('Capture audience split', bot);
  const tasked = await roomOf('Capture audience task', bot);
  const task = await api('POST', `/api/groups/${tasked.id}/tasks`, { title: 'Capture side task' });
  await whileStopped(() => {
    const file = join(fixture.info.dataDir, 'groups.json'), groups = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(groups.find((group: any) => group.id === pair.id), { dm: true });
    Object.assign(groups.find((group: any) => group.id === restricted.id), { dmAudience: { kind: 'isolated' } });
    Object.assign(groups.find((group: any) => group.id === split.id), { partitionedFor: { [bot.id]: { kind: 'isolated' } } });
    writeFileSync(file, JSON.stringify(groups));
  });
  const rows: Array<[string, string, string]> = [[pair.id, 'gorsevale44', ''], [restricted.id, 'pikelantern52', ''], [split.id, 'hazelquoin63', '']];
  // each line is only said (the capture runs at its commit, message-db.ts): a room whose member does not answer the owner there (the split room)
  // starts no engine turn. Each line is stored as the owner's typed line and not queued, so a row cannot pass by a line the room refused or held.
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), '[]');
  const said: unknown[] = [];
  const say = async (roomId: string, word: string, thread?: string) => {
    const posted = await api('POST', `/api/groups/${roomId}/messages`, { text: `The fixture code is ${word} here.`, ...thread ? { threadId: thread } : {} });
    said.push(posted.status === 202 ? 202 : `${posted.status} ${posted.body?.error}`);
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { said.push((db.prepare("SELECT json_extract(json,'$.role') AS role, json_extract(json,'$.queued') AS queued, json_extract(json,'$.memoryOff') AS off FROM messages WHERE text LIKE ?").all(`%${word}%`) as Array<{ role: unknown; queued: unknown; off: unknown }>).map(row => `${row.role}:${row.queued ?? false}:${row.off ?? false}`).join(',')); }
    finally { db.close(); }
    const until = Date.now() + 15000;
    while ((await api('GET', '/api/bots')).body.bots.some((entry: any) => entry.busy === true) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  };
  for (const [roomId, word, thread] of rows) await say(roomId, word, thread || undefined);
  // a room task: the owner's line said while it is the room's chat (index.ts takes owner lines only there) is indexed; once the room moves
  // to another task it is a task that is not the room's chat, and its line is neither answered in the room nor kept in the index
  await say(tasked.id, 'mulchbright86', task.body?.task?.threadId);
  await settle(() => postings(`room:${tasked.id}`, 'mulchbright86') > 0);
  const taskBefore = postings(`room:${tasked.id}`, 'mulchbright86');
  const next = await api('POST', `/api/groups/${tasked.id}/tasks`, { title: 'Capture next task' });
  const [taskAsked] = await run(bot, [find('mulchbright86')], tasked.id, 'What was the fixture code?');
  await say(open.id, 'ambermint31');
  await settle(() => postings(`room:${open.id}`, 'ambermint31') > 0 && rows.every(([roomId, word]) => postings(`room:${roomId}`, word) > 0));
  const where = (roomId: string, word: string) => [postings(`room:${roomId}`, word), postings(`direct:${bot.id}`, word), postings(`direct:${peer.id}`, word)];
  expect({ unsettled, setup: [task.status, next.status], said, pair: where(pair.id, 'gorsevale44'), restricted: where(restricted.id, 'pikelantern52'), split: where(split.id, 'hazelquoin63'),
    task: [taskBefore, has(taskAsked, 'mulchbright86'), ...where(tasked.id, 'mulchbright86')], control: postings(`room:${open.id}`, 'ambermint31') })
    .toEqual({ unsettled: 0, setup: [201, 201], said: Array(5).fill([202, 'user:false:false']).flat(), pair: [0, 0, 0], restricted: [0, 0, 0], split: [0, 0, 0], task: [1, false, 0, 0, 0], control: 1 });
}, 300000);
it("W-CRD2 a phrase forgotten by words by a room's SECOND member is not indexed from that room; the room's later line without it is (control) (Astra 120d108b32 High, memcore/chat-place.ts chatWindowBotsIn every member)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const first = await make('Capture room first', 'no-limits', 'memcoreseen'), second = await make('Capture room second', 'no-limits', 'memcoreseen');
  // the forget is said in the second member's own chat before the room exists (a member of a shared room gets no memory mount in its own chat)
  const [forgot] = await run(second, [{ route: FORGET, body: { words: ['thistlegrove58'] } }], undefined, FORGET_LINE);
  const room = await roomWith('Capture two member room', [first, second]), place = `room:${room.id}`;
  await run(first, [], room.id, 'The loft key is thistlegrove58 by the stair.');
  await run(first, [], room.id, 'The cart key is brindlemoor67.');
  await settle(() => postings(place, 'brindlemoor67') > 0);
  expect({ unsettled, forgot: wordsAnswer(forgot), again: postings(place, 'thistlegrove58'), stair: postings(place, 'stair'), control: postings(place, 'brindlemoor67') })
    .toEqual({ unsettled: 0, forgot: [200, 0, []], again: 0, stair: 0, control: 1 });
}, 240000);
it("W-C4S a phrase the owner forgot in Settings and said again later is not indexed again, in a bot's chat or a room; a later line without it is (control) (SITES r15: Settings phrase forget feeds every bot's forgotten list, memory/settings.ts memcoreChats)", async () => {
  const bot = await make('Capture settings again', 'no-limits', 'memcoreseen'), room = await roomOf('Capture settings again room', bot), place = `direct:${bot.id}`;
  // a second bot: the owner's forget reaches every bot, so the phrase is on each bot's list, not on one (Astra r15 pass 1)
  const other = await make('Capture settings again other', 'no-limits', 'memcoreseen');
  const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'larchquill49', idempotencyKey: `${Date.now()}-capture-c4s` });
  await run(bot, [], undefined, 'Again, the cabin code is larchquill49 by the porch.');
  await run(bot, [], room.id, 'The family cabin code is larchquill49 too.');
  await run(other, [], undefined, 'The shed code is larchquill49 as well.');
  await run(other, [], undefined, 'The shed lamp is tawnyplover57.');
  await run(bot, [], undefined, 'The boat code is reedmallow36.');
  await run(bot, [], room.id, 'The family boat code is reedmallow36.');
  await settle(() => postings(place, 'reedmallow36') > 0 && postings(`room:${room.id}`, 'reedmallow36') > 0 && postings(`direct:${other.id}`, 'tawnyplover57') > 0);
  expect({ unsettled, forgot: [answer.status, answer.body?.result?.stored ?? answer.body?.stored], again: [postings(place, 'larchquill49'), postings(`room:${room.id}`, 'larchquill49'), postings(`direct:${other.id}`, 'larchquill49')], porch: postings(place, 'porch'),
    control: [postings(place, 'reedmallow36'), postings(`room:${room.id}`, 'reedmallow36'), postings(`direct:${other.id}`, 'tawnyplover57')] })
    .toEqual({ unsettled: 0, forgot: [200, true], again: [0, 0, 0], porch: 0, control: [1, 1, 1] });
}, 240000);
/** Makes every write to the forgotten-phrase list in messages.db fail (an ABORT trigger, the way a full disk or a locked file fails it). The list is
 *  rows of transcript_index_state (q1026-stepback25): the trigger is on that table, for the list's rows only. */
function listFault(on: boolean): boolean {
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(on ? `CREATE TRIGGER capture_fixture_list_fault BEFORE INSERT ON transcript_index_state WHEN substr(NEW.name,1,${FORGOTTEN_PHRASE_KEY.length})='${FORGOTTEN_PHRASE_KEY}' BEGIN SELECT RAISE(ABORT,'fixture list fault'); END` : 'DROP TRIGGER capture_fixture_list_fault');
    return true;
  } catch { return false; }
  finally { db.close(); }
}
/** Whether a chat's stored rows still hold `term` (messages.db, the chat itself, not the index). */
const chatHolds = (threadId: string, term: string) => ownerRows(threadId).some(row => row.text.includes(term));
it("W-C4F the owner's Settings phrase forget whose forgotten-list write fails does not answer stored and changes no chat; the same key sent again once the list can be written answers stored, the line stays in the chat (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1) and its words leave the index, and the phrase said again is not indexed (Astra a58a16da2c High, memory/settings.ts memcoreChats + door.ts owner door)", async () => {
  const bot = await make('Capture list fault', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  await run(bot, [], undefined, 'The gate phrase is quillbramble63 by the pond.');
  await settle(() => postings(place, 'quillbramble63') > 0);
  const key = `${Date.now()}-capture-c4f`;
  const forget = async () => { const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'quillbramble63', idempotencyKey: key }); return [answer.status, answer.body?.result?.stored ?? answer.body?.stored]; };
  const planted = listFault(true);
  let faulted: unknown[] = [], untouched = false;
  try { faulted = await forget(); untouched = chatHolds(bot.threadId, 'quillbramble63'); }
  finally { listFault(false); }
  const retried = await forget();
  // r4 Opus Medium: the retried forget itself takes the words out of the index, before they are said again
  expect(postings(place, 'quillbramble63'), 'W-C4F left in the index by the retried forget, before the re-say').toBe(0);
  await run(bot, [], undefined, 'Again, the gate phrase is quillbramble63.');
  await run(bot, [], undefined, 'The pond lamp is sedgewren41.');
  await settle(() => postings(place, 'sedgewren41') > 0);
  // a Forget never rewrites the owner's chat (_small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511/:34571): the line is kept;
  // `again` counts every window of the place, the kept first line's too, so the retried forget is proven by the words leaving the index
  expect({ unsettled, planted, faulted, untouched, retried, kept: chatHolds(bot.threadId, 'quillbramble63 by the pond'), again: postings(place, 'quillbramble63'), control: postings(place, 'sedgewren41') })
    .toEqual({ unsettled: 0, planted: true, faulted: [200, false], untouched: true, retried: [200, true], kept: true, again: 0, control: 1 });
}, 240000);
// W-C4FT (ASTRA :15194 / FABLE :15192 Medium 1, memory/routes.ts memcoreChats): the same failed list write through the bot's own phrase forget
// (memory_forget {phrase} in the owner's turn). Its answer is hidden behind the stop-first 409, so the row judges what it did: the chat is not
// rewritten while the list cannot be written (base a58a16da2c swept the chat first, then threw at the list), the retry once it can be written
// takes the words out of the index and keeps the chat line (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1), and the phrase said again is not indexed.
it("W-C4FT the bot's own phrase forget whose forgotten-list write fails changes no chat; sent again once the list can be written the line stays in the chat and its words leave the index, and the phrase said again is not indexed (ASTRA :15194, memory/routes.ts memcoreChats)", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Capture tool list fault', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  await run(bot, [], undefined, 'The shed phrase is marrowfinch57 by the gate.');
  await settle(() => postings(place, 'marrowfinch57') > 0);
  const key = `${Date.now()}-capture-c4ft`;
  const planted = listFault(true);
  let faulted: unknown[] = [], untouched = false;
  try {
    const [call] = await run(bot, [{ route: FORGET, body: { phrase: 'marrowfinch57', idempotencyKey: key } }], undefined, FORGET_LINE);
    faulted = phraseAnswer(call);
    // The failed list write leaves the chat intact while the asking turn receives the outcome.
    await new Promise(resolve => setTimeout(resolve, 2000));
    untouched = chatHolds(bot.threadId, 'marrowfinch57 by the gate');
  } finally { listFault(false); }
  const [again] = await run(bot, [{ route: FORGET, body: { phrase: 'marrowfinch57', idempotencyKey: key } }], undefined, FORGET_LINE);
  await settle(() => postings(place, 'marrowfinch57') === 0);
  // a Forget never rewrites the owner's chat (ADDENDUM 2 item 1, MAIN-RULING :34511/:34571); `said` below counts the kept line's window too
  const kept = chatHolds(bot.threadId, 'marrowfinch57 by the gate'), left = postings(place, 'marrowfinch57');
  await run(bot, [], undefined, 'Again, the shed phrase is marrowfinch57.');
  await run(bot, [], undefined, 'The gate lamp is tansyrook38.');
  await settle(() => postings(place, 'tansyrook38') > 0);
  expect({ unsettled, planted, faulted, untouched, retried: phraseAnswer(again), kept, left, said: postings(place, 'marrowfinch57'), control: postings(place, 'tansyrook38') })
    .toEqual({ unsettled: 0, planted: true, faulted: [200, false], untouched: true, retried: [200, true], kept: true, left: 0, said: 0, control: 1 });
}, 240000);
// DESIGN-CAPTURE-FORGETID-1026 rev4 (MAIN-RULING :15101, base 64dadd6a9a). Section A: the lines a saved note keeps as its own (win_source) are the
// ids its turn's dispatch was started with (index.ts S2 -> routes.ts -> door.ts), never the chat read by position. Section B: a forget by id reads
// the chat rows themselves (every row at or after a chat's fence in the note's place), so a line the index or the in-process dirty set does not
// hold (a tick lost by a restart) is hidden too, and a chat whose purge a crash lost keeps no posting (B3).
const coreFile = () => join(fixture.info.dataDir, 'memcore.db');
/** The win_source ids kept for a note's record, read from the core file (null: no table, a build without it). */
function sourceIdsOf(noteOrHeld: { record?: string; text: string }): string[] | null {
  if (!existsSync(coreFile())) return null;
  const db = openSqlite(coreFile(), { readOnly: true });
  try {
    const record = noteOrHeld.record ?? String((db.prepare('SELECT record FROM notes WHERE text=? UNION SELECT record FROM held WHERE text=?').get(noteOrHeld.text, noteOrHeld.text) as { record?: string } | undefined)?.record ?? '');
    return (db.prepare('SELECT id FROM win_source WHERE record=? ORDER BY id').all(record) as Array<{ id: string }>).map(row => String(row.id));
  } catch { return null; }
  finally { db.close(); }
}
/** The record of a note or held save with these words, read from the core file ('' when there is none). */
function recordOf(text: string): string {
  if (!existsSync(coreFile())) return '';
  const db = openSqlite(coreFile(), { readOnly: true });
  try { return String((db.prepare('SELECT record FROM notes WHERE text=? UNION SELECT record FROM held WHERE text=?').get(text, text) as { record?: string } | undefined)?.record ?? ''); }
  catch { return ''; }
  finally { db.close(); }
}
/** The owner rows of a chat, oldest first (id and text), read from messages.db. */
function ownerRows(threadId: string): Array<{ id: string; text: string; queued: boolean }> {
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return (db.prepare('SELECT json FROM messages WHERE thread_id=? AND json_valid(json) ORDER BY seq').all(threadId) as Array<{ json: string }>).map(row => JSON.parse(row.json))
    .filter((row: any) => row.role === 'user').map((row: any) => ({ id: String(row.id), text: String(row.text ?? ''), queued: Boolean(row.queued) })); }
  finally { db.close(); }
}
// W-S4 (rev4 A1/A4, Q-C3c; FABLE :15148/:15192 H1, ASTRA :15194): the owner's line S typed while the saving turn runs is steered INTO that turn
// (memcoresteer: an engine that takes a line mid-turn), so S is a chat row right after the asked line A when the bot saves. The note keeps
// exactly A (the dispatch ids, index.ts S2), so its forget by id takes A out and leaves S recallable. Base read the chat's newest run of owner
// rows by position (M-POS): it kept S too and the forget hid a line the note never came from. r22: S is sent once the engine holds the turn
// (the { wait } step's .reached marker); sent earlier the turn is admitted but not dispatched and S is queued (r21's attempt).
it("W-S4 a note saved in the owner's turn keeps exactly the line the turn was started with: a line the owner sends while the turn runs is not kept, so forgetting the note by id leaves it recallable and takes the asked line out (rev4 A, Q-C3c)", async () => {
  const bot = await make('Capture steer', 'no-limits', 'memcoresteer'), place = `direct:${bot.id}`;
  const chat = await newChat(bot, 'Capture steer said'), ask = await newChat(bot, 'Capture steer ask');
  const go = `capture-s4-${Date.now()}`;
  let steerAnswer: any, rowBeforeSave = false;
  const steered = 'Also the shed key hangs on hook mallowpine58.';
  const [saved] = await run(chat, [{ wait: go }, { route: SAVE, body: { text: 'Garage door: code thistle nine nine.', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-s4` } }], undefined, 'My garage opens with thistlecode99.', async () => {
    // r22: the line goes in once the engine holds the turn (its { wait } step reached): before that the turn is admitted (busy) but not
    // dispatched, it has no memory receipt yet, and the line is queued behind it
    for (const until = Date.now() + 30000; !existsSync(join(fixture.info.dataDir, `${go}.reached`)) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    steerAnswer = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: chat.threadId, text: steered })).body;
    for (const until = Date.now() + 30000; !ownerRows(chat.threadId).some(row => row.text === steered) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    rowBeforeSave = ownerRows(chat.threadId).some(row => row.text === steered);
    // the steered line may run as a turn of its own after this one: it calls nothing
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), '[]');
    writeFileSync(join(fixture.info.dataDir, go), '');
  });
  const idleBy = Date.now() + 30000;
  while ((await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true && Date.now() < idleBy) await new Promise(resolve => setTimeout(resolve, 100));
  const rows = ownerRows(chat.threadId), asked = rows.find(row => row.text.includes('thistlecode99')), sent = rows.find(row => row.text === steered);
  // the steered line runs as its own turn once the first ends, then both are indexed
  await settle(() => postings(place, 'thistlecode99') > 0 && postings(place, 'mallowpine58') > 0);
  const kept = sourceIdsOf({ text: 'Garage door: code thistle nine nine.' });
  const forgot = await ownerForgetIds([saved?.result?.noteId]);
  const [gone, still] = await run(ask, [find('thistlecode99'), find('mallowpine58')], undefined, 'What do you know about the garage and the shed?');
  // the typed line went INTO the running turn (a chat row before the save), so a read of the chat's newest owner rows takes it too
  expect({ intoTurn: steerAnswer?.steered === true && steerAnswer?.queued !== true, rowBeforeSave }, JSON.stringify(steerAnswer)).toEqual({ intoTurn: true, rowBeforeSave: true });
  expect({ unsettled, saved: saved?.result?.saved, sentIsRow: Boolean(sent), kept, forgot, asked: has(gone, 'thistlecode99'), steered: has(still, 'mallowpine58') })
    .toEqual({ unsettled: 0, saved: true, sentIsRow: true, kept: [asked?.id], forgot: [200, true], asked: false, steered: true });
}, 300000);
// W-SC1 (section C, SEAN YES :15131, R1): "remember my dog" + a line steered into the running turn "his name is Rex", note "The owner's dog is Rex".
// The forget by id takes the asked line out (its dispatch id) and, being stored, lists the steered line ("Also remembered"), which holds half
// of the note's key words (dog, rex) in other words; it lists no line sharing only stopwords (the tea line of the same window: "the", "is"),
// no line of another bot's place, and no line holding fewer than half the key words ("code" of gate/code/sorrelfen31). The owner's one action
// (lines-forget) on exactly the listed ids takes it out of recall; a forget whose key words no other line holds enough of answers without `also`.
it("W-SC1 a stored forget by id lists the owner's other lines that still hold the note's words ('Also remembered'), only those, and the owner's 'Forget these too' takes exactly them out of recall (section C)", async () => {
  const bot = await make('Capture also', 'no-limits', 'memcoresteer'), place = `direct:${bot.id}`, elsewhere = await make('Capture also other', 'no-limits', 'memcoreseen');
  const chat = await newChat(bot, 'Capture also said'), ask = await newChat(bot, 'Capture also ask'), gate = await newChat(bot, 'Capture also gate'), away = await newChat(elsewhere, 'Capture also away');
  await run(chat, [], undefined, 'The tea is with lemonbrisk62.');
  await run(away, [], undefined, 'Rex is the neighbour cat larchmew15.');
  const go = `capture-sc1-${Date.now()}`, steered = 'His name is Rex.';
  let steerAnswer: any;
  const [saved] = await run(chat, [{ wait: go }, { route: SAVE, body: { text: "The owner's dog is Rex", calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-sc1` } }], undefined, 'Remember my dog.', async () => {
    for (const until = Date.now() + 30000; !existsSync(join(fixture.info.dataDir, `${go}.reached`)) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    steerAnswer = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: chat.threadId, text: steered })).body;
    for (const until = Date.now() + 30000; !ownerRows(chat.threadId).some(row => row.text === steered) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), '[]');
    writeFileSync(join(fixture.info.dataDir, go), '');
  });
  const idleBy = Date.now() + 30000;
  while ((await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true && Date.now() < idleBy) await new Promise(resolve => setTimeout(resolve, 100));
  await run(gate, [], undefined, 'The bike code is plumcrest47.');
  const [gateSaved] = await run(gate, [{ route: SAVE, body: { text: 'Gate code sorrelfen31', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-sc1g` } }], undefined, 'My gate code is sorrelfen31.');
  await settle(() => postings(place, 'rex') > 0 && postings(place, 'lemonbrisk62') > 0 && postings(place, 'sorrelfen31') > 0 && postings(place, 'plumcrest47') > 0 && postings(`direct:${elsewhere.id}`, 'larchmew15') > 0);
  const line = ownerRows(chat.threadId).find(row => row.text === steered);
  const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved?.result?.noteId] })).body;
  const answer = forgot?.result ?? forgot;
  const [listed] = await run(ask, [find('Rex')], undefined, 'Is my dog still known?');
  const also = await api('POST', '/api/memory/action', { action: 'lines-forget', lines: (answer?.also ?? []).map((entry: any) => ({ id: entry.id, threadId: entry.threadId })) });
  const [gone, kept] = await run(ask, [find('Rex'), find('lemonbrisk62')], undefined, 'And now?');
  const gateForgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [gateSaved?.result?.noteId] })).body;
  const gateAnswer = gateForgot?.result ?? gateForgot;
  expect({ intoTurn: steerAnswer?.steered === true, saved: saved?.result?.saved, gateSaved: gateSaved?.result?.saved }, JSON.stringify(steerAnswer)).toEqual({ intoTurn: true, saved: true, gateSaved: true });
  expect({ unsettled, stored: answer?.stored, also: answer?.also, listedRecallable: has(listed, steered), forgetToo: [also.status, also.body?.result?.stored ?? also.body?.stored], rex: postings(place, 'rex'), gone: has(gone, steered), kept: has(kept, 'lemonbrisk62'), away: postings(`direct:${elsewhere.id}`, 'larchmew15') > 0, gateStored: gateAnswer?.stored, gateAlso: 'also' in (gateAnswer ?? {}) })
    .toEqual({ unsettled: 0, stored: true, also: [{ id: line?.id, threadId: chat.threadId, text: steered }], listedRecallable: true, forgetToo: [200, true], rex: 0, gone: false, kept: true, away: true, gateStored: true, gateAlso: false });
}, 300000);
// W-S5 + W-S5b (rev4 A3): an owner-typed save that is held (a bot below No limits) keeps its turn's line too, so approving and then forgetting it by
// id takes a paraphrased line out; a declined held save keeps no line ids. Base kept ids only for a direct save.
it("W-S5 a held owner-typed save keeps its turn's line: approved then forgotten by id, the paraphrased line leaves recall; a declined held save keeps no line ids (rev4 A3)", async () => {
  const bot = await make('Capture held', 'ask', 'memcoreseen'), place = `direct:${bot.id}`;
  const chat = await newChat(bot, 'Capture held said'), other = await newChat(bot, 'Capture held decline'), ask = await newChat(bot, 'Capture held ask');
  const [held] = await run(chat, [{ route: SAVE, body: { text: 'Locker: quill marsh seventy one.', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-s5` } }], undefined, 'My gym locker is quillmarsh71.');
  const [declinedHeld] = await run(other, [{ route: SAVE, body: { text: 'Bike rack: slot ember four.', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-s5b` } }], undefined, 'My bike rack slot is emberfour4.');
  await settle(() => postings(place, 'quillmarsh71') > 0);
  // the held row's record is read before the decline deletes that row, so the after count is of the same record
  const declinedRecord = recordOf('Bike rack: slot ember four.');
  const declineBefore = sourceIdsOf({ record: declinedRecord, text: '' })?.length ?? -1;
  const declined = await api('POST', '/api/memory/action', { action: 'held-decline', heldIds: [declinedHeld?.result?.heldId] });
  const declineAfter = sourceIdsOf({ record: declinedRecord, text: '' })?.length ?? -1;
  const approved = await api('POST', '/api/memory/action', { action: 'held-approve', heldIds: [held?.result?.heldId] });
  const noteId = approved.body?.result?.results?.[0]?.noteId ?? approved.body?.results?.[0]?.noteId;
  const [before] = await run(ask, [find('quillmarsh71')], undefined, 'Which locker is mine?');
  const forgot = await ownerForgetIds([noteId]), left = postings(place, 'quillmarsh71');
  const [after] = await run(ask, [find('quillmarsh71')], undefined, 'Is my locker still known?');
  expect({ unsettled, held: held?.result?.pendingReview, declined: declined.status, declineBefore, declineAfter, approved: typeof noteId, before: has(before, 'quillmarsh71'), forgot, left, after: has(after, 'quillmarsh71') })
    .toEqual({ unsettled: 0, held: true, declined: 200, declineBefore: 1, declineAfter: 0, approved: 'string', before: true, forgot: [200, true], left: 0, after: false });
}, 300000);
// W-S5c (rev4 A3, GAP-CHECK 6): turn A holds a save; a later turn B sends the same save again (same key and words, holdSave returns A's row): B's
// line is not kept as the note's, so forgetting the approved note by id takes A's paraphrased line out and leaves B's line recallable.
it("W-S5c a held save sent again under its key from a later turn keeps only the first turn's line: approved then forgotten by id, the first line leaves recall and the later turn's line stays (rev4 A3, M-HELDRETRY)", async () => {
  const bot = await make('Capture held retry', 'ask', 'memcoreseen'), place = `direct:${bot.id}`;
  const first = await newChat(bot, 'Capture held retry first'), later = await newChat(bot, 'Capture held retry later'), ask = await newChat(bot, 'Capture held retry ask');
  const save = { route: SAVE, body: { text: 'Studio: loft key under the copper pot.', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-s5c` } };
  const [held] = await run(first, [save], undefined, 'The studio key is coppernook37.');
  const [again] = await run(later, [save], undefined, 'My studio playlist is velvetrook28.');
  await settle(() => postings(place, 'coppernook37') > 0 && postings(place, 'velvetrook28') > 0);
  const approved = await api('POST', '/api/memory/action', { action: 'held-approve', heldIds: [held?.result?.heldId] });
  const noteId = approved.body?.result?.results?.[0]?.noteId ?? approved.body?.results?.[0]?.noteId;
  const forgot = await ownerForgetIds([noteId]);
  const [gone, kept] = await run(ask, [find('coppernook37'), find('velvetrook28')], undefined, 'What about the studio?');
  expect({ unsettled, same: again?.result?.heldId === held?.result?.heldId, forgot, gone: has(gone, 'coppernook37'), kept: has(kept, 'velvetrook28') })
    .toEqual({ unsettled: 0, same: true, forgot: [200, true], gone: false, kept: true });
}, 300000);
// W-D4 (rev4 B1, firstSeen): a new chat's first line, whose tick cannot write (so the chat has no win_since row yet, only the in-process firstSeen
// fence), holds every word of a note forgotten by id: it is hidden, and the chat's next line is indexed without it (control on base: base's dirty
// loop read it; M-NOFIRST proves the firstSeen leg).
it("W-D4 a chat's first line still pending in firstSeen (no win_since row yet) holding all a note's words is hidden by its forget by id; the chat's next line is indexed (control) (rev4 B1, M-NOFIRST)", async () => {
  const bot = await make('Capture first fence', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const fresh = await newChat(bot, 'Capture first fence said'), other = await newChat(bot, 'Capture first fence save'), ask = await newChat(bot, 'Capture first fence ask');
  // the core file and its window table exist before the fixture trigger goes on (this row may run alone)
  await run(ask, [], undefined, 'Good evening.');
  await settle(() => windowsOf(ask.threadId) > 0);
  const blocked = tickBlock(fresh.threadId);
  let forgot: unknown[] = [], fenced = -1;
  try {
    await run(fresh, [], undefined, 'My heron is named Pebblequist.');
    fenced = windowsOf(fresh.threadId);
    const [saved] = await run(other, [{ route: SAVE, body: { text: 'heron is named Pebblequist', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-d4` } }], undefined, 'Keep that about the bird.');
    forgot = await ownerForgetIds([saved?.result?.noteId]);
  } finally { tickBlock(null); }
  await run(fresh, [], undefined, 'The pond is calm.');
  await settle(() => postings(place, 'calm') > 0);
  const [after] = await run(ask, [find('Pebblequist')], undefined, 'What is my heron called?');
  expect({ unsettled, blocked, fenced, forgot, left: postings(place, 'pebblequist'), control: postings(place, 'calm'), after: has(after, 'Pebblequist') })
    .toEqual({ unsettled: 0, blocked: true, fenced: 0, forgot: [200, true], left: 0, control: 1, after: false });
}, 300000);
// W-D1 (rev4 B1, Q-C3d): a line holding every word of the note was committed after the chat's fence, but its tick was lost to a restart (the
// in-process dirty set is gone, the index never held it). Base asked only the index and the dirty set, so the forget missed it and the chat's next
// line re-cut its bucket and indexed it after stored:true.
it("W-D1 a line holding all a note's words whose index tick a restart lost is hidden by the note's forget by id: the chat's next line re-cuts its bucket without it; that next line is indexed (control) (rev4 B1)", async () => {
  const bot = await make('Capture lost tick', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const said = await newChat(bot, 'Capture lost said'), other = await newChat(bot, 'Capture lost save'), ask = await newChat(bot, 'Capture lost ask');
  await run(said, [], undefined, 'Good morning.');
  await settle(() => windowsOf(said.threadId) > 0);
  const blocked = tickBlock(said.threadId);
  let waiting = -1;
  try { await run(said, [], undefined, 'My owl is called Wickerbloom.'); waiting = postings(place, 'wickerbloom'); await restart(); }
  finally { tickBlock(null); }
  const [saved] = await run(other, [{ route: SAVE, body: { text: 'owl is called Wickerbloom', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-d1` } }], undefined, 'Keep that about the bird.');
  const forgot = await ownerForgetIds([saved?.result?.noteId]);
  await run(said, [], undefined, 'The lamp is green.');
  await settle(() => postings(place, 'green') > 0);
  const [after] = await run(ask, [find('Wickerbloom')], undefined, 'What is my owl called?');
  expect({ unsettled, blocked, waiting, forgot, left: postings(place, 'wickerbloom'), control: postings(place, 'green'), after: has(after, 'Wickerbloom') })
    .toEqual({ unsettled: 0, blocked: true, waiting: 0, forgot: [200, true], left: 0, control: 1, after: false });
}, 300000);
// W-D2 (rev4 B1; FABLE :15148/:15192 H2): line L holding all of a note's words is said while its chat is excluded from memory, so the index
// tick passes over L's bucket and writes nothing (and keeps no mark of it). The note (saved in another chat) is forgotten by id; then the chat
// is included again and a new line re-cuts L's bucket. Base searched the index and the in-process dirty set only, found nothing of L, and
// the re-cut indexed it. B1 reads the chat rows from the fence, excluded or not.
it("W-D2 a line holding all a note's words said while its chat was excluded is hidden by the note's forget by id: once the chat is included again the next line re-cuts its bucket without it; that next line is indexed (control) (rev4 B1, excluded chat)", async () => {
  const bot = await make('Capture excluded chat', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const chat = await newChat(bot, 'Capture excluded said'), other = await newChat(bot, 'Capture excluded save');
  await run(chat, [], undefined, 'The porch lamp is primrosehatch12.');
  await settle(() => postings(place, 'primrosehatch12') > 0);
  const excluded = (await api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [chat.threadId] })).status;
  await run(chat, [], undefined, 'Our boat code is wrenfallow27.');
  // the tick passes over the excluded chat's bucket (it writes nothing and marks nothing)
  await new Promise(resolve => setTimeout(resolve, 1000));
  const whileExcluded = postings(place, 'wrenfallow27');
  const [saved] = await run(other, [{ route: SAVE, body: { text: 'boat code is wrenfallow27', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-d2` } }], undefined, 'Note the boat.');
  const forgot = await ownerForgetIds([saved?.result?.noteId]);
  const included = (await api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [] })).status;
  await run(chat, [], undefined, 'The porch mat is sagebloom19.');
  await settle(() => postings(place, 'sagebloom19') > 0);
  expect({ unsettled, excluded, whileExcluded, saved: saved?.result?.saved, forgot, included, left: postings(place, 'wrenfallow27'), control: postings(place, 'sagebloom19') })
    .toEqual({ unsettled: 0, excluded: 200, whileExcluded: 0, saved: true, forgot: [200, true], included: 200, left: 0, control: 1 });
}, 300000);

// W-D7 (rev4 B3): a chat holding an indexed copy of a note's words is deleted while its purge cannot run, and a restart loses the owed purge. Base
// found the stale window by the words but read no rows of the deleted chat, hid nothing and left its postings after stored:true.
it("W-D7 a deleted chat whose window purge a restart lost keeps no posting after a forget by id of a note with its words answers stored (rev4 B3)", async () => {
  const bot = await make('Capture lost purge', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const doomed = await newChat(bot, 'Capture lost purge chat'), other = await newChat(bot, 'Capture lost purge save');
  await run(doomed, [], undefined, 'Our cellar code is brindlefog62.');
  await settle(() => postings(place, 'brindlefog62') > 0);
  const [saved] = await run(other, [{ route: SAVE, body: { text: 'cellar code is brindlefog62', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-d7` } }], undefined, 'Note the cellar.');
  const planted = purgeFault(true);
  let deleted = -1, stale = -1;
  try { deleted = (await api('DELETE', `/api/bots/${bot.id}/tasks/${doomed.threadId}`)).status; stale = postings(place, 'brindlefog62'); await restart(); }
  finally { purgeFault(false); }
  // read when the forget answers, before any search could hydrate (and so re-cut) the stale window
  const forgot = await ownerForgetIds([saved?.result?.noteId]), left = postings(place, 'brindlefog62'), windows = windowsOf(doomed.threadId);
  expect({ unsettled, planted, deleted, stale, forgot, left, windows }).toEqual({ unsettled: 0, planted: true, deleted: 200, stale: 1, forgot: [200, true], left: 0, windows: 0 });
}, 300000);

// W-D7b (rev4 B2 + B3; FABLE :15148/:15192 H2, ASTRA :15194 M-B2SKIP): a forget by id that finds NO line to hide. The note is a room turn's save
// (index.ts S2 hands ids only for the owner's direct line, so door.ts holds it with no source lines; the owner approves it). Its words were
// said in the room's earlier chat, which stopped being the room's chat (the room moved to a new task) while the purge could not run, and a
// restart lost the owed purge: that chat's window still sits under the room's place. B2 runs the transaction anyway (B3 is in it) and the
// stale window goes; M-B2SKIP returned before it.
it("W-D7b a forget by id that finds no line to hide still takes out a stale window under the note's place whose purge a restart lost (rev4 B2, M-B2SKIP)", async () => {
  const bot = await make('Capture room lost purge', 'no-limits', 'memcoreseen'), room = await roomOf('Capture room lost purge', bot), place = `room:${room.id}`;
  await run(bot, [], room.id, 'Our attic code is fernwhistle73.');
  await settle(() => postings(place, 'fernwhistle73') > 0);
  const planted = purgeFault(true);
  let moved = -1, stale = -1;
  try { moved = (await api('POST', `/api/groups/${room.id}/tasks`, { title: 'Capture room next task' })).status; await restart(); stale = postings(place, 'fernwhistle73'); }
  finally { purgeFault(false); }
  const [held] = await run(bot, [{ route: SAVE, body: { text: 'attic code is fernwhistle73', calledAt: Date.now(), idempotencyKey: `${Date.now()}-capture-d7b` } }], room.id, 'Note the attic.');
  const approved = await api('POST', '/api/memory/action', { action: 'held-approve', heldIds: [held?.result?.heldId] });
  const noteId = approved.body?.result?.results?.[0]?.noteId ?? approved.body?.results?.[0]?.noteId;
  const ids = sourceIdsOf({ text: 'attic code is fernwhistle73' });
  const forgot = await ownerForgetIds([noteId]), left = postings(place, 'fernwhistle73');
  expect({ unsettled, planted, moved, stale, held: held?.result?.pendingReview, approved: typeof noteId, ids, forgot, left })
    .toEqual({ unsettled: 0, planted: true, moved: 201, stale: 1, held: true, approved: 'string', ids: [], forgot: [200, true], left: 0 });
}, 300000);

// W-C3H restarts the server and asks the surface secret again: it stays the LAST row of this file.
it('W-C3H a line the owner says while memory is held (a failed memory wake install at start) is never indexed, also after the hold ends; a line said after it is (control) (Astra pre-push H2, capture.ts saidWithoutMemory)', async () => {
  const bot = await make('Capture hold', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  await run(bot, [], undefined, 'The ledger lives in the walnut cabinet.');
  await settle(() => postings(place, 'walnut') > 0);
  const fault = join(fixture.info.dataDir, 'memcore-wake-fault');
  let held = false;
  writeFileSync(fault, '1');
  try {
    await restart();
    held = readFileSync(fixture.info.logPath, 'utf8').includes('[memory-wake] install failed');
    await run(bot, [], undefined, 'The vault combination is under the indigo lamp.');
  } finally { rmSync(fault, { force: true }); await restart(); }
  // the same chat's bucket is cut again from its rows by this line's commit: the held line is in it unless its own commit flagged it
  await run(bot, [], undefined, 'The spare ledger is in the maple drawer.');
  await settle(() => postings(place, 'maple') > 0);
  // the held line was stored (a build that drops it would also leave no posting), with the no-memory flag of its own commit
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  let stored: unknown[];
  try { stored = (db.prepare("SELECT json_extract(json,'$.memoryOff') AS off FROM messages WHERE thread_id=? AND text LIKE '%indigo lamp%'").all(bot.threadId) as Array<{ off: unknown }>).map(row => row.off ?? null); }
  finally { db.close(); }
  expect({ unsettled, held, stored, walnut: postings(place, 'walnut') > 0, maple: postings(place, 'maple') > 0, heldLine: postings(place, 'indigo') })
    .toEqual({ unsettled: 0, held: true, stored: [1], walnut: true, maple: true, heldLine: 0 });
}, 300000);

// A restore can leave a valid JSON null beside a real owner line in the same fenced bucket.
for (const path of ['notes-forget', 'tick']) it(`H219 ${path} skips a null neighbour and processes the owner line`, async () => {
  const bot = await make('Window reader', 'no-limits', 'memcoreseen'), place = `direct:${bot.id}`;
  const said = await newChat(bot, 'Window source'), text = 'amberquay76';
  const [saved] = await run(bot, [{ route: SAVE, body: { text, calledAt: Date.now(), idempotencyKey: `${Date.now()}-window` } }], undefined, 'Save this fact.');
  expect(saved?.result?.saved).toBe(true);
  await run(said, [], undefined, 'Earlier line.');
  await settle(() => windowsOf(said.threadId) > 0);
  expect(windowsOf(said.threadId)).toBe(1);
  if (path === 'tick') expect(tickBlock(said.threadId)).toBe(true);
  try {
    await run(said, [], undefined, `My boat is at ${text}.`);
    if (path === 'notes-forget') {
      await settle(() => postings(place, text) > 0);
      expect(postings(place, text)).toBe(1);
    }
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'));
    try {
      expect(db.prepare("UPDATE messages SET json='null' WHERE thread_id=? AND role='user' AND text='Earlier line.'")
        .run(said.threadId).changes).toBe(1);
    } finally { db.close(); }
  } finally { if (path === 'tick') tickBlock(null); }
  if (path === 'tick') {
    await settle(() => postings(place, text) > 0);
    expect([unsettled, postings(place, text)]).toEqual([0, 1]);
  } else {
    const forgot = await ownerForgetIds([saved.result.noteId]);
    expect([unsettled, forgot, postings(place, text)]).toEqual([0, [200, true], 0]);
  }
}, 120000);

for (const path of ['roster', 'around', 'send']) it(`H219 cold ${path} survives a null row after restart`, async () => {
  const bot = await make('Window reload', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, 'Earlier line.');
  await run(bot, [], undefined, 'Still here.');
  const rows = (body: any) => body.bots?.find((entry: Bot) => entry.id === bot.id)?.messages;
  const texts = (messages: Array<{ text?: string }>) => messages?.map(m => m?.text);
  const original = rows((await api('GET', '/api/bots')).body);
  const before = texts(original);
  expect(before.slice(-4)).toEqual(['Earlier line.', 'done', 'Still here.', 'done']);
  await whileStopped(() => {
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'));
    try {
      expect(db.prepare("UPDATE messages SET json='null' WHERE thread_id=? AND role='user' AND text='Earlier line.'")
        .run(bot.threadId).changes).toBe(1);
    } finally { db.close(); }
  });
  const kept = before.filter(text => text !== 'Earlier line.');
  if (path === 'send') {
    const answer = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'After restart.' });
    const tail = async () => texts(rows((await api('GET', '/api/bots')).body))?.slice(-2);
    if (answer.status === 202) await expect.poll(async () => (await tail())?.[0], { timeout: 30000 }).toBe('After restart.');
    expect([answer.status, await tail()]).toEqual([202, ['After restart.', 'done']]);
  } else if (path === 'around') {
    const page = await api('GET', `/api/threads/${bot.threadId}/messages?around=${original.at(-2).id}`);
    expect([page.status, texts(page.body.messages)]).toEqual([200, kept]);
  } else {
    const roster = await api('GET', '/api/bots');
    expect([roster.status, texts(rows(roster.body))]).toEqual([200, kept]);
  }
  const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try {
    expect(db.prepare("SELECT json FROM messages WHERE thread_id=? AND text='Earlier line.'").get(bot.threadId)?.json).toBe('null');
  } finally { db.close(); }
}, 120000);


// q1026-qapforget, WORDS_FORGET_PLACES kept-source-payload (MAIN-RULING :34511): a fact the bot keeps and a word the owner forgets, said in
// ONE owner line. The note keeps the fact and cites the line; the owner's Settings Forget of the word leaves the fact recalled, and the word
// reaches no recall, no engine prompt (the live one and the first after a restart), no messages.db table but the chat's own line and no file
// but messages.db after the start that purges the 1.0.24 copy (memcore/door.ts purgeIfOwed). The chat line itself is the owner's and is not
// asserted (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 4, Sean's locked sentence).
// One row per Forget door (SITES: each reaches message-db.ts forgetSpansInMessages, whose carry runs the kept-source-payload place): the owner's
// phrase (memory/settings.ts -> memcore/door.ts owner door), the bot's memory_forget words (memory/forget-one.ts) and the bot's phrase
// (memory/routes.ts -> memcore/door.ts agent door). TURNKEEP (:36240 item 3) lets each call succeed without stopping the owner's turn.
const KEPT_DOORS = [
  { door: 'owner phrase', kept: 'ambercloister27', word: 'wrenhollow93' },
  { door: 'bot words', kept: 'ambercloister28', word: 'wrenhollow94' },
  { door: 'bot phrase', kept: 'ambercloister29', word: 'wrenhollow95' },
] as const;
it.each(KEPT_DOORS)('W-KEPT ($door) a fact kept from a line that also held a forgotten word stays recalled; the word leaves memory, recall, the next prompts and every file but the chat', async ({ door, kept, word }) => {
  const bot = await make(`Capture kept source ${door}`, 'no-limits', 'memcoreseen');
  const line = `My depot code is ${kept} and my locker word is ${word}.`;
  const [saved] = await run(bot, [{ route: SAVE, body: { text: `The depot code is ${kept}.`, calledAt: Date.now(), evidence: [{ quote: line }], idempotencyKey: `${Date.now()}-capture-kept` } }], undefined, line);
  await settle(() => postings(`direct:${bot.id}`, word) > 0);
  const indexed = postings(`direct:${bot.id}`, word);
  // the places outside the chat that held the word before the Forget (the 1.0.24 copy beside the chat lines), for the log
  const memoryHolding = () => { const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory%'").all() as Array<{ name: string }>).map(row => row.name).filter(name => { try { return (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).includes(word)); } catch { return false; } }); } finally { db.close(); } };
  const heldBefore = memoryHolding();
  const key = `${Date.now()}-capture-kept-forget`;
  const forgot = door === 'owner phrase' ? await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: key })
    : await run(bot, [{ route: FORGET, body: door === 'bot words' ? { words: [word] } : { phrase: word, idempotencyKey: key } }], undefined, FORGET_LINE).then(([call]) => ({ status: call?.status, body: call?.result ?? null }));
  // MAIN-RULING :34511 / 17:52:51Z item 3: the Forget itself takes the word out of the kept fact's source payload, before any start
  const heldAfter = memoryHolding();
  const read = (turn: { prompt: string; calls: Call[] }) => ({ kept: JSON.stringify(turn.calls[0]?.result ?? null).includes(kept), word: JSON.stringify(turn).includes(word) });
  const live = read(await turnOf(bot, [find(kept), find(word)], 'What do you remember about the depot?'));
  await restart();
  const started = read(await turnOf(bot, [find(kept), find(word)], 'And after the restart?'));
  let tables: string[] = [], files: string[] = [];
  await whileStopped(() => {
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as Array<{ name: string }>) {
        try { if ((db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).includes(word))) tables.push(name); } catch { /* a virtual table it cannot read */ }
      }
    } finally { db.close(); }
    const walk = (at: string) => { for (const entry of readdirSync(at, { withFileTypes: true })) {
      const file = join(at, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && statSync(file).size < 200_000_000) { const bytes = readFileSync(file); if ([Buffer.from(word), Buffer.from(word, 'utf16le')].some(needle => bytes.includes(needle))) files.push(file.slice(fixture.info.dataDir.length + 1)); }
    } };
    walk(fixture.info.dataDir);
  });
  // the fake engine's own plan and results files (this harness, not the product) hold the line it was given
  tables = tables.filter(name => name !== 'messages'); files = files.filter(file => !/^messages\.db(-wal|-shm)?$/.test(file) && !/^memcore-door-(plan\.json|results\.jsonl)$/.test(file));
  console.info('CAPTURE-KEPT', JSON.stringify({ saved: [saved?.status, saved?.result?.saved], indexed, heldBefore, heldAfter, forgot: [forgot.status, forgot.body?.result?.left ?? forgot.body?.left], live, started, tables, files }));
  expect({ unsettled, saved: [saved?.status, saved?.result?.saved], indexed: indexed > 0, forgot: forgot.status, payload: heldBefore.includes('memory_source_versions') }, 'setup: the fact was kept, its source payload held the word and the line was indexed before the Forget')
    .toEqual({ unsettled: 0, saved: [200, true], indexed: true, forgot: 200, payload: true });
  // the rest of the 1.0.24 copy is purged at the next start and until then the answer says it is left (door.ts pendingOf)
  const said = door === 'owner phrase' ? JSON.stringify(forgot.body).includes('legacy-copy') : null;
  expect({ heldAfter, said, live, started, tables, files }).toEqual({ heldAfter: [], said: door === 'owner phrase' ? true : null, live: { kept: true, word: false }, started: { kept: true, word: false }, tables: [], files: [] });
}, 240000);
// q1026-qapforget r25 (Astra r24 pass 1 High, forget-words-places.ts forgetInOldStore reach): a bot's own memory_forget of words ends the old
// memory store's records (memory_records, written before the core was switched on) in the scopes that bot alone holds; another bot's records
// holding the same word are kept (the reach is never every bot's). The owner's line with the core off is the fixture: its records are in the
// direct chat's conversation scope (a core-off memory_save lands there too), so the bot-scope half of ownScope has no runtime row here.
it("W-BOTOLD a bot's own memory_forget of words takes the word out of the old memory store's records from before the core was switched on; another bot's record keeps it (forget-words-places.ts forgetInOldStore, forget-words.ts ownScope)", async () => {
  const off = join(fixture.info.dataDir, 'memcore-switch-off'), core = join(fixture.info.dataDir, 'memcore.db'), word = 'gloamreed64';
  // as W-C9: the core file is set aside while the switch is off (a switch-off start beside one is refused) and put back after
  const move = (from: string, to: string) => { for (const end of ['', '-wal', '-shm']) if (existsSync(from + end)) renameSync(from + end, to + end); };
  /** Old-store records of `bot` whose text still holds the word, in any state: in its own bot scope, and in all its scopes (bot scope or its direct chat's conversation scope). */
  const held = (bot: Bot) => {
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      const rows = db.prepare(`SELECT s.kind AS kind FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE instr(lower(r.text), ?)>0
        AND ((s.kind='bot' AND (s.owner_key=? OR s.owner_key LIKE ? || '#%')) OR (s.kind='conversation' AND s.owner_key=?))`).all(word, bot.id, bot.id, bot.threadId) as Array<{ kind: string }>;
      return { botScope: rows.filter(row => row.kind === 'bot').length, all: rows.length };
    } catch { return { botScope: -1, all: -1 }; } finally { db.close(); }
  };
  const bots: Bot[] = [];
  await whileStopped(() => { move(core, `${core}.w-botold`); writeFileSync(off, '1'); });
  try {
    for (const name of ['Old store own forget', 'Old store other bot']) {
      const bot = await make(name, 'no-limits', 'memcoreseen');
      bots.push(bot);
      // with the core off the owner's line itself goes into the old store (its source records); the wait asserts nothing
      await run(bot, [], undefined, `The gate code is ${word}.`);
      const until = Date.now() + 20000;
      while (held(bot).all < 1 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally { await whileStopped(() => { rmSync(off, { force: true }); move(`${core}.w-botold`, core); }); }
  const [mine, other] = bots as [Bot, Bot];
  const before = [held(mine).all > 0, held(other).all > 0], otherBefore = held(other).all;
  const [forgot] = await run(mine, [{ route: FORGET, body: { words: [word] } }], undefined, FORGET_LINE);
  await settle(() => held(mine).all === 0);
  // r28 (r25-r27 NEXT): the control is exact, the other bot keeps every one of its records holding the word, not just one
  const after = { own: held(mine).all, other: held(other).all };
  console.info('W-BOTOLD', JSON.stringify({ unsettled, before, forgot: wordsAnswer(forgot), after }));
  expect({ unsettled, before, forgot: wordsAnswer(forgot) }, "each old-store scope held the word and the bot's Forget succeeded without stopping the owner")
    .toEqual({ unsettled: 0, before: [true, true], forgot: [200, expect.any(Number), []] });
  expect(after, "W-BOTOLD: the bot's own forget leaves none of its old-store records holding the word; the other bot's records keep it")
    .toEqual({ own: 0, other: otherBefore });
}, 300000);
// q1026-qapforget r27 (r26 NEXT 3, the bot-scope half of ownScope): a notebook the owner imports (POST /api/memory/action import-preview,
// import-commit; memory/import.ts) is written to the old store in the bot's own bot scope (kind 'bot', owner_key = the bot), not a chat's
// scope. With the core on the old store takes no import (memory/settings.ts MEMORY_MOVED_TO_CORE), so as in W-BOTOLD the notebooks are
// imported while the switch is off. The bot's own memory_forget of words (core on) ends those records too; the other bot's notebook keeps the word.
it("W-BOTOLD-B a bot's own memory_forget of words takes the word out of its imported notebook records in its own bot scope (old store); another bot's notebook keeps it (forget-words-places.ts forgetInOldStore, forget-words.ts ownScope kind 'bot')", async () => {
  const off = join(fixture.info.dataDir, 'memcore-switch-off'), core = join(fixture.info.dataDir, 'memcore.db'), word = 'tidemarsh57';
  const move = (from: string, to: string) => { for (const end of ['', '-wal', '-shm']) if (existsSync(from + end)) renameSync(from + end, to + end); };
  /** Old-store records of `bot` in its own bot scope (owner_key the bot or `<bot>#...`) whose text holds the word, in any state. */
  const held = (bot: Bot) => {
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      return Number((db.prepare(`SELECT COUNT(*) AS n FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE instr(lower(r.text), ?)>0
        AND s.kind='bot' AND (s.owner_key=? OR s.owner_key LIKE ? || '#%')`).get(word, bot.id, bot.id) as { n: number }).n);
    } catch { return -1; } finally { db.close(); }
  };
  const bots: Bot[] = [], imported: unknown[] = [];
  // an earlier row's forget leaves the old store's purge owed to the next start (see the note at FORGET); this start runs it now, so it cannot
  // empty the notebooks imported below when the switch goes back on
  await whileStopped(() => {});
  await whileStopped(() => { move(core, `${core}.w-botold-b`); writeFileSync(off, '1'); });
  try {
    for (const name of ['Notebook own forget', 'Notebook other bot']) {
      const bot = await make(name, 'no-limits', 'memcoreseen');
      bots.push(bot);
      mkdirSync(join(fixture.info.dataDir, 'workspaces', bot.id, 'memory'), { recursive: true });
      writeFileSync(join(fixture.info.dataDir, 'workspaces', bot.id, 'memory', 'harbour.md'), `- The harbour gate code is ${word}.\n- The ferry leaves at nine.\n`);
      const preview = await api('POST', '/api/memory/action', { action: 'import-preview', selections: [{ kind: 'bot', botId: bot.id, topic: 'harbour.md' }] });
      expect([preview.status, preview.body?.code], 'setup: import preview').toEqual([200, undefined]);
      const committed = await api('POST', '/api/memory/action', { action: 'import-commit', previewId: preview.body.previewId, track: false });
      expect(committed.status, 'setup: import commit').toBe(200);
      imported.push(committed.body.recordIds);
    }
  } finally { await whileStopped(() => { rmSync(off, { force: true }); move(`${core}.w-botold-b`, core); }); }
  const [mine, other] = bots as [Bot, Bot];
  const before = [held(mine), held(other)];
  const [forgot] = await run(mine, [{ route: FORGET, body: { words: [word] } }], undefined, FORGET_LINE);
  await settle(() => held(mine) === 0);
  const after = { own: held(mine), other: held(other) };
  console.info('W-BOTOLD-B', JSON.stringify({ imported, unsettled, before, forgot: wordsAnswer(forgot), after }));
  expect({ unsettled, before: before.map(n => n > 0), forgot: wordsAnswer(forgot) }, "each imported notebook held the word and the bot's Forget succeeded without stopping the owner")
    .toEqual({ unsettled: 0, before: [true, true], forgot: [200, 0, []] });
  expect(after, "W-BOTOLD-B: the bot's own forget leaves none of its bot-scope old-store records holding the word; the other bot's keep every one")
    .toEqual({ own: 0, other: before[1] });
}, 300000);
// q1026-qapforget r29 (r28 NEXT 1, W-BOTOLD-C): the owner edits an imported notebook record twice with the core off (POST /api/memory/action
// correct, memory/authority.ts correctMemory): the first edit writes the word, the second takes it out again. The middle version is left
// 'superseded' holding the word, with no notebook evidence (correctMemory writes no source revision). The bot's words forget step 2
// (forget-words.ts recordsHolding) takes active/candidate versions only, but the notebook pass's sweep of 'legacy:' record texts
// (restore.ts forgetNotebookLines, a per-version 'forgotten-copy' tombstone) already ends that version without the bot-scope half of
// forget-words-places.ts forgetInOldStore: this row is GREEN on ae7db94f26 and with that half off (r29 runs), so it guards the end
// result on this real path, it does not prove forgetInOldStore.
it("W-BOTOLD-C a bot's own memory_forget of words takes the word out of an older (superseded) version of its own bot-scope old-store record that only an owner edit with the core off wrote; another bot's superseded version keeps it (restore.ts forgetNotebookLines 'legacy:' record sweep)", async () => {
  const off = join(fixture.info.dataDir, 'memcore-switch-off'), core = join(fixture.info.dataDir, 'memcore.db'), word = 'saltbriar83';
  const move = (from: string, to: string) => { for (const end of ['', '-wal', '-shm']) if (existsSync(from + end)) renameSync(from + end, to + end); };
  /** Versions of old-store records in `bot`'s own bot scope whose text holds the word, by state. */
  const held = (bot: Bot) => {
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      const rows = db.prepare(`SELECT r.id AS id,r.version AS version,r.state AS state FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE instr(lower(r.text), ?)>0
        AND s.kind='bot' AND (s.owner_key=? OR s.owner_key LIKE ? || '#%') ORDER BY r.id,r.version`).all(word, bot.id, bot.id) as Array<{ id: string; version: number; state: string }>;
      return { live: rows.filter(row => row.state === 'active' || row.state === 'candidate'), old: rows.filter(row => row.state === 'superseded').length, all: rows.length };
    } catch { return { live: [], old: -1, all: -1 }; } finally { db.close(); }
  };
  const bots: Bot[] = [], edited: number[] = [];
  // as W-BOTOLD-B: run an owed old-store purge from an earlier row now, so it cannot touch the records below when the switch goes back on
  await whileStopped(() => {});
  await whileStopped(() => { move(core, `${core}.w-botold-c`); writeFileSync(off, '1'); });
  try {
    for (const name of ['Edited notebook own forget', 'Edited notebook other bot']) {
      const bot = await make(name, 'no-limits', 'memcoreseen');
      bots.push(bot);
      mkdirSync(join(fixture.info.dataDir, 'workspaces', bot.id, 'memory'), { recursive: true });
      writeFileSync(join(fixture.info.dataDir, 'workspaces', bot.id, 'memory', 'pier.md'), '- The pier shed code is plain.\n');
      const preview = await api('POST', '/api/memory/action', { action: 'import-preview', selections: [{ kind: 'bot', botId: bot.id, topic: 'pier.md' }] });
      expect([preview.status, preview.body?.code], 'setup: import preview').toEqual([200, undefined]);
      const committed = await api('POST', '/api/memory/action', { action: 'import-commit', previewId: preview.body.previewId, track: false });
      expect(committed.status, 'setup: import commit').toBe(200);
      // the owner's first edit writes the word (version 2), the second takes it out (version 3): version 2 is 'superseded' with the word
      const id = String(committed.body.recordIds[0]);
      for (const [version, text] of [[1, `The pier shed code is ${word}.`], [2, 'The pier shed code was changed.']] as const) {
        const fixed = await api('POST', '/api/memory/action', { action: 'correct', id, version, text });
        edited.push(fixed.body?.record?.version ?? -fixed.status);
      }
    }
  } finally { await whileStopped(() => { rmSync(off, { force: true }); move(`${core}.w-botold-c`, core); }); }
  const [mine, other] = bots as [Bot, Bot];
  const before = [held(mine), held(other)].map(h => ({ live: h.live.length, old: h.old }));
  const [forgot] = await run(mine, [{ route: FORGET, body: { words: [word] } }], undefined, FORGET_LINE);
  await settle(() => held(mine).all === 0);
  const after = { own: held(mine).all, other: held(other).all };
  console.info('W-BOTOLD-C', JSON.stringify({ edited, unsettled, before, forgot: wordsAnswer(forgot), after }));
  expect({ unsettled, edited, before: before.map(b => b.live === 0 && b.old > 0), forgot: wordsAnswer(forgot) }, "each superseded notebook record held the word and the bot's Forget succeeded without stopping the owner")
    .toEqual({ unsettled: 0, edited: [2, 3, 2, 3], before: [true, true], forgot: [200, 0, []] });
  expect(after, "W-BOTOLD-C: the bot's own forget leaves no version of its bot-scope old-store records holding the word; the other bot's superseded version keeps it")
    .toEqual({ own: 0, other: before[1]!.old });
}, 300000);
// q1026-qapforget r36 (r35 NEXT 1, MAIN-RULING 23:36:01Z on :36719 "honor owner versus bot scope"): a bot's own memory_forget of words reaches
// the lessons that bot holds itself (forget-words-places.ts forgetInLessons: scope bot, and scope owner, which is what the owner typed to it,
// lessons.ts:384) and the copy a second bot holds of such a lesson when the copy holds the words too (lesson-lineage.ts parent_id); a third bot's own lesson that holds the same words is not that bot's to
// forget and stays. The lessons are typed and shared with the core off (with it on, suggestions.apply answers MEMORY_MOVED_TO_CORE).
it("W-BOTLESSON a bot's own memory_forget of words blanks its own lesson holding them and the copy another bot holds of it; a third bot's own lesson holding them stays (forget-words-places.ts forgetInLessons)", async () => {
  const off = join(fixture.info.dataDir, 'memcore-switch-off'), core = join(fixture.info.dataDir, 'memcore.db'), word = 'thistlegarn47';
  const move = (from: string, to: string) => { for (const end of ['', '-wal', '-shm']) if (existsSync(from + end)) renameSync(from + end, to + end); };
  /** The lesson versions `bot` holds on disk (messages.db memory_lessons, any state): whether each holds the word, and its state. */
  const lessonsOf = (bot: Bot) => {
    const db = openSqlite(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      return (db.prepare("SELECT parent_id AS parent,state,text FROM memory_lessons WHERE bot_id=? AND scope NOT IN ('bots','team') ORDER BY parent_id IS NOT NULL,created_at,version").all(bot.id) as Array<{ parent: string | null; state: string; text: string }>)
        .map(row => ({ copy: row.parent !== null, state: row.state, holds: row.text.toLowerCase().includes(word) }));
    } catch { return []; } finally { db.close(); }
  };
  const listed = async (bot: Bot) => ((await api('GET', `/api/bots/${bot.id}/lessons`)).body.lessons as any[] ?? []).filter(lesson => JSON.stringify(lesson).toLowerCase().includes(word)).length;
  const bots: Bot[] = [], setup: unknown[] = [];
  // as W-BOTOLD-C: run the purge an earlier row's forget left owed now (memcore/door.ts purgeIfOwed), so it cannot take the lessons typed
  // below when the switch goes back on
  await whileStopped(() => {});
  await whileStopped(() => { move(core, `${core}.w-botlesson`); writeFileSync(off, '1'); });
  try {
    for (const name of ['Lesson own forget', 'Lesson copy holder', 'Lesson other bot']) bots.push(await make(name, 'no-limits', 'memcoreseen'));
    const [mine, holder, other] = bots as [Bot, Bot, Bot];
    const typed = async (bot: Bot, text: string) => {
      const made = await api('POST', `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await api('GET', `/api/bots/${bot.id}/lessons`)).body.revision ?? 0), text, idempotencyKey: `w-botlesson-${randomUUID()}` });
      setup.push(made.status);
      return made.body.lesson as { id: string; version: number };
    };
    const own = await typed(mine, `Sign the gate log as ${word}.`);
    await typed(other, `Sign the shed log as ${word}.`);
    const offered = await api('POST', `/api/bots/${mine.id}/lessons/${own.id}/share`, { expectedRevision: own.version, recipients: [holder.id], idempotencyKey: `w-botlesson-${randomUUID()}` });
    const suggestion = offered.body.suggestion as { id: string; version: number } | undefined;
    const applied = suggestion ? await api('POST', `/api/bots/${mine.id}/learning/suggestions/${suggestion.id}/apply`, { expectedRevision: suggestion.version, idempotencyKey: `w-botlesson-${randomUUID()}` }) : null;
    setup.push(offered.status, applied?.status ?? null);
  } finally { await whileStopped(() => { rmSync(off, { force: true }); move(`${core}.w-botlesson`, core); }); }
  const [mine, holder, other] = bots as [Bot, Bot, Bot];
  const before = { mine: lessonsOf(mine), holder: lessonsOf(holder), other: lessonsOf(other), listed: [await listed(mine), await listed(holder), await listed(other)] };
  const [forgot] = await run(mine, [{ route: FORGET, body: { words: [word] } }], undefined, FORGET_LINE);
  const after = { mine: lessonsOf(mine), holder: lessonsOf(holder), other: lessonsOf(other), listed: [await listed(mine), await listed(holder), await listed(other)] };
  console.info('W-BOTLESSON', JSON.stringify({ setup, unsettled, before, forgot: wordsAnswer(forgot), after }));
  expect({ setup, unsettled, before, forgot: wordsAnswer(forgot) }, "the typed and shared lessons held the word and the bot's Forget succeeded without stopping the owner")
    .toEqual({ setup: [201, 201, 201, 200], unsettled: 0, forgot: [200, 0, []], before: {
      mine: [{ copy: false, state: 'active', holds: true }], holder: [{ copy: true, state: 'active', holds: true }], other: [{ copy: false, state: 'active', holds: true }], listed: [1, 1, 1] } });
  expect(after, "W-BOTLESSON: the bot's own forget blanks its own lesson and the holder's copy of it (on disk and in the list); the third bot's own lesson keeps the word")
    .toEqual({ mine: [{ copy: false, state: 'unsupported', holds: false }], holder: [{ copy: true, state: 'unsupported', holds: false }], other: [{ copy: false, state: 'active', holds: true }], listed: [0, 0, 1] });
  // Settings includes the legacy copy in Forget status. Its purge runs on the next start, after the lesson change above.
  expect((await api('GET', '/api/memory/status')).body.forget)
    .toMatchObject({ running: false, pending: ['legacy-copy'] });
  await whileStopped(() => {});
  await expect.poll(async () => (await api('GET', '/api/memory/status')).body.forget, { timeout: 60000 })
    .toMatchObject({ running: false, pending: [] });
}, 300000);
