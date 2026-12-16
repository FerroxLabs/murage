// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 (_small/DESIGN-MEMHOLD-1026.md r5 section 3, MAIN-RULING :22096): one bad memory row no longer switches memory off for good. Owners: these
// witnesses, server/memory/set-aside.ts, the press (integrity-state.ts) and the step (integrity-pass.ts) = q1026-memhold-build; words = Sean.
// Every row runs on a started server: the fixture writes N good records and ONE bad row with raw SQL while the server is stopped and leaves an
// unfinished pass row (what an upgrade leaves), the server starts, the REAL background pass holds, the owner presses Set aside through the shipped
// owner route (POST /api/memory/action), and the row asserts, in this order: (a) recall is on again (base RED here: the action does not exist, memory
// stays off); (b) capture is on; (c) the bad row's body is in the place and not in its table; (d) the equation: every source row of the fixture
// is in its table or in the place, never both and never neither; (e) exactly one POST was answered 200.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { INTEGRITY_PASS_SCHEMA } from './memory/integrity-state.ts';
import { INTEGRITY_SLICE_TARGET_MS } from './memory/integrity-pass.ts';
import { markLegacyPurgeOwed } from './memcore/legacy-v14.ts';
import { downgradeMemorySchema, validateMemorySchema } from './memory/schema.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { SR07_SET_ASIDE_ON } from './testing/sr07-set-aside.ts';

// MAIN-RULING 2026-12-15T23:54:44Z: the press is refused (409) until SR07 is finished; every case below that needs an accepted press is SR07's and
// runs again when q1026-memhold-build turns the marker on with its fix (server/testing/sr07-set-aside.ts). W13 (no press) runs as before.
const sr07 = it.runIf(SR07_SET_ASIDE_ON);
const PLACE = 'memory-set-aside.db';
let fixture: VerificationServer | undefined;
let headers: Record<string, string>;
afterEach(async () => {
  // the pass's own lines from the server log, for the run's receipt (what each run moved or why it held)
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
const placeFile = () => join(fixture!.info.dataDir, PLACE);
const T = Date.parse('2026-11-01T00:00:00Z');

type Bad = 'none' | 'reference' | 'shape' | 'learning' | 'source-scope' | 'binding-scope' | 'member' | 'derivation' | 'disclosure';
/** The tables whose rows the equation counts. */
const COUNTED = ['memory_records', 'memory_record_details', 'memory_evidence', 'memory_source_versions', 'memory_sources', 'memory_learning_events'];

/** N good records (each with its source, version, evidence and details) and one bad row of the given kind. Written while the server is stopped. */
function writeFixture(n: number, bad: Bad, badThread = 'w-thread', botOwner?: string) {
  const db = new DatabaseSync(file());
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
    db.prepare("INSERT INTO memory_scopes VALUES('w-scope','conversation','w-owner','[]',0)").run();
    const source = db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'message','owner','ok',NULL,'active')");
    const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,?)");
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','fact',?,'owner-statement','active',0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,4)");
    for (let i = 0; i < n; i++) {
      source.run(`w-src-${i}`, 'w-scope', 'w-thread', `w-msg-${i}`, `w-h${i}`); version.run(`w-src-${i}`, `w-h${i}`, '{}', T);
      record.run(`w-rec-${i}`, `Fixture fact number ${i} about copper kettles.`, T, T); details.run(`w-rec-${i}`); evidence.run(`w-rec-${i}`, `w-src-${i}`);
    }
    if (bad === 'reference' || bad === 'shape') {
      // reference: the bad record's evidence names a source version that is not there. shape: the version is there, its payload is not an object.
      // botOwner: the bad source and record sit in that bot's own scope (only the bot's deletion keys reach them, not a chat deletion)
      if (botOwner) db.prepare("INSERT OR IGNORE INTO memory_scopes VALUES('w-scope-bot','bot',?,'[]',0)").run(botOwner);
      const badScope = botOwner ? String(db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=? ORDER BY id='w-scope-bot' DESC LIMIT 1").get(botOwner)!.id) : 'w-scope';
      db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'message','owner','ok',NULL,'active')").run('w-src-bad', badScope, badThread, 'w-msg-bad', 'w-hbad');
      if (bad === 'shape') version.run('w-src-bad', 'w-hbad', '{}', T);
      db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run('w-rec-bad', badScope, 'The damaged fixture fact about violet lanterns.', T, T); details.run('w-rec-bad'); evidence.run('w-rec-bad', 'w-src-bad');
    }
    if (bad === 'learning') db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,created_at) VALUES('w-event-bad','w-scope-gone','activated',?)").run(T);
    if (bad === 'source-scope') source.run('w-src-bad', 'w-scope-gone', 'w-thread', 'w-msg-bad', 'w-hbad');
    if (bad === 'member') {
      // W15 (iii): an older checkpoint version still 'active' whose member row names a family with no head (an orphan), in the workspace scope every
      // chat reads; fact 0 moves there too (the positive control of the bring-over)
      const workspace = String(db.prepare("SELECT id FROM memory_scopes WHERE kind='workspace' ORDER BY rowid LIMIT 1").get()!.id);
      db.prepare("UPDATE memory_sources SET scope_id=? WHERE id='w-src-0'").run(workspace); db.prepare("UPDATE memory_records SET scope_id=? WHERE id='w-rec-0'").run(workspace);
      source.run('w-src-old', workspace, 'w-thread', 'w-msg-old', 'w-hold'); version.run('w-src-old', 'w-hold', '{}', T);
      db.prepare("INSERT INTO memory_records VALUES('w-rec-old',1,?,'checkpoint','An older checkpoint about violet lanterns.','owner-statement','active',0,?,NULL,NULL,?)").run(workspace, T, T);
      details.run('w-rec-old'); evidence.run('w-rec-old', 'w-src-old');
      db.prepare("INSERT INTO memory_checkpoint_members(family_id,sequence,record_id,record_version,handles) VALUES('w-fam-gone',0,'w-rec-old',1,'[]')").run();
    }
    if (bad === 'derivation') {
      // W15 (iv): a derived record whose derivation row names a parent version that is not there (the reference walk names the derivation row)
      db.prepare("INSERT INTO memory_records VALUES('w-rec-child',1,'w-scope','fact','A derived fixture fact about amber bridges.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      details.run('w-rec-child');
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-parent-gone',1,'w-rec-child',1)").run();
    }
    // W15 (i) disclosure: a reply's disclosure receipt (its insert triggers write its lineage rows); its shape is damaged below, after the shape marks
    if (bad === 'disclosure') db.prepare("INSERT INTO memory_disclosures VALUES('w-bundle-bad','w-thread','w-driver',NULL,'[[\"w-rec-0\",1]]','[[\"w-src-0\",1]]','[\"w-msg-out\"]',0,0,10,'delivered',?)").run(T);
    if (bad === 'binding-scope') db.prepare("INSERT INTO memory_scope_bindings VALUES('w-bind-bad','w-scope-gone','bot','w-bot',0,'granted','{}')").run();
    // what an upgrade leaves: an unfinished pass (integrity-state.ts beginIntegrityPass)
    db.exec(INTEGRITY_PASS_SCHEMA);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result,repaired) VALUES(1,'output-index',NULL,0,1000,?,NULL,NULL,0)").run(Date.now());
    db.exec('COMMIT');
    // a row damaged where an earlier open already proved the shapes (below the shape marks): the open does not read it again, the background pass does
    db.exec('PRAGMA foreign_keys=ON');
    try { validateMemorySchema(db, { incrementalShapes: true, references: false }); } catch (error) { throw new Error(`setup: the shape marks cover the fixture: ${(error as Error).message}`); }
    if (bad === 'shape') db.prepare("UPDATE memory_source_versions SET payload='[]' WHERE source_id='w-src-bad'").run();
    if (bad === 'disclosure') db.prepare("UPDATE memory_disclosures SET record_versions='{}' WHERE bundle_id='w-bundle-bad'").run();
  } finally { db.close(); }
}
function counts(): Record<string, number> {
  const db = new DatabaseSync(file(), { readOnly: true });
  try { return Object.fromEntries(COUNTED.map(table => [table, Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n)])); } finally { db.close(); }
}
function rowsWhere(table: string, where: string): number {
  const db = new DatabaseSync(file(), { readOnly: true });
  try { return Number(db.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get()!.n); } finally { db.close(); }
}
function place(): Array<{ tbl: string; body: string }> {
  if (!existsSync(placeFile())) return [];
  const db = new DatabaseSync(placeFile(), { readOnly: true });
  try { return db.prepare('SELECT tbl, body FROM set_aside ORDER BY id').all() as Array<{ tbl: string; body: string }>; } finally { db.close(); }
}
const status = async () => (await api('GET', '/api/memory/status')).body;
const passRow = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return db.prepare('SELECT started_at, finished_at, result FROM upgrade_integrity_pass WHERE id=1').get() as { started_at: number; finished_at: number | null; result: string | null }; } finally { db.close(); } };
/** The whole rows a where-clause names, as the place keeps them (one JSON object per row). */
function bodies(table: string, where: string): string[] {
  const db = new DatabaseSync(file(), { readOnly: true });
  try { return db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all().map(row => JSON.stringify(row)); } finally { db.close(); }
}

/** A started server whose real pass has held on the fixture's bad row. */
async function heldServer(n: number, bad: Bad, code: string, before?: () => Promise<{ thread: string; botOwner?: string }>, core = false, amend?: (db: DatabaseSync) => void, instrumentationSource?: string) {
  // core: the 1.0.25 memory core on in the server process (as delegation-pack-chip-1026-api.test.ts runs it; kept across restarts)
  fixture = await launchVerificationServer(process.env, undefined, core ? { instrumentationSource: "process.env.MURAGE_MEMCORE='1';" } : instrumentationSource ? { instrumentationSource } : undefined);
  await proveOwner();
  const where = before ? await before() : { thread: 'w-thread' };
  await fixture.stop();
  writeFixture(n, bad, where.thread, where.botOwner);
  if (amend) { const db = new DatabaseSync(file()); try { amend(db); } finally { db.close(); } }
  await fixture.restart();
  await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the real pass holds on the bad row' }).toBe(code);
  return counts();
}
/** The owner's press, then the run to its end (the pass row finished, whatever it ended with). */
async function press() {
  const answer = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' });
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the run the owner asked for ends' }).toBe(true);
  return answer;
}
/** (d): every counted row is in its table or in the place, exactly once. */
function equation(before: Record<string, number>) {
  const after = counts(), aside = place();
  for (const table of COUNTED) expect(after[table]! + aside.filter(row => row.tbl === table).length, `(d) ${table}: in its table or in the place, exactly once`).toBe(before[table]);
}

const ROWS: Array<{ name: string; bad: Bad; code: string; moved: Record<string, string> }> = [
  // W2: the evidence names a source version that is not there: it moves with the record it refuses (rule 3), then the record's details (next run)
  { name: 'W2 REFERENCE', bad: 'reference', code: 'INVALID_MEMORY_REFERENCE', moved: { memory_evidence: "record_id='w-rec-bad'", memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'" } },
  // W3 JSON_SHAPE, chain: the version moves (shape), its evidence is then an orphan and moves WITH its record (rule 3, mutant EVIDENCE-ONLY), then the details
  { name: 'W3 JSON_SHAPE chain', bad: 'shape', code: 'INVALID_MEMORY_JSON_SHAPE', moved: { memory_source_versions: "source_id='w-src-bad'", memory_evidence: "record_id='w-rec-bad'", memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'" } },
  // W4: a ledger row whose scope is gone
  { name: 'W4 LEARNING_EVENT', bad: 'learning', code: 'INVALID_MEMORY_LEARNING_EVENT', moved: { memory_learning_events: "id='w-event-bad'" } },
];

for (const n of [10, 1000]) for (const row of ROWS) {
  sr07(`${row.name} N=${n}: one press sets the bad row aside, checks again and memory is back on (a-e)`, async () => {
    const before = await heldServer(n, row.bad, row.code);
    expect(existsSync(placeFile()), 'no place before the press').toBe(false);
    const was = Object.fromEntries(Object.entries(row.moved).map(([table, where]) => [table, bodies(table, where)]));
    const answer = await press();
    const after = await status();
    expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, mode: after.mode, storedMode: after.storedMode, pass: passRow() })})`).toBe('on');
    expect(after.held).toBe(false);
    expect(passRow().result, '(a) the run ended passed').toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    for (const [table, where] of Object.entries(row.moved)) {
      expect(rowsWhere(table, where), `(c) ${table} ${where}: left its table`).toBe(0);
      expect(place().filter(entry => entry.tbl === table).map(entry => entry.body), `(c) ${table}: its body is in the place`).toEqual(was[table]);
    }
    expect(rowsWhere('memory_records', "id LIKE 'w-rec-%' AND id!='w-rec-bad'"), 'the good records stay').toBe(n);
    equation(before);
    expect(answer.status, '(e) the press is answered').toBe(200);
  }, 240_000);
}

// W22 (ASTRA :23533 High, set-aside.ts openSetAsidePlace): a step's "already copied" check (setAsideRows `seen`, one lookup per copied row) reads that
// row's earlier copies through an index, not the whole place: without it each copy scanned every row ever set aside, inside the step. Entry: POST
// /api/memory/action set-aside-damaged on a held server; the place file the real press wrote is then asked for the plan of that lookup. Base RED at
// the press (:22096 (6)); mutant NO-INDEX (the index line removed) RED at the plan line.
sr07('W22 place lookup N=10: the place a real press writes answers the step\'s already-copied check by its row index, not a scan', async () => {
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE');
  expect((await press()).status, 'the press is accepted').toBe(200);
  expect(passRow().result, 'the run ended passed').toBe('passed');
  const db = new DatabaseSync(placeFile(), { readOnly: true });
  try {
    const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM set_aside WHERE tbl=? AND row_id=? AND body=?').all('memory_records', 1, '{}') as Array<{ detail: string }>).map(step => step.detail);
    expect(plan.some(detail => /USING INDEX set_aside_row/.test(detail)) && !plan.some(detail => /^SCAN set_aside/.test(detail)), `W22: the already-copied check reads one row's copies (${JSON.stringify(plan)})`).toBe(true);
  } finally { db.close(); }
}, 240_000);

