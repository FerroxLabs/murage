import { markProjectDerivedStale } from "./project-tables.ts";
import { dropStepDetails } from "./step-detail.ts";
import { noteProjectForget } from "./project-forget.ts";
import { deleteFolderTrustActivity } from "./folder-trust-activity.ts";
import { routineMessageAnchor } from "./routine-message-links.ts";
import { assertCardAuthorized, storedRecordAnswer, terminalLegacy } from './decision/records.ts';
import { DATA_DIR } from "./config.ts";
import { dataRoots, ownedPath } from "./data-roots.ts";
import { rebaseDone, rebaseInputKey, rebaseStart } from "./stored-paths.ts";
import { rebaseAttachmentRecord } from "./attachment-paths.ts";
// SQLite persistence for thread transcripts.
//
// messages-<threadId>.json rewrote the WHOLE thread file on every append —
// a long computer-use thread reaches megabytes, so each new message cost
// more disk than the last. This store writes deltas instead: one INSERT
// per message, one UPDATE per patch, and reads a thread once into the
// Store's in-memory cache. Node's SQLite (built into Node ≥23.4) keeps it
// dependency-free — nothing new to bundle for the packaged app.
//
// Legacy JSON thread files import lazily: the first read of a thread with
// no rows pulls the old file in, after which the DB is the source of
// truth (the JSON file is left behind as a one-time backup).
import { stampEmailDerived } from "./email/external-marks.ts";
import { syncThreadSummary } from "./thread-summary.ts";
import { noteThreadChanged, threadActivitySeq, threadsChangedSince } from "./thread-activity.ts";
import { bumpForMessage, bumpMessagesVersion } from "./inbox-version.ts";
import { initializeOwnerSends } from "./send-store.ts";
import { deleteSpeechSendMarkers } from "./tts/reply-schema.ts";
import { noteHandoffEvidence } from "./handoff-evidence.ts";
import type { ProviderReply } from "./provider-reply.ts";
import { scrubOwnerSendsOfThread } from "./room-requests.ts";
import { recordOwnerDeletion } from "./owner-deletions.ts";
import { dropForgetRefs, recordForgetRefs, type ForgetRef } from "./forget-refs.ts";
import { chmodSync, readFileSync, renameSync } from "node:fs";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

import { isOpenCardJson } from "./message-tables.ts";
import { prioritizeThread, stepPriorityThreads, threadCardsReady, readIndexState, writeIndexState, attachmentNamesIn, keyedCardsOf, mayBeKeyed, startTranscriptBackfill, onAttachmentIndexDone, stepUpRow, type KeyedFamily } from "./transcript-backfill.ts";

import { SEQ_INDEX, newestSeqOf, nextSeq, rowToMessage, seqOfRow, storedJson, storedRowBytes, threadNumbered } from "./transcript-seq.ts";
import { bindOwnerText, ownerTextOf } from "./transcript-page.ts";
import { checkStoredRow } from "./stored-row-check.ts";
import { database as openDatabase, databaseGeneration, closeDatabase, closeDatabaseForShutdown, transaction, withBusyBudget, BACKGROUND_BUSY_MS, isDatabaseBusy } from "./database.ts";
import { browserCheckIndexExists, isPendingBrowserCheck } from "./message-tables.ts";
import type { Message } from "./store.ts";
// runtime use only (inside searchDoor): bot-read.ts imports this module, so nothing of it is read while the modules load
import { rowsShown, type Viewer } from "./bot-read.ts";
import { attachmentReferencesIn, messageJsonReferences } from "./attachment-access.ts";
import { attachmentTagSpans } from "../src/lib/composer-attachments.ts";
import { imagePathsOf, tagImagePaths } from "./message-image-paths.ts";
import { readForForget, spansInNewText, wordSpans } from "./memory/forget-match.ts";
import { inertMaskedLine, type MentionPeers } from "./memory/forgotten-phrases.ts";
import { type ForgetLine, WORDS_FORGET_PLACES } from "./memory/forget-words-places.ts";
import { purgeRecordedLearning, type RecordedTool } from "./memory/evolution-forgetting.ts";
import { ANSWERS_JSON_PREFIX, answersJsonPairs, maskQuestionAnswer } from "../shared/questions.ts";
import { captureMessage, captureBranchChange, captureThreadDeletion, exportPasteNoted, saidWithoutMemory } from "./memory/capture.ts";
import { isCanaryTestText, testTurnRunning } from "./canary-test.ts";
import { memcoreOn } from "./memcore/door.ts";
import { chatRowCommitted, chatWindowsPurged } from "./memcore/chat-windows.ts";
import { afterCommit } from "./tx-scope.ts";
import { noteFluxCaptureHold } from "./flux-capture-hold.ts";
import { forgetFuigoMemoryAlias, forgetFuigoRoutedHome } from "./drivers/acp/fuigo-memory-permission.ts";
import { threadKey as keyOfThread, LINE_TEXT } from "./branch-index.ts";
import { lineClassesOf } from "./line-classes.ts";
import { TURN_CANDIDATE, TURN_EXPR, TURN_INDEX, TURN_INDEX_LEGACY_EXPR, TURN_INDEX_LEGACY_CANDIDATE, TURN_INDEX_NOT_READY, TurnIndexNotReadyError } from "./message-tables.ts";
import { optionalIndexReady, preListenIndexDeferred } from "./memory/optional-index.ts";
import { boundedBranchWalk, isPrepared as isThreadPrepared, branchRows, branchTester, childRowids, requirePrepared, afterInsert, afterSpliceAfter, afterSpliceBefore, afterUpdate, forgetThread } from "./branch-store.ts";
import { closeThreadTurns, currentTurnLineage, extendLineage, markThreadNotReady, noLineageToken, openTurnsBegan, openTurnsParents, readyImportedThread, redactTurnText, runningTurnFor, turnWithheldFromBots, turnOfProvider, turnsOfProviderAnywhere, writeLineage, writerTurnFor } from "./memory/lineage-write.ts";
import { isMurageLine } from "./murage-line.ts";
import { isMurageAuthored, isMurageVoice, murageReportSql, murageVoiceSql } from "./murage-voice.ts";
import { commitRevoke, hideReplyLine } from "./memory/revoke-commit.ts";
import { sessionLineChanged } from "./memory/session-proof-schema.ts";
import { lineOf } from "./memory/revoke-marker.ts";
import { COPY_ORIGINS, type LineAuthor, type LineageParents, type LineageRef, type LineageToken, type TurnLineage } from "./memory/lineage-types.ts";
import { SetupThreadFactsCache } from "./setup-thread-facts.ts";
import type { SetupThreadFacts } from "./setup.ts";

/** The setup checklist's per-conversation facts, kept per database handle
 *  until the conversation is written (every writer below touches it). */
const setupFacts = new WeakMap<DatabaseSync, SetupThreadFactsCache>();
function setupFactsCache(database: DatabaseSync): SetupThreadFactsCache {
  let cache = setupFacts.get(database);
  if (!cache) { cache = new SetupThreadFactsCache(database); setupFacts.set(database, cache); }
  return cache;
}
/** Whether an engine answered in a conversation, and any newer provider refusal: a few indexed rows, never the transcript. */
export function setupFactsFor(threadId: string): SetupThreadFacts {
  return setupFactsCache(db()).facts(threadId);
}


export interface ThreadRows {
  messages: Message[];
  activeLeafId: string | null;
}

/** Read one thread, importing its legacy JSON file on first touch, unless `mayImport` says the owner deleted it. */
export function readThread(threadId: string, legacyFile: string, mayImport: () => boolean = () => true): ThreadRows {
  // a numbered thread in its number order, a legacy one in storage order (ROOM-ORDER-DESIGN r7 R2): one probe picks the statement
  const rows = (threadNumbered(db(), threadId)
    ? db().prepare(`SELECT seq, json FROM messages INDEXED BY ${SEQ_INDEX} WHERE thread_id = ? ORDER BY seq`)
    : db().prepare("SELECT seq, json FROM messages WHERE thread_id = ? ORDER BY rowid")
  ).all(threadId) as Array<{ seq: number | null; json: string }>;
  if (rows.length) {
    const state = db()
      .prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?")
      .get(threadId) as { active_leaf_id: string | null } | undefined;
    const messages = rows.map(rowToMessage);
    return { messages, activeLeafId: state?.active_leaf_id ?? null };
  }
  return mayImport() ? importLegacy(threadId, legacyFile) : { messages: [], activeLeafId: null };
}

/** A bounded, chronological slice of one thread's rows, untransformed.
 * `previous` is the row immediately before the first returned row (when the
 * slice is non-empty and one exists), so a reader can chain legacy rows that
 * carry no parentId exactly as a full load would. */
export interface ThreadSlice {
  messages: Message[];
  previous: Message | null;
  /** A page missing damaged rows cannot be cached as a complete thread. */
  incomplete?: true;
  /** Rows exist before the first returned row. */
  hasMore: boolean;
}

