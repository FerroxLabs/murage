// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one durable record of every message an owner has sent to a bot or a room.
//
// Acceptance IS a row in the same SQLite file the transcript uses. The server
// answers a send only after that row has committed, so a message the person was
// told about can never be lost to a failed side file, an in-memory queue or a
// restart. A row carries:
//   - a UNIQUE sendId (the client's idempotency key): a repeat finds the row
//     and never becomes a second dispatch;
//   - a sequence number: per thread, rows are dispatched in that order, and a
//     message waits behind any earlier one that has not resolved;
//   - a durable "dispatched" marker, written BEFORE anything reaches the engine:
//     a crash after the marker and before the engine's answer leaves the row
//     "unconfirmed" and shown to the person, never silently sent again.
//
// Statuses
//   sending      accepted, the server is deciding whether to run, steer or queue it
//   queued       waiting for the bot or room to be free
//   dispatched   the marker is written; the engine submission is in flight
//   started      a turn began from it (the transcript holds the line)
//   delivered    folded into the running turn (a steer the engine accepted)
//   unconfirmed  the engine may or may not have the words; never re-sent
//   failed       refused before anything ran; same-ID retries return its immutable receipt
//   refused      accepted, then the bot or room could not start it. The words are kept and shown
//                (a chip with "Send again" and "Dismiss"), until the person does one of them
//   cancelled    the owner cancelled it while it waited; a retry stays cancelled
//
// STATE TABLE (the one place the rules live; every transition has a test in send-store.test.ts)
// The invariant: an accepted owner send's WORDS are kept (here, or in a committed transcript
// line) until EITHER a transcript line holding them is committed OR the owner dismisses it.
// No transition below may clear them earlier. A state that is not a transcript line is a chip
// (words + Send again / Dismiss) or the unconfirmed line.
//
//   from          to           who performs it                                 words live in after it
//   (none)        sending      accept(): HTTP send, bot path                   this row
//   (none)        queued       accept(status queued): room/bot queue           this row
//   (none)        refused      accept(status refused): a room-queue request    this row (chip)
//   (none)        cancelled    acceptTypedStop(): a typed stop (TYPED-STOP-107) none (born finished)
//                              the dispatcher could not start or closed
//   sending       dispatched   markDispatched(): before the engine is asked    this row
//   sending       queued       queue(): earlier send unresolved / bot busy     this row
//   sending       queued       recover(): startup, no marker was written       this row
//   queued        dispatched   markDispatchedMany(): the drain, before running this row
//   dispatched    started      settleWithLine(): line + state, one transaction the transcript line
//   dispatched    started      settle(): the line is found in the transcript   the transcript line
//   dispatched    delivered    settleWithLine(): engine steered it             the transcript line
//   dispatched    unconfirmed  settleWithLine(): engine may have it            transcript line + this row
//                                                                              (until the late answer or turn end)
//   dispatched    unconfirmed  settle(): the line could not be written         this row (recovery writes the line)
//   dispatched    refused      refuse(): the drain could not write the line /  this row (chip)
//                              the room could not start it
//   dispatched    refused      refuse(): the HTTP send ended in an error and   this row (chip); a retry of the
//                              no line holds the words (a bot that left, a     same send id replaces the chip,
//                              task that moved)                                a different one is its own chip
//   dispatched    failed       settle(failed, line): a transcript line holds   the transcript line
//                              the words (a failed row with no line is shown as a chip)
//   unconfirmed   refused      settle(refused): the engine refused late and    this row (chip)
//                              no line was ever written for the steer
//   (none)        refused      accept(status refused, queueId = the request's  this row (chip). Made by the
//                              id): an owner send the room closed (member or   closing transaction itself
//                              audience change, last member deleted, room       (CompletionHooks.ownerWords);
//                              gone, expiry, could not start, restart).         startup recovery makes any
//                              Not the owner's own cancel.                      that was missed
//   unconfirmed   queued       queue(): the engine proved it never took them   this row + the transcript line
//   started       queued       requeueStarted(): a drained start found its     this row + the transcript line
//                              thread taken and never ran; same seq
//   unconfirmed   delivered    settle(): the engine confirmed late             the transcript line
//   unconfirmed   failed       settle(failed, line): a later message passed it the transcript line
//   unconfirmed   (scrubbed)   scrub(): late answer over, line committed       the transcript line
//   queued        refused      refuse(): the bot/room could not start it, the  this row (chip)
//                              bot left, the drain could not append
//   queued/refused cancelled   cancel(): the OWNER cancels or dismisses        nowhere (the owner chose)
//   refused/failed (deleted)   retire()/accept(): only when the replacement    the replacement row
//                              attempt of the same sendId is accepted, or its
//                              transcript line is committed
//   started, delivered, cancelled, failed-with-line, scrubbed unconfirmed      pruneResolved(): after
//                              retention, in fixed-size batches                 the words are gone from the row
//
// Pruning is bounded: its batches read an index that holds only the prunable rows in age order
// (owner_sends_prunable), so one batch costs the batch, not the history.
//
// Pruning NEVER removes: sending, queued, dispatched, refused, an unconfirmed row that has not
// been scrubbed or is still in lateOpen (an ordering barrier), or a failed row that still holds
// words. It removes only terminal rows whose words are in a committed transcript line, or that
// the owner dismissed.
//
// The rule every transition obeys: a row never reaches a state that hides an
// accepted message unless the message's visible receipt (its transcript line) is
// committed in the SAME transaction, or the row's state is itself the receipt
// ("refused" shows as a chip). "started" and "delivered" therefore need the
// line's id, and the startup reconciliation (completeUnresolved) finishes any
// "dispatched" or "unconfirmed" row that has no line yet.

import { SendAttemptStore, attemptError, type AttemptSnapshot, type BindingKey, type CleanupEffect, resendAttempt, type AttemptResendRequest, type AuthorizedAttemptScope } from "./send-attempt-state.ts";
import { cancelRoomRequest, ROOM_QUEUE_STOP } from "./room-requests.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { schemaStep } from "./read-only-start.ts";
import { murageLine } from "./murage-line.ts";
import { type DatabaseSync, openSqlite } from "./sqlite-open.ts";
import { createHash, randomUUID } from "node:crypto";
import { afterCommit, txScopeBegin, txScopeEnd } from "./tx-scope.ts";
import { RESTORE_HOLDS_DDL } from "./restore-fence.ts";
import { deleteSpeechSendMarkers } from "./tts/reply-schema.ts";
import { withSecureDelete } from "./secure-delete.ts";
import { groupDeletionKey, ownerDeletedThread, OWNER_DELETIONS_DDL } from "./owner-deletions.ts";
import { forgetHeldRequest, forgetHeldSend, forgetHeldSql, forgetRefsTable, forgottenForEngine, recordForgetRefs, rekeySeqSendHolds } from "./forget-refs.ts";
import type { ForgetLine } from "./memory/forget-words-places.ts";
import { SEND_NOTICE_ENGLISH, sendNoticeActivityName, type SendNoticeCode } from "../shared/send-notice.ts";
import { isLockBusy, isLowDisk } from "./db-busy.ts";
import { askProofRecordSchema, type AskProofRecord } from "../shared/phone-ask-contract.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { noteQueueStop } from "./queue-stop-log.ts";
import { dropFollowUps, followUpIds, readFollowUp, sweepFollowUps, writeFollowUp } from "./follow-up-store.ts";
import { initializeSenderSubjects, senderSubjectOf, setSenderSubject } from "./sender-subject-store.ts";

export const SIGN_IN_RESUME_SEND_PREFIX = "signin-resume:";
export type SendStatus = "sending" | "queued" | "dispatched" | "started" | "delivered" | "unconfirmed" | "failed" | "refused" | "cancelled";
export type SendKind = "bot" | "group";

export type SendVia = "share" | "ask-intent";
export interface SendAttachment { kind: "image" | "file"; path: string; mime: string }

/** A second message that went into a running turn, until it is settled (FollowUp.state):
 *   open      the engine may have the words; the turn that took them has not ended for this row yet
 *   ready     proven unanswered: it waits in the queue for one turn of its own
 *   claimed   that turn took it (`claim`: its generation)
 *   review    nobody can say whether the bot got it: its line says so, and only the owner sends it again
 *   cancelled the owner stopped automatic delivery; only a new explicit send may run the words
 *   done      the turn that had it ended
 * A row without one (an older version's, or a message that never went into a running turn) owes nothing. */
export type FollowUpState = "open" | "ready" | "claimed" | "review" | "cancelled" | "done";
export interface FollowUp { state: FollowUpState; steerId: string; generation: string; claim?: string; restore?: string }
/** What a write to a follow-up must match: a row number alone goes to another message once its chat is deleted. */
export interface FollowUpKey { ownerId: string; threadId: string; queueId: string; generation: string }
/** The transcript side of a follow-up's move, inside its transaction. */
export interface FollowUpIo {
  line(row: SendRow): { text?: string } | undefined;
  worked?(row: SendRow): boolean;
  /** No turn has read the line: it waits for one of its own, so it no longer reads as words given to a running one. */
  unread?(row: SendRow, lineId: string): void;
  /** The line is there: it says the bot may not have got it. */
  markUncertain(row: SendRow, lineId: string): void;
  /** No line is there: the words as a steered line, with the notice beside it when `uncertain`. */
  appendLine(row: SendRow, lineId: string, uncertain: boolean): void;
}
const FOLLOW_UP_FROM: Record<"ready" | "review" | "cancelled" | "done", readonly FollowUpState[]> = {
  ready: ["open", "review"], review: ["open"], cancelled: ["open", "ready", "claimed"], done: ["open", "claimed"],
};

export interface SendRow {
  seq: number;
  kind: SendKind;
  ownerId: string;
  threadId: string;
  sendId: string | null;
  queueId: string;
  /** Hashed before it is stored: the row never holds the words twice. */
  fingerprint: string;
  text: string;
  /** What the engine is told when it runs (the text with its quoted reply), when that differs. */
  prompt: string | null;
  replyToId: string | null;
  origin: string | null;
  /** q1026-h122-transcript: the sender context the line is written with (store.ts Message.senderSubject); null when none was recorded. */
  senderSubject: string | null;
  /** "typedStop": a bot row acceptTypedStop made (designs/TYPED-STOP-107.md); it reads as acknowledged, never as a dismissal. */
  mode: "chat" | "goal" | "typedStop" | null;
  responderId: string | null;
  /** A line already in the transcript that this row will run from (a steer the engine later refused). */
  existingMessageId: string | null;
  messageId: string | null;
  status: SendStatus;
  /** Why the row ended the way it did, as a code the language packs spell (shared/send-notice.ts). */
  notice: SendNoticeCode | null;
  dispatched: boolean;
  /** Neutralized by a restore: a chip that only the owner's explicit resend may run (never a same-id retry). */
  restoreHeld: boolean;
  /** The restore generation a held chip carries: its Send again presents this token, and only the newest restore's token runs it. */
  restoreGen: string | null;
  /** Waiting when the owner pressed Stop (markStopped): after a restart it is held, and only the owner's explicit Send again (resend) runs it. */
  stopped: boolean;
  /** The token the owner's Stop minted for this row. A held stopped chip carries it, and Send again presents it: a press made
   * (or an automatic retry replayed) before that Stop cannot know it, so it never runs the row. */
  stopGen: string | null;
  /** The Send again press that made this row (a fresh token per press). A replay of that same press never runs the row again. */
  actionId: string | null;
  /** A steer the engine took: the provider turn it went into (BOTADDED-DESIGN-V3 r6 §5). A line written later by recovery
   * carries it as `dispatchedIn`. Null for every other row. */
  turnId: string | null;
  /** The second message this row is, while it went into a running turn (FollowUp); null for every other row. */
  followUp: FollowUp | null;
  /** A row born from a share or an ask-intent (third-party words): null on every owner row. */
  via: SendVia | null;
  /** Waiting words that never run as an owner turn by themselves; re-read at the drain, not only at admission. */
  queueOnly: boolean;
  isolated: boolean;
  /** The phone that made a via row. */
  viaDevice: string | null;
  /** Admission proof for this ask and device; null when absent or malformed. Never itself grants authority. */
  viaProof: AskProofRecord | null;
  /** Files a via row carries; null when none or when the stored column is malformed (such a row is refused at the drain, never run with a guess). */
  attachments: SendAttachment[] | null;
  /** True when the stored attachments column holds something that does not parse: the drain refuses such a row. */
  attachmentsMalformed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AcceptInput {
  /** PROVISIONAL INTERFACE: legacy ownerId is the bot/group ID. I passes the
   * authorized account scope here when registering the F4 routes. */
  attemptScope?: AuthorizedAttemptScope;
  /** FORGET FENCE (DESIGN-FENCEPOST-1216 C, delayed D7): runs inside this acceptance's transaction, before a NEW row is written (a retry of an
   * id that already has its row never runs it); it may throw to refuse, and what it writes commits or rolls back with the row. */
  guard?: () => void;
  kind: SendKind;
  ownerId: string;
  threadId: string;
  sendId?: string;
  fingerprint: string;
  text: string;
  replyToId?: string;
  origin?: string;
  senderSubject?: string;
  prompt?: string;
  mode?: "chat" | "goal" | "typedStop";
  responderId?: string;
  /** Rooms with the in-memory fallback accept straight into the queue. */
  /** "cancelled": only acceptTypedStop (a row born finished: never dispatched, never run). */
  status?: "sending" | "queued" | "refused" | "cancelled";
  /** With status "refused": the notice the chip shows. */
  notice?: SendNoticeCode;
  /** A chip made from a waiting room request keeps that request's id, so it is the same item to every client. */
  queueId?: string;
  /** The owner pressed Send again on this id (the chip's explicit action). Without it a restore-held id stays held. */
  resend?: boolean;
  /** Set by this store on the replacement row a Send again makes. */
  pressed?: true;
  /** The restore generation the chip carried when the owner pressed Send again. A held send runs only when it is the current one. */
  restoreGen?: string;
  /** The stop token the chip carried when the owner pressed Send again. A stopped send runs only when it is the row's own (minted at its Stop). */
  stopGen?: string;
  /** A token minted fresh on each Send again press; an automatic retry replays the token of the press it repeats. */
  actionId?: string;
  /** This chip was made from work a restore expired (a room request): it is held like a neutralized send. */
  restoreHeld?: boolean;
  /** A share or ask-intent row. Needs `queueOnly` and origin "unproven" (a programming error otherwise); a replacement keeps its standing but drops proof. */
  via?: SendVia;
  queueOnly?: true;
  isolated?: boolean;
  viaDevice?: string;
  /** Server-owned admission evidence from commitPhoneLine after verification, never from an HTTP body. */
  viaProof?: AskProofRecord | null;
  attachments?: SendRow["attachments"];
  /** H201: the stored line Murage runs again (sign-in resume, limit failover); never from a request body. The row is born waiting,
   *  naming that line, and the drain runs it from there (startFromLine), never as a second line. */
  fromLine?: string;
  now?: number;
}

/** A refused chip was asked for a conversation that no longer exists. */
export class ThreadGoneError extends Error {
  constructor() { super("the conversation is gone"); this.name = "ThreadGoneError"; }
}

export type AcceptResult =
  | { kind: "new"; row: SendRow }
  | { kind: "existing"; row: SendRow }
  | { kind: "conflict"; row: SendRow };

/** The refusal a send gets when its row cannot be written: a code the client spells in its own language. */
export function sendNoticeError(code: SendNoticeCode, status: number): Error & { status: number; noticeCode: SendNoticeCode } {
  return Object.assign(new Error(SEND_NOTICE_ENGLISH[code]), { status, noticeCode: code });
}

/** The transcript line that tells the person what happened to a send. */
export function sendNoticeLine(code: SendNoticeCode): { role: "bot"; kind: "activity"; tool: { name: string; ok: false; notice: true }; murageLine: true } {
  return murageLine({ role: "bot", kind: "activity", tool: { name: sendNoticeActivityName(code), ok: false, notice: true } });
}

/** Terminal rows are kept this long (and at most this many), then dropped. */
export const TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const TERMINAL_RETENTION_ROWS = 5000;

/** Rows that may be dropped: finished ones whose words are in a committed transcript line (or the
 * owner dismissed them). An unconfirmed row with no line, or still holding words, is not finished;
 * a failed row that still holds its words is the only copy the server has. */
export const PRUNABLE = "(status IN ('started','delivered','cancelled') OR (status IN ('unconfirmed','failed') AND message_id IS NOT NULL)) AND text=''";
/** The pruning index covers exactly the rows PRUNABLE selects, ordered the way every batch reads
 * them, so a batch is a short walk of the index (O(batch)), never a scan and sort of the history.
 * The queries name it (INDEXED BY) so the planner can never fall back to scanning the history. */
const PRUNE_INDEX = `CREATE INDEX IF NOT EXISTS owner_sends_prunable ON owner_sends(updated_at, seq) WHERE ${PRUNABLE}`;
/** A failed row whose words no transcript line holds: the only copy of them, so it is shown as a chip like a refused one. */
const HIDDEN_FAILED = "(status='failed' AND message_id IS NULL AND text<>'')";
/** Pruning deletes this many rows per batch, then yields to the event loop. */
export const PRUNE_BATCH_ROWS = 200;

/** The origin a Send again or a retry of `prior` runs with. The original's owner standing rides only a press that has owner proof itself: an
 * unproven caller's press is unproven, a via row is always unproven, and a row with no origin (older data, never the owner) is unproven too.
 * Every Send again, retry and drain reads this one rule: this store, the bot and room send routes and the queue drains. */
export function resendOrigin(prior: Pick<SendRow, "via" | "origin">, press: string | null | undefined): "desktop" | "companion" | "unproven" {
  const owner = (origin: string | null | undefined): origin is "desktop" | "companion" => origin === "desktop" || origin === "companion";
  return !prior.via && owner(press) && owner(prior.origin) ? prior.origin : "unproven";
}

/** q1026-askphone (ARBITER :43716 (4), Astra rv-29652f6a05 High): a chip's Send again that copies its row keeps the row's owner origin only
 *  when this desktop pressed it; a press from a phone or browser stores its own origin, so after a restart the copy never reads as a desktop line. */
export function pressResendOrigin(prior: Pick<SendRow, "via" | "origin">, press: string | null | undefined): "desktop" | "companion" | "unproven" {
  const kept = resendOrigin(prior, press);
  return kept !== "unproven" && press !== "desktop" ? "companion" : kept;
}

/** The origin a stored row runs with when it runs later (a drain, a room queue item, a recovered line): the same rule with the row's own
 * recorded origin as the press, so a row with no origin is unproven and never the owner. */
export function rowOrigin(row: Pick<SendRow, "via" | "origin">): "desktop" | "companion" | "unproven" {
  return resendOrigin(row, row.origin);
}

function fingerprintHash(fingerprint: string): string {
  return createHash("sha256").update(fingerprint).digest("hex");
}

const DDL = `CREATE TABLE IF NOT EXISTS owner_sends (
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
  turn_id TEXT,
  via TEXT,
  queue_only INTEGER NOT NULL DEFAULT 0,
  via_device TEXT,
  attachments TEXT,
  via_proof TEXT,
  isolated INTEGER NOT NULL DEFAULT 0,
  late_refused INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS owner_sends_send ON owner_sends(thread_id, send_id);
CREATE INDEX IF NOT EXISTS owner_sends_open ON owner_sends(thread_id, status, seq);
CREATE INDEX IF NOT EXISTS owner_sends_status ON owner_sends(status, thread_id, seq);
CREATE INDEX IF NOT EXISTS owner_sends_age ON owner_sends(status, updated_at);`;

/**
 * A restored backup never runs what the owner had waiting when it was taken: that work may have
 * finished on the original installation since, and running it again could repeat its effects.
 * Every send that was still deciding or waiting becomes a "refused" chip: the words stay, and only
 * the owner's explicit "Send again" (or "Dismiss") acts on them. A waiting row with no words left
 * has nothing to offer and is closed. Returns how many rows were neutralized.
 */
export function neutralizeRestoredSends(db: DatabaseSync, restoreGeneration?: string): number {
  // A native provider can hold turns newer than this restored database. The
  // old positive proof must never certify that unknown retained context.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='send_replay_sessions'").get())
    db.exec("DELETE FROM send_replay_sessions");
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='send_replay_session_nodes'").get())
    db.exec("DELETE FROM send_replay_session_nodes");
  // Every restore starts a new generation, even one with no waiting send: a Send again pressed before it (and any
  // automatic retry of that press) carries the older token and can no longer run anything.
  const generation = issueRestoreGeneration(db, restoreGeneration);
  if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='owner_sends'").get()) return 0;
  addMissingColumns(db);
  initializeSenderSubjects(db, "s");
  mintMissingStopTokens(db);
  const now = Date.now();
  const kept = db.prepare("UPDATE owner_sends SET status='refused', dispatched=0, prompt=NULL, notice='refused', restore_held=1, updated_at=? WHERE status IN ('sending','queued') AND COALESCE(text,'')<>''").run(now);
  // Every other row a retry can re-admit (a refusal, a failed send, a terminal room-request refusal) is held too: a
  // Send again or automatic retry persisted before the backup must not run after it; only a post-restore press does.
  db.prepare("UPDATE owner_sends SET restore_held=1 WHERE status IN ('failed','refused') AND restore_held=0").run();
  // chips an earlier restore held take the new token as well
  db.prepare("UPDATE owner_sends SET restore_gen=? WHERE restore_held=1").run(generation);
  // Holding a queue projection also closes its unsubmitted receipt. Otherwise
  // an explicit Send again reaches a nonterminal attempt and cannot replace it.
  // A bound or possibly submitted attempt still needs its provider's closure
  // proof; restore must never manufacture that proof or rewrite a final receipt.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='send_attempts'").get()) {
    const sends = new SendStore(() => db);
    const rows = db.prepare(`SELECT s.seq FROM owner_sends s JOIN send_attempts a
      ON a.thread_id=s.thread_id AND a.send_id=s.send_id AND a.queue_id=s.queue_id
      WHERE s.restore_held=1 AND s.status='refused' AND a.phase='queued' AND a.binding_epoch=0 AND a.delivery='not_submitted'
      AND NOT EXISTS (SELECT 1 FROM send_attempt_bindings b WHERE b.attempt_id=a.attempt_id AND b.active=1)`).all();
    for (const row of rows) sends.settle(Number(row.seq), "refused", undefined, "refused");
  }
  for (const raw of db.prepare("SELECT * FROM owner_sends WHERE restore_held=1 AND status IN ('refused','failed') AND text<>''").all())
    protectRestoredSend(db, toRow(raw, db));
  const empty = db.prepare("UPDATE owner_sends SET status='cancelled', dispatched=0, prompt=NULL, updated_at=? WHERE status IN ('sending','queued')").run(now);
  return Number(kept.changes) + Number(empty.changes);
}

