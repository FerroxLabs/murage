// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Thread recall (THREAD-RECALL-DESIGN r6 and S): a bot reads its own direct conversations with the owner through three read-only tools,
// thread_search, thread_list and thread_read. This file is the handler behind /api/internal/memory/thread-search|thread-list|thread-read.
//
// What it guarantees, in the order the design states it:
//  - Rules 1 and 2: the set of threads is recallThreads(access), computed on every call from the live roster; an empty set answers the fixed
//    "no-threads-for-this-audience" status.
//  - Rules 15 to 17: every row passes the reader door with Murage-voice rows and copies left out; a needle is re-tested on the shown text; the
//    two outcome classes ("still being checked", "could not be judged") are counted and never conflated.
//  - Rules 11 to 14 and 23a, and the seal (S1): one synchronous block, after the last await, re-checks the turn binding, preflights the sources,
//    re-derives the audience and the door verdicts, seals the thread, persists what the turn read, adds it to the running turn and releases
//    exactly the surviving rows. Nothing in that block awaits.
//
// The turn lineage is only ever `host.lineage()` (the turnOutputRoots entry of the authenticated generation): nothing here looks a turn up by
// thread (no currentTurnLineage, runningTurnFor, writerTurnFor or memberOf).
import { emailDerivedText, markTurnEmailDerived, recallRowsOutside } from "./email/external-marks.ts";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { engineTitleOf, forgottenForEngine } from "./forget-refs.ts";
import { database, transaction } from "./database.ts";
import { onRollback } from "./tx-scope.ts";
import { recallVisible } from "./memory/recall-visibility.ts";
import { botRows, botViewer, doorReader, type BotRow } from "./bot-read.ts";
import { isMurageVoice } from "./murage-voice.ts";
import { senderWithheld } from "./transcript-page.ts";
import { transcriptRowCheck } from "./partition-sources.ts";
import { denyLookup, lineageLive } from "./memory/deny-read.ts";
import { deletedChatRepliesKeptFrom } from "./memory/deleted-chat-reply.ts";
import { ownerDirectChat } from "./memory/disclosures.ts";
import { forgottenMessageSources } from "./memory/replay-lineage.ts";
import { memoryState } from "./memory/repository.ts";
import { executionStore } from "./execution-audience.ts";
import { memcoreOn } from "./memcore/door.ts";
import { lineAuthor, newestMessageAt, readActiveLeafOrNewest, readMessage, searchMessagesWithMeta, textLinesAlongBranch } from "./message-db.ts";
import { isTurnOpen, recordTurnReads } from "./memory/lineage-write.ts";
import { addRootsToRunningTurn, addSourcesToRunningTurn, shownLinesRoots, sourcesRoom, TURN_SOURCES_MAX, type RunningTurnLineage, type ShownLine } from "./steer-lineage.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { packLoan, recallThreads, type MemoryAccess, type PackLoanTurn } from "./memory/policy.ts";
import type { LineageRef, LineageAudience, LineageVerdict, PromptPart } from "./memory/lineage-types.ts";
import { lineRefs, promptPart } from "./memory/prompt-parts.ts";
import { branchRows } from "./branch-store.ts";
import { fencePageText } from "./browser-untrusted.ts";
import { PACK_LENT_MAX, PACK_PAGE, type DelegationPack, type DelegationPackRow, type PackBinding } from "./delegation-pack/types.ts";
import type { Message } from "./store.ts";
import { resolveTimeWindow } from "./time-window.ts";

/** Rule 14: calls per generation (the 13th is refused). */
export const THREAD_CALLS_PER_TURN = 12;
/** Rule 21: the most an answer may weigh as the proxy measures it, under its 32,768-byte refusal. */
export const THREAD_ENVELOPE_BUDGET = 30_720;
/** Rule 9: the proxy accepts an id of up to 256 bytes, so the budget is measured with one that long. */
const PLACEHOLDER_ID = "x".repeat(256);
const PAGE = 20;
const REFILLS = 3;
const TITLE_CHARS = 120;
const TEXT_CHARS = 2000;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 90;
const READ_DEFAULT = 25;

export const NO_THREADS_STATUS = "no-threads-for-this-audience";
export const NO_THREADS_LINE = "This conversation does not reach past threads.";
export const PARTIAL_LINE = "older or same-instant lines may not have been searched; pass oldest_at as before (or continue, when the answer has one), or read the thread";
export const CHECKING_LINE = "Some lines are still being checked; ask again in a moment for those.";
export const OUT_OF_ROOM_LINE = "this turn has read as much as it can; answer with what you have";
export const UNRECORDED_LINE = "this turn could not record what it read; answer with what you have";
export const NOT_ACTIVE_LINE = "this turn is no longer active; answer with what you have";
/** DESIGN-MEMRAW-1025 section 6: in paused, off and capture only the transcript look-up answers with no content, like memory_search. */
export const MEMORY_NOT_ACTIVE_LINE = "Memory is paused or off, so earlier conversations can't be looked up; answer without them";
export const CALLS_LINE = "this turn has used the thread tools as many times as it can; answer with what you have";
const unavailableLine = (n: number) => `${n} ${n === 1 ? "line" : "lines"} could not be judged and ${n === 1 ? "is" : "are"} left out.`;
const sameInstantLine = (n: number) => `At least ${n} more ${n === 1 ? "line shares" : "lines share"} the instant of oldest_at and ${n === 1 ? "is" : "are"} not reached by before.`;

/** What the handler keeps per generation, beside the entry of `internalTurnOwners` (rules 8 and 14), deleted with it. */
export interface ThreadRecallState {
  calls: number;
  /** Message ids this generation has been handed by a search or read answer, with their thread. */
  released: Map<string, string>;
  /** The seal bump for this generation has been written (design S1: once, before the first releasing answer). */
  sealed: boolean;
  /** Rule 22: set at the memory mount when the turn's audience reaches at least one thread (`recallThreads(access)` is not empty). */
  eligible?: boolean;
  /** Where a search that showed nothing stopped (the last row it looked at: time and rowid) and its query; the answer carries only the index
   * (`continue`), never the time, and the index continues that query only, so another query cannot pin the stopping row's time (MAIN-RULING
   * n4:12775). The rowid makes the continuation exact: rows sharing the stopping instant are neither skipped nor looked at twice. */
  continues?: Array<{ at: number; rowid: number; query: string }>;
  /** The live append-only list shared with this generation’s provider-write guard. */
  pack?: { bindings: PackBinding[]; turn(packId: string): PackLoanTurn };
}

export type ThreadRecallTool = "thread_search" | "thread_list" | "thread_read";

