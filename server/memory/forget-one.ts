// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ONE FORGET, BY STOPPING FIRST (_small/DESIGN-FORGETONE2-1026.md rev 5d sections 1 and 2; MAIN-RULING :13369).
// Owners: this file = q1025-memraw-forget; the Stop path it calls (server/index.ts stopBotEverywhere) = unchanged by this design, OPEN
// NO-OWNER for a defect a witness finds in it; core note store (memcore/index.ts, memcore/door.ts) = q1025-memcore; rulings = MAIN.
// forgetOne(words, reach): stop every live turn of the bots in reach (confirmed), then delete in messages.db (one transaction, with a
// word-free call row), then in the core file, then scrub messages.db's log, then the notebook, then delete the call row. A crash between
// the call row and its delete is finished by finishOwedForgets() at the next start, before the first turn.
// Not built yet in this checkpoint (r34): the result row (section 3), T7 routine run records, T8 queued text, T2 old store words,
// the stuck check on the writer routes beyond the turn start. See q1025-memraw-forget-r34/NEXT.md.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { database, transaction } from "../database.ts";
import { DATA_DIR } from "../config.ts";
import { memcoreOn, openMemcore, memcoreEpochsReload, memcoreFile } from "../memcore/door.ts";
import type { MemoryIndex } from "../memcore/index.ts";
import { chatWindowsRepurged } from "../memcore/chat-windows.ts";
import { BUMP_EPOCH_SQL } from "../memcore/note-store.ts";
import { executionStore } from "../execution-audience.ts";
import { forgetNotebookLines } from "../workspace.ts";
import { assertWalWriteAdmission, scrubWalAfterDelete, walReaderHolders } from "../wal-maintenance.ts";
import { clearFreedPages, forgetVacuumOwed, forgetVacuumSettled, handBackFreePages } from "./root-set-compaction.ts";
import { holdWritersForIndexBuild, isDatabaseBusy, OWNER_SEND_QUEUE_MS } from "../db-busy.ts";
import { foldedView, holdsWords } from "./forget-match.ts";
import { FORGET_OWED, FORGET_OWED_DDL, holdsDigest, noteForgottenPhrases } from "./forgotten-phrases.ts";
import { forgetWordsInput } from "./forget-words.ts";
import { forgetCopyLinesHolding } from "./restore.ts";
import { forgottenLineKey, forgottenLineKeys } from "./line-keys.ts";
import { WORKSPACE_PLACE } from "../memcore/places.ts";
import { connectionHoldCode } from "./integrity-flags.ts";
import { MEMORY_OPEN_HOLD } from "./open-set-aside.ts";
import { cleanSetAside, setAsideRowInReach } from "./set-aside.ts";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { indexQuarantines } from "./index-quarantine.ts";

/** Reach: the tool's (one bot, the chat it was asked in) or the owner's Settings forget (every bot). */
export type ForgetReach = { botId: string; threadId: string } | "owner";
/** What server/index.ts lends this file: the bot-level Stop and the three lists it walks (rev 5d step 1). */
export interface ForgetStops {
  bots(): string[];
  /** `done` (DESIGN-FORGETFLUX-1026 R2): each run generation this call stopped (confirmed) is added, for `released` */
  stopBot(botId: string, done: Set<string>): Promise<{ stopped: number; unconfirmed: number }>;
  /** resolves once no run in `done` is still listed, or after the stop budget (8 s) */
  released(done: Set<string>): Promise<void>;
  /** chats where a turn of the bot is live now: direct runs, room claims, room speakers */
  liveChats(botId: string): string[];
  /** The approved restore's retained original takes the core Forget before this request finishes. */
  settleOriginal?(): void;
  /** the gate opened again: queued room work is pumped (index.ts room dispatcher) */
  ended(): void;
}
let stops: ForgetStops | null = null;
export const setForgetStops = (port: ForgetStops): void => { stops = port; };

// THE GATE (section 1; DESIGN-FORGETSTART-1026 rev 1 rule 2): "running" is one variable for every bot; a bot is held ("stuck") only while a
// call row of an unfinished forget names it (`*` = every bot). `held` is recomputed from the rows after every pass (start, Retry, a live
// forget's step 6), never set by hand; the log row ('') holds nobody.
let running = false;
let held = new Map<string, string>(); // bot (or "*") -> the part that failed in the last pass ("notebook" | "core"), for the card
let ended: Promise<void> = Promise.resolve();
const busy = (message: string) => Object.assign(new Error(`memory_busy: ${message}`), { status: 409, code: "memory_busy" });
const botName = (bot: string) => executionStore()?.bots.find(entry => entry.id === bot)?.name || "";
// Rev 1 (e) send refusal (SR22, Sean YES :21626), the same words the Memory card's Try again answers in Settings; a caller with no bot id
// (held while any bot is) names no bot
const heldLine = (bot: string) => `${botName(bot) || "This bot"} is paused until a forget is finished. Open Settings > Memory and choose Try again.`;
/** A bot with no id (a caller that cannot name one) is held while any bot is (fail closed). */
const isHeld = (bot?: string) => held.has("*") || (bot === undefined ? held.size > 0 : held.has(bot));
/** A turn start (and a room member's admission) asks this right after the spend wait: open = nothing; running = wait for the forget to end;
 *  held = 409 memory_busy for that bot only. Synchronous callers (every work admission: index.ts createWorkAdmission authorize) use forgetGateState(bot). */
