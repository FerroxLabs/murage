// 1.0.26 memory core: chat text indexed for recall (_small/DESIGN-CAPTURECORE-1026.md rev5 + q1026-capture DECISIONS.md).
// Owners: this file = lane q1026-capture; the calls from server/message-db.ts (commit, delete, phrase forget) = q1026-capture; the paused flag it
// reads (Message.memoryOff, written in the line's own commit) = q1025-memraw-forget; the core file = q1025-memraw-migrate.
// A window is one bucket of 16 seq numbers of one chat. Its row holds NO text: ids, a hash and place-scoped tokens only; the words are read
// back from messages.db at answer time (hydrate). A flag hides its row immediately while the old postings serve visible rows until the next cut.
// A commit only marks the bucket dirty. One timer tick writes at most TICK_WINDOWS buckets and re-arms only while some are dirty (idle = 0 bytes).
import { forgottenForEngine } from "../forget-refs.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "../sqlite-open.ts";
import type { Message } from "../store.ts";
import { isMurageVoice } from "../murage-voice.ts";
import { holdsForgottenPhrase } from "../memory/forgotten-phrases.ts";
import { recallVisible } from "../memory/recall-visibility.ts";
import { recallStopword } from "../memory/index-reader.ts";
import { rowToMessage } from "../transcript-seq.ts";
import { notTheOwnersWords } from "../whose-line.ts";
import { rewriteFtsSegments } from "./index.ts";

export const BUCKET = 16;
const TICK_WINDOWS = 16, TICK_MS = 100, TERMS = 32, PER_TERM = 512;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS win(id INTEGER PRIMARY KEY,thread TEXT NOT NULL,bucket INTEGER NOT NULL,place TEXT NOT NULL,ids TEXT NOT NULL,hash TEXT NOT NULL,UNIQUE(thread,bucket))",
  "CREATE VIRTUAL TABLE IF NOT EXISTS win_fts USING fts5(body,content='',contentless_delete=1,tokenize='unicode61')",
  "INSERT INTO win_fts(win_fts,rank) VALUES('secure-delete',1)",
  // per chat: the first seq committed while this core was on. Rows before it were said under a build that never flagged paused lines, so they are
  // never indexed (self-review H2: no flag is not the same as said while active)
  "CREATE TABLE IF NOT EXISTS win_since(thread TEXT PRIMARY KEY,since INTEGER NOT NULL) WITHOUT ROWID",
  // message ids of the windows a note forgotten by id was found in: never indexed again (ids only, no words; MAIN-RULING :13505 Q-C3)
  "CREATE TABLE IF NOT EXISTS win_hidden(id TEXT PRIMARY KEY) WITHOUT ROWID",
];
// the owner's lines of the turn a note was saved in directly (ids only): forgetting the note hides them (MAIN-RULING :13576 Q-C3b (a))
const SOURCE_DDL = "CREATE TABLE IF NOT EXISTS win_source(record TEXT NOT NULL,id TEXT NOT NULL,thread TEXT NOT NULL,PRIMARY KEY(record,id)) WITHOUT ROWID";
SCHEMA.push(SOURCE_DDL);

/** What the indexer needs from the live server; set by memory/routes.ts when the core is on. Null: nothing is indexed (switch off). */
export interface ChatWindowHost {
  core(): DatabaseSync | null;
  messages(): DatabaseSync;
  /** the place of a chat's rows, or null: not indexed (fails closed) */
  placeOf(threadId: string): string | null;
  /** the chat is left out of memory (settings exclusion) */
  excluded(threadId: string): boolean;
  /** every row of a window reads to this bot as stored (the read door's verdict: a revoked or withheld source never comes back) */
  shown(botId: string, threadId: string, ids: string[]): boolean;
  /** a turn is accepted and not yet dispatched: a tick writes nothing and re-arms */
  sendWaiting?(): boolean;
  /** the bots whose forgotten-phrase lists a chat's rows are checked against (C4d; a room's are all its members'), or null: not indexed */
  botsOf?(threadId: string): readonly string[] | null;
}
let host: ChatWindowHost | null = null;
const dirty = new Map<string, Set<number>>();
/** first seq committed per chat in this process, written to win_since by the next tick (INSERT OR IGNORE: the first one ever stays) */
const firstSeen = new Map<string, number>();
/** chats whose purge could not run (busy or broken core): retried first by every tick, and never answered from meanwhile */
const owedPurge = new Set<string>();
/** A start sweep is owed: `owedPurge` does not survive a restart, but a dropped window's tombstone in win_fts_data and the windows of a deleted
 * chat do, so the first tick after the core opens purges those chats and rewrites the segments (chatWindowsSweepAtStart; Astra e4f1096aae
 * High). Cleared only by the sweep's own recut when it proved it (a recut of another chat says nothing of these: Astra cd4b43b1fa High). */
let startSweep = false;
let timer: ReturnType<typeof setTimeout> | undefined, timerAt = 0;
/** r158 (a): after a failed win_fts rewrite the tick does not run the owed purge or the start sweep again before `retryAt` (1 s, doubled per
 * failure up to 60 s); a proven rewrite ends the wait. An owner's own call (a chat delete, a forget) is never held by it. */
let retryAt = 0, retryGap = 0;
function rewriteTried(proven: boolean) { retryGap = proven ? 0 : Math.min(retryGap ? retryGap * 2 : 1000, 60000); retryAt = proven ? 0 : Date.now() + retryGap; }
/** Counters the witnesses read (GET is not exposed; tests read them in-process). */
export const windowCounters = { ticks: 0, written: 0, maxPerTick: 0, rowsRead: 0, forgetRowsRead: 0 };
export function setChatWindowHost(next: ChatWindowHost | null) { host = next; dirty.clear(); firstSeen.clear(); owedPurge.clear(); startSweep = false; retryAt = 0; retryGap = 0; if (timer) { clearTimeout(timer); timer = undefined; } }

