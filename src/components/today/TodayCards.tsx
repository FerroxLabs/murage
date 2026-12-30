// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's cards, on the shared look (components/ui). A card has a title, a count and at most one way onward; a row is
// the button; an empty card is not drawn (TodayView decides that).
import { useState, type ComponentProps, type ReactNode } from "react";
import { ArrowRight, Check, ChevronRight, Play, Plus, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import { t } from "@/lib/i18n";
import type { DoneRow } from "@/lib/today-model";
import { Badge, Count, type Tone } from "@/components/ui/Badge";
import { Button, IconButton } from "@/components/ui/Button";
import { Lead, Row, Rows } from "@/components/ui/Row";
import { RawDetails } from "./RawDetails";
import { say } from "./say";

export type AvatarBot = ComponentProps<typeof BotAvatar>["bot"] & { id: string; name: string };

export function TodayCard({ title, count, loud, arrowLabel, onArrow, aside, flush, children, id }: {
  title: string; count?: number; loud?: boolean; arrowLabel?: string; onArrow?: () => void; aside?: ReactNode;
  /** the children are rows, which bring their own padding */
  flush?: boolean;
  children: ReactNode; id: string;
}) {
  return (
    <section aria-labelledby={id} className="lk-card">
      <div className="lk-card-head">
        <h2 id={id} className="lk-card-title">{title}</h2>
        {count !== undefined && <Count value={count} loud={loud} />}
        {(aside || (onArrow && arrowLabel)) && (
          <div className="lk-card-aside">{aside}{onArrow && arrowLabel && <IconButton icon={ArrowRight} name={arrowLabel} onClick={onArrow} />}</div>
        )}
      </div>
      {flush ? children : <div className="lk-card-pad">{children}</div>}
    </section>
  );
}

/** The last line of a card: what is not shown, or the page that has the rest. */
export function CardFoot({ children, onPress, expanded, ...data }: { children: ReactNode; onPress: () => void; expanded?: boolean }) {
  return <div className="t-foot"><Button kind="quiet" after={expanded === undefined ? ChevronRight : undefined} aria-expanded={expanded} onClick={onPress} {...data}>{children}</Button></div>;
}

/** The mark says what the run's own record says, never more: a tick only for a proven success. */
const MARK: Record<DoneRow["tone"], { icon: LucideIcon; tone?: Tone }> = {
  ok: { icon: Check, tone: "ok" }, bad: { icon: TriangleAlert, tone: "warn" }, ran: { icon: Play }, stopped: { icon: X },
};
/** The word for a run whose record proves no success: the neutral mark alone would say nothing. */
const toneWord = (tone: DoneRow["tone"]): string => tone === "ran" ? t("ux.l2a.today.done.ran") : tone === "stopped" ? t("ux.l2a.today.done.stopped") : "";
const words = (...parts: string[]): string => parts.filter(Boolean).join(" · ");

/** Done today: the newest failure first (doneToday). The routine's name, then what came of it; the row opens the result.
 *  `limit` is Calm's; Detailed passes Infinity. `last` is a quiet day's card: the newest result from before today. */
export function DoneTodayCard({ rows, onOpen, onOpenResults, limit = 5, detailFor, last = false, when }: {
  rows: readonly DoneRow[]; onOpen: (row: DoneRow) => void; onOpenResults: () => void; limit?: number;
  /** Detailed: a third line for a row (who, when, how long, what it cost) */
  detailFor?: (row: DoneRow) => string;
  last?: boolean;
  /** `last` only: the day and the time */
  when?: (row: DoneRow) => string;
}) {
  const shown = Number.isFinite(limit) ? rows.slice(0, Math.max(0, Math.floor(limit))) : rows;
  return (
    <TodayCard id="today-done" title={t(last ? "ux.l2a.today.done.last" : rows.some(row => row.status !== "completed") ? "learningScreen.results.heading" : "ux.l2a.today.done.title")} count={last ? undefined : rows.length} flush
      arrowLabel={t("ux.l2a.today.openResults")} onArrow={onOpenResults}>
      <Rows>
        {shown.map((row) => (
          <Row key={row.id} wrap onOpen={() => onOpen(row)} title={row.title} lead={<Lead {...MARK[row.tone]} />}
            meta={<span data-done={row.status}>{words(toneWord(row.tone), row.line ? say(row.line) : row.botName)}</span>}
            trail={<span className="t-end">{row.tone === "bad" && <Badge tone="warn">{t("ux.l2a.today.done.failed")}</Badge>}<span>{when ? when(row) : row.time}</span></span>}>
            {(detailFor || row.details) && (
              <>
                {detailFor && <p data-done-detail="" className="lk-meta">{detailFor(row)}</p>}
                {row.details && <RawDetails text={row.details} />}
              </>
            )}
          </Row>
        ))}
      </Rows>
      {rows.length > shown.length && <CardFoot data-done-more="" onPress={onOpenResults}>{t("ux.l2a.today.done.more", { n: rows.length - shown.length })}</CardFoot>}
    </TodayCard>
  );
}

export interface TeamChip { bot: AvatarBot; working: boolean }

/** Chips shown before "and {n} more". */
const TEAM_CAP = 8;

/** Your team as chips, the working ones first and with a dot. The rest open in place. */
export function TeamChips({ bots, onOpen, onHire }: { bots: readonly TeamChip[]; onOpen: (botId: string) => void; onHire: () => void }) {
  const [all, setAll] = useState(false);
  const ordered = [...bots].sort((a, b) => Number(b.working) - Number(a.working));
  const shown = all || ordered.length <= TEAM_CAP + 1 ? ordered : ordered.slice(0, TEAM_CAP);
  return (
    <ul className="t-team no-scrollbar-phone">
      {shown.map(({ bot, working }) => (
        <li key={bot.id}>
          <button type="button" className="t-bot" onClick={() => onOpen(bot.id)} data-working={working ? "" : undefined}>
            <span aria-hidden="true" className="t-face"><BotAvatar bot={bot} size={24} state="happy" animated={false} trackPointer={false} /></span>
            <span className="t-name">{bot.name}</span>
            {working && <><span aria-hidden="true" className="lk-dot" data-tone="ok" /><span className="sr-only">{t("ux.l2a.working.title")}</span></>}
          </button>
        </li>
      ))}
      {shown.length < ordered.length && <li><button type="button" className="t-bot" data-word="" aria-expanded={false} onClick={() => setAll(true)}>{t("ux.l2a.today.needs.more", { n: ordered.length - shown.length })}</button></li>}
      <li><button type="button" className="t-bot" data-word="" data-new="" onClick={onHire}><Plus aria-hidden="true" className="lk-ico" />{t("ux.l2a.today.hire")}</button></li>
    </ul>
  );
}
