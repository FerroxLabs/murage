// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which room messages a member turn reads, when memory is on (0.1.61
// transcript fix, R-A).
//
// A room message is a room record. For a turn whose audience is the owner,
// every teammate reply stays in the transcript: a roster change, a settings
// change or what this member could recall no longer removes it. A reply that
// used something the owner forgot, deleted or changed is replaced by a
// visible withheld line (room-context.ts), never dropped.
//
// Any other room turn (a channel person's pair room, a chain a channel person
// started, words nobody proved are the owner's) keeps the per-reader replay
// filter unchanged.
import { filterMemoryReplay, roomReplayWithheld } from "./memory/disclosures.ts";
import type { MemoryAccess } from "./memory/policy.ts";
import { database } from "./database.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { messageMadeWithMemory, forgottenMessageSources, replayExclusions, threadHoldsMemoryLines, type LineageAllowance } from "./memory/replay-lineage.ts";
import { GROUP_CONTEXT_MESSAGES, withholdRoomReplies } from "./room-context.ts";
import type { Message } from "./store.ts";
import type { LineageReader, LineageRef, PromptPart } from "./memory/lineage-types.ts";
import { denyLookup } from "./memory/deny-read.ts";
import { deletedChatRepliesKeptFrom } from "./memory/deleted-chat-reply.ts";
import { lineRefs, promptPart } from "./memory/prompt-parts.ts";

export interface RoomTranscript {
  messages: Message[];
  /** Replies shown as a withheld line. Empty for a filtered transcript,
   * whose removed messages are not shown at all. */
  withheld: Set<string>;
  /** Of those, the replies the owner forgot themselves, rather than ones
   * that used something forgotten, deleted or changed. */
  forgotten: Set<string>;
  /** Of those, the replies left out only because earlier context is still being checked: nothing was withdrawn. */
  checking: Set<string>;
  /** The messages checked for this turn. The owner's "bots no longer see
   * this reply" note follows only these. */
  checked: Set<string>;
  /** Of the withheld, the kept replies made with a deleted chat's words (D1, deleted-chat-reply.ts): kept from room members, not from
   * the bot that wrote them, so the owner's note does not follow them. */
  fromOthers?: ReadonlySet<string>;
}

/** Reads one stored message by its id (an indexed read); the pin and a quoted line older than the window are fetched this way. Absent: found by
 * scanning the messages given. */
export type MessageById = (id: string) => Message | undefined;

/** A room turn checks only the lines a member prompt can show: the newest window, the pin and each quoted line. That is bounded work at every
 * room size, with memory on or off, and a line it did not check is never shown.
 * `widen(lines)` reads the same rows for a wider window of text lines (room-turn-rows.ts): a filtered transcript that
 * drops lines asks for older ones until its window is full, or the room has no more. */
export function roomTranscriptForTurn(allowance: LineageAllowance, threadId: string, messages: readonly Message[], ownerAudience: boolean, access: MemoryAccess, pinnedMessageId?: string, byId?: MessageById, widen?: (lines: number) => { rows: Message[] }, sending?: OwnerSendBinding): RoomTranscript {
  // the lines a word Forget recorded are left out whole before any window is cut (forget-refs.ts, the one engine-input filter): a pin, a
  // quoted line or a wider window reads them through the same filter
  ({ messages, byId, widen } = withoutForgottenRoom(threadId, messages, byId, widen));
  if (!ownerAudience && widen) return widenedFilter(allowance, threadId, messages, access, widen);
  if (!ownerAudience) return boundedFilter(allowance, threadId, messages, access, pinnedMessageId, byId);
  const candidates = promptCandidates(messages, pinnedMessageId, GROUP_CONTEXT_MESSAGES, byId);
  const checking = new Set<string>();
  const withheld = roomReplayWithheld(allowance, threadId, candidates, checking);
  const fromOthers = keptFromMembers(threadId, candidates, withheld);
  const forgotten = forgottenReplies(threadId, candidates, withheld);
  for (const id of forgotten) checking.delete(id);
  const lines = ownerSendsOnTheirWay(threadId, candidates, withheld, forgotten, checking, sending);
  return { messages: withholdRoomReplies(lines, withheld, forgotten, checking), withheld, forgotten, checking, checked: new Set(lines.map(m => m.id)), fromOthers };
}

