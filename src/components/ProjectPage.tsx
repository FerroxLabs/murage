// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The 1.0.26 project page (owner-approved prototype PROJECTS-PROTOTYPE-1209):
// one header row, the chat, and one side panel with two tabs, Threads and
// Context. It replaces the strip, the Details modal, the Board / Overview /
// Activity tabs and the gear page; everything they held now lives in the
// panel or in the project settings dialog (ProjectSettingsDialog.tsx).
import { useOlderTasks } from "@/lib/use-ensure-task";
import { t } from "@/lib/project-words-pack";
import { conversationCapped, PROJECT_CONVERSATION_LIMIT } from "../../shared/project";
import { allHeldTasks, findTask, taskCount } from "@/lib/task-window";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { copyOrReport } from "@/lib/copy-text";
import { ArrowLeft, ClipboardCopy, FolderInput, MoreHorizontal, Pencil, Plus, X } from "lucide-react";
import { modShortcut } from "@/lib/mod-shortcut";
import { Pill, ToolButton, FOCUS } from "./chat-bar/BarParts";
import { MenuList, MenuLine, MenuRow } from "./ui/Menu";
import { Field } from "./ui/Field";
import { Button, IconButton } from "./ui/Button";
import { useToastPlace } from "./ui/UndoToast";
import { useFocusTrap } from "@/lib/focus-trap";
import { newSendId } from "@/lib/send-id";
import type { WindowDragProps } from "@/hooks/use-window-drag";
import { api, roomAnswer, useStore, type Bot, type Group, type GroupTask } from "@/state/store";
import { CHAT_ERROR_CLEAR_MS, raiseTransientError } from "@/state/chat-error";
import type { ProjectRead, RoomRequest } from "@/lib/project-client";
import { projectClient } from "@/lib/use-project";
import { projectEvents } from "@/lib/project-events";
import { useProjectMemories } from "@/lib/project-memory-ui";
import { useProjectSearch } from "@/lib/project-search";
import { leadOf, mainThread, threadStatus, type ThreadStatus } from "@/lib/project-threads";
import { FilesSection, MemoryDropZone, SourcesSection } from "./ChannelDetailsPanel";
import { BotAvatar } from "./Avatar";
import { Folder, PanelRight, Search, Settings2 } from "lucide-react";
import { escapeCancels } from "@/lib/composer-enter";

export type ProjectPanelTab = "threads" | "context";
export type ProjectSettingsTab = "general" | "members" | "memory" | "usage" | "advanced";
export { leadOf, mainThread, threadStatus, type ThreadStatus };
const ORDER: ThreadStatus[] = ["waiting", "working", "queued", "idle", "done"];
export const PROJECT_ICON = "lk-tool";
/** A starter is a sentence: it keeps the wrapping chip it had before the top bar pills changed. */
const STARTER = "inline-flex min-h-8 items-center gap-1 rounded-full border border-hairline px-2.5 text-[12px] text-ink-secondary hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const folderName = (path: string | null | undefined) => path ? path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path : null;
/** The project's one folder: where every bot works and saves ("Saves here"). New project keeps the picked folder as the
 *  project's first work root (server/project-new.ts createProjectRows), and a project turn writes there
 *  (server/writer-roots.ts), so it comes before the room's own folder. */
export const projectFolder = (group: Group, project: ProjectRead | null): string | null => project?.settings.workRoots?.[0]?.path ?? group.cwd ?? group.pinnedCwd ?? null;

/** The line under a thread: its status, or that the work handed to it did not finish (it stays in the Idle group). */
const threadLine = (group: Group, task: GroupTask): string => {
  const status = threadStatus(group, task);
  return status === "idle" && task.projectUnfinished ? t("calendar.status.problem") : t(`projects.page.status.${status}`);
};

function mainStatus(group: Group, project: ProjectRead | null, task: GroupTask | undefined): ThreadStatus | "paused" {
  if (project?.settings.runState === "paused" && project.budgets?.some(b => b.active && b.state === "paused")) return "paused";
  // A room-wide count can only identify the waiting thread in a single-thread project.
  if (!task?.projectStatus && taskCount(group) <= 1 && (project?.strip.needsYou ?? 0) > 0) return "waiting";
  const status = task ? threadStatus(group, task) : "idle";
  return status === "idle" && project?.settings.runState === "paused" ? "paused" : status;
}

