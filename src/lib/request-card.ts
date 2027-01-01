// SPDX-License-Identifier: AGPL-3.0-or-later
import { api, type OptionCardData } from "@/state/store";
import type { AnswerState } from "../../shared/card-answer";

/** The same read, for who has to know "not there" (null) from "no answer" (it throws). */
export async function requestCardNow(link: { threadId: string; messageId: string }, signal?: AbortSignal): Promise<(OptionCardData & { answerState?: AnswerState }) | null> {
  try {
    const thread = await api(`/api/threads/${link.threadId}/messages?around=${link.messageId}&limit=1`, { signal }) as { answerState?: AnswerState; messages?: { id: string; card?: OptionCardData }[] };
    const card = thread.messages?.find(message => message.id === link.messageId)?.card;
    return card?.requestId ? { ...card, answerState: thread.answerState } : null;
  } catch (error) { if ((error as { status?: number } | null)?.status === 404) return null; throw error; }
}
