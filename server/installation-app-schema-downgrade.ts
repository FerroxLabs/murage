import { OWNER_LIMIT_OBJECTS } from "./owner-limit-continuation.ts";
import { ROUTINE_LINK_OBJECTS } from "./routine-message-links.ts";
import { dropRetiredSearchTables, RETIRED_SEARCH_OBJECTS } from "./settle-copy.ts";
import { ADDED_TABLE_LIFECYCLE } from './added-table-lifecycle.ts';
import { APPROVAL_OBJECTS, cancelOpenRecords } from './decision/records.ts';
import { CHATS_PREVIEW_TABLES, CHATS_PREVIEW_INDEXES } from "./thread-summary.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { writeFileAtomic } from "./atomic.ts";
import { askTombstonePathFor, mergeIntoAskTombstone, mergeIntoTombstone, tombstonePathFor, type AskTombstoneRow, type TombstoneRow } from "./phones/revocation-tombstone.ts";
import { dropWriteRevisionTriggers } from "./app-write-revision.ts";
import { dropSenderSubjectTriggers } from "./sender-subject-store.ts";
import { LEGACY_DELEGATIONS_FILE, syncDirectory } from "./pending-delegations-schema.ts";
import { runBranchChangeSlice } from "./memory/branch-change.ts";
import { SCHEMA_1_0_1, type Schema101Object } from "./schema-1.0.1.ts";
import { TURN_INDEX } from "./message-tables.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { restoreWindowOpen } from "./email/restore-job.ts";
import type { SendState } from "./email/email-store.ts";

/** PROVISIONAL INTERFACE: §6.5 freezes the objects and ordering, but not
 * the helper name. M2 leaves before the existing target-specific seq step.
 * JSON and unrelated columns/indexes remain byte-for-byte authoritative.
 */
export function downgradeTurnIndexTo117(db: DatabaseSync, testing:{beforeEnd?:()=>void}={}): void {
  beginWrite(db, "downgrade_turn_index");
  try {
    for (const name of ["messages_turn_dirty_insert", "messages_turn_dirty_update", "messages_turn_dirty_delete"])
      db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.exec(`DROP INDEX IF EXISTS ${TURN_INDEX}`);
    db.exec("DROP INDEX IF EXISTS messages_turn_v2");
    db.exec("DROP TABLE IF EXISTS turn_index_dirty; DROP TABLE IF EXISTS turn_index_state");
    if ((db.prepare("PRAGMA table_info(messages)").all() as Array<{name:string}>).some(column => column.name === "turn_id"))
      db.exec("ALTER TABLE messages DROP COLUMN turn_id");
    testing.beforeEnd?.();
    endWrite(db, "downgrade_turn_index");
  } catch (error) {
    try { undoWrite(db, "downgrade_turn_index"); } catch { /* original failure wins */ }
    throw error;
  }
}

/** The spoken-reply objects 1.0.18 makes at every open (database.ts initializeReplySchema). No earlier build knows them, and every earlier
 *  build's database check refuses an object it does not know. Declared before APP_SCHEMA_102_ADDITIONS, which lists them too. */
export const SPEECH_INDEXES_AFTER_117: readonly string[] = Object.freeze(["speech_generation_provider", "speech_generation_bot", "speech_generation_bound", "speech_generation_running", "speech_generation_identity", "speech_generation_unbound_done", "speech_generation_bound_done", "speech_settlement_time", "speech_settlement_thread", "speech_session_connection", "speech_session_closed", "speech_session_active", "speech_automatic_claim", "speech_attempt_rate", "speech_message_rate", "speech_thread_active", "speech_attempt_live_session", "speech_attempt_terminal", "speech_commands_pending", "speech_commands_pending_attempt"]);
export const SPEECH_TABLES_AFTER_117: readonly string[] = Object.freeze(["speech_clock", "speech_threads", "speech_prompts", "speech_generations", "speech_settlements", "speech_sessions", "speech_accounts", "speech_plans", "speech_attempts", "speech_commands"]);
const DELEGATION_PACK_OBJECTS = Object.freeze({ indexes: ["delegation_packs_source", "delegation_packs_destination", "handoff_status_open"], tables: ["delegation_packs", "handoff_status"] });
/** Every non-memory object Murage 1.0.2 adds to messages.db beyond what 1.0.1 reads. Frozen by name: a retry after a crash must drop exactly the
 * same set, and a 1.0.2 object that is not listed here fails server/pm-sends-102-r22.test.ts (the check against the real 1.0.1 inspector). Memory objects
 * (`memory_*`) are not here: the memory downgrade (server/memory/schema.ts) owns them. Dropped in this order: triggers, indexes, tables. */
// S1 registers its schema lifecycle beside its owned additions, before either
// catalog is observed. The existing lifecycle module stays source-unchanged.
Object.assign(ADDED_TABLE_LIFECYCLE, {
  approval_records: { kind: 'retained', by: 'pruneRecords' },
  send_replay_session_nodes: { kind: 'marker', reason: 'normalized accepted-session receipt deltas; fresh confirmation cleans evicted parents, restore and downgrade discard with positive replay receipts' },
  send_replay_sessions: { kind: 'marker', reason: 'at most 512 exact accepted native-session proofs; confirmation evicts older keys and explicit retirement removes the key; downgrade discards proofs and clears retained sessions' },
  decision_continuations: { kind: 'retained', by: 'deleteContinuationRecord' },
});
// Schema-removal owner: tri-s1-rd. Full-downgrade preflight owner: tri-s1-rd.
// A legacy inspector cannot read these tables. They leave together only when no row is HELD (assertSendReceiptsMayLeave, H283).
const SEND_ATTEMPT_TABLES_AFTER_101 = ['send_attempt_bindings','send_actions','send_replay_exclusions','send_replay_epochs','turn_cleanup_owed','send_retirement_keys','retired_send_ids','send_attempts'] as const;
const SEND_ATTEMPT_INDEXES_AFTER_101 = ['send_attempts_message','send_attempts_open','send_attempt_bindings_provider','send_attempt_bindings_active','send_actions_replacement_attempt','send_actions_replacement_send','send_replay_exclusions_attempt','send_retirement_keys_active','turn_cleanup_owner_stop'] as const;
// Send-custody schema owner: tri-s1-rd. Lifecycle registration repair: tri3-g2-e.
Object.assign(ADDED_TABLE_LIFECYCLE, Object.fromEntries(SEND_ATTEMPT_TABLES_AFTER_101.map(table => [table,
  { kind: 'marker', reason: 'durable send custody, exclusion and retirement metadata; retained with the send, and nonempty custody refuses downgrade through 1.0.2' },
])));
export function assertEmptySendAttemptTablesForDowngrade(db: DatabaseSync): void {
  for (const table of SEND_ATTEMPT_TABLES_AFTER_101) {
    if (has(db, 'table', table) && db.prepare(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).get()) throw Object.assign(new Error(DOWNGRADE_WORK_PENDING), {code: DOWNGRADE_WORK_PENDING});
  }
}
// Sealed mail custody (message-tables.ts, 1.0.26) is newer than every downgrade target. It holds a sealed conversation's original rows
// and files after their generic copies were replaced, so only empty tables may leave: a sealed conversation refuses every downgrade.
export const MAILBOX_CUSTODY_TABLES = ['mailbox_sealed_threads','mailbox_sealed_rows','mailbox_sealed_media','mailbox_sealed_media_cursor'] as const;
Object.assign(ADDED_TABLE_LIFECYCLE, Object.fromEntries(MAILBOX_CUSTODY_TABLES.map(table => [table,
  { kind: 'marker', reason: 'sealed mail custody: the only copy of a sealed conversation\'s rows and files; nonempty custody refuses every downgrade' },
])));
export function assertEmptyMailboxCustodyForDowngrade(db: DatabaseSync): void {
  for (const table of MAILBOX_CUSTODY_TABLES) {
    if (has(db, 'table', table) && db.prepare(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).get()) throw Object.assign(new Error(DOWNGRADE_WORK_PENDING), {code: DOWNGRADE_WORK_PENDING});
  }
}
// An own mailbox's email that is not finished (1.0.26, mailbox/accounts.ts) refuses every downgrade: the mailbox tables leave on the way to every
// older build, and its SMTP commit mark is the only record that the email may already have gone out. Without it the next start says
// "Not sent. Send it again" (settleMailboxRows) and the owner could send it twice. Any state that is not finished counts, a new one included.
const FINISHED_SEND_STATES = ['sent', 'refused', 'withdrawn', 'declined', 'expired'] as const satisfies readonly SendState[];
export function assertNoOpenMailboxSendsForDowngrade(db: DatabaseSync): void {
  if (has(db, 'table', 'email_sends') && db.prepare(`SELECT 1 FROM email_sends WHERE inbox_id GLOB 'mbx_*' AND state NOT IN (${FINISHED_SEND_STATES.map(state => `'${state}'`).join(',')}) LIMIT 1`).get())
    throw Object.assign(new Error(DOWNGRADE_WORK_PENDING), {code: DOWNGRADE_WORK_PENDING});
}
/** Drops the mail custody tables on the way to any older build, refusing first if one holds a row. */
export function downgradeMailboxCustody(db: DatabaseSync): void {
  assertEmptyMailboxCustodyForDowngrade(db);
  for (const table of MAILBOX_CUSTODY_TABLES) db.exec(`DROP TABLE IF EXISTS ${quoted(table)}`);
}
/** Derived routine links can be rebuilt from messages by the next current open.
 * Older releases do not register their tables or triggers. */
