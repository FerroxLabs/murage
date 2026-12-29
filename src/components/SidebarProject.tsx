// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A project in the sidebar (1.0.29): one row that opens to its chats. Main comes first, with the lead's face, then the
// threads by newest activity, and New thread last. The row itself never opens a chat: each chat has a row of its own.
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { ChevronDown, Folder, GripVertical, MoreHorizontal, Plus } from "lucide-react";
import { cn } from "@/lib/cn";
import { preloadGroupView } from "@/lib/group-view-preload";
import { t } from "@/lib/i18n";
import type { MenuAnchor } from "@/lib/menu-placement";
import { projectSurfaceEnabled } from "@/lib/project-client";
import { leadOf, mainThread, otherThreads, threadStatus } from "@/lib/project-threads";
import { useRelativeNow } from "@/lib/relative-now";
import { sidebarGroupMark, sidebarMarkLabel, type SidebarMark } from "@/lib/sidebar-attention";
import { sidebarRowTone } from "@/lib/sidebar-row-tone";
import { formatRelativeListTime } from "@/lib/task-list";
import { taskCount } from "@/lib/task-window";
import { useThreadAttention } from "@/lib/thread-attention";
import { formatSnoozedUntil, questionBadgeLabel, sidebarGroupAttention } from "@/lib/thread-snooze";
import { useOlderTasks } from "@/lib/use-ensure-task";
import { useProject } from "@/lib/use-project";
import { useStore, type Bot, type Group, type GroupTask } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { QuestionBadge, SnoozedMarker } from "./ConversationSnooze";
import { SidebarRowMark } from "./Sidebar";

export type ThreadMenuTarget = { groupId: string; threadId: string; main: boolean } & MenuAnchor;

/** Right-click, Shift+F10 and the Menu key open a row's menu, as on every row of the list. */
function menuOpeners(open: (at: MenuAnchor) => void) {
  return {
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => { event.preventDefault(); open({ x: event.clientX, y: event.clientY }); },
    onMenuKey: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return false;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      open({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      return true;
    },
  };
}

function MoreButton({ name, onOpen }: { name: string; onOpen: (at: MenuAnchor) => void }) {
  return <button type="button" className="sb-act" aria-haspopup="menu" aria-label={`More actions for ${name}`} title={`More actions for ${name}`}
    onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); onOpen({ x: rect.left, y: rect.bottom, anchorTop: rect.top }); }}>
    <MoreHorizontal size={16} />
  </button>;
}
const ACTS = "sb-acts opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100";