const ready = new WeakSet<DatabaseSync>();
// the postings of the index by window, for a forget's purge (chatWindowsRepurged); TEMP, so the core file's own schema does not change
const TERMS_VIEW = "CREATE VIRTUAL TABLE IF NOT EXISTS temp.win_terms USING fts5vocab(main, win_fts, instance)";
function schema(core: DatabaseSync) { if (!ready.has(core)) { for (const sql of [...SCHEMA, TERMS_VIEW]) core.exec(sql); ready.add(core); } return core; }

/** The term pattern of the search, on NFKC lower case; a CJK character is one term. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const run of text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []) {
    for (const piece of run.split(/(\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul})/u)) if (piece) out.push(piece);
  }
  return out;
}
/** One FTS token per term of one place: "p" + 16 hex of the place, "x", the term's UTF-8 in hex. Only [0-9a-z], so the unicode61 tokenizer can
 * never split it (Astra design pass, High 7: "alpha-secret" split into a scoped and an unscoped posting). */
export const placeKey = (place: string) => `p${createHash("sha256").update(place).digest("hex").slice(0, 16)}`;
export const scoped = (key: string, term: string) => `${key}x${Buffer.from(term, "utf8").toString("hex")}`;

/** The capture rule (memory/capture.ts captureMessage, kept): the owner's or a person's typed line, or a bot's final reply; never a row said
 * while memory was paused or off, a Murage line, a widget, a room-share copy, a sealed row or a queued line. */
export function eligible(message: Message): boolean {
  return recallVisible(message) && captureEligible(message);
}
function captureEligible(message: Message): boolean {
  if (!mayEverIndex(message) || !message.text?.trim() || message.memoryOff || isMurageVoice(message)) return false;
  const row = message as Message & { sealed?: unknown; sharedFrom?: unknown; roomShareId?: unknown; widget?: unknown };
  if (row.widget || row.sharedFrom || row.roomShareId || row.sealed) return false;
  // outside content (mail, a fetched page) is not indexed in this slice: the outside bit and its marking are NEXT (fails closed)
  const marks = message as Message & { emailDerived?: unknown; externalContent?: unknown; outsideDerived?: unknown };
  if (marks.emailDerived || marks.externalContent || marks.outsideDerived) return false;
  // this slice indexes the owner's own typed lines only: a bot's reply can rest on outside content (mail, a page) whose mark lives per turn in
  // process memory (email/external-marks.ts), so it is left out until the outside bit is built (self-review H3; fails closed)
  const typed = message as Message & { automation?: unknown };
  return message.role === "user" && !message.queued && !typed.automation && !notTheOwnersWords(message);
}
/** The part of `eligible` no later state of the row can change (its role and kind): a row failing it is never indexed, whatever happens to it.
 * A forget by id reads every row passing it (chatWindowsNotesForgotten B1), so widening `eligible` past it widens that read too. */
export function mayEverIndex(message: Message): boolean { return message.kind === "text" && message.role === "user"; }
const render = (rows: readonly Message[]) => rows.map(row => `${row.role === "user" ? "Owner" : "Bot"}: ${row.text!.trim()}`).join("\n");
/** A window's hash covers its ids and its words: the same words from other rows (a hidden row's twin) are another window (Astra :13550 :145). */
const hashOf = (rows: readonly Message[]) => createHash("sha256").update(`${rows.map(row => row.id).join(",")}\n${render(rows)}`).digest("hex").slice(0, 16);

type Row = { position: number; seq: number; message: Message };
function bucketRows(messages: DatabaseSync, threadId: string, bucket: number): Row[] {
  const rows = messages.prepare("SELECT rowid AS position, seq, json FROM messages WHERE thread_id=? AND seq>=? AND seq<? AND json_valid(json) ORDER BY seq LIMIT ?")
    .all(threadId, bucket * BUCKET, (bucket + 1) * BUCKET, BUCKET) as Array<{ position: number; seq: number; json: string }>;
  windowCounters.rowsRead += rows.length;
  // H219: a row the SQL calls valid JSON that is null (a restore, a hand edit) is no message: never indexed, never a throw in the tick
  return rows.flatMap(row => { const message = rowToMessage(row) as Message | null; return message ? [{ position: Number(row.position), seq: Number(row.seq), message }] : []; });
}

/** A committed or patched row of `threadId` at `seq` (message-db.ts, after the commit). Never throws, never writes. `added`: a new row (not a
 * patch, not a re-cut), the only kind that may seed the chat's fence. */
export function chatRowCommitted(threadId: string, seq: number | undefined, added = false) {
  if (!host || typeof seq !== "number") return;
  try {
    const set = dirty.get(threadId) ?? new Set<number>();
    set.add(Math.floor(seq / BUCKET)); dirty.set(threadId, set);
    // only a new row that is the chat's newest seeds its fence: a patch (even of the newest row), a row put in before others or a re-insert
    // carries an old seq, and the unflagged history at or after it was never proven said while memory was active (Astra a2379b81ea High 2)
    if (added && !firstSeen.has(threadId) && seq >= Number(host.messages().prepare("SELECT max(seq) AS seq FROM messages WHERE thread_id=?").get(threadId)?.seq ?? Infinity)) firstSeen.set(threadId, seq);
    arm();
  } catch { /* the next commit marks it again */ }
}
/** r15 (Astra/Fable NOTE on d67e39822a): a timer armed for the rewrite wait (up to 60 s) is moved up when a new line makes a chat dirty, so a
 * lasting fault never holds new lines out of the index for the whole wait; a timer already due sooner is kept (one timer, never chained). */
