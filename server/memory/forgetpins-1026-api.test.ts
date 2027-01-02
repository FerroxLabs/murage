// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// design-forgetpins-r2 (H294 arm (a)) W8/W2, W10, W5: a source Forget still finds its brought-over pins after the purge emptied the 1.0.24 links.
// Owners: these witnesses and the build = q1026-forgetscope; design = design-forgetpins; the key table's reader/eraser = q1026-memhold-build; intake = laptop MAIN.
// Fixture = the W16 one (forgetscope-w16-1026-api.test.ts): R on S in other words, a kid derived from R@1 on S4, a bring-in copy citing S@1 and the
// record on it, pins on S2/S3. The core start brings them over (door.ts openMemcore -> bringOverLegacyV14). A later start with a purge owed (the row a
// core Forget leaves, legacy-v14.ts markLegacyPurgeOwed; seeded while stopped, design row W8) empties the 1.0.24 copy at the open (door.ts purgeIfOwed).
// Only then the owner's Settings Forget of S runs through its route (POST /api/memory/action {forget, source}, settings.ts).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { DatabaseSync } from '../testing/sqlite-metered.ts';

let fixture: VerificationServer | undefined;
let headers: Record<string, string>;
afterAll(async () => { await fixture?.close(); });
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture!.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveOwner() {
  const proof = await (await fetch(fixture!.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
const T = Date.parse('2026-11-01T00:00:00Z');

/** S (the worded source), S2/S3/S4 (other sources), R on S in other words, the windlecombe and ashcombe pins on S2/S3, a kid derived from R@1 on S4; all pinned. */
function seedLegacy(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
    db.prepare("INSERT INTO memory_scopes VALUES('w16-scope','conversation','w16-owner','[]',0)").run();
    const source = db.prepare("INSERT INTO memory_sources VALUES(?,'w16-scope','w16-thread',?,NULL,1,?,'message','owner','ok',NULL,'active')");
    const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,?)");
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w16-scope','fact',?,'owner-statement','active',1,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,4)");
    const rows: Array<[string, string, string]> = [
      ['w16-src', 'w16-rec', 'North entrance code: 5512'],
      ['w16-src2', 'w16-keep-windle', 'The windlecombe orchard gate stays shut on Sundays.'],
      ['w16-src3', 'w16-keep-ash', 'The ashcombe ferry leaves at nine.'],
      ['w16-src4', 'w16-kid', 'The north door number matches the gate.'],
    ];
    for (const [src, rec, text] of rows) {
      source.run(src, `${src}-msg`, `${src}-h`); version.run(src, `${src}-h`, JSON.stringify({ text: src === 'w16-src' ? 'the tarnwick gate code is 5512' : text }), T);
      record.run(rec, text, T, T); details.run(rec); evidence.run(rec, src);
    }
    // a bring-in copy of S's message (bring-in.ts: its own source citing S@1 in broughtFrom, no derivation edge) and the record on it
    db.prepare("INSERT INTO memory_sources VALUES('w16-copy','w16-scope','w16-thread','w16-copy-msg',NULL,1,'w16-copy-h','bring-in','owner','ok',NULL,'active')").run();
    version.run('w16-copy', 'w16-copy-h', JSON.stringify({ text: 'Gate code for the north side: 5512', kind: 'bring-in', broughtFrom: { sources: [{ id: 'w16-src', revision: 1 }] } }), T);
    record.run('w16-copied', 'Gate code for the north side: 5512', T, T); details.run('w16-copied'); evidence.run('w16-copied', 'w16-copy');
    // B8 derivation step: the kid rests on its own source, derived from R@1 (exact version pair), so it is one of S's records too
    db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w16-rec',1,'w16-kid',1)").run();
    db.exec('COMMIT');
  } finally { db.close(); }
}

const ALL = ['legacy:w16-copied:1', 'legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1', 'legacy:w16-kid:1', 'legacy:w16-rec:1'];
it('W8/W2 + W10 + W5 FORGET AFTER THE PURGE: the Settings Forget of S still takes R, its kid and the copy\'s record in every bot; the other pins and their keys stay; a restart brings nothing back', async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dataDir, 'memcore.db')); try { return read(db); } finally { db.close(); } };
  const legacyNotes = () => core(db => db.prepare("SELECT record FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => String(row.record)));
  // per source@revision, the brought-over records the purge's word-free pairs name: `own` = legacy_forget_keys (the note's own evidence, which the
  // open-time removal reads), `reach` = legacy_forget_reach (through an ancestor or a copy's origin; the source Forget only), `all` = both
  const keysBySource = (which: 'own' | 'reach' | 'all' = 'all') => core(db => {
    const out: Record<string, string[]> = {};
    for (const table of which === 'all' ? ['legacy_forget_keys', 'legacy_forget_reach'] : [which === 'own' ? 'legacy_forget_keys' : 'legacy_forget_reach']) {
      if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table)) continue;
      for (const row of db.prepare(`SELECT source_id,source_revision,record_id,record_version FROM ${table}`).all()) (out[`${row.source_id}@${row.source_revision}`] ??= []).push(`legacy:${row.record_id}:${row.record_version}`);
    }
    for (const key of Object.keys(out)) out[key] = [...new Set(out[key])].sort();
    return out;
  });
  expect(legacyNotes(), 'setup: the bring-over made the five pins').toEqual(ALL);
  await fixture.stop();
  // a purge owed, as a core Forget leaves it (legacy-v14.ts markLegacyPurgeOwed): the next start purges the 1.0.24 copy before any turn
  core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); db.exec('CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.exec('DELETE FROM legacy_purged'); });
  await fixture.restart();
  await proveOwner();
  const legacy = new DatabaseSync(join(dataDir, 'messages.db'));
  try {
    expect(Number(legacy.prepare('SELECT (SELECT count(*) FROM memory_evidence)+(SELECT count(*) FROM memory_derivations)+(SELECT count(*) FROM memory_source_versions) AS n').get()?.n), 'setup: the start purged the 1.0.24 links').toBe(0);
  } finally { legacy.close(); }
  expect(core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the purge is recorded done').toBe(1);
  expect(legacyNotes(), 'setup: the purge removed no note').toEqual(ALL);
  // W10 (the oracle for D1): the keys the purge kept name, per source and revision, exactly the records the pre-purge Settings read names
  // (settings.ts `migrated`: evidence on S@1, the copy citing S@1, the kid derived from R@1; each other source its own record; the copy its own)
  expect.soft(keysBySource(), 'W10: the keys the purge kept, per source@revision, equal the records a pre-purge Settings Forget of that source finds').toEqual({
    'w16-copy@1': ['legacy:w16-copied:1'],
    'w16-src2@1': ['legacy:w16-keep-windle:1'],
    'w16-src3@1': ['legacy:w16-keep-ash:1'],
    'w16-src4@1': ['legacy:w16-kid:1'],
    'w16-src@1': ['legacy:w16-copied:1', 'legacy:w16-kid:1', 'legacy:w16-rec:1'],
  });
  // (r15 self-review H1) only each note's own evidence is a removal key; S@1 reaches the kid (ancestor R) only for the Forget. design-forgetd4 answer 2:
  // S@1, the origin CITED by the copy that is the copied record's own evidence, is a removal key too (1.0.24 liveness drops it when S goes)
  expect.soft(keysBySource('own'), 'W10: the open-time removal keys are each note\'s own evidence only').toEqual({
    'w16-copy@1': ['legacy:w16-copied:1'], 'w16-src2@1': ['legacy:w16-keep-windle:1'], 'w16-src3@1': ['legacy:w16-keep-ash:1'], 'w16-src4@1': ['legacy:w16-kid:1'], 'w16-src@1': ['legacy:w16-copied:1', 'legacy:w16-rec:1'],
  });
  const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src' });
  expect(forgot.status, `setup: the Settings Forget answers ${JSON.stringify(forgot.body)}`).toBe(200);
  expect(legacyNotes(), 'W2: after the purge, a core note still rests on legacy:R:*, its derived kid or the bring-in copy\'s record after the Settings Forget of S; windlecombe and ashcombe pins kept').toEqual(['legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1']);
  expect(keysBySource(), 'W2 (D3): the keys of the forgotten pins went with them; the other pins\' keys stay').toEqual({ 'w16-src2@1': ['legacy:w16-keep-windle:1'], 'w16-src3@1': ['legacy:w16-keep-ash:1'] });
  // W5: a restart brings nothing back and the open removes nothing more
  await fixture.restart();
  await proveOwner();
  expect(legacyNotes(), 'W5: after a restart, the forgotten pins stay gone and the others stay').toEqual(['legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1']);
}, 600000);

