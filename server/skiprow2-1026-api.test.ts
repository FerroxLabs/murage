// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 r3 (MAIN-RULING 2026-12-16T06:14:20Z, q1026-skiprow DESIGN.md): where the damage stays inside one memory record id, the start check moves that
// record and the rows that belong only to it to the set-aside place and checks again; memory keeps working and every other kind holds as today.
// Owners: these witnesses and the move = q1026-skiprow.
// Every row runs on a started server, store OFF: the fixture writes N good records and ONE damaged one by raw SQL while the server is stopped and
// leaves an unfinished pass row (what an upgrade leaves), the server starts, the REAL background pass runs, and a REAL bot turn's engine calls
// POST /api/internal/memory/search with the turn's memory credential. Base RED (b552f6884a + memhold-r5) at the recall assertion: the pass holds and
// the search answers 409, so no good record is recalled.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { INTEGRITY_PASS_SCHEMA } from './memory/integrity-state.ts';
import { initializeForgetTables, noteForgottenPhrases } from './memory/forgotten-phrases.ts';
import { validateMemorySchema } from './memory/schema.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { r25Root, stepBackToR25 } from './testing/step-back-to-r25.ts';

let fixture: VerificationServer | undefined;
const placeFile = () => join(fixture!.info.dataDir, 'memory-set-aside.db');
let headers: Record<string, string>;
afterEach(async () => {
  try { if (fixture) for (const line of readFileSync(fixture.info.logPath, 'utf8').split('\n')) if (line.includes('integrity pass')) console.log('[server]', line.slice(0, 300)); } catch { /* no log */ }
  await fixture?.close(); fixture = undefined;
});
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture!.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveOwner() {
  const proof = await (await fetch(fixture!.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
const file = () => join(fixture!.info.dataDir, 'messages.db');
const T = Date.parse('2026-11-01T00:00:00Z');
const SEARCH_PLAN = 'memhold-search-plan.json', SEARCH_RESULT = 'memhold-search-result.json';
const PLAN = SEARCH_PLAN, RESULT = SEARCH_RESULT;
const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
const replacement = `void (async () => {
    const step = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(PLAN)}), 'utf8'));
    const project = step.route === '/api/internal/project/bring-in';
    const env = project ? turn.integrations?.agents?.env : turn.integrations?.memory?.env;
    if (!env) throw Error('fixture tool mount missing');
    const response = await fetch(new URL(step.route, env.MURAGE_HARNESS_URL), {
      method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret(project ? 'MURAGE_COMMS_TOKEN' : 'MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body)
    });
    const result = await response.json().catch(() => null);
    saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}), JSON.stringify({status:response.status, result}));
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'search HTTP ' + response.status,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}),JSON.stringify({error:String(error)})); }); return;`;
const SEARCH_ENGINE = `
    const fs = await import('node:fs'); const path = await import('node:path'); const {pathToFileURL} = await import('node:url'); const entry = pathToFileURL(process.argv[1]);
    // the 1.0.25 memory core is on from the start that finds this file (memcore-migrate-kept-1025-api.test.ts SWITCH)
    process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memcore-switch-on')) ? '1' : '0';
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      // the copy loaded as ?seen runs as the droidAgent kind (an engine Murage sees in full: its turns start with no outside mark)
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(__ANCHOR_JSON__)) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(__ANCHOR_JSON__,__REPLACEMENT_JSON__)};
    }});
    const {BUILT_IN_DRIVERS} = await import(new URL('./drivers/builtIn.ts', entry).href);
    const {makeLateTerminalDriver} = await import(new URL('./testing/fake-late-terminal-driver.ts', entry).href);
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    // the droidAgent engine of this fixture marks no outside read (the fakeLateTerminal one marks every turn: MEMORY_FORGET_OUTSIDE_TURN) and proves its
    // close on Stop (a words forget stops the asking turn first), as memcore-door-1025-api.test.ts memcoreseen
    const seen = await import(new URL('./testing/fake-late-terminal-driver.ts?seen', entry).href);
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seen.makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    // (steps) an engine whose calls the server keeps a step detail of (step-detail-api.test.ts)
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'steps-script.json'))) {
      const os = await import('node:os');
      fs.mkdirSync(path.join(os.homedir(), '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(os.homedir(), '.fuigo', 'auth.json'), '{}');
      cfg.instances.steps = {driver:'fuigoAgent',config:{cli:__STEPS_CLI__,fullAuto:false},environment:{FAKE_ACP_MODE:'fuigo-script',FAKE_ACP_MCP_READY:'1',FAKE_ACP_SCRIPT_FILE:path.join(process.env.MURAGE_DATA_DIR,'steps-script.json')}};
    }
    cfg.instances.memholdtool = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
`.replaceAll('__STEPS_CLI__', () => JSON.stringify(join(import.meta.dirname, 'testing/fake-acp-cli.ts'))).replaceAll('__REPLACEMENT_JSON__', () => JSON.stringify(replacement)).replaceAll('__ANCHOR_JSON__', () => JSON.stringify(anchor));
const status = async () => (await api('GET', '/api/memory/status')).body;
const passRow = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return db.prepare('SELECT * FROM upgrade_integrity_pass WHERE id=1').get() as { finished_at: number | null; result: string | null; cursor: string | null }; } finally { db.close(); } };
const owed = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return Number(db.prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='pending'").get()!.n); } finally { db.close(); } };
const directScope = (db: DatabaseSync, bot: any) => String((db.prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=? ORDER BY rowid LIMIT 1").get(bot.threadId)
  ?? (db.prepare("INSERT INTO memory_scopes VALUES('w-scope-direct','conversation',?,'[]',0)").run(bot.threadId), { id: 'w-scope-direct' }))!.id);
async function searchBot(name: string) {
  const bot = (await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memholdtool', model: 'late-1' } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status, 'setup: the bot may use its memory').toBe(200);
  return bot;
}

const N = 10, WORDS = 'copper kettles';
const GOOD = Array.from({ length: N }, (_, i) => `Kept fixture fact ${i} about copper kettles.`);
const BAD = 'A damaged fixture fact about copper kettles and violet lanterns.', OLDER = 'An older fixture fact about copper kettles and amber sails.';
type Kind = 'reference' | 'assertion' | 'details' | 'shape';
const CODE: Record<Kind, string> = { reference: 'INVALID_MEMORY_REFERENCE', assertion: 'INVALID_MEMORY_ASSERTION', details: 'INVALID_MEMORY_RECORD_DETAILS', shape: 'INVALID_MEMORY_JSON_SHAPE' };
interface Shape { pass?: { finishedAt: number | null; result: string | null }; bad?: number; older?: boolean; copied?: boolean; phrase?: string; child?: boolean; entities?: boolean; filler?: number; orphan?: boolean; revisions?: boolean | 'bare'; earlier?: boolean; placedParent?: boolean; steps?: boolean }
/** N good owner records and `bad` (1) damaged records of `kind` in the scope the bot's direct chat reads; `older`: the damaged id also has an older
 * superseded version; `copied`: the place already holds the damaged record's rows (a stop between the two commits); `phrase`: a words forget the
 * bot's list holds (as 1.0.25 writes it). `pass` is the pass row an upgrade (null) or a 1.0.25 hold leaves. Written while the server is stopped. */
function writeFixture(bot: any, kind: Kind, shape: Shape = {}) {
  const { pass = { finishedAt: null, result: null }, bad = 1 } = shape;
  const db = new DatabaseSync(file());
  const ids = Array.from({ length: bad }, (_, i) => i ? `w-rec-bad-${i}` : 'w-rec-bad');
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
    const scope = directScope(db, bot);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,?,?,'fact',?,'owner-statement',?,0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,?,'semantic','current','current')");
    const owe = db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL)");
    GOOD.forEach((text, i) => { record.run(`w-good-${i}`, 1, scope, text, 'active', T, T); details.run(`w-good-${i}`, 1); owe.run(`w-good-${i}`, 1); });
    const v = shape.older ? 2 : 1;
    if (shape.older) { record.run('w-rec-bad', 1, scope, OLDER, 'superseded', T, T); details.run('w-rec-bad', 1); db.prepare("INSERT INTO memory_derivations VALUES('w-rec-bad',1,'w-rec-bad',2)").run(); }
    // (shape: a record the move could take sits beside the held kind, and stays)
    for (const id of ids) { record.run(id, v, scope, BAD, 'active', T, T); details.run(id, v); owe.run(id, v); }
    if (shape.placedParent) {
      db.prepare("UPDATE memory_records SET state='superseded' WHERE id='w-rec-bad' AND version=1").run();
      record.run('w-rec-bad', 2, scope, OLDER, 'active', T + 1, T + 1);
      details.run('w-rec-bad', 2);
      owe.run('w-rec-bad', 2);
    }
    if (shape.revisions || shape.earlier) {
      if (shape.revisions) { record.run('w-rec-bad', 2, scope, OLDER, 'active', T + 1, T + 1); db.prepare("UPDATE memory_records SET state='superseded' WHERE id='w-rec-bad' AND version=1").run(); }
      else { record.run('w-rec-bad', 1, scope, BAD, 'active', T, T); details.run('w-rec-bad', 1); owe.run('w-rec-bad', 1); }
      db.prepare("INSERT INTO memory_sources VALUES('w-src-revisions',?,?,'w-msg-revisions',NULL,2,'w-h2','message','owner','ok',NULL,'active')").run(scope, bot.threadId);
      const sourceVersion = db.prepare("INSERT INTO memory_source_versions VALUES('w-src-revisions',?,?,?,?)");
      const evidence = db.prepare("INSERT INTO memory_evidence VALUES('w-rec-bad',?,'w-src-revisions',?,0,?)");
      for (const [revision, text] of [[1, BAD], [2, OLDER]] as const) sourceVersion.run(revision, `w-h${revision}`, JSON.stringify({ text }), T + revision);
      // ('bare') version 2 rests on no source revision; (earlier) the only live version rests on revision 2, and an evidence row of a version that
      // is not there rests on revision 1: the first start moves it alone (an orphan)
      if (shape.revisions) { evidence.run(1, 1, Buffer.byteLength(BAD)); if (shape.revisions !== 'bare') evidence.run(2, 2, Buffer.byteLength(OLDER)); }
      if (shape.earlier) { evidence.run(1, 2, Buffer.byteLength(OLDER)); evidence.run(3, 1, Buffer.byteLength(BAD)); }
    }
    // (filler) more healthy records, so a tenth of the records is not the bound that holds; (orphan) a details row of a version that is not there
    for (let i = 0; i < (shape.filler ?? 0); i++) { record.run(`w-fill-${i}`, 1, scope, `Filler fixture fact ${i} about lighthouses.`, 'active', T, T); details.run(`w-fill-${i}`, 1); }
    if (shape.orphan) details.run('w-good-0', 2);
    if (shape.entities) db.prepare(`UPDATE memory_record_details SET entities='["violet lanterns"]' WHERE record_id LIKE 'w-rec-bad%'`).run();
    if (shape.child) { record.run('w-child', 1, scope, 'A fixture child of the damaged record.', 'active', T, T); details.run('w-child', 1); db.prepare("INSERT INTO memory_derivations VALUES('w-rec-bad',1,'w-child',1)").run(); }
    if (kind === 'shape') {
      db.prepare("INSERT INTO memory_sources VALUES('w-src-shape',?,'w-thread','w-msg-shape',NULL,1,'w-hshape','message','owner','ok',NULL,'active')").run(scope);
      db.prepare("INSERT INTO memory_source_versions VALUES('w-src-shape',1,'w-hshape','{}',?)").run(T);
    }
    // the reference kind: the damaged record's evidence names a source that is not there
    if (kind === 'reference') for (const id of ids) db.prepare("INSERT INTO memory_evidence VALUES(?,?,'w-src-gone',1,0,4)").run(id, v);
    if (shape.phrase) { initializeForgetTables(db); noteForgottenPhrases(db, bot.id, [shape.phrase]); }
    db.exec(INTEGRITY_PASS_SCHEMA);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result,repaired) VALUES(1,'output-index',NULL,0,1000,?,?,?,0)").run(Date.now(), pass.finishedAt, pass.result);
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys=ON');
    try { validateMemorySchema(db, { incrementalShapes: true, references: false }); } catch (error) { throw new Error(`setup: the shape marks cover the fixture: ${(error as Error).message}`); }
    for (const id of ids) {
      if (kind === 'assertion' || kind === 'shape') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id=? AND version=?").run(id, v);
      if (kind === 'details') db.prepare("DELETE FROM memory_record_details WHERE record_id=? AND record_version=?").run(id, v);
    }
    if (kind === 'shape') db.prepare("UPDATE memory_source_versions SET payload='[]' WHERE source_id='w-src-shape'").run();
    if (shape.copied || shape.placedParent) {
      const place = new DatabaseSync(placeFile());
      try {
        place.exec("CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
        if (shape.placedParent) place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES(?,'memory_derivations',1,?)")
          .run(CODE[kind], JSON.stringify({ parent_id: 'w-good-0', parent_version: 1, child_id: 'w-rec-bad', child_version: 1 }));
        // A stop after the copy committed and before the delete leaves exact copies in the place.
        if (shape.copied) for (const [tbl, column] of [['memory_records', 'id'], ['memory_record_details', 'record_id'], ['memory_evidence', 'record_id'], ['memory_projection_receipts', 'record_id']])
          for (const row of db.prepare(`SELECT rowid AS r, * FROM ${tbl} WHERE ${column}='w-rec-bad'`).all()) { const { r, ...body } = row; place.prepare('INSERT INTO set_aside(code,tbl,row_id,body) VALUES(?,?,?,?)').run(CODE[kind], tbl, r, JSON.stringify(body)); }
      } finally { place.close(); }
    }
  } finally { db.close(); }
}
/** A started server with the bot and the fixture; the pass has finished (whatever it ended with). */
async function checkedServer(kind: Kind, shape?: Shape) {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: SEARCH_ENGINE });
  await proveOwner();
  const bot = await searchBot(`Move ${kind}`);
  await fixture.stop();
  if (shape?.steps) writeFileSync(join(fixture.info.dataDir, 'steps-script.json'), JSON.stringify(STEP));
  writeFixture(bot, kind, shape);
  await fixture.restart();
  await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'setup: the real pass finished' }).toBe(true);
  return bot;
}
const STEP = [{ sessionUpdate: 'tool_call', title: 'Bash', kind: 'execute', status: 'pending', rawInput: { command: 'ls lanterns' }, _meta: { 'fuigo/tool': { version: 1, namespace: 'fuigo_build', name: 'Bash' } } },
  { sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'violet lanterns' }].map(update => ({ at: 0, update: { toolCallId: 'call-0', ...update } })).concat({ at: 0, result: { stopReason: 'end_turn' } } as any);