/** Adds to `withheld` the lines no room member is handed after a chat deletion (D1), and returns the ones only that rule withholds. */
function keptFromMembers(threadId: string, candidates: readonly Message[], withheld: Set<string>): Set<string> {
  const only = new Set([...deletedChatRepliesKeptFrom(database(), null, threadId, candidates.map(m => m.id))].filter(id => !withheld.has(id)));
  for (const id of only) withheld.add(id);
  return only;
}

/** The owner send a room turn is delivering, as that turn bound it (index.ts runGroupMemberTurnDispatch, the pinned owner send).
 * `round`: no member is pinned, so the queue's own binding (channel-queue.ts) stands for the whole round; it records its invocation before
 * the round starts, so its delivery reads "uncertain" while the round's members run. */
export interface OwnerSendBinding { attemptId: string; bindingEpoch: number; generation: string; round?: true }

/** 1.0.26 F5 (design-f5owner-r2 R1-R3, arb-withheldc-r2): an owner line whose send has not reached an engine yet is kept out of the replay
 * by the send store (send_replay_exclusions) until it is submitted. In an owner-audience room turn:
 * R1 the line `sending` names (this turn's own binding: its generation, active, unsealed; the attempt starting or running and not
 * submitted; the owner's own line, not a copy) loses that send-state reason only. It still has to pass the deny read with its stored
 * note (deny-read.ts own-flag), Forget, hide marks and a deleted chat, and the Forget of its source; otherwise it stays withheld.
 * R2 any other line with an unended send (queued, held, stopping, bound to another turn, left by a restart) has not arrived: it is left
 * out of this turn with no stand-in and is not checked, so its stored note is neither set nor cleared.
 * R3 an ended send, an exclusion with no attempt row, and any read error stay as they were (withheld, with their note).
 * Returns the lines to render; updates the sets in place. */
function ownerSendsOnTheirWay(threadId: string, candidates: readonly Message[], withheld: Set<string>, forgotten: Set<string>, checking: Set<string>, sending: OwnerSendBinding | undefined): readonly Message[] {
  const state = ownerSendState(threadId, candidates, sending);
  if (!state) return candidates;
  if (state.delivering && !forgotten.has(state.delivering.id)) {
    try {
      const line = state.delivering;
      const verdict = denyLookup(database(), { threadId, lines: [{ messageId: line.id, author: "owner", withheldFromBots: Boolean(line.withheldFromBots) }] }, { audience: null }).get(line.id);
      if (verdict?.state === "shown") { withheld.delete(line.id); checking.delete(line.id); }
    } catch { /* R3: withheld as before */ }
  }
  if (!state.pending.size) return candidates;
  for (const id of state.pending) { withheld.delete(id); forgotten.delete(id); checking.delete(id); }
  return candidates.filter(m => !state.pending.has(m.id));
}

/** R1's one delivering line and R2's pending lines among `candidates`, read on the send store's tables. `undefined` when they cannot be read. */
function ownerSendState(threadId: string, candidates: readonly Message[], sending: OwnerSendBinding | undefined): { delivering?: Message; pending: Set<string> } | undefined {
  try {
    const db = database();
    const open = db.prepare(`SELECT a.attempt_id AS attemptId, a.message_id AS messageId, a.phase AS phase, a.delivery AS delivery
      FROM send_replay_exclusions e JOIN send_attempts a ON a.attempt_id=e.attempt_id WHERE e.thread_id=? AND e.message_id=? AND a.phase<>'terminal'`);
    const bound = db.prepare("SELECT 1 FROM send_attempt_bindings WHERE attempt_id=? AND binding_epoch=? AND generation=? AND active=1 AND sealed=0");
    let delivering: Message | undefined;
    const pending = new Set<string>();
    for (const m of candidates) {
      const row = open.get(threadId, m.id) as { attemptId: string; messageId: string | null; phase: string; delivery: string } | undefined;
      if (!row) continue;
      if (sending && !delivering && row.attemptId === sending.attemptId && row.messageId === m.id && m.role === "user" && !m.copyOf
        && (row.phase === "starting" || row.phase === "running") && row.delivery === (sending.round ? "uncertain" : "not_submitted")
        && bound.get(sending.attemptId, sending.bindingEpoch, sending.generation)) delivering = m;
      else pending.add(m.id);
    }
    return { delivering, pending };
  } catch { return undefined; }
}

