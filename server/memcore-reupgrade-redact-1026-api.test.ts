// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-sinkclass (MAIN-RULING :16227): server/memcore/re-upgrade.ts redactSecretsInText sinks on the shipped path (the server open,
// door.ts openMemcore). :83 a step-back notebook line comes back as a note with its secret masked; :105 a notebook line whose live
// 1.0.24 note holds the same words unmasked is matched on the masked words, so it is not brought back twice.
// Owners: this witness = q1026-sinkclass; server/memcore/re-upgrade.ts and its call in door.ts openMemcore = lane q1025-memraw-migrate.
// One started server on its own data folder; the 1.0.24 record and the notebook are written while the server is stopped; the owner
// list is the shipped owner route (/api/memory/action).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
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
const NOTEBOOK_VALUE = 'sk-' + 'n'.repeat(32), LEGACY_VALUE = 'sk-' + 'v'.repeat(32);
const NOTEBOOK_WORDS = `The fixture copper gate key is ${NOTEBOOK_VALUE} today.`, LEGACY_WORDS = `The fixture vault key is ${LEGACY_VALUE}.`;
/** A 1.0.24 owner statement saved before its words were masked. */
function writeLegacy(dataDir: string, bot: string) {
  const db = new DatabaseSync(join(dataDir, 'messages.db'));
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO memory_scopes VALUES('redact-scope-bot','bot',?,'[]',0)").run(bot);
    db.prepare("INSERT INTO memory_scope_bindings VALUES('redact-bind-bot','redact-scope-bot','bot',?,0,'granted','{}')").run(bot);
    db.prepare("INSERT INTO memory_records VALUES('redact-rec',1,'redact-scope-bot','fact',?,'owner-statement','active',?,?,NULL,NULL,?)").run(LEGACY_WORDS, 0, T, T);
    db.exec("UPDATE memory_meta SET mode='active'");
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}

type Note = { noteId: string; botId: string; place: string; text: string; state: string; pinned: boolean };
const list = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body?.notes ?? []) as Note[];

it('RE-UPGRADE-SECRET a notebook line comes back with its secret masked (note list and core file), and a line matching a live unmasked 1.0.24 note is not brought back twice', async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
  ` });
  await proveOwner();
  const dataDir = fixture.info.dataDir;
  const created = await api('POST', '/api/bots', { name: 'Notebook fixture' });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string };
  await fixture.stop();
  writeLegacy(dataDir, bot.id);
  const memory = join(dataDir, 'workspaces', bot.id, 'memory');
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, 'from-1.0.25.md'), ['# Notes from Murage 1.0.25', `- ${NOTEBOOK_WORDS} (2026-11-01, direct:${bot.id})`, `- ${LEGACY_WORDS} (2026-11-01, direct:${bot.id}, pinned)`, ''].join('\n'));
  writeFileSync(join(dataDir, SWITCH), '1');
  await fixture.restart(); await proveOwner();
  const notes = (await list()).filter(note => note.botId === bot.id);
  await fixture.stop();
  const core = ['memcore.db', 'memcore.db-wal'].map(name => join(dataDir, name)).filter(existsSync).map(file => readFileSync(file).toString('latin1')).join('\n');
  expect.soft(notes.filter(note => note.text.includes('copper gate')).map(note => note.text), 're-upgrade.ts:83 the notebook note comes back masked')
    .toEqual([`The fixture copper gate key is «redacted ${NOTEBOOK_VALUE.length} chars» today.`]);
  expect.soft([NOTEBOOK_VALUE, LEGACY_VALUE].flatMap(value => [core.includes(value), JSON.stringify(notes).includes(value)]), 're-upgrade.ts:83 + legacy-v14.ts:82 no byte of either secret is kept').toEqual([false, false, false, false]);
  expect.soft(notes.filter(note => note.text.includes('vault key')).length, 're-upgrade.ts:105 the live 1.0.24 note is matched on its masked words: one note, not two').toBe(1);
}, 300000);
