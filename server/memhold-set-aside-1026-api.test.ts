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
import { stepBackToR25 } from './testing/step-back-to-r25.ts';

// MAIN-RULING 2026-12-15T23:54:44Z: the press is refused (409) until SR07 is finished; every case below that needs an accepted press is SR07's and
// runs again when q1026-memhold-build turns the marker on with its fix (server/testing/sr07-set-aside.ts). W13 (no press) runs as before.
const sr07 = it.runIf(SR07_SET_ASIDE_ON);
const PLACE = 'memory-set-aside.db';
// A fixture's place opened outside the server (set-aside.ts opens it only inside its own write now, beginSetAsidePlace): the same file and table.
function openSetAsidePlace(path: string): DatabaseSync {
  const place = new DatabaseSync(path);
  place.exec("PRAGMA secure_delete=ON");
  place.exec("CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
  place.exec("CREATE INDEX IF NOT EXISTS set_aside_row ON set_aside(tbl, row_id)");
  return place;
}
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

type Bad = 'none' | 'reference' | 'shape' | 'assertion' | 'copy-assertion' | 'successor-assertion' | 'edit-assertion' | 'parent-edit-assertion' | 'correction-assertion' | 'parent-correction-assertion' | 'kid-assertion' | 'details' | 'learning' | 'lesson' | 'source-scope' | 'binding-scope' | 'member' | 'derivation' | 'disclosure';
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
    if (bad === 'assertion' || bad === 'details') {
      // W3 ASSERTION / RECORD_DETAILS: a whole record now, damaged below the shape marks (after the check below); its source and version stay good
      source.run('w-src-bad', 'w-scope', badThread, 'w-msg-bad', 'w-hbad'); version.run('w-src-bad', 'w-hbad', '{}', T);
      db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run('w-rec-bad', 'The damaged fixture fact about violet lanterns.', T, T);
      details.run('w-rec-bad'); evidence.run('w-rec-bad', 'w-src-bad');
    }
    if (bad === 'copy-assertion') {
      // FABLE/ASTRA on c6a52d3e62: a healthy parent in the bad chat and its approved cross-scope copy; only the copy is damaged (below the marks)
      source.run('w-src-par', 'w-scope', badThread, 'w-msg-par', 'w-hpar'); version.run('w-src-par', 'w-hpar', '{}', T);
      record.run('w-rec-par', 'A healthy parent fact about pewter spoons.', T, T); details.run('w-rec-par'); evidence.run('w-rec-par', 'w-src-par');
      db.prepare("INSERT INTO memory_scopes VALUES('w-scope-copy','conversation','w-owner-copy','[]',0)").run();
      db.prepare("INSERT INTO memory_records VALUES('w-rec-copy',1,'w-scope-copy','fact','An approved copy about tin whistles.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      details.run('w-rec-copy');
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-par',1,'w-rec-copy',1)").run();
    }
    if (bad === 'edit-assertion' || bad === 'parent-edit-assertion') {
      // ASTRA rv-bd3a5d649c r2: a sourced earlier version in the bad chat and the owner's edit of it (same id, supersedes_id, the edge authority.ts
      // writes); only the edit is damaged (below the marks)
      source.run('w-src-two', 'w-scope', badThread, 'w-msg-two', 'w-htwo'); version.run('w-src-two', 'w-htwo', '{}', T);
      db.prepare("INSERT INTO memory_records VALUES('w-rec-two',1,'w-scope','fact','An earlier revision about pewter spoons.','owner-statement','superseded',0,?,NULL,NULL,?)").run(T, T);
      db.prepare("INSERT INTO memory_records VALUES('w-rec-two',2,'w-scope','fact','A later revision about brass gongs, still about pewter spoons.','owner-statement','active',0,?,NULL,'w-rec-two',?)").run(T, T);
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-two',1,'w-rec-two',2)").run();
      db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES('w-rec-two',1,'semantic','current','current'),('w-rec-two',2,'semantic','current','current')").run();
      evidence.run('w-rec-two', 'w-src-two');
    }
    if (bad === 'correction-assertion' || bad === 'parent-correction-assertion') {
      // arb-sr07-r2 case 3: a sourced parent in the bad chat and a correction of it under another id (consolidate.ts, routes.ts: supersedes_id and an
      // edge); only the correction is damaged (below the marks)
      source.run('w-src-par', 'w-scope', badThread, 'w-msg-par', 'w-hpar'); version.run('w-src-par', 'w-hpar', '{}', T);
      record.run('w-rec-par', 'A healthy parent fact about pewter spoons.', T, T); details.run('w-rec-par'); evidence.run('w-rec-par', 'w-src-par');
      db.prepare("INSERT INTO memory_records VALUES('w-rec-fix',1,'w-scope','fact','A correction about zinc lamps.','owner-statement','active',0,?,NULL,'w-rec-par',?)").run(T, T);
      details.run('w-rec-fix');
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-par',1,'w-rec-fix',1)").run();
    }
    if (bad === 'kid-assertion') {
      // arb-sr07-r2 case 4: an unsourced parent and its cross-scope copy under another id; only the copy is damaged (below the marks)
      record.run('w-rec-old', 'An earlier line about pewter spoons.', T, T); details.run('w-rec-old');
      db.prepare("INSERT INTO memory_scopes VALUES('w-scope-copy','conversation','w-owner-copy','[]',0)").run();
      db.prepare("INSERT INTO memory_records VALUES('w-rec-kid',1,'w-scope-copy','fact','A kept copy about silver flutes.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      details.run('w-rec-kid');
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-old',1,'w-rec-kid',1)").run();
    }
    if (bad === 'successor-assertion') {
      // ASTRA r35 pass 1 + 2: an earlier version and the owner's edit of it (same id, supersedes_id and the edge authority.ts writes); only the edit
      // is damaged (below the marks)
      db.prepare("INSERT INTO memory_records VALUES('w-rec-two',1,'w-scope','fact','An earlier revision about pewter spoons.','owner-statement','superseded',0,?,NULL,NULL,?)").run(T, T);
      db.prepare("INSERT INTO memory_records VALUES('w-rec-two',2,'w-scope','fact','A later revision about pewter bells.','owner-statement','active',0,?,NULL,'w-rec-two',?)").run(T, T);
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-two',1,'w-rec-two',2)").run();
      db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES('w-rec-two',1,'semantic','current','current'),('w-rec-two',2,'semantic','current','current')").run();
    }
    // W5: an active lesson whose learning event is not there (integrity-pass.ts learning phase, the lessons half)
    if (bad === 'lesson') db.prepare("INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,learning_event_id,created_at,thread_id) VALUES('w-lesson-bad',1,'w-bot-live','bot','note','A damaged fixture lesson about violet lanterns.','typed','active','w-event-gone',?,NULL)").run(T);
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
    // W3 ASSERTION: an assertion the schema does not know. W3 RECORD_DETAILS: the record's details row is gone
    if (bad === 'assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-bad'").run();
    if (bad === 'copy-assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-copy'").run();
    if (bad === 'correction-assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-fix'").run();
    if (bad === 'parent-correction-assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-par'").run();
    if (bad === 'kid-assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-kid'").run();
    if (bad === 'successor-assertion' || bad === 'edit-assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-two' AND version=2").run();
    if (bad === 'parent-edit-assertion') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-two' AND version=1").run();
    if (bad === 'details') db.prepare("DELETE FROM memory_record_details WHERE record_id='w-rec-bad'").run();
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
function equation(before: Record<string, number>, after = counts()) {
  const aside = place();
  for (const table of COUNTED) expect(after[table]! + aside.filter(row => row.tbl === table).length, `(d) ${table}: in its table or in the place, exactly once`).toBe(before[table]);
}

const ROWS: Array<{ name: string; bad: Bad; code: string; moved: Record<string, string> }> = [
  // W2: the evidence names a source version that is not there: it moves with the record it refuses (rule 3), then the record's details (next run)
  { name: 'W2 REFERENCE', bad: 'reference', code: 'INVALID_MEMORY_REFERENCE', moved: { memory_evidence: "record_id='w-rec-bad'", memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'" } },
  // W3 JSON_SHAPE, chain: the version moves (shape), its evidence is then an orphan and moves WITH its record (rule 3, mutant EVIDENCE-ONLY), then the details
  { name: 'W3 JSON_SHAPE chain', bad: 'shape', code: 'INVALID_MEMORY_JSON_SHAPE', moved: { memory_source_versions: "source_id='w-src-bad'", memory_evidence: "record_id='w-rec-bad'", memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'" } },
  // W3 ASSERTION and RECORD_DETAILS (design :79 "each"; ASTRA r15 pre-check pass 1): the record moves (shape), then its evidence and details as orphans
  { name: 'W3 ASSERTION', bad: 'assertion', code: 'INVALID_MEMORY_ASSERTION', moved: { memory_records: "id='w-rec-bad'", memory_evidence: "record_id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'" } },
  { name: 'W3 RECORD_DETAILS', bad: 'details', code: 'INVALID_MEMORY_RECORD_DETAILS', moved: { memory_records: "id='w-rec-bad'", memory_evidence: "record_id='w-rec-bad'" } },
  // W5 (ASTRA r15 pre-check pass 2): a lesson whose learning event is gone
  { name: 'W5 LESSON_EVENT', bad: 'lesson', code: 'INVALID_MEMORY_LESSON_EVENT', moved: { memory_lessons: "id='w-lesson-bad'" } },
  // W4: a ledger row whose scope is gone
  { name: 'W4 LEARNING_EVENT', bad: 'learning', code: 'INVALID_MEMORY_LEARNING_EVENT', moved: { memory_learning_events: "id='w-event-bad'" } },
];

// (a) and (b) through the real tool route (DESIGN-MEMHOLD r5 :67; FABLE :24354 H1 (i)): a good record (KEPT) sits in the scope the bot's direct chat
// reads and is owed to the recall index like any record write (authority.ts:504). After the press the owner says LINE in that chat; the turn's engine
// calls POST /api/internal/memory/search (memory/routes.ts search) with the turn's memory credential, as the memory_search tool does. (a): the answer
// recalls KEPT, a record that stayed. (b): the same answer holds LINE, the new line this turn captured. Base RED at (a): no action, the search answers
// MEMORY_NOT_ACTIVE (mutant NOOP the same).
const KEPT = 'A kept fixture fact about copper kettles.', LINE = 'What do you know about copper kettles?';
const owedProjections = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return Number(db.prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status='pending'").get()!.n); } finally { db.close(); } };
/** One real turn per ask, at most 10, until the answer holds KEPT and LINE and the index helper owes nothing; the last answer, never a setup failure. */
async function recallThroughTool(bot: any): Promise<{ texts: string[]; last: string }> {
  let texts: string[] = [], last = '';
  for (let ask = 0; ask < 10; ask++) {
    const answer = await engineCall(bot, { route: '/api/internal/memory/search', body: { query: 'copper kettles', limit: 20 } }, LINE);
    texts = (answer.result?.hits ?? []).map((hit: any) => String(hit.text));
    last = JSON.stringify({ status: answer.status, error: answer.result?.error ?? answer.result?.code, texts: [...new Set(texts)], scopes: [...new Set((answer.result?.hits ?? []).map((hit: any) => hit.scopeId))] }).slice(0, 600);
    if (texts.includes(KEPT) && texts.includes(LINE) && owedProjections() === 0) break;
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  return { texts, last };
}
/** A record kept through the press, in the scope the bot's direct chat reads, with no evidence row (as H1c's copy: the fixture's evidence names
 * fixture messages no chat holds, which the search refuses on base and tip alike). */
const seedKept = (bot: () => any) => (db: DatabaseSync) => {
  db.prepare("INSERT INTO memory_records VALUES('w-kept',1,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run(directScope(db, bot()), KEPT, T, T);
  db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES('w-kept',1,'semantic','current','current')").run();
  db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-kept',1,0,'pending','pending',NULL)").run();
};
/** (a) and (b) through the real tool route (design :65): a bot turn's memory_search recalls the kept record and the owner's new line. */
async function recallAB(bot: any, tag: string) {
  const recalled = await recallThroughTool(bot);
  expect(recalled.texts, `${tag} (a) the bot's memory_search recalls a record that stayed (${recalled.last})`).toContain(KEPT);
  expect(recalled.texts, `${tag} (b) the owner's new line was captured and is found (${recalled.last})`).toContain(LINE);
}
for (const n of [10, 1000]) for (const row of ROWS) {
  sr07(`${row.name} N=${n}: one press sets the bad row aside, checks again and memory is back on (a-e)`, async () => {
    let bot!: any;
    const before = await heldServer(n, row.bad, row.code, async () => { bot = await searchBot(`Rows ${row.bad} ${n}`); return { thread: 'w-thread' }; }, false, db => {
      // One of the N fixture records belongs to the real chat and is a standalone owner statement.
      db.prepare("DELETE FROM memory_evidence WHERE record_id='w-rec-0'").run();
      db.prepare("UPDATE memory_records SET scope_id=?,text=? WHERE id='w-rec-0'").run(directScope(db, bot), KEPT);
      db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-rec-0',1,0,'pending','pending',NULL)").run();
    }, SEARCH_ENGINE);
    expect(existsSync(placeFile()), 'no place before the press').toBe(false);
    for (const [table, where] of Object.entries(row.moved)) expect(rowsWhere(table, where), `setup: ${table} ${where} is there before the press`).toBeGreaterThan(0);
    const was = Object.fromEntries(Object.entries(row.moved).map(([table, where]) => [table, bodies(table, where)]));
    const answer = await press();
    // the tables as the run left them, before the asks below capture new lines (the equation counts the fixture's rows)
    const settled = counts();
    const recalled = await recallThroughTool(bot);
    expect(recalled.texts, `(a) the bot's memory_search recalls a record that stayed (${recalled.last})`).toContain(KEPT);
    expect(recalled.texts, `(b) the owner's new line was captured and is found (${recalled.last})`).toContain(LINE);
    const after = await status();
    expect(after.recall, `recall is on again after one press (${JSON.stringify({ hold: after.hold, mode: after.mode, storedMode: after.storedMode, pass: passRow() })})`).toBe('on');
    expect(after.held).toBe(false);
    expect(passRow().result, 'the run ended passed').toBe('passed');
    expect(after.capture, 'capture is on').toBe('on');
    for (const [table, where] of Object.entries(row.moved)) {
      expect(rowsWhere(table, where), `(c) ${table} ${where}: left its table`).toBe(0);
      expect(place().filter(entry => entry.tbl === table).map(entry => entry.body), `(c) ${table}: its body is in the place`).toEqual(was[table]);
    }
    expect(rowsWhere('memory_records', "id LIKE 'w-rec-%' AND id!='w-rec-bad'"), 'the good records stay').toBe(n);
    expect(place().filter(entry => !(entry.tbl in row.moved)).map(entry => entry.tbl), '(c) nothing outside the moved rows is in the place').toEqual([]);
    equation(before, settled);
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
  let bot!: any;
  const before = await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => { bot = await searchBot('Chain 10'); return { thread: 'w-thread' }; }, false, db => {
    seedKept(() => bot)(db);
    db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,record_id,record_version,detail,created_at) VALUES('w-event-chain','w-scope','activated','w-rec-bad',1,'{}',?)").run(T);
  }, SEARCH_ENGINE);
  const chain: Record<string, string> = { memory_source_versions: "source_id='w-src-bad'", memory_evidence: "record_id='w-rec-bad'", memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'", memory_learning_events: "id='w-event-chain'" };
  const was = Object.fromEntries(Object.entries(chain).map(([table, where]) => [table, bodies(table, where)]));
  for (const [table, body] of Object.entries(was)) expect(body.length, `setup: ${table} holds the chain row`).toBe(1);
  const answer = await press();
  const settled = counts();
  await recallAB(bot, 'W6');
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
  equation(before, settled);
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
  const dir = process.env.MURAGE_DATA_DIR, modes = []; let armed = '';
  const run = sqlite.StatementSync.prototype.run, exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.StatementSync.prototype.run = function (...args) {
    const result = run.apply(this, args); const sql = String(this.sourceSQL);
    if (sql.startsWith('INSERT INTO set_aside(')) armed = 'copy';
    else if (sql.startsWith('DELETE FROM "memory_') && sql.endsWith('WHERE rowid=?')) armed = 'delete';
    // the family Forget (W10 interrupted forget): the place clean's own commit, and the messages.db commit after its place-only tombstones
    else if (sql === 'DELETE FROM set_aside WHERE id=?') armed = 'forget-place';
    // r61 adapted (gapfam test:469): this branch writes the linked versions' tombstones with INSERT OR IGNORE ... VALUES (forget.ts tombstoneLinked),
    // t13ports wrote INSERT ... SELECT; the arm is the same boundary, the messages.db commit that holds them
    else if (sql.startsWith("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record'")) armed = 'forget-commit';
    // the existing-place variant below arms the same boundary at the head's own tombstone (fix/1026-ownrestore)
    else if (sql.startsWith("INSERT INTO memory_tombstones VALUES(?,?,?,?,NULL") && args[2] === "w-rec-fam-head") armed = 'forget-commit';
    return result;
  };
  sqlite.DatabaseSync.prototype.exec = function (sql) {
    // The background writer can restore FULL immediately after COMMIT.
    if (sql === 'COMMIT' && armed) modes.push([armed, this.prepare('PRAGMA synchronous').get().synchronous]);
    const result = exec.call(this, sql);
    if (sql === 'COMMIT' && armed) {
      const file = path.join(dir, 'kill-at'), at = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (at === armed) { fs.rmSync(file, { force: true }); fs.writeFileSync(path.join(dir, 'killed-' + at), JSON.stringify(modes)); process.kill(process.pid, 'SIGKILL'); }
      armed = '';
    }
    return result;
  };`;
// N=10 and N=1000 (design :91 'W8 at 10' built with the witnesses; ASTRA r15 pre-check pass 1)
for (const n of [10, 1000]) for (const at of ['copy', 'delete'] as const) {
  sr07(`W8 SIGKILL after the ${at} commit N=${n}: every row in its table or the place, the plain hold at the next start, a second press ends a-d`, async () => {
    let bot!: any;
    const before = await heldServer(n, 'shape', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot(`Kill ${at} ${n}`); return { thread: 'w-thread' }; }, false, db => {
      seedKept(() => bot)(db);
      db.exec('PRAGMA foreign_keys=OFF'); // as writeFixture: the record names a scope that is not there on purpose
      db.prepare("INSERT INTO memory_records VALUES('w-rec-noscope',1,'w-scope-gone','fact','A fixture fact whose scope is gone.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      db.prepare("INSERT INTO memory_evidence VALUES('w-rec-noscope',1,'w-src-1',1,0,4)").run();
    }, `{${KILL_AT}}\n{${SEARCH_ENGINE}}`);
    const dir = fixture!.info.dataDir;
    writeFileSync(join(dir, 'kill-at'), at);
    // the press is answered before its first step runs, or the kill can come first and leave no answer (the kill is checked next); base answers 400 here
    const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
    if (first) expect(first.status, `W8 ${at}: the press is accepted`).toBe(200);
    await expect.poll(() => existsSync(join(dir, `killed-${at}`)), { timeout: 60_000, message: `setup: the server was killed after the ${at} commit` }).toBe(true);
    await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
    const modes = JSON.parse(readFileSync(join(dir, `killed-${at}`), 'utf8'));
    expect(modes, 'W8: copy then delete commit with synchronous=FULL').toEqual(at === 'copy' ? [['copy', 2]] : [['copy', 2], ['delete', 2]]);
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
    const settled = counts();
    await recallAB(bot, `W8 ${at}`);
    const after = await status();
    expect(after.recall, `W8 ${at} (a) recall is on again after the second press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
    expect(passRow().result, `W8 ${at} (a) the second run ended passed`).toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    expect(rowsWhere('memory_evidence', "record_id IN ('w-rec-noscope','w-rec-bad')"), `W8 ${at}: never passed with the orphaned evidence left in its table`).toBe(0);
    expect(twice(place()), `W8 ${at}: no row is twice in the place after the second press`).toBe(0);
    equation(before, settled);
    expect(answer.status, '(e) the second press is answered').toBe(200);
  }, 240_000);
}

// The bad record of W13 and SR07 off is also backed by a good source: its versions rest on two source revisions, a kind the start check holds as
// before SR07 r4 (MAIN-RULING :32761); a record on one source moves by itself (setasideoff-1026-api.test.ts SA0), so it never reaches the hold.
const TWO_SOURCES = (db: DatabaseSync) => { db.prepare("INSERT INTO memory_evidence VALUES('w-rec-bad',1,'w-src-0',1,0,4)").run(); };
// W13: control, no press. A held file through two restarts, idle: the hold and the tables are unchanged and there is no place (green on base and tip).
it('W13 control N=10: no press, two restarts: hold and tables unchanged, no place file', async () => {
  const before = await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, TWO_SOURCES);
  for (let i = 0; i < 2; i++) { await fixture!.restart(); await proveOwner(); }
  expect((await status()).hold).toBe('INVALID_MEMORY_REFERENCE');
  expect(counts()).toEqual(before);
  expect(existsSync(placeFile())).toBe(false);
}, 240_000);

// SR07 OFF (Opus r61 High on a6cdb05043): with the press refused (409, settings.ts), a held pass must not offer Set aside: the Memory strip shows
// its button for setAside 'available' (MemoryIntegrityStrip.tsx, memory-integrity-feed.ts posts the press and drops the 409), so an offer is a
// button that does nothing. Entry: GET /api/health on a started server whose REAL pass holds on a row check. RED on a6cdb05043 ('available').
it('SR07 off N=10: a held pass offers no Set aside while the press is refused, and the press stays 409', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, TWO_SOURCES);
  expect((await status()).hold, 'setup: the real pass holds on a row check').toBe('INVALID_MEMORY_REFERENCE');
  expect((await api('GET', '/api/health')).body.upgrade.setAside, 'no Set aside offer while the press is refused').toBeUndefined();
  expect((await api('POST', '/api/memory/action', { action: 'set-aside-damaged' })).status, 'the press is refused').toBe(409);
}, 240_000);

// W1 (DESIGN-MEMHOLD r5 :69/:85, FABLE :24354 H1 (iii) / :24584 (i)): the two output-index hold() sites, integrity-pass.ts:243 (a long receipt, a second
// difference after its paged rewrite) and :275 (an ordinary slice, a second difference after rebuildOutputIndexSlice). Both rewrite the index from the
// receipts' own JSON with the same derivation the proof then counts (json_each text values; the scanned tally for a long receipt), and the index's only
// production writers are those rewrites, the schema's triggers and the open's backfill (grep in SITES.md), so a state the schema's checks allow should
// not survive the rewrite. This is the probe :85 asks for, on the real start: each state below differs from its JSON (the first difference), the real
// pass rewrites it (its two warn lines prove each branch ran) and proves it again; the row asserts the run ends 'passed', never in the hold, and that
// the index then equals the JSON. A state the schema's CHECK refuses is logged as refused. Green on base and tip: it records why :243/:275 keep hold().
const LONG_IDS = Array.from({ length: 12_000 }, (_, i) => `w-long-out-${String(i).padStart(6, '0')}-copper`);
const W1_STATES: Array<{ name: string; list: string; damage?: (db: DatabaseSync, bundle: string) => void }> = [
  { name: 'control, a row missing', list: '["w-o1","w-o2"]', damage: (db, b) => db.prepare("DELETE FROM memory_disclosure_outputs WHERE bundle_id=? AND message_id='w-o2'").run(b) },
  { name: 'repeated entries, every row missing', list: '["w-o1","w-o1","w-o2","w-o2"]', damage: (db, b) => db.prepare('DELETE FROM memory_disclosure_outputs WHERE bundle_id=?').run(b) },
  { name: 'a row the JSON does not name', list: '["w-o1"]', damage: (db, b) => db.prepare("INSERT INTO memory_disclosure_outputs VALUES(?,'w-thread','w-ghost')").run(b) },
  { name: 'a row on another thread', list: '["w-o1","w-o2"]', damage: (db, b) => db.prepare("UPDATE memory_disclosure_outputs SET thread_id='w-other' WHERE bundle_id=? AND message_id='w-o1'").run(b) },
  { name: 'a row named only by case', list: '["w-o1","W-O1"]', damage: (db, b) => db.prepare("DELETE FROM memory_disclosure_outputs WHERE bundle_id=? AND message_id='W-O1'").run(b) },
  { name: 'empty, NUL, escaped and lone-surrogate ids', list: '["","w-\\u0000x","w-\\u00e9","w-\\ud800","w-\\"q\\\\"]', damage: (db, b) => db.prepare('DELETE FROM memory_disclosure_outputs WHERE bundle_id=?').run(b) },
  { name: 'entries that are not text, nested ids', list: '[1,null,true,["w-n1"],{"k":"w-n2"},"w-o1"]', damage: (db, b) => db.prepare("INSERT INTO memory_disclosure_outputs VALUES(?,'w-thread','w-n1')").run(b) },
  { name: 'a JSON5 list', list: "['w-j5',]", damage: (db, b) => db.prepare('DELETE FROM memory_disclosure_outputs WHERE bundle_id=?').run(b) },
  { name: 'index rows whose receipt is gone', list: '["w-o1"]', damage: db => { db.prepare("INSERT INTO memory_disclosure_outputs VALUES('w-b1-00-gone','w-thread','w-orphan')").run(); } },
  { name: 'a long receipt: a third of its rows missing, a row it does not name, a row on another thread', list: JSON.stringify(LONG_IDS), damage: (db, b) => {
    db.prepare("DELETE FROM memory_disclosure_outputs WHERE bundle_id=? AND CAST(substr(message_id,12,6) AS INTEGER)%3=0").run(b);
    db.prepare("INSERT INTO memory_disclosure_outputs VALUES(?,'w-thread','w-long-ghost')").run(b);
    db.prepare("UPDATE memory_disclosure_outputs SET thread_id='w-other' WHERE bundle_id=? AND message_id=?").run(b, LONG_IDS[1]);
  } },
  { name: 'a long receipt with every entry twice and no rows', list: JSON.stringify([...LONG_IDS.slice(0, 6_000), ...LONG_IDS.slice(0, 6_000)].map(id => `${id}-twice`)), damage: (db, b) => db.prepare('DELETE FROM memory_disclosure_outputs WHERE bundle_id=?').run(b) },
  // the long proof's own scanner (schema.ts receiptOutputsPiece), not json_each: \u, \" and \\ escapes and raw two-byte letters, which its pieces split
  { name: 'a long receipt of escaped and two-byte ids, no rows', list: `[${LONG_IDS.map(id => `"${id}-\\u00e9\\"q\\\\-é"`).join(',')}]`, damage: (db, b) => db.prepare('DELETE FROM memory_disclosure_outputs WHERE bundle_id=?').run(b) },
];
/** Each probed receipt's index rows and its JSON's text values, as sorted [thread, id] lists. */
function indexAndJson(bundle: string): { rows: string[]; json: string[] } {
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const rows = db.prepare('SELECT thread_id, message_id FROM memory_disclosure_outputs WHERE bundle_id=? ORDER BY 1, 2').all(bundle).map(r => `${r.thread_id}|${r.message_id}`);
    const json = db.prepare("SELECT DISTINCT d.thread_id, j.value FROM memory_disclosures d, json_each(d.output_message_ids) j WHERE d.bundle_id=? AND j.type='text' ORDER BY 1, 2").all(bundle).map(r => `${r.thread_id}|${r.value}`);
    return { rows, json };
  } finally { db.close(); }
}
for (const n of [10, 1000]) it(`W1 probe N=${n}: every output-index state the schema allows is rewritten from its receipt and proven again; the run ends passed, never in the hold`, async () => {
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  await fixture.stop();
  writeFixture(n, 'none');
  const taken: string[] = [], refused: string[] = [];
  const db = new DatabaseSync(file());
  try {
    W1_STATES.forEach((state, i) => {
      const bundle = `w-b1-${String(i).padStart(2, '0')}`;
      try { db.prepare("INSERT INTO memory_disclosures VALUES(?,'w-thread','w-driver',NULL,'[]','[]',?,0,0,10,'delivered',?)").run(bundle, state.list, T); }
      catch (error) { refused.push(`${state.name}: ${(error as Error).message}`); return; }
      state.damage?.(db, bundle);
      taken.push(bundle);
    });
  } finally { db.close(); }
  console.log(`[W1 probe N=${n}] taken ${taken.length}, refused by the schema: ${JSON.stringify(refused)}`);
  const differs = taken.filter(bundle => { const { rows, json } = indexAndJson(bundle); return JSON.stringify(rows) !== JSON.stringify(json); });
  expect(differs.length, 'setup: every probed receipt (but the orphan-row one, whose difference is the orphan row) differs from its index before the start').toBeGreaterThanOrEqual(taken.length - 1);
  expect(taken, 'setup: the three long receipts are taken').toEqual(expect.arrayContaining(['w-b1-09', 'w-b1-10', 'w-b1-11']));
  await fixture.restart();
  await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 120_000, message: 'the real pass ends' }).toBe(true);
  const after = await status();
  expect({ result: passRow().result, hold: after.hold ?? null }, 'W1: after the rewrite no second difference; the run ends passed, not in INVALID_MEMORY_OUTPUT_INDEX').toEqual({ result: 'passed', hold: null });
  const log = readFileSync(fixture.info.logPath, 'utf8');
  expect(log, 'W1: the ordinary slice rewrite ran (integrity-pass.ts :275 reached)').toMatch(/differed from the receipts for a slice of receipts; rewrote/);
  expect(log, 'W1: the long receipt rewrite ran (integrity-pass.ts :243 reached)').toMatch(/differed from the receipts for a long receipt; rewrote/);
  for (const bundle of taken) { const { rows, json } = indexAndJson(bundle); expect(rows, `W1: ${bundle} index equals its JSON after the pass`).toEqual(json); }
  // an index row whose receipt is gone, inside an ordinary slice (between w-b1-00 and w-b1-01). The same row placed between the slice that ends before
  // a long receipt and that receipt is counted by no slice and stays (probe r17, t-w1.log): a proof gap, not a hold, reported to MAIN, not this row's bar
  expect(rowsWhere('memory_disclosure_outputs', "bundle_id='w-b1-00-gone'"), 'W1: the orphan index row is gone').toBe(0);
}, 300_000);

// W7 (restart between the press and the end of its run): a start never carries a press on (P2). The row is left in the exact state the press writes
// (integrity-state.ts requestSetAside: unfinished, result still held), as a process killed mid-run leaves it; the entry point under test is the server
// start. The start puts the plain hold back and moves nothing (mutant NO-OPEN-RULE: the run carries on and moves the rows). Then the owner presses
// again through the route and one press ends a-d (base RED there: the action does not exist).
for (const n of [10, 1000]) sr07(`W7 open rule N=${n}: a press is never carried across a start; a second press ends a-d`, async () => {
  let bot!: any;
  const before = await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot(`Open rule ${n}`); return { thread: 'w-thread' }; }, false, seedKept(() => bot), SEARCH_ENGINE);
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
  const settled = counts();
  await recallAB(bot, 'W7');
  expect((await status()).recall, '(a) the second press brings memory back').toBe('on');
  expect(passRow().result).toBe('passed');
  equation(before, settled);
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
function addDerivedCopy(db: DatabaseSync) {
  db.prepare("INSERT INTO memory_scopes VALUES('w-scope-copy','conversation','w-owner-copy','[]',0)").run();
  db.prepare("INSERT INTO memory_records VALUES('w-rec-copy',1,'w-scope-copy','fact','An approved copy about tin whistles.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
  db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-bad',1,'w-rec-copy',1)").run();
}
/** A project copy brought in from the bad message (bring-in.ts columns: its own source on the message's chat and id, a version whose payload names the
 * message's source, which the schema trigger turns into a memory_source_origins row, no derivation edge). Its version is then damaged below the
 * shape marks as writeFixture's 'shape' is, so the real press sets the copy aside with rows that name neither the message nor its source. */
function addBroughtInCopy(db: DatabaseSync) {
  const chat = String(db.prepare("SELECT thread_id FROM memory_sources WHERE id='w-src-bad'").get()!.thread_id);
  const payload = JSON.stringify({ text: 'A brought-in copy about saffron lanterns.', kind: 'bring-in', speaker: 'owner', outcome: 'recorded', occurredAt: T, actorId: 'owner', broughtFrom: { sources: [{ id: 'w-src-bad', revision: 1 }] } });
  db.prepare("INSERT INTO memory_sources VALUES('bring-in:w-room:w12',?,?,'w-msg-bad',NULL,1,'w-hbrought','bring-in','owner','recorded',NULL,'active')").run('w-scope', chat);
  db.prepare("INSERT INTO memory_source_versions VALUES('bring-in:w-room:w12',1,'w-hbrought',?,?)").run(payload, T);
  db.prepare("INSERT INTO memory_records VALUES('w-rec-brought',1,'w-scope','fact','A brought-in copy about saffron lanterns.','assistant-inference','active',0,?,NULL,NULL,?)").run(T, T);
  db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES('w-rec-brought',1,'semantic','current','current')").run();
  db.prepare("INSERT INTO memory_evidence VALUES('w-rec-brought',1,'bring-in:w-room:w12',1,0,4)").run();
  expect(db.prepare("SELECT count(*) AS c FROM memory_source_origins WHERE origin_id='w-src-bad' AND bring_in_id='bring-in:w-room:w12'").get()!.c, 'setup: the schema trigger links the copy to the message').toBe(1);
  try { validateMemorySchema(db, { incrementalShapes: true, references: false }); } catch (error) { throw new Error(`setup: the shape marks cover the copy: ${(error as Error).message}`); }
  db.prepare("UPDATE memory_source_versions SET payload='[]' WHERE source_id='bring-in:w-room:w12'").run();
}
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
  { name: 'whole channel delete', groupTask: true, entry: 'DELETE /api/groups/:id', remove: ({ group }) => api('DELETE', `/api/groups/${group}`) },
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
    amend: addDerivedCopy,
    extra: () => { const moved = place().filter(row => row.body.includes('w-rec-copy')).map(row => row.tbl); expect(moved, `setup: the press moved the derivation with its child (${JSON.stringify(moved)})`).toEqual(expect.arrayContaining(['memory_derivations', 'memory_records'])); },
    remove: () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' }) },
  // ASTRA :28698: a project copy brought in from the message (bring-in.ts: own source, no derivation edge) was set aside by the press; forgetting
  // the message's source follows memory_source_origins to the copy (set-aside.ts withDerivedIn), so the copy's words leave the place
  { name: 'source forget, bring-in copy of the message', entry: 'POST /api/memory/action forget source', words: 'saffron lanterns', ids: ['w-rec-brought', 'bring-in:w-room:w12'],
    amend: addBroughtInCopy,
    extra: () => { const moved = place().filter(row => row.body.includes('w-rec-brought')).map(row => row.tbl); expect(moved, `setup: the press set the copy aside (${JSON.stringify(moved)})`).toEqual(expect.arrayContaining(['memory_evidence', 'memory_records'])); },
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
for (const n of [10, 1000]) for (const door of W12_DOORS) {
  sr07(`W12 ${door.name} N=${n}: the owner's removal takes the set-aside words out of the place`, async () => {
    let ctx!: { bot: any; chat: string; group?: string };
    await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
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
for (const n of [10, 1000]) sr07(`W10 backup after the press N=${n}: the place is in the archive and comes back whole with its rows`, async () => {
  await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE');
  expect((await press()).status).toBe(200);
  expect((await status()).recall, '(a) the press brought memory back').toBe('on');
  const aside = place();
  expect(aside.length, 'setup: rows were set aside').toBeGreaterThan(0);
  const dataDir = fixture!.info.dataDir;
  const launcher = readdirSync(dataDir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dataDir, name))] as const);
  const archive = join(dataDir, '..', `w10-${process.pid}-${n}.zip`);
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
for (const n of [10, 1000]) sr07(`W12 chat delete, place unwritable N=${n}: the deletion fails whole, the chat is still listed`, async () => {
  let ctx!: { bot: any; chat: string };
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; });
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
for (const n of [10, 1000]) sr07(`W12 continuity delete at a stale version N=${n}: refused, the place keeps the item`, async () => {
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE');
  expect((await press()).status).toBe(200);
  expect(passRow().result, '(a) the press ran to passed').toBe('passed');
  livePip(); putAside([['memory_records', { id: 'w-pip', version: 1, scope_id: 'w-scope', kind: 'commitment', text: 'An older promise about amber kites.' }]]);
  const answer = await api('POST', '/api/memory/action', { action: 'forget-pip', id: 'w-pip', expectedVersion: 1 });
  expect(JSON.stringify(answer.body), 'setup: the stale delete is refused at its version fence').toContain('MEMORY_VERSION_CONFLICT');
  expect(place().filter(row => row.body.includes('amber kites')).length, 'W12 stale: the refused delete left the place alone').toBe(1);
  const current = await api('POST', '/api/memory/action', { action: 'forget-pip', id: 'w-pip', expectedVersion: 2 });
  expect(current.status, 'W12 stale: the same delete with the current version succeeds').toBe(200);
  expect(place().filter(row => row.body.includes('amber kites')), 'W12 stale: the place is cleared only by the accepted delete').toEqual([]);
}, 240_000);

// W17 (FABLE :22613 H1, P5): a press made after a forget or a chat deletion has COMMITTED, while its durable job has not yet blanked the words (the
// fixture leaves exactly the commit's facts: a record tombstone, or the chat's deny row, and the words still in memory_records.text). The press still
// moves the bad rows out (memory comes back) but never copies the refused words into the place. Entry: POST /api/memory/action set-aside-damaged on a
// booted server (settings.ts -> integrity-state.ts press -> integrity-pass.ts setAside :176 -> set-aside.ts setAsideRows). Base RED at the press (the
// action does not exist, :22096 (6)); the fix's own RED is the REVERT mutant (withheldFromPlace answers false) at the words-in-place line.
// round 4 Astra pass 1: the damaged source payload holds the words too (a JSON string: still the shape failure), and a tombstone of ANOTHER revision
// refuses nothing: that damaged row is copied to the place like any other (kept: false; mutant REVISION-BLIND = the revision term dropped).
const PAYLOAD = (db: DatabaseSync) => db.prepare(`UPDATE memory_source_versions SET payload='"A damaged payload about ${WORDS}."' WHERE source_id='w-src-bad'`).run();
const forgetSource = (db: DatabaseSync) => { PAYLOAD(db); db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('w-tomb-src','source','w-src-bad',1,NULL,0,'forget',?)").run(T); };
const W17: Array<{ name: string; thread: string; amend: (db: DatabaseSync) => void; kept?: false; missingSource?: true }> = [
  // forget.ts forgetMemory record arm commits its tombstone first; the blanking of the record's text is the durable job's (memory-revocation.ts)
  { name: 'record forgotten, not yet blanked', thread: 'w-thread', amend: db => db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('w-tomb-rec','record','w-rec-bad',NULL,NULL,0,'forget',?)").run(T) },
  // capture.ts captureThreadDeletion commits the chat's deny row; its sources are tombstoned and blanked later, a page at a time (capture.ts:413). The
  // record carries no chat of its own: it is refused through its evidence's source (deny.ts DENIED_PLACE)
  { name: 'chat deleted, not yet blanked', thread: 'w-thread-gone', amend: db => { PAYLOAD(db); db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('thread','w-thread-gone',0,?)").run(T); } },
  // forget.ts forgetMemory source arm: the source's tombstone (revision 1, the damaged one); its payload still holds the words
  { name: 'source forgotten at its revision, payload not yet blanked', thread: 'w-thread', amend: forgetSource },
  { name: 'source missing after its revision was forgotten', thread: 'w-thread', missingSource: true, amend: db => {
    forgetSource(db);
    db.exec("PRAGMA foreign_keys=OFF; DELETE FROM memory_sources WHERE id='w-src-bad'");
  } },
  { name: 'source deleted without a tombstone', thread: 'w-thread', amend: db => { PAYLOAD(db); db.prepare("UPDATE memory_sources SET state='deleted' WHERE id='w-src-bad'").run(); } },
  // A branch change hides sources but forgets nothing (BRANCH-AS-REFUSAL uses sourceDenied, which counts a pending branch change).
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
    await heldServer(10, 'shape', cell.missingSource ? 'INVALID_MEMORY_REFERENCE' : 'INVALID_MEMORY_JSON_SHAPE', async () => ({ thread: cell.thread }), false, db => { ENTITIES(db); cell.amend(db); });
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
  expect(steps[0], 'W20: the first recovery page keeps its paired rows within 64').toBeLessThanOrEqual(64);
  expect(place().filter(row => row.tbl === 'memory_record_details' || row.tbl === 'memory_records').map(row => row.tbl), 'W20: the details row was copied right after its record, in one step').toEqual(['memory_records', 'memory_record_details']);
}, 240_000);

// W21 (Astra eb9ce71c59 High, set-aside.ts setAsideRows): the step bound holds when the named rows themselves overflow it. 1200 more records rest on the
// missing source version, so the check names 1201 evidence rows; each brings its record (rule 3) and the record its details row: 3603 rows. Every step
// the server logs moved no more than 2000, and every bad record is in the place. Entry: POST /api/memory/action set-aside-damaged. Base RED at the
// press (:22096 (6)); mutant NO-HALVING (an overflowing step takes every named row) RED at the initial page-size assertion.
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
  expect(steps[0], 'W21: the first recovery page keeps its paired rows within 64').toBeLessThanOrEqual(64);
}, 240_000);
// W9 (DESIGN-MEMHOLD r5 W9, MAIN-RULING :21893 (3); round 9, no cell before): the migration re-check (schema.ts beginIntegrityPass, called by the
// upgrade from v6 on) meets a held file. The real pass holds on the bad row; the server stops and the file takes the real 1.0.24 -> 1.0.23 step
// back (downgradeMemorySchema 15 -> 14, the shipped code, which proves the whole file first: the missing version is put back for that proof and
// taken out again, so the v14 file holds the same bad row). The next start upgrades 14 -> 15 through the real open. 'held': the hold is kept through
// the upgrade (the same finished row, capture refused, no place), then one press ends a-d. 'state C' (the hold names a row no longer bad under this
// build): the hold is kept, and one press ends 'passed' with no place file. Entry: the server start (migrateMemorySchema) and POST /api/memory/action
// set-aside-damaged. Base RED at the hold-kept line (beginIntegrityPass replaces the row with an unfinished one). Mutant BEGIN-REPLACES (= REVERT:
// the held-row return at integrity-state.ts:66 removed) RED at the same line.
for (const n of [10, 1000]) for (const state of ['held', 'state C'] as const) {
  sr07(`W9 migration re-check, ${state} N=${n}: a held v14 file stays held through the upgrade; one press ends it`, async () => {
    let bot!: any;
    const before = await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot(`Recheck ${state} ${n}`); return { thread: 'w-thread' }; }, false, seedKept(() => bot), SEARCH_ENGINE);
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
    { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(16); } finally { db.close(); } }
    expect(passRow(), `W9 ${state}: the upgrade kept the hold (the same finished row)`).toEqual(held);
    const now = await status();
    expect([now.hold, now.capture], `W9 ${state}: memory stays held, capture refused`).toEqual(['INVALID_MEMORY_REFERENCE', expect.not.stringMatching(/^on$/)]);
    expect(existsSync(placeFile()), 'no place before the press').toBe(false);
    const answer = await press();
    const settled = counts();
    await recallAB(bot, `W9 ${state}`);
    const after = await status();
    expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
    expect(passRow().result, '(a) the run ended passed').toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    if (state === 'held') {
      expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
      equation(before, settled);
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
for (const n of [10, 1000]) sr07(`W9 migration re-check, after 'passed' with rows aside N=${n}: the upgrade's pass passes again and the place keeps its rows`, async () => {
  let bot!: any;
  await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot(`Recheck passed ${n}`); return { thread: 'w-thread' }; }, false, seedKept(() => bot), SEARCH_ENGINE);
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
  { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(16); } finally { db.close(); } }
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the upgrade\'s pass ends' }).toBe(true);
  const after = await status();
  expect([passRow().result, after.recall, after.capture], `W9 after passed: the upgrade's pass passes, memory on (${JSON.stringify({ hold: after.hold })})`).toEqual(['passed', 'on', 'on']);
  await recallAB(bot, 'W9 after passed');
  expect(existsSync(placeFile()) && readFileSync(placeFile()).equals(kept), 'W9 after passed: the place keeps its rows byte for byte').toBe(true);
  expect(place(), 'W9 after passed: the same rows aside').toEqual(aside);
}, 240_000);

// W9 killed mid-run (DESIGN-MEMHOLD r5 W9, FABLE :23503 H1; round 10): the press's first step copies the bad record to the place and the server is
// SIGKILLed right after that copy commits (KILL_AT 'copy', before the delete). The file then takes the real step back (downgradeMemorySchema 15 -> 14,
// with W9's own proof recipe) and the next start upgrades 14 -> 15 through the real open. The hold is kept through the migration, capture is refused,
// the place is untouched (byte for byte); then one press ends a-d with no row twice in the place. Entry: the server start (migrateMemorySchema) and
// POST /api/memory/action set-aside-damaged. Base RED at the first press (:22096 (6)). Round 12 (FABLE :23815 H1 (b), design :77 "a kill"): the same
// cell killed right after the step's DELETE commits in messages.db (KILL_AT 'delete'), the second kill point of the step.
for (const n of [10, 1000]) for (const at of ['copy', 'delete'] as const) sr07(`W9 migration re-check, killed mid-run${at === 'delete' ? ' after the delete commit' : ''} N=${n}: the hold is kept through the upgrade, the place untouched; one press ends it`, async () => {
  let bot!: any;
  const before = await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot(`Recheck killed ${at} ${n}`); return { thread: 'w-thread' }; }, false, seedKept(() => bot), `{${KILL_AT}}\n{${SEARCH_ENGINE}}`);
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
  { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(16); } finally { db.close(); } }
  expect(passRow().started_at, 'W9 killed: the upgrade kept the pass row (the hold is not lifted for a new pass)').toBe(atKill.started_at);
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the pass after the start ends' }).toBe(true);
  const now = await status();
  expect([passRow().result, now.hold, now.capture], 'W9 killed: memory stays held through the upgrade, capture refused').toEqual(['held:INVALID_MEMORY_REFERENCE', 'INVALID_MEMORY_REFERENCE', expect.not.stringMatching(/^on$/)]);
  expect(existsSync(placeFile()) && readFileSync(placeFile()).equals(kept), 'W9 killed: the place is untouched by the upgrade').toBe(true);
  const answer = await press();
  const settled = counts();
  await recallAB(bot, `W9 killed ${at}`);
  const after = await status();
  expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
  expect(passRow().result, '(a) the run ended passed').toBe('passed');
  expect(after.capture, '(b) capture is on').toBe('on');
  expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
  const rows = place();
  expect(rows.length - new Set(rows.map(row => `${row.tbl}\u0000${row.body}`)).size, 'W9 killed: no row is twice in the place').toBe(0);
  equation(before, settled);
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
const ensureV120 = () => { if (existsSync(join(V120, 'server/memory/integrity-pass.ts'))) return; mkdirSync(V120, { recursive: true }); const made = spawnSync('sh', ['-c', 'git archive 183ec9be4b server shared electron src scripts package.json | tar -x -C .v120-ref'], { encoding: 'utf8' }); expect(made.status, `setup: v1.0.20 (183ec9be4b) extracted into the gitignored .v120-ref (pinned in scripts/prepare-historical-test-fixtures.mjs; else from the repo history); never a skip (${made.stderr.slice(-300)})`).toBe(0); };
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
for (const n of [10, 1000]) for (const state of ['held', 'passed with rows aside', 'killed mid-run'] as const) {
  sr07(`W11 step back to v1.0.20, ${state} N=${n}: v1.0.20 runs on the file, the upgrade keeps the place byte for byte${state === 'passed with rows aside' ? ' and passes' : ', holds again, one press ends a-d'}`, async () => {
    let bot!: any;
    // the kill point and the search engine are two instrumentations of the one start; each in its own block (both name fs and path)
    const before = await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', async () => { bot = await searchBot(`Step back ${state} ${n}`); return { thread: 'w-thread' }; }, false, seedKept(() => bot),
      state === 'killed mid-run' ? `{${KILL_AT}}\n{${SEARCH_ENGINE}}` : SEARCH_ENGINE);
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
    { const db = new DatabaseSync(file(), { readOnly: true }); try { expect(Number(db.prepare('SELECT schema_version v FROM memory_meta WHERE id=1').get()!.v), 'setup: the start upgraded the file').toBe(16); } finally { db.close(); } }
    await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the upgrade\'s pass ends' }).toBe(true);
    const now = await status();
    expect(same(), `W11 ${state}: the upgrade keeps the place byte for byte`).toBe(true);
    if (state === 'passed with rows aside') {
      expect([passRow().result, now.recall, now.capture], `W11 passed: the upgrade's pass passes, memory on (${JSON.stringify({ hold: now.hold })})`).toEqual(['passed', 'on', 'on']);
      expect(place(), 'W11 passed: the same rows aside').toEqual(aside);
      await recallAB(bot, 'W11 passed');
      return;
    }
    expect([passRow().result, now.hold, now.capture], `W11 ${state}: the upgrade's pass holds again, capture refused`).toEqual(['held:INVALID_MEMORY_REFERENCE', 'INVALID_MEMORY_REFERENCE', expect.not.stringMatching(/^on$/)]);
    const answer = await press();
    const settled = counts();
    await recallAB(bot, `W11 ${state}`);
    const after = await status();
    expect(after.recall, `(a) recall is on again after one press (${JSON.stringify({ hold: after.hold, pass: passRow() })})`).toBe('on');
    expect(passRow().result, '(a) the run ended passed').toBe('passed');
    expect(after.capture, '(b) capture is on').toBe('on');
    expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
    const rows = place();
    expect(rows.length - new Set(rows.map(row => `${row.tbl}\u0000${row.body}`)).size, `W11 ${state}: no row is twice in the place`).toBe(0);
    equation(before, settled);
    expect(answer.status, '(e) the press is answered').toBe(200);
  }, 240_000);
}

// W16 (MAIN-RULING :34303): the strict 16-to-15 recovery must accept a file killed just after the source version leaves.
const W16_PRESS = `
  const {registerHooks} = await import('node:module');
  const fs = await import('node:fs');
  registerHooks({load(url, context, next) {
    if (!url.endsWith('/server/memory/settings.ts')) return next(url, context);
    const source = fs.readFileSync(new URL(url), 'utf8');
    const refused = 'throw Object.assign(new Error("MEMORY_SET_ASIDE_UNAVAILABLE"),{status:409,code:"MEMORY_SET_ASIDE_UNAVAILABLE"});';
    // The pinned old server has no SR07 press slot.
    if (!source.includes(refused)) return next(url, context);
    const admission = [
      'const db=database();',
      'if(memoryHoldCode()===MEMORY_OPEN_HOLD||!requestSetAside(db))throw Object.assign(new Error("MEMORY_SET_ASIDE_UNAVAILABLE"),{status:409});',
      'resetSetAsideRun(db);',
      'restartBackgroundUpgrade();',
      'return {setAside:"checking"};',
    ].join('\\n');
    return {format:'module-typescript', shortCircuit:true, source:
      'import { restartBackgroundUpgrade } from "../database.ts";\\n' +
      'import { requestSetAside } from "./integrity-state.ts";\\n' +
      'import { resetSetAsideRun } from "./set-aside.ts";\\n' + source.replace(refused, admission)};
  }});
`;
const V125 = join(process.cwd(), '.v125-ref');
const ensureV125 = () => { if (existsSync(join(V125, 'server/memory/integrity-pass.ts'))) return; mkdirSync(V125, { recursive: true }); const made = spawnSync('sh', ['-c', 'git archive d352563cfb server shared electron src scripts package.json | tar -x -C .v125-ref'], { encoding: 'utf8' }); expect(made.status, `setup: 1.0.25 (d352563cfb) extracted into the gitignored .v125-ref; never a skip (${made.stderr.slice(-300)})`).toBe(0); };
/** 1.0.25's memory start on the file, in its own node process: its migrateMemorySchema, then its pass to the end. */
const V125_RUN = `import { DatabaseSync } from "node:sqlite";
const schema = await import("./server/memory/schema.ts"), pass = await import("./server/memory/integrity-pass.ts");
const db = new DatabaseSync(process.argv[2]);
try {
  schema.migrateMemorySchema(db, "off");
  const row = pass.runIntegrityPassToEnd(db);
  process.stdout.write(JSON.stringify({ version: Number(db.prepare("SELECT schema_version v FROM memory_meta WHERE id=1").get().v), result: row?.result ?? null }));
} finally { db.close(); }
`;
/** Rows of each counted table that chat T's deletion does not refuse: in the table plus in the place. */
const REFUSED_IN_T: Record<string, string> = { memory_records: "id='w-rec-bad'", memory_record_details: "record_id='w-rec-bad'", memory_evidence: "record_id='w-rec-bad'", memory_source_versions: "source_id='w-src-bad'", memory_sources: "id='w-src-bad'", memory_learning_events: '0' };
/** Rows that rest on the asking chat alone: its question and the notes drawn from it, which the background work may still write after a restart. */
const askedIn = (thread: string): Record<string, string> => {
  const own = (column: string) => `(${column} GLOB 'message:${thread}:*' OR ${column} GLOB 'turn:${thread}:*')`;
  const record = (id: string, version: string) => `(EXISTS(SELECT 1 FROM memory_evidence e WHERE e.record_id=${id} AND e.record_version=${version}) AND NOT EXISTS(SELECT 1 FROM memory_evidence e WHERE e.record_id=${id} AND e.record_version=${version} AND NOT ${own('e.source_id')}))`;
  return { memory_records: record('memory_records.id', 'memory_records.version'), memory_record_details: record('memory_record_details.record_id', 'memory_record_details.record_version'), memory_evidence: record('memory_evidence.record_id', 'memory_evidence.record_version'),
    memory_source_versions: own('source_id'), memory_sources: own('id'), memory_learning_events: '0' };
};
const unrefused = (asking?: string) => { const aside = place().filter(row => !/"w-(rec|src)-bad"/.test(row.body)); return Object.fromEntries(COUNTED.map(table => [table, rowsWhere(table, `NOT (${REFUSED_IN_T[table]})${asking ? ` AND NOT ${askedIn(asking)[table]}` : ''}`) + aside.filter(row => row.tbl === table).length])); };
const orphans = () => COUNTED.map(table => rowsWhere(table, REFUSED_IN_T[table]!));
it('W16 M1 N=10: killed after a delete, 1.0.25 runs its pass to the end, then this build: nothing lost, the excluded chat\'s record not recalled', async () => {
  let bot!: any; let chat!: string;
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
    bot = await searchBot('Lantern limit');
    chat = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Lanterns' })).body.task.threadId as string;
    expect((await api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [chat] })).status, 'setup: chat T is excluded').toBe(200);
    expect((await api('DELETE', `/api/bots/${bot.id}/tasks/${chat}`)).status, 'setup: chat T is deleted').toBeLessThan(300);
    return { thread: chat, botOwner: bot.id };
  }, false, db => {
    // as W15 (ii): the record said in T sits in the scope the asking chat reads, owed to the recall index like any record write (authority.ts:504)
    const scope = directScope(db, bot);
    db.prepare("UPDATE memory_sources SET scope_id=? WHERE id='w-src-bad'").run(scope);
    db.prepare("UPDATE memory_records SET scope_id=? WHERE id='w-rec-bad'").run(scope);
    db.prepare("INSERT OR IGNORE INTO memory_projection_receipts VALUES('w-rec-bad',1,0,'pending','pending',NULL)").run();
  }, `{${W16_PRESS}}\n{${KILL_AT}}\n{${SEARCH_ENGINE}}`);
  const before = unrefused(), refusedBefore = orphans();
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'delete');
  // answered before the first step runs, or the kill comes first and leaves no answer (checked next); base answers 400 here
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status, 'W16: the press is accepted').toBe(200);
  await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the delete commit' }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  await fixture!.stop().catch(() => undefined);
  const killed = counts(), kept = existsSync(placeFile()) ? readFileSync(placeFile()) : null, keptOrphans = orphans();
  ensureV125();
  const direct = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-', file()], { input: V125_RUN, cwd: V125, encoding: 'utf8', timeout: 120_000 });
  expect({ failed: direct.status !== 0, newer: direct.stderr.includes('MEMORY_SCHEMA_NEWER'), counts: counts(), orphans: orphans(),
    place: kept === null ? !existsSync(placeFile()) : existsSync(placeFile()) && readFileSync(placeFile()).equals(kept) },
  'W16: 1.0.25 refuses format 16 and writes nothing').toEqual({ failed: true, newer: true, counts: killed, orphans: keptOrphans, place: true });
  stepBackToR25(dir);
  expect([rowsWhere('memory_source_versions', "source_id='w-src-bad'"), rowsWhere('memory_evidence', "record_id='w-rec-bad'"), rowsWhere('memory_records', "id='w-rec-bad'")],
    'W16: the killed delete removed the damaged source revision and its dependents together').toEqual([0, 0, 0]);
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-', file()], { input: V125_RUN, cwd: V125, encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `setup: 1.0.25 opened the file and ran its pass (${run.stderr.slice(-600)})`).toBe(0);
  const old = JSON.parse(run.stdout) as { version: number; result: string | null };
  console.log(`[W16] 1.0.25 (d352563cfb) ends its pass with ${JSON.stringify(old)} (recorded, the declared M1 limit)`);
  expect(old.version, 'setup: 1.0.25 opened the same schema').toBe(15);
  expect(old.result, 'setup: 1.0.25 ran its pass to an end').not.toBeNull();
  expect(counts(), 'W16 on 1.0.25: no row leaves or arrives').toEqual(killed);
  expect(kept === null ? !existsSync(placeFile()) : existsSync(placeFile()) && readFileSync(placeFile()).equals(kept), 'W16 on 1.0.25: the place byte for byte').toBe(true);
  expect(unrefused(), 'W16 on 1.0.25 (d): every row chat T did not refuse is in its table or the place').toEqual(before);
  expect(orphans(), 'W16 on 1.0.25: every orphan still in its table, the source row carrying chat T\'s refusal too').toEqual(keptOrphans);
  expect(rowsWhere('memory_sources', "id='w-src-bad'"), 'W16 on 1.0.25: the source row that refuses chat T never moved (rule 2)').toBe(refusedBefore[COUNTED.indexOf('memory_sources')]);
  await fixture!.restart(V125);
  await proveOwner();
  const oldAnswer = await engineCall(bot, { route: '/api/internal/memory/search', body: { query: WORDS, limit: 10 } }, 'Are any violet lanterns remembered?');
  const oldHits: Array<{ id: string; text: string }> = oldAnswer.result?.hits ?? [];
  console.log(`[W16] booted 1.0.25 memory search answered ${oldAnswer.status} with ${oldHits.length} hits`);
  if (old.result === 'passed') {
    expect([oldAnswer.status, Array.isArray(oldAnswer.result?.hits)],
      `1.0.25 memory search answered after its pass (${JSON.stringify(oldAnswer).slice(0, 250)})`).toEqual([200, true]);
  } else {
    expect([oldAnswer.status, oldAnswer.result?.error], '1.0.25 refuses search while the pass is held').toEqual([409, 'MEMORY_NOT_ACTIVE']);
  }
  expect(oldHits.filter(hit => hit.id === 'w-rec-bad' || hit.text.includes('damaged fixture fact')),
    'W16 on 1.0.25: the record said in the excluded, deleted chat is not recalled').toEqual([]);
  // this build again: whatever 1.0.25 left, the record said in T is not recalled from another chat. Named: the fixture keeps the last server
  // root (control-murage.ts restart), so a bare restart() here started 1.0.25 again (q1026-forgetroll SITES)
  await fixture!.restart(process.cwd()); await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'setup: this build\'s start settles the pass' }).toBe(true);
  const back = await status();
  console.log(`[W16] this build after 1.0.25: ${JSON.stringify({ pass: passRow().result, hold: back.hold, recall: back.recall })}`);
  if (back.hold) { expect((await press()).status, 'W16: one press on this build is accepted').toBe(200); expect(passRow().result, 'W16: the press ran to passed').toBe('passed'); }
  // (d) before the recall turns below, which capture the owner's new lines as records
  const rows = place();
  expect(rows.length - new Set(rows.map(row => `${row.tbl}\u0000${row.body}`)).size, 'W16 this build: no row is twice in the place').toBe(0);
  expect(unrefused(bot.threadId), 'W16 this build (d): every row chat T did not refuse is in its table or the place, and no other chat gained one').toEqual(before);
  const hits = await askSearch(bot, WORDS, 'What do you know about violet lanterns?');
  expect(hits.filter(hit => hit.id === 'w-rec-bad' || hit.text.includes('damaged fixture fact')).map(hit => hit.id), 'W16 this build: the record said in the excluded, deleted chat is not recalled in another chat').toEqual([]);
}, 300_000);

