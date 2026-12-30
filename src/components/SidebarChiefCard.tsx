// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Chief of Staff's card at the top of the sidebar (1.0.28 design lock). The name opens the chat. The line under it says
// how many bots work and opens what needs the person, the Chief’s own work, Today for the team, or the next routine.
// The count is the Needs you badge's own (App reads it once); nothing here asks the server.
import { memo, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ChevronRight, Mic, MoreHorizontal, Phone } from "lucide-react";
import { t } from "@/lib/i18n";
import { BOT_ROLE_BADGE, botRole } from "@/lib/bot-role";
import { requestCall } from "@/lib/call";
import { requestDictation } from "@/lib/composer-focus";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import { sidebarRowTone } from "@/lib/sidebar-row-tone";
import { insideRenameField } from "@/lib/sidebar-selection";
import { sidebarBotMark, sidebarMarkLabel, taskWaitsOnYou } from "@/lib/sidebar-attention";
import { formatSnoozedUntil, sidebarBotAttention } from "@/lib/thread-snooze";
import { useThreadAttention } from "@/lib/thread-attention";
import { workingNow } from "@/lib/working-now";
import type { MenuAnchor } from "@/lib/menu-placement";
import { useStoreActions, type Bot, type Group } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { SnoozedMarker } from "./ConversationSnooze";
import { RenameTitle } from "./RenameTitle";
import { RoleIcon } from "./RoleBadge";

