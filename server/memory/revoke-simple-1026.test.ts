// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-REVOKE-SIMPLE-1026 r2 witnesses (build = q1026-revokewalk; W12 source = q1026-datavis; design = q1026-revokesimple; rulings = MAIN).
// A Forget or a delete hides what the owner named, by id, inside the request, and nothing else reads "checking" because of it.
// Producers: commitRevoke (the commit every forget/hide route reaches, memory/forget.ts, capture.ts) and the deletion captures store.ts
// deleteBot runs (captureBotDeletion, then each chat's captureThreadDeletion). Readers: memoryLookup and denyLookup, read right after the
// commit, before any runner tick.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage, closeMessageDb, insertMessage } from "../message-db.ts";
import type { Message } from "../store.ts";
import { captureBotDeletion, captureThreadDeletion } from "./capture.ts";
import { denyGeneration, denyLookup, memoryLookup } from "./deny-read.ts";
import { ensureBotScope } from "./lessons.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { memoryRefKey, type LineageReader, type MemoryRef } from "./lineage-types.ts";
import { recordTurnObject } from "./prompt-parts.ts";
import { noteReceiptOutput } from "./receipt-outputs.ts";
import { linkMemoryDisclosureOutput } from "./disclosures.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { activateBulkRevoke, commitRevoke, drainFlipsIntoBulk, inheritEdges, openBulkRevoke } from "./revoke-commit.ts";
import { markPending, setScopeFlowEdgesRecorded, writeLine, writeRange } from "./revoke-marker.ts";
import { FIRST_LSN, PENDING_ALL_SCOPES, PENDING_ALL_THREADS } from "./lineage-types.ts";
import { testThreadNo } from "./testing/writetime-fixture.ts";
import { forgetKeptLineageForTest } from "./testing/legacy-lineage/replay-lineage.ts";
import { adoptWorker, wakeNotice } from "./wake.ts";
import { revokeAllDisclosures } from "./revocation.ts";
import { noteRevokeBytes, resetRevokeWriteBudget, REVOKE_WRITE_BUDGET } from "./revoke-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const CONTENT: LineageReader = { audience: null };
const AUDIENCE: LineageReader = { audience: { owner: false, scopeIds: [] } };
const msg = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text: id, at: Date.now(), ...extra });
const state = (ref: MemoryRef) => memoryLookup(database(), [ref], CONTENT).get(memoryRefKey(ref))!.state;
const lineState = (threadId: string, messageId: string, reader: LineageReader) =>
  denyLookup(database(), { threadId, lines: [{ messageId, author: "generated" }] }, reader).get(messageId)!.state;
const count = (sql: string, ...args: Array<string | number>) => Number(database().prepare(sql).get(...args)!.n);

beforeEach(() => {
  closeMessageDb(); closeDatabase(); resetLineageBackfillForTest(); forgetKeptLineageForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});

/** Chat `threadId` of `bot`: one owner line, then `n` generated replies; the turn records `refs` as read. */
function chat(threadId: string, bot: string, n: number, refs: MemoryRef[] = []): string[] {
  const db = database();
  appendMessage(threadId, msg(`${threadId}-o`, { role: "user" }));
  const turn = openTurnLineage(db, { threadId, turnId: `turn-${threadId}` });
  const ids: string[] = [];
  try {
    for (let i = 0; i < n; i++) { const id = `${threadId}-g${i}`; appendMessage(threadId, msg(id, { parentId: i ? ids[i - 1] : `${threadId}-o` })); ids.push(id); }
    for (const ref of refs) recordTurnObject(db, threadId, ref, bot);
  } finally { closeTurnLineage(turn); }
  return ids;
}
const ready = () => { database().prepare("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1").run(); };

// W12 (q1026-datavis TOP4, NOWALK W12): an unrelated bot never shows "checking". Its old :56 (`noteA` not shown) asserted the '*' row
// this design deletes (Fable :13607 High); it is replaced by the direct facts of each target.
// recordA: a record in bot A's notebook; a line forget does not name it (shown), a bot delete does (its scope deny: withheld).
const W12: Array<{ row: string; act: () => void; recordA: string }> = [
  { row: "line forget in bot A's chat", act: () => { commitRevoke(database(), { kind: "line", threadId: "A", messageIds: ["A-g0"], cause: "forget" }); }, recordA: "shown" },
  // store.ts deleteBot order: captureBotDeletion (store.ts:4944), then each conversation is deleted (store.ts:4957)
  { row: "delete bot A", act: () => { captureBotDeletion(database(), "bot-a"); captureThreadDeletion(database(), "A"); }, recordA: "withheld" },
];
for (const { row, act, recordA } of W12) it(`W12 ${row}: bot B's note and card read shown at once; bot A's target is withheld`, () => {
  setScopeFlowEdgesRecorded(true);
  const db = database();
  const scopeA = ensureBotScope(db, "bot-a"); ensureBotScope(db, "bot-b");
  db.prepare("INSERT INTO memory_records VALUES('rec-a',1,?,'fact','a fact','owner-statement','active',0,1,NULL,NULL,1)").run(scopeA);
  const recA: MemoryRef = { kind: "record", id: "rec-a", version: 1 };
  const noteB: MemoryRef = { kind: "note", id: "note-b" }, cardB: MemoryRef = { kind: "card", id: "card-b" };
  chat("A", "bot-a", 1, [{ kind: "note", id: "note-a" }]);
  chat("B", "bot-b", 1, [noteB, cardB]);
  ready();
  expect(state(noteB)).toBe("shown");
  act();
  expect(state(noteB)).toBe("shown");
  expect(state(cardB)).toBe("shown");
  expect(lineState("B", "B-g0", CONTENT)).toBe("shown");
  expect(lineState("A", "A-g0", CONTENT)).toBe("withheld");
  expect(state(recA)).toBe(recordA);
});