/** A bot's finished step that says the words (`steps` in the shape): answers how its detail is read now. */
async function keptStep() {
  const bot = (await api('POST', '/api/bots', { name: 'Steps', modelSelection: { instanceId: 'steps', model: 'fake-acp-model' } })).body.bot;
  await api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'go' })).status, 'setup: the step runs').toBe(202);
  const row = async () => (await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages.find((one: any) => one.tool?.kept);
  await expect.poll(row, { timeout: 60_000, message: 'setup: the step is kept' }).toBeTruthy();
  const { id } = await row();
  return async () => { const { status, body } = await api('GET', `/api/threads/${bot.threadId}/steps/${id}/detail`); return { status, words: JSON.stringify(body).includes('violet lanterns') }; };
}
/** One real turn of `bot`: the owner says `line` in its direct chat and that turn's engine calls `route` (the search for WORDS by default). */
async function turn(bot: any, line: string, step: { route: string; body: unknown } = { route: '/api/internal/memory/search', body: { query: WORDS, limit: 20 } }) {
  writeFileSync(join(fixture!.info.dataDir, SEARCH_PLAN), JSON.stringify(step));
  const resultPath = join(fixture!.info.dataDir, SEARCH_RESULT);
  rmSync(resultPath, { force: true });
  const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line });
  expect(said.status, `setup: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202);
  await expect.poll(() => existsSync(resultPath), { timeout: 30_000, message: 'setup: the engine made the call' }).toBe(true);
  for (const until = Date.now() + 30_000; Date.now() < until && (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;) await new Promise(resolve => setTimeout(resolve, 200));
  return JSON.parse(readFileSync(resultPath, 'utf8'));
}
/** The search of a real turn, asked again (at most 3 turns) until the owner's line and every good record are found, or it refuses. */
async function recall(bot: any, line: string): Promise<{ status: number; texts: string[]; last: string }> {
  for (const until = Date.now() + 60_000; Date.now() < until && owed() > 0;) await new Promise(resolve => setTimeout(resolve, 500));
  let out = { status: 0, texts: [] as string[], last: '' };
  for (let ask = 0; ask < 3; ask++) {
    const answer = await turn(bot, line);
    out = { status: Number(answer.status), texts: (answer.result?.hits ?? []).map((hit: any) => String(hit.text)), last: JSON.stringify({ status: answer.status, error: answer.result?.error ?? answer.result?.code, texts: [...new Set((answer.result?.hits ?? []).map((hit: any) => String(hit.text).slice(0, 40)))] }).slice(0, 900) };
    if (out.status !== 200 || (out.texts.includes(line) && GOOD.every(text => out.texts.includes(text)))) break;
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  return out;
}
/** Recall works for the good records and the owner's new line, and no damaged words are returned. */
function recalledWithoutBad(got: { status: number; texts: string[]; last: string }, line: string, tag: string) {
  expect(got.texts, `${tag}: every good record is recalled (${got.last})`).toEqual(expect.arrayContaining(GOOD));
  expect(got.texts, `${tag}: the owner's new line was learned and is recalled (${got.last})`).toContain(line);
  expect(got.texts.filter(text => text.includes('violet lanterns') || text.includes('amber sails')), `${tag}: the damaged record is never returned`).toEqual([]);
}
/** The place's rows as "tbl id" (the record or keyed id), or [] with no place. */
const placeRows = (): string[] => {
  if (!existsSync(placeFile())) return [];
  const db = new DatabaseSync(placeFile(), { readOnly: true });
  try { return db.prepare('SELECT tbl, body FROM set_aside ORDER BY tbl, id').all().map(row => { const body = JSON.parse(String(row.body)); return `${row.tbl} ${body.id ?? body.record_id}@${body.version ?? body.record_version}`; }); } finally { db.close(); }
};
const placeHolds = (words: string) => existsSync(placeFile()) && readFileSync(placeFile()).toString('latin1').includes(words);
/** What is left of the damaged id in messages.db, and the product's own whole-file checks. */
const liveCheck = () => {
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    return { live: ['memory_records:id', 'memory_record_details:record_id', 'memory_evidence:record_id', 'memory_projection_receipts:record_id', 'memory_derivations:parent_id'].flatMap(entry => { const [tbl, column] = entry.split(':'); return db.prepare(`SELECT 1 FROM ${tbl} WHERE ${column} LIKE 'w-rec-bad%'`).all().map(() => tbl); }),
      foreignKeys: db.prepare('PRAGMA foreign_key_check').all().length, integrity: db.prepare('PRAGMA integrity_check').get()?.integrity_check };
  } finally { db.close(); }
};
const MOVED = ['memory_projection_receipts w-rec-bad@1', 'memory_record_details w-rec-bad@1', 'memory_records w-rec-bad@1'];

