// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { api } from "@/state/store";

/** L1: the server claims a resend row's Send again once. True only when THIS press won the claim; a refusal is false (nothing is sent). A lost answer
 * rejects, so the row can offer the press again (SU12): the server still claims at most once. */
export function claimResendFor(threadId: string, messageId: string): () => Promise<boolean> {
  return async () => {
    const answer = await api(`/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/resend-used`, { method: "POST", body: "{}" });
    return answer?.claimed === true;
  };
}
