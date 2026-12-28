// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bot chooser under the bot cell of "whose settings" (settings-page-2 DESIGN.md sections 1 and 7, pictures 12, 18):
// a filter, the bots outside groups, then each group, folded. It draws the roster it is given (lib/settings-roster) and
// adds nothing to it. Every row is a button of its own: Up and Down move, Enter opens, Left and Right fold a group, Tab
// stays inside, and Esc or a press outside closes and hands focus back to the button that opened it.
import { useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronRight, Search } from "lucide-react";
import type { Bot } from "@/state/store";
import { BotAvatar, type BotAvatarProps } from "../Avatar";
import { useFocusTrap } from "@/lib/focus-trap";
import { imeComposing } from "@/lib/composer-enter";
import { BOT_ROLE_TITLE, botRole } from "@/lib/bot-role";
import { rosterGroups } from "@/lib/settings-roster";
import { running } from "@/lib/working-now";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { LayerSurface } from "../LayerSurface";
import { Field } from "../ui/Field";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "../ui/BoxShell";
import { cn } from "@/lib/cn";
import { botRowDetails, filterBotRows } from "./BrowseBotsPage";

export type ChooserBot = BotAvatarProps["bot"] & {
  id: string; name: string; section?: string; chiefOfStaff?: boolean; chiefScope?: "workspace"; busy?: boolean; activity?: Bot["activity"];
};

export interface BotChooserProps {
  /** settingsRoster(), in its order. */
  bots: readonly ChooserBot[];
  openId?: string | null;
  /** False until the app has had its first answer: an empty list then says nothing. */
  loaded: boolean;
  /** Where the bot cell is, in window pixels: its left edge and its bottom. */
  anchor: { left: number; bottom: number };
  /** Picking another bot keeps the section shown, and the foot says so. */
  samePage?: boolean;
  onPick: (id: string) => void;
  onClose: () => void;
}

const ROW = "flex w-full min-w-0 items-center gap-3 rounded-lg px-2 text-start hover:bg-raised-hover focus-visible:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";

