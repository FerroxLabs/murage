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
import { scrubWalAfterDelete } from "../wal-maintenance.ts";
import { foldedView, holdsWords, wholeAt } from "./forget-match.ts";
import { FORGET_OWED, FORGET_OWED_DDL, noteForgottenPhrases } from "./forgotten-phrases.ts";
import { forgetWordsInput } from "./forget-words.ts";
import { existsSync } from "node:fs";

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
  /** the gate opened again: queued room work is pumped (index.ts room dispatcher) */
  ended(): void;
}
let stops: ForgetStops | null = null;
export const setForgetStops = (port: ForgetStops): void => { stops = port; };

// THE GATE (section 1): one variable, read by one function. "stuck" is never cleared in this process.
let gate: "open" | "running" | "stuck" = "open";
let ended: Promise<void> = Promise.resolve();
const busy = (message: string) => Object.assign(new Error(`memory_busy: ${message}`), { status: 409, code: "memory_busy" });
/** A turn start (and a room member's admission) asks this right after the spend wait: open = nothing; running = wait for the forget to end;
 *  stuck = 409 memory_busy. Synchronous callers (every work admission: index.ts createWorkAdmission authorize) use forgetGateState(). */
export async function forgetGateWait(): Promise<void> {
  while (gate === "running") await ended;
  if (gate === "stuck") throw busy("Restart Murage to finish a forget.");
}
export const forgetGateState = () => gate;
/** The writer routes of the stuck class (section 1): refused while a forget is stuck. */
export function assertForgetNotStuck(): void { if (gate === "stuck") throw busy("Restart Murage to finish a forget."); }

// Not memory_*: messages.db also holds the memory schema, whose check (memory/schema.ts validateMemorySchema) counts every memory_ object,
// so a memory_ name here would set the owner's memory aside at every start after a forget.
const OWED = FORGET_OWED, OWED_DDL = FORGET_OWED_DDL;
const digestOf = (folded: string) => createHash("sha256").update(folded, "utf8").digest("hex");
/** The word-free form of each word (forgotten-phrases.ts: the digest of the folded word and its folded length). */
const digests = (words: readonly string[]) => words.map(word => foldedView(word.trim()).hay).filter(Boolean).map(hay => ({ digest: digestOf(hay), units: hay.length }));
/** A text holds one of these digests as a whole word (forgotten-phrases.ts forgottenPhraseSpans' matching, limited to these digests). */
function holdsDigest(rows: ReadonlyArray<{ digest: string; units: number }>, text: string): boolean {
  const view = foldedView(text);
  for (const { digest, units } of rows) for (let at = 0; at + units <= view.hay.length; at++) {
    const window = view.hay.slice(at, at + units);
    if (digestOf(window) === digest && wholeAt(view.hay, at, window)) return true;
  }
  return false;
}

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
  const done = index.forget([], ids);
  return { notes: done.notes, left: done.left, flushed: done.flushed };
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
    // (Astra pre-check r44 :15037, Astra r45) the phrase's cut is the core's last note seq now, not a time: seq only grows (AUTOINCREMENT),
    // so a note saved before the forget is never taken for one saved after it, nor the reverse, whatever the clock did (the start's finish
    // and memcore/step-back.ts cut there). An unreadable core: the largest cut (fail closed: every note holding the words is forgotten)
    let cut = Number.MAX_SAFE_INTEGER;
    try { cut = Number((openMemcore(DATA_DIR).database.prepare("SELECT max(seq) AS seq FROM notes").get() as { seq: number | null }).seq ?? 0); } catch { /* fail closed */ }
    let already = false, messages = 0;
    try {
      ({ already, messages } = transaction(db => {
        db.exec(OWED_DDL);
        const known = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forgotten_phrases'").get()
          ? db.prepare("SELECT count(*) AS n FROM forgotten_phrases WHERE bot_id IN (SELECT value FROM json_each(?)) AND digest IN (SELECT value FROM json_each(?))").get(JSON.stringify(bots), JSON.stringify(owed.map(row => row.digest))) as { n: number } : { n: 0 };
        const add = db.prepare(`INSERT OR IGNORE INTO ${OWED}(bot_id,digest,units) VALUES(?,?,?)`);
        for (const bot of rowBots) for (const row of owed) add.run(bot, row.digest, row.units);
        for (const bot of bots) noteForgottenPhrases(db, bot, words, cut);
        const store = executionStore();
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
    // 4 LOG: messages.db's old frames; a busy core log (flushed:false) is the same outcome
    let scrubbed = false, logOwed = true;
    try { scrubbed = await scrubWalAfterDelete(); } catch { scrubbed = false; }
    // windows that could not go now are said and owed: the next start re-purges them before any turn (Astra 032b154686 H2)
    if (!windows) left.push("chat-windows");
    if (!scrubbed || !flushed || !windows) {
      if (!scrubbed || !flushed) left.push("disk-log");
      try { transaction(db => { db.exec(OWED_DDL); db.prepare(`INSERT OR IGNORE INTO ${OWED}(bot_id,digest,units) VALUES('','',0)`).run(); }); } catch { logOwed = false; }
    }
    // 5 NOTEBOOK, once (the gate is still closed)
    try {
      const notebook = forgetNotebookLines(bots, words, { contains: true });
      if (notebook.failed !== undefined || !notebook.complete) left.push("notebook");
    } catch { left.push("notebook"); }
    // 6 DONE: delete this call's rows (never the log row); twice failed = stuck until the process ends
    // (Astra/Fable 93c1f4649a H3) a log row that could not be written leaves the call rows as the start's only debt: they stay, stuck
    // (ASTRA :14973, MAIN-RULING :14984) the call rows are deleted only once the core delete is confirmed: a core delete that failed (left
    // "notes") keeps them, so the next start finishes it (finishOwedForgets) and an offline step back refuses until then (memcore/step-back.ts)
    const drop = () => transaction(db => { const del = db.prepare(`DELETE FROM ${OWED} WHERE bot_id=? AND digest=?`); for (const bot of rowBots) for (const row of owed) del.run(bot, row.digest); });
    if (!logOwed) gate = "stuck";
    else if (!left.includes("notes")) try { drop(); } catch { try { drop(); } catch { gate = "stuck"; } }
    left.push("routine-cards", "engine-sessions", "cards");
    return { forgotten: notes + messages, notes, messages, stopped, left, already,
      note: `Forgotten. I stopped what I was doing so nothing could write it again.${left.includes("notes") || left.includes("notebook") || left.includes("disk-log") || left.includes("chat-windows") ? ` Not finished: ${left.filter(item => ["notes", "notebook", "disk-log", "chat-windows"].includes(item)).join(", ")}.` : ""}` };
  });
}

/** Step 0 (the gate) and step 1 (STOP) of every forget of words, then `work` with the gate still shut: forgetOne, and the owner's Settings
 *  forget of a phrase (memory/settings.ts -> memcore/door.ts memcoreOwnerDoor; Astra :13402/:13438/:13484, door.ts:341), which deletes
 *  nothing while a turn of any bot could still write the words again. */
async function stopFirst<T>(reach: ForgetReach, work: (bots: string[], stopped: string[]) => T | Promise<T>): Promise<T> {
  if (gate !== "open") throw busy(gate === "stuck" ? "Restart Murage to finish a forget." : "a forget is already running; ask again when it ends.");
  if (!stops) throw Object.assign(new Error("MEMORY_FORGET_NOT_STARTED: the server is not ready"), { status: 503 });
  gate = "running";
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
    return await work(bots, [...stopped]);
  } finally {
    if (gate === "running") gate = "open";
    release();
    stops?.ended();
  }
}
/** A forget of a phrase by the core door (memcore/door.ts): every turn in reach stopped (confirmed) first, then the door's delete. Reach
 *  "owner": the Settings forget (every bot); a bot and chat: the owner's own turn's memory_forget {phrase} (that bot's turns, the asking one too). */