/** The restore generation: a random token, new for every restore, that the server stores and held chips carry. */
export const RESTORE_GENERATION_DDL = "CREATE TABLE IF NOT EXISTS send_restore_generation (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL)";
export function issueRestoreGeneration(db: DatabaseSync, token: string = randomUUID()): string {
  db.exec(RESTORE_GENERATION_DDL);
  db.prepare("INSERT OR REPLACE INTO send_restore_generation (id, token) VALUES (1, ?)").run(token);
  return token;
}

/** The newest restore's token, or null when this installation was never restored. */
export function currentRestoreGeneration(db: DatabaseSync): string | null {
  if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='send_restore_generation'").get()) return null;
  const row = db.prepare("SELECT token FROM send_restore_generation WHERE id=1").get() as { token: string } | undefined;
  return row?.token ?? null;
}

/** Whether a presented token is the current generation's (a Send again after a later restore carries a stale one). */
export function restoreGenerationCurrent(db: DatabaseSync, token: unknown): boolean {
  if (typeof token !== "string" || !token) return false;
  return currentRestoreGeneration(db) === token;
}

/** A table made by an earlier build lacks later columns. */
function addMissingColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "notice")) db.exec("ALTER TABLE owner_sends ADD COLUMN notice TEXT");
  if (!columns.some((column) => column.name === "restore_held")) db.exec("ALTER TABLE owner_sends ADD COLUMN restore_held INTEGER NOT NULL DEFAULT 0");
  if (!columns.some((column) => column.name === "restore_gen")) db.exec("ALTER TABLE owner_sends ADD COLUMN restore_gen TEXT");
  if (!columns.some((column) => column.name === "stopped")) db.exec("ALTER TABLE owner_sends ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0");
  if (!columns.some((column) => column.name === "stop_gen")) db.exec("ALTER TABLE owner_sends ADD COLUMN stop_gen TEXT");
  if (!columns.some((column) => column.name === "action_id")) db.exec("ALTER TABLE owner_sends ADD COLUMN action_id TEXT");
  // 1.0.1 never reads turn_id: owner_sends is a 1.0.2 table in the downgrade manifest (APP_SCHEMA_102_ADDITIONS), dropped whole on the way back.
  if (!columns.some((column) => column.name === "turn_id")) db.exec("ALTER TABLE owner_sends ADD COLUMN turn_id TEXT");
  // Same table, same downgrade: the 1.0.9 via columns go with it when owner_sends is dropped whole.
  if (!columns.some((column) => column.name === "via")) db.exec("ALTER TABLE owner_sends ADD COLUMN via TEXT");
  if (!columns.some((column) => column.name === "queue_only")) db.exec("ALTER TABLE owner_sends ADD COLUMN queue_only INTEGER NOT NULL DEFAULT 0");
  if (!columns.some((column) => column.name === "via_device")) db.exec("ALTER TABLE owner_sends ADD COLUMN via_device TEXT");
  if (!columns.some((column) => column.name === "isolated")) db.exec("ALTER TABLE owner_sends ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0");
  if (!columns.some((column) => column.name === "late_refused")) db.exec("ALTER TABLE owner_sends ADD COLUMN late_refused INTEGER NOT NULL DEFAULT 0");
  if (!columns.some((column) => column.name === "attachments")) db.exec("ALTER TABLE owner_sends ADD COLUMN attachments TEXT");
  if (!columns.some((column) => column.name === "via_proof")) db.exec("ALTER TABLE owner_sends ADD COLUMN via_proof TEXT");
}

/**
 * A row stopped by an earlier build (1.0.1, or a dev build before the stop token existed) has no token. Without one its held chip could never be
 * pressed: every Send again would be refused. Each such row gets its own freshly minted token, so one fresh press runs it exactly once while an
 * automatic resend of an older press (no token, or a token from before) still runs nothing. Safe to run again: it touches only rows lacking a token.
 */
export function mintMissingStopTokens(db: DatabaseSync): void {
  const rows = db.prepare("SELECT seq FROM owner_sends WHERE stopped=1 AND (stop_gen IS NULL OR stop_gen='')").all() as Array<{ seq: number }>;
  if (rows.length === 0) return;
  const set = db.prepare("UPDATE owner_sends SET stop_gen=? WHERE seq=? AND (stop_gen IS NULL OR stop_gen='')");
  for (const row of rows) set.run(randomUUID(), row.seq);
}

/** Rows whose line still waits for the bot or the owner: a Forget that rewrites one holds it for the owner (never sent on its own). */
const FORGET_HOLDS: ReadonlySet<string> = new Set(["sending", "queued", "refused", "failed"]);
/** G2 (fenceg1): the states whose words may already be with an engine: a Forget that changes them marks them (no state change). */
const FORGET_CROSSES: ReadonlySet<string> = new Set(["dispatched", "unconfirmed", "started", "delivered"]);

/** The fingerprint the send routes check for this row's line (the bot route: text and reply; a room: text, reply, mode and responder). */
function rowFingerprint(row: SendRow, text: string): string {
  return fingerprintHash(row.kind === "group"
    ? sendFingerprint(text, row.replyToId ?? undefined, row.mode === "goal" ? "goal" : "chat", row.responderId ?? undefined)
    : sendFingerprint(text, row.replyToId ?? undefined));
}

/** A held row gets the Stop's token (kept, or minted when it has none) and its receipt ends refused, as recover() settles one, so only a
 * Send again pressed on the chip shown now runs it. A final receipt is never rewritten: the row then keeps the token that receipt carries
 * (a Send again is checked against it). Its own savepoint: a receipt that cannot be settled leaves that chip held as it is and never undoes
 * the rest of the Forget. */
function tokenAndReceipt(db: DatabaseSync, row: SendRow): void {
  const point = `owner_sends_held_${randomUUID().replace(/-/g, "")}`;
  beginWrite(db, point);
  try {
    const attempts = row.sendId && db.prepare("SELECT 1 FROM sqlite_master WHERE name='send_attempts' AND type='table'").get() ? new SendAttemptStore(db) : undefined;
    const identity = attempts && db.prepare("SELECT attempt_id FROM send_attempts WHERE thread_id=? AND send_id=?").get(row.threadId, row.sendId);
    const receipt = identity ? attempts!.byId(String(identity.attempt_id)) : undefined;
    if (!receipt || receipt.botId !== row.ownerId || receipt.phase !== "terminal") {
      const token = row.stopGen || randomUUID();
      db.prepare("UPDATE owner_sends SET stopped=1, stop_gen=? WHERE seq=?").run(token, row.seq);
      if (receipt && receipt.botId === row.ownerId) {
        db.prepare("UPDATE send_attempts SET stop_gen=?,revision=revision+1 WHERE attempt_id=?").run(token, receipt.attemptId);
        settleReceiptOn(db, attempts!, attempts!.byId(receipt.attemptId)!, "refused");
      }
    }
    endWrite(db, point);
  } catch (error) {
    try { undoWrite(db, point); } catch { /* the handle is already gone */ }
    console.error("[sends] could not settle the receipt of a message held by a Forget", error);
  }
}

/** The row's receipt ends with the row (SendStore.settleReceipt; a held chip's Send again needs it terminal). */
/** `atStart` (recover()): no turn of this run exists yet, and the run that bound the receipt ended (this start holds the data folder). */
function settleReceiptOn(db: DatabaseSync, attempts: SendAttemptStore, receipt: AttemptSnapshot, status: "failed" | "refused" | "cancelled", atStart = false, stopGen?: string | null): void {
  if (stopGen && receipt.stopGen !== stopGen) db.prepare("UPDATE send_attempts SET stop_gen=?,revision=revision+1 WHERE attempt_id=?").run(stopGen, receipt.attemptId);
  const binding = db.prepare("SELECT * FROM send_attempt_bindings WHERE attempt_id=? AND binding_epoch=?").get(receipt.attemptId, receipt.bindingEpoch);
  let key: BindingKey | undefined = binding ? { ...receipt, generation: String(binding.generation), providerInstanceId: String(binding.provider_instance_id), ...(binding.provider_turn_id ? { providerTurnId: String(binding.provider_turn_id) } : {}) } : undefined;
  const unboundQueue = !key;
  // A generation of that ended run whose every receipt is still not_submitted had no prompt written to an engine (the submission fence:
  // send-attempt-state.ts recordInvocation/releaseWrite end not_submitted before the first prompt byte), so an engine that outlived the
  // crash runs no turn of it and its release is not owed: left pending it holds the chat's queue (drainable) until the computer restarts.
  const neverSent = atStart && !!key && !attempts.ownerStopOwed(key.threadId, key.generation) && !db.prepare(`SELECT 1 FROM send_attempt_bindings b
    JOIN send_attempts a ON a.attempt_id=b.attempt_id WHERE b.thread_id=? AND b.generation=? AND a.delivery<>'not_submitted' LIMIT 1`).get(key.threadId, key.generation);
  if (!key) key = attempts.bind([receipt.attemptId], { generation: `queue-${receipt.attemptId}`, providerInstanceId: "server" })[0]!;
  const latest = attempts.byId(receipt.attemptId)!;
  const result = attempts.settleAttempt(key, latest.revision, status === "cancelled" ? "removed" : status, { binding: key, delivery: latest.delivery });
  if (result.kind === "stale") throw attemptError("stale_action");
  // Only the binding minted above is resource-free. A real admitted
  // generation retains all its cleanup ownership until its owner ends it.
  if ((unboundQueue || neverSent) && !attempts.flushEffects(key.threadId, key.generation, () => {})) throw attemptError("cleanup_incomplete");
}

/** The hold a Forget puts on a waiting line: recover()'s hold shape (refused, not dispatched, no prompt, no transcript line to run from: Send
 * again rebuilds the prompt from the chip's words), the notice a 1.0.25 app already spells ("refused"; pendingItem adds `forgotten` for an
 * app that reads it), and the Stop's token kept or minted, so only a Send again pressed on the chip shown after the Forget runs it. */
const HOLD_FORGOTTEN = "status='refused', dispatched=0, prompt=NULL, existing_message_id=NULL, notice='refused', updated_at=?";

/** Hold one row (HOLD_FORGOTTEN, its durable Forget hold, then its token and receipt). The hold is a ref of kind "send" in the same
 * transaction (forget-refs.ts: rows 1.0.25 carries through its backup; a new owner_sends column would not survive the step back), and it is
 * the ONLY thing that says the row is held: never the "[forgotten]" mark in its words, which an owner may type (DESIGN B, W5). */
function holdForgottenRow(db: DatabaseSync, seq: number, now: number): void {
  db.prepare(`UPDATE owner_sends SET ${HOLD_FORGOTTEN} WHERE seq=?`).run(now, seq);
  const row = toRow(db.prepare("SELECT * FROM owner_sends WHERE seq=?").get(seq) as Record<string, unknown>, db);
  recordForgetRefs(db, [{ kind: "send", threadId: row.threadId, id: sendHoldKey(row) }], now);
  tokenAndReceipt(db, row);
}
/** fencefix1 item 5 (Astra BLOCK 5): a hold names its row by queue_id (a UUID minted once per send, UNIQUE), never by seq: seq is an INTEGER
 * PRIMARY KEY without AUTOINCREMENT, so SQLite hands the number of a pruned newest row to the next send, and a hold keyed by it moved onto
 * that unrelated send. A queue_id is never minted twice; a projection rebuilt from the send's receipt keeps the same one (the same send). */
const sendHoldKey = (row: Pick<SendRow, "queueId">): string => `q:${row.queueId}`;
/** Whether a row is under a Forget hold: it is never sent, re-queued or waited behind again, and a Send again on it runs nothing. */
export function forgetHeld(db: DatabaseSync, row: SendRow | Pick<SendRow, "threadId" | "queueId">): boolean {
  return !!sendForgetState(db, row);
}

/** A send hold alone says nothing about whether the chip's own words were forgotten. */
export function sendForgetState(db: DatabaseSync, row: SendRow | Pick<SendRow, "threadId" | "queueId">): boolean | "words" | "unreadable" {
  const { threadId, queueId } = row;
  if (!("restoreHeld" in row) || !row.restoreHeld) return forgetHeldSend(db, threadId, sendHoldKey(row));
  try {
    const refs = forgottenForEngine(db, threadId);
    let requestHeld = false;
    let source = row.existingMessageId ?? row.messageId;
    if (row.kind === "group") {
      // Older restores only kept the root request's id on the chip.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_requests'").get()) {
        const root = db.prepare("SELECT root_thread_id, result_message_id FROM room_requests WHERE id=? AND group_id=? AND verb='owner_send'").get(queueId, row.ownerId);
        if (typeof root?.root_thread_id === "string" && root.root_thread_id !== threadId) requestHeld = forgetHeldRequest(db, root.root_thread_id, queueId);
        if (!source && typeof root?.result_message_id === "string") source = root.result_message_id;
      }
      requestHeld ||= forgetHeldRequest(db, threadId, queueId);
    }
    if (source && refs.message(source)) return "words";
    if (refs.send(sendHoldKey(row)) || (row.replyToId && refs.message(row.replyToId))) return true;
    return requestHeld ? "words" : false;
  } catch { return "unreadable"; }
}

/** A restored chip is a new copy, even when its original line stays readable by the owner. */
function protectRestoredSend(db: DatabaseSync, row: SendRow): void {
  const hold = sendForgetState(db, row);
  if (!hold) return;
  const text = hold === "words" ? "" : row.text;
  const replyToId = hold === "unreadable" ? row.replyToId : null;
  const fingerprint = rowFingerprint({ ...row, replyToId }, text);
  db.prepare("UPDATE owner_sends SET status='refused', text=?, reply_to_id=?, prompt=NULL, fingerprint=? WHERE seq=?").run(text, replyToId, fingerprint, row.seq);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='send_attempts'").get())
    db.prepare("UPDATE send_attempts SET fingerprint=? WHERE thread_id=? AND send_id=?").run(fingerprint, row.threadId, row.sendId);
  recordForgetRefs(db, [{ kind: "send", threadId: row.threadId, id: sendHoldKey(row) }]);
}