for (const kind of ['reference', 'assertion', 'details'] as const) {
  it(`SK1 ${kind} N=10: only the damaged record moves to the place; recall and learning go on in every bot; a second start moves nothing more`, async () => {
    const bot = await checkedServer(kind);
    expect((await status())?.hold ?? null, 'memory is not held, and no new notice is shown').toBeNull();
    recalledWithoutBad(await recall(bot, `Copper kettles line ${kind}.`), `Copper kettles line ${kind}.`, `SK1 ${kind}`);
    const moved = kind === 'details' ? MOVED.filter(row => !row.startsWith('memory_record_details')) : kind === 'reference' ? ['memory_evidence w-rec-bad@1', ...MOVED] : MOVED;
    expect({ result: passRow().result, place: placeRows(), words: placeHolds('violet lanterns'), ...liveCheck() }, 'the record and its own rows moved whole; the file passes the full checks')
      .toEqual({ result: 'passed', place: [...moved].sort(), words: true, live: [], foreignKeys: 0, integrity: 'ok' });
    // a second bot of the owner does not see it either
    const other = await searchBot(`Other ${kind}`);
    const seen = await turn(other, 'Copper kettles from the other bot.');
    expect({ status: seen.status, bad: (seen.result?.hits ?? []).filter((hit: any) => String(hit.text).includes('violet lanterns')) }, 'the second bot searches and gets no damaged words').toEqual({ status: 200, bad: [] });
    await fixture!.restart();
    await proveOwner();
    recalledWithoutBad(await recall(bot, `Copper kettles again ${kind}.`), `Copper kettles again ${kind}.`, `SK1 ${kind} after a restart`);
    expect({ result: passRow().result, place: placeRows() }, 'a second start moves nothing more').toEqual({ result: 'passed', place: [...moved].sort() });
  }, 300_000);
}

