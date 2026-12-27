// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate: DESIGN-MEMRAW-1025 section 9, row W11b (the server is killed inside the bring-over transaction, and again right after
// it commits, before the core answers anything; the start after that lists the notes exactly once) and the first-turn row (the owner's first
// line after the upgrade carries the brought-over pinned notes). Its own file: the 1.0.24 build's modules read
// the data folder once per process, so each row with its own folder runs in its own file. Harness as memcore-migrate-1025-api.test.ts.
// Owners: this witness, server/memcore/legacy-v14.ts, server/memcore/step-back.ts and their calls (door.ts openMemcore and the two forget
// doors, installation-recovery-command.ts --to 14) = lane q1025-memraw-migrate.
// One started server on one data folder: it first runs with the core switch OFF (the 1.0.24 behaviour of this tree), then the 1.0.24 build
// itself (rc/1024-rc14b 70966297e2: its own config, database and schema modules, its own module state) opens that folder and writes the legacy
// records through its own connection, then the server restarts with the switch ON (the upgrade). The owner list and forget are the shipped
// owner route (/api/memory/action); the step back is the recovery command; the 1.0.24 build opens the folder again at the end.
// Extended tier: the 1.0.24 tree must be extracted at .memv2-compat-old-1024 inside this checkout (`git archive 70966297e2 server shared src/lib src/locales
// electron package.json`; pnpm-lock.yaml and package.json are byte-identical, so the same node_modules resolve). Without it the row FAILS.
import { rmSync, closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';

/** rc/1024-rc14b, the 1.0.24 release candidate (no 1.0.24 tag exists in the hub): memory format 15 there and here, so the step back has no schema step. */
const V1024 = resolve('.memv2-compat-old-1024');
const SWITCH = 'memcore-switch-on';
/** A file in the data folder naming where the next start of the server kills itself (SIGKILL, no handler runs): 'in' = on the second note
 * the bring-over inserts, inside its transaction; 'after' = right after the transaction that wrote the bring-over state row commits. The
 * server removes the file before it dies, so the start after that one runs to the end. */
const KILL = 'kill-bring-over';
/** The heading of the pinned notes a turn is given (memcore/door.ts PINNED_NOTES_HEADING). */
const HEADING = 'Saved notes (you were asked to keep these; newest first):';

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

/** One started server per row, on its own data folder. */
async function launch() {
  if (!existsSync(join(V1024, 'server', 'database.ts'))) throw new Error(`W11/W12: the 1.0.24 tree is not at ${V1024}`);
  await fixture?.close();
  fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: ['fixture reply'] }, instrumentationSource: `
    // the core switch, read at each start from a file in the data folder: off until the row turns it on (the upgrade)
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
    // the crash: the real process dies by SIGKILL at the named point of the real bring-over (openMemcore at load, memory/routes.ts)
    { const fs = await import('node:fs'); const path = await import('node:path'); const sqlite = await import('node:sqlite');
      const file = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(KILL)});
      const at = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const die = () => { fs.rmSync(file, { force: true }); process.kill(process.pid, 'SIGKILL'); };
      let notes = 0, last = '';
      const run = sqlite.StatementSync.prototype.run, exec = sqlite.DatabaseSync.prototype.exec;
      sqlite.StatementSync.prototype.run = function (...args) {
        const result = run.apply(this, args); last = String(this.sourceSQL);
        if (at === 'in' && last.startsWith('INSERT OR IGNORE INTO notes(') && last.includes('kind,record,idem,called') && ++notes === 2) die();
        return result;
      };
      sqlite.DatabaseSync.prototype.exec = function (sql) {
        const result = exec.call(this, sql);
        if (at === 'after' && sql === 'COMMIT' && last.includes('INTO legacy_bring_over')) die();
        return result;
      }; }
  ` });
  await proveOwner();
}
afterAll(async () => { await fixture?.close(); });