function arm() {
  if (!dirty.size && !owedPurge.size && !startSweep) return;
  const at = Date.now() + (dirty.size ? TICK_MS : Math.max(TICK_MS, retryAt - Date.now()));
  if (timer) { if (timerAt <= at) return; clearTimeout(timer); }
  timerAt = at; timer = setTimeout(tick, at - Date.now()); timer.unref?.();
}

/** One tick: at most TICK_WINDOWS buckets, one transaction; re-armed by a timer after it ends, never chained. */
function tick() {
  timer = undefined;
  const live = host, core = live?.core();
  // a closed core keeps what is owed (the chat delete still names it); the next commit, forget or start arms the tick again
  if (!live || !core) { dirty.clear(); if (!live) { owedPurge.clear(); startSweep = false; } return; }
  if (live.sendWaiting?.()) { arm(); return; }
  // background work never waits on a held core file: a busy lock or truncate answers at once and the next tick tries again, so a reader that
  // holds the core through a start cannot stall the server with the start sweep's retries (C1-KILL-HELD memcore.db)
  // (a core that cannot answer is retried by the next tick, never thrown from the timer)
  let wait: number;
  try { wait = Number((core.prepare("PRAGMA busy_timeout").get() as { timeout?: number } | undefined)?.timeout ?? 0); core.exec("PRAGMA busy_timeout=0"); }
  catch { arm(); return; }
  try { tickOn(live, core); } finally { try { core.exec(`PRAGMA busy_timeout=${wait}`); } catch { /* the next open sets it again */ } }
}
function tickOn(live: ChatWindowHost, core: DatabaseSync) {
  const due = Date.now() >= retryAt;
  if (startSweep && due) {
    // a purge that never committed (its transaction could not start, the core was closed) left no tombstone: the windows of a chat with no
    // row left in messages.db are the mark, one keyed read per chat with a window (Astra 1e75413a54 High)
    try {
      const rowOf = live.messages().prepare("SELECT 1 FROM messages WHERE thread_id=? LIMIT 1");
      startSweep = !purge(schema(core), (core.prepare("SELECT DISTINCT thread FROM win").all() as Array<{ thread: string }>).map(row => row.thread).filter(thread => !rowOf.get(thread)));
    } catch { /* stays owed: recut re-arms */ }
    if (!dirty.size && !owedPurge.size) { arm(); return; }
  }
  windowCounters.ticks++;
  const work: Array<[string, number]> = [];
  for (const [thread, buckets] of dirty) { for (const bucket of buckets) { if (work.length >= TICK_WINDOWS) break; work.push([thread, bucket]); } if (work.length >= TICK_WINDOWS) break; }
  try {
    schema(core);
    if (owedPurge.size && due) purge(core, [...owedPurge]);
    core.exec("BEGIN IMMEDIATE");
    try {
      const since = core.prepare("INSERT OR IGNORE INTO win_since(thread,since) VALUES(?,?)");
      for (const [thread] of work) { const first = firstSeen.get(thread); if (first !== undefined) since.run(thread, first); }
      for (const [thread, bucket] of work) writeBucket(core, live, thread, bucket);
      core.exec("COMMIT");
    }
    catch (error) { core.exec("ROLLBACK"); throw error; }
    for (const [thread, bucket] of work) { const set = dirty.get(thread); set?.delete(bucket); if (set && !set.size) dirty.delete(thread); }
    windowCounters.written += work.length; windowCounters.maxPerTick = Math.max(windowCounters.maxPerTick, work.length);
  } catch { /* stays dirty: the next tick retries */ }
  arm();
}

function dropWindow(core: DatabaseSync, id: number) {
  core.prepare("DELETE FROM win_fts WHERE rowid=?").run(id);
  core.prepare("DELETE FROM win WHERE id=?").run(id);
}
function writeBucket(core: DatabaseSync, live: ChatWindowHost, thread: string, bucket: number) {
  const old = core.prepare("SELECT id,hash,place FROM win WHERE thread=? AND bucket=?").get(thread, bucket) as { id: number; hash: string; place: string } | undefined;
  const place = live.placeOf(thread);
  const since = Number((core.prepare("SELECT since FROM win_since WHERE thread=?").get(thread) as { since?: number } | undefined)?.since ?? Infinity);
  const hidden = core.prepare("SELECT 1 FROM win_hidden WHERE id=?");
  // C4d: a line holding a phrase on the bot's forgotten list is not indexed again (MAIN-RULING 2026-12-01T08:08Z (5), as consolidation)
  const bots = live.botsOf ? live.botsOf(thread) : [];
  // a line a word Forget recorded is never indexed again: the window is re-cut through the one engine-input filter (forget-refs.ts)
  const forgotten = place && bots !== null ? forgottenForEngine(live.messages(), thread) : undefined;
  const rows = place && bots !== null && !live.excluded(thread) ? bucketRows(live.messages(), thread, bucket).filter(row => row.seq >= since && eligible(row.message) && !hidden.get(row.message.id)
    && !forgotten?.message(row.message.id) && !bots.some(bot => holdsForgottenPhrase(live.messages(), bot, row.message.text!))) : [];
  // a look that changes nothing writes nothing; a window whose chat moved to another place is written anew (its tokens are the old place's: Astra 012fe589be High)
  if (old && rows.length && old.place === place && old.hash === hashOf(rows.map(row => row.message))) return;
  if (old) dropWindow(core, Number(old.id));
  if (!rows.length || !place) return;
  putWindow(core, thread, bucket, place, rows);
}
function putWindow(core: DatabaseSync, thread: string, bucket: number, place: string, rows: readonly Row[]) {
  // id = the first row's storage position: unique (buckets never share a row) and in the order things were written, so newest-first is rowid DESC
  const id = rows[0]!.position, key = placeKey(place), text = render(rows.map(row => row.message));
  dropWindow(core, id); // a storage position used again (a row deleted, a restore) never blocks the write
  core.prepare("INSERT INTO win(id,thread,bucket,place,ids,hash) VALUES(?,?,?,?,?,?)").run(id, thread, bucket, place, JSON.stringify(rows.map(row => row.message.id)), hashOf(rows.map(row => row.message)));
  core.prepare("INSERT INTO win_fts(rowid,body) VALUES(?,?)").run(id, [...new Set(terms(text))].map(term => scoped(key, term)).join(" "));
}