export interface ThreadRecallHost {
  claim: { readonly threadId: string; readonly botId: string; readonly generation: string };
  /** The access for this turn as it stands now, or null when it no longer exists (re-derived at release, rule 23a). */
  access(): MemoryAccess | null;
  /** `turnOutputRoots.get(claim.threadId)`; nothing else is ever used as the turn (rule 12). */
  lineage(): RunningTurnLineage | undefined;
  /** `internalCapabilities.isActive(claim)`. */
  active(): boolean;
  /** `internalTurnOwners.get(claim.threadId)?.generation`. */
  ownerGeneration(): string | undefined;
  /** The per-generation state on the turn's `internalTurnOwners` entry, created on first use; undefined when the entry is gone. */
  state(): ThreadRecallState | undefined;
  /** `store.sealThread(botId, threadId)`: the immediate, throwing save (design S1). */
  seal(): void;
  /** Lets the loop run between judgment and release (the last await). */
  yield(): Promise<void>;
  /** Writes the answer. Called inside the synchronous release block, so nothing awaits between persistence and the answer. */
  respond(status: number, body: unknown, provenance?: import("./memory/lineage-types.ts").StagedResultProvenance): void;
}

const dateOrTime = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}\.\d{3}Z)?$/, "before must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS.sssZ");
const queryText = z.string().refine(value => { const bytes = Buffer.byteLength(value, "utf8"); return bytes >= 3 && bytes <= 512; }, "query must be 3 to 512 UTF-8 bytes");
const windowEnd = z.string().min(1).max(40);
const searchArgs = z.object({ query: queryText, before: dateOrTime.optional(), continue: z.string().regex(/^k\d{1,3}$/, "continue must be a previous answer's continue").optional(), since: windowEnd.optional(), until: windowEnd.optional() }).strict();
const listArgs = z.object({ before: dateOrTime.optional() }).strict();
const readArgs = z.object({ message_id: z.string().min(1).max(256), direction: z.enum(["before", "after", "around"]), limit: z.number().int().min(1).max(40).optional() }).strict();

/** `before` as epoch ms: a bare date means the start of that day on the owner's calendar, as since/until (time-window.ts). Undefined for
 * no cutoff; NaN is refused by the caller. */
function beforeMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  let ms = NaN;
  try { ms = value.length === 10 ? resolveTimeWindow({ since: value }).since! : Date.parse(value); } catch { /* refused below */ }
  if (!Number.isFinite(ms)) throw Object.assign(new Error("before is not a real date"), { status: 400 });
  return ms;
}
const iso = (at: number): string => new Date(at).toISOString();

/** The proxy's measure of an answer: its whole JSON-RPC envelope with a 256-byte id, plus the newline (memory-proxy.ts result()). */
export function envelopeBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: PLACEHOLDER_ID, result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: false } })) + 1;
}

/** `text` cut at `max` code points (never inside a surrogate pair). */
function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const points = Array.from(text);
  return points.length <= max ? { text, cut: false } : { text: points.slice(0, max).join(""), cut: true };
}

// ── The door ────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Seen { readonly threadId: string; readonly row: BotRow }
interface Judged { shown: Seen[]; checking: number; unavailable: number; /** `threadId\u0000id` of rows left out as forgotten, or whose forgotten state could not be told. */ gone: Set<string> }
const CHECKING_REASONS: ReadonlySet<string> = new Set(["pending", "thread-not-ready", "not-built"]);
const outcomeOf = (verdict: LineageVerdict | undefined): "shown" | "silent" | "checking" | "unavailable" => {
  if (!verdict) return "unavailable";
  if (verdict.state === "shown") return "shown";
  if (verdict.state === "withheld") return "silent";
  return CHECKING_REASONS.has(verdict.reason) ? "checking" : "unavailable";
};

/** Rules 15 to 17: the rows a bot may be handed, in order. Murage-voice rows and copies are skipped before anything else (a silent policy
 * exclusion), a withheld verdict is silent, a row whose check threw or whose verdict is "pending", "thread-not-ready" or "not-built" is
 * counted as still being checked, and "no-lineage", "lookup-error" and "footprint-wide" as could not be judged. The current thread reads with
 * the content reader, every other thread with the owner's audience. */
export function judgeRows(access: MemoryAccess, items: ReadonlyArray<{ threadId: string; message: Message }>): Judged {
  const db = database();
  const byThread = new Map<string, Message[]>();
  for (const { threadId, message } of items) {
    const list = byThread.get(threadId);
    if (list) list.push(message); else byThread.set(threadId, [message]);
  }
  let checking = 0, unavailable = 0;
  const gone = new Set<string>();
  const shownKeys = new Map<string, BotRow>();
  const live = lineageLive(db);
  for (const [threadId, messages] of byThread) {
    const check = transcriptRowCheck(db, access.botId, threadId);
    const candidates: Message[] = [];
    for (const message of messages) {
      try {
        if (isMurageVoice(message) || message.copyOf) continue;
        if (message.kind !== "text" || typeof message.text !== "string" || !message.text) continue;
        if (!check(message)) continue;
        candidates.push(message);
      } catch { checking += 1; }
    }
    if (!candidates.length) continue;
    // A line the owner forgot is never handed out, whoever the audience and whether or not line lineage is live (silent, like a withheld
    // verdict). Forgotten is the one definition project-memory-tools.ts and All chats use: stamped `withheldFromBots: "forgotten"`, or its
    // message source deleted, denied or tombstoned (messageSourceForgotten). When that cannot be told, the rows are left out (fail closed).
    const remembered = recallableRows(threadId, candidates);
    if (remembered === null) { unavailable += candidates.length; for (const message of candidates) gone.add(`${threadId}\u0000${message.id}`); continue; }
    if (remembered.length < candidates.length) { const kept = new Set(remembered); for (const message of candidates) if (!kept.has(message)) gone.add(`${threadId}\u0000${message.id}`); }
    if (!remembered.length) continue;
    const audience: LineageAudience | null = threadId === access.threadId ? null : { owner: true, scopeIds: [], view: access.view };
    let admitted = remembered;
    if (live) {
      const verdicts = denyLookup(db, { threadId, lines: remembered.map(message => ({ messageId: message.id, author: lineAuthor(message) })) }, doorReader(audience));
      admitted = [];
      for (const message of remembered) {
        const outcome = outcomeOf(verdicts.get(message.id));
        if (outcome === "shown") admitted.push(message);
        else if (outcome === "checking") checking += 1;
        else if (outcome === "unavailable") unavailable += 1;
      }
    }
    // D1: a kept reply made with a deleted chat's words is handed to no bot (deleted-chat-reply.ts)
    if (audience === null && admitted.length) {
      const kept = deletedChatRepliesKeptFrom(db, ownerDirectChat(threadId, access) ? access.botId : null, threadId, admitted.map(message => message.id));
      admitted = admitted.filter(message => !kept.has(message.id));
    }
    if (!admitted.length) continue;
    for (const row of botRows(db, botViewer(access.botId), threadId, admitted, { audience })) shownKeys.set(`${threadId}\u0000${row.id}`, row);
  }
  const shown: Seen[] = [];
  for (const { threadId, message } of items) {
    const row = shownKeys.get(`${threadId}\u0000${message.id}`);
    if (row) { shown.push({ threadId, row }); shownKeys.delete(`${threadId}\u0000${message.id}`); }
  }
  return { shown, checking, unavailable, gone };
}

