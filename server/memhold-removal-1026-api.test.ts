// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SR07 r5 removal step (q1026-memhold-redesign DESIGN.md d9d4abede27a, CHECKLIST.md 9abee70f94d0 "Removal step", rows F7p(b) open arm and F8o).
// Owners: these witnesses, server/memcore/legacy-removal.ts and its calls (door.ts openMemcore, step-back.ts) = q1026-memhold-build;
// design = q1026-memhold-redesign; approval and fold = laptop MAIN.
// One started verification server per row with the core switch on. The core and the ledger are seeded only while it is stopped (CHECKLIST
// fixture rule): archived legacy imports as the purge guard leaves them, plus the ledger rows an owner removal commits. The restart is the
// real start (index.ts memcoreOpenAtStart -> door.ts openMemcore). Results are read from the two files and from the raw bytes of the folder.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveOwner() {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
async function launch() {
  await fixture?.close();
  // The repeated stops deliberately release both listeners while the suite seeds the stopped database.
  fixture = await launchVerificationServer(process.env, undefined, {
    portRange: { from: 29_330, span: 80 },
    instrumentationSource: "process.env.MURAGE_MEMCORE = '1';",
  });
  await proveOwner();
}
afterAll(async () => { await fixture?.close(); });

const core = () => new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
const ledger = () => new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
const T = Date.parse('2026-11-01T00:00:00Z');
let seq = 0;
/** One note row as the bring-over writes it (legacy-v14.ts bringOverLegacyV14), archived as the purge guard leaves a damaged import. */
function note(db: DatabaseSync, bot: string, record: string | null, text: string, archived: 0 | 1): string {
  const id = `n_fixture_${++seq}`;
  db.prepare("INSERT INTO notes(id,bot,place,text,at,pinned,archived,replaces,kind,record,idem,called) VALUES(?,?,?,?,?,0,?,NULL,'migrated',?,?,NULL)")
    .run(id, bot, `direct:${bot}`, text, T, archived, record, record);
  return id;
}
const records = (db: DatabaseSync) => db.prepare("SELECT bot,record,archived FROM notes WHERE record IS NOT NULL ORDER BY record,bot").all()
  .map(row => `${row.record}@${row.bot === botA ? 'A' : row.bot === botB ? 'B' : row.bot}${Number(row.archived) ? '/archived' : ''}`);
const epoch = (db: DatabaseSync, bot: string) => Number(db.prepare("SELECT n FROM note_epoch WHERE bot=?").get(bot)?.n ?? 0);
/** memcore.db and its log, raw bytes: which of them still hold `words` (CHECKLIST: raw bytes of memcore.db with its log). */
const filesHolding = (words: string): string[] => ['memcore.db', 'memcore.db-wal'].filter(name => {
  try { return readFileSync(join(fixture.info.dataDir, name)).toString('latin1').includes(words); } catch { return false; }
});

let botA = '', botB = '';
/** Two bots, N healthy imports in bot A, then stopped. */
async function twoBotsStopped(healthy: number) {
  await launch();
  const a = await api('POST', '/api/bots', { name: 'Removal fixture one' }), b = await api('POST', '/api/bots', { name: 'Removal fixture two' });
  expect([a.status, b.status]).toEqual([201, 201]);
  botA = a.body.bot.id; botB = b.body.bot.id;
  await fixture.stop();
  const db = core();
  try { db.exec('BEGIN'); for (let i = 0; i < healthy; i++) note(db, botA, `legacy:rec-healthy-${i}:1`, `The fixture keeps healthy item ${i}.`, 0); db.exec('COMMIT'); } finally { db.close(); }
}
const healthyLeft = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS n FROM notes WHERE record LIKE 'legacy:rec-healthy-%' AND archived=0").get()?.n);