/** The 1.0.24 build's own modules, loaded against this data folder (its config reads MURAGE_DATA_DIR when it is first imported). */
async function v1024() {
  const before = process.env.MURAGE_DATA_DIR;
  process.env.MURAGE_DATA_DIR = fixture.info.dataDir;
  try {
    const url = (path: string) => pathToFileURL(join(V1024, path)).href;
    return {
      db: await import(url('server/database.ts')) as { database(): any; closeDatabase(): void },
      schema: await import(url('server/memory/schema.ts')) as { validateMemorySchema(db: any): unknown },
      workspace: await import(url('server/workspace.ts')) as { loadMemory(botId: string): { text: string } | null },
    };
  } finally { if (before === undefined) delete process.env.MURAGE_DATA_DIR; else process.env.MURAGE_DATA_DIR = before; }
}

const T = Date.parse('2026-11-01T00:00:00Z');
/** What a 1.0.24 owner had: one bot scope and one chat scope of the bot, an excluded chat, records in every state 1.0.24 knew. */
function writeLegacy(db: any, bot: string, thread: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO memory_scopes VALUES('mig-scope-bot','bot',?,'[]',0),('mig-scope-chat','conversation',?,'[]',0)").run(bot, thread);
    db.prepare("INSERT INTO memory_scope_bindings VALUES('mig-bind-bot','mig-scope-bot','bot',?,0,'granted','{}'),('mig-bind-chat','mig-scope-chat','bot',?,0,'granted','{}')").run(bot, bot);
    // the owner's excluded chat list (memory settings), kept or made
    db.prepare(`INSERT INTO memory_scope_bindings VALUES('memory-owner-settings','mig-scope-bot','owner','owner',0,'granted',json_object('excludedThreadIds',json_array('mig-thread-excluded')))
      ON CONFLICT(id) DO UPDATE SET intent=json_set(intent,'$.excludedThreadIds',json_array('mig-thread-excluded'))`).run();
    const source = db.prepare("INSERT INTO memory_sources VALUES(?,'mig-scope-chat',?,?,NULL,1,?,'message','owner','ok',NULL,'active')");
    const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,'{}',?)");
    source.run('mig-src-chat', thread, 'mig-msg-1', 'mig-h1'); version.run('mig-src-chat', 'mig-h1', T);
    source.run('mig-src-excluded', 'mig-thread-excluded', 'mig-msg-2', 'mig-h2'); version.run('mig-src-excluded', 'mig-h2', T);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,?,?,?,?,NULL,NULL,?)");
    const rows: Array<[string, string, string, string, string, number]> = [
      ['mig-rec-pinned', 'mig-scope-bot', 'The fixture keeps cobalt lanterns.', 'owner-statement', 'active', 1],
      ['mig-rec-saved', 'mig-scope-bot', 'The fixture keeps amber kettles.', 'owner-statement', 'active', 0],
      ['mig-rec-learned', 'mig-scope-chat', 'The fixture keeps teal compasses.', 'assistant-inference', 'active', 0],
      ['mig-rec-excluded', 'mig-scope-chat', 'The fixture keeps rust pennants.', 'assistant-inference', 'active', 0],
      ['mig-rec-superseded', 'mig-scope-bot', 'The fixture keeps grey ledgers.', 'owner-statement', 'superseded', 0],
      ['mig-rec-archived', 'mig-scope-bot', 'The fixture keeps olive ledgers.', 'owner-statement', 'archived', 0],
      ['mig-rec-candidate', 'mig-scope-chat', 'The fixture keeps mauve ledgers.', 'assistant-inference', 'candidate', 0],
      ['mig-rec-forgotten', 'mig-scope-bot', 'The fixture keeps navy ledgers.', 'owner-statement', 'active', 0],
    ];
    rows.forEach(([id, scope, text, assertion, state, pinned], n) => record.run(id, scope, text, assertion, state, pinned, T + n, T + n));
    // (1.0.24's own trigger writes each record's details row)
    const evidence = db.prepare('INSERT INTO memory_evidence VALUES(?,1,?,1,0,10)');
    evidence.run('mig-rec-learned', 'mig-src-chat'); evidence.run('mig-rec-excluded', 'mig-src-excluded'); evidence.run('mig-rec-candidate', 'mig-src-chat');
    db.prepare("INSERT INTO memory_tombstones VALUES('mig-tomb','record','mig-rec-forgotten',NULL,NULL,0,'owner-forget',?)").run(T);
    // 1.0.24 writes a projection receipt for every record it indexed (a foreign key into memory_records)
    const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'done','done',NULL)");
    for (const [id] of rows) receipt.run(id);
    db.exec("UPDATE memory_meta SET mode='active'");
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** The start of the server that is killed: it never answers ready. */
async function killedStart(at: 'in' | 'after') {
  writeFileSync(join(fixture.info.dataDir, KILL), at);
  try { await fixture.restart(); return false; } catch { return !existsSync(join(fixture.info.dataDir, KILL)); }
}

