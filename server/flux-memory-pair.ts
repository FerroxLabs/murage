// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one answer to "may this saved pair be recalled for this request?". Every Flux recall asks here, whatever the engine.
// A pair is an owner message and the turn that answered it. A capture holds only the owner's words; one an earlier build sent also holds the
// bot's reply (`withReply`), and then taking back either half counts.
//   allowed  what was saved is still in its chat's current branch, no Forget covers it, and the request is in the same place
//   gone     the owner took a half back (forgotten, hidden with a note, edited away, deleted): the copy at Flux is owed a delete
//   refused  not for this request, or it cannot be decided
import type { Message } from "./store.ts";

export interface FluxPair { botId: string; threadId: string; messageId: string; turnId: string; withReply?: boolean }
export type FluxPairAnswer = "allowed" | "gone" | "refused";

export interface FluxPairReads {
  /** The chat is this bot's own, and only the owner reads it. */
  ownChat(botId: string, threadId: string): boolean;
  /** Home with home, one team's work with that team's work (execution-audience.ts sameThreadPartition). */
  samePlace(botId: string, threadId: string, sourceThreadId: string): boolean;
  message(threadId: string, messageId: string): Message | undefined;
  /** Written by the owner, with memory on. */
  owners(message: Message): boolean;
  /** The bot's text rows of the turn. */
  replies(threadId: string, turnId: string): ReadonlyArray<Pick<Message, "id">>;
  /** undefined: cannot be placed yet. */
  onBranch(threadId: string): (messageId: string) => boolean | undefined;
  /** undefined while local memory cannot decide. */
  forgotten(threadId: string, ownerId: string, replies: readonly Pick<Message, "id">[]): boolean | undefined;
  /** Hidden by "Forget these too" (memcore/chat-windows.ts); undefined: cannot be read now. */
  hidden(messageId: string): boolean | undefined;
}

export function fluxPairAnswer(pair: FluxPair, requestThreadId: string, reads: FluxPairReads): FluxPairAnswer {
  const { botId, threadId, messageId, turnId } = pair;
  try {
    if (!botId || !threadId || !messageId || !turnId || !requestThreadId) return "refused";
    if (!reads.ownChat(botId, threadId)) return "refused";
    const owner = reads.message(threadId, messageId), replies = pair.withReply ? reads.replies(threadId, turnId) : [];
    if (!owner || pair.withReply && !replies.length) return "gone";
    if (!reads.owners(owner)) return "refused";
    const onBranch = reads.onBranch(threadId);
    const forgotten = reads.forgotten(threadId, owner.id, replies);
    if (forgotten) return "gone";
    let known = forgotten === false;
    for (const { id } of [owner, ...replies]) {
      const placed = onBranch(id), hidden = reads.hidden(id);
      if (placed === false || hidden === true) return "gone";
      if (placed === undefined || hidden === undefined) known = false;
    }
    return known && reads.samePlace(botId, requestThreadId, threadId) ? "allowed" : "refused";
  } catch { return "refused"; }
}
