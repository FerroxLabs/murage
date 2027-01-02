// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// FORGET-DESIGN-1222 rev 6 W16(a) SETTINGS SOURCE, PIN IN OTHER WORDS (A15, B8; Astra r5 pass 2 High 4).
// Owners: this witness and the Forget fix = q1026-forgetscope; design = design-forget1222 / arb-forget1222; disposition = laptop MAIN.
// A 1.0.24 record R rests on chat source S but says the same thing in other words, and is pinned, so the core bring-over makes it the
// pin `legacy:R:1`. The owner's Settings Forget of S (POST /api/memory/action {forget, source}) must leave no core note on `legacy:R:*`
// in any bot, and the pins resting on other sources stay. Seeded only while the server is stopped; the start with the core switch on is
// the real start (door.ts openMemcore -> bringOverLegacyV14).
import { rmSync, writeFileSync } from 'node:fs';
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

it('W16(a) SETTINGS SOURCE, PIN IN OTHER WORDS: the Settings Forget of source S leaves no core note on legacy:R:* in any bot; the pins on other sources stay', async () => {
  // first start with the core off (the 1.0.24 store, as an upgrade finds it); a start while the data folder holds memcore-switch-on runs with
  // the core on, and that start brings the 1.0.24 records over (door.ts openMemcore -> bringOverLegacyV14)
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
  const legacyNotes = () => {
    const core = new DatabaseSync(join(dataDir, 'memcore.db'));
    try { return core.prepare("SELECT record FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => String(row.record)); } finally { core.close(); }
  };
  expect(legacyNotes(), 'setup: the bring-over made the five pins').toEqual(['legacy:w16-copied:1', 'legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1', 'legacy:w16-kid:1', 'legacy:w16-rec:1']);
  const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src' });
  expect(forgot.status, `setup: the Settings Forget answers ${JSON.stringify(forgot.body)}`).toBe(200);
  expect(legacyNotes(), 'W16(a): no core note rests on legacy:R:* or on R@1\'s derived kid or on the bring-in copy\'s record after the Settings Forget of S; windlecombe and ashcombe pins kept').toEqual(['legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1']);
}, 600000);

// W16(b) (Astra 602079d1b2 High, migrated pins survive Forget): the server is killed right after the legacy Forget of S commits (fixture
// only: a kill line after settings.ts's forgetMemory call while the data folder holds w16-kill). That commit blanks the evidence naming S's
// records, and the restart's purge empties the 1.0.24 copy, so no later press can find R's pins: they must already be gone.
const AFTER_LEGACY_COMMIT = '    if(input.kind==="record")await forgetInNotebooks(db,roster,press,true);';
it('W16(b) SETTINGS SOURCE, KILLED AFTER THE LEGACY COMMIT: no core note rests on legacy:R:* after the restart; the pins on other sources stay', async () => {
  await fixture?.close(); fixture = undefined;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'memcore-switch-on'))) process.env.MURAGE_MEMCORE = '1';
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.endsWith('/memory/settings.ts')) return next(url, context);
      const source = fs.readFileSync(new URL(url), 'utf8'), at = ${JSON.stringify(AFTER_LEGACY_COMMIT)};
      if (source.split(at).length !== 2) throw Error('w16 fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replace(at, "    if (globalThis.__w16Kill()) process.kill(process.pid,'SIGKILL');\\n" + at)};
    }});
    globalThis.__w16Kill = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'w16-kill'));` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  await fixture.stop();
  seedLegacy(join(dataDir, 'messages.db'));
  for (const name of ['memcore.db', 'memcore.db-wal', 'memcore.db-shm']) rmSync(join(dataDir, name), { force: true });
  writeFileSync(join(dataDir, 'memcore-switch-on'), '');
  await fixture.restart();
  await proveOwner();
  const legacyNotes = () => {
    const core = new DatabaseSync(join(dataDir, 'memcore.db'));
    try { return core.prepare("SELECT record FROM notes WHERE record LIKE 'legacy:w16-%' ORDER BY record").all().map(row => String(row.record)); } finally { core.close(); }
  };
  expect(legacyNotes(), 'setup: the bring-over made the five pins').toEqual(['legacy:w16-copied:1', 'legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1', 'legacy:w16-kid:1', 'legacy:w16-rec:1']);
  const child = fixture.child;
  writeFileSync(join(dataDir, 'w16-kill'), '');
  const first = await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: 'w16-src' }).then(r => `status ${r.status}`, () => 'no answer');
  await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
  rmSync(join(dataDir, 'w16-kill'), { force: true });
  await fixture.restart();
  await proveOwner();
  expect(first, 'setup: the Settings Forget was killed after its legacy commit').toBe('no answer');
  const tomb = new DatabaseSync(join(dataDir, 'messages.db'));
  try { expect(Number(tomb.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='source' AND target_id='w16-src'").get()?.n), 'setup: the legacy Forget of S committed before the kill').toBeGreaterThan(0); } finally { tomb.close(); }
  expect(legacyNotes(), 'W16(b): a core note still rests on legacy:R:*, its derived kid or the bring-in copy\'s record after a Forget of S killed after its legacy commit; windlecombe and ashcombe pins kept').toEqual(['legacy:w16-keep-ash:1', 'legacy:w16-keep-windle:1']);
}, 600000);
