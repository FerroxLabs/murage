// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r3 (owner: q1025-forgetblank; ruling MAIN :17070 (2) a/b). An owner Forget of a RECORD (the Memory screen's POST
// /api/memory/action on the real booted server, r9 MAIN :17330 (1): server/testing/forgetblank-server.ts) leaves none of the record's words
// in the payload of any source revision it rested on (a), nor in a bring-in copy of those sources (b). The record rests on more sources than
// the Forget's own commit takes (FORGET_INLINE_ROWS): the newest are blanked in that commit (restore.ts applyForgetTombstones), the rest by
// the job's supporting phase (memory-revocation.ts supportingTombstones), run by the server's own revocation runner until it owes nothing.
import { mkdirSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { forgetOnServer } from "../testing/forgetblank-server.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { FORGET_INLINE_ROWS } from "./forget.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";

const WORD = "ombrelvane";
const SOURCES = FORGET_INLINE_ROWS + 30;
const RECORD = "fixture-forgetblank-record";
const COPY_OLD = "bring-in:fixture-group:fixture-copy-old", COPY_NEW = "bring-in:fixture-group:fixture-copy-new";
const COPY_RECORD = "bring-in:fixture-group:fixture-record-copy";
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
afterEach(() => { closeDatabase(); });
/** The owner's Forget of the record through POST /api/memory/action on the real server, and its runner until it owes nothing. */
async function forgetRecord() {
  closeDatabase(); await stopWalMaintenance();
  await forgetOnServer(roster, { kind: "record", id: RECORD });
}

/** Source ids whose stored payload still holds the record's words, as id@revision. */
const payloadsWithWords = () => (database().prepare("SELECT source_id AS s,revision AS r FROM memory_source_versions WHERE instr(payload,?)>0 ORDER BY source_id,revision").all(WORD) as Array<{ s: string; r: number }>).map(row => `${row.s}@${row.r}`);

it("an owner Forget of a record through the memory route blanks the payload of every source revision it rested on and of their bring-in copies", { timeout: 240_000 }, async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  const ids: string[] = [];
  for (let i = 0; i < SOURCES; i++) {
    const id = `fixture-forgetblank-rec-${String(i).padStart(3, "0")}`;
    captureSource(db, { id, threadId: "thread-a", messageId: `m-${i}`, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: `Line ${i}: the owner keeps ${WORD} in the shed.` });
    ids.push(id);
  }
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(ids[0])!.scope_id);
  insertMemoryRecord(db, { id: RECORD, version: 1, scopeId: scope, kind: "fact", text: `The owner keeps ${WORD} in the shed.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,0,10)");
  for (const id of ids) evidence.run(RECORD, id, Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(id)!.revision));
  // a bring-in copy of the oldest source (the job's supporting phase ends it, its bring-in phase finds the copy) and one of the newest
  // (the Forget's own commit ends it and finds the copy: restore.ts)
  for (const [copy, from] of [[COPY_OLD, ids[0]!], [COPY_NEW, ids[SOURCES - 1]!]] as const) {
    const origin = db.prepare("SELECT thread_id,message_id,revision FROM memory_sources WHERE id=?").get(from)!;
    const payload = JSON.stringify({ text: `Brought in: the owner keeps ${WORD} in the shed.`, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { sources: [{ id: from, revision: Number(origin.revision) }] } });
    db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,0,?,'bring-in','a','recorded',NULL,'active')").run(copy, scope, origin.thread_id, origin.message_id, `${copy}-hash`);
    db.prepare("INSERT INTO memory_source_versions VALUES(?,0,?,?,?)").run(copy, `${copy}-hash`, payload, Date.now());
  }
  expect(payloadsWithWords().length).toBe(SOURCES + 2);

  await forgetRecord();

  // the behavioural assertion: no source revision the record rested on, nor its bring-in copy, keeps the words
  expect(payloadsWithWords()).toEqual([]);
  // and the Forget reached both halves: every source ended (the inline rows and the supporting phase's), so the job ran to its end
  expect(Number(database().prepare(`SELECT count(*) AS n FROM memory_sources WHERE id IN (SELECT value FROM json_each(?)) AND state='deleted'`).get(JSON.stringify([...ids, COPY_OLD, COPY_NEW]))!.n)).toBe(SOURCES + 2);
});

it("an owner Forget of a record whose message a sibling memory keeps blanks the record's own project copy and leaves the kept message's payload", { timeout: 240_000 }, async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  // one owner message, two memories on other bytes of it (memroot: forgetting one keeps the message for the other)
  const message = "message:thread-a:m-sib", text = `I like tea. My code word is ${WORD}.`;
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-sib", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  for (const [id, words, start, end] of [["fixture-sibling-tea", "The owner likes tea.", 0, 11], [RECORD, `The owner's code word is ${WORD}.`, 12, text.length]] as const) {
    insertMemoryRecord(db, { id, version: 1, scopeId: scope, kind: "fact", text: words, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
  }
  // the record brought into a project (bring-in.ts): a bring-in source holding its text, a record resting on it, derived from the original
  const payload = JSON.stringify({ text: `The owner's code word is ${WORD}.`, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { record: { id: RECORD, version: 1 }, sources: [{ id: message, revision: rev }] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-sib',NULL,1,'fixture-record-copy-hash','bring-in','a','recorded',NULL,'active')").run(COPY_RECORD, scope);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'fixture-record-copy-hash',?,?)").run(COPY_RECORD, payload, Date.now());
  insertMemoryRecord(db, { id: "fixture-record-copy", version: 1, scopeId: scope, kind: "fact", text: `The owner's code word is ${WORD}.`, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES('fixture-record-copy',1,?,1,0,10)").run(COPY_RECORD);
  // made from a promoted copy of the record (settings.ts promote: a derived record with no evidence of its own), so two derivations deep
  insertMemoryRecord(db, { id: "fixture-promoted", version: 1, scopeId: scope, kind: "fact", text: `The owner's code word is ${WORD}.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_derivations VALUES(?,1,'fixture-promoted',1)").run(RECORD);
  db.prepare("INSERT INTO memory_derivations VALUES('fixture-promoted',1,'fixture-record-copy',1)").run();
  expect(payloadsWithWords()).toEqual([`${COPY_RECORD}@1`, `${message}@${rev}`]);

  await forgetRecord();

  // the behavioural assertion: the project copy lost the forgotten words; the message the sibling memory keeps is not blanked (memroot):
  // only the forgotten record's own bytes leave it (H207c, q1026-landforget DESIGN-H207c step 3), the sibling's bytes and offsets stay
  expect(payloadsWithWords()).toEqual([]);
  expect(JSON.parse(String(database().prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(message, rev)!.payload)).text, "the kept message keeps the sibling's bytes, the forgotten span is spaces").toBe(`${text.slice(0, 12)}${" ".repeat(Buffer.byteLength(text) - 12)}`);
  expect(String(database().prepare("SELECT state FROM memory_sources WHERE id=?").get(message)!.state)).not.toBe("deleted");
});

it("an owner Forget of a record whose message a sibling memory keeps blanks the project copy made from the message's own line record", { timeout: 240_000 }, async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  const message = "message:thread-a:m-line", text = `I like tea. My code word is ${WORD}.`;
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-line", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  // the message's own line record (jobs.ts capture: kind 'source', the whole message) and two memories on other bytes of it
  for (const [id, kind, words, start, end] of [["fixture-line", "source", text, 0, text.length], ["fixture-sibling-tea", "fact", "The owner likes tea.", 0, 11], [RECORD, "fact", `The owner's code word is ${WORD}.`, 12, text.length]] as const) {
    insertMemoryRecord(db, { id, version: 1, scopeId: scope, kind, text: words, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
  }
  // the LINE record brought into a project (bring-in.ts:140: a kind 'source' record is copied as a 'fact', derived from the line record;
  // its source names the kept message only), so neither the forgotten record's derivations nor its sources reach it
  const payload = JSON.stringify({ text, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { record: { id: "fixture-line", version: 1 }, sources: [{ id: message, revision: rev }] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-line',NULL,1,'fixture-line-copy-hash','bring-in','a','recorded',NULL,'active')").run(COPY_RECORD, scope);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'fixture-line-copy-hash',?,?)").run(COPY_RECORD, payload, Date.now());
  insertMemoryRecord(db, { id: "fixture-line-copy", version: 1, scopeId: scope, kind: "fact", text, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES('fixture-line-copy',1,?,1,0,?)").run(COPY_RECORD, Buffer.byteLength(text));
  db.prepare("INSERT INTO memory_derivations VALUES('fixture-line',1,'fixture-line-copy',1)").run();
  // a same-byte duplicate of the forgotten memory, and promoted copies (settings.ts promote: a derived record, no source of its own) of
  // the line record and of the duplicate, both forgotten with the memory: the copies keep no words either
  insertMemoryRecord(db, { id: "fixture-duplicate", version: 1, scopeId: scope, kind: "fact", text: `Code word: ${WORD}.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES('fixture-duplicate',1,?,?,12,?)").run(message, rev, text.length);
  for (const from of ["fixture-line", "fixture-duplicate"]) {
    insertMemoryRecord(db, { id: `${from}-promoted`, version: 1, scopeId: scope, kind: "fact", text: `Promoted: ${WORD}.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(from, `${from}-promoted`);
  }
  expect(payloadsWithWords()).toEqual([`${COPY_RECORD}@1`, `${message}@${rev}`]);

  await forgetRecord();

  // the behavioural assertion: the line record's project copy lost the forgotten words; the message the sibling keeps is not blanked, only
  // the forgotten record's own bytes leave it (H207c step 3) (soft: the record assertion below is reached on a base that fails here too)
  expect.soft(payloadsWithWords()).toEqual([]);
  expect.soft(JSON.parse(String(database().prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(message, rev)!.payload)).text, "the kept message keeps the sibling's bytes, the forgotten span is spaces").toBe(`${text.slice(0, 12)}${" ".repeat(Buffer.byteLength(text) - 12)}`);
  // and no record (the line record, the duplicate, their project and promoted copies) still holds them; the sibling memory stays active
  expect(database().prepare("SELECT id FROM memory_records WHERE instr(text,?)>0").all(WORD)).toEqual([]);
  expect(String(database().prepare("SELECT state FROM memory_records WHERE id='fixture-sibling-tea'").get()!.state)).toBe("active");
});
