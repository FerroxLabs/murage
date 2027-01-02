// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from "react";
import type { StepLabel } from "../../shared/step-detail";
import { api, type Message } from "@/state/store";
import { stepIsOpen } from "./activity-runs";
import { onForgetStamp } from "./forget-stamp";

type Labels = Record<string, StepLabel>;

/** Only the rows in view. A finished row must pass the result check even if its pending request was safe. */
export function useStepLabels(threadId: string, rows: Message[], live: boolean, reviewMessageId?: string): Labels {
  const ids = rows.filter(row => row.tool?.kept || stepIsOpen(row, live)).map(row => row.id).join(",");
  const pending = rows.filter(row => stepIsOpen(row, live)).map(row => row.id).join(",");
  const key = `${threadId}:${ids}:${pending}:${reviewMessageId ?? ""}`;
  const [answer, setAnswer] = useState<{ key: string; labels: Labels }>();
  useEffect(() => {
    let last = 0;
    async function read() {
      const mine = ++last;
      setAnswer(undefined);
      if (!ids) return;
      // Let opened details request their refresh before any batch of labels.
      await Promise.resolve();
      if (mine !== last) return;
      const list = ids.split(",");
      for (let i = 0; i < list.length; i += 64) {
        const batch = list.slice(i, i + 64);
        const data = await api(`/api/threads/${threadId}/step-labels?ids=${batch.join(",")}`).catch(() => undefined);
        if (mine !== last) return;
        if (data) setAnswer(old => ({ key, labels: { ...old?.labels, ...data } }));
      }
    }
    void read();
    const off = onForgetStamp(read);
    return () => { last = -1; off(); };
  }, [threadId, ids, key]);
  return answer?.key === key ? answer.labels : {};
}
