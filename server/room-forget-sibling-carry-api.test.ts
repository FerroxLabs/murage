// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-red2 (H274, MAIN-RULING :37059 (4)); the receipt fence = server/memory/deny-read.ts contentReceiptVerdict
// (q1026-red2); the Undo carry = server/memory/restore.ts carryRestoredMemoryDeletions (cl-restoreforget1); ruling = MAIN-RULER.
//
// W4k, the equal-epoch carry row: a receipt written in the original BEFORE an Undo carries a Forget made in the restored copy cites the owner
// line's own message source and the kept sibling. The carry writes the Forget's kept mark on that line and takes
// max(deletion_epoch, ledger epoch), which leaves deletion_epoch EQUAL to the receipt's when the original had made more Forgets of its own;
// it moves policy_revision by one in the same statement (restore.ts). The receipt must stay withheld after the carry (the fence reads the
// pair, deny-read.ts since_forget). The stores are built by a real booted room (saves, Forgets, a memory_get receipt); the Undo carry itself
// cannot be reached through a booted server here (it runs at installation start-up, installation-restore.ts), so it is driven offline on
// copies of that store, as MAIN-RULING :37059 (4) allows.
// Synthetic fixture text only; loopback server, no network or credentials.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { refsLookup } from './memory/deny-read.ts';
import type { LineageReader } from './memory/lineage-types.ts';
import { carryRestoredMemoryDeletions } from './memory/restore.ts';
import { removeTempDirSync } from './testing/cleanup.ts';
import { GONE, PAIR_LINE, SIB, SIB_WORD, launchForgetSiblingRoom } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
const scratch: string[] = [];
beforeAll(async () => { room = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await room?.close(); for (const dir of scratch.splice(0)) removeTempDirSync(dir); });

/** A consistent copy of the live store into a new folder (VACUUM INTO reads the committed state, the server keeps running). */
const snapshot = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `forgetsib-${name}-`)); scratch.push(dir);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(room.fixture.info.dataDir, 'messages.db'));
  try { db.exec('PRAGMA busy_timeout=10000'); db.exec(`VACUUM INTO '${join(dir, 'messages.db').replaceAll("'", "''")}'`); } finally { db.close(); }
  return dir;
};
const OWNER_READER = { audience: null, settled: true } as LineageReader;

it.skipIf(process.platform !== 'linux')('W4k a receipt written before an Undo carry stays withheld when the carry leaves deletion_epoch equal', async () => {
  const { room: chat } = await room.newRoom('Forgetsib carry');
  const { goneId, sibId, source } = await room.savePair(chat);
  // two other memories on their own owner lines, which the original forgets on its own after the backup the copy came from
  const others: string[] = [];
  for (const words of ['The room fixture marker finch3301 means the shed door.', 'The room fixture marker robin4402 means the gate bell.']) {
    room.plan({ saves: [words] });
    const [saved] = await room.say(chat, `Please remember this. ${words}`);
    expect(saved?.saved?.[0]?.result.state, 'setup: the other memory is saved').toBe('active');
    others.push(String(saved!.saved![0]!.result.candidateId));
  }
  for (const id of others) await room.forgetRecord(id);
  // the receipt: a room turn's memory_get of the kept sibling, citing it and the owner line's own source, before the pair's Forget
  room.plan({ handles: [{ id: sibId, version: 1 }] });
  await room.say(chat, 'What do you remember about the attic lamp?');
  const receipt = room.store(db => db.prepare('SELECT bundle_id AS b,deletion_epoch AS e,policy_revision AS p FROM memory_disclosures WHERE record_versions LIKE ? AND source_versions LIKE ? ORDER BY rowid DESC LIMIT 1')
    .get(`%${sibId}%`, `%${source}%`)) as { b: string; e: number; p: number } | undefined;
  expect(receipt, 'setup: a receipt cites the kept sibling and the owner line\'s own source').toBeDefined();
  expect(room.store(db => String(db.prepare('SELECT record_versions AS r FROM memory_disclosures WHERE bundle_id=?').get(receipt!.b)?.r)), 'setup: the receipt does not cite the fact the copy forgets').not.toContain(goneId);
  const original = snapshot('original');
  // the restored copy: the Forget of one fact of the pair is made there
  await room.forgetRecord(goneId);
  const restored = snapshot('restored');
  // W4j (MAIN-RULING :37011 (4)): in the store that made the Forget, the same receipt written before it stays withheld (both counters moved)
  const live = new DatabaseSync(join(restored, 'messages.db'));
  try {
    expect(live.prepare("SELECT reason FROM memory_deny_point WHERE thread_id=?").all(chat.threadId).map(row => String(row.reason)), 'setup: the Forget wrote the kept mark on the owner line').toContain('forget-kept');
    const verdict = refsLookup(live, [{ kind: 'receipt', bundleId: receipt!.b, lsn: 0, scopeIds: [] }], OWNER_READER);
    expect(verdict.state, `W4j the receipt from before the Forget is withheld: ${JSON.stringify(verdict)}`).toBe('withheld');
  } finally { live.close(); }
  // The copy came from a backup taken before the original's two Forgets and made one Forget of its own, so its counter is one below the
  // original's (the ledger epoch is the copy's memory_meta.deletion_epoch, restore.ts readMemoryLedger). One timeline cannot fork two
  // stores, so the copy's counter is set to that value; nothing else of either store is touched.
  const copy = new DatabaseSync(join(restored, 'messages.db'));
  try { copy.prepare('UPDATE memory_meta SET deletion_epoch=? WHERE id=1').run(receipt!.e - 1); } finally { copy.close(); }
  carryRestoredMemoryDeletions(restored, original, { activated: true });
  const db = new DatabaseSync(join(original, 'messages.db'));
  try {
    const meta = db.prepare('SELECT deletion_epoch AS e,policy_revision AS p FROM memory_meta WHERE id=1').get() as { e: number; p: number };
    expect(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(goneId), 'setup: the carry brought the Forget').toBeDefined();
    expect(db.prepare("SELECT reason FROM memory_deny_point WHERE thread_id=?").all(chat.threadId).map(row => String(row.reason)), 'setup: the carry wrote the kept mark on the owner line').toContain('forget-kept');
    expect([meta.e, meta.p > receipt!.p], 'setup: deletion_epoch equal to the receipt\'s, policy_revision moved').toEqual([receipt!.e, true]);
    expect(db.prepare('SELECT state FROM memory_disclosures WHERE bundle_id=?').get(receipt!.b)?.state, 'setup: the Undo carry leaves the receipt as it was').not.toBe('revoked');
    const verdict = refsLookup(db, [{ kind: 'receipt', bundleId: receipt!.b, lsn: 0, scopeIds: [] }], OWNER_READER);
    expect(verdict.state, `the receipt from before the carry is withheld: ${JSON.stringify(verdict)}`).toBe('withheld');
  } finally { db.close(); }
}, 420000);