// W14 owner sends during a run (DESIGN-MEMHOLD r5 W14, MAIN-RULING :21893 (1), FABLE :23503 H1, ASTRA :23533; round 11): the server times every slice of
// the integrity job where the background runs it (upgrade-background.ts, the heldStep of each slice, rewritten at load to note its time) and marks a
// slice that copied a row into the place (a step of the owner's run). Control: the plain pass the start runs over the same file, up to its hold. Then
// the owner presses Set aside and sends in a real chat while the run goes; each send is answered, and the longest step is no longer than the longest
// slice of the separate plain-pass control over the same file plus one INTEGRITY_SLICE_TARGET_MS
// (MAIN-RULING :23805: a step has two durable commits, the copy then the delete, where a plain slice has one). Entry: the server start, POST /api/memory/action set-aside-damaged and POST /api/bots/:id/messages. Base RED at the press
// (:22096 (6)). Mutant HOLD-60 RED at the step-bound line; THIRD-COMMIT RED at the copy-transaction assertion; DROP (the delete without the copy,
// set-aside.ts) RED at the copied-step line; the reply DROP (index.ts, reply never stored) RED at the reply line (round 11, N=1000).
const SLICES = 'integrity-slices.jsonl';
const ALLOW_SLICES = 'allow-integrity-slices';
const SLICE_ANCHOR = 'const run = () => heldStep(`upgrade.${job}`, () => table.get(job)!.slice());';
const SLICE_TIMED = 'const run = () => { globalThis.__memholdReset(); const began = performance.now(); try { return heldStep(`upgrade.${job}`, () => table.get(job)!.slice()); } finally { globalThis.__memholdSlice?.(job, performance.now() - began); } };';
const SLICE_TIMES = `
  const fs = await import('node:fs'); const path = await import('node:path'); const sqlite = await import('node:sqlite');
  const dir = process.env.MURAGE_DATA_DIR; let copied = false, outsideSetup = 0, progressWrites = 0, commits = [];
  // Hold admission until the send is observed, then time the actual slices.
  globalThis.__memholdWait = () => !fs.existsSync(path.join(dir, ${JSON.stringify(ALLOW_SLICES)}));
  const run = sqlite.StatementSync.prototype.run;
  sqlite.StatementSync.prototype.run = function (...args) {
    const sql = String(this.sourceSQL);
    if (sql.startsWith('INSERT INTO set_aside(')) copied = true;
    if (sql.startsWith('UPDATE upgrade_integrity_pass SET ')) progressWrites++;
    return run.apply(this, args);
  };
  const exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.DatabaseSync.prototype.exec = function (sql) {
    if ((sql.startsWith('CREATE TABLE IF NOT EXISTS set_aside(') || sql.startsWith('CREATE INDEX IF NOT EXISTS set_aside_row ')) && !this.isTransaction) outsideSetup++;
    if (sql !== 'COMMIT') return exec.call(this, sql);
    const began = performance.now();
    try { return exec.call(this, sql); } finally { commits.push(performance.now() - began); }
  };
  globalThis.__memholdReset = () => { copied = false; outsideSetup = 0; progressWrites = 0; commits = []; };
  globalThis.__memholdSlice = (job, ms) => { if (job === 'integrity') fs.appendFileSync(path.join(dir, ${JSON.stringify(SLICES)}), JSON.stringify({ ms, copied, outsideSetup, progressWrites, commits }) + '\\n'); };
  const {registerHooks} = await import('node:module');
  registerHooks({load(url, context, next) {
    if (!url.split('?')[0].endsWith('/memory/upgrade-background.ts')) return next(url, context);
    const source = fs.readFileSync(new URL(url.split('?')[0]), 'utf8');
    if (source.split(__ANCHOR__).length !== 2) throw Error('slice timing anchor changed');
    const admission = 'if (hooks.busy?.() ||';
    if (source.split(admission).length !== 2) throw Error('slice admission anchor changed');
    return {format:'module-typescript', shortCircuit:true, source: source.replace(__ANCHOR__, __TIMED__)
      .replace(admission, 'if (job === "integrity" && globalThis.__memholdWait() || hooks.busy?.() ||')};
  }});
`.replace(/__ANCHOR__/g, () => JSON.stringify(SLICE_ANCHOR)).replace('__TIMED__', () => JSON.stringify(SLICE_TIMED));
const REFERENCE_TIMES = SLICE_TIMES.replace('progressWrites, commits })', 'progressWrites, commits, referenceStarts })') + `
  let referenceStarts = [];
  const reset = globalThis.__memholdReset;
  globalThis.__memholdReset = () => { reset(); referenceStarts = []; };
  for (const method of ['get', 'all']) {
    const read = sqlite.StatementSync.prototype[method];
    sqlite.StatementSync.prototype[method] = function (...args) {
      const result = read.apply(this, args);
      if (this.sourceSQL.includes('FROM "memory_evidence" c') && this.sourceSQL.includes('NOT EXISTS (SELECT 1 FROM "memory_source_versions"')) {
        referenceStarts.push(String(args[0]));
      }
      return result;
    };
  }
`;
function slices(): Array<{ ms: number; copied: boolean; outsideSetup: number; progressWrites: number; commits: number[]; referenceStarts?: string[] }> {
  const at = join(fixture!.info.dataDir, SLICES);
  return existsSync(at) ? readFileSync(at, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
for (const n of [10, 1000]) for (const late of [false, true]) sr07(`W14 ${late ? 'late reference, ' : ''}owner sends during a run N=${n}: each send is answered; the longest step is no longer than the longest slice of a plain pass of the same file plus one INTEGRITY_SLICE_TARGET_MS`, async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: late ? REFERENCE_TIMES : SLICE_TIMES });
  await proveOwner();
  const { bot, chat } = await realBotChat();
  await fixture.stop();
  writeFixture(n, 'reference');
  const db = new DatabaseSync(file(), { readOnly: true });
  let badKey: bigint;
  try {
    const bad = db.prepare("SELECT rowid FROM memory_evidence WHERE record_id='w-rec-bad'");
    bad.setReadBigInts(true);
    badKey = bad.get()!.rowid as bigint;
  } finally { db.close(); }
  await fixture.restart();
  await proveOwner();
  const allow = join(fixture.info.dataDir, ALLOW_SLICES);
  const replies = async (text: string) => { const messages = (await api('GET', `/api/threads/${chat}/messages`)).body?.messages ?? []; const at = messages.findIndex((message: any) => message.role !== 'bot' && message.text === text); return at < 0 ? -1 : messages.slice(at + 1).filter((message: any) => message.role === 'bot' && (message.kind ?? 'text') === 'text' && String(message.text ?? '').length > 0).length; };
  const plainLine = 'Owner line during the plain check.';
  expect(passRow().finished_at, 'the plain pass is pending before the owner sends').toBeNull();
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: chat, text: plainLine })).status, 'the plain pass takes the send').toBe(202);
  expect(passRow().finished_at, 'the plain pass was still pending when the send was accepted').toBeNull();
  writeFileSync(allow, '');
  await expect.poll(() => replies(plainLine), { timeout: 60_000, message: 'the owner gets a reply during the plain-pass control' }).toBeGreaterThanOrEqual(1);
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'the plain pass holds on the damaged row' }).toBe('INVALID_MEMORY_REFERENCE');
  const control = slices();
  expect(control.length, 'control: the plain pass at the start ran in timed slices').toBeGreaterThan(0);
  expect(control.some(slice => slice.copied), 'control: a plain pass copies nothing').toBe(false);
  rmSync(allow);
  rmSync(join(fixture!.info.dataDir, SLICES), { force: true });
  const press = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' });
  if (!late) expect(press.status, 'the press is accepted').toBe(200);
  // one owner line at a time, each answered by its own bot text reply before the next; lines go while the run is going (at least one must)
  const sent: Array<{ text: string; during: boolean }> = [];
  for (let i = 0; i < 5 && (i === 0 || passRow().finished_at === null); i++) {
    const text = `Owner line ${i} while memory is checked.`;
    const said = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: chat, text });
    expect(said.status, `owner send ${i} is taken (${JSON.stringify(said.body)?.slice(0, 200)})`).toBe(202);
    sent.push({ text, during: passRow().finished_at === null });
    if (i === 0) writeFileSync(allow, '');
    await expect.poll(() => replies(text), { timeout: 60_000, message: `W14: the send "${text}" is answered by its own bot text reply` }).toBeGreaterThanOrEqual(1);
  }
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'the run the owner asked for ends' }).toBe(true);
  const run = slices(), steps = run.filter(slice => slice.copied);
  console.log('[W14]', JSON.stringify({ control: control.map(slice => +slice.ms.toFixed(1)), run: run.map(slice => [+slice.ms.toFixed(1), slice.copied]), sent }));
  expect(passRow().result, '(a) the run ended passed').toBe('passed');
  if (late) expect(press.status, 'the press is accepted').toBe(200);
  expect(sent.filter(line => line.during).length, 'W14: at least one owner line went while the run was going').toBeGreaterThanOrEqual(1);
  expect(steps.length, 'W14: the run copied in at least one timed step').toBeGreaterThan(0);
  expect(run.filter(slice => slice.outsideSetup > 0), 'W14: place schema writes share the copy transaction').toEqual([]);
  expect(steps.filter(slice => slice.progressWrites > 0), 'W14: a recovery copy starts in a fresh slice').toEqual([]);
  // The press can change which rows the recovery run walks, so its re-check cannot set the control's limit.
  const plain = Math.max(...control.map(slice => slice.ms));
  if (late) {
    const starts = run.filter(slice => slice.copied && slice.referenceStarts?.length).map(slice => slice.referenceStarts!);
    expect(rowsWhere('memory_evidence', `rowid < ${badKey}`), 'W14: the N good evidence rows before the late fault are still live').toBe(n);
    expect(starts[0]?.[0], 'W14: the copied slice started before all N good rows').toBe(String(badKey - BigInt(n)));
    expect(starts.map(keys => keys.filter(key => BigInt(key) < badKey)), 'W14: the copied slice scans the good prefix once').toEqual([[String(badKey - BigInt(n))]]);
    expect(steps.map(slice => slice.commits.length), 'W14: the late reference still takes exactly two durable commits').toEqual([2]);
  }
  console.log('[W14-BOUND]', JSON.stringify({ n, late, step: +Math.max(...steps.map(slice => slice.ms)).toFixed(1), plain: +plain.toFixed(1), bound: +(plain + INTEGRITY_SLICE_TARGET_MS).toFixed(1), commits: steps.map(slice => slice.commits.map(ms => +ms.toFixed(1))) }));
  expect(Math.max(...steps.map(slice => slice.ms)), `W14: the longest step is no longer than the longest plain slice + INTEGRITY_SLICE_TARGET_MS (${JSON.stringify({ steps: steps.map(slice => slice.ms), plain, slack: INTEGRITY_SLICE_TARGET_MS })})`).toBeLessThanOrEqual(plain + INTEGRITY_SLICE_TARGET_MS);
  // (c) only: the owner sends can capture new records.
  expect(rowsWhere('memory_evidence', "record_id='w-rec-bad'") + rowsWhere('memory_records', "id='w-rec-bad'"), '(c) the bad record left its table').toBe(0);
  if (late) expect(place().some(row => row.tbl === 'memory_evidence' && row.body.includes('w-rec-bad')), 'W14: the late bad evidence remains in the committed place').toBe(true);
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
    if (state === 'C') expect((await api('GET', '/api/health')).body.upgrade.setAside, 'the successful check makes no claim that it moved a row').toBeUndefined();
    const saved = await engineCall(bot, { route: '/api/internal/memory/save', body: { text: `The fixture keeps teal lanterns in state ${state}.`, calledAt: Date.now() } }, `Save in state ${state}.`);
    expect(saved.status, `W14 core on, state ${state}: memory_save answers after the press (${JSON.stringify(saved).slice(0, 300)})`).toBe(200);
    const found = await engineCall(bot, { route: '/api/internal/memory/search', body: { query: 'teal lanterns', limit: 10 } }, `Search in state ${state}.`);
    expect([found.status, Array.isArray(found.result?.hits)], `W14 core on, state ${state}: memory_search answers after the press (${JSON.stringify(found).slice(0, 300)})`).toEqual([200, true]);
    expect(found.result.hits.some((hit: any) => String(hit.text).includes(`teal lanterns in state ${state}`)), `W14 core on, state ${state}: memory_search recalls the note saved after the press (${JSON.stringify({ saved, found }).slice(0, 600)})`).toBe(true);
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

