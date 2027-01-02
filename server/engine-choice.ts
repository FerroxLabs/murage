// SPDX-License-Identifier: AGPL-3.0-or-later
import { database, transaction } from "./database.ts";
import { isReadOnly } from "./read-only-state.ts";
import { currentRestoreGeneration } from "./send-store.ts";
import { SIGN_IN_WAITING_KEEP_MS, type ResumeSource } from "./engine-signin-resume.ts";

interface Kept extends ResumeSource { at: number; signIn: number; selectedRev: number | null; destination: string | null }

// As with saved prompt blocks, older installations carry these named rows through backup and reinstall.
const prefix = "engine_stop:";
const rows = "main.transcript_index_state WHERE name GLOB 'engine_stop:*'";
const data = `substr(name,${prefix.length + 1})`;
export function stoppedMessages(owner: string | undefined) {
  function scope() { return JSON.stringify([owner, currentRestoreGeneration(database())]); }
  function forget(messageId: string) {
    database().prepare(`DELETE FROM ${rows} AND json_extract(${data},'$.messageId')=?`).run(messageId);
  }
  function key({ botId, threadId, messageId, instanceId, target }: ResumeSource) {
    return prefix + JSON.stringify({ botId, threadId, messageId, instanceId, target, scope: scope() });
  }
  function consume(source: ResumeSource) {
    return database().prepare("DELETE FROM main.transcript_index_state WHERE name=? AND done=1 AND skipped=0").run(key(source)).changes === 1;
  }
  function keep(source: ResumeSource, at: number, signIn = true) {
    transaction(db => {
      db.prepare(`DELETE FROM ${rows} AND (cursor < ? OR json_extract(${data},'$.threadId')=?)`).run(Date.now() - SIGN_IN_WAITING_KEEP_MS, source.threadId);
      const name = key(source);
      db.prepare("INSERT INTO main.transcript_index_state(name,done,cursor,skipped) VALUES (?,?,?,0)").run(name, Number(signIn), at);
    });
  }
  function recover() {
    const db = database();
    if (isReadOnly() || !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='transcript_index_state'").get() || !db.prepare(`SELECT 1 FROM ${rows} LIMIT 1`).get()) return [];
    db.prepare(`DELETE FROM ${rows} AND (json_extract(${data},'$.scope') IS NOT ? OR cursor NOT BETWEEN ? AND ?)`)
      .run(scope(), Date.now() - SIGN_IN_WAITING_KEEP_MS, Date.now());
    return db.prepare(`SELECT cursor AS at, done AS signIn, NULLIF(skipped,0) AS selectedRev,
      json_extract(${data},'$.destination') AS destination, json_extract(${data},'$.botId') AS botId,
      json_extract(${data},'$.threadId') AS threadId, json_extract(${data},'$.messageId') AS messageId,
      json_extract(${data},'$.instanceId') AS instanceId, json_extract(${data},'$.target') AS target FROM ${rows}`).all() as unknown as Kept[];
  }
  function choose(source: ResumeSource, rev: number, target: string) {
    return database().prepare(`UPDATE main.transcript_index_state SET skipped=?,name=?||json_set(${data},'$.destination',?)
      WHERE name GLOB 'engine_stop:*' AND json_extract(${data},'$.messageId')=? AND json_extract(${data},'$.scope')=? AND skipped=0`)
      .run(rev, prefix, target, source.messageId, scope()).changes === 1;
  }
  return { keep, forget, recover, choose, consume };
}
