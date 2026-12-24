// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate: DESIGN-MEMRAW-1025 section 9, "Re-upgrade (1.0.24 -> 1.0.25 again)": after a step back, the notes the step back
// wrote to the bot's notebook (memory/from-1.0.25.md) come back as notes at the next open by 1.0.25, once, and the file and its pointer go.
// Owners: this witness, server/memcore/re-upgrade.ts and its call in door.ts openMemcore = lane q1025-memraw-migrate.
// One started server on its own data folder. The 1.0.24 records are written into messages.db (schema 14 here and in 1.0.24) while the
// server is stopped; the owner list and forget are the shipped owner route (/api/memory/action); the step back is the recovery command.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

// The step back dies where it removes the core file (the fault is thrown by that removal in the step back's own process, step-back.ts):
// set for one call by the row below; every other removal is the real one.
// dieAtNotebook: the step back dies where it reads the notebook file before its export (step-back.ts, before it records or writes), row 10a.
const fault = vi.hoisted(() => ({ dieAtCore: false, dieAtNotebook: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (fault.dieAtCore && String(path).replaceAll('\\', '/').endsWith('memcore.db')) { fault.dieAtCore = false; throw Object.assign(new Error('fixture: the step back died here'), { code: 'FIXTURE_DIED' }); }
    return fs.rmSync(path, options);
  };
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) => {
    if (fault.dieAtNotebook && String(path).replaceAll('\\', '/').endsWith('memory/from-1.0.25.md')) { fault.dieAtNotebook = false; throw Object.assign(new Error('fixture: the step back died here'), { code: 'FIXTURE_DIED' }); }
    return fs.readFileSync(path, options);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, rmSync, readFileSync }, rmSync, readFileSync };
});
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';
import { saveNote } from './memcore/note-store.ts';
import { markLegacyPurgeOwed } from './memcore/legacy-v14.ts';
import { createCountsBlock, readCountsBlock, startExactCounts, UPGRADE_COUNTS_FILE } from './memory/upgrade-counts.ts';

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
    db.prepare("INSERT INTO memory_scopes VALUES('reup-scope-bot','bot',?,'[]',0),('reup-scope-chat','conversation',?,'[]',0)").run(bot, thread);
    db.prepare("INSERT INTO memory_scope_bindings VALUES('reup-bind-bot','reup-scope-bot','bot',?,0,'granted','{}'),('reup-bind-chat','reup-scope-chat','bot',?,0,'granted','{}')").run(bot, bot);
    db.prepare("INSERT INTO memory_sources VALUES('reup-src','reup-scope-chat',?,'reup-msg-1',NULL,1,'reup-h1','message','owner','ok',NULL,'active')").run(thread);
    db.prepare("INSERT INTO memory_source_versions VALUES('reup-src',1,'reup-h1','{}',?)").run(T);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,?,'active',?,?,NULL,NULL,?)");
    record.run('reup-rec-pinned', 'reup-scope-bot', 'The fixture keeps cobalt lanterns.', 'owner-statement', 1, T, T);
    record.run('reup-rec-saved', 'reup-scope-bot', 'The fixture keeps amber kettles.', 'owner-statement', 0, T + 1, T + 1);
    record.run('reup-rec-learned', 'reup-scope-chat', 'The fixture keeps teal compasses.', 'assistant-inference', 0, T + 2, T + 2);
    db.prepare("INSERT INTO memory_evidence VALUES('reup-rec-learned',1,'reup-src',1,0,10)").run();
    db.exec("UPDATE memory_meta SET mode='active'");
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}

type Note = { noteId: string; botId: string; place: string; text: string; state: string; pinned: boolean };
const list = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Note[];
const WORDS = ['cobalt lanterns', 'amber kettles', 'teal compasses'];