/** The room's rows, its by-id read and its widened read with every line a word Forget recorded left out. */
function withoutForgottenRoom(threadId: string, messages: readonly Message[], byId?: MessageById, widen?: (lines: number) => { rows: Message[] }) {
  const forgotten = forgottenForEngine(database(), threadId);
  if (!forgotten.any) return { messages, byId, widen };
  const kept = (row: Message) => !forgotten.message(row.id) && !forgotten.card(row.id);
  return {
    messages: messages.filter(kept),
    byId: byId && ((id: string) => { const row = byId(id); return row && kept(row) ? row : undefined; }),
    widen: widen && ((lines: number) => { const read = widen(lines); return { ...read, rows: read.rows.filter(kept) }; }),
  };
}

/** The withheld lines whose own source the owner forgot (the owner's own lines too: 1.0.2 revoke-bounded r3). */
function forgottenReplies(threadId: string, messages: readonly Message[], withheld: ReadonlySet<string>): Set<string> {
  return forgottenMessageSources(threadId, messages.filter(m => withheld.has(m.id)).map(m => m.id));
}

/** The transcript a member reads when memory is not active (capture only,
 * paused or off). Receipts from when it was on still name the replies made
 * with memory, and what the owner forgot since must not come back because
 * memory stopped: the content rule still applies, as a withheld line for the
 * owner's turn and as a dropped line for anyone else. A room that never used
 * memory can still hold a line quoted by a memory saved in another chat. */
export function roomTranscriptWithoutMemory(allowance: LineageAllowance, threadId: string, messages: readonly Message[], ownerAudience: boolean, pinnedMessageId?: string, unprovenInOwnerRoom = false, options: { byId?: MessageById; whole?: boolean; reader?: LineageReader; sending?: OwnerSendBinding; room?: boolean } = {}): RoomTranscript | undefined {
  const room = withoutForgottenRoom(threadId, messages, options.byId);
  // `undefined` below tells the caller to read its own rows as they are: never when the fence left a row out
  const fenced = room.messages.length !== messages.length;
  messages = room.messages; options = { ...options, byId: room.byId };
  // `whole`: a direct conversation's replay window, already bounded by the caller (botWindow); a room is cut to what a member prompt shows.
  const candidates = options.whole ? [...messages] : promptCandidates(messages, pinnedMessageId, GROUP_CONTEXT_MESSAGES, options.byId);
  // A thread with no receipt of its own may still hold replies built on
  // memory from elsewhere (v6 output roots, e.g. cross-thread working
  // context): those are checked too (Astra r4 #3).
  // A thread that captured a reply and then had it forgotten (capture only: no receipt, no root) is not read as it is either: its
  // forgotten lines are withheld below. Two seeks of the thread's own rows (its sources, its source tombstones), never history.
  // A last resort for a non-owner audience (`reader`): the lines that reader would be refused at the send fence are dropped here too, before
  // the early return below, so a thread with nothing memory-made still gets an explicit floor. Only ever withholds more.
  const audDrop = options.reader?.audience ? audienceDrops(threadId, candidates, options.reader) : undefined;
  // During the write-time migration, the row can already prove memory use
  // before the legacy reader is retired. Keep that proof at this floor too.
  const unprovenDrop = new Set(unprovenInOwnerRoom ? candidates.filter(m => m.role !== "user" && (
    messageMadeWithMemory(threadId, m.id) || Boolean(database().prepare(`SELECT 1 FROM memory_line_lineage l
      JOIN memory_thread_no t ON t.no=l.thread_no WHERE t.thread_id=? AND l.message_id=?
      AND (l.mem_lsn IS NOT NULL OR l.footprint IS NOT NULL) LIMIT 1`).get(threadId, m.id))
  )).map(m => m.id) : []);
  // A line whose send never reached an engine (send_replay_exclusions) is judged by the full rule below in every room, memory or not
  // (ownerSendsOnTheirWay; MAIN r180 on :44723): read as it is, a stopped or failed send would reach a later turn.
  const others = !options.room ? new Set<string>() : deletedChatRepliesKeptFrom(database(), null, threadId, candidates.map(m => m.id));
  if (!others.size && !database().prepare("SELECT 1 FROM memory_disclosures WHERE thread_id=? LIMIT 1").get(threadId) && !candidates.some(m => m.copyOf)
    && !threadHoldsMemoryLines(threadId)
    && !threadHasForgottenSource(threadId) && !unprovenDrop.size && (options.whole || !holdsSendExclusion(threadId, candidates))) {
    // A sibling keeps the source alive without a tombstone. Drop its line from the engine window only.
    const ids = candidates.map(m => m.id);
    const forgotten = forgottenMessageSources(threadId, ids);
    if (!audDrop && !forgotten.size && !fenced) return undefined;
    return { messages: candidates.filter(m => !forgotten.has(m.id) && !audDrop?.has(m.id)), withheld: new Set(), forgotten: new Set(), checking: new Set(), checked: new Set(ids) };
  }
  const checking = new Set<string>();
  const withheld = replayExclusions(allowance, threadId, candidates, null, { failClosed: true, checking });
  // (a forgotten owner line is already excluded by replayExclusions: 1.0.2 revoke-bounded r3)
  for (const id of forgottenMessageSources(threadId, candidates.filter(m => m.role !== "user" && !withheld.has(m.id)).map(m => m.id))) { withheld.add(id); checking.delete(id); }
  // Words nobody proved are the owner's, in the owner's room, with no memory
  // access to check a reply against: no reply made with memory is shown.
  for (const id of unprovenDrop) { withheld.add(id); checking.delete(id); }
  if (audDrop) for (const id of audDrop) { withheld.add(id); checking.delete(id); }
  const fromOthers = new Set([...others].filter(id => !withheld.has(id)));
  for (const id of fromOthers) withheld.add(id);
  const checked = new Set(candidates.map(m => m.id));
  if (!ownerAudience) return { messages: candidates.filter(m => !withheld.has(m.id)), withheld: new Set(), forgotten: new Set(), checking: new Set(), checked };
  const forgotten = forgottenReplies(threadId, candidates, withheld);
  // a line the owner forgot is withdrawn, whatever else ran out
  for (const id of forgotten) checking.delete(id);
  const lines = options.whole ? candidates : ownerSendsOnTheirWay(threadId, candidates, withheld, forgotten, checking, options.sending);
  return { messages: withholdRoomReplies(lines, withheld, forgotten, checking), withheld, forgotten, checking, checked: lines === candidates ? checked : new Set(lines.map(m => m.id)), fromOthers };
}