// SR07c: the health reading exposes only the recovery action that the real owner route can perform.
sr07('SR07c successful press offers recovery, then reports memory back on', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  expect.soft((await api('GET', '/api/health')).body.upgrade.setAside, 'held on a row check: offer the owner action').toBe('available');
  expect((await press()).status, 'the owner action is accepted').toBe(200);
  expect((await api('GET', '/api/health')).body.upgrade.setAside, 'a successful recovery has its own completion notice').toBe('recovered');
}, 120_000);

sr07('SR07c unsuccessful press returns to the same hold', async () => {
  await heldServer(10, 'source-scope', 'INVALID_MEMORY_REFERENCE');
  const started = passRow().started_at;
  expect((await press()).status, 'the owner action is accepted').toBe(200);
  expect(passRow().started_at, 'the press ran another check').toBeGreaterThan(started);
  expect((await api('GET', '/api/health')).body.upgrade.setAside, 'an unmovable row restores the same offer').toBe('available');
}, 120_000);

sr07('SR07c checking keeps memory off while the place is busy', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  const locker = new DatabaseSync(placeFile());
  try {
    locker.exec('BEGIN EXCLUSIVE');
    expect((await api('POST', '/api/memory/action', { action: 'set-aside-damaged' })).status).toBe(200);
    const health = (await api('GET', '/api/health')).body.upgrade;
    expect([health.setAside, health.held, health.capture, health.recall], 'health tells the app to show checking with memory still held').toEqual(['checking', true, 'off', 'off']);
  } finally {
    locker.close();
  }
  await expect.poll(() => passRow().result, { timeout: 60_000, message: 'the queued recovery finishes after the lock is released' }).toBe('passed');
  expect(place().length, 'the queued recovery saved the damaged rows').toBeGreaterThan(0);
}, 120_000);

