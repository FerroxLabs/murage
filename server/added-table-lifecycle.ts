import { ROUTINE_LINK_OBJECTS } from "./routine-message-links.ts";
import { RETIRED_SEARCH_OBJECTS } from "./settle-copy.ts";
import { THREAD_SUMMARY_TABLE, CHATS_GEN_TABLE } from "./thread-summary.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How every table added in 1.0.2 lives and dies. The LIST of added tables is APP_SCHEMA_102_ADDITIONS.tables
// (installation-app-schema-downgrade.ts): the downgrade drops it and the installation snapshot accepts it. This is the map beside it that says what
// happens to each table's rows, with one required entry per listed table (server/added-table-lifecycle.test.ts fails when one is missing,
// when an entry names a table that is not listed, or when an entry is never run):
//   - child: rows belong to a room request; the definition carries REFERENCES room_requests(id) ON DELETE CASCADE, and
//     `sweepAddedOrphans` removes what the cascade cannot reach (a connection with foreign keys off, a restored file);
//   - retained: rows are kept on purpose and pruned by the named function;
//   - marker: derived data, a flag or a record with no growth, or rows removed by a trigger, with the reason.
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import type { DatabaseSync } from "node:sqlite";

export type Lifecycle =
  | { kind: "child"; parent: "room_requests"; column: string; /** the definition new databases get (carries the cascade) */ ddl: string; /** definitions earlier 1.0.2 builds wrote: still accepted in an archive, rebuilt once on open */ legacyDdl: readonly string[] }
  | { kind: "retained"; by: string }
  | { kind: "marker"; reason: string };

const derived = (what: string): Lifecycle => ({ kind: "marker", reason: `derived ${what}, rebuilt from the transcript` });
const trigger = (name: string): Lifecycle => ({ kind: "marker", reason: `rows are kept and removed by the ${name} triggers with the request they follow` });

