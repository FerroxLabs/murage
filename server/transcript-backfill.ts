// Bounded, resumable upkeep of the derived transcript tables (message-tables.ts):
// open_card and keyed_card (global passes, complete before first read), and the
// per-thread tables (branch index, line index, turn_first, message_image), which
// are filled thread by thread in slices (branch-fill.ts): a thread is read only
// once its own fill has reached its last row, and the pass here just prepares
// every thread in the background. Each chunk is its own transaction that records
// where it got to, so a failure or a restart carries on from the last chunk
// instead of starting over or being mistaken for done. Nothing here walks a whole
// thread in one go; the event loop is free between chunks.
import { dirname } from "node:path";
import { scopedTx } from "./tx-scope.ts";
import type { DatabaseSync } from "node:sqlite";
import { currentBusy, ioBudget } from "./io-budget.ts";
import { setBusy } from "./db-busy.ts";
import { freeDiskBytes } from "./disk-space.ts";
import { FLOOR_BYTES, START_FLOOR_BYTES } from "./read-only-start.ts";
import { ownerFirst, type Admission } from "./owner-first.ts";
import { scrubWalAfterDelete } from "./wal-maintenance.ts";
import { noteSeqChunk, noteSeqWalkDone, notifySeqNumbered, rowToMessage, SEQ_INDEX, SEQ_STATE, seqIndexReady, threadNumberedProbe } from "./transcript-seq.ts";
import { dequeueFrontFill, fillOneSlice, nextQueuedFill, onFrontFillQueued, nextUnpreparedThread, noteSlice, recentUnpreparedThreads } from "./branch-fill.ts";

/** An open request card: an unanswered, undismissed options row that carries a
 * request id (Store.isOpenRequestCard), and not one the start already retired (`orphaned`: an approval left by an earlier run, which no longer counts
 * as waiting). Retired cards stay in their conversations but not in this list, so the list, and everything that reads it before the server
 * listens, follows the cards that are really open and not the approvals of the past. */
export function isOpenCardJson(message: { kind?: unknown; card?: { requestId?: unknown; answered?: unknown; dismissed?: unknown; orphaned?: unknown } | null }): boolean {
  const card = message.card;
  return message.kind === "options" && typeof card?.requestId === "string" && card.requestId !== "" && !card.answered && !card.dismissed && !card.orphaned;
}

export { keyedCardsOf, mayBeKeyed, type KeyedFamily } from "./keyed-cards.ts";
import { keyedCardsOf } from "./keyed-cards.ts";
import { SWEEP_SLICE_MS, sliceSizer } from "./slice-budget.ts";

/** How many rows one backfill chunk reads. */
export const BACKFILL_CHUNK_ROWS = 1_000;

interface StateRow { done: number; cursor: number; skipped: number }

export function readIndexState(db: DatabaseSync, name: string): StateRow {
  return (db.prepare("SELECT done, cursor, skipped FROM transcript_index_state WHERE name = ?").get(name) as StateRow | undefined) ?? { done: 0, cursor: 0, skipped: 0 };
}
export function writeIndexState(db: DatabaseSync, name: string, state: StateRow): void {
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, ?, ?, ?)").run(name, state.done, state.cursor, state.skipped);
}

/** Run one unit of work in a transaction; a throw rolls it back and propagates. */
function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  return scopedTx(() => {
    db.exec("BEGIN IMMEDIATE");
    try { const out = run(); db.exec("COMMIT"); return out; }
    catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  });
}

/** One chunk of the open-card index: the next stretch of `rows` storage positions.
 * The stretch is bounded by the rows it SCANS (a rowid range), never by how many
 * options rows it finds: `messages` has no index on `kind`, so a limit on matches
 * would let a history with few cards read the whole table in one statement.
 * Returns whether more remain. Malformed JSON rows are skipped and counted in
 * `skipped`; any database write failure throws with the chunk rolled back. */
export function indexOpenCardsChunk(db: DatabaseSync, rows = BACKFILL_CHUNK_ROWS): boolean {
  const state = readIndexState(db, "open_card");
  if (state.done) return false;
  const newest = newestRowid(db);
  const upper = Math.min(newest, state.cursor + rows);
  const batch = db.prepare("SELECT rowid AS position, thread_id, id, json FROM messages WHERE rowid > ? AND rowid <= ? AND kind = 'options' ORDER BY rowid").all(state.cursor, upper) as Array<{ position: number; thread_id: string; id: string; json: string }>;
  const add = db.prepare("INSERT OR IGNORE INTO open_card(thread_id, id) VALUES (?, ?)");
  return inTransaction(db, () => {
    let skipped = state.skipped;
    for (const row of batch) {
      let open = false;
      try { open = isOpenCardJson(rowToMessage(row)); } catch { skipped++; continue; }
      if (open) add.run(row.thread_id, row.id);
    }
    const done = upper >= newest;
    writeIndexState(db, "open_card", { done: done ? 1 : 0, cursor: Math.max(state.cursor, upper), skipped });
    return !done;
  });
}
export function newestRowid(db: DatabaseSync): number {
  return Number((db.prepare("SELECT max(rowid) AS n FROM messages").get() as { n: number | null } | undefined)?.n ?? 0);
}