for (const healthy of [10, 1000]) {
  it(`RM-RECORD N=${healthy}: a record tombstone in the ledger removes the archived import in both bots at the next start; later version, unrelated archived import and healthy notes stay`, async () => {
    await twoBotsStopped(healthy);
    const db = core();
    note(db, botA, 'legacy:rec-dmg:1', 'The fixture keeps jade spindles.', 1);
    note(db, botB, 'legacy:rec-dmg:1', 'The fixture keeps jade spindles.', 1);
    note(db, botA, 'legacy:rec-dmg:2', 'The fixture keeps jade spindles twice.', 0); // the healthy later version (twin)
    note(db, botB, 'legacy:rec-other:1', 'The fixture keeps pewter bells.', 1); // archived, nothing removed it
    const before = [epoch(db, botA), epoch(db, botB)];
    db.close();
    const led = ledger();
    led.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-rm-1','record','rec-dmg',1,NULL,0,'owner-forget',?)").run(T);
    led.close();
    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = { records: records(after).filter(r => !r.startsWith('legacy:rec-healthy-')), healthy: healthyLeft(after), bumps: [epoch(after, botA) - before[0], epoch(after, botB) - before[1]],
      owed: Boolean(after.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_purge_owed'").get()) };
    after.close();
    expect({ ...seen, words: filesHolding('jade spindles.') }).toEqual({ records: ['legacy:rec-dmg:2@A', 'legacy:rec-other:1@B/archived'], healthy, bumps: [1, 1], owed: true, words: [] });
  }, 600000);
}

it('RM-KEYS: a key row is covered by a whole source tombstone, a missing, deleted or denied source or that exact revision; a live source and another revision cover nothing; a key without a note is dropped', async () => {
  await twoBotsStopped(10);
  const led = ledger();
  led.exec(`INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('rm-scope','bot','${botA}','[]',0),('rm-scope-denied','bot','${botA}#denied','[]',0); INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','rm-scope-denied',0,${T});
    INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state)
      VALUES('src-live','rm-scope',NULL,NULL,NULL,1,'h-live','message','owner','ok',NULL,'active'),('src-rev','rm-scope',NULL,NULL,NULL,2,'h-rev','message','owner','ok',NULL,'active'),
            ('src-gone','rm-scope',NULL,NULL,NULL,1,'h-gone','message','owner','ok',NULL,'active'),('src-del','rm-scope',NULL,NULL,NULL,1,'h-del','message','owner','ok',NULL,'deleted'),('src-denied','rm-scope-denied',NULL,NULL,NULL,1,'h-denied','message','owner','ok',NULL,'active');
    INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES
      ('tomb-k-1','source','src-gone',NULL,NULL,0,'owner-forget',${T}),('tomb-k-2','source','src-rev',1,NULL,0,'owner-forget',${T})`);
  led.close();
  const db = core();
  db.exec("CREATE TABLE IF NOT EXISTS legacy_forget_keys(source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, PRIMARY KEY(source_id,source_revision,record_id,record_version)) WITHOUT ROWID");
  const key = db.prepare('INSERT INTO legacy_forget_keys VALUES(?,?,?,?)');
  const rows: Array<[string, number, string]> = [['src-gone', 1, 'rec-whole'], ['src-missing', 1, 'rec-missing'], ['src-rev', 1, 'rec-rev1'], ['src-rev', 2, 'rec-rev2'], ['src-live', 1, 'rec-live'], ['src-del', 1, 'rec-del'], ['src-denied', 1, 'rec-denied']];
  for (const [source, revision, record] of rows) { key.run(source, revision, record, 1); note(db, botA, `legacy:${record}:1`, `The fixture keeps ${record} words.`, 1); }
  note(db, botB, 'legacy:rec-whole:1', 'The fixture keeps rec-whole words.', 1);
  key.run('src-gone', 1, 'rec-nonote', 1);
  db.close();
  await fixture.restart(); await proveOwner();
  const after = core();
  const seen = { records: records(after).filter(r => !r.startsWith('legacy:rec-healthy-')), healthy: healthyLeft(after),
    keys: after.prepare('SELECT source_id,source_revision,record_id FROM legacy_forget_keys ORDER BY record_id').all().map(row => `${row.source_id}@${row.source_revision}:${row.record_id}`) };
  after.close();
  expect(seen).toEqual({ records: ['legacy:rec-live:1@A/archived', 'legacy:rec-rev2:1@A/archived'], healthy: 10, keys: ['src-live@1:rec-live', 'src-rev@2:rec-rev2'] });
}, 600000);

it('F8o: the removal step fails at a start (its core commit is refused, as by a full disk): the start completes and still runs its owed purge, the note stays archived, a forget answers the removal still pending; the next clean start removes it', async () => {
  await twoBotsStopped(10);
  const db = core();
  note(db, botA, 'legacy:rec-f8:1', 'The fixture keeps saffron gears.', 1);
  const other = note(db, botA, null, 'The fixture keeps a plain umber note.', 0);
  // a real fault in the step's own FULL commit, never a stub of the step: the file refuses to delete this one note (as a full volume would)
  db.exec("CREATE TRIGGER fixture_fault BEFORE DELETE ON notes WHEN OLD.record='legacy:rec-f8:1' BEGIN SELECT RAISE(ABORT,'fixture fault: the volume refused the write'); END");
  db.close();
  const led = ledger();
  led.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-f8','record','rec-f8',1,NULL,0,'owner-forget',?)").run(T);
  led.close();
  let started = 'yes';
  try { await fixture.restart(); await proveOwner(); } catch (error) { started = String((error as Error).message ?? error).slice(0, 120); }
  const bots = started === 'yes' ? (await api('GET', '/api/bots')).status : 0;
  // the step made a purge owed before its refused commit: that start still runs the owed purge (a step failure never skips it), read before
  // the forget below owes the next one
  const probe = core();
  const purgedAtStart = Boolean(probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_purged'").get()) && Boolean(probe.prepare('SELECT 1 FROM legacy_purged WHERE one=1').get());
  probe.close();
  const forgot = started === 'yes' ? await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [other] }) : { status: 0, body: null };
  await fixture.stop();
  const held = core();
  const during = records(held).filter(r => r.startsWith('legacy:rec-f8'));
  held.exec('DROP TRIGGER fixture_fault'); held.close();
  expect({ started, bots, purgedAtStart, forgot: [forgot.status, forgot.body?.notes, (forgot.body?.pending ?? []).includes('legacy-copy-removing')], during })
    .toEqual({ started: 'yes', bots: 200, purgedAtStart: true, forgot: [200, 1, true], during: ['legacy:rec-f8:1@A/archived'] });
  await fixture.restart(); await proveOwner();
  const after = core();
  const clean = records(after).filter(r => r.startsWith('legacy:rec-f8'));
  after.close();
  expect({ clean, words: filesHolding('saffron gears') }).toEqual({ clean: [], words: [] });
}, 600000);

// F7p (CHECKLIST :211, one order :76). An earlier SR07 press left the damaged import's rows only in the place: its record with words, its evidence
// (direct), a derivation to a child copy, and the child with words; the core holds that import archived in both bots and the child archived in bot B.
// The owner forgets the original source through the real action. The answer commits the denial; the core removal runs at the next open (the
// post-commit call is slice 4), the same state as a stop after the denial commit and before the core commit (F7p (b)).
const PLACE_SCHEMA = "CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)";
const placeFile = () => join(fixture.info.dataDir, 'memory-set-aside.db');
const placeRows = () => { const db = new DatabaseSync(placeFile()); try { return db.prepare("SELECT tbl, body FROM set_aside ORDER BY tbl, body").all().map(row => `${row.tbl} ${row.body}`); } finally { db.close(); } };
const placeHolds = (words: string) => readFileSync(placeFile()).toString('latin1').includes(words);
for (const healthy of [10, 1000]) {
  it(`F7p N=${healthy}: a source Forget whose import lives only in the place keeps the wordless links, commits one record tombstone per linked version with the denial, and the next start removes the archived notes in both bots and then the links; twin and unrelated stay`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_sources VALUES('f7p-src','f7p-scope','f7p-thread','f7p-msg',NULL,1,'f7p-h1','message','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',1,'f7p-h1','{}',?)").run(T);
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_records', 900001, JSON.stringify({ id: 'rec-dmg', version: 1, scope_id: 'f7p-scope', text: 'The fixture keeps jade spindles.' }));
      put.run('memory_evidence', 900002, JSON.stringify({ record_id: 'rec-dmg', record_version: 1, source_id: 'f7p-src', source_revision: 1, start_byte: 0, end_byte: 4 }));
      put.run('memory_derivations', 900003, JSON.stringify({ parent_id: 'rec-dmg', parent_version: 1, child_id: 'rec-kid', child_version: 1 }));
      put.run('memory_records', 900004, JSON.stringify({ id: 'rec-kid', version: 1, scope_id: 'f7p-scope', text: 'A child copy about jade spindles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-dmg:1', 'The fixture keeps jade spindles.', 1);
    note(db, botB, 'legacy:rec-dmg:1', 'The fixture keeps jade spindles.', 1);
    note(db, botB, 'legacy:rec-kid:1', 'A child copy about jade spindles.', 1);
    note(db, botA, 'legacy:rec-dmg:2', 'The fixture keeps jade spindles twice.', 0); // the healthy later version (twin)
    note(db, botB, 'legacy:rec-other:1', 'The fixture keeps pewter bells.', 1); // archived, nothing removed it
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'f7p-src' });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    // right after the denial commit: the place holds no target words, the wordless links stay, the ledger names exactly the linked versions
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||revision AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    const links = placeRows();
    expect({ tombs, links: links.map(row => row.split(' ')[0]), words: placeHolds('jade spindles') })
      .toEqual({ tombs: ['rec-dmg@1', 'rec-kid@1'], links: ['memory_derivations', 'memory_evidence'], words: false });

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = { records: records(after).filter(r => !r.startsWith('legacy:rec-healthy-')), healthy: healthyLeft(after) };
    after.close();
    expect({ ...seen, links: placeRows(), words: filesHolding('jade spindles.') })
      .toEqual({ records: ['legacy:rec-dmg:2@A', 'legacy:rec-other:1@B/archived'], healthy, links: [], words: [] });
  }, 600000);
}