export async function forgetGateWait(bot?: string): Promise<void> {
  while (running || owedPass) await (owedPass ?? ended);
  if (isHeld(bot)) throw busy(heldLine(bot ?? ""));
}
export const forgetGateState = (bot?: string): "open" | "running" | "stuck" => running || owedPass ? "running" : isHeld(bot) ? "stuck" : "open";
/** q1026-forgetwindow r5: what each forget of words or phrase (stopFirst) forgot, word-free, for the starts it crossed (index.ts
 *  startTurnAdmitting): the bots it reached (null: every bot) and the digest and folded length of each word, as the phrase list keeps them
 *  (forgotten-phrases.ts); rows null = not known (a phrase forget: the door matches the phrase as given). Kept for the last 64 forgets. */
export type ForgetCrossing = { n: number; bots: readonly string[] | null; rows: ReadonlyArray<{ digest: string; units: number }> | null };
let forgetsBegun = 0, crossing: { -readonly [K in keyof ForgetCrossing]: ForgetCrossing[K] } | undefined;
const crossings: ForgetCrossing[] = [];
/** A start reads this before its waits: the forgets after it are those not ended yet, the running one too (Astra 01859587ef High). */
export const forgetMark = (): number => forgetsBegun - (running ? 1 : 0);
/** The forgets begun after `mark` (forgetMark), each ended by the time the start asks after its gate wait; null = not known (too old). */
export const forgetsSince = (mark: number): ForgetCrossing[] | null =>
  mark >= forgetsBegun ? [] : crossings.length && crossings[0]!.n <= mark + 1 ? crossings.filter(entry => entry.n > mark) : null;
/** The writer routes of the stuck class (section 1, rev 1 section c): refused while a forget holds this bot. */
export function assertForgetNotStuck(bot?: string): void { if (isHeld(bot)) throw busy(heldLine(bot ?? "")); }
/** Rev 1 section (e): the card state, from the last pass (never stored). Empty = no card. */
export function forgetHeldState() {
  const all = held.has("*");
  const ids = all ? (executionStore()?.bots.map(entry => entry.id) ?? []) : [...held.keys()];
  const owed = cleanupOwed();
  const rescue = owed.includes("rescue-copy") ? rescueReport() : undefined;
  const pending = rescue?.pending ?? [];
  if (owed.includes("")) pending.push("disk-log");
  return { ...rescue, pending, all, running, bots: ids.map(id => ({ id, name: botName(id), part: held.get(id) ?? held.get("*") ?? "core" })) };
}

// Not memory_*: messages.db also holds the memory schema, whose check (memory/schema.ts validateMemorySchema) counts every memory_ object,
// so a memory_ name here would set the owner's memory aside at every start after a forget.
const OWED = FORGET_OWED, OWED_DDL = FORGET_OWED_DDL;
type SafetyCopy = { place: string; date?: string };
type Rescue = { pending: string[]; rescueCopies: SafetyCopy[] };

// A marker can name only the latest folder. Never open a copy to decide whether it contains the words.
function rescueReport(): Rescue | undefined {
  const rescueCopies: SafetyCopy[] = [];
  let unreadable = false;
  const parent = dirname(DATA_DIR), prefix = basename(DATA_DIR) + "-rescue-";
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.name.startsWith(prefix) || !entry.isDirectory()) continue;
      const place = join(parent, entry.name);
      const date = /^\d{4}-\d{2}-\d{2}/.exec(entry.name.slice(prefix.length))?.[0] ?? lstatSync(place).mtime.toISOString().slice(0, 10);
      rescueCopies.push({ place, date });
    }
  } catch { unreadable = true; }
  try {
    for (const entry of readdirSync(DATA_DIR, { withFileTypes: true })) {
      if (entry.isFile() && (entry.name.startsWith("memcore.db.corrupt-") || /^messages\.pre-memory-v[234]\.db(?:-wal|-shm|-journal)?$/.test(entry.name)))
        rescueCopies.push({ place: join(DATA_DIR, entry.name) });
    }
    for (const name of indexQuarantines(join(DATA_DIR, "memory-index.db"))) rescueCopies.push({ place: join(DATA_DIR, name) });
  } catch { unreadable = true; }
  return unreadable || rescueCopies.length ? { pending: ["rescue-copy"], rescueCopies } : undefined;
}

// Like the log row, an empty bot holds no turn. A distinct key lets either cleanup finish independently.
function cleanupOwed() {
  const db = database();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(OWED)) return [];
  return db.prepare(`SELECT digest FROM ${OWED} WHERE bot_id=''`).all().map(row => row.digest);
}

function recordRescue(db: DatabaseSync, report: Rescue | undefined): void {
  if (report) db.prepare(`INSERT OR IGNORE INTO ${OWED}(bot_id,digest,units) VALUES('','rescue-copy',0)`).run();
  else db.prepare(`DELETE FROM ${OWED} WHERE bot_id='' AND digest='rescue-copy'`).run();
}

export function reportForget<T>(answer: T): T {
  const report = rescueReport();
  if (report || cleanupOwed().includes("rescue-copy")) transaction(db => { db.exec(OWED_DDL); recordRescue(db, report); });
  if (!report) return answer;
  const prior = (answer as { pending?: string[] }).pending ?? [];
  return { ...answer, stored: false, done: false, rescueCopies: report.rescueCopies, pending: [...prior, ...report.pending] };
}

const digestOf = (folded: string) => createHash("sha256").update(folded, "utf8").digest("hex");
/** The word-free form of each word (forgotten-phrases.ts: the digest of the folded word and its folded length). */
const digests = (words: readonly string[]) => words.map(word => foldedView(word.trim()).hay).filter(Boolean).map(hay => ({ digest: digestOf(hay), units: hay.length }));

/** Step 3 (and its start pass): notes and waiting saves of `bots` (null: every bot, the workspace notes too) whose text `holds` (with the
 *  note's save time; a waiting save's call time), in one forget of the core file; every bot in reach gets note_epoch +1 (its kept engine
 *  sessions may hold the words). FAILED = a throw or left>0. */