// ---- per-thread readiness of the open-card index ---------------------------------------------------------------------
// While the background walker has not finished the whole history, a reader asking for one thread's open cards must not scan that thread's history on
// every request. It gets a bounded look at the thread's newest rows (flagged incomplete when the thread is longer), and the thread is put at the front
// of the walker's queue (`prioritizeThread`); the walker reads that thread's rows in chunks (`stepPriorityThreads`) and marks the thread ready, after
// which the index answers for it exactly, whatever the rest of the history is still waiting for.
const priorityThreads = new WeakMap<object, Map<string, number>>();
const readyThreads = new WeakMap<object, Set<string>>();
/** True when the open-card index answers exactly for this thread: the whole history is indexed, or this thread has been prepared. */
export function threadCardsReady(db: DatabaseSync, threadId: string): boolean {
  return readIndexState(db, "open_card").done === 1 || readyThreads.get(db)?.has(threadId) === true;
}
/** Told when a thread's open cards become exact (one prepared thread, or `null` when the whole history is indexed): a reader that was answered
 * "pending" asks again. A listener never stops the walker. */
type CardsReadyListener = (threadId: string | null) => void;
const cardsReadyListeners = new Set<CardsReadyListener>();
export function onThreadCardsReady(listener: CardsReadyListener): () => void { cardsReadyListeners.add(listener); return () => { cardsReadyListeners.delete(listener); }; }
export function notifyThreadCardsReady(threadId: string | null): void {
  for (const listener of [...cardsReadyListeners]) { try { listener(threadId); } catch { /* a listener never stops the walker */ } }
}
/** Asks the walker to prepare this thread's open cards before anything else. */
export function prioritizeThread(db: DatabaseSync, threadId: string): void {
  if (threadCardsReady(db, threadId)) return;
  let queue = priorityThreads.get(db);
  if (!queue) priorityThreads.set(db, queue = new Map());
  if (!queue.has(threadId)) queue.set(threadId, 0);
}
/** True while a prioritised thread waits for the walker. */
export function priorityThreadsPending(db: DatabaseSync): boolean { return (priorityThreads.get(db)?.size ?? 0) > 0; }
/** One chunk of the first prioritised thread: `rows` of its own rows from where the last chunk ended, open cards into the index, and no row begun once
 * `deadline` (on `now`'s clock) has passed (looked at after every row, so a chunk overruns by one row at most). Returns whether any thread still waits. */
export function stepPriorityThreads(db: DatabaseSync, bounds: number | { rows?: number; deadline?: number; now?: () => number } = BACKFILL_CHUNK_ROWS): boolean {
  const { rows = BACKFILL_CHUNK_ROWS, deadline = Infinity, now = () => performance.now() } = typeof bounds === "number" ? { rows: bounds } : bounds;
  const queue = priorityThreads.get(db);
  const thread = queue?.keys().next().value;
  if (!queue || thread === undefined) return false;
  if (readIndexState(db, "open_card").done === 1) { queue.clear(); return false; }
  const from = queue.get(thread) ?? 0;
  const chunk = db.prepare("SELECT rowid AS position, id, CASE WHEN kind = 'options' THEN json END AS json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?");
  const add = db.prepare("INSERT OR IGNORE INTO open_card(thread_id, id) VALUES (?, ?)");
  let read = 0, last = from, cut = false;
  inTransaction(db, () => {
    for (const row of chunk.iterate(thread, from, rows) as Iterable<{ position: number; id: string; json: string | null }>) {
      read++; last = row.position;
      if (row.json !== null) {
        let open = false;
        try { open = isOpenCardJson(rowToMessage({ json: row.json })); } catch { open = false; }
        if (open) add.run(thread, row.id);
      }
      if (read < rows && now() >= deadline) { cut = true; break; }
    }
  });
  if (!cut && read < rows) {
    queue.delete(thread);
    let ready = readyThreads.get(db);
    if (!ready) readyThreads.set(db, ready = new Set());
    ready.add(thread);
    notifyThreadCardsReady(thread);
  } else queue.set(thread, last);
  return queue.size > 0;
}

/** Where a long start-up scan has got to, for the start-up note. */
export interface IndexProgress { done: number; total: number }
export interface EnsureIndexHooks {
  /** Called once, before the first chunk, only when there is history left to index. */
  onStart?: (progress: IndexProgress) => void;
  /** Called after each committed chunk (the caller decides how often to publish it). */
  onChunk?: (progress: IndexProgress) => void;
  /** Leave the index to the background job (upgrade-background.ts): on a history with messages it is neither read nor waited for here. */
  defer?: boolean;
}
/** True while the open-card index still has history to read (a fresh or empty file has none). */
export function openCardIndexPending(db: DatabaseSync): boolean {
  if (readIndexState(db, "open_card").done) return false;
  return db.prepare("SELECT 1 AS present FROM messages LIMIT 1").get() !== undefined;
}

/** The open-card index is complete before the first read of it (it is small,
 * and a card missing from it would hide an approval). Chunks are committed with
 * their cursor, so an interrupted pass resumes; `hooks` let the start-up note
 * be published BEFORE the first chunk and refreshed after each one, so a long
 * scan on a large history is reported work, not silence. */
export function ensureOpenCardIndex(db: DatabaseSync, hooks: EnsureIndexHooks = {}): void {
  if ((hooks.onStart || hooks.onChunk) && openCardIndexPending(db)) {
    const total = newestRowid(db);
    try { hooks.onStart?.({ done: readIndexState(db, "open_card").cursor, total }); } catch { /* a status write never stops the index */ }
    while (indexOpenCardsChunk(db)) {
      try { hooks.onChunk?.({ done: readIndexState(db, "open_card").cursor, total }); } catch { /* as above */ }
    }
    return;
  }
  while (indexOpenCardsChunk(db)) { /* chunk by chunk, each committed */ }
}