// W3: a Forget owes nothing after the request: job 'done', no pending row, no frontier node; its rows are the target's own (N points + N ranges)
for (const n of [10, 1000]) it(`W3 line forget of ${n} lines: job done, 0 pending, 0 frontier, 2N mark rows`, { timeout: 240_000 }, () => {
  const ids = chat("F", "bot-f", n);
  chat("G", "bot-g", 1);
  ready();
  const R = commitRevoke(database(), { kind: "line", threadId: "F", messageIds: ids, cause: "forget" });
  expect(database().prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R)?.state).toBe("done");
  expect(count("SELECT count(*) AS n FROM memory_deny_pending") + count("SELECT count(*) AS n FROM memory_deny_pending_scope")).toBe(0);
  expect(count("SELECT count(*) AS n FROM memory_revoke_frontier WHERE revoke_id=?", R)).toBe(0);
  // one point row per line; one range row per line until writeRange merges a chat's rows (DENY_RANGE_COALESCE) into one
  expect(count("SELECT count(*) AS n FROM memory_deny_point WHERE revoke_id=?", R)).toBe(n);
  expect(count("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='F'")).toBeGreaterThanOrEqual(1);
  expect(count("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='F'")).toBeLessThanOrEqual(n);
  expect(lineState("F", ids[n - 1]!, CONTENT)).toBe("withheld");
  expect(lineState("G", "G-g0", CONTENT)).toBe("shown");
});

// RECEIPTS R-1: a receipt turned 'revoked' writes its session, first-output point and range in the commit itself, so an audience reader
// reads its outputs WITHHELD (never "checking", never shown) right after the commit, with no walk; a content reader is unaffected.
it("R-1 receipt revoked: its outputs are withheld for audience readers at the commit; content readers unaffected", () => {
  const ids = chat("T", "bot-t", 3);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "T"), ids[1]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('bundle-1','T','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[1]]));
  noteReceiptOutput(db, "bundle-1", "T", lsn, { driverInstance: "d", nativeSession: "n" });
  commitRevoke(db, { kind: "receipt", bundleId: "bundle-1", cause: "receipt-revoked" });
  expect(ids.map(id => lineState("T", id, AUDIENCE))).toEqual(["shown", "withheld", "withheld"]);
  expect(ids.map(id => lineState("T", id, CONTENT))).toEqual(["shown", "shown", "shown"]);
  expect(count("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='T' AND driver_instance='d' AND native_session='n'")).toBe(1);
});

// W9 (INHERITANCE AT WRITE): a record re-linked to a forgotten line's source after the Forget (import.ts:254, inheritEdge at the edge's write)
// reads withheld through the deny rule, and the edit's revoke code writes ONE thing: the generation (a prepared prompt fails its send fence).
// No job, mark, frontier, pending or late-note row. Fixture as deny-rule-1023.test.ts build(): owner line, a reply captured as a source.
/** A source `named`, and `n` replies in `threadId`, a turn each, all but the first with a receipt that cites it. */
function citedChat(threadId: string, n: number): { ids: string[]; lsns: number[] } {
  const db = database(), scope = ensureBotScope(db, "bot-c"), ids: string[] = [], lsns: number[] = [];
  db.prepare("INSERT OR IGNORE INTO memory_sources VALUES('named',?,NULL,NULL,NULL,1,'named','text','bot','recorded',NULL,'active')").run(scope);
  transaction(() => {
    appendMessage(threadId, msg(`${threadId}-o`, { role: "user" }));
    for (let i = 0; i < n; i++) {
      const id = `${threadId}-g${i}`, turn = openTurnLineage(db, { threadId, turnId: id });
      try { appendMessage(threadId, msg(id, { parentId: i ? ids[i - 1] : `${threadId}-o` })); } finally { closeTurnLineage(turn); }
      ids.push(id); lsns.push(Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE message_id=?").get(id)!.lsn));
      if (!i) continue;
      db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'claude','native','[]',?,0,0,0,'delivered',0)")
        .run(`bundle-${id}`, threadId, JSON.stringify([{ id: "named", revision: 1 }]));
      noteReceiptOutput(db, `bundle-${id}`, threadId, lsns[i]!, { driverInstance: "claude", nativeSession: `session-${i % 3}` });
    }
  });
  return { ids, lsns };
}
const forgetNamed = () => commitRevoke(database(), { kind: "memory", ref: { kind: "source", id: "named", version: 1 }, cause: "forget" });

it("a Forget cited by many replies of one chat writes one point and one range there, and every cited reply is withheld", () => {
  const { ids } = citedChat("many", 401), other = citedChat("few", 2);
  ready();
  const R = forgetNamed();
  const rows = (thread: string) => [count("SELECT count(*) AS n FROM memory_deny_point WHERE revoke_id=? AND thread_id=?", R, thread), count("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id=?", thread)];
  expect([rows("many"), rows("few")], "the rows do not grow with the replies").toEqual([[1, 1], [1, 1]]);
  expect(ids.map(id => lineState("many", id, CONTENT)).filter(one => one === "withheld").length, "every cited reply").toBe(400);
  expect([lineState("many", ids[0]!, CONTENT), lineState("few", other.ids[0]!, CONTENT), lineState("few", other.ids[1]!, CONTENT)]).toEqual(["shown", "shown", "withheld"]);
  expect(count("SELECT count(*) AS n FROM memory_deny_session WHERE revoke_id=? AND thread_id='many'", R), "each engine session that held it").toBe(3);
});