/** Whether any of `candidates` has a send that never reached an engine on record. A failed read counts as yes (fail closed). */
function holdsSendExclusion(threadId: string, candidates: readonly Message[]): boolean {
  try {
    const read = database().prepare("SELECT 1 FROM send_replay_exclusions WHERE thread_id=? AND message_id=?");
    return candidates.some(m => read.get(threadId, m.id) !== undefined);
  } catch { return true; }
}

/** The ids of `candidates` the write-time lookup does not show `reader` (an audience reader): withheld or still checking. Fails closed: a line
 * with no verdict, or a lookup that cannot be read, is dropped. Synchronous reads only. */
function audienceDrops(threadId: string, candidates: readonly Message[], reader: LineageReader): Set<string> {
  try {
    const verdicts = denyLookup(database(), { threadId, lines: candidates.map(m => ({ messageId: m.id, author: m.role === "user" ? "owner" as const : "generated" as const, withheldFromBots: Boolean(m.withheldFromBots) })) }, reader);
    return new Set(candidates.filter(m => verdicts.get(m.id)?.state !== "shown").map(m => m.id));
  } catch { return new Set(candidates.map(m => m.id)); }
}

/** Whether any message line of this thread was forgotten: tombstoned by id (the message source ids of a thread share the prefix
 * message:<thread>:, a range of the tombstones' unique index; every forget, conversation and bot deletion writes one per line it
 * ends), or the conversation itself was deleted (deny.ts). Two seeks, never the thread's sources. */
function threadHasForgottenSource(threadId: string): boolean {
  const db = database(), prefix = `message:${threadId}:`;
  return Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id>=? AND target_id<? LIMIT 1").get(prefix, `message:${threadId};`)
    || db.prepare("SELECT 1 FROM memory_deny WHERE kind='thread' AND id=?").get(threadId));
}

/** The most rows the newest-first walk goes back over to find its lines (text or not): the walk is bounded by rows, not only by lines. */
const WALK_ROWS = 400;

/** The newest `limit` text lines, the pin and every line they quote, in their places in the conversation. The walk goes from the end and
 * stops at `limit` lines or at the row cap; the pin and a quoted line outside it are fetched by id. */