// W4l (MAIN-RULING :37011 (4)/(5)): the fence's other conditions on a receipt written AFTER the Forget (both counters current), each on its own
// copy of the store the booted room left: the receipt as written is shown (the H274 case W4h drives end to end); the same receipt citing no
// record resting on the source stays withheld (M-FENCE-RAW); the same line under a plain Forget mark instead of the kept one stays withheld
// (M-FENCE-ANYREASON). The copies change one stored value each, named in the row.
it.skipIf(process.platform !== 'linux')('W4l after the Forget the fence shows the kept line\'s own source only beside its resting record and only under the kept mark', async () => {
  const { room: chat } = await room.newRoom('Forgetsib fence rows');
  const { goneId, sibId, source } = await room.savePair(chat);
  await room.forgetRecord(goneId);
  room.plan({ handles: [{ id: sibId, version: 1 }] });
  await room.say(chat, 'What do you remember about the attic lamp?', undefined, { mayEndUnsent: true });
  const receipt = room.store(db => db.prepare('SELECT bundle_id AS b FROM memory_disclosures WHERE record_versions LIKE ? AND source_versions LIKE ? ORDER BY rowid DESC LIMIT 1')
    .get(`%${sibId}%`, `%${source}%`)) as { b: string } | undefined;
  expect(receipt, 'setup: a receipt written after the Forget cites the kept sibling and the owner line\'s own source').toBeDefined();
  const base = snapshot('rows');
  const judge = (change?: (db: DatabaseSync) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'forgetsib-row-')); scratch.push(dir);
    const db = new DatabaseSync(join(base, 'messages.db'));
    try { db.exec(`VACUUM INTO '${join(dir, 'messages.db').replaceAll("'", "''")}'`); } finally { db.close(); }
    const copy = new DatabaseSync(join(dir, 'messages.db'));
    try { change?.(copy); return refsLookup(copy, [{ kind: 'receipt', bundleId: receipt!.b, lsn: 0, scopeIds: [] }], OWNER_READER); } finally { copy.close(); }
  };
  const shown = judge();
  expect(shown.state, `the receipt written after the Forget is shown: ${JSON.stringify(shown)}`).toBe('shown');
  const raw = judge(db => db.prepare("UPDATE memory_disclosures SET record_versions='[]' WHERE bundle_id=?").run(receipt!.b));
  expect(raw.state, `a receipt citing the source with no record resting on it is withheld: ${JSON.stringify(raw)}`).toBe('withheld');
  const plain = judge(db => expect(db.prepare("UPDATE memory_deny_point SET reason='forget' WHERE thread_id=? AND reason='forget-kept'").run(chat.threadId).changes, 'setup: the kept mark is on the line').toBeGreaterThan(0));
  expect(plain.state, `the same receipt under a plain Forget mark is withheld: ${JSON.stringify(plain)}`).toBe('withheld');
  // M-MIXED: the kept mark and one more owner mark on the same line (another revoke, not audience-only): the line is not kept-only
  const mixed = judge(db => expect(db.prepare("INSERT INTO memory_deny_point SELECT thread_id,lsn,revoke_id+1000000,mark_lsn,'owner' FROM memory_deny_point WHERE thread_id=? AND reason='forget-kept'").run(chat.threadId).changes, 'setup: a second mark is on the kept line').toBeGreaterThan(0));
  expect(mixed.state, `the same receipt with a second owner mark on the line is withheld: ${JSON.stringify(mixed)}`).toBe('withheld');
  // M-FENCE-ANYSOURCE: the receipt cites a copy of the owner line under another source id (same thread and message, the sibling's evidence
  // rows copied onto it), not the line's own message source: the kept mark excuses only `message:<thread>:<message>`
  const other = `copy:${source}`;
  const anySource = judge(db => {
    db.prepare("INSERT INTO memory_sources SELECT ?,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state FROM memory_sources WHERE id=?").run(other, source);
    db.prepare("INSERT INTO memory_source_versions SELECT ?,revision,content_hash,payload,created_at FROM memory_source_versions WHERE source_id=?").run(other, source);
    expect(db.prepare("INSERT INTO memory_evidence SELECT record_id,record_version,?,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND source_id=?").run(other, sibId, source).changes, 'setup: the sibling rests on the copy').toBeGreaterThan(0);
    expect(db.prepare("UPDATE memory_disclosures SET source_versions=replace(source_versions,?,?) WHERE bundle_id=?").run(`"${source}"`, `"${other}"`, receipt!.b).changes, 'setup: the receipt cites the copy').toBe(1);
  });
  expect(anySource.state, `the same receipt citing a copy of the line under another source id is withheld: ${JSON.stringify(anySource)}`).toBe('withheld');
}, 420000);

