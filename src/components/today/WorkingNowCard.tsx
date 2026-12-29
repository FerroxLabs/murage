// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Working now (lane L2A; the one look 1.0.27): one row per running conversation. The row, like Watch, opens its chat;
// Stop is the existing interrupt, the same as the chat's own Stop, and a row has none where the chat's own is on the page. A stopped turn cannot be put back, so there is no
// Undo: the button says it is stopping at once, and the line says where the work went. The card is drawn only while a
// bot works or that line is still up (TodayView).
import { useEffect, useState, type ReactNode } from "react";
import { Eye, Loader2, Square } from "lucide-react";
import { t } from "@/lib/i18n";
import { soFarLine, type WorkingItem } from "@/lib/working-now";
import { Button } from "@/components/ui/Button";
import { Row, Rows } from "@/components/ui/Row";
import type { NeedsLine } from "@/lib/today-needs";
import { say } from "./say";
import { TodayCard } from "./TodayCards";

/** A Stop with no effect by then is offered again. */
const STOP_WAIT_MS = 15_000;

export interface WorkingNowCardProps {
  items: readonly WorkingItem[];
  quiet?: readonly NeedsLine[];
  now: number;
  avatar?: (botId: string) => ReactNode;
  /** what the last Stop did; empty for none */
  note?: string;
  onWatch: (item: WorkingItem) => void;
  onStop: (item: WorkingItem) => void;
  /** false: no Stop on this row */
  stoppable?: (item: WorkingItem) => boolean;
}

const keyOf = (item: WorkingItem) => `${item.botId}:${item.threadId}`;
/** One turn. Its Stop is a button of its own: held down while the next turn in the same chat begins, it lets go of nothing. */
const turnOf = (item: WorkingItem) => `${keyOf(item)}:${item.since}`;

const metaOf = (item: WorkingItem, now: number) => [item.what, soFarLine(item.since, now)].filter(Boolean).join(" · ");

export function WorkingNowCard({ items, quiet, now, avatar, note = "", onWatch, onStop, stoppable = () => true }: WorkingNowCardProps) {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!stopping.size) return;
    const timer = window.setTimeout(() => setStopping(new Set()), STOP_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [stopping]);
  // Two running chats of one bot are told apart by the words their rows show already.
  const stops = items.filter(stoppable);
  const stopName = (item: WorkingItem) => {
    const name = t("ux.l2a.working.stopName", { name: item.botName });
    const twins = stops.filter((other) => other.botName === item.botName && keyOf(other) !== keyOf(item));
    if (!twins.length) return name;
    const told = item.what && !twins.some((other) => other.what === item.what) ? item.what : metaOf(item, now);
    const same = stops.filter((other) => other.botName === item.botName && metaOf(other, now) === metaOf(item, now));
    return `${name}: ${told || t("ux.l2a.working.aTask")}${same.length > 1 ? ` (${same.indexOf(item) + 1})` : ""}`;
  };
  return (
    <TodayCard id="today-working" title={t("ux.l2a.working.title")} count={items.length || undefined} flush>
      <div data-working-now="">
        <Rows>
          {items.map((item) => {
            const warning = quiet?.find(({ target }) => target.type === "chat" && target.botId === item.botId && target.threadId === item.threadId);
            const asked = stopping.has(turnOf(item));
            return (
              <Row key={keyOf(item)} wrap lead={avatar?.(item.botId)} title={item.botName} onOpen={() => onWatch(item)}
                meta={[metaOf(item, now), warning && say(warning.text)].filter(Boolean).join(" · ")}
                actions={<span className="t-work">
                  <Button className="t-wide" icon={Eye} onClick={() => onWatch(item)} aria-label={t("ux.l2a.working.watchName", { name: item.botName })}>{t("ux.l2a.working.watch")}</Button>
                  {stoppable(item) && <Button key={turnOf(item)} kind="quiet" icon={asked ? Loader2 : Square} data-asked={asked ? "" : undefined} aria-busy={asked || undefined} aria-disabled={asked || undefined}
                    aria-label={stopName(item)}
                    onClick={() => { if (asked) return; setStopping((current) => new Set(current).add(turnOf(item))); onStop(item); }}>
                    <span className="t-word">{asked ? t("ux.l4b.stopping") : t("ux.l2a.working.stop")}</span>
                  </Button>}
                </span>} />
            );
          })}
        </Rows>
        <p role="status" className="lk-meta px-4 pb-3 empty:hidden">{note}</p>
      </div>
    </TodayCard>
  );
}