it('SK2 held kind (JSON_SHAPE of a source version): memory stays held as today, nothing moves', async () => {
  await checkedServer('shape');
  expect({ result: passRow().result, hold: (await status())?.hold, place: placeRows(), live: liveCheck().live.length }, 'the pass holds on the held kind and the movable record stays')
    .toEqual({ result: `held:${CODE.shape}`, hold: CODE.shape, place: [], live: 3 });
}, 300_000);

it('a a damaged record another record derives from does not belong only to itself: memory holds as today and nothing moves', async () => {
  await checkedServer('assertion', { child: true });
  expect({ result: passRow().result, hold: (await status())?.hold, place: placeRows(), live: liveCheck().live.length }, 'the plain hold, the family stays whole')
    .toEqual({ result: `held:${CODE.assertion}`, hold: CODE.assertion, place: [], live: 4 });
}, 300_000);

it('SK3 a folder 1.0.25 held on a moved kind is checked again once: the record moves and recall works', async () => {
  const bot = await checkedServer('details', { pass: { finishedAt: T, result: `held:${CODE.details}` } });
  recalledWithoutBad(await recall(bot, 'Copper kettles after the old hold.'), 'Copper kettles after the old hold.', 'SK3');
  expect({ result: passRow().result, place: placeRows() }, 'the check ran again and moved the record').toEqual({ result: 'passed', place: MOVED.filter(row => !row.startsWith('memory_record_details')).sort() });
}, 300_000);

