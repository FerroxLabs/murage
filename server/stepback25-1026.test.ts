// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H100 step back (MAIN-RULING 2026-12-16T09:06:02Z, arev-stepback-backup PICK): 1.0.26 -> 1.0.25 -> 1.0.26 keeps every sender context and
// every Forget, through 1.0.25's own backup and restore. 1.0.25 refuses a messages.db holding a table it does not know or a column appended to
// room_requests / owner_sends (installation-database-snapshot.ts at 685e4130ed, DATABASE_SCHEMA_UNSUPPORTED), so this build writes neither:
// the sender context and the Forget records are rows of transcript_index_state, which 1.0.25 carries and ignores by name. A step back here is
// a plain connection (no TEMP object of this build), a 1.0.25 delete is a plain DELETE, and its backup and restore a copy of the file.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { fixture } from "./decision/fixture.ts";
import { ADDON_VERSION, exclusionAddonPath, HANDLE_FUNCTIONS, WINDOWS_NATIVE_FUNCTIONS } from "./engine-exclusion.ts";
import { downgradeApplicationSchemaTo101 } from "./installation-app-schema-downgrade.ts";
import { inspectInstallationDatabase } from "./installation-database-snapshot.ts";
import { INDEX_PASS_MARK } from "./conversation-deletion.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { STEP_BACK_MAILBOX_CONNECTED } from "./installation-memory-downgrade.ts";
import { admitAutoRetry, readForgetStampForPage } from "./memory/forget-stamp.ts";
import { projectUpdateCopyDir } from "./project-update-copy.ts";
import { memcoreFile } from "./memcore/door.ts";
import { initializeMailAccounts } from "./mailbox/accounts.ts";
import { getPromptBlock, listPromptBlocksForBot, savePromptBlock } from "./image-library.ts";
import { imageLibraryRef, recordPromptBlockSave, shownPromptBlocks } from "./image-library-shown.ts";
import { appendMessage, closeMessageDb } from "./message-db.ts";
import { ProducerApprovalQueue } from "./narrow-denials.ts";
import { closeTurnLineage, openTurnLineage } from "./memory/lineage-write.ts";
import { drainRevokeMarker } from "./memory/memory-revocation.ts";
import { recordTurnObject } from "./memory/prompt-parts.ts";
import { commitRevoke } from "./memory/revoke-commit.ts";
import { FORGET_CORE_ID_KEY, FORGET_CORE_IDS, FORGET_MARK_KEY, FORGET_MARKS, FORGET_OWED_KEY, FORGOTTEN_PHRASE_KEY, forgetRows, holdsForgottenPhrase, LEGACY_1026_FORGET_DDL, deleteOwed, noteForgottenPhrases, putCoreId, putKept, putMark, putOwed } from "./memory/forgotten-phrases.ts";
import { cleanSetAside, openSetAsidePlace, SET_ASIDE_FILE, SET_ASIDE_STEP_MAX, setAsideRows } from "./memory/set-aside.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { notebookFileId } from "./workspace.ts";
import { markNotebooks, notebookPasses } from "./memory/kept-passes.ts";
import { forgottenLineKeys } from "./memory/line-keys.ts";
import { mergeDestinationMemoryDeletions } from "./memory/restore.ts";
import { forgetVacuumOwed } from "./memory/root-set-compaction.ts";
import { queuedResponder, setQueuedResponder } from "./sender-subject-store.ts";
import { insertRoomRequest, roomRequest, type RoomRequestLineage } from "./room-requests.ts";
import { SendStore } from "./send-store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { settleTestHandles } from "./test-handle-registry.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const FILE = join(DATA_DIR, "messages.db");
/** The objects 1.0.25 refuses (arev-stepback-backup section 1), with the two Train 7 tables (forgotten_phrase_marks, forgotten_core_ids). */
const REFUSED_BY_25 = ["forgotten_phrases", "forget_owed", "forget_vacuum_1026", "forgotten_phrase_marks", "forgotten_core_ids", "sqlite_autoindex_forgotten_phrases_1",
  "sqlite_autoindex_forget_owed_1", "sqlite_autoindex_forgotten_phrase_marks_1"];
/** room_requests and owner_sends as 1.0.25 (685e4130ed) accepts them: its fresh definitions, nothing appended. */
const ROOM_REQUESTS_25 = ["id", "root_id", "parent_id", "card_generation", "attempt", "group_id", "target_thread_id", "project_goal_id", "work_item_id", "verb",
  "from_kind", "from_bot_id", "to_bot_id", "payload_text", "reply_to_id", "send_id", "mode", "origin", "root_thread_id", "audience_fingerprint", "not_owner_audience",
  "unattended", "execution_audience", "source_message_id", "return_thread_id", "return_bot_id", "admission_key", "priority", "state", "refusal", "created_at",
  "dispatched_at", "deadline_at", "finished_at", "owner_wait_ms", "waiting_since", "result_message_id", "outcome_note", "handoff", "shared_work", "parked_refusal"];
const OWNER_SENDS_25 = ["seq", "kind", "owner_id", "thread_id", "send_id", "queue_id", "fingerprint", "text", "prompt", "reply_to_id", "origin", "mode", "responder_id",
  "existing_message_id", "message_id", "status", "dispatched", "created_at", "updated_at", "notice", "restore_held", "restore_gen", "stopped", "stop_gen", "action_id",
  "turn_id", "via", "queue_only", "via_device", "attachments", "via_proof", "isolated", "late_refused"];
