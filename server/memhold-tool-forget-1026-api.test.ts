// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 round 3 (FABLE :22415 H1 + H2, DESIGN-MEMHOLD-1026 r5 section 2): the bot's own forget tool reaches the set-aside place, in the asking
// bot's reach only. Owners: this witness, memcore/door.ts cleanPlaceForForget and set-aside.ts setAsideRowInReach = q1026-memhold-build.
// On a started server with the memory core on, the owner keeps a line in Settings (a workspace note), then says one line in bot A's direct chat;
// the fake engine of that turn calls POST /api/internal/memory/forget {noteIds} ONCE with the turn's own memory credential (memory/routes.ts ->
// memcore/door.ts memcoreAgentDoor). The place (memory-set-aside.db, as an earlier press leaves it) holds the note's words in a row of bot A and in a
// row of bot B. After the call: A's row is gone, B's row stays (a forget asked of one bot), an unrelated row stays. Base RED at that line (base has
// no place clean: A's row stays). Mutants: TOOL-NO-CLEAN (the door's clean removed: A's row stays), NO-REACH (the reach dropped: B's row goes).
// ASTRA :23533: the place is the one a REAL press leaves. Damaged records in each bot's own scope (and unrelated ones) are written while the server is
// stopped, the real pass holds on them, the owner presses Set aside (POST /api/memory/action set-aside-damaged) and the run passes; each place row is
// then the shipped step's copy of a memory_records row (its own columns: scope_id, no bot id), so the reach is read through the record's real scope.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { INTEGRITY_PASS_SCHEMA } from './memory/integrity-state.ts';
import { validateMemorySchema } from './memory/schema.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { SR07_SET_ASIDE_ON } from './testing/sr07-set-aside.ts';

// MAIN-RULING 2026-12-15T23:54:44Z: the press these cases need is refused until SR07 is finished; q1026-memhold-build turns them back on
// with its fix (server/testing/sr07-set-aside.ts)
const sr07 = it.runIf(SR07_SET_ASIDE_ON);

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const PLAN = 'memhold-tool-plan.json', RESULT = 'memhold-tool-result.json';

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const step = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(PLAN)}), 'utf8'));
    const response = await fetch(new URL(step.route, env.MURAGE_HARNESS_URL), {
      method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body)
    });
    const result = await response.json().catch(() => null);
    saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}), JSON.stringify({status:response.status, result}));
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'forget HTTP ' + response.status,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}),JSON.stringify({error:String(error)})); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    // the 1.0.25 memory core on (the tool forget goes to memcore/door.ts)
    process.env.MURAGE_MEMCORE='1';
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      // the copy loaded as ?seen runs as the droidAgent kind (an engine Murage sees in full: its turns start with no outside mark)
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    // the droidAgent engine of this fixture marks no outside read (the fakeLateTerminal one marks every turn: MEMORY_FORGET_OUTSIDE_TURN) and proves its
    // close on Stop (a words forget stops the asking turn first), as memcore-door-1025-api.test.ts memcoreseen
    const seen = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href + '?seen')});
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seen.makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memholdtool = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  await proveOwner();
  cells = { note: await bots('Memhold tool fixture'), words: await bots('Memhold words fixture'), record: await bots('Memhold record fixture') };
  await fixture.stop();
  writeDamaged([
    ['w-aside-mine', 1, cells.note.bot.id, 'The fixture keeps saffron kites.'], ['w-aside-other', 1, cells.note.other.id, 'The fixture keeps saffron kites.'],
    ['w-aside-unrelated', 1, null, 'An unrelated aside about brass bells.'],
    ['w-words-mine', 1, cells.words.bot.id, 'The fixture keeps vermilion oars.'], ['w-words-other', 1, cells.words.other.id, 'The fixture keeps vermilion oars.'],
    ['w-words-unrelated', 1, null, 'An unrelated aside about tin whistles.'],
    ['w-old-rec', 3, null, 'An old record kept aside.'],
    ['w-cobalt-mine', 1, cells.record.bot.id, 'The fixture keeps cobalt drums.'], ['w-cobalt-other', 1, cells.record.other.id, 'The fixture keeps cobalt drums.'],
    ['w-cobalt-unrelated', 1, null, 'An unrelated aside about pewter bowls.']]);
  await fixture.restart();
  await proveOwner();
  expect(await until(async () => (await api('GET', '/api/memory/status')).body?.hold, 'INVALID_MEMORY_JSON_SHAPE', 60_000), 'setup: the real pass holds on the damaged records').toBe('INVALID_MEMORY_JSON_SHAPE');
  expect((await api('POST', '/api/memory/action', { action: 'set-aside-damaged' })).status, 'setup: the owner\'s press is accepted').toBe(200);
  expect(await until(async () => passResult(), 'passed', 120_000), 'setup: the run the owner asked for passes').toBe('passed');
  expect(placeRows().filter(row => typeof row.text === 'string' && String(row.id).startsWith('w-')).map(row => String(row.id)).sort(), 'setup: the press set every damaged record aside').toEqual(
    ['w-aside-mine', 'w-aside-other', 'w-aside-unrelated', 'w-cobalt-mine', 'w-cobalt-other', 'w-cobalt-unrelated', 'w-old-rec', 'w-words-mine', 'w-words-other', 'w-words-unrelated']);
  expect(placeRows().some(row => 'bot_id' in row), 'setup: no place row carries a bot id (memory_records has none)').toBe(false);
}, 300000);