export function SidebarProject({ group, open, onToggle, onStep, onDragStart, onDragEnd, carried, line, files, landed, onMenu, onThreadMenu, onNavigate }: {
  group: Group;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** Alt+Up and Alt+Down, as on the headings; absent = the list cannot be arranged now. */
  onStep?: (step: -1 | 1) => void;
  /** Absent = the list cannot be arranged now. */
  onDragStart?: (event: ReactDragEvent<HTMLElement>) => void;
  onDragEnd?: () => void;
  /** Being dragged: its row is the empty slot it came from. */
  carried?: boolean;
  /** A dragged project lands on this side of it. */
  line?: "before" | "after";
  /** Files from the computer are carried: it can take them, or it is the one under the pointer. */
  files?: "ok" | "over";
  /** Just dropped here. */
  landed?: boolean;
  onMenu: (menu: { groupId: string } & MenuAnchor) => void;
  onThreadMenu: (menu: ThreadMenuTarget) => void;
  onNavigate: () => void;
}) {
  const { state } = useStore();
  const now = Date.now();
  const row = sidebarGroupAttention(group, useThreadAttention(), now);
  const project = useProject(group.id, projectSurfaceEnabled(state.config));
  // Open, each chat carries its own mark; closed, the project's row says what is behind it.
  const mark: SidebarMark = open ? { kind: "none" } : sidebarGroupMark({ ...row.group, needsYou: project?.strip.needsYou });
  const label = open ? "" : [sidebarMarkLabel(mark), questionBadgeLabel(row.questions),
    row.snoozedUntil !== undefined ? formatSnoozedUntil(row.snoozedUntil, now, {}, row.snoozedUntilActivity) : ""].filter(Boolean).join(", ");
  const chats = Math.max(1, taskCount(group));
  const here = !open && state.activeView === "chat" && state.selectedId === group.id;
  const menu = menuOpeners((at) => onMenu({ groupId: group.id, ...at }));
  const listId = `sb-chats-${group.id}`;
  return <div data-sidebar-project={group.id} className="relative flex flex-col">
    {line && <div aria-hidden="true" className="sb-drop" data-place={line} />}
    <div className="sb-item sb-proj group relative" draggable={Boolean(onDragStart)} onDragStart={onDragStart} onDragEnd={onDragEnd}
      data-drag-source={carried ? "true" : undefined} data-landed={landed ? "true" : undefined} data-files={files}>
      <button type="button" data-sb-kind="project" data-sb-stop="" data-mark={mark.kind} data-here={here ? "" : undefined}
        aria-expanded={open} aria-controls={open ? listId : undefined} aria-keyshortcuts={onStep ? "Alt+ArrowUp Alt+ArrowDown" : undefined} title={group.name}
        className={cn("sb-row", sidebarRowTone(here))}
        onClick={() => onToggle(!open)}
        onContextMenu={menu.onContextMenu}
        onKeyDown={(event) => {
          if (menu.onMenuKey(event)) return;
          if (onStep && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) { event.preventDefault(); onStep(event.key === "ArrowUp" ? -1 : 1); }
          else if ((event.key === "ArrowRight" && !open) || (event.key === "ArrowLeft" && open)) { event.preventDefault(); onToggle(!open); }
        }}>
        <ChevronDown aria-hidden="true" className="sb-proj__chev" />
        <span aria-hidden="true" className="sb-proj__glyph"><Folder size={15} /></span>
        <span className="sb-proj__name">{group.name}</span>
        {label && <span className="sr-only">{label}</span>}
        {files === "over" ? <span className="sb-movehere">Add here</span> : <span className="sb-proj__end">
          {!open && <>{row.snoozedUntil !== undefined && <SnoozedMarker until={row.snoozedUntil} now={now} untilActivity={row.snoozedUntilActivity} iconOnly />}<QuestionBadge count={row.questions} labelled={false} /><SidebarRowMark mark={mark} /></>}
          <span aria-hidden="true" className="sb-proj__n">{chats}</span>
          <span className="sr-only">{chats === 1 ? "1 chat" : `${chats} chats`}</span>
        </span>}
      </button>
      <div className={ACTS}><MoreButton name={group.name} onOpen={(at) => onMenu({ groupId: group.id, ...at })} />
        {onDragStart && <span aria-hidden="true" title="Drag to move" className="sb-act sb-act--grip"><GripVertical size={16} /></span>}
      </div>
    </div>
    {open && <ProjectChats id={listId} group={group} project={project} onThreadMenu={onThreadMenu} onNavigate={onNavigate} />}
  </div>;
}