const lineage: RoomRequestLineage = { rootThreadId: "room-t", origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false };
const columnsOf = (db: DatabaseSync, table: string) => (db.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
const mainObjects = (db: DatabaseSync) => (db.prepare("SELECT name FROM main.sqlite_schema").all() as Array<{ name: string }>).map(row => row.name);
async function closed() { closeMessageDb(); closeDatabase(); await stopWalMaintenance(); await settleTestHandles(DATA_DIR); }
/** A connection as 1.0.25 has it: none of this build's TEMP views or fences. */
function as25<T>(use: (db: DatabaseSync) => T): T { const db = new DatabaseSync(FILE); try { return use(db); } finally { db.close(); } }
/** 1.0.25's backup and restore of messages.db: a consistent copy of the file, put back in its place. */
function backupAndRestore25() {
  const copy = join(DATA_DIR, "..", `stepback25-copy-${process.pid}.db`);
  rmSync(copy, { force: true });
  as25(db => db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`));
  for (const suffix of ["", "-wal", "-shm"]) rmSync(FILE + suffix, { force: true });
  copyFileSync(copy, FILE);
  rmSync(copy, { force: true });
}
/** `owed`: also a words forget that is not finished, which the step back to 1.0.25 refuses (W-PREVVERSION-FORGET-OPEN). */
function seed(owed = false) {
  const db = database();
  const room = insertRoomRequest(db, { groupId: "g1", verb: "owner_send", fromKind: "owner", admissionKey: "owner_send:g1:s-1", lineage, payloadText: "hello", sendId: "s-1", now: 1000, senderSubject: "fixture-subject-room" }).request;
  const gone = insertRoomRequest(db, { groupId: "g1", verb: "owner_send", fromKind: "owner", admissionKey: "owner_send:g1:s-2", lineage, payloadText: "later", sendId: "s-2", now: 1001, senderSubject: "fixture-subject-gone" }).request;
  const unsigned = insertRoomRequest(db, { groupId: "g1", verb: "owner_send", fromKind: "owner", admissionKey: "owner_send:g1:s-3", lineage, payloadText: "door", sendId: "s-3", now: 1002, senderSubject: "" }).request;
  const sends = new SendStore(() => database());
  const accepted = sends.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-1", sendId: "send-1", fingerprint: "fp-1", text: "hello bot", senderSubject: "fixture-subject-send" });
  if (accepted.kind !== "new") throw new Error("fixture send not new");
  noteForgottenPhrases(db, "bot-1", ["Zanzibar"], 7);
  // a words forget's call row, a phrase mark and a forgotten core id, written by the build's own writers
  if (owed) putOwed(db, "bot-1", "fixture-owed", 4);
  putMark(db, "bot-1", "fixture-digest", "fixture-mark");
  putCoreId(db, "note", "fixture-note");
  return { room: room.id, gone: gone.id, unsigned: unsigned.id, send: accepted.row.queueId };
}

beforeEach(async () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { closeDatabase(); });

it("W-STEPBACK25-ROUNDTRIP a 1.0.26 home holds only what 1.0.25 accepts, and after 1.0.25, its backup and its restore keeps every sender context and Forget", async () => {
  const ids = seed(true);
  setQueuedResponder(database(), "r", ids.room, { kind: "everyone" });
  setQueuedResponder(database(), "r", ids.gone, { kind: "mentions" });
  await closed();
  // 1.0.25 opens the file: nothing it refuses is there
  as25(db => {
    expect(mainObjects(db).filter(name => REFUSED_BY_25.includes(name))).toEqual([]);
    expect(columnsOf(db, "room_requests")).toEqual(ROOM_REQUESTS_25);
    expect(columnsOf(db, "owner_sends")).toEqual(OWNER_SENDS_25);
    // 1.0.25 deletes a request (it has no fence for the value beside it)
    db.prepare("DELETE FROM room_requests WHERE id=?").run(ids.gone);
  });
  backupAndRestore25();
  // back on 1.0.26
  const db = database();
  expect(queuedResponder(db, "r", ids.room)).toEqual({ kind: "everyone" });
  expect(queuedResponder(db, "r", ids.gone)).toBeUndefined();
  expect(roomRequest(db, ids.room)?.senderSubject).toBe("fixture-subject-room");
  expect(roomRequest(db, ids.unsigned)?.senderSubject).toBe("");
  expect(new SendStore(() => database()).byQueueId("bot-1", ids.send)?.senderSubject).toBe("fixture-subject-send");
  // a word forgotten before the step back never comes back
  expect(holdsForgottenPhrase(db, "bot-1", "a trip to zanzibar")).toBe(true);
  expect((db.prepare(`SELECT units FROM ${forgetRows(db, "forget_owed")} WHERE bot_id='bot-1' AND digest='fixture-owed'`).get() as { units: number } | undefined)?.units).toBe(4);
  expect(db.prepare(`SELECT mark FROM ${forgetRows(db, FORGET_MARKS)} WHERE bot_id='bot-1' AND digest='fixture-digest'`).all()).toEqual([{ mark: "fixture-mark" }]);
  expect(db.prepare(`SELECT kind,id FROM ${forgetRows(db, FORGET_CORE_IDS)}`).all()).toEqual([{ kind: "note", id: "fixture-note" }]);
  expect(forgetVacuumOwed(db)).toBe(false);
  // the value of the request 1.0.25 deleted went at this open
  expect(db.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE name LIKE 'sender_subject_1026:r:%' AND name LIKE ?").get(`%${ids.gone}%`)).toEqual({ n: 0 });
  // a request deleted here takes its value at once
  db.prepare("DELETE FROM room_requests WHERE id=?").run(ids.room);
  expect(queuedResponder(db, "r", ids.room)).toBeUndefined();
  expect(db.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE name LIKE ?").get(`sender_subject_1026:r:${ids.room}%`)).toEqual({ n: 0 });
  // this build's own backup check still accepts the file (after the 1.0.25 checks above, so a table 1.0.25 refuses fails there first)
  expect(() => inspectInstallationDatabase(db)).not.toThrow();
});

// The step back to 1.0.25 runs this build's own command first (1.0.25 names it in MEMORY_SCHEMA_NEWER: memory-downgrade --to 15). Real 1.0.25
// (685e4130ed) refused the stepped-back folder at its backup with DATABASE_SCHEMA_UNSUPPORTED: table project_forget_clock, then index
// send_attempts_open (q1026-stepback25 r7, run on 685e4130ed). RED on 6566fb1f3e (the command left both).
it("W-STEPBACK25-STEPBACK-COMMAND the --to 15 step back leaves nothing 1.0.25 refuses, keeps the project Forget cut, and the next start makes both again", async () => {
  seed(); await closed();
  const before = as25(db => mainObjects(db));
  expect(["project_forget_clock", "send_attempts_open"].filter(name => before.includes(name)), "setup: a 1.0.26 start made both").toEqual(["project_forget_clock", "send_attempts_open"]);
  const started = Date.now();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true, memoryFormat: { from: 16, to: 15 } });
  // a words Forget is on record (seed noteForgottenPhrases), so the cut saved is the step back's own time
  const cut = existsSync(join(DATA_DIR, "project-forget-cut.json")) ? Number(JSON.parse(readFileSync(join(DATA_DIR, "project-forget-cut.json"), "utf8")).at) : null;
  expect({ objects: as25(db => mainObjects(db)).filter(name => ["project_forget_clock", "send_attempts_open", ...REFUSED_BY_25].includes(name)), cut: cut !== null && cut >= started },
    "W-STEPBACK25-STEPBACK-COMMAND").toEqual({ objects: [], cut: true });
  const db = database();
  expect(mainObjects(db).filter(name => name === "project_forget_clock" || name === "send_attempts_open").sort()).toEqual(["project_forget_clock", "send_attempts_open"]);
  expect(Number((db.prepare("SELECT at FROM project_forget_clock WHERE id=1").get() as { at: number } | undefined)?.at)).toBeGreaterThanOrEqual(cut!);
});

// OPUS q1026-stepback25 06837b83af High: a connected bot mailbox keeps mail_accounts and mail_send_commits, which 1.0.25 refuses at every
// backup and restore (685e4130ed has neither). The step back stops before any change and names the way out; nothing is dropped unasked.
it("W-STEPBACK25-STEPBACK-MAILBOX with a bot mailbox connected the --to 15 step back stops before any change and keeps the mailbox", async () => {
  seed();
  initializeMailAccounts(database());
  await closed();
  const before = as25(db => ({ objects: mainObjects(db).sort(), format: db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get() }));
  let refused: unknown; try { refused = await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"]); } catch (error) { refused = (error as { code?: unknown }).code; }
  expect({ refused, after: as25(db => ({ objects: mainObjects(db).sort(), format: db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get() })), cut: existsSync(join(DATA_DIR, "project-forget-cut.json")) },
    "W-STEPBACK25-STEPBACK-MAILBOX").toEqual({ refused: STEP_BACK_MAILBOX_CONNECTED, after: before, cut: false });
});

it("W-STEPBACK25-MOVE a file an earlier 1.0.26 build wrote is moved at the open, in one step, into the form 1.0.25 accepts, losing nothing", async () => {
  const ids = seed(true);
  await closed();
  // the earlier 1.0.26 layout: the appended columns hold the values, the Forget records are tables
  as25(db => {
    for (const table of ["room_requests", "owner_sends"]) if (!columnsOf(db, table).includes("sender_subject")) db.exec(`ALTER TABLE ${table} ADD COLUMN sender_subject TEXT`);
    db.prepare("UPDATE room_requests SET sender_subject=? WHERE id=?").run("fixture-subject-room", ids.room);
    db.prepare("UPDATE room_requests SET sender_subject='' WHERE id=?").run(ids.unsigned);
    db.prepare("UPDATE owner_sends SET sender_subject=? WHERE queue_id=?").run("fixture-subject-send", ids.send);
    db.exec(LEGACY_1026_FORGET_DDL);
    const at = (key: string, i: number) => `json_extract(substr(name,${key.length + 1}),'$[${i}]')`;
    db.exec(`INSERT OR IGNORE INTO forgotten_phrases SELECT ${at(FORGOTTEN_PHRASE_KEY, 0)},${at(FORGOTTEN_PHRASE_KEY, 1)},done,cursor FROM transcript_index_state WHERE name LIKE '${FORGOTTEN_PHRASE_KEY}%'`);
    db.exec(`INSERT OR IGNORE INTO forget_owed SELECT ${at(FORGET_OWED_KEY, 0)},${at(FORGET_OWED_KEY, 1)},done FROM transcript_index_state WHERE name LIKE '${FORGET_OWED_KEY}%'`);
    db.exec(`INSERT OR IGNORE INTO forgotten_phrase_marks SELECT ${at(FORGET_MARK_KEY, 0)},${at(FORGET_MARK_KEY, 1)},${at(FORGET_MARK_KEY, 2)} FROM transcript_index_state WHERE name LIKE '${FORGET_MARK_KEY}%'`);
    db.exec(`INSERT OR IGNORE INTO forgotten_core_ids SELECT ${at(FORGET_CORE_ID_KEY, 0)},${at(FORGET_CORE_ID_KEY, 1)} FROM transcript_index_state WHERE name LIKE '${FORGET_CORE_ID_KEY}%'`);
    db.exec("DELETE FROM forget_vacuum_1026; INSERT INTO forget_vacuum_1026 VALUES(5)");
    db.exec(`DELETE FROM transcript_index_state WHERE name LIKE '${FORGOTTEN_PHRASE_KEY}%' OR name LIKE '${FORGET_OWED_KEY}%' OR name LIKE '${FORGET_MARK_KEY}%' OR name LIKE '${FORGET_CORE_ID_KEY}%' OR name LIKE 'sender_subject_1026:%' OR name='forget_vacuum_1026'`);
    expect(db.prepare("SELECT (SELECT count(*) FROM forget_owed WHERE digest='fixture-owed') AS owed,(SELECT count(*) FROM forgotten_phrase_marks WHERE mark='fixture-mark') AS marks,(SELECT count(*) FROM forgotten_core_ids) AS ids").get(), "setup: the earlier layout holds the rows").toEqual({ owed: 1, marks: 1, ids: 1 });
    expect(mainObjects(db).filter(name => REFUSED_BY_25.includes(name)).sort()).toEqual([...REFUSED_BY_25].sort());
    // an archive of this file still restores on this build
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
  });
  database();
  await closed();
  as25(raw => {
    expect(mainObjects(raw).filter(name => REFUSED_BY_25.includes(name))).toEqual([]);
    expect(columnsOf(raw, "room_requests")).toEqual(ROOM_REQUESTS_25);
    expect(columnsOf(raw, "owner_sends")).toEqual(OWNER_SENDS_25);
  });
  const again = database();
  expect(roomRequest(again, ids.room)?.senderSubject).toBe("fixture-subject-room");
  expect(roomRequest(again, ids.unsigned)?.senderSubject).toBe("");
  expect(new SendStore(() => database()).byQueueId("bot-1", ids.send)?.senderSubject).toBe("fixture-subject-send");
  expect(holdsForgottenPhrase(again, "bot-1", "a trip to zanzibar")).toBe(true);
  expect((again.prepare(`SELECT units FROM ${forgetRows(again, "forget_owed")} WHERE bot_id='bot-1' AND digest='fixture-owed'`).get() as { units: number } | undefined)?.units).toBe(4);
  expect(again.prepare(`SELECT mark FROM ${forgetRows(again, FORGET_MARKS)} WHERE bot_id='bot-1' AND digest='fixture-digest'`).all()).toEqual([{ mark: "fixture-mark" }]);
  expect(again.prepare(`SELECT kind,id FROM ${forgetRows(again, FORGET_CORE_IDS)}`).all()).toEqual([{ kind: "note", id: "fixture-note" }]);
  expect(forgetVacuumOwed(again)).toBe(false);
});

// MAIN-RULING 2026-12-16T10:33:51Z item 4. With the memory core off (the 1.0.26 default) memcore.db is never made (memcore/door.ts memcoreOn,
// memory/routes.ts), so what 1.0.25 would drop is memory-set-aside.db: 1.0.25 does not know the name and its backup leaves it out, its restore
// makes a folder without it. The owner's set-aside rows are also rows of transcript_index_state (set-aside.ts SET_ASIDE_KEY), so the next open
// here makes the place again; a Forget after the step back reaches them all the same and they do not come back.
const ASIDE = join(DATA_DIR, SET_ASIDE_FILE);
const placeRows = () => { const place = new DatabaseSync(ASIDE); try { return (place.prepare("SELECT tbl, body FROM set_aside").all() as Array<{ tbl: string; body: string }>).map(row => [row.tbl, JSON.parse(row.body).text]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))); } finally { place.close(); } };
function setAsideLesson(id: string, text: string, bot = "bot-1") {
  const db = database();
  db.prepare("INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,created_at) VALUES(?,1,?,'bot','note',?,'typed','active',1)").run(id, bot, text);
  const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_lessons WHERE id=?").get(id) as { r: number }).r);
  expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_lessons", rowid }], SET_ASIDE_STEP_MAX)).toBe(1);
}
it("W-STEPBACK25-SETASIDE the owner's set-aside rows come back after 1.0.25, its backup and its restore, and a Forget after it reaches them", async () => {
  setAsideLesson("lesson-kept", "fixture kept lesson");
  setAsideLesson("lesson-forgotten", "fixture lesson about Zanzibar");
  expect(placeRows()).toEqual([["memory_lessons", "fixture kept lesson"], ["memory_lessons", "fixture lesson about Zanzibar"]]);
  await closed();
  // 1.0.25's backup leaves the file out and its restore is a folder without it
  backupAndRestore25();
  rmSync(ASIDE, { force: true });
  // back on 1.0.26: the place is made again, with both rows
  database();
  expect(existsSync(ASIDE)).toBe(true);
  expect(placeRows()).toEqual([["memory_lessons", "fixture kept lesson"], ["memory_lessons", "fixture lesson about Zanzibar"]]);
  // 1.0.25 again: the place is gone, and a Forget of words in one row reaches its row in messages.db
  await closed();
  backupAndRestore25();
  rmSync(ASIDE, { force: true });
  database();
  rmSync(ASIDE, { force: true });
  expect(cleanSetAside([], { words: text => text.includes("Zanzibar") })).toBe(1);
  expect(existsSync(ASIDE)).toBe(false);
  await closed();
  database();
  expect(placeRows()).toEqual([["memory_lessons", "fixture kept lesson"]]);
  expect(database().prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'Zanzibar')>0").get()).toEqual({ n: 0 });
});

it("W-STEPBACK25-SETASIDE-EARLIER a place an earlier 1.0.26 build made (no rows of it in messages.db) is carried through 1.0.25 too", async () => {
  database(); await closed();
  // the place as an earlier 1.0.26 build left it: the file only
  const place = openSetAsidePlace(ASIDE);
  try { place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('fixture-hold','memory_lessons',7,?)").run(JSON.stringify({ id: "lesson-earlier", text: "fixture earlier lesson" })); } finally { place.close(); }
  database(); await closed();
  backupAndRestore25();
  rmSync(ASIDE, { force: true });
  database();
  expect(existsSync(ASIDE)).toBe(true);
  expect(placeRows()).toEqual([["memory_lessons", "fixture earlier lesson"]]);
});

it("W-STEPBACK25-SETASIDE-DENIED a set-aside row of a bot deleted under 1.0.25 is not made again on return; another bot's row is", async () => {
  setAsideLesson("lesson-gone-bot", "fixture lesson of a deleted bot", "bot-gone");
  setAsideLesson("lesson-kept-bot", "fixture lesson of a kept bot", "bot-kept");
  await closed();
  // 1.0.25 deletes bot-gone: its bot scope is denied (memory_deny, a table 1.0.25 writes on a bot deletion)
  as25(db => { db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-gone','bot','bot-gone','[]',0)");
    db.exec("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','scope-bot-gone',1,1)"); });
  backupAndRestore25();
  rmSync(ASIDE, { force: true });
  const db = database();
  expect(existsSync(ASIDE)).toBe(true);
  expect(placeRows()).toEqual([["memory_lessons", "fixture lesson of a kept bot"]]);
  expect(db.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'deleted bot')>0").get()).toEqual({ n: 0 });
});

it("W-STEPBACK25-SETASIDE-RESTORE restoring an older backup without its place file: a source deleted since leaves the backup's set-aside rows too", async () => {
  database(); await closed();
  // the older backup: its messages.db holds two set-aside rows (set-aside.ts SET_ASIDE_KEY) and, as a 1.0.25 restore, no place file
  const candidate = join(DATA_DIR, "older-backup"); mkdirSync(candidate);
  as25(db => db.exec(`VACUUM INTO '${join(candidate, "messages.db").replace(/'/g, "''")}'`));
  const mirrored = (tag: string) => "set_aside_1026:" + JSON.stringify(["fixture-hold", "memory_source_versions", 1, JSON.stringify({ id: `src-${tag}`, revision: 1, text: `fixture ${tag} passage` })]);
  { const db = new DatabaseSync(join(candidate, "messages.db")); try { for (const tag of ["gone", "kept"]) db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(mirrored(tag)); } finally { db.close(); } }
  // since that backup the owner deleted the source here
  database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-1','source','src-gone',NULL,NULL,1,'user-delete',1)").run();
  await closed();
  mergeDestinationMemoryDeletions(DATA_DIR, candidate);
  const db = new DatabaseSync(join(candidate, "messages.db"));
  try { expect((db.prepare("SELECT name FROM transcript_index_state WHERE substr(name,1,15)='set_aside_1026:'").all() as Array<{ name: string }>).map(row => row.name)).toEqual([mirrored("kept")]); }
  finally { db.close(); }
});