export function downgradeRoutineMessageLinks(db: DatabaseSync): void {
  beginWrite(db, "downgrade_routine_links");
  try {
    for (const [kind, names] of [["TRIGGER", ROUTINE_LINK_OBJECTS.triggers], ["INDEX", ROUTINE_LINK_OBJECTS.indexes], ["TABLE", ROUTINE_LINK_OBJECTS.tables]] as const)
      for (const name of names) db.exec(`DROP ${kind} IF EXISTS ${quoted(name)}`);
    endWrite(db, "downgrade_routine_links");
  } catch (error) { undoWrite(db, "downgrade_routine_links"); throw error; }
}

/** A completed owner-limit row can still fence an old send. */
export function assertEmptyOwnerLimitStorageForDowngrade(db: DatabaseSync): void {
  const [epochs, applications, cards, failovers] = OWNER_LIMIT_OBJECTS.tables;
  const nonempty = (table: string) => has(db, "table", table) && !!db.prepare(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).get();
  const approvals = has(db, "table", "approval_records");
  // Every limit card leaves its epoch for good, but only an open card can act on it (owner-limit-continuation.ts cardCurrent callers):
  // a settled or pruned card's epoch alone does not refuse. Without approval_records an open card cannot be ruled out.
  const openCard = nonempty(cards) && (!approvals || !!db.prepare(
    "SELECT 1 FROM owner_limit_card_epochs c JOIN approval_records a ON a.id=c.approval_id WHERE a.state='open' LIMIT 1"
  ).get());
  // A chat's move to its limit backup is never deleted, so its row refuses for good: it gets its own reason first, never the card's "try again".
  if (nonempty(failovers)) throw Object.assign(new Error(DOWNGRADE_WORK_PENDING), { code: DOWNGRADE_WORK_PENDING, reason: "limit-failover" });
  // Stop creates an epoch even when there was no limit application to cancel.
  if (nonempty(applications) || openCard || (has(db, "table", epochs) && approvals && db.prepare(
    "SELECT 1 FROM approval_records a JOIN owner_limit_epochs e ON e.thread_id=a.thread_id WHERE a.state='open' AND (a.service='event-limit' OR a.queue_kind='event-limit') LIMIT 1"
  ).get())) throw Object.assign(new Error(DOWNGRADE_WORK_PENDING), { code: DOWNGRADE_WORK_PENDING, reason: "limit-card" });
}

export function downgradeEmptyOwnerLimitStorage(db: DatabaseSync): void {
  beginWrite(db, "downgrade_owner_limit_storage");
  try {
    assertEmptyOwnerLimitStorageForDowngrade(db);
    for (const [kind, names] of [["TRIGGER", OWNER_LIMIT_OBJECTS.triggers], ["INDEX", OWNER_LIMIT_OBJECTS.indexes], ["TABLE", OWNER_LIMIT_OBJECTS.tables]] as const) {
      for (const name of names) db.exec(`DROP ${kind} IF EXISTS ${quoted(name)}`);
    }
    endWrite(db, "downgrade_owner_limit_storage");
  } catch (error) { undoWrite(db, "downgrade_owner_limit_storage"); throw error; }
}

// H283 (designs/DESIGN-STEPSETTLED-1026.md): the owner lines of the four reasons a send receipt cannot leave on a step back to 1.0.3-1.0.18
// (targets 11 to 13). Wording proposed by the page; MAIN owns it. The desktop shows the same lines by reason (electron/prepare-work-pending.mjs).
export const SEND_UNKNOWN_LINE = "Murage can't tell whether some messages here reached your bot. 1.0.18 and earlier can't keep that record, so Murage can't go back that far. Nothing was changed. To go back, choose Help > Prepare to reinstall Murage 1.0.24.";
export const SEND_FORGOTTEN_LINE = "Murage keeps a record of a conversation you removed so its messages can never be sent again. 1.0.18 and earlier can't keep that record, so Murage can't go back that far. Nothing was changed. To go back, choose Help > Prepare to reinstall Murage 1.0.24.";
export const SEND_UNSENT_LINE = "A message you stopped or that failed was never given to your bot, and it is still in one of your conversations. 1.0.18 and earlier would give it to the bot, so Murage can't go back that far. Nothing was changed. To go back, choose Help > Prepare to reinstall Murage 1.0.24.";
export const SEND_OPEN_LINE = "Some messages are not finished yet. Reopen this version of Murage, let it finish starting, dismiss any 'not sent' message you already sent again, then quit and try again. Nothing was changed. If you see this again after that, choose Help > Prepare to reinstall Murage 1.0.24.";
/** H283: the eight receipt tables leave together on a step back to 1.0.3-1.0.18 only when no row is HELD; one HELD row refuses before any write.
 * Reads only. Order: F (a forgotten send id, for good), U (unknown delivery, for good), S (a not_submitted mark whose line, or a line copied from
 * its conversation, still exists: the only record keeping a stopped or failed line from a bot, send-attempt-state.ts send_replay_exclusions),
 * the flagged-send line, then O (open work that this build's next start or the owner ends). */
export function assertSendReceiptsMayLeave(db: DatabaseSync): void {
  const table = (name: string) => has(db, "table", name);
  const any = (sql: string) => !!db.prepare(sql).get();
  const refuse = (line: string, reason: string) => { throw Object.assign(new Error(line), { code: DOWNGRADE_WORK_PENDING, reason }); };
  if (table("retired_send_ids") && any("SELECT 1 FROM retired_send_ids LIMIT 1")) refuse(SEND_FORGOTTEN_LINE, "send-forgotten");
  const attempts = table("send_attempts"), marks = table("send_replay_exclusions");
  if (attempts && any("SELECT 1 FROM send_attempts WHERE delivery='uncertain' OR terminal_outcome='abandoned_uncertain' LIMIT 1")
    || marks && any("SELECT 1 FROM send_replay_exclusions WHERE reason<>'not_submitted' LIMIT 1")) refuse(SEND_UNKNOWN_LINE, "send-unknown");
  if (marks) {
    // a mark under an open receipt is O, below; a copy names its origin conversation in json.copyOf.threadId (memory/replay-walk.ts), and a row
    // whose json cannot be read may be a copy of any conversation, so it holds every mark whose own line is gone
    const open = attempts ? " AND NOT EXISTS (SELECT 1 FROM send_attempts a WHERE a.attempt_id=e.attempt_id AND a.phase<>'terminal')" : "";
    const lines = table("messages");
    if (any(`SELECT 1 FROM send_replay_exclusions e WHERE e.reason='not_submitted'${open}${lines ? ` AND (
      EXISTS (SELECT 1 FROM messages m WHERE m.thread_id=e.thread_id AND m.id=e.message_id)
      OR EXISTS (SELECT 1 FROM messages m WHERE NOT json_valid(m.json) OR json_extract(m.json,'$.copyOf.threadId')=e.thread_id))` : ""} LIMIT 1`))
      refuse(SEND_UNSENT_LINE, "send-unsent");
  }
  assertNoSendRecordsOlderBuildsLose(db);
  const sends = table("owner_sends") && new Set(db.prepare("PRAGMA table_info(owner_sends)").all().map(column => String(column.name))).has("queue_id");
  if (attempts && any("SELECT 1 FROM send_attempts WHERE phase<>'terminal' LIMIT 1")
    || table("send_attempt_bindings") && any("SELECT 1 FROM send_attempt_bindings WHERE active=1 LIMIT 1")
    || table("turn_cleanup_owed") && any("SELECT 1 FROM turn_cleanup_owed WHERE status IN ('owned','unstarted','pending','owner_stop') LIMIT 1")
    // a Send again already pressed on a chip the owner still sees: without its action record a second press would send the words again
    || attempts && sends && table("send_actions") && any(`SELECT 1 FROM send_actions x JOIN send_attempts a ON a.attempt_id=x.target_attempt_id
      JOIN owner_sends o ON o.queue_id=a.queue_id WHERE x.kind='resend' AND x.status='done' AND o.status IN ('failed','refused') LIMIT 1`))
    refuse(SEND_OPEN_LINE, "send-open");
}

/** H283: the eight send receipt tables leave together, refusing first (assertSendReceiptsMayLeave) while any row is HELD. Targets through 1.0.2
 * refuse any row during the read-only preflight, so they reach here only with empty tables. */
export function downgradeEmptySendAttemptTables(db: DatabaseSync): void {
  assertSendReceiptsMayLeave(db);
  beginWrite(db, "downgrade_empty_send_attempts");
  try {
    for (const name of SEND_ATTEMPT_TABLES_AFTER_101) db.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
    endWrite(db, "downgrade_empty_send_attempts");
  } catch (error) { undoWrite(db, "downgrade_empty_send_attempts"); throw error; }
}

