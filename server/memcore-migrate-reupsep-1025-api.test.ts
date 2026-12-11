// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate: DESIGN-MEMRAW-1025 section 9, "Re-upgrade (1.0.24 -> 1.0.25 again)", for a note whose text holds a line break
// other than LF (U+2028, U+2029 or a lone CR; a 1.0.24 record may hold any of them): the step back writes it as ONE notebook line, and
// the next 1.0.25 open reads that line back as a note (full step back) or takes it out of the notebook (a step back that died before it
// removed the core file), like any other note line. One row per line break.
// Owners: this witness, server/memcore/re-upgrade.ts and its call in door.ts openMemcore = lane q1025-memraw-migrate.
// One started server on its own data folder. The 1.0.24 records are written into messages.db (schema 14 here and in 1.0.24) while the
// server is stopped; the owner list and forget are the shipped owner route (/api/memory/action); the step back is the recovery command.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

// The step back dies where it removes the core file (the fault is thrown by that removal in the step back's own process, step-back.ts):
// set for one call by the row below; every other removal is the real one.
const fault = vi.hoisted(() => ({ dieAtCore: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (fault.dieAtCore && String(path).replaceAll('\\', '/').endsWith('memcore.db')) { fault.dieAtCore = false; throw Object.assign(new Error('fixture: the step back died here'), { code: 'FIXTURE_DIED' }); }
    return fs.rmSync(path, options);
  };
  return { ...fs, default: { ...fs, rmSync }, rmSync };
});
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
// one row per line break; the words after it identify the note. Built at run time: a literal U+2028/U+2029 in this file would count
// as a line break for V8 and move every reported assertion line.
const BREAKS = [
  { name: 'U+2028', sep: String.fromCharCode(0x2028), words: 'cobalt lanterns' },
  { name: 'U+2029', sep: String.fromCharCode(0x2029), words: 'amber kettles' },
  { name: 'CR', sep: String.fromCharCode(0x0d), words: 'teal compasses' },
];
const GONE = 'jade bells';
/** A 1.0.24 owner's memory: one owner statement per line break, and one the owner forgets in 1.0.25 (so the rollback copy is purged). */
function writeLegacy(dataDir: string, bot: string) {
  const db = new DatabaseSync(join(dataDir, 'messages.db'));
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO memory_scopes VALUES('sep-scope-bot','bot',?,'[]',0)").run(bot);
    db.prepare("INSERT INTO memory_scope_bindings VALUES('sep-bind-bot','sep-scope-bot','bot',?,0,'granted','{}')").run(bot);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'sep-scope-bot','fact',?,'owner-statement','active',?,?,NULL,NULL,?)");
    // spaces and tabs on both sides of each break, so the fold must also trim them (r7 Opus Low)
    BREAKS.forEach(({ sep, words }, i) => record.run(`sep-rec-${i}`, `The fixture keeps \t${sep} \t${words}.`, 0, T + i, T + i));
    record.run('sep-rec-gone', `The fixture keeps ${GONE}.`, 0, T + 9, T + 9);
    db.exec("UPDATE memory_meta SET mode='active'");
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}

type Note = { noteId: string; botId: string; place: string; text: string; state: string; pinned: boolean };
const list = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Note[];

it('RE-UPGRADE with a line break other than LF in a note: a full step back and the next 1.0.25 open bring the note back and leave no copy in the notebook; a step back that died before removing the core file leaves no copy after the next open', async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
  ` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  // 1. 1.0.24 (switch off): a bot and its legacy memory
  const created = await api('POST', '/api/bots', { name: 'Separator fixture' });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string };
  await fixture.stop();
  writeLegacy(dataDir, bot.id);
  // 2. the upgrade; the owner forgets one note, so the rollback copy is purged and the step back exports every live note
  writeFileSync(join(dataDir, SWITCH), '1');
  await fixture.restart(); await proveOwner();
  const upgraded = await list();
  const gone = upgraded.find(note => note.text.includes(GONE))?.noteId ?? 'n_000000000000';
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [gone] });
  await fixture.restart(); await proveOwner(); // the owed purge runs at this open
  await fixture.stop();
  const notebook = join(dataDir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md');
  const text = () => existsSync(notebook) ? readFileSync(notebook, 'utf8') : '';
  // the note of a row (its words after the line break): in the owner place, live, and its pin (an owner statement comes over pinned)
  const back = (notes: Note[]) => BREAKS.map(({ words }) => notes.filter(note => note.botId === bot.id && note.text.includes(words))
    .map(note => `${note.place === `direct:${bot.id}`} ${note.state} ${note.pinned}`).join('|'));
  const inNotebook = (body: string) => BREAKS.map(({ words }) => body.includes(words));
  // 3. a step back that dies after it wrote the notebook and before it removed the core file; then a 1.0.25 open
  fault.dieAtCore = true;
  let died = '';
  try { await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']); } catch (error) { died = String((error as { code?: string }).code); }
  const diedExport = inNotebook(text());
  await fixture.restart(); await proveOwner();
  const afterDied = inNotebook(text());
  await fixture.stop();
  // 4. the step back runs to its end (the core file goes); then the update to 1.0.25 again
  const stepped = await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']);
  const handedOver = inNotebook(text());
  await fixture.restart(); await proveOwner();
  const reNotes = await list(); const reupgraded = back(reNotes).map((row, i) => `${row} ${reNotes.filter(note => note.botId === bot.id && note.text.includes(BREAKS[i].words)).map(note => note.text).join('|')}`);
  const afterReup = inNotebook(text());
  const all = (value: boolean) => BREAKS.map(() => value);
  expect.soft([upgraded.filter(note => note.botId === bot.id).length, back(upgraded), forgot.status, died, diedExport, stepped.operation, stepped.purged, handedOver],
    'setup').toEqual([BREAKS.length + 1, all(true).map(() => 'true active true'), 200, 'FIXTURE_DIED', all(true), 'memory-step-back', true, all(true)]);
  // one assertion per row kind, one entry per line break (BREAKS order), so each RED names its row and break
  expect.soft(afterDied, 'row 9a: an open after a step back that died takes each such note line out of the notebook').toEqual(all(false));
  expect.soft(reupgraded, 'row 9b: the re-upgrade brings each such note back once (owner place, live, pin kept), its line break folded to one space').toEqual(back(upgraded).map((row, i) => `${row} The fixture keeps ${BREAKS[i].words}.`));
  expect.soft(afterReup, 'row 9c: after the re-upgrade no such note line stays in the notebook').toEqual(all(false));
}, 300000);