it('W11b + first turn: the server killed inside the bring-over transaction, and again right after it commits, comes back with every live 1.0.24 record a note exactly once, and its first turn carries the pinned ones', async () => {
  await launch();
  const created = await api('POST', '/api/bots', { name: 'Migrate fixture crash' });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  await fixture.stop();
  // 1.0.24 makes its own file, as a 1.0.24 owner has it: the file this build's first start made is a later format, which 1.0.24 rightly refuses
  for (const name of ['messages.db', 'messages.db-wal', 'messages.db-shm']) rmSync(join(fixture.info.dataDir, name), { force: true });
  const old = await v1024();
  writeLegacy(old.db.database(), bot.id, bot.threadId);
  old.db.closeDatabase();
  writeFileSync(join(fixture.info.dataDir, SWITCH), '1');
  // 1. the first start of 1.0.25 dies inside the bring-over transaction (one note inserted, the state row not yet)
  const killedIn = await killedStart('in');
  // (opened only if it is there: opening a missing file would make an empty one, and a build with no core file must reach the assertion below)
  const afterIn = (() => { if (!existsSync(join(fixture.info.dataDir, 'memcore.db'))) return 'no core file';
    const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
    try { return Number((core.prepare('SELECT count(*) AS n FROM notes').get() as any).n); } finally { core.close(); } })();
  // 2. the next start runs it again and dies right after it commits, before the core answers anything
  const killedAfter = await killedStart('after');
  // 3. the start after that one serves. The owner's first line to the bot: the turn render path (server/index.ts direct dispatch ->
  // memory/routes.ts memcoreTurnNotes -> memcore/door.ts memcorePinnedBlock) reads the core as the load left it, before any memory call opens it
  await fixture.restart(); await proveOwner();
  const line = 'First line after the upgrade.';
  const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line })).status;
  const turnPrompt = () => (existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, 'utf8').split('\n').filter(Boolean).map(entry => JSON.parse(entry) as { prompt: string }) : [])
    .find(entry => String(entry.prompt).includes(line))?.prompt ?? ''; // (this engine's log line names no bot; the line is this bot's only turn)
  for (const until = Date.now() + 60000; !turnPrompt() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
  // the pinned block of that turn (its own heading; the old layer's blocks are not counted)
  const block = turnPrompt().split(HEADING)[1] ?? '';
  const firstTurn = { reached: turnPrompt().includes(line), heading: turnPrompt().includes(HEADING), pinned: ['cobalt lanterns', 'amber kettles', 'teal compasses'].map(words => block.includes(words)) };
  // then the owner lists the notes
  const notes = ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Array<{ noteId: string; botId: string; place: string; text: string; pinned: boolean; state: string }>;
  const shown = notes.map(note => `${note.botId === bot.id} ${note.place === `direct:${bot.id}`} ${note.pinned} ${note.text}`).sort();
  // D-M12: a forget whose owed 1.0.24 purge cannot be written (a trigger in the core file refuses that row) is refused and removes nothing
  await fixture.stop();
  { const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
    core.exec("CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); CREATE TRIGGER fixture_owed_refused BEFORE INSERT ON legacy_purge_owed BEGIN SELECT RAISE(ABORT,'fixture: the owed purge cannot be written'); END");
    core.close(); }
  await fixture.restart(); await proveOwner();
  const cobalt = notes.find(note => note.text.includes('cobalt lanterns'))?.noteId ?? 'n_000000000000';
  const unmarked = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [cobalt] })).status;
  const kept = ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).some((note: { noteId: string; state: string }) => note.noteId === cobalt && note.state === 'active');
  expect({ killedIn, afterIn, killedAfter, sent, firstTurn, shown, unmarked: unmarked === 200 ? 'forgot' : 'refused', kept }).toEqual({
    killedIn: true, afterIn: 0, killedAfter: true, sent: 202, firstTurn: { reached: true, heading: true, pinned: [true, true, false] },
    shown: [
      'true true false The fixture keeps teal compasses.',
      'true true true The fixture keeps amber kettles.',
      'true true true The fixture keeps cobalt lanterns.',
    ],
    unmarked: 'refused', kept: true,
  });
}, 300000);