export const forgetPhraseStopped = <T>(work: () => T, reach: ForgetReach = "owner"): Promise<T> => stopFirst(reach, () => work());

/** rev 5d section 2: once at start, before any turn, in both switch states. No row: one read. Rows: the core, the notebook (and, not built
 *  yet, T7) by the rows' digests, then one TRUNCATE checkpoint of messages.db and of the core file; rows deleted only when all reported
 *  complete. FAILED: throws MEMORY_FORGET_UNFINISHED (the start stops before the first turn). */
export function finishOwedForgets(db: DatabaseSync = database()): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(OWED)) return;
  const rows = db.prepare(`SELECT bot_id,digest,units FROM ${OWED}`).all() as Array<{ bot_id: string; digest: string; units: number }>;
  if (!rows.length) return;
  const fail = (why: string) => { throw Object.assign(new Error(`MEMORY_FORGET_UNFINISHED: a forget from before the restart could not be finished (${why}). Nothing was served.`), { code: "MEMORY_FORGET_UNFINISHED" }); };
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
  // call rows are kept and the next switch-on start finishes the forget under the owed cut (re-upgrade.ts resetForgetCuts)
  const core = memcoreOn() && existsSync(corePath), keep = !memcoreOn();
  for (const [bot, list] of byBot) {
    const cuts = list.map(row => ({ ...row, cut: lastForget(bot, row.digest) }));
    const holds = (text: string, seq = 0) => holdsDigest(cuts.filter(row => seq <= row.cut), text);
    if (core) {
      const index = openMemcore(DATA_DIR);
      try {
        const done = forgetInCore(index, bot === "*" ? null : [bot], holds);
        if (done.left > 0) fail("notes");
      } finally { memcoreEpochsReload(index); }
    }
    const botIds = bot === "*" ? (executionStore()?.bots.map(entry => entry.id) ?? []) : [bot];
    const notebook = forgetNotebookLines(botIds, [], { match: holds });
    if (notebook.failed !== undefined || !notebook.complete) fail("notebook");
  }
  // the log of each file: busy is FAILED (the start's own TRUNCATE, as the migrating start runs it, database.ts)
  const truncate = (target: DatabaseSync) => { target.exec("PRAGMA busy_timeout=1000"); return Number((target.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined)?.busy ?? 1) === 0; };
  if (!truncate(db)) fail("messages log busy");
  if (core && !truncate(openMemcore(DATA_DIR).database)) fail("core log busy");
  // chat windows (memcore/chat-windows.ts): a forget cut off before its windows were re-purged (a crash, or a purge that could not run) re-purges
  // them now (after the logs: a busy log stops the start first, C1-KILL-HELD), with the forgotten lists it already committed (Astra 032b154686 H2)
  if (core) { openMemcore(DATA_DIR); if (!chatWindowsRepurged(undefined, true)) fail("chat windows"); }
  // a switch-off start keeps every call row (keep, above), so the first switch-on start also re-purges the windows; a word-free row ('','')
  // an earlier 1.0.26 switch-off start left is finished and deleted by that start too
  if (!keep) db.prepare(`DELETE FROM ${OWED}`).run();
}