// W4m (M-ANCESTOR, MAIN-RULING :36943 (i)): the guard lets a kept sibling through a noted line only on its OWN evidence. Here the sibling is
// derived from a third memory resting on the same owner line (a memory_derivations edge, the step a correction writes, written straight into
// the live store because this fixture has no correction turn); after the Forget of the other fact, memory_get of the sibling stays refused.
it.skipIf(process.platform !== 'linux')('W4m a kept sibling derived from another memory on the noted line stays refused to get', async () => {
  const { room: chat } = await room.newRoom('Forgetsib ancestor');
  const parentText = SIB.slice(0, SIB.indexOf(SIB_WORD) + SIB_WORD.length);
  room.plan({ saves: [GONE, SIB, parentText] });
  const [saved] = await room.say(chat, PAIR_LINE);
  expect(saved?.saved?.map(one => one.result?.state), 'setup: the three saves are active').toEqual(['active', 'active', 'active']);
  const [goneId, sibId, parentId] = saved!.saved!.map(one => String(one.result.candidateId));
  const live = new DatabaseSync(join(room.fixture.info.dataDir, 'messages.db'));
  try { live.exec('PRAGMA busy_timeout=10000'); live.prepare('INSERT INTO memory_derivations VALUES(?,1,?,1)').run(parentId!, sibId!); } finally { live.close(); }
  await room.forgetRecord(goneId!);
  expect(room.forgetKept(chat.threadId), 'setup: the Forget wrote the kept mark on the owner line').toBe(true);
  expect(room.store(db => db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(sibId!)?.state), 'setup: the sibling is still active').toBe('active');
  room.plan({ handles: [{ id: sibId!, version: 1 }] });
  const next = await room.say(chat, 'What do you remember about the attic lamp?', undefined, { mayEndUnsent: true });
  expect(next.some(one => one.get), 'setup: the engine called memory_get').toBe(true);
  for (const one of next) expect(JSON.stringify(one.get ?? null), 'memory_get hands back a sibling resting on the line through its ancestor').not.toContain('attic lamp');
}, 420000);

// W4n (M-MIXED, MAIN-RULING :36943 (iii)): the guard lets the kept sibling through only when the Forget's kept mark is the line's ONLY mark.
// After the Forget, one more owner mark lands on the same line (another revoke, not audience-only; written straight into the live store
// because this fixture has no other owner-mark step); memory_get of the sibling is then refused.
it.skipIf(process.platform !== 'linux')('W4n a kept sibling on a line that carries a second owner mark stays refused to get', async () => {
  const { room: chat } = await room.newRoom('Forgetsib mixed');
  const { goneId, sibId } = await room.savePair(chat);
  await room.forgetRecord(goneId);
  const live = new DatabaseSync(join(room.fixture.info.dataDir, 'messages.db'));
  try {
    live.exec('PRAGMA busy_timeout=10000');
    expect(live.prepare("INSERT INTO memory_deny_point SELECT thread_id,lsn,revoke_id+1000000,mark_lsn,'owner' FROM memory_deny_point WHERE thread_id=? AND reason='forget-kept'").run(chat.threadId).changes, 'setup: a second mark is on the kept line').toBeGreaterThan(0);
  } finally { live.close(); }
  room.plan({ handles: [{ id: sibId, version: 1 }] });
  const next = await room.say(chat, 'What do you remember about the attic lamp?', undefined, { mayEndUnsent: true });
  expect(next.some(one => one.get), 'setup: the engine called memory_get').toBe(true);
  for (const one of next) expect(JSON.stringify(one.get ?? null), 'memory_get hands back a sibling on a line with a second owner mark').not.toContain('attic lamp');
}, 420000);