function forgetInCore(index: MemoryIndex, bots: readonly string[] | null, holds: (text: string, seq: number) => boolean): { notes: number; left: number; flushed: boolean } {
  const db = index.database, inBots = " WHERE bot IN (SELECT value FROM json_each(?))", args = bots ? [JSON.stringify(bots)] : [];
  const ids = (db.prepare(`SELECT id,text,seq FROM notes${bots ? inBots : ""}`).all(...args) as Array<{ id: string; text: string; seq: number }>).filter(row => holds(String(row.text), Number(row.seq))).map(row => String(row.id));
  index.atomic(() => {
    const held = (db.prepare(`SELECT id,bot,text,called FROM held${bots ? inBots : ""}`).all(...args) as Array<{ id: string; bot: string; text: string; called: number | null }>).filter(row => holds(String(row.text), 0)); // no note seq yet: every cut (fail closed)
    for (const row of held) {
      // a waiting save holding the words is dropped and its call time raises the save cut, so the same save sent again is refused
      if (row.called !== null) db.prepare("INSERT INTO save_cut(bot,at) VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET at=max(at,excluded.at)").run(String(row.bot), Number(row.called));
      db.prepare("DELETE FROM held WHERE id=?").run(String(row.id));
    }
    for (const bot of bots ?? (db.prepare("SELECT DISTINCT bot FROM notes UNION SELECT bot FROM note_epoch").all() as Array<{ bot: string }>).map(row => String(row.bot))) db.prepare(BUMP_EPOCH_SQL).run(bot);
  });
  const done = index.forget([], ids, undefined, undefined, true);
  return { notes: done.notes, left: done.left, flushed: done.flushed };
}

/** Step 5's two passes (MAIN-RULING :21366 (b)+(c), :21381): the stored notebook copies lose every line `holds` matches (restore.ts
 *  forgetCopyLinesHolding; `copyBots` null = every copy, the owner's reach), then `files` (workspace.ts forgetNotebookLines over the bots in
 *  reach; none: no file pass). Answers which pass failed or did not finish; never throws. */
export function notebookPass(copyBots: readonly string[] | null, holds: (line: string) => boolean, files?: () => { complete: boolean; failed?: string }): { copies: boolean; files: boolean } {
  let copies = false, filesLeft = false;
  try { forgetCopyLinesHolding(database(), holds, copyBots); } catch { copies = true; }
  if (files) try { const notebook = files(); filesLeft = notebook.failed !== undefined || !notebook.complete; } catch { filesLeft = true; }
  return { copies, files: filesLeft };
}

// A door can commit before throwing. Reserve its restart pass first, and never retire another forget's row.
function reserveLog(): boolean {
  try {
    return transaction(db => {
      db.exec(OWED_DDL);
      if (db.prepare(`SELECT 1 FROM ${OWED} WHERE bot_id='' AND digest=''`).get()) return false;
      if (!db.prepare(`INSERT INTO ${OWED}(bot_id,digest,units) VALUES('','',0)`).run().changes) throw new Error("MEMORY_FORGET_NOT_STARTED");
      return true;
    });
  } catch (error) {
    if (isDatabaseBusy(error)) throw error;
    throw Object.assign(new Error("MEMORY_FORGET_NOT_STARTED"), { status: 500 });
  }
}
function releaseLog(): void {
  try { transaction(db => db.prepare(`DELETE FROM ${OWED} WHERE bot_id='' AND digest='' AND NOT EXISTS (SELECT 1 FROM ${OWED} WHERE bot_id<>'')`).run()); }
  catch { /* the next pass can clear it */ }
}
async function saidAfterPasses<T>(answer: T, pass: { copies: boolean; files: boolean }, written: boolean): Promise<T> {
  let scrubbed = false;
  try { scrubbed = await clearFreedPages(database(), { hold: holdWritersForIndexBuild }) && await scrubWalAfterDelete(); } catch { scrubbed = false; }
  if (scrubbed && written) releaseLog();
  const owed = [...pass.copies || pass.files ? ["notebook"] : [], ...scrubbed ? [] : ["disk-log"]];
  if (!owed.length) return answer;
  const said = answer as T & { pending?: string[] };
  return { ...said, stored: false, pending: [...(said.pending ?? []).filter(item => !owed.includes(item)), ...owed] } as T;
}

type Answer = { forgotten: number; notes: number; messages: number; stopped: string[]; left: string[]; already: boolean; note: string };