/** The chat is gone or its words were rewritten (delete, phrase forget): every window of it whose rows changed goes now and is cut again from the
 * rows as they are (a deleted chat has none), in one transaction, under FTS secure-delete, then a truncate checkpoint. */
export function chatWindowsPurged(threadIds: readonly string[]) {
  if (!host || !threadIds.length) return;
  // never throws into the chat write that called it (self-review H1): a purge that cannot run now is owed, retried by the next tick, and the
  // chat's windows are not answered from meanwhile
  try { const core = host.core(); if (!core) throw new Error("core not open"); purge(schema(core), threadIds); }
  catch { for (const thread of threadIds) owedPurge.add(thread); arm(); }
}
/** A purge this process still owes (its segment rewrite failed, its truncate was busy, or it could not run): the chat delete's answer names it
 * as a local memory leftover instead of answering clean (conversation-deletion.ts); the next tick retries it (Astra 51dc8e9857 High). */
export function chatWindowsPurgeOwed(): boolean { return owedPurge.size > 0; }
/** Server start, right after the core file opened (memory/routes.ts memcoreOpenAtStart): a purge owed before a stop is finished by the next tick. */
export function chatWindowsSweepAtStart(): void { if (host) { startSweep = true; arm(); } }
/** Run by every forget answer before it says stored (door.ts; a replayed key, or a new key for words a lost purge left; a restart loses
 * `owedPurge`, so that set is a hint, never the proof; MAIN-RULING Q-C4 (c)):
 * every chat with a window that may hold `phrase` and every chat still owed is purged now, then the truncate checkpoint. True only when
 * that purge ran in this call and its truncate completed; nothing is persisted for it. It reads every posting of the index (a forget is rare). */
export function chatWindowsRepurged(phrase: string | undefined, every = false): boolean {
  const live = host, core = live?.core();
  if (!live) return true; // switch off: this process indexes nothing and owes nothing
  if (!core) return false;
  try {
    schema(core);
    const threads = new Set(owedPurge);
    // a forget of a phrase or of words looks at every chat with a window: the forget's matcher folds spellings (an apostrophe variant, a sigma,
    // NFKC) that the index tokens keep apart, so no token lookup can name the windows (Astra 032b154686 H1, a725ab79ad). purge re-cuts only the
    // windows whose own rows changed or hold a forgotten phrase; every other window is left as it is (MAIN-RULING :13473)
    const found = phrase !== undefined || every ? core.prepare("SELECT DISTINCT thread FROM win").all() : [];
    for (const { thread } of found as Array<{ thread: string }>) threads.add(thread);
    return purge(core, [...threads]) && !owedPurge.size;
  } catch { return false; }
}
function purge(core: DatabaseSync, threadIds: readonly string[]): boolean {
  // each window is cut again from the rows as they are now, in the same transaction (a re-cut left to the in-memory dirty set is lost by a
  // restart): one whose OWN rows (its ids, the hydrate check) changed goes and is written anew; one whose own rows did not is not touched, also
  // when a later line of its bucket still waits for its tick, so a forget with nothing to look up, which reaches every chat, changes only the
  // forgotten chats' windows (Astra fe9dee5cd9 High, MAIN-RULING :13473; Astra :13496, MAIN-RULING :13505)
  const read = core.prepare("SELECT bucket,ids,hash FROM win WHERE thread=?");
  return recut(core, threadIds, live => { for (const thread of threadIds) for (const row of read.all(thread) as Array<{ bucket: number; ids: string; hash: string }>) {
    if (!ownRows(core, live, thread, Number(row.bucket), row.ids, row.hash)?.complete) writeBucket(core, live, thread, Number(row.bucket));
  } });
}
/** Verify the published window against live rows before projecting out any rows flagged since it was cut. */
function ownRows(core: DatabaseSync, live: ChatWindowHost, thread: string, bucket: number, idsJson: string, hash: string): { rows: Row[]; complete: boolean } | null {
  const ids = JSON.parse(idsJson) as string[], wanted = new Set(ids), hidden = core.prepare("SELECT 1 FROM win_hidden WHERE id=?");
  if (ids.some(id => hidden.get(id))) return null;
  const rows = bucketRows(live.messages(), thread, bucket).filter(entry => wanted.has(entry.message.id) && captureEligible(entry.message));
  if (rows.length !== ids.length || hashOf(rows.map(entry => entry.message)) !== hash) return null;
  // the rule writeBucket writes by: a row holding a phrase one of the chat's bots forgot is not the window's any more (a room's line is not
  // rewritten by a member's forget, so its words stay; Astra 2364edb1d6 High)
  const bots = live.botsOf ? live.botsOf(thread) : [];
  if (bots === null || rows.some(entry => bots.some(bot => holdsForgottenPhrase(live.messages(), bot, entry.message.text!)))) return null;
  const visible = rows.filter(entry => recallVisible(entry.message));
  return { rows: visible, complete: visible.length === rows.length };
}
/** A note saved in the owner's own typed turn (door.ts, the direct save and the held save, each only on the call that created the row, inside
 * that transaction, on the core file): `ids` are the owner lines the turn's dispatch was started with (index.ts S2, never the chat read by
 * position; ids only, no words). Forgetting the note by id hides them (MAIN-RULING :13576 Q-C3b (a); DESIGN-CAPTURE-FORGETID-1026 rev4 A3/A4). */