// r26 (Opus r25 H2, Astra r25 pass 2; q1025-memraw-forget): a switch-on start whose core file fails its check rebuilds it (memcore/index.ts).
// Its own folder: the 1.0.24 records are written into this tree's messages.db (writeLegacy, the same rows; the 1.0.24 build itself refuses a
// format-15 folder), then the upgrade start brings them over. The owner forgets the brought-over note 'amber kettles' through the core, which
// leaves the purge of the 1.0.24 copy owed (it runs at the next start), and the server stops. One page of the core file is then broken for
// real, and the next start rebuilds it: the forgotten record must not come back as a note from the unpurged copy, and the owed purge runs.
it('W11-CORRUPT-OWED a damaged core file rebuilt at a start while a forget still owes the 1.0.24 purge: the forgotten record is not brought over again and the purge runs', async () => {
  await launch();
  const created = await api('POST', '/api/bots', { name: 'Migrate fixture corrupt' });
  const bot = created.body.bot as { id: string; threadId: string };
  await fixture.stop();
  { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); try { writeLegacy(db, bot.id, bot.threadId); } finally { db.close(); } }
  writeFileSync(join(fixture.info.dataDir, SWITCH), '1');
  await fixture.restart(); await proveOwner();
  const list = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Array<{ noteId: string; text: string; state: string }>;
  const amber = (await list()).find(note => note.text.includes('amber kettles'))?.noteId ?? 'n_000000000000';
  const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [amber] })).status;
  await fixture.stop();
  const legacyAmber = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
    try { return Number((db.prepare("SELECT count(*) AS n FROM memory_records WHERE id='mig-rec-saved'").get() as any).n); } finally { db.close(); } };
  const corePath = join(fixture.info.dataDir, 'memcore.db');
  let owed = 0, page = 0, size = 0;
  { const core = new DatabaseSync(corePath);
    try { core.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); owed = Number((core.prepare('SELECT count(*) AS n FROM legacy_purge_owed').get() as any).n);
      size = Number((core.prepare('PRAGMA page_size').get() as any).page_size); page = Number((core.prepare("SELECT rootpage FROM sqlite_schema WHERE name='entries'").get() as any).rootpage); } finally { core.close(); } }
  const before = { created: created.status, brought: amber !== 'n_000000000000', forgot, owed, legacy: legacyAmber() };
  // an invalid page type in the root page of the record table: the file's check fails, the state tables still read
  const fd = openSync(corePath, 'r+'); try { writeSync(fd, Buffer.from([0]), 0, 1, (page - 1) * size); } finally { closeSync(fd); }
  await fixture.restart(); await proveOwner();
  const rebuilt = readdirSync(fixture.info.dataDir).some(name => /^memcore\.db\.corrupt-\d+$/.test(name));
  const after = { amberNote: (await list()).some(note => note.text.includes('amber kettles') && note.state === 'active'), legacy: legacyAmber() };
  expect({ before, page: page > 1, rebuilt }).toEqual({ before: { created: 201, brought: true, forgot: 200, owed: 1, legacy: 1 }, page: true, rebuilt: true });
  expect(after).toEqual({ amberNote: false, legacy: 0 });
}, 300000);