// W6 (DESIGN-MEMHOLD r5 W6, chain; round 8, no cell before): the bad record's source version has a bad shape, and the record carries its evidence,
// its details and a learning event. One press, and the chain takes more than one step: the version leaves first (shape), then its evidence is an
// orphan the next run's reference walk names and it leaves WITH its record, the record's details and its event (rule 3, keyedTo); only a run that moves
// nothing passes. Entry: POST /api/memory/action set-aside-damaged (integrity-pass.ts setAside / endOfRun). Base RED at the press (:22096 (6)).
// Null mutants: KEYS-ON (the delete runs with foreign keys on: the version's delete is refused while its evidence names it, and a record's delete would
// cascade its details row, so the step is refused and memory stays held) RED at (a); PASS-EARLY (a run that moved something passes) RED at (c).
sr07('W6 chain N=10: version, then evidence with its record, details and learning event leave in one press over at least two steps (a-d)', async () => {
  const before = await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', undefined, false, db => {
    db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,record_id,record_version,detail,created_at) VALUES('w-event-chain','w-scope','activated','w-rec-bad',1,'{}',?)").run(T);
  });
  const chain: Record<string, string> = { memory_source_versions: "source_id='w-src-bad'", memory_evidence: "record_id='w-rec-bad'", memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'", memory_learning_events: "id='w-event-chain'" };
  const was = Object.fromEntries(Object.entries(chain).map(([table, where]) => [table, bodies(table, where)]));
  for (const [table, body] of Object.entries(was)) expect(body.length, `setup: ${table} holds the chain row`).toBe(1);
  const answer = await press();
  const after = await status();
  expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
  expect(passRow().result, '(a) the run ended passed').toBe('passed');
  expect(after.capture, '(b) capture is on').toBe('on');
  for (const [table, where] of Object.entries(chain)) {
    expect(rowsWhere(table, where), `W6 (c) ${table} ${where}: left its table`).toBe(0);
    expect(place().filter(entry => entry.tbl === table).map(entry => entry.body), `W6 (c) ${table}: its body is in the place`).toEqual(was[table]);
  }
  const steps = readFileSync(fixture!.info.logPath, 'utf8').split('\n').filter(line => /set \d+ rows aside at the owner's request/.test(line)).length;
  expect(steps, 'W6: the chain took at least two moving steps in the one press').toBeGreaterThanOrEqual(2);
  equation(before);
  expect(answer.status, '(e) the press is answered').toBe(200);
}, 240_000);

// W15 (i): rule 2. A row the button never moves (memory_sources: every refusal of a record is read through it; the excluded-chats binding): the press is
// accepted, the run ends in the plain hold, the place stays empty and the row is still in its table (mutant SOURCES-MOVE).
for (const cell of [{ bad: 'source-scope' as const, table: 'memory_sources', where: "id='w-src-bad'" }, { bad: 'binding-scope' as const, table: 'memory_scope_bindings', where: "id='w-bind-bad'" }]) {
  sr07(`W15 (i) ${cell.table} N=10: never moved, the run ends in the hold`, async () => {
    await heldServer(10, cell.bad, 'INVALID_MEMORY_REFERENCE');
    const startedBefore = passRow().started_at;
    const answer = await press();
    expect(answer.status, 'the press is accepted').toBe(200);
    expect(passRow().started_at, 'a run the owner asked for began again').toBeGreaterThan(startedBefore);
    expect(rowsWhere(cell.table, cell.where), `${cell.table}: the row is still in its table`).toBe(1);
    expect(place().length, 'the place holds nothing').toBe(0);
    expect(passRow().result, 'the run ends in the hold').toBe('held:INVALID_MEMORY_REFERENCE');
    expect((await status()).recall).toBe('off');
  }, 240_000);
}

// W15 (i) disclosure (ASTRA :23319 High, set-aside.ts NEVER_MOVED): a damaged disclosure receipt is never moved. Moving it would fire its delete triggers
// and drop the reply lineage (memory_disclosure_outputs, memory_disclosure_refs) uncopied. The press is accepted, the run ends in the plain hold, the
// receipt and every lineage row of its bundle are still there and the place holds nothing. Entry: POST /api/memory/action set-aside-damaged.
// Base RED at the press (:22096 (6)); mutant DISCLOSURE-MOVES (the three tables out of NEVER_MOVED) RED at the lineage line.
sr07('W15 (i) memory_disclosures N=10: never moved, its reply lineage stays, the run ends in the hold', async () => {
  await heldServer(10, 'disclosure', 'INVALID_MEMORY_JSON_SHAPE');
  const lineage = () => rowsWhere('memory_disclosure_outputs', "bundle_id='w-bundle-bad'") + rowsWhere('memory_disclosure_refs', "bundle_id='w-bundle-bad'");
  const before = lineage();
  expect(rowsWhere('memory_disclosure_outputs', "bundle_id='w-bundle-bad'"), 'setup: the receipt has its output lineage row').toBe(1);
  const answer = await press();
  expect(answer.status, 'the press is accepted').toBe(200);
  expect(lineage(), 'W15 (i) disclosure: every lineage row of the bundle is still there').toBe(before);
  expect(rowsWhere('memory_disclosures', "bundle_id='w-bundle-bad'"), 'memory_disclosures: the receipt is still in its table').toBe(1);
  expect(place().length, 'the place holds nothing').toBe(0);
  expect(passRow().result, 'the run ends in the hold').toBe('held:INVALID_MEMORY_JSON_SHAPE');
}, 240_000);

// W15 (ii) (DESIGN-MEMHOLD r5 H1, rule 3; mutant EVIDENCE-ONLY): the owner excluded chat T from memory and then deleted it; an owner-statement record
// said in T (the bot's own scope) rests on a source version whose payload has a bad shape. The press moves the version, then its evidence WITH the
// record (withRecordsTheyRefuse), so the run passes and the record is not recalled in another chat. Entry: the bot's turn in its own direct chat calls
// POST /api/internal/memory/search through the turn's memory credential (memory/routes.ts search -> memory/search.ts searchMemory), as the engine's
// memory_search tool does. The owner's own line of the asking chat, captured in the same scope as the bad record and holding the same words, IS found in that same call (the
// positive control). Base RED at the
// press (the action does not exist, :22096 (6)); the cell's own RED is EVIDENCE-ONLY (the evidence leaves without its record: recalled).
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
    const fs = await import('node:fs'); const path = await import('node:path');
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
`.replaceAll('__REPLACEMENT_JSON__', () => JSON.stringify(replacement)).replaceAll('__ANCHOR_JSON__', () => JSON.stringify(anchor));
/** The owner says `line` in the bot's direct chat; that turn's engine calls POST /api/internal/memory/search for `words` with the turn's memory
 * credential (the engine's memory_search tool). Each ask is one real turn and one real search call. The bot asks until the index helper owes no
 * lexical projection (a record left in its table would be in the index by then) and the search returns the owner's own line (captured on the first
 * ask in the scope the chat reads: the positive control); the hits of that answer are returned. */
async function askSearch(bot: any, words: string, line: string): Promise<Array<{ id: string; text: string }>> {
  writeFileSync(join(fixture!.info.dataDir, SEARCH_PLAN), JSON.stringify({ route: '/api/internal/memory/search', body: { query: words, limit: 10 } }));
  const resultPath = join(fixture!.info.dataDir, SEARCH_RESULT);
  const owed = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return Number(db.prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='pending'").get()!.n); } finally { db.close(); } };
  let hits: Array<{ id: string; text: string }> = [], last = '';
  for (let ask = 0; ask < 20 && !(hits.some(hit => hit.text === line) && owed() === 0); ask++) {
    rmSync(resultPath, { force: true });
    const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line });
    expect(said.status, `setup: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202);
    await expect.poll(() => existsSync(resultPath), { timeout: 30_000, message: 'setup: the engine made the search call' }).toBe(true);
    last = readFileSync(resultPath, 'utf8');
    hits = (JSON.parse(last).result?.hits ?? []).map((hit: any) => ({ id: String(hit.id), text: String(hit.text) }));
    for (const until = Date.now() + 30_000; Date.now() < until && (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;) await new Promise(resolve => setTimeout(resolve, 200));
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  expect(owed(), 'setup: the index helper owes no projection').toBe(0);
  expect(hits.map(hit => hit.text), `setup: the search answered with the owner's own line of this chat (${last.slice(0, 300)})`).toContain(line);
  return hits;
}
/** A bot on the fake engine above, allowed its memory (the search runs on its turns). */
async function searchBot(name: string) {
  const bot = (await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memholdtool', model: 'late-1' } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status, 'setup: the bot may use its memory').toBe(200);
  return bot;
}
/** The scope the bot's direct chat reads (its conversation scope; made here when the server has not made it yet). */
const directScope = (db: DatabaseSync, bot: any) => String((db.prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=? ORDER BY rowid LIMIT 1").get(bot.threadId)
  ?? (db.prepare("INSERT INTO memory_scopes VALUES('w-scope-direct','conversation',?,'[]',0)").run(bot.threadId), { id: 'w-scope-direct' }))!.id);
sr07('W15 (ii) excluded then deleted chat N=10: the run passes, its record is not recalled from another chat nor brought over as a core note', async () => {
  let bot!: any; let chat!: string;
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
    bot = await searchBot('Lantern search');
    chat = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Lanterns' })).body.task.threadId as string;
    expect((await api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [chat] })).status, 'setup: chat T is excluded').toBe(200);
    expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${chat}`)).status, 'setup: chat T is deleted').toBeLessThan(300);
    return { thread: chat, botOwner: bot.id };
  }, false, db => {
    // the scope the asking chat reads (the bot's direct chat's conversation scope, where the owner's own line of that chat is captured too): the record
    // said in T would be recalled there, in another chat than T
    const scope = directScope(db, bot);
    db.prepare("UPDATE memory_sources SET scope_id=? WHERE id='w-src-bad'").run(scope);
    db.prepare("UPDATE memory_records SET scope_id=? WHERE id='w-rec-bad'").run(scope);
    // what every record write leaves for the index helper (authority.ts:504): the record is projected into the recall index like any record
    db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-rec-bad',1,0,'pending','pending',NULL)").run();
  }, SEARCH_ENGINE);
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  writeFileSync(join(fixture!.info.dataDir, SEARCH_PLAN), JSON.stringify({ route: '/api/internal/memory/search', body: { query: WORDS, limit: 10 } }));
  const hits = await askSearch(bot, WORDS, 'What do you know about violet lanterns?');
  // soft: a failure here still lets the core-note line below run, so one mutant run gives a receipt for each line
  expect.soft(hits.filter(hit => hit.id === 'w-rec-bad' || hit.text.includes('damaged fixture fact')).map(hit => hit.id), 'W15 (ii): the record said in the excluded, deleted chat is not recalled in another chat').toEqual([]);
  // the core is switched on (a start with the switch file): 1.0.24's live records are brought over as notes (memcore/legacy-v14.ts bringOverLegacyV14),
  // which refuses an excluded or deleted chat's record only through its evidence rows. Listed through the owner route (notes-list)
  writeFileSync(join(fixture!.info.dataDir, 'memcore-switch-on'), '1');
  await fixture!.restart(); await proveOwner();
  const notes = ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).map((note: any) => String(note.text));
  expect(notes, `setup: the core brought the owner's own line over (${JSON.stringify(notes).slice(0, 300)})`).toContain('What do you know about violet lanterns?');
  expect(notes.filter((text: string) => text.includes('damaged fixture fact')), 'W15 (ii): the record said in the excluded, deleted chat is not brought over as a core note').toEqual([]);
  expect(rowsWhere('memory_records', "id='w-rec-bad'") + rowsWhere('memory_evidence', "record_id='w-rec-bad'"), '(c) the record left with its evidence').toBe(0);
  // the chat's deletion refused these words: the rows left their tables but were never copied (withheldFromPlace, FABLE :22613 H1)
  expect(place().filter(row => row.body.includes('damaged fixture fact')).map(row => row.tbl), '(c) the refused record is not copied to the place').toEqual([]);
}, 240_000);