export function BotChooser({ bots, openId, loaded, anchor, samePage, onPick, onClose }: BotChooserProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(bots.filter((bot) => bot.id === openId && bot.section).map((bot) => bot.section!)));
  const layer = useFocusTrap(panel, true, { name: "settings-bot-chooser", kind: "dialog", initialFocus: "input", onEscape: onClose });

  const matches = filterBotRows(bots, query);
  const { outside, groups } = rosterGroups(matches);
  const ordered = [...outside, ...groups.flatMap((group) => group.bots)];
  const searching = query.trim().length > 0;
  const unfolded = (section: string) => searching || open.has(section);
  const fold = (section: string, show: boolean) => setOpen((now) => {
    const next = new Set(now);
    if (show) next.add(section); else next.delete(section);
    return next;
  });

  const rowsIn = () => Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("[data-chooser-row]") ?? []);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (imeComposing(event.nativeEvent)) return;
    const rows = rowsIn();
    const input = panel.current?.querySelector("input");
    const at = rows.indexOf(event.target as HTMLButtonElement);
    const inInput = event.target === input;
    let to: HTMLElement | null | undefined;
    if (event.key === "ArrowDown") to = inInput ? rows[0] : rows[Math.min(at + 1, rows.length - 1)];
    else if (event.key === "ArrowUp") to = at > 0 ? rows[at - 1] : input;
    else if (event.key === "Home" && at >= 0) to = rows[0];
    else if (event.key === "End" && at >= 0) to = rows.at(-1);
    else if (event.key === "Enter" && inInput && searching && ordered[0]) { event.preventDefault(); onPick(ordered[0].id); return; }
    else if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && at >= 0) {
      const section = rows[at]!.closest("[data-chooser-group]")?.getAttribute("data-chooser-group");
      if (!section || searching) return;
      event.preventDefault();
      // Left on a bot of a group goes back to the group's own row.
      const head = rows[at]!.closest("[data-chooser-group]")!.querySelector<HTMLButtonElement>("[data-chooser-row]");
      if (event.key === "ArrowLeft" && rows[at] !== head) head?.focus();
      else fold(section, event.key === "ArrowRight");
      return;
    } else return;
    event.preventDefault();
    to?.focus();
  };

  const botRow = (bot: ChooserBot) => {
    const role = botRowDetails(bot, bots) ?? (botRole(bot) === "chief" ? BOT_ROLE_TITLE.chief : null);
    const state = running(bot) ? t("helpers.status.working") : null;
    const current = bot.id === openId;
    return (
      <li key={bot.id}>
        <button type="button" data-chooser-row="" data-chooser-bot={bot.id} title={bot.name} onClick={() => onPick(bot.id)}
          className={cn(ROW, "min-h-[34px] [font:var(--lk-t-strong)]", current && "bg-raised")}>
          <BotAvatar bot={bot} label="" size={20} animated={false} />
          {/* The name gives way first, so what the bot is and is doing stays in sight. */}
          <span className="flex min-w-0 flex-1">
            <span dir="auto" className="truncate">{bot.name}</span>
            {role && <span title={role} className="max-w-[65%] truncate whitespace-pre font-normal text-ink-secondary"> · {role}</span>}
            {state && <span className="shrink-0 whitespace-pre font-normal text-ink-secondary"> · {state}</span>}
            <span className="sr-only">, {current ? `${sw("settings.chooser.current")}, ` : ""}{sw("settings.chooser.position", { n: ordered.indexOf(bot) + 1, total: ordered.length })}</span>
          </span>
          {current && <Check aria-hidden="true" className="size-4 shrink-0" />}
        </button>
      </li>
    );
  };

  return (
    <LayerSurface handle={layer}>
      <div data-settings-owned="" className="fixed inset-0" onMouseDown={(event) => { if (event.target === event.currentTarget) { event.preventDefault(); onClose(); } }}>
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-label={sw("settings.chooser.label")}
          onKeyDown={keys}
          className={cn(BOX_FRAME, "fixed w-[min(340px,calc(100vw-16px))] rounded-2xl border border-hairline/60 bg-panel text-ink shadow-2xl shadow-black/40")}
          style={{
            left: `max(8px, min(${anchor.left}px, calc(100vw - 8px - min(340px, 100vw - 16px))))`,
            top: anchor.bottom + 6,
            maxHeight: `min(640px, calc(var(--vvh, 100dvh) - ${anchor.bottom + 14}px))`,
          }}
        >
          <BoxHead className="p-2">
            <div className="min-w-0 flex-1">
              <Field type="search" className="[&_input::-webkit-search-cancel-button]:hidden" label={sw("settings.browse.filter")} placeholder={sw("settings.browse.filter")} icon={Search} value={query} onChange={(event) => setQuery(event.target.value)} />
            </div>
          </BoxHead>
          <BoxBody className="px-2 pb-2">
            <p role="status" className="px-2 pt-1 pb-1.5 text-ink-secondary [font:var(--lk-t-badge)]">
              {bots.length === 0 ? (loaded ? sw("settings.browse.noBots") : "")
                : matches.length === 0 ? sw("settings.browse.none")
                : matches.length === 1 ? sw("settings.chooser.countOne") : sw("settings.chooser.count", { count: matches.length })}
            </p>
            {outside.length > 0 && <ul role="list">{outside.map(botRow)}</ul>}
            {groups.length > 0 && (
              <>
                <h3 className="px-2 pt-2.5 pb-1.5 text-ink-secondary [font:var(--lk-t-badge)]">{sw("settings.chooser.inGroups")}</h3>
                {groups.map((group) => {
                  const show = unfolded(group.section);
                  const name = <span title={group.section} className="min-w-0 flex-1 truncate"><span dir="auto">{group.section}</span><span className="sr-only">, {sw("settings.chooser.groupCount", { count: group.bots.length })}</span></span>;
                  return (
                    <div key={group.section} data-chooser-group={group.section}>
                      <div className="relative text-ink-secondary [font:var(--lk-t-strong)]">
                      {/* A search shows every match, so there is nothing to fold: the name is a heading then. */}
                      {searching ? <h4 className="flex min-h-8 items-center px-2 pe-10">{name}</h4> : (
                        <button type="button" data-chooser-row="" aria-expanded={show} onClick={() => fold(group.section, !show)}
                          className={cn(ROW, "min-h-8 pe-10")}>
                          <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0", show ? "rotate-90" : "rtl:rotate-180")} />
                          {name}
                        </button>
                      )}
                      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 end-2 flex items-center tabular-nums">{group.bots.length}</span>
                      </div>
                      {show && <ul role="list" aria-label={group.section}>{group.bots.map(botRow)}</ul>}
                    </div>
                  );
                })}
              </>
            )}
          </BoxBody>
          <BoxFoot aria-hidden="true" className="flex-wrap justify-start gap-x-2.5 gap-y-1 border-t border-hairline/40 px-3 py-2 text-ink-secondary [font:var(--lk-t-meta)]">
            <span><kbd className="rounded border border-hairline/60 px-1.5">↑↓</kbd> {sw("settings.chooser.move")}</span>
            <span><kbd className="rounded border border-hairline/60 px-1.5">Enter</kbd> {sw("settings.chooser.open")}</span>
            {samePage && <span className="ms-auto">{sw("settings.chooser.samePage")}</span>}
          </BoxFoot>
        </div>
      </div>
    </LayerSurface>
  );
}