/** `messages` of one thread without withheld owner lines, forgotten rows or deleted, denied or tombstoned sources, or null when that
 * cannot be told. */
function recallableRows(threadId: string, messages: readonly Message[]): Message[] | null {
  try {
    const gone = forgottenMessageSources(threadId, messages.map(message => message.id));
    return messages.filter(message => recallVisible(message) && !gone.has(message.id));
  } catch { return null; }
}

/** thread_list's lastAt: the newest line of the thread the owner has not forgotten, so a forgotten line's time never shows. Null when the
 * thread has no such line or it cannot be told (the thread is then not listed: fail closed). */
const NEWEST_PAGE = 64;
function newestRememberedAt(threadId: string): number | null {
  try {
    const db = database();
    if (db.prepare("SELECT 1 FROM memory_deny WHERE kind='thread' AND id=? LIMIT 1").get(threadId)) return null;
    let below = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = db.prepare("SELECT rowid AS rid, id, at, role, json_extract(json,'$.withheldFromBots') AS withheldFromBots FROM messages WHERE thread_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?")
        .all(threadId, below, NEWEST_PAGE) as unknown as Array<{ rid: number; id: string; at: number; role: string; withheldFromBots: unknown }>;
      if (!rows.length) return null;
      const gone = forgottenMessageSources(threadId, rows.map(row => String(row.id)));
      for (const row of rows) if (recallVisible(row) && !gone.has(String(row.id))) return Number(row.at);
      below = Number(rows[rows.length - 1]!.rid);
    }
  } catch { return null; }
}

/** The same verdicts asked again for rows already judged (rule 23a): a row gone from the store, or no longer shown, is not in the answer. */
function rejudge(access: MemoryAccess, rows: ReadonlyArray<Seen>, needle?: string): Judged {
  const items: Array<{ threadId: string; message: Message }> = [];
  for (const { threadId, row } of rows) {
    const message = readMessage(threadId, row.id);
    if (message) items.push({ threadId, message });
  }
  const judged = judgeRows(access, items);
  return needle === undefined ? judged : { ...judged, shown: judged.shown.filter(({ row }) => row.text.toLowerCase().includes(needle)) };
}