it("a Forget reaches the memories taken from every cited reply, one with no stored turn too, and the copies of each", () => {
  const { ids } = citedChat("cited", 6), db = database(), scope = ensureBotScope(db, "bot-c");
  const taken = [0, 2, 3, 5].map(i => { db.prepare("INSERT INTO memory_sources VALUES(?,?,'cited',?,NULL,1,?,'text','bot','recorded',NULL,'active')").run(`src-${i}`, scope, ids[i]!, `src-${i}`); return { kind: "source", id: `src-${i}`, version: 1 } as MemoryRef; });
  appendMessage("copies", msg("copies-o", { role: "user" }));
  appendMessage("copies", msg("copy-4", { parentId: "copies-o", copyOf: { threadId: "cited", messageIds: [ids[4]!] } } as Partial<Message>));
  appendMessage("copies", msg("copy-0", { parentId: "copy-4", copyOf: { threadId: "cited", messageIds: [ids[0]!] } } as Partial<Message>));
  db.prepare("UPDATE memory_line_lineage SET turn_lsn=NULL WHERE message_id=?").run(ids[3]!); // as an older file holds it
  ready();
  forgetNamed();
  expect(ids.map(id => lineState("cited", id, CONTENT)), "THE REPLIES").toEqual(["shown", ...Array(5).fill("withheld")]);
  expect(taken.map(state), "THE MEMORIES taken from replies 0, 2, 3 and 5").toEqual(["shown", "withheld", "withheld", "withheld"]);
  expect([lineState("copies", "copy-4", CONTENT), lineState("copies", "copy-0", CONTENT)], "THE COPIES").toEqual(["withheld", "shown"]);
  const turn = openTurnLineage(db, { threadId: "cited", turnId: "after" });
  try { appendMessage("cited", msg("after", { parentId: ids[5]! })); } finally { closeTurnLineage(turn); }
  expect(lineState("cited", "after", CONTENT), "a reply of a turn begun after the Forget").toBe("shown");
});

it("W9 an edge written under a forgotten parent: withheld at read, generation +1, no job/mark/frontier/pending/late row", () => {
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: "private", section: "team-a" }], groups: [] });
  setMemoryMode("active");
  const scope = ensureScope("bot", "bot");
  const db = database();
  let lsn = Number(db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
  transaction(tx => {
    const message = tx.prepare("INSERT OR REPLACE INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,1,?,'text','',?)");
    const lineage = tx.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,?,NULL,NULL)");
    message.run("T", "root", "user", JSON.stringify({ id: "root", role: "user" })); lineage.run(testThreadNo(tx, "T"), lsn, "root", null);
    const turn = lsn++;
    message.run("T", "g0", "bot", JSON.stringify({ id: "g0", role: "bot" })); lineage.run(testThreadNo(tx, "T"), lsn, "g0", turn);
    tx.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'active')").run("message:T:g0", scope, "T", "g0", "h-g0");
    tx.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,1)").run("message:T:g0", "h-g0", JSON.stringify({ text: "words" }));
    tx.prepare("INSERT INTO memory_line_capture VALUES(?,?,?)").run(testThreadNo(tx, "T"), lsn, "message:T:g0");
    tx.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(++lsn);
  });
  transaction(tx => commitRevoke(tx, { kind: "line", threadId: "T", messageIds: ["root"], cause: "forget" }));
  const owed = () => ["memory_revoke_jobs", "memory_deny_point", "memory_deny_range", "memory_deny_object", "memory_revoke_frontier", "memory_revoke_reached", "memory_deny_pending", "memory_deny_pending_scope"]
    .map(table => `${table}=${count(`SELECT count(*) AS n FROM ${table}`)}`);
  const before = owed(), generation = denyGeneration(db);
  transaction(tx => {
    tx.prepare("INSERT INTO memory_records VALUES('late-1',1,?,'fact','re-linked','assistant-inference','active',0,1,NULL,NULL,1)").run(scope);
    tx.prepare("INSERT INTO memory_evidence VALUES('late-1',1,?,1,0,5)").run("message:T:g0");
    inheritEdges(tx, { id: "late-1", version: 1 });
  });
  expect(owed()).toEqual(before);
  expect(denyGeneration(db)).toBe(generation + 1);
  const late: MemoryRef = { kind: "record", id: "late-1", version: 1 };
  expect(memoryLookup(db, [late], CONTENT).get(memoryRefKey(late))!.state).toBe("withheld");
});

// W10 (UPGRADE 6): a 'seeding' bulk (the U2 seed of a pre-1.0.2 file) reads "checking" (never shown) until its activation; the activation
// writes it 'done' with no pending row and nothing to walk; its roots' own rows decide the verdicts.
it("W10 seeding bulk: checking until activation, then done with 0 pending rows and verdicts by rows", () => {
  const ids = chat("S", "bot-s", 2);
  chat("U", "bot-u", 1);
  ready();
  const db = database();
  const R = transaction(tx => { const R = openBulkRevoke(tx, "upgrade-seed", false); commitRevoke(tx, { kind: "line", threadId: "S", messageIds: [ids[1]!], cause: "forget" }, { into: R }); return R; });
  expect(lineState("U", "U-g0", CONTENT)).toBe("checking");
  transaction(tx => activateBulkRevoke(tx, R));
  expect(db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R)?.state).toBe("done");
  expect(count("SELECT count(*) AS n FROM memory_deny_pending") + count("SELECT count(*) AS n FROM memory_deny_pending_scope") + count("SELECT count(*) AS n FROM memory_revoke_frontier")).toBe(0);
  expect([lineState("S", ids[0]!, CONTENT), lineState("S", ids[1]!, CONTENT), lineState("U", "U-g0", CONTENT)]).toEqual(["shown", "withheld", "shown"]);
});

// W13 (RECEIPTS R-2), one row: a receipt flipped by plain SQL (the v10 trigger queues it, as memory-revocation.ts:932 and restore.ts:141
// do) is drained by ONE drain call into a job written 'done': queue empty, no frontier, its outputs withheld for audience readers.
it("W13 plain-SQL receipt flip: one drain leaves the queue empty, the job done, outputs withheld (not checking)", () => {
  const ids = chat("P", "bot-p", 2);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "P"), ids[0]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('bundle-p','P','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[0]]));
  noteReceiptOutput(db, "bundle-p", "P", lsn, { driverInstance: "d", nativeSession: "n" });
  db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='bundle-p'").run();
  expect(count("SELECT count(*) AS n FROM memory_receipt_flips")).toBe(1);
  expect(transaction(tx => drainFlipsIntoBulk(tx, 1024))).toBe(1);
  expect(count("SELECT count(*) AS n FROM memory_receipt_flips")).toBe(0);
  expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state<>'done'") + count("SELECT count(*) AS n FROM memory_revoke_frontier")).toBe(0);
  expect(ids.map(id => lineState("P", id, AUDIENCE))).toEqual(["withheld", "withheld"]);
});

