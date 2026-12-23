// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r3 (owner: q1025-forgetblank; ruling MAIN :17070 (2c)). Restoring a backup made BEFORE an owner Forget brings no
// forgotten payload back: the Forget's tombstones travel into the restored file (restore.ts mergeDestinationMemoryDeletions, called by
// installation-restore.ts) and the forgotten source's versions, a forgotten record's supporting source and their bring-in copy come back
// without the words, the end state the live Forget left (forgetblank-1025 / forgetblank-record-1025). Both Forget requests are the Memory screen's
// POST /api/memory/action on the real booted server and its own runner (r9 MAIN :17330 (1): server/testing/forgetblank-server.ts).
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backup, DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { forgetOnServer } from "../testing/forgetblank-server.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { mergeDestinationMemoryDeletions } from "./restore.ts";

const WORD = "thistlebrook";
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
const SOURCE = "fixture-restore-source", SUPPORT = "fixture-restore-support", RECORD = "fixture-restore-record", COPY = "bring-in:fixture-group:fixture-restore-copy";
const COPY2 = "bring-in:fixture-group:fixture-restore-copy2", COPY_RECORD = "bring-in:fixture-group:fixture-restore-record-copy";
afterEach(() => { closeDatabase(); });

it("a backup made before an owner source Forget and record Forget, restored, brings no forgotten payload back", { timeout: 240_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  // a much-revised source (more versions than one page), a record's supporting source, and a bring-in copy of the supporting source
  captureSource(db, { id: SOURCE, threadId: "thread-a", messageId: "m-1", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: `The owner said ${WORD} once.` });
  db.prepare("WITH RECURSIVE k(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM k WHERE value<300) INSERT INTO memory_source_versions SELECT source_id,revision+value,content_hash||'-'||value,payload,created_at FROM memory_source_versions, k WHERE source_id=?").run(SOURCE);
  db.prepare("UPDATE memory_sources SET revision=300 WHERE id=?").run(SOURCE);
  captureSource(db, { id: SUPPORT, threadId: "thread-a", messageId: "m-2", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: `The owner keeps ${WORD} in the shed.` });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(SUPPORT)!.scope_id);
  const support = db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(SUPPORT)!;
  insertMemoryRecord(db, { id: RECORD, version: 1, scopeId: scope, kind: "fact", text: `The owner keeps ${WORD} in the shed.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,0,10)").run(RECORD, SUPPORT, Number(support.revision));
  const copyPayload = JSON.stringify({ text: `Brought in: the owner keeps ${WORD} in the shed.`, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { sources: [{ id: SUPPORT, revision: Number(support.revision) }] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-2',NULL,0,'fixture-restore-copy-hash','bring-in','a','recorded',NULL,'active')").run(COPY, scope);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,0,'fixture-restore-copy-hash',?,?)").run(COPY, copyPayload, Date.now());
  // a copy of that copy (another project), and the record's own project copy found only by its derivation (bring-in.ts; no sources named,
  // so the source-tombstone clause cannot reach it)
  const copy2Payload = JSON.stringify({ text: `Brought in again: the owner keeps ${WORD} in the shed.`, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { sources: [{ id: COPY, revision: 0 }] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-2',NULL,0,'fixture-restore-copy2-hash','bring-in','a','recorded',NULL,'active')").run(COPY2, scope);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,0,'fixture-restore-copy2-hash',?,?)").run(COPY2, copy2Payload, Date.now());
  const recordCopyPayload = JSON.stringify({ text: `The owner keeps ${WORD} in the shed.`, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { record: { id: RECORD, version: 1 }, sources: [] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,NULL,NULL,NULL,1,'fixture-restore-reccopy-hash','bring-in','a','recorded',NULL,'active')").run(COPY_RECORD, scope);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'fixture-restore-reccopy-hash',?,?)").run(COPY_RECORD, recordCopyPayload, Date.now());
  insertMemoryRecord(db, { id: "fixture-restore-record-copy", version: 1, scopeId: scope, kind: "fact", text: `The owner keeps ${WORD} in the shed.`, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES('fixture-restore-record-copy',1,?,1,0,10)").run(COPY_RECORD);
  // made from a promoted copy of the record (a derived record with no evidence of its own), so two derivations deep
  insertMemoryRecord(db, { id: "fixture-restore-promoted", version: 1, scopeId: scope, kind: "fact", text: `The owner keeps ${WORD} in the shed.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_derivations VALUES(?,1,'fixture-restore-promoted',1)").run(RECORD);
  db.prepare("INSERT INTO memory_derivations VALUES('fixture-restore-promoted',1,'fixture-restore-record-copy',1)").run();
  const withWords = (file: DatabaseSync) => Number(file.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload,?)>0").get(WORD)!.n);
  expect(withWords(db)).toBe(301 + 1 + 3);

  const root = mkdtempSync(join(tmpdir(), "murage-forgetblank-restore-"));
  try {
    // the backup, then the owner's two Forgets through the memory route and the runner to its end
    const candidate = join(root, "candidate"); mkdirSync(candidate);
    await backup(database(), join(candidate, "messages.db"));
    closeDatabase(); await stopWalMaintenance();
    await forgetOnServer(roster, { kind: "source", id: SOURCE }, { kind: "record", id: RECORD });

    // the restore of the backup over this installation (installation-restore.ts)
    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged).toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"));
    try {
      // the behavioural assertion: no restored source version (the forgotten source, the record's source, the copies) keeps the words
      expect(withWords(restored)).toBe(0);
    } finally { restored.close(); }
  } finally { removeTempDirSync(root); }
});

