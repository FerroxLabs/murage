// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { learningLocalPath } from "../bot-learning.ts";
import { DATA_DIR } from "../config.ts";
import { cascadeLineageForget, forgetLineageOfBot } from "./lesson-lineage.ts";
import { DENIED_PLACE } from "./deny.ts";
import { cleanSetAside } from "./set-aside.ts";

/** Offline-safe cleanup of evaluation copies, shared by live forgetting and
 * restore. Original cost/digest receipts survive; copied response text does not. */
export function purgeForgottenEvolutionCopies(db: DatabaseSync): void {
  purgeForgottenEvolutionBindings(db);
  purgeForgottenLearning(db, Date.now());
}

/** The binding subjects that copy evidence (evaluation jobs, procedure reviews and evaluations). */
export const EVOLUTION_BINDING_SUBJECTS = ["gepa-job", "procedure-review-pending", "procedure-review", "procedure-evaluation-preview", "procedure-evaluation-grant", "procedure-evaluation-session"] as const;
/** The evaluation and review bindings that copied forgotten evidence, all of them (restore's installation-wide pass). A forget's
 * durable job goes through them a page at a time instead (memory-revocation.ts bindings phase). */
export function purgeForgottenEvolutionBindings(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT id,subject_id,state,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN (${EVOLUTION_BINDING_SUBJECTS.map(subject => `'${subject}'`).join(",")})`).all();
  for (const row of rows) purgeEvolutionBinding(db, row);
}
/** One binding: revoked, with the words it copied removed, when evidence it names was forgotten (deleted, tombstoned, or in a
 * deleted conversation or bot: deny.ts). */
export function purgeEvolutionBinding(db: DatabaseSync, row: Record<string, unknown>): void {
  const denied = hasTable(db, "memory_deny") ? ` OR EXISTS(SELECT 1 FROM memory_sources s WHERE s.id=?1 AND ${DENIED_PLACE("s")})` : "";
  const sourceForgotten = db.prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM memory_sources WHERE id=?1 AND state='deleted') OR EXISTS(SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?1 AND (revision IS NULL OR revision=?2))${denied}`);
  const recordForgotten = db.prepare("SELECT 1 WHERE EXISTS(SELECT 1 FROM memory_records WHERE id=? AND version=? AND state='deleted') OR EXISTS(SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?))");
  {
    let value: Record<string, any>;
    try { value = JSON.parse(String(row.intent)); } catch { value = {}; }
    const refs = [...(Array.isArray(value.evidence) ? value.evidence : []), ...(Array.isArray(value.snapshot?.evidence) ? value.snapshot.evidence : [])];
    const invalid = row.state === "revoked" || value.revoked === true || !Array.isArray(value.evidence) || refs.some(ref => {
      if (!ref || typeof ref.id !== "string" || !Number.isSafeInteger(ref.revision)) return true;
      if (ref.kind === "source") return Boolean(sourceForgotten.get(ref.id, ref.revision));
      if (ref.kind === "record") return Boolean(recordForgotten.get(ref.id, ref.revision, ref.id, ref.revision));
      return true;
    });
    if (!invalid) return;
    if (row.subject_id === "gepa-job") {
      // Real jobs are gepa-job:<hash> (gepa-ledger.ts) and their receipts carry that id; a damaged row with any other id must never select another subject's rows.
      const receipts = String(row.id).startsWith("gepa-job:") ? db.prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND subject_id LIKE 'gepa-job:%'").all(String(row.id)) : [];
      for (const call of receipts) {
        let receipt: Record<string, unknown>;
        try { receipt = JSON.parse(String(call.intent)); } catch { receipt = {}; }
        const { value: _copiedResponse, ...metadata } = receipt;
        db.prepare("UPDATE memory_scope_bindings SET state='revoked',intent=? WHERE id=?").run(JSON.stringify({ ...metadata, state: "revoked" }), String(call.id));
      }
      db.prepare("UPDATE memory_scope_bindings SET state='revoked',intent=? WHERE id=?").run(JSON.stringify({ ...value, evidence: [], revoked: true }), String(row.id));
    } else if (row.subject_id === "procedure-evaluation-preview" || row.subject_id === "procedure-evaluation-grant" || row.subject_id === "procedure-evaluation-session") {
      db.prepare("UPDATE memory_scope_bindings SET state='revoked',intent=? WHERE id=?").run(JSON.stringify({ ...value, evidence: [], revoked: true, reason: "MEMORY_EVIDENCE_FORGOTTEN" }), String(row.id));
    } else {
      // proposedText, beforeText and editedText are suggestion words (B7c) that came from the evidence.
      const { snapshot: _snapshot, receipt: _receipt, trigger: _trigger, proposedText: _proposed, beforeText: _before, editedText: _edited, ...metadata } = value;
      db.prepare("UPDATE memory_scope_bindings SET subject_id='procedure-review',state='revoked',intent=? WHERE id=?").run(JSON.stringify({ ...metadata, evidence: [], status: "cancelled", reason: "MEMORY_EVIDENCE_FORGOTTEN" }), String(row.id));
    }
  }
}