/** rev 5d section 1. Words: 3+ characters each (forget-words.ts). Throws a coded 4xx/5xx before anything is deleted, or answers. */
export async function forgetOne(rawWords: readonly string[], reach: ForgetReach): Promise<Answer> {
  // 0 gate, parse (the owner + outside-content gate is the caller's, before the core dispatch: memory/routes.ts)
  if (!memcoreOn()) throw Object.assign(new Error("MEMORY_FORGET_WORDS_NEEDS_CORE: forgetting words needs the new memory core, which is off. Nothing was forgotten."), { status: 409 });
  const input = forgetWordsInput(rawWords);
  if (input.short) throw Object.assign(new Error("MEMORY_FORGET_WORDS_SHORT: each entry of words needs at least 3 characters. Nothing was forgotten."), { status: 400 });
  const words = input.words;
  return stopFirst(reach, async (bots, stopped) => {
    // 2 DELETE, messages.db, one transaction: the call rows (word-free), the phrase digests (T3) and the said words of the chats in reach (T1)
    const owed = digests(words), rowBots = reach === "owner" ? ["*"] : bots;
    if (crossing) crossing.rows = owed;
    // (Astra pre-check r44 :15037, Astra r45) the phrase's cut is the core's last note seq now, not a time: seq only grows (AUTOINCREMENT),
    // so a note saved before the forget is never taken for one saved after it, nor the reverse, whatever the clock did (the start's finish
    // and memcore/step-back.ts cut there). An unreadable core: the largest cut (fail closed: every note holding the words is forgotten)
    let cut = Number.MAX_SAFE_INTEGER;
    try { cut = Number((openMemcore(DATA_DIR).database.prepare("SELECT max(seq) AS seq FROM notes").get() as { seq: number | null }).seq ?? 0); } catch { /* fail closed */ }
    let already = false, messages = 0;
    try {
      ({ already, messages } = transaction(db => {
        // SR07 H2: the place first: a set-aside row holding the words goes (the forget's own matcher, set-aside.ts)
        // (FABLE :22415 H2) a forget asked of one bot reaches that bot's place rows only, as its chats (store.ts forgetWordsInChats): a row of
        // another bot's scope or chat stays; a row whose scope cannot be read goes (fail closed, the owner asked for these words)
        const store = executionStore(), threads = reach === "owner" || !store ? null : new Set(store.threadIdsForBot(reach.botId));
        cleanSetAside([], { words: text => holdsWords(text, words), ...reach === "owner" || !threads ? {} /* the owner, or no store to read the reach from: every row (fail closed) */ : { inReach: (_tbl, row) => setAsideRowInReach(db, row, reach.botId, threads) } });
        db.exec(OWED_DDL);
        const known = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forgotten_phrases'").get()
          ? db.prepare("SELECT count(*) AS n FROM forgotten_phrases WHERE bot_id IN (SELECT value FROM json_each(?)) AND digest IN (SELECT value FROM json_each(?))").get(JSON.stringify(bots), JSON.stringify(owed.map(row => row.digest))) as { n: number } : { n: 0 };
        const add = db.prepare(`INSERT OR IGNORE INTO ${OWED}(bot_id,digest,units) VALUES(?,?,?)`);
        for (const bot of rowBots) for (const row of owed) add.run(bot, row.digest, row.units);
        for (const bot of bots) noteForgottenPhrases(db, bot, words, cut);
        const chats = store ? store.forgetWordsInChats(words, reach === "owner" ? null : reach.botId) : { messages: 0 };
        return { already: Number(known.n) >= owed.length * bots.length && owed.length > 0, messages: chats.messages };
      }));
    } catch (error) {
      throw Object.assign(new Error(`MEMORY_FORGET_NOT_STARTED: ${error instanceof Error ? error.message : String(error)}. Nothing was forgotten.`), { status: 500 });
    }
    const left: string[] = [];
    // 3 DELETE, core file (own try: a failure is said, the next steps still run)
    let notes = 0, flushed = true;
    try {
      const index = openMemcore(DATA_DIR);
      try {
        const done = forgetInCore(index, reach === "owner" ? null : bots, text => holdsWords(text, words));
        notes = done.notes; flushed = done.flushed;
        if (done.left > 0) left.push("notes");
      } finally { memcoreEpochsReload(index); }
    } catch { left.push("notes"); }
    // 3b chat windows (memcore/chat-windows.ts): a window holding a forgotten word goes now, also in a room, whose lines a member's forget does
    // not rewrite (MAIN-RULING :13488 room capture; Astra 2364edb1d6 High); every chat with a window is looked at (Astra 032b154686 H1)
    const windows = chatWindowsRepurged(undefined, true);
    // 5 NOTEBOOK, once (the gate is still closed), BEFORE the log scrub (ASTRA :21377 High 2: the copies pass rewrites messages.db pages,
    // so a scrub run before it left their old frames holding the words while the answer said the log was clean)
    // MAIN-RULING n4:21287 (2): the notebook copies an older build stored keep no line holding the words (a heading, a fence too), by the
    // pass a Forget of a line runs (restore.ts); the tool's reach touches the asking bot's copies only (:21381); cut off or failed here, the
    // call rows stay (step 6) and the start's finish pass does it. The files once per bot: a bot whose file did not finish is the one a `*`
    // row narrows to (DESIGN-FORGETSTART-1026 rev 1 rule 1)
    const copiesOwed = notebookPass(reach === "owner" ? null : bots, line => holdsWords(line, words)).copies;
    const notebooks = bots.filter(bot => { try { const notebook = forgetNotebookLines([bot], words, { contains: true }); return notebook.failed !== undefined || !notebook.complete; } catch { return true; } });
    if (copiesOwed || notebooks.length) left.push("notebook");
    // 4 LOG: messages.db's old frames (after step 5's copies pass); a busy core log (flushed:false) is the same outcome
    // H117 C2 + C3 first (root-set-compaction.ts clearFreedPages): not done is the same outcome as a busy log, pending "disk-log", call rows kept
    let scrubbed = false;
    try { scrubbed = await clearFreedPages(database(), { hold: holdWritersForIndexBuild }) && await scrubWalAfterDelete(); } catch { scrubbed = false; }
    // windows that could not go now are said and owed: their call rows stay, so their bots are held until a pass re-purges them (Astra 032b154686 H2)
    if (!windows) left.push("chat-windows");
    if (!scrubbed || !flushed) left.push("disk-log");
    // 6 DONE (DESIGN-FORGETSTART-1026 rev 1 rule 3): the call rows settle by the pass's rule; rows that could not or may not be deleted hold
    // their bots (a core delete that failed, left "notes", holds them at once: W-LIVE-NOTES); a busy log alone leaves the log row, nobody held
    // a copies pass that failed is not per bot: the call rows stay whole, as for the core
    const rescue = settle(rowBots.map(bot => ({ bot, rows: owed, core: !left.includes("notes") && !copiesOwed, notebooks: bot === "*" ? notebooks : notebooks.filter(id => id === bot) })), windows, scrubbed && flushed, false, false);
    if (rescue) left.push("rescue-copy");
    // PLACE-3 (MAIN-RULING :21778 (1), :12614): a captured copy of a said line (memory_source_versions.payload) is purged at the next start
    // only, so while one still holds the words the answer says it is left; an unreadable table says so too (fail closed)
    // (Astra fencebuild7 item 3) only the captures of the chats in reach count, as for the chat lines: another bot's copy says nothing of this one
    const reachStore = executionStore();
    if (capturedCopyHolds(words, reach === "owner" || !reachStore ? null : reachStore.threadIdsForBot(reach.botId))) left.push("legacy-copy");
    left.push("routine-cards", "engine-sessions", "cards");
    return { ...rescue, forgotten: notes + messages, notes, messages, stopped, left, already,
      note: rescue ? "Not finished: rescue-copy." : `Forgotten. I stopped what I was doing so nothing could write it again.${left.includes("notes") || left.includes("notebook") || left.includes("disk-log") || left.includes("chat-windows") ? ` Not finished: ${left.filter(item => ["notes", "notebook", "disk-log", "chat-windows"].includes(item)).join(", ")}.` : ""}` };
  });
}