// W7 (D4): an install whose purge already ran with no keys (1.0.25, an earlier 1.0.26 build): the 1.0.24 content rows are gone, legacy_purged
// is set, no key row, no stamp. Seeded while stopped after the real bring-over. Nothing can name S's pins, so the Settings Forget of a source sets
// every brought-over note aside (archived: never loaded or recalled, still listed), deletes none, bumps the losing bots' epochs, and answers
// pending `legacy-notes-held`, never complete. A second press changes nothing.
it('W7 FORGET ON AN INSTALL PURGED WITH NO KEYS: every brought-over note is set aside, none deleted, epochs bumped, the answer stays pending; a second press changes nothing', async () => {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dataDir, 'memcore.db')); try { return read(db); } finally { db.close(); } };
  const notes = () => core(db => db.prepare("SELECT record,archived FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => `${row.record}=${row.archived}`));
  const epochs = () => core(db => Number(db.prepare('SELECT coalesce(sum(n),0) AS n FROM note_epoch').get()?.n));
  expect(notes(), 'setup: the bring-over made the five pins, active').toEqual(ALL.map(record => `${record}=0`));
  await fixture.stop();
  // the state an older build's purge leaves (legacy-v14.ts purgeLegacyV14 before design-forgetpins): content rows gone, purge recorded, no keys, no stamp
  const legacy = new DatabaseSync(join(dataDir, 'messages.db'));
  try { legacy.exec('PRAGMA foreign_keys=OFF'); for (const table of ['memory_evidence', 'memory_derivations', 'memory_record_details', 'memory_records', 'memory_source_versions']) legacy.exec(`DELETE FROM ${table}`); } finally { legacy.close(); }
  // and a purge owed again (any core Forget on this build makes it owed): this build's purge runs over the emptied copy and must not stamp it as keyed
  core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); DELETE FROM legacy_purged; CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); db.exec('DROP TABLE IF EXISTS legacy_forget_keys; DROP TABLE IF EXISTS legacy_keys_kept; DROP TABLE IF EXISTS legacy_keys_lost; DROP TABLE IF EXISTS legacy_forget_seen'); });
  await fixture.restart();
  await proveOwner();
  expect(core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the start ran the owed purge over the emptied copy').toBe(1);
  expect(notes(), 'setup: the restart removed and archived nothing').toEqual(ALL.map(record => `${record}=0`));
  const before = epochs();
  const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src3' });
  expect(forgot.status, `setup: the Settings Forget answers ${JSON.stringify(forgot.body)}`).toBe(200);
  expect(notes(), 'W7: on an install purged with no keys, a brought-over note is still active after a source Forget (none may be deleted)').toEqual(ALL.map(record => `${record}=1`));
  expect(epochs(), 'W7: the bots that lost a note had their epoch bumped').toBeGreaterThan(before);
  expect(forgot.body, 'W7: the answer says the notes are set aside and stays pending').toMatchObject({ legacyNotesHeld: 5, derivedCleanup: 'pending', finished: false });
  const pendingReasons = [['legacy-notes-held'], ['legacy-notes-held', 'derived']];
  expect(pendingReasons).toContainEqual(forgot.body?.pending);
  const after = epochs();
  const again = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src2' });
  expect(again.status, `setup: the second Settings Forget answers ${JSON.stringify(again.body)}`).toBe(200);
  expect(again.body).toMatchObject({ derivedCleanup: 'pending', finished: false });
  expect(pendingReasons).toContainEqual(again.body?.pending);
  await expect.poll(async () => {
    const status = await api('GET', '/api/memory/status');
    expect(status.status).toBe(200);
    return status.body.forget.pending;
  }, { timeout: 30_000 }).not.toContain('derived');
  expect([notes(), epochs()], 'W7: a second press archives nothing new and bumps no epoch').toEqual([ALL.map(record => `${record}=1`), after]);
}, 600000);

// W12 (r15 self-review H1): the open-time removal (legacy-removal.ts, run at every start) removes a brought-over note when one of its removal keys'
// sources is deleted, denied or missing. 1.0.24 kept a record live when only an ANCESTOR's source (the kid, derived from R) or a bring-in copy's
// ORIGIN (the copy's record) went (legacy-v14.ts LEGACY_V14_LIVE_SQL reads the record's own evidence). After the purge kept its pairs, S is deleted
// (seeded while stopped: memory_sources.state, as a chat delete leaves it); the restart must take only R, whose own evidence S was.
it('W12 A DELETED ANCESTOR OR ORIGIN SOURCE AFTER THE PURGE: the start keeps the kid, which 1.0.24 kept live; R and the record whose own copy cites S go (W21)', async () => {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dataDir, 'memcore.db')); try { return read(db); } finally { db.close(); } };
  const legacyNotes = () => core(db => db.prepare("SELECT record FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => String(row.record)));
  expect(legacyNotes(), 'setup: the bring-over made the five pins').toEqual(ALL);
  await fixture.stop();
  core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); DELETE FROM legacy_purged'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); });
  await fixture.restart();
  await proveOwner();
  expect(core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the start purged the 1.0.24 copy').toBe(1);
  expect(legacyNotes(), 'setup: the purge removed no note').toEqual(ALL);
  await fixture.stop();
  const legacy = new DatabaseSync(join(dataDir, 'messages.db'));
  try { legacy.prepare("UPDATE memory_sources SET state='deleted' WHERE id='w16-src'").run(); } finally { legacy.close(); }
  await fixture.restart();
  await proveOwner();
  // W21 (design-forgetd4 answer 2, the stated reason this row changed): the copy's record goes too, as 1.0.24 dropped a record whose own bring-in
  // copy cites a deleted origin (LEGACY_V14_LIVE_SQL); the kid, which reaches S only through its ancestor R, stays
  expect(legacyNotes(), 'W12/W21: after S was deleted, the start removed the kid that only reaches S through an ancestor (1.0.24 kept it live), or kept R or the record whose own bring-in copy cites S (1.0.24 dropped both)').toEqual(['legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1', 'legacy:w16-kid:1']);
}, 600000);

// W21b (design-forgetd4 answer 2, "listed or not"): the same as W12/W21 with no memory_source_origins row for the copy.
it('W21b THE CITED ORIGIN IS NOT LISTED IN memory_source_origins (an older 1.0.24 file): the start still removes the record whose own copy cites the deleted S', async () => {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  { const db = new DatabaseSync(join(dataDir, 'messages.db')); try { db.exec('DELETE FROM memory_source_origins'); } finally { db.close(); } }
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dataDir, 'memcore.db')); try { return read(db); } finally { db.close(); } };
  const legacyNotes = () => core(db => db.prepare("SELECT record FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => String(row.record)));
  expect(legacyNotes(), 'setup: the bring-over made the five pins').toEqual(ALL);
  await fixture.stop();
  core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); DELETE FROM legacy_purged'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); });
  await fixture.restart();
  await proveOwner();
  expect(core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the start purged the 1.0.24 copy').toBe(1);
  expect(legacyNotes(), 'setup: the purge removed no note').toEqual(ALL);
  await fixture.stop();
  const legacy = new DatabaseSync(join(dataDir, 'messages.db'));
  try { legacy.prepare("UPDATE memory_sources SET state='deleted' WHERE id='w16-src'").run(); } finally { legacy.close(); }
  await fixture.restart();
  await proveOwner();
  // W21 (design-forgetd4 answer 2, the stated reason this row changed): the copy's record goes too, as 1.0.24 dropped a record whose own bring-in
  // copy cites a deleted origin (LEGACY_V14_LIVE_SQL); the kid, which reaches S only through its ancestor R, stays
  expect(legacyNotes(), 'W21b: with the citation unlisted, after S was deleted, the start removed the kid that only reaches S through an ancestor (1.0.24 kept it live), or kept R or the record whose own bring-in copy cites S (1.0.24 dropped both)').toEqual(['legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1', 'legacy:w16-kid:1']);
}, 600000);