// With the core off (the move's own condition) a words forget answers 409 and forgets nothing (forget-one.ts:212); the words a forget listed while
// the core was on, or on 1.0.25, reach the place through the start scrub, each in its own bot's reach only.
it('b PRIVACY reach: words another bot\'s forget listed leave this bot\'s moved record, its details naming the words included', async () => {
  const bot = await checkedServer('assertion', { entities: true });
  recalledWithoutBad(await recall(bot, 'Copper kettles before the other forget.'), 'Copper kettles before the other forget.', 'b reach');
  const asker = await searchBot('Asker');
  await fixture!.stop();
  { const db = new DatabaseSync(file()); try { initializeForgetTables(db); noteForgottenPhrases(db, asker.id, ['violet lanterns']); } finally { db.close(); } }
  await fixture!.restart();
  await proveOwner();
  recalledWithoutBad(await recall(bot, 'Copper kettles after the other forget.'), 'Copper kettles after the other forget.', 'b reach after');
  expect(placeRows(), 'the start scrub left the rows outside the asking bot\'s reach').toEqual(MOVED);
}, 300_000);

it('b PRIVACY by id: the owner forgets the moved record by its id; the answer is today\'s MEMORY_NOT_FOUND and the place no longer holds it', async () => {
  const bot = await checkedServer('assertion', { steps: true });
  recalledWithoutBad(await recall(bot, 'Copper kettles before the id forget.'), 'Copper kettles before the id forget.', 'b id');
  expect(placeHolds('violet lanterns'), 'setup: the record is in the place').toBe(true);
  // an id that is only some other string of a body (here a state) takes nothing (ASTRA design pass 2 finding 1)
  const other = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'active' });
  expect({ status: other.status, place: placeRows() }, 'a forget of a string that is no record id leaves the place').toEqual({ status: 400, place: MOVED });
  // a forget of one version of the moved record takes nothing either (ASTRA pre-check H1)
  const version = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-bad', revision: 1 });
  expect({ status: version.status, place: placeRows() }, 'a forget of one version leaves the place').toEqual({ status: 400, place: MOVED });
  const detail = await keptStep();
  expect(await detail(), 'setup: the open step says the words').toEqual({ status: 200, words: true });
  const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-bad' });
  expect({ status: answer.status, place: placeRows(), words: placeHolds('violet lanterns') }, 'the id forget reached the place').toEqual({ status: 400, place: [], words: false });
  expect(await detail(), 'a Forget that took something and then answered an error took every step detail').toEqual({ status: 404, words: false });
}, 300_000);

