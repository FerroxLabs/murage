// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// An answer given on a card that no bot read before Murage closed. Send again goes to the card's own answer route, which sends it once.
import { useEffect, useState } from "react";
import { api } from "@/state/store";
import { useButtonAction } from "@/components/ui/Button";
import { t } from "@/lib/i18n";
import { onInboxChanged, refreshInboxCounts, serialRefresh } from "@/lib/inbox-changed";
import type { InboxPage, LostAnswer } from "../../shared/inbox";

export function useSendAnswerAgain(threadId: string, cardId: string, onSent?: (body?: Record<string, unknown>) => void) {
  return useButtonAction(async () => {
    const body = await api(`/api/threads/${threadId}/respond`, { method: "POST", body: JSON.stringify({ requestHandle: `q.${cardId}`, action: "again" }) });
    onSent?.(body);
    refreshInboxCounts();
  }, { working: t("answerCard.sendingAgain"), done: t("answerCard.doneOnly") });
}

// A queued answer may land after the first Inbox read during recovery.
export function useLostAnswers(on: boolean): readonly LostAnswer[] {
  const [lost, setLost] = useState<readonly LostAnswer[]>([]);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const read = serialRefresh(async () => {
      try {
        const page: InboxPage = await api("/api/inbox?view=decisions&pageSize=1");
        if (live) setLost(page.lostAnswers ?? []);
      } catch { /* the next change or reconnect reads again */ }
    });
    const stop = onInboxChanged(read);
    void read();
    return () => { live = false; stop(); };
  }, [on]);
  return lost;
}