export const APP_SCHEMA_102_ADDITIONS = Object.freeze({
  triggers: [
    "own_writer_card_insert", "own_writer_card_update",
    ...OWNER_LIMIT_OBJECTS.triggers,
    ...ROUTINE_LINK_OBJECTS.triggers,
    ...APPROVAL_OBJECTS.triggers,
    "pending_delegation_live_pair",
    "pending_delegation_mark_request",
    "room_request_dismissal_gone",
    "room_request_mark_handoff",
    "room_request_mark_shared",
    "room_request_owed_classify",
    "room_request_owed_fanout_child",
    "room_request_owed_fanout_ins",
    "room_request_owed_fanout_upd",
    "room_request_owed_gone",
    "room_request_owed_shared_clear",
    "room_request_owed_shared_ins",
    "room_request_owed_shared_upd",
    "room_request_park_left",
    "room_request_retry_gone",
    "room_request_retry_left",
    "shared_provenance_mark_request",
    "shared_ready_insert",
    "shared_ready_park",
    "shared_ready_state",
    "shared_ready_unpark",
    "turn_source_copy_d",
    "turn_source_copy_i",
    "turn_source_hold_r",
    "turn_source_hold_u",
  ],
  indexes: [
    ...OWNER_LIMIT_OBJECTS.indexes,
    TURN_INDEX, "messages_turn_v2",
    "send_attempt_bindings_generation", "send_replay_epochs_revision",
    "own_write_holds_thread", "own_write_holds_due", "own_write_holds_ref", "own_write_holds_open",
    ...SEND_ATTEMPT_INDEXES_AFTER_101,
    "gh18_operations_pending",
    ...ROUTINE_LINK_OBJECTS.indexes,
    ...DELEGATION_PACK_OBJECTS.indexes,
    ...APPROVAL_OBJECTS.indexes,
    ...CHATS_PREVIEW_INDEXES,
    // turnctx: indexed reads of the working context on tables 1.0.1 already has
    "artifacts_bot_date",
    "image_operations_awaiting",
    "image_operations_inflight_hash",
    "image_operations_pending",
    "image_operations_pending_hash",
    "keyed_card_family",
    "keyed_card_id",
    "messages_pending_browser_check",
    "output_publications_unannounced",
    "owner_sends_age",
    "owner_sends_open",
    "owner_sends_prunable",
    "owner_sends_send",
    "owner_sends_status",
    "pd_busy",
    "pd_due",
    "pd_from",
    "pd_held",
    "pd_phase",
    "pd_started",
    "pd_thread",
    "pd_thread_own",
    "pd_thread_shared",
    "pd_to",
    "project_work_items_assignee",
    "room_request_owed_due",
    "room_request_owed_request",
    "room_request_retry_due",
    "room_requests_fanout_held",
    "room_requests_owner_words",
    "room_requests_queued_wake",
    "room_requests_queued_deadline",
    "room_requests_runnable",
    "room_requests_runnable_bot",
    "room_requests_runnable_group",
    "room_requests_runnable_team",
    "room_requests_shared_team",
    "room_requests_shared_wake",
    "room_requests_team_dispatch",
    "seg_attach",
    "shared_ready_bot_wait",
    "shared_ready_live",
    "shared_ready_order",
    "shared_ready_seq",
    "shared_ready_thread",
    "turn_source_copies_copy",
    "turn_source_holds_thread",
    // bot email (server/email/email-store.ts), 1.0.9: made only when email is in use; dropped with their tables
    "email_events_received",
    "email_events_reference",
    "email_sends_due",
    "email_sends_spend_wait",
    "email_sends_generation",
    "email_sends_hash",
    "email_sends_inbox",
    "email_sends_replaces",
    "email_sends_settled",
    // venue posts (server/venue-post-held.ts), 1.0.18
    "venue_posts_open",
    // cross-chat share cards (server/room-shares-schema.ts), 1.0.18
    "room_shares_status",
    // spoken replies (server/tts/reply-schema.ts), 1.0.18
    ...SPEECH_INDEXES_AFTER_117,
  ],
  tables: [
    "own_write_holds",
    ...MAILBOX_CUSTODY_TABLES,
    ...OWNER_LIMIT_OBJECTS.tables,
    "turn_index_dirty", "turn_index_state",
    ...SEND_ATTEMPT_TABLES_AFTER_101,
    "send_replay_session_nodes",
    "send_replay_sessions",
    "flux_space_meta", "flux_key_off", "flux_mem_used", "flux_mem_receipt", "flux_mem_owed", "flux_mem_tombstone", "flux_mem_limit", "flux_mem_proven",
    "flux_mem_forget_msg", "notebook_forget_owed",
    // a words forget's phrase list and call rows (memory/forgotten-phrases.ts), 1.0.26
    "forgotten_phrases", "forget_owed", "forget_vacuum_1026", "forgotten_phrase_marks", "forgotten_core_ids",
    // the project Forget clock (project-forget.ts), 1.0.26
    "project_forget_clock",
    // the turn that saved a bot's prompt block version (image-library-shown.ts, M21), 1.0.26
    "image_prompt_block_saves",
    // a bot's own mailbox over SMTP and IMAP (mailbox/accounts.ts, H41), 1.0.26: no older build reads them; dropped with their rows
    "mail_accounts", "mail_send_commits",
    "gh18_operations",
    ...ROUTINE_LINK_OBJECTS.tables,
    "highlevel_thread_marks",
    "search_intents",
    ...RETIRED_SEARCH_OBJECTS,
    ...DELEGATION_PACK_OBJECTS.tables,
    ...APPROVAL_OBJECTS.tables,
    ...CHATS_PREVIEW_TABLES,
    "app_write_revision",
    "attachment_name",
    "branch_change",
    "browser_check_pending",
    "direct_turn_inflight",
    "fill_pending",
    "held_notice_lines",
    "keyed_card",
    "line",
    "message_image",
    "msg_branch",
    "open_card",
    "owner_deleted_threads",
    "owner_sends",
    "pending_delegations",
    "pending_delegations_import",
    // 1.0.9 phone tools and share and ask (server/phones/): created only while the flag is on, so absent from most files
    "phone_ask_revocations",
    "phone_ask_optins",
    "phone_receipts",
    "phone_registrations",
    "phone_revocations",
    "project_card_delivery_owed",
    "restore_holds",
    "room_request_backfills",
    "room_request_dismissal_receipts",
    "room_request_owed",
    "room_request_retry",
    "room_request_status",
    "seg",
    "send_restore_generation",
    "shared_drain_sweep",
    "shared_ready_teams",
    "shared_request_events",
    "thread_key",
    "transcript_index_state",
    "turn_first",
    "turn_source_copies",
    "turn_source_holds",
    // bot email (server/email/email-store.ts), 1.0.9
    "email_bindings",
    "email_event_cursor",
    "email_events",
    "email_parks",
    "email_payloads",
    "email_policy_sync",
    "email_sends",
    "email_tombstones",
    "email_trust",
    "email_trusted",
    // venue posts (server/venue-post-held.ts), 1.0.18
    "venue_posts",
    // cross-chat share cards (server/room-shares-schema.ts), 1.0.18
    "room_shares",
    // spoken replies (server/tts/reply-schema.ts), 1.0.18
    ...SPEECH_TABLES_AFTER_117,
    // the memory index's durable stop and its reset (server/memory/schema.ts index_overrun), 1.0.18 MEMW
    "index_overrun",
  ],
});

/** Thrown (as the `code` of an Error) when open owner sends or restore holds exist: dropping their tables would lose the owner's words or delivery debt. */
export const DOWNGRADE_WORK_PENDING = "DOWNGRADE_WORK_PENDING";
/** Thrown when a finished card's result is still owed to its project room: the owed row and its payload are the only record of that delivery. */
export const DOWNGRADE_CARD_DELIVERY_OWED = "DOWNGRADE_CARD_DELIVERY_OWED";
export const CARD_DELIVERY_OWED_LINE = "Some card results have not reached their room yet. Reopen this version of Murage to retry delivery, then try again.";
/** Thrown (as the `code`) while an owner restore has not finished (restore-job.json armed, captured or swapped, or unreadable): an older build opened in that
 *  window writes into the database the restore still owes preparation, and the next start of this build would then prepare over those writes. */
export const DOWNGRADE_RESTORE_OPEN = "DOWNGRADE_RESTORE_OPEN";
export const RESTORE_OPEN_LINE = "A restore has not finished. Open this version of Murage to finish recovery, then try going back to the earlier version.";
/** Read-only. Refuses (DOWNGRADE_RESTORE_OPEN) while restoreWindowOpen(dataDir) says a restore may still be changing the install; it fails closed on an
 *  unreadable journal. Only the journal counts: marks left in the file with no journal on disk do not block. The caller runs it under the offline lease and
 *  before its first write. */
export function assertNoRestoreWindowOpen(dataDir: string): void {
  if (restoreWindowOpen(dataDir)) throw Object.assign(new Error(RESTORE_OPEN_LINE), { code: DOWNGRADE_RESTORE_OPEN });
}
/** Thrown (as the `code`) when hand-offs are held for the owner: going back would drop work the owner has not decided. */
export const DOWNGRADE_HANDOFFS_HELD = "DOWNGRADE_HANDOFFS_HELD";
/** Thrown (as the `code`, "DOWNGRADE_VOICE_FINISHING_<minutes left, 1 to 99>") while a spoken reply is still held or inside its rate window
 *  (speechCooldownUntil). The recovery worker carries only a code, so the minutes ride in it (electron/prepare-voice-finishing.mjs reads them). */
export const DOWNGRADE_VOICE_FINISHING = "DOWNGRADE_VOICE_FINISHING";
export const INTERRUPTED_BY_REINSTALL = "interrupted by the reinstall";

export interface AppSchemaDowngrade {
  /** Handoffs written back to delegations.json for 1.0.1 to run (waiting ones, and ones whose start was cut short before the provider took the turn). */
  exported: number;
  /** Handoffs whose turn the provider had taken: they get an "interrupted by the reinstall" receipt and are not run again. */
  interrupted: number;
  /** Objects dropped, and manifest tables rebuilt. */
  dropped: number;
  rebuilt: number;
}

