// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The 1.0.26 project page (owner-approved prototype PROJECTS-PROTOTYPE-1209):
// one header row, the chat, and one side panel with two tabs, Threads and
// Context. It replaces the strip, the Details modal, the Board / Overview /
// Activity tabs and the gear page; everything they held now lives in the
// panel or in the project settings dialog (ProjectSettingsDialog.tsx).
import { useOlderTasks } from "@/lib/use-ensure-task";
import { selectProjectMainTask } from "../../shared/project";
import { t } from "@/lib/project-words-pack";
import { allHeldTasks, findTask, taskCount } from "@/lib/task-window";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { newSendId } from "@/lib/send-id";
import type { WindowDragProps } from "@/hooks/use-window-drag";
import { api, fromAnswer, useStore, type Bot, type Group, type GroupTask } from "@/state/store";
import { CHAT_ERROR_CLEAR_MS } from "@/state/chat-error";
import type { ProjectRead, RoomRequest } from "@/lib/project-client";
import { projectClient } from "@/lib/use-project";
import { projectEvents } from "@/lib/project-events";
import { useProjectMemories } from "@/lib/project-memory-ui";
import { useProjectSearch } from "@/lib/project-search";
import { roomThreadWorking } from "@/lib/room-thread-work";
import { FilesSection, MemoryDropZone, SourcesSection } from "./ChannelDetailsPanel";
import { BotAvatar } from "./Avatar";
import { Folder, PanelRight, Search, Settings2 } from "lucide-react";
import { escapeCancels } from "@/lib/composer-enter";

export type ProjectPanelTab = "threads" | "context";
export type ProjectSettingsTab = "general" | "members" | "memory" | "usage" | "advanced";
export type ThreadStatus = "waiting" | "working" | "queued" | "idle" | "done";
const ORDER: ThreadStatus[] = ["waiting", "working", "queued", "idle", "done"];
// The top bar pills and icon buttons (UI-SIDEBAR-PILLS-1222 section B: .pb-pill, .pb-icon, .pb-status). The hover tint is the
// design's shared --ui-hover token (sidebarui owns the token block), falling back to the same raised tint until it lands.
const HOVER = "hover:bg-[var(--ui-hover,color-mix(in_srgb,var(--color-raised)_60%,transparent))] hover:text-ink";
const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
const PILL = `relative inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full border border-hairline/70 px-2.5 text-[12.5px] font-medium text-ink-secondary hover:border-hairline ${HOVER} ${FOCUS} before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-['']`;
/** A starter is a sentence: it keeps the wrapping chip it had before the top bar pills changed. */
const STARTER = "inline-flex min-h-8 items-center gap-1 rounded-full border border-hairline px-2.5 text-[12px] text-ink-secondary hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
/** 28px pills with a 40px tap target. */
const CHIP = `${PILL} gap-1.5`;
/** A 32px icon button with a 40px tap target; also used for the find button the page passes in as a tool (GroupView). */
export const PROJECT_ICON = `relative grid size-8 shrink-0 place-items-center rounded-lg text-ink-secondary before:absolute before:-inset-1 before:content-[''] ${HOVER} aria-pressed:bg-accent-soft aria-pressed:text-accent-text ${FOCUS}`;
const ICON = PROJECT_ICON;
/** The status pill: the word always shows; the tint and the drawn dot add to it, never replace it. Each tone sets its own dot
 *  fill and shape, so no two classes on one pill set the same property. */
const STATUS_TONE: Record<ThreadStatus | "paused", string> = {
  waiting: "border-transparent text-warning bg-warning-soft before:rounded-full before:bg-current",
  working: "border-transparent text-accent-text bg-accent-soft before:rounded-full before:bg-current before:animate-pulse motion-reduce:before:animate-none",
  queued: "border-transparent text-ink-secondary bg-raised before:rounded-full before:shadow-[inset_0_0_0_1.5px_currentColor]",
  idle: "text-ink-secondary border-hairline/70 before:rounded-full before:bg-ink-secondary before:opacity-60",
  done: "border-transparent text-success bg-success-soft before:rounded-full before:bg-current",
  paused: "border-transparent text-ink-secondary bg-raised before:rounded-[1px] before:bg-[linear-gradient(90deg,currentColor_0_2.5px,transparent_2.5px_4.5px,currentColor_4.5px)]",
};
const STATUS = "pointer-events-none inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[12.5px] font-semibold before:size-[7px] before:shrink-0 before:content-['']";
const SEP = <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-hairline/50 max-md:hidden @max-[640px]/pb:hidden" />;

