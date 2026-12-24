// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";

import { promptRows } from "./external-context-delivery.ts";
import { botMessages, botViewer } from "./bot-read.ts";
import { repliesKeptFromChat } from "./memory/deleted-chat-reply.ts";
import { withheldRoomLine } from "./room-context.ts";
import type { Message } from "./store.ts";

/** Just the read side of a message map: quote targets are looked up one id at a time. */
export type MessageLookup = { get(id: string): Message | undefined };

/** The quote targets of a turn: every message of the thread that the prompt may
 * show, resolved one id at a time through an indexed read. The partition and
 * prompt-row rules are per message, so a lookup answers exactly what a Map built
 * from the whole filtered thread would, without materialising a long thread a
 * second time for the few quotes a replay carries. */
export function promptQuoteTargets(
  store: { messageById(threadId: string, id: string): Message | undefined },
  db: DatabaseSync,
  botId: string,
  threadId: string,
  hasTools: boolean,
  pending: readonly string[] = [],
  notOwnerAudience = false,
): MessageLookup {
  const memo = new Map<string, Message | undefined>();
  return {
    get(id: string) {
      if (memo.has(id)) return memo.get(id);
      const stored = store.messageById(threadId, id);
      const shown = stored ? promptRows(botMessages(db, botViewer(botId), threadId, [stored]), hasTools, pending)[0] : undefined;
      // q1026-ownerholdfix (ASTRA r5, as index.ts replyForPrompt): a replayed quote of an owner-masked reply reads its withheld line for a not-owner audience
      // a quoted reply follows the same rule as the reply (deleted-chat-reply.ts)
      const kept = shown !== undefined && repliesKeptFromChat(db, threadId, [shown]).size > 0;
      const visible = shown && (kept || notOwnerAudience && shown.ownerMasked === true) ? { ...shown, text: withheldRoomLine(shown) } : shown;
      memo.set(id, visible);
      return visible;
    },
  };
}
