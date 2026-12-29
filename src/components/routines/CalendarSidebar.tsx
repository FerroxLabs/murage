import "@/lib/face-g1b-words";
import { useMemo, useState, type DragEvent } from "react";
import { GripVertical, Search } from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import type { Bot } from "@/state/store";
import { Card } from "../ui/Card";
import { Field } from "../ui/Field";
import { t } from "@/lib/i18n";
import { MiniMonth } from "./MiniMonth";

export const BOT_CALENDAR_DRAG_TYPE = "application/x-murage-bot";

export interface CalendarSidebarProps {
  bots: Bot[];
  anchor: number;
  onSelectDate: (at: number) => void;
  days: number;
  counts: Map<string, number>;
  canCreate?: boolean;
  /** false while the roster has not answered yet: an empty list then is not "no bots" (H105) */
  loaded?: boolean;
}

export function CalendarSidebar({ bots, anchor, days, counts, onSelectDate, canCreate = false, loaded = true }: CalendarSidebarProps) {
  const [query, setQuery] = useState("");
  const filteredBots = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (bots.length < 8 || !normalized) return bots;
    return bots.filter((bot) =>
      `${bot.name} ${bot.title} ${bot.description}`.toLocaleLowerCase().includes(normalized),
    );
  }, [bots, query]);

  const beginBotDrag = (event: DragEvent<HTMLDivElement>, bot: Bot) => {
    if (!canCreate) return event.preventDefault();
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(BOT_CALENDAR_DRAG_TYPE, bot.id);
    event.dataTransfer.setData("text/plain", bot.id);
  };

  return (
    <aside aria-label="Calendar sidebar" className="flex w-[248px] shrink-0 flex-col gap-4 overflow-y-auto">
      <MiniMonth anchor={anchor} daysShown={days} onSelect={onSelectDate} />
      <Card title={t("ux.face-g1b.bots")} count={bots.length} className="flex-1 shrink-0">
        <p className="px-5 pb-3 text-[12.5px] leading-[18px] text-ink-secondary">
          {canCreate ? t("ux.face-g1b.drag") : "Create or change schedules in the desktop app."}
        </p>
        {bots.length >= 8 && <Field type="search" icon={Search} label={t("ux.face-g1b.searchBots")} placeholder={t("ux.face-g1b.searchBots")}
          value={query} onChange={(event) => setQuery(event.target.value)} />}
        <div role="list" aria-label={canCreate ? "Bots available to schedule" : "Calendar bots"} className="lk-rows">
          {filteredBots.map((bot) => {
            const count = counts.get(bot.id) ?? 0;
            return <div key={bot.id} draggable={canCreate} onDragStart={(event) => beginBotDrag(event, bot)}
              role="listitem" className={`lk-row ${canCreate ? "cursor-grab active:cursor-grabbing" : ""}`}
              aria-label={canCreate ? `Drag ${bot.name} onto the calendar` : bot.name}
              title={bot.title?.trim() || bot.description?.trim() || bot.name}>
              <BotAvatar bot={bot} size={28} animated={false} />
              <div className="lk-row-main"><div className="lk-row-title truncate">{bot.name}</div></div>
              <span className="text-[12px] text-ink-secondary">{count === 1 ? t("ux.face-g1b.one") : t("ux.l5b.list.count", { count })}</span>
              {canCreate && <GripVertical size={15} className="shrink-0 text-ink-secondary" aria-hidden />}
            </div>;
          })}
          {!filteredBots.length && (bots.length > 0 || loaded) && <p className="p-3 text-center text-[12.5px] text-ink-secondary">
            {bots.length === 0 ? "Create a bot to schedule work." : "No bots match your search."}
          </p>}
        </div>
      </Card>
    </aside>
  );
}