/** Whether a captured source payload (memory_source_versions, the 1.0.24 copy) of a chat in `threads` (null: every chat) still holds one of
 *  `words` (no table: none; a failed read: yes). The payload is JSON: each string in it is matched as decoded, so a line break stored escaped
 *  before a word (first, a break, Word) still holds "Word"; a payload that cannot be read or decoded counts as a copy left (Astra fencebuild7 item 3). Exported for its witness. */
export function capturedCopyHolds(words: readonly string[], threads: readonly string[] | null): boolean {
  try {
    const db = database();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_source_versions'").get()) return false;
    const rows = threads === null
      ? db.prepare("SELECT payload FROM memory_source_versions").iterate()
      : db.prepare("SELECT v.payload FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id WHERE s.thread_id IN (SELECT value FROM json_each(?))").iterate(JSON.stringify(threads));
    for (const row of rows as Iterable<{ payload: unknown }>) {
      const payload = row.payload instanceof Uint8Array ? Buffer.from(row.payload).toString("utf8") : typeof row.payload === "string" ? row.payload : null;
      if (payload === null || decodedHolds(JSON.parse(payload), words)) return true;
    }
    return false;
  } catch { return true; }
}
/** Whether any string in a decoded JSON value holds one of `words`. */
function decodedHolds(value: unknown, words: readonly string[]): boolean {
  if (typeof value === "string") return holdsWords(value, words);
  if (Array.isArray(value)) return value.some(entry => decodedHolds(entry, words));
  return value !== null && typeof value === "object" && Object.values(value).some(entry => decodedHolds(entry, words));
}

/** Step 0 (the gate) and step 1 (STOP) of every forget of words, then `work` with the gate still shut: forgetOne, and the owner's Settings
 *  forget of a phrase (memory/settings.ts -> memcore/door.ts memcoreOwnerDoor; Astra :13402/:13438/:13484, door.ts:341), which deletes
 *  nothing while a turn of any bot could still write the words again. */
async function stopFirst<T>(reach: ForgetReach, work: (bots: string[], stopped: string[]) => T | Promise<T>): Promise<T> {
  // a forget already running refuses at once, as before; N-10: any other forget (Settings, the tool's, by words or phrase) waits, before its
  // Stop's first write, for a forget VACUUM and the start's owed scrub
  if (running) throw busy("a forget is already running; ask again when it ends.");
  await forgetWritesSettled();
  // a new forget is allowed while a bot is held (rev 1 rule 2); only a running one refuses
  if (running) throw busy("a forget is already running; ask again when it ends.");
  if (!stops) throw Object.assign(new Error("MEMORY_FORGET_NOT_STARTED: the server is not ready"), { status: 503 });
  running = true;
  // nothing forgotten yet: a forget that stops here before its work (a turn it could not stop) forgot nothing
  crossing = { n: ++forgetsBegun, bots: reach === "owner" ? null : [reach.botId], rows: [] };
  crossings.push(crossing);
  if (crossings.length > 64) crossings.shift();
  let release!: () => void;
  ended = new Promise<void>(resolve => { release = resolve; });
  try {
    const bots = reach === "owner" ? stops.bots() : [reach.botId];
    // 1 STOP, then the quiet check with no await from it to the end of step 3; one more round if a turn was admitted meanwhile
    // R2 (DESIGN-FORGETFLUX-1026): a run whose close this forget confirmed is waited for until it leaves the run list, so round 2 does not
    // ask it to stop again (nothing to stop reads as unconfirmed)
    const stopped = new Set<string>(), done = new Set<string>();
    let unconfirmed = 0;
    const quiet = () => bots.flatMap(bot => stops!.liveChats(bot));
    for (let round = 0; round < 2; round++) {
      for (const bot of bots) {
        for (const chat of stops.liveChats(bot)) stopped.add(chat);
        unconfirmed += (await stops.stopBot(bot, done)).unconfirmed;
      }
      if (unconfirmed) break;
      await stops.released(done);
      if (!quiet().length) break;
    }
    const live = quiet();
    if (unconfirmed || live.length) throw Object.assign(new Error(`MEMORY_FORGET_TURN_RUNNING: a turn could not be stopped${live.length ? ` in chat ${live[0]}` : ""}, so nothing was forgotten. Stop it there, then ask again.`), { status: 409, chats: live });
    const answer = await work(bots, [...stopped]);
    stops.settleOriginal?.();
    return answer;
  } finally {
    running = false;
    crossing = undefined;
    release();
    stops?.ended();
  }
}
/** MAIN-RULING :21381 (d): a core forget BY ID (note ids or record ids) through `door`, then, once it answered (committed), the forgotten
 *  texts' lines leave the notebook by line key (line-keys.ts, as the tool forget of one memory does, routes.ts): the owner turn's door
 *  cleans only the asking bot's copies and files. Settings cleans every bot's copies and files (MAIN-RULING :32584).
 *  The texts are read before the door deletes them, from `db` (the core file), for the
 *  ids `ids` names (bot: that bot's own notes only). A failed pass is said: stored false and "notebook" pending. */