const folderName = (path: string | null | undefined) => path ? path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path : null;
/** The project's one folder: where every bot works and saves ("Saves here"). New project keeps the picked folder as the
 *  project's first work root (server/project-new.ts createProjectRows), and a project turn writes there
 *  (server/writer-roots.ts), so it comes before the room's own folder. */
export const projectFolder = (group: Group, project: ProjectRead | null): string | null => project?.settings.workRoots?.[0]?.path ?? group.cwd ?? group.pinnedCwd ?? null;

/** Main is the project's first thread: where the owner talks to the project and the lead answers. */
export function mainThread(group: Group): GroupTask | null {
  return selectProjectMainTask(group) ?? null;
}

export function threadStatus(group: Group, task: GroupTask): ThreadStatus {
  if (task.projectStatus) return task.projectStatus;
  if (task.subtasks?.length || (group.threadId === task.threadId && roomThreadWorking(group))) return "working";
  return "idle";
}

/** The line under a thread: its status, or that the work handed to it did not finish (it stays in the Idle group). */
const threadLine = (group: Group, task: GroupTask): string => {
  const status = threadStatus(group, task);
  return status === "idle" && task.projectUnfinished ? t("calendar.status.problem") : t(`projects.page.status.${status}`);
};

export function projectStatus(group: Group, project: ProjectRead | null): ThreadStatus | "paused" {
  if ((project?.strip.needsYou ?? 0) > 0 || (group.tasks ?? []).some((task) => task.projectStatus === "waiting")) return "waiting";
  if (group.working || (group.tasks ?? []).some((task) => threadStatus(group, task) === "working")) return "working";
  if (project?.settings.runState === "paused") return "paused";
  return "idle";
}

export const leadOf = (group: Group, project: ProjectRead | null, members: Bot[]): Bot | null => {
  const id = project?.settings.leadBotId ?? (group.defaultResponder.kind === "member" ? group.defaultResponder.botId : null);
  return members.find((bot) => bot.id === id) ?? members[0] ?? null;
};
const shortName = (bot: Bot | null) => bot ? bot.name.replace(/\s*\(.*\)\s*$/, "") || bot.name : "";