export const SidebarChiefCard = memo(function SidebarChiefCard({ bot, groups, here, density, working, needs, needsTip, canTalk, idle, idleThread, onOpen, onNeeds, onToday, onMenu }: {
  bot: Bot;
  groups: Group[];
  /** The Chief's chat is the one on screen. */
  here: boolean;
  density: SidebarDensity;
  working: number;
  /** The Needs you badge's number as it is drawn there ("6", "3 ?"), or null when nothing waits. */
  needs: string | null;
  needsTip: string;
  /** This window has a microphone that can be started from here (Composer.tsx's own dictation). A phone, a browser,
   *  Windows and Linux record by holding the button in the chat, so the card offers no microphone there. */
  canTalk: boolean;
  /** What to say when nothing waits and nothing runs. */
  idle: string;
  idleThread?: string;
  onOpen: (botId: string, threadId?: string) => void;
  onNeeds: () => void;
  onToday: () => void;
  onMenu: (menu: { botId: string } & MenuAnchor) => void;
}) {
  const { dispatch } = useStoreActions();
  const [renaming, setRenaming] = useState(false);
  const now = Date.now();
  const row = sidebarBotAttention(bot, useThreadAttention(), now);
  // The aggregate busy flag includes room work and does not identify a conversation.
  const direct = bot.busy === false ? undefined : workingNow([{ ...bot, busy: undefined, activity: undefined }]).at(0);
  const room = bot.busy !== false && !direct && groups.find(group => Object.values(group.workingThreads ?? {}).some(lane => lane.botId === bot.id));
  const speaker = room && Object.entries(room.workingThreads!).find(([, lane]) => lane.botId === bot.id);
  const work = room && speaker ? { threadId: speaker[0], since: speaker[1].startedAt, what: room.name } : direct;
  const mark = sidebarBotMark(row.bot);
  const role = botRole(bot);
  const tone = sidebarRowTone(here, role);
  const badge = role === "leader" ? t("ux.face-g1a.lead") : BOT_ROLE_BADGE[role];
  const label = [bot.name, badge, sidebarMarkLabel(mark), row.snoozedUntil !== undefined && formatSnoozedUntil(row.snoozedUntil, now, {}, row.snoozedUntilActivity)].filter(Boolean).join(" · ");
  const open = (threadId?: string) => onOpen(bot.id, threadId);
  // No number to show (nobody knows it, or it is still on its way) while the Chief itself waits: say that much, and open where.
  const waits = !needs && mark.kind === "waiting";
  const act = () => {
    if (needs) onNeeds();
    else open(waits ? bot.tasks?.find(taskWaitsOnYou)?.threadId : undefined);
  };
  const menuAt = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    onMenu({ botId: bot.id, x: box.left, y: box.bottom, anchorTop: box.top });
  };
  const wholeCard = {
    "data-sidebar-bot-row": bot.id,
    onContextMenu: (event: MouseEvent) => { event.preventDefault(); onMenu({ botId: bot.id, x: event.clientX, y: event.clientY }); },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (renaming || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
      event.preventDefault();
      menuAt(event.currentTarget);
    },
  };
  const select = { type: "button" as const, "data-sidebar-select": bot.id, "aria-current": here ? "page" as const : undefined };

  if (density === "icons") {
    const says = needs ? `${bot.name} · ${badge}: ${needsLine(needs)}` : label;
    return (
      <button {...wholeCard} {...select} aria-label={says} data-tip={says} onClick={act} className={`sb-chief sb-tip ${tone}`}>
        <BotAvatar bot={bot} state="happy" size={32} animated={false} />
        {needs ? <span aria-hidden="true" className="sb-num">{needs}</span> : mark.kind === "waiting" ? <span aria-hidden="true" data-chief-waits className="sb-num">{mark.count}</span> : work ? <span aria-hidden="true" className="sb-mk"><i className="sb-status__spin animate-spin" /></span> : null}
        {!needs && mark.kind === "unread" && <i aria-hidden="true" className="sb-new" />}
      </button>
    );
  }
  const names = density === "names";
  const total = working ? t(working === 1 ? "ux.l2a.today.lead.botsOne" : "ux.l2a.today.lead.bots", { n: working }) : "";
  const need = needs ? needsLine(needs) : waits ? t("ux.l2a.door.needsYou") : "";
  const detail = need || work?.what;
  const summary = total && detail ? `${total} · ${detail}` : total || detail || (work ? t("ux.l2a.today.bot.working") : idle);
  const teamOnly = working > 0 && !work && !need;
  const say = (id: string, words: string, act: (button: HTMLElement) => void, Icon: typeof Mic) => (
    <button type="button" data-chief={id} aria-haspopup={id === "more" ? "menu" : undefined} title={words} aria-label={words} onClick={(event) => act(event.currentTarget)} className="sb-ib"><Icon size={16} aria-hidden="true" /></button>
  );
  return (
    <section {...wholeCard} aria-label={bot.name} data-here={here ? "" : undefined} className={`sb-chief group ${tone}`}>
      <div className={`flex items-center ${names ? "h-[40px]" : "h-[48px]"}`}>
        <div
          className={`relative flex h-full min-w-0 flex-1 items-center ${renaming ? "gap-1" : names ? "gap-[10px]" : "gap-[12px]"}`}
          onClick={(event) => { if (!insideRenameField(event.target)) open(); }}
        >
          {!renaming && <button {...select} aria-label={label} title={t("nav.chief.open", { name: bot.name })} className="absolute inset-0 rounded-lg" />}
          <span data-sb-face className="pointer-events-none flex shrink-0 overflow-hidden rounded-full ring-1 ring-[var(--lk-line)]"><BotAvatar bot={bot} state={work ? "thinking" : "happy"} size={names ? 36 : 48} animated={Boolean(work)} /></span>
          <span className={`relative flex min-w-0 items-center gap-1.5 text-[14.5px] font-semibold leading-5 ${renaming ? "flex-1" : "pointer-events-none"}`}>
            <RenameTitle
              value={bot.name}
              onCommit={(name) => dispatch({ type: "updateBot", botId: bot.id, patch: { name } })}
              onEditingChange={setRenaming}
              className="pointer-events-auto truncate"
              title={`${bot.name}\nDouble-click to rename`}
              inputClassName="pointer-events-auto w-full rounded bg-inset px-1"
            />
            {!renaming && <>
              <span title={badge} className="pointer-events-auto shrink-0 text-ink-secondary"><RoleIcon bot={bot} size={14} decorative /></span>
              {row.snoozedUntil !== undefined && <SnoozedMarker until={row.snoozedUntil} now={now} untilActivity={row.snoozedUntilActivity} iconOnly />}
              {mark.kind === "unread" && <i aria-hidden="true" className="sb-new" />}
            </>}
          </span>
        </div>
        {!renaming && <>
          <span className="sb-chief__more">{say("more", `More actions for ${bot.name}`, menuAt, MoreHorizontal)}</span>
          {!here && canTalk && say("talk", t("nav.chief.talk", { name: bot.name }), () => { open(); requestDictation(bot.id); }, Mic)}
          {!here && say("call", t("calls.call", { name: bot.name }), () => { open(); requestCall(bot.id); }, Phone)}
        </>}
      </div>
      <div className="sb-line" data-summary={total && need ? "" : undefined} data-line={need ? "need" : work || working ? "work" : "idle"}>
        <button type="button" title={needs ? needsTip : teamOnly ? t("ux.l2a.door.today") : work?.what || t("nav.chief.open", { name: bot.name })} onClick={need ? act : teamOnly ? onToday : () => open(work ? work.threadId : idleThread)}>
          {!needs && !waits && work && <i aria-hidden="true" className="sb-status__spin animate-spin" />}
          <span dir="auto" className="min-w-0 flex-1 truncate">{summary}</span>
          {(needs || waits || !work) && <ChevronRight size={14} aria-hidden="true" />}
        </button>
        {work && (!(needs || waits) || work.what) && (
          <button key={`${work.threadId}:${work.since ?? ""}`} type="button" data-chief="stop" title={work.what}
            aria-label={`${t("chatHeader.stopShort")} ${needs || waits ? work.what : bot.name}`}
            className="max-w-[55%]"
            onClick={() => room
              ? dispatch({ type: "interruptGroup", groupId: room.id, threadId: work.threadId, turnStartedAt: work.since ?? undefined })
              : dispatch({ type: "interrupt", botId: bot.id, threadId: work.threadId, queueIds: [], turnStartedAt: work.since ?? undefined })}>
            <span className="truncate">{t("chatHeader.stopShort")}{needs || waits ? ` ${work.what}` : ""}</span>
          </button>
        )}
      </div>
    </section>
  );
});

function needsLine(needs: string): string {
  return needs === "1" ? t("ux.l6b.rail.needYouOne") : t("ux.l6b.rail.needYouMany", { n: needs });
}