const shortName = (bot: Bot | null) => bot ? bot.name.replace(/\s*\(.*\)\s*$/, "") || bot.name : "";

export function ProjectHeader({ group, project, members, panelOpen, onSettings, onContext, onTogglePanel, start, tools, stop, onFind, dragProps, actions }: {
  group: Group; project: ProjectRead | null; members: Bot[]; panelOpen: boolean;
  onSettings: (tab: ProjectSettingsTab) => void; onContext: () => void; onTogglePanel: () => void;
  start?: ReactNode; tools?: ReactNode; stop?: ReactNode; dragProps?: WindowDragProps; onFind?: () => void; actions?: ReactNode;
}) {
  const { dispatch } = useStore();
  const main = mainThread(group);
  const task = findTask(group, group.threadId);
  const sub = task && main && task !== main;
  const lead = leadOf(group, project, members);
  const path = projectFolder(group, project);
  const folder = folderName(path);
  const status = sub ? threadStatus(group, task) : mainStatus(group, project, task);
  const word = sub ? threadLine(group, task) : t(`projects.page.status.${status}`);
  const title = sub ? task.title : t("projects.page.main");
  const others = Math.max(0, taskCount(group) - 1);
  const summary = sub ? title : t(`projects.page.crumbMain${lead ? "" : "NoLead"}${others === 1 ? "One" : ""}`, { name: shortName(lead), count: others });
  const [popup, setPopup] = useState<"search" | "threads" | null>(null);
  const [moved, setMoved] = useState<string | null>(null);
  const toast = useRef<HTMLDivElement>(null);
  const place = useToastPlace(toast, !!moved);
  const bar = useRef<HTMLElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const pickerId = useId();
  const search = useRef<HTMLButtonElement>(null);
  const close = () => setPopup(null);
  useEffect(() => {
    if (!moved) return;
    const timer = setTimeout(() => setMoved(null), CHAT_ERROR_CLEAR_MS);
    return () => clearTimeout(timer);
  }, [moved]);
  useEffect(() => {
    if (!popup) return;
    const away = (event: PointerEvent) => { if (!bar.current?.contains(event.target as Node)) close(); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [popup]);
  const answers = t("projects.page.answers", { name: shortName(lead) });
  return <div className="@container/pb relative shrink-0">
    <header {...dragProps} ref={bar} aria-label={t("projects.page.header")} className="flex min-h-14 min-w-0 flex-wrap items-center gap-1.5 border-b border-(--lk-line) pr-3 pl-3.5 pt-[env(safe-area-inset-top)] @max-[520px]/pb:py-1">
      {start}
      <button type="button" className="lk-tool shrink-0 bg-(--tile-h) @max-[520px]/pb:hidden" aria-label={folder ?? t("projects.page.sourcesAndFiles")} title={path ?? t("projects.page.sourcesAndFiles")} onClick={onContext}>
        <Folder size={17} aria-hidden />
      </button>
      <h1 className="min-w-10 max-w-60 truncate @max-[520px]/pb:flex-1 text-[14.5px] font-semibold text-ink" title={group.name}>{group.name}</h1>
      <nav className="contents" aria-label={t("projects.page.whereYouAre")}>
        {sub && <ToolButton icon={ArrowLeft} title={t("projects.page.backToMain")} aria-label={t("projects.page.backToMain")}
          className="@max-[520px]/pb:order-2" onClick={() => dispatch({ type: "switchGroupTask", groupId: group.id, threadId: main.threadId })}>
          <span className="@max-[640px]/pb:hidden">{t("projects.page.main")}</span>
        </ToolButton>}
        <div className="relative min-w-[72px] shrink-[10] @max-[520px]/pb:order-2 @max-[520px]/pb:flex-1">
          <Pill ref={picker} id={pickerId} aria-labelledby={`${pickerId} ${pickerId}-title ${pickerId}-status`}
            className="w-full max-w-80 @max-[520px]/pb:max-w-none" aria-label={t("ux.face-g3.threads")} title={`${summary} · ${word}`}
            aria-haspopup="dialog" aria-expanded={popup === "threads"} onClick={() => setPopup(popup === "threads" ? null : "threads")}>
            <span id={`${pickerId}-title`} className="truncate">{title}</span>
            <span id={`${pickerId}-status`} className="flex min-w-0 items-center gap-1 @min-[520px]/pb:@max-[800px]/pb:hidden">· <span data-status={status} aria-live="polite"
              className={status === "waiting" ? "truncate font-semibold text-accent-text" : "truncate font-normal text-ink-secondary"}>{word}</span></span>
          </Pill>
          {popup === "threads" && <div role="dialog" data-box-exempt="thread picker anchored to the project header" aria-label={t("ux.face-g3.threads")} className="lk-menu absolute top-full left-0 z-30 mt-2 max-h-[calc(100dvh-140px)] w-[420px] max-w-[min(100vw-32px,65cqw)] @max-[520px]/pb:fixed @max-[520px]/pb:inset-auto @max-[520px]/pb:bottom-0 @max-[520px]/pb:left-0 @max-[520px]/pb:w-full @max-[520px]/pb:max-w-full"
            onKeyDown={event => { if (escapeCancels(event)) { event.stopPropagation(); close(); picker.current?.focus(); } }}
            onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== picker.current) close(); }}>
            <ThreadsList group={group} members={members} project={project} picker onPick={() => { close(); picker.current?.focus(); }} />
          </div>}
        </div>
        <ToolButton icon={Plus} title={t("projects.page.newThread")} aria-label={t("projects.page.newThread")} className="@max-[520px]/pb:hidden" onClick={() => dispatch({ type: "newGroupTask", groupId: group.id })} />
        {stop}
        <span className="flex-1 @max-[520px]/pb:order-1 @max-[520px]/pb:basis-full @max-[520px]/pb:-my-[3px]" />
        {lead && <Pill aria-label={answers} title={`${answers} · ${members.map(bot => bot.name).join(", ")}`} onClick={() => onSettings("members")} className="max-w-56 shrink-0 @max-[520px]/pb:order-3">
          <span className="flex">{members.slice(0, 4).map((bot, index) => <span key={bot.id} data-pill-face="" className={index ? "-ml-[7px]" : ""}><BotAvatar bot={bot} size={20} /></span>)}</span>
          <b className="truncate font-medium @max-[1000px]/pb:hidden">{answers}</b>
        </Pill>}
        <ToolButton icon={Search} ref={search} title={t("projects.page.search")} aria-label={t("projects.page.search")} aria-expanded={popup === "search"}
          className="@min-[520px]/pb:@max-[640px]/pb:hidden" onClick={() => setPopup(popup === "search" ? null : "search")} />
        {popup === "search" && <ProjectSearch group={group} onMemory={() => onSettings("memory")} onFile={onContext} onClose={() => { close(); search.current?.focus(); }} />}
        <div className="contents @max-[640px]/pb:hidden">{tools}</div>
        <ToolButton icon={PanelRight} aria-label={t("projects.page.togglePanel")} aria-pressed={panelOpen} title={t("ux.face-g3.panel")} onClick={onTogglePanel}>
          <span className="@max-[1000px]/pb:hidden">{t("ux.face-g3.panel")}</span>
        </ToolButton>
        <ToolButton icon={Settings2} className="@max-[520px]/pb:hidden" aria-label={t("projects.page.settings")} title={t("projects.page.settings")} onClick={() => onSettings("general")}>
          <span className="@max-[1000px]/pb:hidden">{t("projects.page.settings")}</span>
        </ToolButton>
        <ThreadMenu key={group.threadId} group={group} onSettings={onSettings} onMoved={setMoved} onFind={onFind} actions={actions}
          folded={() => <>
            {!search.current?.getClientRects().length && <MenuRow icon={Search} label={t("projects.page.search")} onSelect={() => setPopup("search")} />}
            <div className="hidden @max-[640px]/pb:block" ref={node => {
              const call = node?.querySelector("button");
              if (!node || !call) return;
              // Menu navigates by role. Keep the actual Call button and its availability help.
              const sync = () => {
                if (getComputedStyle(node).display === "none") call.removeAttribute("role");
                else call.setAttribute("role", "menuitem");
              };
              call.tabIndex = -1;
              sync();
              if (typeof ResizeObserver === "undefined") return;
              const observer = new ResizeObserver(sync);
              observer.observe(node);
              return () => observer.disconnect();
            }}>{tools}</div>
          </>} />
      </nav>
    </header>
    {project && conversationCapped(project.settings.mode, project.goal?.state) &&
      <p className="px-4 pt-1 text-[12px] text-ink-secondary">{t("projects.page.teamLimit", PROJECT_CONVERSATION_LIMIT)}</p>}
    {moved && <div ref={toast} role="status" style={place} className="lk-toast fixed z-30">{t("projects.page.movedTo", { name: moved })}</div>}
  </div>;
}

