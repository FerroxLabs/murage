// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate W14 (MAIN-RULING :12105, the phone-calls.db precedent): the memory core file is a top-level database (memcore.db) that a
// backup takes through a consistent snapshot and a restore puts back whole, with its bring-over row. A backup with no core file makes the restore
// leave no core file, so the bring-over runs once from the restored messages.db.
// MC63 ruling (a) (memory privacy, fail closed; lane cl-memcorerestore1): a note the owner forgot never comes back. Step 4 restores a backup
// from before the upgrade (no core file) over the folder whose core forgot the amber note by its id. That backup's messages.db still holds the
// amber 1.0.24 record, and the bring-over used to turn it into a note again. The restore now carries the live core's forgets
// (memcore/restore-forgets.ts carryCoreForgets): the record the forgotten note rested on is tombstoned and emptied in the restored
// messages.db, so the bring-over brings over the two live records only. Before this ruling step 4 expected amber back; it now expects it gone.
// Owners: this witness, the inventory rows and the snapshot call = lane q1025-memraw-migrate; the restore review line's wording = Sean (copy batch).
// One started server on its own data folder. The 1.0.24 records are written into messages.db while the server is stopped; the owner list and
// forget are the shipped owner route (/api/memory/action); backup, restore, review and activate are the recovery command; the restored copy is booted.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';

const SWITCH = 'memcore-switch-on';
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
afterAll(async () => { await fixture?.close(); });

const T = Date.parse('2026-11-01T00:00:00Z');
/** A 1.0.24 owner's memory: a pinned owner statement, an owner statement and a learned record of the bot's chat. */
function writeLegacy(dataDir: string, bot: string, thread: string) {
  const db = new DatabaseSync(join(dataDir, 'messages.db'));
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO memory_scopes VALUES('w14-scope-bot','bot',?,'[]',0),('w14-scope-chat','conversation',?,'[]',0)").run(bot, thread);
    db.prepare("INSERT INTO memory_scope_bindings VALUES('w14-bind-bot','w14-scope-bot','bot',?,0,'granted','{}'),('w14-bind-chat','w14-scope-chat','bot',?,0,'granted','{}')").run(bot, bot);
    db.prepare("INSERT INTO memory_sources VALUES('w14-src','w14-scope-chat',?,'w14-msg-1',NULL,1,'w14-h1','message','owner','ok',NULL,'active')").run(thread);
    db.prepare("INSERT INTO memory_source_versions VALUES('w14-src',1,'w14-h1','{}',?)").run(T);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,?,'active',?,?,NULL,NULL,?)");
    record.run('w14-rec-pinned', 'w14-scope-bot', 'The fixture keeps cobalt lanterns.', 'owner-statement', 1, T, T);
    record.run('w14-rec-saved', 'w14-scope-bot', 'The fixture keeps amber kettles.', 'owner-statement', 0, T + 1, T + 1);
    record.run('w14-rec-learned', 'w14-scope-chat', 'The fixture keeps teal compasses.', 'assistant-inference', 0, T + 2, T + 2);
    db.prepare("INSERT INTO memory_evidence VALUES('w14-rec-learned',1,'w14-src',1,0,10)").run();
    db.exec("UPDATE memory_meta SET mode='active'");
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}

type Note = { noteId: string; botId: string; text: string; state: string };
const list = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Note[];
const WORDS = ['cobalt lanterns', 'amber kettles', 'teal compasses'];

it('W14 a backup taken after the 1.0.24 copy was purged, restored and booted, keeps every live note once and the forgotten one stays forgotten; a backup with no core file, restored over a folder that has one, brings the 1.0.24 records over once and the forgotten one stays forgotten', async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
  ` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  const launcher = readdirSync(dataDir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dataDir, name))] as const);
  const archive = (name: string) => join(dataDir, '..', `w14-${name}-${process.pid}.zip`);
  const shown = async (bot: string) => (await list()).filter(note => note.botId === bot && WORDS.some(words => note.text.includes(words)))
    .map(note => `${note.state} ${note.text}`).sort();
  // the recovery command's own order: back up the stopped folder, restore it over the folder, review and activate the restored copy, boot it
  const backup = async (name: string) => (await installationRecoveryCommand(['backup', '--data-dir', dataDir, '--output', archive(name)]) as { sha256: string }).sha256;
  const restoreAndBoot = async (name: string, sha256: string) => {
    await installationRecoveryCommand(['restore', '--data-dir', dataDir, '--archive', archive(name), '--sha256', sha256]);
    const review = await installationRecoveryCommand(['review', '--data-dir', dataDir]) as { reviewHash: string };
    await installationRecoveryCommand(['activate', '--data-dir', dataDir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
    // the test launcher's own start files sit in the data folder; a backup leaves out a name Murage does not know, so they are put back
    for (const [name, bytes] of launcher) writeFileSync(join(dataDir, name), bytes);
    writeFileSync(join(dataDir, SWITCH), '1'); // the switch file too (the restored server is the 1.0.26 build with the switch on)
    // a restored copy that does not start fails the row with its server's own last lines
    try { await fixture.restart(); } catch (error) { const log = /see (\S+\.log)/.exec(String(error))?.[1]; throw new Error(`${String(error)}\n${log && existsSync(log) ? readFileSync(log, 'utf8').slice(-3000) : ''}`); }
    await proveOwner();
  };
  try {
    // 1. 1.0.24 (switch off): a bot, its chat and its legacy memory; a backup of that folder has no core file
    const created = await api('POST', '/api/bots', { name: 'W14 fixture' });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    await fixture.stop();
    writeLegacy(dataDir, bot.id, bot.threadId);
    const before = await backup('before');
    // 2. the upgrade brings the records over; the owner forgets one note, so the next start purges the 1.0.24 copy: from here the core file
    //    is the only place the two live notes are kept
    writeFileSync(join(dataDir, SWITCH), '1');
    await fixture.restart(); await proveOwner();
    const amber = (await list()).find(note => note.text.includes('amber kettles'))?.noteId ?? 'n_000000000000';
    const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [amber] })).status;
    await fixture.restart(); await proveOwner(); // the owed purge runs at this open
    const live = await shown(bot.id);
    await fixture.stop();
    expect({ forgot, live }, 'setup: two live notes after the forget').toEqual({ forgot: 200, live: ['active The fixture keeps cobalt lanterns.', 'active The fixture keeps teal compasses.'] });
    // 3. W14: back up, restore over the folder, boot the restored copy: the two notes are there once each and amber does not come back
    const after = await backup('after');
    await restoreAndBoot('after', after);
    const restored = await shown(bot.id);
    await fixture.stop();
    // 4. the backup from before the upgrade (no core file) restored over this folder, which has one: no core file is left, so the
    //    bring-over runs once from the restored messages.db. It holds all three 1.0.24 records, but amber was forgotten in the folder being
    //    replaced: the restore tombstoned it there (MC63 ruling (a)), so only the two live records come over, each once, and amber stays gone
    await restoreAndBoot('before', before);
    const fromOld = await shown(bot.id);
    await fixture.restart(); await proveOwner();
    const again = await shown(bot.id);
    expect({ restored, fromOld, again }, 'W14').toEqual({
      restored: ['active The fixture keeps cobalt lanterns.', 'active The fixture keeps teal compasses.'],
      fromOld: ['active The fixture keeps cobalt lanterns.', 'active The fixture keeps teal compasses.'],
      again: ['active The fixture keeps cobalt lanterns.', 'active The fixture keeps teal compasses.'],
    });
  } finally { for (const name of ['before', 'after']) rmSync(archive(name), { force: true }); }
}, 600000);