afterAll(async () => { await fixture?.close(); });

async function proveOwner() {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
let cells: Record<'note' | 'words' | 'record', { bot: any; other: any }>;
const T = Date.parse('2026-11-01T00:00:00Z');
/** Damaged records [id, version, owning bot (its own bot scope) or null (a chat scope no bot reaches), words]: each rests on a source version whose
 * payload is then given a bad shape below the shape marks (as memhold-set-aside-1026-api.test.ts writeFixture 'shape'), and an unfinished pass row. */
function writeDamaged(records: Array<[string, number, string | null, string]>) {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
    db.prepare("INSERT INTO memory_scopes VALUES('w-scope','conversation','w-owner','[]',0)").run();
    for (const [id, version, botId, text] of records) {
      let scope = 'w-scope';
      if (botId) { scope = `w-scope-${id}`; db.prepare("INSERT INTO memory_scopes VALUES(?,'bot',?,'[]',0)").run(scope, botId); }
      db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'message','owner','ok',NULL,'active')").run(`${id}-src`, scope, 'w-thread', `${id}-msg`, `${id}-h`);
      db.prepare('INSERT INTO memory_source_versions VALUES(?,1,?,?,?)').run(`${id}-src`, `${id}-h`, '{}', T);
      db.prepare("INSERT INTO memory_records VALUES(?,?,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run(id, version, scope, text, T, T);
      db.prepare('INSERT INTO memory_evidence VALUES(?,?,?,1,0,4)').run(id, version, `${id}-src`);
    }
    db.exec(INTEGRITY_PASS_SCHEMA);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result,repaired) VALUES(1,'output-index',NULL,0,1000,?,NULL,NULL,0)").run(Date.now());
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys=ON');
    try { validateMemorySchema(db, { incrementalShapes: true, references: false }); } catch (error) { throw new Error(`setup: the shape marks cover the fixture: ${(error as Error).message}`); }
    db.prepare("UPDATE memory_source_versions SET payload='[]' WHERE source_id LIKE 'w-%-src'").run();
  } finally { db.close(); }
}
/** expect.poll is not allowed in beforeAll: the last value read, once it equals `want` or the time is up. */
async function until(read: () => Promise<unknown>, want: unknown, ms: number): Promise<unknown> {
  let value: unknown; for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 200))) if ((value = await read()) === want) break;
  return value;
}
const passResult = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return (db.prepare('SELECT result FROM upgrade_integrity_pass WHERE id=1').get() as { result: string | null } | undefined)?.result ?? null; } finally { db.close(); } };
function placeRows(): Array<Record<string, unknown>> {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'memory-set-aside.db'), { readOnly: true });
  try { return (db.prepare('SELECT body FROM set_aside ORDER BY id').all() as Array<{ body: string }>).map(row => JSON.parse(row.body)); } finally { db.close(); }
}