export const ADDED_TABLE_LIFECYCLE: Readonly<Record<string, Lifecycle>> = {
  turn_index_dirty: derived("turn index repair queue"),
  turn_index_state: derived("turn index build state"),
  send_attempts: { kind: "retained", by: "retireThread" },
  send_attempt_bindings: { kind: "retained", by: "retireThread" },
  send_actions: { kind: "retained", by: "retireThread" },
  send_replay_exclusions: { kind: "retained", by: "retireThread" },
  turn_cleanup_owed: { kind: "retained", by: "retireThread" },
  owner_limit_card_epochs: { kind: "marker", reason: "immutable per-card cancellation epochs prevent an idle stopped card from being released by a later level callback" },
  owner_limit_epochs: { kind: "marker", reason: "per-thread permanent Stop epochs prevent pending backup intent from regaining authority" },
  owner_limit_applications: { kind: "marker", reason: "canonical per-source backup dispatch tombstones and stable send identities prevent duplicate submission" },
  limit_failover_rows: { kind: "marker", reason: "indexed durable failover state and one-hop send identities replace the retained JSON store" },
  send_replay_sessions: { kind: "marker", reason: "accepted native-session base proofs; fresh confirmation caps parents at 512; restore and downgrade discard them" },
  send_replay_session_nodes: { kind: "marker", reason: "normalized bounded replay deltas; saveDurableReplayBase removes orphan cells at fresh confirmation; restore and downgrade discard them" },
  send_replay_epochs: { kind: "marker", reason: "one revision per thread; retained so a replay cursor cannot regain excluded messages" },
  send_retirement_keys: { kind: "marker", reason: "installation retirement keys retained so deleted send identities remain recognizable" },
  retired_send_ids: { kind: "marker", reason: "permanent retirement digests prevent a deleted send or action from being admitted again" },
  flux_space_meta: { kind: "marker", reason: "one local HMAC salt row; retained so captures and deletion retries keep the same opaque space names" },
  flux_key_off: { kind: "marker", reason: "one status row per Flux key fingerprint; retained until a later successful account choice changes it" },
  flux_mem_used: { kind: "marker", reason: "capture destinations retained so conversation deletion can forget every space it reached" },
  flux_mem_receipt: { kind: "marker", reason: "accepted capture source ids retained for the durable forget worker fallback" },
  flux_mem_owed: { kind: "marker", reason: "durable deletion retries removed by finishFluxForget after Flux confirms completion" },
  flux_mem_forget_msg: { kind: "marker", reason: "one forget by id per forgotten message; kept sent so a capture landing later re-owes it" },
  notebook_forget_owed: { kind: "marker", reason: "notebook clean-up rows an earlier Forget left; nothing writes one now and the start step deletes any left" },
  forgotten_phrases: { kind: "marker", reason: "one word-free digest per forgotten phrase and bot; retained so background learning never saves those words again" },
  image_prompt_block_saves: { kind: "marker", reason: "one row per prompt block version a bot saved in a turn (the turn's key), no growth beyond the blocks; a downgrade drops it and those versions read as saved before 1.0.26" },
  forget_owed: { kind: "marker", reason: "a words forget's call rows, deleted when the forget finishes or by the next start (a start with the memory core off keeps one word-free row until a start with it on)" },
  project_forget_clock: { kind: "marker", reason: "one row: when the last words Forget cut project text (project-forget.ts); it leaves with forgotten_phrases on a downgrade; the next start makes the table again and the next words Forget its row" },
  forget_vacuum_1026: { kind: "marker", reason: "one row once the data folder had its one forget VACUUM (H117 C3) or was first made on 1.0.26; a downgrade drops it (owed again)" },
  forgotten_phrase_marks: { kind: "marker", reason: "one word-free mark per forgotten phrase and bot, new at each forget; retained so a restore or an Undo carries a forget the folder becoming live lacks" },
  forgotten_core_ids: { kind: "marker", reason: "the note and record ids a memory core forgot, kept when the folder became live with no core file; retained so its next core and every later restore or Undo keep them forgotten" },
  flux_mem_tombstone: { kind: "marker", reason: "permanent deletion tombstones prevent a restored or late capture from reviving forgotten content" },
  flux_mem_limit: { kind: "marker", reason: "one temporary account-limit marker per bot space and key, rechecked by a real turn after its deadline" },
  flux_mem_proven: { kind: "marker", reason: "one route proof per bot space and key; retained so a later missing space is never recreated" },
  gh18_operations: { kind: "marker", reason: "durable owner fresh-start idempotency and cursor recovery; retained for operation replay, dropped only by an explicit older-format export" },
  ...Object.fromEntries(ROUTINE_LINK_OBJECTS.tables.map(name => [name, derived("routine message links maintained by message insert/update/delete triggers")])),
  highlevel_thread_marks: { kind: "marker", reason: "one permanent privacy mark per HighLevel conversation; retained across thread deletion so history restoration cannot unmark it" },
  search_intents: derived("message search queue"),
  ...Object.fromEntries(RETIRED_SEARCH_OBJECTS.map(name => [name, { kind: "marker" as const, reason: "retired search postings; removed from private copies and by offline downgrade" }])),
  [THREAD_SUMMARY_TABLE]: { kind: "marker", reason: "one preview row per chat, rebuilt from the newest visible line when a line is forgotten" },
  [CHATS_GEN_TABLE]: { kind: "marker", reason: "the single generation row; epoch and rev fence preview data across changes and restore" },
  // the branch index, the line index and the keyed indexes (branch-index.ts, keyed-cards.ts, message-image-paths.ts): small tables the message writers keep and a thread's fill builds
  thread_key: derived("branch index (a number per thread and how far its fill has got)"),
  seg: derived("branch index (segments of a thread's branches)"),
  msg_branch: derived("branch index (the segment and order of a row)"),
  fill_pending: derived("branch index (rows waiting for their parent during a fill)"),
  line: derived("line index (the rows a prompt reads, by class)"),
  branch_change: { kind: "marker", reason: "a branch move whose memory sources are still being flipped, in slices; the row is removed when the last slice commits" },
  message_image: derived("image index"),
  attachment_name: derived("attachment-name index"),
  keyed_card: derived("keyed card index"),
  open_card: derived("card index"),
  turn_first: derived("turn index"),
  transcript_index_state: derived("index marker"),
  owner_deleted_threads: { kind: "marker", reason: "the owner's recorded deletions, a few small rows kept so a deleted conversation is never brought back" },
  held_notice_lines: { kind: "marker", reason: "one row per held hand-off line, written with the line and removed with it when the owner sends it again or dismisses it" },
  owner_sends: { kind: "retained", by: "pruneResolved" },
  // OwnWriteHolds.tick scrubs terminal bodies after 30 days and prunes delivered
  // terminal holds after 180 days; pending or undelivered work stays retained.
  own_write_holds: { kind: "retained", by: "tick" },
  app_write_revision: { kind: "marker", reason: "one counter row the counts worker reads with the counts" },
  browser_check_pending: derived("pending browser-check index"),
  direct_turn_inflight: derived("in-flight direct-turn index"),
  // a turn's sources as ranges (turn-source-holds.ts): which lines are copies of which, kept and removed by its triggers with the rows they
  // follow; and the hold log, one small row per withheld, forgotten or replaced line, never removed so a range's starting entry stays exact
  turn_source_copies: trigger("turn_source_copy"),
  turn_source_holds: { kind: "marker", reason: "one small row per line withheld, forgotten or replaced; kept so every turn's starting entry in the log stays exact" },
  pending_delegations: { kind: "marker", reason: "a row lives until its hand-off finishes and is removed with it" },
  pending_delegations_import: { kind: "marker", reason: "one row: the one-time import of the older queue file" },
  handoff_status: { kind: "marker", reason: "one status row per hand-off chip (ids, state words only); the chip row owns the words; removed with the source conversation and by downgrade (F2)" },
  delegation_packs: { kind: "marker", reason: "one metadata row per delegation, retained after queue cleanup for replay; source or destination deletion and restore preparation own removal (L5b-1)" },
  // 1.0.9 phone tools and share and ask (server/phones/): small tables made only while the flag is on
  phone_registrations: { kind: "marker", reason: "one row per phone, replaced by its next report and removed when the phone is removed" },
  phone_revocations: { kind: "marker", reason: "one small row per removed or switched-off phone, kept so it stays refused" },
  phone_ask_revocations: { kind: "marker", reason: "one row per phone: the highest ask generation refused, which only ever grows" },
  phone_ask_optins: { kind: "marker", reason: "one device-id disclosure choice per phone, preserved in backups, replaced at ask mint and removed when the phone is removed" },
  phone_receipts: { kind: "retained", by: "RETAIN_MS" },
  restore_holds: { kind: "marker", reason: "holds a restore keeps until the owner decides, cleared by that decision" },
  send_restore_generation: { kind: "marker", reason: "one counter row" },
  room_request_backfills: { kind: "marker", reason: "one marker per upgrade step" },
  room_request_dismissal_receipts: trigger("room_request_dismissal"),
  room_request_owed: trigger("room_request_owed"),
  room_request_retry: trigger("room_request_retry"),
  // shared fairness (shared-ready.ts, pm-sends): one row per (bot, team) kept and removed by the shared_ready triggers with the requests they
  // follow, and the drain sweep's one position row
  shared_ready_teams: trigger("shared_ready"),
  shared_drain_sweep: { kind: "marker", reason: "one row: where the sweep of waiting teams goes on from" },
  // bot email (server/email/email-store.ts), 1.0.9: created only when email is in use
  mail_accounts: { kind: "marker", reason: "one mailbox per bot, removed at disconnect" },
  mail_send_commits: { kind: "marker", reason: "SMTP body commit evidence, removed with its mailbox" },
  email_bindings: { kind: "marker", reason: "one row per bot with an email address; replaced by a tombstone when the address is removed" },
  venue_posts: { kind: "marker", reason: "one row per held Post in… post a bot made at Ask or Auto; the card is a view of it, a few small rows per owner answer" },
  index_overrun: { kind: "marker", reason: "one row (id=1): the memory index's durable stop and the reset that answers it (worker-controller.ts noteIndexStop); it never grows" },
  room_shares: { kind: "marker", reason: "one row per share card a bot offered a room (CROSS-CHAT-READ); the card is a view of it, and expireRoomShares empties the excerpts of a card left unanswered" },
  // spoken replies (server/tts/reply-schema.ts), 1.0.18: metadata only, never source text, audio or a credential
  speech_clock: { kind: "marker", reason: "the single monotonic clock row the spoken-reply state reads and advances" },
  speech_threads: { kind: "marker", reason: "one revision counter row per conversation that has had an owner turn" },
  speech_accounts: { kind: "marker", reason: "one row per speech provider binding and credential version, with its hold time" },
  speech_plans: { kind: "marker", reason: "one row per speech account and plan fingerprint" },
  speech_prompts: { kind: "retained", by: "retainSpeechRows" },
  speech_generations: { kind: "retained", by: "retainSpeechRows" },
  speech_settlements: { kind: "retained", by: "retainSpeechRows" },
  speech_sessions: { kind: "retained", by: "retainSpeechRows" },
  speech_attempts: { kind: "retained", by: "retainSpeechRows" },
  speech_commands: { kind: "retained", by: "retainSpeechRows" },
  email_sends: { kind: "marker", reason: "one row per email a bot wrote; settled rows are pruned by EmailStore.pruneSettledSends, open rows never" },
  email_payloads: { kind: "marker", reason: "the frozen bytes of an email, removed by EmailStore.pruneSettledSends 30 days after the send settles" },
  email_events: { kind: "marker", reason: "a cache of Flux email events for dedupe and reconcile, pruned by EmailStore.pruneEvents" },
  email_event_cursor: { kind: "marker", reason: "one row per event stream: where the long-poll reader goes on from" },
  email_policy_sync: { kind: "marker", reason: "one row per bot: the email setting still to be written to Flux, confirmed in place" },
  email_trust: { kind: "marker", reason: "one row per (bot, address) the owner sent to: the earned-trust counter, a bounded list of times" },
  email_trusted: { kind: "marker", reason: "the owner's exact-address trusted list and block list per bot, changed only by the owner" },
  email_parks: { kind: "marker", reason: "removals a restore parked until the owner decides Keep or Remove; deleted when the removal completes or Keep succeeds" },
  email_tombstones: { kind: "marker", reason: "removal intents and tombstones of email addresses; removed ones are pruned after 30 days by EmailStore.pruneTombstones" },
  shared_request_events: {
    kind: "child", parent: "room_requests", column: "request_id",
    ddl: "CREATE TABLE IF NOT EXISTS shared_request_events (request_id TEXT PRIMARY KEY REFERENCES room_requests(id) ON DELETE CASCADE, event_id TEXT NOT NULL)",
    legacyDdl: ["CREATE TABLE shared_request_events (request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL)"],
  },
  room_request_status: {
    kind: "child", parent: "room_requests", column: "request_id",
    ddl: "CREATE TABLE IF NOT EXISTS room_request_status (request_id TEXT PRIMARY KEY REFERENCES room_requests(id) ON DELETE CASCADE, status_key TEXT NOT NULL, status_data TEXT, diagnostic TEXT)",
    legacyDdl: [],
  },
  project_card_delivery_owed: {
    kind: "child", parent: "room_requests", column: "request_id",
    ddl: "CREATE TABLE IF NOT EXISTS project_card_delivery_owed (request_id TEXT PRIMARY KEY REFERENCES room_requests(id) ON DELETE CASCADE, payload TEXT, created_at INTEGER NOT NULL)",
    legacyDdl: ["CREATE TABLE project_card_delivery_owed (request_id TEXT PRIMARY KEY, payload TEXT, created_at INTEGER NOT NULL)"],
  },
};

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const tableSql = (db: DatabaseSync, name: string): string | undefined => (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name) as { sql: string } | undefined)?.sql;
const hasTable = (db: DatabaseSync, name: string): boolean => tableSql(db, name) !== undefined;

