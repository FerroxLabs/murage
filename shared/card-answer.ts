// SPDX-License-Identifier: AGPL-3.0-or-later
// Only the server assigns queue ids. The same id follows the send onto its transcript line.
export function answerCardId(queueId?: string): string | undefined {
  return queueId && /^answer-([\w-]+)-\w+$/.exec(queueId)?.[1];
}

export type AnswerState = "sent" | "waiting" | "read" | "unread" | "unknown" | "refused";
