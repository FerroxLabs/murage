// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.18 TURNSTART r14 1D + r14.1 X1 (Fable r13 M1): the turn's replay WIDENING LOOP, extracted whole from startTurn (server/index.ts)
// so the turn and the lineage warmer's confirm (lineage-warm.ts) read exactly the same lines: the final activeMessages and skip set
// that every filterDirectReplay site of the turn takes. Every controlling input is a parameter (T11(h): the loop has no free
// variable): threadId, the window start, the store's line index, the bot viewer, routeHasTools, the externalUpdates key, the memory
// floor (memory mode / last resort, IX:12366), projectCardRun, the skip set and replayOptions. Per-turn work is the window that
// fills the replay budget, never the thread's history (lines older than the window are counted as not shown: replayMore).
import { senderWithheld } from "../transcript-page.ts";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { botMessages, botViewer } from "../bot-read.ts";
import { database } from "../database.ts";
import { promptRows } from "../external-context-delivery.ts";
import { isMurageVoice } from "../murage-voice.ts";
import type { Message } from "../store.ts";
import { repliesKeptFromChat } from "./deleted-chat-reply.ts";
import { replayWindow, type ReplayWindowOptions } from "./disclosures.ts";
import { captureSendReplayProof, replayCopyRoots, type SendReplayProof } from "./replay-lineage.ts";

/** The window of text lines a replay first reads; it doubles until the replay's own budget is filled from inside it. */
export const REPLAY_LINES_START = 80;
/** A byte budget alone cannot bound short, skipped or withheld history. Older rows stay omitted. */
export const REPLAY_LINES_MAX = 1280;
/** Foreground replay leaves room for recall, mounts and dispatch after checking
 * its newest lines. The warmer receives this limit in the turn's footprint. */
export const DIRECT_REPLAY_LINES_MAX = 320;
/** Privacy checks and rendering yield between these batches, including within a widening window. */
export const REPLAY_SLICE_LINES = 40;

/** What the memory floor returns when memory is not active (or a last-resort rebuild): room-transcript.ts roomTranscriptWithoutMemory. */
export type ReplayFloor = { messages: Message[]; withheld: Set<string>; forgotten: Set<string>; checking: Set<string>; checked: Set<string> } | undefined;

/** The store's branch line index (store.ts activeTextLines). */
export interface ReplayLineIndex { activeTextLines(threadId: string, limit: number): { messages: Message[]; hasMore: boolean; exact?: boolean } }

export interface TurnReplayInputsArgs {
  store: ReplayLineIndex;
  viewer?: string;
  threadId: string;
  /** the bot whose viewer reads the rows (botViewer(botId)) */
  botId: string;
  instanceId?: string;
  routeHasTools: boolean;
  /** the task's queued external-update ids (promptRows' pending list) */
  externalUpdates: readonly string[] | undefined;
  /** null when memory mode is "active" and the turn is not the last resort (IX:12366): no floor. Otherwise the floor over the window's rows. */
  floor: ((activeMessages: Message[]) => ReplayFloor) | null;
  /** A project card run replays nothing; scanning still stops at the row ceiling. */
  projectCardRun: boolean;
  /** the turn's skip set: its own userMessage id and opts.excludeMessageIds (IX:12334); not modified */
  skip: ReadonlySet<string>;
  replayOptions: ReplayWindowOptions;
  /** r15 sec. 2: the lines kept free for the next turn's own user line U. The warmer's confirm runs at head h BEFORE U exists, so it
   * passes 1: each window W reads W - 1 lines, which are exactly the turn's W lines minus U (U is in the turn's skip set), so every
   * window, its hasMore, the replayable set, the replayed suffix and the stop are the turn's. The turn passes 0 (the default). */
  headSlot?: number;
  /** The foreground turn yields to timers and I/O between bounded batches. The warmer uses the same steps synchronously. */
  cooperative?: true;
  /** tests only: the first window (REPLAY_LINES_START) */
  windowStart?: number;
}

export interface TurnReplayInputs {
  /** F3: carried through rebuilds and checked again at the actual write. */
  replayProof: SendReplayProof;
  replayRevision: number;
  /** the last window read */
  window: number;
  /** r15.1 (Fable Low): every window was read exactly (store.ts activeTextLines: no incomplete bounded walk, MDB:381, and no row of unknown
   * branch membership, MDB:392). An index that does not say is taken as not exact (any doubt). The warmer reads false as "checking: branch". */
  exact: boolean;
  /** each window's own exactness, in read order */
  exactWindows: boolean[];
  replayMore: boolean;
  branchMessages: Message[];
  activeMessages: Message[];
  tailIds: Set<string>;
  heldReplayIds: Set<string>;
  doorOmittedEarlier: boolean;
  replayFloor: ReplayFloor;
  replayableMessages: Message[];
  replayedMessages: Message[];
  /** the final skip set: `skip` plus heldReplayIds (IX:12377) */
  skip: Set<string>;
}

/** The newest text lines of the active branch, read in a window that doubles until the replay's own budget is filled from inside it,
 * the row ceiling is reached, or the branch has no more. */