// W13 (RECEIPTS R-2), the foreign-commit row (design :152, :316; ASTRA d5f5a46f6b High: the old row called the drain itself). A writer on
// ANOTHER connection (a helper, a restore run elsewhere) flips a receipt: the persisted trigger queues it, but its insert fires none of
// this connection's TEMP triggers (wake.ts:12-15). Such a writer reaches this process through adoptWorker (wake.ts:466): its memory-wake
// notice raises the topic, its exit runs the open probes (wake.ts:379 reads the flip queue). Either one wakes the started runner through
// its commit-wake subscriber (memory-revocation.ts:1856), which drains the queue; the test never calls the drain and never restarts.
// The worker stays alive in the notice row until the queue is read, so its exit probe cannot stand in for the notice.
const FLIP_WRITER = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.file);
db.exec("PRAGMA busy_timeout=5000");
db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=?").run(workerData.bundleId);
db.close();
if (workerData.notice) { parentPort.postMessage(workerData.notice); parentPort.once("message", () => parentPort.close()); }`;
const FOREIGN: Array<{ row: string; notice: boolean }> = [
  { row: "posts its memory-wake notice", notice: true },
  { row: "exits without a notice", notice: false },
];
for (const { row, notice } of FOREIGN) it(`W13 receipt flipped by a second connection that ${row}: the running runner drains it, job done, outputs withheld (no restart)`, async () => {
  const ids = chat("Q", "bot-q", 2);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "Q"), ids[0]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('bundle-q','Q','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[0]]));
  noteReceiptOutput(db, "bundle-q", "Q", lsn, { driverInstance: "d", nativeSession: "n" });
  const flips = () => count("SELECT count(*) AS n FROM memory_receipt_flips");
  let worker: Worker | undefined, exited: Promise<unknown> = Promise.resolve();
  try {
    wakeMemoryRevocation(() => database(), { busy: () => false });
    await memoryRevocationIdle();
    const w = worker = new Worker(FLIP_WRITER, { eval: true, workerData: { file: join(DATA_DIR, "messages.db"), bundleId: "bundle-q", notice: notice ? wakeNotice(["revoke"]) : null } });
    exited = new Promise(resolve => w.once("exit", resolve));
    const failed = new Promise((_, reject) => w.once("error", reject));
    adoptWorker(w, "receipt-flip-writer");
    // the notice row goes on at the notice; a writer that exits or throws first ends the wait too (the next line reads what it did)
    await Promise.race([notice ? new Promise(resolve => w.once("message", resolve)) : exited, exited, failed]);
    expect(count("SELECT count(*) AS n FROM memory_disclosures WHERE bundle_id='bundle-q' AND state='revoked'")).toBe(1);
    // read between the runner's ticks: the first read after the queue empties sees what the drain's own commit left
    for (const end = Date.now() + 15000; flips() > 0 && Date.now() < end;) await new Promise(resolve => setImmediate(resolve));
    expect(flips()).toBe(0);
    expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state<>'done'") + count("SELECT count(*) AS n FROM memory_revoke_frontier")).toBe(0);
    expect(ids.map(id => lineState("Q", id, AUDIENCE))).toEqual(["withheld", "withheld"]);
  } finally {
    if (notice) worker?.postMessage("exit");
    await exited; stopMemoryRevocation();
  }
}, 60000);

// W13 install-wide receipt revoke (design :130-136, :255, :316 r2 H2; NEXT item 7: W13-HTTP stalled 120 s behind W3-HTTP-large). The
// owner's settings change revokes every live receipt through revokeAllDisclosures (settings.ts:728), on a runner whose write minute an
// earlier commit already spent (noteRevokeBytes is what every runner slice charges). A drain page is gated by no ledger, pace or idle
// pause: the running runner empties the queue in ceil(N/1024) pages (one audience-only revoke id each, written 'done') within seconds,
// not when the minute frees; flip 1025 is not left for a restart. The test never calls the drain and never restarts.
for (const N of [10, 1000, 1025]) it(`W13 install-wide receipt revoke of ${N} receipts on a spent write minute: the running runner drains every page at once, outputs withheld`, async () => {
  const ids = chat("S", "bot-s", 2);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "S"), ids[0]!)!.lsn);
  transaction(tx => {
    const add = tx.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,'S','d','n','[]','[]',?,0,0,0,'delivered',0)");
    for (let i = 0; i < N; i++) { add.run(`bundle-s${i}`, JSON.stringify([ids[0]])); noteReceiptOutput(tx, `bundle-s${i}`, "S", lsn, { driverInstance: "d", nativeSession: "n" }); }
  });
  const audienceBefore = count("SELECT count(*) AS n FROM memory_revoke_audience");
  resetRevokeWriteBudget();
  wakeMemoryRevocation(() => database(), { busy: () => false });
  await memoryRevocationIdle();
  noteRevokeBytes(REVOKE_WRITE_BUDGET.bytesPerMinute);
  const flips = () => count("SELECT count(*) AS n FROM memory_receipt_flips");
  try {
    expect(transaction(tx => revokeAllDisclosures(tx, "settings"))).toBe(N);
    expect(flips()).toBe(N);
    // design :149: 7 pages took 0.25 s on the owner's copy; a ledger-held page waits for the minute (60 s)
    for (const end = Date.now() + 10000; flips() > 0 && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
    expect(flips()).toBe(0);
    expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state<>'done'") + count("SELECT count(*) AS n FROM memory_revoke_frontier")).toBe(0);
    expect(count("SELECT count(*) AS n FROM memory_revoke_audience") - audienceBefore).toBe(Math.ceil(N / 1024));
    expect(ids.map(id => lineState("S", id, AUDIENCE))).toEqual(["withheld", "withheld"]);
  } finally { stopMemoryRevocation(); resetRevokeWriteBudget(); }
}, 60000);

// W13-K (MAIN-RULING :21877 (1)-(3), design r3 P3 / R-2 / H2): copies are P1 targets on the flip page too. One chat S with N receipts (each
// its own first output and session) and K live-writer copies (insertMessage copyOf, in chat CP) of lines after every first output: C = K
// outgoing line carries of S (one of them a range carry over two adjacent lines), plus (self-review Mediums) a copy cp-0 of the FIRST
// receipt's own line, under no other receipt's span (the page's seek starts at the chat's LOWEST first line), and a second chat T with one
// receipt and one copy (the seek is per chat). The owner's settings change flips all N + 1; the RUNNING
// runner drains the page (no direct drain call). The runner's db handle is the real one behind a counting wrapper (test side only): it
// counts the rows the commit writers insert and the carry rows the copy seek returns. Rows written = 3N (session, point, range per receipt)
// + 2 (the bulk's job and audience rows) + K (one point row per copy); every copy withheld from an audience reader, shown to the owner
// (content reader); carry rows read per page = C (one seek per chat per page), not N x C (one per receipt).
const COPY_SEEK = "FROM memory_lineage_carry c JOIN memory_thread_no n ON n.no=c.child_thread_no JOIN memory_line_lineage cl";
const WRITERS: ReadonlyArray<readonly [string, string]> = [
  ["session", "INSERT OR IGNORE INTO memory_deny_session("], ["point", "INSERT OR IGNORE INTO memory_deny_point("],
  ["range", "INSERT OR REPLACE INTO memory_deny_range("], ["job", "INSERT INTO memory_revoke_jobs("], ["audience", "INSERT OR IGNORE INTO memory_revoke_audience("],
];
function counted(real: ReturnType<typeof database>) {
  const tally = { carriesRead: 0, written: {} as Record<string, number> };
  const wrap = (sql: string, statement: object): object => {
    const writer = WRITERS.find(([, head]) => sql.startsWith(head))?.[0];
    if (!writer && !sql.includes(COPY_SEEK)) return statement;
    return new Proxy(statement, { get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      if (writer && name === "run") return (...args: unknown[]) => { const out = value.apply(target, args) as { changes: number | bigint }; tally.written[writer] = (tally.written[writer] ?? 0) + Number(out.changes); return out; };
      if (!writer && name === "all") return (...args: unknown[]) => { const out = value.apply(target, args) as unknown[]; tally.carriesRead += out.length; return out; };
      return value.bind(target);
    } });
  };
  const db = new Proxy(real, { get(target, name) {
    const value = Reflect.get(target, name, target);
    if (typeof value !== "function") return value;
    if (name === "prepare") return (sql: string) => wrap(sql, value.call(target, sql) as object);
    return value.bind(target);
  } });
  return { db, tally };
}
for (const N of [10, 1000]) it(`W13-K install-wide revoke of ${N} receipts in one chat (+1 in a second) with K=5 copies: rows 3N+2+K, copies withheld from the audience, C carry rows read per page`, async () => {
  const ids = chat("S", "bot-s", N + 4), tIds = chat("T", "bot-s", 1);
  ready();
  const db = database();
  const at = (id: string) => Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "S"), id)!.lsn);
  const copy = (id: string, of: string[]) => insertMessage("CP", { id, role: "bot", kind: "text", text: of.join(" "), at: Date.now(), from: { botId: "bot-s", name: "S", color: "#000" }, copyOf: { threadId: "S", messageIds: of } });
  copy("cp-0", [ids[0]!]); copy("cp-1", [ids[N]!]); copy("cp-2", [ids[N + 1]!, ids[N + 2]!]); copy("cp-3", [ids[N + 3]!]);
  insertMessage("CP", { id: "cp-t", role: "bot", kind: "text", text: tIds[0]!, at: Date.now(), from: { botId: "bot-s", name: "S", color: "#000" }, copyOf: { threadId: "T", messageIds: [tIds[0]!] } });
  const COPIES = ["cp-0", "cp-1", "cp-2", "cp-3", "cp-t"], K = COPIES.length, R = N + 1;
  insertMessage("CP", { id: "cp-plain", role: "bot", kind: "text", text: "not a copy", at: Date.now() });
  expect([...COPIES, "cp-plain"].map(id => lineState("CP", id, AUDIENCE))).toEqual([...COPIES.map(() => "shown"), "shown"]);
  transaction(tx => {
    const add = tx.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,'S','d',?,'[]','[]',?,0,0,0,'delivered',0)");
    for (let i = 0; i < N; i++) { add.run(`bundle-k${i}`, `n${i}`, JSON.stringify([ids[i]])); noteReceiptOutput(tx, `bundle-k${i}`, "S", at(ids[i]!), { driverInstance: "d", nativeSession: `n${i}` }); }
    tx.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('bundle-t','T','d','nt','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([tIds[0]]));
    noteReceiptOutput(tx, "bundle-t", "T", Number(tx.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(tx, "T"), tIds[0]!)!.lsn), { driverInstance: "d", nativeSession: "nt" });
  });
  const C = count("SELECT count(*) AS n FROM memory_lineage_carry WHERE parent_thread_no IN (?,?) AND from_lsn>? AND child_kind=0", testThreadNo(db, "S"), testThreadNo(db, "T"), FIRST_LSN);
  expect(C).toBe(K);
  const { db: runnerDb, tally } = counted(db);
  resetRevokeWriteBudget();
  wakeMemoryRevocation(() => runnerDb, { busy: () => false });
  await memoryRevocationIdle();
  const flips = () => count("SELECT count(*) AS n FROM memory_receipt_flips");
  try {
    expect(transaction(tx => revokeAllDisclosures(tx, "settings"))).toBe(R);
    for (const end = Date.now() + 30000; flips() > 0 && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
    expect(flips()).toBe(0);
    expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state<>'done'")).toBe(0);
    console.log(`W13-K N=${N}+1 K=${K} C=${C}: written ${JSON.stringify(tally.written)}, carry rows read per page ${tally.carriesRead}`);
    const w = tally.written;
    expect(w.session! + w.point! + w.range! + w.job! + w.audience!, "rows written").toBe(3 * R + 2 + K);
    expect([...COPIES, "cp-plain"].map(id => lineState("CP", id, AUDIENCE)), "audience reader").toEqual([...COPIES.map(() => "withheld"), "shown"]);
    expect(COPIES.map(id => lineState("CP", id, CONTENT)), "owner (content reader)").toEqual(COPIES.map(() => "shown"));
    expect(tally.carriesRead, "carry rows read per page (one seek per chat, not per receipt)").toBe(C);
  } finally { stopMemoryRevocation(); resetRevokeWriteBudget(); }
}, 120000);

// W10b (Astra precheck Highs on 852a2315ba and 30282e0603): a fold bulk (revoke-fold.ts:106 opens it with cause 'fold', :280 activates it
// through the same call) carries an older build's unfinished jobs (frontier nodes, or only hold/late keys with an empty frontier): it keeps
// its window and is walked as before. Here its frontier is EMPTY (the pass-2 case); only a non-fold bulk ends 'done' at activation.
it("W10b a fold bulk stays active with its window at activation, even with an empty frontier", () => {
  chat("S", "bot-s", 1);
  chat("U", "bot-u", 1);
  ready();
  const db = database();
  const R = transaction(tx => { const R = openBulkRevoke(tx, "fold", false); commitRevoke(tx, { kind: "line", threadId: "S", messageIds: ["S-g0"], cause: "forget" }, { into: R }); return R; });
  transaction(tx => activateBulkRevoke(tx, R));
  expect(db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R)?.state).toBe("active");
  expect(count("SELECT count(*) AS n FROM memory_deny_pending WHERE revoke_id=?", R)).toBeGreaterThan(0);
  expect(lineState("U", "U-g0", CONTENT)).toBe("checking");
});

// UPGRADE 0-6 fixtures: what a 1.0.25 build leaves in the file. An older build's job row in `state` with its '*' window (the pending rows the
// old commit wrote from the root's position, revoke-commit.ts:361 at d352563cfb; here FIRST_LSN, as a forgotten record's) and frontier nodes
// it had not walked; the entry point is the real open (database()).
const lsnNow = () => Number(database().prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
function oldJob(state: string, cause: string, audience = false, nodes: string[] = []): number {
  const db = database(), now = lsnNow();
  const R = Number(db.prepare("SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,?,?,'mark','',?)").run(R, JSON.stringify({ kind: "bulk", cause }), now, now, state);
  if (audience) db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(?)").run(R);
  transaction(tx => { markPending(tx, R, PENDING_ALL_THREADS, FIRST_LSN); tx.prepare("INSERT OR IGNORE INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,?,?)").run(PENDING_ALL_SCOPES, FIRST_LSN, R); });
  transaction(tx => nodes.forEach((node, seq) => tx.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,?,?)").run(R, seq, node)));
  return R;
}
const reopen = () => { closeMessageDb(); closeDatabase(); database(); };
const snapshot = () => ["memory_revoke_jobs", "memory_deny_point", "memory_deny_range", "memory_deny_session", "memory_deny_object", "memory_deny_pending", "memory_deny_pending_scope"]
  .map(table => `${table}=${count(`SELECT count(*) AS n FROM ${table}`)}`).concat(`states=${JSON.stringify(database().prepare("SELECT revoke_id,state FROM memory_revoke_jobs ORDER BY revoke_id").all())}`, `generation=${denyGeneration(database())}`);

// W5 (UPGRADE 0-6): a 1.0.25 file with owed jobs active, quarantined, folded (N unwalked frontier nodes each) and undoing opens in ONE pass:
// no "checking" anywhere, the roots' own rows still withhold, the undone revoke's rows are gone, nothing is owed; a second open changes 0 rows.
for (const n of [10, 1000]) it(`W5 open of a 1.0.25 file with owed jobs (N=${n}): settled at open, nothing checking, second open changes nothing`, { timeout: 240_000 }, () => {
  const ids = chat("F", "bot-f", 2);
  chat("G", "bot-g", 1);
  ready();
  const nodes = Array.from({ length: n }, (_, i) => JSON.stringify({ kind: "range", threadId: `far-${i}`, fromLsn: 1 }));
  const A = oldJob("active", "forget", false, nodes);
  transaction(tx => { const at = Number(tx.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(tx, "F"), ids[1]!)!.lsn); writeLine(tx, A, "F", at, "forget"); writeRange(tx, A, "F", at, lsnNow(), "forget"); });
  oldJob("quarantined", "forget", false, nodes); oldJob("folded", "forget", false, nodes);
  const U = oldJob("undoing", "hide");
  transaction(tx => writeLine(tx, U, "G", Number(tx.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id='G-g0'").get(testThreadNo(tx, "G"))!.lsn), "hide"));
  expect(lineState("G", "G-g0", CONTENT)).not.toBe("shown");
  reopen();
  expect(lineState("G", "G-g0", CONTENT)).toBe("shown");
  expect([lineState("F", ids[0]!, CONTENT), lineState("F", ids[1]!, CONTENT)]).toEqual(["shown", "withheld"]);
  expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone')")).toBe(0);
  expect(count("SELECT count(*) AS n FROM memory_deny_pending") + count("SELECT count(*) AS n FROM memory_deny_pending_scope")).toBe(0);
  expect(count("SELECT count(*) AS n FROM memory_deny_point WHERE revoke_id=?", U)).toBe(0);
  const settled = snapshot();
  reopen();
  expect(snapshot()).toEqual(settled);
});

// W5-seeding (UPGRADE 6): a 'seeding' U2 bulk keeps its window (never shown before its activation) through an open that settles an owed job
it("W5 open keeps a seeding bulk's window: checking, never shown, until its activation", () => {
  chat("S", "bot-s", 1);
  ready();
  oldJob("active", "forget"); const R = oldJob("seeding", "upgrade-seed"); // the active job makes the open settle (steps 1-2 run)
  reopen();
  expect(lineState("S", "S-g0", CONTENT)).toBe("checking");
  expect(count("SELECT count(*) AS n FROM memory_deny_pending WHERE revoke_id=?", R)).toBeGreaterThan(0);
});

// W5r (UPGRADE 0, FABLE :13670 H1 and :13828 F1): an owed audience drain bulk with N receipts NOT walked (receipt nodes in its frontier) and
// N visited (reached 'b:' keys, line node unwalked), and a fold bulk that took a visited drain member (a line node only, no receipt node,
// no 'b:' key: revoke-fold.ts copies plain nodes). After the open every output of each receipt is WITHHELD for audience readers (never shown,
// never "checking"), its session is reset (a session row), and content readers read the lines shown.
for (const n of [10, 1000]) it(`W5r open of a 1.0.25 file with owed receipts (N=${n}): every output withheld for audience readers, shown to content readers`, { timeout: 240_000 }, () => {
  const groups = { RF: chat("RF", "bot-r", n), RB: chat("RB", "bot-r", n), RX: chat("RX", "bot-r", 1) };
  ready();
  const db = database();
  const bundles: Record<string, string[]> = { RF: [], RB: [], RX: [] };
  transaction(tx => {
    for (const [threadId, ids] of Object.entries(groups)) ids.forEach((id, i) => {
      const b = `${threadId}-b${i}`, lsn = Number(tx.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(tx, threadId), id)!.lsn);
      tx.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'d',?,'[]','[]',?,0,0,0,'delivered',0)").run(b, threadId, `n-${b}`, JSON.stringify([id]));
      noteReceiptOutput(tx, b, threadId, lsn, { driverInstance: "d", nativeSession: `n-${b}` });
      tx.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=?").run(b);
      bundles[threadId]!.push(b);
    });
    tx.prepare("DELETE FROM memory_receipt_flips").run(); // the older build's drain took them into its bulk
  });
  const D = oldJob("active", "drain", true, bundles.RF!.map(bundleId => JSON.stringify({ kind: "receipt", bundleId })));
  transaction(tx => { for (const b of bundles.RB!) tx.prepare("INSERT INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,0)").run(D, `b:${b}`); });
  const x = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RX"), groups.RX[0]!)!.lsn);
  oldJob("active", "fold", true, [JSON.stringify({ kind: "line", threadId: "RX", lsn: x })]);
  reopen();
  for (const [threadId, ids] of Object.entries(groups)) {
    expect(ids.map(id => lineState(threadId, id, AUDIENCE)).filter(v => v !== "withheld"), threadId).toEqual([]);
    expect(ids.map(id => lineState(threadId, id, CONTENT)).filter(v => v !== "shown"), threadId).toEqual([]);
    expect(count("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id=?", threadId), threadId).toBe(ids.length);
  }
});

// W5r content class (UPGRADE 0): an older build's 'seeding' U2 bulk holding receipt-content roots as receipt nodes (no rows yet) keeps its
// window through the open; at its activation (now 'done', window gone) every output of those receipts is withheld from CONTENT readers too.
it("W5r seeding content bulk with receipt nodes: after the open and its activation every output is withheld for content readers", () => {
  const ids = chat("RC", "bot-r", 3);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RC"), ids[1]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('rc-1','RC','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[1]]));
  noteReceiptOutput(db, "rc-1", "RC", lsn, { driverInstance: "d", nativeSession: "n" });
  // rc-2 (chat RD) was visited by the older walk: a reached 'b:' key only, its line node not walked
  const rd = chat("RD", "bot-r", 2);
  const lsn2 = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RD"), rd[1]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('rc-2','RD','d','n2','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([rd[1]]));
  noteReceiptOutput(db, "rc-2", "RD", lsn2, { driverInstance: "d", nativeSession: "n2" });
  const R = oldJob("seeding", "upgrade-seed", false, [JSON.stringify({ kind: "receipt", bundleId: "rc-1" })]);
  db.prepare("INSERT INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,'b:rc-2',0)").run(R);
  reopen();
  transaction(tx => activateBulkRevoke(tx, R));
  expect(ids.map(id => lineState("RC", id, CONTENT))).toEqual(["shown", "withheld", "withheld"]);
  expect(rd.map(id => lineState("RD", id, CONTENT))).toEqual(["shown", "withheld"]);
  // ASTRA 694c840928 (second open): the settled seeding bulk owes nothing more, so another open writes nothing
  const settled = snapshot();
  reopen();
  expect(snapshot()).toEqual(settled);
});

// ASTRA 694c840928 High 1: if the open's settle did not run (it failed and was logged), an older build's seeding bulk that still holds
// receipt nodes is NOT ended 'done' by its activation: it is walked as before, its outputs read "checking", never shown.
it("W5r-unsettled an older seeding bulk activated without the open's settle stays walked: checking, never shown", () => {
  const ids = chat("RU", "bot-r", 2);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RU"), ids[1]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('ru-1','RU','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[1]]));
  noteReceiptOutput(db, "ru-1", "RU", lsn, { driverInstance: "d", nativeSession: "n" });
  const R = oldJob("seeding", "upgrade-seed", false, [JSON.stringify({ kind: "receipt", bundleId: "ru-1" })]);
  transaction(tx => activateBulkRevoke(tx, R));
  expect(lineState("RU", ids[1]!, CONTENT)).not.toBe("shown");
});

// ASTRA 694c840928 High 2 (F1): the older walk wrote a receipt's first-output point under its audience bulk and queued the range apart; a
// fold copied the queued range node. After the open every output of that receipt is withheld for audience readers, the later one too.
it("W5r-point-only a receipt whose first output has its point row but no range row: every output withheld for audience readers", () => {
  const ids = chat("RP", "bot-r", 3);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RP"), ids[1]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('rp-1','RP','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[1], ids[2]]));
  noteReceiptOutput(db, "rp-1", "RP", lsn, { driverInstance: "d", nativeSession: "n" });
  db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='rp-1'").run();
  db.prepare("DELETE FROM memory_receipt_flips").run();
  const D = oldJob("folded", "drain", true);
  transaction(tx => writeLine(tx, D, "RP", lsn, "receipt-revoked"));
  oldJob("active", "fold", true, [JSON.stringify({ kind: "range", threadId: "RP", fromLsn: lsn })]);
  reopen();
  expect(ids.map(id => lineState("RP", id, AUDIENCE))).toEqual(["shown", "withheld", "withheld"]);
});

// ASTRA 2093ea82fa High: an older build's AUDIENCE-only U2 seed (lineage-backfill.ts:754) holding receipt nodes is settled like the content
// one: a second open before its activation writes nothing (the generation included), its activation ends it 'done', and its receipt's
// outputs read withheld for audience readers.
it("W5r audience seed with receipt nodes: a second open writes nothing; activation ends it done; outputs withheld for audience readers", () => {
  const ids = chat("RA", "bot-r", 2);
  ready();
  const db = database();
  const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RA"), ids[1]!)!.lsn);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('ra-1','RA','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[1]]));
  noteReceiptOutput(db, "ra-1", "RA", lsn, { driverInstance: "d", nativeSession: "n" });
  db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='ra-1'").run();
  db.prepare("DELETE FROM memory_receipt_flips").run();
  const R = oldJob("seeding", "upgrade-seed", true, [JSON.stringify({ kind: "receipt", bundleId: "ra-1" })]);
  reopen();
  const settled = snapshot();
  reopen();
  expect(snapshot()).toEqual(settled);
  transaction(tx => activateBulkRevoke(tx, R));
  expect(database().prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R)?.state).toBe("done");
  expect(ids.map(id => lineState("RA", id, AUDIENCE))).toEqual(["shown", "withheld"]);
});

// ASTRA 151a6c843d High (UPGRADE 5 before 0): an undo under way in a chat that holds 63 range rows; the open's receipt repair adds the 64th,
// which merges the chat's rows (writeRange, DENY_RANGE_COALESCE) into the sticky coalesced id. The undo finishes first, so its range never
// reaches the merged row and the undone line reads shown. The undo's range opens before the line (a line is denied when from_lsn < its lsn).
it("W5 undo before receipt repair: an undone range is never kept by the chat's row merge", () => {
  const ids = chat("RW", "bot-r", 3);
  ready();
  const db = database();
  const at = (id: string) => Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, "RW"), id)!.lsn);
  const U = oldJob("undoing", "hide");
  transaction(tx => {
    writeRange(tx, U, "RW", at(ids[0]!) - 1, at(ids[0]!) + 1, "hide");
    for (let i = 0; i < 62; i++) { // 62 audience-only rows past the chat's lines
      tx.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(?)").run(5000 + i);
      tx.prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES('RW',?,?,?,'receipt-revoked')").run(at(ids[2]!) + 1000 + i, at(ids[2]!) + 2000, 5000 + i);
    }
    tx.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('rw-1','RW','d','n','[]','[]',?,0,0,0,'delivered',0)").run(JSON.stringify([ids[2]]));
    noteReceiptOutput(tx, "rw-1", "RW", at(ids[2]!), { driverInstance: "d", nativeSession: "n" });
    tx.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='rw-1'").run();
    tx.prepare("DELETE FROM memory_receipt_flips").run();
  });
  expect(count("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='RW'")).toBe(63);
  reopen();
  expect(lineState("RW", ids[0]!, CONTENT)).toBe("shown");
  expect(lineState("RW", ids[2]!, AUDIENCE)).toBe("withheld");
});

// REDZERO-1029: a late reply is settled like the replies before it.
for (const row of ["no output before the revoke", "only a later output before the revoke"] as const)
  it(`W13-LATE a reply linked after its receipt was revoked is withheld for audience readers (${row}); content readers unaffected`, () => {
    const [first, second] = chat("LATE", "bot-late", 2);
    ready();
    const db = database();
    db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('late-1','LATE','d','n','[]','[]',0,0,0,'delivered',0)").run();
    if (row === "only a later output before the revoke") linkMemoryDisclosureOutput("late-1", second!);
    db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='late-1'").run();
    transaction(tx => drainFlipsIntoBulk(tx, 1024));
    expect(lineState("LATE", first!, AUDIENCE)).toBe("shown");
    linkMemoryDisclosureOutput("late-1", first!);
    expect(lineState("LATE", first!, AUDIENCE)).not.toBe("shown");
    transaction(tx => drainFlipsIntoBulk(tx, 1024));
    expect([first, second].map(id => lineState("LATE", id!, AUDIENCE))).toEqual(["withheld", "withheld"]);
    expect([first, second].map(id => lineState("LATE", id!, CONTENT))).toEqual(["shown", "shown"]);
    expect(count("SELECT count(*) AS n FROM memory_receipt_flips")).toBe(0);
    // a further reply of the same receipt opens nothing new
    const jobs = count("SELECT count(*) AS n FROM memory_revoke_jobs");
    linkMemoryDisclosureOutput("late-1", second!);
    expect(count("SELECT count(*) AS n FROM memory_receipt_flips")).toBe(0);
    expect(count("SELECT count(*) AS n FROM memory_revoke_jobs")).toBe(jobs);
  });
