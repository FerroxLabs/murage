// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// M2 memraw-forget (DESIGN-MEMRAW-1025 section 6, q1025-memforget2 DESIGN-FORGET-CORE-1025 B/D WF1), through the shipped HTTP door on a
// started server: POST /api/memory/action {action:"forget",kind:"phrase"}. Forgotten means removed from this computer: after the forget,
// on a throwaway COPY of the data dir, no column of any table of any SQLite file and no raw byte of those files or their WALs holds the
// phrase, whichever core holds the derived rows. The sibling fact said in the same message survives.
// Owners: witness + forget = q1025-memforget2; route = memory/settings.ts (q1025-memforget2 for the phrase unit); rulings = MAIN.
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

const PHRASE = 'violet harbor 5512';
const SIBLING = 'amber crates';
let fixture: VerificationServer;
let headers: Record<string, string>;
let threadId = '';
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const sqliteFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return sqliteFiles(path);
  return /\.(db|sqlite|sqlite3)(-wal)?$/.test(name) ? [path] : [];
});
/** Every column of every table of every SQLite file under dir: rows holding the needle (case-insensitive). Counts and names only. */
function tableHits(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const file of sqliteFiles(dir).filter(f => !f.endsWith('-wal'))) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]) {
        const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
        let cols: string[];
        try { cols = (db.prepare(`PRAGMA table_info(${q(name)})`).all() as { name: string }[]).map(c => c.name); } catch { hits.push(`${file}:${name}:UNREADABLE`); continue; }
        for (const col of cols) {
          try {
            const n = Number((db.prepare(`SELECT count(*) AS n FROM ${q(name)} WHERE instr(lower(CAST(${q(col)} AS TEXT)),lower(?))>0`).get(needle) as { n: number }).n);
            if (n) hits.push(`${file.slice(dir.length)}:${name}.${col}=${n}`);
          } catch { hits.push(`${file.slice(dir.length)}:${name}.${col}:UNREADABLE`); }
        }
      }
    } finally { db.close(); }
  }
  return hits;
}
/** Raw bytes of every SQLite file and WAL under dir that hold the needle (ASCII case fold). */
const byteHits = (dir: string, needle: string) => sqliteFiles(dir).filter(f => readFileSync(f).toString('latin1').toLowerCase().includes(needle.toLowerCase())).map(f => f.slice(dir.length));

async function authorize() {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
async function restart() { await fixture.restart(); await authorize(); }

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  await authorize();
  const created = await api('POST', '/api/bots', { name: 'Shelf Helper' });
  expect(created.status).toBe(201);
  threadId = created.body.bot.threadId;
  await fixture.stop();
  // chat history: two owner messages say the phrase, one of them also says the sibling fact (written into the server's own file)
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    const rows = [
      { id: 'mf2-a', role: 'user', text: `My locker code is ${PHRASE}. Also the shed keeps ${SIBLING}.`, at: 1_700_000_000_010 },
      { id: 'mf2-b', role: 'bot', text: 'Noted.', at: 1_700_000_000_020 },
      { id: 'mf2-c', role: 'user', text: `Repeat: ${PHRASE.toUpperCase()} is the code.`, at: 1_700_000_000_030 },
    ].map((row, i, all) => ({ ...row, kind: 'text', parentId: i === 0 ? null : all[i - 1]!.id }));
    const insert = db.prepare('INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,?,?,?)');
    for (const row of rows) insert.run(threadId, row.id, row.at, row.role, row.kind, row.text, JSON.stringify(row));
    db.prepare('INSERT INTO thread_state(thread_id,active_leaf_id) VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id=excluded.active_leaf_id').run(threadId, 'mf2-c');
  } finally { db.close(); }
  await restart();
  // the owner saved both facts (derived rows of the record core: records, index receipts, FTS)
  for (const [actionId, text] of [['mf2-save-phrase', `The locker code is ${PHRASE}.`], ['mf2-save-sibling', `The shed keeps ${SIBLING}.`]]) {
    const saved = await api('POST', '/api/memory/action', { action: 'remember', actionId, text });
    expect(saved.status, `setup: remember works: ${JSON.stringify(saved.body)}`).toBe(200);
  }
}, 180_000);
afterAll(async () => { await fixture?.close(); });

it('WF1 a phrase forget leaves no copy of the phrase in any table, column or raw byte of the data dir; the sibling fact stays', async () => {
  const before = mkdtempSync(join(tmpdir(), 'mf2-before-'));
  try {
    await fixture.stop(); cpSync(fixture.info.dataDir, before, { recursive: true }); await restart();
    expect(tableHits(before, PHRASE).length, 'setup: the phrase is in the store before the forget').toBeGreaterThan(0);
  } finally { rmSync(before, { recursive: true, force: true }); }

  const forgot = await api('POST', '/api/memory/action', { action: 'forget', kind: 'phrase', phrase: PHRASE });
  // the proof runs on a throwaway copy taken with the server stopped (its WAL is the server's own; nothing is checkpointed by the test)
  await fixture.stop();
  const copy = mkdtempSync(join(tmpdir(), 'mf2-after-'));
  try {
    cpSync(fixture.info.dataDir, copy, { recursive: true });
    expect(tableHits(copy, PHRASE), `forget answered ${forgot.status} ${JSON.stringify(forgot.body)}: tables still holding the phrase`).toEqual([]);
    expect(byteHits(copy, PHRASE), 'raw bytes still holding the phrase').toEqual([]);
    expect(tableHits(copy, SIBLING).some(hit => hit.includes(':messages.text=')), 'the sibling fact said in the same message stays in the chat').toBe(true);
    expect(tableHits(copy, SIBLING).some(hit => hit.includes(':memory_records.text=')), 'the sibling saved fact stays').toBe(true);
  } finally { rmSync(copy, { recursive: true, force: true }); await restart(); }
  expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
  expect(forgot.body, 'counts only, never the words').not.toHaveProperty('phrase');
}, 240_000);