// ── The shapes ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface ThreadInfo { title: string; kind: "chat" | "task"; createdAt: number }
function threadInfo(botId: string, threadId: string): ThreadInfo {
  const bot = executionStore()?.bot(botId);
  const task = bot?.tasks?.find(candidate => candidate.threadId === threadId);
  const work = Boolean(task && (task.automationEventId || task.channelProjectDesk || task.sharedWork));
  const db = database(), forgotten = forgottenForEngine(db, threadId);
  const first = forgotten.any ? db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid LIMIT 1").get(threadId) : undefined;
  const title = engineTitleOf(forgotten, "chat", String(task?.title ?? bot?.title ?? ""), first ? { firstLineId: String(first.id) } : {});
  return {
    title: cut(title, TITLE_CHARS).text,
    kind: work ? "task" : "chat",
    createdAt: task?.createdAt ?? 0,
  };
}
const speakerName = (row: BotRow): string => row.role === "user" ? "owner" : row.speaker?.name || "bot";
/** F2 S3 (W8c): a page stays text; a picture on a read row reads as a plain marker, never its stored path (lent pictures go to the engine apart). */
const PICTURE_NOT_SHOWN = "[picture not shown]";
const pictureMarked = (text: string): string => text.replace(/<attached-image\b[^>]*>/g, PICTURE_NOT_SHOWN);
function readRow(row: BotRow, carried?: () => void, whole = false, metadata: Pick<Message, "id" | "externalContent"> = row) {
  const text = pictureMarked(row.text);
  const shown = whole ? { text, cut: false } : cut(text, TEXT_CHARS);
  return { messageId: row.id, at: iso(row.at), speaker: speakerName(row), text: emailDerivedText(metadata, shown.text, carried), ...(shown.cut ? { truncated: true as const } : {}) };
}
const snippetOf = (text: string, needle: string): string => {
  const at = Math.max(0, text.toLowerCase().indexOf(needle));
  const start = Math.max(0, at - SNIPPET_BEFORE), end = Math.min(text.length, at + needle.length + SNIPPET_AFTER);
  return (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ").trim() + (end < text.length ? "…" : "");
};

interface Hit { threadId: string; threadTitle: string; messageId: string; at: string; speaker: string; snippet: string; truncated?: true }
interface Plan {
  /** Everything the answer may release, in answer order, before the page cut and the envelope trim. */
  rows: Seen[];
  /** How many of `rows` one page holds; the rest are held back (they prove a next page exists) and are never released. */
  limit: number;
  /** Builds the answer for the rows kept after judgment and trim; `rest` are the rows held back or trimmed (never released). */
  build(kept: Seen[], notes: { checking: number; unavailable: number; trimmed: boolean; rest: Seen[]; truncated: boolean }): Record<string, unknown>;
  /** Which end of `rows` the envelope trim drops first: "end" is the oldest of a newest-first page, "start" the oldest of a chronological
   * read, "far" the end of a read farther from its anchor. */
  trim: "start" | "end" | "far";
  checking: number;
  unavailable: number;
  needle?: string;
  anchorId?: string;
}

// ── thread_search ───────────────────────────────────────────────────────────────────────────────────────────────────

function planSearch(access: MemoryAccess, set: readonly string[], args: z.infer<typeof searchArgs>, cutoff: number | undefined, cutoffRowid: number | undefined, since: number | undefined, continues: NonNullable<ThreadRecallState["continues"]>, carried?: () => void): Plan {
  const needle = args.query.trim().toLowerCase();
  const collected: Seen[] = [];
  const seenIds = new Set<string>();
  let checking = 0, unavailable = 0, partial = false, cursor = cutoff, cursorRowid = cutoffRowid, refills = 0;
  let undecided = 0;
  // the last row a window looked at when it stopped with rows left: the continuation when no hit is shown (MAIN-RULING n4:12699 H1)
  let scanned: { at: number; rowid: number } | undefined, handle: string | undefined, shownHandle: string | undefined;
  // each hit's rowid, so an answer that shows hits continues from its last one exactly, same instant included (ASTRA n4:12886)
  const rowids = new Map<string, number>();
  for (;;) {
    const found = searchMessagesWithMeta(args.query, PAGE + 1, set, { judge: "door" }, cursor, cursorRowid);
    scanned = found.position;
    const items: Array<{ threadId: string; message: Message }> = [];
    for (const hit of found.hits) {
      const message = readMessage(hit.threadId, hit.messageId);
      if (message && (since === undefined || message.at >= since)) items.push({ threadId: hit.threadId, message });
      if (hit.cursor !== undefined) rowids.set(`${hit.threadId}\u0000${hit.messageId}`, Number(hit.cursor.split(":")[1]));
    }
    const judged = judgeRows(access, items);
    checking += judged.checking; unavailable += judged.unavailable; undecided += judged.checking + judged.unavailable;
    for (const seen of judged.shown) {
      // the LIKE matched the stored text: the needle must also be in the text the bot is shown
      if (!seen.row.text.toLowerCase().includes(needle)) continue;
      const key = `${seen.threadId}\u0000${seen.row.id}`;
      if (seenIds.has(key)) continue;
      seenIds.add(key); collected.push(seen);
    }
    // newest first: a hit older than the window's floor means everything after it is older still, so the search is complete. A batch that
    // filled only says older rows exist (and those are below the floor), so that partial is not carried; a short batch's partial is kept.
    const reachedFloor = since !== undefined && found.hits.length > 0 && found.hits[found.hits.length - 1]!.at < since;
    // rule 6: the search's own partial is never discarded, whether or not the page filled
    if (found.partial && !(reachedFloor && found.hits.length >= PAGE + 1)) partial = true;
    if (reachedFloor) {
      if (undecided > 0 && collected.length <= PAGE) partial = true;
      break;
    }
    if (found.hits.length < PAGE + 1) {
      // rule 6: a short batch ends the search, but a candidate the door could not decide has no replacement unless the page is already full
      if (undecided > 0 && collected.length <= PAGE) partial = true;
      break;
    }
    if (collected.length > PAGE) break;
    // the refill resumes right after the last hit, rowid included: a visible match sharing that hit's instant is never skipped (ASTRA r4 pass 2)
    const lastHit = found.hits[found.hits.length - 1]!;
    cursor = lastHit.at; cursorRowid = lastHit.cursor === undefined ? undefined : Number(lastHit.cursor.split(":")[1]);
    // out of refills: the continuation is that same position, so older matches stay reachable when nothing was shown (ASTRA r4 pass 3)
    if (refills >= REFILLS) { partial = true; if (cursorRowid !== undefined) scanned = { at: cursor, rowid: cursorRowid }; break; }
    refills += 1;
  }
  const titles = new Map<string, string>();
  const titleOf = (threadId: string) => { let title = titles.get(threadId); if (title === undefined) { title = threadInfo(access.botId, threadId).title; titles.set(threadId, title); } return title; };
  const baseHeld = collected.length > PAGE;
  return {
    rows: collected, limit: PAGE,
    checking, unavailable, needle, trim: "end",
    build(kept, notes) {
      const shown = kept;
      const rest = notes.rest;
      const hits: Hit[] = shown.map(({ threadId, row }) => ({ threadId, threadTitle: titleOf(threadId), messageId: row.id, at: iso(row.at), speaker: speakerName(row), snippet: emailDerivedText(row, snippetOf(row.text, needle), carried) }));
      if (notes.truncated && hits.length) hits[hits.length - 1]!.truncated = true;
      const last = shown[shown.length - 1]?.row.at;
      // oldest_at is only ever a shown line's time. Nothing shown: no time at all; the continuation is the server-side position, handed out
      // as an index (the window's last row may be forgotten or withheld, so its time never leaves; MAIN-RULING n4:12775)
      const oldest = last;
      if (last === undefined && scanned !== undefined && handle === undefined) { continues.push({ at: scanned.at, rowid: scanned.rowid, query: args.query }); handle = `k${continues.length - 1}`; }
      const held = baseHeld || rest.length > 0 || notes.trimmed;
      const isPartial = partial || notes.trimmed;
      // hits shown and more to come: continue resumes right after the last shown hit (its time is already oldest_at), so a line at that
      // instant that was not looked at, in any thread, is still reached; `before: oldest_at` skips that instant (ASTRA n4:12886)
      const lastShown = shown[shown.length - 1];
      const shownRowid = lastShown === undefined ? undefined : rowids.get(`${lastShown.threadId}\u0000${lastShown.row.id}`);
      // fit() builds again after each size trim: the one entry this call owns is re-pointed at the hit actually kept last, so hits trimmed
      // out of the answer are searched again on continue, never skipped (self-review r5)
      if (last !== undefined && shownRowid !== undefined && (held || isPartial)) {
        if (shownHandle === undefined) { continues.push({ at: last, rowid: shownRowid, query: args.query }); shownHandle = `k${continues.length - 1}`; }
        else continues[Number(shownHandle.slice(1))] = { at: last, rowid: shownRowid, query: args.query };
      }
      const sameInstant = last === undefined ? 0 : rest.filter(({ row }) => row.at === last).length;
      const out: Record<string, unknown> = {
        hits, oldest_at: oldest === undefined ? null : iso(oldest), more: held || isPartial, partial: isPartial,
        checking: notes.checking, unavailable: notes.unavailable,
      };
      if (last === undefined && handle !== undefined) out.continue = handle;
      if (last !== undefined && shownHandle !== undefined && (held || isPartial)) out.continue = shownHandle;
      if (sameInstant > 0) out.same_instant = sameInstant;
      const lines = [...(isPartial ? [PARTIAL_LINE] : []), ...(sameInstant > 0 ? [sameInstantLine(sameInstant)] : []), ...(notes.checking > 0 ? [CHECKING_LINE] : []), ...(notes.unavailable > 0 ? [unavailableLine(notes.unavailable)] : [])];
      if (lines.length) out.notes = lines;
      return out;
    },
  };
}

// ── thread_list ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface ListedThread { threadId: string; title: string; kind: "chat" | "task"; createdAt: string; lastAt: string; current: boolean }
function listThreads(access: MemoryAccess, set: readonly string[], cutoff: number | undefined): { threads: ListedThread[]; held: boolean } {
  const rows: Array<ListedThread & { last: number }> = [];
  for (const threadId of set) {
    // the newest line's time only when that line is not forgotten; otherwise the newest remembered line's (a forgotten line never shows)
    const newest = newestMessageAt(threadId);
    const last = newest === null ? null : newestRememberedAt(threadId);
    if (last === null || (cutoff !== undefined && last >= cutoff)) continue;
    const info = threadInfo(access.botId, threadId);
    rows.push({ threadId, title: info.title, kind: info.kind, createdAt: info.createdAt ? iso(info.createdAt) : iso(last), lastAt: iso(last), current: threadId === access.threadId, last });
  }
  rows.sort((a, b) => b.last - a.last || a.threadId.localeCompare(b.threadId));
  return { threads: rows.slice(0, PAGE).map(({ last: _last, ...thread }) => thread), held: rows.length > PAGE };
}

// ── thread_read ─────────────────────────────────────────────────────────────────────────────────────────────────────

function planRead(access: MemoryAccess, set: readonly string[], args: z.infer<typeof readArgs>, released: ReadonlyMap<string, string>, carried?: () => void): Plan | "not-reachable" {
  const threadId = released.get(args.message_id);
  if (!threadId || !set.includes(threadId)) return "not-reachable";
  const anchor = readMessage(threadId, args.message_id);
  if (!anchor) return "not-reachable";
  // the line itself must still read as shown, or the thread opens around nothing (one answer, never a membership oracle)
  if (!judgeRows(access, [{ threadId, message: anchor }]).shown.length) return "not-reachable";
  const limit = args.limit ?? READ_DEFAULT;
  const leaf = readActiveLeafOrNewest(threadId);
  // rule 8: the active branch in the branch's own order (branchRows), never storage rowid; an anchor that is not on that branch reads as not-reachable
  const walk = (direction: "before" | "after", need: number) => textLinesAlongBranch(threadId, leaf, anchor.id, direction, need);
  const checking = (): Plan => ({
    rows: [], limit, checking: 1, unavailable: 0, trim: "end",
    build: () => ({ rows: [], more: true, checking: 1, unavailable: 0, notes: [CHECKING_LINE] }),
  });
  let older: Message[] = [], newer: Message[] = [], moreOlder = false, moreNewer = false, includeAnchor = false;
  if (args.direction === "before") {
    const got = walk("before", limit);
    if (got.unknown) return checking();
    if (!got.anchorOnBranch) return "not-reachable";
    ({ rows: older, more: moreOlder } = got);
  } else if (args.direction === "after") {
    const got = walk("after", limit);
    if (got.unknown) return checking();
    if (!got.anchorOnBranch) return "not-reachable";
    ({ rows: newer, more: moreNewer } = got);
  } else {
    const before = Math.floor((limit - 1) / 2), after = limit - 1 - before;
    includeAnchor = true;
    const back = walk("before", before), forward = walk("after", after);
    if (back.unknown || forward.unknown) return checking();
    if (!back.anchorOnBranch || !forward.anchorOnBranch) return "not-reachable";
    ({ rows: older, more: moreOlder } = back);
    ({ rows: newer, more: moreNewer } = forward);
  }
  const ordered = [...older.reverse(), ...(includeAnchor ? [anchor] : []), ...newer];
  const judged = judgeRows(access, ordered.map(message => ({ threadId, message })));
  const baseMore = moreOlder || moreNewer;
  return {
    rows: judged.shown, limit: Number.MAX_SAFE_INTEGER, anchorId: anchor.id,
    checking: judged.checking, unavailable: judged.unavailable,
    trim: args.direction === "before" ? "start" : args.direction === "after" ? "end" : "far",
    build(kept, notes) {
      const rows = kept.map(({ row }) => readRow(row, carried));
      if (notes.truncated && rows.length) {
        const rowOut = rows[rows.length - 1]! as { truncated?: true };
        rowOut.truncated = true;
      }
      const more = baseMore || notes.trimmed || notes.rest.length > 0;
      const out: Record<string, unknown> = { rows, more, checking: notes.checking, unavailable: notes.unavailable };
      const lines = [...(notes.checking > 0 ? [CHECKING_LINE] : []), ...(notes.unavailable > 0 ? [unavailableLine(notes.unavailable)] : [])];
      if (lines.length) out.notes = lines;
      return out;
    },
  };
}

// ── Fitting the envelope (rule 21) ──────────────────────────────────────────────────────────────────────────────────

/** Drops rows from the end the plan names until the answer fits the budget; one row that cannot fit is cut with `truncated`. Pure: nothing is
 * released here. The dropped rows come back as `rest`. */
export function fit(plan: Plan, rows: Seen[], notes: { checking: number; unavailable: number }): { body: Record<string, unknown>; kept: Seen[] } {
  let kept = rows.slice(0, plan.limit), trimmed = false, rest: Seen[] = rows.slice(plan.limit);
  const make = (truncated: boolean) => plan.build(kept, { ...notes, trimmed, rest, truncated });
  let body = make(false);
  const dropIndex = (): number => {
    if (plan.trim === "start") return 0;
    if (plan.trim === "end") return kept.length - 1;
    const anchor = kept.findIndex(({ row }) => row.id === plan.anchorId);
    return anchor < 0 || anchor >= kept.length / 2 ? 0 : kept.length - 1;
  };
  while (envelopeBytes(body) > THREAD_ENVELOPE_BUDGET && kept.length > 1) {
    const [gone] = kept.splice(dropIndex(), 1);
    rest = [gone!, ...rest]; trimmed = true;
    body = make(false);
  }
  if (envelopeBytes(body) > THREAD_ENVELOPE_BUDGET && kept.length === 1) {
    // one row that cannot fit: shorten its words until it does
    const only = kept[0]!;
    let points = Array.from(only.row.text);
    while (points.length > 1 && envelopeBytes(body) > THREAD_ENVELOPE_BUDGET) {
      points = points.slice(0, Math.max(1, Math.floor(points.length / 2)));
      kept = [{ threadId: only.threadId, row: Object.freeze({ ...only.row, text: points.join("") }) as BotRow }];
      body = make(true);
    }
  }
  return { body, kept };
}

// ── The handler ─────────────────────────────────────────────────────────────────────────────────────────────────────

const refuse = (host: ThreadRecallHost, status: number, error: string): void => host.respond(status, { error }, { refs: [] });
/** 1.0.25 core, switch on: memory is paused, capture only or off, so the thread tools answer nothing. Asked at the route and again after each last await. */
const memoryNotActive = () => memcoreOn() && memoryState().mode !== "active";

/** Rule 12: the turn is the very object the dispatch of this generation opened, and every other fact about the generation still agrees. */
function bindTurn(host: ReleaseHost): RunningTurnLineage | null {
  const { claim } = host;
  const lineage = host.lineage();
  if (!lineage || lineage.generation !== claim.generation || lineage.botId !== claim.botId) return null;
  if (!isTurnOpen(lineage.turn) || !host.active() || host.ownerGeneration() !== claim.generation) return null;
  return lineage;
}

const refsOf = (rows: ReadonlyArray<Seen>): LineageRef[] => rows.map(({ threadId, row }) => ({ kind: "line" as const, threadId, messageId: row.id }));
const shownOf = (rows: ReadonlyArray<Seen>): ShownLine[] => rows.map(({ threadId, row }) => ({ threadId, id: row.id, role: row.role }));

type ReleaseHost = Pick<ThreadRecallHost, "claim" | "access" | "lineage" | "active" | "ownerGeneration" | "state" | "seal">;
interface ReleaseScope { threads: readonly string[]; allows?(row: Seen): boolean }
interface ReleaseOutcome<T> { body: T; kept: Seen[]; listed?: Array<{ threadId: string; at: number }> }

/** The shared synchronous release boundary. The caller supplies only its eligible set and representation;
 * binding, fresh access, row judgment, source capacity, sealing, persistence and ancestry stay together. */
function releaseRows<T>(host: ReleaseHost, plan: Pick<Plan, "rows" | "checking" | "unavailable" | "needle">,
  scope: (access: MemoryAccess) => ReleaseScope,
  render: (rows: Seen[], notes: { checking: number; unavailable: number }, fresh: MemoryAccess | null, set: readonly string[]) => ReleaseOutcome<T>,
  remember = true): { outcome: ReleaseOutcome<T>; provenance: import("./memory/lineage-types.ts").StagedResultProvenance } | { error: string } {
  const lineage = bindTurn(host), state = host.state();
  if (!lineage || !state) return { error: NOT_ACTIVE_LINE };
  const fresh = host.access();
  const freshScope: ReleaseScope = fresh ? scope(fresh) : { threads: [] };
  let checking = plan.checking, unavailable = plan.unavailable;
  let candidates = plan.rows.filter(row => freshScope.threads.includes(row.threadId) && (!freshScope.allows || freshScope.allows(row)));
  if (fresh && candidates.length) {
    const again = rejudge(fresh, candidates, plan.needle);
    candidates = again.shown;
    checking += again.checking; unavailable += again.unavailable;
  }
  const outcome = render(candidates, { checking, unavailable }, fresh, freshScope.threads);
  const released = outcome.kept;
  if (released.length) {
    const room = sourcesRoom(lineage, shownOf(released)), sources = lineage.sources;
    if (sources === undefined || sources === "over" || sources.length + room > TURN_SOURCES_MAX) return { error: OUT_OF_ROOM_LINE };
  }
  const refs = refsOf(released), lines = shownOf(released);
  const roots = refs.length ? shownLinesRoots(LineageAllowance.tool(), lines, undefined, host.claim.threadId) : undefined;
  const prepare = () => {
    if (refs.length) transaction(tx => { if (!recordTurnReads(tx, lineage.turn, refs)) throw new Error("thread reads not recorded"); });
  };
  const commit = () => {
    if (!released.length && !outcome.listed?.length) return;
    const sealed = state.sealed, previous = new Map(state.released);
    onRollback(() => { state.sealed = sealed; state.released.clear(); for (const [id, thread] of previous) state.released.set(id, thread); });
    if (!state.sealed) { host.seal(); state.sealed = true; }
    if (refs.length) {
      addSourcesToRunningTurn(lineage, lines);
      addRootsToRunningTurn(host.claim.threadId, lineage, roots!);
      if (remember) for (const { threadId, row } of released) state.released.set(row.id, threadId);
    }
    recallRowsOutside(host.claim.threadId, outcome.listed ?? released.map(({ threadId, row }) => ({ threadId, at: row.at })));
  };
  // Dispatcher pack preparation has no response sink here; the resulting
  // prompt retains these refs and must still enter the concrete engine writer.
  if (!("respond" in host)) { prepare(); commit(); }
  return { outcome, provenance: { refs, consumingTurn: lineage.turn, prepare, commit } };

}

/** A server prompt builder uses the same generation state and seal as its thread tools.
 * turn() must read the current run and source unattended state; replay supplies the stored delegated anchor for this pack. */
export interface PackReleaseHost extends ReleaseHost {
  turn(packId: string): PackLoanTurn;
  packSuppressed?: true;
  memoryLastResort?: boolean;
}

/** Decode only bounded ID metadata. This read is also available to the dispatch's write guard. */
export function readDelegationPack(id: string): DelegationPack | null {
  try {
    const row = database().prepare("SELECT * FROM delegation_packs WHERE id=?").get(id) as unknown as DelegationPackRow | undefined;
    if (!row) return null;
    const refs: unknown = JSON.parse(row.refs), prepared: unknown = JSON.parse(row.prepared);
    const ids = (value: unknown): value is string[] => Array.isArray(value) && value.length <= PACK_LENT_MAX && value.every(id => typeof id === "string" && id.length > 0 && id.length <= 256);
    if (!ids(refs) || !ids(prepared) || prepared.some(id => !refs.includes(id))) return null;
    return Object.freeze({ ...row, refs: Object.freeze([...new Set(refs)]), prepared: Object.freeze([...new Set(prepared)]) });
  } catch { return null; }
}

/** Select a chronological suffix by walking newest first. Page zero deliberately stops at the first
 * overflow (including an oversized row); older pages remove individually unfit rows before selection. */
function selectWhole(rows: Seen[], measure: (kept: Seen[]) => number, budget: number, limit = PACK_PAGE): Seen[] {
  let kept: Seen[] = [];
  for (let i = rows.length - 1; i >= 0 && kept.length < limit; i--) {
    const next = [rows[i]!, ...kept];
    if (measure(next) > budget) break;
    kept = next;
  }
  return kept;
}

/** BotRow contains only admitted words; fetch the email flag without replacing those words with raw text. */
function wholeContext(rows: Seen[], origin: string, older = false): (kept: Seen[]) => string {
  const formatted = new Map(rows.map(seen => [seen, readRow(seen.row, undefined, true, readMessage(seen.threadId, seen.row.id) ?? seen.row)]));
  return kept => kept.length ? fencePageText(JSON.stringify({ rows: kept.map(row => formatted.get(row)!), ...(older ? { older_lines: true } : {}) }),
    { origin, kind: "delegation-context" }) : "";
}

/** Whole rows, oldest first, measured after email formatting and the outer fence. No partial source line is lent. */
export function fitWhole(rows: Seen[], origin: string, budget = THREAD_ENVELOPE_BUDGET, older = false): { body: string; kept: Seen[] } {
  const make = wholeContext(rows, origin, older);
  const kept = selectWhole(rows, kept => Buffer.byteLength(make(kept), "utf8"), budget, rows.length);
  return { body: make(kept), kept };
}

/** Both prompt and tool pages cross this synchronous boundary. All candidates are fixed lent IDs;
 * source-pair loading, current loan/branch checks and releaseRows' seal and lineage writes are shared. */
function releasePack<T>(pack: DelegationPack, ids: readonly string[], host: PackReleaseHost,
  render: (rows: Seen[], origin: string, unavailable: number) => ReleaseOutcome<T>, page = false,
  sourceThreadId = pack.source_thread_id): { outcome: ReleaseOutcome<T>; binding?: PackBinding; provenance: import("./memory/lineage-types.ts").StagedResultProvenance } | { error: string } {
  if (!bindTurn(host) || !host.state()) return { error: NOT_ACTIVE_LINE };
  const access = host.access();
  const loan = access && access.threadId === host.claim.threadId && access.botId === host.claim.botId && access.generation === host.claim.generation
    ? packLoan(pack, access, host.turn(pack.id)) : null;
  const thread = sourceThreadId;
  const positions = new Map(database().prepare("SELECT id,rowid AS mrow FROM messages WHERE thread_id=? AND id IN (SELECT value FROM json_each(?))")
    .all(thread, JSON.stringify(ids)).map(row => [String(row.id), Number(row.mrow)]));
  let sourceLeafId = readActiveLeafOrNewest(thread), currentTurn = host.turn(pack.id);
  const branch = branchRows(thread, sourceLeafId);
  const items: Array<{ threadId: string; message: Message }> = [];
  if (loan?.sourceThreadId === thread) for (const ref of ids) {
    const mrow = positions.get(ref);
    if (!loan.ids.has(ref) || mrow === undefined || branch.contains(mrow) !== true) continue;
    const message = readMessage(thread, ref);
    if (message && (pack.kind !== "continuation" || !senderWithheld(message, currentTurn.senderSubject))) items.push({ threadId: thread, message });
  }
  const judged = access ? judgeRows(access, items) : { shown: [], checking: 0, unavailable: 0 };
  const origin = `your chat with ${executionStore()?.bot(pack.source_bot_id)?.name ?? "your companion"}`;
  const result = releaseRows(host, { rows: judged.shown, checking: judged.checking, unavailable: judged.unavailable }, fresh => {
    if (fresh.threadId !== host.claim.threadId || fresh.botId !== host.claim.botId || fresh.generation !== host.claim.generation) return { threads: [] };
    const currentPack = readDelegationPack(pack.id);
    currentTurn = host.turn(pack.id);
    const currentLoan = currentPack && packLoan(currentPack, fresh, currentTurn);
    if (!currentLoan || currentLoan.sourceThreadId !== thread) return { threads: [] };
    sourceLeafId = readActiveLeafOrNewest(thread);
    const currentBranch = branchRows(thread, sourceLeafId);
    return { threads: [thread], allows: ({ row }) => {
      const mrow = positions.get(row.id);
      return currentLoan.ids.has(row.id) && mrow !== undefined && currentBranch.contains(mrow) === true;
    } };
  }, rows => render(rows, origin, ids.length - rows.length), false);
  if ("error" in result || !result.outcome.kept.length) return result;
  const { kept } = result.outcome;
  for (const { threadId, row } of kept) emailDerivedText(readMessage(threadId, row.id) ?? row, row.text, () => markTurnEmailDerived(host.claim.threadId));
  const binding: PackBinding = Object.freeze({ packId: pack.id, destinationThreadId: host.claim.threadId, generation: host.claim.generation,
    sourceThreadId: thread, sourceLeafId, driverKind: currentTurn.driverKind,
    refs: Object.freeze(kept.map(({ row }) => Object.freeze({ id: row.id, mrow: positions.get(row.id)! }))),
    anchor: currentTurn.anchor ? Object.freeze({ ...currentTurn.anchor }) : null, ...(page ? { page: true as const } : {}) });
  return { ...result, binding };
}

/** Up to three packs in newest-first discovery order, sharing one byte budget. Nothing is stored as prepared here:
 * the caller adds these parts to buildPrompt and hands these bindings to its guard at every provider write. */
export function releaseDelegationPacks(packIds: readonly string[], host: PackReleaseHost): {
  parts: PromptPart[]; bindings: PackBinding[]; lines: number; released: Map<string, string[]>;
} | null {
  if (host.packSuppressed || host.memoryLastResort) return null;
  // section 6: lent lines are recall of another chat, behind the same door as the thread tools; off, paused and capture only lend nothing.
  // With the 1.0.25 core on, the lent lines are the job's hand-off, not recall, and are released in every mode (Q-PACK, MAIN-RULING :12395).
  if (!memcoreOn() && memoryState().mode !== "active") return null;
  const parts: PromptPart[] = [], bindings: PackBinding[] = [], released = new Map<string, string[]>();
  let budget = THREAD_ENVELOPE_BUDGET, lines = 0;
  for (const id of [...new Set(packIds)].slice(0, 3)) {
    try {
      const pack = readDelegationPack(id);
      if (!pack) continue;
      const result = releasePack(pack, pack.refs.slice(-PACK_PAGE), host,
        (rows, origin) => fitWhole(rows, origin, budget - (parts.length ? 2 : 0), pack.refs.length > PACK_PAGE));
      if ("error" in result || !result.binding) continue;
      const { kept, body } = result.outcome;
      const ids = kept.map(({ row }) => row.id);
      parts.push(promptPart(body, lineRefs(result.binding.sourceThreadId, ids)));
      bindings.push(result.binding);
      budget -= Buffer.byteLength(body, "utf8") + (parts.length > 1 ? 2 : 0);
      lines += kept.length; released.set(id, ids);
    } catch { /* A pack that cannot be checked leaves the delegation's note alone. */ }
  }
  return parts.length ? { parts, bindings, lines, released } : null;
}

interface OlderAnswer { context: string; more: boolean; unavailable?: number; notice?: string }
function fitOlder(rows: Seen[], origin: string, unavailable: number, notice: string, limit: number): ReleaseOutcome<OlderAnswer> {
  const context = wholeContext(rows, origin);
  let readable = rows;
  const make = (kept: Seen[]): OlderAnswer => ({ context: context(kept),
    more: kept.length > 0 && readable.indexOf(kept[0]!) > 0,
    ...(unavailable ? { unavailable } : {}), ...(!kept.length ? { notice } : {}) });
  // The count and `more` are part of the measured answer. Removing an unfit row can grow
  // the count or change true to false; repeat until every remaining row still fits alone.
  for (;;) {
    const fitting = readable.filter(row => envelopeBytes(make([row])) <= THREAD_ENVELOPE_BUDGET);
    if (fitting.length === readable.length) break;
    unavailable += readable.length - fitting.length;
    readable = fitting;
  }
  const kept = selectWhole(readable, kept => envelopeBytes(make(kept)), THREAD_ENVELOPE_BUDGET, limit);
  return { body: make(kept), kept };
}

async function releaseOlder(args: z.infer<typeof readArgs>, binding: PackBinding, state: ThreadRecallState, host: ThreadRecallHost): Promise<void> {
  const packState = state.pack!;
  await host.yield(); // The last await; no release, binding or prepared write precedes it.
  // the route asked the 1.0.25 mode before this await; ask it again (Astra :12081)
  if (memoryNotActive()) return refuse(host, 409, "MEMORY_NOT_ACTIVE");
  if (host.state() !== state || state.pack !== packState || !bindTurn(host)) return refuse(host, 409, NOT_ACTIVE_LINE);
  if (memoryState().mode !== "active") return refuse(host, 409, MEMORY_NOT_ACTIVE_LINE); // section 6: a pause that landed in the yield
  const pack = readDelegationPack(binding.packId);
  const source = pack ? executionStore()?.bot(pack.source_bot_id)?.name ?? "your companion" : "your companion";
  const notice = `No older lines were lent for this job. Ask ${source} if you need more.`;
  const cursor = pack?.refs.indexOf(args.message_id) ?? -1;
  if (!pack || cursor < 0) return host.respond(200, { context: "", more: false, notice });
  const result = releasePack(pack, pack.refs.slice(0, cursor), { ...host, turn: id => packState.turn(id) },
    (rows, origin, unavailable) => fitOlder(rows, origin, unavailable, notice, args.limit ?? PACK_PAGE), true, binding.sourceThreadId);
  if ("error" in result) return refuse(host, 409, result.error);
  const commit = result.provenance.commit;
  const provenance = { ...result.provenance, commit: () => {
    commit?.();
    if (!result.binding) return;
    const length = packState.bindings.length;
    onRollback(() => { packState.bindings.length = length; });
    packState.bindings.push(result.binding);
    const current = readDelegationPack(pack.id);
    if (!current) throw new Error("delegation pack disappeared before release");
    database().prepare("UPDATE delegation_packs SET prepared=? WHERE id=?")
      .run(JSON.stringify([...new Set([...current.prepared, ...result.binding.refs.map(ref => ref.id)])]), pack.id);
  } };
  host.respond(200, result.outcome.body, provenance);
}

/** Serves one thread tool call. `body` is the parsed request body; the answer goes out through `host.respond`, exactly once. */
export async function threadRecallRoute(tool: ThreadRecallTool, body: unknown, access: MemoryAccess, host: ThreadRecallHost): Promise<void> {
  const state = host.state();
  if (!state || host.ownerGeneration() !== host.claim.generation) return refuse(host, 409, NOT_ACTIVE_LINE);
  // 1.0.25 core, switch on (DESIGN-MEMRAW-1025 section 6 mode table and D1, MAIN-RULING 2026-11-30T10:29Z): there is ONE door, and the
  // transcript look-up is behind it. In paused, capture only and off the thread tools answer that memory is paused or off, with no content
  // and before any read; the memory mount puts it in plain words (drivers/memory-proxy.ts). Owner: q1025-memraw-forget.
  if (memoryNotActive()) return refuse(host, 409, "MEMORY_NOT_ACTIVE");
  // DESIGN-MEMRAW-1025 section 6 (reverses rule 18; MAIN-RULING 2026-11-28T17:44:06Z "pause stops capture and recall at once"): the thread
  // tools are the recall door too. Off, paused (an integrity hold reads paused) and capture only answer with no content, before any read.
  if (memoryState().mode !== "active") return refuse(host, 409, MEMORY_NOT_ACTIVE_LINE);
  // rule 14: counted before any read, empty answers included
  state.calls += 1;
  if (state.calls > THREAD_CALLS_PER_TURN) return refuse(host, 409, CALLS_LINE);

  let args: z.infer<typeof searchArgs> | z.infer<typeof listArgs> | z.infer<typeof readArgs>, cutoff: number | undefined, cutoffRowid: number | undefined, since: number | undefined;
  try {
    args = (tool === "thread_search" ? searchArgs : tool === "thread_list" ? listArgs : readArgs).parse(body ?? {});
    cutoff = tool === "thread_read" ? undefined : beforeMs((args as { before?: string }).before);
    if (tool === "thread_search") {
      // the time window: `until` ends the search like `before` does (the older of the two wins), `since` is its floor
      const { since: from, until } = resolveTimeWindow(args as { since?: string; until?: string });
      since = from;
      if (until !== undefined) cutoff = cutoff === undefined ? until : Math.min(cutoff, until);
      const handle = (args as { continue?: string }).continue;
      if (handle !== undefined) {
        const stop = state.continues?.[Number(handle.slice(1))];
        if (stop === undefined || stop.query !== (args as { query: string }).query) throw new Error("continue is not from this turn's search for this query");
        // the older bound wins: a before/until at or below the stopping instant already excludes every row of it
        if (cutoff === undefined || cutoff > stop.at) { cutoff = stop.at; cutoffRowid = stop.rowid; }
      }
    }
  } catch (error) {
    const problem = error instanceof z.ZodError ? error.issues.slice(0, 4).map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") : error instanceof Error ? error.message : "bad request";
    return refuse(host, 400, `Thread request rejected: ${problem}`);
  }

  if (tool === "thread_read") {
    const read = args as z.infer<typeof readArgs>;
    const binding = read.direction === "before" ? state.pack?.bindings.find(binding => binding.refs.some(ref => ref.id === read.message_id)) : undefined;
    if (binding) return releaseOlder(read, binding, state, host);
  }

  const set = recallThreads(access);
  if (!set.length) return host.respond(200, { status: NO_THREADS_STATUS, notice: NO_THREADS_LINE }, { refs: [] });
  // rule 12, once after the body is read
  if (!bindTurn(host)) return refuse(host, 409, NOT_ACTIVE_LINE);

  let plan: Plan | "not-reachable", listed: ListedThread[] | undefined, listHeld = false;
  if (tool === "thread_search") plan = planSearch(access, set, args as z.infer<typeof searchArgs>, cutoff, cutoffRowid, since, state.continues ??= [], () => markTurnEmailDerived(host.claim.threadId));
  else if (tool === "thread_read") plan = planRead(access, set, args as z.infer<typeof readArgs>, state.released, () => markTurnEmailDerived(host.claim.threadId));
  else {
    const listing = listThreads(access, set, cutoff);
    listed = listing.threads; listHeld = listing.held;
    plan = { rows: [], limit: PAGE, checking: 0, unavailable: 0, trim: "start", build: () => ({}) };
  }
  if (plan === "not-reachable") return host.respond(200, { rows: [], status: "not-reachable" }, { refs: [] });

  // the last await: the loop runs here, and anything may change before the release block below
  await host.yield();
  // memory may have been paused or turned off during that await (Astra :12081): ask the mode again, with nothing released yet
  if (memoryNotActive()) return refuse(host, 409, "MEMORY_NOT_ACTIVE");
  // section 6: a pause (or off, capture only, a hold) committed during the yield closes the door before anything is released
  if (memoryState().mode !== "active") return refuse(host, 409, MEMORY_NOT_ACTIVE_LINE);

  // ── one synchronous block: re-check, revalidate, seal, persist, add to the running turn, release ──
  const released = releaseRows(host, plan, fresh => ({ threads: recallThreads(fresh) }), (candidates, notes, fresh, freshSet) => {
    if (tool !== "thread_list") return fit(plan, candidates, notes);
    const body = listedBody(fresh && freshSet.length ? relisted(fresh.botId, listed!.filter(thread => freshSet.includes(thread.threadId)), cutoff) : [], listHeld, !fresh);
    return { body, kept: [], listed: (body.threads as ListedThread[]).map(thread => ({ threadId: thread.threadId, at: Date.parse(thread.lastAt) })) };
  });
  if ("error" in released) return refuse(host, 409, released.error);
  host.respond(200, released.outcome.body, released.provenance);
}

/** Release time (rule 23a for thread_list): every listed thread's lastAt asked again, so a line forgotten since the plan never gives its time;
 * a thread with no remembered line left (or one that cannot be told) is dropped. */
function relisted(botId: string, threads: ListedThread[], cutoff: number | undefined): ListedThread[] {
  const out: Array<ListedThread & { last: number }> = [];
  for (const thread of threads) {
    const last = newestRememberedAt(thread.threadId);
    if (last === null || (cutoff !== undefined && last >= cutoff)) continue;
    const { createdAt: created, title } = threadInfo(botId, thread.threadId);
    out.push({ ...thread, title, createdAt: created ? iso(created) : iso(last), lastAt: iso(last), last });
  }
  out.sort((a, b) => b.last - a.last || a.threadId.localeCompare(b.threadId));
  return out.map(({ last: _last, ...thread }) => thread);
}

function listedBody(threads: ListedThread[], held: boolean, gone: boolean): Record<string, unknown> {
  if (gone) return { threads: [], oldest_at: null, more: false };
  let kept = [...threads], trimmed = false;
  const make = (): Record<string, unknown> => ({ threads: kept, oldest_at: kept.length ? kept[kept.length - 1]!.lastAt : null, more: held || trimmed });
  let body = make();
  while (envelopeBytes(body) > THREAD_ENVELOPE_BUDGET && kept.length > 1) { kept = kept.slice(0, -1); trimmed = true; body = make(); }
  return body;
}