sr07('SR07c recovery respects the owner setting with memory off', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE');
  const configured = await api('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  expect(configured.status, 'setup: the owner turned memory off').toBe(200);
  expect((await press()).status, 'the owner action is accepted with memory off').toBe(200);
  expect(passRow().result, 'the check finished successfully').toBe('passed');
  expect(place().some(row => row.body.includes('w-rec-bad')), 'the damaged record really was set aside').toBe(true);
  const reading = await api('GET', '/api/health');
  expect(reading.status, 'health stays readable after a successful check with memory off').toBe(200);
  const health = reading.body.upgrade;
  expect([health.held, health.capture, health.recall], 'the check lifts the hold and preserves the owner setting').toEqual([false, 'off', 'off']);
  expect(health.setAside, 'the completed check does not claim that memory turned on').toBeUndefined();
}, 120_000);

const SLOW_FIRST_COPY = `
  const sqlite = await import('node:sqlite');
  let copied = false, delayed = false;
  const run = sqlite.StatementSync.prototype.run, exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.StatementSync.prototype.run = function (...args) {
    if (this.sourceSQL.startsWith('INSERT INTO set_aside(')) copied = true;
    return run.apply(this, args);
  };
  sqlite.DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (copied && !delayed && sql === 'COMMIT') { delayed = true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); }
    return result;
  };`;

sr07('W14 first recovery page keeps paired rows within the page and sizes the next page by time', async () => {
  await heldServer(10, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, db => {
    const event = db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,record_id,record_version,detail,created_at) VALUES(?,'w-scope','activated','w-rec-bad',1,'{}',?)");
    for (let i = 0; i < 128; i++) event.run(`w-page-event-${i}`, T);
  }, SLOW_FIRST_COPY);
  expect((await press()).status, 'the press is accepted').toBe(200);
  const steps = readFileSync(fixture!.info.logPath, 'utf8').split('\n').flatMap(line => {
    const rows = /set (\d+) rows aside at the owner's request/.exec(line)?.[1];
    return rows ? [Number(rows)] : [];
  });
  expect(steps[0] ?? Infinity, `W14: the first recovery page moves at most 64 rows (${steps.join(',')})`).toBeLessThanOrEqual(64);
  expect(steps[1] ?? Infinity, 'W14: the page after the deliberately slow copy is smaller').toBeLessThan(steps[0]!);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-page-event-'))).toHaveLength(128);
}, 240_000);

const CONTENDED_DELETE = `
  const sqlite = await import('node:sqlite');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dir = process.env.MURAGE_DATA_DIR;
  let copied = false, injected = false, writer;
  const run = sqlite.StatementSync.prototype.run;
  const exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.StatementSync.prototype.run = function (...args) {
    const result = run.apply(this, args);
    if (this.sourceSQL.startsWith('INSERT INTO set_aside(')) copied = true;
    return result;
  };
  sqlite.DatabaseSync.prototype.exec = function (sql) {
    const began = performance.now();
    try {
      const result = exec.call(this, sql);
      if (sql === 'COMMIT' && copied && !injected) {
        injected = true;
        writer = new sqlite.DatabaseSync(path.join(dir, 'messages.db'), {timeout: 0});
        exec.call(writer, 'BEGIN IMMEDIATE');
        setImmediate(() => { exec.call(writer, 'ROLLBACK'); writer.close(); writer = undefined; });
      }
      return result;
    } catch (error) {
      if (writer && sql === 'BEGIN IMMEDIATE' && (error.errcode & 255) === 5) {
        fs.writeFileSync(path.join(dir, 'recovery-writer-wait'), String(performance.now() - began));
      }
      throw error;
    }
  };`;

for (const n of [10, 1000]) sr07(`W14 contended recovery writer N=${n} yields to the owner queue and retries`, async () => {
  await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, undefined, CONTENDED_DELETE);
  expect((await press()).status, 'the press is accepted').toBe(200);
  const receipt = join(fixture!.info.dataDir, 'recovery-writer-wait');
  expect(existsSync(receipt), 'a second connection held the real SQLite writer after the copy committed').toBe(true);
  const waited = Number(readFileSync(receipt, 'utf8'));
  expect(waited, `W14: the contended source delete yields within one slice (${waited} ms)`).toBeLessThanOrEqual(INTEGRITY_SLICE_TARGET_MS);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.tbl === 'memory_records' && row.body.includes('w-rec-bad'))).toHaveLength(1);
}, 240_000);

// Give the real runner enough time to reach the bad row after writing progress in the same slice.
const WIDE_SLICE_TIMES = SLICE_TIMES.replace(
  "const source = fs.readFileSync(new URL(url.split('?')[0]), 'utf8');",
  `const original = fs.readFileSync(new URL(url.split('?')[0]), 'utf8');
    const budget = 'hooks.sliceMs ?? BACKGROUND_SLICE_MS';
    if (!original.includes(budget)) throw Error('slice budget anchor changed');
    const source = original.replace(budget, '1000');`,
).replace(/^  globalThis\.__memholdWait = .*;$/m, '  globalThis.__memholdWait = () => false;');

for (const n of [10, 1000]) sr07(`W14 copy starts on a fresh slice even with time left N=${n}`, async () => {
  await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, undefined, WIDE_SLICE_TIMES);
  expect((await press()).status, 'the press is accepted').toBe(200);
  const steps = slices().filter(slice => slice.copied);
  expect(steps.length, 'W14: the run copied in a timed step').toBeGreaterThan(0);
  expect(steps.filter(slice => slice.progressWrites > 0), 'W14: a recovery copy starts in a fresh slice').toEqual([]);
  expect(passRow().result).toBe('passed');
  expect(place().some(row => row.tbl === 'memory_records' && row.body.includes('w-rec-bad'))).toBe(true);
}, 240_000);

for (const n of [10, 1000]) for (const door of W12_DOORS) {
  sr07(`W12 unwritable ${door.name} N=${n}: the removal refuses before writing`, async () => {
    let ctx!: { bot: any; chat: string; group?: string };
    await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
      ctx = await realBotChat();
      if (door.groupTask) {
        ctx.group = (await api('POST', '/api/groups', { name: 'Lantern room', memberIds: [ctx.bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: ctx.bot.id } } })).body.group.id;
        const task = await api('POST', `/api/groups/${ctx.group}/tasks`, { title: 'Lantern side task' });
        expect(task.status, 'setup: the room task is made').toBeLessThan(300);
        ctx.chat = String(task.body.task?.threadId ?? task.body.threadId);
      }
      return door.botScope ? { thread: 'w-thread-elsewhere', botOwner: ctx.bot.id } : { thread: ctx.chat };
    }, door.core === true, door.amend);
    expect((await press()).status, 'the press is accepted').toBe(200);
    expect(place().length, 'setup: the real press populated the place').toBeGreaterThan(0);
    door.extra?.(ctx);
    if (door.name === 'learned data, another bot copy') {
      const db = new DatabaseSync(file());
      try {
        db.prepare("INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,created_at) VALUES('w-live-lesson',1,?,'bot','note','A live lesson about amber kites.','typed','active',?)").run(ctx.bot.id, T);
      } finally { db.close(); }
    }
    let noteId: string | undefined;
    if (door.name === 'core phrase forget') {
      const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'w12-core-unwritable', text: `Keep the ${WORDS}.` });
      expect(kept.status, 'setup: the owner has a live note to forget').toBe(200);
      noteId = kept.body.note.noteId;
    }
    const tabs = [...COUNTED, 'memory_tombstones', 'memory_deny', 'memory_lessons', 'owner_deleted_threads'];
    const live = () => {
      const db = new DatabaseSync(file(), { readOnly: true });
      try {
        const present = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
        return Object.fromEntries(tabs.map(table => [table, present.get(table) ? db.prepare(`SELECT * FROM ${table}`).all().map(row => JSON.stringify(row)).sort() : []]));
      } finally { db.close(); }
    };
    const note = () => {
      if (!noteId) return;
      const db = new DatabaseSync(join(fixture!.info.dataDir, 'memcore.db'), { readOnly: true });
      try { return db.prepare('SELECT * FROM notes WHERE id=?').get(noteId); } finally { db.close(); }
    };
    const listed = async () => {
      const { bots, groups } = (await api('GET', '/api/bots?messages=0')).body;
      const roster = (items: any[]) => items.map(item => [item.id, item.threadId, (item.tasks ?? []).map((task: any) => task.threadId)]);
      return { bots: roster(bots), groups: roster(groups) };
    };
    const state = { rows: live(), note: note() }, roster = await listed(), broken = Buffer.alloc(8192, 0x5a);
    if (noteId) expect(state.note, 'setup: the core note is durable before the forget').toBeDefined();
    writeFileSync(placeFile(), broken);
    const answer = await door.remove(ctx);
    expect({ live: { rows: live(), note: note() }, refused: answer.status >= 400 }, 'W12: the removal refuses before writing anything durable').toEqual({ live: state, refused: true });
    expect(await listed(), 'W12: the refused removal leaves the bot and chats listed').toEqual(roster);
    expect(readFileSync(placeFile()), 'W12: the unwritable place keeps its exact bytes').toEqual(broken);
  }, 240_000);
}
for (const n of [10, 1000]) it(`W12 bot schedules N=${n}: keep all plans on refusal and retire them on retry`, async () => {
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE');
  const { bot } = await realBotChat();
  const schedule = { type: 'once', at: Date.now() + 86_400_000 };
  const plan = { name: 'Room check', prompt: 'Check the room', botId: bot.id, enabled: true, runOn: 'ember' };
  const routine = await api('POST', '/api/routines', { ...plan, schedule });
  const hook = await api('POST', '/api/webhooks', plan);
  const call = await api('POST', '/api/calendar-calls', { name: 'Room check', botIds: [bot.id], schedule });
  expect([routine.status, hook.status, call.status]).toEqual([201, 201, 201]);
  const plans = async () => ({
    routine: (await api('GET', '/api/routines')).body.routines.find((r: any) => r.id === routine.body.routine.id)?.enabled,
    webhook: (await api('GET', '/api/webhooks')).body.webhooks.find((h: any) => h.id === hook.body.webhook.id)?.enabled,
    call: (await api('GET', '/api/calendar-calls')).body.calls.find((c: any) => c.id === call.body.call.id)?.botIds,
  });
  const before = await plans();
  expect(before).toEqual({ routine: true, webhook: true, call: [bot.id] });
  writeFileSync(placeFile(), Buffer.alloc(8192, 0x5a), { flag: 'wx' });
  const remove = () => api('DELETE', `/api/bots/${bot.id}`);
  const answer = await remove();
  expect({ refused: answer.status >= 400, plans: await plans() }, 'a refused deletion keeps the bot schedules').toEqual({ refused: true, plans: before });
  expect((await api('GET', '/api/bots?messages=0')).body.bots.some((b: any) => b.id === bot.id)).toBe(true);
  rmSync(placeFile());
  expect((await remove()).status).toBe(200);
  // routine: undefined, not false: SU07 (server/index.ts removeForBot after a successful delete, witness bot-delete-routines-su07.http.test.ts)
  // removes a deleted bot's routines instead of leaving them paused; gone is stricter than paused, and the refusal half above is unchanged.
  expect(await plans(), 'the successful retry retires the bot schedules').toEqual({ routine: undefined, webhook: false, call: undefined });
}, 240_000);

