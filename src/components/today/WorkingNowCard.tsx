// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Working now (lane L2A; the one look 1.0.27): one row per running conversation. The row, like Watch, opens its chat;
// Stop is the existing interrupt, the same as the chat's own Stop. A stopped turn cannot be put back, so there is no
// Undo: the button says it is stopping at once, and the line says where the work went. The card is drawn only while a
// bot works or that line is still up (TodayView).
import { useEffect, useState, type ReactNode } from "react";
import { Eye, Loader2, Square } from "lucide-react";
import { t } from "@/lib/i18n";
import { soFarLine, type WorkingItem } from "@/lib/working-now";
import { Button } from "@/components/ui/Button";
import { Row, Rows } from "@/components/ui/Row";
import { TodayCard } from "./TodayCards";

/** A Stop with no effect by then is offered again. */
const STOP_WAIT_MS = 15_000;

export interface WorkingNowCardProps {
  items: readonly WorkingItem[];
  now: number;
  avatar?: (botId: string) => ReactNode;
  /** what the last Stop did; empty for none */
  note?: string;
  onWatch: (item: WorkingItem) => void;
  onStop: (item: WorkingItem) => void;
}

const keyOf = (item: WorkingItem) => `${item.botId}:${item.threadId}`;

export function WorkingNowCard({ items, now, avatar, note = "", onWatch, onStop }: WorkingNowCardProps) {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!stopping.size) return;
    const timer = window.setTimeout(() => setStopping(new Set()), STOP_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [stopping]);
  return (
    <TodayCard id="today-working" title={t("ux.l2a.working.title")} count={items.length || undefined} flush>
      <div data-working-now="">
        <Rows>
          {items.map((item) => {
            const asked = stopping.has(keyOf(item));
            return (
              <Row key={keyOf(item)} wrap lead={avatar?.(item.botId)} title={item.botName} onOpen={() => onWatch(item)}
                meta={[item.what, soFarLine(item.since, now)].filter(Boolean).join(" · ")}
                actions={<span className="t-work">
                  <Button className="t-wide" icon={Eye} onClick={() => onWatch(item)} aria-label={t("ux.l2a.working.watchName", { name: item.botName })}>{t("ux.l2a.working.watch")}</Button>
                  <Button kind="quiet" icon={asked ? Loader2 : Square} data-asked={asked ? "" : undefined} aria-busy={asked || undefined} aria-disabled={asked || undefined}
                    aria-label={t("ux.l2a.working.stopName", { name: item.botName })}
                    onClick={() => { if (asked) return; setStopping((current) => new Set(current).add(keyOf(item))); onStop(item); }}>
                    <span className="t-word">{asked ? t("ux.l4b.stopping") : t("ux.l2a.working.stop")}</span>
                  </Button>
                </span>} />
            );
          })}
        </Rows>
        <p role="status" className="lk-meta px-4 pb-3 empty:hidden">{note}</p>
      </div>
    </TodayCard>
  );
}