it('b PRIVACY by words: a words Forget that empties the place and then fails as "not started" leaves no step detail', async () => {
  const bot = await checkedServer('assertion', { steps: true });
  await fixture!.stop();
  writeFileSync(join(fixture!.info.dataDir, 'memcore-switch-on'), '');
  await fixture!.restart();
  await proveOwner();
  expect(placeHolds('violet lanterns'), 'setup: the record is in the place').toBe(true);
  const detail = await keptStep();
  expect(await detail(), 'setup: the open step says the words').toEqual({ status: 200, words: true });
  // the place has its own file: its delete is committed before this insert, the next statement of the Forget's own transaction, fails
  const db = new DatabaseSync(file());
  try { db.exec("PRAGMA busy_timeout=5000; CREATE TRIGGER w_owed BEFORE INSERT ON transcript_index_state WHEN NEW.name LIKE 'forget_owed_1026:%' BEGIN SELECT RAISE(ABORT,'fixture: no room'); END"); } finally { db.close(); }
  const answer = await turn(bot, 'Forget the violet lanterns.', { route: '/api/internal/memory/forget', body: { words: ['violet lanterns'] } });
  expect({ status: answer.status, code: String(answer.result?.error).split(':')[0], words: placeHolds('violet lanterns') }, 'setup: the place was emptied, then the Forget failed').toEqual({ status: 500, code: 'MEMORY_FORGET_NOT_STARTED', words: false });
  expect(await detail(), 'it took every step detail').toEqual({ status: 404, words: false });
}, 300_000);

it('b/d PRIVACY after 1.0.25: a words forget 1.0.25 listed while the record sat in the place leaves it at the next start', async () => {
  const bot = await checkedServer('assertion');
  recalledWithoutBad(await recall(bot, 'Copper kettles before going back.'), 'Copper kettles before going back.', 'b/d');
  expect(placeHolds('violet lanterns'), 'setup: the record is in the place').toBe(true);
  await fixture!.stop();
  { const db = new DatabaseSync(file()); try { initializeForgetTables(db); noteForgottenPhrases(db, bot.id, ['violet lanterns']); } finally { db.close(); } }
  await fixture!.restart();
  await proveOwner();
  await expect.poll(() => placeHolds('violet lanterns'), { timeout: 30_000, message: 'the start scrub took the forgotten words out of the place' }).toBe(false);
  recalledWithoutBad(await recall(bot, 'Copper kettles after coming back.'), 'Copper kettles after coming back.', 'b/d after');
}, 300_000);

it('a an orphan of a missing version moves alone: the healthy version of the same id stays and is recalled', async () => {
  const bot = await checkedServer('assertion', { bad: 0, orphan: true });
  recalledWithoutBad(await recall(bot, 'Copper kettles beside the orphan.'), 'Copper kettles beside the orphan.', 'orphan');
  expect({ result: passRow().result, place: placeRows() }, 'only the orphan row moved').toEqual({ result: 'passed', place: ['memory_record_details w-good-0@2'] });
}, 300_000);

it('c an older version of the moved id does not come back as the current one', async () => {
  const bot = await checkedServer('assertion', { older: true });
  recalledWithoutBad(await recall(bot, 'Copper kettles without the old version.'), 'Copper kettles without the old version.', 'c');
  expect({ result: passRow().result, live: liveCheck().live, older: placeHolds('amber sails') }, 'both versions and their edge left together').toEqual({ result: 'passed', live: [], older: true });
}, 300_000);

it('R4 source revision Forget preserves the version on the other revision', async () => {
  await checkedServer('assertion', { revisions: true });
  const hold = (await status())?.hold ?? null;
  const forgotten = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-revisions', revision: 1 });
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const kept = db.prepare("SELECT r.text, r.state FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id='w-rec-bad' AND r.version=2 AND e.source_id='w-src-revisions' AND e.source_revision=2").get();
    expect({ status: forgotten.status, kept, place: placeRows(), hold }, 'Forget succeeded and the other revision is still in live memory').toEqual({ status: 200, kept: { text: OLDER, state: 'active' }, place: [], hold: CODE.assertion });
  } finally { db.close(); }
}, 300_000);

it('R4b a version with no evidence beside one with evidence holds: Forget of revision 1 keeps the version on no revision', async () => {
  await checkedServer('assertion', { revisions: 'bare' });
  const hold = (await status())?.hold ?? null;
  const forgotten = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-revisions', revision: 1 });
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const kept = db.prepare("SELECT text, state FROM memory_records WHERE id='w-rec-bad' AND version=2").get();
    expect({ status: forgotten.status, kept, place: placeRows(), hold }, 'Forget succeeded and the version on no revision is still in live memory').toEqual({ status: 200, kept: { text: OLDER, state: 'active' }, place: [], hold: CODE.assertion });
  } finally { db.close(); }
}, 300_000);

it('R4c a row an earlier start moved alone counts: the record on revision 2 holds when an orphan of it on revision 1 sits in the place', async () => {
  await checkedServer('assertion', { bad: 0, earlier: true });
  expect({ result: passRow().result, place: placeRows() }, 'setup: the first start moved the orphan on revision 1 alone').toEqual({ result: 'passed', place: ['memory_evidence w-rec-bad@3'] });
  await fixture!.stop();
  { const db = new DatabaseSync(file());
    try {
      db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-bad' AND version=1").run();
      db.prepare("UPDATE upgrade_integrity_pass SET phase='output-index', finished_at=NULL, result=NULL, cursor=NULL, done=0 WHERE id=1").run();
    } finally { db.close(); } }
  await fixture!.restart();
  await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'setup: the second real pass finished' }).toBe(true);
  const hold = (await status())?.hold ?? null;
  const forgotten = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-revisions', revision: 1 });
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const kept = db.prepare("SELECT r.text, r.state FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id='w-rec-bad' AND r.version=1 AND e.source_id='w-src-revisions' AND e.source_revision=2").get();
    expect({ status: forgotten.status, kept, hold }, 'Forget of revision 1 succeeded and the version on revision 2 is still in live memory').toEqual({ status: 200, kept: { text: BAD, state: 'active' }, hold: CODE.assertion });
  } finally { db.close(); }
}, 300_000);