export function forgetIdsWithNotebook<T>(door: () => T, db: DatabaseSync, ids: { noteIds?: readonly string[]; recordIds?: readonly string[] }, bot: string | null): T | Promise<T> {
  // synchronous up to the passes: the door's refusal throws as it did without this wrapper (memcore-door-1025 PIN-FORGET-UNTYPED); only the
  // log scrub after a pass is awaited
  // (self-review M2) only what the door actually deleted counts: the texts of the named ids read now, kept after the door for the ids gone;
  // the tool reads as the door does (door.ts byId): the bot's own notes and the workspace notes an owner-alone turn may forget (ASTRA r22 pass 2)
  const read = (table: "notes" | "entries", list: unknown, own: boolean) => Array.isArray(list) && list.length
    ? db.prepare(`SELECT id,text FROM ${table} WHERE id IN (SELECT value FROM json_each(?))${own ? ` AND (bot=? OR (bot='' AND place='${WORKSPACE_PLACE}'))` : ""}`).all(...(own ? [JSON.stringify(list), bot] : [JSON.stringify(list)])) as Array<{ id: unknown; text: unknown }> : [];
  let before: Array<{ table: "notes" | "entries"; id: string; text: string }> = [], unread = false;
  try {
    before = [...read("notes", ids.noteIds, bot !== null).map(row => ({ table: "notes" as const, id: String(row.id), text: String(row.text) })),
      ...read("entries", ids.recordIds, false).map(row => ({ table: "entries" as const, id: String(row.id), text: String(row.text) }))];
  } catch { unread = true; }
  const written = reserveLog();
  // a door that throws may have committed part of its work first: the row stays for the start's pass (fail closed; Astra cdefa115d8)
  const answer = door();
  stops?.settleOriginal?.();
  let texts: string[] = [];
  try { texts = before.filter(row => !db.prepare(`SELECT 1 FROM ${row.table} WHERE id=? LIMIT 1`).get(row.id)).map(row => row.text); } catch { unread = true; }
  const keys = new Set(texts.flatMap(text => forgottenLineKeys(text)));
  // no line to clean: a log already owed (this key's first send, or an earlier forget, ran short of disk) is still scrubbed and said, never
  // answered with the core's stored (ASTRA f83e9cc276 High: the same key sent again while the disk is short)
  if (!keys.size && !unread) { if (written) { releaseLog(); return answer; } return saidAfterPasses(answer, { copies: false, files: false }, false); }
  const holds = (line: string) => keys.has(forgottenLineKey(line) ?? "");
  const fileBots = bot === null ? executionStore()?.bots.map(entry => entry.id) ?? [] : [bot];
  const pass = unread ? { copies: true, files: true } : notebookPass(bot === null ? null : [bot], holds, () => forgetNotebookLines(fileBots, [], { match: holds }));
  return saidAfterPasses(answer, pass, written);
}

/** A forget of a phrase by the core door (memcore/door.ts): every turn in reach stopped (confirmed) first, then the door's delete. Reach
 *  "owner": the Settings forget (every bot); a bot and chat: the owner's own turn's memory_forget {phrase} (that bot's turns, the asking one too).
 *  MAIN-RULING :21366 (b)+(c): after the door's work commits, with the gate still closed, the two notebook passes forgetOne's step 5 runs, on
 *  every line holding the phrase as the door matches a note (as given, case and spacing included, door.ts holdsPhrase): the stored copies and
 *  the notebook files of the reach's bots (owner: every bot in the store, also one with no chats; tool: the asking bot only). A pass that
 *  failed or did not finish is said: stored false and "notebook" pending. A re-sent forget (same key, the door's replay) runs them again. Then the log scrub (saidAfterPasses). */
export const forgetPhraseStopped = <T>(work: () => T, reach: ForgetReach = "owner", phrase?: string): Promise<T> => stopFirst(reach, async bots => {
  if (crossing) crossing.rows = null;
  if (phrase === undefined) return work();
  const written = reserveLog();
  // a door that throws may have committed its chat rewrite first (memcore/door.ts forgetInChats, then its epoch transaction): the row
  // stays for the start's pass, never taken back on a throw (fail closed; Astra cdefa115d8 High)
  const answer = work();
  const holds = (line: string) => line.includes(phrase), fileBots = reach === "owner" ? (executionStore()?.bots.map(entry => entry.id) ?? bots) : bots;
  const pass = notebookPass(reach === "owner" ? null : bots, holds, () => forgetNotebookLines(fileBots, [], { match: holds }));
  return saidAfterPasses(answer, pass, written);
});

type Group = { bot: string; rows: ReadonlyArray<{ digest: string; units: number }>; core: boolean; notebooks: readonly string[] };
/** Rev 1 rule 1, the settle: ONE messages.db transaction. A group whose core, chat windows and every notebook finished is deleted; a `*`
 *  group whose core and windows finished but the notebooks of bots K did not is replaced by rows (k, digest, units); anything else stays.
 *  A busy log writes the log row (holds nobody), deleted only by a pass with both logs free and no call row left. `keep` (switch off): no
 *  write. A failed transaction leaves every row (fail closed). Then `held` is what the call rows say. */