// Observe the SQLite results in the copied slice separately from the owner timing gate.
const REFERENCE_WORK = SLICE_TIMES.replace(/^  globalThis\.__memholdWait = .*;$/m, '  globalThis.__memholdWait = () => false;') + `
  let passReads, cursor, tables, sourceReads, sourceChecks, recordSeeks, recordTexts, placeStatements;
  const reset = globalThis.__memholdReset, finish = globalThis.__memholdSlice;
  globalThis.__memholdReset = () => { reset(); placeStatements = 0; passReads = 0; sourceReads = 0; sourceChecks = 0; recordSeeks = 0; recordTexts = 0; cursor = null; tables = []; };
  for (const method of ['get', 'all', 'run']) {
    const read = sqlite.StatementSync.prototype[method];
    sqlite.StatementSync.prototype[method] = function (...args) {
      const result = read.apply(this, args);
      if (this.sourceSQL.includes('INTO set_aside(') || this.sourceSQL.includes('FROM set_aside ')) placeStatements++;
      if (!copied && tables) {
        if (this.sourceSQL.startsWith('SELECT * FROM upgrade_integrity_pass')) { passReads++; cursor = result.cursor; }
        if (result?.id === 'w-rec-bad' && typeof result.text === 'string') recordTexts++;
        if (args.includes('w-rec-bad') && /SELECT .*rowid .*FROM memory_records WHERE id=/i.test(this.sourceSQL)) recordSeeks++;
        if (args.includes('w-src-bad') && /FROM memory_(sources|tombstones)\\b/.test(this.sourceSQL)) sourceChecks++;
        if (args[0] === 'w-src-bad' && this.sourceSQL.includes('FROM memory_sources ')) sourceReads++;
        if (this.sourceSQL.includes('pragma_foreign_key_list(m.name)'))
          for (const row of [].concat(result || [])) if (row.name) tables.push(row.name);
      }
      return result;
    };
  }
  globalThis.__memholdSlice = (job, ms) => {
    finish(job, ms);
    if (job === 'integrity' && copied) fs.writeFileSync(path.join(dir, 'reference-work'), JSON.stringify({ passReads, cursor, tables, sourceReads, sourceChecks, recordSeeks, recordTexts, placeStatements }));
  };`;

for (const n of [10, 1000]) sr07(`W14 reference work N=${n} reads the starting state once and fetches no later tables before copying`, async () => {
  await heldServer(n, 'reference', 'INVALID_MEMORY_REFERENCE', undefined, false, undefined, REFERENCE_WORK);
  expect((await press()).status, 'the press is accepted').toBe(200);
  expect(passRow().result).toBe('passed');
  const work = join(fixture!.info.dataDir, 'reference-work');
  expect(existsSync(work), 'the background step copied the failing reference').toBe(true);
  const { passReads, cursor, tables, sourceReads, sourceChecks, recordSeeks, recordTexts, placeStatements } = JSON.parse(readFileSync(work, 'utf8'));
  const at = JSON.parse(cursor ?? '{}');
  expect({ passReads, tables }, 'W14: only the initial pass row and the current table are needed').toEqual({ passReads: 1, tables: at.t === 'memory_evidence' && !at.d ? [] : ['memory_evidence'] });
  expect(place().some(row => row.tbl === 'memory_evidence' && row.body.includes('w-rec-bad'))).toBe(true);
  expect(sourceReads, 'W14: one source lookup each for the evidence, record and details').toBe(3);
  expect(place().filter(row => row.body.includes('w-rec-bad')).map(row => row.tbl).sort()).toEqual(['memory_evidence', 'memory_record_details', 'memory_records']);
  expect(placeStatements, 'W14: one place statement per copied body, including the duplicate check').toBe(3);
  expect(recordSeeks, 'W14: the evidence names its record in one lookup without a separate record seek').toBe(0);
  expect(recordTexts, 'W14: only the copy needs the record text before the place commit').toBe(1);
  expect(sourceChecks, 'W14: checking a source and its tombstone takes one statement per body').toBe(3);
}, 240_000);

for (const n of [10, 1000]) for (const kind of ['source', 'record', 'chat', 'unreadable']) sr07(`W10 restore after ${kind} forget N=${n} keeps the deletion in the restored place`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
    ctx = await realBotChat();
    return { thread: ctx.chat };
  }, false, db => {
    addDerivedCopy(db);
    if (kind === 'record') {
      // A sibling on other bytes keeps this message alive after forgetting just the first fact.
      db.exec(`INSERT INTO memory_sources VALUES('message:shared','w-scope','w-thread','shared',NULL,1,'shared','message','owner','ok',NULL,'active');
        INSERT INTO memory_source_versions VALUES('message:shared',1,'shared','{"text":"two separate facts"}',1);
        INSERT INTO memory_evidence VALUES('w-rec-0',1,'message:shared',1,0,4),('w-rec-1',1,'message:shared',1,5,10),('w-rec-bad',1,'message:shared',1,0,4)`);
    }
  });
  expect((await press()).status).toBe(200);
  expect(placeHolds('tin whistles')).toBe(true);
  const other = new DatabaseSync(placeFile());
  try { other.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_REFERENCE','memory_records',999991,?)").run(JSON.stringify({ id: 'w-rec-other', text: 'Separate fixture fact.' })); }
  finally { other.close(); }
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-${kind}-${process.pid}-${n}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`)
    : await api('POST', '/api/memory/action', { action: 'forget', kind: kind === 'record' ? 'record' : 'source', id: kind === 'record' ? 'w-rec-0' : 'w-src-bad' });
  expect(removed.status).toBe(200);
  expect(placeHolds('tin whistles')).toBe(false);
  await fixture!.stop();
  if (kind === 'unreadable') {
    const live = new DatabaseSync(file());
    try { live.exec('ALTER TABLE memory_tombstones RENAME TO damaged_ledger'); } finally { live.close(); }
    const result = await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256])
      .then(() => 'installed', error => error.code);
    expect([result, placeHolds('tin whistles')], 'unreadable ledger must leave the original in place').toEqual(['RESTORE_PREPARATION_FAILED', false]);
    expect(rowsWhere('damaged_ledger', "target_id='w-src-bad'")).toBeGreaterThan(0);
    return;
  }
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive + '.again.zip']);
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive + '.again.zip', join(dir, '..'));
  try {
    const bytes = readFileSync(join(next.directory, 'state', PLACE));
    expect(bytes.includes(Buffer.from('Separate fixture fact.'))).toBe(true);
    expect([WORDS, 'tin whistles'].filter(word => bytes.includes(Buffer.from(word))), 'the new backup contains no forgotten words').toEqual([]);
  } finally { rmSync(next.directory, { recursive: true, force: true }); }
  expect([placeHolds(WORDS), placeHolds('tin whistles')], 'the restored file cannot reintroduce the forgotten source or its copy').toEqual([false, false]);
  expect(place().some(row => row.body.includes('Separate fixture fact.'))).toBe(true);
  if (kind === 'record') {
    expect(rowsWhere('memory_sources', "id='message:shared' AND state='active'")).toBe(1);
    expect(rowsWhere('memory_records', "id='w-rec-1' AND state='active' AND text LIKE '%copper kettles%'")).toBe(1);
  }
}, 300_000);

// FABLE + ASTRA on c6a52d3e62: only the derived copy is damaged. The press sets the copy and its derivation aside while the parent and its evidence stay
// in messages.db. A backup, then the owner forgets the parent's source (or deletes its chat): the live forget follows the parent's evidence to the place.
// The restore must too: the candidate's ended parent is a key, so its derivation hands the copy on (restore.ts scrub keys). Entry: the real backup and
// restore CLI and POST /api/memory/action or DELETE /api/bots/:id/tasks/:thread.
for (const n of [10, 1000]) for (const kind of ['source', 'chat']) sr07(`W10 restore after ${kind} forget, damage on the copy only N=${n} keeps the copy out of the restored place and next backup`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'copy-assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; });
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-copy')).map(row => row.tbl), 'setup: the copy and its derivation are set aside').toEqual(expect.arrayContaining(['memory_derivations', 'memory_records']));
  expect(rowsWhere('memory_records', "id='w-rec-par' AND state='active'"), 'setup: the healthy parent stays in messages.db').toBe(1);
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-copy-${kind}-${process.pid}-${n}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`)
    : await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-par' });
  expect(removed.status).toBe(200);
  expect(placeHolds('tin whistles'), 'setup: the live removal took the copy out of the place').toBe(false);
  await fixture!.stop();
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds('tin whistles'), 'the restored place cannot bring back the forgotten copy').toBe(false);
  await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive + '.again.zip']);
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive + '.again.zip', join(dir, '..'));
  try { expect(readFileSync(join(next.directory, 'state', PLACE)).includes(Buffer.from('tin whistles')), 'the next backup holds no forgotten copy').toBe(false); }
  finally { rmSync(next.directory, { recursive: true, force: true }); }
  expect(place().some(row => row.body.includes('w-rec-copy')), 'no place row names the forgotten copy').toBe(false);
}, 300_000);

// ASTRA r35 pass 1 (control for the cell above): the restore ends one version only (a per-version 'forgotten-copy' ledger row, as a line Forget
// writes); the set-aside successor with the same id is not forgotten and keeps its words in the restored place and the next backup.
for (const n of [10, 1000]) sr07(`W10 restore ending an earlier version N=${n} keeps the set-aside successor with the same id`, async () => {
  await heldServer(n, 'successor-assertion', 'INVALID_MEMORY_ASSERTION');
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-two')).map(row => row.tbl), 'setup: the damaged edit and its edge are set aside').toEqual(expect.arrayContaining(['memory_derivations', 'memory_records']));
  expect(placeHolds('pewter bells'), 'setup: the damaged successor is set aside').toBe(true);
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-successor-${process.pid}-${n}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  { const live = new DatabaseSync(file()); try { live.prepare("INSERT INTO memory_tombstones VALUES('w-tomb-two','record','w-rec-two',1,NULL,0,'forgotten-copy',?)").run(T); } finally { live.close(); } }
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(rowsWhere('memory_records', "id='w-rec-two' AND version=1 AND state='deleted'"), 'setup: the restore ended the earlier version').toBe(1);
  expect(placeHolds('pewter bells'), 'the successor the owner never forgot stays in the restored place').toBe(true);
  await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive + '.again.zip']);
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive + '.again.zip', join(dir, '..'));
  try { expect(readFileSync(join(next.directory, 'state', PLACE)).includes(Buffer.from('pewter bells')), 'the next backup keeps the successor').toBe(true); }
  finally { rmSync(next.directory, { recursive: true, force: true }); }
}, 300_000);

/** An unrelated row set aside earlier (another record): every restore cell below proves it survives the restore and the next backup. */
const UNRELATED = 'Separate fixture fact.';
/** The place file an earlier press left (set-aside.ts beginSetAsidePlace's schema), empty. */
function earlierPlace() {
  const db = new DatabaseSync(placeFile());
  try { db.exec('CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT); CREATE INDEX IF NOT EXISTS set_aside_row ON set_aside(tbl, row_id)'); }
  finally { db.close(); }
}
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
/** The words still in live record text of an archive's messages.db, of those asked. */
async function archiveRecordsHold(archive: string, words: string[]) {
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive, join(archive, '..'));
  try {
    const db = new DatabaseSync(join(next.directory, 'state', 'messages.db'), { readOnly: true });
    try { return words.filter(word => Number(db.prepare('SELECT count(*) n FROM memory_records WHERE instr(text, ?) > 0').get(word)!.n) > 0); } finally { db.close(); }
  } finally { rmSync(next.directory, { recursive: true, force: true }); }
}
async function archiveHolds(archive: string, words: string[]) {
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive, join(archive, '..'));
  try { const bytes = readFileSync(join(next.directory, 'state', PLACE)); return words.filter(word => bytes.includes(Buffer.from(word))); }
  finally { rmSync(next.directory, { recursive: true, force: true }); }
}

// ASTRA rv-bd3a5d649c r2 + arb-sr07-r2 case 1 (High, privacy): the owner's edit (same id) is the only part damaged and set aside, and it keeps words of
// its earlier version, which rests on a source in the chat. A backup, then the owner forgets that source (or deletes the chat): the live removal takes
// every version of the record (forget.ts:120-123, capture.ts:451-453), the edit in the place too. The restore must as well: the record id the ledger
// ends is a scrub key (restore.ts affectedSql), whether or not the edge is in the place. Only a per-version 'forgotten-copy' end ends a version alone.
for (const n of [10, 1000]) for (const kind of ['source', 'chat']) sr07(`W10 restore after ${kind} forget, damage on the owner's edit only N=${n} keeps the edit out of the restored place and next backup`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'edit-assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; });
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-two')).map(row => row.tbl), 'setup: the damaged edit and its edge are set aside').toEqual(expect.arrayContaining(['memory_derivations', 'memory_records']));
  expect([placeHolds('brass gongs'), placeHolds('pewter spoons')], 'setup: the damaged edit, with its earlier words, is set aside').toEqual([true, true]);
  unrelatedAside();
  const { dir, archive, sha256 } = await backupThenRemove(`edit-${kind}-${n}`, () => kind === 'chat' ? api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`)
    : api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-two' }), ['brass gongs', 'pewter spoons']);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(rowsWhere('memory_records', "id='w-rec-two' AND version=1 AND state='deleted'"), 'setup: the restore ended the earlier version').toBe(1);
  expect(['brass gongs', 'pewter spoons'].filter(placeHolds), 'the restored place cannot bring back the forgotten edit').toEqual([]);
  expect(await rebackupHolds(dir, archive, ['brass gongs', 'pewter spoons', UNRELATED]), 'the next backup holds no forgotten edit and keeps the unrelated row').toEqual([UNRELATED]);
  expect(placeHolds(UNRELATED), 'the unrelated row survives the restore').toBe(true);
}, 300_000);

// ASTRA a56c74551c + arb-sr07-r2 case 2 (High, privacy): an interrupted split. The run stopped after the copy left messages.db but before its edge did:
// the copy is in the place, its edge still in messages.db (moved back here from the place a real press wrote, server stopped).
/** The copy's edge from the place back into messages.db (the run stopped between its steps), or (back=false) into the place again (the run went on). */
function splitEdge(back: boolean) {
  const aside = new DatabaseSync(placeFile()), live = new DatabaseSync(file());
  try {
    live.exec('PRAGMA foreign_keys=OFF');
    if (back) {
      const edge = aside.prepare("SELECT id, body FROM set_aside WHERE tbl='memory_derivations' AND body LIKE '%w-rec-copy%'").get() as { id: number; body: string };
      expect(edge, 'setup: the press set the copy\'s edge aside').toBeTruthy();
      const e = JSON.parse(edge.body);
      live.prepare('INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES(?,?,?,?)').run(e.parent_id, e.parent_version, e.child_id, e.child_version);
      aside.prepare('DELETE FROM set_aside WHERE id=?').run(edge.id);
    } else {
      const e = live.prepare("SELECT rowid, * FROM memory_derivations WHERE child_id='w-rec-copy'").get() as Record<string, unknown>;
      aside.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_REFERENCE','memory_derivations',?,?)").run(Number(e.rowid), JSON.stringify({ parent_id: e.parent_id, parent_version: e.parent_version, child_id: e.child_id, child_version: e.child_version }));
      live.prepare("DELETE FROM memory_derivations WHERE child_id='w-rec-copy'").run();
    }
  } finally { aside.close(); live.close(); }
  const copyRows = place().filter(row => row.body.includes('w-rec-copy')).map(row => row.tbl);
  expect([copyRows.includes('memory_records'), copyRows.includes('memory_derivations'), rowsWhere('memory_derivations', "child_id='w-rec-copy'")],
    'setup: the copy is in the place, its edge where the run left it').toEqual([true, !back, back ? 1 : 0]);
}
// Live: the owner forgets the parent's source (or deletes its chat) while the split is open: the removal follows the edge in messages.db to the copy
// (set-aside.ts withDerivedIn). Entry: POST /api/memory/action, DELETE /api/bots/:id/tasks/:thread.
for (const n of [10, 1000]) for (const kind of ['source', 'chat']) sr07(`W10 live ${kind} forget, copy set aside with its edge left in messages.db N=${n} takes the copy out of the place`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'copy-assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; });
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  await fixture!.stop();
  splitEdge(true);
  unrelatedAside();
  await fixture!.restart(); await proveOwner();
  const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`) : await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-par' });
  expect(removed.status).toBe(200);
  expect(placeHolds('tin whistles'), 'the live removal takes the copy out of the place').toBe(false);
  expect(placeHolds(UNRELATED), 'the unrelated row stays').toBe(true);
}, 300_000);
// Restore (ASTRA r37 High, arb-sr07-r2 case 2, restore half): the press is killed (SIGKILL, KILL_AT above) right after its first step's delete
// commits, the step that moves the damaged copy. A backup is made then; the next start shows the hold, a second press finishes, the owner forgets
// the parent's source (or deletes its chat) and the backup is restored. The copy must not come back. On c6a52d3e62..cd2728f46c the step left the
// copy's edge in messages.db, the backup dropped that orphan edge (installation-database-snapshot.ts setAsideUnprovenMemoryRows) and nothing at
// restore linked the copy to its forgotten parent. The edge now leaves with its record in the same step (set-aside.ts keyedTo). Entry: the press
// POST /api/memory/action set-aside-damaged with the kill in the server process, CLI backup and restore, POST /api/memory/action forget source,
// DELETE /api/bots/:id/tasks/:thread.
for (const n of [10, 1000]) for (const kind of ['source', 'chat']) sr07(`W10 restore after ${kind} forget, backup made after a press killed past its first step N=${n} keeps the copy out of the restored place and next backup`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'copy-assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; }, false, undefined, `{${KILL_AT}}`);
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'delete');
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status, 'setup: the press is accepted').toBe(200);
  await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the first delete commit' }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  expect([placeHolds('tin whistles'), rowsWhere('memory_records', "id='w-rec-copy'")], 'setup: the killed step moved the copy into the place').toEqual([true, 0]);
  const edgeLeft = rowsWhere('memory_derivations', "child_id='w-rec-copy'");
  unrelatedAside();
  const archive = join(dir, '..', `restore-killed-${kind}-${process.pid}-${n}.zip`);
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the next start shows the hold' }).toBeTruthy();
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the second press finishes').toBe('passed');
  const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`) : await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-par' });
  expect(removed.status).toBe(200);
  expect(placeHolds('tin whistles'), 'setup: the live removal took the copy out of the place').toBe(false);
  await fixture!.stop();
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds('tin whistles'), 'the restored place cannot bring back the forgotten copy').toBe(false);
  expect(await rebackupHolds(dir, archive, ['tin whistles', UNRELATED]), 'the next backup holds no forgotten copy and keeps the unrelated row').toEqual([UNRELATED]);
  expect(placeHolds(UNRELATED), 'the unrelated row survives the restore').toBe(true);
  expect(edgeLeft, 'the killed step took the copy\'s edge with it').toBe(0);
}, 300_000);

// Restore, evidence sibling (ASTRA r38 High, MAIN-RULING :28044): the damaged record is the sourced one itself, so the killed first step moves it
// while its evidence (the only row naming the source) stays in messages.db until the next run. The backup made then drops that orphan evidence
// (installation-database-snapshot.ts setAsideUnprovenMemoryRows); after the owner forgets the source (or deletes its chat) the restore had nothing
// linking the source to the set-aside record. The record's evidence now leaves with it in the same step (set-aside.ts LEAVES_WITH_RECORD).
// Entry: as the cell above.
for (const n of [10, 1000]) for (const kind of ['source', 'chat']) sr07(`W10 restore after ${kind} forget, backup made after a press killed past moving a sourced record N=${n} keeps it out of the restored place and next backup`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; }, false, undefined, `{${KILL_AT}}`);
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'delete');
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status, 'setup: the press is accepted').toBe(200);
  await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the first delete commit' }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  expect([placeHolds(WORDS), rowsWhere('memory_records', "id='w-rec-bad'")], 'setup: the killed step moved the record').toEqual([true, 0]);
  unrelatedAside();
  const archive = join(dir, '..', `restore-killed-src-${kind}-${process.pid}-${n}.zip`);
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the next start shows the hold' }).toBeTruthy();
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the second press finishes').toBe('passed');
  const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`) : await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' });
  expect(removed.status).toBe(200);
  expect(placeHolds(WORDS), 'the live removal takes the record out of the place').toBe(false);
  await fixture!.stop();
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds(WORDS), 'the restored place cannot bring back the forgotten record').toBe(false);
  expect(await rebackupHolds(dir, archive, [WORDS, UNRELATED]), 'the next backup holds no forgotten record and keeps the unrelated row').toEqual([UNRELATED]);
  expect(placeHolds(UNRELATED), 'the unrelated row survives the restore').toBe(true);
}, 300_000);
// Pin (MAIN-RULING :28044 "including still-live children"): the same kill, and the moved record has a child still in messages.db. The owner forgets
// the source before any second press; the live Forget reaches the child through the evidence left in messages.db and the edge out of the moved
// record. Base: the child stays in messages.db and the live Forget cannot reach it (memory-revocation.ts affect skips the absent parent); the step
// now moves the child and its edge with the record (set-aside.ts withDescendants) and the Forget follows them in the place.
for (const n of [10, 1000]) sr07(`W10 live source forget after a press killed past moving a sourced record N=${n} still ends its child in messages.db`, async () => {
  await heldServer(n, 'assertion', 'INVALID_MEMORY_ASSERTION', undefined, false, addDerivedCopy, `{${KILL_AT}}`);
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'delete');
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status, 'setup: the press is accepted').toBe(200);
  await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the first delete commit' }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  expect(rowsWhere('memory_records', "id='w-rec-bad'"), 'setup: the killed step moved the record').toBe(0);
  expect(rowsWhere('memory_records', "id='w-rec-copy'") + place().filter(row => row.tbl === 'memory_records' && row.body.includes('w-rec-copy')).length, 'the child is in its table or the place at the kill').toBe(1);
  unrelatedAside();
  await fixture!.restart(); await proveOwner();
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' })).status).toBe(200);
  expect(placeHolds(WORDS), 'the live Forget takes the moved record out of the place').toBe(false);
  await expect.poll(() => rowsWhere('memory_records', "id='w-rec-copy' AND (state!='deleted' OR text LIKE '%tin whistles%')"), { timeout: 60_000, message: 'the live Forget ends the child still in messages.db' }).toBe(0);
  expect(placeHolds('tin whistles'), 'the live Forget leaves no copy of the child in the place').toBe(false);
  expect(placeHolds(UNRELATED), 'the unrelated row stays').toBe(true);
}, 300_000);
// Restore of the same split: a backup made at the kill dropped the orphan evidence and the orphan edge out of the moved record; the next start
// holds, a second press finishes, the owner forgets the source, and the restore must still end the child that was in messages.db.
for (const n of [10, 1000]) sr07(`W10 restore after source forget, backup made after a press killed past moving a sourced record with a live child N=${n} ends the child`, async () => {
  await heldServer(n, 'assertion', 'INVALID_MEMORY_ASSERTION', undefined, false, addDerivedCopy, `{${KILL_AT}}`);
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'delete');
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status, 'setup: the press is accepted').toBe(200);
  await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the first delete commit' }).toBe(true);
  await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  expect(rowsWhere('memory_records', "id='w-rec-bad'"), 'setup: the killed step moved the record').toBe(0);
  unrelatedAside();
  const archive = join(dir, '..', `restore-killed-child-${process.pid}-${n}.zip`);
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the next start shows the hold' }).toBeTruthy();
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the second press finishes').toBe('passed');
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' })).status).toBe(200);
  expect(placeHolds('tin whistles'), 'setup: the live Forget took the child out of the place').toBe(false);
  await fixture!.stop();
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(rowsWhere('memory_records', "id='w-rec-copy' AND (state!='deleted' OR text LIKE '%tin whistles%')"), 'the restore ends the child of the forgotten record').toBe(0);
  expect(placeHolds(WORDS), 'the restored place cannot bring back the forgotten record').toBe(false);
  expect(await rebackupHolds(dir, archive, [WORDS, 'tin whistles', UNRELATED]), 'the next backup keeps the unrelated row only').toEqual([UNRELATED]);
}, 300_000);