export function ProjectHeader({ group, project, members, panelOpen, onSettings, onContext, onTogglePanel, start, tools, dragProps }: {
  group: Group; project: ProjectRead | null; members: Bot[]; panelOpen: boolean;
  onSettings: (tab: ProjectSettingsTab) => void; onContext: () => void; onTogglePanel: () => void;
  /** The phone drawer button, before the name; find and call, before the members. */
  start?: ReactNode; tools?: ReactNode; dragProps?: WindowDragProps;
}) {
  const status = projectStatus(group, project);
  const lead = leadOf(group, project, members);
  const folder = folderName(projectFolder(group, project));
  // The wrapper is the size container (design 4.2 .pb-wrap): the fold and the wrap read the chat column's own width, not the
  // viewport. 641-860px: the folder and team words fold. 640px or less: the tools take their own row. At any width a bar that
  // still does not fit (a phone task picker at 641-767px) wraps instead of clipping under #root's overflow: clip, and the
  // folder and team pills never grow past the bar: their words truncate (the full name stays in aria-label and title).
  return <div className="@container/pb min-w-0"><header {...dragProps} aria-label={t("projects.page.header")} className="flex min-h-[52px] min-w-0 flex-wrap items-center gap-2 gap-y-1.5 border-b border-hairline/40 px-3 pt-[env(safe-area-inset-top)] @max-[640px]/pb:pb-1.5">
    {start}
    <h1 className="min-w-[72px] shrink truncate text-[15px] font-[650] tracking-[-0.01em] text-ink">{group.name}</h1>
    {folder && <button type="button" data-pill="folder" className={`${CHIP} max-w-full`} aria-label={folder} title={t("projects.page.sourcesAndFiles")} onClick={onContext}><Folder size={14} className="shrink-0" aria-hidden="true" /><span className="max-w-40 min-w-0 truncate @min-[641px]/pb:@max-[860px]/pb:hidden">{folder}</span></button>}
    <span data-status={status} className={`${STATUS} ${STATUS_TONE[status]}`} aria-live="polite">{t(`projects.page.status.${status}`)}</span>
    <span className="flex-1 @max-[640px]/pb:h-0 @max-[640px]/pb:flex-[0_0_100%]" />
    <ProjectSearch group={group} onMemory={() => onSettings("memory")} onFile={onContext} />
    {tools}
    {lead && <>{SEP}<button type="button" className={`${PILL} max-w-full gap-[7px] pl-1 max-md:pl-2.5`} aria-label={t("projects.page.answers", { name: shortName(lead) })} title={members.map((bot) => bot.name).join(", ")} onClick={() => onSettings("members")}>
      <span className="flex shrink-0 max-md:hidden">{members.map((bot, index) => <span key={bot.id} data-pill-face="" className={`rounded-full shadow-[0_0_0_2px_var(--color-app)] ${index ? "-ml-[7px]" : ""}`}><BotAvatar bot={bot} size={20} /></span>)}</span>
      <b className="min-w-0 truncate font-semibold text-ink md:@min-[641px]/pb:@max-[860px]/pb:hidden">{t("projects.page.answers", { name: shortName(lead) })}</b>
    </button></>}
    <button type="button" className={ICON} aria-label={t("projects.page.settings")} title={t("projects.page.settings")} onClick={() => onSettings("general")}><Settings2 size={17} aria-hidden="true" /></button>
    <button type="button" className={ICON} aria-label={t("projects.page.togglePanel")} aria-pressed={panelOpen} title={t("projects.page.panel")} onClick={onTogglePanel}><PanelRight size={17} aria-hidden="true" /></button>
  </header>
    <ProjectCrumb group={group} lead={lead} onSettings={onSettings} />
  </div>;
}

/** The thin line under the header that says where you are (design 4.1, prototype crumb): on Main "Main · <lead>
 *  coordinates · N other threads", on a thread "← Main / <thread> · <status>"; it carries the ⋯ menu. */
function ProjectCrumb({ group, lead, onSettings }: { group: Group; lead: Bot | null; onSettings: (tab: ProjectSettingsTab) => void }) {
  const { dispatch } = useStore();
  const main = mainThread(group);
  const task = findTask(group, group.threadId) ?? null;
  const others = Math.max(0, taskCount(group) - 1);
  // "Moved to <project>" (prototype moveT toast), on this line for as long as an error banner shows
  const [moved, setMoved] = useState<string | null>(null);
  useEffect(() => {
    if (!moved) return;
    const timer = setTimeout(() => setMoved(null), CHAT_ERROR_CLEAR_MS);
    return () => clearTimeout(timer);
  }, [moved]);
  return <nav aria-label={t("projects.page.whereYouAre")} className="flex min-h-9 min-w-0 items-center gap-2 border-b border-hairline/40 px-3 text-[13px] text-ink-secondary">
    {!task || task === main ? <span className="min-w-0 truncate">{crumbParts(t(`projects.page.crumbMain${lead ? "" : "NoLead"}${others === 1 ? "One" : ""}`, { name: shortName(lead), count: others }))}</span>
      : <>
        <button type="button" className="shrink-0 text-accent hover:underline" onClick={() => main && dispatch({ type: "switchGroupTask", groupId: group.id, threadId: main.threadId })}>{t("projects.page.backToMain")}</button>
        <span aria-hidden="true">/</span>
        <b className="min-w-0 truncate font-semibold text-ink">{task.title}</b>
        <span className="shrink-0">· {threadLine(group, task)}</span>
      </>}
    <span className="flex-1" />
    {moved && <span role="status" className="shrink-0 truncate">{t("projects.page.movedTo", { name: moved })}</span>}
    <ThreadMenu key={group.threadId} group={group} onSettings={onSettings} onMoved={setMoved} />
  </nav>;
}