function promptCandidates(messages: readonly Message[], pinnedMessageId: string | undefined, limit: number, byId?: MessageById): Message[] {
  let lines = 0, start = messages.length;
  for (let index = messages.length - 1; index >= 0 && messages.length - index <= WALK_ROWS * Math.ceil(limit / GROUP_CONTEXT_MESSAGES); index -= 1) {
    start = index;
    const row = messages[index]!;
    if (row.kind === "text" && row.text && ++lines >= limit) break;
  }
  const tail = messages.slice(start);
  const have = new Set(tail.map(m => m.id));
  const extras: Message[] = [];
  const fetch = (id: string | undefined) => {
    if (!id || have.has(id)) return;
    const found = byId ? byId(id) : messages.find(m => m.id === id);
    if (found) { have.add(id); extras.push(found); }
  };
  fetch(pinnedMessageId);
  // every quoted line, and the line it quotes in turn: a prompt can show a quoted line as a line of its own, with its own quote (q1026-roomreplay)
  for (const m of tail) fetch(m.replyToId);
  for (let index = 0; index < extras.length; index++) fetch(extras[index]!.replyToId);
  return [...extras.sort((a, b) => a.at - b.at), ...tail];
}

/** A filtered transcript drops what it may not show, so older lines move up into the window: ask for a wider window of
 * lines (doubling) until thirty survive or the room has no more lines, in at most the four rounds boundedFilter stops at. */
function widenedFilter(allowance: LineageAllowance, threadId: string, first: readonly Message[], access: MemoryAccess, widen: (lines: number) => { rows: Message[] }): RoomTranscript {
  let lines = GROUP_CONTEXT_MESSAGES, rows: readonly Message[] = first, kept: Message[] = [];
  for (let round = 0; ; round++) {
    kept = filterMemoryReplay(allowance, threadId, rows, access, { persist: false, failClosed: true });
    // the window is the newest `lines` text lines; the pin and the lines it quotes ride on top of it, as the whole-room read has them,
    // and never count toward the thirty
    const windowIds = new Set(rows.filter(m => m.kind === "text" && m.text).slice(-lines).map(m => m.id));
    const shown = windowIds.size;
    if (kept.filter(m => m.kind === "text" && m.text && windowIds.has(m.id)).length >= GROUP_CONTEXT_MESSAGES || shown < lines || round >= 3) break;
    lines *= 2;
    rows = widen(lines).rows;
  }
  return { messages: kept, withheld: new Set(), forgotten: new Set(), checking: new Set(), checked: new Set(rows.map(m => m.id)) };
}

/** A filtered transcript drops what it may not show, so older lines move up
 * into the window: widen the checked tail until the window is full, up to a
 * fixed number of rounds. */
function boundedFilter(allowance: LineageAllowance, threadId: string, messages: readonly Message[], access: MemoryAccess, pinnedMessageId: string | undefined, byId?: MessageById): RoomTranscript {
  let limit = GROUP_CONTEXT_MESSAGES * 2, kept: Message[] = [], candidates: Message[] = [];
  for (let round = 0; round < 4; round++, limit *= 2) {
    candidates = promptCandidates(messages, pinnedMessageId, limit, byId);
    kept = filterMemoryReplay(allowance, threadId, candidates, access, { persist: false, failClosed: true });
    if (kept.filter(m => m.kind === "text" && m.text).length >= GROUP_CONTEXT_MESSAGES || candidates.length >= messages.length) break;
  }
  return { messages: kept, withheld: new Set(), forgotten: new Set(), checking: new Set(), checked: new Set(candidates.map(m => m.id)) };
}

/** The transcript as rendered into a member prompt, as a prompt part (DESIGN-WRITETIME 2.2). A transcript of the turn's own thread is
 * positional (the reply's turn lsn already covers every earlier line), recorded as a prefix of that thread; a transcript of another
 * thread carries a point to each line whose words it shows (a withheld line shows only its withheld line, so it carries nothing). */
export function roomTranscriptPart(text: string, transcriptThreadId: string, turnThreadId: string, transcript: Pick<RoomTranscript, "messages" | "withheld">): PromptPart {
  const refs: LineageRef[] = transcriptThreadId === turnThreadId
    ? [{ kind: "prefix", threadId: transcriptThreadId }]
    : lineRefs(transcriptThreadId, transcript.messages.filter(m => !transcript.withheld.has(m.id)).map(m => m.id));
  return promptPart(text, refs);
}
