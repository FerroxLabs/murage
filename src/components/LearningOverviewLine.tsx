// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One muted line on the bot's Overview: "Learned 14 things this month".
// Hidden while loading, when the harness cannot say, and when the count is zero.
import { useEffect, useState, type ReactNode } from "react";

import { api } from "@/state/store";
import { fetchLearningCounts, overviewSentence, type LearningCounts } from "@/lib/learning-counts";

/** The line, or null: the whole decision, apart from the fetch. */
export function overviewLineText(counts: { lessons: number; memories: number } | null): string | null {
  return counts ? overviewSentence(counts) : null;
}

export function OverviewLine({ text }: { text: string | null }) {
  return text ? <p data-testid="learning-overview-line" className="text-[12.5px] leading-snug text-ink-secondary">{text}</p> : null;
}

export function LearningOverviewLine({ botId, children }: { botId: string; children?: (total: number) => ReactNode }) {
  const [counts, setCounts] = useState<LearningCounts | null>(null);
  useEffect(() => {
    let live = true;
    setCounts(null);
    fetchLearningCounts(api, botId).then(answer => { if (live) setCounts(answer.counts); }, () => { if (live) setCounts(null); });
    return () => { live = false; };
  }, [botId]);
  return children ? children(counts ? counts.lessons + counts.memories : 0) : <OverviewLine text={overviewLineText(counts)} />;
}