// W13 (Astra b555c61a56 High): the D4 hold lives in memcore.db; a restore of a backup made after the older purge and before the Forget brings that
// file back with the notes active, while the restore keeps the replaced installation's ledger tombstones (installation-restore.ts). Real archive,
// real restoreInstallation, the owner's review and activation, then a real start: the brought-over notes stay set aside, none deleted.
it('W13 RESTORE AFTER A FORGET ON AN INSTALL PURGED WITH NO KEYS: a backup from before the source Forget comes back with every brought-over note still set aside', async () => {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dataDir, 'memcore.db')); try { return read(db); } finally { db.close(); } };
  const notes = () => core(db => db.prepare("SELECT record,archived FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => `${row.record}=${row.archived}`));
  expect(notes(), 'setup: the bring-over made the five pins, active').toEqual(ALL.map(record => `${record}=0`));
  await fixture.stop();
  // the older build's purge, as in W7: content rows gone, a purge owed and run again by this build over the emptied copy, no keys, no stamp
  const legacy = new DatabaseSync(join(dataDir, 'messages.db'));
  try { legacy.exec('PRAGMA foreign_keys=OFF'); for (const table of ['memory_evidence', 'memory_derivations', 'memory_record_details', 'memory_records', 'memory_source_versions']) legacy.exec(`DELETE FROM ${table}`); } finally { legacy.close(); }
  // the on-disk state a pre-D1 build leaves (design-forgetd4 "Pre-D1 fixture shape"): no kept or lost marker and no seen table, so this build's next open classifies it
  core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); DELETE FROM legacy_purged; CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); db.exec('DROP TABLE IF EXISTS legacy_keys_kept; DROP TABLE IF EXISTS legacy_keys_lost; DROP TABLE IF EXISTS legacy_forget_seen'); });
  await fixture.restart();
  await proveOwner();
  expect(core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the start ran the owed purge over the emptied copy').toBe(1);
  const { writeInstallationArchive } = await import('../installation-archive.ts');
  const { restoreInstallation } = await import('../installation-restore.ts');
  const { activateInstallation, reviewInstallation } = await import('../installation-activation.ts');
  const scratch = mkdtempSync(`${dataDir}-restore-w13-`);
  try {
    await fixture.stop();
    const backup = await writeInstallationArchive(dataDir, join(scratch, 'backup.zip'));
    await fixture.restart();
    await proveOwner();
    const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src3' });
    expect({ status: forgot.status, notes: notes() }, `setup: the Settings Forget set every brought-over note aside ${JSON.stringify(forgot.body).slice(0, 200)}`).toEqual({ status: 200, notes: ALL.map(record => `${record}=1`) });
    await fixture.stop();
    // the fixture's start hooks live in the data folder, which the restore replaces: put back (fixture only), as W-ID2 does
    const hooks = readdirSync(dataDir).filter(name => name.startsWith('.verification-')).map(name => [join(dataDir, name), readFileSync(join(dataDir, name))] as const);
    await restoreInstallation(dataDir, backup.path, backup.sha256);
    activateInstallation(dataDir, reviewInstallation(dataDir).reviewHash, { acknowledgedNotice: true });
    for (const [file, text] of hooks) if (!existsSync(file)) writeFileSync(file, text);
    writeFileSync(join(dataDir, 'memcore-switch-on'), '');
    await fixture.restart();
    await proveOwner();
    expect(notes(), 'W13: after a restore of a backup from before the source Forget, a brought-over note an unkeyed install had set aside is active again').toEqual(ALL.map(record => `${record}=1`));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 600000);

// W15 (design-forgetd4 C5; arbiter WR6, Astra 9b0b9a96e3 High 1): a backup taken BEFORE the purge (its 1.0.24 rows still there, its core never
// saw a Forget), then an older build's purge with no keys, then the owner's Settings Forget of S, which can only hold (no key names S's pins).
// The real restore brings back that core with all five pins active and merges the replaced installation's source tombstone into the restored
// 1.0.24 rows (memory/restore.ts ends S's records). At the first start, before any turn: S's pins (R, its kid, the copy's record) are gone and
// the pins on S2/S3 stay active, none archived (the restored core is not a lost-keys core).
it('W15 RESTORE OF A PRE-PURGE BACKUP AFTER A HELD SOURCE FORGET: the first start takes S\'s pins out before any turn and keeps the others active', async () => {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dataDir, 'memcore.db')); try { return read(db); } finally { db.close(); } };
  const notes = () => core(db => db.prepare("SELECT record,archived FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => `${row.record}=${row.archived}`));
  expect(notes(), 'setup: the bring-over made the five pins, active').toEqual(ALL.map(record => `${record}=0`));
  const { writeInstallationArchive } = await import('../installation-archive.ts');
  const { restoreInstallation } = await import('../installation-restore.ts');
  const { activateInstallation, reviewInstallation } = await import('../installation-activation.ts');
  const scratch = mkdtempSync(`${dataDir}-restore-w15-`);
  try {
    await fixture.stop();
    const backup = await writeInstallationArchive(dataDir, join(scratch, 'backup.zip'));
    // the older build's purge, as in W7: content rows gone, a purge owed, no keys, no marker, no seen table (the pre-D1 on-disk shape)
    const legacy = new DatabaseSync(join(dataDir, 'messages.db'));
    try { legacy.exec('PRAGMA foreign_keys=OFF'); for (const table of ['memory_evidence', 'memory_derivations', 'memory_record_details', 'memory_records', 'memory_source_versions']) legacy.exec(`DELETE FROM ${table}`); } finally { legacy.close(); }
    core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); DELETE FROM legacy_purged; CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); db.exec('DROP TABLE IF EXISTS legacy_forget_keys; DROP TABLE IF EXISTS legacy_keys_kept; DROP TABLE IF EXISTS legacy_keys_lost; DROP TABLE IF EXISTS legacy_forget_seen'); });
    await fixture.restart();
    await proveOwner();
    const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src' });
    expect({ status: forgot.status, notes: notes() }, `setup: the Settings Forget of S set every brought-over note aside ${JSON.stringify(forgot.body).slice(0, 200)}`).toEqual({ status: 200, notes: ALL.map(record => `${record}=1`) });
    await fixture.stop();
    const hooks = readdirSync(dataDir).filter(name => name.startsWith('.verification-')).map(name => [join(dataDir, name), readFileSync(join(dataDir, name))] as const);
    await restoreInstallation(dataDir, backup.path, backup.sha256);
    activateInstallation(dataDir, reviewInstallation(dataDir).reviewHash, { acknowledgedNotice: true });
    for (const [file, text] of hooks) if (!existsSync(file)) writeFileSync(file, text);
    writeFileSync(join(dataDir, 'memcore-switch-on'), '');
    await fixture.restart();
    await proveOwner();
    expect(notes(), 'W15: after a restore of a pre-purge backup, a pin of the forgotten source S is active again (or a pin of S2/S3 was taken or set aside)').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 600000);

const FORGOTTEN_REVISION = ['w16-copied', 'w16-kid', 'w16-rec'];
const FORGOTTEN_SOURCE = [...FORGOTTEN_REVISION, 'w16-copy-new'];
const OWNER_NOTES = ['Keep the blue atlas.', 'Keep the paper calendar.', 'Keep the wooden compass.'];

function readDb<T>(file: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try { return use(db); } finally { db.close(); }
}

function seedUndoSource(db: DatabaseSync) {
  db.exec(`UPDATE memory_meta SET mode='active' WHERE id=1;
    INSERT INTO memory_scopes VALUES('w16-scope','conversation','w16-owner','[]',0);
    INSERT INTO memory_sources VALUES('w16-src','w16-scope','w16-thread','w16-src-msg',NULL,2,'undo-h','message','owner','ok',NULL,'active');
    INSERT INTO memory_source_versions VALUES('w16-src',1,'old-h','{"text":"The old workshop latch is brass."}',1),
      ('w16-src',2,'undo-h','{"text":"The new workshop latch is oak."}',2);`);
}

const coreSwitch = `
  const fs = await import('node:fs'); const path = await import('node:path');
  if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';
`;