// W15 (iii) (DESIGN-MEMHOLD r5 H1, rule 3; mutant MEMBER-ONLY): an older checkpoint version still 'active' whose member row is orphaned. The fixture's
// family has no head row at all (the member names a gone family), not a newer live head beside it: the bring-over refuses the record through its member
// row either way (legacy-v14.ts LEGACY_V14_LIVE_SQL). The press moves the member WITH its record (withRecordsTheyRefuse), so the run passes and the old version is not brought
// over as a core note when the core is switched on (memcore/legacy-v14.ts readLegacyV14Live refuses a member record only through its member row).
// Entry: POST /api/memory/action set-aside-damaged; a bot turn's POST /api/internal/memory/search (as W15 (ii)); a start with the core on and POST
// /api/memory/action notes-list. Base RED at the press
// (:22096 (6)); the cell's own RED is MEMBER-ONLY (the member leaves without its record: the old version is brought over). Round 9 (ASTRA :23444): the search line is a no-leak line, NOT a MEMBER-ONLY witness: a probe under MEMBER-ONLY (seat r10 p-MEMBER-ONLY.log) found the old version active, unmembered and lexically indexed in the asking scope, and the real memory_search still did not return it (a bare checkpoint-kind record is not a tool-route hit); the leak MEMBER-ONLY opens is the core bring-over, RED at the core-note line.
sr07('W15 (iii) orphaned checkpoint member N=10: the run passes, the old version is not recalled from another chat nor brought over as a core note', async () => {
  let bot!: any;
  await heldServer(10, 'member', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot('Checkpoint search'); return { thread: 'w-thread' }; }, false, db => {
    // the old version and its source in the scope the asking chat reads; its projection receipt as every record write leaves it (authority.ts:504)
    const scope = directScope(db, bot);
    db.prepare("UPDATE memory_sources SET scope_id=? WHERE id='w-src-old'").run(scope);
    db.prepare("UPDATE memory_records SET scope_id=? WHERE id='w-rec-old'").run(scope);
    db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-rec-old',1,0,'pending','pending',NULL)").run();
  }, SEARCH_ENGINE);
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  const hits = await askSearch(bot, 'older checkpoint', 'Tell me about the older checkpoint.');
  // soft: a failure here still lets the core-note line below run, so one mutant run gives a receipt for each line
  expect.soft(hits.filter(hit => hit.id === 'w-rec-old' || hit.text.includes('An older checkpoint')).map(hit => hit.id), 'W15 (iii) no-leak line (not the MEMBER-ONLY witness, see above): the old version is not recalled in another chat').toEqual([]);
  writeFileSync(join(fixture!.info.dataDir, 'memcore-switch-on'), '1');
  await fixture!.restart(); await proveOwner();
  const notes = ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).map((note: any) => String(note.text));
  expect(notes, `setup: the core brought the workspace fact over (${JSON.stringify(notes).slice(0, 300)})`).toContain('Fixture fact number 0 about copper kettles.');
  expect(notes.filter((text: string) => text.includes('An older checkpoint')), 'W15 (iii): the orphaned member\'s old version is not brought over as a core note').toEqual([]);
  expect(rowsWhere('memory_checkpoint_members', "family_id='w-fam-gone'") + rowsWhere('memory_records', "id='w-rec-old'"), '(c) the member left with its record').toBe(0);
  // nothing refused them: the member row and its record version are both in the place (mutant DROP: deleted without the copy)
  expect(place().filter(row => row.body.includes('w-rec-old') && (row.tbl === 'memory_checkpoint_members' || row.tbl === 'memory_records')).map(row => row.tbl).sort(), '(c) the member and its record version are in the place').toEqual(['memory_checkpoint_members', 'memory_records']);
}, 240_000);

// W15 (iv) (DESIGN-MEMHOLD r5 H1c, rule 3, set-aside.ts withRecordsTheyRefuse memory_derivations arm; mutant DERIVATION-ONLY): a derivation row names a
// parent version that is not there; while it stands, every reader refuses its CHILD (index-reader.ts DIRECT_ANCESTRY: the parent is gone). The press
// moves the derivation row WITH the child it refuses, so the child is not recalled once the derivation has left. Entry: POST /api/memory/action
// set-aside-damaged; a bot turn's POST /api/internal/memory/search (as W15 (ii)); a start with the core on and POST /api/memory/action notes-list.
// Base RED at the press (:22096 (6)); the cell's own RED is DERIVATION-ONLY (the derivation leaves without its child: the child is recalled).
sr07('W15 (iv) derivation with a gone parent N=10: the run passes, its child is not recalled from another chat nor brought over as a core note', async () => {
  let bot!: any;
  await heldServer(10, 'derivation', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot('Derivation search'); return { thread: 'w-thread' }; }, false, db => {
    // the child in the scope the asking chat reads; its projection receipt as every record write leaves it (authority.ts:504)
    db.prepare("UPDATE memory_records SET scope_id=? WHERE id='w-rec-child'").run(directScope(db, bot));
    db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-rec-child',1,0,'pending','pending',NULL)").run();
  }, SEARCH_ENGINE);
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  const hits = await askSearch(bot, 'amber bridges', 'Tell me about the amber bridges.');
  // soft: a failure here still lets the core-note line below run, so one mutant run gives a receipt for each line
  expect.soft(hits.filter(hit => hit.id === 'w-rec-child' || hit.text.includes('derived fixture fact')).map(hit => hit.id), 'W15 (iv): the child of the gone parent is not recalled in another chat').toEqual([]);
  writeFileSync(join(fixture!.info.dataDir, 'memcore-switch-on'), '1');
  await fixture!.restart(); await proveOwner();
  const notes = ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).map((note: any) => String(note.text));
  expect(notes, `setup: the core brought a fixture fact over (${JSON.stringify(notes).slice(0, 300)})`).toContain('Fixture fact number 0 about copper kettles.');
  expect(notes.filter((text: string) => text.includes('derived fixture fact')), 'W15 (iv): the child of the gone parent is not brought over as a core note').toEqual([]);
  expect(rowsWhere('memory_derivations', "child_id='w-rec-child'") + rowsWhere('memory_records', "id='w-rec-child'"), '(c) the derivation left with its child').toBe(0);
  // nothing refused them: the derivation row and its child are both in the place (mutant DROP: deleted without the copy)
  expect(place().filter(row => row.body.includes('w-rec-child') && (row.tbl === 'memory_derivations' || row.tbl === 'memory_records')).map(row => row.tbl).sort(), '(c) the derivation and its child are in the place').toEqual(['memory_derivations', 'memory_records']);
}, 240_000);

// W8 (DESIGN-MEMHOLD r5 W8; round 8, no cell before): the server is killed (SIGKILL) right after the place's copy commits, and in a second cell right
// after the delete from messages.db commits. The fixture also holds a record whose scope link is broken, with good evidence on it (its evidence is an
// orphan once the record leaves). At each kill point every counted row is in its table or in the place (never neither) and no row is twice in the
// place; the next start shows the plain hold (a press is never carried across a start); a second press ends a-d with no row twice in the place and
// never 'passed' with that evidence left in its table. Entry: POST /api/memory/action set-aside-damaged, the kill injected in the server process at
// the step's own COMMIT (as memcore-migrate-crash-1025-api.test.ts). Base RED at the first press (400, :22096 (6)).
// Mutants: DELETE-FIRST (the delete commits before the copy) RED at the delete cell's kill-point line; NO-SEEN (a row already in the place is copied
// again) RED at the copy cell's second-press twice line; DROP RED at the equation.
const KILL_AT = `
  const sqlite = await import('node:sqlite'); const fs = await import('node:fs'); const path = await import('node:path');
  const dir = process.env.MURAGE_DATA_DIR; let armed = '';
  const run = sqlite.StatementSync.prototype.run, exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.StatementSync.prototype.run = function (...args) {
    const result = run.apply(this, args); const sql = String(this.sourceSQL);
    if (sql.startsWith('INSERT INTO set_aside(')) armed = 'copy';
    else if (sql.startsWith('DELETE FROM "memory_') && sql.endsWith('WHERE rowid=?')) armed = 'delete';
    return result;
  };
  sqlite.DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql === 'COMMIT' && armed) {
      const file = path.join(dir, 'kill-at'), at = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (at === armed) { fs.rmSync(file, { force: true }); fs.writeFileSync(path.join(dir, 'killed-' + at), '1'); process.kill(process.pid, 'SIGKILL'); }
      armed = '';
    }
    return result;
  };`;
