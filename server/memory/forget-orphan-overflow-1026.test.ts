// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-l5revokewalk (ledger M18, MAIN-RULING n4:22886 (a) term (2) "past FORGET_INLINE_ROWS the existing job
// phase takes the rest", :23037 (1)-(2)); the Forget = forget.ts; the walk = memory-revocation.ts (lane C, untouched); rulings = MAIN.
// The owner forgets ONE chunk of a notebook whose every line was edited once, so the chunk's siblings stand in two versions, each on its
// own notebook revision, and both revisions end with the forget. More sibling versions rest only on them than the commit may retire inline
// (FORGET_INLINE_ROWS): the commit retires one revision's page (deleted, words gone), leaves the other whole (forget.ts overflow break), and
// the job's walk (its expand step; the supporting handoff is equivalent here) retires them. RED on 927c4539d0: the commit retires none.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { FORGET_INLINE_ROWS, forgetMemory } from "./forget.ts";
import { INLINE_REVOCATION, revocationWorkPending, runRevocationJobsNow, stopMemoryRevocation } from "./memory-revocation.ts";
import { resetMigrationV2ForTests } from "./migration-v2.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { fixtureRoster, importNotebookText } from "./testing/memv2-retention-fixture.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse("2026-09-01T00:00:00Z"));
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(fixtureRoster); database().exec("UPDATE memory_meta SET mode='active'");
  resetMigrationV2ForTests();
});
afterEach(() => { stopMemoryRevocation(); vi.useRealTimers(); resetMigrationV2ForTests(); });

// about 1 KiB a line, two lines a 2 KiB chunk: CHUNKS chunks, every line edited once (each chunk's first version superseded by the import)
const CHUNKS = 50;
const notebook = (edit: string, keep = 0) => Array.from({ length: 2 * CHUNKS }, (_, i) => `Fixture note ${i} kept ${i < keep ? "as first written" : edit}: ${"durable fixture words ".repeat(46)}`);
// row "edited": chunk 0 was edited too, so both revisions are its own evidence rows; row "kept": chunk 0's two lines were not edited, so
// its one version rests on the newest revision through its moved handle and on the first one through the kept span (keptSpanPairs)
const ROWS = [{ row: "edited", keep: 0 }, { row: "kept", keep: 2 }];