async function undoFixture(purged: boolean, whole: boolean, count: number, withOwnerNotes = true, beforeRestore?: (db: DatabaseSync) => void) {
  await fixture?.close(); fixture = undefined;
  const server = fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: coreSwitch });
  await proveOwner();
  const created = await api('POST', '/api/bots', { name: 'Undo fixture' });
  expect(created.status).toBe(201);
  const bot = String(created.body.bot.id);
  const dir = server.info.dataDir;
  const legacyFile = join(dir, 'messages.db'), coreFile = join(dir, 'memcore.db');
  const core = <T>(use: (db: DatabaseSync) => T) => readDb(coreFile, use);
  const ledger = <T>(use: (db: DatabaseSync) => T) => readDb(legacyFile, use);
  const switchOn = join(dir, 'memcore-switch-on');
  const noteRecords = () => core(db => db.prepare("SELECT record FROM notes WHERE record LIKE 'legacy:%' AND archived=0 ORDER BY record").all().map(row => String(row.record)));
  const ownerNotes = () => core(db => db.prepare("SELECT DISTINCT text FROM notes WHERE (record IS NULL OR record NOT LIKE 'legacy:%') AND archived=0 ORDER BY text").all().map(row => String(row.text)));
  const { writeInstallationArchive } = await import('../installation-archive.ts');
  const { restoreInstallation, rollbackInstallationRestore } = await import('../installation-restore.ts');
  const { activateInstallation, reviewInstallation } = await import('../installation-activation.ts');
  const scratch = mkdtempSync(`${dir}-undo-`);
  try {
    await server.stop();
    ledger(seedUndoSource);
    const backup = await writeInstallationArchive(dir, join(scratch, 'backup.zip'));
    ledger(db => db.exec("PRAGMA foreign_keys=OFF; DELETE FROM memory_source_versions; DELETE FROM memory_sources; DELETE FROM memory_scopes WHERE id='w16-scope'"));
    seedLegacy(legacyFile);
    const other = Array.from({ length: count + 10 }, (_, n) => `w16-control-${n}`);
    ledger(db => {
      db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
      db.prepare("UPDATE memory_scopes SET kind='bot',owner_key=? WHERE id='w16-scope'").run(bot);
      // The older evidence is on the copy, while the control copy cites only S@2.
      db.exec(`UPDATE memory_sources SET revision=2,content_hash='undo-h' WHERE id='w16-src';
        INSERT INTO memory_source_versions VALUES('w16-src',2,'undo-h','{"text":"The new workshop latch is oak."}',2);
        UPDATE memory_evidence SET source_id='w16-copy' WHERE record_id='w16-rec';
        INSERT INTO memory_sources VALUES('w16-new','w16-scope','w16-thread','w16-new-msg',NULL,1,'new-h','bring-in','owner','ok',NULL,'active');
        INSERT INTO memory_source_versions VALUES('w16-new',1,'new-h','{"text":"The new latch is oak.","broughtFrom":{"sources":[{"id":"w16-src","revision":2}]}}',2);
        INSERT INTO memory_records SELECT 'w16-copy-new',version,scope_id,kind,'The new latch is oak.',assertion,state,owner_pinned,valid_from,NULL,NULL,created_at FROM memory_records WHERE id='w16-copied';
        INSERT INTO memory_evidence VALUES('w16-copy-new',1,'w16-new',1,0,4);`);
      const put = db.prepare("INSERT INTO memory_records SELECT ?,version,scope_id,kind,?,assertion,state,owner_pinned,valid_from,NULL,NULL,created_at FROM memory_records WHERE id='w16-keep-ash'");
      const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,'w16-src3',1,0,4)");
      for (const id of other) { put.run(id, `Unrelated fixture note ${id}.`); evidence.run(id); }
      db.exec('COMMIT');
    });
    writeFileSync(switchOn, '');
    await server.restart();
    await proveOwner();
    const records = (ids: string[]) => ids.map(id => `legacy:${id}:1`).sort();
    const original = [...ALL, ...records(['w16-copy-new', ...other])].sort();
    expect(noteRecords(), 'setup: all original pins were brought over').toEqual(original);
    for (const [index, note] of (withOwnerNotes ? OWNER_NOTES : []).entries()) {
      const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: `undo-keep-${index}`, text: note });
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    }
    await server.stop();
    if (purged) {
      core(db => db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); INSERT OR IGNORE INTO legacy_purge_owed VALUES(1,1)'));
      await server.restart();
      expect(ledger(db => db.prepare('SELECT count(*) AS n FROM memory_records').get()?.n), 'setup: original was purged, keeping its keyed pins').toBe(0);
      expect(noteRecords()).toEqual(original);
      await server.stop();
    }
    if (beforeRestore) ledger(beforeRestore);
    const hooks = readdirSync(dir).filter(name => name.startsWith('.verification-')).map(name => [join(dir, name), readFileSync(join(dir, name))] as const);
    const start = async () => {
      for (const [file, text] of hooks) if (!existsSync(file)) writeFileSync(file, text);
      writeFileSync(switchOn, '');
      await server.restart();
      await proveOwner();
    };
    await restoreInstallation(dir, backup.path, backup.sha256);
    activateInstallation(dir, reviewInstallation(dir).reviewHash, { acknowledgedNotice: true });
    await start();
    expect(noteRecords(), 'setup: restored copy never had the original pins').toEqual([]);
    const revision = whole ? undefined : 1;
    const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src', revision });
    expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
    await server.stop();
    const undone = rollbackInstallationRestore(dir);
    expect(undone.status).toBe('rolled-back');
    expect(ledger(db => db.prepare("SELECT revision FROM memory_tombstones WHERE target_type='source' AND target_id='w16-src' AND reason='owner-forget'").all()))
      .toEqual([{ revision: revision ?? null }]);
    expect(noteRecords(), 'setup: Undo put the original file back before any open').toEqual(original);
    const removed = records(whole ? FORGOTTEN_SOURCE : FORGOTTEN_REVISION);
    return { dir, bot, ledger, core, start, noteRecords, ownerNotes, removed, kept: original.filter(record => !removed.includes(record)) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

it.each([
  { purged: false, whole: false, count: 10 },
  { purged: true, whole: false, count: 10 },
  { purged: false, whole: true, count: 10 },
  { purged: true, whole: true, count: 10 },
  { purged: false, whole: false, count: 1000 },
  { purged: true, whole: false, count: 1000 },
  { purged: false, whole: true, count: 1000 },
  { purged: true, whole: true, count: 1000 },
])('W19 Undo brings back a core from before a source Forget (purged=$purged whole=$whole N=$count)', async ({ purged, whole, count }) => {
  const undo = await undoFixture(purged, whole, count);
  await undo.start();
  const forgotten = undo.core(db => db.prepare("SELECT id FROM forgotten_ids WHERE kind='record' ORDER BY id").all().map(row => String(row.id)));
  expect({ active: undo.noteRecords(), forgotten, owner: undo.ownerNotes() }, 'W19: Undo and start must erase the forgotten pins and keep the surviving notes').toEqual({
    active: undo.kept, forgotten: undo.removed, owner: [...OWNER_NOTES].sort(),
  });
}, 600000);

// W23u (design-forgetd4 W23 through the real restore and Undo): before the restore, an owner edit in O's 1.0.24 file ended the windlecombe pin's record
// (v1 ended, an active v2 carries the surviving words); that record has no evidence path to S. Restore B, Forget S in B, Undo, start: C5 arm (a) takes
// only the ended records S's closure reaches.
it.each([{ whole: false, count: 10 }, { whole: true, count: 1000 }])('W23u AN OWNER EDIT ENDED A RECORD WITH NO EVIDENCE ON S, THEN RESTORE, FORGET S AND UNDO (whole=$whole N=$count): the start takes S\'s pins and keeps the edited note', async ({ whole, count }) => {
  const undo = await undoFixture(false, whole, count, true, db => {
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    db.exec("UPDATE memory_records SET state='deleted' WHERE id='w16-keep-windle' AND version=1");
    db.exec("INSERT INTO memory_records SELECT id,2,scope_id,kind,'The windlecombe orchard gate stays shut.',assertion,'active',owner_pinned,valid_from,NULL,NULL,created_at FROM memory_records WHERE id='w16-keep-windle' AND version=1");
    db.exec('COMMIT');
  });
  expect(undo.kept, 'setup: the edited note is one of the pins that must stay').toContain('legacy:w16-keep-windle:1');
  await undo.start();
  expect({ active: undo.noteRecords(), owner: undo.ownerNotes() }, 'W23u: after the Undo the start left one of S\'s pins active, or removed the owner-edited note (no evidence on S) or another note').toEqual({
    active: undo.kept, owner: [...OWNER_NOTES].sort(),
  });
}, 600000);

it.each([10, 1000])('W17 step back immediately after Undo (N=%i)', async count => {
  // no team notes: a live note without a bot makes the step back refuse (step-back.ts refuseUnexportableStepBackNotes)
  const undo = await undoFixture(true, false, count, false);
  const { installationRecoveryCommand } = await import('../installation-recovery-command.ts');
  const result = await installationRecoveryCommand(['memory-downgrade', '--data-dir', undo.dir, '--to', '14']);
  expect(result.operation).toBe('memory-step-back');
  const file = join(undo.dir, 'workspaces', undo.bot, 'memory', 'from-1.0.25.md');
  const exported = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const carried = undo.ledger(db => db.prepare("SELECT target_id FROM memory_tombstones WHERE reason='memcore-forgotten-id' AND target_id LIKE 'memcore:record:legacy:w16-%' ORDER BY target_id").all().map(row => String(row.target_id)));
  expect({ leaked: /5512|The north door number/.test(exported), healthy: exported.includes('The new latch is oak.') && exported.includes(`Unrelated fixture note w16-control-${count + 9}.`), carried }, 'W17: the exported notebook and the kept Forgotten IDs must reflect the source Forget').toEqual({
    leaked: false, healthy: true, carried: undo.removed.map(record => `memcore:record:${record}`),
  });
}, 600000);

// design-forgetd4 rows W14, W16, W16n, W22, W18, W20 (r20). Each starts from the real bring-over (seedLegacy, switch on, start), stops, and puts the
// core in the row's on-disk state while stopped (the pre-D1 fixture shape: marker tables and legacy_forget_seen dropped). The next start is the
// entry point: server/index.ts memcoreOpenAtStart -> memory/routes.ts:140 -> memcore/door.ts openMemcore (C1 classifyLegacyKeys, C5
// reconcileForgottenSources, before `opened` is set).
async function broughtOver(preload = '', count = 0) {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: coreSwitch + preload });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  // the design's scale rows: count + 10 more pinned records on S3 (as undoFixture's controls), brought over beside the five
  if (count) readDb(join(dataDir, 'messages.db'), db => {
    const put = db.prepare("INSERT INTO memory_records SELECT ?,version,scope_id,kind,?,assertion,state,owner_pinned,valid_from,NULL,NULL,created_at FROM memory_records WHERE id='w16-keep-ash'");
    const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,'w16-src3',1,0,4)");
    db.exec('BEGIN'); for (let n = 0; n < count + 10; n++) { put.run(`wn-ctl-${n}`, `Unrelated fixture note wn-ctl-${n}.`); evidence.run(`wn-ctl-${n}`); } db.exec('COMMIT');
  });
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const core = <T>(read: (db: DatabaseSync) => T): T => readDb(join(dataDir, 'memcore.db'), read);
  const ledger = <T>(read: (db: DatabaseSync) => T): T => readDb(join(dataDir, 'messages.db'), read);
  const notes = () => core(db => db.prepare("SELECT record,archived FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => `${row.record}=${row.archived}`));
  const epochs = () => core(db => Number(db.prepare('SELECT coalesce(sum(n),0) AS n FROM note_epoch').get()?.n));
  expect(notes(), 'setup: the bring-over made the five pins, active').toEqual(ALL.map(record => `${record}=0`));
  const epochsAtBringOver = epochs();
  await fixture.stop();
  const tombstone = (id: string, type: 'source' | 'record', target: string, revision: number | null, reason: string) => ledger(db => {
    db.prepare('INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES(?,?,?,?,NULL,0,?,?)').run(id, type, target, revision, reason, T);
  });
  // the pre-D1 core: no kept/lost marker, no seen set, no keys (a core a build before design-forgetd4 wrote)
  const preD1 = () => core(db => db.exec('DROP TABLE IF EXISTS legacy_keys_kept; DROP TABLE IF EXISTS legacy_keys_lost; DROP TABLE IF EXISTS legacy_forget_seen; DROP TABLE IF EXISTS legacy_forget_keys; DROP TABLE IF EXISTS legacy_forget_reach'));
  // the state a pre-D1 purge leaves: the 1.0.24 content rows gone and legacy_purged written (L1)
  const purgedWithoutKeys = () => {
    ledger(db => { db.exec('PRAGMA foreign_keys=OFF'); for (const table of ['memory_evidence', 'memory_derivations', 'memory_record_details', 'memory_records', 'memory_source_versions']) db.exec(`DELETE FROM ${table}`); });
    core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purged(one,at) VALUES(1,?)').run(T); });
  };
  const rows = (table: string, column: string) => core(db => db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table) ? db.prepare(`SELECT ${column} AS v FROM ${table}`).all().map(row => String(row.v)) : []);
  const markers = () => ({ lost: rows('legacy_keys_lost', 'one').length, kept: rows('legacy_keys_kept', 'one').length });
  return { dataDir, core, ledger, notes, epochs, epochsAtBringOver, tombstone, preD1, purgedWithoutKeys, rows, markers };
}