/**
 * The live word Forget's place `owner-sends` (memory/forget-words-places.ts; DESIGN-liveforget.md place 2), inside the Forget's messages.db
 * transaction and with the same `line` as the chat lines (message-db.ts forgetSpansInMessages). Every owner_sends row of `threadIds` (null:
 * every chat):
 * - a waiting row (sending, queued, refused, failed) whose words change gets the rewritten line and is held for the owner (HOLD_FORGOTTEN):
 *   it is never sent on its own after the Forget, and its chip shows exactly what Send again sends;
 * - a row whose line may still be written (dispatched, unconfirmed) gets the rewritten text and prompt and keeps its state, so recovery
 *   writes the rewritten line, never the old one;
 * - every row whose words changed, or whose transcript line this Forget rewrote (`lines`: thread + message id -> the rewritten text), gets
 *   the fingerprint of the rewritten line, in owner_sends and in its receipt: the old one names the words to anyone who guesses them. A
 *   retry that still carries the old words then gets 409 and runs nothing.
 * A row that holds the words where they cannot be taken out (`line` says so, or its transcript line is in `doubted`) keeps its bytes and is held the same way.
 * Rows associated with a stored question (`skip`) keep the question rule (forgetInQuestionSends). Chips redraw once the
 * Forget commits. Returns the changed chats and the held rows.
 */
export function forgetInOwnerSends(db: DatabaseSync, line: ForgetLine, threadIds: readonly string[] | null, lines: ReadonlyMap<string, string> = new Map(), skip: ReadonlySet<number> = new Set(), skipChanged: ReadonlySet<number> = new Set(), doubted: ReadonlySet<string> = new Set()): { threads: string[]; held: number[] } {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_sends'").get()) return { threads: [], held: [] };
  const rows = (db.prepare(`SELECT * FROM owner_sends WHERE (COALESCE(text,'')<>'' OR prompt IS NOT NULL OR message_id IS NOT NULL OR existing_message_id IS NOT NULL)${threadIds ? " AND thread_id IN (SELECT value FROM json_each(?))" : ""} ORDER BY seq`)
    .all(...(threadIds ? [JSON.stringify(threadIds)] : [])) as Array<Record<string, unknown>>).map(raw => ({ raw, row: toRow(raw, db) }));
  const receipts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='send_attempts' AND type='table'").get());
  const threads = new Set<string>(), held: number[] = [], now = Date.now();
  for (const { raw, row } of rows) {
    if (skip.has(row.seq)) {
      // G1 (fenceg1 row 22, Astra High "question answers bypass the permanent hold"): the question rule rewrote this row's words
      // (message-db.ts forgetInQuestionSends); a waiting one is held as any other send, a dispatched or unresolved one gets the crossing
      // mark (G2), and its fingerprint follows its words. The answer record and the card are the question rule's; they are not touched here.
      if (!skipChanged.has(row.seq)) continue;
      const fingerprint = rowFingerprint(row, row.text);
      db.prepare("UPDATE owner_sends SET fingerprint=?, updated_at=? WHERE seq=?").run(fingerprint, now, row.seq);
      if (receipts && row.sendId) db.prepare("UPDATE send_attempts SET fingerprint=? WHERE thread_id=? AND send_id=?").run(fingerprint, row.threadId, row.sendId);
      if (FORGET_HOLDS.has(row.status)) { holdForgottenRow(db, row.seq, now); held.push(row.seq); }
      else if (FORGET_CROSSES.has(row.status)) recordForgetRefs(db, [{ kind: "send", threadId: row.threadId, id: sendHoldKey(row) }], now);
      threads.add(row.threadId);
      continue;
    }
    let left = [row.messageId, row.existingMessageId].some(id => id && doubted.has(`${row.threadId}\n${id}`));
    const doubt = () => { left = true; };
    const text = typeof raw.text === "string" ? line(raw.text, doubt) : null, prompt = row.prompt === null ? null : line(row.prompt, doubt);
    const changed = text !== (raw.text ?? null) || prompt !== row.prompt;
    const rewrittenLine = [row.messageId, row.existingMessageId].flatMap(id => id && lines.has(`${row.threadId}\n${id}`) ? [lines.get(`${row.threadId}\n${id}`)!] : [])[0];
    if (!changed && !left && rewrittenLine === undefined) continue;
    // a waiting row is held when its own words change OR its transcript line is one the Forget recorded (the line is no longer rewritten:
    // a row run from it would carry the words to the bot, SENDS-2); the held chip keeps the scrubbed line, never the words
    const holds = FORGET_HOLDS.has(row.status) && ((changed && !!text) || left || rewrittenLine !== undefined);
    // a row whose own words did not change but whose line the Forget recorded keeps the scrubbed line: the chip a drain hold shows later
    // (index.ts drainQueuedSends) never needs the words (cl-fencebuild3, SENDS-2/3)
    // Astra fencebuild3 High 4: only a waiting row with no words of its own takes the scrubbed line, and never a row an earlier Forget
    // already held (its chip is scrubbed for every earlier call; the line masked for this call alone would bring those words back); a
    // delivered or cancelled row keeps its emptied text, so it stays prunable (PRUNABLE); a started one may still be held by its drain
    const kept = !(changed && text) && rewrittenLine !== undefined && !text && row.status !== "delivered" && row.status !== "cancelled" && !forgetHeld(db, row) ? rewrittenLine : text;
    const fingerprint = rowFingerprint(row, changed && text ? text : rewrittenLine ?? text ?? "");
    if (changed || rewrittenLine !== undefined) {
      db.prepare("UPDATE owner_sends SET text=?, prompt=?, fingerprint=?, updated_at=? WHERE seq=?").run(kept, prompt, fingerprint, now, row.seq);
      if (receipts && row.sendId) db.prepare("UPDATE send_attempts SET fingerprint=? WHERE thread_id=? AND send_id=?").run(fingerprint, row.threadId, row.sendId);
    }
    if (holds) {
      holdForgottenRow(db, row.seq, now);
      held.push(row.seq);
    } else if (FORGET_CROSSES.has(row.status) && ((changed && !!text) || left || rewrittenLine !== undefined)) {
      // G2 (fenceg1 rows 8/9/17, Astra G2 "persist crossing identity inside Forget"): a row whose words may already be with an engine keeps
      // its state (its line may still be written, truthfully), but the Forget's durable mark goes down in this same commit, so no claim,
      // requeue, recovery or late patch ever sends or restores these words again (markDispatched, requeueStarted/Delivered, recover)
      recordForgetRefs(db, [{ kind: "send", threadId: row.threadId, id: sendHoldKey(row) }], now);
    }
    threads.add(row.threadId);
  }
  for (const threadId of threads) sendStore.refresh(threadId);
  return { threads: [...threads], held };
}

/** The steered line recovery writes for a row whose line was never written: the words, marked not confirmed. A steer the engine
 * took keeps the turn it went into (`turn_id`, BOTADDED-DESIGN-V3 r6 §5), whatever stopped its line being written. */
export function recoveredSteerLine(row: SendRow, steerId: string) {
  return {
    role: "user" as const, kind: "text" as const, text: row.text,
    ...(row.replyToId ? { replyToId: row.replyToId } : {}),
    ...(row.sendId ? { sendId: row.sendId } : {}),
    queueId: row.queueId,
    // a phone's line keeps its standing: without `via` the owner could edit it into an owner turn
    ...(row.via ? { via: row.via } : {}),
    // q1026-h122-transcript: the recovered line keeps its sender context, as the live steer line does (steer-queue.ts)
    ...(row.senderSubject !== null ? { senderSubject: row.senderSubject } : {}),
    // the live steer line carries the send's origin (index.ts); a recovered one keeps it by the one rule (rowOrigin): no origin is unproven
    origin: rowOrigin(row),
    steered: true, steerUnconfirmed: true, steerId,
    ...(row.turnId ? { dispatchedIn: row.turnId } : {}),
  };
}

/** Created by the database initializer (and by a test's own handle); safe to run again. */
export function initializeOwnerSends(db: DatabaseSync): void { schemaStep(db, "owner_sends", initializeOwnerSendsNow); }
/** The statements themselves. A read-only start never runs them on its file: a missing table reads as empty (schemaStep, read-only-start.ts). */
function initializeOwnerSendsNow(db: DatabaseSync): void {
  // A table made by an earlier build lacks the notice column; the indexes need the table first.
  const existing = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='owner_sends'").get();
  if (existing) {
    addMissingColumns(db);
  }
  db.exec(DDL);
  db.exec(PRUNE_INDEX);
  // the owner-deletion record and the restore generation live beside the sends they govern
  db.exec(OWNER_DELETIONS_DDL);
  db.exec(RESTORE_GENERATION_DDL);
  db.exec(RESTORE_HOLDS_DDL);
  mintMissingStopTokens(db);
  // fencefix1 item 5: holds an earlier build keyed by seq move to the queue_id of the row they held; one on a reused or pruned number goes
  rekeySeqSendHolds(db, (threadId, seq, at) => {
    const row = db.prepare("SELECT queue_id, status, created_at FROM owner_sends WHERE seq=? AND thread_id=?").get(seq, threadId) as { queue_id: string; status: string; created_at: number } | undefined;
    return row && Number(row.created_at) <= at && (row.status === "refused" || FORGET_CROSSES.has(row.status)) ? sendHoldKey({ queueId: String(row.queue_id) }) : null;
  });
  // q1026-h122-transcript: the sender context beside the table (H100); an earlier 1.0.26 build's column moves there and is dropped
  initializeSenderSubjects(db, "s");
  sweepFollowUps(db);
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const OPEN: ReadonlySet<SendStatus> = new Set<SendStatus>(["sending", "queued", "dispatched"]);

/** The stored attachments, or null when absent or malformed in any way. */
function parseAttachments(raw: unknown): SendAttachment[] | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    const out: SendAttachment[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object") return null;
      const { kind, path, mime } = item as Record<string, unknown>;
      if ((kind !== "image" && kind !== "file") || typeof path !== "string" || !path || typeof mime !== "string") return null;
      out.push({ kind, path, mime });
    }
    return out;
  } catch { return null; }
}

function parseViaProof(raw: unknown, via: unknown, deviceId: unknown): AskProofRecord | null {
  if (via !== "ask-intent" || typeof raw !== "string") return null;
  try {
    const parsed = askProofRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.deviceId === deviceId ? parsed.data : null;
  } catch { return null; }
}