// A page's order key: `seq` for a numbered thread (served by messages_thread_seq), the rowid for a legacy one (served by the
// messages_thread index, whose entries are in rowid order within a thread). Both are the order readThread() returns, and a page
// is wholly one or the other: the probe is made once per read (ROOM-ORDER-DESIGN r7 R2).
type PageKey = "seq" | "rowid";
const pageKey = (threadId: string): PageKey => (threadNumbered(db(), threadId) ? "seq" : "rowid");
const PAGE_SQL = {
  seq: {
    newest: `SELECT seq, json FROM messages INDEXED BY ${SEQ_INDEX} WHERE thread_id = ? ORDER BY seq DESC LIMIT ?`,
    before: `SELECT seq, json FROM messages INDEXED BY ${SEQ_INDEX} WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
    from: `SELECT seq, json FROM messages INDEXED BY ${SEQ_INDEX} WHERE thread_id = ? AND seq >= ? ORDER BY seq LIMIT ?`,
  },
  rowid: {
    newest: "SELECT seq, json FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?",
    before: "SELECT seq, json FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?",
    from: "SELECT seq, json FROM messages WHERE thread_id = ? AND rowid >= ? ORDER BY rowid LIMIT ?",
  },
} as const;
const rowsDescending = (threadId: string, limit: number, key: PageKey, before?: number) =>
  (before === undefined
    ? db().prepare(PAGE_SQL[key].newest).all(threadId, limit)
    : db().prepare(PAGE_SQL[key].before).all(threadId, before, limit)
  ) as Array<{ seq: number | null; json: string }>;
/** The anchor row's place under `key`: its number or its rowid. */
const anchorOf = (threadId: string, messageId: string, key: PageKey): number | null =>
  key === "seq" ? messageSeq(threadId, messageId) : messageRowid(threadId, messageId);

/** Whether the thread's rows are all numbered (transcript-seq.ts threadNumbered): its pages are numbered deliveries. */
export function threadIsNumbered(threadId: string): boolean { return threadNumbered(db(), threadId); }
/** The thread's MAX(seq) (0 when empty), or undefined while it is not numbered: one probe on the index. */
export function newestSeq(threadId: string): number | undefined { return newestSeqOf(db(), threadId); }

/** A row's number in its thread (messages.seq), or null: no such row, or its thread is not numbered yet. Transcript paging only;
 * the branch and splice indexes keep messageRowid. */
export function messageSeq(threadId: string, messageId: string): number | null {
  return seqOfRow(db(), threadId, messageId);
}

function messageRowid(threadId: string, messageId: string): number | null {
  const row = db().prepare("SELECT rowid AS position FROM messages WHERE thread_id = ? AND id = ?").get(threadId, messageId) as
    | { position: number }
    | undefined;
  return row ? row.position : null;
}

/** The first row (storage order) written at or after `at`, else the newest
 * row; null for a thread with no rows. Two indexed reads, never the thread. */
export function firstMessageSince(threadId: string, at: number): Message | null {
  const id = routineMessageAnchor(db(), threadId, at);
  return id === undefined ? null : readMessage(threadId, id);
}

/** One row of a thread by id, through the (thread, id) key. Null when this
 * thread has no such message. */
export function readMessage(threadId: string, messageId: string): Message | null {
  const row = db().prepare("SELECT seq, json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, messageId) as PageRow | undefined;
  return row ? pageMessage(row) : null;
}

type PageRow = { seq: number | null; json: string };

function pageMessage(row: PageRow): Message | null {
  const message = rowToMessage(row);
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  return message;
}

function decodeSlice(rows: PageRow[], previous: PageRow | undefined): ThreadSlice {
  const messages = rows.map(row => pageMessage(row)).filter((m): m is Message => m !== null);
  return {
    messages, previous: previous && messages.length ? pageMessage(previous) : null, hasMore: !!previous,
    ...(messages.length !== rows.length ? { incomplete: true } : {}),
  };
}

/** `limit` rows ending just before `rowid` (or at the newest row). */
function sliceEndingBefore(threadId: string, limit: number, key: PageKey, before?: number): ThreadSlice & { empty: boolean } {
  const rows = rowsDescending(threadId, limit + 1, key, before);
  return { ...decodeSlice(rows.slice(0, limit).reverse(), rows[limit]), empty: rows.length === 0 };
}

/** How many rows a thread holds, read through the thread index. */
export function threadRowCount(threadId: string): number {
  const row = db().prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(threadId) as { n: number } | undefined;
  return row?.n ?? 0;
}

/** One page of a thread's row count, keyed by rowid through the thread index: how many of its rows come after `afterRowid` (at most
 * `limit`) and the last of them, so a caller that needs the count of a thread of any size takes it in bounded pieces. */
export function threadRowCountPage(threadId: string, afterRowid: number, limit: number): { n: number; last: number } {
  const row = db().prepare(
    "SELECT COUNT(*) AS n, COALESCE(MAX(r), ?) AS last FROM (SELECT rowid AS r FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?)",
  ).get(afterRowid, threadId, afterRowid, limit) as { n: number; last: number } | undefined;
  return { n: Number(row?.n ?? 0), last: Number(row?.last ?? afterRowid) };
}

export function threadHasRows(threadId: string): boolean {
  return db().prepare("SELECT 1 AS present FROM messages WHERE thread_id = ? LIMIT 1").get(threadId) !== undefined;
}

/** The newest row's time per thread, kept for the life of one database connection. Every message write and thread delete is noted in
 * thread-activity.ts, so a lookup first drops the entries of threads that changed since the last one (the cost of the changes, never of
 * the thread count), then answers from memory. An idle roster broadcast therefore reads the database for no thread it has seen.
 * The cache is capped (NEWEST_AT_CAP, least recently used out first) so a long run over many threads cannot grow it without bound;
 * the cap sits well above any roster, so the steady state still answers from memory. */
export const NEWEST_AT_CAP = 4096;
let newestAtCache: { generation: number; seq: number; at: Map<string, number | null> } | null = null;

/** When the newest row was written, or null for a thread with no rows. The first lookup of a thread reads one row through the thread
 * index by rowid, never the transcript; later lookups answer from memory until the thread changes. A lookup that hits touches neither
 * the filesystem nor the database: the connection is only asked for when the answer is not held. */
export function newestMessageAt(threadId: string): number | null {
  let cache = newestAtCache;
  if (cache && cache.generation !== databaseGeneration()) cache = newestAtCache = null; // another connection: nothing held applies
  if (cache && cache.seq !== threadActivitySeq()) {
    const changed = threadsChangedSince(cache.seq);
    if (changed === null) cache.at.clear(); else for (const id of changed) cache.at.delete(id);
    cache.seq = threadActivitySeq();
  }
  const known = cache?.at.get(threadId);
  if (known !== undefined && cache) {
    cache.at.delete(threadId); cache.at.set(threadId, known); // most recently used last
    return known;
  }
  const handle = db();
  if (!cache || cache.generation !== databaseGeneration()) cache = newestAtCache = { generation: databaseGeneration(), seq: threadActivitySeq(), at: new Map() };
  const newest = handle.prepare("SELECT at FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(threadId) as
    | { at: number }
    | undefined;
  const at = typeof newest?.at === "number" ? newest.at : null;
  // a read inside a transaction may see rows that roll back: answer, keep nothing
  if (handle.isTransaction) return at;
  cache.at.set(threadId, at);
  if (cache.at.size > NEWEST_AT_CAP) cache.at.delete(cache.at.keys().next().value as string);
  return at;
}

/** Per thread, the newest row up to which no line is another person's. */
let ownerOnlyUpTo: { generation: number; at: Map<string, { rowid: number; id: string }> } | null = null;

/** Did anyone but the owner write a line in this thread? SQLite looks (no row is decoded here), newest first, and a "no" is kept: the next look
 * reads only what was written since. While the row it was kept for is still there every later row has a higher rowid; once that row is gone, or
 * the file is another one, all of them are read again. */
export function anotherPersonWrote(threadId: string): boolean {
  const handle = db(), { at, after } = ownerOnlySoFar(threadId);
  const newest = handle.prepare("SELECT rowid, id FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(threadId) as { rowid: number; id: string } | undefined;
  if (!newest) return false;
  if (personLineBetween(threadId, after, newest.rowid)) return true;
  // a read inside a transaction may see rows that roll back: answer, keep nothing
  if (!handle.isTransaction) at.set(threadId, newest);
  return false;
}

function ownerOnlySoFar(threadId: string): { at: Map<string, { rowid: number; id: string }>; after: number } {
  if (ownerOnlyUpTo?.generation !== databaseGeneration()) ownerOnlyUpTo = { generation: databaseGeneration(), at: new Map() };
  const held = ownerOnlyUpTo.at.get(threadId);
  return { at: ownerOnlyUpTo.at, after: held && messageRowid(threadId, held.id) === held.rowid ? held.rowid : 0 };
}

/** A line whose sender can't be read counts as another person's: nothing says it is the owner's (AUDIENCEBADJSON-1028). */
function personLineBetween(threadId: string, after: number, upTo: number): boolean {
  return db().prepare(`SELECT 1 FROM messages WHERE thread_id = ? AND rowid > ? AND rowid <= ? AND role = 'user'
    AND CASE WHEN NOT json_valid(json) THEN 1 WHEN json_type(json) <> 'object' THEN 1
      WHEN json_type(json, '$.origin') IS NOT NULL AND coalesce(json_extract(json, '$.origin'), '') NOT IN ('desktop','companion') THEN 1
      ELSE json_extract(json, '$.senderSubject') = '' END
    ORDER BY rowid DESC LIMIT 1`).get(threadId, after, upTo) !== undefined;
}

const PERSON_PAGE_ROWS = 1_000;
/** anotherPersonWrote for a thread of any length: what it has not read yet is read a page at a time, oldest first, and the app has its turn
 * between pages. Each page's "no" is kept, so the last word is anotherPersonWrote's own, over less than a page. */
export async function anotherPersonWroteInPieces(threadId: string): Promise<boolean> {
  while (!db().isTransaction) {
    const { at, after } = ownerOnlySoFar(threadId);
    const end = db().prepare("SELECT rowid, id FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT 1 OFFSET ?")
      .get(threadId, after, PERSON_PAGE_ROWS - 1) as { rowid: number; id: string } | undefined;
    if (!end) break;
    if (personLineBetween(threadId, after, end.rowid)) return true;
    at.set(threadId, end);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return anotherPersonWrote(threadId);
}

/** The stored branch head, or the newest row's id when none is stored —
 * the same default Store applies after a full load. */
export function readActiveLeafOrNewest(threadId: string): string | null {
  const state = db().prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?").get(threadId) as
    | { active_leaf_id: string | null }
    | undefined;
  if (state?.active_leaf_id) return state.active_leaf_id;
  const newest = db().prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(threadId) as
    | { id: string }
    | undefined;
  return newest?.id ?? null;
}

/** Newest `limit` rows. Null when the thread has no rows, so the caller can
 * take the full path (which performs any one-time legacy import). */
export function readThreadNewest(threadId: string, limit: number): ThreadSlice | null {
  const { empty, ...slice } = sliceEndingBefore(threadId, limit, pageKey(threadId));
  return empty ? null : slice;
}

/** `limit` rows before `messageId` in this thread. Null when that id is not a
 * row of this thread (including a thread with no rows). */
export function readThreadBefore(threadId: string, messageId: string, limit: number): ThreadSlice | null {
  const key = pageKey(threadId);
  const anchor = anchorOf(threadId, messageId, key);
  if (anchor === null) return null;
  const { empty: _empty, ...slice } = sliceEndingBefore(threadId, limit, key, anchor);
  return slice;
}

/** Up to `limit` rows stored after `messageId`, oldest first: what was written
 * since that row, read through the thread index. Null when that id is not a
 * row of this thread. */
export function readThreadAfter(threadId: string, messageId: string, limit: number): Message[] | null {
  const anchor = messageRowid(threadId, messageId);
  if (anchor === null) return null;
  const rows = db().prepare("SELECT seq, json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?").all(threadId, anchor, limit) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** A thread's rows in readThread()'s order, oldest first, `page` rows per indexed read: a caller that stops early reads only the
 * oldest pages, never the transcript. Yields nothing for a thread with no rows. */
export function* threadRowsOldest(threadId: string, page: number): Generator<Message | null> {
  const key = pageKey(threadId);
  const sql = key === "seq"
    ? `SELECT seq AS k, seq, json FROM messages INDEXED BY ${SEQ_INDEX} WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?`
    : "SELECT rowid AS k, seq, json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?";
  for (let after = Number.MIN_SAFE_INTEGER; ;) {
    const rows = db().prepare(sql).all(threadId, after, page) as Array<{ k: number; seq: number | null; json: string }>;
    for (const row of rows) yield pageMessage(row);
    if (rows.length < page) return;
    after = Number(rows.at(-1)!.k);
  }
}

export { TURN_INDEX_NOT_READY, TurnIndexNotReadyError };
/** The one read of a turn's rows. INDEXED BY: the planner may not pick another path, whatever its statistics say. */
export const TURN_ROWS_SQL = `SELECT seq, json FROM messages INDEXED BY ${TURN_INDEX} WHERE thread_id = ? AND ${TURN_CANDIDATE} AND ${TURN_EXPR} = ? ORDER BY rowid`;

/** The same read while the index build is left until after listen and the file has no prior definition of it: the thread's rows, in the same order. */
export const TURN_ROWS_DEFERRED_SQL = `SELECT seq, json FROM messages INDEXED BY messages_thread WHERE thread_id = ? AND ${TURN_CANDIDATE} AND ${TURN_EXPR} = ? ORDER BY rowid`;

/** The rows of one turn, oldest first, every one, through messages_turn: the work is that turn's rows, never the thread's history, and it is exact
 * for any writer. No derived table is read, so a thread being filled answers the same. Empty when the turn wrote nothing. The decoded check drops
 * a non-text turn id, which the index also holds. */
export function turnRows(threadId: string, turnId: string): Message[] {
  const out: Message[] = [];
  // Only a start that declared the build left until after listen reads without the index (1.0.20 T1): the same rows, the same order, found
  // through the thread's own rows (messages_thread) until the build lands. In any other state the absence is the fault it always was.
  if (preListenIndexDeferred(db(), TURN_INDEX) && !optionalIndexReady(db(), TURN_INDEX)) {
    for (const row of db().prepare(TURN_ROWS_DEFERRED_SQL).iterate(threadId, turnId) as Iterable<{ json: string }>) {
      const message = rowToMessage(row);
      if (message.turnId === turnId) out.push(message);
    }
    return out;
  }
  if (!optionalIndexReady(db(), TURN_INDEX)) throw new TurnIndexNotReadyError();
  // A failed atomic replacement leaves an exact prior index usable. Select
  // its indexed expression, never a history scan. Both forms bound the read by
  // this turn's rows, including after rollback on a locked or full database.
  const definition = db().prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(TURN_INDEX)?.sql;
  const sql = typeof definition === "string" && definition.includes(TURN_INDEX_LEGACY_EXPR)
    ? `SELECT seq, json FROM messages INDEXED BY ${TURN_INDEX} WHERE thread_id = ? AND ${TURN_INDEX_LEGACY_CANDIDATE} AND ${TURN_INDEX_LEGACY_EXPR} = ? ORDER BY rowid`
    : TURN_ROWS_SQL;
  for (const row of db().prepare(sql).iterate(threadId, turnId) as Iterable<{ json: string }>) {
    const message = rowToMessage(row);
    if (message.turnId === turnId) out.push(message);
  }
  return out;
}

/** The lines of one turn in `classes`, oldest first: the turn's rows, each classed from its own current JSON, so a raw write or a stale line row
 * changes nothing. A row comes once per entry of `classes` it belongs to, as the per-class reads did. */
export function turnTextRows(threadId: string, turnId: string, classes: readonly number[] = [LINE_TEXT]): Message[] {
  const out: Message[] = [];
  for (const message of turnRows(threadId, turnId)) {
    const own = lineClassesOf(message);
    for (const cls of classes) if (own.includes(cls)) out.push(message);
  }
  return out;
}

/** Visit text lines newest first, a page at a time, until `visit` returns true; returns whether it did. */
export function scanTextLinesNewest(threadId: string, visit: (message: Message) => boolean, classes: readonly number[] = [LINE_TEXT]): boolean {
  let before: number | undefined;
  for (;;) {
    const page = newestLinesOf(threadId, classes, 64, before);
    if (!page.length) return false;
    for (const row of page) if (visit(row.message)) return true;
    before = page[page.length - 1]!.mrow;
  }
}

/** The bot text rows of a thread that carry saved files (artifactIds), read
 * through the partial index messages_inbox_text_artifact (inbox.ts): the work
 * is the thread's file rows, never its chat. */
export function artifactRows(threadId: string): Message[] {
  const rows = db().prepare("SELECT seq, json FROM messages INDEXED BY messages_inbox_text_artifact WHERE thread_id = ? AND role = 'bot' AND kind = 'text' AND json_extract(json, '$.artifactIds[0]') IS NOT NULL ORDER BY at").all(threadId) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** ROUTINE-DELIVER-1010: the saved-file rows a routine run wrote in its own conversation between `from` and `to`, oldest first, at most
 * `limit`, read through the same partial index as artifactRows: the work is that window's file rows, never the conversation. */
export function artifactRowsBetween(threadId: string, from: number, to: number, limit: number): Message[] {
  const rows = db().prepare("SELECT seq, json FROM messages INDEXED BY messages_inbox_text_artifact WHERE thread_id = ? AND at >= ? AND at <= ? AND role = 'bot' AND kind = 'text' AND json_extract(json, '$.artifactIds[0]') IS NOT NULL ORDER BY at LIMIT ?").all(threadId, from, to, limit) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** The newest `limit` rows of a class in the line index (text lines: kind "text" with words), newest first with their
 * places in storage. The thread is prepared first (a turn awaits that; here it is counted as a defect when it is not
 * done): the answer is the thread's lines exactly, and the work is `limit`, never the thread. */
export function newestLines(threadId: string, cls: number, limit: number, beforeMrow?: number): Array<{ mrow: number; message: Message }> {
  if (limit <= 0) return [];
  requirePrepared(threadId, "newestLines");
  const tk = keyOfThread(db(), threadId);
  if (!tk) return [];
  const rows = db().prepare(
    "SELECT l.mrow AS mrow, m.seq AS seq, m.json AS json FROM line l JOIN messages m ON m.rowid = l.mrow WHERE l.key = ? AND l.cls = ? AND l.mrow < ? ORDER BY l.mrow DESC LIMIT ?",
  ).all(tk.key, cls, beforeMrow ?? Number.MAX_SAFE_INTEGER, limit) as Array<{ mrow: number; json: string }>;
  return rows.map((row) => ({ mrow: Number(row.mrow), message: rowToMessage(row) }));
}

/** The rows of a class that are on the branch ending at `leafId`, newest first (by storage), each with its place in storage
 * and a way to ask whether it is after another row of the branch. Lazy: the caller reads only as far as it needs. */
export function* branchLinesNewest(threadId: string, leafId: string | null, cls: number): Generator<{ mrow: number; message: Message; after: (other: number) => boolean }> {
  if (leafId !== null && !isThreadPrepared(threadId)) {
    // not prepared: the lines found on the bounded walk up from the leaf, never a fill (the thread is queued for the background pass)
    const walk = boundedBranchWalk(threadId, leafId).rows;
    for (let i = 0; i < walk.length; i++) {
      const message = rowToMessage(walk[i]!);
      if (!lineClassesOf(message).includes(cls)) continue;
      yield { mrow: walk[i]!.mrow, message, after: (other) => { const j = walk.findIndex((row) => row.mrow === other); return j > i; } };
    }
    return;
  }
  const branch = branchRows(threadId, leafId);
  let before: number | undefined;
  for (;;) {
    const page = newestLines(threadId, cls, 64, before);
    if (!page.length) return;
    for (const row of page) {
      before = row.mrow;
      if (branch.contains(row.mrow) === true) yield { mrow: row.mrow, message: row.message, after: (other) => branch.after(row.mrow, other) };
    }
  }
}

/** The newest `n` rows of a class on the branch ending at `leafId` that `accept` takes, in their order along the branch (oldest
 * first), and whether the branch has older ones. Lines are read newest first by storage; a row keeps the key its rowid gives
 * unless a splice put it elsewhere, so the plain rows are already in branch order and a spliced row sits just before a
 * recent row: reading until `n` plain rows are in hand finds every row that can be among the newest, and the rows read are put
 * in branch order before the newest `n` are kept. `stopAtN`: stop once `n` plain rows are in hand, without reading on to learn
 * `hasMore` (for a caller that reads only the rows): the rows are the same, `hasMore` and `exact` say nothing. */
export function topRowsOnBranch(threadId: string, leafId: string | null, cls: number, n: number, accept: (message: Message) => boolean = () => true, stopAtN = false): { rows: Array<{ mrow: number; message: Message }>; hasMore: boolean; exact: boolean } {
  if (!leafId || n <= 0) return { rows: [], hasMore: false, exact: true };
  if (!isThreadPrepared(threadId)) {
    // not prepared: the newest rows of the bounded walk up from the leaf (BOUNDED_WALK_ROWS at most), never a fill. A branch longer than
    // the walk may hold older rows than it saw: the thread is queued for the background pass and the next ask reads the index.
    const walk = boundedBranchWalk(threadId, leafId);
    const found: Array<{ mrow: number; message: Message }> = [];
    let more = false;
    for (const row of walk.rows) {
      const message = rowToMessage(row);
      if (!lineClassesOf(message).includes(cls) || !accept(message)) continue;
      if (found.length >= n) { more = true; break; }
      found.push({ mrow: row.mrow, message });
    }
    // exact (1.0.18 TURNSTART r15.1): false when the walk stopped before the branch's root, so older rows may exist that it never saw
    return { rows: found.reverse(), hasMore: more || !walk.complete, exact: walk.complete };
  }
  const branch = branchRows(threadId, leafId);
  const collected: Array<{ mrow: number; message: Message }> = [];
  let plain = 0, more = false, before: number | undefined, unknown = false;
  scan: for (;;) {
    const page = newestLines(threadId, cls, 64, before);
    if (!page.length) break;
    for (const row of page) {
      before = row.mrow;
      const onBranch = branch.contains(row.mrow);
      if (onBranch === undefined) { more = true; unknown = true; continue; }
      if (!onBranch) continue;
      if (!row.message || typeof row.message !== "object" || Array.isArray(row.message)) { unknown = true; continue; }
      if (!accept(row.message)) continue;
      if (plain >= n) { more = true; break scan; } // an older one exists beyond the n plain rows in hand
      collected.push(row);
      if (branch.plain(row.mrow)) plain++;
      if (stopAtN && plain >= n) break scan;
    }
  }
  collected.sort((a, b) => branch.compare(a.mrow, b.mrow));
  // exact (1.0.18 TURNSTART r15.1): false when a row's branch membership was unknown (it was left out, not judged)
  return { rows: collected.slice(-n), hasMore: more || collected.length > n, exact: !unknown };
}

/** A row's place on the branch ending at `leafId`, for ordering it against another row of the branch (by the rowid it was found at). */
export function rowPlace(threadId: string, leafId: string | null, mrow: number, message: Message): { message: Message; position: number; after: (other: number) => boolean } {
  const branch = branchRows(threadId, leafId);
  return { message, position: mrow, after: (other) => branch.contains(mrow) === true && branch.contains(other) === true && branch.after(mrow, other) };
}

/** The newest `limit` text lines of the branch ending at `leafId`, oldest first, and whether the branch has older ones. */
export function activeTextLines(threadId: string, leafId: string | null, limit: number): { messages: Message[]; hasMore: boolean; exact: boolean } {
  const top = topRowsOnBranch(threadId, leafId, LINE_TEXT, limit);
  return { messages: top.rows.map((row) => row.message), hasMore: top.hasMore, exact: top.exact };
}

/** Rows of any of several classes, newest first by storage: each class is paged and the pages merged. */
export function newestLinesOf(threadId: string, classes: readonly number[], limit: number, beforeMrow?: number): Array<{ mrow: number; message: Message }> {
  if (classes.length === 1) return newestLines(threadId, classes[0]!, limit, beforeMrow);
  return classes.flatMap((cls) => newestLines(threadId, cls, limit, beforeMrow)).sort((a, b) => b.mrow - a.mrow).slice(0, limit);
}

/** The newest `limit` text lines, oldest first. */
export function newestTextLines(threadId: string, limit: number): Message[] {
  return newestLines(threadId, LINE_TEXT, limit).reverse().map((row) => row.message);
}

/** A row's place in storage order: the key a branch walk compares against. */
export function messagePosition(threadId: string, messageId: string): number | null {
  return messageRowid(threadId, messageId);
}

/** One step up a branch from `id`: its storage position and its parent's id
 * (a legacy row with no parent link is the child of the row stored before it,
 * as a load reads it). Null when `id` is not a row of the thread. */
export function branchStepAt(threadId: string, id: string): { position: number; parent: string | null } | null {
  const step = stepUp(threadId, id);
  return step ? { position: step.position, parent: step.parent } : null;
}

/** One step up the branch from `id` (its row, and its parent as a loaded
 * thread reads it), or null when `id` is not a row of this thread. */
export function branchStep(threadId: string, id: string): { message: Message; parent: string | null } | null {
  const step = stepUp(threadId, id);
  return step ? { message: step.message, parent: step.parent } : null;
}

/** The thread's onboarding suggestion cards nobody has typed past yet, oldest
 * first: options rows with a card that is not a request, an intake or a
 * first-run card, and is not dismissed. Read through the (kind, thread) index,
 * so the work is the thread's option cards, never its other rows. The caller
 * still checks each row (Store isOnboardingSuggestion). */
export function openOnboardingCards(threadId: string): Message[] {
  const rows = db().prepare(
    "SELECT seq, json FROM messages INDEXED BY messages_inbox_kind_thread_at WHERE kind = 'options' AND thread_id = ? AND json_extract(json, '$.card') IS NOT NULL" +
    " AND COALESCE(json_extract(json, '$.card.requestId'), '') = '' AND COALESCE(json_extract(json, '$.card.intake'), 0) = 0" +
    " AND COALESCE(json_extract(json, '$.card.setup'), 0) = 0 AND COALESCE(json_extract(json, '$.card.dismissed'), 0) = 0 ORDER BY rowid",
  ).all(threadId) as Array<{ json: string }>;
  const cards: Message[] = [];
  for (const row of rows) { try { cards.push(rowToMessage(row)); } catch { /* a damaged row is no card */ } }
  return cards;
}

/** The newest `limit` screen frames of a thread, newest first, through the
 * (kind, thread) index. Frame pruning keeps pixels on the newest few only, so
 * those are the only ones that can still carry them. */
export function newestScreenFrames(threadId: string, limit: number): Message[] {
  const rows = db().prepare("SELECT seq, json FROM messages INDEXED BY messages_inbox_kind_thread_at WHERE kind = 'screen' AND thread_id = ? ORDER BY at DESC LIMIT ?").all(threadId, limit) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** The newest screen frame that still carries pixels, through the (kind, thread) index: frames are read
 * newest first until one has them (the newest few do, pruning clears the rest), however many have none. */
export function newestScreenWithPixels(threadId: string): Message | null {
  for (const row of db().prepare("SELECT seq, json FROM messages INDEXED BY messages_inbox_kind_thread_at WHERE kind = 'screen' AND thread_id = ? ORDER BY at DESC").iterate(threadId) as Iterable<{ json: string }>) {
    const message = rowToMessage(row);
    if (message.png) return message;
  }
  return null;
}

/** The rows of this thread that name `path` as an image, by the message_image index: an attachment, or the
 * `<attached-image>` tag an older row carries in its text. Each row is read by its key and must still name the path
 * (the index is only a pointer, never trusted alone). The thread is prepared first, so the answer is every row of the
 * thread, however far back. */
export function rowsNamingImage(threadId: string, path: string): Message[] {
  requirePrepared(threadId, "rowsNamingImage");
  const ids = db().prepare("SELECT id FROM message_image WHERE thread_id = ? AND path = ?").all(threadId, path) as Array<{ id: string }>;
  const rows: Message[] = [];
  for (const { id } of ids) {
    const row = readMessage(threadId, id);
    if (row && imagePathsOf(row).includes(path)) rows.push(row);
  }
  return rows;
}

/** The image paths named by the thread's newest rows that name any (an attachment of kind image, or an `<attached-image>` tag),
 * newest first, at most `limit`: the conversation's own pictures a request is checked against for a duplicate. The work is the
 * thread's rows that name an image, never its other rows. */
export function recentImagePaths(threadId: string, limit: number): string[] {
  requirePrepared(threadId, "recentImagePaths");
  const rows = db().prepare("SELECT m.seq AS seq, m.json AS json FROM (SELECT DISTINCT id FROM message_image WHERE thread_id = ?) i JOIN messages m ON m.thread_id = ? AND m.id = i.id ORDER BY m.rowid DESC LIMIT ?").all(threadId, threadId, limit) as Array<{ json: string }>;
  const out: string[] = [];
  for (const row of rows) {
    const message = rowToMessage(row);
    for (const item of message.attachments ?? []) if (item.kind === "image" && !out.includes(item.path)) out.push(item.path);
    for (const path of tagImagePaths(message)) if (!out.includes(path)) out.push(path);
  }
  return out;
}

/** Keep attachment_name in step with a written row: every stored attachment file name its JSON mentions (conversation deletion's
 * "is this file used elsewhere" is a keyed read of it). A name a later write drops stays as a pointer; readers re-check the row. */
function trackAttachmentNames(database: DatabaseSync, threadId: string, message: Message): void {
  const names = attachmentNamesIn(JSON.stringify(message));
  if (!names.length) return;
  const put = database.prepare("INSERT OR IGNORE INTO attachment_name(name, thread_id, id) VALUES (?, ?, ?)");
  for (const name of names) {
    put.run(name, threadId, message.id);
    if (name.length === 42 && tailPointers?.generation === databaseGeneration()) addTailPointer(tailPointers.byTail, name, { thread_id: threadId, id: message.id });
  }
}

/** Keep message_image in step with a written row: every image path it names, by attachment or by tag. A path a later
 * write drops stays as a pointer; readers re-check the row. */
function trackImages(database: DatabaseSync, threadId: string, message: Message): void {
  const paths = imagePathsOf(message);
  if (!paths.length) return;
  const put = database.prepare("INSERT OR IGNORE INTO message_image(thread_id, path, id) VALUES (?, ?, ?)");
  for (const path of paths) put.run(threadId, path, message.id);
}

/** How many of the newest rows a newest-page must span to include every open
 * request card and the stored branch head (`leafId`), or 0 when neither is
 * older than the newest row. An open card is one the person still has to
 * answer (OPEN_CARD_TEST, `Store.isOpenRequestCard` spelled in SQL). This is
 * the page shape of a client that cannot take cards beside its page
 * (older renderers, the phone); the oldest card comes from the card index, the
 * head from the key, and only the rows they span are counted. */
export function newestPageSpan(threadId: string, leafId: string | null): number {
  const card = !openCardIndexUsable(threadId) ? { position: openCardsLongWay(threadId, 1, "ASC").cards[0]?.rowid ?? null } : db().prepare("SELECT MIN(position) AS position FROM (SELECT m.rowid AS position FROM open_card c CROSS JOIN messages m ON m.thread_id = c.thread_id AND m.id = c.id WHERE c.thread_id = ?)").get(threadId) as { position: number | null } | undefined;
  const leaf = leafId ? messageRowid(threadId, leafId) : null;
  const floor = Math.min(card?.position ?? Infinity, leaf ?? Infinity);
  if (!Number.isFinite(floor)) return 0;
  const row = db().prepare("SELECT COUNT(*) AS span FROM messages WHERE thread_id = ? AND rowid >= ?").get(threadId, floor) as { span: number } | undefined;
  return row?.span ?? 0;
}

/** How many of the newest rows reach back to the stored branch head (0 when
 * the head is the newest row or unknown). Open request cards are NOT part of
 * this: they travel beside the page (openRequestCards). */
export function branchHeadSpan(threadId: string, leafId: string | null): number {
  if (!leafId) return 0;
  const row = db()
    .prepare("SELECT COUNT(*) AS span FROM messages WHERE thread_id = ? AND rowid >= (SELECT rowid FROM messages WHERE thread_id = ? AND id = ?)")
    .get(threadId, threadId, leafId) as { span: number } | undefined;
  return row?.span ?? 0;
}

/** The card index is filled in the background after an upgrade from a build that did not keep it. Until it is complete (or the thread has been prepared:
 * transcript-backfill.ts prioritizeThread) a card may be missing from it, and a missing card would hide an approval, so the readers below look at the
 * thread's newest rows themselves, a bounded number of them, and say when that was not the whole thread. */
function openCardIndexUsable(threadId: string): boolean {
  return threadCardsReady(db(), threadId);
}
/** Rows of one thread a reader looks at while the index cannot answer for it. */
export const OPEN_CARD_SLICE_ROWS = 500;
/** Rows left for long-way card reads while a many-thread request runs (see withLongWayBudget); null outside one. */
let longWayBudget: { rows: number } | null = null;
/** Run a synchronous read that touches many threads (the roster at first screen) with at most `rows` rows parsed by long-way card reads in all,
 * however many threads are still waiting on the card index. Threads past the budget are queued for the walker and reported incomplete. */
export function withLongWayBudget<T>(rows: number, read: () => T): T {
  const outer = longWayBudget;
  longWayBudget = { rows };
  try { return read(); } finally { longWayBudget = outer; }
}
/** Rows one many-thread request may parse for long-way card reads: eight full slices, not one per thread. */
export const LONG_WAY_REQUEST_ROWS = OPEN_CARD_SLICE_ROWS * 8;
/** The thread's open request cards found in its newest OPEN_CARD_SLICE_ROWS rows, in the order asked, at most `limit`. `incomplete` is true when the thread
 * has older rows that were not looked at; the thread is queued at the front of the walker, which prepares it so the next answer is exact. Never a scan of the thread's history. */
function openCardsLongWay(threadId: string, limit: number, order: "ASC" | "DESC"): { cards: Array<{ message: Message; rowid: number }>; incomplete: boolean } {
  // Inside withLongWayBudget (a request that reads many threads at once) the rows looked at are shared out of one budget; a thread that finds it spent is
  // not looked at now: it is queued for the walker and says incomplete, and its cards come when it is opened (a request of its own, with a full slice).
  const budget = longWayBudget;
  const take = budget ? Math.min(OPEN_CARD_SLICE_ROWS, budget.rows) : OPEN_CARD_SLICE_ROWS;
  if (take <= 0) { prioritizeThread(db(), threadId); return { cards: [], incomplete: true }; }
  const rows = db().prepare("SELECT seq, json, rowid AS position FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?").all(threadId, take) as Array<{ json: string; position: number }>;
  if (budget) budget.rows -= rows.length;
  const incomplete = rows.length >= take;
  if (incomplete) prioritizeThread(db(), threadId);
  const found: Array<{ message: Message; rowid: number }> = [];
  for (const row of order === "DESC" ? rows : [...rows].reverse()) {
    let message: Message;
    try { message = rowToMessage(row); } catch { continue; }
    if (!isOpenCardJson(message)) continue;
    found.push({ message, rowid: row.position });
    if (found.length >= limit) break;
  }
  return { cards: found, incomplete };
}

/** The thread's open request cards, newest first, at most `limit`, with whether the answer is known to be complete: through the card index when it can
 * answer for the thread (never the thread's rows), else from a bounded look at its newest rows. */
export function openRequestCardsStatus(threadId: string, limit: number): { cards: Array<{ message: Message; rowid: number }>; incomplete: boolean } {
  if (limit <= 0) return { cards: [], incomplete: false };
  if (!openCardIndexUsable(threadId)) return openCardsLongWay(threadId, limit, "DESC");
  const rows = db()
    .prepare("SELECT seq, json, position FROM (SELECT m.seq AS seq, m.json AS json, m.rowid AS position FROM open_card c CROSS JOIN messages m ON m.thread_id = c.thread_id AND m.id = c.id WHERE c.thread_id = ?) ORDER BY position DESC LIMIT ?")
    .all(threadId, limit) as Array<{ json: string; position: number }>;
  return { cards: rows.map((row) => ({ message: rowToMessage(row), rowid: row.position })), incomplete: false };
}
/** Rev 3.3 X2: the open request cards of one thread whose `card.requestId` is in `requestIds` (at most 200), in ONE query, with no LIMIT:
 *  independent of the sweep and history limits. Orphaned rows are read apart (keyed family, matched in JS by the caller). `unknown` when the
 *  card index cannot answer for the thread yet; the thread is then queued for the walker. */
export function openCanonicalCardsForRequests(threadId: string, requestIds: readonly string[]): { found: Map<string, Message>; unknown: boolean } {
  const found = new Map<string, Message>();
  if (!requestIds.length) return { found, unknown: false };
  if (!openCardIndexUsable(threadId)) { prioritizeThread(db(), threadId); return { found, unknown: true }; }
  const marks = requestIds.map(() => "?").join(",");
  const rows = db()
    .prepare(`SELECT m.seq AS seq, m.json AS json FROM open_card c JOIN messages m ON m.thread_id = c.thread_id AND m.id = c.id WHERE c.thread_id = ? AND json_extract(m.json, '$.card.requestId') IN (${marks})`)
    .all(threadId, ...requestIds) as Array<{ json: string }>;
  for (const row of rows) {
    const message = rowToMessage(row);
    const id = message.card?.requestId;
    if (id && !found.has(id)) found.set(id, message);
  }
  return { found, unknown: false };
}
/** Rev 3.3 W2: one bounded walker step for this thread's card index, inline. "ready" once the index answers exactly for it. */
export function prepareOpenCardIndex(threadId: string, budgetMs = 250): "ready" | "pending" | "failed" {
  try {
    if (openCardIndexUsable(threadId)) return "ready";
    prioritizeThread(db(), threadId);
    stepPriorityThreads(db(), { deadline: performance.now() + budgetMs });
    return openCardIndexUsable(threadId) ? "ready" : "pending";
  } catch { return "failed"; }
}
export function openRequestCards(threadId: string, limit: number): Array<{ message: Message; rowid: number }> {
  return openRequestCardsStatus(threadId, limit).cards;
}

/** One step up a branch (transcript-backfill.stepUpRow) as a Message. */
function stepUp(threadId: string, id: string): { position: number; message: Message; parent: string | null } | null {
  const step = stepUpRow(db(), threadId, id);
  return step && !("damaged" in step) ? { position: step.position, message: step.message as unknown as Message, parent: step.parent } : null;
}

/** Text lines of the branch ending at `leafId`, outward from `anchorId` in the branch's own order (what is older than the anchor for
 * "before", newer for "after"; nearest first), and whether the branch goes on past `need` of them. Order is the branch's, never storage
 * rowid, so a spliced row sits where the branch puts it. `anchorOnBranch` is false when the anchor is not on that branch, or `unknown`
 * is true when an incomplete walk cannot place it. At most
 * `steps` rows of any kind are looked at; a stretch left unread says `more`. */
export function textLinesAlongBranch(threadId: string, leafId: string | null, anchorId: string, direction: "before" | "after", need: number, steps = 480): { anchorOnBranch: boolean; unknown?: boolean; rows: Message[]; more: boolean } {
  const gone = { anchorOnBranch: false, rows: [] as Message[], more: false };
  const unknown = { ...gone, unknown: true, more: true };
  if (leafId === null) return gone;
  const anchor = messageRowid(threadId, anchorId);
  if (anchor === null) return gone;
  const rows: Message[] = [];
  const takes = (message: Message): boolean => message.kind === "text" && typeof message.text === "string" && message.text.length > 0;
  /** Adds a row; true when the walk must stop because `need` rows are in hand and one more exists. */
  const add = (message: Message): boolean => { if (!takes(message)) return false; if (rows.length >= need) return true; rows.push(message); return false; };
  if (!isThreadPrepared(threadId)) {
    // not prepared: the bounded walk up from the leaf, never a fill (the thread is queued for the background pass)
    const walk = boundedBranchWalk(threadId, leafId);
    const at = walk.rows.findIndex((row) => row.mrow === anchor);
    if (at < 0) return walk.complete ? gone : unknown;
    const order = direction === "before" ? walk.rows.slice(at + 1) : walk.rows.slice(0, at).reverse();
    for (const row of order) if (add(rowToMessage(row))) return { anchorOnBranch: true, rows, more: true };
    return { anchorOnBranch: true, rows, more: direction === "before" && !walk.complete };
  }
  const branch = branchRows(threadId, leafId);
  const onBranch = branch.contains(anchor);
  if (onBranch === undefined) return unknown;
  if (!onBranch) return gone;
  if (direction === "before") {
    let cursor: string | null = stepUp(threadId, anchorId)?.parent ?? null, looked = 0;
    while (cursor !== null) {
      if (looked++ >= steps) return { anchorOnBranch: true, rows, more: true };
      const step = stepUp(threadId, cursor);
      if (!step) break;
      if (add(step.message)) return { anchorOnBranch: true, rows, more: true };
      cursor = step.parent;
    }
    return { anchorOnBranch: true, rows, more: false };
  }
  let mrow = anchor;
  for (let looked = 0; ; looked++) {
    const next = childRowids(threadId, mrow).find((child) => branch.contains(child));
    if (next === undefined) return { anchorOnBranch: true, rows, more: false };
    if (looked >= steps) return { anchorOnBranch: true, rows, more: true };
    const stored = db().prepare("SELECT json FROM messages WHERE rowid = ? AND thread_id = ?").get(next, threadId) as { json: string } | undefined;
    if (!stored) return { anchorOnBranch: true, rows, more: false };
    if (add(rowToMessage(stored))) return { anchorOnBranch: true, rows, more: true };
    mrow = next;
  }
}

/** Which of `cards` the branch that ends at `leafId` passes through: each asked of the branch index, a few keyed reads
 * however far back the card is, exact (an approval on an abandoned branch is not on this one). */
export function cardsOnBranch(threadId: string, leafId: string | null, cards: Array<{ id: string; rowid: number }>): Set<string> {
  return cardsOnBranchStatus(threadId, leafId, cards).on;
}
/** cardsOnBranch, with whether some card could not be placed yet: the thread is not prepared, its fill is queued, and the bounded walk
 * from the leaf neither found the card nor reached the thread's first row. Such a card is in neither answer. */
export function cardsOnBranchStatus(threadId: string, leafId: string | null, cards: Array<{ id: string; rowid: number }>): { on: Set<string>; unknown: boolean } {
  if (!leafId || !cards.length) return { on: new Set(), unknown: false };
  const test = branchTester(threadId, leafId);
  const on = new Set<string>();
  let unknown = false;
  for (const card of cards) { const known = test(card.id); if (known === undefined) unknown = true; else if (known) on.add(card.id); }
  return { on, unknown };
}

/** Start the background fill of the derived transcript tables (once per open handle). */
export function startBackfill(): void {
  const handle = db();
  startTranscriptBackfill(handle, () => { try { return db() === handle; } catch { return false; } });
}

/** The message database handle. The first use of each open handle (the server's first read at start, long before a phone asks) also reads the rare
 * 42-character attachment-name pointers (indexedAttachmentRows) once, when the index is already complete, so no phone's request ever pays for that
 * scan; an index that completes later reads them in the very step that completes it (transcript-backfill.ts indexAttachmentNamesChunk). A failure leaves the first lookup to read them. */
let warmedGeneration = -1;
function db(): DatabaseSync {
  const handle = openDatabase();
  if (warmedGeneration !== databaseGeneration()) { warmedGeneration = databaseGeneration(); warmTailPointers(handle); }
  return handle;
}
function warmTailPointers(handle: DatabaseSync): void {
  try { if (readIndexState(handle, "attachment_name").done) tailPointersOf(handle); } catch { /* read at the first lookup instead */ }
}
onAttachmentIndexDone(handle => warmTailPointers(handle));

/** Up to `limit` rows of the branch that ends at `fromId`, oldest stored
 * first, found by walking real parent links (never storage order, which says
 * nothing about ancestry once a thread has forked or had a row spliced in).
 * `olderFrom` is the id of the next ancestor when the branch goes further
 * back: the cursor the next page starts from. Null when `fromId` is not a row
 * of the thread. */
export function branchChain(threadId: string, fromId: string, limit: number): { messages: Message[]; hasMore: boolean; olderFrom: string | null } | null {
  const rows: Array<{ position: number; message: Message }> = [];
  const seen = new Set<string>();
  let next: string | null = fromId;
  while (next && rows.length < limit && !seen.has(next)) {
    seen.add(next);
    const step = stepUp(threadId, next);
    if (!step) { if (!rows.length) return null; next = null; break; }
    rows.push({ position: step.position, message: step.message });
    next = step.parent;
  }
  const olderFrom = next && !seen.has(next) && stepUp(threadId, next) ? next : null;
  rows.sort((x, y) => x.position - y.position);
  return { messages: rows.map(row => row.message), hasMore: olderFrom !== null, olderFrom };
}

/** A `limit`-row window containing `messageId`, positioned exactly as the
 * whole-array formula (anchor slightly after centre, clamped to either end).
 * Reads at most limit+1 older and limit newer rows. Null for a foreign or
 * unknown id. */
export function readThreadAround(threadId: string, messageId: string, limit: number): ThreadSlice | null {
  const key = pageKey(threadId);
  const anchor = anchorOf(threadId, messageId, key);
  if (anchor === null) return null;
  // The whole-array start is index+1 for a zero limit: never the first row.
  if (limit === 0) return { messages: [], previous: null, hasMore: true };
  const older = rowsDescending(threadId, limit + 1, key, anchor);
  const newer = db().prepare(PAGE_SQL[key].from).all(threadId, anchor, limit) as Array<{ seq: number | null; json: string }>;
  const leading = Math.floor((limit - 1) / 2);
  // start = max(0, min(index - leading, length - limit)); expressed relative
  // to the anchor, `newer.length` (capped at limit) is sufficient.
  const included = Math.min(older.length, Math.max(0, -Math.min(-leading, newer.length - limit)));
  return decodeSlice([...older.slice(0, included).reverse(), ...newer.slice(0, limit - included)], older[included]);
}

function importLegacy(threadId: string, legacyFile: string): ThreadRows {
  let messages: Message[] = [];
  let activeLeafId: string | null = null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(legacyFile, "utf8"));
  } catch {
    return { messages, activeLeafId }; // fresh thread
  }
  if (Array.isArray(raw)) messages = raw as Message[]; // pre-branching flat file
  else if (raw && typeof raw === "object") {
    messages = ((raw as { messages?: Message[] }).messages ?? []) as Message[];
    activeLeafId = (raw as { activeLeafId?: string | null }).activeLeafId ?? null;
  }
  // Re-sequenced: a legacy file is appended to in the order things happened, but a hand-edited or merged one may not be. Every imported line
  // takes its lsn (and its rowid) in time order, so a positional range written later (a forget of an early line) reads the thread as it was.
  // A stable sort: lines with the same time, or none, keep their place in the file.
  // U4 S3: every line of the file passes the stored-row check before it is inserted, recorded or returned (a hand-edited or old file included)
  messages = messages.map((message) => terminalLegacy(checkStoredRow(message)));
  messages = messages.map(message => {
    const next = rebaseAttachmentRecord(message);
    if (next !== message) {
      ownedPath(DATA_DIR, { create: false });
      console.warn("data-dir-rebase kind=attachment count=1");
    }
    return next;
  });
  messages = messages.map((message, place) => ({ message, place })).sort((a, b) => (Number.isFinite(a.message.at) && Number.isFinite(b.message.at) ? a.message.at - b.message.at : 0) || a.place - b.place).map(item => item.message);
  const insert = messageWrite(db(), MESSAGE_REPLACE_SQL);
  // IMMEDIATE: the allocation in replaceRow reads MAX(seq) and writes the next number in one write transaction (r7 R1)
  db().exec("BEGIN IMMEDIATE");
  try {
    for (const message of messages) {
      replaceRow(insert, threadId, message);
      // every imported line gets its lineage row, in file order (DESIGN-WRITETIME 2.9); the thread reads "checking" until the backfill passes it
      recordLineage(threadId, message, undefined, false);
    }
    // not ready until the thread's rows are known to be in time order and the upgrade has passed it (lineage-write.ts readyImportedThread)
    if (messages.length) { markThreadNotReady(db(), threadId); readyImportedThread(db(), threadId); }
    writeActiveLeaf(threadId, activeLeafId);
    updateDirectTurnInFlight(threadId, activeLeafId);
    setupFactsCache(db()).touch(threadId);
    db().exec("COMMIT");
    bumpMessagesVersion();
    noteThreadChanged(threadId);
  } catch (error) {
    db().exec("ROLLBACK");
    throw error;
  }
  // Imported rows reach the store without insertMessage: they adopt pictures too.
  for (const message of messages) observeAdoption(message);
  // left beside the DB as a one-time backup, renamed so the import never
  // runs twice against a thread whose rows were later deleted
  try {
    renameSync(legacyFile, `${legacyFile}.imported`);
    try {
      chmodSync(`${legacyFile}.imported`, 0o600);
    } catch {}
  } catch {}
  return { messages, activeLeafId };
}

/** The two per-write statements on messages. Each write fires the messages triggers (the card and rowid guards), and SQLite compiles
 * every trigger program into each statement that fires it: preparing per write paid that compile on every streamed line. They are compiled once per connection and reused; SQLite re-prepares a held
 * statement itself after any schema change, and a reopened database is a new connection with its own statements. */
const MESSAGE_REPLACE_SQL = "INSERT OR REPLACE INTO messages (thread_id, id, at, role, kind, text, json, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const MESSAGE_PATCH_SQL = "UPDATE messages SET at=?, role=?, kind=?, text=?, json=? WHERE thread_id=? AND id=?";
const messageWrites = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
/** The held statement for one of the two message writes on this connection. */
export function messageWrite(database: DatabaseSync, sql: typeof MESSAGE_REPLACE_SQL | typeof MESSAGE_PATCH_SQL): StatementSync {
  let held = messageWrites.get(database);
  if (!held) { held = new Map(); messageWrites.set(database, held); }
  let statement = held.get(sql);
  if (!statement) { statement = database.prepare(sql); held.set(sql, statement); }
  return statement;
}

/** MAIN-RULING STARTUP-1022 H2-sameKey: both message writes (replaceRow, updateMessage) store attachment paths under the current data
 * root by the boot pass's own rule (attachment-paths.ts), so no row written after that pass holds an old-root path and its high-water
 * cursor (stored-paths.ts rebaseStart) stays correct. The caller's object takes the stored paths: every delivery path hands it on. */
function currentRootAttachments(message: Message): void {
  if (!Array.isArray(message.attachments) || !message.attachments.length) return;
  const next = rebaseAttachmentRecord(message);
  if (next !== message) message.attachments = next.attachments;
}

/** INSERT OR REPLACE one row.
 * The row's number (r7 R1): a REPLACE keeps the held key's number (bound explicitly); else a numbered thread (one with no rows
 * included) takes MAX(seq)+1 in this same write transaction; else NULL, and the walk numbers it at its rowid. `message.seq` is
 * set to what was stored (removed for NULL): every delivery path hands this same object on. The JSON never holds it. */
function replaceRow(insert: StatementSync, threadId: string, message: Message, structure: "append" | "none" = "append", preview: "sync" | "defer" = "sync"): void {
  assertCardAuthorized(db(), threadId, message);
  currentRootAttachments(message);
  const database = db(), json = storedJson(message);
  const prior = database.prepare(`SELECT rowid AS position, seq, ${sessionLineChanged("json", "?3")} AS line_changed FROM messages WHERE thread_id = ?1 AND id = ?2`)
    .get(threadId, message.id, json) as { position: number; seq: number | null; line_changed: number } | undefined;
  const seq = prior && prior.seq !== null ? Number(prior.seq) : threadNumbered(database, threadId) ? nextSeq(database, threadId) : null;
  const result = insert.run(threadId, message.id, message.at, message.role, message.kind, message.text ?? null, json, seq);
  if (prior?.line_changed && database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_session_proof_line_update'").get()) {
    database.prepare("INSERT INTO memory_session_change_log(id) VALUES(?)").run(`line:${threadId}\0${message.id}`);
  }
  if (seq === null) delete message.seq; else message.seq = seq;
  trackOpenCard(db(), threadId, message);
  trackBrowserCheck(db(), threadId, message);
  trackKeyedCards(db(), threadId, message, Boolean(prior));
  afterInsert(db(), threadId, message, Number(result.lastInsertRowid), prior?.position, structure, preview);
  trackImages(db(), threadId, message);
  trackAttachmentNames(db(), threadId, message);
  if (message.turnId) trackTurnFirst(threadId, message, Number(result.lastInsertRowid));
}

/** Record a turn's first row as it is written: the lowest position any row of the turn has had. The fill of a thread
 * (branch-index.ts) takes the same minimum over the rows stored before, so the two never disagree. */
function trackTurnFirst(threadId: string, message: Message, position: number): void {
  db().prepare("INSERT INTO turn_first(thread_id, turn_id, first_rowid) VALUES (?, ?, ?) ON CONFLICT(thread_id, turn_id) DO UPDATE SET first_rowid = MIN(first_rowid, excluded.first_rowid)").run(threadId, message.turnId!, position);
}

/** Keep keyed_card in step with a written row: the (family, key) pairs the row
 * belongs under as of now. A row that cannot be keyed costs no statement, unless
 * it replaced or patched one that was (`replaced`), which is then dropped. */
function trackKeyedCards(database: DatabaseSync, threadId: string, message: Message, replaced: boolean): void {
  const keys = mayBeKeyed(message) ? keyedCardsOf(message) : [];
  if (!keys.length && !replaced) return;
  database.prepare("DELETE FROM keyed_card WHERE thread_id = ? AND id = ?").run(threadId, message.id);
  if (!keys.length) return;
  const add = database.prepare("INSERT OR IGNORE INTO keyed_card(thread_id, family, key, id) VALUES (?, ?, ?, ?)");
  for (const { family, key } of keys) add.run(threadId, family, key, message.id);
}

const TEXT_ROW_FAMILIES = new Set<KeyedFamily>(["steer", "echo", "routineRun", "digest"]);

/** The families of cards the global index holds (the others are filed by the thread's fill). Until the background walk has filled that index (an
 * upgrade from a file that did not keep it: message-walker.ts), a reader looks at the thread's newest OPEN_CARD_SLICE_ROWS rows itself. */
function keyedLongWay(threadId: string, family: KeyedFamily, key?: string): Message[] | null {
  if (TEXT_ROW_FAMILIES.has(family) || readIndexState(db(), "keyed_card").done === 1
    || (family === "botReview" && readIndexState(db(), "bot_review_v1").done === 1)) return null;
  const rows = db().prepare("SELECT seq, json, rowid AS position FROM messages WHERE thread_id = ? AND kind = 'options' ORDER BY rowid DESC LIMIT ?").all(threadId, OPEN_CARD_SLICE_ROWS) as Array<{ json: string; position: number }>;
  const found: Message[] = [];
  for (const row of rows) {
    let message: Message;
    try { message = rowToMessage(row); } catch { continue; }
    if (keyedCardsOf(message).some((entry) => entry.family === family && (key === undefined || entry.key === key))) found.push(message);
  }
  return found.reverse();
}

/** Whether any row of the thread is filed under `family` (and `key` when given): one keyed read. */
export function threadHasKeyed(threadId: string, family: KeyedFamily, key?: string): boolean {
  if (TEXT_ROW_FAMILIES.has(family)) requirePrepared(threadId, "threadHasKeyed");
  const longWay = keyedLongWay(threadId, family, key);
  if (longWay) return longWay.length > 0;
  const row = key === undefined
    ? db().prepare("SELECT 1 AS present FROM keyed_card WHERE thread_id = ? AND family = ? LIMIT 1").get(threadId, family)
    : db().prepare("SELECT 1 AS present FROM keyed_card WHERE thread_id = ? AND family = ? AND key = ? LIMIT 1").get(threadId, family, key);
  return row !== undefined;
}

/** The rows of a thread filed under `family` (and `key` when given), oldest
 * first, through keyed_card: the work is those cards, never the thread. */
export function keyedCardRows(threadId: string, family: KeyedFamily, key?: string): Message[] {
  // the families that live on text rows are filed by the thread's fill (branch-fill.ts): read only once it is complete
  if (TEXT_ROW_FAMILIES.has(family)) requirePrepared(threadId, "keyedCardRows");
  const longWay = keyedLongWay(threadId, family, key);
  if (longWay) return longWay;
  // For a family read, SQLite can walk the entire thread to supply rowid order unless the card index is the outer loop.
  const rows = (key === undefined
    ? db().prepare("SELECT DISTINCT m.seq AS seq, m.json AS json, m.rowid AS position FROM keyed_card k CROSS JOIN messages m ON m.thread_id = k.thread_id AND m.id = k.id WHERE k.thread_id = ? AND k.family = ? ORDER BY position").all(threadId, family)
    : db().prepare("SELECT DISTINCT m.seq AS seq, m.json AS json, m.rowid AS position FROM keyed_card k JOIN messages m ON m.thread_id = k.thread_id AND m.id = k.id WHERE k.thread_id = ? AND k.family = ? AND k.key = ? ORDER BY position").all(threadId, family, key)) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** The rows of one kind in a thread, oldest first, through the (kind, thread,
 * at) index the inbox keeps (inbox.ts): for a kind that is rare by nature (a
 * credential request, a connect-app card), so the work is those rows. */
export function rowsOfKind(threadId: string, kind: string): Message[] {
  const rows = db().prepare("SELECT seq, json FROM messages INDEXED BY messages_inbox_kind_thread_at WHERE kind = ? AND thread_id = ? ORDER BY rowid").all(kind, threadId) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** Every thread's rows filed under `family`, by thread then position: for a
 * family that is small by nature (open browser-setup offers). */
export function keyedCardRowsAll(family: KeyedFamily): Array<{ threadId: string; message: Message }> {
  const rows = db().prepare("SELECT DISTINCT k.thread_id AS thread_id, m.seq AS seq, m.json AS json, m.rowid AS position FROM keyed_card k JOIN messages m ON m.thread_id = k.thread_id AND m.id = k.id WHERE k.family = ? ORDER BY k.thread_id, position").all(family) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}

/** Every thread holding an open request card or an answerable card of a run that died (keyed family "orphaned"): the threads
 * openRequestCardRows can answer for with a card. Read from the open-card list and the card index, which every card write keeps
 * (trackOpenCard, trackKeyedCards) and the history walk fills after an upgrade, so the work follows the open cards, never the
 * history. Null while either list is not complete: the caller then asks thread by thread. */
export function threadsWithOpenCards(): string[] | null {
  const database = db();
  if (readIndexState(database, "open_card").done !== 1 || readIndexState(database, "keyed_card").done !== 1) return null;
  const rows = database.prepare("SELECT thread_id FROM open_card UNION SELECT thread_id FROM keyed_card WHERE family = 'orphaned'").all() as Array<{ thread_id: string }>;
  return rows.map((row) => row.thread_id);
}

/** Keep the open-card list in step with a written row. */
function trackOpenCard(database: DatabaseSync, threadId: string, message: Message): void {
  if (isOpenCardJson(message)) {
    database.prepare("INSERT OR IGNORE INTO open_card(thread_id, id) VALUES (?, ?)").run(threadId, message.id);
  } else database.prepare("DELETE FROM open_card WHERE thread_id = ? AND id = ?").run(threadId, message.id);
}

/** Keep the table of pending "Checking the browser" notes in step with a written row (a note leaves it when it is rewritten to its settled wording). */
function trackBrowserCheck(database: DatabaseSync, threadId: string, message: Message): void {
  if (isPendingBrowserCheck(message)) database.prepare("INSERT OR IGNORE INTO browser_check_pending(thread_id, id) VALUES (?, ?)").run(threadId, message.id);
  else database.prepare("DELETE FROM browser_check_pending WHERE thread_id = ? AND id = ?").run(threadId, message.id);
}

/** Who wrote a stored line, for its lineage row (DESIGN-WRITETIME 2). A bot row, Murage's own lines, a copy, a hand-off prompt and an
 * engine-written user row (a delegation, ask, card or unattended message) are generated: they rest on what produced them. A line from a
 * channel or webhook person is a person line; the owner's own words (a routine's prompt included) are owner lines. */
export function lineAuthor(message: Message): LineAuthor {
  if (message.role === "bot" || message.copyOf || message.handoffFrom || message.handoffOf) return "generated";
  if (message.actorKind === "person") return "person";
  if (message.actorKind === "owner" || message.actorKind === "routine") return "owner";
  if (message.actorKind === "bot" || message.actorKind === "murage") return "generated";
  const kind = message.automation?.kind;
  if (kind === "delegation" || kind === "ask" || kind === "card" || kind === "message") return "generated";
  if (kind === "webhook" || kind === "channel" || message.automation?.channel) return "person";
  return "owner";
}


/** Whether a row may be the engine output of the turn running in its thread (DESIGN-WRITETIME 2.3): a bot row a bot speaks (its reply, a
 * tool chip, a card its tool call raised). Not engine output: anything Murage writes in its own voice (a routine.run or goal.run card, a
 * status, failure, queue or progress line: actorKind "murage", a `murage` offer or the murageLine marker (murage-line.ts: an error, retry,
 * stop or notice line the turn's event fold or a dispatch writes in the bot's colours), a "Removed a line" note), a copy, a hand-off prompt and
 * every user row (another bot's delegation or ask, a card answer). Such a row gets line-only lineage: the refs of what it quotes (lineRefs),
 * never a running turn. One rule for every writer (appendMessage, insertMessage, updateMessage); which turn an engine row belongs to is
 * lineTurnOf's, and lineage-write.ts lineageRow attaches a turn only to a line written inside it. */
export function isEngineOutput(message: Message): boolean {
  if (message.role !== "bot" || message.copyOf || message.handoffFrom || message.handoffOf || isMurageLine(message)) return false;
  return !isMurageVoice(message);
}

/** The running turn a line written now is the engine output of, or undefined (not engine output, or no one turn is named for it): the
 * turn its provider turn (the row's turnId) was bound to, by id (lineage-write.ts writerTurnFor), never a merge of the bot's open turns.
 * A write by a routine, Murage or another bot never attaches to, and so never makes an inherit child of, an open turn that did not produce it. */
export function lineTurnOf(threadId: string, message: Message): TurnLineage | undefined {
  return isEngineOutput(message) ? writerTurnFor(threadId, message.from?.botId, message.turnId) : undefined;
}

/** 1.0.20 revokekeep (SEAN RULING): an engine reply of a running turn whose held lines a privacy revoke withdrew mid-turn is stored with
 * only those words removed; the rest of the answer is kept. CTXREV H2 A-2: such a reply (a held receipt, memory or line withdrawn by its
 * own privacy revoke) is also withheld from bots for good, since an excerpt or a memory's detail survives whole-line redaction. */
function redactRevoked(threadId: string, message: Message): TurnLineage | undefined {
  const turn = lineTurnOf(threadId, message);
  if (!turn) return undefined;
  const hide = turnWithheldFromBots(turn);
  if (hide && message.withheldFromBots !== true && message.withheldFromBots !== "forgotten") message.withheldFromBots = true;
  if (message.ownerText && message.kind === "text") Object.assign(message, forgetInSaid(message, text => redactTurnText(turn, text)));
  else if (typeof message.text === "string" && message.text) message.text = redactTurnText(turn, message.text);
  return hide ? turn : undefined;
}
/** CTXREV H2 A-2: the note above is only the owner's view; the reader door every bot replay goes through (bot-read.ts doorReader,
 * ownFlag false) judges stored marks. So the reply also gets its own line mark (revoke-commit.ts hideReplyLine), in the write's own
 * transaction; each later write of the reply finds it already there. */
function hideReplay(database: DatabaseSync, threadId: string, messageId: string, turn: TurnLineage | undefined): void {
  if (turn) hideReplyLine(database, threadId, messageId);
}

/** What a row that is attached to no turn rests on of the turns open for it, as the line's own refs (it is withheld when they are, and no
 * turn is made its child, so no prompt already built is held): an engine row no one turn is named for (several open turns of its member,
 * or of a thread whose row names no member) rests on all of their parents; a line Murage wrote into a turn's stream (murage-line.ts: an
 * error, retry or stop line quoting what the engine said) on the parents of the turn its turnId names. Empty otherwise. */
function unattributedRefs(threadId: string, message: Message): LineageRef[] {
  if (isMurageLine(message)) {
    if (message.role !== "bot") return [];
    // the turn that wrote the words, in this conversation or (a room copy of a bot's message) in the sender's
    const own = turnOfProvider(threadId, message.turnId);
    return (own ? [own] : turnsOfProviderAnywhere(message.turnId)).flatMap(turn => turn.parents);
  }
  if (!isEngineOutput(message) || writerTurnFor(threadId, message.from?.botId, message.turnId)) return [];
  return openTurnsParents(threadId, message.from?.botId);
}

/** When the row unattributedRefs rests on open turns, the lowest turn lsn of those turns (LineageParents.began): its turn began no later
 * than the earliest of them. Undefined otherwise. */
function unattributedBegan(threadId: string, message: Message): number | undefined {
  if (isMurageLine(message)) {
    if (message.role !== "bot") return undefined;
    const own = turnOfProvider(threadId, message.turnId);
    const turns = own ? [own] : turnsOfProviderAnywhere(message.turnId);
    return turns.length ? Math.min(...turns.map(turn => turn.turnLsn)) : undefined;
  }
  if (!isEngineOutput(message) || writerTurnFor(threadId, message.from?.botId, message.turnId)) return undefined;
  return openTurnsBegan(threadId, message.from?.botId);
}

/** What a generated line rests on besides positional context: the originals it copies (point carries), for a hand-off prompt the row that
 * handed it over (`handoffOf`, one line) or, for a prompt written before that row was kept, the asking
 * conversation read up to now plus the asking turn's parents, and for a routine's card that reports its run the run's conversation (the
 * summary or error it quotes). Null when the line must not get a row at all (a copy of more than COPY_ORIGINS lines: past the bound it is
 * withheld, by having no row). */
function lineRefs(message: Message, extra: readonly LineageRef[] | undefined): LineageRef[] | null {
  const refs: LineageRef[] = [...(extra ?? [])];
  const run = message.kind === "routine.run" ? message.routineRun : undefined;
  if (run?.executionThreadId && (run.summary || run.error)) refs.push({ kind: "prefix", threadId: run.executionThreadId });
  if (message.copyOf) {
    if (message.copyOf.messageIds.length > COPY_ORIGINS) return null;
    for (const id of message.copyOf.messageIds) refs.push({ kind: "line", threadId: message.copyOf.threadId, messageId: id });
  }
  if (message.handoffOf) {
    // the hand-off is the one row that handed it over (rule 7): that row's lineage, never the asking conversation as it reads at drain
    refs.push({ kind: "line", threadId: message.handoffOf.threadId, messageId: message.handoffOf.messageId });
  } else if (message.handoffFrom) {
    refs.push({ kind: "prefix", threadId: message.handoffFrom });
    refs.push(...(runningTurnFor(message.handoffFrom)?.parents ?? []));
  }
  return refs;
}

/** The lineage row of a line written now (writeLineage), with the running turn it is the engine output of (lineTurnOf): a reply, a member's
 * room reply (that member's turn). A row Murage, a routine or another bot wrote gets only the refs of what it quotes. `fresh` = false for an
 * import: no running turn applies. Inside the caller's transaction. */
function recordLineage(threadId: string, message: Message, extra: readonly LineageRef[] | undefined, fresh = true, sourceBegan?: number): LineageToken {
  const author = lineAuthor(message);
  const refs = author === "generated" ? lineRefs(message, [...(extra ?? []), ...(fresh ? unattributedRefs(threadId, message) : [])]) : [];
  const line = { threadId, messageId: message.id, author };
  if (refs === null) return noLineageToken(threadId, message.id); // over the copy bound: no row, so withheld
  const turn = author === "generated" && fresh ? lineTurnOf(threadId, message) : undefined;
  // `sourceBegan`: where the turn that produced a queued card began, kept durably with its view (a restart empties the provider-turn map).
  // The earlier of the two positions holds: an earlier beginning only ever withholds more.
  const kept = sourceBegan !== undefined && Number.isSafeInteger(sourceBegan) && sourceBegan >= 0 ? sourceBegan : undefined;
  const open = author === "generated" && fresh && !turn ? unattributedBegan(threadId, message) : undefined;
  const began = author !== "generated" || !fresh || turn || kept === undefined ? open : open === undefined ? kept : Math.min(open, kept);
  const parents: LineageParents = { ...(turn ? { turn } : {}), ...(refs.length ? { refs } : {}), ...(began !== undefined ? { began } : {}) };
  return writeLineage(db(), line, parents);
}

/** Every message write goes through here with its lineage token (writeLineage, same transaction): a message cannot be stored without
 * it. A token with lsn 0 means no row was written, and the line reads "checking" (withheld) until one is. */
function writeMessage(threadId: string, message: Message, lineage: LineageToken, reply?: ProviderReply, structure: "append" | "none" = "append", preview: "sync" | "defer" = "sync"): void {
  if (lineage.threadId !== threadId || lineage.messageId !== message.id) throw new Error("LINEAGE_TOKEN_MISMATCH: the lineage token names another line");
  const hide = redactRevoked(threadId, message);
  setupFactsCache(db()).touch(threadId);
  // the chat's "left out of memory" line under an export paste: the server's mark, written with the row (capture.ts exportPasteNoted).
  // The caller's object carries it, so the message the store sends out has it too; a mark that came in with the row is never kept.
  if (message.role === "user" && structure === "append") {
    if (exportPasteNoted(db(), threadId, message)) message.memoryNote = "export-paste";
    else delete message.memoryNote;
  }
  // the no-memory flag (1.0.25 core, switch on): decided once, here, in the line's own commit; never cleared (a mark that came in only leaves more out)
  // a row written again under the same id (a replace) keeps the flag it already has
  if (saidWithoutMemory(db()) || (memcoreOn() && db().prepare("SELECT 1 FROM messages WHERE thread_id=? AND id=? AND json_valid(json) AND json_extract(json,'$.memoryOff')").get(threadId, message.id))) message.memoryOff = true;
  // E11 (2)/M09 (MAIN-RULING :19822 (3)): the canary kit's owner line (canary-test.ts) is a test row, and so is every bot or tool row written
  // under a test row or while the thread's running turn is a test turn (its reply, tool calls and pieces): memory-off for good, so no
  // capture, window or extraction ever reads it
  if (message.role === "user" ? isCanaryTestText(message.text) : testTurnRunning(threadId) || Boolean(message.parentId && db().prepare("SELECT 1 FROM messages WHERE thread_id=? AND id=? AND json_valid(json) AND json_extract(json,'$.test')").get(threadId, message.parentId))) { message.memoryOff = true; message.test = true; }
  replaceRow(messageWrite(db(), MESSAGE_REPLACE_SQL), threadId, message, structure, preview);
  hideReplay(db(), threadId, message.id, hide);
  // the Flux Memory number hold, before capture and whatever the memory mode (flux-capture-hold.ts)
  noteFluxCaptureHold(db(), threadId, message);
  captureMessage(db(), threadId, message);
  // The engine's reply is evidence for the hand-off, recorded in this transaction.
  noteHandoffEvidence(db(), threadId, message, reply);
  bumpForMessage(db(), threadId, message);
  noteThreadChanged(threadId);
}

/** The post-commit watch on owner messages (memory/feedback.ts, installed by
 * index.ts). It runs AFTER the message transaction commits, because detection is
 * async and may call the learning connection. It never throws into the write path. */
let feedbackObserver: ((threadId: string, message: Message) => void) | null = null;
export function setFeedbackObserver(observer: ((threadId: string, message: Message) => void) | null): void { feedbackObserver = observer; }
/** A bot reply was stored or grew: lets a "Remembered" chip that was waiting for it attach. Must be cheap; it runs for streamed updates. */
let botReplyObserver: ((threadId: string, message: Message) => void) | null = null;
export function setBotReplyObserver(observer: ((threadId: string, message: Message) => void) | null): void { botReplyObserver = observer; }
/** A committed message names stored attachments: lets an unsent remote upload's grant be consumed at adoption. */
let attachmentAdoptionObserver: ((paths: string[]) => void) | null = null;
export function setAttachmentAdoptionObserver(observer: ((paths: string[]) => void) | null): void { attachmentAdoptionObserver = observer; }
/** Tell the adoption observer which stored pictures a committed message names, by the one
 * reference definition visibility uses (attachment-access.ts attachmentReferencesIn). */
function observeAdoption(message: Message): void {
  if (!attachmentAdoptionObserver) return;
  try {
    const names = attachmentReferencesIn(JSON.stringify(message));
    if (names.length) attachmentAdoptionObserver(names);
  } catch { /* optional signal */ }
}
function observeCommitted(threadId: string, message: Message, patched = false): void {
  // 1.0.26 capture (memcore/chat-windows.ts): marks the row's window dirty after the commit; never writes here, never throws; a patch never
  // seeds the chat's capture fence
  chatRowCommitted(threadId, message.seq, !patched);
  observeAdoption(message);
  if (botReplyObserver && message.role === "bot" && message.kind === "text" && message.text?.trim()) { try { botReplyObserver(threadId, message); } catch { /* optional signal */ } }
  if (!feedbackObserver || message.role !== "user" || message.kind !== "text") return;
  try { feedbackObserver(threadId, message); } catch { /* optional signal */ }
}

/** Classification is sticky by verdict (LINEAGE-DESIGN-S6 rule 2): a write that would turn a stored Murage-voice row into an unclassified one
 * throws before any SQL. Only the classifying fields are read (no parse of the whole row). */
export class ClassificationViolation extends Error {}
function assertStillClassified(database: DatabaseSync, threadId: string, message: Message): void {
  if (isMurageVoice(message)) return;
  const prior = database.prepare("SELECT role, kind, json_type(json,'$.murageLine') AS ml, json_type(json,'$.notTurnInput') AS nt, json_extract(json,'$.actorKind') AS ak, json_type(json,'$.murage') AS mt FROM messages WHERE thread_id=? AND id=? AND json_valid(json)")
    .get(threadId, message.id) as { role: string; kind: string; ml: string | null; nt: string | null; ak: unknown; mt: string | null } | undefined;
  if (!prior) return;
  const before = { role: prior.role, kind: prior.kind, murageLine: prior.ml === "true" ? true : undefined, notTurnInput: prior.nt === "true" ? true : undefined, actorKind: prior.ak, murage: prior.mt && prior.mt !== "null" && prior.mt !== "false" ? {} : undefined };
  if (isMurageVoice(before)) throw new ClassificationViolation(`A Murage-voice row stays classified: ${message.id}`);
}

/** `lineage`: what the line rests on besides its thread and running turn (a copy's or hand-off result's originals, an event replay's
 * lines, a room card's result), DESIGN-WRITETIME 2.4. */
export function insertMessage(threadId: string, message: Message, reply?: ProviderReply, lineage?: readonly LineageRef[]): void {
  stampEmailDerived(threadId, message);
  assertStillClassified(db(), threadId, message);
  transaction(() => writeMessage(threadId, message, recordLineage(threadId, message, lineage), reply));
  observeCommitted(threadId, message);
}

/** Persist a new message and the branch head as one crash-safe mutation. */
export function appendMessage(threadId: string, message: Message, within?: () => void, reply?: ProviderReply, lineage?: readonly LineageRef[], began?: number): void {
  stampEmailDerived(threadId, message);
  assertStillClassified(db(), threadId, message);
  transaction(() => {
    const previous = db().prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id=?").get(threadId)?.active_leaf_id;
    writeMessage(threadId, message, recordLineage(threadId, message, lineage, true, began), reply, "append", "defer");
    writeActiveLeaf(threadId, message.id);
    updateDirectTurnInFlight(threadId, message.id);
    if ((message.parentId ?? null) !== (previous ?? null)) {
      captureBranchChange(db(), threadId, message.id, (previous as string | null | undefined) ?? null);
      // leaving a branch (regenerate, edit and resend) revokes its head: what the abandoned branch led to elsewhere is withheld (2.8). The
      // range stops at the new branch's own turn: the line just written (an edited question, whose rerun opens its turn on it) or the turn
      // that wrote it (a regenerated reply) is the new branch, and the lines after it in that turn are not the abandoned branch's.
      if (typeof previous === "string" && previous) {
        const written = lineOf(db(), threadId, message.id);
        // an edit's rerun is admitted (its turn opened) before the fork appends the edited line: its replies start at that turn
        const forking = message.role === "bot" ? undefined : currentTurnLineage(threadId);
        const until = written ? Math.min(written.turn_lsn ?? written.lsn, forking ? forking.turnLsn : Number.MAX_SAFE_INTEGER) : undefined;
        commitRevoke(db(), { kind: "line", threadId, messageIds: [previous], cause: message.role === "bot" ? "regenerate" : "branch-switch" },
          until === undefined ? {} : { until });
      }
    }
    within?.();
  });
  observeCommitted(threadId, message);
}

/** True while a splice rewrites the parent of the rows it moves: that rewrite is part of the splice, not a change the branch index must refill for. */
let splicing = false;

/** `within` runs in the same transaction as the update (a change to another row that must commit or roll back with this message); if it throws, nothing is written. */
export function updateMessage(threadId: string, message: Message, within?: () => void): void {
  transaction(database => {
    stampEmailDerived(threadId, message);
    assertStillClassified(database, threadId, message);
    const cardKind = message.kind === 'options' || ['secret','mcpSignIn','connector'].includes(message.kind);
    const prior = database.prepare(
      "SELECT rowid AS position, seq, kind, text, CASE WHEN json_valid(json) THEN json_extract(json,'$.copyOf') ELSE 'invalid' END AS prior_copy, CASE WHEN kind='activity' AND json_valid(json) THEN json_extract(json, '$.tool.name') END AS tool_name, CASE WHEN json_valid(json) THEN json_type(json, '$.parentId') END AS parent_type, CASE WHEN json_valid(json) THEN json_extract(json, '$.parentId') END AS parent, CASE WHEN kind='options' OR ? THEN json END AS card_json, CASE WHEN json_valid(json) THEN json_remove(json, '$.dispatchedIn', '$.turnTerminal', '$.turnSucceeded', '$.turnHelpers', '$.ownerTurnHelpers') END AS replay_json, CASE WHEN json_valid(json) THEN json_extract(json, '$.memoryOff') END AS memory_off FROM messages WHERE thread_id=? AND id=?",
    ).get(cardKind ? 1 : 0, threadId, message.id) as { memory_off: number | null; position: number; seq: number | null; kind: string; text: string | null; tool_name: string | null; parent_type: string | null; parent: string | null; card_json: string | null; replay_json: string | null; prior_copy: string | null } | undefined;
    // A card introduction/erasure remains kind-gated here and is independently
    // enforced by the SQL trigger.
    // Use the persisted action from the same point read, so authorization does
    // not add a second row read to every bounded card patch.
    if (cardKind || prior?.kind === 'options') {
      assertCardAuthorized(database,threadId,message,prior ? rowToMessage({json:String(prior.card_json)}) : undefined);
    }
    // the patched object carries the row's number from this read (r7 R3), never one copied from elsewhere; the JSON never holds it
    if (prior) { if (prior.seq === null) delete message.seq; else message.seq = Number(prior.seq); }
    // a line said while memory was paused or off keeps its no-memory flag through every patch, whoever built the patched object (writeMessage)
    if (prior?.memory_off) message.memoryOff = true;
    const hide = redactRevoked(threadId, message);
    currentRootAttachments(message);
    const encoded = storedJson(message);
    const encodedCopy = (storedRowBytes(encoded) as { copyOf?: unknown }).copyOf;
    const copyChanged = prior?.prior_copy !== (encodedCopy === undefined || encodedCopy === null ? null : typeof encodedCopy === "object" ? JSON.stringify(encodedCopy) : typeof encodedCopy === "boolean" ? Number(encodedCopy) : encodedCopy);
    // Authorization still precedes serialization. Compare the exact stored
    // shape under this writer lock; only receipt metadata may be ignored.
    const replayUnchanged = prior?.replay_json !== null && prior !== undefined
      && (message.copyOf || message.kind === "text" || prior.kind === "text")
      && prior.replay_json === database.prepare("SELECT json_remove(?, '$.dispatchedIn', '$.turnTerminal', '$.turnSucceeded', '$.turnHelpers', '$.ownerTurnHelpers') AS shape").get(encoded)?.shape;
    messageWrite(database, MESSAGE_PATCH_SQL)
      .run(message.at,message.role,message.kind,message.text??null,encoded,threadId,message.id);
    // A generated line patched inside its turn (a streamed reply growing) also rests on what its turn was shown since it was first written:
    // only the refs it does not carry yet are added. A row that is not that turn's engine output (a routine card turned Completed) adds only
    // the refs of what it now quotes. A line with no lineage row keeps none (it reads "checking" until the backfill).
    if (prior && lineAuthor(message) === "generated") {
      const refs = lineRefs(message, unattributedRefs(threadId, message));
      const turn = lineTurnOf(threadId, message);
      if (refs && (refs.length || turn?.parents.length)) extendLineage(database, { threadId, messageId: message.id, author: "generated" }, { ...(turn ? { turn } : {}), refs, ...(isEngineOutput(message) ? {} : { quotedNow: true }) });
    }
    // The owner changing the words of a line already written is a revoke of that line (2.8): what was built on the old words is withheld.
    if (prior && prior.kind === "text" && message.kind === "text" && lineAuthor(message) !== "generated" && (prior.text ?? "") !== (message.text ?? ""))
      commitRevoke(database, { kind: "line", threadId, messageIds: [message.id], cause: "edit" });
    hideReplay(database, threadId, message.id, hide);
    // An answered or dismissed card is no longer open, or sought on any branch.
    trackOpenCard(database, threadId, message);
    trackBrowserCheck(database, threadId, message);
    trackKeyedCards(database, threadId, message, prior?.kind === "options" || mayBeKeyed(message));
    if (prior) afterUpdate(database, threadId, message, prior.position, (prior.parent_type === null ? undefined : prior.parent) !== message.parentId, splicing, prior.kind, Boolean(replayUnchanged), copyChanged);
    trackImages(database, threadId, message);
    trackAttachmentNames(database, threadId, message);
    noteFluxCaptureHold(database,threadId,message);
    captureMessage(database,threadId,message);
    setupFactsCache(database).touch(threadId);
    bumpForMessage(database, threadId, message);
    within?.();
  });
  // a patched message (new words, withheld from bots, a copy) is a change to its thread (thread-activity.ts)
  noteThreadChanged(threadId);
  observeCommitted(threadId, message, true);
}

/** Store `fresh` directly before `target` (which the caller rewrote to `moved`, parent now `fresh`): one transaction for the row, the rewrite and the index. */
export function insertMessageBefore(threadId: string, fresh: Message, moved: Message, reply?: ProviderReply): void {
  transaction((database) => {
    const target = messageRowid(threadId, moved.id);
    writeMessage(threadId, fresh, recordLineage(threadId, fresh, undefined), reply, "none");
    splicing = true;
    try { updateMessage(threadId, moved); } finally { splicing = false; }
    const row = messageRowid(threadId, fresh.id);
    if (target !== null && row !== null) afterSpliceBefore(database, threadId, row, target, fresh.parentId ? messageRowid(threadId, fresh.parentId) : null);
  });
  observeCommitted(threadId, fresh);
}

/** The rows whose parent is `anchorId`, in storage order: the anchor's continuation and the heads of the forks hung from it. */
export function childrenOfRow(threadId: string, anchorId: string): Message[] {
  const anchor = messageRowid(threadId, anchorId);
  if (anchor === null) return [];
  const rows: Message[] = [];
  for (const mrow of childRowids(threadId, anchor)) {
    const row = db().prepare("SELECT seq, json FROM messages WHERE rowid = ? AND thread_id = ?").get(mrow, threadId) as { json: string } | undefined;
    if (row) rows.push(rowToMessage(row));
  }
  return rows;
}

/** Store `fresh` directly after `anchorId`: it takes `children` (rewritten by the caller to `reparented`) as its own, after `others` were patched. */
export function insertMessageAfter(threadId: string, fresh: Message, anchorId: string, patched: Message[], reparented: Message[], lineage?: readonly LineageRef[], began?: number): void {
  transaction((database) => {
    writeMessage(threadId, fresh, recordLineage(threadId, fresh, lineage, true, began), undefined, "none");
    for (const next of patched) updateMessage(threadId, next);
    splicing = true;
    try { for (const next of reparented) updateMessage(threadId, next); } finally { splicing = false; }
    const row = messageRowid(threadId, fresh.id), anchor = messageRowid(threadId, anchorId);
    if (row !== null && anchor !== null) afterSpliceAfter(database, threadId, row, anchor);
  });
  observeCommitted(threadId, fresh);
}

/** Goal cards are new SQLite-backed messages, so crash recovery can locate
 * the tiny set of unfinished receipts without eagerly loading every room
 * transcript into memory at startup. */
export function workingGoalRunMessages(): Array<{ threadId: string; message: Message }> {
  const rows = db()
    .prepare(
      "SELECT thread_id, seq, json FROM messages " +
      "WHERE kind = 'goal.run' AND json_extract(json, '$.goalRun.status') = 'working'",
    )
    .all() as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}

/** Threads holding an allowed "Local computer approval" card: evidence that
 * the owner already let a bot act on this computer (grandfathering for the
 * one-time Auto confirmation, server/host-computer-consent.ts). */
export function threadsWithAllowedHostActions(): Set<string> {
  const rows = db()
    .prepare(
      "SELECT DISTINCT thread_id FROM messages " +
      "WHERE kind = 'options' AND json_extract(json, '$.card.approvalScope') = 'local-computer' " +
      "AND json_extract(json, '$.card.answered') = 'allow'",
    )
    .all() as Array<{ thread_id: string }>;
  return new Set(rows.map((row) => row.thread_id));
}

/** Threads whose visible conversation ends on a user message. After a restart
 * these are the 1:1 turns that were running when the process died: the person
 * asked, and nothing ever answered. Routines, memory turns and room goals all
 * get a restart marker; a direct turn had none, so the transcript simply
 * showed two user messages in a row (F7). Keyed off the branch head, so the
 * boot sweep costs one row per thread instead of a transcript load. */
export function threadsEndingOnUserMessage(): Array<{ threadId: string; message: Message }> {
  const rows = db()
    .prepare(
      "SELECT s.thread_id AS thread_id, m.seq AS seq, m.json AS json FROM thread_state s " +
        "JOIN messages m ON m.thread_id = s.thread_id AND m.id = s.active_leaf_id " +
        "WHERE m.role = 'user' AND m.kind = 'text' AND COALESCE(json_extract(m.json, '$.notTurnInput'), 0) = 0",
    )
    .all() as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}

/** threadsEndingOnUserMessage for the threads whose thread_state rowid lies in (after, upTo], so a heavy history is read in bounded slices. */
export function threadsEndingOnUserMessageSlice(after: number, upTo: number): Array<{ threadId: string; message: Message }> {
  const rows = db()
    .prepare(
      "SELECT s.thread_id AS thread_id, m.seq AS seq, m.json AS json FROM thread_state s " +
        "JOIN messages m ON m.thread_id = s.thread_id AND m.id = s.active_leaf_id " +
        "WHERE s.rowid > ? AND s.rowid <= ? AND m.role = 'user' AND m.kind = 'text' AND COALESCE(json_extract(m.json, '$.notTurnInput'), 0) = 0 " +
        "AND NOT EXISTS (SELECT 1 FROM direct_turn_inflight d WHERE d.thread_id = s.thread_id AND d.turn_id = '')",
    )
    .all(after, upTo) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}
export function inflightDirectTurn(threadId: string): Message | undefined {
  const leaf = db().prepare("SELECT m.seq AS seq, m.json AS json FROM thread_state s JOIN messages m ON m.thread_id = s.thread_id AND m.id = s.active_leaf_id WHERE s.thread_id = ? AND m.role = 'user' AND m.kind = 'text' AND COALESCE(json_extract(m.json, '$.notTurnInput'), 0) = 0").get(threadId) as { json: string } | undefined;
  if (leaf) return rowToMessage(leaf);
  // Only Murage's own lines and the owner's words that are no turn's input may stand between the in-flight turn's message and the end of the
  // thread (see writeActiveLeaf).
  const row = db().prepare("SELECT s.active_leaf_id AS leaf FROM direct_turn_inflight f JOIN thread_state s ON s.thread_id = f.thread_id WHERE f.thread_id = ? LIMIT 1").get(threadId) as { leaf: string | null } | undefined;
  let line = row?.leaf ? readMessage(threadId, row.leaf) : null;
  while (line && ((line.role === "bot" && isMurageAuthored(line)) || (line.role === "user" && line.notTurnInput === true))) line = line.parentId ? readMessage(threadId, line.parentId) : null;
  return line && line.role === "user" && line.kind === "text" && db().prepare("SELECT 1 FROM direct_turn_inflight WHERE thread_id = ? AND turn_id = ?").get(threadId, line.id) ? line : undefined;
}
/** Whether `lineId` is tracked as a line a drain ran again (trackReusedDirectTurn stamps when the drain ran; a branch head's row carries its line's
 * own time), so recovery withholds it by its own id and never follows its parents. */
export function isReusedDirectTurn(threadId: string, lineId: string): boolean {
  return db().prepare("SELECT 1 FROM direct_turn_inflight f JOIN messages m ON m.thread_id = f.thread_id AND m.id = f.turn_id WHERE f.thread_id = ? AND f.turn_id = ? AND f.started_at <> m.at").get(threadId, lineId) !== undefined;
}
/** When the newest tracked input of the thread began (a reused line: when its drain ran it again); 0 for none. */
export function directTurnTrackedSince(threadId: string): number {
  return Number((db().prepare("SELECT COALESCE(MAX(started_at), 0) AS at FROM direct_turn_inflight WHERE thread_id = ?").get(threadId) as { at: number }).at);
}
/** Every input of the thread still in flight: the branch head (inflightDirectTurn) first, then each line a drain reused mid-thread (a refused
 * steer run again, trackReusedDirectTurn), tracked by its own id. */
export function trackedDirectTurnInputs(threadId: string): Message[] {
  const head = inflightDirectTurn(threadId);
  const out = head ? [head] : [];
  for (const row of db().prepare("SELECT turn_id FROM direct_turn_inflight WHERE thread_id = ? ORDER BY started_at, turn_id").all(threadId) as Array<{ turn_id: string }>) {
    if (row.turn_id === head?.id) continue;
    const line = readMessage(threadId, row.turn_id);
    if (line?.role === "user" && line.kind === "text") out.push(line);
  }
  return out;
}


/** The threads in flight (see writeActiveLeaf) whose branch head is still the person's own message, one row each; a row that no longer holds is dropped. */
export function inflightDirectTurns(): Array<{ threadId: string; message: Message }> {
  const out: Array<{ threadId: string; message: Message }> = [];
  for (const row of db().prepare("SELECT DISTINCT thread_id FROM direct_turn_inflight WHERE turn_id <> ''").all() as Array<{ thread_id: string }>) {
    const [leaf] = trackedDirectTurnInputs(row.thread_id);
    if (!leaf) { db().prepare("DELETE FROM direct_turn_inflight WHERE thread_id = ?").run(row.thread_id); continue; }
    out.push({ threadId: row.thread_id, message: leaf });
  }
  return out;
}
/** Whether the one-time walk over thread_state (for a file that predates the in-flight table) has finished. */
export function directTurnsWalked(): boolean { return readIndexState(db(), "direct_turns_walk").done === 1; }
export function markDirectTurnsWalked(): void {
  backgroundMark("direct-turns-mark", () => transaction(d => {
    writeIndexState(d, "direct_turns_walk", { done: 1, cursor: 0, skipped: 0 });
    d.exec("DELETE FROM direct_turn_inflight WHERE turn_id = ''");
  }, { busyMs: BACKGROUND_BUSY_MS, op: "direct-turns-mark" }));
}
/** A mark the boot recoveries write after listen (an autocommit statement): within the background budget. A held lock leaves the mark where it
 * was (the walks are resumable from the saved place, so the next slice or the next start writes it again); it is never a failure. */
function backgroundMark(op: string, write: (database: DatabaseSync) => void): void {
  try { withBusyBudget(BACKGROUND_BUSY_MS, op, write); }
  catch (error) { if (!isDatabaseBusy(error)) throw error; }
}
/** The highest rowid of messages (a seek). */
export function messagesHighWater(): number { return Number((db().prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM messages").get() as { n: number }).n); }
const CARD_SWEEP_MARK = "card_sweep_through";
/** The sweep marks below say "every row numbered above me was written after the sweep reached me". SQLite numbers a new row one past the newest, so a
 * delete that removes the newest rows frees their numbers for the next writes: in the same transaction as such a delete, a mark above the newest row
 * left comes down to it (a seek and at most two point writes). The marks are then durable insertion cursors: a card written later, whatever number it
 * gets, is above the mark and is swept. */
function lowerSweepMarks(database: DatabaseSync): void {
  const high = Number((database.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM messages").get() as { n: number }).n);
  const through = readIndexState(database, CARD_SWEEP_MARK);
  if (through.done === 1 && through.cursor > high) writeIndexState(database, CARD_SWEEP_MARK, { done: 1, cursor: high, skipped: 0 });
  const range = readIndexState(database, TOOL_CARD_SWEEP_MARK);
  if (range.done === 1 && (range.cursor > high || range.skipped > high)) writeIndexState(database, TOOL_CARD_SWEEP_MARK, { done: 1, cursor: Math.min(range.cursor, high), skipped: Math.min(range.skipped, high) });
}
/** The rowid the previous starts' sweep of cards left open by a dead run reached (0: none yet). A mark above the newest row is cut to it (deleting the newest conversation does not send the next start back over the whole history). */
export function cardSweepThrough(high: number): number {
  const state = readIndexState(db(), CARD_SWEEP_MARK);
  return state.done === 1 ? Math.min(state.cursor, high) : 0;
}
export function keepCardSweepThrough(rowid: number): void { backgroundMark("card-sweep-mark", d => writeIndexState(d, CARD_SWEEP_MARK, { done: 1, cursor: rowid, skipped: 0 })); }
/** The highest rowid of thread_state (a seek). */
export function threadStateHighWater(): number {
  return Number((db().prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM thread_state").get() as { n: number }).n);
}

/** The "Checking the browser" notes still pending (null while the table is not complete), with whether each is its
 * thread's branch head. Reads browser_check_pending (server/message-tables.ts), which the writers keep: cost follows the pending notes, not the history. */
export function pendingBrowserCheckRows(): Array<{ threadId: string; message: Message; isLeaf: boolean }> | null {
  // The table is not yet complete (its background fill has not finished): null, never a scan of the history on the request path.
  if (!browserCheckIndexExists(db())) return null;
  const rows = db()
    .prepare(
      "SELECT m.thread_id AS thread_id, m.seq AS seq, m.json AS json, (s.active_leaf_id = m.id) AS is_leaf FROM browser_check_pending p " +
        "CROSS JOIN messages m ON m.thread_id = p.thread_id AND m.id = p.id " +
        "LEFT JOIN thread_state s ON s.thread_id = m.thread_id",
    )
    .all() as Array<{ thread_id: string; json: string; is_leaf: number | null }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row), isLeaf: row.is_leaf === 1 }));
}

/** The query plan of pendingBrowserCheckRows, for the test that proves it never scans history. */
export function pendingBrowserCheckPlan(): string[] {
  return (db().prepare(
    "EXPLAIN QUERY PLAN SELECT m.thread_id, m.json FROM browser_check_pending p CROSS JOIN messages m ON m.thread_id = p.thread_id AND m.id = p.id",
  ).all() as Array<{ detail: string }>).map((row) => row.detail);
}

/** Provider question cards still waiting on an answer (0.1.52 ASK2). An
 * engine's wait lives only in memory, so after a restart every one of these
 * is unanswerable where it stands; the boot sweep marks them Expired so a
 * late answer can still go out as a message. A question card is a request
 * card without a permission tool and without a harness-owned proposal. */
export function openQuestionCardMessages(after = 0, upTo = Number.MAX_SAFE_INTEGER): Array<{ threadId: string; message: Message }> {
  const rows = db()
    .prepare(
      "SELECT thread_id, seq, json FROM messages WHERE rowid > ? AND rowid <= ? AND kind = 'options' " +
        "AND json_type(json, '$.card.requestId') = 'text' " +
        "AND json_type(json, '$.card.tool') IS NULL " +
        "AND json_type(json, '$.card.answered') IS NULL " +
        "AND COALESCE(json_extract(json, '$.card.dismissed'), 0) = 0 " +
        "AND json_type(json, '$.card.routineRequest') IS NULL " +
        "AND json_type(json, '$.card.skillRequest') IS NULL " +
        "AND json_type(json, '$.card.intake') IS NULL",
    )
    .all(after, upTo) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}

/** Permission cards (a card carrying a tool) still waiting on an answer. The
 * request behind every one lives only in memory (the engine's ask, the image
 * or computer-consent broker), so after a restart none of them can be
 * answered where it stands, and each would sit in the Inbox under "Waiting 1
 * hour" with Allow once and Deny that can do nothing (D7). Harness-owned
 * proposals are durable and are left alone. */
export function openApprovalCardMessages(after = 0, upTo = Number.MAX_SAFE_INTEGER): Array<{ threadId: string; message: Message }> {
  const rows = db()
    .prepare(
      "SELECT thread_id, seq, json FROM messages WHERE rowid > ? AND rowid <= ? AND kind = 'options' " +
        "AND json_type(json, '$.card.requestId') = 'text' " +
        "AND json_type(json, '$.card.tool') = 'text' " +
        "AND json_type(json, '$.card.answered') IS NULL " +
        "AND COALESCE(json_extract(json, '$.card.dismissed'), 0) = 0 " +
        "AND COALESCE(json_extract(json, '$.card.orphaned'), 0) = 0 " +
        "AND json_type(json, '$.card.routineRequest') IS NULL " +
        "AND json_type(json, '$.card.skillRequest') IS NULL " +
        "AND json_type(json, '$.card.intake') IS NULL",
    )
    .all(after, upTo) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}

const OPEN_TOOL_CARD_FILTER = "m.kind = 'options' AND json_type(m.json, '$.card.requestId') = 'text' AND json_type(m.json, '$.card.answered') IS NULL AND COALESCE(json_extract(m.json, '$.card.dismissed'), 0) = 0";
/** Open request cards carrying one of `tools`, read through the open-card list (cost follows the open cards, never the history). Null while that list is
 * not complete: the caller then walks rowid ranges after the server listens instead of looking at transcripts. */
export function openToolCardRowsIndexed(tools: readonly string[]): Array<{ threadId: string; message: Message }> | null {
  if (readIndexState(db(), "open_card").done !== 1) return null;
  if (tools.length === 0) return [];
  const marks = tools.map(() => "?").join(", ");
  const rows = db()
    .prepare(`SELECT m.thread_id AS thread_id, m.seq AS seq, m.json AS json FROM open_card c CROSS JOIN messages m ON m.thread_id = c.thread_id AND m.id = c.id WHERE ${OPEN_TOOL_CARD_FILTER} AND json_extract(m.json, '$.card.tool') IN (${marks})`)
    .all(...tools) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}
/** A key of the open-card list (thread, card id): pages of it resume after one. */
export type OpenCardKey = readonly [string, string];
/** Rows of the open-card list one page reads (each one a primary-key seek of its message), counted for tests that pin the work down. */
let openCardRowsRead = 0;
export function openCardPageRowsRead(): number { return openCardRowsRead; }
/** One page of the open-card list in key order after `after` (at most `limit` list rows, whatever card they hold), with the open request cards among
 * them that carry one of `tools` and were written at or below `upTo` (the start's high-water mark: no card of this run). `next` is where the following
 * page starts, null when the list is done. A start reads one page before it listens and the rest after, so what it does before listen is the same with
 * 20,000 open cards as with 200,000. Null while the list is not complete. */
export function openToolCardPage(tools: readonly string[], after: OpenCardKey | null, limit: number, upTo: number): { rows: Array<{ threadId: string; message: Message }>; next: OpenCardKey | null } | null {
  if (readIndexState(db(), "open_card").done !== 1) return null;
  const keys = (after
    ? db().prepare("SELECT thread_id, id FROM open_card WHERE (thread_id, id) > (?, ?) ORDER BY thread_id, id LIMIT ?").all(after[0], after[1], limit)
    : db().prepare("SELECT thread_id, id FROM open_card ORDER BY thread_id, id LIMIT ?").all(limit)) as Array<{ thread_id: string; id: string }>;
  openCardRowsRead += keys.length;
  const wanted = new Set(tools), rows: Array<{ threadId: string; message: Message }> = [];
  const read = db().prepare("SELECT rowid AS position, seq, json FROM messages WHERE thread_id = ? AND id = ?");
  for (const key of keys) {
    const row = read.get(key.thread_id, key.id) as { position: number; json: string } | undefined;
    if (!row || row.position > upTo) continue;
    let message: Message;
    try { message = rowToMessage(row); } catch { continue; }
    const card = message.card;
    if (message.kind !== "options" || typeof card?.requestId !== "string" || card.answered || card.dismissed || typeof card.tool !== "string" || !wanted.has(card.tool)) continue;
    rows.push({ threadId: key.thread_id, message });
  }
  const last = keys[keys.length - 1];
  return { rows, next: keys.length === limit && last ? [last.thread_id, last.id] : null };
}
/** Open request cards carrying one of `tools` among the rows with a storage position in (after, upTo]: a bounded range, for a slice of a sweep. */
export function openToolCardRowsInRange(tools: readonly string[], after: number, upTo: number): Array<{ threadId: string; message: Message }> {
  if (tools.length === 0) return [];
  const marks = tools.map(() => "?").join(", ");
  const rows = db()
    .prepare(`SELECT m.thread_id AS thread_id, m.seq AS seq, m.json AS json FROM messages m WHERE m.rowid > ? AND m.rowid <= ? AND ${OPEN_TOOL_CARD_FILTER} AND json_extract(m.json, '$.card.tool') IN (${marks})`)
    .all(after, upTo, ...tools) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: rowToMessage(row) }));
}
/** The query plans of the two readers above, for the test that proves neither reads a transcript. */
export function openToolCardPlans(): { indexed: string[]; range: string[] } {
  const plan = (sql: string, ...args: Array<string | number>) => (db().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((row) => row.detail);
  return {
    indexed: plan(`SELECT m.thread_id, m.json FROM open_card c CROSS JOIN messages m ON m.thread_id = c.thread_id AND m.id = c.id WHERE json_extract(m.json, '$.card.tool') IN (?)`, "x"),
    range: plan(`SELECT m.thread_id, m.json FROM messages m WHERE m.rowid > ? AND m.rowid <= ? AND json_extract(m.json, '$.card.tool') IN (?)`, 0, 1, "x"),
  };
}
const TOOL_CARD_SWEEP_MARK = "stale_tool_card_sweep_range";
/** Whether the open-card list is complete (then the list alone answers for every open card, and no history sweep is needed). */
export function openCardIndexDone(): boolean { return readIndexState(db(), "open_card").done === 1; }
/** The rows with a storage position in (floor, top] have been swept for peer and consent cards left by a dead run. A range above the newest row is cut
 * to it; the marks are kept (rows are not renumbered by anything but an empty table). */
export function toolCardSweepRange(high: number): { floor: number; top: number } {
  const state = readIndexState(db(), TOOL_CARD_SWEEP_MARK);
  if (state.done !== 1) return { floor: high, top: high };
  return { floor: Math.min(state.cursor, high), top: Math.min(state.skipped, high) };
}
export function keepToolCardSweepRange(floor: number, top: number): void { backgroundMark("card-sweep-mark", d => writeIndexState(d, TOOL_CARD_SWEEP_MARK, { done: 1, cursor: floor, skipped: top })); }

/** The run of a direct turn was given back (index.ts directRuns.onReleased) with `inputIds` its own lines, or Murage answered the person's line
 * with no run at all (`inputIds` omitted: the caller checked no turn is live on the thread): if Murage's own line ends the thread, nothing more
 * answers that turn, so it is no longer in flight. A newer line's turn (another turn_id) and a turn whose own line is still the end of its
 * thread (nothing answered it: a line kept for the next start) stay tracked. */
export function endDirectTurnTracking(threadId: string, inputIds?: readonly string[]): void {
  if (inputIds && !inputIds.length) return;
  // A row is kept only while its own line ends the thread (a reused line mid-thread is closed by its run's release).
  db().prepare(`DELETE FROM direct_turn_inflight WHERE thread_id = ? AND (? IS NULL OR turn_id IN (SELECT value FROM json_each(?))) AND NOT EXISTS (SELECT 1 FROM thread_state s
    WHERE s.thread_id = direct_turn_inflight.thread_id AND s.active_leaf_id = direct_turn_inflight.turn_id)`)
    .run(threadId, inputIds ? 1 : null, JSON.stringify(inputIds ?? []));
  const reused = reusedDirectTurns.get(threadId);
  for (const id of inputIds ?? [...(reused ?? [])]) reused?.delete(id);
  if (reused && !reused.size) reusedDirectTurns.delete(threadId);
  if (!inputIds) return;
  // Given back while its own line still ends the thread (a failed dispatch writes its error line after the release; a line kept for the next start
  // writes none): the row stays, and a Murage line written after it ends the turn instead of keeping it (writeActiveLeaf).
  const row = db().prepare("SELECT turn_id FROM direct_turn_inflight WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?))").get(threadId, JSON.stringify(inputIds)) as { turn_id: string } | undefined;
  if (row) givenBackDirectTurns.set(threadId, row.turn_id);
}
/** thread -> its tracked turn whose run was given back with nothing after its line (endDirectTurnTracking); in memory: a restart ends every run. */
const givenBackDirectTurns = new Map<string, string>();
/** thread -> the lines a drain reused mid-thread whose runs are live (trackReusedDirectTurn); in memory: a restart ends every run. A newer
 * person's line keeps their rows (writeActiveLeaf); the engine's output, their run's release or recovery ends them. */
const reusedDirectTurns = new Map<string, Set<string>>();
/** A drain runs a line already in the transcript again (steer-queue.ts drain, in the transaction that settles its send row "started"): the line is
 * not the end of its thread, so it is tracked by its own id. */
export function trackReusedDirectTurn(threadId: string, lineId: string): void {
  if (!db().prepare("SELECT 1 FROM messages WHERE thread_id = ? AND id = ? AND role = 'user' AND kind = 'text'").get(threadId, lineId)) return;
  db().prepare("INSERT OR IGNORE INTO direct_turn_inflight(thread_id, turn_id, started_at) VALUES (?, ?, ?)").run(threadId, lineId, Date.now());
  const live = reusedDirectTurns.get(threadId) ?? new Set<string>();
  live.add(lineId);
  reusedDirectTurns.set(threadId, live);
}
/** A new run admitted for these lines (a line kept for the next start, started again): they are in flight again. */
export function directTurnReadmitted(threadId: string, inputIds: readonly string[]): void {
  const turn = givenBackDirectTurns.get(threadId);
  if (turn !== undefined && inputIds.includes(turn)) givenBackDirectTurns.delete(threadId);
}
/** Recovery marked the turn interrupted (store.ts, in the transaction that withholds its input): it is no longer in flight. */
export function endInterruptedDirectTurn(threadId: string): void { db().prepare("DELETE FROM direct_turn_inflight WHERE thread_id = ?").run(threadId); reusedDirectTurns.delete(threadId); }

function writeActiveLeaf(threadId: string, leafId: string | null): void {
  db()
    .prepare(
      "INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id",
    )
    .run(threadId, leafId);
  syncThreadSummary(db(), threadId);
}

function updateDirectTurnInFlight(threadId: string, leafId: string | null): void {
  // A direct turn is in flight from the person's message (written when the turn is admitted) until its engine answers, its run is given back
  // (endDirectTurnTracking) or recovery marks it (endInterruptedDirectTurn): the boot sweep for interrupted turns reads this table alone. A line
  // Murage writes in its own voice (murage-voice.ts) answers nothing, whenever and by whichever path it is written.
  const givenBack = givenBackDirectTurns.get(threadId);
  // One read of the new leaf: whether it is a Murage line, words that are no part of a turn (the owner's, or a report), or the person's text line.
  const row = leafId ? db().prepare(
    `SELECT m.at AS at, (m.role = 'bot' AND ${murageVoiceSql("m")}) AS voice, ((m.role = 'user' AND COALESCE(json_extract(m.json, '$.notTurnInput'), 0) = 1) OR ${murageReportSql("m")}) AS aside, ` +
      "(m.role = 'user' AND m.kind = 'text') AS text FROM messages m WHERE m.thread_id = ? AND m.id = ?",
  ).get(threadId, leafId) as { at: number; voice: number; aside: number; text: number } | undefined : undefined;
  if (row?.voice) {
    // A Murage line after a run given back with its own line last ends that turn (and only that one).
    if (givenBack !== undefined) { givenBackDirectTurns.delete(threadId); db().prepare("DELETE FROM direct_turn_inflight WHERE thread_id = ? AND turn_id = ?").run(threadId, givenBack); }
    return;
  }
  // The owner's words that are no turn's input and Murage's reports leave the tracking as it was.
  if (row?.aside) return;
  givenBackDirectTurns.delete(threadId);
  const leaf = row?.text ? row : undefined;
  // The person's newer line keeps the reused lines still running (their run takes it as a steer or runs after them); anything else ends them all.
  const reused = leaf ? [...(reusedDirectTurns.get(threadId) ?? [])] : [];
  if (!leaf) reusedDirectTurns.delete(threadId);
  db().prepare("DELETE FROM direct_turn_inflight WHERE thread_id = ? AND turn_id NOT IN (SELECT value FROM json_each(?))").run(threadId, JSON.stringify(reused));
  if (leaf) db().prepare("INSERT OR REPLACE INTO direct_turn_inflight(thread_id, turn_id, started_at) VALUES (?, ?, ?)").run(threadId, leafId, Number(leaf.at));
}

export function setActiveLeaf(threadId: string, leafId: string | null): void {
  transaction(database => {
    const previous = (database.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id=?").get(threadId) as { active_leaf_id: string | null } | undefined)?.active_leaf_id ?? null;
    writeActiveLeaf(threadId, leafId);
    captureBranchChange(database, threadId, leafId, previous);
    if (previous !== leafId) {
      database.prepare("DELETE FROM direct_turn_inflight WHERE thread_id = ?").run(threadId);
      reusedDirectTurns.delete(threadId);
      givenBackDirectTurns.delete(threadId);
      // Until the legacy walk finishes, an empty turn ID records an explicit selection across restarts.
      if (leafId && !directTurnsWalked()) database.prepare("INSERT INTO direct_turn_inflight(thread_id, turn_id, started_at) VALUES (?, '', 0)").run(threadId);
      // A branch switch revokes the head it leaves (2.8).
      if (typeof previous === "string" && previous) commitRevoke(database, { kind: "line", threadId, messageIds: [previous], cause: "branch-switch" });
    }
  });
}

/** The words a forget leaves in place of what it removed (DESIGN-MEMRAW-1025 section 6 step 2, decision D2). */
export const FORGOTTEN_MARK = "[forgotten]";
/** FORGET A PHRASE IN THE CHAT ITSELF (DESIGN-MEMRAW-1025 section 6 step 2, D2 ruled by MAIN 2026-11-30T10:29Z): every message of
 * `threadIds` (null: every chat) whose text or stored JSON holds `phrase` exactly has it replaced by "[forgotten]", in one transaction
 * with secure_delete on, so the old words are zeroed in the freed pages. The row, its id and its seq stay: the chat still reads in order.
 * There is no chat-search index to sync (q1025-noindex removed it); the chat list's snippet is rebuilt in the same transaction. Owners: this function = q1025-memraw-forget; its callers = memcore/door.ts through
 * Store.forgetPhraseInChats. Answers the changed rows' chats; past the rows that hold the phrase, only the rows of those chats that hold an
 * action check are read (a reply's claims point into a rewritten piece of its turn, forgetInActionCheck). */
/** ONLY SAID WORDS ARE REWRITTEN (Astra r4 passes 1-3: a denylist of reference keys can never be complete; a card's title/subtitle is
 * hashed into its proposal digest, routine-requests.ts routineProposalDigest, so rewriting it made a confirmed routine refuse). The one
 * place a person's words are stored as prose is a kind "text" row: its `text` (column and JSON) and its owner view `ownerText.text`/`raw`,
 * whose `of` binds the view to the strict text and is bound again to the rewritten text (transcript-page.ts bindOwnerText), so the owner
 * still reads their own view. Every other field (cards, tools, widgets, references, ids, labels, the removal row's removedText) is kept as is:
 * a phrase left there stays, and "messages" stays in `pending`, so the answer never claims the chats are clean (DECISIONS R11). */
/** Byte spans (UTF-8) of a text that a forget replaces: memory/forget-match.ts wordSpans for the asked words, or
 *  memory/forgotten-phrases.ts forgottenPhraseSpans for a bot's forgotten list. One matcher (DESIGN-FORGETONE-1026 section 3). */
export type ForgetSpans = (text: string) => ReadonlyArray<readonly [number, number]>;
/** `literal`: the words stand in the text as it is, only not where they can be taken out. */
type LeftInText = (literal: boolean) => void;
/** Where `spansOf` matches in `text`, as UTF-16 [start, end) pairs, left to right, never overlapping, never inside an attachment tag or an
 *  earlier "[forgotten]" (a word of the mark itself is never matched again, so a retry does not grow it). */
function forgottenAt(text: string, spansOf: ForgetSpans, left?: LeftInText, newText = false, roomPayload = false): Array<[number, number]> {
  const { erase, doubt } = readForForget(text, spansOf, false, roomPayload), bytes = newText ? spansInNewText(text, spansOf) : erase;
  if (!bytes.length && !doubt.length) return [];
  const unit: number[] = []; // byte offset -> UTF-16 offset, at every code point start and at the end
  let byte = 0, index = 0;
  for (const point of text) { unit[byte] = index; byte += Buffer.byteLength(point); index += point.length; }
  unit[byte] = index;
  const kept = attachmentTagSpans(text);
  for (let i = text.indexOf(FORGOTTEN_MARK); i >= 0; i = text.indexOf(FORGOTTEN_MARK, i + FORGOTTEN_MARK.length)) kept.push([i, i + FORGOTTEN_MARK.length]);
  const unsaid = left ? doubt.filter(([start, end]) => !kept.some(([a, b]) => unit[start]! < b && unit[end]! > a)) : [];
  if (left && unsaid.length) { const raw = spansOf(text); left(unsaid.some(([start, end]) => raw.some(([a, b]) => a === start && b === end))); }
  const out: Array<[number, number]> = [];
  for (const [startByte, endByte] of bytes) {
    const start = unit[startByte], end = unit[endByte];
    if (start === undefined || end === undefined || end <= start) continue;
    if (kept.some(([a, b]) => start < b && end > a)) continue;
    const last = out[out.length - 1];
    if (last && start < last[1]) { last[1] = Math.max(last[1], end); continue; } // two phrases that share a word go as one
    out.push([start, end]);
  }
  return out;
}
/** `text` with the spans `at` replaced by "[forgotten]". */
function forgetInProse(text: string, at: ReadonlyArray<readonly [number, number]>): string {
  let out = "", from = 0;
  for (const [start, end] of at) { out += text.slice(from, start) + FORGOTTEN_MARK; from = end; }
  return from ? out + text.slice(from) : text;
}
function finishProse(text: string, masked: string, peers: MentionPeers): string {
  let line = inertMaskedLine(text, masked, peers);
  if (line === masked) return line;
  // A full-width at-sign inside an attachment path would point to a different file.
  for (const [start, end] of attachmentTagSpans(masked)) line = line.slice(0, start) + masked.slice(start, end) + line.slice(end);
  return line;
}
/** A said line with the matched words replaced. A line stored in the JSON layout of 1.0.25 and before ("Answers (JSON):" and a list of
 *  [question, answer] pairs, shared/questions.ts ANSWERS_JSON_PREFIX) is matched on its decoded words, never on the raw JSON (where a
 *  line break is a backslash and an "n" glued to the next word), and written back as the same valid JSON (MC63 H103 v4). `newText`: the
 *  line is written after the Forget (forget-match.ts spansInNewText). `roomPayload`: it is a room request's stored payload (readForForget). */
export function forgetInLine(text: string, spansOf: ForgetSpans, peers: MentionPeers = [], left?: LeftInText, newText = false, roomPayload = false): string {
  const original = answersJsonPairs(text);
  const prose = (value: string) => forgetInProse(value, forgottenAt(value, spansOf, left, newText, roomPayload));
  if (original) {
    // words that take in the JSON's own quotes or brackets cannot go without breaking the line
    if (left && readForForget(text.slice(ANSWERS_JSON_PREFIX.length), spansOf, true).doubt.length) left(false);
    const next = original.map(pair => pair.map(prose));
    if (JSON.stringify(next) === JSON.stringify(original)) return text;
    // Decoded readers see real line breaks. Routing sees the serialized line, where even an unchanged escape can become @.
    const values = next.map((pair, i) => pair.map((value, j) => finishProse(original[i]![j]!, value, peers)));
    let serialized = ANSWERS_JSON_PREFIX + JSON.stringify(values);
    // A JSON escape keeps the file name exact for the decoder without making it a routing instruction.
    if (serialized.includes("@") && serialized.includes("<attached-")) {
      for (const pair of values) for (const value of pair) for (const [start, end] of attachmentTagSpans(value)) {
        const tag = JSON.stringify(value.slice(start, end)).slice(1, -1);
        if (tag.includes("@")) serialized = serialized.replaceAll(tag, () => tag.replaceAll("@", "\\u0040"));
      }
    }
    return inertMaskedLine(text, serialized, peers);
  }
  return finishProse(text, prose(text), peers);
}
/** A question record's answer (decision/implementation.ts answerQuestionReply, a card's claim): its message and each answer's own words
 *  and labels rewritten as a said line, so an open question completed after a Forget composes its line from what is left. */
function forgetInQuestionAnswer(answer: unknown, line: (text: string) => string): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const row = answer as Record<string, unknown>, out: Record<string, unknown> = { ...row };
  if (typeof row.message === "string") out.message = line(row.message);
  if (typeof row.nextPrompt === "string") out.nextPrompt = line(row.nextPrompt);
  if (Array.isArray(row.answers)) out.answers = row.answers.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const part = item as Record<string, unknown>;
    if (typeof part.id === "string" && Array.isArray(part.selected) && part.selected.every(label => typeof label === "string")
      && (part.other === undefined || typeof part.other === "string")) {
      return { ...part, ...maskQuestionAnswer({ id: part.id, selected: part.selected, other: part.other }, line) };
    }
    return { ...part, ...(typeof part.other === "string" ? { other: line(part.other) } : {}), ...(Array.isArray(part.selected) ? { selected: part.selected.map(label => typeof label === "string" ? line(label) : label) } : {}) };
  });
  return out;
}

const answerHolds = (answer: unknown, read: (text: string) => string): boolean => JSON.stringify(forgetInQuestionAnswer(answer, read)) !== JSON.stringify(answer);

/** The queue keeps the words until a transcript line has them. Its replacements keep the same answer. A sending row still
 *  waiting for admission goes through the ordinary owner-send hold so its callback cannot put the old answer back. Returns the rows it
 *  read (the owner-sends place leaves them to this rule). */
function forgetInQuestionSends(database: DatabaseSync, line: ForgetLine, threadIds: readonly string[] | null, changed: Set<number> = new Set()): Set<number> {
  const table = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if (!table.get("owner_sends")) return new Set();
  const parents = table.get("send_actions") && table.get("send_attempts") ? `
    UNION
    SELECT linked.seq, linked.thread_id, prior.send_id FROM linked
    JOIN send_actions action ON action.thread_id=linked.thread_id AND action.replacement_send_id=linked.send_id
    JOIN send_attempts prior ON prior.thread_id=linked.thread_id AND prior.attempt_id=action.target_attempt_id` : "";
  const sends = database.prepare(`WITH RECURSIVE linked(seq, thread_id, send_id) AS (
    SELECT seq, thread_id, send_id FROM owner_sends WHERE (text<>'' OR prompt IS NOT NULL)
    ${threadIds ? "AND thread_id IN (SELECT value FROM json_each(?))" : ""}${parents}
  )
  SELECT seq, text, prompt FROM owner_sends WHERE status<>'sending' AND seq IN (
    SELECT linked.seq FROM linked WHERE EXISTS (
      SELECT 1 FROM approval_records r WHERE r.thread_id=linked.thread_id AND r.why='question'
      AND (linked.send_id='ask-'||r.chat_message_id
        OR linked.send_id=json_extract(CASE WHEN json_valid(r.evidence) THEN r.evidence END,'$.typedSend.press')
        OR linked.send_id=json_extract(CASE WHEN json_valid(r.answer) THEN r.answer END,'$.finalPress')
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.evidence) THEN r.evidence END,'$.presses') WHERE value=linked.send_id))
    ) OR EXISTS (
      SELECT 1 FROM messages m WHERE m.thread_id=linked.thread_id AND m.kind='options' AND m.id=substr(linked.send_id,5)
      AND linked.send_id='ask-'||m.id AND json_valid(m.json) AND json_extract(m.json,'$.card.sendId')=linked.send_id
    )
  )`).all(...(threadIds ? [JSON.stringify(threadIds)] : [])) as Array<{ seq: number; text: string | null; prompt: string | null }>;
  const write = database.prepare("UPDATE owner_sends SET text=?, prompt=? WHERE seq=?");
  for (const row of sends) {
    let left = false;
    const doubt = () => { left = true; };
    const text = row.text === null ? null : line(row.text, doubt);
    const prompt = row.prompt === null ? null : line(row.prompt, doubt);
    if (left || text !== row.text || prompt !== row.prompt) { write.run(text, prompt, row.seq); changed.add(row.seq); }
  }
  return new Set(sends.map(row => row.seq));
}
/** An offset into `text` moved to the same place in the rewritten prose; an offset inside a replaced span goes to the mark's
 * start (`end` false) or end (`end` true), so a span that held part of the words holds the whole mark. */
function forgottenOffset(offset: number, at: ReadonlyArray<readonly [number, number]>, end: boolean): number {
  let moved = offset;
  for (const [start, stop] of at) {
    if (start >= offset || (!end && stop > offset)) { if (start < offset) moved -= offset - start; break; }
    if (stop > offset) { moved += start + FORGOTTEN_MARK.length - offset; break; }
    moved += FORGOTTEN_MARK.length - (stop - start);
  }
  return moved;
}
/** A reply's action check after its pieces were rewritten (Opus r5 Medium; the claim's words are the reply's own words): each claim
 * whose piece (pieceId, else the reply itself) was rewritten gets its span moved and its words cut again from the rewritten piece, so
 * the sidebar's sentence and words read the rewritten text and the words are not kept in a claim. A claim of a piece not rewritten keeps
 * its span and has the words replaced in its own text. The check's state is kept: a flagged reply stays held. */
function forgetInActionCheck(message: Record<string, unknown>, threadId: string, spansOf: ForgetSpans, peers: MentionPeers, before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): Record<string, unknown> {
  const check = message.actionCheck as { claims?: unknown } | undefined;
  if (!check || typeof check !== "object" || !Array.isArray(check.claims)) return message;
  const claims = check.claims.map(item => {
    if (!item || typeof item !== "object") return item;
    const claim = item as Record<string, unknown>, piece = `${threadId}\n${typeof claim.pieceId === "string" ? claim.pieceId : String(message.id)}`;
    const old = before.get(piece), now = after.get(piece), span = claim.span;
    if (old !== undefined && now !== undefined && Array.isArray(span) && span.length === 2 && typeof span[0] === "number" && typeof span[1] === "number") {
      const at = forgottenAt(old, spansOf), moved: [number, number] = [forgottenOffset(span[0], at, false), forgottenOffset(span[1], at, true)];
      return { ...claim, span: moved, ...(typeof claim.text === "string" ? { text: now.slice(...moved) } : {}) };
    }
    return typeof claim.text === "string" ? { ...claim, text: finishProse(claim.text, forgetInProse(claim.text, forgottenAt(claim.text, spansOf)), peers) } : claim;
  });
  return { ...message, actionCheck: { ...check, claims } };
}
/** Whether a reply's action check points into one of these lines (chat and message id). */
function checksInto(message: unknown, row: { thread_id: string; id: string }, lines: ReadonlySet<string>): boolean {
  const claims = (message as { actionCheck?: { claims?: unknown } } | null)?.actionCheck?.claims;
  return Array.isArray(claims) && claims.some(claim => lines.has(`${row.thread_id}\n${typeof claim?.pieceId === "string" ? claim.pieceId : row.id}`));
}
/** The stored message with the matched words replaced in its said words only (see above); the same object when nothing said holds them. */
function forgetInSaid(message: unknown, prose: (text: string) => string): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const row = message as Record<string, unknown>;
  if (row.kind !== "text" || row.sealed === true) return message;
  const out: Record<string, unknown> = { ...row };
  if (typeof row.text === "string") out.text = prose(row.text);
  const view = row.ownerText;
  if (view && typeof view === "object" && !Array.isArray(view)) {
    const owner = view as Record<string, unknown>, next: Record<string, unknown> = { ...owner };
    if (typeof owner.text === "string") next.text = prose(owner.text);
    if (typeof owner.raw === "string") next.raw = prose(owner.raw);
    // a view bound to the old strict text is bound to the new one; a view already unbound stays unbound
    if (typeof row.text === "string" && owner.of === bindOwnerText(row.text)) next.of = bindOwnerText(out.text as string);
    out.ownerText = next;
  }
  return out;
}
/** Every kind "text" row of `threadIds` (null: every chat) is read once, with no SQL text filter (forget-match folds in JS only). A Forget
 *  never rewrites what the owner sees (Sean's locked sentence, DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1): the chat lines, card answers,
 *  question answers, summary and titles stay byte-identical. Every row the old rewrite touched (a said line holding the words, a reply
 *  whose action check points into one, a card whose answers hold them, the message of a question answer holding them) and every chat or
 *  card whose title holds them (`titles`) is recorded by id instead, in this transaction (forget-refs.ts), and every engine reader leaves
 *  them out (forgottenForEngine). Engine-bound copies are still scrubbed here: a waiting send, its prompt and fingerprint (owner-sends),
 *  a waiting question send, and a question answer's next prompt. `threads`: the chats with a new ref (their memory windows are re-cut). */
export function forgetSpansInMessages(spansOf: ForgetSpans, threadIds: readonly string[] | null, peers: MentionPeers = [], titles: readonly { kind: "chat" | "card"; threadId: string; id: string; title: string }[] = [], botId: string | null = null): { messages: number; changedMessages: boolean; threads: string[]; records: string[]; messagesLeft: boolean } {
  let messagesLeft = false;
  const line = (text: string, left?: LeftInText, roomPayload = false) => forgetInLine(text, spansOf, peers, literal => { messagesLeft = true; left?.(literal); }, false, roomPayload);
  // What a text says differs when the Forget concerns it. `found`: the words in any reading. Everything recorded below asks it, so a line in
  // doubt is kept from every engine exactly as a match is (MAIN r1731), and stays as it is for the owner. `stands`: the words can be taken out
  // or stand there literally. What can only be kept from an engine by destroying it (what was learned, project notes and cards) asks that.
  const differs = (any: boolean) => (text: string) => { let left = false; const next = line(text, literal => { left ||= any || literal; }); return left ? next + FORGOTTEN_MARK : next; };
  const found = differs(true), stands = differs(false);
  const done = transaction(database => {
    noteProjectForget(database, threadIds === null ? text => stands(text) !== text : undefined);
    // Read the three overlapping message categories in one pass so Settings Forget scans large stored JSON bodies only once.
    const isText = "json_extract(json,'$.kind')='text'";
    const hasAnswers = "json_type(json,'$.card.answers')='array'";
    const hasTool = "json_extract(json,'$.kind')='activity' AND json_type(json,'$.tool')='object'";
    const candidates = database.prepare(`SELECT rowid AS position, thread_id, id,
      CASE WHEN (${isText}) THEN text END AS text,
      (${isText}) AS isText, (${hasAnswers}) AS hasAnswers,
      CASE WHEN (${isText}) OR (${hasAnswers}) THEN json ELSE '' END AS json,
      CASE WHEN (${hasTool}) THEN json_extract(json,'$.tool') END AS tool,
      CASE WHEN (${hasTool}) THEN json_extract(json,'$.turnId') END AS turn
      FROM messages WHERE json_valid(json) AND ((${isText}) OR (${hasAnswers}) OR (${hasTool}))${threadIds ? " AND thread_id IN (SELECT value FROM json_each(?))" : ""}`)
      .all(...(threadIds ? [JSON.stringify(threadIds)] : [])) as Array<{
        position: number; thread_id: string; id: string; text: string | null; isText: number | null;
        hasAnswers: number | null; json: string; tool: string | null; turn: unknown;
      }>;
    const doubted = new Set<string>(); // the lines that hold the words where they cannot be taken out: said left, and no waiting item runs from one
    const lineOf = (row: { thread_id: string; id: string }) => `${row.thread_id}\n${row.id}`;
    const holds = (row: { text: string | null; json: string }, read: (text: string) => string) => (row.text !== null && read(row.text) !== row.text)
      || JSON.stringify(forgetInSaid(storedRowBytes(row.json), read)) !== JSON.stringify(storedRowBytes(row.json));
    const concerned = candidates.filter(row => row.isText && (holds(row, text => line(text, () => { doubted.add(lineOf(row)); })) || doubted.has(lineOf(row))));
    const certain = concerned.filter(row => !doubted.has(lineOf(row)) || holds(row, stands)); // what may lose what was made from it
    // the said text of each piece before and after, by chat and message id, for the action checks that point into it and for the waiting
    // sends of those lines (owner-sends carry); computed only, never written to the owner's rows
    const before = new Map<string, string>(), after = new Map<string, string>();
    for (const row of concerned) {
      const parsed = storedRowBytes(row.json) as { id?: unknown; text?: unknown };
      const said = forgetInSaid(parsed, line) as { text?: unknown };
      if (typeof parsed.id === "string" && typeof parsed.text === "string" && said.text !== parsed.text) { before.set(`${row.thread_id}\n${parsed.id}`, parsed.text); after.set(`${row.thread_id}\n${parsed.id}`, said.text as string); }
    }
    // a reply whose own words lack the words still holds a check into a forgotten piece of its turn: it is read too
    const seen = new Set(concerned.map(row => row.position));
    const checks = concerned.length === 0 ? [] : (database.prepare("SELECT rowid AS position, thread_id, id, text, json FROM messages WHERE thread_id IN (SELECT value FROM json_each(?)) AND json_valid(json) AND json_type(json,'$.actionCheck.claims')='array'")
      .all(JSON.stringify([...new Set(concerned.map(row => row.thread_id))])) as Array<{ position: number; thread_id: string; id: string; text: string | null; json: string }>).filter(row => !seen.has(row.position));
    markProjectDerivedStale(database, certain.map(row => row.id));
    const refs: ForgetRef[] = [];
    const learnedFrom = new Set(certain.map(row => row.id)); // the recorded messages that lose what was learned from them
    const replyTurns = new Map<string, Set<string>>();
    for (const row of [...concerned, ...checks]) {
      const parsed: unknown = storedRowBytes(row.json), rewritten = forgetInSaid(parsed, line);
      const redacted = JSON.stringify(rewritten && typeof rewritten === "object" && !Array.isArray(rewritten) ? forgetInActionCheck(rewritten as Record<string, unknown>, row.thread_id, spansOf, peers, before, after) : rewritten);
      const prose = (parsed as { kind?: unknown; sealed?: unknown } | null)?.kind === "text" && (parsed as { sealed?: unknown }).sealed !== true;
      // the words only outside said words (a key, a reference, a card) are nothing said: such a row is not recorded, as it was not rewritten
      const changed = redacted !== JSON.stringify(parsed) || (row.text !== null && prose && line(row.text) !== row.text);
      if (!changed && !(prose && (doubted.has(lineOf(row)) || checksInto(parsed, row, doubted)))) continue;
      refs.push({ kind: "message", threadId: row.thread_id, id: row.id });
      if (changed) learnedFrom.add(row.id);
      if (!learnedFrom.has(row.id)) continue;
      const { role, turnId } = parsed as { role?: unknown; turnId?: unknown };
      if (prose && role === "bot" && typeof turnId === "string" && turnId) {
        const turns = replyTurns.get(row.thread_id) ?? new Set<string>();
        turns.add(turnId);
        replyTurns.set(row.thread_id, turns);
      }
    }
    // a question card's own copy of its answers (card.answers in the message's JSON, written with the owner's line: index.ts card press,
    // decision/answer-as-send.ts): the card row is recorded when an answer holds the words; its answers stay as the owner gave them
    for (const row of candidates) {
      if (!row.hasAnswers) continue;
      const parsed = storedRowBytes(row.json) as { card: Record<string, unknown> };
      const given = { answers: parsed.card.answers };
      if (!answerHolds(given, found)) continue;
      refs.push({ kind: "message", threadId: row.thread_id, id: row.id });
      if (answerHolds(given, stands)) learnedFrom.add(row.id);
    }
    // the answers waiting in a question (open, or settled and read again) are said words too (MC63 H103 v4 rule 3): the question's message
    // is recorded; only the answer's next prompt (engine input, never shown to the owner) is scrubbed
    const records: string[] = [];
    let questionSends: ReadonlySet<number> = new Set();
    // G1 (fenceg1 row 22): the question rows this Forget rewrote; the owner-sends place holds them as it holds any other send
    const questionChanged = new Set<number>();
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='approval_records'").get()) {
      questionSends = forgetInQuestionSends(database, line, threadIds, questionChanged);
      const answered = database.prepare(`SELECT id, thread_id, chat_message_id, answer FROM approval_records WHERE why='question' AND json_valid(answer)${threadIds ? " AND thread_id IN (SELECT value FROM json_each(?))" : ""}`)
        .all(...(threadIds ? [JSON.stringify(threadIds)] : [])) as Array<{ id: string; thread_id: string; chat_message_id: string | null; answer: string }>;
      const rewrite = database.prepare("UPDATE approval_records SET answer=? WHERE id=?");
      for (const row of answered) {
        const answer = storedRecordAnswer(row);
        if (!answerHolds(answer, found)) continue;
        if (row.chat_message_id) {
          refs.push({ kind: "message", threadId: row.thread_id, id: row.chat_message_id });
          if (answerHolds(answer, stands)) learnedFrom.add(row.chat_message_id);
        }
        const held = answer as { nextPrompt?: unknown } | null;
        if (held && typeof held === "object" && typeof held.nextPrompt === "string" && found(held.nextPrompt) !== held.nextPrompt) {
          rewrite.run(JSON.stringify({ ...held, nextPrompt: forgetInLine(held.nextPrompt, spansOf, peers, undefined, true) }), row.id);
          records.push(row.id);
        }
      }
    }
    // a tool row whose words hold them (its name, summary, spoken line, steps, error details, done-when or the file of a step not carried out; an engine reader such as the
    // feedback classifier reads them as the turn's actions, feedback.ts turnFromMessage, and memory capture keeps a failed tool's error
    // details, memory/capture.ts): recorded by id, never rewritten
    const recordedTools: RecordedTool[] = [];
    for (const row of candidates) {
      if (row.tool === null) continue;
      const tool = JSON.parse(row.tool) as Record<string, unknown>;
      const said = [tool.name, tool.summary, tool.spoken, tool.errorDetails, tool.doneWhen, tool.notRunFile, ...(Array.isArray(tool.steps) ? tool.steps : [])].filter((text): text is string => typeof text === "string");
      if (!said.some(text => found(text) !== text)) continue;
      refs.push({ kind: "message", threadId: row.thread_id, id: row.id });
      if (!said.some(text => stands(text) !== text)) continue;
      learnedFrom.add(row.id);
      if (typeof row.turn === "string" && row.turn) recordedTools.push({ threadId: row.thread_id, turnId: row.turn });
      if (typeof tool.name === "string" && stands(tool.name) !== tool.name) recordedTools.push({ threadId: row.thread_id, legacyLabel: tool.name });
    }
    const at = Date.now(), messageRefs = refs.length;
    const changedMessages = recordForgetRefs(database, refs, at) > 0 || records.length > 0 || questionChanged.size > 0;
    // the chats and cards whose title holds the words (the chat-names place's MATCH, ADDENDUM 4 item 2): recorded, never renamed
    for (const named of titles) if ((threadIds === null || threadIds.includes(named.threadId)) && found(named.title) !== named.title) refs.push({ kind: named.kind, threadId: named.threadId, id: named.id });
    recordForgetRefs(database, refs.slice(messageRefs), at);
    // R22-1 (MAIN-RULING :35718): what was learned from a recorded line goes in this same transaction, so it is done (and survives a stop)
    // before the Forget answers; the learning tables live in this database (memory/evolution-forgetting.ts purgeRecordedLearning)
    purgeRecordedLearning(database, [...learnedFrom], recordedTools,
      (threadId, id) => replyTurns.get(threadId)?.has(storedMessage(threadId, id)?.turnId ?? "") === true);
    const threads = new Set(refs.map(ref => ref.threadId));
    // the other places beside the lines (memory/forget-words-places.ts), in this transaction with the same `line`: a line waiting in
    // owner_sends, its prompt and its fingerprint (DESIGN-liveforget.md place 2)
    for (const place of WORDS_FORGET_PLACES) if (place.scope === "messages-db" && place.carry) place.carry(database, line, threadIds, { lines: after, doubted, questionSends, questionChanged, spansOf, botId });
    return { messages: new Set(refs.filter(ref => ref.kind === "message").map(ref => `${ref.threadId}\n${ref.id}`)).size, changedMessages, threads: [...threads], records, messagesLeft };
  });
  // 1.0.26 capture: every window of a chat the forget named goes (secure-delete + truncate), then is re-cut through the read filter; after the
  // outermost messages.db COMMIT, so the win_fts rewrite never runs under its write lock (r158 (b))
  afterCommit(() => chatWindowsPurged(done.threads));
  return done;
}
/** The asked words (memory/forget-match.ts: whole word, folded) in the chats of `threadIds`. */
export const forgetWordsInMessages = (words: readonly string[], threadIds: readonly string[] | null, peers: MentionPeers, titles: Parameters<typeof forgetSpansInMessages>[3] = [], botId: string | null = null) => forgetSpansInMessages(text => wordSpans(text, words), threadIds, peers, titles, botId);

export function deleteThread(threadId: string): void {
  transaction(database => {
    // deleting the conversation is one revoke of the whole thread (its lineage rows stay: the marker walks out of them). The capture
    // commits it (capture.ts captureThreadDeletion), whatever memory captured; a second commit here doubled every deletion's mark walk.
    captureThreadDeletion(database,threadId);
    // the durable proof that the OWNER deleted this conversation, committed with its rows (owner-deletions.ts)
    recordOwnerDeletion(database, threadId);
    database.prepare("DELETE FROM messages WHERE thread_id=?").run(threadId);
    // the Forget refs naming this chat, its lines and cards leave only with it (forget-refs.ts)
    dropForgetRefs(database, threadId);
    lowerSweepMarks(database);
    setupFactsCache(database).forget(threadId);
    deleteFolderTrustActivity(database, threadId);
    database.prepare("DELETE FROM thread_state WHERE thread_id=?").run(threadId);
    database.prepare("DELETE FROM open_card WHERE thread_id=?").run(threadId);
    database.prepare("DELETE FROM browser_check_pending WHERE thread_id=?").run(threadId);
    database.prepare("DELETE FROM keyed_card WHERE thread_id=?").run(threadId);
    // L5H lifecycle: an app-origin thread's origin row and turn rows leave only with the thread itself (a deleted thread runs no turn)
    if (database.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='app_origin_threads'").get()) {
      database.prepare("DELETE FROM app_event_turns WHERE thread_id=?").run(threadId);
      database.prepare("DELETE FROM app_origin_threads WHERE thread_id=?").run(threadId);
    }
    database.prepare("DELETE FROM turn_first WHERE thread_id=?").run(threadId);
    forgetThread(database, threadId);
    database.prepare("DELETE FROM message_image WHERE thread_id=?").run(threadId);
    database.prepare("DELETE FROM attachment_name WHERE thread_id=?").run(threadId);
    // the owner's sends for this conversation go with it (the words of a waiting or unconfirmed one live there)
    initializeOwnerSends(database);
    database.prepare("DELETE FROM owner_sends WHERE thread_id=?").run(threadId);
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='approval_records' AND type='table'").get()) {
      database.prepare(`UPDATE approval_records SET answer=json_remove(answer,'$.nextPrompt')
        WHERE thread_id=? AND why='question' AND json_valid(answer) AND json_type(answer,'$.nextPrompt') IS NOT NULL`).run(threadId);
    }
    database.prepare("DELETE FROM turn_cleanup_owed WHERE thread_id=? AND kind='publication' AND status='owner_stop'").run(threadId);
    // ...with their spoken-reply prompt markers (D24-SPEECH-RETENTION design r5.1 P)
    deleteSpeechSendMarkers(database, threadId, "thread");
    // ...and so do the words of its room requests (a request closed later must not make a chip for a conversation that is gone)
    scrubOwnerSendsOfThread(database, threadId);
    bumpMessagesVersion();
    noteThreadChanged(threadId);
  });
  // 1.0.26 capture: the chat's windows go with it (memcore/chat-windows.ts), after the outermost messages.db COMMIT (a store delete wraps this
  // one in its own transaction), so the win_fts rewrite never runs under its write lock (r158 (b))
  afterCommit(() => { dropStepDetails(threadId); chatWindowsPurged([threadId]); });
  // H104 (1) M4: the chat's memory server name goes with it
  forgetFuigoMemoryAlias(threadId);
  forgetFuigoRoutedHome(threadId);
  closeThreadTurns(threadId);
}

export interface SearchHit {
  cursor?: string;
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  /** the matched text, trimmed to a window around the first hit */
  snippet: string;
  /** where the match sits inside `snippet`, for highlighting */
  matchStart: number;
  matchLength: number;
  /** room messages: which member said it */
  from?: string;
}

/** Case-insensitive substring search over text messages, newest first.
 * There is no index (1.0.25, search-removal.ts): every query walks a bounded
 * newest-first window of rows with the same LIKE the search has always used,
 * and says partial with a cursor when rows are left.
 *
 * LIKE is ASCII-case-insensitive on both sides, so the old `lower(text)` is
 * redundant (it was ASCII-only too) and is gone. Only the final page of rows
 * is read through json_extract.
 *
 * @param threads the only threads that may be searched — one id, or a set.
 *   Absent means no restriction. An **empty array means nothing is visible
 *   and returns no rows**, never "no restriction": that is the direction
 *   this argument would otherwise fail in, and it is the direction that
 *   leaks.
 *
 *   The set is bound as a single JSON parameter and unpacked by `json_each`
 *   rather than expanded into `IN (?, ?, …)`. A workspace can hold 100 bots
 *   (`MAX_WORKSPACE_BOTS`) each with any number of task threads, so the
 *   placeholder count is unbounded and would eventually meet SQLite's
 *   variable ceiling — as a runtime throw, on a big workspace, in the one
 *   path whose job is to not leak. One parameter has no ceiling to meet.
 *
 *   Scoping happens **inside** the SQL so `LIMIT` counts rows the caller can
 *   actually see. A post-filter applied to the rows this returns would cut a
 *   full page down to a short one, and can return zero while matches exist. */
/** The most rows one search request looks at. Never a full-table LIKE on the loop. */
export const SHORT_QUERY_WINDOW = 4000;
/** The page size the grouped chat search asks for (it was the trigram cap; the window above bounds the work). */
export const TRIGRAM_CANDIDATE_CAP = 2000;
/** Candidates verified per statement. */
export const SEARCH_CHUNK = 200;
export const WINDOW_CHUNK = 500;
/** A thread scope of at most this many threads is walked thread by thread through the (kind, thread_id, at) index, so the window counts
 * in-scope rows only and one chunk reads at most WINDOW_CHUNK index entries per thread and kind. A wider scope (a companion that can see most of
 * the workspace) walks the newest rows of the whole table through the at index and applies the scope in the verify: one chunk is then
 * WINDOW_CHUNK index entries whatever the scope, and the window counts rows looked at, in scope or not (the answer says partial when rows are left). */
export const SCOPED_WINDOW_THREADS = 8;

/** The reader a non-owner search answers: no bot of the roster (so no partition of one), read through the door as a bot reads, under no
 * turn audience (content checks only). */
const SEARCH_READER: Viewer = Object.freeze({ kind: "bot", botId: "\u0000search" });

/** The door's verdict on one chunk of matching rows for a non-owner search: only the rows it shows as stored. Fail closed: a row whose JSON
 * does not parse, or a chunk the door throws on, gives no hit. */
function searchDoor(handle: DatabaseSync, rows: ReadonlyArray<SearchRow & { json?: string }>): SearchRow[] {
  const held: Array<{ threadId: string; row: Message }> = [];
  const kept: SearchRow[] = [];
  for (const { json, ...row } of rows) {
    let stored: unknown;
    try { stored = rowToMessage({ json: String(json) }); } catch { continue; }       // the one decoder of a stored row (transcript-seq.ts)
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) continue;
    held.push({ threadId: row.thread_id, row: { ...(stored as Message), id: row.id, role: row.role as Message["role"], kind: row.kind as Message["kind"], text: row.text ?? undefined } });
    kept.push(row);
  }
  if (!held.length) return [];
  let shown: boolean[];
  try { shown = rowsShown(handle, SEARCH_READER, held); } catch { return []; }
  return kept.filter((_, index) => shown[index] === true);
}

interface SearchRow {
  thread_id: string;
  id: string;
  at: number;
  role: string;
  kind: string;
  text: string | null;
  tool_name: string | null;
  from_name: string | null;
  rid?: number;
}

/** Who reads the answer. The owner is shown every row of their own transcripts, the ones withheld from bots included (Message.withheldFromBots:
 * the owner still sees those). Every other reader (a script or agent through the local MCP server, a door that did not prove the owner) is never
 * shown a row the owner withheld from bots, and that is the default. */
export interface SearchAudience {
  owner?: boolean;
  /** Applied before LIMIT so hidden rows never consume a hit. */
  rendered?: (threadId: string, message: Message) => boolean;
  /** "door": the caller applies the reader door's own verdict to every row, so the withheld-from-bots clause is dropped here and only text rows are
   * candidates. */
  judge?: "door";
  /** All chats and the bot chat pop-up (CHATS-FINDABILITY-DESIGN 3.5): a line the owner forgot is never a hit there, the owner included. A
   * forgotten line is one stamped `withheldFromBots: "forgotten"`, or one whose message source has any tombstone or is deleted. Checked inside the verify, so LIMIT counts rows this view may show.
   * Every other caller leaves it unset and is answered as before. */
  excludeForgotten?: boolean;
  /** MAIN-RULING 2026-12-17T15:39:49Z H2 (Sean 12-09: owner chat verbatim; masking only where text leaves the owner): true for a thread
   * whose reader is the owner alone (index.ts ownerOnlyTranscript, the gate of the owner's own transcript read). A text row there is
   * matched and cut on the owner's view as written (transcript-page.ts ownerTextOf) instead of the stored strict text; every other
   * thread and every other caller reads the strict text as before. */
  ownerView?: (threadId: string) => boolean;
}

export function searchMessages(
  query: string,
  limit = 40,
  threads?: string | readonly string[],
  audience: SearchAudience = {},
): SearchHit[] {
  return searchMessagesWithMeta(query, limit, threads, audience).hits;
}

/** As searchMessages, plus whether the answer is partial. `partial` is true exactly when the search knows of matches beyond the page it returns,
 * or stopped before it had examined every candidate in scope (a window or a cap was reached with rows left over). It is false only when every
 * candidate in scope was examined and every match is in the page. */
export function searchMessagesWithMeta(
  query: string,
  limit = 40,
  threads?: string | readonly string[],
  audience: SearchAudience = {},
  before?: number,
  beforeRowid?: number,
  groupedWalk?: { budget: number; walked: number; position?: { at: number; rowid: number } },
): { hits: SearchHit[]; partial: boolean; position?: RowPosition } {
  let partial = false;
  /** The last row the window looked at when it stopped with rows left: every newer row was examined, so a caller continues from here
   * even when the window held no hit (MAIN-RULING n4:12699 H1). */
  let position: RowPosition | undefined;
  const needle = query.trim().toLowerCase();
  if (!needle) return { hits: [], partial };
  const threadIds = typeof threads === "string" ? [threads] : threads;
  if (threadIds && threadIds.length === 0) return { hits: [], partial };
  // escape LIKE wildcards so a literal % or _ in the query stays literal
  const pattern = `%${needle.replace(/([\\%_])/g, "\\$1")}%`;
  // text messages by their text; activity chips by the tool name — "which
  // bot ran that migration" is a tool-name question. The chip's name lives
  // in the row's json; a JSON1 extract keeps this one query.
  const scope = threadIds ? "m.thread_id IN (SELECT value FROM json_each(?)) AND " : "";
  // Not the owner: a row withheld from bots (true or "forgotten") is not a hit. Checked inside the verify so LIMIT counts rows this reader
  // may get, and after the LIKE so only a matching row's JSON is read. A "checking" left on disk is no note (never a stored verdict).
  // Not the owner: a Murage-voice row is never a hit either (the reader door, bot-read.ts: a bot never reads Murage's own words).
  const withheld = audience.owner || audience.judge === "door" ? "" : ` AND COALESCE(NULLIF(json_extract(m.json, '$.withheldFromBots'), 'checking'), 0) = 0 AND NOT ${murageVoiceSql("m")}`;
  // The forgotten-line exclusion (SearchAudience.excludeForgotten): after the LIKE, so only a matching row's JSON and its source are probed
  // (one primary-key probe of memory_sources, one range seek of memory_tombstones' target index per verified row).
  const forgotten = audience.excludeForgotten || (!audience.owner && audience.judge !== "door")
    ? " AND COALESCE(json_extract(m.json, '$.withheldFromBots'), '') IS NOT 'forgotten'" +
      // any source tombstone ends the line here, whatever its reason (as replay-lineage.ts treats it): at worst an older line is shown
      " AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type = 'source' AND t.target_id = 'message:' || m.thread_id || ':' || m.id)" +
      " AND NOT EXISTS (SELECT 1 FROM memory_sources s WHERE s.id = 'message:' || m.thread_id || ':' || m.id AND s.state = 'deleted')"
    : "";
  const doorOnly = audience.judge === "door";
  const verify = doorOnly
    ? "(m.kind = 'text' AND m.text IS NOT NULL AND m.text LIKE ? ESCAPE '\\')"
    : "((m.kind = 'text' AND m.text IS NOT NULL AND m.text LIKE ? ESCAPE '\\') " +
      "OR (m.kind = 'activity' AND json_extract(m.json, '$.tool.name') LIKE ? ESCAPE '\\')" +
      // H2: a row with an owner view is a candidate on that view too; ownerHaystack below keeps it only for the owner's own threads
      (audience.ownerView ? " OR (m.kind = 'text' AND json_extract(m.json, '$.ownerMasked') = 1 AND (json_extract(m.json, '$.ownerText.raw') LIKE ? ESCAPE '\\' OR json_extract(m.json, '$.ownerText.text') LIKE ? ESCAPE '\\'))" : "") + ")";
  const verifyParams = (): string[] => (doorOnly ? [pattern] : audience.ownerView ? [pattern, pattern, pattern, pattern] : [pattern, pattern]);
  /** What a text row is matched and cut on: the owner's view as written on a thread only the owner reads, else the strict text. */
  const ownerHaystack = (row: SearchRow & { seq?: number | null; json?: string }): string | null => {
    if (row.kind !== "text" || !audience.ownerView || !row.json || !audience.ownerView(row.thread_id)) return row.text;
    try { return ownerTextOf(rowToMessage({ seq: row.seq ?? null, json: row.json })) ?? row.text; } catch { return row.text; }
  };
  // `before` is a walk start and a final filter. A numeric cutoff excludes its timestamp; a page cursor also carries the rowid for ties.
  const beforeSql = before === undefined ? "" : beforeRowid === undefined ? " AND m.at < ?" : " AND (m.at < ? OR (m.at = ? AND m.rowid < ?))";
  const beforeParams: number[] = before === undefined ? [] : beforeRowid === undefined ? [before] : [before, before, beforeRowid];
  const handle = db();
  const scopeParams = threadIds ? [JSON.stringify([...threadIds])] : [];
  // Each chunk of candidate rowids is its own statement: the loop is held for at most one chunk, and the search stops as soon as it holds one
  // verified hit more than the page (so it knows whether more exist), so its cost follows limit / hit-rate, never the size of the history.
  //
  // CROSS JOIN pins the join order: the chunk's rowids first, one primary-key probe each. Written as `m.rowid IN (json_each)` the planner chose
  // the kind index instead and walked EVERY text and activity row of the table for every chunk (103,000 rows per chunk on the owner's data:
  // a 2-character query took 1.4 s and held the loop; rc9 data test). The page is sorted once by page(), so no ORDER BY here.
  //
  // Not the owner: every matching row then passes the reader door (bot-read.ts, the same judgment a bot's transcript gets: lineage denials,
  // copy and hand-off ancestry, the row check) before any snippet is cut from it, one door operation per chunk. A row the door does not show
  // as stored is not a hit, and a chunk the door cannot judge yields none (fail closed).
  const verifyChunk = (ids: number[]): SearchRow[] => {
    if (ids.length === 0) return [];
    const rows = handle.prepare(
      "SELECT m.thread_id, m.id, m.at, m.role, m.kind, m.text, json_extract(m.json, '$.tool.name') AS tool_name, json_extract(m.json, '$.from.name') AS from_name, m.rowid AS rid" +
      `${audience.owner && !audience.rendered && !audience.ownerView ? "" : ", m.seq AS seq, m.json AS json"} FROM json_each(?) c CROSS JOIN messages m ON m.rowid = c.value WHERE ${scope}${verify}${withheld}${forgotten}${beforeSql}`,
    ).all(JSON.stringify(ids), ...scopeParams, ...verifyParams(), ...beforeParams) as unknown as Array<SearchRow & { seq?: number | null; json?: string }>;
    // a `judge: "door"` caller (thread recall) runs the same door over every hit itself, so it can count what it holds back (checking,
    // could not be judged, partial); judged here too, those rows would vanish uncounted
    // H2: each text row's haystack is fixed here, so LIMIT counts only rows whose shown text holds the query
    for (const row of rows) if (row.kind === "text") row.text = ownerHaystack(row);
    const matched = audience.ownerView ? rows.filter(row => row.kind !== "text" || (row.text ?? "").toLowerCase().includes(needle)) : rows;
    const visible = audience.rendered ? matched.filter(row => audience.rendered!(row.thread_id, { ...rowToMessage({ seq: row.seq, json: row.json! }), id: row.id, at: row.at, kind: row.kind } as Message)) : matched;
    if (audience.owner || doorOnly) return visible;
    return searchDoor(handle, visible);
  };
  const verified: SearchRow[] = [];
  /** One more than the page: holding it proves matches exist beyond what is returned. */
  const enough = () => verified.length > limit;
  /** Newest hits first, one page. Chunks arrive newest-first, so a later chunk only fills the page when earlier ones could not. */
  const page = (): SearchRow[] => verified.sort((x, y) => y.at - x.at || (y.rid ?? 0) - (x.rid ?? 0)).slice(0, limit);
  const perThread = threadIds && threadIds.length <= SCOPED_WINDOW_THREADS ? [...threadIds] : null;
  if (groupedWalk) {
    const budget = Math.max(1, Math.min(GROUPED_THREAD_ROWS, groupedWalk.budget));
    const size = Math.min(SEARCH_CHUNK, budget);
    const walk = mergeNewestFirst(["text", "activity"].map(kind =>
      newestFirst(handle, "messages m", "m.kind = ? AND m.thread_id = ? AND ", [kind, threadIds![0]!], size, before, beforeRowid)));
    while (groupedWalk.walked < budget) {
      const got = walk.take(Math.min(size, budget - groupedWalk.walked));
      groupedWalk.walked += got.length;
      if (got.length) groupedWalk.position = got[got.length - 1];
      verified.push(...verifyChunk(got.map(row => row.rowid)));
      if (verified.length || !got.length || groupedWalk.walked === budget) { partial = walk.more(); break; }
    }
  } else walkWindow(perThread);
  if (enough()) partial = true;

  /** Every query: newest-first chunks from a bounded window, never a scan of the whole table on the event loop. Stopping with one hit over the page is exact (the order is total).
   * Running out of rows first is a complete answer; reaching the window with rows left over is partial. A scope of a few threads walks each
   * thread's text and activity rows through the (kind, thread_id, at) index; any other search walks the whole table's newest rows through the at
   * index and the verify's probes check the scope (the window then counts rows looked at, in scope or not). */
  function walkWindow(threadsToWalk: string[] | null): void {
    const next = threadsToWalk
      ? mergeNewestFirst(threadsToWalk.flatMap((threadId) => (doorOnly ? ["text"] : ["text", "activity"]).map((kind) =>
          newestFirst(handle, "messages m", "m.kind = ? AND m.thread_id = ? AND ", [kind, threadId], WINDOW_CHUNK, before, beforeRowid))))
      : mergeNewestFirst([newestFirst(handle, "messages m INDEXED BY messages_at", "", [], WINDOW_CHUNK, before, beforeRowid)]);
    let looked = 0;
    for (;;) {
      const got = next.take(WINDOW_CHUNK);
      verified.push(...verifyChunk(got.map((row) => row.rowid)));
      looked += got.length;
      if (enough()) return;
      // A short chunk means every row the walk could reach has been looked at: the answer is complete, however small (a new install).
      if (got.length < WINDOW_CHUNK) return;
      if (looked >= SHORT_QUERY_WINDOW) { partial = next.more(); if (partial && got.length) position = { at: got[got.length - 1]!.at, rowid: got[got.length - 1]!.rowid }; return; }
    }
  }
  const rows = page();
  const hits = rows.map((row) => {
    const haystack = row.kind === "activity" ? (row.tool_name ?? "") : (row.text ?? "");
    const hitAt = Math.max(0, haystack.toLowerCase().indexOf(needle));
    // Never between the two halves of an emoji.
    const whole = (at: number, step: 1 | -1) => /[\uD800-\uDBFF]/.test(haystack[at - 1] ?? "") && /[\uDC00-\uDFFF]/.test(haystack[at] ?? "") ? at + step : at;
    const start = whole(Math.max(0, hitAt - 60), -1);
    const end = whole(Math.min(haystack.length, hitAt + needle.length + 90), 1);
    const head = start > 0 ? "…" : "";
    const body = haystack.slice(start, end).replace(/\s+/g, " ").trim();
    const snippet = head + body + (end < haystack.length ? "…" : "");
    // whitespace folding can shift the offset; find the match again inside
    const folded = needle.replace(/\s+/g, " ");
    const matchStart = snippet.toLowerCase().indexOf(folded);
    return {
      cursor: `${row.at}:${row.rid}`,
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      kind: row.kind,
      snippet,
      matchStart: matchStart < 0 ? head.length : matchStart,
      // A defensive fallback must not mark arbitrary snippet text as the hit.
      matchLength: matchStart < 0 ? 0 : folded.length,
      ...(row.from_name ? { from: row.from_name } : {}),
    };
  });
  return position ? { hits, partial, position } : { hits, partial };
}

interface RowPosition { rowid: number; at: number }
const newerFirst = (x: RowPosition, y: RowPosition) => y.at - x.at || y.rowid - x.rowid;

/** One stream of message rows newest first, (at DESC, rowid DESC), read through an index in the index's own order, so no statement sorts.
 *
 * An index on `at` (or on `kind, thread_id, at`) holds equal timestamps in rowid order, ascending. `ORDER BY at DESC, rowid DESC` therefore made
 * SQLite sort each run of equal timestamps it met (USE TEMP B-TREE FOR LAST TERM OF ORDER BY): 100,000 rows with one timestamp were read and
 * sorted for a window of 500. Here every statement has one order key the index gives:
 *  - `at < ? ORDER BY at DESC LIMIT n` reads the next n rows of the index. Rows of the last timestamp in a full chunk may be cut off, so they are
 *    set aside; the earlier timestamps are whole and are sorted (at most n rows) in memory;
 *  - `at = ? AND rowid < ? ORDER BY rowid DESC LIMIT n` then walks that one timestamp's rows, n at a time, backwards through the same index.
 * Each statement reads at most n index entries, so a walk's cost follows the rows it hands out, whatever the timestamps. `from` names the table
 * (and any INDEXED BY); `prefix` is the equality prefix of the index ("m.kind = ? AND m.thread_id = ? AND ", or ""). */
function newestFirst(handle: DatabaseSync, from: string, prefix: string, prefixParams: readonly SQLInputValue[], size = WINDOW_CHUNK, below?: number, belowRowid?: number): () => RowPosition[] {
  const older = handle.prepare(`SELECT m.rowid AS rowid, m.at AS at FROM ${from} WHERE ${prefix}m.at < ? ORDER BY m.at DESC LIMIT ?`);
  const tied = handle.prepare(`SELECT m.rowid AS rowid, m.at AS at FROM ${from} WHERE ${prefix}m.at = ? AND m.rowid < ? ORDER BY m.rowid DESC LIMIT ?`);
  let at = below ?? Number.MAX_SAFE_INTEGER, tieBelow: number | null = belowRowid ?? null, done = false;
  return () => {
    while (!done) {
      if (tieBelow !== null) {
        const got = tied.all(...prefixParams, at, tieBelow, size) as unknown as RowPosition[];
        // a short read ends this timestamp; the next statement reads below it
        tieBelow = got.length < size ? null : got[got.length - 1]!.rowid;
        if (got.length > 0) return got;
        continue;
      }
      const got = older.all(...prefixParams, at, size) as unknown as RowPosition[];
      if (got.length < size) { done = true; return got.sort(newerFirst); }
      const last = got[got.length - 1]!.at;
      const whole = got.filter((row) => row.at > last);
      at = last; tieBelow = Number.MAX_SAFE_INTEGER;
      if (whole.length > 0) return whole.sort(newerFirst);
    }
    return [];
  };
}

/** Several newest-first streams merged into one, read lazily: `take(n)` hands out the next n rows overall (fewer only when every stream has run
 * out), and `more()` says whether any row is left. */
function mergeNewestFirst(streams: Array<() => RowPosition[]>): { take: (n: number) => RowPosition[]; more: () => boolean } {
  const held: RowPosition[][] = streams.map(() => []);
  const at: number[] = streams.map(() => 0);
  const over: boolean[] = streams.map(() => false);
  const head = (i: number): RowPosition | undefined => {
    if (at[i]! >= held[i]!.length && !over[i]) {
      held[i] = streams[i]!(); at[i] = 0;
      if (held[i]!.length === 0) over[i] = true;
    }
    return held[i]![at[i]!];
  };
  return {
    take(n) {
      const out: RowPosition[] = [];
      while (out.length < n) {
        let best = -1;
        for (let i = 0; i < streams.length; i++) {
          const row = head(i);
          if (row && (best < 0 || newerFirst(row, held[best]![at[best]!]!) < 0)) best = i;
        }
        if (best < 0) break;
        out.push(held[best]![at[best]!]!);
        at[best]!++;
      }
      return out;
    },
    more: () => streams.some((_, i) => head(i) !== undefined),
  };
}

/** Test/shutdown hook — closes the handle so a wiped DATA_DIR starts clean. */
export function closeMessageDb(): void {
  closeDatabase();
}

/** Shutdown only: closes the handle and keeps it closed (a later database() refuses instead of reopening the file). */
export function closeMessageDbForShutdown(): void {
  closeDatabaseForShutdown();
}

/** Every thread whose messages mention this stored attachment name (a bare
 * generated filename such as `<uuid>.png`). A bare name carries no LIKE
 * wildcards, and anything else matches nothing. Used to decide whether a
 * paired phone may be shown an image (attachment-access.ts).
 * `remote` is the paired phone's or the browser door's request: its work must not grow with history, so a name that is not
 * `<uuid>.<ext>` (no build stores one: attachments.ts uploadId is a UUID) answers [] at once instead of reading every message.
 * The desktop's own callers (an upload retry) keep the full read for such a name. */
export function threadsReferencingAttachment(name: string, opts: { remote?: boolean } = {}): string[] {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|jpeg|gif|webp)$/.test(name)) return [];
  if (opts.remote && !STORED_ATTACHMENT_NAME.test(name)) return [];
  // LIKE narrows the rows; the shared reference definition decides (a name that only
  // appears inside a longer filename-shaped token is not a reference, for adoption or here).
  const rows = (indexedAttachmentRows(name, opts.remote === true) ?? db().prepare("SELECT thread_id, seq, json FROM messages WHERE json LIKE ?").iterate(`%${name}%`)) as Iterable<{ thread_id: string; json: string }>;
  const threads = new Set<string>();
  for (const row of rows) if (!threads.has(row.thread_id) && messageJsonReferences(row.json, name)) threads.add(row.thread_id);
  return [...threads];
}

/** The rows that may reference a stored `<uuid>.<ext>` name, read through the attachment-name index (trackAttachmentNames) instead of
 * every message: each phone image GET asks this three times. The indexer holds a reference under the prefix `<uuid>.` (whatever letters or
 * digits follow it), except where its match for an earlier `<other uuid>.` took the first characters of this uuid as its extension: right
 * after that dot, or after a picture extension there (`<a>.<uuid>.png`, `<a>.png<uuid>.png`). Those are 42-character names with one of six
 * extensions, found in tailPointers. Null (the caller reads every row) for a name of another shape, which the index does not hold, and
 * until the index backfill has reached every row (a remote caller then reads what the index holds, never every row). */
function indexedAttachmentRows(name: string, remote: boolean): Array<{ thread_id: string; json: string }> | null {
  const key = name.toLowerCase();
  if (!STORED_ATTACHMENT_NAME.test(key)) return null;
  const database = db();
  // Until the backfill has reached every row a remote request answers from what the index holds (every row written since the table existed, and
  // the rows the pass has covered) and misses a picture only an older, uncovered row names: a request's work never grows with history, and a
  // miss only hides a picture for the minutes the one-time pass takes. The desktop's callers read every row instead.
  const complete = Boolean(readIndexState(database, "attachment_name").done);
  if (!complete) { tailPointers = null; if (!remote) return null; }
  // '/' is the character after '.', so the range is exactly the names that start with `<uuid>.`
  const pointers = database.prepare("SELECT thread_id, id FROM attachment_name WHERE name >= ? AND name < ?").all(key.slice(0, 37), `${key.slice(0, 36)}/`) as AttachmentPointer[];
  if (complete) {
    const tails = tailPointersOf(database);
    const two = key.slice(0, 2), one = key.slice(0, 1);
    for (const tail of [key.slice(0, 5), `png${two}`, `jpg${two}`, `gif${two}`, `jpeg${one}`, `webp${one}`]) pointers.push(...tails.get(tail) ?? []);
  }
  const row = database.prepare("SELECT thread_id, json FROM messages WHERE thread_id = ? AND id = ?");
  const seen = new Set<string>();
  return pointers.flatMap(p => {
    const at = `${p.thread_id}\n${p.id}`;
    if (seen.has(at)) return [];
    seen.add(at);
    const found = row.get(p.thread_id, p.id) as { thread_id: string; json: string } | undefined;
    return found ? [found] : [];
  });
}
const STORED_ATTACHMENT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\./i;
type AttachmentPointer = { thread_id: string; id: string };
/** The attachment-name pointers whose name is 42 characters (`<uuid>.` and a 5-character extension), by extension: read once per open
 * database (they are rare: a picture name is 40 or 41), then kept by trackAttachmentNames. A pointer whose row is gone is skipped by its reader. */
let tailPointers: { generation: number; byTail: Map<string, AttachmentPointer[]> } | null = null;
function tailPointersOf(database: DatabaseSync): Map<string, AttachmentPointer[]> {
  if (tailPointers?.generation !== databaseGeneration()) {
    const byTail = new Map<string, AttachmentPointer[]>();
    for (const row of database.prepare("SELECT name, thread_id, id FROM attachment_name WHERE length(name) = 42").iterate() as Iterable<AttachmentPointer & { name: string }>) {
      addTailPointer(byTail, row.name, row);
    }
    tailPointers = { generation: databaseGeneration(), byTail };
  }
  return tailPointers.byTail;
}
function addTailPointer(byTail: Map<string, AttachmentPointer[]>, name: string, pointer: AttachmentPointer): void {
  const tail = name.slice(37);
  const list = byTail.get(tail);
  if (list) { if (!list.some(p => p.thread_id === pointer.thread_id && p.id === pointer.id)) list.push({ thread_id: pointer.thread_id, id: pointer.id }); } else byTail.set(tail, [{ thread_id: pointer.thread_id, id: pointer.id }]);
}

/** The stored message with this id, if one exists (a redelivered provider event finds the copy it already wrote). */
export function storedMessage(threadId: string, id: string): Message | null {
  const row = db().prepare("SELECT seq, json FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { seq: number | null; json?: string } | undefined;
  if (!row?.json) return null;
  try { return rowToMessage({ seq: row.seq, json: row.json }); } catch { return null; }
}

export const GROUPED_THREAD_ROWS = 4_000;
export const GROUPED_WALK_ROWS = 20_000;
export const groupedSearchWork = { rows: 0 };
/** A bounded continuation walk sharing search's exact verification predicates. */
export function newestVisibleHit(query: string, thread: string, budget: number, before?: { at: number; rowid: number }, rendered?: SearchAudience["rendered"], ownerView?: SearchAudience["ownerView"]) {
  const walk = { budget, walked: 0, position: before };
  const result = searchMessagesWithMeta(query, SEARCH_CHUNK, [thread], { owner: true, excludeForgotten: true, rendered, ownerView }, before?.at, before?.rowid, walk);
  groupedSearchWork.rows += walk.walked;
  return { hit: result.hits[0], hits: result.hits.length, countComplete: !result.partial, cut: !result.hits.length && result.partial, walked: walk.walked, position: walk.position };
}

/** Site 14: run before Store caches any transcript. JSON and the path/name indices commit together. */
export function rebaseMessageAttachmentPaths(): number {
  if (!dataRoots().previousRoots().length) return 0;
  ownedPath(DATA_DIR, { create: false });
  const key = rebaseInputKey();
  const count = transaction(database => {
    let changed = 0;
    // rows the marker for these roots already covered are not read again (a start after the move reads only rows written since)
    const after = rebaseStart(database, "attachments", key, "messages");
    const through = Number((database.prepare("SELECT COALESCE(MAX(rowid), 0) AS top FROM messages").get() as { top: number }).top);
    const rows = database.prepare("SELECT thread_id, id, json FROM messages WHERE rowid > ? AND json_valid(json) AND json_type(json, '$.attachments') = 'array'").all(after) as Array<{ thread_id: string; id: string; json: string }>;
    const update = database.prepare("UPDATE messages SET json=? WHERE thread_id=? AND id=?");
    for (const row of rows) {
      // the one decoder and the one encoder of a stored row (stored-row-check.test.ts, transcript-seq.server.test.ts)
      const message = rowToMessage({ json: row.json });
      const next = rebaseAttachmentRecord(message);
      if (next === message) continue;
      update.run(storedJson(next), row.thread_id, row.id);
      trackImages(database, row.thread_id, next);
      trackAttachmentNames(database, row.thread_id, next);
      changed++;
    }
    rebaseDone(database, "attachments", key, through, "messages");
    return changed;
  });
  if (count) console.warn(`data-dir-rebase kind=attachment count=${count}`);
  return count;
}