function settle(groups: readonly Group[], windows: boolean, log: boolean, keep: boolean, pass: boolean): Rescue | undefined {
  const rescue = rescueReport();
  const parts = new Map(groups.map(group => [group.bot, group.core && windows ? "notebook" : "core"] as const));
  for (const group of groups) for (const bot of group.notebooks) if (group.core && windows) parts.set(bot, "notebook");
  if (!keep) try {
    transaction(db => {
      db.exec(OWED_DDL);
      const del = db.prepare(`DELETE FROM ${OWED} WHERE bot_id=? AND digest=?`), add = db.prepare(`INSERT OR IGNORE INTO ${OWED}(bot_id,digest,units) VALUES(?,?,?)`);
      for (const group of groups) {
        if (!group.core || !windows || (group.notebooks.length && group.bot !== "*")) continue;
        for (const row of group.rows) { del.run(group.bot, row.digest); for (const bot of group.notebooks) add.run(bot, row.digest, row.units); }
      }
      if (!log) add.run("", "", 0);
      else if (pass && !db.prepare(`SELECT 1 FROM ${OWED} WHERE bot_id<>'' LIMIT 1`).get()) db.prepare(`DELETE FROM ${OWED} WHERE digest=''`).run();
      recordRescue(db, rescue);
    });
  } catch { /* every row stays: their bots stay held */ }
  const before = held.size;
  try {
    const db = database();
    const bots = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(OWED) ? (db.prepare(`SELECT DISTINCT bot_id FROM ${OWED} WHERE bot_id<>''`).all() as Array<{ bot_id: string }>).map(row => String(row.bot_id)) : [];
    held = new Map(bots.map(bot => [bot, parts.get(bot) ?? held.get(bot) ?? "core"]));
  } catch { for (const group of groups) held.set(group.bot, parts.get(group.bot) ?? "core"); }
  // a bot freed by this pass: queued room work is pumped (as when a running forget ends)
  if (held.size < before) stops?.ended();
  return rescue;
}

/** MAIN-RULING n4:21198 floor: no start is ever refused for an owed forget. The pass holds only the bots its unfinished rows name (rev 1);
 *  a pass that cannot even read its rows holds every bot (fail closed); the next pass (start or Retry) tries again. */
export function finishOwedForgetsAtStart(): void {
  try { finishOwedForgets(); } catch (error) {
    held = new Map([["*", "core"]]);
    console.warn(`a forget from before the restart could not be read; every turn waits until a pass finishes it (${error instanceof Error ? error.message : String(error)})`);
  }
}
/** Rev 1 section (d): the owner's Try again, on the Settings memory route. The same pass, synchronous, in the running server; refused while
 *  a forget is running. Answers the card's new state. */
export function retryOwedForgets(): ReturnType<typeof forgetHeldState> {
  if (running) throw busy("a forget is running; try again when it ends.");
  finishOwedForgetsAtStart();
  finishOwedForgetVacuum();
  return forgetHeldState();
}
/** rev 5d section 2 + DESIGN-FORGETSTART-1026 rev 1 rule 1: at start (and Retry), before any turn, in both switch states. No row: one read.
 *  Rows: per call row group the core, then each bot's notebook, by the rows' digests; then once the chat windows and one TRUNCATE checkpoint
 *  of messages.db and of the core file; then the settle. Never throws for a part. */