export function chatWindowsNoteSaved(core: DatabaseSync, record: string, threadId: string, ids: readonly string[]): void {
  if (!host) return;
  core.exec(SOURCE_DDL); // inside the save's transaction: never cached as made (a rolled back save takes the table with it)
  const add = core.prepare("INSERT OR IGNORE INTO win_source(record,id,thread) VALUES(?,?,?)");
  for (const id of ids) add.run(record, id, threadId);
}
/** A held save the owner declined: its source lines are not kept (rev4 A3). Inside the decline's transaction; nothing when the table never was. */
export function chatWindowsSourceDropped(core: DatabaseSync, record: string): void {
  if (core.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='win_source'").get()) core.prepare("DELETE FROM win_source WHERE record=?").run(record);
}
/**
 * A FORGET'S CHAT LINES IN A STOPPED FOLDER (DESKTOP-RESTORE-REGRESSION-1026). The offline half of chatWindowsNotesForgotten and
 * chatWindowsLinesForgotten, for a core file no server has open (no host is read): a restore's carry (memcore/restore-forgets.ts
 * carryCoreForgets, carryHiddenLines) brings in a core from a backup taken before the Forget, which still holds the forgotten note's captured
 * source (win_source) and the windows indexing its lines, so the bot's recall read the fact back from chat. Owners: these two functions = lane
 * cl-desktoprestore-src1 (MC63); their restore-side callers = cl-port-memcorerestore1 / cl-memcorerestore1 (restore-forgets.ts); liveforget
 * stage 2 ("captured source payloads", not built) reuses forgetNoteSourcesOffline. Both run inside the caller's transaction on `core` (secure
 * delete is the caller's). `messages`: that folder's messages.db, read only; null, or one with no messages table = no lines to read.
 *
 * hideChatLinesOffline: `ids` are hidden for good (win_hidden, ids only), and every window holding one is cut again from those of its other
 * lines that messages.db still holds and that may still be indexed (eligible, not hidden; the place it was cut for is kept; recall checks each
 * row again when it answers, ownRows), or dropped with its tokens when none is left or no lines can be read (its bucket's next commit cuts it
 * again). A line that went or became withheld since the cut never takes its neighbours' recall with it (Astra desktoprestore-src1 3: a count
 * check dropped the whole window, and with no posting left nothing ever cut it again). So a forgotten line's words leave the index now, and a
 * kept line beside it keeps its recall. Answers how many ids were new.
 */
export function hideChatLinesOffline(core: DatabaseSync, messages: DatabaseSync | null, ids: ReadonlySet<string>): number {
  if (!ids.size) return 0;
  core.exec("CREATE TABLE IF NOT EXISTS win_hidden(id TEXT PRIMARY KEY) WITHOUT ROWID");
  const add = core.prepare("INSERT OR IGNORE INTO win_hidden(id) VALUES(?)");
  let added = 0;
  for (const id of ids) added += Number(add.run(id).changes);
  if (!table(core, "win")) return added;
  const lines = messages && table(messages, "messages") ? messages : null, hidden = core.prepare("SELECT 1 FROM win_hidden WHERE id=?");
  for (const win of core.prepare("SELECT id,thread,bucket,place,ids FROM win").all() as Array<{ id: number; thread: string; bucket: number; place: string; ids: string }>) {
    const held = JSON.parse(String(win.ids)) as string[];
    if (!held.some(id => ids.has(id))) continue;
    dropWindow(core, Number(win.id));
    const kept = new Set(held.filter(id => !ids.has(id) && !hidden.get(id)));
    if (!lines || !kept.size) continue;
    const rows = bucketRows(lines, String(win.thread), Number(win.bucket)).filter(entry => kept.has(entry.message.id) && eligible(entry.message));
    if (rows.length) putWindow(core, String(win.thread), Number(win.bucket), String(win.place), rows);
  }
  return added;
}
/**
 * forgetNoteSourcesOffline: notes taken out of a stopped core (`byId`: forgotten by their own or their record's id; else by a phrase, whose
 * rewrite of the chat lines is the start's owed pass) keep no source link (win_source). For a note forgotten by id, as the live forget by id:
 * every line saved under its record, and every owner line from a chat's fence on holding ALL its words in its own place, is hidden with
 * hideChatLinesOffline. A chat's place is what this stopped folder says of it: its windows, and the chat a note, waiting save or entry of a
 * known place was saved from (win_source). A chat it cannot place is not the note's: it matches no place, so another bot's line holding the
 * same words keeps its recall (Astra desktoprestore-src1 4). The cost: such a chat (one with a fence and no window, e.g. left out of memory)
 * keeps a paraphrase of the note that its next cut may index; the lines the note was saved from are hidden wherever they are. Read BEFORE the
 * notes go (the caller passes each note's record, place and text). The words are not kept. Answers the ids hidden (the caller keeps them,
 * restore-forgets.ts) and the win_source rows still there for those records (the caller refuses unless 0).
 */
export function forgetNoteSourcesOffline(core: DatabaseSync, messages: DatabaseSync | null, notes: ReadonlyArray<{ record: string; byId: boolean; place: string; text: string }>): { hidden: ReadonlySet<string>; left: number } {
  if (!notes.length || !table(core, "win_source")) return { hidden: new Set(), left: 0 };
  const hide = new Set<string>(), sources = core.prepare("SELECT id FROM win_source WHERE record=?");
  const lines = messages && table(messages, "messages") ? messages : null;
  const placesOf = new Map<string, Set<string>>();
  const placed = (thread: string, place: string) => { const set = placesOf.get(thread) ?? new Set<string>(); set.add(place); placesOf.set(thread, set); };
  if (table(core, "win")) for (const row of core.prepare("SELECT DISTINCT thread,place FROM win").all() as Array<{ thread: string; place: string }>) placed(String(row.thread), String(row.place));
  for (const [owner, place] of [["notes", "place"], ["held", "place"], ["entries", "scope_id"]] as const) if (table(core, owner)) {
    const key = owner === "entries" ? "id" : "record";
    for (const row of core.prepare(`SELECT DISTINCT s.thread AS thread,o.${place} AS place FROM win_source s JOIN ${owner} o ON o.${key}=s.record`).all() as Array<{ thread: string; place: string }>) placed(String(row.thread), String(row.place));
  }
  const fences = table(core, "win_since") ? core.prepare("SELECT thread,since FROM win_since").all() as Array<{ thread: string; since: number }> : [];
  const rowsFrom = lines?.prepare("SELECT json FROM messages WHERE thread_id=? AND seq>=? AND json_valid(json) ORDER BY seq");
  for (const note of notes) {
    if (!note.byId) continue;
    for (const row of sources.all(note.record) as Array<{ id: string }>) hide.add(String(row.id));
    const words = [...new Set(terms(note.text))];
    if (!words.length || !rowsFrom) continue;
    for (const { thread, since } of fences) {
      if (!placesOf.get(String(thread))?.has(note.place)) continue;
      for (const { json } of rowsFrom.iterate(String(thread), Number(since)) as Iterable<{ json: string }>) {
        const message = rowToMessage({ json }) as Message | null;
        if (!message || !mayEverIndex(message)) continue;
        const held = new Set(terms(message.text ?? ""));
        if (words.every(word => held.has(word))) hide.add(message.id);
      }
    }
  }
  const unlink = core.prepare("DELETE FROM win_source WHERE record=?");
  for (const note of notes) unlink.run(note.record);
  hideChatLinesOffline(core, messages, hide);
  const left = notes.reduce((sum, note) => sum + (sources.all(note.record) as unknown[]).length, 0);
  return { hidden: hide, left };
}
const table = (db: DatabaseSync, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
/** Notes about to be forgotten by id (door.ts, both doors, BEFORE the notes go): the lines each was saved from (win_source) and, in the
 * note's own place only, every line holding ALL of the note's words are hidden for good, and each window holding one is cut again without
 * it, in one transaction, then the truncate checkpoint (MAIN-RULING :13505 Q-C3, :13576 Q-C3b (a)). Only those lines: a window's other lines,
 * other places and other bots keep their recall (FABLE :13552 NEW HIGH 2). Throws when that transaction did not commit (the door then
 * forgets nothing: a replay of a forget whose note went could never find the lines again). False: committed, but the truncate is busy, so
 * the chats stay owed (not answered from, purged by the next tick or the replay's chatWindowsRepurged). The words are not kept. */
export function chatWindowsNotesForgotten(notes: ReadonlyArray<{ record: string; place: string; text: string }>, committed?: () => void): boolean {
  const live = host, core = live?.core();
  if (!live || !notes.length) return true;
  if (!core) throw new Error("core not open");
  schema(core);
  const hide = new Map<string, string>(); // message id -> its chat
  const sources = core.prepare("SELECT id,thread FROM win_source WHERE record=?");
  // rev4 B1: the chat rows themselves, not the index or the in-process dirty set (a tick lost by a restart, an excluded chat, a queued line, a
  // chat's first row are in neither). A row can only ever be indexed when its chat has a fence (win_since, or firstSeen about to become one)
  // and its seq is at or after it, so that is the set read: every chat of the note's place with a fence, every row from the fence on that
  // could ever pass eligible(). Not filtered by excluded, queued or memoryOff: hiding the id of a row never indexed costs one id.
  const fences = new Map<string, number>(firstSeen);
  for (const row of core.prepare("SELECT thread,since FROM win_since").all() as Array<{ thread: string; since: number }>) fences.set(String(row.thread), Number(row.since));
  const placed = new Map<string, string | null>(), placeOf = (thread: string) => { if (!placed.has(thread)) placed.set(thread, live.placeOf(thread)); return placed.get(thread)!; };
  const rowsFrom = live.messages().prepare("SELECT json FROM messages WHERE thread_id=? AND seq>=? AND json_valid(json) ORDER BY seq");
  for (const note of notes) {
    for (const row of sources.all(note.record) as Array<{ id: string; thread: string }>) hide.set(String(row.id), String(row.thread));
    // every word, short ones too ("dog is Rex", FABLE :13552 NEW HIGH 1): one line must hold them all (a line holding only some is not the
    // note's, Astra c8fbc06e23 High)
    const words = [...new Set(terms(note.text))];
    if (!words.length) continue;
    const holdsAll = (message: Message) => { const held = new Set(terms(message.text ?? "")); return words.every(word => held.has(word)); };
    for (const [thread, since] of fences) {
      if (placeOf(thread) !== note.place) continue;
      for (const { json } of rowsFrom.iterate(thread, since) as Iterable<{ json: string }>) {
        const message = rowToMessage({ json }) as Message | null;
        windowCounters.forgetRowsRead++;
        if (!message) continue; // H219: a null row hides nothing and never refuses the forget
        // mayEverIndex, not eligible(): wider, so a queued/excluded row is hidden too (M-ELIG equivalent on every live path, MAIN-RULING W-D3)
        if (mayEverIndex(message) && holdsAll(message)) hide.set(message.id, thread);
      }
    }
  }
  // rev4 B3: a chat whose windows sit under a note's place, or whose place no longer resolves or moved (a chat or task deleted where a crash
  // lost the purge, roster still listing it or not), has each window checked against its own rows and cut again when they went or changed
  const notePlaces = new Set(notes.map(note => note.place)), stale = new Set<string>();
  for (const row of core.prepare("SELECT DISTINCT thread,place FROM win").all() as Array<{ thread: string; place: string }>) {
    if (notePlaces.has(String(row.place)) || placeOf(String(row.thread)) !== String(row.place)) stale.add(String(row.thread));
  }
  const threads = [...new Set([...hide.values(), ...stale])];
  // rev4 B2: one transaction also when nothing was found to hide (B3 is in it); a throw means the door forgets nothing
  return recut(core, threads, live => {
    const add = core.prepare("INSERT OR IGNORE INTO win_hidden(id) VALUES(?)"), wins = core.prepare("SELECT bucket,ids,hash,place FROM win WHERE thread=?");
    let hidden = 0;
    for (const id of hide.keys()) hidden += Number(add.run(id).changes);
    core.exec(SOURCE_DDL);
    const drop = core.prepare("DELETE FROM win_source WHERE record=?");
    for (const note of notes) drop.run(note.record);
    for (const thread of threads) for (const win of wins.all(thread) as Array<{ bucket: number; ids: string; hash: string; place: string }>) {
      if ((JSON.parse(win.ids) as string[]).some(id => hide.has(id)) || placeOf(thread) !== String(win.place) || !ownRows(core, live, thread, Number(win.bucket), win.ids, win.hash)?.complete) writeBucket(core, live, thread, Number(win.bucket));
    }
    return hidden > 0;
  }, committed);
}
/** Section C (SEAN YES :15131, R1 of DESIGN-CAPTURE-FORGETID-1026): after a forget by id answered stored, the owner's lines still recallable
 * in each forgotten note's place that hold one of its words (the same fact in other words: "remember my dog" + steered "his name is Rex").
 * Read through the index the recall reads (win_fts, the note's place key), then each hit window's own rows (ownRows: eligible, not hidden, not
 * changed). A line is listed when it holds at least half of the note's key words (its words less the recall's stopwords, memory/index-reader.ts):
 * one shared common word never lists a line (self-review r23 High). Listed only: nothing is hidden here; the owner's one action hides exactly the
 * listed ids (chatWindowsLinesForgotten). */
export function chatWindowsAlsoRemembered(notes: ReadonlyArray<{ place: string; text: string }>, limit = 10): Array<{ id: string; threadId: string; text: string }> {
  const live = host, core = live?.core();
  if (!live || !core) return [];
  schema(core);
  const out = new Map<string, { id: string; threadId: string; text: string }>(), read = core.prepare("SELECT thread,bucket,place,ids,hash FROM win WHERE id=?");
  for (const note of notes) {
    // the note's key words: not a stopword of the recall, not one Latin letter (the "s" of "owner's"); "owner" and "bot" are also the render's
    // line labels, so every window holds them
    const words = [...new Set(terms(note.text))].filter(word => !recallStopword(word) && !/^\p{Script=Latin}$/u.test(word) && word !== "owner" && word !== "bot").slice(0, TERMS);
    const needed = Math.ceil(words.length / 2);
    if (!words.length) continue;
    const key = placeKey(note.place), match = words.map(word => `"${scoped(key, word)}"`).join(" OR ");
    for (const { rowid } of core.prepare("SELECT rowid FROM win_fts WHERE win_fts MATCH ? ORDER BY rowid DESC LIMIT ?").all(match, PER_TERM) as Array<{ rowid: number }>) {
      const win = read.get(rowid) as { thread: string; bucket: number; place: string; ids: string; hash: string } | undefined;
      if (!win || win.place !== note.place || owedPurge.has(win.thread) || live.excluded(win.thread) || live.placeOf(win.thread) !== win.place) continue;
      const own = ownRows(core, live, win.thread, Number(win.bucket), win.ids, win.hash);
      for (const { message } of own?.rows ?? []) {
        if (message.role !== "user" || out.has(message.id)) continue;
        const held = new Set(terms(message.text ?? ""));
        if (words.filter(word => held.has(word)).length >= needed) out.set(message.id, { id: message.id, threadId: win.thread, text: message.text!.trim() });
        if (out.size >= limit) return [...out.values()];
      }
    }
  }
  return [...out.values()];
}
/** Whether a line was hidden for good (win_hidden): by "Forget these too" or with a forgotten note. undefined when the core cannot be read now. */
export function chatLineHidden(id: string): boolean | undefined {
  const core = host?.core();
  if (!core) return undefined;
  schema(core);
  return Boolean(core.prepare("SELECT 1 FROM win_hidden WHERE id=?").get(id));
}
/** The owner's "Forget these too" (section C): exactly the listed lines are hidden for good and each window holding one is cut again without it,
 * in one transaction, then the truncate checkpoint (as chatWindowsNotesForgotten B1, by id: no word match). A listed id that is not an owner
 * line of that chat any more hides nothing. Throws when the transaction did not commit; false when the truncate was busy. */
export function chatWindowsLinesForgotten(lines: ReadonlyArray<{ id: string; threadId: string }>, committed?: () => void): boolean {
  const live = host, core = live?.core();
  if (!live) return true;
  if (!core) throw new Error("core not open");
  schema(core);
  const row = live.messages().prepare("SELECT json FROM messages WHERE thread_id=? AND id=? AND json_valid(json)");
  const hide = new Map<string, string>();
  for (const line of lines) {
    const found = row.get(line.threadId, line.id) as { json: string } | undefined;
    // H219: through the one decoder; a row the SQL calls valid JSON that is null (a restore, a hand edit) hides nothing and never
    // refuses the forget of the other listed lines
    const message = found ? rowToMessage(found) as Message | null : null;
    if (message && mayEverIndex(message)) hide.set(line.id, line.threadId);
  }
  const threads = [...new Set(hide.values())];
  return recut(core, threads, live => {
    const add = core.prepare("INSERT OR IGNORE INTO win_hidden(id) VALUES(?)"), wins = core.prepare("SELECT bucket,ids FROM win WHERE thread=?");
    let hidden = 0;
    for (const id of hide.keys()) hidden += Number(add.run(id).changes);
    for (const thread of threads) for (const win of wins.all(thread) as Array<{ bucket: number; ids: string }>) {
      if ((JSON.parse(win.ids) as string[]).some(id => hide.has(id))) writeBucket(core, live, thread, Number(win.bucket));
    }
    return hidden > 0;
  }, committed);
}
function recut(core: DatabaseSync, threadIds: readonly string[], body: (live: ChatWindowHost) => boolean | void, committed?: () => void): boolean {
  core.exec("BEGIN IMMEDIATE");
  let hidden: boolean | void, rewrote = false;
  try {
    const live = host; if (!live) throw new Error("switch off");
    hidden = body(live);
    // H289a: a dropped window's DELETE only writes a tombstone (contentless_delete), its tokens stay on win_fts leaf pages until their segment
    // is rewritten; every segment is rewritten in this transaction (index.ts rewriteFtsSegments), so a stop leaves nothing done or all of it.
    // A rewrite that is not proven rolls the whole purge back, so no window is dropped with its tokens left on disk: the chats stay owed, a
    // chat delete names the leftover, a forget answers retry, and the start sweep finds the deleted chat's windows (MAIN-RULING :44009)
    const tombstoned = Boolean(core.prepare("SELECT 1 FROM win_fts_data WHERE id>=9007199254740992 LIMIT 1").get()); // none: nothing to rewrite
    // a rewrite is done only once it commits: a fault at the optimize, its proof or the COMMIT (a full disk) starts the tick's wait (r158 (a))
    rewrote = tombstoned;
    if (tombstoned && !rewriteFtsSegments(core, "win_fts")) throw new Error("segment rewrite not proven");
    core.exec("COMMIT");
    if (rewrote) rewriteTried(true);
  } catch (error) { if (rewrote) rewriteTried(false); core.exec("ROLLBACK"); throw error; }
  if (hidden) committed?.();
  // the purge is done only when no dropped window's tokens are left and the truncate completes: a busy one (a reader holds the file) keeps the
  // chats owed, so the forget does not answer stored while the old pages still hold the tokens (Astra a2379b81ea High 1)
  const flushed = Number((core.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined)?.busy ?? 1) === 0;
  for (const thread of threadIds) { if (flushed) owedPurge.delete(thread); else owedPurge.add(thread); }
  arm();
  return flushed;
}

export interface WindowHit { id: number; thread: string; firstSeq: number; place: string; text: string }
/** Fixed work: one statement per query term over the reader's place keys, newest first, at most PER_TERM rows each; no bm25() (its corpus
 * counts grow with history). Score = sum of ln(1 + PER_TERM / rows the term returned); ties to the newest; the newest hit always keeps a slot
 * (Astra design pass High 8: a later correction is never crowded out). Then hydrate: rows read back by id, eligible again, same hash, place
 * still readable, every row shown to this bot by the read door; anything else drops out. */
export function searchWindows(query: string, readable: readonly string[], limit: number, botId: string, skip?: (hit: { thread: string; bucket: number }) => boolean): WindowHit[] {
  const live = host, core = live?.core();
  if (!live || !core || !readable.length) return [];
  schema(core);
  const keys = readable.map(placeKey);
  const score = new Map<number, number>();
  const queryTerms = [...new Set(terms(query))].slice(0, TERMS);
  for (const term of queryTerms) {
    const match = keys.map(key => `"${scoped(key, term)}"`).join(" OR ");
    const ids = (core.prepare("SELECT rowid FROM win_fts WHERE win_fts MATCH ? ORDER BY rowid DESC LIMIT ?").all(match, PER_TERM) as Array<{ rowid: number }>).map(row => Number(row.rowid));
    const weight = Math.log(1 + PER_TERM / Math.max(1, ids.length));
    for (const id of ids) score.set(id, (score.get(id) ?? 0) + weight);
  }
  const ranked = [...score].sort((a, b) => b[1] - a[1] || b[0] - a[0]).map(([id]) => id);
  const newest = Math.max(...score.keys());
  const order = ranked.includes(newest) ? [newest, ...ranked.filter(id => id !== newest)] : ranked;
  const allowed = new Set(readable), read = core.prepare("SELECT thread,bucket,place,ids,hash FROM win WHERE id=?");
  const out: WindowHit[] = [];
  let tried = 0;
  for (const id of order) {
    if (out.length >= limit || tried++ >= 4 * limit) break; // hydrate work is bounded by the answer size, not by the hits
    const row = read.get(id) as { thread: string; bucket: number; place: string; ids: string; hash: string } | undefined;
    if (!row || owedPurge.has(row.thread) || !allowed.has(row.place) || skip?.({ thread: row.thread, bucket: Number(row.bucket) })) continue;
    if (live.excluded(row.thread) || live.placeOf(row.thread) !== row.place) { chatRowCommitted(row.thread, Number(row.bucket) * BUCKET); continue; }
    const own = ownRows(core, live, row.thread, Number(row.bucket), row.ids, row.hash);
    if (!own?.complete) chatRowCommitted(row.thread, Number(row.bucket) * BUCKET);
    const first = own?.rows[0];
    if (!own || !first) continue;
    const visible = own.rows.map(entry => entry.message), text = render(visible);
    // An old posting for a newly flagged row cannot match a query by itself: only the visible rows' own words count, never the rendered
    // labels, so "owner <hidden word>" cannot rank a visible window by the hidden row's posting
    if (!own.complete && !terms(visible.map(message => message.text!).join("\n")).some(term => queryTerms.includes(term))) continue;
    try { if (!live.shown(botId, row.thread, visible.map(message => message.id))) continue; } catch { continue; }
    out.push({ id: own.complete ? id : first.position, thread: row.thread, firstSeq: first.seq, place: row.place, text });
  }
  return out;
}