/** One chunk of the keyed-card index: the next stretch of `rows` storage
 * positions, bounded by the rows it scans like indexOpenCardsChunk. Only
 * options rows are read: every family that is filled from history (setup,
 * intake, browser, skill, publish) is one. Rows written since the table exists are
 * indexed by their writer. Returns whether more remain. */
export function indexKeyedCardsChunk(db: DatabaseSync, rows = BACKFILL_CHUNK_ROWS, stateName = "keyed_card"): boolean {
  const state = readIndexState(db, stateName);
  if (state.done) return false;
  const newest = newestRowid(db);
  const upper = Math.min(newest, state.cursor + rows);
  const batch = db.prepare("SELECT thread_id, id, json FROM messages WHERE rowid > ? AND rowid <= ? AND kind = 'options' ORDER BY rowid").all(state.cursor, upper) as Array<{ thread_id: string; id: string; json: string }>;
  const add = db.prepare("INSERT OR IGNORE INTO keyed_card(thread_id, family, key, id) VALUES (?, ?, ?, ?)");
  return inTransaction(db, () => {
    let skipped = state.skipped;
    for (const row of batch) {
      let keys: ReturnType<typeof keyedCardsOf>;
      try { keys = keyedCardsOf(rowToMessage(row)); } catch { skipped++; continue; }
      for (const { family, key } of keys) add.run(row.thread_id, family, key, row.id);
    }
    const done = upper >= newest;
    writeIndexState(db, stateName, { done: done ? 1 : 0, cursor: Math.max(state.cursor, upper), skipped });
    return !done;
  });
}

/** The keyed-card index is complete before the first read of it, like the
 * open-card index (a card missing from it would hide a setup step or a
 * browser offer): chunk by chunk, each committed with its cursor, so an
 * interrupted pass resumes. */
export function ensureKeyedCardIndex(db: DatabaseSync, hooks: EnsureIndexHooks = {}): void {
  const pending = !readIndexState(db, "keyed_card").done && db.prepare("SELECT 1 AS present FROM messages LIMIT 1").get() !== undefined;
  if (pending && (hooks.onStart || hooks.onChunk)) {
    const total = newestRowid(db);
    try { hooks.onStart?.({ done: readIndexState(db, "keyed_card").cursor, total }); } catch { /* a status write never stops the index */ }
    while (indexKeyedCardsChunk(db)) {
      try { hooks.onChunk?.({ done: readIndexState(db, "keyed_card").cursor, total }); } catch { /* as above */ }
    }
    return;
  }
  while (indexKeyedCardsChunk(db)) { /* chunk by chunk, each committed */ }
}

/** Older completed keyed-card passes predate botReview: repeat once with a separate,
 * transactionally saved cursor before serving notices; later opens do no scan. */
export function ensureBotReviewIndex(db: DatabaseSync, hooks: EnsureIndexHooks = {}): void {
  if (readIndexState(db, "bot_review_v1").done) return;
  const total = newestRowid(db);
  hooks.onStart?.({ done: readIndexState(db, "bot_review_v1").cursor, total });
  while (indexKeyedCardsChunk(db, BACKFILL_CHUNK_ROWS, "bot_review_v1")) {
    hooks.onChunk?.({ done: readIndexState(db, "bot_review_v1").cursor, total });
  }
}

/** Every stored-attachment file name (uuid.ext, lowercase) a message's JSON mentions: the definition conversation deletion asks by. */
export const ATTACHMENT_NAME_IN_JSON = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:tar\.(?:gz|bz2|xz|zst)|[a-z0-9]{1,5})/gi;
export function attachmentNamesIn(json: string): string[] {
  return [...new Set([...json.matchAll(ATTACHMENT_NAME_IN_JSON)].map((m) => m[0].toLowerCase()))];
}

/** One chunk of the attachment-name index (which rows name which stored attachment file): the next stretch of `rows` storage
 * positions, bounded by the rows it scans. Rows written since the table exists are indexed by their writers. Conversation
 * deletion trusts the index only once this pass is done, and keeps a file it cannot yet vouch for. Returns whether more remain. */
export function indexAttachmentNamesChunk(db: DatabaseSync, rows = BACKFILL_CHUNK_ROWS, deadlineMs = SWEEP_SLICE_MS, now: () => number = () => performance.now()): boolean {
  const state = readIndexState(db, "attachment_name");
  if (state.done) return false;
  const newest = newestRowid(db);
  const upper = Math.min(newest, state.cursor + rows);
  const batch = db.prepare("SELECT rowid AS mrow, thread_id, id, json FROM messages WHERE rowid > ? AND rowid <= ? ORDER BY rowid").iterate(state.cursor, upper) as Iterable<{ mrow: number; thread_id: string; id: string; json: string }>;
  const add = db.prepare("INSERT OR IGNORE INTO attachment_name(name, thread_id, id) VALUES (?, ?, ?)");
  return inTransaction(db, () => {
    // the predicted size is only a guess (a run of small rows says nothing about the large rows after it), so the chunk also keeps a deadline, looked at
    // after every row like message-walker.ts: it stops at the row it has just finished and the cursor goes there
    const deadline = now() + deadlineMs;
    let reached = state.cursor, cut = false;
    for (const row of batch) {
      for (const name of attachmentNamesIn(row.json)) add.run(name, row.thread_id, row.id);
      reached = Number(row.mrow);
      if (reached < upper && now() >= deadline) { cut = true; break; }
    }
    if (!cut) reached = upper; // the range ran out of rows before the deadline: it is covered to its top
    const cursor = Math.max(state.cursor, reached);
    const done = cursor >= newest;
    writeIndexState(db, "attachment_name", { done: done ? 1 : 0, cursor, skipped: state.skipped });
    // in this same synchronous step, so no request can run between the index being complete and what reads it being warm
    if (done) for (const hook of attachmentIndexDoneHooks) { try { hook(db); } catch { /* the first lookup does the work instead */ } }
    return !done;
  });
}