for (const at of ['copy', 'delete'] as const) {
  sr07(`W8 SIGKILL after the ${at} commit N=1000: every row in its table or the place, the plain hold at the next start, a second press ends a-d`, async () => {
    const before = await heldServer(1000, 'shape', 'INVALID_MEMORY_REFERENCE', undefined, false, db => {
      db.exec('PRAGMA foreign_keys=OFF'); // as writeFixture: the record names a scope that is not there on purpose
      db.prepare("INSERT INTO memory_records VALUES('w-rec-noscope',1,'w-scope-gone','fact','A fixture fact whose scope is gone.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      db.prepare("INSERT INTO memory_evidence VALUES('w-rec-noscope',1,'w-src-1',1,0,4)").run();
    }, KILL_AT);
    const dir = fixture!.info.dataDir;
    writeFileSync(join(dir, 'kill-at'), at);
    // the press is answered before its first step runs, or the kill can come first and leave no answer (the kill is checked next); base answers 400 here
    const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
    if (first) expect(first.status, `W8 ${at}: the press is accepted`).toBe(200);
    await expect.poll(() => existsSync(join(dir, `killed-${at}`)), { timeout: 60_000, message: `setup: the server was killed after the ${at} commit` }).toBe(true);
    await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
    const killed = counts(), aside = place();
    for (const table of COUNTED) expect(killed[table]! + aside.filter(row => row.tbl === table).length, `W8 ${at}: every ${table} row is in its table or in the place at the kill`).toBeGreaterThanOrEqual(before[table]!);
    // positive control: the kill came after a step had copied (a kill before any step proves nothing)
    expect(aside.length, 'control: the place holds the killed step').toBeGreaterThan(0);
    const twice = (rows: Array<{ tbl: string; body: string }>) => rows.length - new Set(rows.map(row => `${row.tbl}\u0000${row.body}`)).size;
    expect(twice(aside), `W8 ${at}: no row is twice in the place at the kill`).toBe(0);
    await fixture!.restart(); await proveOwner();
    await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: `W8 ${at}: the next start shows the plain hold` }).toBeTruthy();
    expect(passRow().finished_at, `W8 ${at}: the press is not carried across the start`).not.toBeNull();
    const answer = await press();
    const after = await status();
    expect(after.recall, `W8 ${at} (a) recall is on again after the second press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
    expect(passRow().result, `W8 ${at} (a) the second run ended passed`).toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    expect(rowsWhere('memory_evidence', "record_id IN ('w-rec-noscope','w-rec-bad')"), `W8 ${at}: never passed with the orphaned evidence left in its table`).toBe(0);
    expect(twice(place()), `W8 ${at}: no row is twice in the place after the second press`).toBe(0);
    equation(before);
    expect(answer.status, '(e) the second press is answered').toBe(200);
  }, 240_000);
}

// W13: control, no press. A held file through two restarts, idle: the hold and the tables are unchanged and there is no place (green on base and tip).
it('W13 control N=10: no press, two restarts: hold and tables unchanged, no place file', async () => {
  const before = await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  for (let i = 0; i < 2; i++) { await fixture!.restart(); await proveOwner(); }
  expect((await status()).hold).toBe('INVALID_MEMORY_REFERENCE');
  expect(counts()).toEqual(before);
  expect(existsSync(placeFile())).toBe(false);
}, 240_000);

// W7 (restart between the press and the end of its run): a start never carries a press on (P2). The row is left in the exact state the press writes
// (integrity-state.ts requestSetAside: unfinished, result still held), as a process killed mid-run leaves it; the entry point under test is the server
// start. The start puts the plain hold back and moves nothing (mutant NO-OPEN-RULE: the run carries on and moves the rows). Then the owner presses
// again through the route and one press ends a-d (base RED there: the action does not exist).
sr07('W7 open rule N=10: a press is never carried across a start; a second press ends a-d', async () => {
  const before = await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  await fixture!.stop();
  { const db = new DatabaseSync(file()); try { db.prepare("UPDATE upgrade_integrity_pass SET phase='output-index',cursor=NULL,done=0,finished_at=NULL WHERE id=1").run(); } finally { db.close(); } }
  await fixture!.restart(); await proveOwner();
  // give a carried-on run every chance to move (the whole pass over N=10 takes milliseconds)
  await new Promise(resolve => setTimeout(resolve, 3_000));
  expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'"), 'the start moved nothing').toBe(1);
  expect(existsSync(placeFile()), 'the start wrote no place').toBe(false);
  const row = passRow();
  expect(row.finished_at, 'the start put the plain hold back').not.toBeNull();
  expect(row.result).toBe('held:INVALID_MEMORY_REFERENCE');
  const answer = await press();
  expect((await status()).recall, '(a) the second press brings memory back').toBe('on');
  expect(passRow().result).toBe('passed');
  equation(before);
  expect(answer.status).toBe(200);
}, 240_000);

// W12 (H2, MAIN-RULING :22096 H2b/H1c): an owner's removal reaches the place. The bad record's words (its text, 'violet lanterns') are set aside by a
// real press, with its evidence, details and source version; then the owner removes them through the shipped route of each door. The words are gone
// from the place rows AND from the place file's bytes (secure_delete), and the place row of an unrelated chat stays. Base RED at (a) of the press
// (the action does not exist); the cell's own assertion is the words-gone line, RED under NO-CLEAN (no clean) and KEY-ONLY (the named key only: the
// set-aside evidence row's record is not followed, so the record's words stay).
const WORDS = 'violet lanterns';
async function realBotChat(): Promise<{ bot: any; chat: string }> {
  const models = (await api('GET', '/api/instances')).body.instances.find((engine: any) => engine.instanceId === 'verification').models.options;
  const bot = (await api('POST', '/api/bots', { name: 'Kettle', modelSelection: { instanceId: 'verification', model: models[0].id } })).body.bot;
  const chat = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Lanterns' })).body.task.threadId as string;
  return { bot, chat };
}
/** Rows written into the place as an earlier press would have left them (one JSON body per row). */
function putAside(rows: Array<[string, Record<string, unknown>]>) {
  const db = new DatabaseSync(placeFile());
  try { let at = 999990; for (const [tbl, body] of rows) db.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)").run(tbl, at--, JSON.stringify(body)); } finally { db.close(); }
}
/** A live continuity item (version 2) in the fixture's scope, written beside the running server. */
function livePip() {
  const db = new DatabaseSync(file());
  try { db.prepare("INSERT INTO memory_records VALUES('w-pip',2,'w-scope','commitment','A promise about copper kettles.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T); } finally { db.close(); }
}
const placeHolds = (text: string) => existsSync(placeFile()) && readFileSync(placeFile()).includes(Buffer.from(text));
const W12_DOORS: Array<{ name: string; entry: string; botScope?: boolean; groupTask?: true; core?: true; words?: string; ids?: string[]; amend?: (db: DatabaseSync) => void; extra?: (ctx: { bot: any; chat: string }) => void; remove: (ctx: { bot: any; chat: string; group?: string }) => Promise<{ status: number; body: any }> }> = [
  // forget.ts forgetMemory (settings.ts forget branch): a source; keys = the source, its message id (H2b) and, from the place, its evidence's record
  { name: 'source forget', entry: 'POST /api/memory/action forget source', remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' }) },
  // capture.ts captureThreadDeletion (deleteThread's transaction): the chat, its sources and their records
  { name: 'chat delete', entry: 'DELETE /api/bots/:id/tasks/:thread', remove: ({ bot, chat }) => api('DELETE', `/api/bots/${bot.id}/tasks/${chat}`) },
  // store.ts deleteBot (before the deletion record): the bot's scopes, sources and their records. The bad source is in the bot's own scope in a chat
  // that is NOT one of its tasks, so the chat deletions deleteBot runs later cannot clean it for the bot's door (Opus self-review H-B)
  { name: 'bot delete', botScope: true, entry: 'DELETE /api/bots/:id', remove: ({ bot }) => api('DELETE', `/api/bots/${bot.id}`) },
  // round 3 (FABLE :22415 H2): store.ts deleteGroupTask (DELETE /api/groups/:id/tasks/:thread): a room task's chat, cleaned before its first change
  { name: 'group task delete', groupTask: true, entry: 'DELETE /api/groups/:id/tasks/:thread', remove: ({ group, chat }) => api('DELETE', `/api/groups/${group}/tasks/${chat}`) },
  // round 3 (self-review H-A): forget.ts forgetMemory record arm. A LIVE record (w-rec-0) is forgotten; the place holds a twin set aside earlier on the
  // same source bytes (an evidence row on w-src-0 rev 1 bytes 0-4 and its record, words 'amber kites'): the twin goes through its evidence span
  { name: 'record forget, same-bytes twin in the place', entry: 'POST /api/memory/action forget record', words: 'amber kites', ids: ['w-rec-twin'],
    extra: () => { const db = new DatabaseSync(placeFile()); try {
      const put = db.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_evidence', 999997, JSON.stringify({ record_id: 'w-rec-twin', record_version: 1, source_id: 'w-src-0', source_revision: 1, start_byte: 0, end_byte: 4 }));
      put.run('memory_records', 999996, JSON.stringify({ id: 'w-rec-twin', version: 1, scope_id: 'w-scope', text: 'A twin of fact zero about amber kites.' }));
    } finally { db.close(); } },
    remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-0' }) },
  // round 3 (H2b): a place row that names the source ONLY by its message id (no source id, no record id) still goes with the source forget
  { name: 'source forget, row keyed by message id only', entry: 'POST /api/memory/action forget source',
    extra: () => { const db = new DatabaseSync(placeFile()); try { db.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE','memory_learning_events',999998,?)").run(JSON.stringify({ id: 'w-event-msg', message_id: 'w-msg-bad', note: 'A learned line about violet lanterns.' })); } finally { db.close(); } },
    remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' }) },
  // round 8 (FABLE :23146 H1, :22096 H2b "core on and off", KEYS-ON): the same message-id-only row and the same source forget with the 1.0.25 core on
  { name: 'source forget, row keyed by message id only, core on', core: true, entry: 'POST /api/memory/action forget source (MURAGE_MEMCORE=1)',
    extra: () => { const db = new DatabaseSync(placeFile()); try { db.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE','memory_learning_events',999998,?)").run(JSON.stringify({ id: 'w-event-msg', message_id: 'w-msg-bad', note: 'A learned line about violet lanterns.' })); } finally { db.close(); } },
    remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' }) },
  // round 8 (FABLE :23146 H1, :22096 H1c W15 cell): the bad record was approved into another scope as a copy (a derivation row, parent = the bad
  // record, child = the copy). The real press sets the bad source version aside, then its evidence with the record, then the derivation that now names
  // a gone parent WITH its child (set-aside.ts withRecordsTheyRefuse). The source forget then follows the place's evidence to the record and the
  // derivation from parent to child (HANDS_ON memory_derivations): the copy's words leave the place (mutant DERIV-KEYS-DROP: they stay)
  { name: 'source forget, copy derived from the bad record', entry: 'POST /api/memory/action forget source', words: 'tin whistles', ids: ['w-rec-copy'],
    amend: db => {
      db.prepare("INSERT INTO memory_scopes VALUES('w-scope-copy','conversation','w-owner-copy','[]',0)").run();
      db.prepare("INSERT INTO memory_records VALUES('w-rec-copy',1,'w-scope-copy','fact','An approved copy about tin whistles.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-bad',1,'w-rec-copy',1)").run();
    },
    extra: () => { const moved = place().filter(row => row.body.includes('w-rec-copy')).map(row => row.tbl); expect(moved, `setup: the press moved the derivation with its child (${JSON.stringify(moved)})`).toEqual(expect.arrayContaining(['memory_derivations', 'memory_records'])); },
    remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' }) },
  // round 3: evolution-forgetting.ts forgetBotLearningData (DELETE learning data): keys = the bot and its lessons; a lesson set aside for this bot
  // goes, and another bot's copy of it (its parent_id names the lesson: the lesson hands its id on)
  { name: 'learned data, another bot copy', entry: 'DELETE /api/bots/:id/learning/data', words: 'amber kites', ids: ['w-lesson-twin'],
    extra: ({ bot }) => putAside([['memory_lessons', { id: 'w-lesson-twin', version: 1, bot_id: bot.id, body: 'Lesson about amber kites.' }],
      ['memory_lessons', { id: 'w-lesson-copy', version: 1, bot_id: 'w-other-bot', parent_id: 'w-lesson-twin', body: 'Copied lesson about amber kites.' }]]),
    remove: ({ bot }) => api('DELETE', `/api/bots/${bot.id}/learning/data`, { expectedRevision: 0, idempotencyKey: 'w12-learned-data-1' }) },
  // round 3: identity.ts deletePipRecord (forget-pip, after its version fence): every version of the item in the place goes
  { name: 'continuity delete', entry: 'POST /api/memory/action forget-pip', words: 'amber kites', ids: [],
    extra: () => { livePip(); putAside([['memory_records', { id: 'w-pip', version: 1, scope_id: 'w-scope', kind: 'commitment', text: 'An older promise about amber kites.' }]]); },
    remove: () => api('POST', '/api/memory/action', { action: 'forget-pip', id: 'w-pip', expectedVersion: 2 }) },
  // round 4 (FABLE :22613 H2): forget.ts forgetMemory family arm (:100). A live checkpoint family (head on w-rec-1) is written beside the running server;
  // the place holds an older member set aside earlier (its member row names the family, its record holds 'amber kites'). The owner forgets the head
  // record: the family's clean keys the family id, the member row goes and hands its record on. No other arm names the family (mutant FAMILY-NO-CLEAN)
  { name: 'checkpoint family forget', entry: 'POST /api/memory/action forget record (checkpoint family)', words: 'amber kites', ids: ['w-fam', 'w-rec-fam-old'],
    extra: () => {
      const db = new DatabaseSync(file());
      try {
        db.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,record_id,record_version,state) VALUES('w-fam','w-scope','w-thread-fam',1,'w-rec-1',1,'active')").run();
        db.prepare("INSERT INTO memory_checkpoint_members(family_id,sequence,record_id,record_version,handles) VALUES('w-fam',1,'w-rec-1',1,'[]')").run();
      } finally { db.close(); }
      putAside([['memory_checkpoint_members', { family_id: 'w-fam', sequence: 0, record_id: 'w-rec-fam-old', record_version: 1, handles: '[]' }],
        ['memory_records', { id: 'w-rec-fam-old', version: 1, scope_id: 'w-scope', kind: 'checkpoint', text: 'An older checkpoint about amber kites.' }]]);
    },
    remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-1' }) },
  // round 3 (FABLE :22415 H1): the core is on and the owner forgets the phrase from Settings (memcore/door.ts memcoreOwnerDoor notes-forget, through
  // settings.ts forgetPhraseStopped): no core note holds it, the place does. The phrase is the key: every place row holding it goes (the record, and
  // a source payload holding it); the word-free id rows of that record (its evidence, details) are not named by a phrase and stay
  { name: 'core phrase forget', core: true, ids: [], entry: 'POST /api/memory/action notes-forget phrase (MURAGE_MEMCORE=1)',
    remove: () => api('POST', '/api/memory/action', { action: 'notes-forget', phrase: WORDS, idempotencyKey: `${Date.now()}-w12-core` }) },
];
for (const door of W12_DOORS) {
  sr07(`W12 ${door.name} N=10: the owner's removal takes the set-aside words out of the place`, async () => {
    let ctx!: { bot: any; chat: string; group?: string };
    await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
      ctx = await realBotChat();
      if (door.groupTask) {
        const group = (await api('POST', '/api/groups', { name: 'Lantern room', memberIds: [ctx.bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: ctx.bot.id } } })).body.group.id as string;
        const task = await api('POST', `/api/groups/${group}/tasks`, { title: 'Lantern side task' });
        expect(task.status, `setup: the room task is made (${JSON.stringify(task.body)?.slice(0, 200)})`).toBeLessThan(300);
        ctx = { ...ctx, group, chat: String(task.body.task?.threadId ?? task.body.threadId) };
      }
      return door.botScope ? { thread: 'w-thread-elsewhere', botOwner: ctx.bot.id } : { thread: ctx.chat }; }, door.core === true, door.amend);
    expect((await press()).status).toBe(200);
    expect(passRow().result, '(a) the press ran to passed').toBe('passed');
    expect(place().some(row => row.body.includes(WORDS)), 'setup: the press set the words aside').toBe(true);
    // an unrelated set-aside row (another chat's) that no key of this removal names
    { const db = new DatabaseSync(placeFile()); try { db.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE','memory_records',999999,?)").run(JSON.stringify({ id: 'w-rec-other', text: 'An unrelated aside about brass bells.' })); } finally { db.close(); } }
    door.extra?.(ctx);
    const answer = await door.remove(ctx);
    expect(answer.status, `the removal is answered (${JSON.stringify(answer.body)?.slice(0, 300)})`).toBe(200);
    const words = door.words ?? WORDS, ids = door.ids ?? ['w-src-bad', 'w-rec-bad'];
    expect(place().filter(row => row.body.includes(words) || ids.some(id => row.body.includes(id))).map(row => row.tbl), `W12 ${door.name}: no place row holds the removed words or keys`).toEqual([]);
    expect(placeHolds(words), `W12 ${door.name}: the words are not in the place file's bytes`).toBe(false);
    expect(place().map(row => row.body).filter(body => body.includes('brass bells')).length, 'a place row no key names stays').toBe(1);
  }, 240_000);
}

// W10 (H2 of FABLE :22251): the place is in the backup. After one press the place holds the only copy of the moved rows; a backup taken then (the
// recovery command over the stopped folder, as memcore-backup-restore-1026-api.test.ts does) and restored onto a folder that lost the place brings
// the place back with the same rows, and the restored copy starts with memory on and the bad row not in its table. Base RED at (a) (no action); the
// row's own assertion is the place-back line (mutant NO-SNAPSHOT: the snapshot call removed, the restored folder has no place).
sr07('W10 backup after the press N=10: the place is in the archive and comes back whole with its rows', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  expect((await press()).status).toBe(200);
  expect((await status()).recall, '(a) the press brought memory back').toBe('on');
  const aside = place();
  expect(aside.length, 'setup: rows were set aside').toBeGreaterThan(0);
  const dataDir = fixture!.info.dataDir;
  const launcher = readdirSync(dataDir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dataDir, name))] as const);
  const archive = join(dataDir, '..', `w10-${process.pid}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dataDir, '--output', archive]) as { sha256: string };
  rmSync(placeFile(), { force: true }); // the place is lost with the computer; only the backup has it
  await installationRecoveryCommand(['restore', '--data-dir', dataDir, '--archive', archive, '--sha256', sha256]);
  const review = await installationRecoveryCommand(['review', '--data-dir', dataDir]) as { reviewHash: string };
  await installationRecoveryCommand(['activate', '--data-dir', dataDir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  for (const [name, bytes] of launcher) writeFileSync(join(dataDir, name), bytes);
  await fixture!.restart(); await proveOwner();
  expect(existsSync(placeFile()), 'W10: the restore put the place back').toBe(true);
  expect(place(), 'W10: the place came back with its rows').toEqual(aside);
  // never recall on with the bad row in its table (the restored copy may start with memory off until its own check ends; the row is not back either way)
  expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), 'the bad row is not back in its table').toBe(0);
}, 300_000);

// W12 unwritable (ORDER rule, Opus self-review H-C): the place cannot commit (its file is not a database). The chat deletion answers its failure and
// nothing of it is done: the chat is still listed and the place file is byte-for-byte what it was. Mutant CLEAN-LATE: the store's clean before its
// first change removed (the clean inside deleteThread then fails after the chat already left the list).
sr07('W12 chat delete, place unwritable N=10: the deletion fails whole, the chat is still listed', async () => {
  let ctx!: { bot: any; chat: string };
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; });
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  writeFileSync(placeFile(), Buffer.alloc(8192, 0x5a));
  const was = readFileSync(placeFile());
  const answer = await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`);
  expect(answer.status, 'the deletion answers its failure').not.toBe(200);
  const listed = (await api('GET', '/api/bots?messages=0')).body.bots.find((bot: any) => bot.id === ctx.bot.id).tasks.map((task: any) => task.threadId);
  expect(listed, 'W12 unwritable: the chat is still listed').toContain(ctx.chat);
  expect(readFileSync(placeFile()).equals(was), 'the place is unchanged').toBe(true);
}, 240_000);

// W12 continuity stale version (CLEAN-FIRST): the place is cleaned only after the version fence. A delete at a stale version answers its conflict and
// the place keeps the item's set-aside version. Mutant CLEAN-FIRST: the clean moved above the fence (the refused delete has already cleaned).
sr07('W12 continuity delete at a stale version N=10: refused, the place keeps the item', async () => {
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE');
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  livePip(); putAside([['memory_records', { id: 'w-pip', version: 1, scope_id: 'w-scope', kind: 'commitment', text: 'An older promise about amber kites.' }]]);
  const answer = await api('POST', '/api/memory/action', { action: 'forget-pip', id: 'w-pip', expectedVersion: 1 });
  expect(JSON.stringify(answer.body), 'setup: the stale delete is refused at its version fence').toContain('MEMORY_VERSION_CONFLICT');
  expect(place().filter(row => row.body.includes('amber kites')).length, 'W12 stale: the refused delete left the place alone').toBe(1);
}, 240_000);