// ASTRA q1026-stepback25 3b307b15b3 High (restore.ts unreadable-ledger refusal): this folder's deletion ledger cannot be read, and the older
// backup keeps its set-aside rows only in messages.db (no place file, as 1.0.25 restores it). Its open would make those rows again with no
// deletion history to refuse them, so the restore is refused. RED on 3b307b15b3 (the refusal looked only for the place file).
it("W-STEPBACK25-SETASIDE-RESTORE-UNREADABLE restoring an older backup whose set-aside rows live only in messages.db over an unreadable ledger is refused", async () => {
  database(); await closed();
  const candidate = join(DATA_DIR, "older-backup"); mkdirSync(candidate);
  as25(db => db.exec(`VACUUM INTO '${join(candidate, "messages.db").replace(/'/g, "''")}'`));
  const mirrored = "set_aside_1026:" + JSON.stringify(["fixture-hold", "memory_source_versions", 1, JSON.stringify({ id: "src-held", revision: 1, text: "fixture held passage" })]);
  { const db = new DatabaseSync(join(candidate, "messages.db")); try { db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(mirrored); } finally { db.close(); } }
  expect(existsSync(join(candidate, SET_ASIDE_FILE)), "setup: the backup has no place file").toBe(false);
  // this folder's messages.db (the deletion ledger) is damaged
  for (const suffix of ["", "-wal", "-shm"]) rmSync(FILE + suffix, { force: true });
  writeFileSync(FILE, Buffer.alloc(8192, 7));
  let refused = "";
  try { mergeDestinationMemoryDeletions(DATA_DIR, candidate); refused = "merged"; } catch (error) { refused = error instanceof Error ? error.message : String(error); }
  expect(refused).toBe("UNSAFE_MEMORY_LEDGER");
});

// ASTRA q1026-stepback25 ca53039608 High (restore.ts restoreForgottenPhrases): the owner forgot words here since the older backup, which keeps
// its set-aside rows only in messages.db (no place file, as 1.0.25 restores it). The restore's words clean must reach those rows, or the next
// open makes them again holding the forgotten words. RED on 02e74b500d (the words clean was not given the candidate's messages.db).
it("W-STEPBACK25-SETASIDE-RESTORE-WORDS restoring an older backup whose set-aside rows live only in messages.db: words forgotten since leave those rows", async () => {
  database(); await closed();
  const candidate = join(DATA_DIR, "older-backup"); mkdirSync(candidate);
  as25(db => db.exec(`VACUUM INTO '${join(candidate, "messages.db").replace(/'/g, "''")}'`));
  const mirrored = (id: string, text: string) => "set_aside_1026:" + JSON.stringify(["fixture-hold", "memory_lessons", 1, JSON.stringify({ id, bot_id: "bot-1", text })]);
  { const db = new DatabaseSync(join(candidate, "messages.db")); try { for (const [id, text] of [["lesson-forgotten", "fixture lesson about Zanzibar"], ["lesson-kept", "fixture kept lesson"]]) db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(mirrored(id, text)); } finally { db.close(); } }
  expect(existsSync(join(candidate, SET_ASIDE_FILE)), "setup: the backup has no place file").toBe(false);
  // since that backup the owner forgot the word here
  noteForgottenPhrases(database(), "bot-1", ["Zanzibar"]);
  await closed();
  mergeDestinationMemoryDeletions(DATA_DIR, candidate);
  const db = new DatabaseSync(join(candidate, "messages.db"));
  try { expect((db.prepare("SELECT name FROM transcript_index_state WHERE substr(name,1,15)='set_aside_1026:'").all() as Array<{ name: string }>).map(row => row.name)).toEqual([mirrored("lesson-kept", "fixture kept lesson")]); }
  finally { db.close(); }
});

it("W-STEPBACK25-SETASIDE-DENIED-INPLACE a bot deleted under 1.0.25 on the same folder (the place file still there) loses its set-aside row on return", async () => {
  setAsideLesson("lesson-gone-bot", "fixture lesson of a deleted bot", "bot-gone");
  setAsideLesson("lesson-kept-bot", "fixture lesson of a kept bot", "bot-kept");
  await closed();
  as25(db => { db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-gone','bot','bot-gone','[]',0)");
    db.exec("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','scope-bot-gone',1,1)"); });
  const db = database();
  expect(placeRows()).toEqual([["memory_lessons", "fixture lesson of a kept bot"]]);
  expect(db.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'deleted bot')>0").get()).toEqual({ n: 0 });
});

it("W-STEPBACK25-SETASIDE-FORGET-PLACED a Forget on 1.0.26 while the place file is there removes the row from messages.db too, so 1.0.25 and its restore do not bring it back", async () => {
  setAsideLesson("lesson-kept", "fixture kept lesson");
  setAsideLesson("lesson-forgotten", "fixture lesson about Zanzibar");
  // the live Forget of words in one row, the place present (the everyday case on 1.0.26)
  expect(existsSync(ASIDE)).toBe(true);
  expect(cleanSetAside([], { words: text => text.includes("Zanzibar") })).toBe(1);
  expect(placeRows()).toEqual([["memory_lessons", "fixture kept lesson"]]);
  expect(database().prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'Zanzibar')>0").get()).toEqual({ n: 0 });
  await closed();
  backupAndRestore25();
  rmSync(ASIDE, { force: true });
  database();
  expect(existsSync(ASIDE)).toBe(true);
  expect(placeRows()).toEqual([["memory_lessons", "fixture kept lesson"]]);
});

// Astra on 299cf7351e: a set-aside record takes its details row with it (set-aside.ts keyedTo); 1.0.25 deleting the record's bot denies the
// scope only, so on return the details (the record's extracted claims) must leave with the record, on both open paths
for (const path of ["rebuilt", "in-place"] as const) {
  it(`W-STEPBACK25-SETASIDE-DENIED-DETAILS a set-aside record of a bot deleted under 1.0.25 leaves with its details row on return (${path})`, async () => {
    const db = database();
    for (const bot of ["gone", "kept"]) {
      db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,'bot',?,'[]',0)").run(`scope-bot-${bot}`, `bot-${bot}`);
      db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','fixture record text','observed','active',0,0)").run(`rec-${bot}`, `scope-bot-${bot}`);
      db.prepare("UPDATE memory_record_details SET entities=? WHERE record_id=?").run(JSON.stringify([`fixture claim of ${bot}`]), `rec-${bot}`);
      const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_records WHERE id=?").get(`rec-${bot}`) as { r: number }).r);
      expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_records", rowid }], SET_ASIDE_STEP_MAX)).toBe(2);
    }
    await closed();
    as25(raw => raw.exec("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','scope-bot-gone',1,1)"));
    if (path === "rebuilt") { backupAndRestore25(); rmSync(ASIDE, { force: true }); }
    const again = database();
    expect(existsSync(ASIDE)).toBe(true);
    const place = new DatabaseSync(ASIDE);
    try {
      const left = place.prepare("SELECT tbl, coalesce(json_extract(body,'$.id'), json_extract(body,'$.record_id')) AS rec FROM set_aside ORDER BY tbl").all().map(row => [row.tbl, row.rec]);
      expect(left).toEqual([["memory_record_details", "rec-kept"], ["memory_records", "rec-kept"]]);
    } finally { place.close(); }
    expect(again.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'rec-gone')>0").get()).toEqual({ n: 0 });
  });
}

// Astra on d55eb22daa: a record set aside with its evidence (memhold-set-aside-1026-api W2/W3) whose conversation 1.0.25 deletes (the thread
// denied, the source kept as a row) must not come back with its details on return, on both open paths; a record of a kept conversation does
for (const path of ["rebuilt", "in-place"] as const) {
  it(`W-STEPBACK25-SETASIDE-DENIED-SOURCE a set-aside record whose conversation 1.0.25 deleted leaves with its evidence and details on return (${path})`, async () => {
    const db = database();
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-1','bot','bot-1','[]',0)");
    for (const tag of ["gone", "kept"]) {
      db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,'conversation',?,'[]',0)").run(`scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,?,NULL,NULL,1,'h','message','owner','ok',NULL,'active')").run(`src-${tag}`, `scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,'h','{}',0)").run(`src-${tag}`);
      db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,'scope-bot-1','fact',?,'observed','active',0,0)").run(`rec-${tag}`, `fixture claim from ${tag} chat`);
      db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,1,0,5)").run(`rec-${tag}`, `src-${tag}`);
      const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_evidence WHERE record_id=?").get(`rec-${tag}`) as { r: number }).r);
      expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_evidence", rowid }], SET_ASIDE_STEP_MAX)).toBe(3);
    }
    await closed();
    // 1.0.25 deletes the conversation th-gone: the thread is denied, its source row stays (memory_sources is never moved)
    as25(raw => raw.exec("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('thread','th-gone',1,1)"));
    if (path === "rebuilt") { backupAndRestore25(); rmSync(ASIDE, { force: true }); }
    const again = database();
    expect(existsSync(ASIDE)).toBe(true);
    const place = new DatabaseSync(ASIDE);
    let left: unknown[] = [];
    try { left = place.prepare("SELECT tbl, coalesce(json_extract(body,'$.record_id'), json_extract(body,'$.id')) AS rec FROM set_aside ORDER BY tbl").all().map(row => [row.tbl, row.rec]); } finally { place.close(); }
    expect(left).toEqual([["memory_evidence", "rec-kept"], ["memory_record_details", "rec-kept"], ["memory_records", "rec-kept"]]);
    expect(again.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'rec-gone')>0").get()).toEqual({ n: 0 });
  });
}

// ARB on 656f18dfc7 (Astra pass 4): a copy (settings.ts promote: a memory_derivations row, set aside with its child by rule 3) whose original
// 1.0.25 forgets (its forget tombstones the original only) must not come back with its details on return, on both open paths; a copy of a kept
// original does
for (const path of ["rebuilt", "in-place"] as const) {
  it(`W-STEPBACK25-SETASIDE-DENIED-COPY a set-aside copy whose original 1.0.25 forgot leaves with its derivation and details on return (${path})`, async () => {
    const db = database();
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-1','bot','bot-1','[]',0)");
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-2','bot','bot-2','[]',0)");
    for (const tag of ["gone", "kept"]) {
      const insert = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,?,'active',0,0)");
      insert.run(`orig-${tag}`, "scope-bot-1", `fixture copied claim ${tag}`, "tool-observation");
      insert.run(`copy-${tag}`, "scope-bot-2", `fixture copied claim ${tag}`, "owner-statement");
      db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(`orig-${tag}`, `copy-${tag}`);
      const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_derivations WHERE child_id=?").get(`copy-${tag}`) as { r: number }).r);
      expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_derivations", rowid }], SET_ASIDE_STEP_MAX)).toBe(3);
    }
    await closed();
    // 1.0.25 forgets the original orig-gone: one tombstone of the target (685e4130ed forget.ts:95), nothing reaches the copy in the place
    as25(raw => raw.exec("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-orig','record','orig-gone',NULL,NULL,1,'owner-forget',1)"));
    if (path === "rebuilt") { backupAndRestore25(); rmSync(ASIDE, { force: true }); }
    const again = database();
    expect(existsSync(ASIDE)).toBe(true);
    const place = new DatabaseSync(ASIDE);
    let left: unknown[] = [];
    try { left = place.prepare("SELECT tbl, coalesce(json_extract(body,'$.child_id'), json_extract(body,'$.record_id'), json_extract(body,'$.id')) AS rec FROM set_aside ORDER BY tbl").all().map(row => [row.tbl, row.rec]); } finally { place.close(); }
    expect(left).toEqual([["memory_derivations", "copy-kept"], ["memory_record_details", "copy-kept"], ["memory_records", "copy-kept"]]);
    expect(again.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'copy-gone')>0").get()).toEqual({ n: 0 });
  });
}

// Astra on 237a39221a: a duplicate on the bytes of a record (the Forget closure's arm S), set aside with its evidence, whose original 1.0.25
// forgets (its closure reads the live evidence only, so the duplicate gets no tombstone) must not come back with its details on return, on both
// open paths; a duplicate of a kept original does
for (const path of ["rebuilt", "in-place"] as const) {
  it(`W-STEPBACK25-SETASIDE-DENIED-DUPLICATE a set-aside duplicate on the bytes of an original 1.0.25 forgot leaves with its evidence and details on return (${path})`, async () => {
    const db = database();
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-1','bot','bot-1','[]',0)");
    for (const tag of ["gone", "kept"]) {
      db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,'conversation',?,'[]',0)").run(`scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,?,NULL,NULL,1,'h','message','owner','ok',NULL,'active')").run(`src-${tag}`, `scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,'h','{}',0)").run(`src-${tag}`);
      for (const rec of [`orig-${tag}`, `dup-${tag}`]) {
        db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,'scope-bot-1','fact',?,'tool-observation','active',0,0)").run(rec, `fixture duplicated claim ${tag}`);
        db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,1,0,5)").run(rec, `src-${tag}`);
      }
      const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_evidence WHERE record_id=?").get(`dup-${tag}`) as { r: number }).r);
      expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_evidence", rowid }], SET_ASIDE_STEP_MAX)).toBe(3);
    }
    await closed();
    // 1.0.25 forgets the original orig-gone: its tombstone; its closure finds no duplicate in the live table (the duplicate is in the place)
    as25(raw => raw.exec("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-orig','record','orig-gone',NULL,NULL,1,'owner-forget',1)"));
    if (path === "rebuilt") { backupAndRestore25(); rmSync(ASIDE, { force: true }); }
    const again = database();
    expect(existsSync(ASIDE)).toBe(true);
    const place = new DatabaseSync(ASIDE);
    let left: unknown[] = [];
    try { left = place.prepare("SELECT tbl, coalesce(json_extract(body,'$.record_id'), json_extract(body,'$.id')) AS rec FROM set_aside ORDER BY tbl").all().map(row => [row.tbl, row.rec]); } finally { place.close(); }
    expect(left).toEqual([["memory_evidence", "dup-kept"], ["memory_record_details", "dup-kept"], ["memory_records", "dup-kept"]]);
    expect(again.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'dup-gone')>0").get()).toEqual({ n: 0 });
  });
}