/** "Search this project": threads, their messages, the project's memories and file names, in one box (prototype searchPop). A file
 *  opens Context, where Files is. */
function ProjectSearch({ group, onMemory, onFile, onClose }: { onClose: () => void; group: Group; onMemory: () => void; onFile: () => void }) {
  const { dispatch } = useStore();
  const [query, setQuery] = useState("");
  const hits = useProjectSearch(group, query);
  const choose = (pick: () => void) => { onClose(); pick(); };
  const item = (key: string, label: string, sub: string, pick: () => void) => <button key={key} type="button" role="option" aria-selected={false} className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-raised" onClick={() => choose(pick)}>
    <span className="block truncate text-ink">{label}</span><small className="block truncate text-ink-secondary">{sub}</small>
  </button>;
  const open = (threadId: string) => () => dispatch({ type: "switchGroupTask", groupId: group.id, threadId });
  return <div className="absolute top-2 right-3 z-30 w-80 max-w-[calc(100%-24px)]">
    <Field icon={Search} label={t("projects.page.search")} autoFocus type="search" value={query} onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => { if (escapeCancels(event)) { event.stopPropagation(); onClose(); } }}
      aria-expanded={hits !== null} aria-controls={`project-search-${group.id}`} placeholder={t("projects.page.search")} autoComplete="off" />
    {hits && <div id={`project-search-${group.id}`} role="listbox" aria-label={t("projects.page.searchResults")} className="lk-menu absolute top-full right-0 mt-1 max-h-80 w-full">
      {hits.length ? hits.map((hit, index) => hit.kind === "thread" ? item(`t${index}`, hit.label, t("projects.page.searchThread"), open(hit.threadId))
        : hit.kind === "message" ? item(`m${index}`, hit.label, t("projects.page.searchIn", { thread: hit.thread }), open(hit.threadId))
        : hit.kind === "memory" ? item(`r${index}`, hit.label, t("projects.page.memory"), onMemory)
        : item(`f${index}`, hit.label, hit.folder ? `${t("projects.page.files")} · ${hit.folder}` : t("projects.page.files"), onFile))
        : <p className="px-2.5 py-2 text-[13px] text-ink-secondary">{t("projects.page.noMatches")}</p>}
    </div>}
  </div>;
}