// W17 (FABLE :22613 H1, P5): a press made after a forget or a chat deletion has COMMITTED, while its durable job has not yet blanked the words (the
// fixture leaves exactly the commit's facts: a record tombstone, or the chat's deny row, and the words still in memory_records.text). The press still
// moves the bad rows out (memory comes back) but never copies the refused words into the place. Entry: POST /api/memory/action set-aside-damaged on a
// booted server (settings.ts -> integrity-state.ts press -> integrity-pass.ts setAside :176 -> set-aside.ts setAsideRows). Base RED at the press (the
// action does not exist, :22096 (6)); the fix's own RED is the REVERT mutant (withheldFromPlace answers false) at the words-in-place line.
// round 4 Astra pass 1: the damaged source payload holds the words too (a JSON string: still the shape failure), and a tombstone of ANOTHER revision
// refuses nothing: that damaged row is copied to the place like any other (kept: false; mutant REVISION-BLIND = the revision term dropped).
const PAYLOAD = (db: DatabaseSync) => db.prepare(`UPDATE memory_source_versions SET payload='"A damaged payload about ${WORDS}."' WHERE source_id='w-src-bad'`).run();
const W17: Array<{ name: string; thread: string; amend: (db: DatabaseSync) => void; kept?: false }> = [
  // forget.ts forgetMemory record arm commits its tombstone first; the blanking of the record's text is the durable job's (memory-revocation.ts)
  { name: 'record forgotten, not yet blanked', thread: 'w-thread', amend: db => db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('w-tomb-rec','record','w-rec-bad',NULL,NULL,0,'forget',?)").run(T) },
  // capture.ts captureThreadDeletion commits the chat's deny row; its sources are tombstoned and blanked later, a page at a time (capture.ts:413). The
  // record carries no chat of its own: it is refused through its evidence's source (deny.ts DENIED_PLACE)
  { name: 'chat deleted, not yet blanked', thread: 'w-thread-gone', amend: db => { PAYLOAD(db); db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('thread','w-thread-gone',0,?)").run(T); } },
  // forget.ts forgetMemory source arm: the source's tombstone (revision 1, the damaged one); its payload still holds the words
  { name: 'source forgotten at its revision, payload not yet blanked', thread: 'w-thread', amend: db => { PAYLOAD(db); db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('w-tomb-src','source','w-src-bad',1,NULL,0,'forget',?)").run(T); } },
  // a branch change of the chat still in slices (branch-index.ts branch_change) hides its sources from readers but forgets nothing: copied whole
  // (self-review r4 H-A; mutant BRANCH-AS-REFUSAL = the press reads deny.ts sourceDenied, which counts a pending branch change)
  { name: 'branch change pending', thread: 'w-thread', kept: false, amend: db => db.prepare("INSERT INTO branch_change(thread_id,from_id,to_id) VALUES('w-thread','w-leaf-a','w-leaf-b')").run() },
  // a forget of record version 2 only: the damaged version 1 is not refused, so it is copied whole (never deleted without its copy)
  { name: 'another revision forgotten', thread: 'w-thread', kept: false, amend: db => db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('w-tomb-rec2','record','w-rec-bad',2,NULL,0,'forget',?)").run(T) },
];
// round 5 Astra r4 pass 3, FABLE :22894 H1: the bad record's details row and a learning event of it hold an entity of the same words; a record refused
// through its evidence leaves with them in the same step (an orphan a later run named was copied whole; mutants DETAILS-NOT-PAIRED,
// DETAILS-NOT-WITHHELD, EVENT-NOT-PAIRED)
const ENTITY = 'Lantern Keeper Violet';
const ENTITIES = (db: DatabaseSync) => {
  db.prepare(`UPDATE memory_record_details SET entities='["${ENTITY}"]' WHERE record_id='w-rec-bad'`).run();
  db.prepare(`INSERT INTO memory_learning_events(id,scope_id,kind,record_id,record_version,detail,created_at) VALUES('w-event-rec','w-scope','activated','w-rec-bad',1,'{"entity":"${ENTITY}"}',?)`).run(T);
};
for (const cell of W17) {
  sr07(`W17 ${cell.name} N=10: the press moves the bad rows but never copies the refused words into the place`, async () => {
    await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => ({ thread: cell.thread }), false, db => { ENTITIES(db); cell.amend(db); });
    expect((await press()).status).toBe(200);
    expect(passRow().result, '(a) the press ran to passed').toBe('passed');
    expect(rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
    if (cell.kept === false) { expect(place().filter(row => row.body.includes(WORDS)).map(row => row.tbl), `W17 ${cell.name}: the unrefused damaged record is in the place`).toEqual(['memory_records']); return; }
    expect(place().filter(row => row.body.includes(WORDS)).map(row => row.tbl), `W17 ${cell.name}: no place row holds the refused words`).toEqual([]);
    expect(placeHolds(WORDS), `W17 ${cell.name}: the words are not in the place file's bytes`).toBe(false);
    expect(place().filter(row => row.body.includes(ENTITY)).map(row => row.tbl), `W17 ${cell.name}: no place row holds the refused record's entities`).toEqual([]);
    expect(rowsWhere('memory_record_details', "record_id='w-rec-bad'") + rowsWhere('memory_learning_events', "record_id='w-rec-bad'"), '(c) the refused record\'s details and events left with it').toBe(0);
  }, 240_000);
}

// W18 (Astra r4 pass 2 H-B, self-review H-B): a refusal that cannot be read never deletes a row without its copy. The bad record also cites a bring-in
// source whose origin list holds a bare string (as a damaged file holds it), so the press's refusal read (set-aside.ts withheldFromPlace,
// deny.ts BROUGHT_FROM_GONE json_each) throws. Entry: POST /api/memory/action set-aside-damaged (integrity-pass.ts setAside -> setAsideRows). The step
// moves nothing and the hold stays. Base RED at the press (:22096 (6)); mutant UNREADABLE-WITHHOLDS (round 4 pass 1 code: catch -> withheld) RED at :record.
sr07('W18 unreadable refusal N=10: the press holds and the bad record keeps its table row', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, db => {
    db.prepare("INSERT INTO memory_sources VALUES('w-src-bring','w-scope','w-thread','w-msg-bring',NULL,1,'w-hbring','bring-in','owner','ok',NULL,'active')").run();
    // written whole, then damaged (the insert triggers read the origin list; the update has none in this schema): valid JSON, so the open reads it, but
    // an origin that is a bare string, so json_extract(origin,'$.id') throws "malformed JSON" when a refusal is read through it
    db.prepare("INSERT INTO memory_source_versions VALUES('w-src-bring',1,'w-hbring','{}',?)").run(T);
    db.prepare(`UPDATE memory_source_versions SET payload='{"broughtFrom":{"sources":["w-src-0"]}}' WHERE source_id='w-src-bring'`).run();
    db.prepare("INSERT INTO memory_evidence VALUES('w-rec-bad',1,'w-src-bring',1,0,4)").run();
  });
  expect((await press()).status).toBe(200);
  expect(rowsWhere('memory_records', "id='w-rec-bad'"), 'W18: the record whose refusal could not be read is still in its table').toBe(1);
  expect(rowsWhere('memory_record_details', "record_id='w-rec-bad'"), 'W18: its details too').toBe(1);
  expect(passRow().result, 'W18: the press ended in the plain hold').toBe('held:INVALID_MEMORY_REFERENCE');
  expect(place().filter(row => row.body.includes('w-rec-bad')), 'W18: nothing of the record was moved').toEqual([]);
}, 240_000);

// W19 (FABLE :22894 H2b, :23015 H1): each deny line of set-aside.ts withheldFromPlace (thread, scope, bot) has a cell that ONLY it refuses: the damaged
// row carries no source, no record and no other denied key, so the evidence hop, the tombstone lines and the other deny lines all answer no. Each row
// holds the refused words; the press moves it out (memory comes back) and never copies it. Entry: POST /api/memory/action set-aside-damaged on a
// booted server (integrity-pass.ts learning phase -> setAside -> set-aside.ts setAsideRows). Base RED at the press (:22096 (6)); targeted mutants
// THREAD-DENY-DROP, SCOPE-DENY-DROP, BOT-DENY-DROP (the one line removed) RED at the words line of their own cell only.
const W19: Array<{ name: string; table: string; where: string; amend: (db: DatabaseSync) => void }> = [
  // a lesson of a deleted chat (capture.ts captureThreadDeletion commits the chat's deny row; the lesson is not yet retired), named because its
  // learning event is missing (integrity-pass.ts INVALID_MEMORY_LESSON_EVENT); lessons carry a thread, a bot, no scope_id, no source
  { name: 'thread denied (a lesson of a deleted chat)', table: 'memory_lessons', where: "id='w-lesson-bad'", amend: db => {
    db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('thread','w-thread-gone',0,?)").run(T);
    db.prepare(`INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,learning_event_id,created_at,thread_id) VALUES('w-lesson-bad',1,'w-bot-live','thread','note','A lesson about ${WORDS}.','typed','active',NULL,?,'w-thread-gone')`).run(T);
  } },
  // a learning event of a denied scope (the scope row already gone: the event is named by its missing scope); no bot, no record, no source
  { name: 'scope denied (a learning event of a removed scope)', table: 'memory_learning_events', where: "id='w-event-bad'", amend: db => {
    db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','w-scope-gone',0,?)").run(T);
    db.prepare(`UPDATE memory_learning_events SET detail='{"text":"${WORDS}"}' WHERE id='w-event-bad'`).run();
  } },
  // a learning event of a deleted bot (its bot scope denied, as releaseBotState leaves it); the event's own scope is gone but NOT denied
  { name: 'bot denied (a learning event of a deleted bot)', table: 'memory_learning_events', where: "id='w-event-bad'", amend: db => {
    db.prepare("INSERT INTO memory_scopes VALUES('w-scope-botgone','bot','w-bot-gone','[]',0)").run();
    db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','w-scope-botgone',0,?)").run(T);
    db.prepare(`UPDATE memory_learning_events SET bot_id='w-bot-gone', detail='{"text":"${WORDS}"}' WHERE id='w-event-bad'`).run();
  } },
];
for (const cell of W19) {
  sr07(`W19 ${cell.name} N=10: the press moves the row but never copies its refused words`, async () => {
    await heldServer(10, 'learning', 'INVALID_MEMORY_LEARNING_EVENT', undefined, false, cell.amend);
    expect(rowsWhere(cell.table, cell.where), `setup: the ${cell.table} row with the words is in its table`).toBe(1);
    expect((await press()).status).toBe(200);
    expect(passRow().result, '(a) the press ran to passed').toBe('passed');
    expect(rowsWhere(cell.table, cell.where), '(c) the refused row left its table').toBe(0);
    expect(place().filter(row => row.body.includes(WORDS)).map(row => row.tbl), `W19 ${cell.name}: no place row holds the refused words`).toEqual([]);
    expect(placeHolds(WORDS), `W19 ${cell.name}: the words are not in the place file's bytes`).toBe(false);
    // positive control (self-review r6 Low): the fixture's unrefused bad event (no words, no denied key in the thread cell) IS copied, so a step that
    // withholds every row fails here (mutant WITHHOLD-ALL)
    if (cell.table === 'memory_lessons') expect(place().filter(row => row.body.includes('w-event-bad')).map(row => row.tbl), 'W19 control: the unrefused bad event is in the place').toEqual(['memory_learning_events']);
  }, 240_000);
}

// W20 (ASTRA 37089b8beb High, set-aside.ts setAsideRows pairing): one step names at most SET_ASIDE_STEP_MAX (2000) rows however many learning events
// the bad record gathered (Keep/Undo append them). The bad record holds 2500 events; the press moves them all, and every step the server logs
// ("set <n> rows aside") moved no more than 2000. Entry: POST /api/memory/action set-aside-damaged (integrity-pass.ts setAside -> setAsideRows).
// Base RED at the press (:22096 (6)); mutant UNBOUNDED-PAIR (round 5 pairing: every event in the record's step) RED at the step-size line.
// LATE ASTRA :23170 (e83ab8beb1): rows READ, not only rows moved. The server process counts, for every keyedTo statement (set-aside.ts keyedTo, the
// JOIN of a record to its details or learning events), the rows that statement returned; no read returns more than SET_ASIDE_STEP_MAX + 1 (2001).
// Mutant NO-LIMIT (the LIMIT dropped: every event read, the step still trimmed to 2000) RED at the read line, not at the step-size line.
const KEYED_READS = `
  const sqlite = await import('node:sqlite'); const fs = await import('node:fs'); const path = await import('node:path');
  const out = path.join(process.env.MURAGE_DATA_DIR, 'keyed-reads.txt');
  const all = sqlite.StatementSync.prototype.all;
  sqlite.StatementSync.prototype.all = function (...args) {
    const rows = all.apply(this, args); const sql = String(this.sourceSQL);
    const keyed = /JOIN "(memory_learning_events|memory_record_details)" k ON k[.]record_id=r[.]id/.exec(sql);
    if (keyed) fs.appendFileSync(out, keyed[1] + ' ' + rows.length + '\\n');
    return rows;
  };`;
sr07('W20 step bound N=10: a record with 2500 learning events leaves in steps of at most 2000 rows, every event copied', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, db => {
    const event = db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,record_id,record_version,detail,created_at) VALUES(?,'w-scope','activated','w-rec-bad',1,'{}',?)");
    db.exec('BEGIN'); for (let i = 0; i < 2500; i++) event.run(`w-event-many-${i}`, T); db.exec('COMMIT');
  }, KEYED_READS);
  expect(rowsWhere('memory_learning_events', "record_id='w-rec-bad'"), 'setup: the bad record holds 2500 events').toBe(2500);
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  const reads = readFileSync(join(fixture!.info.dataDir, 'keyed-reads.txt'), 'utf8').trim().split('\n').map(line => line.split(' ')).map(([tbl, n]) => ({ tbl, n: Number(n) }));
  // positive control: the counter saw the real step read this record's events (a keyedTo that stops reading them, or reads them another way, fails here)
  expect(reads.filter(read => read.tbl === 'memory_learning_events').reduce((sum, read) => sum + read.n, 0), 'W20 control: the steps read every event through keyedTo').toBeGreaterThanOrEqual(2500);
  expect(Math.max(...reads.map(read => read.n)), `W20: no keyedTo read returned more than 2001 rows (reads: ${reads.map(read => read.n).join(',')})`).toBeLessThanOrEqual(2001);
  const steps = readFileSync(fixture!.info.logPath, 'utf8').split('\n').map(line => /set (\d+) rows aside at the owner's request/.exec(line)?.[1]).filter(Boolean).map(Number);
  expect(steps.length, 'W20: the server logged its steps').toBeGreaterThan(0);
  expect(Math.max(...steps), `W20: no step moved more than 2000 rows (steps: ${steps.join(',')})`).toBeLessThanOrEqual(2000);
  expect(rowsWhere('memory_records', "id='w-rec-bad'") + rowsWhere('memory_learning_events', "record_id='w-rec-bad'"), '(c) the record and its events left their tables').toBe(0);
  expect(place().filter(row => row.tbl === 'memory_learning_events' && row.body.includes('w-event-many-')).length, '(c) every event is in the place').toBe(2500);
  // self-review r6 Medium (rule 3): the record's details row leaves in the record's own step, never in an events-only step before it (mutant DETAILS-EARLY)
  expect(place().filter(row => row.tbl === 'memory_record_details' || row.tbl === 'memory_records').map(row => row.tbl), 'W20: the details row was copied right after its record, in one step').toEqual(['memory_records', 'memory_record_details']);
}, 240_000);

// W21 (Astra eb9ce71c59 High, set-aside.ts setAsideRows): the step bound holds when the named rows themselves overflow it. 1200 more records rest on the
// missing source version, so the check names 1201 evidence rows; each brings its record (rule 3) and the record its details row: 3603 rows. Every step
// the server logs moved no more than 2000, and every bad record is in the place. Entry: POST /api/memory/action set-aside-damaged. Base RED at the
// press (:22096 (6)); mutant NO-HALVING (an overflowing step takes every named row, as eb9ce71c59 did with no events) RED at the step-size line.
sr07('W21 step bound N=10: 1201 records named through their evidence leave in steps of at most 2000 rows', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, db => {
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','fact','A damaged fixture fact about wide tables.','owner-statement','active',0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,'w-src-bad',1,0,4)");
    db.exec('PRAGMA foreign_keys=OFF'); // as writeFixture: the evidence names the missing version on purpose
    db.exec('BEGIN'); for (let i = 0; i < 1200; i++) { record.run(`w-rec-wide-${i}`, T, T); details.run(`w-rec-wide-${i}`); evidence.run(`w-rec-wide-${i}`); } db.exec('COMMIT');
  });
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  const steps = readFileSync(fixture!.info.logPath, 'utf8').split('\n').map(line => /set (\d+) rows aside at the owner's request/.exec(line)?.[1]).filter(Boolean).map(Number);
  expect(steps.length, 'W21: the server logged its steps').toBeGreaterThan(0);
  expect(Math.max(...steps), `W21: no step moved more than 2000 rows (steps: ${steps.join(',')})`).toBeLessThanOrEqual(2000);
  expect(rowsWhere('memory_records', "id LIKE 'w-rec-wide-%' OR id='w-rec-bad'"), '(c) every bad record left its table').toBe(0);
  expect(place().filter(row => row.tbl === 'memory_records').length, '(c) every bad record is in the place').toBe(1201);
}, 240_000);

// W9 (DESIGN-MEMHOLD r5 W9, MAIN-RULING :21893 (3); round 9, no cell before): the migration re-check (schema.ts beginIntegrityPass, called by the
// upgrade from v6 on) meets a held file. The real pass holds on the bad row; the server stops and the file takes the real 1.0.24 -> 1.0.23 step
// back (downgradeMemorySchema 15 -> 14, the shipped code, which proves the whole file first: the missing version is put back for that proof and
// taken out again, so the v14 file holds the same bad row). The next start upgrades 14 -> 15 through the real open. 'held': the hold is kept through
// the upgrade (the same finished row, capture refused, no place), then one press ends a-d. 'state C' (the hold names a row no longer bad under this
// build): the hold is kept, and one press ends 'passed' with no place file. Entry: the server start (migrateMemorySchema) and POST /api/memory/action
// set-aside-damaged. Base RED at the hold-kept line (beginIntegrityPass replaces the row with an unfinished one). Mutant BEGIN-REPLACES (= REVERT:
// the held-row return at integrity-state.ts:66 removed) RED at the same line.
for (const state of ['held', 'state C'] as const) {
  sr07(`W9 migration re-check, ${state} N=10: a held v14 file stays held through the upgrade; one press ends it`, async () => {
    const before = await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
    const held = passRow();
    expect(held.result, 'setup: the real pass held').toBe('held:INVALID_MEMORY_REFERENCE');
    await fixture!.stop();
    { const db = new DatabaseSync(file()); try {
      db.exec('PRAGMA foreign_keys=OFF');
      db.prepare("INSERT INTO memory_source_versions VALUES('w-src-bad',1,'w-hbad','{}',?)").run(T);
      downgradeMemorySchema(db, 14);
      if (state === 'held') db.prepare("DELETE FROM memory_source_versions WHERE source_id='w-src-bad'").run();
      expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: a real v14 file').toBe(14);
    } finally { db.close(); } }
    expect(passRow(), 'setup: the step back kept the held row').toEqual(held);
    await fixture!.restart(); await proveOwner();
    { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(15); } finally { db.close(); } }
    expect(passRow(), `W9 ${state}: the upgrade kept the hold (the same finished row)`).toEqual(held);
    const now = await status();
    expect([now.hold, now.capture], `W9 ${state}: memory stays held, capture refused`).toEqual(['INVALID_MEMORY_REFERENCE', expect.not.stringMatching(/^on$/)]);
    expect(existsSync(placeFile()), 'no place before the press').toBe(false);
    const answer = await press();
    const after = await status();
    expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
    expect(passRow().result, '(a) the run ended passed').toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    if (state === 'held') {
      expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
      equation(before);
    } else {
      expect(existsSync(placeFile()), `W9 ${state}: nothing is set aside, no place file`).toBe(false);
      expect(rowsWhere('memory_records', "id='w-rec-bad'"), `W9 ${state}: the record stays`).toBe(1);
    }
    expect(answer.status, '(e) the press is answered').toBe(200);
  }, 240_000);
}

