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
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { database, transaction, writersHeldForIndexBuild } from "../database.ts";
import { rescueReport, type Rescue } from "./rescue-copies.ts";
import { DATA_DIR } from "../config.ts";
import { coreForgetPending, memcoreSessionEnded, memcoreStaleSessions, settleOpenDebts, memcoreOn, openMemcore, memcoreEpochsReload, memcoreFile } from "../memcore/door.ts";
import type { MemoryIndex } from "../memcore/index.ts";
import { chatWindowsRepurged } from "../memcore/chat-windows.ts";
import { BUMP_EPOCH_SQL, WORKSPACE_BOT } from "../memcore/note-store.ts";
import { executionStore } from "../execution-audience.ts";
import { forgetNotebookLines } from "../workspace.ts";
import { foldLogWithin } from "../sqlite-checkpoint.ts";
import { assertWalWriteAdmission, scrubWalAfterDelete, walReaderHolders } from "../wal-maintenance.ts";
import { clearFreedPages, forgetVacuumOwed, forgetVacuumRefused, forgetVacuumSettled, handBackFreePages } from "./root-set-compaction.ts";
import { serverQuitting } from "../quit-latch.ts";
import { sealedForShutdown } from "../shutdown-seal.ts";
import { holdWritersForIndexBuild, isDatabaseBusy, isLockBusy, retryWhileBusy, OWNER_SEND_QUEUE_MS } from "../db-busy.ts";
import { foldedView, foundForForget, holdsWords, wordSpans } from "./forget-match.ts";
import { deleteKept, deleteOwed, ensureForgetTables, FORGET_OWED, forgetRows, hasForgetRows, holdsDigest, holdsPhraseDigest, keptRows, nextKeptSeq, noteForgottenPhrases, phraseDigest, putKept, putOwed, type KeptRow, type PhraseDigest } from "./forgotten-phrases.ts";
import { forgetWordsInput } from "./forget-words.ts";
import { provedOwnerReboot, uptimeMs } from "../../electron/data-dir-lease.mjs";
import { bootId } from "../channels/boot-id.ts";
import { memoryDeletionStatus } from "./forget.ts";
import { revocationWorkPending } from "./memory-revocation.ts";
import { afterCommit } from "../tx-scope.ts";
import { copyLineKeysHolding, botLinesCleaned, forgetCopyLinesHolding, holdsHeldLine, onlyHeldLines, owedBotLines } from "./restore.ts";
import { complete, EARLIER_WRITER, expectedFiles, recordEpoch, topicProgress, topicScopes, passProgress, markNotebooks, notebookPasses, missingWriters, priorWriters, releaseFiles, rememberNotebook, retireNotebook, notebookReviewNeeded } from "./kept-passes.ts";
import { KEPT_LINE_KEY, KEPT_OWNER_LINE, KEPT_PHRASE, KEPT_WORD, keptMatcher, ownerLineDigest, type KeptMatch } from "./kept-passes.ts";
import { forgottenLineKey, forgottenLineKeys, lineKeyed, phraseLineKey } from "./line-keys.ts";
import { WORKSPACE_PLACE } from "../memcore/places.ts";
import { connectionHoldCode } from "./integrity-flags.ts";
import { MEMORY_OPEN_HOLD } from "./open-set-aside.ts";
import { cleanSetAside, setAsideRowInReach } from "./set-aside.ts";
import { existsSync, lstatSync } from "node:fs";
import { removeProjectUpdateCopy } from "../project-update-copy.ts";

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
  /** The kept generations of the bot now (the owner's own direct turns a Forget does not stop). */
  keptChats?(botId: string): Array<{ generation: string; threadId: string }>;
  /** A kept generation's saves and stored replies must leave these words out (none: no live guard), and the generation that `notebook.ids`
   *  names gets that waiting pass: when it ends, once `notebook.done` answers (false: a proven refusal, no sweep), runKeptPasses runs it from
   *  its rows (DESIGN-TURNKEEP-R8 T3), so a native write during the turn cannot keep the words. */
  protectKeptTurns?(botId: string, words: readonly string[], notebook?: { holds: (line: string) => boolean; done: Promise<boolean>; ids: ReadonlyMap<string, string> }): void;
  /** messages.db is not free for a rewrite nobody waits for: a backup runs, a restart for one is prepared, or the writers have begun to close. */
  filesHeld?(): boolean;
  /** Closes the engine session of a dispatch key (`thread:engine`, a room's `@member`) no turn is using; true: confirmed gone. */
  endSession?(botId: string, key: string): Promise<boolean>;
  /** A kept turn's notebook pass of this bot still waits for its turn to end (Try again leaves its rows to that end). */
  keptWaiting?(botId: string): boolean;
}
let stops: ForgetStops | null = null;
export const setForgetStops = (port: ForgetStops): void => { stops = port; };

// THE GATE (section 1; DESIGN-FORGETSTART-1026 rev 1 rule 2): "running" is one variable for every bot; a bot is held ("stuck") only while a
// call row of an unfinished forget names it (`*` = every bot). `held` is recomputed from the rows after every pass (start, Retry, a live
// forget's step 6), never set by hand; the log row ('') holds nobody.
let running: { bots: readonly string[]; words: readonly string[] } | false = false;
export const forgetSaveConflicts = (bot: string, text: string): boolean => !!running && running.bots.includes(bot) && decodedHolds(text, running.words);
/** The text a save would keep, and each of its lines, as a forget's line matcher reads them. */
export const savedLines = (text: string): string[] => [text, ...text.split("\n")];
let held = new Map<string, string>(); // bot (or "*") -> the part that failed in the last pass ("notebook" | "core"), for the card
// TURNKEEP W11 (DESIGN-TURNKEEP-WRITEBOUNDARY-1026 R3 ii, R4): a bot whose kept-turn pass could not finish, with no pass of it still waiting,
// is held "notebook" as an owed notebook is, from its kept rows, until a pass (start, Try again) finishes it (finishKeptPassesAtStart)
const keptHeld = new Set<string>();
const otherWriters = new Set<string>();
const crossingStarts = new Map<string, Set<() => void>>();
let ended: Promise<void> = Promise.resolve();
const busy = (message: string) => Object.assign(new Error(`memory_busy: ${message}`), { status: 409, code: "memory_busy" });
const botName = (bot: string) => executionStore()?.bots.find(entry => entry.id === bot)?.name || "";
// Rev 1 (e) send refusal (SR22, Sean YES :21626), the same words the Memory card's Try again answers in Settings; a caller with no bot id
// (held while any bot is) names no bot
const heldLine = (bot: string) => `${botName(bot) || "This bot"} is paused until a forget is finished. Open Settings > Memory and choose Try again.`;
/** A bot with no id (a caller that cannot name one) is held while any bot is (fail closed). */
const isHeld = (bot?: string) => held.has("*") || keptHeld.has("*") || (bot === undefined ? held.size > 0 || keptHeld.size > 0 : held.has(bot) || keptHeld.has(bot));
// Try again can reopen chat when only absent topics remain. Keep the editor closed and the filters active.
const blocksTurn = (bot?: string, rebuilding = false) => !bot || held.has("*") || keptHeld.has("*") ? isHeld(bot)
  : (!rebuilding && (otherWriters.has(bot) || !!stops?.keptWaiting?.(bot))) || (held.has(bot) && held.get(bot) !== "editor") || (keptHeld.has(bot) && !missingWriters.has(bot));
/** A turn start (and a room member's admission) asks this right after the spend wait: open = nothing; running = wait for the forget to end;
 *  held = 409 memory_busy for that bot only. Synchronous callers (every work admission: index.ts createWorkAdmission authorize) use forgetGateState(bot). */
export async function forgetGateWait(bot?: string, rebuilding = false): Promise<void> {
  while (running || owedPass) {
    await (owedPass ?? ended);
    // A reply already waiting on this Forget can outlive the pass by one writer. Recheck admission after its close.
    if (!running && !owedPass && bot && !rebuilding && !isHeld(bot) && !priorWriters.has(bot) && !otherWriters.has(bot) && stops?.keptWaiting?.(bot)) {
      const starts = crossingStarts.get(bot) ?? new Set<() => void>();
      crossingStarts.set(bot, starts);
      await new Promise<void>(resolve => starts.add(resolve));
    }
  }
  // A room may already have closed between notebook sweeps.
  if (bot && otherWriters.has(bot) && !stops?.filesHeld?.() && !writersHeldForIndexBuild()) sweepPriorWriters();
  if (blocksTurn(bot, rebuilding)) throw busy(heldLine(bot ?? ""));
}
export const forgetGateState = (bot?: string): "open" | "running" | "stuck" => running || owedPass ? "running" : blocksTurn(bot) ? "stuck" : "open";
/** q1026-forgetwindow r5: what each forget of words or phrase (stopFirst) forgot, word-free, for the starts it crossed (index.ts
 *  startTurnAdmitting): the bots it reached (null: every bot) and the digest and folded length of each word, as the phrase list keeps them
 *  (forgotten-phrases.ts); rows null = not known. A phrase forget keeps its phrase as given, word-free (phraseDigest): the door matches the
 *  phrase as given, so a start holding it is refused and any other start keeps its words (MAIN-RULING :34379, memcore-door C3-WORKER).
 *  Kept for the last 64 forgets. */
export type ForgetCrossing = { n: number; bots: readonly string[] | null; rows: ReadonlyArray<{ digest: string; units: number }> | null; phrase?: PhraseDigest };
let forgetsBegun = 0, crossing: { -readonly [K in keyof ForgetCrossing]: ForgetCrossing[K] } | undefined;
const crossings: ForgetCrossing[] = [];
/** A start reads this before its waits: the forgets after it are those not ended yet, the running one too (Astra 01859587ef High). */
export const forgetMark = (): number => forgetsBegun - (running ? 1 : 0);
/** The forgets begun after `mark` (forgetMark), each ended by the time the start asks after its gate wait; null = not known (too old). */
export const forgetsSince = (mark: number): ForgetCrossing[] | null =>
  mark >= forgetsBegun ? [] : crossings.length && crossings[0]!.n <= mark + 1 ? crossings.filter(entry => entry.n > mark) : null;