it('R4d Forget of a parent named by a set-aside derivation preserves the child version outside that edge', async () => {
  await checkedServer('assertion', { placedParent: true });
  const hold = (await status())?.hold ?? null;
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const other = db.prepare("SELECT text, state FROM memory_records WHERE id='w-rec-bad' AND version=2");
    expect(Boolean(other.get()) || placeHolds(OLDER), 'setup: the other version exists before Forget').toBe(true);
    const forgotten = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-good-0', revision: 1 });
    const kept = other.get() ?? (placeHolds(OLDER) ? 'set aside' : undefined);
    const revoked = db.prepare("SELECT revision FROM memory_tombstones WHERE target_type='record' AND target_id='w-rec-bad' ORDER BY revision").all();
    expect({ status: forgotten.status, kept, revoked, hold }, 'Forget reaches the named child version and preserves the other version in live memory')
      .toEqual({ status: 200, kept: { text: OLDER, state: 'active' }, revoked: [{ revision: 1 }], hold: CODE.assertion });
  } finally { db.close(); }
}, 300_000);

it('e a stop between the copy and the delete: the next start moves the rows once, with no second copy', async () => {
  const bot = await checkedServer('assertion', { copied: true });
  recalledWithoutBad(await recall(bot, 'Copper kettles after the stop.'), 'Copper kettles after the stop.', 'e');
  expect({ result: passRow().result, place: placeRows(), live: liveCheck().live }, 'one copy of each row, none left live').toEqual({ result: 'passed', place: MOVED, live: [] });
}, 300_000);

// e (round 4, MAIN :32761 (3)): a real SIGKILL of the server right after the place's copy commits and before the delete in messages.db (the
// kill injected at that COMMIT, as memhold-set-aside-1026-api.test.ts KILL_AT), then a start: one copy of each row, every good record still live.
// Mutant M-dedup (the copy no longer skips a row already in the place) RED at the after-start assertion.
const KILL_COPY = `
  const sqlite = await import('node:sqlite'); const fs = await import('node:fs'); const path = await import('node:path');
  const dir = process.env.MURAGE_DATA_DIR; let armed = false;
  const run = sqlite.StatementSync.prototype.run, exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.StatementSync.prototype.run = function (...args) { const result = run.apply(this, args); if (String(this.sourceSQL).startsWith('INSERT INTO set_aside(')) armed = true; return result; };
  sqlite.DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql === 'COMMIT' && armed) { armed = false; const file = path.join(dir, 'kill-at'); if (fs.existsSync(file)) { fs.rmSync(file); fs.writeFileSync(path.join(dir, 'killed-copy'), ''); process.kill(process.pid, 'SIGKILL'); } }
    return result;
  };`;
const goodLive = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return Number(db.prepare("SELECT count(*) n FROM memory_records WHERE id LIKE 'w-good-%'").get()!.n); } finally { db.close(); } };
it('e a real SIGKILL right after the copy commits, then a start: one copy of each row in the place, nothing lost', async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `{${KILL_COPY}}\n{${SEARCH_ENGINE}}` });
  await proveOwner();
  const bot = await searchBot('Move killed');
  await fixture.stop();
  writeFixture(bot, 'assertion');
  const dir = fixture.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'copy');
  await fixture.restart().catch(() => undefined); // the kill can come before the server answers
  await expect.poll(() => existsSync(join(dir, 'killed-copy')), { timeout: 60_000, message: 'setup: the server was killed right after the copy committed' }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the killed server is gone' }).toBe(true);
  expect({ place: placeRows(), live: liveCheck().live.length > 0, good: goodLive() }, 'setup: the kill came between the two commits').toEqual({ place: MOVED, live: true, good: N });
  await fixture.restart();
  await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'setup: the real pass finished' }).toBe(true);
  recalledWithoutBad(await recall(bot, 'Copper kettles after the kill.'), 'Copper kettles after the kill.', 'e kill');
  expect({ result: passRow().result, place: placeRows(), good: goodLive(), ...liveCheck() }, 'one copy of each row, none left live, every good record kept')
    .toEqual({ result: 'passed', place: MOVED, good: N, live: [], foreignKeys: 0, integrity: 'ok' });
}, 300_000);