// F7p, family arm (Opus r58 High): an older member version of a rolling checkpoint was set aside alone, so its membership row lives only in the
// place. The owner forgets the family through its head. The family's kept membership link names that version: it is tombstoned with the denial and
// its archived note leaves both bots at the next start.
for (const healthy of [10, 1000]) {
  it(`F7p family N=${healthy}: forgetting a checkpoint family tombstones a member version set aside alone (its membership row only in the place) and the next start removes its archived notes in both bots`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_records VALUES('cp-head',1,'f7p-scope','checkpoint','The newest checkpoint about brass gears.','assistant-inference','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,record_id,record_version,state) VALUES('fam-1','f7p-scope','f7p-thread',2,'cp-head',1,'active')").run();
      led.prepare("INSERT INTO memory_checkpoint_members VALUES('fam-1',2,'cp-head',1,'[]')").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_checkpoint_members', 900011, JSON.stringify({ family_id: 'fam-1', sequence: 1, record_id: 'cp-old', record_version: 1, handles: '[]' }));
      put.run('memory_records', 900012, JSON.stringify({ id: 'cp-old', version: 1, scope_id: 'f7p-scope', kind: 'checkpoint', text: 'An older checkpoint about jade spindles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:cp-old:1', 'An older checkpoint about jade spindles.', 1);
    note(db, botB, 'legacy:cp-old:1', 'An older checkpoint about jade spindles.', 1);
    note(db, botB, 'legacy:rec-other:1', 'The fixture keeps pewter bells.', 1); // archived, nothing removed it
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'cp-head' });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    // RE-PINNED (q1026-gg1, MAIN-RULING :30789 H215, q1026-t13ports 5bff0b5d533): the family's wordless membership row is kept only through the
    // tombstone commit, for a retry, then cleaned from the place (set-aside.ts dropSetAsideFamilyMembers); a member only the place names is
    // tombstoned whole (forget.ts setAsideFamilyMembers), besides the revision its membership named
    expect({ tombs, links: placeRows().map(row => row.split(' ')[0]), words: placeHolds('jade spindles') })
      .toEqual({ tombs: ['cp-head@all', 'cp-old@1', 'cp-old@all'], links: [], words: false });

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = { records: records(after).filter(r => !r.startsWith('legacy:rec-healthy-')), healthy: healthyLeft(after) };
    after.close();
    expect({ ...seen, links: placeRows(), words: filesHolding('jade spindles.') })
      .toEqual({ records: ['legacy:rec-other:1@B/archived'], healthy, links: [], words: [] });
  }, 600000);
}

