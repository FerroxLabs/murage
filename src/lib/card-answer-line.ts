// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Message } from "@/state/store";
import { answerCardId } from "../../shared/card-answer";

/** Settled by an answer on the card itself: not skipped, and not one the owner chose to send as a message. */
function answeredOnCard(message: Message | undefined): boolean {
  const card = message?.card;
  return card?.answerAsSend === true && card.answered === "answer" && card.sentAsMessage !== true;
}

export interface CardAnswerLines {
  /** ids of the owner lines that are drawn on their card */
  onCard: ReadonlySet<string>;
  times: ReadonlyMap<string, number>;
  /** the words of the answer, by card id */
  words: ReadonlyMap<string, string>;
  /** ids of the cards whose answer no bot read before Murage closed, and that nobody sent again: the room's stop line names it */
  lost: ReadonlySet<string>;
}
const NONE: CardAnswerLines = { onCard: new Set(), words: new Map(), times: new Map(), lost: new Set() };

/** A line whose card is not among `messages` (not loaded, or taken away) keeps its bubble: words are never hidden without a card that
 *  shows them. */
export function cardAnswerLines(messages: readonly Message[]): CardAnswerLines {
  const lines = messages.filter((message) => message.role === "user" && answerCardId(message.queueId));
  if (!lines.length) return NONE;
  const byId = new Map(messages.map((message) => [message.id, message]));
  const onCard = new Set<string>();
  const times = new Map<string, number>();
  const words = new Map<string, string>();
  const lost = new Set<string>();
  const left = new Set(messages.flatMap((message) => (message.id.startsWith("restart-stop-") && message.resendOf && !message.resendUsed ? [message.resendOf.messageId] : [])));
  for (const line of lines) {
    const cardId = answerCardId(line.queueId)!;
    if (!answeredOnCard(byId.get(cardId))) continue;
    if (!line.steerUnread && !line.steerUnconfirmed) onCard.add(line.id);
    times.set(cardId, line.at);
    if (line.text) words.set(cardId, line.text);
    sent.delete(cardId); // from here the chat says it, or no longer does
    if (left.has(line.id)) lost.add(cardId); else lost.delete(cardId);
  }
  return { onCard, words, times, lost };
}

// A typed answer to a bot that is busy has no line yet, and the wire card names only the picks. The words this device sent are kept
// here until it does, so the card shows them after the chat was left and opened again. This window's memory only.
const sent = new Map<string, string>();
/** An answer on a card in this chat whose line is not here: it may be waiting. The server knows (lib/earlier-run.ts). */
export function cardAnswerOpen(messages: readonly Message[]): boolean {
  const lines = new Set(messages.filter(message => message.role === "user").map(message => answerCardId(message.queueId)));
  return messages.some((message) => answeredOnCard(message) && !lines.has(message.id));
}
export function rememberCardAnswer(cardId: string, text: string): void {
  sent.delete(cardId);
  sent.set(cardId, text);
  if (sent.size > 50) sent.delete(sent.keys().next().value!);
}
export function sentCardAnswer(cardId: string): string | undefined {
  return sent.get(cardId);
}