async function bots(name: string) {
  const made = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memholdtool', model: 'late-1' } });
  expect(made.status).toBe(201);
  const bot = made.body.bot, other = (await api('POST', '/api/bots', { name: `${name} other`, modelSelection: { instanceId: 'memholdtool', model: 'late-1' } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  return { bot, other };
}
const idle = async (botId: string) => { for (const until = Date.now() + 60000; Date.now() < until;) { if ((await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === botId)?.busy !== true) return; await new Promise(resolve => setTimeout(resolve, 200)); } };

sr07('W12 tool forget by note id, core on: the asking bot\'s place row with the note\'s words goes, another bot\'s stays', async () => {
  const { bot } = cells.note;
  const words = 'The fixture keeps saffron kites.';
  const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'memhold-tool-1', text: words });
  expect(kept.status, `setup: the owner's line is a note (${JSON.stringify(kept.body)?.slice(0, 200)})`).toBe(200);
  writeFileSync(join(fixture.info.dataDir, PLAN), JSON.stringify({ route: '/api/internal/memory/forget', body: { noteIds: [kept.body.note.noteId] } }));
  { const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Forget that I keep saffron kites.' }); expect(said.status, `setup: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202); }
  const resultPath = join(fixture.info.dataDir, RESULT);
  await expect.poll(() => existsSync(resultPath), { timeout: 30000 }).toBe(true);
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  expect(result, 'setup: the tool forget answered and took the note').toMatchObject({ status: 200, result: { notes: 1 } });
  expect(placeRows().filter(row => row.text === words).map(row => row.id), 'W12 tool: the asking bot\'s row went, the other bot\'s row stayed').toEqual(['w-aside-other']);
  expect(placeRows().filter(row => String(row.text).includes('brass bells')).length, 'a row the forget does not name stays').toBe(1);
}, 120000);

// The words forget (memory/forget-one.ts forgetOne, step 2) asked by bot A in the owner's own chat: the place rows holding the words go in A's
// reach only. The asking turn is stopped first (rev 5d section 3), so the call's own answer is not read; the place is read once the bot is idle.
// Mutant NO-REACH-WORDS: forgetOne's reach option dropped (every bot's row with the words goes).
sr07('W12 words forget, core on: the asking bot\'s place row with the words goes, another bot\'s stays', async () => {
  const { bot } = cells.words;
  const words = 'The fixture keeps vermilion oars.';
  rmSync(join(fixture.info.dataDir, RESULT), { force: true });
  writeFileSync(join(fixture.info.dataDir, PLAN), JSON.stringify({ route: '/api/internal/memory/forget', body: { words: ['vermilion oars'] } }));
  { const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Forget the vermilion oars.' }); expect(said.status, `setup: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202); }
  await expect.poll(() => existsSync(join(fixture.info.dataDir, RESULT)), { timeout: 30000, message: 'setup: the engine made the call' }).toBe(true);
  await idle(bot.id);
  // the forget ran: its call row (forgotten_phrases) is written in the same transaction as the place clean (forget-one.ts step 2)
  { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { await expect.poll(() => Number((db.prepare("SELECT count(*) AS n FROM forgotten_phrases WHERE bot_id=?").get(bot.id) as { n: number }).n), { timeout: 30000, message: 'setup: the words forget ran for the asking bot' }).toBeGreaterThan(0); } finally { db.close(); } }
  expect(placeRows().filter(row => row.text === words).map(row => row.id), 'W12 words: the asking bot\'s row went, the other bot\'s row stayed').toEqual(['w-words-other']);
  expect(placeRows().filter(row => String(row.text).includes('tin whistles')).length, 'a row the forget does not name stays').toBe(1);
}, 120000);

// FABLE :22613 H2 (self-review r3 H-A): the tool forget by record id (memcore/door.ts cleanPlaceForForget, the asked record ids :224-226). The core
// index holds a migrated entry (legacy:<id>:<version>, as legacy-v14.ts names an old record) in the workspace place this owner-alone reader reads; the
// engine calls POST /api/internal/memory/forget {recordIds:[that id]}. The place row of the OLD record (keyed by its bare id) goes, the asking bot's row
// holding the entry's words goes, another bot's row with the same words stays. Mutants: LEGACY-STRIP-DROP (the legacy id passed whole: the old
// record's row stays), ENTRY-TEXT-DROP (the entry's words not taken: the asking bot's words row stays).
sr07('W12 tool forget by legacy record id, core on: the old record\'s place row and the asking bot\'s words row go, another bot\'s stays', async () => {
  const { bot } = cells.record;
  const words = 'The fixture keeps cobalt drums.';
  { const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db')); try { core.exec('PRAGMA busy_timeout=30000'); core.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES('legacy:w-old-rec:3',1,'workspace',?,0)").run(words); } finally { core.close(); } }
  rmSync(join(fixture.info.dataDir, RESULT), { force: true });
  writeFileSync(join(fixture.info.dataDir, PLAN), JSON.stringify({ route: '/api/internal/memory/forget', body: { recordIds: ['legacy:w-old-rec:3'] } }));
  { const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Forget the cobalt drums record.' }); expect(said.status, `setup: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202); }
  await expect.poll(() => existsSync(join(fixture.info.dataDir, RESULT)), { timeout: 30000, message: 'setup: the engine made the call' }).toBe(true);
  const result = JSON.parse(readFileSync(join(fixture.info.dataDir, RESULT), 'utf8'));
  expect(result, 'setup: the tool forget answered').toMatchObject({ status: 200 });
  expect(placeRows().filter(row => typeof row.text === 'string').map(row => String(row.id)).filter(id => id === 'w-old-rec' || id.startsWith('w-cobalt-')), 'W12 tool record id: the old record\'s row and the asking bot\'s words row went; another bot\'s and the unrelated row stayed').toEqual(['w-cobalt-other', 'w-cobalt-unrelated']);
}, 120000);

for (const kind of ['words', 'note', 'record'] as const) {
  sr07(`W12 unwritable tool ${kind}: the removal refuses before writing`, async () => {
    const { bot } = cells[kind];
    const phrase = `The owner keeps marigold ribbons for the ${kind} check.`;
    const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: `w12-unwritable-${kind}`, text: phrase });
    expect(kept.status, 'setup: the owner has a live note to forget').toBe(200);
    const noteId = kept.body.note.noteId;
    const recordId = 'legacy:w12-unwritable-entry:1';
    const coreFile = join(fixture.info.dataDir, 'memcore.db');
    if (kind === 'record') {
      const db = new DatabaseSync(coreFile);
      try { db.exec('PRAGMA busy_timeout=30000'); db.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,'workspace',?,0)").run(recordId, phrase); } finally { db.close(); }
    }
    const snapshot = () => {
      const core = new DatabaseSync(coreFile, { readOnly: true });
      const main = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
      try {
        const present = main.prepare("SELECT 1 FROM sqlite_schema WHERE name='forgotten_phrases'").get();
        return {
          note: core.prepare('SELECT * FROM notes WHERE id=?').get(noteId),
          entry: core.prepare('SELECT * FROM entries WHERE id=?').get(recordId),
          phrases: present ? main.prepare('SELECT * FROM forgotten_phrases WHERE bot_id=? ORDER BY digest').all(bot.id) : [],
        };
      } finally { main.close(); core.close(); }
    };
    const place = join(fixture.info.dataDir, 'memory-set-aside.db');
    const bytes = readFileSync(place), broken = Buffer.alloc(8192, 0x5a);
    const body = kind === 'words' ? { words: ['marigold ribbons'] } : kind === 'note' ? { noteIds: [noteId] } : { recordIds: [recordId] };
    const resultPath = join(fixture.info.dataDir, RESULT);
    const state = snapshot();
    expect(state.note, 'setup: the note is durable before the tool call').toBeDefined();
    if (kind === 'record') expect(state.entry, 'setup: the migrated entry is durable before the tool call').toBeDefined();
    writeFileSync(place, broken);
    try {
      rmSync(resultPath, { force: true });
      writeFileSync(join(fixture.info.dataDir, PLAN), JSON.stringify({ route: '/api/internal/memory/forget', body }));
      expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Forget the ${kind} fixture.` })).status).toBe(202);
      await expect.poll(() => existsSync(resultPath), { timeout: 30000 }).toBe(true);
      const answer = JSON.parse(readFileSync(resultPath, 'utf8'));
      expect({ live: snapshot(), refused: answer.status >= 400 }, 'W12: the tool refuses before writing anything durable').toEqual({ live: state, refused: true });
      expect(readFileSync(place), 'W12: unwritable tool place keeps its exact bytes').toEqual(broken);
    } finally { writeFileSync(place, bytes); }
  }, 120000);
}