/** Builds of 1.0.28 before its release stored the file or folder a step names, from 25 December 2026 on; both go once, here and not at the start: on a
 * cold disk 200,000 rows since then took 6 to 8 s. No reader is shown one meanwhile (transcript-page.ts STEP_KEYS). One chunk walks the rows by
 * their time (the index messages_at), reads only a step's row, and can stop between two rows of one time too: those go from the newest stored to the oldest, and STEP_NAMES_ROW keeps
 * the last one done (0: the time is through). */
export const STEP_NAMES_GONE = "step_names_gone";
const STEP_NAMES_ROW = "step_names_gone_row";
const STEP_NAMES_SINCE = Date.UTC(2026, 11, 24);
/** `gone`: once nothing is left, how many rows had a name. */
export function dropStepNamesChunk(db: DatabaseSync, rows = BACKFILL_CHUNK_ROWS, deadlineMs = SWEEP_SLICE_MS, now: () => number = () => performance.now()): { seen: number; more: boolean; gone: number } {
  const state = readIndexState(db, STEP_NAMES_GONE);
  if (state.done) return { seen: 0, more: false, gone: 0 };
  return inTransaction(db, () => {
    const deadline = now() + deadlineMs, named: number[] = [], from = Math.max(state.cursor, STEP_NAMES_SINCE - 1);
    let reached = from, last = readIndexState(db, STEP_NAMES_ROW).cursor, seen = 0, more = false;
    const walk = (where: string, ...values: number[]) => db.prepare(`SELECT rowid AS mrow, at, CASE WHEN kind='activity' AND json_valid(json) THEN coalesce(json_type(json,'$.tool.step.file'),json_type(json,'$.tool.step.folder')) END AS name
      FROM messages INDEXED BY messages_at WHERE ${where} ORDER BY at, rowid DESC`).iterate(...values) as Iterable<{ mrow: number; at: number; name: string | null }>;
    // the rest of the time the last chunk stopped in, then every later one
    for (const batch of [...(last ? [walk("at=? AND rowid<?", from, last)] : []), walk("at>?", from)]) {
      for (const row of batch) {
        if (seen && (seen >= rows || now() >= deadline)) { more = true; break; }
        seen++;
        reached = row.at;
        last = row.mrow;
        if (row.name !== null) named.push(row.mrow);
      }
      if (more) break;
    }
    const drop = db.prepare("UPDATE messages SET json=json_remove(json,'$.tool.step.file','$.tool.step.folder') WHERE rowid=?");
    for (const row of named) drop.run(row);
    const gone = state.skipped + named.length;
    writeIndexState(db, STEP_NAMES_GONE, { done: more ? 0 : 1, cursor: reached, skipped: gone });
    writeIndexState(db, STEP_NAMES_ROW, { done: more ? 0 : 1, cursor: more ? last : 0, skipped: 0 });
    return { seen, more, gone: more ? 0 : gone };
  });
}

/** The numbering walk's bounds (r7 R1): at most this many rows scanned per chunk, and no row begun once the chunk's time so far plus
 * its commit's predicted time reaches this (looked at every SEQ_DEADLINE_EVERY rows, so the cut is at that boundary and the cursor is the
 * last row written). The COMMIT is most of a chunk on a large file (every numbered row rewrites its table cell and moves its index entry,
 * and synchronous=FULL syncs them): measured on the 5.2M-row rig it was p50 25 ms of a 49 ms chunk, so the bound counts it. */
export const SEQ_CHUNK_DEADLINE_MS = 20;
export const SEQ_DEADLINE_EVERY = 25;
/** The commit's tail over its typical cost: on the rig a commit's p99 was about four times its p50 at every chunk size (the sync scales
 * with the pages written), so the bound reserves four typical commits and the slice's p99, not its median, stays near the bound. */
export const SEQ_COMMIT_TAIL_FACTOR = 4;
/** The commit's cost per numbered row, learned per handle from the chunks committed (a moving average weighted to the slow side, so a
 * slow disk shrinks the chunks before it shows in the tail). */
const seqCommitMsPerRow = new WeakMap<DatabaseSync, number>();
function learnCommitCost(db: DatabaseSync, commitMs: number, numbered: number): void {
  if (numbered < SEQ_DEADLINE_EVERY) return; // too few rows to say what a row costs
  const sample = commitMs / numbered;
  const prior = seqCommitMsPerRow.get(db);
  seqCommitMsPerRow.set(db, prior === undefined ? sample : sample > prior ? 0.5 * prior + 0.5 * sample : 0.9 * prior + 0.1 * sample);
}
/** One chunk of the numbering walk: the next `rows` storage positions above the cursor, each row whose `seq` is NULL given its
 * thread's next number (base = the thread's MAX(seq), one probe per thread per chunk), in rowid order, in one BEGIN IMMEDIATE with
 * the cursor. A chunk that finds no row above the cursor marks the walk done (under the lock: every row is numbered, every later
 * write allocates). After the commit the loaded-thread listeners are told what was numbered and which threads flipped, and the
 * chunk's figures go to onSeqChunk. A number is never reassigned; a kill resumes from the cursor. Returns whether more remain. */
