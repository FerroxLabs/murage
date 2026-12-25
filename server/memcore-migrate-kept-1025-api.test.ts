// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate: DESIGN-MEMRAW-1025 section 9, row W12 row 2 (step back with nothing forgotten in 1.0.25). Its own file: the 1.0.24
// build's modules read the data folder once per process, so each row with its own folder runs in its own file. Harness as memcore-migrate-1025-api.test.ts.
// Owners: this witness, server/memcore/legacy-v14.ts, server/memcore/step-back.ts and their calls (door.ts openMemcore and the two forget
// doors, installation-recovery-command.ts --to 14) = lane q1025-memraw-migrate.
// One started server on one data folder: it first runs with the core switch OFF (the 1.0.24 behaviour of this tree), then the 1.0.24 build
// itself (rc/1024-rc14b 70966297e2: its own config, database and schema modules, its own module state) opens that folder and writes the legacy
// records through its own connection, then the server restarts with the switch ON (the upgrade). The owner list and forget are the shipped
// owner route (/api/memory/action); the step back is the recovery command; the 1.0.24 build opens the folder again at the end.
// Extended tier: the 1.0.24 tree must be extracted at .memv2-compat-old-1024 inside this checkout (`git archive 70966297e2 server shared src/lib src/locales
// electron package.json`; pnpm-lock.yaml and package.json are byte-identical, so the same node_modules resolve). Without it the row FAILS.
import { rmSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';

/** rc/1024-rc14b, the 1.0.24 release candidate (no 1.0.24 tag exists in the hub): memory format 15 there and here, so the step back has no schema step. */
const V1024 = resolve('.memv2-compat-old-1024');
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

/** One started server per row, on its own data folder. */
async function launch() {
  if (!existsSync(join(V1024, 'server', 'database.ts'))) throw new Error(`W11/W12: the 1.0.24 tree is not at ${V1024}`);
  await fixture?.close();
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    // the core switch, read at each start from a file in the data folder: off until the row turns it on (the upgrade)
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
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

it('W12 row 2: with nothing forgotten in 1.0.25, the step back leaves the 1.0.24 records exactly as they were and removes the core file', async () => {
  await launch();
  const created = await api('POST', '/api/bots', { name: 'Migrate fixture kept' });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  await fixture.stop();
  // 1.0.24 makes its own file, as a 1.0.24 owner has it: the file this build's first start made is a later format, which 1.0.24 rightly refuses
  for (const name of ['messages.db', 'messages.db-wal', 'messages.db-shm']) rmSync(join(fixture.info.dataDir, name), { force: true });
  const old = await v1024();
  writeLegacy(old.db.database(), bot.id, bot.threadId);
  // 1.0.24's record index beside it (derived from the records, so it holds their words): the entries table and lexical index it keeps
  { const index = new DatabaseSync(join(fixture.info.dataDir, 'memory-index.db'));
    index.exec("CREATE TABLE entries(id TEXT NOT NULL,version INTEGER NOT NULL,scope_id TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,version)); CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61')");
    for (const row of old.db.database().prepare('SELECT id,version,scope_id,text FROM memory_records').all() as any[]) {
      index.prepare('INSERT INTO entries VALUES(?,?,?,?)').run(row.id, row.version, row.scope_id, row.text);
      index.prepare('INSERT INTO lexical(id,version,text) VALUES(?,?,?)').run(row.id, row.version, row.text);
    }
    index.close(); }
  const records = (db: any) => db.prepare('SELECT id,version,state,text FROM memory_records ORDER BY id').all().map((row: any) => `${row.id} ${row.state} ${row.text}`);
  const before = records(old.db.database());
  old.db.closeDatabase();
  writeFileSync(join(fixture.info.dataDir, SWITCH), '1');
  await fixture.restart(); await proveOwner();
  const brought = ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []).length;
  await fixture.stop();
  let stepped: Record<string, unknown>;
  try { stepped = await installationRecoveryCommand(['memory-downgrade', '--data-dir', fixture.info.dataDir, '--to', '14']); }
  catch (error) { stepped = { error: (error as { code?: string }).code ?? String(error) }; }
  const opened = old.db.database();
  let validated = 'ok';
  try { old.schema.validateMemorySchema(opened); } catch (error) { validated = (error as { code?: string }).code ?? String(error); }
  const after = records(opened);
  old.db.closeDatabase();
  expect({ before: before.length, brought, stepped: [stepped.operation, stepped.purged, stepped.removed, stepped.exported], validated, same: JSON.stringify(after) === JSON.stringify(before),
    coreFile: existsSync(join(fixture.info.dataDir, 'memcore.db')), notebook: existsSync(join(fixture.info.dataDir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md')) })
    .toEqual({ before: 8, brought: 3, stepped: ['memory-step-back', false, true, {}], validated: 'ok', same: true, coreFile: false, notebook: false });
}, 300000);