// ASTRA r39 pre-check High (privacy, MAIN-RULING :28044): the sourced earlier version is damaged and the owner's healthy edit of it (same id, the edge
// authority.ts writes) keeps its words. The press moved the parent with its evidence and left the edit in messages.db (the owner-correction
// exemption), so the live Forget could not reach it through the absent parent (memory-revocation.ts affect) and neither could a restore. The edit
// now leaves with its parent (set-aside.ts withDescendants). Entry: POST /api/memory/action set-aside-damaged, CLI backup and restore,
// POST /api/memory/action forget source, DELETE /api/bots/:id/tasks/:thread.
for (const n of [10, 1000]) for (const kind of ['source', 'chat']) sr07(`W10 ${kind} forget after a press set aside a damaged parent with a healthy owner edit N=${n} ends the edit live and on restore`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'parent-edit-assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; });
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the press finishes').toBe('passed');
  expect(rowsWhere('memory_records', "id='w-rec-two' AND version=1"), 'setup: the damaged parent is set aside').toBe(0);
  // DROP null pair (r39 NEXT 5): the healthy edit leaves with its parent and its words are kept (copied, or still in messages.db), never lost
  expect(rowsWhere('memory_records', "id='w-rec-two' AND version=2 AND text LIKE '%brass gongs%'") + (placeHolds('brass gongs') ? 1 : 0), 'the healthy owner edit is kept after the press').toBe(1);
  unrelatedAside();
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-parent-edit-${kind}-${process.pid}-${n}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`) : await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-two' });
  expect(removed.status).toBe(200);
  await expect.poll(() => rowsWhere('memory_records', "id='w-rec-two' AND (state!='deleted' OR text LIKE '%brass gongs%')") + (placeHolds('brass gongs') ? 1 : 0),
    { timeout: 60_000, message: 'the live removal ends the owner edit of the forgotten record, in messages.db and the place' }).toBe(0);
  expect(placeHolds(UNRELATED), 'the unrelated row stays').toBe(true);
  await fixture!.stop();
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(rowsWhere('memory_records', "id='w-rec-two' AND (state!='deleted' OR text LIKE '%brass gongs%')") + (placeHolds('brass gongs') ? 1 : 0), 'the restore does not bring the owner edit back').toBe(0);
  expect(await rebackupHolds(dir, archive, ['brass gongs', UNRELATED]), 'the next backup keeps the unrelated row only').toEqual([UNRELATED]);
}, 300_000);

// ASTRA r39 pass 2 High (privacy): the same damaged parent and healthy owner edit, and the owner deletes the chat before the press while the
// deletion is still pending. The edit leaves with its parent; it holds the deleted chat's words, so it must be withheld from the place as its parent
// is, not copied (set-aside.ts withheldFromPlace walks the edit's edge). RED on e9ef8bb71b (green on c6a52d3e62, where the edit stayed in
// messages.db). Entry: DELETE /api/bots/:id/tasks/:thread, POST /api/memory/action set-aside-damaged.
for (const n of [10, 1000]) sr07(`W17 pending chat deletion N=${n} withholds the owner edit that leaves with its damaged parent`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'parent-edit-assertion', 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; }, false, db => {
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<2048)
      INSERT INTO memory_sources SELECT 'before-'||i,'w-scope',?,'before-'||i,NULL,1,'fixture','message','owner','ok',NULL,'active' FROM seq`).run(ctx.chat);
  });
  expect((await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`)).status).toBe(200);
  expect(rowsWhere('memory_deny', "kind='thread'"), 'setup: the deletion is recorded').toBeGreaterThan(0);
  expect((await press()).status).toBe(200);
  expect(placeHolds('brass gongs'), 'the owner edit holding the deleted chat\'s words is not copied to the place').toBe(false);
  expect(placeHolds('pewter spoons'), 'nor is its parent').toBe(false);
}, 240_000);

// SOFT-DROP control (r40 NEXT 5): a line Forget ends the damaged parent's version alone (a per-version tombstone) while its source stays live. The
// owner's later edit leaves with its parent but nobody forgot it: its words are copied, not withheld (set-aside.ts withheldFromPlace soft hop).
// Entry: POST /api/memory/action set-aside-damaged on a booted server.
for (const n of [10, 1000]) sr07(`W17 line forget of the damaged parent version alone N=${n} keeps the owner edit that leaves with it`, async () => {
  await heldServer(n, 'parent-edit-assertion', 'INVALID_MEMORY_ASSERTION', undefined, false, db => {
    db.prepare("INSERT INTO memory_tombstones VALUES('w-tomb-two','record','w-rec-two',1,NULL,0,'forgotten-copy',?)").run(T);
  });
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the press finishes').toBe('passed');
  expect(rowsWhere('memory_records', "id='w-rec-two' AND version=1"), 'setup: the damaged parent is set aside').toBe(0);
  expect(rowsWhere('memory_records', "id='w-rec-two' AND version=2 AND text LIKE '%brass gongs%'") + (placeHolds('brass gongs') ? 1 : 0), 'the owner edit the line Forget never ended keeps its words').toBe(1);
}, 240_000);

// FABLE :28606 note 1: a correction under another id (supersedes_id and its edge) is healthy and its parent is damaged, so the correction leaves with
// the parent (withDescendants) across the soft hop. The owner has forgotten the parent (forget.ts: the 'owner-forget' tombstone, every version, in
// the Forget's own commit) and its paged job has not yet ended the correction: the press must not copy the correction's words into the place.
// A version ended alone ('forgotten-copy', the control) still keeps them. Entry: POST /api/memory/action set-aside-damaged on a booted server.
for (const n of [10, 1000]) for (const reason of ['owner-forget', 'forgotten-copy'] as const) sr07(`W17 ${reason === 'owner-forget' ? 'owner forget of the damaged parent before its job ends the correction' : 'line forget of the damaged parent version alone'} N=${n} ${reason === 'owner-forget' ? 'withholds' : 'keeps'} the correction under another id`, async () => {
  await heldServer(n, 'parent-correction-assertion', 'INVALID_MEMORY_ASSERTION', undefined, false, db => {
    db.prepare("INSERT INTO memory_tombstones VALUES('w-tomb-par','record','w-rec-par',?,NULL,0,?,?)").run(reason === 'owner-forget' ? null : 1, reason, T);
  });
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the press finishes').toBe('passed');
  expect(rowsWhere('memory_records', "id='w-rec-par'"), 'setup: the damaged parent is set aside').toBe(0);
  const kept = rowsWhere('memory_records', "id='w-rec-fix' AND text LIKE '%zinc lamps%'") + (placeHolds('zinc lamps') ? 1 : 0);
  if (reason === 'owner-forget') expect(placeHolds('zinc lamps'), 'the correction of the forgotten parent is not copied into the place').toBe(false);
  else expect(kept, 'the correction the line Forget never ended keeps its words').toBe(1);
}, 240_000);

// ASTRA :28610 / MAIN-RULING :28613 (High, privacy): a bot deletion reaches a record promoted into the bot's scope (no evidence of its own,
// settings.ts promote), the owner's edit of it and every copy made from it in another scope, in the place and through what messages.db still
// derives. Real routes: the record is promoted, edited and copied on, then damaged; the press; DELETE /api/bots/:id; then backup, restore and the
// next backup. 'aside': the damaged promoted record moves with its edit and copies (the place alone links them, set-aside.ts HANDS_ON id). 'split':
// only the last copy is damaged and moves with its edge, the promoted record and the copy between stay in messages.db (capture.ts bot records and
// withDerivedIn). An unrelated row survives everything.
const DRUMS = 'cobalt drums';
for (const n of [10, 1000]) for (const loc of ['aside', 'split'] as const) sr07(`W12 bot delete, promoted record without evidence, ${loc === 'aside' ? 'family set aside' : 'copy set aside, chain live'} N=${n}: no copy's words stay in the place, the restore or the next backup`, async () => {
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  const ctx = await realBotChat();
  await fixture.stop();
  writeFixture(n, 'none', ctx.chat);
  { const db = new DatabaseSync(file()); try {
    db.prepare("INSERT OR IGNORE INTO memory_scopes VALUES('w-scope-bot','bot',?,'[]',0)").run(ctx.bot.id);
    db.prepare("INSERT INTO memory_scopes VALUES('w-scope-far','team','w-team-far','[]',0)").run();
  } finally { db.close(); } }
  await fixture.restart(); await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'setup: the pass ends' }).toBe(true);
  const botScope = (() => { const db = new DatabaseSync(file(), { readOnly: true }); try { return String(db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=? ORDER BY id='w-scope-bot' DESC LIMIT 1").get(ctx.bot.id)!.id); } finally { db.close(); } })();
  const workspace = (() => { const db = new DatabaseSync(file(), { readOnly: true }); try { return String(db.prepare("SELECT id FROM memory_scopes WHERE kind='workspace' ORDER BY rowid LIMIT 1").get()!.id); } finally { db.close(); } })();
  const act = async (body: Record<string, unknown>) => { const r = await api('POST', '/api/memory/action', body); expect(r.status, `setup: ${body.action} (${JSON.stringify(r.body)?.slice(0, 300)})`).toBe(200); return r.body.record as { id: string; version: number }; };
  const promoted = await act({ action: 'promote', id: 'w-rec-0', version: 1, scopeId: botScope });
  const edited = await act({ action: 'correct', id: promoted.id, version: promoted.version, text: `A promoted line about ${DRUMS}.` });
  const near = await act({ action: 'promote', id: edited.id, version: edited.version, scopeId: workspace });
  const far = await act({ action: 'promote', id: near.id, version: near.version, scopeId: 'w-scope-far' });
  const ids = [promoted.id, near.id, far.id];
  expect(rowsWhere('memory_evidence', `record_id='${promoted.id}'`), 'setup: the promoted record has no evidence').toBe(0);
  await fixture.stop();
  { const db = new DatabaseSync(file()); try {
    db.exec(INTEGRITY_PASS_SCHEMA);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result,repaired) VALUES(1,'output-index',NULL,0,1000,?,NULL,NULL,0)").run(Date.now());
    validateMemorySchema(db, { incrementalShapes: true, references: false });
    if (loc === 'aside') db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id=? AND version=1").run(promoted.id);
    else db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id=?").run(far.id);
  } finally { db.close(); } }
  await fixture.restart(); await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the real pass holds on the damaged record' }).toBe('INVALID_MEMORY_ASSERTION');
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'setup: the press finishes').toBe('passed');
  expect(placeHolds(DRUMS), 'setup: the press set the copied words aside').toBe(true);
  if (loc === 'split') expect(rowsWhere('memory_records', `id IN ('${promoted.id}','${near.id}')`), 'setup: the promoted record and the copy between stay in messages.db').toBeGreaterThan(0);
  else expect(rowsWhere('memory_records', `id IN ('${ids.join("','")}')`), 'setup: the family left messages.db').toBe(0);
  unrelatedAside();
  const removed = await api('DELETE', `/api/bots/${ctx.bot.id}`);
  expect(removed.status, `the bot deletion is answered (${JSON.stringify(removed.body)?.slice(0, 300)})`).toBe(200);
  expect(place().filter(row => row.body.includes(DRUMS) || ids.some(id => row.body.includes(id))).map(row => row.tbl), 'the bot deletion takes the promoted record and its copies out of the place').toEqual([]);
  expect(placeHolds(DRUMS), 'the copied words are not in the place file').toBe(false);
  expect(placeHolds(UNRELATED), 'the unrelated row stays').toBe(true);
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `bot-promoted-${loc}-${process.pid}-${n}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds(DRUMS), 'the restored place holds no copied words').toBe(false);
  expect(placeHolds(UNRELATED), 'the restored place keeps the unrelated row').toBe(true);
  expect(await rebackupHolds(dir, archive, [DRUMS, UNRELATED]), 'the next backup keeps the unrelated row only').toEqual([UNRELATED]);
}, 300_000);

// arb-sr07-r2 case 3 (pin): a correction under another id (supersedes_id and an edge, consolidate.ts:784-785, routes.ts:415-417) is set aside with its
// edge; the owner forgets the parent's source. Live drops it through the edge (HANDS_ON); the restore does too.
for (const n of [10, 1000]) sr07(`W10 restore after source forget, damage on a different-id correction only N=${n} keeps the correction out of the restored place and next backup`, async () => {
  await heldServer(n, 'correction-assertion', 'INVALID_MEMORY_ASSERTION');
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-fix')).map(row => row.tbl), 'setup: the correction and its edge are set aside').toEqual(expect.arrayContaining(['memory_derivations', 'memory_records']));
  unrelatedAside();
  const { dir, archive, sha256 } = await backupThenRemove(`fix-${n}`, () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-par' }), ['zinc lamps']);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds('zinc lamps'), 'the restored place cannot bring back the forgotten correction').toBe(false);
  expect(await rebackupHolds(dir, archive, ['zinc lamps', UNRELATED]), 'the next backup holds no forgotten correction and keeps the unrelated row').toEqual([UNRELATED]);
  expect(placeHolds(UNRELATED), 'the unrelated row survives the restore').toBe(true);
}, 300_000);

// ASTRA :28698 / MAIN-RULING :28717 (High, privacy): a project copy brought in from a message (own source, no derivation edge; addBroughtInCopy) is
// set aside by the press; a backup is taken; the owner forgets the message's source (POST /api/memory/action forget source); that earlier backup is
// restored and the next backup taken. The copy's words stay out of the live place, the restored place and the next backup; an unrelated row stays.
// The copy is brought in by fixture rows of bring-in.ts's shape: the bring-in route needs a running bot turn in a project (as forgetheadings-c W15d).
for (const n of [10, 1000]) sr07(`W10 restore after source forget, a bring-in copy of the message set aside N=${n} keeps the copy out of the restored place and next backup`, async () => {
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', undefined, false, addBroughtInCopy);
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-brought')).map(row => row.tbl), 'setup: the copy is set aside').toEqual(expect.arrayContaining(['memory_evidence', 'memory_records']));
  unrelatedAside();
  const { dir, archive, sha256 } = await backupThenRemove(`brought-${n}`, () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-bad' }), ['saffron lanterns']);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds('saffron lanterns'), 'the restored place cannot bring back the forgotten copy').toBe(false);
  expect(await rebackupHolds(dir, archive, ['saffron lanterns', UNRELATED]), 'the next backup holds no forgotten copy and keeps the unrelated row').toEqual([UNRELATED]);
  expect(placeHolds(UNRELATED), 'the unrelated row survives the restore').toBe(true);
}, 300_000);

// Interrupted split (ASTRA r43 pre-check, MAIN-RULING :28717): the bring-in copy of message w-msg-1 stays live and whole in messages.db; only its
// promoted descendant (a derivation edge from the copy, no evidence of its own, settings.ts promote) is damaged and set aside with its edge. Forgetting
// the message's source reaches it only through the live copy (set-aside.ts withDerivedIn: origin -> copy source -> copy record -> child), live and in
// the restore of a backup taken before the forget.
function addBroughtInSplit(db: DatabaseSync) {
  const payload = JSON.stringify({ text: 'A brought-in copy about umber kites.', kind: 'bring-in', speaker: 'owner', outcome: 'recorded', occurredAt: T, actorId: 'owner', broughtFrom: { sources: [{ id: 'w-src-1', revision: 1 }] } });
  db.prepare("INSERT INTO memory_sources VALUES('bring-in:w-room:w10s','w-scope','w-thread','w-msg-1',NULL,1,'w-hsplit','bring-in','owner','recorded',NULL,'active')").run();
  db.prepare("INSERT INTO memory_source_versions VALUES('bring-in:w-room:w10s',1,'w-hsplit',?,?)").run(payload, T);
  const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','fact',?,'assistant-inference','active',0,?,NULL,NULL,?)");
  const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
  record.run('w-rec-brought-live', 'A brought-in copy about umber kites.', T, T); details.run('w-rec-brought-live');
  db.prepare("INSERT INTO memory_evidence VALUES('w-rec-brought-live',1,'bring-in:w-room:w10s',1,0,4)").run();
  record.run('w-rec-brought-kid', 'A promoted line about umber lanterns.', T, T); details.run('w-rec-brought-kid');
  db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w-rec-brought-live',1,'w-rec-brought-kid',1)").run();
  expect(db.prepare("SELECT count(*) AS c FROM memory_source_origins WHERE origin_id='w-src-1' AND bring_in_id='bring-in:w-room:w10s'").get()!.c, 'setup: the schema trigger links the copy to the message').toBe(1);
  try { validateMemorySchema(db, { incrementalShapes: true, references: false }); } catch (error) { throw new Error(`setup: the shape marks cover the copy: ${(error as Error).message}`); }
  db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-brought-kid'").run();
}
for (const n of [10, 1000]) sr07(`W10 restore after source forget, a bring-in copy live and only its promoted child set aside N=${n} keeps the child out of the place, the restored place and next backup`, async () => {
  await heldServer(n, 'none', 'INVALID_MEMORY_ASSERTION', undefined, false, addBroughtInSplit);
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-brought-kid')).map(row => row.tbl), 'setup: the child is set aside').toEqual(expect.arrayContaining(['memory_records']));
  expect(rowsWhere('memory_records', "id='w-rec-brought-live'"), 'setup: the copy stays live in messages.db').toBe(1);
  unrelatedAside();
  const { dir, archive, sha256 } = await backupThenRemove(`brought-split-${n}`, () => api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w-src-1' }), ['umber lanterns']);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds('umber lanterns'), 'the restored place cannot bring back the forgotten copy\'s child').toBe(false);
  expect(await rebackupHolds(dir, archive, ['umber lanterns', UNRELATED]), 'the next backup holds no forgotten child and keeps the unrelated row').toEqual([UNRELATED]);
  expect(placeHolds(UNRELATED), 'the unrelated row survives the restore').toBe(true);
}, 300_000);

// arb-sr07-r2 case 4 (control): a version-only 'forgotten-copy' ledger row (a line Forget) ends the parent version alone. Its copy under another id, set
// aside with its edge, is not forgotten: the ledger keeps it (restore.ts per-version end) and the restored place and next backup keep its words.
for (const n of [10, 1000]) sr07(`W10 restore ending a parent version alone N=${n} keeps its set-aside copy under another id`, async () => {
  await heldServer(n, 'kid-assertion', 'INVALID_MEMORY_ASSERTION');
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(place().filter(row => row.body.includes('w-rec-kid')).map(row => row.tbl), 'setup: the copy and its edge are set aside').toEqual(expect.arrayContaining(['memory_derivations', 'memory_records']));
  unrelatedAside();
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-kid-${process.pid}-${n}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  { const live = new DatabaseSync(file()); try { live.prepare("INSERT INTO memory_tombstones VALUES('w-tomb-old','record','w-rec-old',1,NULL,0,'forgotten-copy',?)").run(T); } finally { live.close(); } }
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(rowsWhere('memory_records', "id='w-rec-old' AND version=1 AND state='deleted'"), 'setup: the restore ended the parent version').toBe(1);
  expect(placeHolds('silver flutes'), 'the copy the owner never forgot stays in the restored place').toBe(true);
  expect(await rebackupHolds(dir, archive, ['silver flutes', UNRELATED]), 'the next backup keeps the copy and the unrelated row').toEqual(['silver flutes', UNRELATED]);
}, 300_000);

for (const n of [10, 1000]) sr07(`W17 pending chat deletion N=${n} also withholds a derived copy with no direct evidence`, async () => {
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => ({ thread: 'w-thread-gone' }), false, db => {
    addDerivedCopy(db);
    db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('thread','w-thread-gone',0,?)").run(T);
  });
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(rowsWhere('memory_records', "id='w-rec-0' AND state='active' AND text LIKE '%copper kettles%'")).toBe(1);
  expect(placeHolds('tin whistles'), 'a derived copy of deleted chat text must not reach the place').toBe(false);
  expect(rowsWhere('memory_records', "id='w-rec-copy'")).toBe(0);
}, 240_000);

sr07('W17 restart after removing the refused parent keeps a deleted chat out of later copies', async () => {
  const kill = KILL_AT.replace('DELETE FROM "memory_', 'DELETE FROM "memory_records"');
  await heldServer(10, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => ({ thread: 'w-thread-gone' }), false, db => {
    addDerivedCopy(db);
    db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('thread','w-thread-gone',0,?)").run(T);
  }, kill);
  const dir = fixture!.info.dataDir;
  writeFileSync(join(dir, 'kill-at'), 'delete');
  const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
  if (first) expect(first.status).toBe(200);
  // the kill or the end of the run, whichever comes first: a press that moves nothing ends held and never reaches the delete (ASTRA r39 pass 3)
  await expect.poll(() => existsSync(join(dir, 'killed-delete')) || passRow().finished_at !== null, { timeout: 60_000 }).toBe(true);
  expect(existsSync(join(dir, 'killed-delete')), 'the refused parent leaves with its family (killed after its delete commits)').toBe(true);
  await expect.poll(() => fixture!.child.signalCode !== null, { timeout: 30_000 }).toBe(true);
  expect(rowsWhere('memory_records', "id='w-rec-bad'")).toBe(0);
  // the copy leaves with its refused parent in the killed step (withDescendants, MAIN-RULING :28044), withheld: it is not left behind for the next start
  expect(rowsWhere('memory_records', "id='w-rec-copy'"), 'the derived copy left in the same step as its parent').toBe(0);
  expect(placeHolds('tin whistles'), 'the killed step withheld the copy').toBe(false);
  await fixture!.restart(); await proveOwner();
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect(placeHolds('tin whistles'), 'a restart cannot lose the parent refusal').toBe(false);
  expect(rowsWhere('memory_records', "id='w-rec-copy'")).toBe(0);
}, 240_000);

// :27424 / Astra on 75329c94d7: the live forget removes place text that holds the phrase anywhere (memcore/door.ts cleanPlaceForForget, includes),
// so a restore must too: the whole phrase, a prefix of its last word and a cut inside its first word.
for (const [shape, phrase] of [['', WORDS], ['substring ', WORDS.slice(0, -1)], ['inside-word ', WORDS.slice(1)]] as const) for (const n of [10, 1000]) sr07(`W10 ${shape}words forgotten after backup N=${n} stay out of the restored place and next backup`, async () => {
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
    const { bot, chat } = await realBotChat();
    return { thread: chat, botOwner: bot.id };
  }, true);
  expect((await press()).status).toBe(200);
  expect(placeHolds(WORDS)).toBe(true);
  const other = new DatabaseSync(placeFile());
  try { other.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_REFERENCE','memory_records',999991,?)").run(JSON.stringify({ id: 'w-rec-other', text: 'Separate fixture fact.' })); }
  finally { other.close(); }
  const dir = fixture!.info.dataDir;
  const archive = join(dir, '..', `restore-words-${process.pid}-${n}-${shape.trim() || "whole"}.zip`);
  await fixture!.stop();
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  await fixture!.restart(); await proveOwner();
  expect((await api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-w10-core` })).status).toBe(200);
  expect(placeHolds(WORDS)).toBe(false);
  expect(rowsWhere('forgotten_phrases', '1')).toBeGreaterThan(0);
  await fixture!.stop();
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  expect(placeHolds(WORDS), 'first restore').toBe(false);
  const review = await installationRecoveryCommand(['review', '--data-dir', dir]) as { reviewHash: string };
  await installationRecoveryCommand(['activate', '--data-dir', dir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive + '.again.zip']);
  const { inspectInstallationArchive } = await import('./installation-archive.ts');
  const next = await inspectInstallationArchive(archive + '.again.zip', join(dir, '..'));
  try {
    const bytes = readFileSync(join(next.directory, 'state', PLACE));
    expect(bytes.includes(Buffer.from('Separate fixture fact.'))).toBe(true);
    expect(bytes.includes(Buffer.from(WORDS)), 'a fresh backup cannot republish the forgotten phrase').toBe(false);
  } finally { rmSync(next.directory, { recursive: true, force: true }); }
  expect(placeHolds(WORDS)).toBe(false);
  expect(rowsWhere('forgotten_phrases', '1'), 'a second restore must still know the phrase digests').toBeGreaterThan(0);
}, 300_000);