// F7p, family arm at a revision (Astra r59 class sweep): a family Forget given a revision names its members through their membership rows, which
// rest on other record ids; a member set aside alone is still tombstoned and its archived note leaves both bots.
for (const healthy of [10, 1000]) {
  it(`F7p family revision N=${healthy}: forgetting a checkpoint family's head at revision 1 still tombstones a member version set aside alone and the next start removes its archived notes in both bots`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_records VALUES('cp-head',1,'f7p-scope','checkpoint','The newest checkpoint about brass gears.','assistant-inference','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,record_id,record_version,state) VALUES('fam-1','f7p-scope','f7p-thread',2,'cp-head',1,'active')").run();
      led.prepare("INSERT INTO memory_checkpoint_members VALUES('fam-1',2,'cp-head',1,'[]')").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_checkpoint_members', 900011, JSON.stringify({ family_id: 'fam-1', sequence: 1, record_id: 'cp-old', record_version: 1, handles: '[]' }));
      put.run('memory_records', 900012, JSON.stringify({ id: 'cp-old', version: 1, scope_id: 'f7p-scope', kind: 'checkpoint', text: 'An older checkpoint about jade spindles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:cp-old:1', 'An older checkpoint about jade spindles.', 1);
    note(db, botB, 'legacy:cp-old:1', 'An older checkpoint about jade spindles.', 1);
    note(db, botB, 'legacy:rec-other:1', 'The fixture keeps pewter bells.', 1); // archived, nothing removed it
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'cp-head', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    // RE-PINNED (q1026-gg1, MAIN-RULING :30789 H215, q1026-t13ports 5bff0b5d533): the family's wordless membership row is kept only through the
    // tombstone commit, for a retry, then cleaned from the place (set-aside.ts dropSetAsideFamilyMembers); a member only the place names is
    // tombstoned whole (forget.ts setAsideFamilyMembers), besides the revision its membership named
    expect({ old: tombs.includes('cp-old@1'), links: placeRows().map(row => row.split(' ')[0]), words: placeHolds('jade spindles') })
      .toEqual({ old: true, links: [], words: false });

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = { records: records(after).filter(r => !r.startsWith('legacy:rec-healthy-')), healthy: healthyLeft(after) };
    after.close();
    expect({ ...seen, links: placeRows(), words: filesHolding('jade spindles.') })
      .toEqual({ records: ['legacy:rec-other:1@B/archived'], healthy, links: [], words: [] });
  }, 600000);
}

// F7p, revision arm (Astra r58 High): a Forget of record P at revision 1 names only what rests on P@1. The place holds two derivation links, P@1 -> D@1
// and P@2 -> C@1, with D and C set aside. D's archived notes leave at the next start; C, derived only from the version the owner kept, stays.
for (const healthy of [10, 1000]) {
  it(`F7p revision N=${healthy}: forgetting record P at revision 1 tombstones the child derived from P@1 and never the child derived only from P@2; the next start removes only the first child's notes`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_records VALUES('rec-p',1,'f7p-scope','fact','A first version about brass gears.','owner-statement','superseded',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_records VALUES('rec-p',2,'f7p-scope','fact','A second version about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_derivations', 900021, JSON.stringify({ parent_id: 'rec-p', parent_version: 1, child_id: 'rec-d', child_version: 1 }));
      put.run('memory_records', 900022, JSON.stringify({ id: 'rec-d', version: 1, scope_id: 'f7p-scope', text: 'A child of the first version about jade spindles.' }));
      put.run('memory_derivations', 900023, JSON.stringify({ parent_id: 'rec-p', parent_version: 2, child_id: 'rec-c', child_version: 1 }));
      put.run('memory_records', 900024, JSON.stringify({ id: 'rec-c', version: 1, scope_id: 'f7p-scope', text: 'A child of the second version about pewter bells.' }));
      // C is a brought-in copy (bring-in.ts:196-198): its own evidence on its bring-in source moved with it, reached only through P@2 (Astra r58 pass 2)
      put.run('memory_evidence', 900025, JSON.stringify({ record_id: 'rec-c', record_version: 1, source_id: 'bring-in:f7p-room:1', source_revision: 1, start_byte: 0, end_byte: 4 }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-d:1', 'A child of the first version about jade spindles.', 1);
    note(db, botB, 'legacy:rec-d:1', 'A child of the first version about jade spindles.', 1);
    note(db, botA, 'legacy:rec-c:1', 'A child of the second version about pewter bells.', 1);
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'rec-p', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    expect(tombs).toEqual(['rec-d@1', 'rec-p@1']);

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = records(after).filter(r => !r.startsWith('legacy:rec-healthy-'));
    after.close();
    expect({ seen, words: filesHolding('jade spindles.') }).toEqual({ seen: ['legacy:rec-c:1@A/archived'], words: [] });
  }, 600000);
}

// F7p, record revision same bytes (Astra r59 pass 2 guard): a duplicate D set aside with evidence on the very bytes of P@1 (no derivation edge) is
// matched by those bytes; forgetting P at revision 1 tombstones D and the next start removes its archived notes in both bots.
for (const healthy of [10, 1000]) {
  it(`F7p record revision same bytes N=${healthy}: forgetting record P at revision 1 tombstones a set-aside duplicate on P@1's bytes and the next start removes its notes`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_sources VALUES('f7p-src','f7p-scope','f7p-thread','f7p-msg',NULL,1,'f7p-h1','message','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',1,'f7p-h1','{}',?)").run(T);
      led.prepare("INSERT INTO memory_records VALUES('rec-p',1,'f7p-scope','fact','A first version about brass gears.','owner-statement','superseded',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_records VALUES('rec-p',2,'f7p-scope','fact','A second version about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_evidence VALUES('rec-p',1,'f7p-src',1,0,10)").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_evidence', 900051, JSON.stringify({ record_id: 'rec-dup', record_version: 1, source_id: 'f7p-src', source_revision: 1, start_byte: 0, end_byte: 10 }));
      put.run('memory_records', 900052, JSON.stringify({ id: 'rec-dup', version: 1, scope_id: 'f7p-scope', text: 'A duplicate about jade spindles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-dup:1', 'A duplicate about jade spindles.', 1);
    note(db, botB, 'legacy:rec-dup:1', 'A duplicate about jade spindles.', 1);
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: 'rec-p', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    expect(tombs).toEqual(['rec-dup@1', 'rec-p@1']);

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = records(after).filter(r => !r.startsWith('legacy:rec-healthy-'));
    after.close();
    expect({ seen, words: filesHolding('jade spindles.') }).toEqual({ seen: [], words: [] });
  }, 600000);
}

// F7p, source revision arm (Astra r58 pass 3): a Forget of source S at revision 1. Live P rests only on S@2, and its child C was set aside with its
// derivation. C is reached through P's id but rests on no forgotten revision: it is not tombstoned and its archived note stays.
for (const healthy of [10, 1000]) {
  it(`F7p source revision N=${healthy}: forgetting source S at revision 1 never tombstones a set-aside child of a live record resting only on S@2`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_sources VALUES('f7p-src','f7p-scope','f7p-thread','f7p-msg',NULL,2,'f7p-h2','message','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',1,'f7p-h1','{}',?)").run(T);
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',2,'f7p-h2','{}',?)").run(T);
      led.prepare("INSERT INTO memory_records VALUES('rec-p',1,'f7p-scope','fact','A live fact about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_evidence VALUES('rec-p',1,'f7p-src',2,0,4)").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_derivations', 900031, JSON.stringify({ parent_id: 'rec-p', parent_version: 1, child_id: 'rec-c', child_version: 1 }));
      put.run('memory_records', 900032, JSON.stringify({ id: 'rec-c', version: 1, scope_id: 'f7p-scope', text: 'A child of the live fact about pewter bells.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-c:1', 'A child of the live fact about pewter bells.', 1);
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'f7p-src', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    expect(tombs).toEqual([]);

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = records(after).filter(r => !r.startsWith('legacy:rec-healthy-'));
    after.close();
    expect(seen).toEqual(['legacy:rec-c:1@A/archived']);
  }, 600000);
}

// F7p, source revision with own evidence (Astra r59): C, the set-aside child of live P (on S@2 only), also has its own set-aside evidence on an
// unrelated source; K's set-aside evidence rests on a bring-in copy whose version cites S@1. Forgetting S at revision 1 tombstones K only: the next
// start removes K's archived note and C's stays.
for (const healthy of [10, 1000]) {
  it(`F7p source revision own evidence N=${healthy}: a child's own evidence elsewhere names nothing; evidence on a copy citing S@1 is tombstoned`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_sources VALUES('f7p-src','f7p-scope','f7p-thread','f7p-msg',NULL,2,'f7p-h2','message','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',1,'f7p-h1','{}',?)").run(T);
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',2,'f7p-h2','{}',?)").run(T);
      led.prepare("INSERT INTO memory_sources VALUES('f7p-copy','f7p-scope','f7p-thread2','f7p-msg2',NULL,1,'f7p-hc','bring-in','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-copy',1,'f7p-hc',?,?)").run(JSON.stringify({ broughtFrom: { sources: [{ id: 'f7p-src', revision: 1 }] } }), T);
      led.prepare("INSERT INTO memory_records VALUES('rec-p',1,'f7p-scope','fact','A live fact about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_evidence VALUES('rec-p',1,'f7p-src',2,0,4)").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_derivations', 900041, JSON.stringify({ parent_id: 'rec-p', parent_version: 1, child_id: 'rec-c', child_version: 1 }));
      put.run('memory_evidence', 900042, JSON.stringify({ record_id: 'rec-c', record_version: 1, source_id: 'f7p-elsewhere', source_revision: 1, start_byte: 0, end_byte: 4 }));
      put.run('memory_records', 900043, JSON.stringify({ id: 'rec-c', version: 1, scope_id: 'f7p-scope', text: 'A child of the live fact about pewter bells.' }));
      put.run('memory_evidence', 900044, JSON.stringify({ record_id: 'rec-k', record_version: 1, source_id: 'f7p-copy', source_revision: 1, start_byte: 0, end_byte: 4 }));
      put.run('memory_records', 900045, JSON.stringify({ id: 'rec-k', version: 1, scope_id: 'f7p-scope', text: 'A copied fact about tin whistles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-c:1', 'A child of the live fact about pewter bells.', 1);
    note(db, botA, 'legacy:rec-k:1', 'A copied fact about tin whistles.', 1);
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'f7p-src', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    expect(tombs).toEqual(['rec-k@1']);

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = records(after).filter(r => !r.startsWith('legacy:rec-healthy-'));
    after.close();
    expect(seen).toEqual(['legacy:rec-c:1@A/archived']);
  }, 600000);
}

// F7p, source revision correction chain (Astra r59 pass 3 guard): live P rests on S@1, live Q is derived from P with its own evidence elsewhere, and C,
// derived from Q, was set aside with its derivation and its own evidence elsewhere. Forgetting S at revision 1 reaches C through Q's live ancestry: C is
// tombstoned and the next start removes its archived note.
for (const healthy of [10, 1000]) {
  it(`F7p source revision chain N=${healthy}: a set-aside child of a live correction of a record on S@1 is tombstoned and its note removed`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_sources VALUES('f7p-src','f7p-scope','f7p-thread','f7p-msg',NULL,2,'f7p-h2','message','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',1,'f7p-h1','{}',?)").run(T);
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',2,'f7p-h2','{}',?)").run(T);
      led.prepare("INSERT INTO memory_records VALUES('rec-p',1,'f7p-scope','fact','A live fact about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_evidence VALUES('rec-p',1,'f7p-src',1,0,4)").run();
      led.prepare("INSERT INTO memory_records VALUES('rec-q',1,'f7p-scope','fact','A live correction about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_derivations VALUES('rec-p',1,'rec-q',1)").run();
      led.prepare("INSERT INTO memory_evidence VALUES('rec-q',1,'f7p-elsewhere',1,0,4)").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_derivations', 900061, JSON.stringify({ parent_id: 'rec-q', parent_version: 1, child_id: 'rec-c', child_version: 1 }));
      put.run('memory_evidence', 900062, JSON.stringify({ record_id: 'rec-c', record_version: 1, source_id: 'f7p-other', source_revision: 1, start_byte: 0, end_byte: 4 }));
      put.run('memory_records', 900063, JSON.stringify({ id: 'rec-c', version: 1, scope_id: 'f7p-scope', text: 'A second correction about jade spindles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-c:1', 'A second correction about jade spindles.', 1);
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'f7p-src', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    expect(tombs.filter(t => t.startsWith('rec-c@'))).toEqual(['rec-c@1']);

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = records(after).filter(r => !r.startsWith('legacy:rec-healthy-'));
    after.close();
    expect({ seen, words: filesHolding('jade spindles.') }).toEqual({ seen: [], words: [] });
  }, 600000);
}

// F7p, source revision bring-in ancestor (Astra r60 High): live K rests only on a live bring-in copy whose version cites S@1 (bring-in.ts:196-198, no
// derivation to the original), and C, derived from K, was set aside with its derivation and its own evidence elsewhere. Forgetting S at revision 1
// reaches C through K's copy: C is tombstoned and the next start removes its archived note.
for (const healthy of [10, 1000]) {
  it(`F7p source revision bring-in ancestor N=${healthy}: a set-aside child of a live record resting on a copy that cites S@1 is tombstoned and its note removed`, async () => {
    await twoBotsStopped(healthy);
    const led = ledger();
    try {
      led.exec('PRAGMA foreign_keys=OFF');
      led.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
      led.prepare("INSERT INTO memory_scopes VALUES('f7p-scope','conversation','f7p-owner','[]',0)").run();
      led.prepare("INSERT INTO memory_sources VALUES('f7p-src','f7p-scope','f7p-thread','f7p-msg',NULL,2,'f7p-h2','message','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',1,'f7p-h1','{}',?)").run(T);
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-src',2,'f7p-h2','{}',?)").run(T);
      led.prepare("INSERT INTO memory_sources VALUES('f7p-copy','f7p-scope','f7p-thread2','f7p-msg2',NULL,1,'f7p-hc','bring-in','owner','ok',NULL,'active')").run();
      led.prepare("INSERT INTO memory_source_versions VALUES('f7p-copy',1,'f7p-hc',?,?)").run(JSON.stringify({ broughtFrom: { sources: [{ id: 'f7p-src', revision: 1 }] } }), T);
      led.prepare("INSERT INTO memory_records VALUES('rec-k',1,'f7p-scope','fact','A live copy about brass gears.','owner-statement','active',0,?,NULL,NULL,?)").run(T, T);
      led.prepare("INSERT INTO memory_evidence VALUES('rec-k',1,'f7p-copy',1,0,4)").run();
    } finally { led.close(); }
    const place = new DatabaseSync(placeFile());
    try {
      place.exec(PLACE_SCHEMA);
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_JSON_SHAPE',?,?,?)");
      put.run('memory_derivations', 900071, JSON.stringify({ parent_id: 'rec-k', parent_version: 1, child_id: 'rec-c', child_version: 1 }));
      put.run('memory_evidence', 900072, JSON.stringify({ record_id: 'rec-c', record_version: 1, source_id: 'f7p-other', source_revision: 1, start_byte: 0, end_byte: 4 }));
      put.run('memory_records', 900073, JSON.stringify({ id: 'rec-c', version: 1, scope_id: 'f7p-scope', text: 'A second correction about jade spindles.' }));
    } finally { place.close(); }
    const db = core();
    note(db, botA, 'legacy:rec-c:1', 'A second correction about jade spindles.', 1);
    db.close();
    await fixture.restart(); await proveOwner();

    const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'f7p-src', revision: 1 });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = ledger();
    const tombs = read.prepare("SELECT target_id||'@'||ifnull(revision,'all') AS t FROM memory_tombstones WHERE target_type='record' ORDER BY t").all().map(row => String(row.t));
    read.close();
    expect(tombs.filter(t => t.startsWith('rec-c@'))).toEqual(['rec-c@1']);

    await fixture.restart(); await proveOwner();
    const after = core();
    const seen = records(after).filter(r => !r.startsWith('legacy:rec-healthy-'));
    after.close();
    expect({ seen, words: filesHolding('jade spindles.') }).toEqual({ seen: [], words: [] });
  }, 600000);
}