export function turnReplayInputs(args: TurnReplayInputsArgs & { cooperative: true }): Promise<TurnReplayInputs>;
export function turnReplayInputs(args: Omit<TurnReplayInputsArgs, "cooperative"> & { cooperative?: never }): TurnReplayInputs;
export function turnReplayInputs(args: TurnReplayInputsArgs): TurnReplayInputs | Promise<TurnReplayInputs> {
  const steps = replayInputSteps(args);
  if (args.cooperative) return (async () => {
    for (;;) {
      await yieldToLoop();
      const step = steps.next();
      if (step.done) return step.value;
    }
  })();
  for (;;) { const step = steps.next(); if (step.done) return step.value; }
}

/** Both callers consume identical windows and privacy checks; only the foreground caller awaits the slice boundaries. */
function* replayInputSteps(args: TurnReplayInputsArgs): Generator<void, TurnReplayInputs> {
  const { store, threadId, botId, routeHasTools, externalUpdates, floor, projectCardRun, skip, replayOptions } = args;
  const headSlot = args.headSlot ?? 0;
  const maxLines = Math.min(replayOptions.maxLines ?? REPLAY_LINES_MAX, REPLAY_LINES_MAX);
  let replayMore = false;
  let doorOmittedEarlier = false;
  let branchMessages: Message[] = [], activeMessages: Message[] = [], tailIds = new Set<string>(), heldReplayIds = new Set<string>();
  let replayFloor: ReplayFloor;
  let replayableMessages: Message[] = [], replayedMessages: Message[] = [];
  let window = Math.min(args.windowStart ?? REPLAY_LINES_START, maxLines);
  const exactWindows: boolean[] = [];
  let replayProof: SendReplayProof;
  for (; ; window = Math.min(window * 2, maxLines)) {
    // MUTANT:no-head-slot
    const branchTail = store.activeTextLines(threadId, window - headSlot);
    replayMore = branchTail.hasMore;
    exactWindows.push(branchTail.exact === true);
    replayProof = captureSendReplayProof(threadId, branchTail.messages.map(m => m.id), replayCopyRoots(branchTail.messages), database());
    branchMessages = [];
    for (let start = 0; start < branchTail.messages.length; start += REPLAY_SLICE_LINES) {
      yield;
      branchMessages.push(...botMessages(database(), botViewer(botId), threadId, branchTail.messages.slice(start, start + REPLAY_SLICE_LINES).filter(m => !replayProof.excludedIds.has(m.id))));
    }
    // D1 (deleted-chat-reply.ts), memory on or off: a kept reply made with a deleted chat's words is replayed to no
    // bot, the one that wrote it included. The owner goes on seeing it.
    const kept = repliesKeptFromChat(database(), threadId, branchMessages);
    activeMessages = promptRows(branchMessages.filter(row => !kept.has(row.id) && !senderWithheld(row, args.viewer)), routeHasTools, externalUpdates, args.instanceId ? { botId, instanceId: args.instanceId } : undefined);
    const activeReplayIds = new Set(activeMessages.map(row => row.id));
    heldReplayIds = new Set(branchMessages.filter(row => !activeReplayIds.has(row.id)).map(row => row.id));
    for (const id of replayProof.excludedIds) heldReplayIds.add(id);
    tailIds = new Set(branchTail.messages.map(row => row.id));
    // With memory not active (capture only, paused or off) the replay still follows the content rule a room follows (0.1.61 T2 R3-7):
    // a reply made with memory the owner has since forgotten or changed, and a copy of one, reads as its withheld line (or is left out
    // for a turn that is not the owner's) instead of coming back raw. A thread that never used memory is read as it is (undefined).
    replayFloor = undefined;
    if (floor) {
      const admitted = new Set(branchMessages.map(row => row.id));
      doorOmittedEarlier = branchTail.messages.some(row => row.kind === "text" && row.text
        && !skip.has(row.id) && !isMurageVoice(row) && !admitted.has(row.id));
      const messages: Message[] = [];
      for (let start = 0; start < activeMessages.length; start += REPLAY_SLICE_LINES) {
        yield;
        const batch = activeMessages.slice(start, start + REPLAY_SLICE_LINES);
        const checked = floor(batch);
        messages.push(...(checked?.messages ?? batch));
        if (checked) {
          replayFloor ??= { messages, withheld: new Set(), forgotten: new Set(), checking: new Set(), checked: new Set() };
          for (const key of ["withheld", "forgotten", "checking", "checked"] as const)
            for (const id of checked[key]) replayFloor[key].add(id);
        }
      }
    }
    // Kept as messages, not just role/text: the external-delivery accounting needs to know WHICH ids a branch replay would actually
    // carry, and this filter (settled text only, the budget's window) is what decides that.
    replayableMessages = (projectCardRun ? [] : (replayFloor?.messages ?? activeMessages))
      .filter((m) => m.kind === "text" && m.text && !skip.has(m.id) && !heldReplayIds.has(m.id));
    replayedMessages = replayWindow(replayableMessages, replayOptions);
    // the replay's window ends inside what was read (an older line could not enter), or the branch has no older line
    if (!replayMore || replayedMessages.length < replayableMessages.length || window >= maxLines) break;
  }
  const finalSkip = new Set(skip);
  for (const id of heldReplayIds) finalSkip.add(id);
  return { replayProof, replayRevision: replayProof.revision, window, exact: exactWindows.every(Boolean), exactWindows, replayMore, branchMessages, activeMessages, tailIds, heldReplayIds, doorOmittedEarlier, replayFloor, replayableMessages, replayedMessages, skip: finalSkip };
}