it('W16 UPGRADE ONTO A PRE-D1 CORE PURGED WITH NO KEYS, AN OWNER SOURCE FORGET ALREADY IN messages.db: the first open sets every brought-over note aside before any turn', async () => {
  const f = await broughtOver();
  f.preD1(); f.purgedWithoutKeys();
  f.tombstone('w16-tomb-s3', 'source', 'w16-src3', null, 'owner-forget');
  await fixture!.restart();
  await proveOwner();
  expect(f.notes(), 'W16: on the first open after the upgrade, a brought-over note nothing can name is still active although an owner source Forget stands').toEqual(ALL.map(record => `${record}=1`));
  expect(f.epochs(), 'W16: the bots that lost a note had their epoch bumped').toBeGreaterThan(f.epochsAtBringOver);
  expect(f.markers(), 'W16: C1 classified the purged pre-D1 core LOST').toEqual({ lost: 1, kept: 0 });
}, 600000);

// N=1000 (design-forgetd4 fixture state): 1000 more brought-over notes plus 10 on another source, and 1000 more non-matching tombstones of both kinds
it.each([0, 1000])('W16n THE SAME LOST CORE WITH ONLY NON-MATCHING TOMBSTONES (a record tombstone, a source tombstone of reason forgotten-copy; N=%i more): two opens archive nothing and bump no epoch', async count => {
  const f = await broughtOver('', count);
  f.preD1(); f.purgedWithoutKeys();
  f.tombstone('w16-tomb-rec', 'record', 'w16-rec', 1, 'owner-forget');
  f.tombstone('w16-tomb-copy', 'source', 'w16-src3', null, 'forgotten-copy');
  for (let n = 0; n < count; n++) f.tombstone(`w16n-tomb-${n}`, n % 2 ? 'record' : 'source', n % 2 ? `wn-ctl-${n}` : 'w16-src3', n % 2 ? 1 : null, n % 2 ? 'owner-forget' : 'forgotten-copy');
  await fixture!.restart();
  await fixture!.restart();
  await proveOwner();
  // the same shape is LOST in W16, so on this build only the tombstone filter (target_type='source' AND reason='owner-forget') keeps the hold off
  expect([f.notes(), f.epochs()], 'W16n: a record tombstone or a forgotten-copy source tombstone set brought-over notes aside or bumped an epoch').toEqual([ALL.map(record => `${record}=0`), f.epochsAtBringOver]);
  expect(f.core(db => Number(db.prepare("SELECT count(DISTINCT record) AS n FROM notes WHERE record LIKE 'legacy:wn-ctl-%' AND archived=0").get()?.n)), 'W16n: a scale note was set aside').toBe(count ? count + 10 : 0);
}, 600000);

it('W22 FIRST OPEN OF A KEPT CORE WITH A 1.0.24-ERA OWNER SOURCE FORGET AND A REACH ROW NAMING ONE OF ITS NOTES: nothing is removed, the tombstone is marked seen', async () => {
  const f = await broughtOver();
  // a core written before legacy_forget_seen existed; the 1.0.24 Forget of S2 was applied by the build that wrote it (1.0.24 kept R2 live)
  f.core(db => { db.exec('DROP TABLE IF EXISTS legacy_forget_seen; CREATE TABLE IF NOT EXISTS legacy_forget_reach(source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, PRIMARY KEY(source_id,source_revision,record_id,record_version)) WITHOUT ROWID'); db.exec("INSERT OR IGNORE INTO legacy_forget_reach VALUES('w16-src2',1,'w16-keep-windle',1)"); });
  f.tombstone('w16-tomb-s2', 'source', 'w16-src2', null, 'owner-forget');
  await fixture!.restart();
  await proveOwner();
  expect(f.notes(), 'W22: the first open replayed an older owner Forget through reach and removed a note 1.0.24 kept live').toEqual(ALL.map(record => `${record}=0`));
  expect(f.rows('legacy_forget_seen', 'tombstone_id'), 'W22: the first open marked the existing owner-forget tombstone seen').toEqual(['w16-tomb-s2']);
}, 600000);

it('W14 A PRE-D1 CORE WITH A PURGE OWED AND ITS 1.0.24 RECORDS STILL THERE: C1 says KEPT, this open\'s purge keys the notes, a source Forget takes exactly S\'s pins and holds nothing', async () => {
  const f = await broughtOver();
  f.preD1();
  f.core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(T); });
  // exactly ONE brought-over record is still in the 1.0.24 file (the design row): one is enough to prove no purge ever committed (all or nothing)
  f.ledger(db => db.exec("PRAGMA foreign_keys=OFF; DELETE FROM memory_record_details WHERE record_id<>'w16-keep-ash'; DELETE FROM memory_records WHERE id<>'w16-keep-ash'"));
  await fixture!.restart();
  await proveOwner();
  expect(f.core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the owed purge ran at this open').toBe(1);
  const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src' });
  expect(forgot.status, `setup: the Settings Forget answers ${JSON.stringify(forgot.body)}`).toBe(200);
  expect(f.notes(), 'W14: the Forget of S took exactly R, its kid and the copied record; the windlecombe and ashcombe pins stay active').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
  expect(forgot.body?.pending ?? [], 'W14: a core whose 1.0.24 records were still there at the first open answered legacy-notes-held (classified lost)').not.toContain('legacy-notes-held');
  expect(f.markers(), 'W14: C1 wrote KEPT').toEqual({ lost: 0, kept: 1 });
}, 600000);

