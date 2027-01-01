// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a second message's record is kept (send-store.ts FollowUp): a row of transcript_index_state beside its owner_sends row, as the sender
// context is (sender-subject-store.ts). A column of its own would make 1.0.26 refuse every backup of the folder; it carries these rows through
// its own open, backup and restore, and ignores them by name. The name is `follow_up_1029:` + the row's queue_id + "\n" + the record as JSON (no
// queue_id holds a newline), `done` is 1 once nothing is left to do. A queue_id is never given out twice, so a record whose row is gone names
// nothing; the next open removes it.
import type { DatabaseSync } from "node:sqlite";
import type { FollowUp, FollowUpState } from "./send-store.ts";

const KEY = "follow_up_1029:", EVERY = `name>='${KEY}' AND name<'${KEY.slice(0, -1)};'`;
const ID = `substr(name,${KEY.length + 1},instr(name,char(10))-${KEY.length + 1})`, STATE = "json_extract(substr(name,instr(name,char(10))+1),'$.state')";
const OPEN: readonly FollowUpState[] = ["open", "ready", "claimed"];
/** SQL: the queue ids of the records in one of `states`, none of which is settled. */
export const followUpIds = (...states: Array<"open" | "ready" | "claimed">): string => `(SELECT ${ID} FROM transcript_index_state WHERE ${EVERY} AND done=0 AND ${STATE} IN (${states.map(state => `'${state}'`).join(",")}))`;

const nameOf = (db: DatabaseSync, queueId: string): string | undefined =>
  (db.prepare("SELECT name FROM transcript_index_state WHERE name>=? AND name<? LIMIT 1").get(`${KEY}${queueId}\n`, `${KEY}${queueId}\u000b`) as { name: string } | undefined)?.name;

export function readFollowUp(db: DatabaseSync, queueId: unknown): FollowUp | null {
  const name = typeof queueId === "string" ? nameOf(db, queueId) : undefined;
  return name === undefined ? null : JSON.parse(name.slice(name.indexOf("\n") + 1)) as FollowUp;
}

/** Inside the caller's transaction, with the change to the row it belongs to. */
export function writeFollowUp(db: DatabaseSync, queueId: string, value: FollowUp): void {
  const before = nameOf(db, queueId), name = `${KEY}${queueId}\n${JSON.stringify(value)}`;
  if (before === undefined) db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,0,0,0)").run(name);
  else db.prepare("UPDATE transcript_index_state SET name=?,done=? WHERE name=?").run(name, OPEN.includes(value.state) ? 0 : 1, before);
}

/** At an open: the records whose message is gone (a deleted chat, a pruned row). */
export function sweepFollowUps(db: DatabaseSync): void {
  db.exec(`DELETE FROM transcript_index_state WHERE ${EVERY} AND NOT EXISTS (SELECT 1 FROM owner_sends s WHERE s.queue_id=${ID})`);
}

/** A step back: the older version neither reads these nor keeps them up to date, so a later start of this one must not act on what they say. One message's, or all. */
export function dropFollowUps(db: DatabaseSync, queueId?: string): void {
  const name = queueId === undefined ? undefined : nameOf(db, queueId);
  if (queueId === undefined) db.exec(`DELETE FROM transcript_index_state WHERE ${EVERY}`);
  else if (name !== undefined) db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(name);
}