// OPUS-RV stepback25 on dc04e4383e: a set-aside copy whose live original 1.0.25 left refused by the reader without a record tombstone (its
// source forgotten, the original marked deleted, or the original row gone) must not come back with its details on return, on both open paths,
// as the live reader drops it (replay-lineage.ts derivationAncestryCurrentWork, index-reader.ts DIRECT_ANCESTRY); a copy of a kept original does
const LIVE_PARENT_GONE_25 = {
  "source-forgotten": "INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-src','source','src-orig-gone',NULL,NULL,1,'owner-forget',1)",
  "original-deleted": "UPDATE memory_records SET state='deleted' WHERE id='orig-gone'",
  "original-missing": "DELETE FROM memory_evidence WHERE record_id='orig-gone'; DELETE FROM memory_records WHERE id='orig-gone'",
} as const;
for (const [arm, as25Write] of Object.entries(LIVE_PARENT_GONE_25)) for (const path of ["rebuilt", "in-place"] as const) {
  it(`W-STEPBACK25-SETASIDE-DENIED-COPY-LIVE a set-aside copy whose live original the reader refuses after 1.0.25 (${arm}) leaves with its derivation and details on return (${path})`, async () => {
    const db = database();
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-1','bot','bot-1','[]',0)");
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-2','bot','bot-2','[]',0)");
    for (const tag of ["gone", "kept"]) {
      db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,'conversation',?,'[]',0)").run(`scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,?,NULL,NULL,1,'h','message','owner','ok',NULL,'active')").run(`src-orig-${tag}`, `scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,'h','{}',0)").run(`src-orig-${tag}`);
      const insert = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,?,'active',0,0)");
      insert.run(`orig-${tag}`, "scope-bot-1", `fixture copied claim ${tag}`, "tool-observation");
      insert.run(`copy-${tag}`, "scope-bot-2", `fixture copied claim ${tag}`, "owner-statement");
      db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,1,0,5)").run(`orig-${tag}`, `src-orig-${tag}`);
      db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(`orig-${tag}`, `copy-${tag}`);
      const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_derivations WHERE child_id=?").get(`copy-${tag}`) as { r: number }).r);
      expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_derivations", rowid }], SET_ASIDE_STEP_MAX)).toBe(3);
    }
    await closed();
    // 1.0.25 leaves the original orig-gone refused without a record tombstone: nothing reaches the copy in the place
    as25(raw => raw.exec(as25Write));
    expect(as25(raw => raw.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record'").get())).toEqual({ n: 0 });
    if (path === "rebuilt") { backupAndRestore25(); rmSync(ASIDE, { force: true }); }
    const again = database();
    expect(existsSync(ASIDE)).toBe(true);
    const place = new DatabaseSync(ASIDE);
    let left: unknown[] = [];
    try { left = place.prepare("SELECT tbl, coalesce(json_extract(body,'$.child_id'), json_extract(body,'$.record_id'), json_extract(body,'$.id')) AS rec FROM set_aside ORDER BY tbl").all().map(row => [row.tbl, row.rec]); } finally { place.close(); }
    expect(left).toEqual([["memory_derivations", "copy-kept"], ["memory_record_details", "copy-kept"], ["memory_records", "copy-kept"]]);
    expect(again.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'copy-gone')>0").get()).toEqual({ n: 0 });
  });
}

// Astra on 1e5103dbda: a set-aside copy of a live copy (A -> B -> C, C set aside) whose first original's source 1.0.25 forgot must leave too, as
// the live reader walks the whole chain (replay-lineage.ts derivationAncestryCurrentWork), on both open paths; the same chain of a kept original stays
for (const path of ["rebuilt", "in-place"] as const) {
  it(`W-STEPBACK25-SETASIDE-DENIED-COPY-CHAIN a set-aside copy of a live copy whose original's source 1.0.25 forgot leaves with its derivation and details on return (${path})`, async () => {
    const db = database();
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-1','bot','bot-1','[]',0)");
    db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-2','bot','bot-2','[]',0)");
    for (const tag of ["gone", "kept"]) {
      db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,'conversation',?,'[]',0)").run(`scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,?,NULL,NULL,1,'h','message','owner','ok',NULL,'active')").run(`src-orig-${tag}`, `scope-th-${tag}`, `th-${tag}`);
      db.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,'h','{}',0)").run(`src-orig-${tag}`);
      const insert = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,?,'active',0,0)");
      insert.run(`orig-${tag}`, "scope-bot-1", `fixture chained claim ${tag}`, "tool-observation");
      insert.run(`mid-${tag}`, "scope-bot-2", `fixture chained claim ${tag}`, "owner-statement");
      insert.run(`copy-${tag}`, "scope-bot-1", `fixture chained claim ${tag}`, "owner-statement");
      db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,1,0,5)").run(`orig-${tag}`, `src-orig-${tag}`);
      db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(`orig-${tag}`, `mid-${tag}`);
      db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(`mid-${tag}`, `copy-${tag}`);
      const rowid = Number((db.prepare("SELECT rowid AS r FROM memory_derivations WHERE child_id=?").get(`copy-${tag}`) as { r: number }).r);
      expect(setAsideRows(db, "fixture-hold", [{ tbl: "memory_derivations", rowid }], SET_ASIDE_STEP_MAX)).toBe(3);
    }
    await closed();
    // 1.0.25 forgets the source of orig-gone: a source tombstone, no record tombstone; the live mid-gone stays a row, nothing reaches the place
    as25(raw => raw.exec("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-src','source','src-orig-gone',NULL,NULL,1,'owner-forget',1)"));
    expect(as25(raw => raw.prepare("SELECT id, state FROM memory_records WHERE id IN ('orig-gone','mid-gone') ORDER BY id").all().map(row => [row.id, row.state]))).toEqual([["mid-gone", "active"], ["orig-gone", "active"]]);
    if (path === "rebuilt") { backupAndRestore25(); rmSync(ASIDE, { force: true }); }
    const again = database();
    expect(existsSync(ASIDE)).toBe(true);
    const place = new DatabaseSync(ASIDE);
    let left: unknown[] = [];
    try { left = place.prepare("SELECT tbl, coalesce(json_extract(body,'$.child_id'), json_extract(body,'$.record_id'), json_extract(body,'$.id')) AS rec FROM set_aside ORDER BY tbl").all().map(row => [row.tbl, row.rec]); } finally { place.close(); }
    expect(left).toEqual([["memory_derivations", "copy-kept"], ["memory_record_details", "copy-kept"], ["memory_records", "copy-kept"]]);
    expect(again.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE instr(name,'copy-gone')>0").get()).toEqual({ n: 0 });
  });
}

// MAIN q1026-stepback25 round 8 (OPUS fix-check 382e649cbd BLOCK installation-memory-downgrade.ts:467): a bot that saved a prompt block in a turn
// leaves image_prompt_block_saves (image-operations-schema.ts), which real 1.0.25 (685e4130ed) refuses at its backup. The step back drops it, and
// first applies every reply Forget to the versions it links (image-library-shown.ts M21), so nothing forgotten shows under 1.0.25 or after the return.
/** A bot turn that saves one prompt block and replies, written the way the save route writes it (index.ts, POST /api/internal/image-prompt-blocks). */
function savingTurn(threadId: string, n: number, name: string, text: string) {
  const db = database();
  appendMessage(threadId, { id: `o${n}`, role: "user", kind: "text", text: `fixture ask ${n}`, at: Date.now(), ...(n > 1 ? { parentId: `a${n - 1}` } : {}) });
  const turn = openTurnLineage(db, { threadId, turnId: `turn-${n}` });
  try {
    appendMessage(threadId, { id: `a${n}`, role: "bot", kind: "text", text: `fixture reply ${n}`, at: Date.now(), parentId: `o${n}` });
    const saved = savePromptBlock(db, { scope: "bot", botId: "lib", name, text, createdBy: "bot:lib" });
    recordPromptBlockSave(db, saved.id, recordTurnObject(db, threadId, imageLibraryRef("lib", "prompt-block", name)));
  } finally { closeTurnLineage(turn); }
  return `a${n}`;
}
function forgetReply(threadId: string, replyId: string) {
  commitRevoke(database(), { kind: "line", threadId, messageIds: [replyId], cause: "forget" });
  expect(drainRevokeMarker(database()).pending, "setup: the forget is done").toBe(false);
}
/** The bot's library as the list and get routes hand it out (index.ts: shownPromptBlocks over listPromptBlocksForBot / getPromptBlock). */
const library = () => shownPromptBlocks(database(), "lib", listPromptBlocksForBot(database(), "lib")).filter(block => block.scope === "bot").map(block => block.name).sort();
const gets = (name: string) => { try { return shownPromptBlocks(database(), "lib", [getPromptBlock(database(), { kind: "bot", botId: "lib" }, name)]).length === 1; } catch { return false; } };
/** 1.0.25's list of the bot's blocks (685e4130ed image-library.ts: the latest version of each live name; it has no save key to hide by). */
const library25 = () => as25(db => (db.prepare("SELECT DISTINCT name FROM image_prompt_blocks WHERE scope='bot' AND bot_id='lib' AND deleted_at IS NULL ORDER BY name").all() as Array<{ name: string }>).map(row => row.name));
function seedLibrary() {
  savePromptBlock(database(), { scope: "workspace", botId: "", name: "house-style", text: "fixture workspace words", createdBy: "owner" });
  const kept = savingTurn("T-img", 1, "kept-look", "fixture kept block words");
  const secret = savingTurn("T-img", 2, "secret-look", "fixture forgotten block words");
  expect(library(), "setup: both blocks are the bot's").toEqual(["kept-look", "secret-look"]);
  forgetReply("T-img", secret);
  expect(library(), "setup: 1.0.26 hides the version the forgotten reply's turn saved").toEqual(["kept-look"]);
  return { kept };
}