it("a backup made before a record Forget whose message a sibling keeps, restored, brings back no project copy of the line record or of a same-byte duplicate", { timeout: 240_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  const message = "message:thread-a:m-line", text = `I like tea. My code word is ${WORD}.`;
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-line", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  // the message's line record, a sibling memory on other bytes, the forgotten memory and a duplicate of it on the same bytes (forget.ts
  // forgetLineRecords / forgetOverlappingCopies blank the line and the duplicate; the sibling keeps the message)
  for (const [id, kind, words, start, end] of [["fixture-line", "source", text, 0, text.length], ["fixture-sibling-tea", "fact", "The owner likes tea.", 0, 11], [RECORD, "fact", `The owner's code word is ${WORD}.`, 12, text.length], ["fixture-duplicate", "fact", `Code word: ${WORD}.`, 12, text.length]] as const) {
    insertMemoryRecord(db, { id, version: 1, scopeId: scope, kind, text: words, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
  }
  // each of the line record and the duplicate brought into a project (bring-in.ts: the copy names the kept message only, derived from the record)
  for (const [from, copy] of [["fixture-line", COPY_RECORD], ["fixture-duplicate", COPY2]] as const) {
    const payload = JSON.stringify({ text, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { record: { id: from, version: 1 }, sources: [{ id: message, revision: rev }] } });
    db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-line',NULL,1,?,'bring-in','a','recorded',NULL,'active')").run(copy, scope, `${copy}-hash`);
    db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,?)").run(copy, `${copy}-hash`, payload, Date.now());
    insertMemoryRecord(db, { id: `${from}-copy`, version: 1, scopeId: scope, kind: "fact", text, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)").run(`${from}-copy`, copy, Buffer.byteLength(text));
    db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(from, `${from}-copy`);
  }
  const withWords = (file: DatabaseSync) => (file.prepare("SELECT source_id AS s FROM memory_source_versions WHERE instr(payload,?)>0 ORDER BY source_id").all(WORD) as Array<{ s: string }>).map(row => row.s);
  const recordsWithWords = (file: DatabaseSync) => (file.prepare("SELECT id FROM memory_records WHERE instr(text,?)>0 ORDER BY id").all(WORD) as Array<{ id: string }>).map(row => row.id);
  expect(withWords(db)).toEqual([COPY_RECORD, COPY2, message].sort());

  const root = mkdtempSync(join(tmpdir(), "murage-forgetblank-restore-"));
  try {
    const candidate = join(root, "candidate"); mkdirSync(candidate);
    await backup(database(), join(candidate, "messages.db"));
    closeDatabase(); await stopWalMaintenance();
    await forgetOnServer(roster, { kind: "record", id: RECORD });
    // the live Forget left neither copy nor any record with the words; the kept message keeps its payload but the forgotten record's own
    // bytes (H207c step 3) (soft: the restore assertions below are reached on a base that fails here too)
    expect.soft(withWords(database())).toEqual([]);
    expect.soft(JSON.parse(String(database().prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(message, rev)!.payload)).text, "the kept message keeps the sibling's bytes, the forgotten span is spaces").toBe(`${text.slice(0, 12)}${" ".repeat(Buffer.byteLength(text) - 12)}`);
    expect.soft(recordsWithWords(database())).toEqual([]);
    closeDatabase(); await stopWalMaintenance();

    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged).toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"));
    try {
      // the behavioural assertions: the restored file keeps the words in no message, no project copy, no record; the message the sibling
      // keeps holds the sibling's bytes at their offsets (H207c step 3 and 5)
      expect(withWords(restored)).toEqual([]);
      expect(JSON.parse(String(restored.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(message, rev)!.payload)).text, "the restored kept message keeps the sibling's bytes, the forgotten span is spaces").toBe(`${text.slice(0, 12)}${" ".repeat(Buffer.byteLength(text) - 12)}`);
      expect(recordsWithWords(restored)).toEqual([]);
    } finally { restored.close(); }
  } finally { removeTempDirSync(root); }
});

it("a backup made before an owner Forget of a room's notes, restored, keeps the message the notes quote (forgetting the notes forgets the notes)", { timeout: 240_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  const message = "message:thread-a:m-notes", text = `I like tea. My code word is ${WORD}.`, NOTES = "checkpoint:fixture-restore-notes:1";
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-notes", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  // a memory on the message, and the notes quoting the whole message (H207c ASTRA review of 94937a9f49: restore.ts ownerForgetSpans took
  // the notes' bytes, which the live Forget leaves in the message, forget.ts `notes`)
  for (const [id, kind, words, start, end] of [["fixture-notes-sibling", "fact", "The owner likes tea.", 0, 11], [NOTES, "checkpoint", `Owner said (recorded): ${JSON.stringify(text)}`, 0, Buffer.byteLength(text)]] as const) {
    insertMemoryRecord(db, { id, version: 1, scopeId: scope, kind, text: words, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
  }
  const messageText = (file: DatabaseSync) => String(JSON.parse(String(file.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(message, rev)!.payload)).text);

  const root = mkdtempSync(join(tmpdir(), "murage-forgetblank-restore-"));
  try {
    const candidate = join(root, "candidate"); mkdirSync(candidate);
    await backup(database(), join(candidate, "messages.db"));
    closeDatabase(); await stopWalMaintenance();
    await forgetOnServer(roster, { kind: "record", id: NOTES });
    // the live Forget of the notes leaves the message it quoted as it was (soft: the restore assertion below is the witness)
    expect.soft(messageText(database()), "the live Forget of the notes keeps the message").toBe(text);
    closeDatabase(); await stopWalMaintenance();

    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged).toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"));
    try {
      // the behavioural assertion: the restore leaves the message as the live Forget did, every byte of it
      expect(messageText(restored), "the restored message the forgotten notes quoted keeps its text").toBe(text);
    } finally { restored.close(); }
  } finally { removeTempDirSync(root); }
});