export function numberSeqChunk(db: DatabaseSync, bounds: { rows?: number; deadlineMs?: number; now?: () => number; commitMsPerRow?: number } = {}): boolean {
  const { rows = BACKFILL_CHUNK_ROWS, deadlineMs = SEQ_CHUNK_DEADLINE_MS, now = () => performance.now() } = bounds;
  const commitMsPerRow = bounds.commitMsPerRow ?? seqCommitMsPerRow.get(db) ?? 0;
  if (!seqIndexReady(db)) return false;
  const state = readIndexState(db, SEQ_STATE);
  if (state.done) { noteSeqWalkDone(db); return false; }
  const began = now();
  const stamps = new Map<string, Array<readonly [string, number]>>();
  let scanned = 0, numbered = 0, cursor = state.cursor, done = false, cut = false, newest = 0, loopEnd = 0;
  inTransaction(db, () => {
    newest = newestRowid(db);
    const batch = db.prepare("SELECT rowid AS position, thread_id, id, seq FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?").all(state.cursor, rows) as Array<{ position: number; thread_id: string; id: string; seq: number | null }>;
    if (!batch.length) { done = true; writeIndexState(db, SEQ_STATE, { done: 1, cursor: state.cursor, skipped: state.skipped }); return; }
    const base = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM messages INDEXED BY ${SEQ_INDEX} WHERE thread_id = ?`);
    const set = db.prepare("UPDATE messages SET seq = ? WHERE rowid = ?");
    const next = new Map<string, number>();
    for (const row of batch) {
      scanned++; cursor = row.position;
      if (row.seq === null) {
        const n = (next.get(row.thread_id) ?? Number((base.get(row.thread_id) as { n: number }).n)) + 1;
        set.run(n, row.position);
        next.set(row.thread_id, n);
        let list = stamps.get(row.thread_id);
        if (!list) stamps.set(row.thread_id, list = []);
        list.push([row.id, n]);
        numbered++;
      }
      if (scanned % SEQ_DEADLINE_EVERY === 0 && scanned < batch.length && now() - began + numbered * commitMsPerRow * SEQ_COMMIT_TAIL_FACTOR >= deadlineMs) { cut = true; break; }
    }
    writeIndexState(db, SEQ_STATE, { done: 0, cursor, skipped: state.skipped });
    loopEnd = now();
  });
  const commitEnd = now();
  if (loopEnd) learnCommitCost(db, commitEnd - loopEnd, numbered);
  if (done) noteSeqWalkDone(db);
  // the flip probe runs only for a thread a listener asks about (the store: the threads it holds), prepared on the first ask
  let numberedNow: ((threadId: string) => boolean) | undefined;
  for (const [threadId, list] of stamps) notifySeqNumbered(threadId, list, () => (numberedNow ??= threadNumberedProbe(db))(threadId));
  const end = now();
  noteSeqChunk({ ms: end - began, scanned, numbered, cursor, newest, done, cut, loopMs: (loopEnd || commitEnd) - began, commitMs: loopEnd ? commitEnd - loopEnd : 0, checksMs: end - commitEnd, threads: stamps.size });
  return !done;
}

/** A turn's first row as kept (turn_first: written with each row and filled with the thread, so for a prepared thread it
 * is exact), or null when the turn wrote nothing. */
export function turnFirstRowid(db: DatabaseSync, threadId: string, turnId: string): number | null {
  const kept = db.prepare("SELECT first_rowid AS first FROM turn_first WHERE thread_id = ? AND turn_id = ?").get(threadId, turnId) as { first: number } | undefined;
  return kept ? kept.first : null;
}

// ---- the branch walk -------------------------------------------------------

/** Parent reads made by branch walks (the numbers the scale tests assert on). */
export const walkStats = { parentReads: 0 };

export interface Step { position: number; json: string; parent: string | null; requestId: boolean }

/** One step up a branch: the row's storage position and parent id. A row saved
 * before branching existed (no parentId key) is chained to the row stored
 * before it, as Store.loadedMessages reads it. */
export function stepUpRow(db: DatabaseSync, threadId: string, id: string): { position: number; json: string; message: Record<string, unknown>; parent: string | null } | { damaged: true } | null {
  walkStats.parentReads++;
  const row = db.prepare("SELECT rowid AS position, seq, json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id) as { position: number; seq: number | null; json: string } | undefined;
  if (!row) return null;
  let message: Record<string, unknown>;
  try { message = rowToMessage(row) as unknown as Record<string, unknown>; }
  catch (error) { if (error instanceof SyntaxError) return { damaged: true }; throw error; }
  // A damaged ancestor is an unknown end of this walk, not a writable row, and it is
  // not a missing one either: { damaged: true } lets a walk that answers membership or
  // completeness say "unknown" instead of "no" or "complete". Preview maintenance must
  // not abort a new message because an older raw row is null, a scalar, an array or
  // malformed JSON.
  if (!message || typeof message !== "object" || Array.isArray(message)) return { damaged: true };
  if (message.parentId === undefined) {
    walkStats.parentReads++;
    const before = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1").get(threadId, row.position) as { id: string } | undefined;
    message.parentId = before?.id ?? null;
  }
  return { position: row.position, json: row.json, message, parent: (message.parentId as string | null | undefined) ?? null };
}

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const defaultSleep = (ms: number) => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

/** The source name the I/O budget sees this work under. */
export const BACKFILL_SOURCE = "transcript-backfill";
/** How long background work waits for a lock; past it the chunk is retried later (the memory worker's figure). */
export const BACKFILL_BUSY_MS = 50;

function isBusy(error: unknown): boolean {
  const e = error as { errcode?: unknown; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (typeof e.errcode === "number" && (e.errcode & 0xff) === 5) return true; // SQLITE_BUSY and its extended codes
  return typeof e.message === "string" && /database is locked|SQLITE_BUSY/i.test(e.message);
}

/** Run one chunk as background work: attributed to the backfill in the I/O
 * budget and waiting only BACKFILL_BUSY_MS for a lock, so it never holds the
 * thread for the owner's full wait. A lock past that throws and is retried. */
function asBackground<T>(db: DatabaseSync, run: () => T): T {
  // through setBusy, so the lock-wait witness (io-budget.ts witnessWait) sees the 50 ms budget: a raw PRAGMA left its record at the handle's
  // default and a budgeted 50 ms BEGIN of this backfill was reported as `budget=none` (boot-hold.test.ts, once round 2 held the backfill's
  // first writes to just after the first health answer, where they meet a lock held by another connection)
  let prior: number | null = null;
  try { prior = currentBusy(db) ?? Number((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout); setBusy(db, BACKFILL_BUSY_MS); } catch { prior = null; }
  try { return ioBudget.withSource(BACKFILL_SOURCE, run); }
  finally { if (prior !== null) { try { setBusy(db, prior); } catch { /* handle closed */ } } }
}

export interface BackfillTuning {
  sleep?: (ms: number) => Promise<void>;
  /** First retry wait after a lock (doubles to retryMaxMs). */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** The owner-first gate this work asks before each chunk. Defaults to the process-wide gate
   * (off under vitest unless a test passes one, like the loop itself). */
  gate?: { admit(kind: string): Admission } | null;
  /** Resolves when this work may write (default: the hold the server set, holdTranscriptBackfillUntil). */
  ready?: Promise<void> | null;
  /** Whether the history upgrade runs now (default: what the server set, yieldTranscriptBackfillTo). The background chunks wait while it does. */
  upgradeRunning?: (() => boolean) | null;
  /** The monotonic clock the upgrade yield is bounded on (performance.now by default; a test gives a simulated one). */
  now?: () => number;
}
/** While the history upgrade runs the backfill's own chunks wait, looking again this often, as the idle memory lanes do (worker-controller.ts
 * upgradeYield; rc13 real-data run: its chunks were 55 to 148 ms beside the upgrade's I/O, and two of the stalls over 250 ms). A thread a request
 * is waiting for is still prepared at once. */
export const BACKFILL_UPGRADE_RECHECK_MS = 5_000;
/** The most the backfill yields to one upgrade, counted from when it first found it running: an upgrade that never ends cannot starve it. */
export const BACKFILL_UPGRADE_YIELD_MAX_MS = 60 * 60_000;
/** The background pass stops below this much free disk space, so it never fills the disk: twice what a start needs to open for writing
 * (START_FLOOR_BYTES). A chat a request waits for is still prepared, down to the floor every other write stops at (FLOOR_BYTES). */
export const BACKFILL_FREE_BYTES = 2 * START_FLOOR_BYTES;
let upgradeRunningHook: (() => boolean) | null = null;
/** Waiters of a yielding backfill, called when a request asks for a thread (startTranscriptBackfill). */
const nudges = new Set<() => void>();
/** Say how the backfill knows the history upgrade runs (database.ts backgroundUpgradeRunning); null: it never yields. */
export function yieldTranscriptBackfillTo(running: (() => boolean) | null): void { upgradeRunningHook = running; }
/** What the server holds the backfill's writes behind: the listen tick writes nothing until the first health answer (STALLS-FINAL-DESIGN 3.4;
 * rc13 real-data run: `[startup] writes before first health=57`, all of them attachment-name slices of this backfill). Set in the listen tick
 * (index.ts, startupWritesReady); no hold is set anywhere else (a test, a tool that opens the file), so nothing else waits. */
let startHold: Promise<void> | null = null;
export function holdTranscriptBackfillUntil(ready: Promise<void> | null): void { startHold = ready; }
/** The kind this work asks the owner-first gate under. */
export const BACKFILL_OWNER_FIRST_KIND = "transcript-backfill";

/** Run every pending backfill to the end, one bounded chunk at a time. Each
 * chunk is at most ~1,000 reads and the event loop is free after EVERY chunk,
 * the last of a thread included. A lock or other failure waits (doubling, and
 * never inside the I/O budget's deferral window) and carries on from the
 * progress already saved; the loop itself is what retries, so no open is
 * needed to restart it. `stillOpen` ends it if the handle was closed. */
export async function runTranscriptBackfill(db: DatabaseSync, stillOpen: () => boolean = () => true, tuning: BackfillTuning = {}): Promise<void> {
  const sleep = tuning.sleep ?? defaultSleep;
  const waiting = waitingOn(db);
  const base = tuning.retryBaseMs ?? 250;
  const cap = tuning.retryMaxMs ?? 30_000;
  const failures = { prepare: 0 };
  // wait out the I/O budget's deferral window completely: sleep in steps of at
  // most `cap` but look again after each, and run nothing until it has ended
  // and let the owner's own work go first (owner-first.ts): while a turn runs, the owner types or the
  // computer is overloaded, wait; the gate admits it anyway after its own bound, so it never starves
  const gate = tuning.gate === undefined ? (process.env.VITEST ? null : ownerFirst) : tuning.gate;
  const upgradeRunning = tuning.upgradeRunning === undefined ? upgradeRunningHook : tuning.upgradeRunning;
  const clock = tuning.now ?? (() => performance.now());
  let upgradeSince: number | null = null;
  const pause = async () => {
    // read at every chunk, so a hold set after the loop began still holds the next chunk
    const hold = tuning.ready === undefined ? startHold : tuning.ready;
    if (hold) await waiting(hold);
    while (gate && stillOpen()) {
      const admission = gate.admit(BACKFILL_OWNER_FIRST_KIND);
      if (admission.admitted) break;
      await waiting(sleep(Math.min(admission.retryInMs, cap)));
    }
  };
  const file = db.location();
  /** An unreadable volume, or a database in memory, stops nothing. */
  const roomFor = (bytes: number): boolean => file === null || (freeDiskBytes(dirname(file)) ?? Infinity) >= bytes;
  let lowSaid = false;
  /** One slice of the thread a request asked for (the front of the fill), when one waits; whoever was answered "pending" is told when it is ready. */
  const serviceFront = async (): Promise<boolean> => {
    if (!stillOpen()) return false;
    const queued = asBackground(db, () => nextQueuedFill(db));
    if (queued === undefined || !roomFor(FLOOR_BYTES)) return false;
    await pause();
    const done = asBackground(db, () => { const began = performance.now(); const finished = inTransaction(db, () => fillOneSlice(db, queued).done); noteSlice(performance.now() - began); return finished; });
    failures.prepare = 0;
    if (done && dequeueFrontFill(db, queued)) notifyThreadCardsReady(queued);
    await yieldLoop();
    return true;
  };
  /** Before each of the backfill's own chunks: while the disk is almost full (however long that lasts; said once in the log), or while the
   * upgrade runs (for at most BACKFILL_UPGRADE_YIELD_MAX_MS of it), wait and look again. A
   * thread a request asked for meanwhile (startTranscriptBackfill nudges) is prepared at once, as always. */
  const yieldToUpgradeAndDisk = async () => {
    for (;;) {
      let running = false;
      try { running = upgradeRunning?.() ?? false; } catch { running = false; }
      const low = !roomFor(BACKFILL_FREE_BYTES);
      if (low && !lowSaid) console.warn("[transcript] backfill: the disk is almost full; paused, it continues when there is room");
      lowSaid = low;
      if ((!running && !low) || !stillOpen()) { upgradeSince = null; return; }
      if (!running) upgradeSince = null;
      else {
        upgradeSince ??= clock();
        if (!low && clock() - upgradeSince >= BACKFILL_UPGRADE_YIELD_MAX_MS) return;
      }
      let nudged: (() => void) | undefined, unlisten: (() => void) | undefined;
      // a thread queued at the front by any reader (queueFrontFill), not only by startTranscriptBackfill, ends the wait at once
      try { await waiting(Promise.race([sleep(BACKFILL_UPGRADE_RECHECK_MS), new Promise<void>(resolve => { nudged = resolve; nudges.add(resolve); unlisten = onFrontFillQueued(resolve); })])); }
      finally { if (nudged) nudges.delete(nudged); unlisten?.(); }
      while (await serviceFront()) { /* a thread a request is waiting on */ }
    }
  };
  // the attachment-name index is walked by time like every other sweep (slice-budget.ts), not by BACKFILL_CHUNK_ROWS rows: a row's JSON can be
  // large (a pasted file, a tool's output), so 1,000 rows were not a bounded amount of work. The first chunk is small (it may be cold), the next
  // is sized from how long the last took, and BACKFILL_CHUNK_ROWS stays the most one chunk reads.
  const attachmentSizer = sliceSizer({ start: 64, max: BACKFILL_CHUNK_ROWS });
  while (stillOpen()) {
    try {
      // the attachment-name index first: a chunk at a time, committed with its cursor
      for (;;) {
        if (!stillOpen()) return;
        await serviceFront();
        await yieldToUpgradeAndDisk();
        await pause();
        const attachmentRows = attachmentSizer.next(), attachmentBegan = performance.now(), attachmentFrom = readIndexState(db, "attachment_name").cursor;
        const more = asBackground(db, () => indexAttachmentNamesChunk(db, attachmentRows));
        // the rows the chunk really covered (a chunk cut by its deadline covers fewer than it was sized for), so the next size follows the true cost per row
        attachmentSizer.took(Math.max(1, Math.min(attachmentRows, readIndexState(db, "attachment_name").cursor - attachmentFrom)), performance.now() - attachmentBegan);
        failures.prepare = 0;
        await yieldLoop();
        if (!more) break;
      }
      notifyAttachmentIndexComplete();
      const nameSizer = sliceSizer({ start: 64, max: BACKFILL_CHUNK_ROWS });
      while (!readIndexState(db, STEP_NAMES_GONE).done) {
        if (!stillOpen()) return;
        await serviceFront();
        await yieldToUpgradeAndDisk();
        await pause();
        const began = performance.now(), chunk = asBackground(db, () => dropStepNamesChunk(db, nameSizer.next()));
        nameSizer.took(Math.max(1, chunk.seen), performance.now() - began);
        failures.prepare = 0;
        // the old bytes leave the log too, off this thread; what can't go now stays owed there
        if (chunk.gone) void scrubWalAfterDelete().catch(() => {});
        await yieldLoop();
      }
      // every thread, one at a time, in slices: a thread the owner opens first is prepared ahead of this pass by its own turn
      do {
        wake = false;
        while (await serviceFront()) { /* the threads a request is waiting on, first */ }
        // the per-thread sequence numbers (r7 R1), once their index exists: bounded chunks, each its own BEGIN IMMEDIATE, resumable
        while (seqIndexReady(db) && readIndexState(db, SEQ_STATE).done !== 1) {
          if (!stillOpen()) return;
          await serviceFront();
          await yieldToUpgradeAndDisk();
          await pause();
          const more = asBackground(db, () => numberSeqChunk(db));
          failures.prepare = 0;
          await yieldLoop();
          if (!more) break;
        }
        // the conversations with the newest messages first: they are the ones about to be used
        for (const threadId of asBackground(db, () => recentUnpreparedThreads(db))) {
          for (;;) {
            if (!stillOpen()) return;
            if (await serviceFront()) continue;
            await yieldToUpgradeAndDisk();
            if (await serviceFront()) continue;
            await pause();
            const done = asBackground(db, () => { const began = performance.now(); const finished = inTransaction(db, () => fillOneSlice(db, threadId).done); noteSlice(performance.now() - began); return finished; });
            failures.prepare = 0;
            await yieldLoop();
            if (done) break;
          }
        }
        let after = "";
        for (;;) {
          if (!stillOpen()) return;
          const threadId = asBackground(db, () => nextUnpreparedThread(db, after));
          if (threadId === null) break;
          for (;;) {
            if (!stillOpen()) return;
            if (await serviceFront()) continue;
            await yieldToUpgradeAndDisk();
            if (await serviceFront()) continue;
            await pause();
            const done = asBackground(db, () => { const began = performance.now(); const finished = inTransaction(db, () => fillOneSlice(db, threadId).done); noteSlice(performance.now() - began); return finished; });
            failures.prepare = 0;
            await yieldLoop();
            if (done) break;
          }
          after = threadId;
        }
      } while (wake && stillOpen());
      return;
    } catch (error) {
      if (!stillOpen()) return;
      const count = ++failures.prepare;
      if (count === 1 || count % 10 === 0) console.warn(`[transcript] backfill: ${isBusy(error) ? "database busy" : error instanceof Error ? error.message : String(error)}; retrying from saved progress`);
      await waiting(sleep(Math.min(isBusy(error) ? cap : cap * 10, base * 2 ** Math.min(count - 1, 16))));
    }
  }
}

/** Called synchronously by the chunk that completes the attachment-name index, with the handle it ran on (message-db.ts warms the phone image
 * lookup's pointers here, off every request). */
const attachmentIndexDoneHooks = new Set<(db: DatabaseSync) => void>();
export function onAttachmentIndexDone(hook: (db: DatabaseSync) => void): void { attachmentIndexDoneHooks.add(hook); }

/** Called when a pass finds the attachment-name index complete (the deletion of a conversation that had to keep a file waits on it). */
const attachmentIndexListeners = new Set<() => void>();
export function onAttachmentIndexComplete(listener: () => void): () => void {
  attachmentIndexListeners.add(listener);
  return () => { attachmentIndexListeners.delete(listener); };
}
export function notifyAttachmentIndexComplete(): void {
  for (const listener of attachmentIndexListeners) { try { listener(); } catch (error) { console.warn(`[transcript] attachment index listener: ${error instanceof Error ? error.message : String(error)}`); } }
}

/** The one background pass of the process, and whether it has been asked to look again. */
let running: { db: DatabaseSync; done: Promise<void> } | null = null;
let wake = false;
/** Whether the backfill loop of this process is running (it ends once every index and thread is prepared). */
export function transcriptBackfillRunning(): boolean { return running !== null; }
/** Backfill loops of this process that are waiting, reading nothing: on the startup hold, the owner-first gate, the I/O budget's deferral, the
 * upgrade, or a retry's backoff. */
/** Kept per connection (1.0.3 Astra r1): a loop of an old connection still asleep must not make the current one read as waiting. */
const waitingLoops = new WeakMap<DatabaseSync, number>();
function waitingOn(db: DatabaseSync) {
  return async <T>(wait: Promise<T>): Promise<T> => {
    waitingLoops.set(db, (waitingLoops.get(db) ?? 0) + 1);
    try { return await wait; } finally { waitingLoops.set(db, (waitingLoops.get(db) ?? 1) - 1); }
  };
}
/** Whether the backfill is reading the history now: its current run is running and not waiting. Idle memory work, the claim index and the memory
 * status yield to this, not to the loop merely existing (stall r2 L1: they stayed held back for as long as the backfill sat in a wait that reads
 * nothing). */
export function transcriptBackfillWorking(): boolean { return running !== null && !transcriptBackfillWaitingOn(running.db); }
/** Whether a backfill loop on `db` is in one of those waits now (tests, and the trace). */
export function transcriptBackfillWaitingOn(db: DatabaseSync): boolean { return (waitingLoops.get(db) ?? 0) > 0; }

/** Start (or nudge) the background backfill. One loop per process; it retries
 * itself with backoff, so a lock or a failed chunk never waits for the next open. */
export function startTranscriptBackfill(db: DatabaseSync, stillOpen: () => boolean): void {
  // a yielding pass looks at the threads requests are waiting on at once
  for (const nudge of [...nudges]) nudge();
  if (process.env.VITEST && !process.env.MURAGE_TEST_BACKFILL) return;
  wake = true;
  if (running && running.db === db) return;
  const done = (async () => { await yieldLoop(); await runTranscriptBackfill(db, stillOpen); })()
    .catch((error) => { if (stillOpen()) console.warn(`[transcript] backfill: ${error instanceof Error ? error.message : String(error)}`); })
    .finally(() => { if (running?.done === done) running = null; });
  running = { db, done };
}
