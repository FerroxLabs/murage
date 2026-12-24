// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// rv-restoreforget1-opus note 3 (OPEN NO-OWNER, now lane cl-memcorerestore1, MC63): a restore and an Undo carry the forgets of messages.db, but
// the memory core's own forgets (the notes a forget took out of memcore.db, the phrase list and call rows) stayed behind, in both directions.
// Owners: this witness, memcore/restore-forgets.ts and its call sites in installation-restore.ts = cl-memcorerestore1; the forget path (memcore/door.ts,
// memory/forget-one.ts) = q1025-memcore / q1025-memraw-forget; the recovery command = its existing owner, unchanged.
// One started server on its own data folder with the core switch on (MURAGE_MEMCORE=1 through the switch file, as W14). Its notes are 1.0.24
// records brought over at the first core start; the owner forgets a phrase through the core (Settings, POST /api/memory/action notes-forget
// {phrase}); backup, restore, review, activate and Undo (rollback) are the recovery command.
// W-UNDO: restore, activate, forget X in the restored copy, Undo: memcore.db of the original that is live again does not hold X, and the booted
//   original does not list it. Base RED at "W-UNDO": the original's core file still holds the note. Mutant UNDO-NO-CARRY: RED there.
// W-FWD: forget X in the live install, restore a backup taken before that whose memcore.db still holds X: the restored memcore.db does not hold X
//   and the booted copy does not list it. Base RED at "W-FWD". Mutant FWD-NO-CARRY: RED there.
// W-REFUSE: the live install's core file cannot be read: the restore is refused (memcore.db named) and nothing moved (no journal, the live folder
//   keeps its files). Base RED at "W-REFUSE" (base does not read the core file: the restore goes through). MC63 ruling (b): the refusal stays,
//   and its message says plainly what to do (close other Murage windows and try again; contact support if it keeps happening). 01dd034c65 RED
//   there (the message named no next step).
// W-NOTEBOOK (Astra review item 6, cl-desktoprestore-src1): forget a note by id in the live install, then restore a backup whose bot notebook
//   (MEMORY.md) still holds its line: the restored copy's first start (finishOwedForgets, the carry's units-0 rows) takes that exact line out of
//   the file, keeps the other lines, and settles its rows. Base RED at "W-NOTEBOOK" (no carry: the line stays). Mutant: the start pass ignoring
//   units-0 rows is RED there.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';
import { FORGET_OWED } from './memory/forgotten-phrases.ts';

const SWITCH = 'memcore-switch-on';
const WORDS = ['cobalt lanterns', 'amber kettles', 'teal compasses'];
const X = 'cobalt lanterns';
let fixture: VerificationServer | undefined;
let headers: Record<string, string>;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture!.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveOwner() {
  const proof = await (await fetch(fixture!.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}

const T = Date.parse('2026-11-01T00:00:00Z');
/** A 1.0.24 owner's memory (three owner statements of the bot), brought over as core notes at the first start with the switch on. */
function writeLegacy(dataDir: string, bot: string) {
  const db = new DatabaseSync(join(dataDir, 'messages.db'));
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO memory_scopes VALUES('mcr-scope-bot','bot',?,'[]',0)").run(bot);
    db.prepare("INSERT INTO memory_scope_bindings VALUES('mcr-bind-bot','mcr-scope-bot','bot',?,0,'granted','{}')").run(bot);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'mcr-scope-bot','fact',?,'owner-statement','active',1,?,NULL,NULL,?)");
    WORDS.forEach((words, at) => record.run(`mcr-rec-${at}`, `The fixture keeps ${words}.`, T + at, T + at));
    db.exec("UPDATE memory_meta SET mode='active'");
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}
/** Every note text of a folder's core file that holds X (read with the server stopped). */
function coreHolds(dataDir: string): string[] {
  const path = join(dataDir, 'memcore.db');
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path);
  try { return (db.prepare('SELECT text FROM notes').all() as Array<{ text: string }>).map(row => String(row.text)).filter(text => text.includes(X)); } finally { db.close(); }
}