/** The writer routes of the stuck class (section 1, rev 1 section c): refused while a forget holds this bot. */
export function assertForgetNotStuck(bot?: string): void {
  if (isHeld(bot)) throw busy(heldLine(bot ?? ""));
  if (bot && (owedBotLines(database(), true).has(bot) || notebookPasses(database()).some(pass => pass.bot === bot))) throw busy(heldLine(bot));
}
/** Rev 1 section (e): the card state, from the last pass (never stored). Empty = no card. */
export function forgetHeldState(answer?: unknown, deletionPending?: boolean) {
  const all = held.has("*") || keptHeld.has("*");
  const db = database(), passes = notebookPasses(db);
  const notebooks = new Set([...owedBotLines(db, true).keys(), ...passes.map(p => p.bot).filter(Boolean)]);
  const ids = all ? (executionStore()?.bots.map(entry => entry.id) ?? []) : [...new Set([...held.keys(), ...keptHeld, ...notebooks])];
  const owed = cleanupOwed();
  const rescue = owed.includes("rescue-copy") ? rescueReport(DATA_DIR) : undefined;
  const pending = rescue?.pending ?? (owed.includes("rescue-copy") ? ["rescue-copy"] : []);
  if (owed.includes("")) pending.push("disk-log");
  if (passes.some(p => p.copies)) pending.push("notebook");
  if (priorWriters.size || stops?.bots().some(id => stops?.keptWaiting?.(id)) || keptRows(db).some(row => row.kind !== KEPT_OWNER_LINE)) pending.push("turn");
  if (notebookReviewNeeded(db)) pending.push("notebook-review");
  if (memcoreOn()) pending.push(...coreForgetPending(openMemcore(DATA_DIR)));
  try {
    if ((deletionPending ?? (memoryDeletionStatus().pending > 0)) || revocationWorkPending(db)) pending.push("derived");
  } catch { pending.push("derived"); }
  const action = answer as { stored?: boolean; done?: boolean; derivedCleanup?: string; pending?: string[] } | undefined;
  const finished = !running && !owedPass && !all && !ids.length && !pending.length && !action?.pending?.length &&
    action?.stored !== false && action?.done !== false && (action?.derivedCleanup === undefined || action.derivedCleanup === "complete");
  return { ...rescue, finished, pending, restartRequired: inherited.size > 0, all, running: !!running || !!owedPass, bots: ids.map(id => ({ id, name: botName(id), part: !blocksTurn(id) ? "editor" : held.get(id) === "core" || held.get("*") === "core" ? "core" : "notebook" })) };
}

// Not memory_*: messages.db also holds the memory schema, whose check (memory/schema.ts validateMemorySchema) counts every memory_ object,
// so a memory_ name here would set the owner's memory aside at every start after a forget.
const OWED = FORGET_OWED;
/** A phrase Forget's own owed row (forgetPhraseStopped): `phrase:` + the digest of the phrase as given, its UTF-16 length in units. The start
 *  pass matches it as the core door does (door.ts holdsPhrase: anywhere in the text, case and spacing included), and for a bot's own turn also
 *  in the workspace notes the door reaches (door.ts:341). No folded window digest starts so. */
const OWED_PHRASE = "phrase:";
// Like the log row, an empty bot holds no turn. A distinct key lets either cleanup finish independently.
function cleanupOwed() {
  const db = database();
  return db.prepare(`SELECT digest FROM ${forgetRows(db, OWED)} WHERE bot_id=''`).all().map(row => row.digest);
}

function recordRescue(db: DatabaseSync, report: Rescue | undefined): void {
  if (report) putOwed(db, "", "rescue-copy", 0);
  else deleteOwed(db, "bot_id='' AND digest='rescue-copy'");
}

export function removeCopyForForget(dir = DATA_DIR): void {
  try { removeProjectUpdateCopy(dir); } catch { /* The Forget reports the remaining place as rescue-copy. */ }
}

export function registerRescue() {
  const report = rescueReport(DATA_DIR);
  if (report || cleanupOwed().includes("rescue-copy")) transaction(db => { ensureForgetTables(db); recordRescue(db, report); });
  return report;
}

export function reportForget<T>(answer: T): T {
  removeCopyForForget();
  const report = registerRescue();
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
 *  forgetCopyLinesHolding; `copyBots` null = every copy, the owner's reach), then `fileBots` (workspace.ts forgetNotebookLines over the bots in
 *  reach; none: no file pass). `exact` false: a true by-id Forget's copy keys drop list numbers (MAIN-RULING :44050). Answers which pass
 *  failed or did not finish; never throws. */
export function notebookPass(copyBots: readonly string[] | null, holds: (line: string) => boolean, fileBots: readonly string[] = [], exact = true): { copies: boolean; files: boolean } {
  let copies = false, filesLeft = false;
  try { forgetCopyLinesHolding(database(), holds, copyBots, () => exact); } catch { copies = true; }
  for (const bot of new Set(fileBots)) try {
    if (!forgetNoteFile(bot, holds)) filesLeft = true;
  } catch { filesLeft = true; }
  return { copies, files: filesLeft };
}

function forgetNoteFile(bot: string, holds: (line: string) => boolean, progress?: ReturnType<typeof passProgress>): boolean {
  let marked = false;
  const notebook = forgetNotebookLines([bot], [], { ...progress, match: line => {
    if (!holds(line)) return false;
    // The prompt can hold this notebook even when the bot lost no core note. Invalidate it before rewriting the file.
    if (!marked) {
      const core = openMemcore(DATA_DIR);
      core.database.prepare(BUMP_EPOCH_SQL).run(bot);
      memcoreEpochsReload(core);
      marked = true;
    }
    return true;
  } });
  return notebook.failed === undefined && notebook.complete;
}

// A door can commit before throwing. Reserve its restart pass first, and never retire another forget's row. `keys` (a phrase's line keys,
// FORGET-DESIGN-1222 B1) are owed in the same transaction, units 0 (no window matches them), and a phrase's own folded digest with its
// length, so the start's core pass can match its notes (Astra 602079d1b2 High); `fresh` gets the rows this call wrote.
let logsReserved = 0; // how many Forgets have asked for the log row (runOwedRewrite)
function reserveLog(keys: ReadonlyArray<readonly [string, string, number]> = [], fresh: Array<readonly [string, string]> = []): boolean {
  logsReserved++;
  try {
    return transaction(db => {
      for (const [bot, key, units] of keys) if (putOwed(db, bot, key, units)) fresh.push([bot, key]);
      if (hasForgetRows(db, OWED, "bot_id='' AND digest=''")) return false;
      // a view's insert reports no changes (forgotten-phrases.ts): the row is read back
      putOwed(db, "", "", 0);
      if (!hasForgetRows(db, OWED, "bot_id='' AND digest=''")) throw new Error("MEMORY_FORGET_NOT_STARTED");
      return true;
    });
  } catch (error) {
    if (isDatabaseBusy(error)) throw error;
    throw Object.assign(new Error("MEMORY_FORGET_NOT_STARTED"), { status: 500 });
  }
}
/** B1: the line keys a phrase Forget owed, once its own passes cut every line they name (the start pass is not needed for them). */
function releaseKeys(rows: ReadonlyArray<readonly [string, string]>): void {
  if (rows.length) try { transaction(db => { for (const [bot, key] of rows) deleteOwed(db, "bot_id=? AND digest=?", bot, key); }); }
  catch { /* the start pass cuts nothing more and settles them */ }
}
/** A door that refuses the request (4xx: bad arguments, its key already used for another request; or the copy mark it could not write)
 *  removed nothing, so the keys it was owed go too: the start never cuts the lines of a refused forget (Astra r8 High 1). */
const keysGoWhenRefused = <T>(work: () => T, fresh: ReadonlyArray<readonly [string, string]>) => (): T => {
  try { return work(); } catch (error) {
    const status = Number((error as { status?: unknown } | null)?.status);
    if ((status >= 400 && status < 500) || String((error as Error | null)?.message ?? "").startsWith("MEMORY_FORGET_LEGACY_UNMARKED")) releaseKeys(fresh);
    throw error;
  }
};
/** FORGET-DESIGN-1222 B1 SCAN (S3): the exact line keys (line-keys.ts phraseLineKey) of every notebook copy and file line holding the phrase,
 *  read before anything is cut. A copy table or file that cannot be read refuses the Forget (nothing cut, nothing owed). */
function phraseLineKeys(copyBots: readonly string[] | null, fileBots: readonly string[], holds: (line: string) => boolean): string[] {
  try {
    const keys = copyLineKeysHolding(database(), holds, copyBots, () => true);
    const files = forgetNotebookLines(fileBots, [], { match: line => { if (holds(line)) keys.add(phraseLineKey(line)); return false; } });
    if (files.failed !== undefined || !files.complete) throw new Error(`a notebook could not be read (${files.failed ?? "not complete"})`);
    return [...keys];
  } catch (error) {
    if (isDatabaseBusy(error)) throw error;
    throw Object.assign(new Error(`MEMORY_FORGET_NOT_STARTED: ${error instanceof Error ? error.message : String(error)}. Nothing was forgotten.`), { status: 500 });
  }
}
function releaseLog(): void {
  try { transaction(db => { if (!hasForgetRows(db, OWED, "bot_id<>''")) deleteOwed(db, "bot_id='' AND digest=''"); }); }
  catch { /* the next pass can clear it */ }
}
async function saidAfterPasses<T>(answer: T, pass: { copies: boolean; files: boolean }, written: boolean): Promise<T> {
  let scrubbed = false;
  try { scrubbed = await clearFreedPages(database(), { hold: holdWritersForIndexBuild }) && await scrubWalAfterDelete(); } catch { scrubbed = false; }
  if (scrubbed && written) releaseLog();
  if (!scrubbed) rewriteLeftOwed();
  const owed = [...pass.copies || pass.files ? ["notebook"] : [], ...scrubbed ? [] : ["disk-log"]];
  if (!owed.length) return answer;
  const said = answer as T & { pending?: string[] };
  return { ...said, stored: false, pending: [...(said.pending ?? []).filter(item => !owed.includes(item)), ...owed] } as T;
}