function ProjectChats({ id, group, project, onThreadMenu, onNavigate }: {
  id: string; group: Group; project: ReturnType<typeof useProject>;
  onThreadMenu: (menu: ThreadMenuTarget) => void; onNavigate: () => void;
}) {
  const { state, dispatch } = useStore();
  const attention = useThreadAttention();
  const clock = useRelativeNow();
  const older = useOlderTasks("group", group.id);
  const now = Date.now();
  const main = mainThread(group);
  const others = otherThreads(group);
  const members = group.memberIds.map((memberId) => state.bots.find((bot) => bot.id === memberId)).filter((bot): bot is Bot => Boolean(bot));
  const lead = leadOf(group, project, members);
  const onScreen = state.activeView === "chat" && state.selectedId === group.id;
  const waits = (task: GroupTask) => threadStatus(group, task) === "waiting" || (attention.questions[task.threadId] ?? 0) > 0;
  // Something the project waits for that is in none of its threads (a plan to approve): Main says it, so opening never hides it.
  const besides = (project?.strip.needsYou ?? 0) > 0 && ![main, ...others].some((task) => task && waits(task));
  const open = (threadId: string) => {
    dispatch({ type: "select", id: group.id });
    if (group.threadId !== threadId) dispatch({ type: "switchGroupTask", groupId: group.id, threadId });
    onNavigate();
  };
  const chat = (task: GroupTask) => {
    const isMain = task.threadId === main?.threadId;
    const name = isMain ? t("projects.page.main") : task.title;
    const isOpen = group.threadId === task.threadId;
    const here = onScreen && isOpen;
    const snooze = attention.snoozes.get(task.threadId);
    const snoozed = snooze !== undefined && snooze > now ? snooze : undefined;
    const unread = snoozed === undefined && Boolean(task.unread || (task.unreadCount ?? 0) > 0 || (isOpen && group.unread));
    const mark: SidebarMark = waits(task) || (isMain && besides) ? { kind: "waiting", count: 1 }
      : threadStatus(group, task) === "working" ? { kind: "working" } : unread ? { kind: "unread" } : { kind: "none" };
    const at = task.lastActivityAt;
    const menu = menuOpeners((anchor) => onThreadMenu({ groupId: group.id, threadId: task.threadId, main: isMain, ...anchor }));
    return <li key={task.threadId} className="sb-item group relative">
      <button type="button" data-sb-stop="" data-sb-chat={task.threadId} data-mark={mark.kind} aria-current={here ? "true" : undefined}
        className={cn("sb-row sb-chat", sidebarRowTone(here))} title={name}
        onPointerEnter={preloadGroupView} onFocus={preloadGroupView}
        onClick={() => open(task.threadId)}
        onContextMenu={menu.onContextMenu}
        onKeyDown={(event) => {
          if (menu.onMenuKey(event) || event.key !== "ArrowLeft") return;
          event.preventDefault();
          event.currentTarget.closest("[data-sidebar-project]")?.querySelector<HTMLElement>('[data-sb-kind="project"]')?.focus();
        }}>
        {isMain && lead && <span aria-hidden="true" className="flex shrink-0"><BotAvatar bot={lead} size={18} label="" animated={false} /></span>}
        <span className="sb-proj__name">{name}</span>
        <span className="sr-only">{[sidebarMarkLabel(mark), snoozed !== undefined ? formatSnoozedUntil(snoozed, now, {}, attention.untilActivity.has(task.threadId)) : ""].filter(Boolean).join(", ")}</span>
        <span className="sb-proj__end">
          {snoozed !== undefined && <SnoozedMarker until={snoozed} now={now} untilActivity={attention.untilActivity.has(task.threadId)} iconOnly />}
          {mark.kind !== "none" ? <SidebarRowMark mark={mark} />
            : !isMain && at !== undefined && <time className="sb-row__time" dateTime={new Date(at).toISOString()}>{formatRelativeListTime(at, clock)}</time>}
        </span>
      </button>
      <div className={ACTS}><MoreButton name={name} onOpen={(anchor) => onThreadMenu({ groupId: group.id, threadId: task.threadId, main: isMain, ...anchor })} /></div>
    </li>;
  };
  // A project just made: nothing has been said in Main yet.
  const fresh = Boolean(main) && main!.lastActivityAt === undefined && !(group.threadId === main!.threadId && group.sidebarLine);
  return <ul id={id} aria-label={group.name} className="sb-chats">
    {main && chat(main)}
    {fresh && <li className="sb-chats__line">Say in Main what this project is for.</li>}
    {others.map(chat)}
    {older.hasMore && <li><button type="button" data-sb-stop="" className="sb-row sb-chat hover:bg-[var(--tile)]" disabled={older.loading} onClick={older.loadMore}>{t("projects.common.showOlder")}</button></li>}
    <li><button type="button" data-sb-stop="" className="sb-row sb-chat hover:bg-[var(--tile)]" onPointerEnter={preloadGroupView}
      onClick={() => { dispatch({ type: "select", id: group.id }); dispatch({ type: "newGroupTask", groupId: group.id }); onNavigate(); }}>
      <Plus size={15} aria-hidden="true" className="shrink-0" />{t("projects.page.newThread")}</button></li>
  </ul>;
}