type Note = { noteId: string; botId: string; text: string; state: string };
async function setup(tag: string) {
  fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
  ` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  const launcher = readdirSync(dataDir).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(dataDir, name))] as const);
  const archive = (name: string) => join(dataDir, '..', `mcr-${tag}-${name}-${process.pid}.zip`);
  const created = await api('POST', '/api/bots', { name: 'MCR fixture' });
  expect(created.status).toBe(201);
  const bot = (created.body.bot as { id: string }).id;
  await fixture.stop();
  writeLegacy(dataDir, bot);
  writeFileSync(join(dataDir, SWITCH), '1');
  const boot = async () => {
    for (const [name, bytes] of launcher) writeFileSync(join(dataDir, name), bytes);
    writeFileSync(join(dataDir, SWITCH), '1');
    try { await fixture!.restart(); } catch (error) { const log = /see (\S+\.log)/.exec(String(error))?.[1]; throw new Error(`${String(error)}\n${log && existsSync(log) ? readFileSync(log, 'utf8').slice(-3000) : ''}`); }
    await proveOwner();
  };
  const shown = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes as Note[] ?? [])
    .filter(note => note.botId === bot && WORDS.some(words => note.text.includes(words))).map(note => `${note.state} ${note.text}`).sort();
  const forgetX = async () => (await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: X, idempotencyKey: `${Date.now()}-mcr-${tag}` })).status;
  const backup = async (name: string) => (await installationRecoveryCommand(['backup', '--data-dir', dataDir, '--output', archive(name)]) as { sha256: string }).sha256;
  const restore = (name: string, sha256: string) => installationRecoveryCommand(['restore', '--data-dir', dataDir, '--archive', archive(name), '--sha256', sha256]);
  const activate = async () => {
    const review = await installationRecoveryCommand(['review', '--data-dir', dataDir]) as { reviewHash: string };
    await installationRecoveryCommand(['activate', '--data-dir', dataDir, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  };
  const cleanup = () => { for (const name of ['before']) rmSync(archive(name), { force: true }); };
  return { dataDir, bot, boot, shown, forgetX, backup, restore, activate, cleanup };
}
const ALL = WORDS.map(words => `active The fixture keeps ${words}.`).sort();
const WITHOUT_X = ALL.filter(line => !line.includes(X));

it('W-UNDO restore, activate, forget a phrase through the core in the restored copy, Undo: the original live again holds no note with the phrase in memcore.db and does not list it', async () => {
  const run = await setup('undo');
  try {
    await run.boot(); // the bring-over: three notes in the core
    const first = await run.shown();
    await fixture!.stop();
    const sha = await run.backup('before');
    const { previousDataDir } = await run.restore('before', sha);
    if (typeof previousDataDir !== 'string') throw new Error('restore did not set aside the original');
    expect(coreHolds(previousDataDir), 'precondition: the set-aside original still holds the note').toHaveLength(1);
    await run.activate();
    await run.boot();
    const forgot = await run.forgetX();
    expect(coreHolds(previousDataDir), 'the set-aside original drops the note before Undo').toEqual([]);
    for (const leaf of ['memcore.db', 'memcore.db-wal']) {
      const file = join(previousDataDir, leaf);
      if (existsSync(file)) expect(readFileSync(file).includes(X), `forgotten words in ${leaf} of the set-aside original`).toBe(false);
    }
    const restoredCopy = await run.shown();
    await fixture!.stop();
    expect({ first, forgot, restoredCopy }, 'setup').toEqual({ first: ALL, forgot: 200, restoredCopy: WITHOUT_X });
    const undo = await installationRecoveryCommand(['rollback', '--data-dir', run.dataDir]) as { status: string };
    const atRest = coreHolds(run.dataDir);
    await run.boot();
    const original = await run.shown();
    expect({ undo: undo.status, atRest, original }, 'W-UNDO').toEqual({ undo: 'rolled-back', atRest: [], original: WITHOUT_X });
  } finally { run.cleanup(); }
}, 600000);

async function forgottenLive(tag: string) {
  const run = await setup(tag);
  await run.boot();
  await fixture!.stop();
  const sha = await run.backup('before');
  const inBackup = coreHolds(run.dataDir).length;
  await run.boot();
  const forgot = await run.forgetX();
  const live = await run.shown();
  await fixture!.stop();
  expect({ inBackup, forgot, live }, 'setup').toEqual({ inBackup: 1, forgot: 200, live: WITHOUT_X });
  return { run, sha };
}

it('W-FWD forget a phrase through the core in the live install, then restore a backup whose memcore.db still holds it: the restored memcore.db holds no note with the phrase and the booted copy does not list it', async () => {
  const { run, sha } = await forgottenLive('fwd');
  try {
    await run.restore('before', sha);
    const atRest = coreHolds(run.dataDir);
    await run.activate();
    await run.boot();
    const restored = await run.shown();
    expect({ atRest, restored }, 'W-FWD').toEqual({ atRest: [], restored: WITHOUT_X });
  } finally { run.cleanup(); }
}, 600000);

it('W-REFUSE a live core file that cannot be read refuses the restore (memcore.db named) with nothing moved', async () => {
  const { run, sha } = await forgottenLive('refuse');
  try {
    // the live core file is not a database: the restore cannot read what it forgot, so it is refused and nothing moves
    const core = join(run.dataDir, 'memcore.db');
    writeFileSync(core, Buffer.alloc(8192, 7));
    const refused = await run.restore('before', sha).then(() => null, (error: { code?: string; path?: string; message?: string }) => ({ code: error.code, path: error.path,
      advice: String(error.message).endsWith('Original installation data was preserved. Close any other Murage windows and try again. If this keeps happening, contact support.') }));
    const own = basename(run.dataDir);
    const leftover = readdirSync(dirname(run.dataDir)).filter(name => name.includes(own) && (name.includes('.restore-') || name.endsWith('.restore.json')));
    const live = existsSync(join(run.dataDir, 'messages.db')) && readFileSync(core).equals(Buffer.alloc(8192, 7));
    expect({ refused, leftover, live }, 'W-REFUSE').toEqual({ refused: { code: 'RESTORE_PREPARATION_FAILED', path: 'memcore.db', advice: true }, leftover: [], live: true });
  } finally { run.cleanup(); }
}, 600000);

it('W-NOTEBOOK forget a note by id in the live install, then restore a backup whose bot notebook still holds its line: the restored copy\'s first start takes that exact line out of MEMORY.md, keeps the others and settles its rows', async () => {
  const run = await setup('notebook');
  try {
    await run.boot(); // the bring-over: three notes in the core
    await fixture!.stop();
    const notebook = join(run.dataDir, 'workspaces', run.bot, 'MEMORY.md');
    const kept = ['- The fixture keeps amber kettles.', '- A kept notebook line about the garden gate.'];
    mkdirSync(dirname(notebook), { recursive: true });
    writeFileSync(notebook, ['# Notes', '- The fixture keeps cobalt lanterns.', ...kept, ''].join('\n'));
    const sha = await run.backup('before');
    await run.boot();
    const listed = (await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes as Note[] ?? [];
    const noteIds = listed.filter(note => note.botId === run.bot && note.text.includes(X)).map(note => note.noteId);
    const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds })).status;
    const live = await run.shown();
    await fixture!.stop();
    expect({ ids: noteIds.length > 0, forgot, live }, 'setup').toEqual({ ids: true, forgot: 200, live: WITHOUT_X });
    await run.restore('before', sha);
    await run.activate();
    const restoredBefore = readFileSync(notebook, 'utf8').includes(X);
    await run.boot();
    await fixture!.stop();
    const lines = readFileSync(notebook, 'utf8').split('\n').filter(Boolean);
    const db = new DatabaseSync(join(run.dataDir, 'messages.db'));
    let owed: number;
    try { owed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(FORGET_OWED) ? Number((db.prepare(`SELECT count(*) AS n FROM ${FORGET_OWED} WHERE units=0`).get() as { n: number }).n) : 0; } finally { db.close(); }
    expect({ restoredBefore, lines, owed }, 'W-NOTEBOOK').toEqual({ restoredBefore: true, lines: ['# Notes', ...kept], owed: 0 });
  } finally { run.cleanup(); }
}, 600000);

it('W-SETTINGS-NOTEBOOK removes the forgotten note by line from every bot notebook', async () => {
  const run = await setup('settings-notebook');
  await run.boot();
  const second = await api('POST', '/api/bots', { name: 'Other notebook fixture' });
  expect(second.status).toBe(201);
  const notebooks = [run.bot, second.body.bot.id].map(bot => join(run.dataDir, 'workspaces', bot, 'MEMORY.md'));
  const keeping = '# Notes\n- The fixture keeps amber kettles.\n- The fixture keeps cobalt lanterns. They are decorative.\n';
  for (const notebook of notebooks) {
    mkdirSync(dirname(notebook), { recursive: true });
    writeFileSync(notebook, keeping + '- The fixture keeps cobalt lanterns.\n');
  }
  const listed = (await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes as Note[];
  const noteIds = listed.filter(note => note.botId === run.bot && note.text.includes(X)).map(note => note.noteId);
  expect(noteIds).toHaveLength(1);
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds });
  expect(forgot.status).toBe(200);
  expect(await run.shown()).toEqual(WITHOUT_X);
  expect(notebooks.map(path => readFileSync(path, 'utf8'))).toEqual([keeping, keeping]);
}, 60_000);