/** The Main crumb sentence drawn as the design's crumb (.pb-crumb): where you are in bold, then each fact after a dimmed
 *  dot. Every locale writes it with " · "; a sentence without one stays plain. */
function crumbParts(sentence: string): ReactNode {
  const [where, ...rest] = sentence.split(" · ");
  if (!rest.length) return sentence;
  return <><b className="font-semibold text-ink">{where}</b>{rest.map((part, index) => <span key={index}><i aria-hidden="true" className="not-italic opacity-50"> · </i>{part}</span>)}</>;
}

/** "Search this project": threads, their messages, the project's memories and file names, in one box (prototype searchPop). A file
 *  opens Context, where Files is. */
function ProjectSearch({ group, onMemory, onFile }: { group: Group; onMemory: () => void; onFile: () => void }) {
  const { dispatch } = useStore();
  const [query, setQuery] = useState("");
  const hits = useProjectSearch(group, query);
  const choose = (pick: () => void) => { setQuery(""); pick(); };
  const item = (key: string, label: string, sub: string, pick: () => void) => <button key={key} type="button" role="option" aria-selected={false} className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-raised" onClick={() => choose(pick)}>
    <span className="block truncate text-ink">{label}</span><small className="block truncate text-ink-secondary">{sub}</small>
  </button>;
  const open = (threadId: string) => () => dispatch({ type: "switchGroupTask", groupId: group.id, threadId });
  return <div className="relative flex h-8 min-w-[150px] shrink basis-60 items-center transition-[flex-basis] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] focus-within:basis-80 @min-[641px]/pb:@max-[860px]/pb:basis-[180px] @max-[640px]/pb:min-w-[120px] @max-[640px]/pb:flex-[1_1_140px] motion-reduce:transition-none">
    <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-[11px] text-ink-secondary" />
    <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (escapeCancels(event)) setQuery(""); }}
      aria-label={t("projects.page.search")} aria-expanded={hits !== null} aria-controls={`project-search-${group.id}`} placeholder={t("projects.page.search")} autoComplete="off"
      className="size-full rounded-full border border-hairline/55 bg-[var(--ui-field,color-mix(in_srgb,var(--color-raised)_55%,transparent))] pl-8 pr-3 text-[13px] text-ink outline-none placeholder:text-ink-secondary focus:border-accent-border focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-accent)_22%,transparent)]" />
    {hits && <div id={`project-search-${group.id}`} role="listbox" aria-label={t("projects.page.searchResults")} className="absolute right-0 top-full z-30 mt-1 max-h-80 w-80 overflow-y-auto rounded-xl border border-hairline bg-app p-1 shadow-lg">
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
function ThreadMenu({ group, onSettings, onMoved }: { group: Group; onSettings: (tab: ProjectSettingsTab) => void; onMoved: (name: string) => void }) {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const task = findTask(group, group.threadId) ?? null;
  const main = mainThread(group);
  const onMain = !task || task === main;
  // the projects the sidebar lists (Sidebar.tsx: a room with a purpose), this one left out; offered on a thread only, Main never moves
  const targets = state.groups.filter((room) => room.id !== group.id && room.channelProject && !room.dm && !room.hidden);
  const close = () => { setOpen(false); setName(null); setRefused(null); };
  const move = (to: Group) => {
    if (!task || moving) return;
    setMoving(true); setRefused(null);
    api(`/api/groups/${group.id}/tasks/${task.threadId}/move`, { method: "POST", body: JSON.stringify({ toGroupId: to.id }) })
      .then((result: { group?: Group; groups?: Group[] }) => {
        for (const source of result.groups ?? []) dispatch({ type: "groupPatched", origin: fromAnswer(source), group: source });
        if (result.group) dispatch({ type: "groupPatched", origin: fromAnswer(result.group), group: result.group });
        close(); onMoved(to.name);
        // as in the prototype the owner is back on Main (the server opens the newest thread left, store.ts moveGroupTask)
        if (main) dispatch({ type: "switchGroupTask", groupId: group.id, threadId: main.threadId });
      })
      .catch((error: unknown) => setRefused(error instanceof Error ? error.message : String(error)))
      .finally(() => setMoving(false));
  };
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close(); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const rename = () => {
    const title = name?.trim();
    if (task && title && title !== task.title) dispatch({ type: "renameGroupTask", groupId: group.id, threadId: task.threadId, title });
    close();
  };
  const item = (label: string, run: () => void) => <button type="button" role="menuitem" className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[13px] text-ink hover:bg-raised" onClick={run}>{label}</button>;
  return <div ref={box} className="relative shrink-0" onKeyDown={(event) => { if (escapeCancels(event)) close(); }}>
    <button type="button" className={ICON} aria-label={t("projects.page.threadMenu")} title={t("projects.page.threadMenu")} aria-haspopup="menu" aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>⋯</button>
    {open && <div role="menu" aria-label={t("projects.page.threadMenu")} className="absolute right-0 top-full z-30 mt-1 w-56 rounded-xl border border-hairline bg-app p-1 shadow-lg">
      {onMain ? <>
        {item(`＋ ${t("projects.page.newThread")}`, () => { close(); dispatch({ type: "newGroupTask", groupId: group.id }); })}
        {item(`⚙ ${t("projects.page.settings")}`, () => { close(); onSettings("general"); })}
      </> : name === null ? <>
        {item(`✎ ${t("projects.page.rename")}`, () => setName(task!.title))}
        {targets.map((to) => <button key={to.id} type="button" role="menuitem" disabled={moving} className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[13px] text-ink hover:bg-raised disabled:opacity-60" onClick={() => move(to)}>→ {t("projects.page.moveTo", { name: to.name })}</button>)}
        {refused && <p role="alert" className="px-2.5 py-1.5 text-[12px] text-danger">{refused}</p>}
      </> : <form onSubmit={(event) => { event.preventDefault(); rename(); }}>
          <input autoFocus value={name} onChange={(event) => setName(event.target.value)} aria-label={t("projects.page.threadName")}
            className="min-h-8 w-full rounded-lg border border-hairline bg-app px-2.5 text-[13px] text-ink" />
        </form>}
    </div>}
  </div>;
}

/** The first message of a project's Main: three starters made from what the project is for by a fixed local rule, no
 *  model call (design 4.2, D10e). A tap sends it as the owner's message; they go once the owner has said anything. */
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

export function ProjectSidePanel({ group, members, project, tab, onTab, onSettings }: {
  group: Group; members: Bot[]; project: ProjectRead | null; tab: ProjectPanelTab;
  onTab: (tab: ProjectPanelTab) => void; onSettings: (tab: ProjectSettingsTab) => void;
}) {
  // Threads | Context is one segmented control (UI-SIDEBAR-PILLS-1222 .rb-tabs): a sunk track, the selected tab raised on it
  const id = useId();
  const tabClass = (on: boolean) => `h-[34px] flex-1 rounded-lg text-[13px] transition-colors duration-[120ms] ${FOCUS} ${on ? "bg-raised font-semibold text-ink shadow-[var(--ui-tab-shadow,0_1px_2px_rgb(0_0_0/0.5))] [[data-skin=light]_&]:bg-card" : "font-medium text-ink-secondary hover:text-ink"}`;
  const tabButton = (value: ProjectPanelTab, label: string) => <button type="button" role="tab" id={`${id}-${value}`} aria-controls={`${id}-panel`} aria-selected={tab === value}
    className={tabClass(tab === value)} onClick={() => onTab(value)}>{label}</button>;
  return <aside aria-label={t("projects.page.panel")} className="flex w-80 min-w-0 shrink-0 flex-col border-l border-hairline/40 bg-panel max-md:hidden">
    <div role="tablist" aria-label={t("projects.page.panel")} className="mx-3 mb-2 mt-2.5 flex gap-0.5 rounded-[10px] bg-[var(--ui-segment,var(--color-inset))] p-[3px]">
      {tabButton("threads", t("projects.page.threads"))}
      {tabButton("context", t("projects.page.context"))}
    </div>
    <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      {tab === "threads" ? <ThreadsList group={group} members={members} project={project} /> : <ContextList group={group} members={members} project={project} onSettings={onSettings} />}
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
// and one line under it. The open thread is raised with the accent edge.
const ROW = `relative mb-0.5 flex min-h-12 w-full items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-left ${FOCUS}`;
const ROW_HOVER = "hover:bg-[var(--ui-hover,color-mix(in_srgb,var(--color-raised)_60%,transparent))]";
const ROW_CURRENT = "border-hairline/60 bg-raised after:absolute after:-left-px after:top-2.5 after:bottom-2.5 after:w-[3px] after:rounded-r-[3px] after:bg-accent after:content-['']";
const DOT: Record<ThreadStatus, string> = {
  waiting: "bg-warning shadow-[0_0_0_3px_var(--color-warning-soft)]",
  working: "bg-accent shadow-[0_0_0_3px_var(--color-accent-soft)]",
  queued: "shadow-[inset_0_0_0_1.5px_var(--color-ink-secondary)]",
  idle: "bg-ink-secondary",
  done: "bg-success",
};
const statusDot = (status: ThreadStatus) => <span data-status={status} className={`size-2 rounded-full ${DOT[status]}`} />;
const rowBody = (title: string, sub: string) => <span className="flex min-w-0 flex-1 flex-col gap-px">
  <span className="truncate text-[13.5px] font-semibold text-ink">{title}</span><small className="truncate text-[12px] text-ink-secondary">{sub}</small>
</span>;

function ThreadsList({ group, members, project }: { group: Group; members: Bot[]; project: ProjectRead | null }) {
  const { state, dispatch } = useStore();
  const main = mainThread(group);
  const lead = leadOf(group, project, members);
  const others = allHeldTasks(group).filter((task) => task.threadId !== main?.threadId);
  const waiting = useWaitingHandoffs(group.id);
  // After a restart only the newest threads are held: the rest are fetched here (UI-14).
  const older = useOlderTasks("group", group.id);
  const handoff = (request: RoomRequest) => {
    // a hand-off can go to a bot outside the project (the owner's ask to any bot): its name comes from every bot, not the members only
    const to = state.bots.find((bot) => bot.id === request.toBotId);
    return <div key={request.id} className={`${ROW} border-transparent`}>
      <span className="grid size-6 flex-none place-items-center">{statusDot("queued")}</span>
      {rowBody(to ? t("projects.act.handoff", { name: to.name }) : t("projects.act.handoffTeammate"), t("projects.page.status.queued"))}
    </div>;
  };
  const row = (task: GroupTask, title: string, sub: string, mark: ReactNode) => <button key={task.threadId} type="button" aria-current={group.threadId === task.threadId ? "true" : undefined}
    onClick={() => dispatch({ type: "switchGroupTask", groupId: group.id, threadId: task.threadId })}
    className={`${ROW} ${group.threadId === task.threadId ? ROW_CURRENT : `border-transparent ${ROW_HOVER}`}`}>
    <span className="grid size-6 flex-none place-items-center">{mark}</span>
    {rowBody(title, sub)}
  </button>;
  return <>
    {/* 1.0.26 P01bs (Sean :33223): several threads work at once for everyone, so New and every thread stay open while the room works */}
    <button type="button" className={`mb-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-hairline/90 text-[13px] font-semibold text-ink hover:border-solid ${ROW_HOVER} ${FOCUS}`}
      onClick={() => dispatch({ type: "newGroupTask", groupId: group.id })}><Plus size={15} aria-hidden className="text-accent-text" />{t("projects.page.newThread")}</button>
    {main && row(main, t("projects.page.main"), t("projects.page.mainSub", { name: shortName(lead) }),
      lead ? <span data-bot-avatar={lead.id} aria-hidden="true"><BotAvatar bot={lead} size={22} label="" /></span> : statusDot(threadStatus(group, main)))}
    {ORDER.map((status) => {
      const tasks = others.filter((task) => threadStatus(group, task) === status);
      const handoffs = status === "queued" ? waiting : [];
      if (!tasks.length && !handoffs.length) return null;
      return <section key={status} aria-label={t(`projects.page.status.${status}`)}>
        <h3 className="mb-0.5 mt-2.5 flex h-6 items-center gap-1.5 px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-secondary">{t(`projects.page.status.${status}`)}
          <span data-count={status === "waiting" ? "waiting" : "plain"} className={`h-4 rounded-full px-[5px] text-center text-[10px] leading-4 tabular-nums ${status === "waiting" ? "min-w-4 bg-warning-soft font-bold text-warning" : "min-w-[18px] bg-raised font-semibold text-ink-secondary"}`}>{tasks.length + handoffs.length}</span>
        </h3>
        {tasks.map((task) => row(task, task.title, threadLine(group, task), statusDot(status)))}
        {handoffs.map(handoff)}
      </section>;
    })}
    {older.hasMore && <button type="button" className={`mt-2.5 h-9 w-full rounded-lg text-[13px] text-accent-text ${ROW_HOVER} ${FOCUS}`} disabled={older.loading} onClick={older.loadMore}>{t("projects.common.showOlder")}</button>}
  </>;
}

function ContextList({ group, members, project, onSettings }: { group: Group; members: Bot[]; project: ProjectRead | null; onSettings: (tab: ProjectSettingsTab) => void }) {
  const memory = useProjectMemories(group.id);
  const [sourcesRevision, setSourcesRevision] = useState(0);
  const folder = projectFolder(group, project);
  const head = (label: string, action?: { label: string; run: () => void }) => <h3 className="mb-1.5 mt-3 flex items-center justify-between text-[12px] font-semibold text-ink">{label}
    {action && <button type="button" className="text-[12px] font-normal text-accent hover:underline" onClick={action.run}>{action.label}</button>}</h3>;
  const records = memory.records ?? [];
  return <>
    <section aria-label={t("projects.page.instructions")}>
      {head(t("projects.page.instructions"), { label: t("projects.page.edit"), run: () => onSettings("general") })}
      <p className="text-[13px] text-ink-secondary">{group.bulletin.split("\n")[0] || t("projects.page.noInstructions")}</p>
    </section>
    {/* Sources: its first row is the Saves here folder, then + Add (folder, app, upload, link) and its drop zone (MAIN-RULING :21524). */}
    <section aria-label={t("projects.page.sources")} className="mt-3">
      <SourcesSection group={group} folder={folder} onFilesCopied={() => setSourcesRevision(value => value + 1)} />
    </section>
    <section aria-label={t("projects.page.memory")}>
      <MemoryDropZone group={group} after={memory.reload}>
        {head(t("projects.page.memoryCount", { count: records.length }), { label: t("projects.page.manage"), run: () => onSettings("memory") })}
        {records.slice(0, 3).map((record) => <p key={record.id} className="mb-1 rounded-lg bg-raised px-2 py-1.5 text-[13px] text-ink">{record.text}</p>)}
        <button type="button" className="text-[12px] text-accent hover:underline" onClick={() => onSettings("memory")}>{t("projects.page.addMemory")}</button>
        {memory.error && <p role="alert" className="text-[12px] text-ink">{memory.error}</p>}
      </MemoryDropZone>
    </section>
    <section aria-label={t("projects.page.files")}>
      {head(t("projects.page.files"))}
      {folder && <p className="mb-1.5 text-[12px] text-ink-secondary">{t("projects.page.everyBotWorksHere", { path: folder })}</p>}
      <FilesSection group={group} members={members} folder={folder} sourceRevision={sourcesRevision} />
    </section>
  </>;
}