// RED on 382e649cbd: the step back left image_prompt_block_saves.
it("W-STEPBACK25-IMAGE-SAVES with prompt block saves present the --to 15 step back leaves nothing 1.0.25 refuses", async () => {
  seed(); seedLibrary(); await closed();
  expect(as25(db => mainObjects(db)).includes("image_prompt_block_saves"), "setup: a turn saved a block").toBe(true);
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true, memoryFormat: { from: 16, to: 15 } });
  expect(as25(db => mainObjects(db)).filter(name => ["image_prompt_block_saves", "project_forget_clock", "send_attempts_open", ...REFUSED_BY_25].includes(name)), "W-STEPBACK25-IMAGE-SAVES").toEqual([]);
});

// A reply forgotten before the step back keeps its saved version hidden under 1.0.25, through 1.0.25's backup and restore, and after the
// return; a reply forgotten after the return still hides the version its turn saved (the save keys come back). RED on 382e649cbd at the
// 1.0.25 list (nothing hid the version there).
it("W-STEPBACK25-IMAGE-FORGET a reply forgotten before the step back stays hidden in the image library under 1.0.25 and after the return", async () => {
  seed(); const { kept } = seedLibrary(); await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true });
  const under25 = library25();
  backupAndRestore25();
  const back = { list: library(), secret: gets("secret-look"), kept: gets("kept-look") };
  forgetReply("T-img", kept);
  expect({ under25, back, afterLaterForget: library() }, "W-STEPBACK25-IMAGE-FORGET")
    .toEqual({ under25: ["kept-look"], back: { list: ["kept-look"], secret: false, kept: true }, afterLaterForget: [] });
});

// Astra e194809e93 High (image-library-shown.ts:57): after the return the save keys come back only when the library is first opened. A reply
// forgotten before that, then a second step back, still hides the version its turn saved. RED on e194809e93 at the 1.0.25 list.
it("W-STEPBACK25-IMAGE-SECOND a reply forgotten after the return, before the library opens, stays hidden through a second step back", async () => {
  seed(); const { kept } = seedLibrary(); await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true });
  // back on 1.0.26: the owner forgets the kept block's reply before anything opens the image library, then steps back again
  forgetReply("T-img", kept);
  await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true });
  expect(library25(), "W-STEPBACK25-IMAGE-SECOND").toEqual([]);
});

// q1026-gg2 (downgrade-102-schema :143/:239): the full step back opens the image library again only on a file that holds it, so a file that
// never opened it gets none of its tables. On a file that holds it the reopen stays: the keys an earlier --to 15 step back kept go back first,
// so a reply forgotten after the return, before the library opens, still hides its version on the full step back (--to 13 and older).
it("W-STEPBACK25-IMAGE-SECOND-FULL a reply forgotten after the return, before the library opens, stays hidden through a full step back", async () => {
  const { kept } = seedLibrary(); await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true });
  forgetReply("T-img", kept);
  await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "13"])).toMatchObject({ ok: true });
  expect(library25(), "W-STEPBACK25-IMAGE-SECOND-FULL").toEqual([]);
});

// Astra + Opus 1c9f831553 High: 1.0.25's restore into a new folder carries messages.db and its own files, never a file of this build (the
// real 685e4130ed run left image-prompt-block-saves.json behind), so the save keys travel as rows of messages.db. RED on 1c9f831553 at the
// later Forget (the keys were in the file left behind, and the block stayed shown).
it("W-STEPBACK25-IMAGE-NEWFOLDER after a 1.0.25 restore into a new folder a reply forgotten after the return still hides its block", async () => {
  seed(); const { kept } = seedLibrary(); await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).toMatchObject({ ok: true });
  backupAndRestore25();
  // the new folder holds messages.db alone: every file this build wrote beside it stays in the old folder
  for (const name of readdirSync(DATA_DIR)) if (name !== "messages.db") rmSync(join(DATA_DIR, name), { recursive: true, force: true });
  const back = library();
  forgetReply("T-img", kept);
  expect({ back, afterLaterForget: library() }, "W-STEPBACK25-IMAGE-NEWFOLDER").toEqual({ back: ["kept-look"], afterLaterForget: [] });
});

// OPUS q1026-stepback25 1c9f831553 H2 (round 10): the full downgrade (--to 13 and older, installation-memory-downgrade.ts) drops
// image_prompt_block_saves too, after the Forget stores leave. A reply forgotten before it keeps its saved version hidden in the build stepped
// back to, and the save keys stay as rows for the next upgrade. RED on 382e649cbd at the older build's list (the drop hid nothing, kept no key).
it("W-STEPBACK25-IMAGE-FULL a reply forgotten before the full downgrade keeps its saved version hidden in the older build, and the keys stay", async () => {
  seedLibrary();
  const saves = (database().prepare("SELECT block_id FROM image_prompt_block_saves ORDER BY block_id").all() as Array<{ block_id: string }>).map(row => row.block_id);
  await closed();
  expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "13"])).toMatchObject({ ok: true });
  const keys = as25(db => (db.prepare("SELECT json_extract(substr(name,30),'$[0]') AS id FROM transcript_index_state WHERE name LIKE 'image_prompt_block_save_1026:%' ORDER BY 1").all() as Array<{ id: string }>).map(row => row.id));
  expect({ older: library25(), table: as25(db => mainObjects(db)).includes("image_prompt_block_saves"), keys }, "W-STEPBACK25-IMAGE-FULL")
    .toEqual({ older: ["kept-look"], table: false, keys: saves });
});

// MAIN-RULING :34079 (q1026-stepback25 round 9, ledger H100m): the packaged app runs this step back from Help > "Prepare to reinstall Murage
// 1.0.25…". Entry point: electron/main.mjs's own Help menu source and prepareForPreviousVersion, its own runDesktopRecovery argv, the real
// runner (electron/installation-recovery-runner.mjs), the real worker process (scripts/installation-recovery-worker.ts, which applies
// electron/installation-recovery-protocol.mjs) and the real recovery command, the harness of memcore-step-back-desktop-1025.test.ts.
// Stubbed: Electron's dialog, app, Menu and utilityProcess (a node child stands in for the utility process).
const { runInstallationRecoveryWorker } = await import(new URL("../electron/installation-recovery-runner.mjs", import.meta.url).href) as { runInstallationRecoveryWorker: (options: Record<string, unknown>) => Promise<Record<string, unknown>> };
const { createServerChildLifecycle } = await import(new URL("../electron/server-child-lifecycle.mjs", import.meta.url).href) as { createServerChildLifecycle: unknown };
const { voiceFinishingDialog } = await import(new URL("../electron/prepare-voice-finishing.mjs", import.meta.url).href) as { voiceFinishingDialog: (failure: unknown, language: string) => unknown };
const { helpStepBacks, previousRelease, stepBackTarget } = await import(new URL("../electron/previous-release.mjs", import.meta.url).href) as Record<string, (version?: string) => unknown>;
const mainSource = readFileSync(fileURLToPath(new URL("../electron/main.mjs", import.meta.url)), "utf8");
const WORKER = fileURLToPath(new URL("../scripts/installation-recovery-worker.ts", import.meta.url));
const between = (start: string, end: string) => {
  const at = mainSource.indexOf(start); expect(at).toBeGreaterThan(-1);
  const to = mainSource.indexOf(end, at); expect(to).toBeGreaterThan(at);
  return mainSource.slice(at, to);
};
const desktopArgs = new Function("operation", "parameters", "dataDirectory", "ageTool", `${between('  const args = operation === "backup-encrypted"', "\n  if (!args ||")}\nreturn args;`) as (operation: string, parameters: Record<string, unknown>, dataDirectory: string, ageTool: null) => string[];
const prepareSource = between("/** Help menu: prepare the previous release", "// The renderer reports the ready notice");
const menuSource = between("  if (app.isPackaged) {\n    const stepBackItems", "\n  }\n") + "\n  }";
type Box = { title?: string; message: string; detail: string };
/** One run of the worker the way runDesktopRecovery forks it. */
const runWorker = (args: string[], entry = WORKER) => runInstallationRecoveryWorker({ fork: (file: string, argv: string[], options: Record<string, unknown>) => spawn(process.execPath, [file, ...argv], options),
  entry, args, env: { ...process.env }, track: createServerChildLifecycle, timeoutMs: 60_000 });
function desktop(data: string) {
  const calls: Array<{ args: string[]; summary?: Record<string, unknown>; error?: string }> = [], boxes: Box[] = [];
  let quits = 0;
  const scope = {
    app: { isPackaged: true, quit: () => { quits++; } },
    dialog: { showMessageBox: async (...args: unknown[]) => { boxes.push(args.at(-1) as Box); return { response: 0 }; } },
    mainWindow: undefined, desktopDataOwner: {}, desktopDataDir: data,
    desktopStepUpLanguage: () => "en", systemLanguage: () => "en", fs, path, ownedDesktopDataDir: () => data,
    downgradeWorkPendingMessage: () => "work pending", voiceFinishingDialog, stepBackTarget, noteShutdownCause: () => {},
    runDesktopRecovery: async (operation: string, parameters: Record<string, unknown>) => {
      const call: { args: string[]; summary?: Record<string, unknown>; error?: string } = { args: desktopArgs(operation, parameters, data, null) }; calls.push(call);
      try { call.summary = await runWorker(call.args); return call.summary; } catch (error) { call.error = (error as { code?: string }).code; throw error; }
    },
  };
  const prepare = new Function("scope", `let {app,dialog,mainWindow,desktopDataOwner,desktopDataDir,desktopStepUpLanguage,systemLanguage,fs,path,ownedDesktopDataDir,downgradeWorkPendingMessage,voiceFinishingDialog,stepBackTarget,noteShutdownCause,runDesktopRecovery}=scope;
let desktopRecoveryMode=false,desktopShutdownStarted=false;
${prepareSource}
return prepareForPreviousVersion;`)(scope) as (version?: string) => Promise<void>;
  // the Help menu as main.mjs builds it; a click runs prepare as the item's own click does
  const items: Array<{ label: string; click: () => void }> = [], runs: Array<Promise<void>> = [];
  const helpItem = { role: "help", submenu: { append: (item: { label: string; click: () => void }) => { items.push(item); } } };
  new Function("app", "Menu", "MenuItem", "prepareForPreviousVersion", "helpStepBacks", menuSource)({ isPackaged: true, getVersion: () => "1.0.26" }, { getApplicationMenu: () => ({ items: [helpItem] }), setApplicationMenu: () => {} },
    class { constructor(item: object) { Object.assign(this, item); } }, (version?: string) => { const run = prepare(version); runs.push(run); return run; }, helpStepBacks);
  return { prepare, items, runs, calls, boxes, quits: () => quits };
}
const format = () => as25(db => Number(db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()?.v));
const STOPPED_LINE = "The step back may have done part of its work. Open this version of Murage again and prepare again before installing 1.0.25.";

// RED on facafa59c9: Help has no 1.0.25 item (and "15" maps to --to 13 at both main.mjs sites).
it("W-STEPBACK25-DESKTOP-READY Help > Prepare to reinstall Murage 1.0.25 runs memory-downgrade --to 15 on the real worker to the Ready dialog", async () => {
  seed(); seedLibrary(); await closed();
  const d = desktop(DATA_DIR);
  const first = d.items[0];
  if (first?.label === "Prepare to reinstall Murage 1.0.25…") { first.click(); await Promise.all(d.runs); }
  const confirm = d.boxes[0], last = d.boxes.at(-1);
  expect({ first: first?.label, argv: d.calls[0]?.args.slice(3), answer: d.calls[0]?.summary?.memoryFormat ?? d.calls[0]?.error, format: format(), confirm: confirm?.title, final: last?.message, done: last?.detail, under25: library25(), quits: d.quits() },
    "W-STEPBACK25-DESKTOP-READY").toEqual({ first: "Prepare to reinstall Murage 1.0.25…", argv: ["--to", "15"], answer: { from: 16, to: 15 }, format: 15, confirm: "Prepare to reinstall Murage 1.0.25",
    final: "Ready for Murage 1.0.25.", done: "Install it now; your chats and memories are kept.", under25: ["kept-look"], quits: 1 });
  expect(confirm?.detail).toContain("A saved prompt block that came from a reply you forgot leaves the image library.");
  expect(d.items.map(item => item.label)).toEqual(["Prepare to reinstall Murage 1.0.25…", "Prepare to reinstall Murage 1.0.24…", "Prepare to reinstall Murage 1.0.18…", "Prepare to reinstall Murage 1.0.2…"]);
}, 120_000);