type Answer = { forgotten?: number; finished?: boolean; notes: number; messages: number; stopped: string[]; left: string[]; already: boolean; note: string };

/** rev 5d section 1. Words: 3+ characters each (forget-words.ts). Throws a coded 4xx/5xx before anything is deleted, or answers. */
export async function forgetOne(rawWords: readonly string[], reach: ForgetReach): Promise<Answer> {
  // 0 gate, parse (the owner + outside-content gate is the caller's, before the core dispatch: memory/routes.ts)
  if (!memcoreOn()) throw Object.assign(new Error("MEMORY_FORGET_WORDS_NEEDS_CORE: forgetting words needs the new memory core, which is off. Nothing was forgotten."), { status: 409 });
  const input = forgetWordsInput(rawWords);
  if (input.short) throw Object.assign(new Error("MEMORY_FORGET_WORDS_SHORT: each entry of words needs at least 3 characters. Nothing was forgotten."), { status: 400 });
  const words = input.words;
  const kept = digests(words).map(row => ({ ...row, kind: KEPT_WORD }));
  return stopFirst(reach, words, line => decodedHolds(line, words), kept, async (bots, stopped, plan) => {
    // 2 DELETE, messages.db, one transaction: the call rows (word-free), the phrase digests (T3) and the said words of the chats in reach (T1)
    const scope = plan.length ? scopeOf(plan[0]!.id) : "word-" + (kept[0]?.digest ?? "") + "-" + randomUUID();
    const owed = digests(words), rowBots = reach === "owner" ? ["*"] : bots;
    if (crossing) crossing.rows = owed;
    // (Astra pre-check r44 :15037, Astra r45) the phrase's cut is the core's last note seq now, not a time: seq only grows (AUTOINCREMENT),
    // so a note saved before the forget is never taken for one saved after it, nor the reverse, whatever the clock did (the start's finish
    // and memcore/step-back.ts cut there). An unreadable core: the largest cut (fail closed: every note holding the words is forgotten)
    let cut = Number.MAX_SAFE_INTEGER;
    try { cut = Number((openMemcore(DATA_DIR).database.prepare("SELECT max(seq) AS seq FROM notes").get() as { seq: number | null }).seq ?? 0); } catch { /* fail closed */ }
    const uncertain = new Set<string>();
    const matches = (place: string) => (text: string) => holdsWords(text, words, () => uncertain.add(place));
    let already = false, messages = 0, messagesLeft = false;
    try {
      ({ already, messages, messagesLeft } = transaction(db => {
        // DESIGN-TURNKEEP-R8 T1 (words): the kept turns' pass rows are this transaction's first statements, so they exist exactly when the
        // Forget's messages.db part went through (a COMMIT that landed and then threw too); a row that cannot be written rolls the step back
        putKeptPasses(db, plan, kept);
        for (const bot of bots) if (!plan.some(pass => pass.bot === bot)) topicProgress(db, bot, [scope]);
        // SR07 H2: the place first: a set-aside row holding the words goes (the forget's own matcher, set-aside.ts)
        // (FABLE :22415 H2) a forget asked of one bot reaches that bot's place rows only, as its chats (store.ts forgetWordsInChats): a row of
        // another bot's scope or chat stays; a row whose scope cannot be read goes (fail closed, the owner asked for these words)
        const store = executionStore(), threads = reach === "owner" || !store ? null : new Set(store.threadIdsForBot(reach.botId));
        cleanSetAside([], { committed: removeCopyForForget, words: matches("legacy-copy"), ...reach === "owner" || !threads ? {} /* the owner, or no store to read the reach from: every row (fail closed) */ : { inReach: (_tbl, row) => setAsideRowInReach(db, row, reach.botId, threads) } });
        const known = db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forgotten_phrases")} WHERE bot_id IN (SELECT value FROM json_each(?)) AND digest IN (SELECT value FROM json_each(?))`).get(JSON.stringify(bots), JSON.stringify(owed.map(row => row.digest))) as { n: number };
        for (const bot of rowBots) for (const row of owed) putOwed(db, bot, row.digest, row.units);
        for (const bot of bots) noteForgottenPhrases(db, bot, words, cut);
        const chats = store ? store.forgetWordsInChats(words, reach === "owner" ? null : reach.botId) : { messages: 0, messagesLeft: false };
        return { already: Number(known.n) >= owed.length * bots.length && owed.length > 0, messages: chats.messages, messagesLeft: chats.messagesLeft };
      }, { committed: removeCopyForForget }));
    } catch (error) {
      throw Object.assign(new Error(`MEMORY_FORGET_NOT_STARTED: ${error instanceof Error ? error.message : String(error)}. Nothing was forgotten.`), { status: 500 });
    }
    const left: string[] = [];
    // 3 DELETE, core file (own try: a failure is said, the next steps still run)
    let notes = 0, flushed = true;
    try {
      const index = openMemcore(DATA_DIR);
      try {
        const done = forgetInCore(index, reach === "owner" ? null : bots, matches("notes"));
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
    const copiesOwed = notebookPass(reach === "owner" ? null : bots, matches("notebook")).copies;
    const notebooks = bots.filter(bot => { try { const notebook = forgetNotebookLines([bot], [], { match: matches("notebook"), ...topicProgress(database(), bot, [scope]) }); return notebook.failed !== undefined || !notebook.complete; } catch { return true; } });
    if (copiesOwed || notebooks.length) left.push("notebook");
    // 4 LOG: messages.db's old frames (after step 5's copies pass); a busy core log (flushed:false) is the same outcome
    // H117 C2 + C3 first (root-set-compaction.ts clearFreedPages): not done is the same outcome as a busy log, pending "disk-log", call rows kept
    let scrubbed = false;
    try { scrubbed = await clearFreedPages(database(), { hold: holdWritersForIndexBuild }) && await scrubWalAfterDelete(); } catch { scrubbed = false; }
    // windows that could not go now are said and owed: their call rows stay, so their bots are held until a pass re-purges them (Astra 032b154686 H2)
    if (!windows) left.push("chat-windows");
    if (!scrubbed || !flushed) { left.push("disk-log"); rewriteLeftOwed(); }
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
    if (messagesLeft) left.push("messages");
    for (const place of uncertain) if (!left.includes(place)) left.push(place);
    if (plan.length) left.push("turn");
    const unfinished = left.map(item => item === "legacy-copy" ? "legacy copy" : item);
    left.push("routine-cards", "engine-sessions", "cards");
    return { ...rescue, notes, messages, stopped, left, already,
      ...rescue || unfinished.length
        ? { finished: false, note: `Not finished: ${unfinished.join(", ")}.` }
        : { forgotten: notes + messages, note: "Forgotten." } };
  }, true);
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
  if (typeof value === "string") return foundForForget(value, text => wordSpans(text, words));
  if (Array.isArray(value)) return value.some(entry => decodedHolds(entry, words));
  return value !== null && typeof value === "object" && Object.values(value).some(entry => decodedHolds(entry, words));
}

/** TURNKEEP (DESIGN-TURNKEEP-R8): a kept turn's notebook pass is kept in messages.db as rows K (what it matches, as digests and line keys,
 *  never the words), committed BEFORE its Forget deletes anything (T1); the owner editor's added lines are owner rows; every row carries an
 *  order (SEQ). THE RULE, at turn end (T3), start and Try again (T4): pass P takes line L of file F iff P's rows match L and no owner row
 *  (F, L) is newer than P. */
const turnRunning = (live: readonly string[]) => Object.assign(new Error(`MEMORY_FORGET_TURN_RUNNING: a turn could not be stopped${live.length ? ` in chat ${live[0]}` : ""}, so nothing was forgotten. Stop it there, then ask again.`), { status: 409, chats: live });
/** One pass per kept generation of each bot, its id made before any row is written. */
type KeptPlan = { bot: string; generation: string; threadId: string; id: string };
const boot = bootId(), epoch = boot && digestOf(boot);
const scopeOf = (id: string) => id.split(":")[2] ?? "legacy";
const keptPlan = (bots: readonly string[], scope: string = randomUUID(), others?: Set<string>): KeptPlan[] => bots.flatMap(bot => {
  const runs = stops?.keptChats?.(bot) ?? [];
  // Room and other live claims have no kept direct generation to signal their exit.
  if (others && stops?.liveChats(bot).some(id => !runs.some(run => run.threadId === id))) others.add(bot);
  if (!runs.length && (others?.has(bot) || priorWriters.has(bot) || earlierWriters.has(bot) || stops?.keptWaiting?.(bot))) runs.push({ generation: "", threadId: "" });
  return runs.map(run => ({ bot, ...run, id: (epoch ?? "unknown") + ":" + randomUUID() + ":" + scope }));
});
const planIds = (plan: readonly KeptPlan[], bot: string) => new Map(plan.filter(pass => pass.bot === bot).map(pass => [pass.generation, pass.id]));
/** T1: the pass rows of `plan`, one order for the Forget, in the caller's transaction (words: the Forget's own step 2). */
function putKeptPasses(db: DatabaseSync, plan: readonly KeptPlan[], rows: readonly KeptMatch[]): void {
  if (!plan.length || !rows.length) return;
  const seq = nextKeptSeq(db);
  for (const bot of new Set(plan.map(pass => pass.bot))) topicProgress(db, bot, [scopeOf(plan[0]!.id)]);
  for (const pass of plan) for (const row of rows) putKept(db, { bot: pass.bot, pass: pass.id, ...row, seq });
  afterCommit(() => { for (const { bot } of plan) if (earlierWriters.has(bot)) { inherited.add(bot); protectWriter(bot); } });
}
export function keepRecordTurns(db: DatabaseSync, bots: string[], keys: string[], scope: string, exact?: PhraseDigest["exact"]) {
  const others = new Set<string>(), plan = keptPlan(bots, scope, others);
  if (!plan.length || (!keys.length && !exact)) return;
  putKeptPasses(db, plan, [...keys.map(digest => ({ digest, units: 0, kind: KEPT_LINE_KEY })), ...exact ? [{ ...exact, kind: KEPT_PHRASE }] : []]);
  const record = holdsHeldLine(new Set(keys)), holds = (line: string) => record(line) || (!!exact && holdsPhraseDigest(line, { exact, folded: [] }));
  afterCommit(() => {
    for (const bot of others) otherWriters.add(bot);
    for (const bot of new Set(plan.map(pass => pass.bot)))
      stops?.protectKeptTurns?.(bot, [], { holds, done: Promise.resolve(true), ids: planIds(plan, bot) });
  });
}
/** T1 phrase and by id: the rows in their own transaction before the delete; not written = the Forget is refused with the existing
 *  MEMORY_FORGET_TURN_RUNNING text naming the kept chat, nothing deleted. */
function keepKeptPassesOrRefuse(plan: readonly KeptPlan[], rows: readonly KeptMatch[]): void {
  if (!plan.length || !rows.length) return;
  try { transaction(db => putKeptPasses(db, plan, rows)); }
  catch (error) { console.error("[forget] the kept turn passes could not be kept; the forget is refused", error); throw turnRunning([plan[0]!.threadId]); }
}
/** T1 (phrase): a refusal the door raises before its first write (door.ts forgetReplay :187 and :322/:325/:432/:433; the replay's key
 *  conflict, memcore/index.ts forgotBefore :304, called at door.ts :325/:433 before any write; SITES.md); any other throw may have committed
 *  (MEMORY_FORGET_TOO_LATE too: index.ts:279 throws it after the door's place write), so its rows stay and its pass runs (fail closed). */
const refusedBeforeWrite = (error: unknown) => error instanceof Error && [400, 403, 409].includes(Number((error as { status?: unknown }).status))
  && /^(INVALID_MEMORY_ARGUMENTS|MEMORY_FORGET_OWNER_ONLY|MEMORY_IDEMPOTENCY_CONFLICT)(:|$)/.test(error.message);
/** A proven refusal's rows go (a delete that fails leaves them: the next run takes them, DESIGN-TURNKEEP-R8 Parked 2). */
function dropKeptPlan(plan: readonly KeptPlan[], keys?: ReadonlySet<string>): boolean {
  try {
    transaction(db => {
      for (const pass of plan) {
        if (keys) for (const digest of keys) deleteKept(db, { bot: pass.bot, pass: pass.id, digest });
        else deleteKept(db, { bot: pass.bot, pass: pass.id });
        releaseIfClean(db, pass.bot);
      }
    });
    // Nothing was forgotten, so an earlier writer of these bots has nothing left to hold.
    const rows = keptRows(database());
    for (const { bot } of plan) if (earlierWriters.has(bot) && !rows.some(row => row.bot === bot && row.kind !== KEPT_OWNER_LINE)) { inherited.delete(bot); priorWriters.delete(bot); }
    return true;
  }
  catch (error) { console.error("[forget] the kept turn passes of a refused forget could not be dropped", error); return false; }
}

// A later Forget can leave part of an owner line. Carry its original order before publishing the shorter line.
type Edit = ReturnType<typeof keptMatcher>;
export function ownerAwareEdit(bot: string, rows: KeptRow[], choose: (seq: number) => Edit, writing = true): Edit {
  const owner = new Map(rows.filter(row => row.bot === bot && row.kind === KEPT_OWNER_LINE).map(row => [row.digest, row.seq] as const));
  if (!owner.size) {
    const edit = choose(0);
    // Notebook traversal also passes the partition. It must not be used as a memory record's pin flag.
    return (line, file, index, lines) => edit(line, file, index, lines);
  }
  return (line, file, index, lines) => {
    const seq = owner.get(ownerLineDigest(DATA_DIR, file, line)) ?? 0;
    const change = choose(seq)(line, file, index, lines);
    if (writing && seq && typeof change === "string") {
      const digest = ownerLineDigest(DATA_DIR, file, change);
      if ((owner.get(digest) ?? 0) < seq) {
        putKept(database(), { bot, pass: "", digest, units: 0, kind: KEPT_OWNER_LINE, seq }, true);
        owner.set(digest, seq);
      }
    }
    return change;
  };
}
function keptFilter(bot: string, mine: KeptRow[], writing = false): Edit {
  const passes = new Map<number, Edit>();
  return ownerAwareEdit(bot, mine, seq => {
    const match = passes.get(seq) ?? keptMatcher(mine.filter(row => row.kind !== KEPT_OWNER_LINE && row.seq >= seq));
    passes.set(seq, match);
    return match;
  }, writing);
}

function finishToolFiles(db: DatabaseSync, bot: string, scopes: string[]) {
  if (!scopes.some(scope => scope.startsWith("tool-"))) return;
  const tool = owedBotLines(db, true).get(bot);
  if (tool && [...tool].every(key => !key.startsWith("file:tool-") || scopes.includes(key.slice(5))))
    transaction(tx => botLinesCleaned(tx, bot, tool));
}

// Only the last confirmed exit can retire work. Every attempt reopens the entire notebook and its copies.
function runKeptPasses(bot: string, retry = false): boolean {
  try {
    const db = database(), mine = keptRows(db).filter(row => row.bot === bot);
    const run = mine.filter(row => row.kind !== KEPT_OWNER_LINE);
    const scopes = [...new Set(run.map(row => scopeOf(row.pass)))];
    if (run.length) {
      const match = keptFilter(bot, mine, true);
      const pass = forgetNotebookLines([bot], [], { match, ...topicProgress(db, bot, scopes) });
      if (pass.missingTopicsOnly && (retry || missingWriters.has(bot))) {
        missingWriters.set(bot, () => writerFilter(bot));
        return false;
      }
      missingWriters.delete(bot);
      if (!pass.complete) return false;
      const keys = new Set(run.filter(row => row.kind === KEPT_LINE_KEY).map(row => row.digest));
      // A record key can match one word of a mixed row. Only a row that is nothing but the record goes; a words or phrase Forget takes what holds it.
      const said = keptMatcher(run.filter(row => row.kind !== KEPT_LINE_KEY)), own = onlyHeldLines(keys);
      const threads = new Set(executionStore()?.threadIdsForBot(bot));
      // The place deletes whole rows. Only the record text can authorize that, never metadata or a partial edit.
      cleanSetAside([], { words: () => true, inReach: (table, row) =>
        table === "memory_records" && typeof row.text === "string" && !!row.text.trim() && setAsideRowInReach(db, row, bot, threads) &&
        (own(table, row) || row.text.split("\n").every((line, i, lines) => !line.trim() || said(line, "", i, lines) === true)) });
      const whole = keptMatcher(run.filter(row => !/^(?:text|words):/.test(row.digest)));
      forgetCopyLinesHolding(db, line => !!whole(line, "", 0, [line]), [bot], line => !keys.has(forgottenLineKey(line) ?? ""), keys);
    }
    transaction(tx => {
      deleteKept(tx, { bot });
      const epochs = new Set(run.map(row => recordEpoch(row.pass)).filter(Number.isFinite));
      for (const pass of notebookPasses(tx)) if (pass.bot === bot && epochs.has(pass.epoch)) retireNotebook(tx, pass);
      for (const epoch of epochs) complete(tx, epoch);
      finishToolFiles(tx, bot, scopes);
      releaseIfClean(tx, bot);
    });
    return true;
  } catch (error) {
    missingWriters.delete(bot);
    console.error("[forget] notebook cleanup remains pending", error);
    return false;
  }
}
export function endKeptPass(bot: string, waiting: boolean, confirmed = true): void {
  if (!waiting || !confirmed) {
    for (const resume of crossingStarts.get(bot) ?? []) resume();
    crossingStarts.delete(bot);
  }
  if (!confirmed) protectWriter(bot);
  if (!confirmed || waiting || otherWriters.has(bot)) { withholdEarlier(bot); return; }
  if (inherited.has(bot)) return;
  priorWriters.delete(bot);
  if (!runKeptPasses(bot)) keptHeld.add(bot);
  else if (keptHeld.delete(bot)) stops?.ended();
}
/** T2: an owner notebook-editor save of `file` (`before` the bytes it replaces, null: no file). Refused 409 memory_busy, nothing saved and no
 *  row touched, while a Forget reaching the bot runs (step 0), when the file is there but cannot be read (0b), or when its owner rows cannot
 *  be written (tx1: each added line a pass row of the bot matches gets its owner row with a new order; only adds). Answers the settle the
 *  route calls after the file (tx2): saved, the owner rows of lines it removed go; not saved, those tx1 wrote go; failing, only logged. */
export function ownerNotebookSave(botId: string, file: string, before: string | null, text: string): (saved: boolean) => void {
  if (running && running.bots.includes(botId)) throw busy("a forget is running; try again when it ends.");
  if (before === null) {
    let there = true;
    try { lstatSync(file); } catch (error) { there = (error as NodeJS.ErrnoException).code !== "ENOENT"; }
    if (there) throw busy("a forget is running; try again when it ends.");
  }
  // a bot with no row K (every save with no kept turn behind it) opens no transaction: nothing to keep, nothing to settle
  let rows: boolean;
  try { rows = keptRows(database()).some(row => row.bot === botId); }
  catch (error) { console.error(`[forget] the kept rows of bot ${botId} could not be read; the save is refused`, error); throw busy("a forget is running; try again when it ends."); }
  const remember = (saved: boolean) => {
    if (!saved) return;
    const db = database();
    try { rememberNotebook(db, botId, file); }
    catch (error) {
      if (!isLockBusy(error)) throw error;
      // The file is already saved. Retry only its availability mark, never the owner's edit.
      setImmediate(() => void retryWhileBusy(() => {
        if (database() === db && executionStore()?.bots.some(bot => bot.id === botId)) rememberNotebook(db, botId, file);
      }, OWNER_SEND_QUEUE_MS).catch(error => console.error("[forget] could not remember a saved notebook", error)));
    }
  };
  if (!rows) return remember;
  let added: string[] = [];
  try {
    transaction(db => {
      const mine = keptRows(db).filter(row => row.bot === botId);
      const passes = [...new Set(mine.filter(row => row.kind !== KEPT_OWNER_LINE).map(row => row.pass))].map(pass => keptMatcher(mine.filter(row => row.pass === pass && row.kind !== KEPT_OWNER_LINE)));
      if (!passes.length) return;
      const had = new Set((before ?? "").split("\n"));
      added = [...new Set(text.split("\n").filter((line, index, lines) => !had.has(line) && passes.some(holds => holds(line, file, index, lines))))];
      if (!added.length) return;
      const seq = nextKeptSeq(db);
      for (const line of added) putKept(db, { bot: botId, pass: "", digest: ownerLineDigest(DATA_DIR, file, line), units: 0, kind: KEPT_OWNER_LINE, seq }, true);
    });
  } catch (error) {
    console.error(`[forget] the owner lines of bot ${botId} could not be kept; the save is refused`, error);
    throw busy("a forget is running; try again when it ends.");
  }
  return saved => {
    remember(saved);
    const now = new Set(text.split("\n")), gone = saved ? [...new Set((before ?? "").split("\n"))].filter(line => !now.has(line)) : added;
    if (!gone.length) return;
    try { transaction(db => { for (const line of gone) deleteKept(db, { bot: botId, kind: KEPT_OWNER_LINE, digest: ownerLineDigest(DATA_DIR, file, line) }); }); }
    catch (error) { console.error(`[forget] the owner lines of bot ${botId} could not be settled after a save`, error); }
  };
}
function releaseIfClean(db: DatabaseSync, bot: string) {
  if (keptRows(db).some(row => row.bot === bot)) return;
  if (!db.prepare("SELECT 1 FROM " + forgetRows(db, OWED) + " WHERE bot_id IN (?, '*') LIMIT 1").get(bot)) releaseFiles(db, bot);
}

// A server restart does not prove that the detached writers ended. A different machine boot does.
const inherited = new Set<string>();
const RUN = "notebook_run:";
let previousRunEnded = false;
// Every writer admitted by this run starts after this sample. A sleep or a wall-clock change proves nothing.
function rememberRun(db: DatabaseSync, uptime: number | null): void {
  db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(RUN + "*");
  db.prepare("INSERT INTO transcript_index_state VALUES(?,0,?,0)").run(RUN + (epoch ?? "unknown"), uptime ?? -1);
}
let deferredStart: (() => void) | undefined;
export function beginNotebookRecovery(start?: () => void): boolean {
  deferredStart ??= start;
  if (!deferredStart) return true;
  try {
    transaction(deferredStart);
    deferredStart = undefined;
    return true;
  } catch {
    keptHeld.add("*");
    console.warn("[forget] notebook startup is waiting for Retry");
    return false;
  }
}
export const notebookStartPending = () => !!deferredStart;
export function startNotebookRun(legacyReboot: boolean): boolean {
  const uptime = uptimeMs();
  previousRunEnded = transaction(db => {
    const rows = db.prepare("SELECT name,cursor FROM transcript_index_state WHERE name GLOB ?").all(RUN + "*");
    const prior = rows.length === 1 ? rows[0] : undefined;
    rememberRun(db, uptime);
    if (!prior) return !rows.length && legacyReboot;
    const tag = String(prior.name).slice(RUN.length);
    if (tag !== "unknown" && !/^[0-9a-f]{64}$/.test(tag)) return false;
    return provedOwnerReboot({ boot: tag === "unknown" ? null : tag, uptime: Number(prior.cursor) }, epoch, uptime);
  });
  return previousRunEnded;
}
let firstRead = true;
// Bots whose turn an earlier server run left without a confirmed end. Kept in the file, because the start that finds them settles their turns.
const earlierWriters = new Set<string>();
/** Once per start, before any work is admitted. `rebooted`: the computer restarted since, so no process of that run is left. */
export function noteEarlierWriters(bots: readonly string[], rebooted: boolean): void {
  if (rebooted) { forgetEarlierWriters(); return; }
  // Reconciliation can consume the only evidence of a writer. Persist it before allowing that step.
  const db = database();
  for (const bot of bots) db.prepare("INSERT OR IGNORE INTO transcript_index_state VALUES(?,0,0,0)").run(EARLIER_WRITER + bot);
  for (const row of db.prepare("SELECT name FROM transcript_index_state WHERE name GLOB ?").all(EARLIER_WRITER + "*")) earlierWriters.add(String(row.name).slice(EARLIER_WRITER.length));
  if (!earlierWriters.size) return;
  // A turn admitted after a failed press may have read the file. Adopt that work before any startup pass retires it.
  const keep = (bot: string, scope: string, keys: string[], exact?: { digest: string; units: number }) => {
    if (!earlierWriters.has(bot) || keptRows(db).some(row => row.bot === bot && scopeOf(row.pass) === scope)) return;
    if (exact) putKeptPasses(db, keptPlan([bot], scope), [{ ...exact, kind: KEPT_PHRASE }]);
    else keepRecordTurns(db, [bot], keys, scope);
  };
  for (const pass of notebookPasses(db)) if (pass.bot) keep(pass.bot, pass.scope ?? "record-" + pass.epoch, pass.keys, pass.exact);
  for (const [bot, keys] of owedBotLines(db, true)) {
    const scopes = [...keys].filter(key => key.startsWith("file:tool-")).map(key => key.slice(5));
    for (const scope of scopes.length ? scopes : ["tool-legacy"]) keep(bot, scope, [...keys].filter(key => !key.startsWith("file:")));
  }
}
function forgetEarlierWriters() {
  earlierWriters.clear();
  try { transaction(db => { db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(EARLIER_WRITER + "*"); }); }
  catch (error) { console.error("[forget] the earlier writers stay listed for the next start", error); }
}
function writerFilter(bot: string) {
  const mine = keptRows(database()).filter(row => row.bot === bot);
  return keptFilter(bot, mine);
}
function protectWriter(bot: string) {
  priorWriters.set(bot, () => writerFilter(bot));
}
// Keep protecting native reads until the earlier writer is known to have stopped.
function withholdEarlier(bot: string, retry = false) {
  try {
    const db = database(), rows = keptRows(db).filter(row => row.bot === bot && row.kind !== KEPT_OWNER_LINE);
    const scopes = [...new Set(rows.map(row => scopeOf(row.pass)))];
    const unread = topicProgress(db, bot, scopes, []).required;
    const pass = forgetNotebookLines([bot], [], { match: writerFilter(bot), required: [...expectedFiles(db, bot), ...unread] });
    if (pass.missingTopicsOnly && (retry || missingWriters.has(bot))) missingWriters.set(bot, () => writerFilter(bot));
    else missingWriters.delete(bot);
    if (!pass.complete) { keptHeld.add(bot); return; }
    // A clean file can be edited. The writer's digest rows still keep the press pending.
    finishToolFiles(db, bot, scopes);
    if (retry) transaction(tx => {
      for (const mark of notebookPasses(tx)) if (mark.bot === bot && rows.some(row => recordEpoch(row.pass) === mark.epoch)) retireNotebook(tx, mark);
    });
    if (keptHeld.delete(bot)) stops?.ended();
  } catch { keptHeld.add(bot); }
}
/** Any turn of the bot now, also the owner's own direct one, which a Forget does not stop. */
export const turnInProgress = (bot: string) => !!stops && (stops.liveChats(bot).length > 0 || !!stops.keptChats?.(bot).length);
export function sweepPriorWriters() {
  if (deferredStart || running || owedPass) return;
  for (const bot of otherWriters) if (stops && !turnInProgress(bot)) {
    otherWriters.delete(bot);
    endKeptPass(bot, !!stops.keptWaiting?.(bot));
    stops.ended();
  }
  for (const bot of inherited) if (!otherWriters.has(bot) && !stops?.keptWaiting?.(bot)) withholdEarlier(bot);
}
export function finishKeptPassesAtStart(retry = false): void {
  if (deferredStart) return;
  try { finishKeptPasses(retry); } catch { keptHeld.add("*"); }
}
function finishKeptPasses(retry: boolean) {
  let rows: KeptRow[];
  try { rows = keptRows(database()); } catch (error) { console.error("[forget] the kept turn passes could not be read; every bot waits", error); keptHeld.add("*"); return; }
  if (firstRead) {
    for (const row of rows) if (row.kind !== KEPT_OWNER_LINE) {
      const known = /^[0-9a-f]{64}:/.test(row.pass);
      if (known && epoch ? !row.pass.startsWith(epoch + ":") : previousRunEnded) continue;
      inherited.add(row.bot);
      protectWriter(row.bot);
    }
    // Date previously untagged rows from this observation, never from an assumed earlier boot.
    if (epoch && rows.some(row => row.kind !== KEPT_OWNER_LINE && !/^[0-9a-f]{64}:/.test(row.pass))) try {
      transaction(db => {
        for (const row of rows) if (row.kind !== KEPT_OWNER_LINE && !/^[0-9a-f]{64}:/.test(row.pass)) {
          putKept(db, { ...row, pass: epoch + ":" + row.pass.replace(/^unknown:/, "") });
          deleteKept(db, { bot: row.bot, pass: row.pass, digest: row.digest });
        }
      });
    } catch { /* still protected, try dating them on the next start */ }
    firstRead = false;
  }
  const before = keptHeld.size;
  keptHeld.delete("*");
  for (const botId of keptHeld) if (!rows.some(row => row.bot === botId)) keptHeld.delete(botId);
  for (const botId of new Set(rows.map(row => row.bot))) {
    if (otherWriters.has(botId) || stops?.keptWaiting?.(botId)) continue;
    if (inherited.has(botId)) {
      withholdEarlier(botId, retry);
      continue;
    }
    // Chat reopens while only an absent topic is owed. A turn begun since may have read it: the pass waits for that turn too.
    if (retry && turnInProgress(botId)) { otherWriters.add(botId); withholdEarlier(botId); continue; }
    if (runKeptPasses(botId, retry)) keptHeld.delete(botId); else keptHeld.add(botId);
  }
  if (keptHeld.size < before) stops?.ended();
}

/** Step 0 (the gate) and step 1 (STOP) of every forget of words, then `work` with the gate still shut: forgetOne, and the owner's Settings
 *  forget of a phrase (memory/settings.ts -> memcore/door.ts memcoreOwnerDoor; Astra :13402/:13438/:13484, door.ts:341), which deletes
 *  nothing while a turn other than a protected owner generation could still write the words again. */
async function stopFirst<T>(reach: ForgetReach, words: readonly string[], holds: (line: string) => boolean, kept: readonly KeptMatch[], work: (bots: string[], stopped: string[], plan: readonly KeptPlan[]) => T | Promise<T>, rowsInWork = false): Promise<T> {
  // a forget already running refuses at once, as before; N-10: any other forget (Settings, the tool's, by words or phrase) waits, before its
  // Stop's first write, for a forget VACUUM and the start's owed scrub
  if (running) throw busy("a forget is already running; ask again when it ends.");
  await forgetWritesSettled();
  // a new forget is allowed while a bot is held (rev 1 rule 2); only a running one refuses
  if (running) throw busy("a forget is already running; ask again when it ends.");
  if (!stops) throw Object.assign(new Error("MEMORY_FORGET_NOT_STARTED: the server is not ready"), { status: 503 });
  const bots = reach === "owner" ? stops.bots() : [reach.botId];
  running = { bots, words };
  // nothing forgotten yet: a forget that stops here before its work (a turn it could not stop) forgot nothing
  crossing = { n: ++forgetsBegun, bots: reach === "owner" ? null : [reach.botId], rows: [] };
  crossings.push(crossing);
  if (crossings.length > 64) crossings.shift();
  let went!: (through: boolean) => void;
  const outcome = new Promise<boolean>(resolve => { went = resolve; });
  let release!: () => void;
  ended = new Promise<void>(resolve => { release = resolve; });
  try {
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
    // DESIGN-TURNKEEP-R8 T1: the kept turns' pass rows commit before anything is deleted (phrase: here; words: inside step 2, rowsInWork);
    // from here to step 2 the words forget runs with no await, so its passes are registered before their rows with nothing in between
    const plan = words.length ? keptPlan(bots, rowsInWork ? "word-" + (kept[0]?.digest ?? "") + "-" + randomUUID() : undefined) : [];
    if (!rowsInWork) keepKeptPassesOrRefuse(plan, kept);
    if (words.length) for (const bot of bots) stops.protectKeptTurns?.(bot, words, { holds, done: outcome, ids: planIds(plan, bot) });
    let answer: T;
    try { answer = await work(bots, [...stopped], plan); }
    catch (error) {
      // a phrase the door refused before its first write removed nothing: its rows go and its pass is retired with no sweep; any other throw
      // (and every words throw: its rows exist exactly when step 2 committed) runs the pass at the turn's end
      if (!rowsInWork && plan.length && refusedBeforeWrite(error)) { dropKeptPlan(plan); went(false); } else went(true);
      throw error;
    }
    stops.settleOriginal?.();
    went(true);
    return answer;
  } finally {
    went(false);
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
export function forgetIdsWithNotebook<T>(door: (notebook?: () => void) => T, db: DatabaseSync, ids: { noteIds?: readonly string[]; recordIds?: readonly string[] }, tool: { bot: string; places: readonly string[] } | null): T | Promise<T> {
  // synchronous up to the passes: the door's refusal throws as it did without this wrapper (memcore-door-1025 PIN-FORGET-UNTYPED); only the
  // log scrub after a pass is awaited
  // (self-review M2) only what the door actually deleted counts: the texts of the named ids read now, kept after the door for the ids gone;
  // the tool reads as the door does (door.ts byId): the bot's own notes and the workspace notes an owner-alone turn may forget (ASTRA r22 pass 2)
  // A crash before narrowing replays this selection, so it must already respect the door's places.
  const bot = tool?.bot ?? null;
  const read = (table: "notes" | "entries", list: unknown) => {
    if (!Array.isArray(list) || !list.length) return [];
    const scope = table === "notes" ? `(bot=? OR (bot='' AND place='${WORKSPACE_PLACE}')) AND place` : "scope_id";
    const filter = tool ? ` AND ${scope} IN (SELECT value FROM json_each(?))` : "";
    const args = tool ? [...(table === "notes" ? [tool.bot] : []), JSON.stringify(tool.places)] : [];
    return db.prepare(`SELECT id,text FROM ${table} WHERE id IN (SELECT value FROM json_each(?))${filter}`).all(JSON.stringify(list), ...args);
  };
  let before: Array<{ table: "notes" | "entries"; id: string; text: string }> = [], unread = false;
  try {
    before = [...read("notes", ids.noteIds).map(row => ({ table: "notes" as const, id: String(row.id), text: String(row.text) })),
      ...read("entries", ids.recordIds).map(row => ({ table: "entries" as const, id: String(row.id), text: String(row.text) }))];
  } catch { unread = true; }
  return forgetByIdWithNotebook(door, before.map(row => ({ text: row.text,
    gone: () => !db.prepare(`SELECT 1 FROM ${row.table} WHERE id=? LIMIT 1`).get(row.id) })), bot, unread, undefined, db);
}

/** One by-id pass. Only the ids the door actually removed keep their turn-end protection. */
export function forgetByIdWithNotebook<T>(door: (notebook?: () => void) => T, before: { text: string; gone: () => boolean }[], bot: string | null, unread: boolean,
  selectedFiles?: () => { complete: boolean; failed?: string }, core?: DatabaseSync): T | Promise<T> {
  // DESIGN-TURNKEEP-R8 T1 (by id): the kept turns' rows (the line keys of the asked texts) commit before the door; with no `before` there is
  // nothing to protect with, so a kept generation refuses the forget (nothing deleted)
  const others = new Set<string>(), plan = keptPlan(bot === null ? stops?.bots() ?? [] : [bot], undefined, others);
  const scope = plan.length ? scopeOf(plan[0]!.id) : randomUUID();
  const keysOf = selectedFiles ? (text: string) => [phraseLineKey(text)] : forgottenLineKeys;
  const asked = new Set(before.flatMap(row => keysOf(row.text)));
  if (unread) throw turnRunning(plan.map(pass => pass.threadId));
  keepKeptPassesOrRefuse(plan, [...asked].map(key => ({ digest: key, units: 0, kind: KEPT_LINE_KEY })));
  const written = reserveLog();
  let texts: string[] = [];
  // a door that throws may have committed part of its work first: the row stays for the start's pass (fail closed; Astra cdefa115d8)
  let answer: T;
  const removed = () => before.filter(row => row.gone()).map(row => row.text);
  try {
    answer = door(() => {
      const keys = [...new Set(removed().flatMap(text => forgottenLineKeys(text)))];
      markNotebooks(database(), bot === null ? stops?.bots() ?? [] : [bot], keys, 0, core, bot ?? undefined, undefined, scope);
    });
    stops?.settleOriginal?.();
  } catch (error) { startPassOwed = true; throw error; }
  finally {
    // after the door returns or throws: only the asked ids gone count (a refused id leaves no row); this read failing leaves every row and
    // holds the bot "notebook"; the waiting pass is registered whenever rows stay, its live guards from the narrowed texts only
    let narrowed = true;
    try { texts = removed(); } catch { unread = true; narrowed = false; }
    if (plan.length && asked.size) {
      const kept = new Set(texts.flatMap(keysOf)), refused = new Set([...asked].filter(key => !kept.has(key)));
      const dropped = !narrowed || !refused.size || dropKeptPlan(plan, refused);
      const left = !narrowed || kept.size > 0 || !dropped;
      if (!narrowed) for (const pass of plan) keptHeld.add(pass.bot);
      const holdsKept = (line: string) => lineKeyed(line, kept);
      if (left) for (const id of others) otherWriters.add(id);
      if (left) for (const botId of new Set(plan.map(pass => pass.bot))) stops?.protectKeptTurns?.(botId, narrowed ? texts : [], { holds: holdsKept, done: Promise.resolve(true), ids: planIds(plan, botId) });
    }
  }
  if (selectedFiles) {
    const keys = new Set(texts.flatMap(keysOf));
    const pass = unread ? { copies: true, files: true } : notebookPass(null, line => lineKeyed(line, keys));
    if (!unread) try {
      const notebook = selectedFiles();
      pass.files = notebook.failed !== undefined || !notebook.complete;
    } catch { pass.files = true; }
    return saidAfterPasses(answer, pass, written);
  }
  const pass = unread ? { copies: true, files: true } : finishNoteFiles(bot, undefined, scope);
  if (!texts.length && !pass.copies && !pass.files && written) { releaseLog(); return answer; }
  return saidAfterPasses(answer, pass, written);
}

/** `press`: the pass of the Forget that calls, whose own turns kept it before the delete. */
export function finishNoteFiles(requester: string | null = null, phrase?: string, press?: string) {
  let copies = false, files = false;
  const db = database(), live = phrase && digestOf(phrase);
  for (const pass of notebookPasses(db)) {
    if (pass.epoch || (requester && (pass.copies ?? pass.bot) !== requester)) continue;
    const keys = new Set(pass.keys), exact = pass.exact;
    const holds = !exact ? (line: string) => keys.has(forgottenLineKey(line) ?? "")
      : phrase && live === exact.digest ? (line: string) => line.includes(phrase)
      : (line: string) => holdsPhraseDigest(line, { exact, folded: [] });
    try {
      // A turn admitted after the press may have read the file and can write it back. Its end takes the pass over before this one retires it.
      const scope = pass.scope ?? "record-" + pass.epoch;
      if (pass.bot && scope !== press && turnInProgress(pass.bot) && !keptRows(db).some(row => row.bot === pass.bot && scopeOf(row.pass) === scope))
        transaction(tx => keepRecordTurns(tx, [pass.bot], pass.keys, scope, exact));
      if (pass.copies) forgetCopyLinesHolding(db, holds, pass.copies === "*" ? null : [pass.copies], () => !!exact);
      else if (!executionStore()?.bots.some(bot => bot.id === pass.bot) ||
          !forgetNoteFile(pass.bot, holds, passProgress(db, pass))) { files = true; continue; }
      retireNotebook(db, pass);
    } catch { if (pass.copies) copies = true; else files = true; }
  }
  return { copies, files };
}


/** A forget of a phrase by the core door (memcore/door.ts): every turn in reach stopped (confirmed) first, then the door's delete. Reach
 *  "owner": the Settings forget (every bot); a bot and chat: the owner's own turn's memory_forget {phrase} (that bot's turns, the asking one too).
 *  MAIN-RULING :21366 (b)+(c): after the door's work commits, with the gate still closed, the two notebook passes forgetOne's step 5 runs, on
 *  every line holding the phrase as the door matches a note (as given, case and spacing included, door.ts holdsPhrase): the stored copies and
 *  the notebook files of the reach's bots (owner: every bot in the store, also one with no chats; tool: the asking bot only). A pass that
 *  failed or did not finish is said: stored false and "notebook" pending. A re-sent forget (same key, the door's replay) runs them again. Then the log scrub (saidAfterPasses). */
export const forgetPhraseStopped = <T>(door: (notebook?: () => void) => T, reach: ForgetReach = "owner", phrase?: string, step0?: () => boolean): Promise<T> => stopFirst(reach, phrase === undefined ? [] : [phrase], line => phrase !== undefined && line.includes(phrase), phrase ? [{ digest: digestOf(phrase), units: phrase.length, kind: KEPT_PHRASE }] : [], async (bots, _stopped, plan) => {
  // no phrase (or an empty one, which the door's match finds in every line): not known, every start it crossed is refused (fail closed)
  if (crossing) { crossing.rows = phrase ? [] : null; if (phrase) crossing.phrase = phraseDigest(phrase); }
  if (phrase === undefined) return door();
  const holds = (line: string) => line.includes(phrase), fileBots = reach === "owner" ? (executionStore()?.bots.map(entry => entry.id) ?? bots) : bots;
  // B3 step 0 (Astra r8 pass 2 High 1): the door's own refusal and replay reads, without their side effects (memcore/door.ts
  // memcoreOwnerPhraseStep0 / memcoreToolPhraseStep0). A refused request throws here: no SCAN, no key or owed row, so no stop can leave the
  // start pass its lines. A replay owes no keys (the first run owed them) and keeps the log row, the door's replay and the passes.
  const replay = step0?.() ?? false;
  // B1 (S3): the lines the phrase reaches are owed by key before the door cuts anything, so a stop from here on leaves the start pass
  // (finishOwedForgets, units-0 keys) every copy and file line to cut, not only a log row; the owner's reach owes them as `*`
  // the phrase itself is owed too, as the door matches it (exact, inside a word too; OWED_PHRASE): a stop before the door's core delete leaves
  // the start pass the core notes holding it, not only the notebook lines (Astra 602079d1b2 High: units-0 keys never match a note)
  const keys = replay ? [] : phraseLineKeys(reach === "owner" ? null : bots, fileBots, holds), fresh: Array<readonly [string, string]> = [];
  const exact = phraseDigest(phrase).exact;
  const owed: ReadonlyArray<readonly [string, number]> = replay ? [] : [...keys.map(key => [key, 0] as const), [OWED_PHRASE + exact.digest, exact.units]];
  const written = reserveLog((reach === "owner" ? ["*"] : bots).flatMap(bot => owed.map(([digest, units]) => [bot, digest, units] as const)), fresh);
  // a door that throws may have committed its chat rewrite first (memcore/door.ts forgetInChats, then its epoch transaction): the row
  // stays for the start's pass, never taken back on a throw (fail closed; Astra cdefa115d8 High)
  const requester = reach === "owner" ? null : reach.botId;
  const scope = plan.length ? scopeOf(plan[0]!.id) : randomUUID();
  const work = keysGoWhenRefused(() => door(() => markNotebooks(database(), fileBots, [], 0, openMemcore(DATA_DIR).database,
    requester ?? undefined, exact, scope)), fresh);
  const answer = work();
  const pass = finishNoteFiles(requester, phrase, scope);
  if (!pass.copies && !pass.files) releaseKeys(fresh);
  return saidAfterPasses(answer, pass, written);
});

type Group = { bot: string; rows: ReadonlyArray<{ digest: string; units: number }>; core: boolean; notebooks: readonly string[] };
/** Rev 1 rule 1, the settle: ONE messages.db transaction. A group whose core, chat windows and every notebook finished is deleted; a `*`
 *  group whose core and windows finished but the notebooks of bots K did not is replaced by rows (k, digest, units); anything else stays.
 *  A busy log writes the log row (holds nobody), deleted only by a pass with both logs free and no call row left. `keep` (switch off): no
 *  write. A failed transaction leaves every row (fail closed). Then `held` is what the call rows say. */
function settle(groups: readonly Group[], windows: boolean, log: boolean, keep: boolean, pass: boolean): Rescue | undefined {
  const rescue = rescueReport(DATA_DIR);
  const parts = new Map(groups.map(group => [group.bot, group.core && windows ? "notebook" : "core"] as const));
  for (const group of groups) for (const bot of group.notebooks) if (group.core && windows) parts.set(bot, "notebook");
  if (!keep) try {
    transaction(db => {
      const del = { run: (bot: string, digest: string) => deleteOwed(db, "bot_id=? AND digest=?", bot, digest) }, add = { run: (bot: string, digest: string, units: number) => putOwed(db, bot, digest, units) };
      for (const group of groups) {
        if (!group.core || !windows || (group.notebooks.length && group.bot !== "*")) continue;
        for (const row of group.rows) { del.run(group.bot, row.digest); for (const bot of group.notebooks) add.run(bot, row.digest, row.units); }
      }
      for (const group of groups) {
        const bots = group.bot === "*" ? executionStore()?.bots.map(entry => entry.id) ?? [] : [group.bot];
        for (const bot of bots) releaseIfClean(db, bot);
      }
      if (!log) add.run("", "", 0);
      else if (pass && !hasForgetRows(db, OWED, "bot_id<>''")) deleteOwed(db, "digest=''");
      recordRescue(db, rescue);
    });
  } catch { /* every row stays: their bots stay held */ }
  const before = held.size;
  try {
    const db = database();
    const bots = (db.prepare(`SELECT DISTINCT bot_id FROM ${forgetRows(db, OWED)} WHERE bot_id<>''`).all() as Array<{ bot_id: string }>).map(row => String(row.bot_id));
    held = new Map(bots.map(bot => [bot, parts.get(bot) ?? held.get(bot) ?? "core"]));
  } catch { for (const group of groups) held.set(group.bot, parts.get(group.bot) ?? "core"); }
  // a bot freed by this pass: queued room work is pumped (as when a running forget ends)
  if (held.size < before) stops?.ended();
  return rescue;
}

/** MAIN-RULING n4:21198 floor: no start is ever refused for an owed forget. The pass holds only the bots its unfinished rows name (rev 1);
 *  a pass that cannot even read its rows holds every bot (fail closed); the next pass (start or Retry) tries again. */
export function finishOwedForgetsAtStart(retry = false): void {
  try { finishOwedForgets(retry); } catch (error) {
    held = new Map([["*", "core"]]);
    console.warn(`a forget from before the restart could not be read; every turn waits until a pass finishes it (${error instanceof Error ? error.message : String(error)})`);
  }
}
/** Try again ends the idle engine sessions that may still hold forgotten words. One that is busy or not confirmed closed stays owed. */
export async function endStaleSessions(): Promise<void> {
  if (!memcoreOn()) return;
  const index = openMemcore(DATA_DIR);
  if (!coreForgetPending(index).includes("engine-sessions")) return;
  await Promise.all((memcoreStaleSessions() ?? []).map(async session => {
    try { if (await stops?.endSession?.(session.bot, session.key)) memcoreSessionEnded(session); } catch { /* stays owed */ }
  }));
  settleOpenDebts(index);
}
/** Rev 1 section (d): the owner's Try again, on the Settings memory route. The same pass, synchronous, in the running server; refused while
 *  a forget is running. Answers the card's new state. */
export function retryOwedForgets(): ReturnType<typeof forgetHeldState> {
  if (running) throw busy("a forget is running; try again when it ends.");
  // Give an owner who opened too late after Restart a new baseline for the next one.
  if (inherited.size && !epoch) {
    const uptime = uptimeMs();
    if (uptime !== null) transaction(db => rememberRun(db, uptime));
  }
  finishOwedForgetsAtStart(true);
  finishKeptPassesAtStart(true);
  stops?.ended();
  // Copy registration is independent of the core switch and can outlast the file.
  if (cleanupOwed().includes("rescue-copy")) registerRescue();
  finishOwedForgetVacuum();
  return forgetHeldState();
}
/** rev 5d section 2 + DESIGN-FORGETSTART-1026 rev 1 rule 1: at start (and Retry), before any turn, in both switch states. No row: one read.
 *  Rows: per call row group the core, then each bot's notebook, by the rows' digests; then once the chat windows and one TRUNCATE checkpoint
 *  of messages.db and of the core file; then the settle. Never throws for a part. */
export function finishOwedForgets(retry = false): void {
  const db = database();
  const rows = db.prepare(`SELECT bot_id,digest,units FROM ${forgetRows(db, OWED)}`).all() as Array<{ bot_id: string; digest: string; units: number }>;
  if (!rows.length) { held = new Map(); startPassOwed = false; return; }
  const byBot = new Map<string, Array<{ digest: string; units: number }>>();
  for (const row of rows) if (row.bot_id !== "") { const list = byBot.get(row.bot_id) ?? []; list.push({ digest: row.digest, units: Number(row.units) }); byBot.set(row.bot_id, list); }
  const corePath = memcoreFile(DATA_DIR);
  // (self-review H1 of q1026-memint r44, design N1) a call row outlives a failed core delete for the rest of its process (step 6), so the owner
  // may have saved the words again since: only a note whose seq is no later than its phrase's last cut (forgotten_phrases created_at, the
  // core's last note seq at the forget, written in the call row's transaction) is deleted here, the cut memcore/step-back.ts exports by
  const lastForget = (bot: string, digest: string): number => {
    const row = db.prepare(`SELECT max(created_at) AS at FROM ${forgetRows(db, "forgotten_phrases")} WHERE digest=?${bot === "*" ? "" : " AND bot_id=?"}`).get(...(bot === "*" ? [digest] : [digest, bot])) as { at: number | null } | undefined;
    return row?.at ?? Number.MAX_SAFE_INTEGER;
  };
  // switch off: no core file here (DESIGN-MEMINT-SWITCHOFF-1026 R1, memory/routes.ts memcoreOpenAtStart refuses the start beside one), so the
  // call rows are kept (their bots held) and the next switch-on start finishes the forget under the owed cut (re-upgrade.ts resetForgetCuts)
  // memory set aside at this open (database.ts, 1.0.22: an unreadable memory never stops the start): its notebook copies are not read, so the
  // call rows stay (their bots held) for a pass that can read them
  const core = memcoreOn() && existsSync(corePath), keep = !memcoreOn(), aside = connectionHoldCode(db) === MEMORY_OPEN_HOLD;
  const missingWords = new Set<string>(), failed = new Set<string>();
  const groups: Group[] = [];
  for (const [bot, list] of byBot) {
    const cuts = list.map(row => ({ ...row, cut: lastForget(bot, row.digest) }));
    const phrases = list.filter(row => row.digest.startsWith(OWED_PHRASE)).map(row => ({ digest: row.digest.slice(OWED_PHRASE.length), units: row.units }));
    const holdsPhrase = (text: string) => phrases.some(exact => holdsPhraseDigest(text, { exact, folded: [] }));
    const holds = (text: string, seq = 0) => holdsDigest(cuts.filter(row => seq <= row.cut), text) || holdsPhrase(text);
    // a notebook line a carried forget by id took out (units 0, forgotten-phrases.ts FORGET_OWED): that exact line leaves the copies and files;
    // a phrase's owed line (B1) is matched on its raw text, never on the line key that drops list numbers (Astra r8 pass 2 High 2)
    const keys = new Set(list.filter(row => row.units === 0).map(row => row.digest));
    const lineHolds = (line: string) => holds(line) || (keys.size > 0 && (keys.has(forgottenLineKey(line) ?? "") || keys.has(phraseLineKey(line))));
    let coreDone = true;
    if (core) try {
      const index = openMemcore(DATA_DIR);
      try { coreDone = forgetInCore(index, bot === "*" ? null : [bot], holds).left === 0 && (bot === "*" || !phrases.length || forgetInCore(index, [WORKSPACE_BOT], holdsPhrase).left === 0); } finally { memcoreEpochsReload(index); }
    } catch { coreDone = false; }
    // MAIN-RULING n4:21287 (2): the notebook copies' lines holding the words are keyed and taken out of every copy, as the live call does;
    // copies are not per bot, so one not cleaned keeps the group whole (as the core)
    if (aside) coreDone = false;
    // a line a carried by-id key reached keeps that key's form (its renumbering stays out, MAIN-RULING :44050); a phrase's line its exact text
    else try { forgetCopyLinesHolding(db, lineHolds, bot === "*" ? null : [bot], line => !keys.has(forgottenLineKey(line) ?? "")); } catch { coreDone = false; }
    const botIds = bot === "*" ? (executionStore()?.bots.map(entry => entry.id) ?? []) : [bot];
    const notebooks = botIds.filter(id => {
      try {
        const scopes = topicScopes(db, id, "word-").filter(scope => list.some(row => scope.startsWith("word-" + row.digest + "-")));
        if (!scopes.length) scopes.push("word-" + list[0]!.digest + "-" + randomUUID());
        const notebook = forgetNotebookLines([id], [], { match: lineHolds, ...topicProgress(db, id, scopes) });
        if (notebook.missingTopicsOnly) missingWords.add(id);
        else if (!notebook.complete) failed.add(id);
        return !notebook.complete;
      } catch { failed.add(id); return true; }
    });
    groups.push({ bot, rows: list, core: coreDone, notebooks });
  }
  // chat windows (memcore/chat-windows.ts): a forget cut off before its windows were re-purged re-purges them now, with the forgotten lists it
  // already committed (Astra 032b154686 H2); a re-purge that cannot finish keeps every call row (table a)
  let windows = true;
  if (core) try { openMemcore(DATA_DIR); windows = chatWindowsRepurged(undefined, true); } catch { windows = false; }
  // Never wait on a reader here. The idle scrub takes over a busy log after listen or Try again.
  let log = false, step = "pages";
  try { log = handBackFreePages(db) && (step = "messages log", foldLogWithin(db, 0)) && (step = "core log", !core || foldLogWithin(openMemcore(DATA_DIR).database, 0)); } catch { log = false; }
  if (!log) console.info(`[forget] the owed log pass stopped at the ${step} (transaction open ${db.isTransaction}, readers ${walReaderHolders().join(",") || "none"}); its row stays`);
  settle(groups, windows, log, keep || aside, true);
  if (retry && windows && !keep && !aside) for (const id of missingWords) {
    if (!failed.has(id) && held.get(id) === "notebook" && groups.every(group => group.bot !== id || group.core)) held.set(id, "editor");
  }
  vacuumOwed = !log && !keep && !aside;
  if (windows) startPassOwed = false;
}
/** H117 C3 (MAIN-RULING n4:25282): the one VACUUM a forget cut off before it owes runs in the hand-back worker, off the serving thread, once
 *  the start has listened (index.ts runAfterListen: inside the start its lock would refuse the start's own writes); the log row stays until
 *  it reports, then the start's pass runs again. Refused for now (root-set-compaction.ts forgetVacuumRefused: the start's own check of
 *  earlier memory is still running, say): the rewrite alone is asked for again (runOwedRewrite). A rewrite that ran and failed: the row
 *  stays for the next start or Try again. */
let vacuumOwed = false;
/** A Forget by id whose door threw may owe the start's pass more than the log: its log row is not the timer's (runOwedRewrite) to take. */
let startPassOwed = false;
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
  try {
    const db = database();
    // (nothing to rewrite: this start's pass found a log busy, held by the start's own work say, and the log alone is asked for until it is free)
    if (!forgetVacuumOwed(db) || forgetVacuumRefused(db)) { askOwedRewrite(); return; }
  } catch { return; }
  // a forget running when it reports: the pass runs once that forget has ended (its settle keeps the log row), never dropped (N-13). Its
  // log is first scrubbed off the serving thread as a live forget's is (wal-maintenance copies the VACUUM's log, which the pass's one TRUNCATE
  // found busy with no transaction open and no reader, q1026-forgetkill r14 ev/diagA, diagB), so that TRUNCATE has nothing left to wait on
  const scrubbed = clearFreedPages(database(), { hold: holdWritersForIndexBuild }).then(async done => {
    if (!done) return false;
    if (await scrubWalAfterDelete(OWNER_SEND_QUEUE_MS).catch(() => false)) return true;
    askOwedRewrite();
    return false;
  }, () => false);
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
    if (vacuumOwed) askOwedRewrite();
  }).finally(() => {
    owedPass = undefined;
    stops?.ended();
  });
}

/** The rewrite alone, for a start or a Forget it was refused to: asked again every second, by one timer, until it may run. It only rewrites
 *  messages.db, marks that done and scrubs its log (and the core file's). It deletes, matches and replays nothing: what a Forget still owes beyond the rewrite
 *  (its call rows) stays for the next start or Try again, whose pass knows no reach (guest places) and no cut (notes saved since). */
const OWED_REWRITE_ASK_MS = 1_000;
let owedAsk: ReturnType<typeof setTimeout> | undefined;
function askOwedRewrite(): void {
  owedAsk ??= setTimeout(() => { owedAsk = undefined; runOwedRewrite(); }, OWED_REWRITE_ASK_MS).unref();
}
/** A Forget that answered "disk-log" while the folder still owes the rewrite. */
function rewriteLeftOwed(): void { try { if (forgetVacuumOwed(database())) askOwedRewrite(); } catch { /* the next start asks */ } }
const turnLive = (): boolean => (stops?.bots() ?? []).some(bot => stops!.liveChats(bot).length > 0 || (stops!.keptChats?.(bot).length ?? 0) > 0);
function runOwedRewrite(): void {
  // (Quit has begun: the next start finishes it, never a rewrite inside the few seconds a close has)
  if (serverQuitting() || sealedForShutdown()) return;
  let rewrite = false;
  try {
    const db = database();
    if (!hasForgetRows(db, OWED, "bot_id='' AND digest=''")) return;
    rewrite = forgetVacuumOwed(db); // false: another Forget did it, or this timer before; only its log is left
    if (running || owedPass || turnLive() || stops?.filesHeld?.() || (rewrite && forgetVacuumRefused(db))) { askOwedRewrite(); return; }
  } catch { askOwedRewrite(); return; }
  const begun = forgetsBegun, reserved = logsReserved;
  let freed = false;
  const scrubbed = clearFreedPages(database(), { hold: holdWritersForIndexBuild }).then(done => { freed = done; return done && scrubWalAfterDelete(rewrite ? OWNER_SEND_QUEUE_MS : undefined); }).catch(() => false);
  const pass = scrubbed.then(async done => {
    // (a Forget that waited for this starts first, as for the start's rewrite: its own words are in the log again, so the log is asked once more)
    await new Promise(resolve => setImmediate(resolve));
    if (running || forgetsBegun !== begun || logsReserved !== reserved) askOwedRewrite();
    // a rewrite that ran and failed, a file that cannot hand pages back, or a Forget that threw: the row is the next start's
    else if (!freed || startPassOwed) return;
    else if (done && coreLogFolded()) releaseLog();
    else askOwedRewrite(); // rewritten, but a reader still holds a log: asked until it lets go
  });
  if (!rewrite) return; // the log alone holds up no turn and no Forget
  owedFinish = scrubbed.then(() => undefined);
  owedPass = pass.finally(() => {
    owedPass = undefined;
    stops?.ended();
  });
}
/** The core file's log too, as the start's pass does before the log row goes. One short try: a reader is met again at the next ask. */
function coreLogFolded(): boolean {
  try { return !memcoreOn() || !existsSync(memcoreFile(DATA_DIR)) || foldLogWithin(openMemcore(DATA_DIR).database, 0); } catch { return false; }
}