const hasTable = (db: DatabaseSync, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

/** Ids and message ids of every source that is deleted, tombstoned or sits in a
 * thread the owner excluded from learning. */
function forgottenSources(db: DatabaseSync) {
  const rows = db.prepare(`SELECT s.id,s.message_id,s.thread_id,
      (s.state='deleted' OR EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id)) AS gone,
      EXISTS(SELECT 1 FROM memory_scope_bindings b,json_each(b.intent,'$.excludedThreadIds') e WHERE b.id='memory-owner-settings' AND e.value=s.thread_id) AS excluded
    FROM memory_sources s WHERE s.state='deleted'
      OR EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id)
      OR EXISTS(SELECT 1 FROM memory_scope_bindings b,json_each(b.intent,'$.excludedThreadIds') e WHERE b.id='memory-owner-settings' AND e.value=s.thread_id)`).all();
  const ids = new Set<string>(), messages = new Set<string>(), threads = new Set<string>();
  for (const row of rows) {
    ids.add(String(row.id));
    if (typeof row.message_id === "string") messages.add(row.message_id);
    if (row.excluded && typeof row.thread_id === "string") threads.add(row.thread_id);
  }
  return { ids, messages, threads };
}

/** Evidence lists name sources as {kind:"source",id}, {sourceId} or {messageId}. */
function evidenceForgotten(json: unknown, forgotten: Forgotten): boolean {
  let value: unknown;
  try { value = typeof json === "string" ? JSON.parse(json) : null; } catch { return false; }
  // B2's feedback evidence is one object {feedbackId, phrase, messageId, action}; the source lists are arrays.
  const single = value && typeof value === "object" && !Array.isArray(value) && ("messageId" in value || "sourceId" in value || "feedbackId" in value);
  const list = single ? [value] : Array.isArray(value) ? value : value && typeof value === "object" ? Object.values(value) : [];
  return list.some(item => {
    if (!item || typeof item !== "object") return false;
    const ref = item as Record<string, unknown>;
    return (typeof ref.id === "string" && (ref.kind === undefined || ref.kind === "source") && forgotten.ids.has(ref.id))
      || (typeof ref.sourceId === "string" && forgotten.ids.has(ref.sourceId))
      || (typeof ref.messageId === "string" && forgotten.messages.has(ref.messageId));
  });
}

/** Forgetting a source removes what was learned from it (design 11):
 * - pending learning runs for an affected bot are cancelled and drop their digests;
 * - active lessons that lost their evidence become `unsupported` (the owner decides);
 * - suggestions and unconfirmed lessons become `stale` with their text removed;
 * - feedback on a forgotten message loses its correction text and expires;
 * - episodes that include a forgotten message or sit in an excluded thread stop
 *   being eligible. Idempotent; runs on live forgetting and on restore. */
export function purgeForgottenLearning(db: DatabaseSync, now = Date.now()): { lessons: number; feedback: number; episodes: number; runs: number } {
  if (!hasTable(db, "memory_lessons")) return { lessons: 0, feedback: 0, episodes: 0, runs: 0 };
  const forgotten = forgottenSources(db);
  if (!forgotten.ids.size) return { lessons: 0, feedback: 0, episodes: 0, runs: 0 };
  return purgeLearningFor(db, { ids: [...forgotten.ids], messages: [...forgotten.messages], threads: [...forgotten.threads] }, now);
}

/** What a purge takes out: membership tests, so a durable job asks its own target rows by key instead of holding them in memory. */
type Has = { has(id: string): boolean };
type Forgotten = { ids: Has; messages: Has; threads: Has };
/** A durable job's targets as lookups (memory-revocation.ts learning phase). */
export type LearningLookup = { source(id: string): boolean; message(id: string): boolean; thread(id: string): boolean };
const fromLookup = (lookup: LearningLookup): Forgotten => ({ ids: { has: lookup.source }, messages: { has: lookup.message }, threads: { has: lookup.thread } });
/** One bot's local lesson folder: a lesson file that rested on a forgotten message goes (T1-16d). */
function purgeLearningLocalBot(dir: string, forgotten: Forgotten, from = 0, limit = Number.MAX_SAFE_INTEGER): { more: boolean; advance: number; read: number } {
  let files: string[];
  try { files = readdirSync(dir).filter(file => file.endsWith(".json")).sort(); } catch { return { more: false, advance: 0, read: 0 }; }
  // a removed file shifts the later ones down: the page is read before any goes, and the cursor counts only the kept ones
  const page = files.slice(from, from + limit);
  let kept = 0;
  for (const file of page) {
    let removed = false;
    try {
      const lesson = JSON.parse(readFileSync(join(dir, file), "utf8")) as { evidence?: unknown };
      if (evidenceForgotten(JSON.stringify(lesson.evidence ?? null), forgotten)) { rmSync(join(dir, file), { force: true }); removed = true; }
    } catch { /* a damaged file is not a lesson */ }
    if (!removed) kept++;
  }
  return { more: from + page.length < files.length, advance: kept, read: page.length };
}
/** Deleting a conversation forgets what was learned from it, even when no memory
 * source was ever captured for it (memory off, or capture paused). Owner-typed
 * text in memory_feedback.correction and memory_outcomes.reason/label goes with
 * it. Runs inside the delete's own transaction, before the messages go. */
export function purgeThreadLearning(db: DatabaseSync, threadId: string, now = Date.now()): void {
  if (!hasTable(db, "memory_lessons")) return;
  const messages = new Set(hasTable(db, "messages") ? (db.prepare("SELECT id FROM messages WHERE thread_id=?").all(threadId) as Array<{ id: unknown }>).map(row => String(row.id)) : []);
  purgeLearningFor(db, { ids: [], messages: [...messages], threads: [threadId] }, now);
}

export type RecordedTool = { threadId: string; turnId: string } | { threadId: string; legacyLabel: string };

/** A Forget of words (message-db.ts forgetSpansInMessages, inside its transaction: MAIN-RULING :35718 R22-1 CONDITION A): what was learned
 * from the lines it recorded goes, by the purge a source's end runs. A recorded tool row takes the feedback on its turn with it: that row's
 * target_action is the tool's name and a repeated complaint writes the name into a lesson (CONDITION B), so the owner lines of that feedback
 * are purged as recorded lines too. */
export function purgeRecordedLearning(db: DatabaseSync, messageIds: readonly string[], tools: readonly RecordedTool[], praiseReplyRecorded: LearningPurgeTarget["praiseReplyRecorded"], now = Date.now()): void {
  if (!hasTable(db, "memory_lessons")) return;
  const messages = new Set(messageIds);
  const onTurn = db.prepare("SELECT message_id FROM memory_feedback WHERE thread_id=? AND target_turn_id=?");
  // Feedback linked to a reply without a turn ID can still name a tool that has one.
  const onLegacyLabel = db.prepare("SELECT message_id FROM memory_feedback WHERE thread_id=? AND target_turn_id IS NULL AND target_message_id IS NOT NULL AND target_action=?");
  for (const tool of tools) {
    const feedback = "turnId" in tool ? onTurn.all(tool.threadId, tool.turnId) : onLegacyLabel.all(tool.threadId, tool.legacyLabel);
    for (const row of feedback) if (typeof row.message_id === "string") messages.add(row.message_id);
  }
  if (messages.size) purgeLearningFor(db, { ids: [], messages: [...messages], threads: [], praiseReplyRecorded }, now);
}

function purgeLearningFor(db: DatabaseSync, target: LearningPurgeTarget, now: number, dataDir = DATA_DIR): { lessons: number; feedback: number; episodes: number; runs: number } {
  const cursor = newLearningPurgeCursor();
  while (!purgeLearningStep(db, target, cursor, Number.MAX_SAFE_INTEGER, now, dataDir));
  return cursor.done;
}

/** What one forget (or one deleted conversation) takes out of what was learned: source ids, message ids, whole threads. */
export type LearningPurgeTarget = { ids: string[]; messages: string[]; threads: string[]; praiseReplyRecorded?: (threadId: string, replyId: string) => boolean };
/** Where a sliced purge is: the step, the last rowid it read in that step's table (or the bot folder index), its end, and the bots touched. */
export type LearningPurgeCursor = { step: number; after: number; end: number | null; bots: string[]; done: { lessons: number; feedback: number; episodes: number; runs: number }; read?: number; file?: number; run?: string };
export const newLearningPurgeCursor = (): LearningPurgeCursor => ({ step: 0, after: 0, end: null, bots: [], done: { lessons: 0, feedback: 0, episodes: 0, runs: 0 } });
const LEARNING_STEP_TABLES = ["memory_lessons", "memory_feedback", "memory_outcomes", "memory_learning_events", "memory_episodes"] as const;

/** One bounded step of the learning purge: at most `rows` rowids of one table (a window of rowids, so a step reads at most that many
 * rows whatever matches), or one bot's local lesson folder, or the open learning runs. True when every step is done. Lessons go
 * first: they are what reaches a prompt (renderLearnedBlock refuses one resting on forgotten material meanwhile: lessons.ts lessonEvidenceForgotten). */
export function purgeLearningStep(db: DatabaseSync, target: LearningPurgeTarget | LearningLookup, cursor: LearningPurgeCursor, rows: number, now = Date.now(), dataDir = DATA_DIR): boolean {
  if (!hasTable(db, "memory_lessons")) return true;
  let forgotten: Forgotten;
  if ("source" in target) forgotten = fromLookup(target);
  else {
    if (!target.ids.length && !target.messages.length && !target.threads.length) return true;
    forgotten = { ids: new Set(target.ids), messages: new Set(target.messages), threads: new Set(target.threads) };
  }
  const bots = new Set(cursor.bots), done = cursor.done;
  const inThreads = (thread: unknown) => typeof thread === "string" && forgotten.threads.has(thread);
  const table = LEARNING_STEP_TABLES[cursor.step];
  if (table) {
    if (cursor.end === null) cursor.end = Number(db.prepare(`SELECT max(rowid) AS m FROM ${table}`).get()?.m ?? 0);
    const lo = cursor.after, hi = Math.min(cursor.end, lo + Math.max(1, rows));
    const window = "rowid>? AND rowid<=?";
    if (table === "memory_lessons") {
      // Every row that still holds evidence, whatever its state or version (MAIN-RULING :23564 (1): an undone lesson, a retired one with
      // no spec and an older version of an edited one lose their words too).
      // one page of copies for the whole step, shared by every lesson it reaches (ASTRA r35 pre-check: not a page per lesson)
      let copyBudget = Math.max(1, rows);
      for (const row of db.prepare(`SELECT rowid AS rid,id,bot_id,evidence FROM memory_lessons WHERE ${window} AND evidence IS NOT NULL ORDER BY rowid`).all(lo, hi)) {
        if (!evidenceForgotten(row.evidence, forgotten)) continue;
        // Lineage (B11): what was shared from this lesson leaves the recipients too, first and one page of copies a step (ASTRA :23320,
        // MAIN-RULING :23564 (3)). The lesson keeps its evidence until its copies are done, so the next step (or a restart) reads it again;
        // copies are picked by the words they still hold, so an Undo, Keep or edit between pages changes nothing.
        const copies = cascadeLineageForget(db, String(row.id), now, copyBudget);
        done.lessons += copies; cursor.read = (cursor.read ?? 0) + copies; copyBudget -= copies;
        if (copyBudget <= 0) { cursor.bots = [...bots]; cursor.read += Number(row.rid) - lo; cursor.after = Number(row.rid) - 1; return false; }
        // Then every version of the lesson resting on the forgotten material, including one an edit added after this step began. The two
        // end states the purge writes (:23564 (2)): active -> unsupported (T1-16a), anything else -> stale; Keep and restore refuse both.
        for (const version of db.prepare("SELECT version,state,evidence FROM memory_lessons WHERE id=? AND evidence IS NOT NULL").all(String(row.id))) {
          if (!evidenceForgotten(version.evidence, forgotten)) continue;
          db.prepare(version.state === "active" ? "UPDATE memory_lessons SET state='unsupported',kind='note',spec=NULL,where_=NULL,text='',evidence=NULL,decided_at=? WHERE id=? AND version=?" : "UPDATE memory_lessons SET state='stale',kind='note',spec=NULL,where_=NULL,text='',evidence=NULL,decided_at=? WHERE id=? AND version=?").run(now, String(row.id), Number(version.version));
          done.lessons++;
        }
        bots.add(String(row.bot_id));
      }
    } else if (table === "memory_feedback") {
      for (const row of db.prepare(`SELECT id,bot_id,thread_id,message_id,target_message_id FROM memory_feedback WHERE ${window} AND (state!='expired' OR correction IS NOT NULL OR (target_action IS NOT NULL AND substr(id,1,5)<>'edit:'))`).all(lo, hi)) {
        const hit = [row.message_id, row.target_message_id].some(id => typeof id === "string" && forgotten.messages.has(id)) || inThreads(row.thread_id);
        if (!hit) continue;
        // the tool name it pointed at goes too (MAIN :35718 CONDITION B); only an owner's edit row (id edit:<message>, outcomes.ts:438) keeps its
        // kind marker, which holds no words and keeps the count; a tool name that reads "Edit: ..." is not one (Astra r24 pass 2 High)
        db.prepare("UPDATE memory_feedback SET state='expired',correction=NULL,target_action=CASE WHEN substr(id,1,5)='edit:' THEN target_action END WHERE id=?").run(String(row.id));
        bots.add(String(row.bot_id)); done.feedback++;
      }
    } else if (table === "memory_outcomes") {
      // Owner-typed text on an outcome mark (the reason, a proposal's note) goes; the mark's count stays.
      for (const row of db.prepare(`SELECT id,bot_id,thread_id,source_event_key FROM memory_outcomes WHERE ${window} AND (reason IS NOT NULL OR label IS NOT NULL)`).all(lo, hi)) {
        const key = typeof row.source_event_key === "string" ? row.source_event_key : "";
        const message = key.split("#")[0]!.replace(/^(?:mark|proposal):/, "");
        if (!(inThreads(row.thread_id) || (message && forgotten.messages.has(message)))) continue;
        db.prepare("UPDATE memory_outcomes SET reason=NULL,label=NULL WHERE id=?").run(String(row.id));
        bots.add(String(row.bot_id));
      }
    } else if (table === "memory_learning_events") {
      // an event whose prior is a record that ended goes, as in applyMemoryTombstones (no index on the prior: read by rowid window)
      db.prepare(`DELETE FROM memory_learning_events WHERE ${window} AND prior_id IS NOT NULL AND EXISTS (SELECT 1 FROM memory_records r WHERE r.id=memory_learning_events.prior_id AND r.version=memory_learning_events.prior_version AND r.state='deleted')`).run(lo, hi);
      const praiseReplyRecorded = "praiseReplyRecorded" in target ? target.praiseReplyRecorded : undefined;
      // Praise quotes the joined reply, even though its chip is attached to one piece (learning-wiring.ts afterFeedback).
      for (const row of db.prepare(`SELECT id,json_extract(detail,'$.threadId') AS thread,json_extract(detail,'$.replyMessageId') AS reply,json_extract(detail,'$.variant') AS variant FROM memory_learning_events WHERE ${window} AND json_extract(detail,'$.label') IS NOT NULL`).all(lo, hi)) {
        if (!inThreads(row.thread) && !(typeof row.reply === "string" && forgotten.messages.has(row.reply))) {
          if (row.variant !== "praise" || typeof row.thread !== "string" || typeof row.reply !== "string") continue;
          if (!praiseReplyRecorded?.(row.thread, row.reply)) continue;
        }
        db.prepare("UPDATE memory_learning_events SET detail=json_remove(detail,'$.label') WHERE id=?").run(String(row.id));
      }
    } else {
      for (const row of db.prepare(`SELECT id,bot_id,thread_id,start_message_id,end_message_id,source_revisions FROM memory_episodes WHERE ${window} AND excluded_at IS NULL`).all(lo, hi)) {
        const hit = inThreads(row.thread_id) || [row.start_message_id, row.end_message_id].some(id => typeof id === "string" && forgotten.messages.has(id)) || evidenceForgotten(row.source_revisions, forgotten);
        if (!hit) continue;
        db.prepare("UPDATE memory_episodes SET eligible=0,excluded_at=? WHERE id=?").run(now, String(row.id));
        bots.add(String(row.bot_id)); done.episodes++;
      }
    }
    cursor.bots = [...bots]; cursor.read = (cursor.read ?? 0) + (hi - lo) + 1;
    if (hi >= cursor.end) { cursor.step++; cursor.after = 0; cursor.end = null; } else cursor.after = hi;
    return false;
  }
  if (cursor.step === LEARNING_STEP_TABLES.length) {
    // Prospect-derived lessons live in learning-local/<bot>/lessons/<id>.json: one bot's folder per step (T1-16d).
    // one bot's folder, a page of its lesson files at a time
    const root = learningLocalPath(dataDir);
    const folders = existsSync(root) ? readdirSync(root).filter(bot => SAFE_SEGMENT.test(bot)).sort() : [];
    if (cursor.after >= folders.length) { cursor.step++; cursor.after = 0; cursor.file = 0; return false; }
    const page = Math.max(1, Math.min(rows, 64));
    const step = purgeLearningLocalBot(join(root, folders[cursor.after]!, "lessons"), forgotten, cursor.file ?? 0, page);
    cursor.read = (cursor.read ?? 0) + step.read + 1;
    if (!step.more) { cursor.after++; cursor.file = 0; } else cursor.file = (cursor.file ?? 0) + step.advance;
    return false;
  }
  // the open learning runs of every bot touched, a page of run ids at a time (no index on finished_at: the page bounds the read)
  const page = db.prepare("SELECT id,bot_id,finished_at FROM memory_learning_runs WHERE id>? ORDER BY id LIMIT ?").all(cursor.run ?? "", Math.max(1, rows));
  for (const row of page) {
    if (row.finished_at !== null || !bots.has(String(row.bot_id))) continue;
    db.prepare("UPDATE memory_learning_runs SET state='cancelled',reason='MEMORY_EVIDENCE_FORGOTTEN',corpus_digest=NULL,holdout_digest=NULL,holdout_groups=NULL,finished_at=? WHERE id=?").run(now, String(row.id));
    done.runs++;
  }
  cursor.read = (cursor.read ?? 0) + page.length + 1;
  if (page.length >= Math.max(1, rows)) { cursor.run = String(page[page.length - 1]!.id); return false; }
  cursor.step++;
  return true;
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function learningLocalBotDir(dataDir: string, botId: string): string {
  if (!SAFE_SEGMENT.test(botId) || botId.includes("..")) throw new Error("INVALID_BOT_ID");
  return learningLocalPath(dataDir, botId);
}

/** "Forget this learning data" for one bot: purges every derived row and the
 * bot's learning-local folder. The conversations themselves are untouched. */
export function forgetBotLearningData(db: DatabaseSync, dataDir: string, botId: string): { rows: number; localRemoved: boolean } {
  const dir = learningLocalBotDir(dataDir, botId);
  const localRemoved = lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
  let rows = 0;
  // SR07 H2: the place first: the bot and its lessons, whose ids a copy handed to another bot names as its parent (set-aside.ts)
  cleanSetAside([botId, ...hasTable(db, "memory_lessons") ? (db.prepare("SELECT id FROM memory_lessons WHERE bot_id=?").all(botId) as Array<{ id: string }>).map(row => row.id) : []], { dir: dataDir, db });
  if (hasTable(db, "memory_lessons")) {
    forgetLineageOfBot(db, botId, Date.now()); // copies this bot handed to other bots go with it
    for (const table of ["memory_outcomes", "memory_feedback", "memory_lessons", "memory_episodes", "memory_learning_runs", "memory_backfill_cursors"]) rows += Number(db.prepare(`DELETE FROM ${table} WHERE bot_id=?`).run(botId).changes);
    // The ledger holds reply snippets and the suggestion rows hold skill and routine words: both are this bot's learning data (T1-16c).
    if (hasTable(db, "memory_learning_events")) rows += Number(db.prepare("DELETE FROM memory_learning_events WHERE bot_id=?").run(botId).changes);
    rows += Number(db.prepare("DELETE FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('procedure-review-pending','procedure-review') AND json_extract(intent,'$.botId')=?").run(botId).changes);
  }
  if (localRemoved) rmSync(dir, { recursive: true, force: true });
  return { rows, localRemoved };
}

const DAY = 86_400_000;
export const LEARNING_RETENTION = Object.freeze({ proposedOutcomeMs: 30 * DAY, supersededTextMs: 90 * DAY, receiptMs: 365 * DAY, tempCorpusMs: DAY });

/** Retention (design 11, R22): unconfirmed proposed outcomes 30 days; text of
 * undone, retired and stale lessons 90 days (the row and its lineage stay);
 * content-free run receipts 12 months; leftover temporary corpus folders under
 * learning-local one day. Applied lessons and their lineage are never swept. */
export function sweepLearningRetention(db: DatabaseSync, opts: { now?: number; dataDir?: string } = {}): { outcomes: number; lessonTexts: number; runs: number; corpora: number } {
  const now = opts.now ?? Date.now(), done = { outcomes: 0, lessonTexts: 0, runs: 0, corpora: 0 };
  if (hasTable(db, "memory_lessons")) {
    done.outcomes = Number(db.prepare("DELETE FROM memory_outcomes WHERE confirmed_by IS NULL AND proposed_by!='owner' AND revoked_at IS NULL AND created_at<?").run(now - LEARNING_RETENTION.proposedOutcomeMs).changes);
    done.lessonTexts = Number(db.prepare("UPDATE memory_lessons SET kind='note',spec=NULL,where_=NULL,text='',evidence=NULL WHERE state IN ('undone','retired','stale') AND (text!='' OR evidence IS NOT NULL) AND COALESCE(decided_at,created_at)<?").run(now - LEARNING_RETENTION.supersededTextMs).changes);
    done.runs = Number(db.prepare("DELETE FROM memory_learning_runs WHERE finished_at IS NOT NULL AND finished_at<?").run(now - LEARNING_RETENTION.receiptMs).changes);
  }
  const root = opts.dataDir ? learningLocalPath(opts.dataDir) : null;
  if (root && existsSync(root)) {
    for (const bot of readdirSync(root)) {
      if (!SAFE_SEGMENT.test(bot)) continue;
      const botDir = join(root, bot);
      let entries: string[];
      try { entries = readdirSync(botDir); } catch { continue; }
      for (const entry of entries) {
        if (!/^corpus/.test(entry)) continue;
        const path = join(botDir, entry);
        try { if (now - statSync(path).mtimeMs > LEARNING_RETENTION.tempCorpusMs) { rmSync(path, { recursive: true, force: true }); done.corpora++; } } catch { /* already gone */ }
      }
    }
  }
  return done;
}
