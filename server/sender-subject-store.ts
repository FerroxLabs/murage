// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H100 step back (MAIN-RULING 2026-12-16T09:06:02Z, arev-stepback-backup PICK): the sender context of a room request and of an owner send
// (q1026-h122-transcript, store.ts Message.senderSubject) was a column appended to room_requests and owner_sends. 1.0.25 compares both tables'
// column shapes and refuses to open, back up or restore a messages.db that holds it. The value is therefore a row of transcript_index_state
// (the per-file progress table 1.0.25 already carries and ignores by name, as recall-view-schema.ts RECALL_UPGRADE_MARK): the name is
// `sender_subject_1026:<r|s>:` + the row's id + "\n" + the value (no id holds a newline; "" is a value, no row is none), so it goes through a
// step back, its backup and its restore unchanged. A row deleted here takes its value with it (the TEMP triggers below); one deleted by
// 1.0.25 leaves an orphan the next open here removes (sweepSenderSubjects).
import type { GroupDefaultResponder } from "../shared/group-responder.ts";
import type { DatabaseSync } from "node:sqlite";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";

/** A continuation keeps its sender, including an unsigned door (""). An absent context leaves earlier fields intact. */
export function senderFields(senderSubject: string | undefined): { senderSubject?: string } {
  return senderSubject === undefined ? {} : { senderSubject };
}

const STATE_DDL = "CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID";
export type SenderSubjectOwner = "r" | "s";
/** room_requests by id, owner_sends by queue_id (NOT NULL UNIQUE). */
const OWNERS = { r: { table: "room_requests", id: "id" }, s: { table: "owner_sends", id: "queue_id" } } as const;
export const SENDER_SUBJECT_KEY = "sender_subject_1026:";
// A pending responder travels beside the same queue row, separately from its sender.
const RESPONDER_KEY = "room_responder_1029:";
const KEYS = [SENDER_SUBJECT_KEY, RESPONDER_KEY];
const prefix = (key: string, owner: SenderSubjectOwner, id: string) => `${key}${owner}:${id}\n`;
const upper = (start: string) => `${start.slice(0, -1)}\u000b`;

/** Made with the owner tables (project-tables.ts, send-store.ts): in one savepoint, an earlier 1.0.26 build's column moves here and is
 *  dropped, and values whose row is gone are removed; then, on this connection, the delete fence. */
export function initializeSenderSubjects(db: DatabaseSync, owner: SenderSubjectOwner): void {
  const { table, id } = OWNERS[owner];
  db.exec(STATE_DDL);
  beginWrite(db, "sender_subject_1026");
  try { moveSenderSubjectColumn(db, owner); sweepSenderSubjects(db, owner); endWrite(db, "sender_subject_1026"); }
  catch (error) { undoWrite(db, "sender_subject_1026"); throw error; }
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${table}_sender_subject_d AFTER DELETE ON main.${table} BEGIN
    ${KEYS.map(key => `DELETE FROM transcript_index_state WHERE name>='${key}${owner}:'||OLD.${id}||char(10) AND name<'${key}${owner}:'||OLD.${id}||char(11);`).join("\n")} END`);
}

/** Removes this connection's delete fences (a downgrade drops transcript_index_state; a fence left behind fails the rebuild of its table). */
export function dropSenderSubjectTriggers(db: DatabaseSync): void {
  for (const { table } of Object.values(OWNERS)) db.exec(`DROP TRIGGER IF EXISTS temp.${table}_sender_subject_d`);
}

export function senderSubjectOf(db: DatabaseSync, owner: SenderSubjectOwner, id: unknown): string | null {
  return typeof id === "string" ? readValue(db, prefix(SENDER_SUBJECT_KEY, owner, id)) : null;
}

export function setSenderSubject(db: DatabaseSync, owner: SenderSubjectOwner, id: string, value: string | null): void {
  setValue(db, prefix(SENDER_SUBJECT_KEY, owner, id), value);
}

export function queuedResponder(db: DatabaseSync, owner: SenderSubjectOwner, id: string): unknown {
  const value = readValue(db, prefix(RESPONDER_KEY, owner, id));
  return value === null ? undefined : JSON.parse(value);
}

export function setQueuedResponder(db: DatabaseSync, owner: SenderSubjectOwner, id: string, pick: GroupDefaultResponder): void {
  setValue(db, prefix(RESPONDER_KEY, owner, id), JSON.stringify(pick));
}

function readValue(db: DatabaseSync, start: string): string | null {
  const row = db.prepare("SELECT name FROM transcript_index_state WHERE name>=? AND name<? LIMIT 1").get(start, upper(start)) as { name: string } | undefined;
  return row ? row.name.slice(start.length) : null;
}

/** Replace the value (null: none); inside the caller's transaction. */
function setValue(db: DatabaseSync, start: string, value: string | null): void {
  db.exec(STATE_DDL);
  db.prepare("DELETE FROM transcript_index_state WHERE name>=? AND name<?").run(start, upper(start));
  if (value !== null) db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(start + value);
}

/** Values whose row is gone (deleted by a build without the fence, 1.0.25 after a step back): removed. */
export function sweepSenderSubjects(db: DatabaseSync, owner: SenderSubjectOwner): void {
  const { table, id } = OWNERS[owner];
  for (const key of KEYS) {
    const start = `${key}${owner}:`;
    db.prepare(`DELETE FROM transcript_index_state WHERE name>=? AND name<? AND NOT EXISTS
    (SELECT 1 FROM main.${table} o WHERE o.${id}=substr(transcript_index_state.name,?,instr(substr(transcript_index_state.name,?),char(10))-1))`)
      .run(start, `${start.slice(0, -1)};`, start.length + 1, start.length + 1);
  }
}

/** An earlier 1.0.26 build's column (appended last): every value moves here and the column is dropped, so the table is 1.0.25's again. */
function moveSenderSubjectColumn(db: DatabaseSync, owner: SenderSubjectOwner): boolean {
  const { table, id } = OWNERS[owner];
  if (!(db.prepare(`PRAGMA main.table_info("${table}")`).all() as Array<{ name: string }>).some(column => column.name === "sender_subject")) return false;
  for (const row of db.prepare(`SELECT ${id} AS id,sender_subject AS v FROM main.${table} WHERE sender_subject IS NOT NULL`).all() as Array<{ id: string; v: string }>) {
    setSenderSubject(db, owner, String(row.id), String(row.v));
  }
  db.exec(`ALTER TABLE main.${table} DROP COLUMN sender_subject`);
  return true;
}