it('RE-UPGRADE: after a step back, the next 1.0.25 open brings the notebook notes back once (pinned kept, owner place) and takes them out of the notebook; a step back that died before removing the core file adds nothing; a note forgotten after the import stays forgotten', async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
  ` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  // 1. 1.0.24 (switch off): a bot, its chat and its legacy memory
  const created = await api('POST', '/api/bots', { name: 'Reupgrade fixture' });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  await fixture.stop();
  writeLegacy(dataDir, bot.id, bot.threadId);
  // 2. the upgrade; the owner forgets one note, so the rollback copy is purged and the step back exports every live note
  writeFileSync(join(dataDir, SWITCH), '1');
  await fixture.restart(); await proveOwner();
  const amber = (await list()).find(note => note.text.includes('amber kettles'))?.noteId ?? 'n_000000000000';
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [amber] });
  await fixture.restart(); await proveOwner(); // the owed purge runs at this open
  await fixture.stop();
  const shown = (notes: Note[]) => notes.filter(note => note.botId === bot.id && WORDS.some(words => note.text.includes(words)))
    .map(note => `${note.place === `direct:${bot.id}`} ${note.state} ${note.pinned} ${note.text}`).sort();
  const notebook = join(dataDir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'), index = join(dataDir, 'workspaces', bot.id, 'MEMORY.md');
  const core = join(dataDir, 'memcore.db');
  const pointer = () => existsSync(index) && readFileSync(index, 'utf8').includes('memory/from-1.0.25.md');
  // 3a. a step back that died after it wrote the notebook and before it removed the core file: the next 1.0.25 open has every note
  //     already (it adds none) and takes the hand-over back out of the notebook (file and pointer)
  fault.dieAtCore = true;
  let died = '';
  try { await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']); } catch (error) { died = String((error as { code?: string }).code); }
  const diedHandover = existsSync(notebook) && pointer();
  await fixture.restart(); await proveOwner();
  const afterDied = shown(await list());
  const diedLeft = { file: existsSync(notebook), pointer: pointer() };
  await fixture.stop();
  // 3b. the step back runs to its end; in 1.0.24 the owner adds a line of their own to that notebook file; then the update to 1.0.25 again
  const second = await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']);
  const handedOver = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  appendFileSync(notebook, 'Owner wrote this line in 1.0.24.\n');
  const before = { core: existsSync(core), pointer: pointer() };
  await fixture.restart(); await proveOwner();
  const reupgraded = shown(await list());
  const kept = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  const after = { ownLine: kept.includes('Owner wrote this line'), noteWords: WORDS.filter(words => kept.includes(words)) };
  // 4. the owner forgets a brought-back note; later starts never read the notebook again, so it stays forgotten
  const teal = (await list()).find(note => note.text.includes('teal compasses'))?.noteId ?? 'n_000000000000';
  const forgotTeal = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [teal] })).status;
  await fixture.restart(); await proveOwner();
  await fixture.restart(); await proveOwner();
  const later = shown(await list());
  // 5./6. a second step back keeps the owner's own line in that notebook file beside the fresh export, and keeps a bullet line written into
  //     that file after the re-upgrade (it is not a note: the core file already exists, so the notebook is never read again; nor is it
  //     an exported line, so it is never dropped as one), exactly once; 7. (below) a re-run step back writes each note line once
  const BULLET = '- Owner bullet written in 1.0.25: the fixture keeps jade bells.';
  // and a bullet of the owner's with a note's own words, untagged: it is not that note's exported line, so it is never taken out as one
  const TWIN = '- The fixture keeps cobalt lanterns.';
  appendFileSync(notebook, `${BULLET}\n${TWIN}\n`);
  await fixture.restart(); await proveOwner();
  const notJade = (await list()).filter(note => note.text.includes('jade bells')).length;
  await fixture.stop();
  // 7. this step back dies before removing the core file and is run again before any 1.0.25 open: the re-run writes each note line once
  //    8. first, one that dies and is followed by a 1.0.25 open: that open takes its export back out of the notebook, but keeps the bullet
  //    (it is in no core), and does not make it a note
  const dieOnce = async () => { fault.dieAtCore = true; try { await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']); return ''; } catch (error) { return String((error as { code?: string }).code); } };
  const diedThird = await dieOnce();
  await fixture.restart(); await proveOwner();
  const openedText = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  const afterOpen = { bullet: openedText.split('\n').filter(line => line === BULLET).length, twin: openedText.split('\n').filter(line => line === TWIN).length, cobalt: openedText.split('\n').some(line => line.startsWith(`${TWIN} (`)), jadeNotes: (await list()).filter(note => note.text.includes('jade bells')).length };
  await fixture.stop();
  // 9. a note corrected in 1.0.25 (the old one is replaced, so the step back does not export it) and an owner bullet that reads exactly like
  //    the old note's line: a step back that dies keeps that bullet (it is no export), and the next open does not take it out as one
  const coreDb = new DatabaseSync(core);
  try {
    const old = saveNote(coreDb, { bot: bot.id, place: `direct:${bot.id}`, text: 'The fixture keeps silver keys.', at: T, pinned: true })!;
    saveNote(coreDb, { bot: bot.id, place: `direct:${bot.id}`, text: 'The fixture keeps silver keys and locks.', at: T, pinned: true, replaces: old.id });
  } finally { coreDb.close(); }
  const SILVER = `- The fixture keeps silver keys. (2026-11-01, direct:${bot.id}, pinned)`;
  appendFileSync(notebook, `${SILVER}\n`);
  const diedFourth = await dieOnce();
  const silverAfterDied = (existsSync(notebook) ? readFileSync(notebook, 'utf8') : '').split('\n').filter(line => line === SILVER).length;
  await fixture.restart(); await proveOwner();
  const silverOpened = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  const silver = { kept: silverOpened.split('\n').filter(line => line === SILVER).length, newExportOut: !silverOpened.includes('silver keys and locks') };
  await fixture.stop();
  // 10. an owner bullet that reads exactly like a LIVE note's line: (a) a step back that dies before it records or writes that notebook
  //     wrote nothing into it, so the next open takes nothing out of it; (b) a step back that finds that line already in the file, writes
  //     its export and dies before removing the core file: the next open takes its export out and keeps the owner's line
  const LOCKS = `- The fixture keeps silver keys and locks. (2026-11-01, direct:${bot.id}, pinned)`;
  const locks = () => (existsSync(notebook) ? readFileSync(notebook, 'utf8') : '').split('\n').filter(line => line === LOCKS).length;
  const locksBefore = locks();
  appendFileSync(notebook, `${LOCKS}\n`);
  fault.dieAtNotebook = true;
  let diedFifth = '';
  try { await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']); } catch (error) { diedFifth = String((error as { code?: string }).code); }
  await fixture.restart(); await proveOwner();
  const locksKept = locks();
  await fixture.stop();
  // each later row starts from the owner's line in the file, whatever the row before did to it, so its own RED is its own
  const ownLocks = () => { if (!locks()) appendFileSync(notebook, `${LOCKS}\n`); return locks(); };
  const locksHeld = ownLocks();
  const diedSixth = await dieOnce();
  const locksWritten = locks();
  await fixture.restart(); await proveOwner();
  const heldText = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  const held = { kept: heldText.split('\n').filter(line => line === LOCKS).length, exportOut: !heldText.split('\n').some(line => line.startsWith(`${TWIN} (`)) };
  await fixture.stop();
  // 11. a step back that dies, is run again and dies again before any open: the re-run finds the first attempt's export in the file, which is
  //     not the owner's, so the next open still takes it out
  const locksTwice = ownLocks();
  const twiceDied = [await dieOnce(), await dieOnce()];
  await fixture.restart(); await proveOwner();
  const twiceText = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  const twice = { exportOut: !twiceText.split('\n').some(line => line.startsWith(`${TWIN} (`)), owner: twiceText.split('\n').filter(line => line === LOCKS || line === BULLET).length };
  await fixture.stop();
  const diedAgain = await dieOnce();
  await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']);
  const again = existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  const secondTrip = { ownLine: again.includes('Owner wrote this line'), noteWords: WORDS.filter(words => again.includes(words)) };
  const bulletKept = again.split('\n').filter(line => line === BULLET).length;
  const cobaltLines = again.split('\n').filter(line => line.startsWith(`${TWIN} (`)).length;
  // 12. a step back that dies where it records a notebook's lines in the core (a trigger in the core file refuses that insert): the record
  //     comes before the notebook write, so that notebook holds no export the next open cannot take back out, and the owner's line stays
  await fixture.restart(); await proveOwner(); // the re-upgrade brings the notes back and leaves the notebook with the owner's line only
  await fixture.stop();
  const exportLines = () => (existsSync(notebook) ? readFileSync(notebook, 'utf8') : '').split('\n').filter(line => line.startsWith(`${TWIN} (`)).length;
  const exportBefore = exportLines();
  const refuse = new DatabaseSync(core);
  try {
    refuse.exec('CREATE TABLE IF NOT EXISTS step_back_lines(bot TEXT NOT NULL,line TEXT NOT NULL,kept INTEGER NOT NULL,PRIMARY KEY(bot,line,kept))');
    refuse.exec("CREATE TRIGGER fixture_refuse BEFORE INSERT ON step_back_lines BEGIN SELECT RAISE(ABORT,'fixture: the record was refused'); END");
  } finally { refuse.close(); }
  let diedAtRecord = '';
  try { await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']); } catch (error) { diedAtRecord = String((error as Error).message); }
  // a step back that ran to its end removed the core file: nothing to drop (and no empty core file is made by opening it)
  if (existsSync(core)) { const unrefuse = new DatabaseSync(core); try { unrefuse.exec('DROP TRIGGER IF EXISTS fixture_refuse'); } finally { unrefuse.close(); } }
  await fixture.restart(); await proveOwner();
  const recordDied = { exportLines: exportLines(), owner: (existsSync(notebook) ? readFileSync(notebook, 'utf8') : '').split('\n').filter(line => line === 'Owner wrote this line in 1.0.24.').length };
  await fixture.stop();
  const both = [
    'true active false The fixture keeps teal compasses.',
    'true active true The fixture keeps cobalt lanterns.',
  ];
  // one assertion per row, so each row's RED on a base sha is its own file:line
  expect.soft([forgot.status, died, diedHandover, second.operation, second.purged, before, WORDS.map(words => handedOver.includes(words)), forgotTeal, notJade, diedThird, diedAgain],
    'setup').toEqual([200, 'FIXTURE_DIED', true, 'memory-step-back', true, { core: false, pointer: true }, [true, false, true], 200, 0, 'FIXTURE_DIED', 'FIXTURE_DIED']);
  expect.soft({ afterDied, diedLeft }, 'row 1: a step back that died before removing the core file').toEqual({ afterDied: both, diedLeft: { file: false, pointer: false } });
  expect.soft(reupgraded, 'row 2: the re-upgrade brings the notebook notes back once').toEqual(both);
  expect.soft(after, 'row 3: the notebook keeps the owner line and no note text').toEqual({ ownLine: true, noteWords: [] });
  expect.soft(later, 'row 4: a note forgotten after the import stays forgotten').toEqual(['true active true The fixture keeps cobalt lanterns.']);
  expect.soft(secondTrip, 'row 5: a second step back keeps the owner line beside the fresh export').toEqual({ ownLine: true, noteWords: ['cobalt lanterns'] });
  expect.soft(bulletKept, 'row 6: a second step back keeps a bullet written after the re-upgrade, once').toBe(1);
  expect.soft(cobaltLines, 'row 7: a step back re-run after dying writes each note line once').toBe(1);
  expect.soft(afterOpen, 'row 8: an open after a step back that died keeps a bullet that is no note, takes the export out').toEqual({ bullet: 1, twin: 1, cobalt: false, jadeNotes: 0 });
  expect.soft([diedFourth, silverAfterDied], 'row 9 setup').toEqual(['FIXTURE_DIED', 1]);
  expect.soft(silver, 'row 9: an open after a step back that died keeps an owner bullet that reads like a replaced note\'s line').toEqual({ kept: 1, newExportOut: true });
  expect.soft([diedFifth, locksBefore, locksHeld, diedSixth, locksWritten], 'row 10 setup').toEqual(['FIXTURE_DIED', 0, 1, 'FIXTURE_DIED', 1]);
  expect.soft(locksKept, 'row 10a: an open after a step back that died before it reached the notebook keeps an owner bullet that reads like a live note\'s line').toBe(1);
  expect.soft(held, 'row 10b: an open after a step back that died keeps the owner bullet it found in the file, takes its export out').toEqual({ kept: 1, exportOut: true });
  expect.soft([locksTwice, ...twiceDied], 'row 11 setup').toEqual([1, 'FIXTURE_DIED', 'FIXTURE_DIED']);
  expect.soft(twice, 'row 11: an open after a step back that died twice takes the export of both attempts out, keeps the owner lines').toEqual({ exportOut: true, owner: 2 });
  expect.soft([exportBefore, diedAtRecord.includes('fixture: the record was refused')], 'row 12 setup').toEqual([0, true]);
  expect.soft(recordDied, 'row 12: an open after a step back that died at its record leaves no export in the notebook, keeps the owner line').toEqual({ exportLines: 0, owner: 1 });
}, 300000);


it('R2-06 step-back recounts the purged rollback copy', async () => {
  await fixture?.close();
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  const created = await api('POST', '/api/bots', { name: 'Step back fixture' });
  expect(created.status).toBe(201);
  const { dataDir } = fixture.info;
  await fixture.stop();
  writeLegacy(dataDir, created.body.bot.id, created.body.bot.threadId);

  const core = new DatabaseSync(join(dataDir, 'memcore.db'));
  try { markLegacyPurgeOwed(core); } finally { core.close(); }
  const file = join(dataDir, 'messages.db'), cache = join(dataDir, UPGRADE_COUNTS_FILE);
  const collect = async () => {
    const block = createCountsBlock();
    const worker = startExactCounts(file, cache, block);
    try {
      await expect.poll(() => readCountsBlock(block), { timeout: 5_000 }).not.toBeNull();
      return readCountsBlock(block);
    } finally { worker.stop(); }
  };

  expect((await collect())?.memoryRecords).toBe(3);
  await expect.poll(() => JSON.parse(readFileSync(cache, 'utf8')).counts.memoryRecords, { timeout: 5_000 }).toBe(3);
  expect(await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']))
    .toMatchObject({ removed: true, purged: true });
  const legacy = new DatabaseSync(file, { readOnly: true });
  try {
    expect(legacy.prepare('SELECT count(*) AS records FROM memory_records').get()).toEqual({ records: 0 });
  } finally { legacy.close(); }
  expect((await collect())?.memoryRecords).toBe(0);
}, 60_000);