// The N=1000-tombstone first-open rows of W16 and W14 (design-forgetd4 counted unit): 999 owner-forget tombstones of other sources, plus S3's in W16.
// W14 adds none on a fixture source: there the purge keys the notes, and the removal step (legacy-removal.ts) rightly takes a note whose own source a
// tombstone ends (1.0.24 had ended it), which is not this row's subject.
// A test-side counter (the preload, main thread) counts C5's tombstone scans and seen-set probes per server process; time is logged, never asserted
// (MAIN-RULING local-memory-budget: no bound stops a start). Counted unit: one scan per open; no probe at a first open, one probe per id after.
const c5Counter = `
  const { DatabaseSync } = await import('node:sqlite');
  const prepare = DatabaseSync.prototype.prepare;
  const count = { scans: 0, probes: 0 }; let due = false;
  const flush = () => { due = false; fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'c5-count.json'), JSON.stringify(count)); };
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest), text = String(sql);
    const kind = text.startsWith('SELECT 1 FROM legacy_forget_seen WHERE tombstone_id') ? 'probes' : text.includes("FROM memory_tombstones WHERE target_type='source' AND reason='owner-forget'") ? 'scans' : null;
    if (!kind) return statement;
    const method = kind === 'probes' ? 'get' : 'all', call = statement[method];
    statement[method] = function (...args) { count[kind]++; if (!due) { due = true; setImmediate(flush); } return call.apply(this, args); };
    return statement;
  };`;
it.each(['W16', 'W14'] as const)('W1000 %s WITH 1000 OWNER-FORGET TOMBSTONES: the first open holds (W16) or removes nothing (W14) with one scan and no probe; the next open probes each id once and changes no note', async arm => {
  const f = await broughtOver(c5Counter);
  f.preD1();
  if (arm === 'W16') f.purgedWithoutKeys();
  else {
    f.core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(T); });
    f.ledger(db => db.exec("PRAGMA foreign_keys=OFF; DELETE FROM memory_record_details WHERE record_id<>'w16-keep-ash'; DELETE FROM memory_records WHERE id<>'w16-keep-ash'"));
  }
  f.ledger(db => {
    const add = db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES(?,'source',?,NULL,NULL,0,'owner-forget',?)");
    db.exec('BEGIN'); for (let i = 0; i < 999; i++) add.run(`w1000-tomb-${i}`, `w1000-other-${i}`, T); add.run('w1000-tomb-last', arm === 'W16' ? 'w16-src3' : 'w1000-other-999', T); db.exec('COMMIT');
  });
  const counted = async () => {
    rmSync(join(f.dataDir, 'c5-count.json'), { force: true });
    const at = performance.now();
    await fixture!.restart();
    const ms = Math.round(performance.now() - at);
    await proveOwner();
    const file = join(f.dataDir, 'c5-count.json'), count = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { scans: 0, probes: 0 }) as { scans: number; probes: number };
    console.log(`${arm} N=1000 tombstones: start ${ms} ms, C5 ${count.scans} scan(s) ${count.probes} probe(s)`);
    return count;
  };
  const first = await counted();
  expect(f.notes(), `${arm} N=1000: the first open set aside (W16) or kept (W14) the wrong notes`).toEqual(ALL.map(record => `${record}=${arm === 'W16' ? 1 : 0}`));
  expect([first, f.rows('legacy_forget_seen', 'tombstone_id').length], `${arm} N=1000: the first open's C5 cost (one scan, no probe) or its seen set`).toEqual([{ scans: 1, probes: 0 }, 1000]);
  const second = await counted();
  expect(second, `${arm} N=1000: an open with every tombstone seen made more than one scan and one probe per id`).toEqual({ scans: 1, probes: 1000 });
  expect(f.notes(), `${arm} N=1000: the second open changed a note`).toEqual(ALL.map(record => `${record}=${arm === 'W16' ? 1 : 0}`));
}, 600000);

// W16 and W22 at the design's scale: N=1000 brought-over notes plus 10 on another source, and 3 owner-saved notes (remember, through the route) that
// no hold or reconcile may touch.
it.each(['W16', 'W22'] as const)('WN %s AT N=1000 BROUGHT-OVER NOTES, 10 ON OTHER SOURCES AND 3 OWNER NOTES: the LOST first open holds every brought-over note (W16) or the first open removes none (W22); the owner notes stay active', async arm => {
  const f = await broughtOver('', 1000);
  await fixture!.restart();
  await proveOwner();
  for (const [index, text] of OWNER_NOTES.entries()) {
    const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: `wn-keep-${index}`, text });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  }
  await fixture!.stop();
  if (arm === 'W16') { f.preD1(); f.purgedWithoutKeys(); f.tombstone('w16-tomb-s3', 'source', 'w16-src3', null, 'owner-forget'); }
  else {
    f.core(db => { db.exec('DROP TABLE IF EXISTS legacy_forget_seen; CREATE TABLE IF NOT EXISTS legacy_forget_reach(source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, PRIMARY KEY(source_id,source_revision,record_id,record_version)) WITHOUT ROWID'); db.exec("INSERT OR IGNORE INTO legacy_forget_reach VALUES('w16-src2',1,'w16-keep-windle',1)"); });
    f.tombstone('w16-tomb-s2', 'source', 'w16-src2', null, 'owner-forget');
  }
  await fixture!.restart();
  await proveOwner();
  const state = f.core(db => ({
    held: Number(db.prepare("SELECT count(DISTINCT record) AS n FROM notes WHERE record LIKE 'legacy:%' AND archived=1").get()?.n),
    active: Number(db.prepare("SELECT count(DISTINCT record) AS n FROM notes WHERE record LIKE 'legacy:%' AND archived=0").get()?.n),
    owner: db.prepare("SELECT DISTINCT text FROM notes WHERE (record IS NULL OR record NOT LIKE 'legacy:%') AND archived=0 ORDER BY text").all().map(row => String(row.text)),
  }));
  expect(state, `${arm} N=1000: the open held or removed the wrong brought-over notes, or touched an owner note`).toEqual({ held: arm === 'W16' ? 1015 : 0, active: arm === 'W16' ? 0 : 1015, owner: [...OWNER_NOTES].sort() });
}, 600000);

it('W18 C5 THROWS AT THE OPEN: the start stops with the error, no note is served; with the fault gone the next start applies the Forget', async () => {
  const f = await broughtOver();
  // the seen commit (C5 step 5) cannot be written: a trigger that aborts every seen insert (INSERT OR IGNORE does not skip a RAISE(ABORT)),
  // and a new owner Forget of S2 to apply
  f.core(db => db.exec("CREATE TABLE IF NOT EXISTS legacy_forget_seen(tombstone_id TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TRIGGER w18_fault BEFORE INSERT ON legacy_forget_seen BEGIN SELECT RAISE(ABORT,'w18 seen fault'); END"));
  f.tombstone('w16-tomb-s2', 'source', 'w16-src2', null, 'owner-forget');
  const failed = await fixture!.restart().then(() => null, (error: Error) => error);
  const log = failed ? readFileSync(/; see (\S+)$/m.exec(failed.message)?.[1] ?? '', 'utf8') : '';
  expect(failed, 'W18: a start whose open-time reconcile (C5) threw still came up and served the notes').toBeInstanceOf(Error);
  expect(log, 'W18: the start stopped on the reconcile error itself').toMatch(/w18 seen fault/);
  f.core(db => db.exec('DROP TRIGGER w18_fault'));
  await fixture!.restart();
  await proveOwner();
  expect(f.core(db => db.prepare('SELECT tombstone_id FROM legacy_forget_seen').all().map(row => String(row.tombstone_id))), 'W18: the next start ran the reconcile again').toEqual(['w16-tomb-s2']);
}, 600000);