function toRow(r: Record<string, unknown>, db: DatabaseSync): SendRow {
  return {
    seq: Number(r.seq),
    kind: r.kind as SendKind,
    ownerId: String(r.owner_id),
    threadId: String(r.thread_id),
    sendId: (r.send_id as string | null) ?? null,
    queueId: String(r.queue_id),
    fingerprint: String(r.fingerprint),
    text: typeof r.text === "string" ? r.text : "",
    prompt: (r.prompt as string | null) ?? null,
    replyToId: (r.reply_to_id as string | null) ?? null,
    origin: (r.origin as string | null) ?? null,
    senderSubject: senderSubjectOf(db, "s", r.queue_id),
    mode: (r.mode as "chat" | "goal" | "typedStop" | null) ?? null,
    responderId: (r.responder_id as string | null) ?? null,
    existingMessageId: (r.existing_message_id as string | null) ?? null,
    messageId: (r.message_id as string | null) ?? null,
    status: r.status as SendStatus,
    notice: (r.notice as SendNoticeCode | null) ?? null,
    dispatched: Number(r.dispatched) === 1,
    restoreHeld: Number(r.restore_held) === 1,
    restoreGen: (r.restore_gen as string | null) ?? null,
    stopped: Number(r.stopped) === 1,
    stopGen: (r.stop_gen as string | null) ?? null,
    actionId: (r.action_id as string | null) ?? null,
    turnId: (r.turn_id as string | null) ?? null,
    followUp: readFollowUp(db, r.queue_id),
    via: r.via === "share" || r.via === "ask-intent" ? r.via : null,
    isolated: r.isolated === 1,
    queueOnly: Number(r.queue_only) === 1,
    viaDevice: (r.via_device as string | null) ?? null,
    viaProof: parseViaProof(r.via_proof, r.via, r.via_device),
    attachments: parseAttachments(r.attachments),
    attachmentsMalformed: typeof r.attachments === "string" && r.attachments !== "" && parseAttachments(r.attachments) === null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

/** What startup recovery needs from the transcript: read a thread's lines, append a receipt. */
export interface RecoveryIo {
  /** The transcript line this row already became (by its message id, send id or queue id), if any: a keyed read and a look at the rows written since the row was accepted, never the thread. */
  landed(row: SendRow): { id: string } | undefined;
  /** Write the steered line (id `lineId`) holding the row's words, then the notice line. */
  appendReceipt(row: SendRow, lineId: string): void;
  markUnboundSteer?(row: SendRow, lineId: string): { text?: string } | boolean;
  /** The lines of the second messages an earlier run left open (recoverFollowUps). */
  followUp?: FollowUpIo;
}

export class SendStore {
  private speechAccepted?: (input: AcceptInput) => void;
  private reuseStoppedLine?: (held: SendRow, replacement: SendRow, messageId: string) => void;
  setReuseStoppedLine(hook: NonNullable<SendStore["reuseStoppedLine"]>): void { this.reuseStoppedLine = hook; }
  private botAccepted?: (botId: string, threadId: string, queueId: string, pressed: boolean) => void;
  /** Told of each new line to a bot inside its acceptance, `pressed` for a Send again; never of one Murage runs again itself. */
  setBotAccepted(hook: NonNullable<SendStore["botAccepted"]>): void { this.botAccepted = hook; }
  /** Runs in the acceptance transaction, including queued owner sends. */
  setSpeechAccepted(hook: (input: AcceptInput) => void): void { this.speechAccepted = hook; }
  private getDb: () => DatabaseSync;
  private fallback: DatabaseSync | null = null;
  private ready = new WeakSet<DatabaseSync>();
  /** Unconfirmed steers whose real answer may still arrive in THIS run. They still hold back later sends. */
  private readonly lateOpen = new Map<number, boolean>();
  private observer: ((threadId: string) => void) | null = null;

  constructor(getDb?: () => DatabaseSync) {
    this.getDb = getDb ?? (() => (this.fallback ??= openSqlite(":memory:")));
  }

  /** Point the store at the server's message database. */
  use(getDb: (() => DatabaseSync) | null): void {
    this.getDb = getDb ?? (() => (this.fallback ??= openSqlite(":memory:")));
    this.lateOpen.clear();
  }

  /** Tests: a clean in-memory store. */
  reset(): void {
    this.fallback = null;
    this.getDb = () => (this.fallback ??= openSqlite(":memory:"));
    this.lateOpen.clear();
    this.observer = null;
    this.gate = null;
    this.firstOfRun = Infinity;
    this.refusing.clear();
    this.recoverChat = null; this.recoveredChats.clear();
  }

  setObserver(fn: ((threadId: string) => void) | null): void { this.observer = fn; }

  private gate: ((threadId: string, ownerId: string, kind: SendKind) => boolean) | null = null;
  /** Whether a conversation still exists. A refused chip (a recovery surface for words) is never made for one that does not. */
  setThreadGate(fn: ((threadId: string, ownerId: string, kind: SendKind) => boolean) | null): void { this.gate = fn; }

  /**
   * Startup: rows of a conversation the OWNER deleted (a recorded deletion, owner-deletions.ts) are removed,
   * whatever their state. A conversation that is merely missing from the registry is never inferred deleted:
   * its rows are kept. Returns the threads touched.
   */
  purgeOrphans(live: (threadId: string, ownerId: string, kind: SendKind) => boolean): string[] {
    const db = this.db();
    const rows = db.prepare("SELECT DISTINCT thread_id AS t, owner_id AS o, kind AS k FROM owner_sends").all() as Array<{ t: string; o: string; k: SendKind }>;
    const touched = new Set<string>();
    this.atomically((tx) => {
      for (const { t, o, k } of rows) {
        // The thread's own record, or (for a channel's threads) the channel's: a crash between the registry write and the
        // per-thread cleanup leaves only the channel's record.
        if (live(t, o, k) || !(ownerDeletedThread(tx, t) || (k === "group" && ownerDeletedThread(tx, groupDeletionKey(o))))) continue;
        const gone = tx.prepare("DELETE FROM owner_sends WHERE thread_id=? AND owner_id=? AND kind=? RETURNING send_id").all(t, o, k);
        // each speech send: marker goes with its owner row (D24-SPEECH-RETENTION design r5.1 P)
        deleteSpeechSendMarkers(tx, t, gone.map((row) => row.send_id as string | null));
        touched.add(t);
      }
    });
    return [...touched];
  }

  /** A chip refresh for a change written outside this store (a Forget's owner-sends place), once its transaction commits. */
  refresh(threadId: string): void { this.notify(threadId); }

  /** Chip refreshes reach clients only once the enclosing transaction commits; a rollback publishes nothing. */
  private notify(threadId: string): void {
    afterCommit(() => {
      try { this.observer?.(threadId); } catch { /* a chip refresh never fails a send */ }
    });
  }

  /** The connection the store writes on: the phone receipts table shares it, so a receipt and its row commit together. */
  database(): DatabaseSync { return this.db(); }

  /** I0 registers receipts before enabling the route contract. Old databases
   * keep their legacy projection until that atomic migration is installed. */
  attempts(): SendAttemptStore | undefined {
    const db = this.db();
    return db.prepare("SELECT 1 FROM sqlite_master WHERE name='send_attempts' AND type='table'").get() ? new SendAttemptStore(db) : undefined;
  }
  attemptFor(row: SendRow): AttemptSnapshot | undefined {
    if (!row.sendId) return undefined;
    const attempts = this.attempts(); if (!attempts) return undefined;
    const identity = this.db().prepare("SELECT attempt_id FROM send_attempts WHERE thread_id=? AND send_id=?").get(row.threadId, row.sendId);
    const receipt = identity ? attempts.byId(String(identity.attempt_id)) : undefined;
    return receipt?.botId === row.ownerId ? receipt : undefined;
  }

  private db(): DatabaseSync {
    const db = this.getDb();
    if (!this.ready.has(db)) { initializeOwnerSends(db); this.ready.add(db); }
    return db;
  }

  private atomically<T>(work: (db: DatabaseSync) => T): T {
    const db = this.db();
    const point = `owner_sends_${randomUUID().replace(/-/g, "")}`;
    beginWrite(db, point);
    txScopeBegin();
    try {
      const out = work(db);
      endWrite(db, point);
      txScopeEnd(true);
      return out;
    } catch (error) {
      try { undoWrite(db, point); } catch { /* the handle is already gone */ }
      txScopeEnd(false);
      throw error;
    }
  }

  private one(db: DatabaseSync, sql: string, ...args: Array<string | number | null>): SendRow | undefined {
    const row = db.prepare(sql).get(...args) as Record<string, unknown> | undefined;
    return row ? toRow(row, db) : undefined;
  }

  bySeq(seq: number): SendRow | undefined {
    return this.one(this.db(), "SELECT * FROM owner_sends WHERE seq=?", seq);
  }

  byQueueId(ownerId: string, queueId: string): SendRow | undefined {
    return this.one(this.db(), "SELECT * FROM owner_sends WHERE owner_id=? AND queue_id=?", ownerId, queueId);
  }

  /** The row a start runs for one transcript line: a from-line retry (H201 isFromLine) its own row, by its send id (never the stopped row
   *  that wrote the line, nor an earlier run of it); any other start the row the line's queue id names. Read by the M15 holds (index.ts). */
  rowOfStart(ownerId: string, threadId: string, line: { queueId?: string }, fromLineSendId?: string): SendRow | undefined {
    if (fromLineSendId) { const row = this.bySendId(threadId, fromLineSendId); return row?.ownerId === ownerId ? row : undefined; }
    return line.queueId ? this.byQueueId(ownerId, line.queueId) : undefined;
  }

  bySendId(threadId: string, sendId: string): SendRow | undefined {
    return this.one(this.db(), "SELECT * FROM owner_sends WHERE thread_id=? AND send_id=?", threadId, sendId);
  }

  /** Whether a row was accepted for exactly this message (the stored fingerprint is a hash). */
  matches(row: SendRow, fingerprint: string): boolean {
    return row.fingerprint === fingerprintHash(fingerprint);
  }

  /** Everything the sendId ever came to, however it ended: the one durable answer to a retry. */
  outcome(threadId: string, sendId: string, kind?: SendKind, ownerId?: string): SendRow | undefined {
    const row = this.bySendId(threadId, sendId);
    if (!row) return undefined;
    if ((kind && row.kind !== kind) || (ownerId && row.ownerId !== ownerId)) return undefined;
    return row;
  }

  /** The person asked again after a refusal: retire the old failed or refused row so the new attempt stands alone. */
  retire(seq: number): void {
    const row = this.bySeq(seq);
    if (!row || (row.status !== "failed" && row.status !== "refused")) return;
    // Receipt-backed resends have a separate replacement identity. Keep the
    // original chip and receipt so another restore can fence a retried press.
    if (row.messageId || this.attemptFor(row)) return;
    this.atomically((db) => {
      db.prepare("DELETE FROM owner_sends WHERE seq=?").run(seq);
      deleteSpeechSendMarkers(db, row.threadId, [row.sendId]);
    });
    this.notify(row.threadId);
  }

  /** A room chip with a receipt whose Send again was accepted (index.ts room send route): it leaves the chip list in that commit, so a
   * second press or a retry finds nothing to run. Its row and receipt stay (the restore fence, retire). Throws unless the row is still a
   * chip: the Send again is then not accepted either. The press's action id marks it taken (reopenTaken). */
  takeResent(seq: number, actionId: string): void {
    const row = this.bySeq(seq);
    const info = this.db().prepare("UPDATE owner_sends SET status='cancelled', dispatched=0, action_id=?, updated_at=? WHERE seq=? AND status IN ('failed','refused')").run(actionId, Date.now(), seq);
    if (!row || Number(info.changes) !== 1) throw new Error("send record is not a chip");
    this.notify(row.threadId);
  }

  /** The room request a taken chip's Send again queued closed without a line (index.ts keepRefusedOwnerSend): the chip comes back as a
   * refused chip with its words, so the owner can send it again. Undefined when no chip of this send id was taken. A request a restore
   * expired brings its chip back held by that restore's token, as neutralizeRestoredSends holds every chip it finds: a press from before the
   * restore runs nothing. */
  reopenTaken(threadId: string, sendId: string, restoreHeld = false): SendRow | undefined {
    const db = this.db();
    const generation = restoreHeld ? (currentRestoreGeneration(db) ?? issueRestoreGeneration(db)) : null;
    const row = db.prepare("UPDATE owner_sends SET status='refused', notice=COALESCE(notice,'refused'), action_id=NULL, restore_held=CASE WHEN ? THEN 1 ELSE restore_held END, restore_gen=COALESCE(?, restore_gen), updated_at=? WHERE thread_id=? AND send_id=? AND status='cancelled' AND action_id IS NOT NULL RETURNING *").get(restoreHeld ? 1 : 0, generation, Date.now(), threadId, sendId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    this.notify(threadId);
    return toRow(row, db);
  }

  /** Several writes, one transaction. */
  within<T>(work: () => T): T { return this.atomically(() => work()); }

  /**
   * Acceptance: ONE transaction. Throws when the row cannot be written, and
   * then nothing may be submitted. A repeat of a sendId returns the row it
   * already has after receipt-schema activation. Only a fresh explicit action
   * creates a replacement identity there; legacy refused chips retain their
   * pre-migration replacement contract.
   */
  accept(input: AcceptInput): AcceptResult {
    const now = input.now ?? Date.now();
    const fingerprint = fingerprintHash(input.fingerprint);
    let typedAt = now;
    let legacyNextSeq: number | null = null;
    if (input.via && (input.queueOnly !== true || input.origin !== "unproven")) throw new Error("a via send is queue-only and unproven");
    let via: SendVia | null = input.via ?? null;
    let queueOnly = input.queueOnly === true || input.isolated === true;
    let viaDevice: string | null = input.viaDevice ?? null;
    let viaProof = input.viaProof && !input.resend ? parseViaProof(JSON.stringify(input.viaProof), via, viaDevice) : null;
    let attachments: SendRow["attachments"] = input.attachments ?? null;
    let origin: string | null = input.origin ?? null;
    let priorGone = false;
    const result = this.atomically((db): AcceptResult => {
      input = { ...input, sendId: input.sendId ?? `srv-${randomUUID()}` };
      const receiptScope = input.attemptScope ?? { ownerId: input.ownerId, botId: input.ownerId, threadId: input.threadId };
      if (receiptScope.threadId !== input.threadId || receiptScope.botId !== input.ownerId) throw attemptError("send_id_conflict");
      const attempts = this.attempts();
      if (attempts?.isRetired(receiptScope, "send", input.sendId!)) throw attemptError("retired_send_id");
      const out = ((): AcceptResult => {
      if (input.guard && !(input.sendId && this.one(db, "SELECT * FROM owner_sends WHERE thread_id=? AND send_id=?", input.threadId, input.sendId))) input.guard();
      // The check and the insert share this transaction: no chip for a conversation that is gone.
      if (input.status === "refused" && this.gate && !this.gate(input.threadId, input.ownerId, input.kind)) throw new ThreadGoneError();
      if (input.sendId) {
        const prior = this.one(db, "SELECT * FROM owner_sends WHERE thread_id=? AND send_id=?", input.threadId, input.sendId);
        if (prior) {
          if (prior.fingerprint !== fingerprint || prior.kind !== input.kind || prior.ownerId !== input.ownerId) return { kind: "conflict", row: prior };
          const scopedReceipt = this.attemptFor(prior);
          if (input.attemptScope && scopedReceipt && scopedReceipt.ownerId !== input.attemptScope.ownerId) return { kind: "conflict", row: prior };
          // A send held by a restore is run only by the owner's explicit Send again, never by an automatic retry of the same id.
          // ...and only with the token of the NEWEST restore: a press (or its retry) from before a later restore is stale.
          if (prior.restoreHeld && !(input.resend && prior.restoreGen !== null && input.restoreGen === prior.restoreGen && restoreGenerationCurrent(db, input.restoreGen))) return { kind: "existing", row: prior };
          if (prior.status !== "failed" && prior.status !== "refused") return { kind: "existing", row: prior };
          // A row under a Forget hold is held for good: no retry and no Send again runs it (DESIGN-FORGET-FENCE B, ADDENDUM 2 item 2)
          if (forgetHeld(db, prior)) return { kind: "existing", row: prior };
          // A message the owner stopped is held the same way: an automatic retry of its id (a lost acknowledgement) gets the held row back and never runs it,
          // even a retry of an earlier Send again (it replays that press's resend and token). Only a Send again pressed AFTER the Stop runs it: it presents
          // the token the Stop minted, which no earlier press can carry. Dismiss drops it.
          if (!stoppedResendRuns(prior, input)) return { kind: "existing", row: prior };
          // A replay of the very press that made this row (its acknowledgement was lost) never runs it a second time.
          if (input.resend && input.actionId && prior.actionId === input.actionId) return { kind: "existing", row: prior };
          // Before receipt-schema activation, retain the existing refused-chip
          // admission contract in this same transaction. Scoped/receipt-backed
          // sends always use the immutable identity and explicit action below.
          // A definitive legacy late refusal is retryable even if the turn's
          // end already scrubbed its words. An ordinary linked terminal failure
          // remains immutable; payload retention is not evidence of delivery.
          const legacyRetry = !attempts && !input.attemptScope && !heldBotCard(prior) && (!prior.messageId || prior.text !== ""
            || !!db.prepare("SELECT 1 FROM owner_sends WHERE seq=? AND late_refused=1").get(prior.seq));
          if (legacyRetry && (prior.status === "refused" || prior.status === "failed") && !input.resend && !input.actionId) {
            viaProof = null;
            // a retry of a failed or refused chip runs by the one Send again rule over the chip and this press
            origin = pressResendOrigin(prior, input.origin);
            input = { ...input, isolated: prior.isolated || input.isolated };
            queueOnly ||= prior.queueOnly || prior.isolated;
            if (prior.via) {
              if (input.via && input.via !== prior.via) throw new Error("a resend cannot change a send's via");
              via = prior.via; queueOnly = true; viaDevice = prior.viaDevice; attachments = prior.attachments; origin = "unproven";
            }
            // Reserve the new row's order before deleting the old maximum.
            // MAX(rowid) is an indexed right-edge lookup, independent of history.
            legacyNextSeq = Number((db.prepare("SELECT COALESCE(MAX(seq),0)+1 AS next FROM owner_sends").get() as { next: number }).next);
            db.prepare("DELETE FROM owner_sends WHERE seq=?").run(prior.seq);
            priorGone = true;
            typedAt = prior.createdAt;
          } else {
          // Every explicit press has a new deterministic replacement identity;
          // the old receipt never disappears and a lost response reuses this one.
          if (!input.resend || !input.actionId) return { kind: "existing", row: prior };
          if (input.via && prior.via && input.via !== prior.via) throw new Error("a resend cannot change a send's via");
          const originalReceipt = this.attemptFor(prior);
          if (originalReceipt) {
            const result = this.resendAction(originalReceipt, { contract: 1, kind: "resend", actionId: input.actionId,
              threadId: input.threadId, sendId: input.sendId!, attemptId: originalReceipt.attemptId,
              receiptRevision: originalReceipt.revision, bindingEpoch: originalReceipt.bindingEpoch,
              replacementSendId: `r-${input.actionId}`, stopGen: input.stopGen, restoreGen: input.restoreGen, confirmDuplicate: false },
              () => ({ ...input, viaProof: undefined, text: prior.text || input.text, prompt: prior.prompt ?? input.prompt,
                replyToId: prior.replyToId ?? undefined, via: prior.via ?? undefined, viaDevice: prior.viaDevice ?? undefined,
                attachments: prior.attachments,
                origin: pressResendOrigin(prior, input.origin) }));
            return { kind: result.existing ? "existing" : "new", row: this.bySendId(input.threadId, result.replacementSendId)! };
          }
          const replacement = this.accept({ ...input, sendId: `r-${input.actionId}`, queueId: undefined,
            resend: false, pressed: true, viaProof: undefined, isolated: prior.isolated, queueOnly: prior.queueOnly ? true : undefined,
            via: prior.via ?? undefined, viaDevice: prior.viaDevice ?? undefined,
            attachments: prior.attachments, origin: pressResendOrigin(prior, input.origin),
            text: prior.text || input.text, prompt: prior.prompt ?? input.prompt,
            replyToId: prior.replyToId ?? undefined });
          if (replacement.kind === "new") {
            db.prepare("UPDATE owner_sends SET action_id=?, created_at=? WHERE seq=?").run(input.actionId, prior.createdAt, replacement.row.seq);
            replacement.row.createdAt = prior.createdAt;
            if (heldBotCard(prior)) this.settle(prior.seq, "cancelled");
            db.prepare("UPDATE owner_sends SET via_proof=NULL WHERE seq=?").run(prior.seq);
          }
          return replacement;
          }
        }
      }
      if (attempts) {
        const receipt = attempts.readAttempt(receiptScope, input.sendId!);
        if ("kind" in receipt && receipt.kind === "retired") throw attemptError("retired_send_id");
        if (!("kind" in receipt)) {
          if (receipt.fingerprint !== fingerprint) throw attemptError("send_id_conflict");
          // Pruning may drop the queue projection, never the immutable receipt.
          return { kind: "existing", row: receiptProjection(receipt, input.kind) };
        }
      }
      if (input.queueId) {
        const same = this.one(db, "SELECT * FROM owner_sends WHERE queue_id=?", input.queueId);
        if (same) return { kind: "existing", row: same };
      }
      const queueId = input.queueId ?? randomUUID();
      const heldGeneration = input.restoreHeld ? (currentRestoreGeneration(db) ?? issueRestoreGeneration(db)) : null;
      db.prepare(`INSERT INTO owner_sends (seq, kind, owner_id, thread_id, send_id, queue_id, fingerprint, text, prompt, reply_to_id, origin, mode, responder_id, status, notice, dispatched, created_at, updated_at, restore_held, restore_gen, action_id, via, queue_only, via_device, attachments, via_proof, isolated, existing_message_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        legacyNextSeq, input.kind, input.ownerId, input.threadId, input.sendId ?? null, queueId, fingerprint, input.text, input.prompt ?? null,
        input.replyToId ?? null, origin, input.mode ?? null, input.responderId ?? null,
        input.fromLine && !input.restoreHeld ? "queued" : input.status ?? "sending", input.mode === "typedStop" ? "notConfirmed" : input.status === "refused" ? (input.notice ?? "refused") : null, typedAt, now,
        input.restoreHeld ? 1 : 0, heldGeneration, input.resend && input.actionId ? input.actionId : null,
        via, queueOnly ? 1 : 0, viaDevice, attachments ? JSON.stringify(attachments) : null,
        viaProof ? JSON.stringify(viaProof) : null,
        input.isolated ? 1 : 0, input.fromLine ?? null,
      );
      // q1026-h122-transcript sender context: beside the table (H100, sender-subject-store.ts), in this transaction
      if (input.senderSubject !== undefined) setSenderSubject(db, "s", queueId, input.senderSubject);
      const receipt = attempts?.create({ ...receiptScope,
        sendId: input.sendId, fingerprint, isolated: input.isolated, queueOnly, queueId,
        restoreGen: heldGeneration ?? undefined });
      // The 1.0.25 drain cannot transfer a line. Only a terminal sign-in retry can link before dispatch.
      if (receipt && input.fromLine && input.sendId === SIGN_IN_RESUME_SEND_PREFIX + input.fromLine
        && db.prepare("SELECT 1 FROM send_attempts WHERE thread_id=? AND message_id=? AND phase='terminal'").get(input.threadId, input.fromLine)) {
        attempts!.link(receipt.attemptId, input.fromLine, undefined, true);
      }
      if (receipt && (input.status === "refused" || input.status === "cancelled")) {
        const key = attempts!.bind([receipt.attemptId], { generation: `accept-${receipt.attemptId}`, providerInstanceId: "server" })[0]!;
        attempts!.settleAttempt(key, attempts!.byId(receipt.attemptId)!.revision, input.status === "cancelled" ? "removed" : "refused", { binding: key, delivery: "not_submitted" });
        // This synthetic admission never owned provider resources. Complete
        // its empty effects so a later queued send is not held behind it.
        if (!attempts!.flushEffects(key.threadId, key.generation, () => {})) throw attemptError("cleanup_incomplete");
      }
      if (input.restoreHeld) protectRestoredSend(db, this.one(db, "SELECT * FROM owner_sends WHERE queue_id=?", queueId)!);
      this.speechAccepted?.({ ...input, origin: origin ?? undefined });
      if (input.kind === "bot" && !input.fromLine) this.botAccepted?.(input.ownerId, input.threadId, queueId, input.pressed === true || input.resend === true);
      return { kind: "new", row: this.one(db, "SELECT * FROM owner_sends WHERE queue_id=?", queueId)! };
      })();
      // a replaced row keeps its speech send: marker while a row with its send id stands; it goes only if this accept left none
      // (D24-SPEECH-RETENTION design r5.2 Δ3: a refused or excluded-origin replacement never re-writes the marker)
      if (priorGone && input.sendId && !db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id=?").get(input.threadId, input.sendId))
        deleteSpeechSendMarkers(db, input.threadId, [input.sendId]);
      return out;
    });
    if (result.kind === "new") { this.firstOfRun = Math.min(this.firstOfRun, result.row.seq); this.notify(input.threadId); }
    return result;
  }

  /**
   * A typed stop (designs/TYPED-STOP-107.md): ONE transaction records the owner's "stop" already finished ("cancelled": no words kept,
   * never dispatched, never run, never resent, and not a message that passed to the engine) and marks the conversation's waiting messages
   * as a Stop does (markStopped). A crash leaves either nothing or both. A repeat of the send id gets its existing row back.
   */
  acceptTypedStop(input: Omit<AcceptInput, "status" | "text"> & { text: string }, io?: FollowUpIo, pending?: readonly number[]): AcceptResult {
    return this.atomically((): AcceptResult => {
      const accepted = this.accept({ ...input, text: "", status: "cancelled", mode: "typedStop" });
      if (accepted.kind === "new") this.markStopped(input.threadId, [], true, io, pending);
      return accepted;
    });
  }

  private update(seq: number, set: string, args: Array<string | number | null>, threadId?: string): void {
    const db = this.db();
    const info = db.prepare(`UPDATE owner_sends SET ${set}, updated_at=? WHERE seq=?`).run(...args, Date.now(), seq);
    if (Number(info.changes) !== 1) throw new Error("send record is gone");
    const tid = threadId ?? this.bySeq(seq)?.threadId;
    if (tid) this.notify(tid);
  }

  /** PROVISIONAL INTERFACE: captured sequence IDs are the queue-to-F1 bridge;
   * callers never reconstruct batch membership from transcript sendId. */
  bindBatch(seqs: number[], generation: string, providerInstanceId: string): BindingKey[] {
    const attempts = this.attempts();
    if (!attempts) throw new Error("attempt schema not registered");
    return this.atomically((db) => {
      const ids = seqs.map(seq => {
        const row = this.bySeq(seq), receipt = row && this.attemptFor(row);
        if (!row || !receipt) throw new Error("missing attempt");
        if (row.followUp?.state === "claimed") writeFollowUp(db, row.queueId, { ...row.followUp, claim: generation });
        return receipt.attemptId;
      });
      return attempts.bind(ids, { generation, providerInstanceId });
    });
  }
  /** The route resolves original transcript/outbox payload only after scope
   * authorization. Acceptance and action result share one notifications scope. */
  resendAction(scope: AuthorizedAttemptScope, request: AttemptResendRequest, original: (receipt: AttemptSnapshot) => AcceptInput) {
    return this.within(() => {
      const attempts = this.attempts();
      if (!attempts) throw new Error("attempt schema not registered");
      // the receipt's own row under a Forget hold: never sent again, and never an ordinary retryable refusal (its own code)
      const held = this.bySendId(request.threadId, request.sendId);
      if (held && forgetHeld(this.db(), held)) throw attemptError("forget_held");
      const result = resendAttempt(attempts, scope, request, (old, sendId) => {
        const input = original(old);
        const typedAt = this.bySendId(old.threadId, old.sendId)?.createdAt;
        const result = this.accept({ ...input, senderSubject: held?.senderSubject ?? input.senderSubject,
          attemptScope: scope, sendId, queueId: undefined, resend: false, pressed: true, actionId: undefined,
          status: "queued", isolated: old.isolated, queueOnly: old.queueOnly ? true : undefined });
        if (result.kind !== "new") throw attemptError("send_id_conflict");
        // The new immutable receipt dates the fresh action. Its pending chip
        // still dates the owner's original words, including repeated resends.
        if (typedAt !== undefined) this.db().prepare("UPDATE owner_sends SET created_at=? WHERE seq=?").run(typedAt, result.row.seq);
        return this.attemptFor(result.row)!;
      });
      if (held && heldBotCard(held) && !result.existing) {
        const prior = held.stopped && !held.via && held.messageId ? this.attemptFor(held) : undefined;
        // The stopped follow-up already has a line. Transfer it only after the new press and receipt are validated.
        if (held.messageId && prior?.delivery === "not_submitted" && prior.messageId === held.messageId) {
          if (forgottenForEngine(this.db(), held.threadId).message(held.messageId)) throw attemptError("forget_held");
          const replacement = this.bySendId(held.threadId, result.replacementSendId)!;
          if (!this.reuseStoppedLine) throw attemptError("stale_action");
          this.update(replacement.seq, "existing_message_id=?,message_id=?", [held.messageId, held.messageId]);
          result.receipt = attempts.link(result.replacementAttemptId, held.messageId, undefined, true);
          this.reuseStoppedLine(held, replacement, held.messageId);
        }
        this.settle(held.seq, "cancelled");
      }
      // The replacement is a fresh admission. Retain the immutable receipt,
      // but consume the old projection's private phone proof in this commit.
      this.db().prepare("UPDATE owner_sends SET via_proof=NULL WHERE thread_id=? AND send_id=?").run(request.threadId, request.sendId);
      return result;
    });
  }

  bindingFor(row: SendRow): BindingKey | undefined {
    const receipt = this.attemptFor(row); if (!receipt) return undefined;
    const binding = this.db().prepare("SELECT * FROM send_attempt_bindings WHERE attempt_id=? AND binding_epoch=?").get(receipt.attemptId, receipt.bindingEpoch);
    return binding ? { ...receipt, generation: String(binding.generation), providerInstanceId: String(binding.provider_instance_id), ...(binding.provider_turn_id ? { providerTurnId: String(binding.provider_turn_id) } : {}) } : undefined;
  }

  /** The marker, written before anything reaches the engine. Throws if it cannot be made durable.
   * FORGET RACE (cl-fencerace1): the sender read the row's words (`read.text`) and its quoted line (`read.quoteId`) before an await
   * (index.ts admitDirectSend: the S2 import, a refused steer). The re-check and the marker are ONE transaction: a row a Forget held, or
   * whose words or quote a Forget took since that read, is not marked and the answer is false, so the caller asks no engine. A row still
   * waiting whose words or quote changed under it is held here, as forgetInOwnerSends holds one (its chip keeps the rewritten words).
   * `steer`: the words go into a running turn, whose receipt never says so (it stays not_submitted, so a stopped turn can give the line
   * back). The row itself does, in the marker's own commit: from here on a restart says they may have reached the bot (recover). */
  markDispatched(seq: number, read?: { text: string; quoteId?: string }, steer = false): boolean {
    const out = this.atomically((db) => {
      const row = this.one(db, "SELECT * FROM owner_sends WHERE seq=?", seq);
      if (!row) throw new Error("send record is gone");
      if (row.stopped && row.status === "refused") return { row, marked: false };
      if (forgetHeld(db, row)) {
        // G2 (fenceg1): a row only marked by the Forget (its words crossed while dispatched) ends as the held chip too
        if (row.status === "sending" || row.status === "queued" || row.status === "dispatched") holdForgottenRow(db, seq, Date.now());
        return { row, marked: false };
      }
      if (read && (row.text !== read.text || (read.quoteId !== undefined && forgottenForEngine(db, row.threadId).message(read.quoteId)))) {
        if (row.status === "sending" || row.status === "queued" || row.status === "dispatched") holdForgottenRow(db, seq, Date.now());
        return { row, marked: false };
      }
      db.prepare("UPDATE owner_sends SET status='dispatched', dispatched=1, notice=?, updated_at=? WHERE seq=?").run(steer ? "notConfirmed" : null, Date.now(), seq);
      return { row, marked: true };
    });
    if (!out.marked) this.lateOpen.delete(seq);
    this.notify(out.row.threadId);
    return out.marked;
  }

  /** The marker for a whole leading run, in one transaction. */
  markDispatchedMany(seqs: number[]): void {
    if (!seqs.length) return;
    const threads = new Set<string>();
    this.atomically((db) => {
      for (const seq of seqs) {
        const info = db.prepare("UPDATE owner_sends SET status='dispatched', dispatched=1, notice=NULL, updated_at=? WHERE seq=? AND status='queued'").run(Date.now(), seq);
        if (Number(info.changes) !== 1) throw new Error("send record is not waiting");
        const row = this.one(db, "SELECT * FROM owner_sends WHERE seq=?", seq);
        if (row?.followUp?.state === "ready") writeFollowUp(db, row.queueId, { ...row.followUp, state: "claimed" });
        if (row) threads.add(row.threadId);
      }
    });
    for (const t of threads) this.notify(t);
  }

  /** The record moves with its row, in the caller's transaction: it waits for a turn of its own (again). */
  private backInLine(db: DatabaseSync, row: SendRow): void {
    if (!row.followUp || row.followUp.state === "cancelled") return;
    const { claim: _claim, ...kept } = row.followUp;
    writeFollowUp(db, row.queueId, { ...kept, state: "ready" });
  }

  /** Waiting for the bot or room. `existingMessageId` names a transcript line it runs from. */
  queue(seq: number, existingMessageId?: string, prompt?: string): void {
    // The record for this Forget is read and the row put in line in ONE transaction: a Forget commits wholly before or wholly after it.
    const out = this.atomically((db) => {
      // L27-MC-LF-A1: a row a Forget held while its send waited behind another is never put back in line by that waiting send
      const row = this.one(db, "SELECT * FROM owner_sends WHERE seq=?", seq);
      if (!row) throw new Error("send record is gone");
      if (row.stopped && row.status === "refused" || row.followUp?.state === "cancelled") return { row, moved: false };
      // G1/G2 (fenceg1 row 10): a dispatched row whose words a Forget crossed (a refused steer falling back to the queue) is held, not queued.
      // fencefix1 item 4 (Astra BLOCK 4): so is an unconfirmed one the engine refused late (steer-late.ts requeue): it becomes the refused
      // chip with the forgotten notice, never a scrubbed row that leaves pending sends with neither the notice nor Dismiss
      if (forgetHeld(db, row)) {
        if (row.status === "dispatched" || row.status === "unconfirmed") { holdForgottenRow(db, seq, Date.now()); return { row, moved: true }; }
        return { row, moved: false };
      }
      // fencefix1 item 2 (Astra BLOCK 2): the line this row replies to was recorded by a Forget (while the send waited behind an earlier
      // one): its prompt would carry the quote. The row is held with no prompt (HOLD_FORGOTTEN), even when its own words are clean.
      if (row.replyToId && (row.status === "sending" || row.status === "queued" || row.status === "dispatched" || row.status === "unconfirmed")
        && forgottenForEngine(db, row.threadId).message(row.replyToId)) {
        holdForgottenRow(db, seq, Date.now());
        return { row, moved: true };
      }
      db.prepare("UPDATE owner_sends SET status='queued', dispatched=0, existing_message_id=COALESCE(?, existing_message_id), prompt=COALESCE(?, prompt), updated_at=? WHERE seq=?")
        .run(existingMessageId ?? null, prompt ?? null, Date.now(), seq);
      this.backInLine(db, row);
      return { row, moved: true };
    });
    this.lateOpen.delete(seq);
    if (out.moved) this.notify(out.row.threadId);
  }

  /** A drained row whose start never ran (the thread was taken): back to waiting in its own place (seq, via, device and origin
   * unchanged), running from the transcript line it already has, with its words kept for the chip until it starts again. Only a
   * "started" row moves; anything else throws and stays as it is. */
  requeueStarted(seq: number, messageId: string, text: string, prompt?: string): void {
    // Astra fencebuild3 High 2: a line a Forget recorded while this start waited (a spend refusal, Murage closing) is never put back with
    // the words cached before the wait: it is held as the drain holds it, its chip keeping the text the Forget left on the row
    const current = this.bySeq(seq);
    // G2 (fenceg1): a row the Forget marked (its words crossed it) is held the same way
    if (current?.status === "started" && (forgottenForEngine(this.db(), current.threadId).message(messageId) || forgetHeld(this.db(), current))) {
      this.atomically((db) => holdForgottenRow(db, seq, Date.now()));
      this.lateOpen.delete(seq);
      this.notify(current.threadId);
      return;
    }
    this.atomically((db) => {
      const info = db.prepare("UPDATE owner_sends SET status='queued', dispatched=0, existing_message_id=?, text=?, prompt=COALESCE(?, prompt), updated_at=? WHERE seq=? AND status='started'")
        .run(messageId, text, prompt ?? null, Date.now(), seq);
      if (Number(info.changes) !== 1) throw new Error("send record is not started");
      this.backInLine(db, current!);
    });
    this.lateOpen.delete(seq);
    const row = this.bySeq(seq);
    if (row) this.notify(row.threadId);
  }

  /** A drained line that a Forget rewrote while its start waited for the Forget's gate (index.ts drain start): it is not started, and is held
   * for the owner with the rewritten words, as forgetInOwnerSends holds a waiting line (its fingerprint already names the rewritten line:
   * the row's transcript line is one the Forget rewrote). Only a "started" row moves; false when it moved on. */
  holdForgottenStart(seq: number, text: string): boolean {
    const held = this.atomically((db) => {
      if (Number(db.prepare("UPDATE owner_sends SET text=? WHERE seq=? AND status='started'").run(text, seq).changes) !== 1) return false;
      holdForgottenRow(db, seq, Date.now());
      return true;
    });
    if (!held) return false;
    this.lateOpen.delete(seq);
    const row = this.bySeq(seq);
    if (row) this.notify(row.threadId);
    return true;
  }

  /** FORGET FENCE (cl-fencebuild4, forgetwindow C): a send still waiting for its admission whose quoted line a Forget recorded while it
   * waited. The line is kept for the owner (never rewritten), so a quote rendered from it now would carry the words to disk and to the bot:
   * the send is held for the owner (HOLD_FORGOTTEN, its durable hold), as the drain holds a queued reply (index.ts startTurn queuedDrain).
   * Only a "sending" or "queued" row moves; false when it moved on. */
  holdForgottenWaiting(seq: number, chip = false): boolean {
    const held = this.atomically((db) => {
      const row = db.prepare("SELECT status FROM owner_sends WHERE seq=?").get(seq) as { status?: string } | undefined;
      // `chip`: a room send's refused chip made for a request a Forget held (index.ts keepRefusedOwnerSend)
      if (row?.status !== "sending" && row?.status !== "queued" && !(chip && row?.status === "refused")) return false;
      holdForgottenRow(db, seq, Date.now());
      return true;
    });
    if (!held) return false;
    this.lateOpen.delete(seq);
    const row = this.bySeq(seq);
    if (row) this.notify(row.threadId);
    return true;
  }

  /** A failed turn cannot prove the engine did nothing. Keep its words on the existing decision card. */
  holdFollowUp(row: SendRow, text: string): void {
    this.atomically(db => {
      const current = this.bySeq(row.seq);
      if (current?.queueId !== row.queueId || current.status !== row.status) return;
      if (forgetHeld(db, current) || current.messageId && forgottenForEngine(db, current.threadId).message(current.messageId)) {
        holdForgottenRow(db, current.seq, Date.now());
      } else {
        db.prepare("UPDATE owner_sends SET text=?, existing_message_id=NULL WHERE seq=?").run(current.text || text, current.seq);
        this.refuse(current.seq, "notConfirmed");
      }
      this.lateOpen.delete(row.seq);
      this.notify(current.threadId);
    });
  }

  /** A steer into a rebuild whose prompt was never submitted: back to waiting, running from the
   * transcript line it already has (never a second copy), with its words kept until it starts. Only a "delivered" row moves. */
  requeueDelivered(seq: number, messageId: string, text: string): boolean {
    // G2 (fenceg1 row 8): a delivered row a Forget marked, or whose line a Forget recorded, is never put back with the line's words: it is
    // held (its chip keeps what the Forget left on the row), as requeueStarted holds one. The line itself is the owner's and stays.
    const current = this.bySeq(seq);
    if (current?.followUp?.state === "cancelled") return false;
    if (current?.status === "delivered" && (forgetHeld(this.db(), current) || forgottenForEngine(this.db(), current.threadId).message(messageId))) {
      const held = this.atomically((db) => {
        if (Number(db.prepare("UPDATE owner_sends SET existing_message_id=? WHERE seq=? AND status='delivered'").run(messageId, seq).changes) !== 1) return false;
        holdForgottenRow(db, seq, Date.now());
        return true;
      });
      this.lateOpen.delete(seq);
      this.notify(current.threadId);
      return held;
    }
    const moved = this.atomically((db) => {
      const info = db.prepare("UPDATE owner_sends SET status='queued', dispatched=0, existing_message_id=?, text=?, updated_at=? WHERE seq=? AND status='delivered'")
        .run(messageId, text, Date.now(), seq);
      if (Number(info.changes) !== 1) return false;
      this.backInLine(db, current!);
      return true;
    });
    if (!moved) return false;
    this.lateOpen.delete(seq);
    const row = this.bySeq(seq);
    if (row) this.notify(row.threadId);
    return true;
  }

  /**
   * An outcome. "started" and "delivered" need the id of the transcript line
   * that is the person's receipt: without it the row would hide an accepted
   * message. The words are dropped once the transcript (or the owner's retry)
   * holds them; "refused" keeps them, because the row is the only place they
   * are still visible. A finished row also drops its prompt (quoted text).
   */
  settle(seq: number, status: "started" | "delivered" | "unconfirmed" | "failed" | "refused" | "cancelled", messageId?: string, notice?: SendNoticeCode): void {
    // a settle that ends the row's need for its words blanks text and prompt: those pages are zeroed (secure-delete.ts; the server's
    // connection is ON already, a restore's own connection (neutralizeRestoredSends) is not)
    withSecureDelete(this.db(), () => this.settleRow(seq, status, messageId, notice));
  }

  private settleRow(seq: number, status: "started" | "delivered" | "unconfirmed" | "failed" | "refused" | "cancelled", messageId?: string, notice?: SendNoticeCode, link = true): void {
    if ((status === "started" || status === "delivered") && !messageId) throw new Error(`a ${status} send needs its transcript line`);
    if (status === "refused" && !notice) throw new Error("a refused send needs its notice");
    this.atomically(() => {
    const before = this.bySeq(seq);
    const final = before && this.attemptFor(before);
    // Dismissal may change only the queue projection; the historical failure
    // receipt remains immutable. Every other late projection update is ignored.
    if (final?.phase === "terminal" && status !== "cancelled") return;
    // fencefix1 item 4 (Astra BLOCK 4): a late refusal passed by a later send (steer-late.ts fail) of an unconfirmed row a Forget marked is
    // the refused chip too (its words were rewritten on the row; the line it names is the owner's), never a hidden failed row
    if (status === "failed" && notice === "lateRefused" && before?.status === "unconfirmed" && forgetHeld(this.db(), before)) {
      holdForgottenRow(this.db(), seq, Date.now());
      this.lateOpen.delete(seq);
      return;
    }
    // An unconfirmed steer may still be refused by the engine and put back in line, running from
    // its words and prompt: those stay until it is answered, the turn ends, or Murage restarts.
    // A failed send keeps its words unless a transcript line holds them (a late refusal passed by a
    // later message): without the line the row is the only copy the server has.
    const hold = status === "refused" || status === "unconfirmed" || (status === "failed" && !messageId);
    // Linking a Send again retires neither its crash protection nor its proof of non-submission.
    const unsent = status === "started" && final?.delivery === "not_submitted" && this.attempts()!.isReplacement(final.attemptId);
    this.update(
      seq,
      `status=?, notice=COALESCE(?, notice), message_id=COALESCE(?, message_id)${status === "failed" && before?.status === "unconfirmed" && !final ? ", late_refused=1" : ""}${status === "refused" ? ", dispatched=0, prompt=NULL" : ""}${hold ? "" : unsent ? ", prompt=NULL" : ", prompt=NULL, text=''"}`,
      [status, notice ?? null, messageId ?? null],
    );
    const row = this.bySeq(seq)!;
    const attempts = this.attempts();
    let receipt = this.attemptFor(row);
    if (attempts && receipt) {
      if (messageId && link) receipt = attempts.link(receipt.attemptId, messageId);
      if (receipt.phase !== "terminal" && (status === "failed" || status === "refused" || status === "cancelled")) settleReceiptOn(this.db(), attempts, receipt, status);
    }
    if (status !== "unconfirmed") this.lateOpen.delete(seq);
    });
  }

  /**
   * An outcome together with the transcript line that makes it visible, ONE
   * transaction: either both are there or neither is. `append(lineId)` writes
   * the line with that id (and any notice line beside it). The row is updated
   * first, so a failing append rolls the update back before anything is shown.
   */
  settleWithLine<T>(seq: number, status: "started" | "delivered" | "unconfirmed", lineId: string, append: () => T, notice?: SendNoticeCode): T {
    const threadId = this.bySeq(seq)?.threadId;
    const out = this.atomically(() => {
      const prior = this.bySeq(seq);
      if (prior && this.attemptFor(prior)?.phase === "terminal") throw attemptError("stale_action");
      // Recovery's append callback may scrub an unconfirmed queue payload.
      // Its projection must already name the line, but receipt linkage waits
      // for the actual appended identity; the enclosing transaction owns both.
      this.db().prepare("UPDATE owner_sends SET status=?,message_id=? WHERE seq=?").run(status, lineId, seq);
      // G2 (fenceg1 row 9): recorded BEFORE the append, so the append's own capture already reads it (memory/capture.ts captureMessage)
      const crossed = Boolean(prior && forgetHeld(this.db(), prior));
      if (crossed) recordForgetRefs(this.db(), [{ kind: "message", threadId: prior!.threadId, id: lineId }]);
      const written = append();
      // A store that assigned its own id for the line: the row names the line that exists.
      const actual = (written as { id?: unknown } | null | undefined)?.id;
      // G2 (fenceg1 row 9): a Forget that committed while this row's words were out (a steer's await) marked the row; the line written now
      // from the words read before it is recorded in this same commit, so no engine reader, capture or replay takes it (the chat keeps it)
      if (crossed && typeof actual === "string" && actual !== lineId) recordForgetRefs(this.db(), [{ kind: "message", threadId: prior!.threadId, id: actual }]);
      this.settle(seq, status, typeof actual === "string" ? actual : lineId, notice);
      return written;
    });
    if (threadId) this.notify(threadId);
    return out;
  }

  /** H201: a row Murage runs again from a stored line it did not write itself (a sign-in resume or a limit failover), as opposed
   *  to a row put back in line with the line it already wrote (a declined steer, a re-queued start). */
  isFromLine(row: SendRow, line: { sendId?: string; queueId?: string } | undefined): boolean {
    return Boolean(row.existingMessageId && line && line.queueId !== row.queueId && (!row.sendId || line.sendId !== row.sendId));
  }

  /** H201 change 2: a from-line row leaves waiting in ONE transaction: its dispatched marker, its row naming the line and its attempt
   *  holding the line (taken from the stopped attempt) commit together or not at all. Throws when they cannot; nothing is dispatched. */
  startFromLine(seq: number, lineId: string): void {
    const held = this.atomically((db) => {
      // G1 (fenceg1 row 2, Astra "startFromLine bypasses G1"): the claim re-reads the Forget record in its own transaction: a row a Forget
      // held or marked, or whose line a Forget recorded, is held (a waiting one) and never dispatched; the caller runs nothing
      const current = db.prepare("SELECT * FROM owner_sends WHERE seq=?").get(seq) as Record<string, unknown> | undefined;
      const before = current ? toRow(current, db) : undefined;
      if (before && (forgetHeld(db, before) || forgottenForEngine(db, before.threadId).message(lineId))) {
        if (before.status === "queued") holdForgottenRow(db, seq, Date.now());
        return true;
      }
      const info = db.prepare("UPDATE owner_sends SET status='dispatched', dispatched=1, updated_at=? WHERE seq=? AND status='queued' AND existing_message_id=?").run(Date.now(), seq, lineId);
      if (Number(info.changes) !== 1) throw new Error("send record is not waiting on its line");
      const row = this.bySeq(seq)!;
      const receipt = this.attemptFor(row);
      if (receipt) this.attempts()!.link(receipt.attemptId, lineId, () => {}, true);
      this.settle(seq, "started", lineId);
      return false;
    });
    const row = this.bySeq(seq);
    if (row) this.notify(row.threadId);
    if (held) { this.lateOpen.delete(seq); throw Object.assign(new Error("the send is held by a Forget"), { code: "forget_held" }); }
  }

  /** H201 change 2: the transaction above failed. The row ends failed naming its line (the line holds the words: no chip), its attempt
   *  terminal without trying the link again. Nothing ran. */
  failFromLine(seq: number, lineId: string): void {
    withSecureDelete(this.db(), () => this.settleRow(seq, "failed", lineId, undefined, false));
  }

  /** The steer's fence, right before the engine can read the words: from here on the row says which turn has them. Throws when that cannot be
   * written, and then the words are not handed over. A second call for the same hand-over changes nothing. */
  openFollowUp(key: FollowUpKey, steerId: string): void {
    this.atomically((db) => {
      const row = this.byQueueId(key.ownerId, key.queueId);
      if (row?.threadId !== key.threadId || row.status !== "dispatched") throw new Error("the message moved on before the engine could take it");
      if (row.followUp) {
        if (row.followUp.state === "open" && row.followUp.steerId === steerId && row.followUp.generation === key.generation) return;
        throw new Error("the message already belongs to a turn");
      }
      const restore = currentRestoreGeneration(db);
      writeFollowUp(db, key.queueId, { state: "open", steerId, generation: key.generation, ...(restore ? { restore } : {}) });
    });
  }
  followUpOf(threadId: string, queueId: string): FollowUp | undefined {
    return this.one(this.db(), "SELECT * FROM owner_sends WHERE queue_id=? AND thread_id=?", queueId, threadId)?.followUp ?? undefined;
  }
  /** The follow-ups a turn still holds: the messages that went into it, and the one it ran for. With `waiting` also those already back in line. */
  followUpsOf(threadId: string, generation: string, waiting = false): Array<SendRow & { followUp: FollowUp }> {
    const db = this.db();
    return (db.prepare(`SELECT * FROM owner_sends WHERE thread_id=? AND status IN ('dispatched','unconfirmed','delivered','started','queued','failed','refused') AND queue_id IN ${followUpIds("open", "ready", "claimed")} ORDER BY seq`).all(threadId) as Array<Record<string, unknown>>)
      .map(row => toRow(row, db) as SendRow & { followUp: FollowUp })
      .filter(({ status, stopped, followUp }) => {
        if ((followUp.state === "claimed" ? followUp.claim : followUp.generation) !== generation) return false;
        if (followUp.state === "ready") return waiting && (status === "queued" || status === "refused" && stopped);
        return status !== "queued" && status !== "refused";
      });
  }
  /** The one place a follow-up is settled: by the end of its turn, a late answer, the owner's Stop, a start or a step back. ONE transaction with
   * the row and its line. False when it was settled before, or the row, chat or turn is not the one named: then nothing changes. */
  settleFollowUp(key: FollowUpKey, to: "ready" | "review" | "cancelled" | "done", io: FollowUpIo): boolean {
    return withSecureDelete(this.db(), () => this.atomically((db) => {
      const row = this.byQueueId(key.ownerId, key.queueId), now = row?.followUp;
      if (!row || row.threadId !== key.threadId || !now || (now.state === "claimed" ? now.claim : now.generation) !== key.generation || !FOLLOW_UP_FROM[to].includes(now.state)) return false;
      if (to === "ready" && (now.restore ?? null) !== currentRestoreGeneration(db)) return false;
      // The button takes waiting rows out of the queue before interrupting. Only that Stop can retire the held continuation.
      if (row.status === "refused") {
        if (row.restoreHeld || forgetHeld(db, row)) return false;
        if (to === "review" && !row.stopped && row.notice === "notConfirmed" && row.messageId) {
          io.markUncertain(row, row.messageId);
          writeFollowUp(db, row.queueId, { ...now, state: "review" });
          return true;
        }
        if (!(to === "cancelled" && now.state === "ready" && row.stopped)) return false;
      }
      if (row.status === "failed" && now.state !== "claimed") return false;
      const set = (state: FollowUpState) => writeFollowUp(db, row.queueId, { ...now, state });
      if (now.state === "claimed") {
        if (to === "done" && !row.messageId) return false;
        set(to);
        return true;
      }
      const line = row.messageId ? io.line(row) : undefined;
      if (to === "ready") {
        // from the line it has, or without one: the queue writes it when it takes the row
        if (row.status === "delivered") {
          if (!line || !this.requeueDelivered(row.seq, row.messageId!, line.text ?? "")) return false;
          if (this.bySeq(row.seq)?.status === "queued") io.unread?.(row, row.messageId!);
          return true;
        }
        if (row.messageId && forgottenForEngine(db, row.threadId).message(row.messageId)) {
          holdForgottenRow(db, row.seq, Date.now());
          return true;
        }
        if (line?.text && !row.text) db.prepare("UPDATE owner_sends SET text=? WHERE seq=?").run(line.text, row.seq);
        this.queue(row.seq, row.messageId ?? undefined);
        if (row.messageId && this.bySeq(row.seq)?.status === "queued") io.unread?.(row, row.messageId);
        return true;
      }
      if (to === "cancelled" && row.stopped) {
        // The Stop ends the original delivery. Its receipt and the owner's decision commit with the line.
        if (now.state === "open" && (this.turnFinished(row.threadId, key.generation) || io.worked?.(row))) {
          to = "done";
        } else {
          const lineId = row.messageId ?? row.existingMessageId ?? randomUUID();
          if (!row.messageId && !row.existingMessageId) {
            this.settleWithLine(row.seq, "unconfirmed", lineId, () => io.appendLine(row, lineId, false));
          }
          this.holdFollowUp(this.bySeq(row.seq)!, line?.text ?? row.text);
          set("cancelled");
          return true;
        }
      }
      if (!row.messageId) {
        const lineId = randomUUID();
        this.settleWithLine(row.seq, to === "review" ? "unconfirmed" : "delivered", lineId, () => io.appendLine(row, lineId, to === "review"), to === "review" ? "notConfirmed" : undefined);
        this.scrub(row.seq);
      } else if (to === "review") {
        io.markUncertain(row, row.messageId);
        if (row.status === "delivered") this.settle(row.seq, "unconfirmed", row.messageId, "notConfirmed");
      } else this.scrub(row.seq);
      set(to);
      if (to === "cancelled") this.lateOpen.delete(row.seq);
      return true;
    }));
  }

  /** The provider turn a delivered steer went into, kept with the row so a line written after a failed append or a restart
   * still names it. */
  setTurnId(seq: number, turnId: string): void {
    this.db().prepare("UPDATE owner_sends SET turn_id=? WHERE seq=?").run(turnId, seq);
  }

  /** A waiting message the bot or room could not start: the words stay, as a chip the person can resend or dismiss. */
  refuse(seq: number, notice: SendNoticeCode = "refused"): void {
    this.settle(seq, "refused", undefined, notice);
  }

  /** :34337 drain stall: the channel queue (channel-queue.ts) binds a drained row to its own generation before run(); a run that refused at
   * once wrote no line and asked no engine, but settleReceiptOn keeps that generation's owed cleanup (only recover() at start flushes a
   * never-sent one), and its pending release then held every later row of the chat (drainable). Flushed here, for that caller only, and only
   * when the fence still says nothing ran: the binding is the channel queue's own, the row has no line, no owner Stop is owed, and every
   * receipt of the generation is terminal and never submitted. Any generation that reached an engine keeps its cleanup. */
  releaseRefusedChannelRun(seq: number): void {
    const attempts = this.attempts();
    if (!attempts) return;
    this.within(() => {
      const row = this.bySeq(seq);
      const key = row ? this.bindingFor(row) : undefined;
      if (!row || row.status !== "refused" || row.messageId || !key || key.providerInstanceId !== "channel" || attempts.ownerStopOwed(key.threadId, key.generation)) return;
      if (this.db().prepare(`SELECT 1 FROM send_attempt_bindings b JOIN send_attempts a ON a.attempt_id=b.attempt_id
        WHERE b.thread_id=? AND b.generation=? AND (a.delivery<>'not_submitted' OR a.phase<>'terminal') LIMIT 1`).get(key.threadId, key.generation)) return;
      if (!attempts.flushEffects(key.threadId, key.generation, () => {})) throw attemptError("cleanup_incomplete");
    });
  }

  /**
   * The owner pressed Stop on this conversation: the messages still waiting there (not yet passed to the engine) are marked. In this session nothing changes
   * (they run as a steer once the bot settles, as before); after a restart they are not run on their own but held for the owner (recover()). Returns how many.
   * A steer awaiting an answer is marked too. A late refusal cannot put a stopped message back in line.
   */
  markStopped(threadId: string, keepWaiting?: readonly string[], stopTurn = true, io?: FollowUpIo, pending: readonly number[] = []): number {
    // Each Stop mints its own token: only a Send again pressed after it (on the held chip that carries it) can present it.
    const mark = () => this.atomically(db => {
      const token = randomUUID();
      // The queue can be waiting for preparation with a line but no turn yet. Hold it before binding or restart can take it.
      const held: number[] = [];
      if (stopTurn && io && !keepWaiting?.length) {
        const claims = db.prepare(`SELECT * FROM owner_sends WHERE thread_id=? AND status IN ('started','dispatched') AND queue_id IN ${followUpIds("claimed")}`).all(threadId);
        for (const raw of claims) {
          const row = toRow(raw, db);
          if (row.followUp?.claim) continue;
          this.handBackClaimed(row, io);
          if (this.bySeq(row.seq)?.status === "queued") held.push(row.seq);
        }
        // One prompt can include ordinary lines alongside the claim. Stop must never leave them to run alone.
        if (held.some(seq => pending.includes(seq))) for (const seq of pending) {
          const row = this.bySeq(seq);
          if (row?.threadId !== threadId || row.status !== "started") continue;
          if (row.followUp || !row.messageId) throw attemptError("stale_action");
          const line = io.line(row);
          if (!line) throw attemptError("stale_action");
          this.requeueStarted(seq, row.messageId, line.text ?? row.text);
          if (this.bySeq(seq)?.status === "queued") held.push(seq);
        }
        for (const seq of held) this.update(seq, "status='refused', stopped=1, stop_gen=?, notice='notConfirmed', prompt=NULL, existing_message_id=NULL", [token]);
      }
      const waiting = "status IN ('sending','queued') AND dispatched=0";
      // A steer awaiting an answer can still return to the queue. Keep its delivery uncertain until then.
      const steer = stopTurn ? `(status='delivered' OR queue_id IN ${followUpIds("open")} OR (status IN ('dispatched','unconfirmed') AND notice='notConfirmed'))` : "0";
      const scope = keepWaiting === undefined ? `((${waiting}) OR ${steer}) AND stopped=0`
        : `(${waiting}${keepWaiting.length ? ` AND queue_id NOT IN (${keepWaiting.map(() => "?").join(",")})` : ""}) OR (${steer} AND stopped=0)`;
      const marked = db.prepare(`UPDATE owner_sends SET stopped=1, stop_gen=? WHERE thread_id=? AND (${scope}) RETURNING seq`)
        .all(token, threadId, ...(Array.isArray(keepWaiting) ? keepWaiting : [])) as Array<{ seq: number }>;
      if (this.attempts()) db.prepare(`UPDATE send_attempts SET stop_gen=?,revision=revision+1 WHERE phase<>'terminal' AND queue_id IN (SELECT queue_id FROM owner_sends WHERE thread_id=? AND stop_gen=?${keepWaiting === undefined ? "" : ` AND ${steer}`})`).run(token, threadId, token);
      if (Array.isArray(keepWaiting) && marked.length) {
        const refused = db.prepare(`UPDATE owner_sends SET status='refused', notice='notConfirmed', prompt=NULL, existing_message_id=NULL, updated_at=?
          WHERE thread_id=? AND stop_gen=? AND ${waiting}`).run(Date.now(), threadId, token);
        if (Number(refused.changes)) this.notify(threadId);
      }
      if (held.length) this.closeStoppedWaitingReceipts(threadId);
      return marked.length + held.length;
    });
    return keepWaiting === undefined ? mark() : withSecureDelete(this.db(), mark);
  }

  /** Close receipts after the queue hold commits, so a failed receipt write cannot let the words run. */
  closeStoppedWaitingReceipts(threadId: string): void {
    const attempts = this.attempts();
    if (!attempts) return;
    const db = this.db();
    const rows = db.prepare(`SELECT a.attempt_id AS attemptId, s.stop_gen AS stopGen FROM send_attempts a
      JOIN owner_sends s ON s.thread_id=a.thread_id AND s.send_id=a.send_id AND s.owner_id=a.bot_id
      WHERE s.thread_id=? AND s.stopped=1 AND s.stop_gen IS NOT NULL AND s.status='refused' AND s.dispatched=0
        AND a.phase<>'terminal' AND a.delivery='not_submitted'`).all(threadId) as Array<{ attemptId: string; stopGen: string }>;
    let failure: unknown;
    for (const { attemptId, stopGen } of rows) {
      try {
        this.atomically(() => settleReceiptOn(db, attempts, attempts.byId(attemptId)!, "refused", false, stopGen));
      } catch (error) { failure = error; }
    }
    if (failure) throw failure;
  }

  /** An unconfirmed steer whose real answer can still arrive: later sends wait behind it. */
  holdForLateAnswer(seq: number, answerOwed = false): void { this.lateOpen.set(seq, answerOwed); }
  releaseLateAnswer(seq: number): void {
    const row = this.bySeq(seq);
    if (row?.status === "unconfirmed" && row.messageId) this.scrub(seq);
    this.lateOpen.delete(seq);
    if (row) this.notify(row.threadId);
  }

  /** An unconfirmed row that has its line and can no longer be put back in line holds no words of its own. */
  scrub(seq: number): void {
    const db = this.db();
    db.prepare("UPDATE owner_sends SET text='', prompt=NULL WHERE seq=? AND status='unconfirmed' AND message_id IS NOT NULL").run(seq);
  }

  /**
   * A message waits behind ANY earlier unresolved message on its thread:
   * still deciding (sending), waiting (queued), in flight (dispatched), or an
   * unconfirmed steer that may yet be refused. There is no time limit.
   */
  blockedByEarlier(threadId: string, seq: number): boolean {
    const rows = this.db().prepare("SELECT seq, status, queue_id FROM owner_sends WHERE thread_id=? AND seq<? AND status IN ('sending','queued','dispatched','unconfirmed')").all(threadId, seq) as Array<{ seq: number; status: string; queue_id: string }>;
    // a row under a Forget hold never blocks the chat (L27-MC-LF-A1): it waits for no one and is never sent
    return rows.some((r) => (r.status !== "unconfirmed" || this.lateOpen.has(Number(r.seq))) && !forgetHeld(this.db(), { threadId, queueId: String(r.queue_id) }));
  }

  /** The turn is over: its unconfirmed steers can no longer be folded in, so they stop holding the line. */
  releaseThreadLate(threadId: string): void {
    for (const [seq, answerOwed] of this.lateOpen) {
      if (answerOwed || this.bySeq(seq)?.threadId !== threadId) continue;
      this.lateOpen.delete(seq);
      this.scrub(seq);
    }
  }

  /** True while an unconfirmed steer on the thread may still be answered. */
  hasLateOpen(threadId: string): boolean {
    for (const seq of this.lateOpen.keys()) if (this.bySeq(seq)?.threadId === threadId) return true;
    return false;
  }

  /** The newest row's seq, 0 when there is none (q1026-askphone: read once at boot, so a row from an earlier run is known). */
  lastSeq(): number {
    return Number((this.db().prepare("SELECT COALESCE(MAX(seq),0) AS n FROM owner_sends").get() as { n: number }).n);
  }

  /** Whether any row at all is waiting on the thread. */
  queuedCount(threadId: string, kind?: SendKind): number {
    const sql = `SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=? AND status='queued'${kind ? " AND kind=?" : ""}`;
    const row = (kind ? this.db().prepare(sql).get(threadId, kind) : this.db().prepare(sql).get(threadId)) as { n: number };
    return Number(row.n);
  }

  /** Rows of a thread accepted after `since` and still waiting (1.0.26 projects D5: a Done thread reads open). Accepted = updated_at:
   * a Send again keeps created_at at the typed time (resendAction, the explicit and legacy resend in accept), its row is new now. */
  waitingSince(threadId: string, kind: SendKind, since: number): number {
    return Number((this.db().prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=? AND kind=? AND status='queued' AND message_id IS NULL AND updated_at>?").get(threadId, kind, since) as { n: number }).n);
  }

  /** Rows of a thread that are waiting, in the order they were accepted. */
  queuedRows(threadId: string, kind?: SendKind): SendRow[] {
    const sql = `SELECT * FROM owner_sends WHERE thread_id=? AND status='queued'${kind ? " AND kind=?" : ""} ORDER BY seq`;
    const rows = (kind ? this.db().prepare(sql).all(threadId, kind) : this.db().prepare(sql).all(threadId)) as Array<Record<string, unknown>>;
    return rows.map(row => toRow(row, this.db()));
  }

  queuedThreads(kind?: SendKind): string[] {
    const sql = `SELECT DISTINCT thread_id FROM owner_sends WHERE status='queued'${kind ? " AND kind=?" : ""} ORDER BY thread_id`;
    const rows = (kind ? this.db().prepare(sql).all(kind) : this.db().prepare(sql).all()) as Array<{ thread_id: string }>;
    return rows.map((r) => r.thread_id);
  }

  private releaseOver: ((note: CleanupEffect) => boolean) | null = null;
  private enginesLeft: () => boolean = () => false;
  /** `fn` says of one owed release whether no engine of that turn can be left; `left` whether engines of an earlier run are still being
   * ended, which holds every chat for those seconds (index.ts releaseOver, earlier-engines.ts). */
  setReleaseOver(fn: ((note: CleanupEffect) => boolean) | null, left: () => boolean = () => false): void { this.releaseOver = fn; this.enginesLeft = left; }

  /** What the last run left in a chat is recovered before that chat starts anything. The start does it for all chats (recover); one that
   * could not gives `fn` here, which does it for a single chat, asked before that chat's first turn and before its leftovers are sorted. */
  private recoverChat: ((threadId: string) => void) | null = null;
  private readonly recoveredChats = new Set<string>();
  recoverLater(fn: (threadId: string) => void): void { this.recoverChat = fn; }
  /** Throws while it can not be done. A chat in which nothing was left waiting needs none. */
  private recovered(threadId: string): void {
    if (!this.recoverChat || this.recoveredChats.has(threadId)) return;
    if (this.db().prepare(`SELECT 1 FROM owner_sends WHERE thread_id=? AND seq<? AND (status IN ('sending','queued','dispatched','unconfirmed')
      OR (status IN ('delivered','started') AND queue_id IN ${followUpIds("open", "claimed")})) LIMIT 1`).get(threadId, this.firstOfRun)) this.recoverChat(threadId);
    this.recoveredChats.add(threadId);
  }

  /** The one answer to "may this chat start a turn?" as far as its earlier turns go: a typed message (index.ts admitDirectSend) and the
   * queue (drainable) both ask here. An owed release holds the chat only while an engine of that turn may still be writing; once that is
   * over the note is closed here, for good; one that must stay open for a leftover (closeRelease) does not hold the chat. */
  startHeld(threadId: string): boolean {
    if (this.enginesLeft()) return true;
    try { this.recovered(threadId); } catch (error) { noteQueueStop(threadId, `what the last run left could not be recovered yet (${error instanceof Error ? error.message : String(error)})`); return true; }
    const attempts = this.attempts();
    if (!attempts?.releaseOwed(threadId)) return false;
    const keptOpen: string[] = [];
    for (const note of attempts.owedReleases(threadId)) {
      try { if (this.releaseOver?.(note) && this.closeRelease(note) === "leftover") keptOpen.push(note.generation); } catch (error) { console.error("[sends] an owed release could not be closed", error); }
    }
    return attempts.releaseOwed(threadId, keptOpen);
  }

  /** The one place an earlier turn's release is closed. The open note is what tells a later start to sort this chat's leftovers, so every
   * leftover that must not go is written "not sent" first; while one can not be, the note stays open ("leftover") and the row stays held. */
  closeRelease(note: CleanupEffect): "closed" | "changed" | "leftover" {
    if (this.refusing.size && this.queuedRows(note.threadId).filter(row => this.refusesLeftover(row)).some(row => this.refusing.has(row.queueId))) return "leftover";
    return this.attempts()!.flushRebootRelease(note) ? "closed" : "changed";
  }

  /** The first row this run accepted: a row below it was left by an earlier run. */
  private firstOfRun = Infinity;
  /** Leftovers that must not go out by themselves, by queue id, until their refusal is written. */
  private readonly refusing = new Set<string>();
  /** Of what an earlier run left waiting in these chats only what `mayGo` says goes out by itself. Every other row becomes "not sent" with
   * Send again, its words kept, each in its own write. One whose write fails never runs, and is tried again whenever its chat may start
   * (drainable); the rows behind it go on. A Send again counts from when it was pressed. */
  holdLeftovers(threadIds: readonly string[], mayGo: (row: SendRow, acceptedAt: number) => boolean): void {
    const held = threadIds.flatMap(threadId => { this.recovered(threadId); return this.queuedRows(threadId); }).filter(row => row.seq < this.firstOfRun && !forgetHeld(this.db(), row)
      && !mayGo(row, this.attemptFor(row)?.createdAt ?? row.createdAt));
    for (const row of held) this.refusing.add(row.queueId);
    for (const row of held) this.refusesLeftover(row);
  }
  private refusesLeftover(row: SendRow): boolean {
    if (!this.refusing.has(row.queueId)) return false;
    try { this.refuse(row.seq); this.refusing.delete(row.queueId); } catch (error) { console.error("[sends] a message left waiting could not be marked not sent, tried again", error); }
    return true;
  }

  /**
   * The leading run of waiting rows that may start now: stops at the first
   * earlier row that has not resolved, so nothing ever overtakes it.
   */
  drainable(threadId: string, kind: SendKind): SendRow[] {
    if (this.startHeld(threadId)) { noteQueueStop(threadId, "an earlier engine of this chat has not closed"); return []; }
    const rows = this.db().prepare("SELECT * FROM owner_sends WHERE thread_id=? AND kind=? AND status IN ('sending','queued','dispatched','unconfirmed') ORDER BY seq").all(threadId, kind) as Array<Record<string, unknown>>;
    const out: SendRow[] = [];
    for (const raw of rows) {
      const row = toRow(raw, this.db());
      if (row.status === "queued") { if (!this.refusesLeftover(row)) out.push(row); continue; }
      if (row.status === "unconfirmed" && !this.lateOpen.has(row.seq)) continue;
      if (!out.length) noteQueueStop(threadId, `an earlier message is still ${row.status}`);
      break;
    }
    return out;
  }

  /** Rows the person should see: being sent, waiting, or refused and waiting for their decision. */
  pending(threadId: string): SendRow[] {
    const rows = this.db().prepare(`SELECT * FROM owner_sends WHERE thread_id=? AND (status IN ('sending','dispatched','queued','refused') OR ${HIDDEN_FAILED}) ORDER BY seq`).all(threadId) as Array<Record<string, unknown>>;
    return rows.map(row => toRow(row, this.db()));
  }

  pendingThreads(): string[] {
    const rows = this.db().prepare(`SELECT DISTINCT thread_id FROM owner_sends WHERE status IN ('sending','dispatched','queued','refused') OR ${HIDDEN_FAILED}`).all() as Array<{ thread_id: string }>;
    return rows.map((r) => r.thread_id);
  }

  /** Cancel a waiting row, or dismiss a refused one. False when it already moved on (or is not this owner's). */
  cancel(ownerId: string, queueId: string): SendRow | null {
    const row = this.byQueueId(ownerId, queueId);
    const chip = row?.status === "refused" || (row?.status === "failed" && !row.messageId && row.text !== "");
    if (!row || (row.status !== "queued" && !chip) || (row.status === "queued" && row.dispatched)) return null;
    this.settle(row.seq, "cancelled");
    return this.bySeq(row.seq) ?? row;
  }

  /** True when a row of this thread is later than `seq` and has already passed to the engine. */
  hasPassed(threadId: string, seq: number): boolean {
    const row = this.db().prepare("SELECT 1 AS x FROM owner_sends WHERE thread_id=? AND seq>? AND status IN ('dispatched','started','delivered','unconfirmed') LIMIT 1").get(threadId, seq);
    return Boolean(row);
  }

  /** Every waiting line that only the owner may run again becomes a refused chip, inside the caller's transaction: for `recover`, and for a step back. */
  private holdWaiting(refused: readonly string[], refusedUnknown: boolean, now: number, allOrNothing = false, only = (_seq: string) => ""): void {
    const db = this.db();
    mintMissingStopTokens(db);
    // Messages that were waiting when the owner pressed Stop never run on their own after a restart: each is held as a chip (Send again / Dismiss),
    // with the words and the time they were typed. Within the session they ran as a steer after the stop; only a restart holds them.
    const held = db.prepare(`UPDATE owner_sends SET status='refused', dispatched=0, prompt=NULL, existing_message_id=NULL, notice='notConfirmed', updated_at=? WHERE stopped=1 AND status IN ('sending','queued') AND dispatched=0 AND COALESCE(text,'')<>''${only("seq")} RETURNING seq`).all(now) as Array<{ seq: number }>;
    if (refused.length && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_requests'").get()) {
      const queued = db.prepare("SELECT id FROM room_requests WHERE verb='owner_send' AND state='queued' AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify(refused));
      for (const { id } of queued) cancelRoomRequest(db, String(id), { now, note: ROOM_QUEUE_STOP });
    }
    if (refused.length) held.push(...db.prepare(`UPDATE owner_sends SET status='refused', prompt=NULL, existing_message_id=NULL, notice='refused', updated_at=? WHERE status IN ('sending','queued')
      AND dispatched=0 AND queue_id IN (SELECT value FROM json_each(?))${only("seq")} RETURNING seq`).all(now, JSON.stringify(refused)) as Array<{ seq: number }>);
    if (refusedUnknown) held.push(...db.prepare(`UPDATE owner_sends SET status='refused', prompt=NULL, notice='notConfirmed', updated_at=? WHERE status='sending' AND dispatched=0 AND existing_message_id IS NULL AND COALESCE(text,'')<>''${only("seq")} RETURNING seq`).all(now) as Array<{ seq: number }>);
    // A Send again whose replacement a crash stopped before the engine had any of it (its receipt still not_submitted) is not run by
    // the restart either (MAIN 12-16, option b): the replacement is held as its own chip, with the words and the stop of the chip it
    // replaced, and that chip leaves the list, so the line is one chip. Its receipt ends refused below, as a held chip's does.
    // One steered into a running turn (markDispatched `steer`) is no chip: the engine may have it, so it gets its line (completeUnresolved).
    const replaced = this.attempts() ? db.prepare(`SELECT r.seq AS seq, o.seq AS original, r.status IN ('dispatched','unconfirmed') AND COALESCE(r.notice,'')='notConfirmed' AS steered, t.stop_gen AS stopGen, COALESCE(NULLIF(r.text,''), o.text) AS text
      FROM send_actions a JOIN send_attempts t ON t.attempt_id=a.replacement_attempt_id AND t.phase<>'terminal' AND t.delivery='not_submitted'
      JOIN owner_sends r ON r.send_id=a.replacement_send_id AND r.thread_id=a.thread_id AND r.status IN ('sending','queued','dispatched','unconfirmed','started')
      JOIN send_attempts p ON p.attempt_id=a.target_attempt_id JOIN owner_sends o ON o.queue_id=p.queue_id AND o.thread_id=a.thread_id
      WHERE a.kind='resend' AND a.status='done' AND COALESCE(NULLIF(r.text,''), o.text, '')<>''${only("r.seq")}`).all() as Array<{ seq: number; original: number; steered: number; stopGen: string | null; text: string }> : [];
    for (const row of replaced) {
      if (row.steered) { this.settle(row.original, "cancelled"); continue; }
      db.prepare("UPDATE owner_sends SET status='refused', dispatched=0, prompt=NULL, existing_message_id=NULL, notice='notConfirmed', text=?, stopped=?, stop_gen=?, updated_at=? WHERE seq=?")
        .run(row.text, row.stopGen ? 1 : 0, row.stopGen, now, row.seq);
      this.settle(row.original, "cancelled");
      held.push({ seq: row.seq });
    }
    // ...and its receipt ends refused with it, or the chip's Send again is refused (stop_required) and the line can never be sent.
    // Held chips whose receipt an earlier start left open join them: 1.0.25 held stopped lines without ending their receipts, and a
    // settle below that threw is tried again. Read through send_attempts_open, so this is only the receipts not ended yet. Only a
    // receipt the engine never had (not_submitted): one restore kept open because it may have been sent stays as restore left it.
    // Each row in its own savepoint: a receipt that cannot be settled leaves that chip as it was and never stops the start; a step back (`allOrNothing`) stops at the first.
    const attempts = this.attempts();
    if (attempts) {
      const open = db.prepare(`SELECT s.seq AS seq FROM send_attempts a JOIN owner_sends s ON s.thread_id=a.thread_id AND s.send_id=a.send_id
        WHERE a.phase<>'terminal' AND a.delivery='not_submitted' AND s.stopped=1 AND s.status='refused' AND s.dispatched=0${only("s.seq")}`).all() as Array<{ seq: number }>;
      for (const row of open) if (!held.some((h) => h.seq === row.seq)) held.push({ seq: row.seq });
    }
    for (const { seq } of attempts ? held : []) {
      try {
        this.atomically(() => {
          const row = this.bySeq(seq)!, receipt = this.attemptFor(row);
          if (receipt && receipt.phase !== "terminal") settleReceiptOn(this.db(), attempts!, receipt, "refused", true, row.stopGen);
        });
      } catch (error) {
        // SQLite ended the whole transaction (a full disk does): the holds above are undone, so nothing may go on as if they stood
        if (allOrNothing || !db.isTransaction) throw error;
        console.error("[sends] could not settle the receipt of a held message", error);
      }
    }
  }
  /** A step back to an older release (installation-memory-downgrade.ts), whose start holds none of these: this version's start holds them now, or
   * nothing is changed and it throws. `refused`: as for `recover`. A second message sent while the bot was working is settled here too, by the
   * start's own rule (recoverFollowUps): one that waits for its turn is held as Not sent, and what the older start would act on leaves. */
  holdForStepBack(refused: readonly string[], io: FollowUpIo): void {
    this.atomically((db) => {
      // One with no line yet: the older start gives it its line and its notice, as it does for every send that may have reached the bot.
      const lineless = db.prepare(`UPDATE owner_sends SET status='unconfirmed', notice='notConfirmed' WHERE status IN ('dispatched','unconfirmed') AND message_id IS NULL AND queue_id IN ${followUpIds("open")} RETURNING queue_id AS id`).all() as Array<{ id: string }>;
      for (const { id } of lineless) dropFollowUps(db, id);
      this.recoverFollowUps(io, undefined, true);
      const waiting = (db.prepare(`SELECT queue_id AS id FROM owner_sends WHERE status='queued' AND queue_id IN ${followUpIds("ready")}`).all() as Array<{ id: string }>).map(row => row.id);
      this.holdWaiting([...refused, ...waiting], false, Date.now(), true);
      dropFollowUps(db);
    });
  }

  /**
   * Startup. Rows left "sending" never reached the engine (no marker): they
   * wait again, in their original order. Rows left "dispatched" may have
   * reached it, and "unconfirmed" rows may lack their visible receipt: both are
   * returned, untouched, for `completeUnresolved`, which gives each its line and
   * its state in one transaction. Nothing is sent again on the person's behalf.
   * Runs on EVERY start, so a crash at any point of an earlier run is finished.
   * `refused`: queue ids of sends the owner was already told did not go out while that could not be written here (refused-sends.ts):
   * each is held as a refused chip, never queued. So is the waiting row a Send again made, and a message a Stop took out of the line while that
   * could not be written here, also when it already has its line in the chat. `refusedUnknown`: that list could not be read, so every
   * send that never got an answer is held for the owner ("may not have reached the bot"), never run on a guess.
   * `chat`: only this chat, later in the run (recoverLater): what this run accepted, there or elsewhere, is not touched.
   */
  recover(refused: readonly string[] = [], refusedUnknown = false, chat?: string): { requeued: SendRow[]; unresolved: SendRow[] } {
    return this.atomically((db) => {
      const now = Date.now();
      const left = chat === undefined ? "" : (db.prepare("SELECT seq FROM owner_sends WHERE thread_id=? AND seq<?").all(chat, this.firstOfRun) as Array<{ seq: number }>).map(row => Number(row.seq)).join(",");
      const only = (seq: string) => chat === undefined ? "" : ` AND ${seq} IN (${left})`;
      if (chat === undefined) try { this.atomically(() => this.attempts()?.freeUnstarted()); }
      catch (error) {
        if (!db.isTransaction) throw error; // SQLite ended the whole transaction (as in holdWaiting): nothing below may be kept on its own
        console.error("[sends] could not give back a chat whose turn no engine had", error);
      }
      this.holdWaiting(refused, refusedUnknown, now, false, only);
      const sending = (db.prepare(`SELECT * FROM owner_sends WHERE status='sending' AND dispatched=0${only("seq")} ORDER BY seq`).all() as Array<Record<string, unknown>>).map(row => toRow(row, db));
      const unresolved = (db.prepare(`SELECT * FROM owner_sends WHERE status IN ('dispatched','unconfirmed')${only("seq")} ORDER BY seq`).all() as Array<Record<string, unknown>>).map(row => toRow(row, db));
      db.prepare(`UPDATE owner_sends SET status='queued', updated_at=? WHERE status='sending' AND dispatched=0${only("seq")}`).run(now);
      if (chat === undefined) this.lateOpen.clear();
      return { requeued: sending, unresolved };
    });
  }

  /**
   * Finish every row `recover` returned. A row whose line is in the transcript
   * becomes "started" (it was dispatched) or stays as it is (unconfirmed, line
   * present). A row with no line gets it: the person's words as a steered line
   * plus the "may not have reached the bot" notice, committed together with the
   * row's "unconfirmed" state. A failure on one row leaves that row for the next
   * start and never stops the others.
   */
  completeUnresolved(rows: SendRow[], io: RecoveryIo): { started: number; recorded: number } {
    let started = 0;
    let recorded = 0;
    for (const row of rows) {
      try {
        const landed = io.landed(row);
        if (landed) {
          if (row.status === "dispatched") { this.settle(row.seq, "started", landed.id); started += 1; }
          else if (row.kind === "bot" && row.notice === "notConfirmed" && row.text) this.holdFollowUp(row, row.text);
          else this.scrub(row.seq); // after a restart no late answer can arrive
          continue;
        }
        if (!row.text) continue; // the words are gone with their row; nothing to show
        const lineId = randomUUID();
        this.settleWithLine(row.seq, "unconfirmed", lineId, () => {
          io.appendReceipt(row, lineId);
          this.scrub(row.seq);
        }, "notConfirmed");
        recorded += 1;
      } catch { /* the thread went away, or the write failed: the row stays for the next start */ }
    }
    return { started, recorded };
  }

  /**
   * Startup, before `recover`: the second messages an earlier run handed to a running turn and never settled (a kill, a full disk). Nothing that
   * run saw of its engine is known here, so only what is stored decides:
   *   the turn that took it is stored as finished      done
   *   the owner's Stop reached it, no close was stored back in line with the Stop's mark: `recover` holds it as a chip
   *   any other                                        its line says the bot may not have got it; only the owner sends it again
   *   put back in line and taken by a start whose engine never had a word of it (its receipt)   back in line, once
   * A finished one never changes again, so a second start finds nothing. A row that fails for a reason of its own is left as it is.
   */
  recoverFollowUps(io: FollowUpIo, chat?: string, allOrNothing = false): void {
    const db = this.db();
    const rows = (db.prepare(`SELECT * FROM owner_sends WHERE status IN ('dispatched','unconfirmed','delivered','started') AND queue_id IN ${followUpIds("open", "claimed")}
      ${chat === undefined ? "" : "AND thread_id=? AND seq<?"} ORDER BY seq`).all(...(chat === undefined ? [] : [chat, this.firstOfRun])) as Array<Record<string, unknown>>).map(raw => toRow(raw, db));
    for (const row of rows) {
      const key = { ownerId: row.ownerId, threadId: row.threadId, queueId: row.queueId, generation: row.followUp!.generation };
      try {
        this.atomically(() => {
          if (row.followUp!.state === "claimed") { this.handBackClaimed(row, io); return; }
          const line = row.messageId ? io.line(row) : undefined;
          if (line && (this.turnFinished(row.threadId, key.generation) || row.stopped && io.worked?.(row)) && this.settleFollowUp(key, "done", io)) return;
          // Restore can refuse a handback. It never authorizes a resend or hides an undecided line.
          if (row.stopped && (row.followUp!.restore ?? null) === currentRestoreGeneration(db)) {
            if (line && row.status === "delivered" && this.settleFollowUp(key, "ready", io)) return;
            if (this.settleFollowUp(key, "cancelled", io)) return;
          }
          if ((!row.messageId || line) && !this.settleFollowUp(key, "review", io)) throw new Error("follow-up recovery refused");
        });
      } catch (error) {
        if (allOrNothing || isLowDisk(error) || isLockBusy(error)) throw error;
        console.error("[sends] a second message an earlier run left open could not be settled", error);
      }
    }
  }
  /** The receipt of the message that turn ran for says that it finished. The words the turn wrote are no proof: a stopped turn leaves some too. */
  private turnFinished(threadId: string, generation: string): boolean {
    return Boolean(this.attempts() && this.db().prepare(`SELECT 1 FROM send_attempt_bindings b JOIN send_attempts a ON a.attempt_id=b.attempt_id AND a.binding_epoch=b.binding_epoch
      WHERE b.thread_id=? AND b.generation=? AND a.terminal_outcome='completed' LIMIT 1`).get(threadId, generation));
  }
  /** A start took the message from the line and the run died. Proven unsent, it waits again; anything else is an interrupted turn like any other. */
  private handBackClaimed(row: SendRow, io: FollowUpIo): void {
    const receipt = this.attemptFor(row), lineId = row.messageId ?? row.existingMessageId;
    if (!receipt || row.stopped || (row.followUp?.restore ?? null) !== currentRestoreGeneration(this.db()) || row.status !== "dispatched" && row.status !== "started" || forgetHeld(this.db(), row) || !this.attempts()!.handBackUnsent(receipt.attemptId)) return;
    if (row.status === "dispatched") this.queue(row.seq, lineId ?? undefined);
    else if (lineId) this.requeueStarted(row.seq, lineId, io.line({ ...row, messageId: lineId })?.text ?? row.text);
  }

  /** A restart cannot treat an unstamped steer as proof of delivery or as permission to resend it. */
  recoverUnboundSteers(mark: NonNullable<RecoveryIo["markUnboundSteer"]>): void {
    const db = this.db();
    const rows = db.prepare("SELECT * FROM owner_sends WHERE kind='bot' AND status='delivered' AND turn_id IS NULL AND message_id IS NOT NULL AND existing_message_id IS NULL").all() as Array<Record<string, unknown>>;
    for (const raw of rows) {
      const row = toRow(raw, db);
      if (row.followUp && (row.followUp.state !== "open" || row.stopped || row.restoreHeld || (row.followUp.restore ?? null) !== currentRestoreGeneration(db)
        || this.turnFinished(row.threadId, row.followUp.generation)) || this.hasPassed(row.threadId, row.seq)) continue;
      this.atomically(() => {
        const current = this.bySeq(row.seq);
        if (!current?.messageId || current.turnId || current.status !== "delivered" || forgetHeld(db, current)
          || this.attemptFor(current)?.phase === "terminal") return;
        const line = mark(current, current.messageId);
        if (line && line !== true && line.text) this.holdFollowUp(current, line.text);
        else if (line) this.settle(current.seq, "unconfirmed", current.messageId, "notConfirmed");
      });
    }
  }

  /**
   * Finished rows older than the retention are dropped, and past the row cap the
   * oldest go too. Only rows whose words are in a committed transcript line (or that
   * the owner dismissed) are ever removed: waiting, refused, dispatched and
   * receipt-less rows, and any unconfirmed steer still in `lateOpen` (an ordering
   * barrier), are never pruned. Work is done in fixed-size batches that yield to the
   * event loop between them, so a large ledger never stalls a send or startup.
   * Run at start and on a timer.
   */
  async pruneResolved(olderThanMs: number = TERMINAL_RETENTION_MS, now: number = Date.now(), maxRows: number = TERMINAL_RETENTION_ROWS, batch: number = PRUNE_BATCH_ROWS): Promise<number> {
    let removed = 0;
    const run = (sql: string, ...args: number[]): number => {
      const barrier = [...this.lateOpen.keys()].filter((seq) => Number.isInteger(seq));
      // A row whose send attempt has not ended is how a restart finds an interrupted re-run (markInterruptedReruns): kept until it ends.
      const open = this.attempts() ? " AND NOT EXISTS (SELECT 1 FROM send_attempts a WHERE a.thread_id=owner_sends.thread_id AND a.send_id=owner_sends.send_id AND a.phase<>'terminal')" : "";
      // a row a Forget holds is kept (Astra fenceg3 High 3): its send id stays tied to the hold, so a stale Send again never runs the words
      const forgotten = forgetRefsTable(this.db()) ? ` AND NOT ${forgetHeldSql("send", "owner_sends.thread_id", "'q:' || owner_sends.queue_id")}` : "";
      const exclude = (barrier.length ? ` AND seq NOT IN (${barrier.join(",")})` : "") + open + forgotten;
      // one transaction per batch: the owner rows and their speech send: markers go together (D24-SPEECH-RETENTION design r5.1 P)
      return this.atomically((db) => {
        const gone = db.prepare(`${sql.replace("{X}", exclude)} RETURNING thread_id, send_id`).all(...args) as Array<{ thread_id: string; send_id: string | null }>;
        for (const row of gone) if (row.send_id) deleteSpeechSendMarkers(db, row.thread_id, [row.send_id]);
        return gone.length;
      });
    };
    const cutoff = now - olderThanMs;
    for (;;) {
      const n = run(`DELETE FROM owner_sends WHERE seq IN (SELECT seq FROM owner_sends INDEXED BY owner_sends_prunable WHERE ${PRUNABLE} AND updated_at<?{X} ORDER BY updated_at, seq LIMIT ?)`, cutoff, batch);
      removed += n;
      if (n < batch) break;
      await yieldToEventLoop();
    }
    // The cap: find the row that is the maxRows-th newest (bounded by the cap), then delete older ones in batches.
    const pivot = this.db().prepare(`SELECT updated_at, seq FROM owner_sends INDEXED BY owner_sends_prunable WHERE ${PRUNABLE} ORDER BY updated_at DESC, seq DESC LIMIT 1 OFFSET ?`).get(maxRows) as { updated_at: number; seq: number } | undefined;
    if (pivot) {
      for (;;) {
        const n = run(`DELETE FROM owner_sends WHERE seq IN (SELECT seq FROM owner_sends INDEXED BY owner_sends_prunable WHERE ${PRUNABLE} AND (updated_at, seq)<=(?, ?){X} ORDER BY updated_at, seq LIMIT ?)`, Number(pivot.updated_at), Number(pivot.seq), batch);
        removed += n;
        if (n < batch) break;
        await yieldToEventLoop();
      }
    }
    return removed;
  }

  isOpen(status: SendStatus): boolean { return OPEN.has(status); }
}

export const sendStore = new SendStore();

/**
 * Whether a send attempt may run a row the owner stopped. A row that was not stopped is not this rule's business. A stopped one runs only on
 * the owner's Send again pressed after the Stop: that press presents the token the Stop minted (the held chip carries it). An automatic retry
 * replays the request it repeats, so a retry of an earlier Send again (resend:true, but a token from before the Stop, or none) is held.
 */
export function stoppedResendRuns(prior: Pick<SendRow, "stopped" | "stopGen">, input: { resend?: boolean; stopGen?: string }): boolean {
  if (!prior.stopped) return true;
  return input.resend === true && prior.stopGen !== null && typeof input.stopGen === "string" && input.stopGen === prior.stopGen;
}

function heldBotCard(row: SendRow): boolean {
  // Stop can hold a follow-up before the engine accepts it and it gets a transcript line.
  return row.kind === "bot" && row.status === "refused" && row.notice === "notConfirmed" && (!!row.messageId || row.stopped);
}

/** The chip a client shows for a row that has not landed yet. A "refused" chip carries what
 * "Send again" must repeat exactly (the same send id, reply, mode and responder). */
export function pendingItem(row: SendRow, forgetHold: ReturnType<typeof sendForgetState> = false): {
  queueId: string; sendId?: string; text: string; state: "sending" | "queued" | "refused";
  notice?: SendNoticeCode; replyToId?: string; mode?: "chat" | "goal"; responderId?: string; restoreGen?: string; stopGen?: string;
  /** A notice newer than `notice`, for an app that knows it: "forgotten" (a Forget rewrote the held line). An older app (1.0.25, an older
   * phone app) reads `notice` only, a code it spells. */
  noticeDetail?: "forgotten" | "followUp";
  forgetUnreadable?: true;
  /** When the owner typed it (kept through a hold and a Send again). */
  at: number;
} {
  if (row.status === "refused" || row.status === "failed") {
    return {
      queueId: row.queueId,
      ...(row.sendId ? { sendId: row.sendId } : {}),
      text: forgetHold === "words" ? "" : row.text,
      ...(forgetHold === "unreadable" ? { forgetUnreadable: true } : {}),
      state: "refused",
      notice: row.notice ?? "refused",
      // the durable hold (forgetHeld), never the "[forgotten]" mark in the words: an owner may type that (DESIGN B, W5)
      ...(forgetHold ? { noticeDetail: "forgotten" as const }
        : row.messageId && heldBotCard(row) ? { noticeDetail: "followUp" as const } : {}),
      ...(row.replyToId && !(row.restoreHeld && forgetHold) ? { replyToId: row.replyToId } : {}),
      ...(row.mode === "chat" || row.mode === "goal" ? { mode: row.mode } : {}),
      ...(row.responderId ? { responderId: row.responderId } : {}),
      ...(row.restoreHeld && row.restoreGen ? { restoreGen: row.restoreGen } : {}),
      ...(row.stopped && row.stopGen ? { stopGen: row.stopGen } : {}),
      at: row.createdAt,
    };
  }
  const sending = row.status !== "queued";
  return {
    queueId: sending && row.sendId ? `sending:${row.sendId}` : row.queueId,
    ...(row.sendId ? { sendId: row.sendId } : {}),
    text: row.text,
    state: sending ? "sending" : "queued",
    at: row.createdAt,
  };
}

/** Per-thread admission order: the decision section of one send runs only after
 * every earlier send on the same thread has finished deciding, so a later send
 * can never overtake an earlier one that is still choosing to steer or queue.
 * What an unfinished earlier send leaves behind (an unconfirmed steer that may
 * still be refused) is not a timer here: it is a row, and `blockedByEarlier`
 * keeps every later send behind it until it resolves. */
export class ThreadAdmission {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(threadId) ?? Promise.resolve();
    const current = prior.then(work, work);
    const tail = current.then(() => undefined, () => undefined);
    this.tails.set(threadId, tail);
    void tail.then(() => { if (this.tails.get(threadId) === tail) this.tails.delete(threadId); });
    return current;
  }
}

/** Payload-free fallback after projection pruning. No text is reconstructed. */
function receiptProjection(receipt: AttemptSnapshot, kind: SendKind): SendRow {
  return { seq: 0, kind, ownerId: receipt.ownerId, threadId: receipt.threadId, sendId: receipt.sendId,
    queueId: receipt.queueId ?? receipt.attemptId, fingerprint: receipt.fingerprint, text: "", prompt: null,
    replyToId: null, origin: null, senderSubject: null, mode: null, responderId: null, existingMessageId: null, messageId: receipt.messageId,
    status: receipt.terminalOutcome === "removed" ? "cancelled" : receipt.terminalOutcome === "completed" ? "delivered" : receipt.phase === "terminal" ? "failed" : "unconfirmed",
    notice: null, dispatched: receipt.delivery !== "not_submitted", restoreHeld: Boolean(receipt.restoreGen), restoreGen: receipt.restoreGen,
    stopped: Boolean(receipt.stopGen), stopGen: receipt.stopGen, actionId: null, turnId: null, followUp: null, via: null,
    queueOnly: receipt.queueOnly, isolated: receipt.isolated, viaDevice: null, viaProof: null, attachments: null, attachmentsMalformed: false,
    createdAt: receipt.createdAt, updatedAt: receipt.updatedAt };
}

/** R1/ML3 exact server response, including the terminal non-success receipt. */
export function existingAttemptResponse(receipt: AttemptSnapshot): { ok: boolean; existing: true; threadId: string; receipt: { state: string; attemptId: string; receiptRevision: number } } {
  const state = receipt.terminalOutcome === "removed" ? "removed" : receipt.delivery === "uncertain" || receipt.terminalOutcome === "abandoned_uncertain" ? "unknown" : receipt.terminalOutcome === "completed" ? "ended" : receipt.terminalOutcome ?? (receipt.phase === "queued" ? "queued" : "sending");
  return { ok: receipt.phase !== "terminal" || receipt.terminalOutcome === "completed", existing: true, threadId: receipt.threadId,
    receipt: { state, attemptId: receipt.attemptId, receiptRevision: receipt.revision } };
}