/** Creates a child table with the definition that carries the cascade. A table an earlier build made without it is rebuilt once under its own
 * name, keeping only the rows whose request still exists (the others belonged to a request already gone). */
export function ensureChildTable(db: DatabaseSync, name: string): void {
  const entry = ADDED_TABLE_LIFECYCLE[name];
  if (!entry || entry.kind !== "child") throw new Error(`${name} is not a registered child table`);
  const current = tableSql(db, name);
  if (current === undefined) { db.exec(entry.ddl); return; }
  if (/REFERENCES\s+room_requests/i.test(current)) return;
  // the parent may be absent in a database that never had projects: nothing then belongs to a request
  const keep = hasTable(db, entry.parent) ? ` WHERE EXISTS (SELECT 1 FROM ${entry.parent} p WHERE p.id=o.${entry.column})` : " WHERE 0";
  beginWrite(db, "child_table_rebuild");
  try {
    const old = `${name}__old`;
    db.exec(`ALTER TABLE ${quote(name)} RENAME TO ${quote(old)}`);
    db.exec(entry.ddl.replace("IF NOT EXISTS ", ""));
    const columns = (db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string }>).map(column => quote(column.name));
    db.exec(`INSERT INTO ${quote(name)}(${columns.join(",")}) SELECT ${columns.map(column => `o.${column}`).join(",")} FROM ${quote(old)} o${keep}`);
    db.exec(`DROP TABLE ${quote(old)}`);
    endWrite(db, "child_table_rebuild");
  } catch (error) { undoWrite(db, "child_table_rebuild"); throw error; }
}

/** Removes the rows of every child table whose request is gone. The cascade does this on a connection with foreign keys on; this is for the
 * rest (foreign keys off, a restored file, an earlier build's table). Called wherever requests are removed (pruning, project deletion). */
export function sweepAddedOrphans(db: DatabaseSync): number {
  let removed = 0;
  for (const [name, entry] of Object.entries(ADDED_TABLE_LIFECYCLE)) {
    if (entry.kind !== "child" || !hasTable(db, name) || !hasTable(db, entry.parent)) continue;
    removed += Number(db.prepare(`DELETE FROM ${quote(name)} WHERE NOT EXISTS (SELECT 1 FROM ${quote(entry.parent)} p WHERE p.id=${quote(name)}.${quote(entry.column)})`).run().changes);
  }
  return removed;
}