// W9 after 'passed' with rows aside (DESIGN-MEMHOLD r5 W9, FABLE :23503 H1; round 10): one press sets the bad row aside and the run passes; the server
// stops, the file takes the real step back (downgradeMemorySchema 15 -> 14) and the next start upgrades 14 -> 15 through the real open, whose
// migration re-check begins a pass again. That pass ends 'passed' with memory on, and the place keeps its rows byte for byte (the upgrade neither
// purges nor rewrites it). Entry: POST /api/memory/action set-aside-damaged, then the server start (migrateMemorySchema). Base RED at the press
// (:22096 (6)); mutant PLACE-PURGED (the place file removed when the server opens its database, set-aside.ts setSetAsidePlaceDir) RED at the place line.
sr07("W9 migration re-check, after 'passed' with rows aside N=10: the upgrade's pass passes again and the place keeps its rows", async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  expect((await press()).status, 'the press is accepted').toBe(200);
  expect(passRow().result, 'setup: the press ran to passed').toBe('passed');
  const kept = readFileSync(placeFile()), aside = place();
  expect(aside.length, 'setup: rows are aside').toBeGreaterThan(0);
  await fixture!.stop();
  { const db = new DatabaseSync(file()); try {
    downgradeMemorySchema(db, 14);
    expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: a real v14 file').toBe(14);
  } finally { db.close(); } }
  await fixture!.restart(); await proveOwner();
  { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(15); } finally { db.close(); } }
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the upgrade\'s pass ends' }).toBe(true);
  const after = await status();
  expect([passRow().result, after.recall, after.capture], `W9 after passed: the upgrade's pass passes, memory on (${JSON.stringify({ hold: after.hold })})`).toEqual(['passed', 'on', 'on']);
  expect(existsSync(placeFile()) && readFileSync(placeFile()).equals(kept), 'W9 after passed: the place keeps its rows byte for byte').toBe(true);
  expect(place(), 'W9 after passed: the same rows aside').toEqual(aside);
}, 240_000);

// W9 killed mid-run (DESIGN-MEMHOLD r5 W9, FABLE :23503 H1; round 10): the press's first step copies the bad record to the place and the server is
// SIGKILLed right after that copy commits (KILL_AT 'copy', before the delete). The file then takes the real step back (downgradeMemorySchema 15 -> 14,
// with W9's own proof recipe) and the next start upgrades 14 -> 15 through the real open. The hold is kept through the migration, capture is refused,
// the place is untouched (byte for byte); then one press ends a-d with no row twice in the place. Entry: the server start (migrateMemorySchema) and
// POST /api/memory/action set-aside-damaged. Base RED at the first press (:22096 (6)). Round 12 (FABLE :23815 H1 (b), design :77 "a kill"): the same
// cell killed right after the step's DELETE commits in messages.db (KILL_AT 'delete'), the second kill point of the step.
for (const at of ['copy', 'delete'] as const) sr07(`W9 migration re-check, killed mid-run${at === 'delete' ? ' after the delete commit' : ''} N=10: the hold is kept through the upgrade, the place untouched; one press ends it`, async () => {
  const before = await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, undefined, KILL_AT);
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), at);
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status, 'W9 killed: the press is accepted').toBe(200);
  await expect.poll(() => existsSync(join(dir, `killed-${at}`)), { timeout: 60_000, message: `setup: the server was killed after the ${at} commit` }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  const kept = readFileSync(placeFile()), aside = place(), atKill = passRow();
  if (at === 'delete') expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'"), 'setup: the killed step\'s delete committed (the bad evidence left its table)').toBe(0);
  expect(aside.length, 'control: the place holds the killed step').toBeGreaterThan(0);
  await fixture!.stop().catch(() => undefined);
  { const db = new DatabaseSync(file()); try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.prepare("INSERT INTO memory_source_versions VALUES('w-src-bad',1,'w-hbad','{}',?)").run(T);
    downgradeMemorySchema(db, 14);
    db.prepare("DELETE FROM memory_source_versions WHERE source_id='w-src-bad'").run();
    expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: a real v14 file').toBe(14);
  } finally { db.close(); } }
  await fixture!.restart(); await proveOwner();
  { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(15); } finally { db.close(); } }
  expect(passRow().started_at, 'W9 killed: the upgrade kept the pass row (the hold is not lifted for a new pass)').toBe(atKill.started_at);
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the pass after the start ends' }).toBe(true);
  const now = await status();
  expect([passRow().result, now.hold, now.capture], 'W9 killed: memory stays held through the upgrade, capture refused').toEqual(['held:INVALID_MEMORY_REFERENCE', 'INVALID_MEMORY_REFERENCE', expect.not.stringMatching(/^on$/)]);
  expect(existsSync(placeFile()) && readFileSync(placeFile()).equals(kept), 'W9 killed: the place is untouched by the upgrade').toBe(true);
  const answer = await press();
  const after = await status();
  expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
  expect(passRow().result, '(a) the run ended passed').toBe('passed');
  expect(after.capture, '(b) capture is on').toBe('on');
  expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
  const rows = place();
  expect(rows.length - new Set(rows.map(row => `${row.tbl}\u0000${row.body}`)).size, 'W9 killed: no row is twice in the place').toBe(0);
  equation(before);
  expect(answer.status, '(e) the press is answered').toBe(200);
}, 240_000);