/** The Settings row as React draws it in a page of its own, over the given desktop bridge; the answer presses its one button. */
async function settingsPrepareButton(updater: { preparePreviousVersion: () => Promise<unknown> }) {
  const { JSDOM } = await import("jsdom" as string) as { JSDOM: new (html: string) => { window: any } }; // the server program is compiled without the DOM types
  const page = new JSDOM("<!doctype html><div id='root'></div>").window;
  vi.stubGlobal("window", Object.assign(page, { muragebox: { updater } })); vi.stubGlobal("document", page.document); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { PreviousVersionRow } = await import(/* @vite-ignore */ "../src/components/PreviousVersionRow.tsx" as string) as { PreviousVersionRow: () => null };
  const root = createRoot(page.document.getElementById("root"));
  await act(async () => root.render(createElement(PreviousVersionRow)));
  const buttons = [...page.document.querySelectorAll("button")] as Array<{ textContent: string; click: () => void }>;
  expect(buttons.map(button => button.textContent)).toEqual(["Prepare"]);
  return async () => { await act(async () => { buttons[0].click(); }); await act(async () => root.unmount()); vi.unstubAllGlobals(); page.close(); };
}
// MAIN-RULING r261 (3): Settings > About & help > "Go back to the previous version" > Prepare. Entry point: the row's own button
// (PreviousVersionRow.tsx), electron/preload.cjs's own bridge line, main.mjs's own "update:prepare-previous-version" handler, then the same
// prepare, runner, worker and command as above. Stubbed besides: ipcRenderer and ipcMain (one channel map), and the sender gate around ipcMain.
// RED on 4736c03d47: the handler named no version, so the button asked for 1.0.18 (--to 13).
async function pressSettingsPrepare(d: ReturnType<typeof desktop>, version = "1.0.26") {
  const runs: Array<Promise<void>> = [], answers: unknown[] = [];
  const channels = new Map<string, (event: object, ...args: unknown[]) => unknown>();
  const prepare = (...args: [string?]) => { const run = d.prepare(...args); runs.push(run); return run; };
  new Function("ipcMain", "app", "prepareForPreviousVersion", "previousRelease", `let desktopRecoveryMode=false,desktopShutdownStarted=false;\n${between('ipcMain.handle("update:prepare-previous-version"', "\nlet recoveryAttempt = null;")}`)(
    { handle: (name: string, handler: (event: object, ...args: unknown[]) => unknown) => channels.set(name, handler) }, { isPackaged: true, getVersion: () => version }, prepare, previousRelease);
  const preload = readFileSync(fileURLToPath(new URL("../electron/preload.cjs", import.meta.url)), "utf8");
  const bridgeLine = preload.split("\n").find(line => line.trim().startsWith("preparePreviousVersion:"));
  const updater = new Function("ipcRenderer", `return {${bridgeLine}};`)({ invoke: async (name: string, ...args: unknown[]) => channels.get(name)!({}, ...args) }) as { preparePreviousVersion: () => Promise<unknown> };
  await (await settingsPrepareButton({ preparePreviousVersion: async () => { const answer = await updater.preparePreviousVersion(); answers.push(answer); return answer; } }))();
  await Promise.all(runs);
  return { answers, confirm: d.boxes[0]?.message, argv: d.calls.map(call => call.args.slice(3)), format: format(), final: d.boxes.at(-1)?.message, quits: d.quits() };
}
const SETTINGS_READY = { answers: [{ started: true }], confirm: "Prepare to reinstall Murage 1.0.25?", argv: [["--to", "15"]], format: 15, final: "Ready for Murage 1.0.25.", quits: 1 };
// cl-1027-stepback26: the same press in 1.0.27, and in a version whose previous release has no step back.
it.each([["1.0.27", "1.0.26"], ["1.0.29", "1.0.28"]])("W-PREVVERSION-SETTINGS at %s the Settings button prepares for %s on the real worker and every row of the database stays", async (version, target) => {
  seed(); seedLibrary(); await closed();
  const file = join(DATA_DIR, "messages.db"), was = readFileSync(file);
  const seen = await pressSettingsPrepare(desktop(DATA_DIR), version);
  expect(readFileSync(file).equals(was)).toBe(true);
  expect(seen).toEqual({ answers: [{ started: true }], confirm: `Prepare to reinstall Murage ${target}?`, argv: [["--to", "16"]], format: 16, final: `Ready for Murage ${target}.`, quits: 1 });
}, 120_000);
it("W-PREVVERSION-SETTINGS-UNKNOWN a version whose previous release has no step back: one plain refusal, nothing runs, the data stays as it is", async () => {
  seed(); seedLibrary(); await closed();
  const file = join(DATA_DIR, "messages.db"), was = readFileSync(file);
  const seen = await pressSettingsPrepare(desktop(DATA_DIR), "1.0.24");
  expect({ argv: seen.argv, only: seen.confirm, final: seen.final, quits: seen.quits, format: seen.format }).toEqual({ argv: [], only: "Murage can't go back to 1.0.23.", final: "Murage can't go back to 1.0.23.", quits: 0, format: 16 });
  expect(readFileSync(file).equals(was)).toBe(true);
}, 120_000);
it("W-PREVVERSION-SETTINGS the Settings button prepares for 1.0.25 on the real worker to the Ready dialog", async () => {
  seed(); seedLibrary(); await closed();
  const seen = await pressSettingsPrepare(desktop(DATA_DIR));
  expect({ ...seen, under25: library25() }, "W-PREVVERSION-SETTINGS").toEqual({ ...SETTINGS_READY, under25: ["kept-look"] });
}, 120_000);

// The refusal a 1.0.18 step gives a folder with conversation summaries names Help > Prepare to reinstall Murage 1.0.24, a menu Windows and
// Linux keep hidden. 1.0.25 reads those summaries, so the button goes through with them and names no menu.
// RED on 4736c03d47: helpMenu true, "Murage can't go back to 1.0.18."
it("W-PREVVERSION-SETTINGS-SUMMARIES the Settings button goes through with conversation summaries kept and sends nobody to the Help menu", async () => {
  database(); await closed();
  as25(db => db.exec("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id) VALUES('fixture-family','fixture-scope','fixture-thread')"));
  const d = desktop(DATA_DIR), seen = await pressSettingsPrepare(d);
  expect({ ...seen, summaries: as25(db => db.prepare("SELECT family_id AS id FROM memory_checkpoint_heads").all().map(row => row.id)), helpMenu: d.boxes.some(box => /Help >/.test(box.detail)) },
    "W-PREVVERSION-SETTINGS-SUMMARIES").toEqual({ ...SETTINGS_READY, summaries: ["fixture-family"], helpMenu: false });
}, 120_000);

// MAIN-RULING 2026-12-23T15:27:49Z (3)(a). RED on 244bdec6c1 (and through the 1.0.25 Help item on 4736c03d47): the step back went through to
// "Ready" while 1.0.26 still held the bot for words left in its notebook, and 1.0.25 ignores the rows that hold it.
const OPEN_FORGETS: Array<[what: string, open: (db: DatabaseSync) => void, end: (db: DatabaseSync) => void]> = [
  ["a words forget owed for one bot", db => { putOwed(db, "bot-1", "fixture-owed", 4); }, db => { deleteOwed(db, "bot_id='bot-1'"); }],
  ["a forget owed for every bot", db => { putOwed(db, "*", "fixture-owed", 4); }, db => { deleteOwed(db, "bot_id='*'"); }],
];
for (const [what, open, end] of OPEN_FORGETS) it(`W-PREVVERSION-FORGET-OPEN ${what} refuses the Settings step back before any change, and it goes through once finished`, async () => {
  seed(); open(database()); await closed();
  const state = () => as25(db => ({ objects: mainObjects(db).sort(), format: format(), rows: db.prepare("SELECT * FROM transcript_index_state ORDER BY name").all() }));
  const before = state(), d = desktop(DATA_DIR), seen = await pressSettingsPrepare(d), after = state(), cut = existsSync(join(DATA_DIR, "project-forget-cut.json"));
  end(database()); await closed();
  const again = await pressSettingsPrepare(desktop(DATA_DIR));
  expect({ code: d.calls[0]?.error, argv: seen.argv, after, cut, message: seen.final, detail: d.boxes.at(-1)?.detail, quits: seen.quits, again },
    "W-PREVVERSION-FORGET-OPEN").toEqual({ code: "MEMORY_FORGET_UNFINISHED", argv: [["--to", "15"]], after: before, cut: false, message: "Murage will be ready for 1.0.25 once this is done.",
    detail: "Your chats and memories are as they were. A forget is not finished yet. Open this version of Murage again so it finishes, then try again. If Settings > Memory shows Try again, choose it.", quits: 1, again: SETTINGS_READY });
}, 120_000);
// MAIN-RULING r306 (2): a kept owner turn's notebook pass (its rows K) as a kill leaves it. RED on 4736c03d47: the 1.0.25 step back went through
// with the forgotten words still in the bot's notebook, which 1.0.25 sends to the model. RED on 6b294369d1: refused for good, because every
// start keeps these rows (forget-one.ts R4). The pass itself runs at the step back; its rows go once the step back went through, never before.
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
function openNotebookPass() {
  const home = join(DATA_DIR, "workspaces", "bot-1"), general = join(DATA_DIR, "workspaces", "bot-1.general");
  const files = [join(home, "MEMORY.md"), join(home, "memory", "shelf.md"), join(general, "GENERAL.md")];
  mkdirSync(join(home, "memory"), { recursive: true }); mkdirSync(join(general, "memory"), { recursive: true });
  for (const target of files) writeFileSync(target, "Unrelated line.\nNative Quagga line.\nThe umber gasket note.\n");
  writeFileSync(files[0], `${readFileSync(files[0], "utf8")}My Quagga line.\n`);
  const db = database();
  putKept(db, { bot: "bot-1", pass: "pass-words", digest: sha("quagga"), units: 6, kind: 0, seq: 1 });
  putKept(db, { bot: "bot-1", pass: "pass-phrase", digest: sha("umber gasket"), units: 12, kind: 1, seq: 2 });
  // the owner typed this line in the editor after both Forgets
  putKept(db, { bot: "bot-1", pass: "", digest: `${sha("workspaces/bot-1/MEMORY.md")}:${sha("My Quagga line.")}`, units: 0, kind: 3, seq: 3 });
  return { files, topics: join(home, "memory"), rows: () => as25(plain => (plain.prepare("SELECT name FROM transcript_index_state WHERE name LIKE 'forget_kept_1026:%'").all()).length) };
}
const SWEPT = ["Unrelated line.\nMy Quagga line.\n", "Unrelated line.\n", "Unrelated line.\n"];
it("W-PREVVERSION-PASS an open notebook pass runs at the 1.0.25 step back: the forgotten lines leave every notebook file, the owner's later line stays, and it goes through", async () => {
  seed(); const open = openNotebookPass(); await closed();
  const d = desktop(DATA_DIR);
  await d.prepare("1.0.25");
  expect({ files: open.files.map(target => readFileSync(target, "utf8")), rows: open.rows(), error: d.calls[0]?.error, format: format(), final: d.boxes.at(-1)?.message, quits: d.quits() },
    "W-PREVVERSION-PASS").toEqual({ files: SWEPT, rows: 0, error: undefined, format: 15, final: "Ready for Murage 1.0.25.", quits: 1 });
}, 120_000);
it("W-PREVVERSION-PASS-UNREADABLE a notebook pass that cannot finish refuses the 1.0.25 step back; once the notebook is readable it goes through", async () => {
  seed(); const open = openNotebookPass(); await closed();
  const aside = join(DATA_DIR, "topics-aside");
  fs.renameSync(open.topics, aside); writeFileSync(open.topics, "not a folder");
  const d = desktop(DATA_DIR);
  await d.prepare("1.0.25");
  const refused = { code: d.calls[0]?.error, untouched: /Native Quagga/.test(readFileSync(open.files[0]!, "utf8")), rows: open.rows(), format: format(), message: d.boxes.at(-1)?.message, tryAgain: d.boxes.at(-1)?.detail.includes("A forget is not finished yet. Open this version of Murage again so it finishes, then try again.") };
  rmSync(open.topics); fs.renameSync(aside, open.topics);
  const again = desktop(DATA_DIR);
  await again.prepare("1.0.25");
  expect({ refused, files: open.files.map(target => readFileSync(target, "utf8")), again: again.boxes.at(-1)?.message, format: format() },
    "W-PREVVERSION-PASS-UNREADABLE").toEqual({ refused: { code: "MEMORY_FORGET_UNFINISHED", untouched: true, rows: 3, format: 16, message: "Murage will be ready for 1.0.25 once this is done.", tryAgain: true }, files: SWEPT, again: "Ready for Murage 1.0.25.", format: 15 });
}, 120_000);
/** Two bots' notebooks that hold the line of a Settings Forget cut off before its notebook pass (its mark, settings.ts forgetInNotebooks). */
function cutOffForget(scoped = true) {
  const files = ["bot-1", "bot-2"].map(bot => join(DATA_DIR, "workspaces", bot, "MEMORY.md"));
  for (const target of files) { mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, "Unrelated line.\nThe shed code is juniper.\n"); }
  database().prepare("INSERT INTO memory_tombstones VALUES('cut-off','import','cut-off',NULL,?,1,'notebook-pending',1)").run(forgottenLineKeys("The shed code is juniper.")[0]!);
  if (scoped) {
    // Each case replaces the entire data folder. Observe the same new workspaces root the recovery process will see.
    resetDataRootsForTest();
    markNotebooks(database(), ["bot-1", "bot-2"], forgottenLineKeys("The shed code is juniper."), 1);
    expect(notebookPasses(database()).flatMap(pass => pass.files).sort()).toEqual(files.map(file => notebookFileId(file)).sort());
  }
  return { files, texts: () => files.map(target => readFileSync(target, "utf8")), mark: () => as25(db => db.prepare("SELECT reason FROM memory_tombstones WHERE id='cut-off'").get()?.reason) };
}
const HELD_LINE = "Unrelated line.\nThe shed code is juniper.\n", CLEANED = "Unrelated line.\n";
for (const release of ["1.0.26", "1.0.25"]) it(`W-NOTEBOOK-UNREACHABLE one notebook that cannot be reached stops the ${release} step back before any notebook changes, with the reason`, async () => {
  seed(); const open = cutOffForget(); await closed();
  rmSync(open.files[1]!); mkdirSync(open.files[1]!);
  const d = desktop(DATA_DIR);
  await d.prepare(release);
  expect({ code: d.calls[0]?.error, first: readFileSync(open.files[0]!, "utf8"), mark: open.mark(), format: format(), detail: d.boxes.at(-1)?.detail }, "W-NOTEBOOK-UNREACHABLE")
    .toEqual({ code: "MEMORY_FORGET_UNFINISHED", first: HELD_LINE, mark: "notebook-pending", format: 16, detail: "Your chats and memories are as they were. A forget is not finished yet. Open this version of Murage again so it finishes, then try again. If Settings > Memory shows Try again, choose it. Murage could not open a bot's notebook. If your workspaces folder is on another disk, connect that disk first." });
}, 120_000);
const CLEANED_LINE = "Your chats stay. Lines you asked Murage to forget may already have left some bots' notebooks.";
for (const release of ["1.0.26", "1.0.25", "1.0.18"]) it.skipIf(process.platform === "win32")(`W-NOTEBOOK-PART a ${release} step back that stops after it cleaned one notebook does not say that nothing changed`, async () => {
  // the 1.0.18 step refuses a folder with more than its own data, so that row has the Forget alone
  if (release !== "1.0.18") seed();
  const open = cutOffForget(); await closed();
  fs.chmodSync(path.dirname(open.files[1]!), 0o500);
  const d = desktop(DATA_DIR);
  try { await d.prepare(release); } finally { fs.chmodSync(path.dirname(open.files[1]!), 0o700); }
  const detail = d.boxes.at(-1)!.detail;
  expect({ code: d.calls[0]?.error, texts: open.texts(), mark: open.mark(), says: detail.startsWith(`${CLEANED_LINE} A forget is not finished yet.`), claims: /as they were|nothing was changed/i.test(detail) }, `W-NOTEBOOK-PART ${detail}`)
    .toEqual({ code: "MEMORY_FORGET_UNFINISHED", texts: [CLEANED, HELD_LINE], mark: "notebook-pending", says: true, claims: false });
}, 120_000);
it("W-NOTEBOOK-LATER a 1.0.26 step back that stops for another reason after the notebooks were cleaned does not say that nothing changed", async () => {
  seed(); const open = cutOffForget(); await closed();
  as25(db => db.exec("CREATE TRIGGER fixture_stop BEFORE UPDATE ON memory_tombstones BEGIN SELECT RAISE(ABORT,'fixture'); END"));
  const d = desktop(DATA_DIR);
  await d.prepare("1.0.26");
  const detail = d.boxes.at(-1)!.detail;
  expect({ code: d.calls[0]?.error, texts: open.texts(), mark: open.mark(), says: detail.startsWith(CLEANED_LINE), claims: /as they were|nothing was changed/i.test(detail) }, `W-NOTEBOOK-LATER ${detail}`)
    .toEqual({ code: "ERR_SQLITE_ERROR", texts: [CLEANED, CLEANED], mark: "notebook-pending", says: true, claims: false });
}, 120_000);
// the app's own recovery process: this one keeps the folder model of an earlier test, which would refuse the notebook pass for another reason
const to14 = () => runWorker(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "14"]).then(() => "went through", (error: { code?: string }) => error.code ?? "stopped");
it("step back leaves an older request for the owner to review", async () => {
  seed(); const open = cutOffForget(false); await closed();
  const d = desktop(DATA_DIR);
  await d.prepare("1.0.26");
  expect([d.calls[0]?.error, open.texts(), open.mark()]).toEqual(["MEMORY_FORGET_UNFINISHED", [HELD_LINE, HELD_LINE], "notebook-pending"]);
}, 120_000);