// d (round 4, MAIN :32761 (2); MAIN-RULING :34188 on :34103 (4)): a real step back. A home whose damaged record this build moved is first opened
// by 1.0.25 (685e4130ed, the tree at MURAGE_R25_ROOT or .r25, with its own node_modules) straight: it refuses memory format 16 (:33312) without
// coming up and writes nothing. The owner's step back (installation-recovery memory-downgrade --to 15) runs, then 1.0.25 starts with memory on,
// recalls every kept record and never the moved one; this build (its own tree named: a bare restart keeps the last root, control-murage.ts
// restart) then opens it again, the place holding the same rows and nothing more moved. No new table or column is the design (d). 1.0.25's own
// backup of a 1.0.26 home is not in this row: it refuses 1.0.26 tables that are not this lane's (forget_vacuum_1026, room_requests), on dev alike
// (q1026-skiprow r5 last.txt).
const ROOT = join(import.meta.dirname, '..');
/** Every schema object of the home's two databases, and every table's rows as one digest per table: what a start that refused wrote would show here. */
const homeRows = () => Object.fromEntries(['messages.db', 'memory-set-aside.db'].flatMap(name => {
  const db = new DatabaseSync(join(fixture!.info.dataDir, name), { readOnly: true });
  try {
    const digest = (sql: string) => createHash('sha256').update(JSON.stringify(db.prepare(sql).all().map(row => JSON.stringify(row)).sort())).digest('hex');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => String(row.name));
    const objects = db.prepare('SELECT type, name, sql FROM sqlite_schema').all().map(row => [`${name} ${row.type} ${row.name}`, String(row.sql)]);
    return [...objects, ...tables.map(table => [`${name} ${table}`, digest(`SELECT * FROM "${table}"`)])];
  } finally { db.close(); }
}));
it('d a real step back: 1.0.25 refuses the home straight, opens it after the step back and recalls; this build opens it again and moves nothing more', async () => {
  const r25 = r25Root();
  const bot = await checkedServer('assertion');
  expect({ result: passRow().result, place: placeRows() }, 'setup: this build moved the record').toEqual({ result: 'passed', place: MOVED });
  await fixture!.stop();
  const written = homeRows();
  await expect(fixture!.restart(r25), '1.0.25 straight on this build\'s home does not come up').rejects.toThrow('verification server exited before it was ready');
  const refusal = readFileSync(fixture!.info.logPath, 'utf8');
  // shipped 1.0.25 puts its own text of two approval card triggers on messages back before its memory open refuses (seen, not this build's to
  // change; exactly the text 1.0.25 has once it runs, checked below); every row, every memory object and every other object stays as this build wrote it
  const CARD_TRIGGERS = ['messages.db trigger approval_card_insert', 'messages.db trigger approval_card_update'];
  const refused = homeRows(), same = (rows: Record<string, string>) => Object.fromEntries(Object.entries(rows).filter(([key]) => !CARD_TRIGGERS.includes(key)));
  expect({ newer: refusal.includes('MEMORY_SCHEMA_NEWER'), up: refusal.includes('murage server on '), rows: same(refused), keys: Object.keys(refused).sort() }, `1.0.25 straight refuses memory format 16 and writes nothing (${refusal.slice(-400)})`)
    .toEqual({ newer: true, up: false, rows: same(written), keys: Object.keys(written).sort() });
  stepBackToR25(fixture!.info.dataDir);
  await expect(fixture!.restart(r25), '1.0.25 comes up on the home after the step back').resolves.toBeUndefined();
  await proveOwner();
  expect((await status())?.hold ?? null, '1.0.25 opens the home with memory not held').toBeNull();
  const on125 = await recall(bot, 'Copper kettles on 1.0.25.'); // 1.0.25's own learning of the new line is its own and not checked here
  expect({ status: on125.status, good: GOOD.filter(text => !on125.texts.includes(text)), bad: on125.texts.filter(text => text.includes('violet lanterns')) }, `1.0.25 recalls every kept record and no damaged words (${on125.last})`)
    .toEqual({ status: 200, good: [], bad: [] });
  await fixture!.stop();
  const on125Rows = homeRows();
  await fixture!.restart(ROOT);
  await proveOwner();
  expect(CARD_TRIGGERS.map(key => refused[key] === on125Rows[key] && refused[key] !== written[key]), 'the refused start wrote exactly 1.0.25\'s own text of the two triggers').toEqual([true, true]);
  recalledWithoutBad(await recall(bot, 'Copper kettles forward again.'), 'Copper kettles forward again.', 'd forward again');
  expect({ result: passRow().result, place: placeRows(), ...liveCheck() }, 'forward again: the place holds the same rows, nothing more moves, the file passes the full checks')
    .toEqual({ result: 'passed', place: MOVED, live: [], foreignKeys: 0, integrity: 'ok' });
  await fixture!.stop();
  const forward = homeRows();
  expect(CARD_TRIGGERS.map(key => forward[key] === written[key]), 'forward again: this build\'s own two approval card triggers are back').toEqual([true, true]);
}, 300_000);

for (const [tag, bad, filler] of [['over 100 records', 101, 1_000], ['over a tenth of the records', 2, 0]] as const) {
  it(`f ${tag} damaged: memory holds as today and nothing moves`, async () => {
    await checkedServer('assertion', { bad, filler });
    expect({ result: passRow().result, hold: (await status())?.hold, place: placeRows(), live: liveCheck().live.length }, 'the plain hold, every row still in its table')
      .toEqual({ result: `held:${CODE.assertion}`, hold: CODE.assertion, place: [], live: bad * 3 });
    // this build's hold is not checked again at every start (the cursor mark)
    const held = passRow().finished_at;
    await fixture!.restart();
    await proveOwner();
    expect({ finished: passRow().finished_at, result: passRow().result }, 'a second start leaves the hold as it was').toEqual({ finished: held, result: `held:${CODE.assertion}` });
  }, 300_000);
}