// W11 step back to v1.0.20 (DESIGN-MEMHOLD r5 W11, FABLE :23503 H1, ASTRA :23533; round 11): the file takes the real step back to v1.0.20's schema
// (downgradeMemorySchema 15 -> 13) and the shipped v1.0.20 memory code (git archive 183ec9be4b into the gitignored .v120-ref) opens it and runs its pass
// to the end, as its start does (its migrateMemorySchema, then its runIntegrityPassToEnd). v1.0.20 never reads the place. The next start upgrades
// 13 -> 15 through the real open. Held or killed: v1.0.20 keeps the hold, the upgrade's pass holds again, the place is byte for byte what it was at the
// step back, and one press ends a-d. Passed with rows aside: v1.0.20 passes, the upgrade's pass passes, the place is byte for byte the same. Entry: the
// server start (migrateMemorySchema) and POST /api/memory/action set-aside-damaged. Base RED at the press (:22096 (6)) for passed and killed, at (a)
// for held (no press on base). Mutants: PLACE-PURGED (the place removed at the open) RED at the place line after the upgrade; HELD-LIFTED (the re-check
// marks a held row passed) RED at the held-again line. A re-check that begins a new pass is allowed here (it holds again); W9 keeps the same row.
const V120 = join(process.cwd(), '.v120-ref');
const ensureV120 = () => { if (existsSync(join(V120, 'server/memory/integrity-pass.ts'))) return; mkdirSync(V120, { recursive: true }); const made = spawnSync('sh', ['-c', 'git archive 183ec9be4b server shared electron src scripts package.json | tar -x -C .v120-ref'], { encoding: 'utf8' }); expect(made.status, `setup: v1.0.20 (183ec9be4b) extracted into the gitignored .v120-ref from the repo history; never a skip (${made.stderr.slice(-300)})`).toBe(0); };
/** v1.0.20's memory start on the file, in its own node process (its own module graph, no vite): its migrateMemorySchema, then its pass to the end. */
const V120_RUN = `import { DatabaseSync } from "node:sqlite";
const schema = await import("./server/memory/schema.ts"), pass = await import("./server/memory/integrity-pass.ts");
const db = new DatabaseSync(process.argv[2]);
try {
  schema.migrateMemorySchema(db, "off");
  const row = pass.runIntegrityPassToEnd(db);
  process.stdout.write(JSON.stringify({ version: Number(db.prepare("SELECT schema_version v FROM memory_meta WHERE id=1").get().v), hold: pass.integrityHoldOf(row) }));
} finally { db.close(); }
`;
function runV120(): { version: number; hold: string | null } {
  ensureV120(); writeFileSync(join(V120, 'run-memory.mts'), V120_RUN);
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(V120, 'run-memory.mts'), file()], { cwd: V120, encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `setup: v1.0.20 ran (${run.stderr.slice(-600)})`).toBe(0);
  return JSON.parse(run.stdout);
}
function stepBackTo13(orphanProof: boolean) {
  const db = new DatabaseSync(file());
  try {
    // held, killed: the step back's proof needs the bad record's evidence to name a version (W9 killed's recipe); the version leaves again after the step
    if (orphanProof) { db.exec('PRAGMA foreign_keys=OFF'); db.prepare("INSERT INTO memory_source_versions VALUES('w-src-bad',1,'w-hbad','{}',?)").run(T); }
    downgradeMemorySchema(db, 13);
    if (orphanProof) db.prepare("DELETE FROM memory_source_versions WHERE source_id='w-src-bad'").run();
    expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: a real v1.0.20 (v13) file').toBe(13);
  } finally { db.close(); }
}
for (const state of ['held', 'passed with rows aside', 'killed mid-run'] as const) {
  sr07(`W11 step back to v1.0.20, ${state} N=10: v1.0.20 runs on the file, the upgrade keeps the place byte for byte${state === 'passed with rows aside' ? ' and passes' : ', holds again, one press ends a-d'}`, async () => {
    const before = await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, undefined, state === 'killed mid-run' ? KILL_AT : undefined);
    const dir = fixture!.info.dataDir;
    if (state === 'passed with rows aside') {
      expect((await press()).status, 'the press is accepted').toBe(200);
      expect(passRow().result, 'setup: the press ran to passed').toBe('passed');
    }
    if (state === 'killed mid-run') {
      writeFileSync(join(dir, 'kill-at'), 'copy');
      const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
      if (first) expect(first.status, 'W11 killed: the press is accepted').toBe(200);
      await expect.poll(() => existsSync(join(dir, 'killed-copy')), { timeout: 60_000, message: 'setup: the server was killed after the copy commit' }).toBe(true);
      await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
    }
    const kept = existsSync(placeFile()) ? readFileSync(placeFile()) : null, aside = place();
    if (state !== 'held') expect(aside.length, 'control: rows are aside at the step back').toBeGreaterThan(0);
    await fixture!.stop().catch(() => undefined);
    stepBackTo13(state !== 'passed with rows aside');
    const old = runV120();
    expect(old, `W11 ${state}: v1.0.20 opens the file and its pass ends`).toEqual({ version: 13, hold: state === 'passed with rows aside' ? null : 'INVALID_MEMORY_REFERENCE' });
    const same = () => (kept === null ? !existsSync(placeFile()) : existsSync(placeFile()) && readFileSync(placeFile()).equals(kept));
    expect(same(), `W11 ${state}: v1.0.20 leaves the place byte for byte`).toBe(true);
    await fixture!.restart(); await proveOwner();
    { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(15); } finally { db.close(); } }
    await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the upgrade\'s pass ends' }).toBe(true);
    const now = await status();
    expect(same(), `W11 ${state}: the upgrade keeps the place byte for byte`).toBe(true);
    if (state === 'passed with rows aside') {
      expect([passRow().result, now.recall, now.capture], `W11 passed: the upgrade's pass passes, memory on (${JSON.stringify({ hold: now.hold })})`).toEqual(['passed', 'on', 'on']);
      expect(place(), 'W11 passed: the same rows aside').toEqual(aside);
      return;
    }
    expect([passRow().result, now.hold, now.capture], `W11 ${state}: the upgrade's pass holds again, capture refused`).toEqual(['held:INVALID_MEMORY_REFERENCE', 'INVALID_MEMORY_REFERENCE', expect.not.stringMatching(/^on$/)]);
    const answer = await press();
    const after = await status();
    expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
    expect(passRow().result, '(a) the run ended passed').toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
    const rows = place();
    expect(rows.length - new Set(rows.map(row => `${row.tbl}\u0000${row.body}`)).size, `W11 ${state}: no row is twice in the place`).toBe(0);
    equation(before);
    expect(answer.status, '(e) the press is answered').toBe(200);
  }, 240_000);
}

// W14 owner sends during a run (DESIGN-MEMHOLD r5 W14, MAIN-RULING :21893 (1), FABLE :23503 H1, ASTRA :23533; round 11): the server times every slice of
// the integrity job where the background runs it (upgrade-background.ts, the heldStep of each slice, rewritten at load to note its time) and marks a
// slice that copied a row into the place (a step of the owner's run). Control: the plain pass the start runs over the same file, up to its hold. Then
// the owner presses Set aside and sends in a real chat while the run goes; each send is answered, and the longest step is no longer than the longest
// slice of the control (every plain slice over the same file: the start's pass and the run's own re-check) plus one INTEGRITY_SLICE_TARGET_MS
// (MAIN-RULING :23805: a step has two durable commits, the copy then the delete, where a plain slice has one). Entry: the server start, POST /api/memory/action set-aside-damaged and POST /api/bots/:id/messages. Base RED at the press
// (:22096 (6)). Mutant HOLD-25 (the step holds the loop 25 ms after its copy commits) RED at the step-bound line; DROP (the delete without the copy,
// set-aside.ts) RED at the copied-step line; the reply DROP (index.ts, reply never stored) RED at the reply line (round 11, N=1000).
const SLICES = 'integrity-slices.jsonl';
const SLICE_ANCHOR = 'const run = () => heldStep(`upgrade.${job}`, () => table.get(job)!.slice());';
const SLICE_TIMED = 'const run = () => { const began = performance.now(); try { return heldStep(`upgrade.${job}`, () => table.get(job)!.slice()); } finally { globalThis.__memholdSlice?.(job, performance.now() - began); } };';
const SLICE_TIMES = `
  const fs = await import('node:fs'); const path = await import('node:path'); const sqlite = await import('node:sqlite');
  const dir = process.env.MURAGE_DATA_DIR; let copied = false;
  const run = sqlite.StatementSync.prototype.run;
  sqlite.StatementSync.prototype.run = function (...args) { if (String(this.sourceSQL).startsWith('INSERT INTO set_aside(')) copied = true; return run.apply(this, args); };
  globalThis.__memholdSlice = (job, ms) => { if (job === 'integrity') fs.appendFileSync(path.join(dir, ${JSON.stringify(SLICES)}), JSON.stringify({ ms, copied }) + '\\n'); copied = false; };
  const {registerHooks} = await import('node:module');
  registerHooks({load(url, context, next) {
    if (!url.split('?')[0].endsWith('/memory/upgrade-background.ts')) return next(url, context);
    const source = fs.readFileSync(new URL(url.split('?')[0]), 'utf8');
    if (source.split(__ANCHOR__).length !== 2) throw Error('slice timing anchor changed');
    return {format:'module-typescript', shortCircuit:true, source: source.replace(__ANCHOR__, __TIMED__)};
  }});
`.replace(/__ANCHOR__/g, () => JSON.stringify(SLICE_ANCHOR)).replace('__TIMED__', () => JSON.stringify(SLICE_TIMED));
function slices(): Array<{ ms: number; copied: boolean }> {
  const at = join(fixture!.info.dataDir, SLICES);
  return existsSync(at) ? readFileSync(at, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
for (const n of [10, 1000]) sr07(`W14 owner sends during a run N=${n}: each send is answered; the longest step is no longer than the longest slice of a plain pass of the same file plus one INTEGRITY_SLICE_TARGET_MS`, async () => {
  await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, undefined, SLICE_TIMES);
  const control = slices();
  expect(control.length, 'control: the plain pass at the start ran in timed slices').toBeGreaterThan(0);
  expect(control.some(slice => slice.copied), 'control: a plain pass copies nothing').toBe(false);
  const { bot, chat } = await realBotChat();
  rmSync(join(fixture!.info.dataDir, SLICES), { force: true });
  const press = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' });
  expect(press.status, 'the press is accepted').toBe(200);
  // one owner line at a time, each answered by its own bot text reply before the next; lines go while the run is going (at least one must)
  const sent: Array<{ text: string; during: boolean }> = [];
  const replies = async (text: string) => { const messages = (await api('GET', `/api/threads/${chat}/messages`)).body?.messages ?? []; const at = messages.findIndex((message: any) => message.role !== 'bot' && message.text === text); return at < 0 ? -1 : messages.slice(at + 1).filter((message: any) => message.role === 'bot' && (message.kind ?? 'text') === 'text' && String(message.text ?? '').length > 0).length; };
  for (let i = 0; i < 5 && (i === 0 || passRow().finished_at === null); i++) {
    const text = `Owner line ${i} while memory is checked.`;
    const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: chat, text });
    expect(said.status, `owner send ${i} is taken (${JSON.stringify(said.body)?.slice(0, 200)})`).toBe(202);
    sent.push({ text, during: passRow().finished_at === null });
    await expect.poll(() => replies(text), { timeout: 60_000, message: `W14: the send "${text}" is answered by its own bot text reply` }).toBeGreaterThanOrEqual(1);
  }
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the run the owner asked for ends' }).toBe(true);
  const run = slices(), steps = run.filter(slice => slice.copied);
  console.log('[W14]', JSON.stringify({ control: control.map(slice => +slice.ms.toFixed(1)), run: run.map(slice => [+slice.ms.toFixed(1), slice.copied]), sent }));
  // N=10: the run may end before the first send is taken; the bound and the reply still hold. N=1000: at least one line goes during the run
  if (n === 1000) expect(sent.filter(line => line.during).length, 'W14: at least one owner line went while the run was going').toBeGreaterThanOrEqual(1);
  expect(passRow().result, '(a) the run ended passed').toBe('passed');
  expect(steps.length, 'W14: the run copied in at least one timed step').toBeGreaterThan(0);
  // the control is every plain slice over this file: the start's pass and the run's own re-check slices (both copy nothing)
  const plain = Math.max(...control.map(slice => slice.ms), ...run.filter(slice => !slice.copied).map(slice => slice.ms));
  console.log('[W14-BOUND]', JSON.stringify({ n, step: +Math.max(...steps.map(slice => slice.ms)).toFixed(1), plain: +plain.toFixed(1), bound: +(plain + INTEGRITY_SLICE_TARGET_MS).toFixed(1) }));
  expect(Math.max(...steps.map(slice => slice.ms)), `W14: the longest step is no longer than the longest plain slice + INTEGRITY_SLICE_TARGET_MS (${JSON.stringify({ steps: steps.map(slice => slice.ms), plain, slack: INTEGRITY_SLICE_TARGET_MS })})`).toBeLessThanOrEqual(plain + INTEGRITY_SLICE_TARGET_MS);
  // (c) only: the owner's sends are captured as new records once memory is on, so the fixture equation (d) is not this cell's
  expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
}, 240_000);