it("step back waits for an outstanding core notebook", async () => {
  seed(); await closed();
  const core = new DatabaseSync(memcoreFile(DATA_DIR));
  try { core.exec("CREATE TABLE forgotten_ids(kind TEXT,id TEXT); INSERT INTO forgotten_ids VALUES('notebook','{}')"); }
  finally { core.close(); }
  expect([await to14(), format()]).toEqual(["MEMORY_FORGET_UNFINISHED", 16]);
}, 120_000);

// RED on 62c437c3d2: the rows were deleted with the format step, before the core step stopped (Astra), so the 1.0.26 the owner stays on had lost
// its pass. The core step stops here on a damaged core file (a table without its column), which nothing before it reads.
it("W-PREVVERSION-PASS-TO14 a 1.0.24 step back that its core step stops keeps the rows of the notebook pass; once it goes through they are gone", async () => {
  seed(); const open = openNotebookPass(); await closed();
  const core = new DatabaseSync(memcoreFile(DATA_DIR)); core.exec("CREATE TABLE legacy_purged(damaged)"); core.close();
  const stopped = await to14(), kept = open.rows(), at = format();
  rmSync(memcoreFile(DATA_DIR), { force: true });
  const again = await to14();
  expect({ stopped, at, kept, files: open.files.map(target => readFileSync(target, "utf8")), again, rows: open.rows() }, "W-PREVVERSION-PASS-TO14")
    .toEqual({ stopped: "ERR_SQLITE_ERROR", at: 15, kept: 3, files: SWEPT, again: "went through", rows: 0 });
}, 120_000);
// q1026-extb :47308 (MAIN r711). RED on 4736c03d47: "Nothing was changed", but the file was at format 15 with the project Forget clock dropped,
// which 1.0.24 opens, old records of the forgotten note included.
it("W-PREVVERSION-OWED-TO14 a 1.0.24 step back with a forget's log row still owed refuses before any change", async () => {
  seed(); const open = openNotebookPass(); putOwed(database(), "", "", 0); await closed();
  writeFileSync(memcoreFile(DATA_DIR), ""); // an empty file is a valid, empty database
  const state = () => ({ ...as25(db => ({ objects: mainObjects(db).sort(), rows: db.prepare("SELECT * FROM transcript_index_state ORDER BY name").all() })), format: format(), files: open.files.map(target => readFileSync(target, "utf8")) });
  const before = state(), refused = await to14();
  expect({ refused, after: state() }, "W-PREVVERSION-OWED-TO14").toEqual({ refused: "MEMORY_FORGET_UNFINISHED", after: before });
}, 120_000);
it("W-PREVVERSION-FORGET-LOG the rows of a forget that hold no bot do not stop the step back", async () => {
  seed(); putOwed(database(), "", "", 0); putOwed(database(), "", "rescue-copy", 0); await closed();
  expect(await pressSettingsPrepare(desktop(DATA_DIR)), "W-PREVVERSION-FORGET-LOG").toEqual(SETTINGS_READY);
}, 120_000);

// Same ruling (b), (c). RED on 244bdec6c1: the retry was still admitted after the return, and the mark and the copy were still there.
it("W-PREVVERSION-STAMP an automatic retry from before the step back is not admitted after the return, and the index mark and project copy are gone", async () => {
  seed();
  const stamp = readForgetStampForPage(database())!, admittedBefore = admitAutoRetry(stamp, () => database());
  admittedBefore?.();
  await closed();
  const mark = join(DATA_DIR, INDEX_PASS_MARK), copy = projectUpdateCopyDir(DATA_DIR);
  writeFileSync(mark, ""); mkdirSync(copy, { recursive: true }); writeFileSync(join(copy, "groups.json"), "[]");
  const seen = await pressSettingsPrepare(desktop(DATA_DIR)), left = { mark: existsSync(mark), copy: existsSync(copy) };
  // a Forget under 1.0.25 touches no stamp; then this version opens the folder again
  as25(db => noteForgottenPhrases(db, "bot-1", ["Quagga"], 8));
  const db = database(), fresh = readForgetStampForPage(db)!, old = admitAutoRetry(stamp, () => db), now = admitAutoRetry(fresh, () => db);
  old?.(); now?.();
  expect({ ...seen, before: admittedBefore !== null, old: old !== null, fresh: now !== null, left }, "W-PREVVERSION-STAMP").toEqual({ ...SETTINGS_READY, before: true, old: false, fresh: true, left: { mark: false, copy: false } });
}, 120_000);