for (const n of [10, 1000]) sr07(`W17 owner deletes the held chat before recovery N=${n}`, async () => {
  let ctx!: Awaited<ReturnType<typeof realBotChat>>;
  await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', async () => {
    ctx = await realBotChat();
    return { thread: ctx.chat };
  }, false, db => {
    addDerivedCopy(db);
    // Keep the deleted chat's cleanup pending beyond the inline revocation page.
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<2048)
      INSERT INTO memory_sources SELECT 'before-'||i,'w-scope',?,'before-'||i,NULL,1,'fixture','message','owner','ok',NULL,'active' FROM seq`).run(ctx.chat);
  });
  expect((await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`)).status).toBe(200);
  expect(rowsWhere('memory_deny', "kind='thread'")).toBeGreaterThan(0);
  expect(rowsWhere('memory_records', "id='w-rec-copy' AND text LIKE '%tin whistles%'")).toBe(1);
  expect((await press()).status).toBe(200);
  expect(passRow().result).toBe('passed');
  expect([placeHolds(WORDS), placeHolds('tin whistles')], 'pending delete covers the child').toEqual([false, false]);
  expect(rowsWhere('memory_records', "id='w-rec-copy'")).toBe(0);
  expect(rowsWhere('memory_records', "id='w-rec-0' AND state='active' AND text LIKE '%copper kettles%'")).toBe(1);
}, 240_000);

// ASTRA r39 pass 3, MAIN-RULING :28177: a record leaves with its family (evidence, details, every edge out and its child) in one step. A family larger
// than the step's timed limit (64 rows on a first step, integrity-pass.ts) moved nothing at 3f239cd334..a05e2f801b and the press held for good. It moves
// whole within the hard limit SET_ASIDE_STEP_MAX, also when the step is killed after its delete commits and the press is made again after a restart.
// Control: a family over the hard limit moves nothing and the plain hold stays (bounded work, nothing deleted).
function addCopies(db: DatabaseSync, k: number) {
  db.prepare("INSERT INTO memory_scopes VALUES('w-scope-copy','conversation','w-owner-copy','[]',0)").run();
  db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO memory_records SELECT 'w-rec-copy-'||i,1,'w-scope-copy','fact','A fixture copy about pewter bells.','owner-statement','active',0,?,NULL,NULL,? FROM seq`).run(k, T, T);
  db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) SELECT 'w-rec-bad',1,'w-rec-copy-'||i,1 FROM seq`).run(k);
}
const copiesAside = () => place().filter(row => row.tbl === 'memory_records' && row.body.includes('pewter bells')).length;
for (const [n, k, run] of [[10, 40, 'plain'], [1000, 40, 'plain'], [10, 300, 'plain'], [10, 40, 'killed'], [10, 1100, 'over the hard limit']] as const) sr07(`W17 family larger than the step limit N=${n} copies=${k} ${run}`, async () => {
  // the first step moves the bad source version alone; the record then refused (INVALID_MEMORY_REFERENCE) leaves with its family in a later step,
  // under a limit sized from the first step's measured cost. The kill is armed on that family's delete (memory_records).
  const kill = KILL_AT.replace('DELETE FROM "memory_', 'DELETE FROM "memory_records"');
  const before = await heldServer(n, 'shape', 'INVALID_MEMORY_JSON_SHAPE', undefined, false, db => addCopies(db, k), run === 'killed' ? `{${kill}}` : undefined);
  if (run === 'over the hard limit') {
    expect((await press()).status).toBe(200);
    expect(passRow().result, 'a family over the hard limit keeps the plain hold').toBe('held:INVALID_MEMORY_REFERENCE');
    expect([rowsWhere('memory_records', "id='w-rec-bad'"), rowsWhere('memory_evidence', "record_id='w-rec-bad'"), rowsWhere('memory_derivations', "parent_id='w-rec-bad'")], 'the family stays whole in its tables').toEqual([1, 1, k]);
    expect(rowsWhere('memory_records', "id LIKE 'w-rec-copy-%'"), 'no copy left its table').toBe(k);
    expect(copiesAside(), 'no copy reached the place').toBe(0);
    return;
  }
  if (run === 'killed') {
    const dir = fixture!.info.dataDir;
    writeFileSync(join(dir, 'kill-at'), 'delete');
    await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
    await expect.poll(() => existsSync(join(dir, 'killed-delete')) || passRow().finished_at !== null, { timeout: 60_000 }).toBe(true);
    expect(existsSync(join(dir, 'killed-delete')), 'the first step moves the family (killed after its delete commits)').toBe(true);
    await expect.poll(() => fixture!.child.signalCode !== null, { timeout: 30_000 }).toBe(true);
    expect([rowsWhere('memory_records', "id='w-rec-bad'"), rowsWhere('memory_records', "id LIKE 'w-rec-copy-%'"), copiesAside()], 'the whole family left in the killed step').toEqual([0, 0, k]);
    await fixture!.restart(); await proveOwner();
  }
  expect((await press()).status).toBe(200);
  expect(passRow().result, 'the family moves within the hard limit and the press ends').toBe('passed');
  expect(rowsWhere('memory_records', "id LIKE 'w-rec-copy-%'"), 'every copy left with its parent').toBe(0);
  expect(copiesAside(), 'every copy is in the place exactly once').toBe(k);
  expect(rowsWhere('memory_derivations', "parent_id='w-rec-bad'"), 'no orphan edge is left').toBe(0);
  equation(before);
  expect(rowsWhere('memory_records', "id='w-rec-0' AND state='active' AND text LIKE '%copper kettles%'"), 'the healthy records stay').toBe(1);
}, 300_000);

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

// H215 interrupted Set aside (ASTRA :29218, MAIN-RULING :29260/:30682). The press is SIGKILLed (KILL_AT) right after its first step's DELETE commits,
// the step that moves the damaged record. A backup is made then; the next start shows the hold, a second press finishes, the owner forgets the
// source (or deletes its chat) and the backup is restored. On 1bfdeafc3f the step moved the record alone and left its incoming derivation edge
// ('copy') or its evidence ('sourced') in messages.db; the backup dropped that orphan (installation-database-snapshot.ts setAsideUnprovenMemoryRows)
// and the restore's cleanup (restore.ts mergeDestinationMemoryDeletions) had nothing linking the set-aside record to the forgotten source, so the
// restored place and the next backup kept its words. The edge and the evidence now leave with their record (set-aside.ts LEAVES_WITH_RECORD).
// Entry: POST /api/memory/action set-aside-damaged with the kill in the server process, CLI backup and restore, POST /api/memory/action forget
// source, DELETE /api/bots/:id/tasks/:thread. An unrelated place row must survive.
const INTERRUPTED = [
  { name: 'copy', bad: 'copy-assertion', record: 'w-rec-copy', source: 'w-src-par', words: 'tin whistles' },
  { name: 'sourced', bad: 'assertion', record: 'w-rec-bad', source: 'w-src-bad', words: WORDS },
] as const;
for (const cell of INTERRUPTED) for (const n of [10, 1000]) for (const kind of ['source', 'chat'] as const) {
  sr07(`W10 interrupted ${cell.name} ${kind} N=${n}: a press killed past its first delete, backup, ${kind === 'chat' ? 'chat delete' : 'source Forget'}, restore and rebackup keep the words out`, async () => {
    let ctx!: Awaited<ReturnType<typeof realBotChat>>;
    await heldServer(n, cell.bad, 'INVALID_MEMORY_ASSERTION', async () => { ctx = await realBotChat(); return { thread: ctx.chat }; }, false, undefined, KILL_AT);
    const dir = fixture!.info.dataDir;
    writeFileSync(join(dir, 'kill-at'), 'delete');
    const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
    if (first) expect(first.status, 'setup: the press is accepted').toBe(200);
    await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the first delete commit' }).toBe(true);
    await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
    expect([placeHolds(cell.words), rowsWhere('memory_records', `id='${cell.record}'`)], 'setup: the killed step moved the record').toEqual([true, 0]);
    unrelatedAside();
    const archive = join(dir, '..', `interrupted-${cell.name}-${kind}-${process.pid}-${n}.zip`);
    const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
    await fixture!.restart(); await proveOwner();
    await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the next start shows the hold' }).toBeTruthy();
    expect((await press()).status).toBe(200);
    expect(passRow().result, 'setup: the second press finishes').toBe('passed');
    const removed = kind === 'chat' ? await api('DELETE', `/api/bots/${ctx.bot.id}/tasks/${ctx.chat}`) : await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: cell.source });
    expect(removed.status, 'setup: the owner removal is answered').toBe(200);
    expect(placeHolds(cell.words), 'the live removal takes the words out of the place').toBe(false);
    await fixture!.stop();
    await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
    expect([placeHolds(cell.words), placeHolds(UNRELATED), await rebackupHolds(dir, archive, [cell.words, UNRELATED])],
      'the restored place and the next backup hold no forgotten words and keep the unrelated row').toEqual([false, true, [UNRELATED]]);
  }, 300_000);
}