// W14 core on (DESIGN-MEMHOLD r5 W14 "the action with the core on in states B and C"; FABLE :23815 H1 (b); round 12, no cell before): the 1.0.25 memory
// core is on from the start that finds the held file. State B: the old copy is not purged, the pass holds on the bad row (the hold turns the core
// off: its tools answer MEMORY_NOT_ACTIVE). State C: the copy is then purged at the next start (a purge owed, door.ts purgeIfOwed), so the hold names
// a row the purge deleted. One press, then the bot's turn calls memory_save and memory_search through the real tool routes with its turn credential:
// both answer. Entry: the server start (core on), POST /api/memory/action set-aside-damaged, the engine's POST /api/internal/memory/save and
// /api/internal/memory/search. Base RED at the press (:22096 (6)). Mutant HOLD-AT-END (a run the owner asked for that moves nothing ends in the hold,
// integrity-pass.ts endOfRun) RED at the save line; NOOP RED at the save line (the press runs nothing); DROP RED at (c) in state B.
async function engineCall(bot: any, step: { route: string; body: unknown }, line: string, group?: string): Promise<{ status: number; result: any }> {
  writeFileSync(join(fixture!.info.dataDir, SEARCH_PLAN), JSON.stringify(step));
  const resultPath = join(fixture!.info.dataDir, SEARCH_RESULT);
  rmSync(resultPath, { force: true });
  const said = group ? await api('POST', `/api/groups/${group}/messages`, { text: line, responderId: bot.id, sendId: crypto.randomUUID() })
    : await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line });
  expect(said.status, `setup: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202);
  await expect.poll(() => existsSync(resultPath), { timeout: 30_000, message: `setup: the engine called ${step.route}` }).toBe(true);
  const answer = JSON.parse(readFileSync(resultPath, 'utf8'));
  for (const until = Date.now() + 30_000; Date.now() < until && (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;) await new Promise(resolve => setTimeout(resolve, 200));
  return answer;
}
for (const state of ['B', 'C'] as const) {
  sr07(`W14 core on, state ${state} N=10: after one press memory_save and memory_search answer through the real tool routes`, async () => {
    let bot!: any;
    await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', async () => {
      bot = await searchBot(`Core ${state} save`);
      writeFileSync(join(fixture!.info.dataDir, 'memcore-switch-on'), '1');
      return { thread: 'w-thread' };
    }, false, undefined, SEARCH_ENGINE);
    const held = await engineCall(bot, { route: '/api/internal/memory/search', body: { query: 'copper kettles', limit: 10 } }, 'Search while held.');
    expect([held.status, held.result?.error ?? held.result?.code], `setup: state ${state} held, the core tools refuse (${JSON.stringify(held).slice(0, 300)})`).toEqual([409, expect.stringContaining('MEMORY_NOT_ACTIVE')]);
    if (state === 'C') {
      await fixture!.stop();
      { const core = new DatabaseSync(join(fixture!.info.dataDir, 'memcore.db')); try { markLegacyPurgeOwed(core); } finally { core.close(); } }
      await fixture!.restart(); await proveOwner();
      expect(rowsWhere('memory_records', "id LIKE 'w-rec-%'"), 'setup: state C, the purge emptied the old copy (the bad record included)').toBe(0);
      expect((await status())?.hold, 'setup: state C, the stale hold still stands').toBe('INVALID_MEMORY_REFERENCE');
    }
    const answer = await press();
    expect(answer.status, 'the press is accepted').toBe(200);
    const saved = await engineCall(bot, { route: '/api/internal/memory/save', body: { text: `The fixture keeps teal lanterns in state ${state}.`, calledAt: Date.now() } }, `Save in state ${state}.`);
    expect(saved.status, `W14 core on, state ${state}: memory_save answers after the press (${JSON.stringify(saved).slice(0, 300)})`).toBe(200);
    const found = await engineCall(bot, { route: '/api/internal/memory/search', body: { query: 'teal lanterns', limit: 10 } }, `Search in state ${state}.`);
    expect([found.status, Array.isArray(found.result?.hits)], `W14 core on, state ${state}: memory_search answers after the press (${JSON.stringify(found).slice(0, 300)})`).toEqual([200, true]);
    expect(passRow().result, '(a) the run ended passed').toBe('passed');
    if (state === 'B') {
      expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
      expect(place().some(row => row.tbl === 'memory_records' && row.body.includes('w-rec-bad')), '(c) the bad record is in the place').toBe(true);
    } else expect(existsSync(placeFile()), 'state C: nothing is set aside, no place file').toBe(false);
  }, 240_000);
}

// H1c whole sequence (MAIN-RULING :22096 H1c, ASTRA pass 2 on 170da3e8da; round 9): the bad record was approved into another scope as a copy, and the
// scope of the copy is the one a bot's direct chat reads. The parent's source version is bad. The owner presses Set aside, then forgets the source,
// then the bot's turn searches through the real memory_search route: the copy is not recalled. Entry: POST /api/memory/action set-aside-damaged, then
// POST /api/memory/action forget source, then POST /api/internal/memory/search from the bot's turn. Base RED at the press (:22096 (6)). Mutant
// DERIVATION-ONLY (the derivation row moves without its child: set-aside.ts:74) RED at the not-recalled line.
sr07('H1c press, forget, recall N=10: a copy approved into another scope is not recalled after the press and the source forget', async () => {
  let bot!: any;
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => { bot = await searchBot('Copy search'); return { thread: 'w-thread' }; }, false, db => {
    db.prepare("INSERT INTO memory_records VALUES('w-rec-copy',1,?,'fact','An approved copy about tin whistles.','owner-statement','active',0,?,NULL,NULL,?)").run(directScope(db, bot), T, T);
    db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES('w-rec-copy',1,'semantic','current','current')").run();
    db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-rec-copy',1,0,'pending','pending',NULL)").run();
    db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-bad',1,'w-rec-copy',1)").run();
  }, SEARCH_ENGINE);
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  expect.soft(placeHolds('approved copy'), '(c) the press set the copy aside with its derivation').toBe(true);
  const forget = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' });
  expect(forget.status, `the source forget is answered (${JSON.stringify(forget.body)?.slice(0, 300)})`).toBe(200);
  const hits = await askSearch(bot, 'tin whistles', 'Tell me about the tin whistles.');
  expect(hits.filter(hit => hit.id === 'w-rec-copy' || hit.text.includes('approved copy')).map(hit => hit.id), 'H1c: the copy is not recalled after the press and the forget').toEqual([]);
  expect(placeHolds('approved copy'), 'H1c: the forget took the copy out of the place').toBe(false);
}, 240_000);
const UNRELATED = 'Separate fixture fact.';
function unrelatedAside() {
  const other = new DatabaseSync(placeFile());
  try { other.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_REFERENCE','memory_records',999991,?)").run(JSON.stringify({ id: 'w-rec-other', text: UNRELATED })); }
  finally { other.close(); }
}
/** Backup (server stopped), restart, the owner's live removal, stop: the archive and its digest for the restore. */
async function backupThenRemove(name: string, remove: () => Promise<{ status: number }>, gone: string[]) {
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-${name}-${process.pid}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  expect((await remove()).status).toBe(200);
  expect(gone.filter(placeHolds), 'the live removal takes the words out of the place').toEqual([]);
  await fixture!.stop();
  return { dir, archive, sha256 };
}
/** The words the next backup's place holds, of those asked. */
async function rebackupHolds(dir: string, archive: string, words: string[]) {
  await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive + '.again.zip']);
  return archiveHolds(archive + '.again.zip', words);
}
async function archiveHolds(archive: string, words: string[]) {
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive, join(archive, '..'));
  try { const bytes = readFileSync(join(next.directory, 'state', PLACE)); return words.filter(word => bytes.includes(Buffer.from(word))); }
  finally { rmSync(next.directory, { recursive: true, force: true }); }
}

// MAIN :28743. A project member uses the real tool during its room turn. Exercise each lookup alone and the live evidence hop.
for (const n of [10, 1000]) for (const layout of ['family', 'split', 'revision', 'lost', 'wrapped', 'uncited', 'archive', 'payload', 'split-archive', 'split-revision-archive'] as const) {
  sr07(`W12 project bring-in ${layout} N=${n}: source Forget cleans the place before backup and preserves other copies`, async () => {
    const split = layout.startsWith('split'), revision = layout === 'revision' || layout === 'split-revision-archive';
    const movedVersion = layout === 'lost' || layout === 'wrapped' || layout === 'archive';
    const ambiguous = layout === 'lost' || layout === 'wrapped' || layout === 'uncited';
    const dir = () => fixture!.info.dataDir;
    const words = 'indigo sailboats', newer = 'cedar fences', other = 'apricot baskets';
    const read = (sql: string, ...args: string[]) => {
      const db = new DatabaseSync(file(), { readOnly: true });
      try { return db.prepare(sql).get(...args); } finally { db.close(); }
    };
    let id = '', record = '', copy = '', laterCopy = '', child = '';
    const survivors = [UNRELATED, other], damaged: string[] = [], later: string[] = [];
    await heldServer(n, 'none', movedVersion ? 'INVALID_MEMORY_JSON_SHAPE' : 'INVALID_MEMORY_ASSERTION', async () => {
      const member = await searchBot('Maple'), lead = await searchBot('Elm');
      const project = async (name: string) => {
        const made = await api('POST', '/api/groups', { name, memberIds: [lead.id, member.id], setup: { bulletin: 'Plain words.', defaultResponder: { kind: 'member', botId: lead.id } }, channelProject: { goal: 'Ship' } });
        expect(made.body.group?.id, 'setup: a project').toBeTruthy();
        return String(made.body.group.id);
      };
      const say = async (text: string) => {
        await engineCall(member, { route: '/api/internal/memory/search', body: { query: text } }, text);
        const line = (await api('GET', `/api/threads/${member.threadId}/messages?limit=50`)).body.messages.find((m: any) => m.role === 'user' && m.text === text);
        expect(line?.id, 'setup: the owner spoke in the direct chat').toBeTruthy();
        await expect.poll(() => read("SELECT status FROM memory_jobs WHERE source_id=? AND stage='capture'", `message:${member.threadId}:${line.id}`)?.status, { timeout: 30_000 }).toBe('complete');
        return String(line.id);
      };
      const bring = async (group: string, sourceMessageId: string, text?: string) => {
        const answer = await engineCall(member, { route: '/api/internal/project/bring-in', body: { sourceMessageId, text } }, 'Bring that note into this project.', group);
        expect(answer, 'setup: real project bring-in').toMatchObject({ status: 200, result: { ok: true, recordId: expect.any(String) } });
        const rid = String(answer.result.recordId);
        const source = read('SELECT source_id FROM memory_evidence WHERE record_id=?', rid)?.source_id;
        expect(source).toMatch(/^bring-in:/);
        return [rid, String(source)] as const;
      };
      const message = await say(`We keep ${words} beside ${newer}.`);
      id = `message:${member.threadId}:${message}`;
      const unrelated = await say(`We sell ${other}.`);
      const room = await project('Harbour');
      [record, copy] = await bring(room, message, layout === 'family' ? undefined : words);
      if (revision || ambiguous) {
        // Keep the first capture and install a second completed revision before the member takes another excerpt.
        const db = new DatabaseSync(file(), { timeout: 15_000 });
        try {
          db.exec('BEGIN IMMEDIATE');
          db.prepare('INSERT INTO memory_source_versions SELECT source_id,2,content_hash,payload,created_at FROM memory_source_versions WHERE source_id=? AND revision=1').run(id);
          db.prepare('UPDATE memory_sources SET revision=2 WHERE id=?').run(id);
          db.prepare("UPDATE memory_jobs SET source_revision=2 WHERE source_id=? AND stage='capture'").run(id);
          db.exec('COMMIT');
        } finally { db.close(); }
        const second = await bring(room, message, newer);
        expect(read("SELECT json_extract(payload,'$.broughtFrom.sources[0].revision') AS cited FROM memory_source_versions WHERE source_id=?", second[1])?.cited).toBe(2);
        damaged.push(second[0]);
        laterCopy = second[1];
        later.push(newer, ...second);
      }
      for (const group of [room, await project('Orchard')]) {
        const kept = await bring(group, unrelated);
        damaged.push(kept[0]);
        survivors.push(...kept);
      }
      const workspace = read("SELECT id FROM memory_scopes WHERE kind='workspace'")!.id;
      const promoted = await api('POST', '/api/memory/action', { action: 'promote', id: record, version: 1, scopeId: workspace });
      expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
      child = promoted.body.record.id;
      damaged.push(split ? child : record);
      return { thread: member.threadId };
    }, false, db => {
      for (const rid of damaged) db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id=?").run(rid);
      // A damaged version may have lost its reference, or may still name the origin inside malformed data.
      if (layout === 'uncited' || layout === 'payload') db.prepare("UPDATE memory_source_versions SET payload=json_remove(payload,'$.broughtFrom') WHERE source_id=?").run(copy);
      if (layout === 'lost' || layout === 'archive') db.prepare("UPDATE memory_source_versions SET payload='[]' WHERE source_id=?").run(copy);
      if (layout === 'wrapped') db.prepare("UPDATE memory_source_versions SET payload=json_array(json(payload)) WHERE source_id=?").run(laterCopy);
      // The origins index is the only link when the direct message pointer is missing.
      if (revision) db.prepare('UPDATE memory_sources SET message_id=NULL WHERE id=?').run(copy);
    }, SEARCH_ENGINE);
    expect((await press()).status).toBe(200);
    expect(passRow().result).toBe('passed');
    unrelatedAside();
    const gone = [words, record, child, copy];
    expect([...survivors, ...later, words, child, ...(split ? [] : [record, copy])].filter(key => !placeHolds(key)), 'setup: the press moved every damaged family').toEqual([]);
    expect(Boolean(read('SELECT 1 FROM memory_records WHERE id=?', record))).toBe(split);
    if (ambiguous) {
      if (movedVersion) expect(read('SELECT 1 FROM memory_source_versions WHERE source_id=?', layout === 'lost' ? copy : laterCopy)).toBeUndefined();
      const before = place();
      const attempt = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id, revision: 1 });
      const tombstone = read("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?", id);
      expect([attempt.status, attempt.body?.code, Boolean(tombstone), placeHolds(words), placeHolds(newer)],
        'a missing citation refuses revision-only Forget without losing either copy').toEqual([409, 'MEMORY_CHANGED', false, true, true]);
      expect(place()).toEqual(before);
      gone.push(...later); // A whole-source retry below needs no revision decision.
    } else if (revision) {
      survivors.push(...later);
    } else {
      // Model a pre-backfill installation at the instant of the owner action.
      const db = new DatabaseSync(file(), { timeout: 15_000 });
      try {
        db.exec("BEGIN IMMEDIATE; UPDATE memory_late_build SET ready=0,cursor=NULL WHERE name='origins'");
        expect(db.prepare('DELETE FROM memory_source_origins WHERE bring_in_id=?').run(copy).changes).toBe(1);
        db.exec('COMMIT');
      } finally { db.close(); }
    }
    if (layout.endsWith('archive')) {
      if (!split) expect(read('SELECT 1 FROM memory_source_versions WHERE source_id=?', copy)).toBeUndefined();
      const saved = await backupThenRemove(`${layout}-${n}`, () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id, revision: revision ? 1 : undefined }), gone);
      await installationRecoveryCommand(['restore', '--data-dir', saved.dir, '--archive', saved.archive, '--sha256', saved.sha256]);
      const all = [...survivors, ...gone];
      expect([all.filter(placeHolds), await rebackupHolds(saved.dir, saved.archive, all)],
        'the restored place and next backup exclude the forgotten copy').toEqual([survivors, survivors]);
      return;
    }
    const payload = () => read('SELECT payload FROM memory_source_versions WHERE source_id=?', copy)?.payload;
    if (layout === 'payload') expect(payload()).toContain(words);
    const forgotten = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id, revision: revision ? 1 : undefined });
    expect(forgotten.status, JSON.stringify(forgotten.body)).toBe(200);
    if (layout === 'payload') expect(payload(), 'whole-source Forget blanks the uncited project payload').not.toContain(words);
    const all = [...survivors, ...gone];
    expect(all.filter(placeHolds), 'the live place keeps exactly the unrelated copies and any later revision').toEqual(survivors);
    await fixture!.stop();
    const archive = join(dir(), '..', `project-${layout}-${n}-${process.pid}.zip`);
    const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir(), '--output', archive]) as { sha256: string };
    expect(await archiveHolds(archive, all), 'the first backup after Forget').toEqual(survivors);
    await installationRecoveryCommand(['restore', '--data-dir', dir(), '--archive', archive, '--sha256', sha256]);
    expect(all.filter(placeHolds), 'the restored place').toEqual(survivors);
    expect(await rebackupHolds(dir(), archive, all), 'the re-backup').toEqual(survivors);
  }, 300_000);
}