it.each(ROWS)("OVERFLOW ($row): a one-chunk forget with more orphan sibling versions than FORGET_INLINE_ROWS retires the first page in its commit and the walk retires the rest", ({ keep }) => {
  importNotebookText(notebook("as first written")); importNotebookText(notebook("after the owner edited it", keep));
  const db = database();
  const target = String(db.prepare("SELECT id FROM memory_records WHERE state='active' AND id LIKE '%:chunk:0' LIMIT 1").get()!.id);
  const siblingsOf = () => db.prepare("SELECT id,version FROM memory_records WHERE id LIKE ? AND id!=? AND state!='deleted' ORDER BY id,version")
    .all(`${target.split(":chunk:")[0]}:chunk:%`, target).map(row => ({ id: String(row.id), version: Number(row.version) }));
  const siblings = siblingsOf();
  const stateOf = (r: { id: string; version: number }) => { const row = db.prepare("SELECT state,text FROM memory_records WHERE id=? AND version=?").get(r.id, r.version)!; return `${r.id}@${r.version} ${String(row.state) === "deleted" ? "deleted" : "standing"} ${row.text ? "words" : "empty"}`; };
  const revisionOf = (r: { id: string; version: number }) => db.prepare("SELECT group_concat(DISTINCT source_revision) AS r FROM memory_evidence WHERE record_id=? AND record_version=?").get(r.id, r.version)!.r;
  const byRevision = new Map<string, Array<{ id: string; version: number }>>();
  for (const r of siblings) byRevision.set(String(revisionOf(r)), [...(byRevision.get(String(revisionOf(r))) ?? []), r]);
  const pages = [...byRevision.values()];
  // fixture: two ended revisions, each with fewer sibling versions than the inline budget, together more than it
  expect([pages.length, pages.every(p => p.length <= FORGET_INLINE_ROWS), siblings.length > FORGET_INLINE_ROWS], "fixture: two revisions of orphan sibling versions, together over the inline budget").toEqual([2, true, true]);
  // every sibling version is owner-pinned (its import receipt is pending), so the commit's retire is seen to unpin it and owe its index removal
  db.prepare("UPDATE memory_records SET owner_pinned=1 WHERE id LIKE ? AND id!=?").run(`${target.split(":chunk:")[0]}:chunk:%`, target);
  const indexOf = (p: Array<{ id: string; version: number }>) => [...new Set(p.map(r => { const pin = Number(db.prepare("SELECT owner_pinned AS p FROM memory_records WHERE id=? AND version=?").get(r.id, r.version)!.p); const st = db.prepare("SELECT group_concat(DISTINCT lexical_status||'/'||embedding_status) AS s FROM memory_projection_receipts WHERE record_id=? AND record_version=?").get(r.id, r.version)!.s; return `pinned=${pin} ${String(st)}`; }))].join(" | ");
  expect(pages.map(indexOf), "fixture: every sibling pinned with a live receipt").toEqual(["pinned=1 pending/pending", "pinned=1 pending/pending"]);
  const standing = () => db.prepare("SELECT id,version FROM memory_records WHERE state!='deleted' OR text!='' ORDER BY id,version").all().map(row => `${String(row.id)}@${Number(row.version)}`);
  const standingBefore = standing();

  // the owner's Forget of chunk 0 (forgetMemory, the commit POST /api/memory/action runs); no inline walk, so the commit is read alone
  const inline = INLINE_REVOCATION.ms; INLINE_REVOCATION.ms = 0;
  try { forgetMemory(ownerMemoryTicket(), { kind: "record", id: target }); } finally { INLINE_REVOCATION.ms = inline; }
  const owed = revocationWorkPending(db);
  // WITNESS (commit): in the forget's own tick one revision's page is retired whole (deleted, words gone) and the other is left whole
  // for the job (the overflow: never more than FORGET_INLINE_ROWS retired inline, never a page half done)
  const atCommit = pages.map(p => p.map(stateOf));
  const done = pages.map(p => p.map(r => `${r.id}@${r.version} deleted empty`));
  expect(atCommit.filter((p, i) => JSON.stringify(p) === JSON.stringify(done[i])).length, "the forget's commit retires one revision's page whole").toBe(1);
  expect(atCommit.filter(p => p.every(s => s.endsWith("standing words"))).length, "the commit leaves the page past the inline budget for the job").toBe(1);
  // WITNESS (commit, forget.ts:199): the retired page is unpinned and its index receipts are owed for removal (delete-pending) in the same
  // commit; the page left for the job keeps its pin and live receipts until the walk takes it
  expect(pages.map((p, i) => `${JSON.stringify(atCommit[i]) === JSON.stringify(done[i]) ? "retired" : "left"}: ${indexOf(p)}`).sort(), "the commit's retire unpins the page it retired and owes its index removal; the page it left is untouched").toEqual(["left: pinned=1 pending/pending", "retired: pinned=0 delete-pending/delete-pending"]);
  // GUARD (lane C's walk, untouched, :23037 (2); no forget.ts mutant flips these): the job is owed and the walk retires every sibling
  expect(owed, "the overflow leaves the job owed").toBe(true);
  for (let i = 0; i < 300 && revocationWorkPending(db); i++) runRevocationJobsNow(db);
  expect([revocationWorkPending(db), siblings.map(stateOf)], "the walk retires every sibling version past the inline budget").toEqual([false, siblings.map(r => `${r.id}@${r.version} deleted empty`)]);
  // ... and nothing else: exactly the forgotten record's versions and its siblings
  const after = new Set(standing());
  expect(standingBefore.filter(k => !after.has(k)), "retired exactly the forgotten record and its siblings").toEqual(
    standingBefore.filter(k => k.startsWith(`${target}@`) || siblings.some(r => k === `${r.id}@${r.version}`)));
}, 120_000);
