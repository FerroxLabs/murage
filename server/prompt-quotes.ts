// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";

import { promptRows } from "./external-context-delivery.ts";
import { botMessages, botViewer } from "./bot-read.ts";
import { replyKeptFromChat } from "./memory/deleted-chat-reply.ts";
import { withheldRoomLine } from "./room-context.ts";
import type { Message } from "./store.ts";
import type { LineVerdictState } from "./result-egress.ts";

/** Just the read side of a message map: quote targets are looked up one id at a time. */
export type MessageLookup = { get(id: string): Message | undefined };

/** The row as its withheld line, minted by the door as any line a prompt carries (bot-read.ts botRowOf): a line without that is never handed over. */
const standIn = (db: DatabaseSync, botId: string, threadId: string, row: Message, checking: boolean): Message | undefined =>
  botMessages(db, botViewer(botId), threadId, [{ ...row, text: withheldRoomLine(row, false, checking) }], { standIns: new Set([row.id]) })[0];

/** A teammate's copied reply the bot may not read any more, as the withheld line that settles it (OWEDCOPYSETTLE-1027). Undefined for any other row, and while
 * a check of it is still open: that copy stays owed. */
export function withheldCopy(store: { messageById(threadId: string, id: string): Message | undefined }, db: DatabaseSync, botId: string, threadId: string, id: string): Message | undefined {
  const row = store.messageById(threadId, id), states = new Map<string, LineVerdictState>();
  if (!row?.copyOf || botMessages(db, botViewer(botId), threadId, [row], { states }).length || states.get(id) !== "withheld") return undefined;
  return standIn(db, botId, threadId, row, false);
}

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
  instanceId?: string,
): MessageLookup {
  const memo = new Map<string, Message | undefined>();
  return {
    get(id: string) {
      if (memo.has(id)) return memo.get(id);
      const stored = store.messageById(threadId, id);
      const shown = stored ? promptRows(botMessages(db, botViewer(botId), threadId, [stored]), hasTools, pending, instanceId ? { botId, instanceId } : undefined)[0] : undefined;
      // q1026-ownerholdfix (ASTRA r5, as index.ts replyForPrompt): a replayed quote of an owner-masked reply reads its withheld line for a not-owner audience
      // a quoted reply follows the same rule as the reply (deleted-chat-reply.ts)
      const kept = shown && replyKeptFromChat(db, threadId, shown);
      const visible = shown && (kept || notOwnerAudience && shown.ownerMasked === true) ? standIn(db, botId, threadId, shown, kept?.unproven === true) : shown;
      memo.set(id, visible);
      return visible;
    },
  };
}