// W18 second arms (design (b), the faults before the seen commit): C5 step 3 (the owner-Forget body removing S's real pins) and C5 step 4 (the hold on a
// LOST core). The fault is a core trigger that aborts the write that step makes; nothing else at the open deletes or archives a brought-over note before C5.
it('W18f C5 THROWS IN THE FORGET OF REAL PINS: the start stops, S\'s pins and the seen set are untouched; with the fault gone the next start takes the pins', async () => {
  const f = await broughtOver();
  // the state a merge leaves in the 1.0.24 file (W23): S's own records ended, and the Forget's owner-forget tombstone this core never saw
  f.ledger(db => db.exec("PRAGMA foreign_keys=OFF; UPDATE memory_records SET state='deleted' WHERE id IN ('w16-rec','w16-kid','w16-copied') AND version=1; UPDATE memory_sources SET state='deleted' WHERE id='w16-copy'"));
  f.tombstone('w16-tomb-s', 'source', 'w16-src', null, 'owner-forget');
  f.core(db => db.exec("CREATE TRIGGER w18f_fault BEFORE DELETE ON notes WHEN old.record LIKE 'legacy:w16-%' BEGIN SELECT RAISE(ABORT,'w18f forget fault'); END"));
  const failed = await fixture!.restart().then(() => null, (error: Error) => error);
  const log = failed ? readFileSync(/; see (\S+)$/m.exec(failed.message)?.[1] ?? '', 'utf8') : '';
  expect(failed, 'W18f: a start whose open-time forget of S\'s pins threw still came up and served the notes').toBeInstanceOf(Error);
  expect(log, 'W18f: the start stopped on the forget error itself').toMatch(/w18f forget fault/);
  expect([f.notes(), f.rows('legacy_forget_seen', 'tombstone_id')], 'W18f: the failed forget marked S\'s tombstone seen (the next start would skip it) or left a partial removal').toEqual([ALL.map(record => `${record}=0`), []]);
  f.core(db => db.exec('DROP TRIGGER w18f_fault'));
  await fixture!.restart();
  await proveOwner();
  expect(f.notes(), 'W18f: the next start did not apply the Forget of S').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
  expect(f.rows('legacy_forget_seen', 'tombstone_id'), 'W18f: the next start marked S\'s tombstone seen').toEqual(['w16-tomb-s']);
}, 600000);

it('W18h C5 THROWS IN THE HOLD ON A LOST CORE: the start stops, no note is set aside and nothing is marked seen; with the fault gone the next start holds every brought-over note', async () => {
  const f = await broughtOver();
  f.preD1(); f.purgedWithoutKeys();
  f.tombstone('w16-tomb-s3', 'source', 'w16-src3', null, 'owner-forget');
  f.core(db => db.exec("CREATE TRIGGER w18h_fault BEFORE UPDATE OF archived ON notes WHEN old.record LIKE 'legacy:w16-%' BEGIN SELECT RAISE(ABORT,'w18h hold fault'); END"));
  const failed = await fixture!.restart().then(() => null, (error: Error) => error);
  const log = failed ? readFileSync(/; see (\S+)$/m.exec(failed.message)?.[1] ?? '', 'utf8') : '';
  expect(failed, 'W18h: a start whose open-time hold threw still came up and served the notes').toBeInstanceOf(Error);
  expect(log, 'W18h: the start stopped on the hold error itself').toMatch(/w18h hold fault/);
  expect([f.notes(), f.epochs(), f.rows('legacy_forget_seen', 'tombstone_id')], 'W18h: the failed hold left a partial hold, a bumped epoch or a seen mark').toEqual([ALL.map(record => `${record}=0`), f.epochsAtBringOver, []]);
  f.core(db => db.exec('DROP TRIGGER w18h_fault'));
  await fixture!.restart();
  await proveOwner();
  expect([f.notes(), f.rows('legacy_forget_seen', 'tombstone_id')], 'W18h: the next start did not hold the brought-over notes or mark the tombstone seen').toEqual([ALL.map(record => `${record}=1`), ['w16-tomb-s3']]);
}, 600000);

it.each([0, 1000])('W20 A QUIET OPEN: with every owner-forget tombstone already seen, the open-time reconcile writes nothing to the core file (N=%i more notes and seen tombstones)', async count => {
  const f = await broughtOver('', count);
  f.tombstone('w16-tomb-none', 'source', 'w16-no-such-source', null, 'owner-forget');
  for (let n = 0; n < count; n++) f.tombstone(`w20-tomb-${n}`, 'source', `w20-no-such-source-${n}`, null, 'owner-forget');
  await fixture!.restart();
  expect(f.rows('legacy_forget_seen', 'tombstone_id').length, 'setup: the first start marked every tombstone seen').toBe(count + 1);
  expect(f.rows('legacy_forget_seen', 'tombstone_id'), 'setup: the first start marked the tombstone seen').toContain('w16-tomb-none');
  await fixture!.stop();
  // test-side observers of every table C5 writes (its seen set, the notes it forgets or holds, the epochs it bumps); the counter is the only write they make
  f.core(db => {
    db.exec('CREATE TABLE w20_writes(at TEXT)');
    db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)');
    const all = ['INSERT', 'UPDATE', 'DELETE'] as const;
    // also everything the owner-Forget body writes (index.forget: forgotten ids, the purge owed through beforeForget) and both markers
    const tables = ['legacy_forget_seen', 'notes', 'note_epoch', 'legacy_purge_owed', 'legacy_purged', 'legacy_keys_kept', 'legacy_keys_lost', 'forgotten_ids'].filter(table => db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table));
    for (const table of tables)
      for (const event of all) db.exec(`CREATE TRIGGER w20_${table}_${event} AFTER ${event} ON ${table} BEGIN INSERT INTO w20_writes VALUES('${table} ${event}'); END`);
  });
  await fixture!.restart();
  await fixture!.stop();
  expect(f.rows('w20_writes', 'at'), 'W20: a start with no new owner-forget tombstone wrote to the seen set, the notes or the epochs').toEqual([]);
}, 600000);