export function finishOwedForgets(): void {
  const db = database();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(OWED)) { held = new Map(); return; }
  const rows = db.prepare(`SELECT bot_id,digest,units FROM ${OWED}`).all() as Array<{ bot_id: string; digest: string; units: number }>;
  if (!rows.length) { held = new Map(); return; }
  const byBot = new Map<string, Array<{ digest: string; units: number }>>();
  for (const row of rows) if (row.bot_id !== "") { const list = byBot.get(row.bot_id) ?? []; list.push({ digest: row.digest, units: Number(row.units) }); byBot.set(row.bot_id, list); }
  const corePath = memcoreFile(DATA_DIR);
  // (self-review H1 of q1026-memint r44, design N1) a call row outlives a failed core delete for the rest of its process (step 6), so the owner
  // may have saved the words again since: only a note whose seq is no later than its phrase's last cut (forgotten_phrases created_at, the
  // core's last note seq at the forget, written in the call row's transaction) is deleted here, the cut memcore/step-back.ts exports by
  const phrases = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forgotten_phrases'").get());
  const lastForget = (bot: string, digest: string): number => {
    const row = phrases ? db.prepare(`SELECT max(created_at) AS at FROM forgotten_phrases WHERE digest=?${bot === "*" ? "" : " AND bot_id=?"}`).get(...(bot === "*" ? [digest] : [digest, bot])) as { at: number | null } : undefined;
    return row?.at ?? Number.MAX_SAFE_INTEGER;
  };
  // switch off: no core file here (DESIGN-MEMINT-SWITCHOFF-1026 R1, memory/routes.ts memcoreOpenAtStart refuses the start beside one), so the
  // call rows are kept (their bots held) and the next switch-on start finishes the forget under the owed cut (re-upgrade.ts resetForgetCuts)
  // memory set aside at this open (database.ts, 1.0.22: an unreadable memory never stops the start): its notebook copies are not read, so the
  // call rows stay (their bots held) for a pass that can read them
  const core = memcoreOn() && existsSync(corePath), keep = !memcoreOn(), aside = connectionHoldCode(db) === MEMORY_OPEN_HOLD;
  const groups: Group[] = [];
  for (const [bot, list] of byBot) {
    const cuts = list.map(row => ({ ...row, cut: lastForget(bot, row.digest) }));
    const holds = (text: string, seq = 0) => holdsDigest(cuts.filter(row => seq <= row.cut), text);
    // a notebook line a carried forget by id took out (units 0, forgotten-phrases.ts FORGET_OWED): that exact line leaves the copies and files
    const keys = new Set(list.filter(row => row.units === 0).map(row => row.digest));
    const lineHolds = (line: string) => holds(line) || (keys.size > 0 && keys.has(forgottenLineKey(line) ?? ""));
    let coreDone = true;
    if (core) try {
      const index = openMemcore(DATA_DIR);
      try { coreDone = forgetInCore(index, bot === "*" ? null : [bot], holds).left === 0; } finally { memcoreEpochsReload(index); }
    } catch { coreDone = false; }
    // MAIN-RULING n4:21287 (2): the notebook copies' lines holding the words are keyed and taken out of every copy, as the live call does;
    // copies are not per bot, so one not cleaned keeps the group whole (as the core)
    if (aside) coreDone = false;
    else try { forgetCopyLinesHolding(db, lineHolds, bot === "*" ? null : [bot]); } catch { coreDone = false; }
    const botIds = bot === "*" ? (executionStore()?.bots.map(entry => entry.id) ?? []) : [bot];
    const notebooks = botIds.filter(id => { try { const notebook = forgetNotebookLines([id], [], { match: lineHolds }); return notebook.failed !== undefined || !notebook.complete; } catch { return true; } });
    groups.push({ bot, rows: list, core: coreDone, notebooks });
  }
  // chat windows (memcore/chat-windows.ts): a forget cut off before its windows were re-purged re-purges them now, with the forgotten lists it
  // already committed (Astra 032b154686 H2); a re-purge that cannot finish keeps every call row (table a)
  let windows = true;
  if (core) try { openMemcore(DATA_DIR); windows = chatWindowsRepurged(undefined, true); } catch { windows = false; }
  // the log of each file (the start's own TRUNCATE, as the migrating start runs it, database.ts): busy leaves the log row, which holds nobody
  const truncate = (target: DatabaseSync) => { target.exec("PRAGMA busy_timeout=1000"); return Number((target.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined)?.busy ?? 1) === 0; };
  let log = false, step = "pages";
  try { log = handBackFreePages(db) && (step = "messages log", truncate(db)) && (step = "core log", !core || truncate(openMemcore(DATA_DIR).database)); } catch { log = false; }
  if (!log) console.info(`[forget] the owed log pass stopped at the ${step} (transaction open ${db.isTransaction}, readers ${walReaderHolders().join(",") || "none"}); its row stays`);
  settle(groups, windows, log, keep || aside, true);
  vacuumOwed = !log && !keep && !aside;
}
/** H117 C3 (MAIN-RULING n4:25282): the one VACUUM a forget cut off before it owes runs in the hand-back worker, off the serving thread, once
 *  the start has listened (index.ts runAfterListen: inside the start its lock would refuse the start's own writes); the log row stays until
 *  it reports, then the start's pass runs again. Not owed, busy or failed: the row stays for the next start or Try again. */
let vacuumOwed = false;
let owedPass: Promise<void> | undefined;
/** N-10 (MAIN-RULING n4:26298, N1): the start's owed VACUUM and the scrub of its log. The VACUUM leaves its whole new copy (about the file's
 *  size) in messages.db's log, which no write is admitted past (wal-maintenance.ts WAL_ADMISSION_BYTES) until the scrub and the pass copy it:
 *  a forget's first write (its Stop's speech write) waits for both, not for the VACUUM alone (q1026-forgetkill r15 ev/diag4, diag6, diag7:
 *  "wal-recovery" at index.ts stopBotEverywhere -> reply-state invalidate, the log at 1.09 GB). */
let owedFinish: Promise<void> = Promise.resolve();
/** A scrub that ran out of its budget leaves the log past the ceiling: the forget is refused here (503 DATABASE_BUSY, Retry-After), before its
 *  Stop, so nothing is stopped and nothing written, rather than meeting the ceiling inside the Stop (Astra r15 point 4). */
export const forgetWritesSettled = (): Promise<void> => Promise.all([forgetVacuumSettled(), owedFinish]).then(() => undefined, () => undefined).then(() => assertWalWriteAdmission());
export function finishOwedForgetVacuum(): void {
  if (!vacuumOwed || owedPass) return;
  try { if (!forgetVacuumOwed(database())) return; } catch { return; }
  // a forget running when it reports: the pass runs once that forget has ended (its settle keeps the log row), never dropped (N-13). Its
  // log is first scrubbed off the serving thread as a live forget's is (wal-maintenance copies the VACUUM's log, which the pass's one TRUNCATE
  // found busy with no transaction open and no reader, q1026-forgetkill r14 ev/diagA, diagB), so that TRUNCATE has nothing left to wait on
  const scrubbed = clearFreedPages(database(), { hold: holdWritersForIndexBuild }).then(async done => { if (done) await scrubWalAfterDelete(OWNER_SEND_QUEUE_MS).catch(() => false); return done; }, () => false);
  // the scrub has the owner write line's budget, not a live forget's 5 s: this log is the whole file's new copy, and a forget waiting on it
  // met the ceiling when 5 s did not copy it (r15 ev/n14diag: 503 at 9.4 s, the log still 1.09 GB)
  owedFinish = scrubbed.then(() => undefined);
  // N-10: a forget that waited for this (forgetWritesSettled) starts first (its continuation runs before the next turn of the loop), so this
  // pass runs after it ends and also settles that forget's own log row
  // Turns wait through the pass. A Settings forget waits only for the scrub above, since the pass itself waits for that forget.
  owedPass = scrubbed.then(async done => {
    if (!done) return;
    await new Promise(resolve => setImmediate(resolve));
    while (running) await ended;
    finishOwedForgetsAtStart();
  }).finally(() => {
    owedPass = undefined;
    stops?.ended();
  });
}