/** The ⋯ menu of the open thread (prototype threadMenu). Main: New thread and Project settings; a thread: Rename, typed
 *  in place, through the room's own task rename, and "Move to <project>" once per other project (design r4 6.7 b), through
 *  the room's task move route; the server decides and its refusal is shown in its own words. Undo, Repeat, Archive, Export
 *  and Duplicate need their server parts first (q1026-proj-core), so they are not offered yet. */
function ThreadMenu({ group, onSettings, onMoved, onFind, folded, actions }: { folded: () => ReactNode; actions?: ReactNode; onFind?: () => void; group: Group; onSettings: (tab: ProjectSettingsTab) => void; onMoved: (name: string) => void }) {
  const { state, dispatch } = useStore();
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [pause, setPause] = useState<{ to: Group; count: number; confirmPause: string } | null>(null);
  const task = findTask(group, group.threadId) ?? null;
  const main = mainThread(group);
  const onMain = !task || task === main;
  useEffect(() => {
    if (pause) document.getElementById(id)?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [id, pause]);
  // the projects the sidebar lists (Sidebar.tsx: a room with a purpose), this one left out; offered on a thread only, Main never moves
  const targets = state.groups.filter((room) => room.id !== group.id && room.channelProject && !room.dm && !room.hidden);
  const close = (back = true) => { setOpen(false); if (back) trigger.current?.focus(); setName(null); setRefused(null); setPause(null); };
  const move = (to: Group, confirmPause?: string) => {
    if (!task || moving) return;
    setMoving(true); setRefused(null);
    api(`/api/groups/${group.id}/tasks/${task.threadId}/move`, { method: "POST", body: JSON.stringify({ toGroupId: to.id, confirmPause }) })
      .then((result: { group?: Group; groups?: Group[] }) => {
        for (const source of result.groups ?? []) dispatch(roomAnswer(source));
        if (result.group) dispatch(roomAnswer(result.group));
        close(); onMoved(to.name);
        // as in the prototype the owner is back on Main (the server opens the newest thread left, store.ts moveGroupTask)
        if (main) dispatch({ type: "switchGroupTask", groupId: group.id, threadId: main.threadId });
      })
      .catch((error: unknown) => {
        const { status, body } = error as { status?: number; body?: { code?: string; count?: number; confirmPause?: string } } ?? {};
        if (status === 409 && body?.code === "confirm_pause_routines" && body.count && Number.isSafeInteger(body.count) && body.count > 0 && typeof body.confirmPause === "string" && body.confirmPause) {
          setPause({ to, count: body.count, confirmPause: body.confirmPause });
        } else {
          setPause(null);
          setRefused(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => setMoving(false));
  };
  const rename = () => {
    const title = name?.trim();
    if (task && title && title !== task.title) dispatch({ type: "renameGroupTask", groupId: group.id, threadId: task.threadId, title });
    close();
  };
  const find = onFind && <MenuRow icon={Search} label={t("chatHeader.find")} keys={modShortcut("F")} onSelect={onFind} />;
  return <>
    <ToolButton icon={MoreHorizontal} ref={trigger} title={t("projects.page.threadMenu")} aria-label={t("projects.page.threadMenu")}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => open ? close() : setOpen(true)} />
    {open && trigger.current && <MenuList id={id} align="end" label={t("projects.page.threadMenu")} opener={trigger.current} start="first" close={close}>
    <div className="w-[258px] max-w-[calc(100vw-32px)]">
      {pause ? <>
        <p role="alert" className="p-2">{t(pause.count === 1 ? "ux.face-g3.pauseOne" : "ux.face-g3.pauseMany", { count: pause.count, name: pause.to.name })}</p>
        <MenuRow label={t("projects.settings.cancel")} off={moving} onSelect={() => close()} />
        <MenuRow icon={FolderInput} label={t("ux.face-g3.pauseMove")} keepOpen off={moving} onSelect={() => move(pause.to, pause.confirmPause)} />
      </> : <>
      {folded()}
      {!onMain && <>
        {name === null ? <MenuRow icon={Pencil} label={t("projects.page.rename")} keepOpen onSelect={() => setName(task!.title)} /> :
          <form onSubmit={event => { event.preventDefault(); rename(); }}>
            <Field label={t("projects.page.threadName")} autoFocus value={name} onChange={event => setName(event.target.value)} />
          </form>}
        {targets.length > 0 && <><div className="px-2 pt-2 text-xs font-semibold text-ink-secondary">{t("ux.face-g3.move")}</div>
          <div className={targets.length > 5 ? "max-h-[180px] overflow-y-auto" : ""}>
            {targets.map(to => <MenuRow key={to.id} keepOpen off={moving} icon={FolderInput} label={t("projects.page.moveTo", { name: to.name })} onSelect={() => move(to)} />)}
          </div></>}
        {refused && <p role="alert" className="p-2 text-danger">{refused}</p>}
        <MenuLine />{find}
      </>}
      <MenuRow icon={Plus} label={t("projects.page.newThread")} onSelect={() => dispatch({ type: "newGroupTask", groupId: group.id })} />
      <MenuRow icon={Settings2} label={t("projects.page.settings")} onSelect={() => onSettings("general")} />
      {onMain && find}
      <MenuRow icon={ClipboardCopy} label={t("ux.face-g3.copy")} onSelect={() => void copyOrReport(group.threadId, message => raiseTransientError(dispatch, message))} />
      {actions}
      </>}
    </div>
    </MenuList>}
  </>;
}

export function projectStarters(group: Group, messages: readonly { role: string }[]): string[] {
  const main = mainThread(group);
  if (main && group.threadId !== main.threadId) return [];
  if (messages.some((message) => message.role === "user")) return [];
  const sentence = group.bulletin.split("\n")[0]?.trim();
  return [...(sentence ? [t("projects.page.starterPlan", { what: sentence })] : []), t("projects.page.starterSources"), t("projects.page.starterDates")];
}

export function ProjectStarters({ group, starters }: { group: Group; starters: string[] }) {
  const { dispatch } = useStore();
  const [sent, setSent] = useState(false);
  if (!starters.length || sent) return null;
  return <section aria-label={t("projects.page.starters")} className="mx-auto flex w-full max-w-[680px] flex-col items-start gap-1.5">
    <p className="text-[12px] text-ink-secondary">{t("projects.page.starters")}</p>
    {starters.map((text) => <button key={text} type="button" className={`${STARTER} text-left`}
      onClick={() => { setSent(true); dispatch({ type: "sendGroup", groupId: group.id, text, sendId: newSendId(), threadId: group.threadId, mode: "chat" }); }}>{text}</button>)}
  </section>;
}

export function ProjectSidePanel({ group, members, project, tab, onTab, onSettings, onClose, overlay }: {
  group: Group; members: Bot[]; project: ProjectRead | null; tab: ProjectPanelTab;
  onTab: (tab: ProjectPanelTab) => void; onSettings: (tab: ProjectSettingsTab) => void;
  onClose: () => void; overlay: boolean;
}) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  useFocusTrap(panel, overlay, { name: "project-panel", kind: "dialog", onEscape: onClose });
  return <aside ref={panel} tabIndex={-1} aria-label={t("projects.page.panel")} className="lk-sheet flex min-h-0 flex-col w-80 max-[520px]:w-full" data-docked={overlay ? undefined : ""}
     onKeyDown={event => { if (!overlay && escapeCancels(event)) onClose(); }}>
    <div className="lk-sheet-head flex shrink-0 items-center justify-between">
      <div role="tablist" aria-label={t("projects.page.panel")} className="lk-seg">
        {(["threads", "context"] as const).map(value => <button key={value} type="button" role="tab" id={`${id}-${value}`} aria-controls={`${id}-panel`}
          aria-selected={tab === value} className="aria-selected:bg-raised aria-selected:text-ink aria-selected:shadow-sm"
          onClick={() => onTab(value)}>{t(`projects.page.${value}`)}</button>)}
      </div>
      <IconButton name={t("ux.face-g3.closePanel")} icon={X} onClick={onClose} />
    </div>
    <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} className="lk-sheet-body min-h-0 flex-1 overflow-y-auto">
      {tab === "threads" ? <ThreadsList group={group} members={members} project={project} onPick={overlay ? onClose : undefined} /> : <ContextList group={group} members={members} project={project} onSettings={onSettings} />}
    </div>
  </aside>;
}

/** The room's hand-offs still waiting to start. In 1.0.26 a hand-off keeps the 1.0.25 path (MAIN-RULING P01 FALLBACK): it is a queued 'ask'
 *  request (server/index.ts beginRoomAsk) until its member takes it, then runs on that member's own thread, so the page lists it as Queued
 *  with who it is for and nothing more. Read again whenever the room's requests change. */
function useWaitingHandoffs(groupId: string): RoomRequest[] {
  const [rows, setRows] = useState<RoomRequest[]>([]);
  useEffect(() => {
    let alive = true, serial = 0;
    setRows([]);
    // every open request, page by page (the route serves 100 at a time, oldest first): a busy room can hold more than one page
    const load = async (retry = true) => {
      const mine = ++serial, seen = new Map<string, RoomRequest>(), cursors = new Set<string>();
      for (let after: string | undefined; ;) {
        const result = await projectClient.requests(groupId, { open: true, limit: 100, after });
        if (!alive || mine !== serial) return;
        if (!result.ok) {
          if (retry && result.unavailable && result.status === undefined) {
            await new Promise(resolve => setTimeout(resolve, 250));
            if (alive && mine === serial) await load(false);
          }
          return;
        }
        const fresh = result.data.requests.filter((row) => !seen.has(row.id));
        for (const row of fresh) seen.set(row.id, row);
        const next = result.data.nextAfter;
        if (!next || cursors.has(next)) break;
        cursors.add(next);
        after = next;
      }
      setRows([...seen.values()].filter((row) => row.verb === "ask" && row.state === "queued"));
    };
    void load();
    const stop = projectEvents.subscribe(groupId, (change) => { if (change.requests || change.replayGap) void load(); });
    return () => { alive = false; stop(); };
  }, [groupId]);
  return rows;
}

// One thread row (UI-SIDEBAR-PILLS-1222 §4.3 .rb-row): a 24px lead slot (the lead's face on Main, a status dot elsewhere), the title
// and one line under it.
const ROW = `lk-row min-h-[52px] w-full rounded-[10px] text-left ${FOCUS}`;
const ROW_HOVER = "hover:bg-(--tile)";
const ROW_CURRENT = "bg-(--sel) [box-shadow:inset_0_0_0_1px_var(--sel-line)]";
const DOT: Record<ThreadStatus, string> = {
  waiting: "bg-accent",
  working: "animate-spin border-2 border-(--lk-line) border-t-ink",
  queued: "shadow-[inset_0_0_0_1.5px_var(--color-ink-secondary)]",
  idle: "bg-ink-secondary",
  done: "bg-success",
};
const statusDot = (status: ThreadStatus) => <span data-status={status} className={`size-2 rounded-full ${DOT[status]}`} />;
const rowBody = (title: string, sub: string) => <span className="flex min-w-0 flex-1 flex-col gap-px">
  <span className="truncate text-[13.5px] font-medium text-ink">{title}</span><small className="truncate text-[12.5px] text-ink-secondary">{sub}</small>
</span>;

function ThreadsList({ group, members, project, onPick, picker }: { onPick?: () => void; picker?: boolean; group: Group; members: Bot[]; project: ProjectRead | null }) {
  const { state, dispatch } = useStore();
  const main = mainThread(group);
  const lead = leadOf(group, project, members);
  const [query, setQuery] = useState("");
  const matches = (title: string) => title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const others = allHeldTasks(group).filter(task => task.threadId !== main?.threadId && matches(task.title));
  const waiting = useWaitingHandoffs(group.id);
  // After a restart only the newest threads are held: the rest are fetched here (UI-14).
  const older = useOlderTasks("group", group.id);
  const handoff = (request: RoomRequest) => {
    // a hand-off can go to a bot outside the project (the owner's ask to any bot): its name comes from every bot, not the members only
    const to = state.bots.find((bot) => bot.id === request.toBotId);
    return <div key={request.id} className={`${ROW} border-transparent`}>
      <span className="grid size-7 flex-none place-items-center">{statusDot("queued")}</span>
      {rowBody(to ? t("projects.act.handoff", { name: to.name }) : t("projects.act.handoffTeammate"), t("projects.page.status.queued"))}
    </div>;
  };
  const row = (task: GroupTask, title: string, sub: string, mark: ReactNode) => <button key={task.threadId} type="button" aria-current={group.threadId === task.threadId ? "true" : undefined}
    onClick={() => { dispatch({ type: "switchGroupTask", groupId: group.id, threadId: task.threadId }); onPick?.(); }}
    className={`${ROW} ${group.threadId === task.threadId ? ROW_CURRENT : `border-transparent ${ROW_HOVER}`}`}>
    <span className="grid size-7 flex-none place-items-center">{mark}</span>
    {rowBody(title, sub)}
  </button>;
  return <>
    {/* 1.0.26 P01bs (Sean :33223): several threads work at once for everyone, so New and every thread stay open while the room works */}
    {picker && <div className="mb-2 flex items-center gap-2"><Field icon={Search} autoFocus type="search" className="flex-1" label={t("ux.face-g3.search")} placeholder={t("ux.face-g3.search")} value={query} onChange={event => setQuery(event.target.value)} />
      <IconButton name={t("projects.dialog.close")} icon={X} onClick={onPick} /></div>}
    <Button className="my-2 w-full" icon={Plus} onClick={() => { dispatch({ type: "newGroupTask", groupId: group.id }); onPick?.(); }}>{t("projects.page.newThread")}</Button>
    {main && matches(t("projects.page.main")) && row(main, t("projects.page.main"), project?.budgets?.some(b => b.active && b.state === "paused")
      ? t("notifyMe.badgeCount.needsYou") : threadStatus(group, main) !== "idle" ? threadLine(group, main) : t("projects.page.mainSub", { name: shortName(lead) }),
      lead ? <span data-bot-avatar={lead.id} aria-hidden="true"><BotAvatar bot={lead} size={24} label="" /></span> : statusDot(threadStatus(group, main)))}
    {ORDER.map((status) => {
      const tasks = others.filter((task) => threadStatus(group, task) === status);
      const handoffs = status === "queued" && !query ? waiting : [];
      if (!tasks.length && !handoffs.length) return null;
      return <section key={status} aria-label={t(`projects.page.status.${status}`)}>
        <h3 className="mt-2 flex h-7 items-center gap-1.5 px-2.5 text-xs font-semibold text-ink-secondary">{t(`projects.page.status.${status}`)}
          <span data-loud={status === "waiting" ? "" : undefined} data-count={status === "waiting" ? "waiting" : "plain"} className={status === "waiting" ? "lk-badge lk-count" : "lk-badge"}>{tasks.length + handoffs.length}</span>
        </h3>
        {tasks.map((task) => row(task, task.title, threadLine(group, task), statusDot(status)))}
        {handoffs.map(handoff)}
      </section>;
    })}
    {older.hasMore && <button type="button" className="lk-btn mt-2" data-kind="quiet" disabled={older.loading} onClick={older.loadMore}>{t("projects.common.showOlder")}</button>}
  </>;
}

const head = (label: string, action?: { label: string; run: () => void }) => <h3 className="mb-1.5 mt-3 flex items-center justify-between text-[12px] font-semibold text-ink">{label}
  {action && <button type="button" className="lk-btn underline" data-kind="quiet" onClick={action.run}>{action.label}</button>}</h3>;

export function ProjectMemoryCard({ group, onManage }: { group: Group; onManage: () => void }) {
  const memory = useProjectMemories(group.id);
  const records = memory.records ?? [];
  return <section aria-label={t("projects.page.memory")}>
    <MemoryDropZone group={group} after={memory.reload}>
      {head(memory.records && memory.preparing === null && !memory.error ? t("projects.page.memoryCount", { count: records.length }) : t("projects.page.memory"), { label: t("projects.page.manage"), run: onManage })}
      {!memory.records && !memory.error && <p role="status">{t("memoryPanel.loading")}</p>}
      {memory.preparing && <p role="status" className="mb-1 text-[12px] text-ink-secondary">{memory.preparing}</p>}
      {records.slice(0, 3).map((record) => <p key={record.id} className="lk-row break-words">{record.text}</p>)}
      <button type="button" className="lk-btn" data-kind="quiet" onClick={onManage}>{t("projects.page.addMemory")}</button>
      {memory.error && <p role="alert" className="text-[12px] text-ink">{memory.error}</p>}
    </MemoryDropZone>
  </section>;
}

function ContextList({ group, members, project, onSettings }: { group: Group; members: Bot[]; project: ProjectRead | null; onSettings: (tab: ProjectSettingsTab) => void }) {
  const [sourcesRevision, setSourcesRevision] = useState(0);
  const folder = projectFolder(group, project);
  return <>
    <section aria-label={t("projects.page.instructions")}>
      {head(t("projects.page.instructions"), { label: t("projects.page.edit"), run: () => onSettings("general") })}
      <p className="rounded-xl bg-(--tile) p-3 text-[13px] text-ink-secondary">{group.bulletin.split("\n")[0] || t("projects.page.noInstructions")}</p>
    </section>
    {/* Sources: its first row is the Saves here folder, then + Add (folder, app, upload, link) and its drop zone (MAIN-RULING :21524). */}
    <section aria-label={t("projects.page.sources")} className="mt-3">
      <SourcesSection group={group} folder={folder} onFilesCopied={() => setSourcesRevision(value => value + 1)} />
    </section>
    <ProjectMemoryCard group={group} onManage={() => onSettings("memory")} />
    <section aria-label={t("projects.page.files")}>
      {head(t("projects.page.files"))}
      {folder && <p className="mb-1.5 text-[12px] text-ink-secondary">{t("projects.page.everyBotWorksHere", { path: folder })}</p>}
      <FilesSection group={group} members={members} folder={folder} sourceRevision={sourcesRevision} />
    </section>
  </>;
}