// RED on facafa59c9 at the real --to 15 answer: the worker's protocol refused it after the step back committed (RECOVERY_OPERATION_FAILED,
// file already at 15). A step back's answer is taken for its own release only: a 1.0.24 answer to a --to 15 ask, and the reverse, are refused.
it("W-STEPBACK25-DESKTOP-TARGET the runner takes the --to 15 answer for --to 15 only and refuses an answer for the other step back", async () => {
  seed(); await closed();
  let real: unknown; try { real = (await runWorker(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"])).memoryFormat; } catch (error) { real = (error as { code?: string }).code; }
  const scratch = mkdtempSync(join(tmpdir(), "stepback25-answer-"));
  try {
    const answer = (value: object) => { const file = join(scratch, `answer-${Math.random().toString(36).slice(2)}.mjs`); writeFileSync(file, `process.stdout.write(${JSON.stringify(JSON.stringify(value))});`); return file; };
    const as15 = { ok: true, operation: "memory-step-back", memoryFormat: { from: 16, to: 15 } };
    const as14 = { ok: true, operation: "memory-step-back", exported: { "bot-1": 1 }, purged: false, removed: true, excluded: 0, memoryFormat: { from: 16, to: 15 } };
    const ask = async (to: string, value: object) => { try { return Object.keys(await runWorker(["memory-downgrade", "--data-dir", DATA_DIR, "--to", to], answer(value))).sort().join(","); } catch (error) { return (error as { code?: string }).code; } };
    expect({ real, format: format(), fifteenTo15: await ask("15", as15), fourteenTo15: await ask("15", as14), fifteenTo14: await ask("14", as15), fourteenTo14: await ask("14", as14), newerTo15: await ask("15", { ...as15, memoryFormat: { from: 16, to: 16 } }) },
      "W-STEPBACK25-DESKTOP-TARGET").toEqual({ real: { from: 16, to: 15 }, format: 15, fifteenTo15: "memoryFormat,ok,operation", fourteenTo15: "INVALID_RECOVERY_RESULT", fifteenTo14: "INVALID_RECOVERY_RESULT",
      fourteenTo14: "excluded,exported,ok,operation,purged,removed", newerTo15: "INVALID_RECOVERY_RESULT" });
  } finally { removeTempDirSync(scratch); }
}, 120_000);

// RED on facafa59c9: the dialog said the chats and memories were as they were. Here the step back stops after its first write (the saved
// Forget cut is on disk), where it cannot keep the prompt block keys (a fixture trigger refuses that row).
it("W-STEPBACK25-DESKTOP-STOPPED a 1.0.25 step back that stopped part way never says the chats and memories are as they were", async () => {
  seed(); seedLibrary(); await closed();
  as25(db => db.exec("CREATE TRIGGER fixture_stop BEFORE INSERT ON transcript_index_state WHEN NEW.name LIKE 'image_prompt_block_save_1026:%' BEGIN SELECT RAISE(ABORT, 'fixture stop'); END"));
  const d = desktop(DATA_DIR);
  await d.prepare("1.0.25");
  const last = d.boxes.at(-1);
  expect({ stopped: typeof d.calls[0]?.error, partWay: existsSync(join(DATA_DIR, "project-forget-cut.json")), message: last?.message, line: last?.detail.startsWith(`${STOPPED_LINE} Code: `), asTheyWere: /as they were/.test(last?.detail ?? ""), quits: d.quits() },
    "W-STEPBACK25-DESKTOP-STOPPED").toEqual({ stopped: "string", partWay: true, message: "Murage is not ready for 1.0.25 yet.", line: true, asTheyWere: false, quits: 1 });
}, 120_000);

// RED on facafa59c9: the 1.0.25 item did not exist, and its run fell to the 1.0.18 step. A connected mailbox stops the step back before any
// change, with its own line: never "Code: ..." and never "after another start".
it("W-STEPBACK25-DESKTOP-MAILBOX a connected bot mailbox refuses the 1.0.25 step back before any change, with its own line", async () => {
  seed(); initializeMailAccounts(database()); await closed();
  const objects = () => as25(db => ({ objects: mainObjects(db).sort(), format: db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get() }));
  const before = objects();
  const d = desktop(DATA_DIR);
  await d.prepare("1.0.25");
  const last = d.boxes.at(-1);
  expect({ refused: d.calls[0]?.error, argv: d.calls[0]?.args.slice(3), after: objects(), cut: existsSync(join(DATA_DIR, "project-forget-cut.json")), message: last?.message, detail: last?.detail, quits: d.quits() },
    "W-STEPBACK25-DESKTOP-MAILBOX").toEqual({ refused: STEP_BACK_MAILBOX_CONNECTED, argv: ["--to", "15"], after: before, cut: false, message: "Murage will be ready for 1.0.25 once this is done.",
    detail: "Your chats and memories are as they were. A bot mailbox is connected, and Murage 1.0.25 can't keep it. Disconnect each bot's mailbox in this version, then try again.", quits: 1 });
}, 120_000);

// cl-1027-stepback26 round 3: the packaged app has the native addon in its resources folder only, and the worker's environment is what
// main.mjs's own runDesktopRecovery gives it. The bundled worker (scripts/bundle-server.mjs's recovery bundle) runs from <resources>/server.
// Windows runs the real addon; elsewhere a stand-in takes its place, .node files load as scripts and only process.platform is set.
// RED on 3f4151c6c1: the worker got no resources folder, so the answered skill change refused every step back (STEP_BACK_SKILL_RECORD_UNSAVED).
// The third row is the command docs/memory.md gives for Windows, run by hand: no Electron worker, only what the page itself sets.
it.each([["1.0.26", "16", "worker"], ["1.0.25", "15", "worker"], ["1.0.26 with the command in docs/memory.md", "16", "page"]])("W-STEPBACK-PACKAGED-ADDON the packaged Windows worker finds the addon in the resources folder, so an answered skill change does not stop the step back to %s", async (_release, to, how) => {
  const real = process.platform === "win32";
  // the folder's lease names it in small letters on Windows: a folder without capitals serves both
  let root = realpathSync(mkdtempSync(real ? join(tmpdir(), "stepback-packaged-") : "/tmp/stepback-packaged-"));
  if (!real) { renameSync(root, root.toLowerCase()); root = root.toLowerCase(); }
  const resources = join(root, "resources"), data = join(root, "data"), file = join(data, "decision-queues", "skill.json"), host = fixture("ask");
  try {
    mkdirSync(data);
    const lifted = /await build\(\{\n  entryPoints: \[join\(root, "scripts", "installation-recovery\.ts"\)[\s\S]*?\n\}\);/.exec(readFileSync(fileURLToPath(new URL("../scripts/bundle-server.mjs", import.meta.url)), "utf8"));
    expect(Boolean(lifted), "setup: the recovery bundle in scripts/bundle-server.mjs").toBe(true);
    const { build } = await import("esbuild"), { windowsHideBundlePlugin } = await import("../scripts/windows-hide-bundle-plugin.mjs");
    const { windowsHideImport } = await import(new URL("../shared/win-hide-child-process.mjs", import.meta.url).href) as { windowsHideImport: string };
    await new Function("build", "windowsHideImport", "windowsHideBundlePlugin", "join", "root", `return (async () => { ${lifted![0]} })();`)(
      (options: Parameters<typeof build>[0]) => build({ ...options, outdir: join(resources, "server"), logLevel: "silent" }), windowsHideImport, windowsHideBundlePlugin, join, fileURLToPath(new URL("..", import.meta.url)));
    for (const name of ["murage-exec", "murage-exec.shapes"]) copyFileSync(fileURLToPath(new URL(`./drivers/${name}`, import.meta.url)), join(resources, "server", name)); // files the bundle reads as it loads
    const addon = join(resources, "engine-exclusion.node");
    if (real) copyFileSync(exclusionAddonPath()!, addon);
    else writeFileSync(addon, `for (const name of ${JSON.stringify([...HANDLE_FUNCTIONS, ...WINDOWS_NATIVE_FUNCTIONS, "lock", "processes", "renameNoReplace"])}) exports[name] = () => { throw new Error("fixture: " + name); };
      Object.assign(exports, { version: () => ${ADDON_VERSION}, openFile: () => 1, handleSync: () => {}, handleClose: () => {} });`);
    // Electron gives every utility process its resourcesPath; a node child has none
    const preload = join(root, "utility-process.mjs");
    writeFileSync(preload, `Object.defineProperty(process, "resourcesPath", { value: ${JSON.stringify(resources)} });${real ? "" : `
      import Module from "node:module"; import { readFileSync } from "node:fs";
      Object.defineProperty(process, "platform", { value: "win32" }); Module._extensions[".node"] = (m, f) => m._compile(readFileSync(f, "utf8"), f);`}`);

    const queue = new ProducerApprovalQueue("skill", file);
    const request = queue.open({ authority: { claim: host.claim, proof: "trusted" }, ref: "the-change", epoch: "epoch-1", tool: "switch_skill", input: { schema: 1, name: "weather", action: "turn_on" },
      action: { requestId: "the-change", options: ["Turn on", "Deny"], skillRequest: { id: "the-change", action: "turn_on", name: "weather" } }, view: { title: "Use the weather skill", subtitle: "" }, base: { approve: null, source: "no-grant" } } as Parameters<typeof queue.open>[0]);
    if (request.outcome.kind !== "card") throw new Error("setup: a card");
    queue.refuseBeforeEffect(queue.stage(request, request.outcome.ref), "fixture", "Not run.");
    const changes = () => (JSON.parse(readFileSync(file, "utf8")).entries as unknown[]).length;
    expect(changes(), "setup: the answered change is in the queue").toBe(1);

    if (how === "page") {
      const page = readFileSync(fileURLToPath(new URL("../docs/memory.md", import.meta.url)), "utf8");
      const command = /\bmemory-downgrade\b/, block = [...page.matchAll(/```(?:powershell|sh)\n([\s\S]*?)```/g)].map(match => match[1]!).find(text => command.test(text) && /Windows|LOCALAPPDATA|any platform/.test(text)) ?? "";
      const place = (text: string) => text.replaceAll("$env:USERPROFILE\\.murage", data).replaceAll("$app\\resources", resources).replace(/\\server\\/, "/server/");
      const env = Object.fromEntries([...block.matchAll(/^\$env:(\w+) = "([^"]*)"$/gm)].map(match => [match[1]!, place(match[2]!)]));
      const system = join(root, "system.mjs");
      writeFileSync(system, readFileSync(preload, "utf8").replace(/^Object\.defineProperty\(process, "resourcesPath".*?\}\);/, ""));
      const child = spawn(process.execPath, ["--import", pathToFileURL(system).href, join(resources, "server", "installation-recovery.js"), "memory-downgrade", "--data-dir", data, "--to", to],
        { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: root, USERPROFILE: root, ...env }, windowsHide: true });
      let said = ""; child.stdout.on("data", chunk => { said += String(chunk); }); child.stderr.on("data", chunk => { said += String(chunk); });
      const code = await new Promise(resolve => child.on("close", resolve));
      expect({ code, changes: changes(), said }, "W-STEPBACK-PACKAGED-ADDON page").toEqual({ code: 0, changes: 0, said: expect.stringContaining('"ok":true') });
      expect(place(block), "the page's own words start the same command").toContain(`"${resources}/server/installation-recovery.js" memory-downgrade --data-dir "${data}"`);
      return;
    }

    const scope = {
      desktopRecoveryMode: true, desktopShutdownStarted: false, desktopSelectionActive: false, desktopDataDir: data, desktopDataOwner: { utilityServerLeaseEnvironment: () => ({}) },
      canRestoreSeparateInstallation: () => false, desktopStartup: Promise.resolve(), ownedServerChildren: new Set(), credentialWrites: new Set(), companionStarts: new Set(), browserLifecycleCleanups: new Map(),
      browserSurface: null, browserHost: null, cuaReady: Promise.resolve(), awaitOwnedWork: (work: unknown) => work, SERVER_CHILD_STOP_TIMEOUT_MS: 20_000, stopDesktopCompanion: async () => {}, stopCua: async () => {}, beginCuaShutdown: () => {},
      process: { platform: "win32", resourcesPath: resources, env: { ...process.env, HOME: root, USERPROFILE: root } }, path, withHideInherit: (options: unknown) => options, trackOwnedServerChild: createServerChildLifecycle, runInstallationRecoveryWorker,
      utilityProcess: { fork: (entry: string, argv: string[], options: Record<string, unknown>) => spawn(process.execPath, ["--import", pathToFileURL(preload).href, entry, ...argv], options) },
    };
    const recover = new Function(...Object.keys(scope), `let serverProc = null;\n${between("async function runDesktopRecovery(", "\n/** Undoing the restore of a separate installation hands")}\nreturn runDesktopRecovery;`)(...Object.values(scope)) as (operation: string, parameters: object) => Promise<{ ok?: boolean }>;
    const answer = await recover("memory-downgrade", { to }).then(result => result.ok, (error: { code?: string }) => error.code);
    expect({ answer, changes: changes() }, "W-STEPBACK-PACKAGED-ADDON").toEqual({ answer: true, changes: 0 });
  } finally { host.dispose(); rmSync(root, { recursive: true, force: true }); }
}, 120_000);

// RED on 55a803a076: the oldest step back drops transcript_index_state while this connection's sender context delete fences still name it,
// so rebuilding room_requests and owner_sends fails ("error in trigger room_requests_sender_subject_d") and the step back rolls back.
it("W-STEPBACK25-FENCE-101 the step back to 1.0.1 on a connection this build opened removes its sender context fences first and keeps every row", async () => {
  const db = database();
  const ids = ["s-1", "s-2"].map((sendId, index) => insertRoomRequest(db, { groupId: "g1", verb: "owner_send", fromKind: "owner", admissionKey: `owner_send:g1:${sendId}`, lineage,
    payloadText: "hello", sendId, now: 1000 + index, senderSubject: `fixture-subject-${index}` }).request.id);
  // finished work only: the step back refuses while anything is still owed
  db.exec("UPDATE room_requests SET state='done', finished_at=2000");
  let error: string | null = null;
  try { downgradeApplicationSchemaTo101(db, DATA_DIR); } catch (caught) { error = String(caught); }
  const fences = db.prepare("SELECT name FROM temp.sqlite_schema WHERE type='trigger' AND name LIKE '%sender_subject%'").all();
  const rooms = (db.prepare("SELECT id FROM main.room_requests ORDER BY id").all() as Array<{ id: string }>).map(row => row.id);
  expect({ error, fences, rooms, state: db.prepare("SELECT 1 AS x FROM main.sqlite_schema WHERE name='transcript_index_state'").get() ?? null }, "W-STEPBACK25-FENCE-101")
    .toEqual({ error: null, fences: [], rooms: ids.sort(), state: null });
}, 120_000);
