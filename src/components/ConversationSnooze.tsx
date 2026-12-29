// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Snooze a conversation, see that it is snoozed, and see that a question is
// waiting in it. Rules in src/lib/thread-snooze.ts and shared/thread-snooze.ts.
import { BellOff, MessageCircleQuestion } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatSnoozedUntil, questionBadgeLabel, type SnoozeClock } from "@/lib/thread-snooze";

/** A question is waiting on the owner here. Not amber: amber means "waiting
 *  on you" of any kind, and this names which kind, so a question does not
 *  hide among approvals. `labelled` puts the words on the badge itself; a row
 *  whose accessible name already says it passes false. */
export function QuestionBadge({ count, labelled = true, className }: { count: number; labelled?: boolean; className?: string }) {
  if (count <= 0) return null;
  const label = questionBadgeLabel(count);
  return (
    <span
      data-question-badge={count}
      title={label}
      {...(labelled ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-accent/50 bg-accent/10 px-1 text-[10px] font-semibold leading-4 text-ink",
        className,
      )}
    >
      <MessageCircleQuestion size={11} aria-hidden="true" className="text-accent" />
      <span className="tabular-nums">{count}</span>
    </span>
  );
}

/** The small "this is snoozed" mark. Icon only in a sidebar row, whose own
 *  accessible name already says "Snoozed until ...", so there it is
 *  decoration with a tooltip; spelled out everywhere else. */
export function SnoozedMarker({ until, now = Date.now(), clock, iconOnly = false, untilActivity = false }: { until: number; now?: number; clock?: SnoozeClock; iconOnly?: boolean; untilActivity?: boolean }) {
  const text = formatSnoozedUntil(until, now, clock, untilActivity);
  return (
    <span data-snoozed-until={until} title={text} aria-hidden={iconOnly ? true : undefined} className="inline-flex min-w-0 items-center gap-1 text-ink-secondary">
      <BellOff size={11} aria-hidden="true" className="shrink-0" />
      {!iconOnly && <span className="truncate">{text}</span>}
    </span>
  );
}