// H215 membership sibling (MAIN-RULING :30712 on :30709, Opus self-review High). The damaged record is an older version of a checkpoint family; its
// membership row is the only row naming the family, and it has no reference the walk or the backup checks. The press is SIGKILLed right after its
// first step's DELETE commits (the step that moves the record), or ('completed') runs to its end. On 719c993e17 the step moved the record and left the
// membership in messages.db; the backup kept it, the restore brought it back, and the owner's Forget of the family (forget.ts family arm) forgot each
// member by id, found the moved version gone and refused (MEMORY_NOT_FOUND, forget.ts:115): the family's current checkpoint kept its words in
// messages.db and in the next backup. The membership now leaves with its record (set-aside.ts LEAVES_WITH_RECORD) and the family Forget's place clean (keyed by the family
// id) reaches it there. Entry: POST /api/memory/action set-aside-damaged (the kill in the server process), CLI backup, restore, review and activate,
// POST /api/memory/action forget record (the family head), CLI backup. An unrelated place row must survive.
// 'forget-first' (ASTRA q1026-t13ports 8eeb7d6d51): the family Forget runs live and the archive made before it is restored. Its tombstones name only
// the live members; the restore's place cleanup (restore.ts mergeDestinationMemoryDeletions) now also keys the families the destination forgot, so the
// restored place's membership row hands its older version on and the restored place and the next backup do not hold it.
// 'backup-first' (ASTRA q1026-t13ports 9bb2f8fd71 pass 2, MAIN-RULING :30758): the archive is made BEFORE the press, while the older version is still live
// in messages.db with its membership; the press moves both to the place and the live family Forget tombstoned only the live members, so the restore
// (review, activate) of that archive brought the older version back live and into the next backup. The family Forget now reads the family's membership
// in the place before its cleanup and tombstones each place-only member in its own commit (forget.ts family arm, set-aside.ts setAsideFamilyMembers).
for (const order of ['restore-first', 'forget-first', 'backup-first'] as const) for (const cut of ['killed', 'completed'] as const) for (const n of [10, 1000]) sr07(`W10 interrupted membership ${order} ${cut} N=${n}: a press ${cut === 'killed' ? 'killed past its first delete' : 'run to its end'}, backup, ${order === 'forget-first' ? 'family Forget, restore' : 'restore, family Forget'} and rebackup keep the older version out`, async () => {
  const words = 'amber kites', current = 'saffron gates';
  const family = (db: DatabaseSync) => {
    db.exec('BEGIN IMMEDIATE');
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','checkpoint',?,'owner-statement','active',0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    record.run('w-rec-fam-old', 'An older checkpoint about amber kites.', T, T); details.run('w-rec-fam-old');
    record.run('w-rec-fam-head', 'The current checkpoint about saffron gates.', T, T); details.run('w-rec-fam-head');
    db.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,record_id,record_version,state) VALUES('w-fam','w-scope','w-thread',1,'w-rec-fam-head',1,'active')").run();
    db.prepare("INSERT INTO memory_checkpoint_members(family_id,sequence,record_id,record_version,handles) VALUES('w-fam',0,'w-rec-fam-old',1,'[]'),('w-fam',1,'w-rec-fam-head',1,'[]')").run();
    db.exec('COMMIT');
    validateMemorySchema(db, { incrementalShapes: true, references: false });
  };
  const damage = (db: DatabaseSync) => { db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-fam-old'").run(); };
  const withDb = (step: (db: DatabaseSync) => void) => { const db = new DatabaseSync(file()); try { step(db); } finally { db.close(); } };
  let early = '', earlySha = '';
  if (order === 'backup-first') {
    // The archive before the press is made while every row still passes its proof (a backup made while the pass holds leaves memory out of its copy,
    // installation-database-snapshot.ts memoryAside/memoryLeftOut), e.g. before the upgrade whose proof refuses the older version: it holds that version
    // live with its membership, and a place an earlier press left with an unrelated row. The row is then damaged and the server started on it.
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: KILL_AT });
    await proveOwner();
    await fixture.stop();
    writeFixture(n, 'none');
    withDb(family);
    earlierPlace(); unrelatedAside();
    expect(rowsWhere('memory_records', `id='w-rec-fam-old' AND state<>'deleted' AND text LIKE '%${words}%'`), 'setup: the archive is made while the older version is live').toBe(1);
    early = join(fixture.info.dataDir, '..', `interrupted-member-${order}-${cut}-${process.pid}-${n}.pre.zip`);
    ({ sha256: earlySha } = await installationRecoveryCommand(['backup', '--data-dir', fixture.info.dataDir, '--output', early]) as { sha256: string });
    expect(await archiveRecordsHold(early, [words, 'copper kettles']), 'setup: the archive holds the older version and the unrelated records live').toEqual([words, 'copper kettles']);
    withDb(damage);
    await fixture.restart(); await proveOwner();
    await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the real pass holds on the older version' }).toBe('INVALID_MEMORY_ASSERTION');
  } else await heldServer(n, 'none', 'INVALID_MEMORY_ASSERTION', undefined, false, db => { family(db); damage(db); }, KILL_AT);
  const dir = fixture!.info.dataDir;
  if (cut === 'killed') {
    writeFileSync(join(dir, 'kill-at'), 'delete');
    const first = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' }).catch(() => null);
    if (first) expect(first.status, 'setup: the press is accepted').toBe(200);
    await expect.poll(() => existsSync(join(dir, 'killed-delete')), { timeout: 60_000, message: 'setup: the server was killed after the first delete commit' }).toBe(true);
    await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
  } else {
    expect((await press()).status, 'setup: the press is accepted').toBe(200);
    expect(passRow().result, 'setup: the press ran to passed').toBe('passed');
    await fixture!.stop();
  }
  expect([placeHolds(words), rowsWhere('memory_records', "id='w-rec-fam-old'"), rowsWhere('memory_records', `id='w-rec-fam-head' AND text LIKE '%${current}%'`)], 'setup: the step moved the older version, the head stays').toEqual([true, 0, 1]);
  if (order === 'backup-first') {
    await fixture!.restart(); await proveOwner();
    const removed = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-fam-head' });
    expect(removed.status, `setup: the family Forget is answered (${JSON.stringify(removed.body)})`).toBe(200);
    expect(placeHolds(words), 'setup: the live family Forget takes the older version out of the place').toBe(false);
    await fixture!.stop();
    const launcher = readdirSync(dir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dir, name))] as const);
    await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', early, '--sha256', earlySha]);
    const review = await installationRecoveryCommand(['review', '--data-dir', dir]) as { reviewHash: string };
    await installationRecoveryCommand(['activate', '--data-dir', dir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
    for (const [name, bytes] of launcher) writeFileSync(join(dir, name), bytes);
    const live = rowsWhere('memory_records', `state<>'deleted' AND (text LIKE '%${words}%' OR text LIKE '%${current}%')`);
    const again = await rebackupHolds(dir, early, [words, UNRELATED]), kept = await archiveRecordsHold(early + '.again.zip', [current, words, 'copper kettles']);
    expect([live, rowsWhere('memory_records', `text LIKE '%${words}%'`), placeHolds(words), placeHolds(UNRELATED), again, kept],
      'the restore (review, activate) of the archive made before the press, after the family Forget, keeps the family out of messages.db, the place and the next backup, unrelated rows stay').toEqual([0, 0, false, true, [UNRELATED], ['copper kettles']]);
    return;
  }
  unrelatedAside();
  const archive = join(dir, '..', `interrupted-member-${order}-${cut}-${process.pid}-${n}.zip`);
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  if (order === 'forget-first') {
    await fixture!.restart(); await proveOwner();
    const removed = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-fam-head' });
    await fixture!.stop();
    await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
    expect([removed.status, placeHolds(words), placeHolds(UNRELATED), await rebackupHolds(dir, archive, [words, UNRELATED])],
      `the family Forget is answered, and the restore of the archive made before it and the next backup keep the older version out of the place, the unrelated row stays (${JSON.stringify(removed.body)})`).toEqual([200, false, true, [UNRELATED]]);
    return;
  }
  const launcher = readdirSync(dir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dir, name))] as const);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
  const review = await installationRecoveryCommand(['review', '--data-dir', dir]) as { reviewHash: string };
  await installationRecoveryCommand(['activate', '--data-dir', dir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  for (const [name, bytes] of launcher) writeFileSync(join(dir, name), bytes);
  const members = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return db.prepare('SELECT record_id FROM memory_checkpoint_members ORDER BY sequence').all().map(row => String(row.record_id)); } finally { db.close(); } };
  const restored = members();
  await fixture!.restart(); await proveOwner();
  const removed = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-fam-head' });
  await fixture!.stop();
  const live = rowsWhere('memory_records', `text LIKE '%${current}%'`);
  const again = await rebackupHolds(dir, archive, [words, UNRELATED]), kept = await archiveRecordsHold(archive + '.again.zip', [current, words, 'copper kettles']);
  expect([removed.status, live, placeHolds(words), placeHolds(UNRELATED), again, kept],
    `the family Forget after the restore is answered, the family's words leave messages.db, the place and the next backup, unrelated rows stay (${JSON.stringify({ answer: removed.body, restoredMembers: restored })})`).toEqual([200, 0, false, true, [UNRELATED], ['copper kettles']]);
}, 300_000);

// W10 interrupted forget (ASTRA q1026-t13ports 9116f6aacb pass 1, MAIN-RULING :30803): the family Forget cleans the separate place and commits it before
// its own messages.db commit writes the tombstones of the family's place-only members. Killed between the two (KILL_AT 'forget-place', the SIGKILL at the
// place's COMMIT), base had already deleted the family's membership rows from the place: the retry after the restart found no place-only member, wrote
// no tombstone, and the restore (review, activate) of the archive made before the press brought the older version back live and into the next backup.
// The family's wordless membership rows now stay in the place through the messages.db commit and leave after it (forget.ts forgetMemory,
// set-aside.ts dropSetAsideFamilyMembers). 'forget-commit' kills right after the messages.db commit, before that drop: the tombstones are durable and
// the leftover ids hold no words. 'none' is the Forget run whole: no family membership is left in the place. Entry: POST /api/memory/action
// set-aside-damaged, POST /api/memory/action forget record (the family head; the kill in the server process), restart, the same Forget again, CLI
// restore, review and activate of the archive made before the press, CLI backup. The unrelated place row and records must survive.
for (const cut of ['forget-place', 'forget-commit', 'none'] as const) for (const n of [10, 1000]) sr07(`W10 interrupted forget ${cut} N=${n}: a family Forget killed ${cut === 'none' ? 'never' : `at its ${cut} commit`}, retried after the restart, then the restore of the archive made before the press and the rebackup keep the older version out`, async () => {
  const words = 'amber kites', current = 'saffron gates';
  const withDb = (step: (db: DatabaseSync) => void) => { const db = new DatabaseSync(file()); try { step(db); } finally { db.close(); } };
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: KILL_AT });
  await proveOwner();
  await fixture.stop();
  writeFixture(n, 'none');
  withDb(db => {
    db.exec('BEGIN IMMEDIATE');
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','checkpoint',?,'owner-statement','active',0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    record.run('w-rec-fam-old', 'An older checkpoint about amber kites.', T, T); details.run('w-rec-fam-old');
    record.run('w-rec-fam-head', 'The current checkpoint about saffron gates.', T, T); details.run('w-rec-fam-head');
    db.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,record_id,record_version,state) VALUES('w-fam','w-scope','w-thread',1,'w-rec-fam-head',1,'active')").run();
    db.prepare("INSERT INTO memory_checkpoint_members(family_id,sequence,record_id,record_version,handles) VALUES('w-fam',0,'w-rec-fam-old',1,'[]'),('w-fam',1,'w-rec-fam-head',1,'[]')").run();
    db.exec('COMMIT');
    validateMemorySchema(db, { incrementalShapes: true, references: false });
  });
  earlierPlace(); unrelatedAside();
  const dir = fixture.info.dataDir;
  const early = join(dir, '..', `interrupted-forget-${cut}-${process.pid}-${n}.pre.zip`);
  const { sha256: earlySha } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', early]) as { sha256: string };
  expect(await archiveRecordsHold(early, [words, 'copper kettles']), 'setup: the archive made before the press holds the older version and the unrelated records live').toEqual([words, 'copper kettles']);
  withDb(db => { db.prepare("UPDATE memory_records SET assertion='rumour' WHERE id='w-rec-fam-old'").run(); });
  await fixture.restart(); await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the real pass holds on the older version' }).toBe('INVALID_MEMORY_ASSERTION');
  expect((await press()).status, 'setup: the press is accepted').toBe(200);
  expect(passRow().result, 'setup: the press ran to passed').toBe('passed');
  const familyInPlace = () => place().filter(row => row.tbl === 'memory_checkpoint_members' && row.body.includes('"w-fam"')).length;
  expect([placeHolds(words), rowsWhere('memory_records', "id='w-rec-fam-old'"), familyInPlace()], 'setup: the press moved the older version and its membership to the place').toEqual([true, 0, 1]);
  const forget = () => api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-fam-head' });
  let retried: number | null = null;
  if (cut !== 'none') {
    writeFileSync(join(dir, 'kill-at'), cut);
    await forget().catch(() => null);
    await expect.poll(() => existsSync(join(dir, `killed-${cut}`)), { timeout: 60_000, message: `setup: the server was killed at the Forget's ${cut} commit` }).toBe(true);
    await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
    // control: the kill came at the boundary named (place committed without the older version's words; messages.db before or after its commit)
    // r61 adapted (gapfam test:1578): this branch tombstones the place-only member at its version (forget.ts tombstoneLinked, revision=1), t13ports at NULL
    expect([placeHolds(words), rowsWhere('memory_tombstones', "target_type='record' AND target_id='w-rec-fam-old' AND revision=1")], `setup: the kill came after the place commit, ${cut === 'forget-place' ? 'before' : 'after'} the messages.db commit`).toEqual([false, cut === 'forget-place' ? 0 : 1]);
    await fixture!.restart(); await proveOwner();
    retried = (await forget()).status;
    // only the kill before the messages.db commit leaves the family to forget again
    if (cut === 'forget-place') expect(retried, 'setup: the retried family Forget is answered').toBe(200);
  } else expect((await forget()).status, 'setup: the family Forget is answered').toBe(200);
  const leftAfterForget = place().filter(row => row.body.includes('"w-fam"') && row.tbl !== 'memory_checkpoint_members').length;
  const tombAfterForget = rowsWhere('memory_tombstones', "target_type='record' AND target_id='w-rec-fam-old' AND revision=1");
  await fixture!.stop();
  const launcher = readdirSync(dir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dir, name))] as const);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', early, '--sha256', earlySha]);
  const review = await installationRecoveryCommand(['review', '--data-dir', dir]) as { reviewHash: string };
  await installationRecoveryCommand(['activate', '--data-dir', dir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  for (const [name, bytes] of launcher) writeFileSync(join(dir, name), bytes);
  const live = rowsWhere('memory_records', `state<>'deleted' AND (text LIKE '%${words}%' OR text LIKE '%${current}%')`);
  const again = await rebackupHolds(dir, early, [words, UNRELATED]), kept = await archiveRecordsHold(early + '.again.zip', [current, words, 'copper kettles']);
  expect([live, rowsWhere('memory_records', `text LIKE '%${words}%'`), placeHolds(words), placeHolds(UNRELATED), again, kept],
    `W10 interrupted forget ${cut}: the restore (review, activate) of the archive made before the press keeps the family out of messages.db, the place and the next backup, unrelated rows stay (retry ${retried})`).toEqual([0, 0, false, true, [UNRELATED], ['copper kettles']]);
  // r61 adapted (gapfam test:1596): this branch keeps the family's wordless membership rows (ids and versions only) in the place after the Forget, as
  // the retry identity, and drops them only at a core open (set-aside.ts dropRemovedLinks, memcore/door.ts:72; CHECKLIST 9abee70f94d0 :76 keep), so with
  // the core off (the default) they stay. What must hold for every cut: nothing but those link rows names the family in the place, and the older
  // version's tombstone is durable in messages.db.
  expect([leftAfterForget, tombAfterForget], `W10 interrupted forget ${cut}: only wordless membership rows name the family in the place, the older version is tombstoned`).toEqual([0, 1]);
}, 300_000);

function withFamilyFixtureDb(step: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file());
  try { step(db); } finally { db.close(); }
}

function seedFamilyForForget() {
  withFamilyFixtureDb(db => {
    db.exec('BEGIN IMMEDIATE');
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','checkpoint',?,'owner-statement','active',0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    record.run('w-rec-fam-old', 'An older checkpoint about amber kites.', T, T); details.run('w-rec-fam-old');
    record.run('w-rec-fam-head', 'The current checkpoint about saffron gates.', T, T); details.run('w-rec-fam-head');
    db.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,record_id,record_version,state) VALUES('w-fam','w-scope','w-thread',1,'w-rec-fam-head',1,'active')").run();
    db.prepare("INSERT INTO memory_checkpoint_members(family_id,sequence,record_id,record_version,handles) VALUES('w-fam',0,'w-rec-fam-old',1,'[]'),('w-fam',1,'w-rec-fam-head',1,'[]')").run();
    db.exec('COMMIT');
    validateMemorySchema(db, { incrementalShapes: true, references: false });
  });
}

function placeOlderFamilyRecord() {
  // Existing set-aside data may predate the disabled button. Move the fixture rows
  // while stopped, then exercise the public Forget on that existing installation.
  const placeDb = openSetAsidePlace(placeFile());
  try {
    withFamilyFixtureDb(db => {
      for (const [table, key] of [['memory_records', 'id'], ['memory_record_details', 'record_id'], ['memory_checkpoint_members', 'record_id']]) {
        const row = db.prepare(`SELECT rowid, * FROM ${table} WHERE ${key}='w-rec-fam-old'`).get()!;
        const { rowid, ...body } = row;
        placeDb.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_ASSERTION',?,?,?)").run(table, rowid!, JSON.stringify(body));
      }
      db.exec("DELETE FROM memory_record_details WHERE record_id='w-rec-fam-old'; DELETE FROM memory_checkpoint_members WHERE record_id='w-rec-fam-old'; DELETE FROM memory_records WHERE id='w-rec-fam-old';");
    });
  } finally { placeDb.close(); }
}

// H215 (T13 W10): older archives must retain a completed family Forget through the next startup.
for (const cut of ['forget-place', 'forget-commit', 'none'] as const) for (const n of [10, 1000]) it(`W10 interrupted forget existing place ${cut} N=${n}: a family Forget killed ${cut === 'none' ? 'never' : `at its ${cut} commit`}, retried after the restart, then the restore of the archive made before the older version was set aside and the rebackup keep the older version out`, async () => {
  const words = 'amber kites', current = 'saffron gates';
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: KILL_AT });
  await proveOwner();
  await fixture.stop();
  writeFixture(n, 'none');
  seedFamilyForForget();
  openSetAsidePlace(placeFile()).close(); unrelatedAside();
  const dir = fixture.info.dataDir;
  const early = join(dir, '..', `interrupted-forget-${cut}-${process.pid}-${n}.pre.zip`);
  const { sha256: earlySha } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', early]) as { sha256: string };
  expect(await archiveRecordsHold(early, [words, 'copper kettles']), 'setup: the archive made before the older version was set aside holds the older version and the unrelated records live').toEqual([words, 'copper kettles']);
  placeOlderFamilyRecord();
  await fixture.restart(); await proveOwner();
  const familyInPlace = () => place().filter(row => row.tbl === 'memory_checkpoint_members' && row.body.includes('"w-fam"')).length;
  expect([placeHolds(words), rowsWhere('memory_records', "id='w-rec-fam-old'"), familyInPlace()], 'setup: the existing place holds the older version and its membership').toEqual([true, 0, 1]);
  const forget = () => api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-fam-head' });
  let retried: number | null = null;
  if (cut !== 'none') {
    writeFileSync(join(dir, 'kill-at'), cut);
    await forget().catch(() => null);
    await expect.poll(() => existsSync(join(dir, `killed-${cut}`)), { timeout: 60_000, message: `setup: the server was killed at the Forget's ${cut} commit` }).toBe(true);
    await expect.poll(() => fixture!.child.exitCode !== null || fixture!.child.signalCode !== null, { timeout: 30_000, message: 'setup: the server process is gone' }).toBe(true);
    // control: the kill came at the boundary named (place committed without the older version's words; messages.db before or after its commit)
    expect([placeHolds(words), rowsWhere('memory_tombstones', "target_type='record' AND target_id='w-rec-fam-head' AND revision IS NULL")], `setup: the kill came after the place commit, ${cut === 'forget-place' ? 'before' : 'after'} the messages.db commit`).toEqual([false, cut === 'forget-place' ? 0 : 1]);
    await fixture!.restart(); await proveOwner();
    retried = (await forget()).status;
    // only the kill before the messages.db commit leaves the family to forget again
    if (cut === 'forget-place') expect(retried, 'setup: the retried family Forget is answered').toBe(200);
  } else expect((await forget()).status, 'setup: the family Forget is answered').toBe(200);
  const leftAfterForget = familyInPlace();
  await fixture!.stop();
  const launcher = readdirSync(dir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dir, name))] as const);
  await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', early, '--sha256', earlySha]);
  const review = await installationRecoveryCommand(['review', '--data-dir', dir]) as { reviewHash: string };
  await installationRecoveryCommand(['activate', '--data-dir', dir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  for (const [name, bytes] of launcher) writeFileSync(join(dir, name), bytes);
  await fixture.restart(); await proveOwner();
  const live = rowsWhere('memory_records', `state<>'deleted' AND (text LIKE '%${words}%' OR text LIKE '%${current}%')`);
  await fixture.stop();
  const again = await rebackupHolds(dir, early, [words, UNRELATED]), kept = await archiveRecordsHold(early + '.again.zip', [current, words, 'copper kettles']);
  expect([live, rowsWhere('memory_records', `text LIKE '%${words}%'`), placeHolds(words), placeHolds(UNRELATED), again, kept],
    `W10 interrupted forget existing place ${cut}: the restore (review, activate) of the archive made before the older version was set aside keeps the family out of messages.db, the place and the next backup, unrelated rows stay (retry ${retried})`).toEqual([0, 0, false, true, [UNRELATED], ['copper kettles']]);
  // the wordless membership leaves the place after the commit (forgetMemory); a kill after the commit may leave only those ids
  if (cut !== 'forget-commit') expect(leftAfterForget, `W10 interrupted forget existing place ${cut}: the family's membership has left the place after the Forget`).toBe(0);
}, 300_000);


// H215 (ASTRA ab97fdd598): the archive is made after the older version was set aside, so its place holds it. Forget in the live install, then restore
// that archive (forward); or restore it, Forget in the restored copy, then Undo (back to the original, whose place still holds it).
for (const way of ['restore', 'undo'] as const) it(`H215 ${way}: a family Forget of a member the archive's place holds keeps it out of the place and the next backup`, async () => {
  const words = 'amber kites';
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  await fixture.stop();
  writeFixture(10, 'none');
  seedFamilyForForget();
  placeOlderFamilyRecord();
  unrelatedAside();
  const dir = fixture.info.dataDir;
  const archive = join(dir, '..', `family-${way}-${process.pid}.zip`);
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', dir, '--output', archive]) as { sha256: string };
  expect(await archiveHolds(archive, [words, UNRELATED]), 'setup: the archive\'s place holds the older version and the unrelated row').toEqual([words, UNRELATED]);
  const launcher = readdirSync(dir).filter(name => name.startsWith('.verification')).map(name => [name, readFileSync(join(dir, name))] as const);
  const restore = async () => {
    await installationRecoveryCommand(['restore', '--data-dir', dir, '--archive', archive, '--sha256', sha256]);
    const review = await installationRecoveryCommand(['review', '--data-dir', dir]) as { reviewHash: string };
    await installationRecoveryCommand(['activate', '--data-dir', dir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
    for (const [name, bytes] of launcher) if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), bytes);
  };
  const forget = async () => {
    await fixture!.restart(); await proveOwner();
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'w-rec-fam-head' })).status, 'setup: the family Forget is answered').toBe(200);
    expect(placeHolds(words), 'setup: the Forget took the older version out of this install\'s place').toBe(false);
    await fixture!.stop();
  };
  if (way === 'restore') { await forget(); await restore(); }
  else {
    await restore(); await forget();
    expect(await installationRecoveryCommand(['rollback', '--data-dir', dir]), 'setup: the Undo').toMatchObject({ status: 'rolled-back' });
  }
  expect([placeHolds(words), placeHolds(UNRELATED), await rebackupHolds(dir, archive, [words, UNRELATED])],
    `H215 ${way}: the place and the next backup keep only the unrelated row`).toEqual([false, true, [UNRELATED]]);
}, 300_000);