const has = (db: DatabaseSync, type: string, name: string): boolean => Boolean(db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE type=? AND name=?").get(type, name));
const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const BUSY_FALLBACK_MS = 5 * 60_000;

/** Every supported downgrade target predates the separate 1.0.19 opt-in table.
 * Carry the latest choice into the legacy registration field before dropping
 * it: otherwise a later upgrade could backfill stale consent from that field. */
export function downgradePhoneAskOptIns(db: DatabaseSync): void {
  if (!has(db, "table", "phone_ask_optins")) return;
  beginWrite(db, "phone_optin_downgrade");
  try {
    if (has(db, "table", "phone_registrations")) {
      db.exec(`UPDATE phone_registrations SET body=json_set(body, '$.deviceIdOptIn',
        json(CASE (SELECT opted_in FROM phone_ask_optins WHERE device_id=phone_registrations.device_id)
          WHEN 1 THEN 'true' ELSE 'false' END))
        WHERE EXISTS (SELECT 1 FROM phone_ask_optins WHERE device_id=phone_registrations.device_id)
          AND CASE WHEN json_valid(body) THEN json_type(body)='object' ELSE 0 END`);
    }
    db.exec("DROP TABLE phone_ask_optins");
    endWrite(db, "phone_optin_downgrade");
  } catch (error) {
    undoWrite(db, "phone_optin_downgrade");
    throw error;
  }
}

/** Exact pre-pack table shape: old inspectors compare the SQL as well as the columns. */
export const PENDING_DELEGATIONS_PRE_PACK_DDL = `CREATE TABLE pending_delegations (id TEXT PRIMARY KEY NOT NULL,
  source_thread_id TEXT NOT NULL,
  to_bot_id TEXT NOT NULL,
  from_bot_id TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('fresh','busy','parked','started')),
  retry_at INTEGER,
  item TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'legacy' CHECK(origin IN ('owner','room','shared','legacy')),
  target_thread_id TEXT,
  turn_key TEXT,
  started_at INTEGER,
  accepted_turn_id TEXT,
  start_attempts INTEGER,
  submitted_at INTEGER,
  evidence_at INTEGER)`;

/** Remove the 1.0.19 approval boundary before an older binary opens messages.
 * Cancel first while records and guards still exist; DDL and cancellation share
 * one transaction, so a crash leaves either the complete boundary or none. */
export function downgradeApprovals(db: DatabaseSync): void {
  beginWrite(db, "approval_downgrade");
  try {
    cancelOpenRecords(db, "Cancelled (version change)");
    for (const name of APPROVAL_OBJECTS.triggers) db.exec(`DROP TRIGGER IF EXISTS ${quoted(name)}`);
    for (const name of APPROVAL_OBJECTS.indexes) db.exec(`DROP INDEX IF EXISTS ${quoted(name)}`);
    for (const name of APPROVAL_OBJECTS.tables) db.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
    endWrite(db, "approval_downgrade");
  } catch (error) { undoWrite(db, "approval_downgrade"); throw error; }
}

/** 1.0.18's backup inspector rejects the new phone admission evidence column.
 * The shared read-only downgrade preflight has already held unfinished sends. */
export function downgradeOwnerSendProof(db: DatabaseSync): void {
  if (!has(db, "table", "owner_sends") || !db.prepare("PRAGMA table_info(owner_sends)").all().some(column => column.name === "via_proof")) return;
  beginWrite(db, "owner_send_proof_downgrade");
  try {
    db.exec("ALTER TABLE owner_sends DROP COLUMN via_proof");
    endWrite(db, "owner_send_proof_downgrade");
  } catch (error) { undoWrite(db, "owner_send_proof_downgrade"); throw error; }
}

/** Every older build lacks room_requests.parked_refusal (1.0.19), and its backup inspector refuses a table that has it. A spend park goes back to
 * the form those builds wrote and read (refusal='spend_limit' beside its retry row, which stays), then the column leaves. It is the last column,
 * so the drop restores the text the table had before it was appended. A second run finds nothing to do. */
export function downgradeRoomRequestPark(db: DatabaseSync): void {
  if (!has(db, "table", "room_requests")) return;
  const present = new Set(db.prepare("PRAGMA table_info(room_requests)").all().map(column => String(column.name)));
  if (!present.has("parked_refusal") && !present.has("sender_subject")) return;
  beginWrite(db, "room_request_park_downgrade");
  try {
    // q1026-h122-transcript (1.0.26, appended after parked_refusal, so it leaves first): no older build reads the sender context
    if (present.has("sender_subject")) db.exec("ALTER TABLE room_requests DROP COLUMN sender_subject");
    if (!present.has("parked_refusal")) { endWrite(db, "room_request_park_downgrade"); return; }
    db.exec("UPDATE room_requests SET refusal=parked_refusal WHERE parked_refusal IS NOT NULL AND state='queued' AND refusal='retained_unresolved'");
    // the trigger reads the column: it goes first
    db.exec("DROP TRIGGER IF EXISTS room_request_park_left");
    db.exec("ALTER TABLE room_requests DROP COLUMN parked_refusal");
    endWrite(db, "room_request_park_downgrade");
  } catch (error) { undoWrite(db, "room_request_park_downgrade"); throw error; }
}

function hasEmailSendSource(db: DatabaseSync): boolean {
  return has(db, "table", "email_sends") && db.prepare("PRAGMA table_info(email_sends)").all().some(column => column.name === "source_routine");
}

/** An older build cannot recheck the routine's authority on an unfinished send. */
export function assertNoOpenRoutineSendsForDowngrade(db: DatabaseSync): void {
  if (hasEmailSendSource(db) && db.prepare(`SELECT 1 FROM email_sends WHERE source_routine IS NOT NULL AND state NOT IN (${FINISHED_SEND_STATES.map(state => `'${state}'`).join(',')}) LIMIT 1`).get())
    throw Object.assign(new Error(DOWNGRADE_WORK_PENDING), { code: DOWNGRADE_WORK_PENDING });
}

/** Older backup readers need the earlier table definition once every routine send has settled. */
export function downgradeEmailSendSource(db: DatabaseSync): void {
  assertNoOpenRoutineSendsForDowngrade(db);
  if (hasEmailSendSource(db)) db.exec("ALTER TABLE email_sends DROP COLUMN source_routine");
}

/** Older builds do not know pack metadata or the owner-rooted proof column.
 * Keep the queue's rows, rowids, indexes and guards in one atomic step. */
export function downgradeDelegationPacks(db: DatabaseSync): void {
  beginWrite(db, "delegation_pack_downgrade");
  try {
    const present = has(db, "table", "pending_delegations")
      ? (db.prepare("PRAGMA table_info(pending_delegations)").all() as Array<{ name: string }>).map(column => column.name) : [];
    if (present.includes("owner_rooted")) {
      // Cross-table handoff triggers would otherwise follow the temporary rename.
      const dependents = (db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND (type='trigger' OR (type='index' AND tbl_name='pending_delegations'))").all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>)
        .filter(item => item.tbl_name === "pending_delegations" || /\bpending_delegations\b/i.test(item.sql));
      for (const item of dependents) db.exec(`DROP ${item.type.toUpperCase()} ${quoted(item.name)}`);
      db.exec("ALTER TABLE pending_delegations RENAME TO pending_delegations__pack");
      db.exec(PENDING_DELEGATIONS_PRE_PACK_DDL);
      const kept = (db.prepare("PRAGMA table_info(pending_delegations)").all() as Array<{ name: string }>).map(column => quoted(column.name)).join(",");
      db.exec(`INSERT INTO pending_delegations(rowid,${kept}) SELECT rowid,${kept} FROM pending_delegations__pack`);
      db.exec("DROP TABLE pending_delegations__pack");
      for (const item of dependents) db.exec(item.sql);
    }
    db.exec("DROP TABLE IF EXISTS delegation_packs");
    db.exec("DROP TABLE IF EXISTS handoff_status");
    endWrite(db, "delegation_pack_downgrade");
  } catch (error) {
    undoWrite(db, "delegation_pack_downgrade");
    throw error;
  }
}

/** What a development build of 1.0.18 (136524a79, never released) left in a file: the span triggers, the column and its two state rows. */
export const DEV_TURN_SPAN = Object.freeze({ triggers: ["turn_last_msg", "turn_last_fill"], column: "last_rowid", state: ["turn_last_floor", "turn_last"] });
/** Clears those objects at open, before the turn index is built. One sqlite_schema read and no write on every other file. */
export function removeDevTurnSpan(db: DatabaseSync): boolean {
  const triggers = DEV_TURN_SPAN.triggers.filter(name => has(db, "trigger", name));
  const column = has(db, "table", "turn_first") && (db.prepare("PRAGMA table_info(turn_first)").all() as Array<{ name: string }>).some(row => row.name === DEV_TURN_SPAN.column);
  const stateTable = has(db, "table", "transcript_index_state");
  const state = stateTable && db.prepare("SELECT 1 AS x FROM transcript_index_state WHERE name IN (?, ?)").get(...DEV_TURN_SPAN.state) !== undefined;
  if (!triggers.length && !column && !state) return false;
  beginWrite(db, "turn_span_cleanup");
  try {
    for (const name of triggers) db.exec(`DROP TRIGGER ${quoted(name)}`);
    if (column) db.exec(`ALTER TABLE turn_first DROP COLUMN ${DEV_TURN_SPAN.column}`);
    if (state) db.prepare("DELETE FROM transcript_index_state WHERE name IN (?, ?)").run(...DEV_TURN_SPAN.state);
    endWrite(db, "turn_span_cleanup");
  } catch (error) {
    undoWrite(db, "turn_span_cleanup");
    throw error;
  }
  return true;
}

/** The card tables 1.0.18 makes at every open (database.ts): the held Post in… posts (venue-post-held.ts) and the cross-chat share
 *  cards (room-shares-schema.ts). No earlier build knows them, and 1.0.2's database check refuses an object it does not know, so they
 *  leave whatever the target, indexes first, in one transaction (a savepoint inside the caller's). Each row is a view of a card in a
 *  transcript; the card message itself stays, and a later 1.0.18 start makes the empty tables again. Idempotent. */
export const CARD_TABLES_AFTER_117 = Object.freeze({ indexes: ["venue_posts_open", "room_shares_status"], tables: ["venue_posts", "room_shares"] });
/** A held Post in… post (state held, or posting: a boot moves a cut-short post back to held, venue-post-held.ts recoverVenuePosts) is the only
 *  copy of the bot's full post while the owner has not answered it (the card in the transcript keeps a preview), so the downgrade refuses
 *  while one is open, before any change (installation-memory-downgrade.ts runs this on its read-only probe first). A room share needs no
 *  such check: every start of 1.0.18 discards the live drafts and settles an interrupted Share (room-shares.ts recoverRoomShares).
 *  Every row goes, 'shared' ones too, and only metadata goes with it (query, nonce, stable_id, status; a shared row's excerpts are
 *  already '[]'). The shared line is a message and stays, and its "Shared from…" label reads message.sharedFrom, not the row. The ask card
 *  stays too; its state line (Shared, Declined, Closed) comes from the row, so a card with no row falls back to the "closed" line
 *  (RoomShareCard.tsx, on a 404 only). */
export function assertNoHeldVenuePosts(db: DatabaseSync): void {
  if (!has(db, "table", "venue_posts")) return;
  const open = Number((db.prepare("SELECT COUNT(*) AS n FROM venue_posts WHERE state IN ('held','posting')").get() as { n: number }).n);
  if (open > 0) throw Object.assign(new Error(`You have ${open} post${open === 1 ? "" : "s"} from a bot still waiting for your answer. Post or decline ${open === 1 ? "it" : "them"}, then try again.`), { code: DOWNGRADE_WORK_PENDING });
}
export function downgradeCardTablesTo117(db: DatabaseSync): { dropped: number } {
  let dropped = 0;
  const outer = db.isTransaction;
  db.exec(outer ? "SAVEPOINT card_tables_downgrade" : "BEGIN IMMEDIATE");
  try {
    assertNoHeldVenuePosts(db);
    const indexes = CARD_TABLES_AFTER_117.indexes.filter(name => has(db, "index", name));
    const tables = CARD_TABLES_AFTER_117.tables.filter(name => has(db, "table", name));
    dropped = indexes.length + tables.length;
    for (const name of indexes) db.exec(`DROP INDEX ${quoted(name)}`);
    for (const name of tables) db.exec(`DROP TABLE ${quoted(name)}`);
    db.exec(outer ? "RELEASE card_tables_downgrade" : "COMMIT");
  } catch (error) {
    try { if (outer) { db.exec("ROLLBACK TO card_tables_downgrade"); db.exec("RELEASE card_tables_downgrade"); } else db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
  return { dropped };
}
/** The moment before which a 1.0.18 start would not admit new speech: the latest account hold, the end of the rate window of the newest
 *  attempt (reserved_at + 10 minutes covers both the per-minute and the per-message caps, reply-state.ts reserve), and, for an attempt
 *  still reserved or streaming, ten minutes from now (the hold every start gives it, reply-state.ts boot). 0 when nothing holds.
 *  `now` never runs behind the speech clock. */
export function speechCooldownUntil(db: DatabaseSync, now: number): number {
  let until = 0;
  if (has(db, "table", "speech_clock")) now = Math.max(now, Number((db.prepare("SELECT value FROM speech_clock WHERE id=1").get() as { value?: number } | undefined)?.value ?? 0));
  if (has(db, "table", "speech_accounts")) until = Math.max(until, Number((db.prepare("SELECT coalesce(max(hold_until),0) AS v FROM speech_accounts").get() as { v: number }).v));
  if (has(db, "table", "speech_attempts")) {
    until = Math.max(until, Number((db.prepare("SELECT coalesce(max(reserved_at),0) AS v FROM speech_attempts").get() as { v: number }).v) + 600_000);
    if (db.prepare("SELECT 1 AS x FROM speech_attempts WHERE state IN ('reserved','streaming') LIMIT 1").get()) until = Math.max(until, now + 600_000);
  }
  return until > now ? until : 0;
}
/** Astra r5 / MurageMain ruling: an attempt left reserved or streaming by a crash would make speechCooldownUntil answer now + 10 minutes on
 *  EVERY call, so a build that cannot start (the reason to downgrade) would be refused forever. Before the refusal, the downgrade therefore
 *  durably does what a start does (reply-state.ts boot): the attempt becomes interrupted and its account holds ten minutes from now, in one
 *  transaction of its own. The refusal then ends ten minutes later, and a second downgrade inside those ten minutes finds no attempt in
 *  flight, changes nothing and does not move the hold. The `now` term in speechCooldownUntil stays, so a live reply is still never
 *  dropped. Returns how many attempts it marked (0 when none, or when the speech tables are absent). */
export function markInFlightSpeechInterrupted(db: DatabaseSync, now = Date.now()): number {
  if (!has(db, "table", "speech_attempts") || !has(db, "table", "speech_accounts")) return 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const open = Number((db.prepare("SELECT COUNT(*) AS n FROM speech_attempts WHERE state IN ('reserved','streaming')").get() as { n: number }).n);
    if (open === 0) { db.exec("COMMIT"); return 0; }
    const clock = has(db, "table", "speech_clock") ? Number((db.prepare("SELECT value FROM speech_clock WHERE id=1").get() as { value?: number } | undefined)?.value ?? 0) : 0;
    db.prepare("UPDATE speech_accounts SET hold_until=max(hold_until,?) WHERE account_scope_id IN (SELECT account_scope_id FROM speech_attempts WHERE state IN ('reserved','streaming'))").run(Math.max(now, clock) + 600_000);
    db.exec("UPDATE speech_attempts SET state='interrupted',outcome='boot' WHERE state IN ('reserved','streaming')");
    db.exec("COMMIT");
    return open;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
}
/** Refuses (DOWNGRADE_VOICE_FINISHING_<minutes>) while speechCooldownUntil is ahead: the speech tables are the only record of those holds
 *  and rate windows, so the downgrade waits for them to pass rather than drop them. After that a downgrade and return loses nothing an
 *  ordinary restart keeps. Reads only. The memory downgrade runs it on its read-only probe before any change, and the speech step again. */
export function assertNoSpeechHeld(db: DatabaseSync, now = Date.now()): void {
  const until = speechCooldownUntil(db, now);
  if (until <= 0) return;
  const minutes = Math.min(99, Math.max(1, Math.ceil((until - now) / 60_000)));
  throw Object.assign(new Error(`Murage is finishing a voice reply. Try again in about ${minutes} min.`), { code: `${DOWNGRADE_VOICE_FINISHING}_${minutes}` });
}
/** The spoken-reply tables leave whatever the target, indexes first, in one transaction (a savepoint inside the caller's). They hold
 *  metadata only, never source text, audio or a credential (reply-schema.ts), and no work: every 1.0.18 start interrupts any attempt and
 *  closes any session (reply-state.ts boot), so nothing is owed. A later 1.0.18 start makes them again, empty. Idempotent. Refuses first while a hold or rate window is ahead
 *  (assertNoSpeechHeld). */
export function downgradeSpeechTablesTo117(db: DatabaseSync, now = Date.now()): { dropped: number } {
  let dropped = 0;
  const outer = db.isTransaction;
  db.exec(outer ? "SAVEPOINT speech_tables_downgrade" : "BEGIN IMMEDIATE");
  try {
    assertNoSpeechHeld(db, now);
    const indexes = SPEECH_INDEXES_AFTER_117.filter(name => has(db, "index", name));
    const tables = SPEECH_TABLES_AFTER_117.filter(name => has(db, "table", name));
    dropped = indexes.length + tables.length;
    for (const name of indexes) db.exec(`DROP INDEX ${quoted(name)}`);
    for (const name of tables) db.exec(`DROP TABLE ${quoted(name)}`);
    db.exec(outer ? "RELEASE speech_tables_downgrade" : "COMMIT");
  } catch (error) {
    try { if (outer) { db.exec("ROLLBACK TO speech_tables_downgrade"); db.exec("RELEASE speech_tables_downgrade"); } else db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
  return { dropped };
}
const RECEIPTS_FILE = "delegation-receipts.json";
const MAX_RECEIPTS = 100;

/** The entry a 1.0.1 build reads for one queued handoff (`_loadPending`): the payload, ids and counters it validates, plus the busy and parked marks. */
function legacyEntry(row: Record<string, unknown>): Record<string, unknown> {
  let item: Record<string, unknown> = {};
  try { const parsed = JSON.parse(String(row.item)); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) item = parsed as Record<string, unknown>; } catch { /* an empty payload: the older loader drops an entry without a target and message */ }
  const entry: Record<string, unknown> = { ...item, id: row.id, toBotId: row.to_bot_id, ...(row.from_bot_id ? { fromBotId: row.from_bot_id } : {}) };
  if (row.phase === "busy") { entry.waitingOnBusy = true; entry.waitingSince = Number(row.retry_at ?? 0) - BUSY_FALLBACK_MS; }
  if (row.phase === "parked") { entry.unknownTarget = true; entry.unknownRetryAt = Number(row.retry_at ?? 0); }
  return entry;
}

function readJsonFile(path: string, dataDir: string, label: string): unknown {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");   // a read failure aborts the step with nothing changed
  try { return JSON.parse(text); } catch {
    // a leftover that cannot be parsed is kept as evidence, never merged and never dropped silently
    const quarantine = join(dataDir, "recovery-quarantine");
    mkdirSync(quarantine, { recursive: true, mode: 0o700 });
    renameSync(path, join(quarantine, `${label}.unreadable-${Date.now()}.json`));
    return undefined;
  }
}

/** What 1.0.2 holds that 1.0.1 cannot take back: the owner's words still waiting in a send, and results or requests a restore is keeping on hold. */
function pendingOwnerWork(db: DatabaseSync): number {
  let n = 0;
  if (has(db, "table", "owner_sends")) n += Number((db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE NOT ((status IN ('started','delivered','cancelled') OR (status IN ('unconfirmed','failed') AND message_id IS NOT NULL)) AND text='')").get() as { n: number }).n);
  if (has(db, "table", "restore_holds")) n += Number((db.prepare("SELECT COUNT(*) AS n FROM restore_holds").get() as { n: number }).n);
  return n;
}

/** The 1.0.9 phone objects every older build lacks: the four phone tables and the owner_sends columns a phone's share or ask line uses. They leave first,
 * whatever the target (installation-memory-downgrade.ts), so a downgraded messages.db holds the text the older build creates and its restore check accepts.
 * A phone line still waiting to send is refused (dropping queue_only would turn a line that only fills the composer into one that sends). Idempotent. */
/** owner_sends as 1.0.2 creates it (the text its backup check and a fresh install hold): the table before 1.0.9's phone columns. */
const OWNER_SENDS_102_DDL = `CREATE TABLE owner_sends (
  seq INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('bot','group')),
  owner_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  send_id TEXT,
  queue_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  text TEXT,
  prompt TEXT,
  reply_to_id TEXT,
  origin TEXT,
  mode TEXT,
  responder_id TEXT,
  existing_message_id TEXT,
  message_id TEXT,
  status TEXT NOT NULL,
  dispatched INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  notice TEXT,
  restore_held INTEGER NOT NULL DEFAULT 0,
  restore_gen TEXT,
  stopped INTEGER NOT NULL DEFAULT 0,
  stop_gen TEXT,
  action_id TEXT,
  turn_id TEXT
)`;
export const PHONE_OWNER_SENDS_COLUMNS = Object.freeze(["via", "queue_only", "via_device", "attachments", "via_proof"]);
/** Refuses (DOWNGRADE_WORK_PENDING) while any phone line is still waiting to send: a row that carries any of owner_sends's phone columns and is not
 * yet delivered, cancelled or answered with its text gone. Reads only. The memory downgrade runs it before its first change, and the phone step runs it again. */
export function assertNoPendingPhoneWork(db: DatabaseSync): void {
  if (!has(db, "table", "owner_sends")) return;
  const present = new Set((db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>).map(column => column.name));
  const phone = [["queue_only", "queue_only=1"], ["via", "via IS NOT NULL"], ["via_device", "via_device IS NOT NULL"], ["attachments", "attachments IS NOT NULL"], ["via_proof", "via_proof IS NOT NULL"]]
    .filter(([name]) => present.has(name!)).map(([, test]) => test);
  if (phone.length === 0) return;
  const open = Number((db.prepare(`SELECT COUNT(*) AS n FROM owner_sends WHERE (${phone.join(" OR ")}) AND NOT ((status IN ('started','delivered','cancelled') OR (status IN ('unconfirmed','failed') AND message_id IS NOT NULL)) AND text='')`).get() as { n: number }).n);
  if (open > 0) throw Object.assign(new Error(`You have ${open} message${open === 1 ? "" : "s"} from a phone still waiting to send. Send or cancel ${open === 1 ? "it" : "them"}, then try again.`), { code: DOWNGRADE_WORK_PENDING });
}

export const SEND_RECORD_LINE = "Some messages here were sent again after a sign-in or turned down after they looked sent, and 1.0.18 and earlier can't keep that record, so Murage can't go back that far. Nothing was changed. To go back, choose Help > Prepare to reinstall Murage 1.0.24.";
/** Refuses (DOWNGRADE_WORK_PENDING, reason "send-record") while some owner_sends row holds isolated=1 (a send re-run after a sign-in) or
 * late_refused=1 (a send turned down after it looked sent). The step back has to drop both columns, or 1.0.17/1.0.18 refuse the file, and the rows
 * never settle further, so they refuse for good and the owner is pointed at 1.0.24 (it keeps both). Reads only; the memory downgrade's preflight runs it. */
export function assertNoSendRecordsOlderBuildsLose(db: DatabaseSync): void {
  if (!has(db, "table", "owner_sends")) return;
  const present = new Set(db.prepare("PRAGMA table_info(owner_sends)").all().map(column => String(column.name)));
  const flagged = ["isolated", "late_refused"].filter(name => present.has(name)).map(name => `${name}=1`);
  if (flagged.length > 0 && db.prepare(`SELECT 1 FROM owner_sends WHERE ${flagged.join(" OR ")} LIMIT 1`).get())
    throw Object.assign(new Error(SEND_RECORD_LINE), { code: DOWNGRADE_WORK_PENDING, reason: "send-record" });
}

/** 1.0.17/18 understand phone send rows but predate ask admission evidence.
 * Keep every send and its phone metadata; remove only the unsupported proof.
 * Pending proof-bearing work must settle before any authority is discarded. */
export function downgradeOwnerSendAskProof(db: DatabaseSync): void {
  if (!has(db, "table", "owner_sends")) return;
  const present = new Set(db.prepare("PRAGMA table_info(owner_sends)").all().map(column => String(column.name)));
  assertNoSendRecordsOlderBuildsLose(db);
  beginWrite(db, "owner_send_proof_downgrade");
  try {
    assertNoPendingPhoneWork(db);
    if (present.has("via_proof")) db.exec("ALTER TABLE owner_sends DROP COLUMN via_proof");
    // q1026-h122-transcript (1.0.26): no older build reads or accepts the sender context; its rows read as every older build showed them, to anyone
    if (present.has("sender_subject")) db.exec("ALTER TABLE owner_sends DROP COLUMN sender_subject");
    // Old inspectors reject these newer columns even when they hold no rows. imgCHS5 (MC63 19:31Z): no row holds either flag here (refused
    // above), so there is no isolation or late-refusal evidence to lose and both leave on a settled queue too, as on an empty one.
    for (const column of ["isolated", "late_refused"])
      if (present.has(column)) db.exec(`ALTER TABLE owner_sends DROP COLUMN ${column}`);
    endWrite(db, "owner_send_proof_downgrade");
  } catch (error) { undoWrite(db, "owner_send_proof_downgrade"); throw error; }
}

export function downgradePhoneObjectsTo108(db: DatabaseSync, hooks: { beforeDrop?: (table: string) => void } = {}): { tables: number; columns: number } {
  let tables = 0, columns = 0;
  assertNoPendingPhoneWork(db);
  // The revocations are set aside beside messages.db before anything changes, so a phone removed while its jobs token was still on disk (or an ask
  // generation that was revoked) stays barred after a later upgrade. The files only grow, so writing them ahead of the transaction is harmless. A file
  // that cannot be written (or read, when one is already there) stops the downgrade with nothing changed.
  if (has(db, "table", "phone_revocations")) {
    const rows = db.prepare("SELECT device_id, revoked_at, reason FROM phone_revocations").all() as unknown as TombstoneRow[];
    const path = tombstonePathFor(db);
    if (rows.length > 0 && path !== null) mergeIntoTombstone(path, rows);
  }
  if (has(db, "table", "phone_ask_revocations")) {
    const rows = db.prepare("SELECT device_id, through FROM phone_ask_revocations").all() as unknown as AskTombstoneRow[];
    const path = askTombstonePathFor(db);
    if (rows.length > 0 && path !== null) mergeIntoAskTombstone(path, rows);
  }
  const present = has(db, "table", "owner_sends")
    ? (db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>).map(column => column.name) : [];
  const mine = PHONE_OWNER_SENDS_COLUMNS.filter(name => present.includes(name));
  // One transaction: the owner_sends rebuild and the four drops stand together or not at all, so a failure never leaves a file that lost its
  // revocation tables but is still 1.0.9. The two revocation tables go last.
  const outer = db.isTransaction;
  if (!outer) db.exec("BEGIN IMMEDIATE");
  else db.exec("SAVEPOINT phone_downgrade");
  try {
    if (mine.length > 0) {
      // DROP COLUMN would leave the definition's closing bracket joined to the last column, which is not the text 1.0.2 creates: the table is rebuilt
      // under its own name to 1.0.2's definition, every other column and row kept, and its indexes made again.
      const dependents = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name='owner_sends' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as Array<{ type: string; name: string; sql: string }>;
      for (const dependent of dependents) db.exec(`DROP ${dependent.type.toUpperCase()} ${quoted(dependent.name)}`);
      db.exec("ALTER TABLE owner_sends RENAME TO owner_sends__phone");
      db.exec(OWNER_SENDS_102_DDL);
      const kept = (db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>).map(column => column.name).filter(name => present.includes(name)).map(quoted).join(",");
      db.exec(`INSERT INTO owner_sends(${kept}) SELECT ${kept} FROM owner_sends__phone`);
      db.exec("DROP TABLE owner_sends__phone");
      for (const dependent of dependents) db.exec(dependent.sql);
      columns += mine.length;
    }
    for (const name of ["phone_receipts", "phone_registrations", "phone_ask_revocations", "phone_revocations"]) {
      if (!has(db, "table", name)) continue;
      hooks.beforeDrop?.(name);
      db.exec(`DROP TABLE ${quoted(name)}`);
      tables++;
    }
    db.exec(outer ? "RELEASE phone_downgrade" : "COMMIT");
  } catch (error) {
    try { db.exec(outer ? "ROLLBACK TO phone_downgrade; RELEASE phone_downgrade" : "ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
  return { tables, columns };
}

/** What the owner reads when going back is refused because a finished hand-off's reply is still on its way (the next start of Murage delivers it). */
export const OWED_REPLIES_LINE = "A teammate's reply is still on its way to its conversation. Open Murage once so it arrives, then try going back to the earlier version.";
/** Receipts that still owe their source conversation a line (delegations.ts: `reply` is kept until the line is written). Read only: an unreadable file is the
 * merge's business below. */
function owedHandoffReplies(dataDir: string): number {
  const path = join(dataDir, RECEIPTS_FILE);
  if (!existsSync(path)) return 0;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(raw) ? raw.filter((r) => r && typeof r === "object" && (r as { reply?: unknown }).reply !== undefined).length : 0;
  } catch { return 0; }
}
/** What the owner reads when going back is refused because a conversation switch could not be finished. */
export const BRANCH_CHANGE_LINE = "A change to an edited conversation is still being finished. Open Murage once and wait a minute, then try going back to the earlier version.";
/** What the owner reads when going back is refused because hand-offs are held for them. */
export const HELD_HANDOFFS_LINE = "Some hand-offs are waiting for you. Send again or dismiss them, then try going back to the earlier version.";
/** Hand-offs held for the owner: started rows with no start time (pd_held). */
function heldHandoffs(db: DatabaseSync): number {
  if (!has(db, "table", "pending_delegations")) return 0;
  return Number((db.prepare("SELECT COUNT(*) AS n FROM pending_delegations WHERE phase='started' AND started_at IS NULL").get() as { n: number }).n);
}

/** The owner-state refusals of 1.0.1's step, run read-only by the memory downgrade's PREFLIGHT on EVERY target before anything is written
 * (design PIPPERF-DOWNGRADE13-rule.md): a send or restore hold still keeping the owner's words or a delivery, a finished card's result
 * still owed to its project room, a hand-off held for the owner, a finished hand-off whose reply is not yet in its conversation. Reads only. */
export function assertNoOwedWorkForDowngrade(db: DatabaseSync, dataDir: string): void {
  // The direct application-schema entry point needs the same read-only guard
  // as the full memory downgrade: an applying write may still have an effect.
  if (has(db, "table", "own_write_holds") && db.prepare("SELECT 1 FROM own_write_holds WHERE state='applying' LIMIT 1").get()) {
    throw Object.assign(new Error("A reviewed change may still be running. Check its result before downgrading."), { code: DOWNGRADE_WORK_PENDING, reason: "write-applying" });
  }
  const pending = pendingOwnerWork(db);
  if (pending > 0) {
    throw Object.assign(new Error(`You have ${pending} message${pending === 1 ? "" : "s"} still waiting to send or restore. Send or cancel ${pending === 1 ? "it" : "them"}, then try again.`), { code: DOWNGRADE_WORK_PENDING });
  }
  // a finished card's result still on its way to the project room: dropping the table would lose the delivery 1.0.1 has no way to resume
  if (has(db, "table", "project_card_delivery_owed") && Number((db.prepare("SELECT COUNT(*) AS n FROM project_card_delivery_owed").get() as { n: number }).n) > 0) {
    throw Object.assign(new Error(CARD_DELIVERY_OWED_LINE), { code: DOWNGRADE_CARD_DELIVERY_OWED });
  }
  // a hand-off held for the owner (Send again or Dismiss) has no form 1.0.1 can keep: it is never dropped, the owner decides it first
  if (heldHandoffs(db) > 0) throw Object.assign(new Error(HELD_HANDOFFS_LINE), { code: DOWNGRADE_HANDOFFS_HELD });
  // a finished hand-off whose reply is not yet in its conversation: 1.0.1 cannot deliver it, and its receipt is never replaced or cut while it owes the line
  if (owedHandoffReplies(dataDir) > 0) throw Object.assign(new Error(OWED_REPLIES_LINE), { code: DOWNGRADE_WORK_PENDING });
}

/** A long branch switch cut short (a crash) leaves memory sources half moved between the two branches, and dropping its queue would lose the place that
 * finishes it. Finish it first, a slice at a time (each slice its own short transaction); if a slice cannot run, nothing has been removed and the owner is
 * told. The memory downgrade runs it before its first removal on the way to 1.0.1 (the only step that drops the queue). */
export function finishBranchChangeForDowngrade(db: DatabaseSync, progress?: (slices: number) => void): void {
  if (!has(db, "table", "branch_change")) return;
  let slices = 0;
  try {
    while (runBranchChangeSlice(db)) progress?.(++slices);
  } catch {
    throw Object.assign(new Error(BRANCH_CHANGE_LINE), { code: DOWNGRADE_WORK_PENDING });
  }
}

/** Brings the application tables of messages.db back to what Murage 1.0.1 accepts, for "Prepare to reinstall Murage 1.0.1" (before the memory step,
 * server/installation-memory-downgrade.ts). The database is the truth until the final commit:
 *  1. it refuses (DOWNGRADE_WORK_PENDING) while a send or a restore hold still keeps the owner's words or a delivery, or while a hand-off is held for the
 *     owner (Send again or Dismiss): nothing is touched;
 *  2. every handoff row is read: waiting ones, and ones whose start was cut short before the provider was handed the turn (any origin), are merged BY ID
 *     into delegations.json (a leftover entry with the same id is replaced); ones the provider took or may have taken (accepted, submitted, or held for
 *     the owner) are never exported as runnable: the first two get an "interrupted by the reinstall" receipt in delegation-receipts.json, merged by id,
 *     and their leftover entries are removed;
 *  3. one BEGIN IMMEDIATE: retained room-request marks reset, the requests of exported hand-offs put back at queued (where 1.0.1 expects a waiting
 *     hand-off's), old stand-in records deleted, every object in APP_SCHEMA_102_ADDITIONS dropped (triggers, indexes, tables), any 1.0.1 table whose
 *     columns differ rebuilt from its executable original definition (schema-1.0.1.ts `ddl`); COMMIT.
 * A crash anywhere leaves the rows (or the finished result): a retry recomputes the same files and the same drops. */
export function downgradeApplicationSchemaTo101(db: DatabaseSync, dataDir: string, hooks: { beforeCommit?: () => void; branchChangeProgress?: (slices: number) => void } = {}): AppSchemaDowngrade {
  assertEmptySendAttemptTablesForDowngrade(db);
  assertEmptyMailboxCustodyForDowngrade(db);
  // (the memory downgrade already ran these in its preflight and its finish step; a direct caller gets them here, and the repeat is a no-op)
  assertNoRestoreWindowOpen(dataDir);
  assertNoHeldVenuePosts(db);
  assertNoOwedWorkForDowngrade(db, dataDir);
  finishBranchChangeForDowngrade(db, hooks.branchChangeProgress);
  let exported = 0, interrupted = 0;
  const exportedIds: string[] = [];
  if (has(db, "table", "pending_delegations")) {
    const file = join(dataDir, LEGACY_DELEGATIONS_FILE);
    const queue: Array<{ thread: string; entry: Record<string, unknown> }> = [];
    const gone = new Set<string>();   // ids the reinstalled build must not run
    const cut = new Map<string, Record<string, unknown>>();
    const receipts: Array<Record<string, unknown>> = [];
    const now = Date.now();
    for (const row of db.prepare("SELECT id, source_thread_id, to_bot_id, from_bot_id, phase, retry_at, item, origin, accepted_turn_id, submitted_at, started_at, target_thread_id, turn_key, evidence_at FROM pending_delegations ORDER BY rowid").iterate() as Iterable<Record<string, unknown>>) {
      const id = String(row.id);
      if (row.phase === "started") {
        // held: a restart already told the owner it may have started, and a receipt exists. Accepted, or handed to the provider (with or without a sign
        // that it ran): it may have run, so it is never exported as runnable. Only a start that never reached the provider is exported (below).
        if (row.started_at === null || row.started_at === undefined) { gone.add(id); continue; }
        if (row.accepted_turn_id || row.submitted_at || row.evidence_at !== null) {
          gone.add(id);
          receipts.push({ id, sourceThreadId: row.source_thread_id, toBotId: row.to_bot_id, toBotName: row.to_bot_id, status: "failed", result: INTERRUPTED_BY_REINSTALL, finishedAt: now });
          interrupted++;
          continue;
        }
      }
      queue.push({ thread: String(row.source_thread_id), entry: legacyEntry(row) });
      cut.set(id, row);
      exportedIds.push(id);
    }
    // the file: what was already there stays (a leftover the import has not taken), minus what must not run, with these entries replacing same-id ones
    const out: Record<string, Array<Record<string, unknown>>> = {};
    const raw = readJsonFile(file, dataDir, "delegations");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [threadId, list] of Object.entries(raw as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        const kept = list.filter((value) => value && typeof value === "object" && !gone.has(String((value as { id?: unknown }).id)) && !cut.has(String((value as { id?: unknown }).id)));
        if (kept.length) out[threadId] = kept as Array<Record<string, unknown>>;
      }
    }
    for (const { thread, entry } of queue) (out[thread] ??= []).push(entry);
    exported = queue.length;
    if (exported > 0 || gone.size > 0) {
      if (Object.keys(out).length || existsSync(file)) {
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        writeFileAtomic(file, JSON.stringify(out, null, 2), { mode: 0o600 });
      }
    }
    if (receipts.length) {
      const path = join(dataDir, RECEIPTS_FILE);
      const existing = readJsonFile(path, dataDir, "delegation-receipts");
      const ids = new Set(receipts.map((r) => r.id));
      const merged = [...receipts, ...(Array.isArray(existing) ? existing.filter((r) => r && typeof r === "object" && !ids.has((r as { id?: unknown }).id)) : [])].slice(0, MAX_RECEIPTS);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(path, JSON.stringify(merged, null, 2), { mode: 0o600 });
    }
    if (exported > 0 || gone.size > 0 || receipts.length) syncDirectory(dataDir);
  }
  const foreignKeys = Number((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number } | undefined)?.foreign_keys ?? 0);
  if (foreignKeys) db.exec("PRAGMA foreign_keys=OFF");
  let dropped = 0, rebuilt = 0;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      assertEmptySendAttemptTablesForDowngrade(db);
      assertEmptyMailboxCustodyForDowngrade(db);
      if (has(db, "table", "room_requests")) {
        // a spend park (1.0.19 parked_refusal) goes back to the form 1.0.1 reads, refusal='spend_limit' beside its retry row, before the reset below
        if ((db.prepare("PRAGMA table_info(room_requests)").all() as Array<{ name: string }>).some(column => column.name === "parked_refusal")) {
          db.exec("UPDATE room_requests SET refusal=parked_refusal WHERE parked_refusal IS NOT NULL AND state='queued' AND refusal='retained_unresolved'");
        }
        // marks 1.0.2 wrote on requests that 1.0.1 would read as something else
        db.exec("UPDATE room_requests SET refusal=NULL WHERE refusal='retained_unresolved'");
        db.prepare("DELETE FROM room_requests WHERE group_id=?").run("owner-handoff");
        // A hand-off exported as runnable must find its request where 1.0.1 expects a waiting hand-off's: queued. One that 1.0.2 had dispatched
        // (running) would be marked unknown by 1.0.1's own boot sweep and the hand-off then cancelled without ever running.
        const requeue = db.prepare("UPDATE room_requests SET state='queued', dispatched_at=NULL, waiting_since=NULL WHERE id=? AND state IN ('running','waiting_owner')");
        for (const id of exportedIds) requeue.run(id);
      }
      // before transcript_index_state (the fill's place) is dropped: leave an index 1.0.1's own resume completes
      cancelOpenRecords(db, "Cancelled (version change)");
      trimUnfinishedSearchFill(db);
      dropRetiredSearchTables(db);
      // the counter triggers (app-write-revision.ts) are temporary triggers of this connection that write app_write_revision: they go before it
      dropWriteRevisionTriggers(db);
      // so are the sender context delete fences (sender-subject-store.ts), which write transcript_index_state
      dropSenderSubjectTriggers(db);
      for (const [type, names] of [["trigger", APP_SCHEMA_102_ADDITIONS.triggers], ["index", APP_SCHEMA_102_ADDITIONS.indexes], ["table", APP_SCHEMA_102_ADDITIONS.tables]] as const) {
        for (const name of names) {
          if (!has(db, type, name)) continue;
          db.exec(`DROP ${type.toUpperCase()} ${quoted(name)}`);
          dropped++;
        }
      }
      rebuilt = rebuildDifferingTables(db);
      hooks.beforeCommit?.();
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed out */ } throw error; }
  } finally { if (foreignKeys) db.exec("PRAGMA foreign_keys=ON"); }
  return { exported, interrupted, dropped, rebuilt };
}

/** 1.0.1 resumes the search index from its highest indexed rowid (backfillMessageSearchIndex: MAX(messages_fts_docsize.id)) and trusts every
 * row below it. 1.0.2's background fill keeps its own place instead (transcript_index_state 'search_fts', `cursor`), because a live write of an
 * unfinished run indexes its row beyond the history not yet filled. Dropping that place with the entries above it kept would leave the rows
 * between the cursor and the highest live entry out of 1.0.1's index for good. So with the fill unfinished, the entries above its cursor are
 * deleted: 1.0.1 resumes at the cursor and indexes everything after it again, the live rows included. The deletion costs the live entries
 * written since the fill began (a rowid range of the index), never the history. Inside the caller's transaction. Returns the entries deleted. */
export function trimUnfinishedSearchFill(db: DatabaseSync): number {
  if (!has(db, "table", "transcript_index_state") || !has(db, "table", "messages_fts")) return 0;
  const state = db.prepare("SELECT done, cursor FROM transcript_index_state WHERE name='search_fts'").get() as { done: number; cursor: number } | undefined;
  if (!state || Number(state.done) !== 0) return 0;
  return Number(db.prepare("DELETE FROM messages_fts WHERE rowid > ?").run(Number(state.cursor)).changes);
}

const shapeOf = (db: DatabaseSync, table: string): string =>
  JSON.stringify((db.prepare(`PRAGMA table_xinfo(${quoted(table)})`).all() as Array<Record<string, unknown>>)
    .map((column) => `${column.name}:${String(column.type).toUpperCase()}:${column.notnull}:${column.dflt_value}:${column.pk}:${column.hidden}`));

/** A 1.0.1 table whose columns are not one of the shapes 1.0.1 accepts (a column 1.0.2 appended) is rebuilt to the 1.0.1 definition, keeping the
 * columns both have, and its indexes and triggers are created again. Inside the caller's transaction. */
function rebuildDifferingTables(db: DatabaseSync): number {
  let rebuilt = 0;
  const byName = new Map<string, Schema101Object>(SCHEMA_1_0_1.map((object) => [object.name, object]));
  for (const object of SCHEMA_1_0_1) {
    if (object.type !== "table" || object.name.startsWith("messages_fts") || !has(db, "table", object.name)) continue;
    const shape = shapeOf(db, object.name);
    if (object.columns.some((accepted) => JSON.stringify(accepted) === shape)) continue;
    // the definition as 1.0.1 wrote it (comments and line breaks intact), never the normalized comparison text
    const latest = object.ddl;
    if (!latest) continue;
    // only a table that GREW (every column of the 1.0.1 shape is still there, in order, with more after): anything else is not a 1.0.2 change and is left to the inspector to refuse
    const wanted = (JSON.parse(JSON.stringify(object.columns[0] ?? [])) as string[]).map((column) => column.split(":")[0]);
    const present = (db.prepare(`PRAGMA table_info(${quoted(object.name)})`).all() as Array<{ name: string }>).map((column) => column.name);
    if (!wanted.length || wanted.some((column, index) => present[index] !== column) || present.length <= wanted.length) continue;
    const dependents = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL").all(object.name) as Array<{ type: string; name: string; sql: string }>;
    const keep = dependents.filter((dependent) => byName.has(dependent.name));
    for (const dependent of dependents) db.exec(`DROP ${dependent.type.toUpperCase()} ${quoted(dependent.name)}`);
    const old = `${object.name}__old`;
    db.exec(`ALTER TABLE ${quoted(object.name)} RENAME TO ${quoted(old)}`);
    db.exec(latest);
    const oldColumns = new Set((db.prepare(`PRAGMA table_info(${quoted(old)})`).all() as Array<{ name: string }>).map((column) => column.name));
    const common = (db.prepare(`PRAGMA table_info(${quoted(object.name)})`).all() as Array<{ name: string }>).map((column) => column.name).filter((column) => oldColumns.has(column));
    const list = common.map(quoted).join(",");
    db.exec(`INSERT INTO ${quoted(object.name)}(${list}) SELECT ${list} FROM ${quoted(old)}`);
    db.exec(`DROP TABLE ${quoted(old)}`);
    for (const dependent of keep) db.exec(dependent.sql);
    rebuilt++;
  }
  return rebuilt;
}

/** Every supported offline target predates by-reference intents and separate-file search.
 * Drops stay in one transaction; a failed downgrade can repeat this safely before its success stamp. */
export function downgradeMessageSearch(db: DatabaseSync): void {
  beginWrite(db, "downgrade_message_search");
  try {
    dropRetiredSearchTables(db);
    // Every supported older build stores FTS in messages.db. Its frozen
    // schema validator requires the virtual table and its four shadow tables.
    // A memory-only installation has no transcript table to index. Creating
    // external-content FTS there makes the following orphan check unreadable.
    const legacyFts = SCHEMA_1_0_1.find(object => object.name === "messages_fts")!;
    if (has(db, "table", "messages") && !has(db, "table", "messages_fts")) db.exec(legacyFts.ddl!);
    db.exec("DROP TABLE IF EXISTS search_intents");
    if (has(db, "table", "transcript_index_state")) {
      db.exec("DELETE FROM transcript_index_state WHERE name='search_owner'");
      db.exec("UPDATE transcript_index_state SET done=0,cursor=0,skipped=0 WHERE name='search_fts'");
    }
    endWrite(db, "downgrade_message_search");
  } catch (error) { undoWrite(db, "downgrade_message_search"); throw error; }
}

/** The Flux-space ledger is new in this port; every supported older release rejects these tables.
 * A used space must keep its deletion destinations until the owner deletes it and Flux confirms the erase. */
export const FLUX_MEMORY_TABLES_AFTER_118 = Object.freeze(["flux_space_meta", "flux_key_off", "flux_mem_used", "flux_mem_receipt", "flux_mem_owed", "flux_mem_tombstone", "flux_mem_limit", "flux_mem_proven", "flux_mem_forget_msg"]);
export function assertNoFluxMemoryForDowngrade(db: DatabaseSync): void {
  for (const table of ["flux_mem_used", "flux_mem_owed", "flux_mem_receipt"]) {
    if (has(db, "table", table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
      throw Object.assign(new Error("Flux memory still holds conversations from this version. Delete those conversations and let Flux finish forgetting them before going back to an older version."), { code: DOWNGRADE_WORK_PENDING });
  }
}
export function downgradeFluxMemoryTables(db: DatabaseSync): void {
  assertNoFluxMemoryForDowngrade(db);
  beginWrite(db, "flux_memory_downgrade");
  try {
    for (const table of FLUX_MEMORY_TABLES_AFTER_118) db.exec(`DROP TABLE IF EXISTS ${table}`);
    endWrite(db, "flux_memory_downgrade");
  } catch (error) { undoWrite(db, "flux_memory_downgrade"); throw error; }
}