it.each([0, 1000])('W19r RESTORE OF A PRE-FORGET BACKUP, UNPURGED CORE (N=%i more notes): after a Forget of S@1, restoring the copy taken before it leaves none of S@1\'s pins active at the first start', async count => {
  const f = await broughtOver('', count);
  const server = fixture!;
  const { writeInstallationArchive } = await import('../installation-archive.ts');
  const { restoreInstallation } = await import('../installation-restore.ts');
  const { activateInstallation, reviewInstallation } = await import('../installation-activation.ts');
  const scratch = mkdtempSync(`${f.dataDir}-w19r-`);
  try {
    const backup = await writeInstallationArchive(f.dataDir, join(scratch, 'backup.zip'));
    const hooks = readdirSync(f.dataDir).filter(name => name.startsWith('.verification-')).map(name => [join(f.dataDir, name), readFileSync(join(f.dataDir, name))] as const);
    const start = async () => {
      for (const [file, text] of hooks) if (!existsSync(file)) writeFileSync(file, text);
      writeFileSync(join(f.dataDir, 'memcore-switch-on'), '');
      await server.restart();
      await proveOwner();
    };
    await start();
    const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src', revision: 1 });
    expect(forgot.status, `setup: the Settings Forget answers ${JSON.stringify(forgot.body)}`).toBe(200);
    expect(f.notes(), 'setup: the Forget of S@1 took its pins in the original').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
    await server.stop();
    await restoreInstallation(f.dataDir, backup.path, backup.sha256);
    activateInstallation(f.dataDir, reviewInstallation(f.dataDir).reviewHash, { acknowledgedNotice: true });
    await start();
    expect(f.notes(), 'W19r: a restore of the copy taken before the Forget of S@1 brought one of its pins back active at the first start').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
    expect(f.core(db => Number(db.prepare("SELECT count(DISTINCT record) AS n FROM notes WHERE record LIKE 'legacy:wn-ctl-%' AND archived=0").get()?.n)), 'W19r: a scale note on another source was lost or set aside').toBe(count ? count + 10 : 0);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 600000);

// W19c (Fable :44614 NOTE (b)): the restore-side carry on its own. A 1.0.24 RECORD tombstone (owner-forget) is one C5 never reads (it takes source
// tombstones only, and W16n shows an open leaves notes on a tombstoned record active), so only the carry's tombstone match
// (memcore/restore-forgets.ts carryCoreOwnForgets) takes the pin out of a restored copy taken before it. Control on base: the carry predates this lane.
// The tombstone names windle (S2): the scale records rest on ash's own S3 span, so a tombstone on ash takes them too as copies (restore.ts forgetClosureSql).
// Fable :44632: the revision-null arm (a tombstone on every version of the record) is driven too, and the scale line comes first, so a carry
// that takes every note of the tombstoned revision (the id match dropped) stops there and the pin line stays the record match's own. The
// revision-2 arm tombstones a version the pin does not rest on (it rests on windle:1), so that pin stays active: a carry deaf to the revision over-forgets.
it.each([[0, 1], [1000, 1], [0, null], [0, 2]] as const)('W19c RESTORE OF A BACKUP TAKEN BEFORE A 1.0.24 RECORD TOMBSTONE (N=%i more notes, revision %s): the restored core keeps no active pin on the tombstoned record at the first start', async (count, revision) => {
  const f = await broughtOver('', count);
  const server = fixture!;
  const { writeInstallationArchive } = await import('../installation-archive.ts');
  const { restoreInstallation } = await import('../installation-restore.ts');
  const { activateInstallation, reviewInstallation } = await import('../installation-activation.ts');
  const scratch = mkdtempSync(`${f.dataDir}-w19c-`);
  try {
    const backup = await writeInstallationArchive(f.dataDir, join(scratch, 'backup.zip'));
    const hooks = readdirSync(f.dataDir).filter(name => name.startsWith('.verification-')).map(name => [join(f.dataDir, name), readFileSync(join(f.dataDir, name))] as const);
    f.tombstone('w19c-tomb-windle', 'record', 'w16-keep-windle', revision, 'owner-forget');
    await restoreInstallation(f.dataDir, backup.path, backup.sha256);
    activateInstallation(f.dataDir, reviewInstallation(f.dataDir).reviewHash, { acknowledgedNotice: true });
    for (const [file, text] of hooks) if (!existsSync(file)) writeFileSync(file, text);
    writeFileSync(join(f.dataDir, 'memcore-switch-on'), '');
    await server.restart();
    await proveOwner();
    expect(f.core(db => Number(db.prepare("SELECT count(DISTINCT record) AS n FROM notes WHERE record LIKE 'legacy:wn-ctl-%' AND archived=0").get()?.n)), 'W19c: a scale note on another record was lost or set aside').toBe(count ? count + 10 : 0);
    expect(f.notes(), 'W19c: a restore of the copy taken before the record tombstone brought the tombstoned record\'s pin back active at the first start, or took a pin on another revision').toEqual(ALL.filter(record => revision === 2 || record !== 'legacy:w16-keep-windle:1').map(record => `${record}=0`));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 600000);

// W23 (Astra design pass-3 H1): an owner edit ended a brought-over note's record for one line (memory/forget.ts, restore.ts: the record is ended and an
// active successor carries the surviving words) although that record has no evidence path to S. The state a merge leaves in the 1.0.24 file (S's own
// records ended by the Forget, the edited record ended with its successor, the Forget's owner-forget tombstone) is seeded while stopped; the start
// applies the new tombstone (C5 step 2 (a): closure AND ended). Then an owed purge and a restart.
it('W23 AN OWNER EDIT ENDED A RECORD WITH NO EVIDENCE ON S: the open that applies S\'s Forget takes only S\'s own pins, and the edited note stays through the purge', async () => {
  const f = await broughtOver();
  f.ledger(db => {
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    db.exec("UPDATE memory_records SET state='deleted' WHERE id IN ('w16-rec','w16-kid','w16-copied') AND version=1; UPDATE memory_sources SET state='deleted' WHERE id='w16-copy'");
    db.exec("UPDATE memory_records SET state='deleted' WHERE id='w16-keep-windle' AND version=1");
    db.exec("INSERT INTO memory_records SELECT id,2,scope_id,kind,'The windlecombe orchard gate stays shut.',assertion,'active',owner_pinned,valid_from,NULL,NULL,created_at FROM memory_records WHERE id='w16-keep-windle' AND version=1");
    db.exec('COMMIT');
  });
  f.tombstone('w16-tomb-s', 'source', 'w16-src', null, 'owner-forget');
  await fixture!.restart();
  await proveOwner();
  expect(f.notes(), 'W23: the open that applied the Forget of S removed a note whose record an owner edit ended but which has no evidence path to S, or left one of S\'s pins').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
  await fixture!.stop();
  f.core(db => { db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)'); db.prepare('INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(T); });
  await fixture!.restart();
  await proveOwner();
  expect(f.core(db => Number(db.prepare('SELECT count(*) AS n FROM legacy_purged').get()?.n)), 'setup: the owed purge ran').toBe(1);
  expect(f.notes(), 'W23: after the purge and a restart, the edited note is still there and S\'s pins stay gone').toEqual(['legacy:w16-keep-ash:1=0', 'legacy:w16-keep-windle:1=0']);
}, 600000);

// W22b (Astra 8fae14f404 High, data loss on retry): a first open stopped after the seen table exists but before its ids commit. The fault is test-side:
// the preload (main thread, before the server loads) fails the seen insert while a marker file exists, as an I/O error at C5 step 5 would. Then the
// W22 state: a 1.0.24-era owner Forget of S2 and a reach row naming R2's note, which 1.0.24 kept live.
it('W22b A FIRST OPEN STOPPED BEFORE ITS SEEN IDS COMMIT: the next start is still a first open and replays no older owner Forget', async () => {
  const f = await broughtOver(`
    const { DatabaseSync } = await import('node:sqlite');
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (String(sql).includes('INTO legacy_forget_seen') && fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'w22b-fault'))) throw new Error('w22b seen fault');
      return prepare.call(this, sql, ...rest);
    };`);
  f.core(db => { db.exec('DROP TABLE IF EXISTS legacy_forget_seen; CREATE TABLE IF NOT EXISTS legacy_forget_reach(source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, PRIMARY KEY(source_id,source_revision,record_id,record_version)) WITHOUT ROWID'); db.exec("INSERT OR IGNORE INTO legacy_forget_reach VALUES('w16-src2',1,'w16-keep-windle',1)"); });
  f.tombstone('w16-tomb-s2', 'source', 'w16-src2', null, 'owner-forget');
  writeFileSync(join(f.dataDir, 'w22b-fault'), '');
  const failed = await fixture!.restart().then(() => null, (error: Error) => error);
  expect(failed && readFileSync(/; see (\S+)$/m.exec(failed.message)?.[1] ?? '', 'utf8'), 'setup: the first open stopped on the seen fault').toMatch(/w22b seen fault/);
  rmSync(join(f.dataDir, 'w22b-fault'));
  await fixture!.restart();
  await proveOwner();
  expect(f.notes(), 'W22b: the start after a stopped first open replayed an older owner Forget through reach and removed a note 1.0.24 kept live').toEqual(ALL.map(record => `${record}=0`));
  expect(f.rows('legacy_forget_seen', 'tombstone_id'), 'W22b: the retried first open marked the tombstone seen').toEqual(['w16-tomb-s2']);
}, 600000);

// W18s (Fable :44490 (c)/:44561 (d), W18 step 5 on a FIRST open): a LOST pre-D1 core, an owner source Forget, and the first open's seen commit fails
// (the W22b test-side preload fault, as an I/O error at C5 step 5 would; a trigger cannot be used, it would need the seen table and make the open
// not first). The hold commits on its own before step 5 (fail closed); the start must stop, and the retry must finish without a second epoch bump.
it('W18s C5 THROWS AT THE SEEN COMMIT OF A FIRST OPEN ON A LOST CORE: the start stops, nothing is marked seen; the next start holds every brought-over note, marks the tombstone seen and bumps no epoch twice', async () => {
  const f = await broughtOver(`
    const { DatabaseSync } = await import('node:sqlite');
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (String(sql).includes('INTO legacy_forget_seen') && fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'w18s-fault'))) throw new Error('w18s seen fault');
      return prepare.call(this, sql, ...rest);
    };`);
  f.preD1(); f.purgedWithoutKeys();
  f.tombstone('w16-tomb-s3', 'source', 'w16-src3', null, 'owner-forget');
  writeFileSync(join(f.dataDir, 'w18s-fault'), '');
  const failed = await fixture!.restart().then(() => null, (error: Error) => error);
  const log = failed ? readFileSync(/; see (\S+)$/m.exec(failed.message)?.[1] ?? '', 'utf8') : '';
  expect(failed, 'W18s: a first open whose seen commit threw still came up and served the notes').toBeInstanceOf(Error);
  expect(log, 'W18s: the start stopped on the seen error itself').toMatch(/w18s seen fault/);
  expect(f.rows('legacy_forget_seen', 'tombstone_id'), 'W18s: the failed seen commit left a seen mark').toEqual([]);
  const epochsAfterFault = f.epochs();
  rmSync(join(f.dataDir, 'w18s-fault'));
  await fixture!.restart();
  await proveOwner();
  expect([f.notes(), f.rows('legacy_forget_seen', 'tombstone_id')], 'W18s: the start after a stopped first open did not hold every brought-over note or did not mark the tombstone seen').toEqual([ALL.map(record => `${record}=1`), ['w16-tomb-s3']]);
  expect(f.epochs(), 'W18s: the retried hold bumped an epoch again for notes already set aside').toBe(epochsAfterFault);
}, 600000);
