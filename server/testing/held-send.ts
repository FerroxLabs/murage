// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
type Api = (method: string, path: string, body?: any) => Promise<{ status: number; body: any }>;
type Chat = { id: string; threadId: string };

/** The waiting messages of a chat as the app shows them: [text, state]. */
export async function shownSends(api: Api, threadId: string): Promise<Array<[string, string]>> {
  const pending = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? [];
  return pending.map((row: { text: string; state: string }) => [row.text, row.state]);
}

/** The owner's Send again of one held message, on the receipt the app reads. */
export async function sendAgain(api: Api, chat: Chat, sendId: string) {
  const chip = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[chat.threadId]?.find((row: { sendId?: string }) => row.sendId === sendId);
  const receipt = (await api("GET", `/api/bots/${chat.id}/turn-state?threadId=${chat.threadId}&sendId=${sendId}`)).body;
  return api("POST", `/api/bots/${chat.id}/send-actions`, { contract: 1, kind: "resend", actionId: `${sendId}-press`, replacementSendId: `${sendId}-again`,
    threadId: chat.threadId, sendId, attemptId: receipt.attemptId, receiptRevision: receipt.receiptRevision, bindingEpoch: receipt.bindingEpoch, stopGen: chip?.stopGen ?? chip?.refusal?.stopGen, confirmDuplicate: false });
}
