import { Suspense } from "react";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
const ChatPickerSearch = retryableLazy(() => import("./ChatPickerSearch").then(module => ({ default: module.ChatPickerSearch })));
const SnoozeChoices = retryableLazy(() => import("./SnoozeChoices").then(module => ({ default: module.SnoozeChoices })));
import { useChatPreviews } from "@/lib/chat-previews";
import { Menu, MenuLine, MenuRow } from "./ui/Menu";
import { EmptyState } from "./ui/EmptyState";
import { Select } from "./ui/Field";
import { PANEL_OVER } from "./SidePanelHead";
import { sidePanelRoom, useSidePanelRoom } from "@/lib/side-panel-room";
import { useMediaQuery } from "@/lib/media-query";
import { createPortal } from "react-dom";
import { canHandleLayerEscape } from "@/lib/focus-trap";
import { chooseChatListMode, setChatListDocked, useChatListDock, WIDE_COLUMN_PX } from "@/lib/chat-list-mode";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { t } from "@/lib/i18n";
import { threadLinkLabel } from "../../shared/thread-link";
import { unreadTaskLabel } from "@/lib/project-presentation";
// Separate task contexts for an agent or a channel.
//
// One endless thread per bot means every job contaminates the next, and
// the only clean slate is a second bot. A task is a real boundary — its
// own transcript and its own provider session — so sensitive work, a
// long job and a quick question can sit side by side under one agent.
import { allHeldTasks, taskCount } from "@/lib/task-window";
import { useOlderTasks } from "@/lib/use-ensure-task";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Ellipsis, FolderPlus, ArrowUpDown, BellOff, Check, ChevronDown, ChevronRight, Clock, CornerDownRight, Download, Link2Off, Loader2, Maximize2, PanelRight, Pencil, Pin, Plus, Search, Trash2, X } from "lucide-react";
import { api, useStore, type Bot, type Group, type Task } from "@/state/store";
import { deletionConsequenceLines } from "@/lib/deletion-notes";
import { useDeletionCounts } from "@/lib/use-deletion-preview";
import type { RoutineRun } from "@/lib/routines";
import { cn } from "@/lib/cn";
import { COMPACT_BUBBLE_LAST } from "@/lib/compact-chip";
import { nextRename } from "@/lib/rename";
import { downloadConversation } from "@/lib/conversation-export";
import {
  TASK_FILTERS,
  TASK_SORTS,
  buildTaskListView,
  formatTaskMoment,
  formatTaskTokenLabel,
  formatRelativeTaskWhen,
  readableTaskTitle,
  searchTasks,
  taskSortTime,
  type RoutineRef,
  type TaskFilter,
  type TaskKind,
  type TaskListEntry,
  type TaskListSection,
  type TaskListView,
  type TaskSort,
} from "@/lib/task-list";
import { sidebarMarkLabel, taskWaitsOnYou } from "@/lib/sidebar-attention";
import { formatSnoozedUntil, threadIsQuiet } from "@/lib/thread-snooze";
import { changeThreadSnooze, useThreadAttention } from "@/lib/thread-attention";
import { useRelativeNow } from "@/lib/relative-now";
import { useDesktopSurface } from "@/lib/use-surface";
import { QuestionBadge } from "./ConversationSnooze";
import { startConversationPrefetch } from "@/lib/conversation-cache-host";
import { MESSAGE_PAGE_SIZE } from "@/lib/scrollback";
import { modShortcut } from "@/lib/mod-shortcut";
import { chatSnippet, chatTitle } from "@/lib/all-chats";
import { enterSaves, escapeCancels, imeComposing } from "@/lib/composer-enter";

/** Click-to-switch used to close this menu immediately, which unmounted the
 * row before a double-click (or right-click) could start a rename. Linger
 * just long enough for the second click to land; rename cancels the close. */
export const TASK_PICKER_DISMISS_MS = 500;
const HEADER_BUTTON = "lk-btn gap-1 px-1.5 text-[12.5px]";

export const TASK_RENAME_HINT = "Click to switch · double-click or right-click to rename";

/** The chat list's width (CHATS-FINDABILITY-DESIGN 2.1): a two-line row fits an ordinary title; the anchor maths reads the same number. */
export const CHAT_LIST_WIDTH = 420;

/** About two rows of the list (~46 px each): the least the list keeps before the whole pop-up scrolls instead. */
export const CHAT_LIST_MIN_ROWS_PX = 92;
/** The pop-up's fixed chrome above and below the list (heading, search and sort, filters, Export and its hint, New chat,
 * New chat in a folder), measured at 248 px; the live pop-up measures its own, this is the fallback before it can. */
export const CHAT_LIST_CHROME_PX = 248;

/** The space the pop-up has below the chip, in px, so its bottom stays on screen: a phone's two-row header puts the chip
 * low, and a phone keyboard (which the auto-focused search box raises) leaves even less. `tight` is true when that space
 * is under the chrome plus two rows (about 340 px): the list then keeps its two rows and the whole pop-up scrolls inside
 * the space instead, so every row and every footer button stays reachable above the keyboard. */
export function chatListMaxHeight(
  triggerBottom: number | undefined,
  viewportHeight: number,
  chrome: number = CHAT_LIST_CHROME_PX,
): { maxHeight: number; tight: boolean } | undefined {
  if (triggerBottom === undefined || !Number.isFinite(triggerBottom) || !Number.isFinite(viewportHeight)) return undefined;
  // mt-2 (8 px) above the menu, 8 px clear of the bottom edge; never shorter than two rows' worth.
  const maxHeight = Math.max(CHAT_LIST_MIN_ROWS_PX, Math.floor(viewportHeight - triggerBottom - 8 - 8));
  return { maxHeight, tight: maxHeight < chrome + CHAT_LIST_MIN_ROWS_PX };
}

/** The owner's conversations are "chats" here; a routine run and work from other bots stay "tasks" (design open question 1). */
export function chatNoun(kind: TaskKind): "chat" | "task" {
  return kind === "chat" ? "chat" : "task";
}

/** Mod+J (this list) and Mod+Shift+N (a new chat here), as the chat list reads a key press. */
export function chatListShortcut(event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "key" | "code">): "toggle" | "new" | null {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (!event.shiftKey && (key === "j" || event.code === "KeyJ")) return "toggle";
  if (event.shiftKey && (key === "n" || event.code === "KeyN")) return "new";
  return null;
}

/** Decide what a pointer event on a task row should do. The click that
 * accompanies a dblclick (detail >= 2) must not switch/close — that is
 * what used to eat the advertised rename. */
export function taskPickerPointerIntent(
  type: string,
  detail = 1,
): "select" | "rename" | "ignore" {
  if (type === "dblclick" || type === "contextmenu") return "rename";
  if (type === "click" && detail >= 2) return "ignore";
  if (type === "click") return "select";
  return "ignore";
}

/** Filter the task switcher. Prefix matches float first so a few letters
 * still find the right row in a long list; within a tier the caller's
 * order (newest first) is preserved. Matches the stored title and the
 * readable one ("From Kessler: …"). */
export function filterTasks<T extends { title: string }>(tasks: readonly T[], query: string): T[] {
  return searchTasks(tasks, query);
}

/** Pinned tasks first; inside each group the caller's order (newest first)
 * is kept, so unpinning puts a task straight back in its recency slot. */
export function orderPickerTasks<T extends { pinned?: boolean }>(tasks: readonly T[]): T[] {
  return [...tasks.filter((task) => task.pinned), ...tasks.filter((task) => !task.pinned)];
}

const TASK_SORT_KEY = "murage-task-sort";

/** The sort is a per-viewer convenience; storage can be missing or blocked
 * (private window, preview), and the list works the same without it. */
function readTaskSort(): TaskSort {
  try {
    return localStorage.getItem(TASK_SORT_KEY) === "created" ? "created" : "activity";
  } catch {
    return "activity";
  }
}

function writeTaskSort(sort: TaskSort) {
  try {
    localStorage.setItem(TASK_SORT_KEY, sort);
  } catch {
    // remembered next time storage is available; this session keeps it
  }
}

/** Which task threads are routine runs, keyed by thread, from the run
 * receipts the client already holds (newest first, so the newest run's
 * routine name wins). */
export function routineRunIndex<R extends Pick<RoutineRun, "threadId" | "routineId" | "routineName">>(
  runs: readonly R[],
  belongs: (run: R) => boolean,
  thread: (run: R) => string | undefined = (run) => run.threadId,
): Map<string, RoutineRef> {
  const index = new Map<string, RoutineRef>();
  for (const run of runs) {
    const threadId = thread(run);
    if (!threadId || index.has(threadId) || !belongs(run)) continue;
    index.set(threadId, { routineId: run.routineId, routineName: run.routineName });
  }
  return index;
}

const NO_ROUTINES = () => undefined;

/** Exactly what a sidebar row says when it is the one waiting on you. */
const TASK_WAITING_LABEL = sidebarMarkLabel({ kind: "waiting", count: 1 });

/** Waiting outranks every other ordering in this list, because the waiting
 * task is the one the owner opened the list to find. The sidebar row already
 * says the bot is waiting; the task that is waiting used to sit wherever its
 * timestamp put it — below the fold, labelled "Working", sometimes inside a
 * collapsed routine fold — so the two controls contradicted each other.
 *
 * This only REORDERS what the view already decided to show: a task the filter
 * or the search dropped stays dropped, and nothing new appears. A waiting run
 * is lifted out of its routine fold so a closed fold cannot hide it. */
export function hoistWaitingTasks<T extends { threadId: string }>(
  view: TaskListView<T>,
  waiting: (task: T) => boolean,
): TaskListView<T> {
  const lifted: TaskListEntry<T>[] = [];
  const kept: TaskListSection<T>[] = [];
  for (const section of view.sections) {
    const entries: TaskListEntry<T>[] = [];
    for (const entry of section.entries) {
      if (entry.type === "task") {
        (waiting(entry.task) ? lifted : entries).push(entry);
        continue;
      }
      const rest: T[] = [];
      for (const run of entry.runs) {
        if (waiting(run)) lifted.push({ type: "task", task: run, kind: "routine" });
        else rest.push(run);
      }
      // A fold stands for two or more runs; one survivor is its own row,
      // which is the same rule the view itself applies.
      if (rest.length === entry.runs.length) entries.push(entry);
      else if (rest.length === 1) entries.push({ type: "task", task: rest[0]!, kind: "routine" });
      else if (rest.length > 1) entries.push({ ...entry, runs: rest, latest: rest[0]! });
    }
    if (entries.length) kept.push({ ...section, entries });
  }
  if (!lifted.length) return view;
  const sections: TaskListSection<T>[] = [
    { key: "waiting", label: sidebarMarkLabel({ kind: "waiting", count: lifted.length }), entries: lifted },
    ...kept,
  ];
  const navigable: T[] = [];
  for (const section of sections) {
    for (const entry of section.entries) {
      if (entry.type === "task") navigable.push(entry.task);
      else navigable.push(...(entry.expanded ? entry.runs : [entry.latest]));
    }
  }
  return { sections, navigable };
}

type PickerTask = { unreadCount?: number } & Pick<Task, "threadId" | "title" | "createdAt" | "lastActivityAt" | "busy" | "unread" | "pinned" | "activity" | "link"> & {
  usage?: Task["usage"];
};

export function ConversationTaskPicker({
  threadId,
  tasks,
  busy,
  newHeld = busy,
  onNew,
  onNewInFolder,
  onSwitch,
  onRename,
  onDelete,
  onTogglePin,
  onRemoveLink,
  onContinue,
  routineOf = NO_ROUTINES,
  initialOpen = false,
  now,
  timeZone,
  locale,
  snoozes,
  untilActivity,
  questions,
  canSnooze = false,
  deleteScope,
  onPrefetch,
  older,
  total,
  heading,
  onExpand,
  onOpenHit,
  archived = false,
  shortcuts = false,
  dockable = false,
}: {
  /** May dock as the Wide column beside the chat (H45 item 7; src/lib/chat-list-mode.tsx). */
  dockable?: boolean;
  /** The list's title ("Chats with Ember"). */
  heading?: string;
  onOpenHit?: (hit: SearchHit) => void;
  archived?: boolean;
  /** Open All chats filtered to this bot or channel. */
  onExpand?: () => void;
  /** Answer Mod+J and Mod+Shift+N: the one list of the conversation on screen. */
  shortcuts?: boolean;
  /** Every task there is, when the list holds only a window of them. */
  total?: number;
  threadId: string;
  tasks: PickerTask[];
  /** Tasks past the ones held: shows the "Show older chats" row. */
  older?: { hasMore: boolean; loading: boolean; failed: boolean; onLoadMore: () => void };
  busy: boolean;
  /** Whether New waits too; defaults to busy. A channel never holds New (1.0.26 P01bs), only the open row's delete. */
  newHeld?: boolean;
  onNew: () => void;
  /** Start a task in a folder the person picks. Desktop bots only; absent elsewhere. */
  onNewInFolder?: () => void;
  onSwitch: (threadId: string) => void;
  onRename: (threadId: string, title: string) => void;
  onDelete: (threadId: string, nextThreadId?: string) => void;
  /** Bots only for now; a channel's task switcher has no pin. */
  onTogglePin?: (threadId: string, pinned: boolean) => void;
  /** Take the link off a conversation; absent where links are not offered. */
  onRemoveLink?: (threadId: string) => void;
  /** F2 S1: the owner's "Continue in a new chat"; absent off the owner's desktop and in channels. */
  onContinue?: (threadId: string) => void;
  /** which routine a task thread is a run of, if any */
  routineOf?: (threadId: string) => RoutineRef | undefined;
  /** Render with the menu open (static-markup tests). */
  initialOpen?: boolean;
  /** Clock overrides for tests; the device's clock, zone and language otherwise. */
  now?: number;
  timeZone?: string;
  locale?: string;
  /** Snoozed conversations: threadId to when each wakes. */
  snoozes?: ReadonlyMap<string, number>;
  /** The snoozed ones that wake at their next new activity. */
  untilActivity?: ReadonlySet<string>;
  /** Questions waiting on the owner, by threadId (Inbox questionThreads). */
  questions?: Readonly<Record<string, number>>;
  /** Snooze is a desktop action; elsewhere the marker shows and nothing more. */
  canSnooze?: boolean;
  /** Whose conversations these are, for the Delete confirmation's saved-file count. */
  deleteScope?: { botId?: string; groupId?: string };
  /** Start fetching a task's first page (pointer or focus resting on its
   * row); returns the cancel, run when the pointer or focus moves on. */
  onPrefetch?: (threadId: string) => () => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const dockState = useChatListDock();
  const wide = dockable && dockState.docked && dockState.slot !== null;
  const phone = useMediaQuery("(max-width: 519px)");
  const previewScope = { ...deleteScope, archived };
  const { rows: summaries, eligible: previewsEligible, partial: previewsPartial } = useChatPreviews(open || wide, previewScope,
    tasks.slice(0, 200).map(task => task.threadId).join(","),
    tasks.slice(0, 200).map(task => `${task.threadId}:${task.lastActivityAt ?? task.createdAt}`).join(","));
  const [snoozing, setSnoozing] = useState<string | null>(null);
  // Unsnooze runs from a row, and rows are not components, so its pending and failure live here.
  const [unsnoozing, setUnsnoozing] = useState<string | null>(null);
  const [unsnoozeFailed, setUnsnoozeFailed] = useState<string | null>(null);
  const unsnooze = (threadId: string) => {
    if (unsnoozing) return;
    setUnsnoozing(threadId); setUnsnoozeFailed(null);
    changeThreadSnooze(api, threadId, null).then(() => setUnsnoozing(null), () => { setUnsnoozing(null); setUnsnoozeFailed(threadId); });
  };
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [sort, setSort] = useState<TaskSort>(readTaskSort);
  // The fold holding the open task starts expanded, so the check mark is
  // on screen; the user can close it.
  const openFoldFor = (id: string) => routineOf(id)?.routineId;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(initialOpen ? [openFoldFor(threadId)].filter((x): x is string => Boolean(x)) : []));
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const [renaming, setRenaming] = useState<string | null>(null);
  // One prefetch at a time: resting on a row starts it, leaving cancels it.
  const prefetching = useRef<(() => void) | null>(null);
  const stopPrefetch = () => {
    prefetching.current?.();
    prefetching.current = null;
  };
  const startPrefetch = (target: string) => {
    stopPrefetch();
    if (onPrefetch && target !== threadId) prefetching.current = onPrefetch(target);
  };
  useEffect(() => stopPrefetch, []);
  const [draft, setDraft] = useState("");
  const { over, props } = useSidePanelRoom(WIDE_COLUMN_PX, wide);
  const [query, setQuery] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<{ error: boolean; text: string } | null>(null);
  const [menuOffset, setMenuOffset] = useState(0);
  const [menuMaxHeight, setMenuMaxHeight] = useState<number | undefined>(undefined);
  const [sheetBottom, setSheetBottom] = useState(0);
  const [menuTight, setMenuTight] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const exportPending = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishingRename = useRef(false);

  const current = tasks.find((t) => t.threadId === threadId);

  const clearDismiss = () => {
    if (dismissTimer.current) {
      clearTimeout(dismissTimer.current);
      dismissTimer.current = null;
    }
  };

  const closeMenu = () => {
    clearDismiss();
    setRenaming(null);
    // In Wide a pick, a hit or a new chat keeps the column; only closeWide closes it.
    if (wide) return;
    setQuery("");
    setOpen(false);
    trigger.current?.focus();
  };

  /** The transcript's own column (ChatView's chat-column, not its <main>, which also holds the workspace pane); a channel's
   * <main> is its transcript column. */
  const chatPane = () => ref.current?.closest<HTMLElement>('[data-testid="chat-column"]') ?? ref.current?.closest("main") ?? null;
  // Files can stay underneath when the list alone fits beside the chat.
  const paneFits = () => !sidePanelRoom(ref.current?.closest("main")?.getBoundingClientRect().width ?? 0, [WIDE_COLUMN_PX]);
  const closeWide = (mode?: "popup") => {
    if (mode) chooseChatListMode(mode);
    setChatListDocked(false);
    setRenaming(null);
    setQuery("");
    trigger.current?.focus();
  };
  const dock = () => {
    clearDismiss();
    setRenaming(null);
    setOpen(false);
    chooseChatListMode("wide");
    setChatListDocked(true);
  };

  const placeMenu = () => {
    const left = ref.current?.getBoundingClientRect().left ?? 0;
    setMenuOffset(Math.min(0, window.innerWidth - CHAT_LIST_WIDTH - 8 - left));
  };

  const openMenu = () => {
    if (dockable && dockState.mode === "wide" && dockState.slot && paneFits()) { dock(); return; }
    placeMenu();
    const fold = openFoldFor(threadId);
    if (fold) setExpanded((before) => (before.has(fold) ? before : new Set([...before, fold])));
    setOpen(true);
  };

  // The height cap follows the screen while the list is open: a rotation, a resize, a header relayout or a phone's
  // on-screen keyboard (which shrinks only the visual viewport) re-measures the space below the chip.
  useEffect(() => {
    if (!open) return;
    const measure = () => {
      placeMenu();
      const view = window.visualViewport;
      const bottom = view ? view.offsetTop + view.height : window.innerHeight;
      // the chrome is everything in the pop-up but the list (plus its 1 px borders), measured live
      const box = menu.current, rows = list.current;
      const chrome = box && rows ? box.scrollHeight - rows.offsetHeight + 2 : CHAT_LIST_CHROME_PX;
      const next = chatListMaxHeight(ref.current?.getBoundingClientRect().bottom, bottom, chrome);
      if (phone) setSheetBottom(window.innerHeight - bottom);
      setMenuMaxHeight(phone ? Math.floor((view?.height ?? window.innerHeight) * 0.78) : Math.min(next?.maxHeight ?? Infinity, Math.max(CHAT_LIST_MIN_ROWS_PX, bottom - 80)));
      setMenuTight(next?.tight ?? false);
    };
    // one measure per frame: the keyboard animation and pinch-zoom fire scroll and resize many times a frame
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    measure();
    // The chip also moves without the window: a bot list or a panel that opens, a bar that folds.
    const moved = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    for (const box of [ref.current, chatPane()]) if (box) moved?.observe(box);
    const view = window.visualViewport;
    window.addEventListener("resize", schedule);
    view?.addEventListener("resize", schedule);
    view?.addEventListener("scroll", schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      moved?.disconnect();
      window.removeEventListener("resize", schedule);
      view?.removeEventListener("resize", schedule);
      view?.removeEventListener("scroll", schedule);
    };
  }, [open, phone]);

  // Mod+J opens or closes this list (focus lands in its search box); Mod+Shift+N starts a new chat here. Checked against every
  // app shortcut (App.tsx, CommandPalette, keyboard-shortcuts.ts): Mod+N stays "new bot", Mod+K the palette.
  const shortcutState = useRef({ open, wide, newHeld, onNew, openMenu, closeMenu, closeWide });
  shortcutState.current = { open, wide, newHeld, onNew, openMenu, closeMenu, closeWide };
  useEffect(() => {
    if (!shortcuts) return;
    const onKey = (event: KeyboardEvent) => {
      const action = chatListShortcut(event);
      if (!action || event.defaultPrevented || event.isComposing || trigger.current?.closest("[inert]") || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [data-settings-covered]')) return;
      const current = shortcutState.current;
      event.preventDefault();
      if (action === "toggle") {
        if (current.wide) current.closeWide();
        else if (current.open) current.closeMenu();
        else current.openMenu();
      } else if (!current.newHeld) {
        current.onNew();
        if (current.open) current.closeMenu();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcuts]);

  const queueDismiss = () => {
    clearDismiss();
    dismissTimer.current = setTimeout(() => {
      dismissTimer.current = null;
      setRenaming(null);
      setOpen(false);
    }, TASK_PICKER_DISMISS_MS);
  };

  const startRename = (task: PickerTask) => {
    clearDismiss();
    finishingRename.current = false;
    setDraft(task.title);
    setRenaming(task.threadId);
  };

  useEffect(() => () => {
    if (dismissTimer.current) clearTimeout(dismissTimer.current);
  }, []);

  useEffect(() => {
    // The docked column keeps its rename and query; closeWide resets them.
    if (!open && wide) return;
    if (!open) {
      if (dismissTimer.current) {
        clearTimeout(dismissTimer.current);
        dismissTimer.current = null;
      }
      setRenaming(null);
      setQuery("");
      return;
    }
    const onDown = (e: MouseEvent) => {
      // SAFETY: a mousedown target inside a document is always a DOM Node
      if (!ref.current?.contains(e.target as Node)) {
        if (dismissTimer.current) {
          clearTimeout(dismissTimer.current);
          dismissTimer.current = null;
        }
        setRenaming(null);
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || imeComposing(e)) return;
      if (renaming) return;
      if (dismissTimer.current) {
        clearTimeout(dismissTimer.current);
        dismissTimer.current = null;
      }
      setRenaming(null);
      setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, renaming, wide]);

  const exportChat = async (id = threadId, title = current?.title) => {
    if (exportPending.current) return;
    clearDismiss();
    exportPending.current = true; setExporting(true); setExportResult(null);
    try {
      const filename = await downloadConversation(id, title ?? "Conversation");
      setExportResult({ error: false, text: `Download started: ${filename}` });
    } catch (error) {
      setExportResult({ error: true, text: error instanceof Error ? error.message : "Could not export this conversation. Try again." });
    } finally { exportPending.current = false; setExporting(false); }
  };

  const commitRename = (threadId: string, save: boolean) => {
    // Escape unmounts the input, which fires blur. Without this guard the
    // blur would save the draft the user just cancelled.
    if (finishingRename.current) return;
    finishingRename.current = true;
    const currentTitle = tasks.find((task) => task.threadId === threadId)?.title ?? "";
    const title = save ? nextRename(currentTitle, draft) : null;
    setRenaming(null);
    if (title) onRename(threadId, title);
  };

  // the picker button stays as-is — a token count next to a truncated title
  // and count would crowd it; the open task's tally rides the hover title
  const currentTokens = formatTaskTokenLabel(current?.usage ? { ...current.usage, costUsd: null } : undefined, locale);
  const chatTotal = total ?? tasks.length;
  const chatCount = t(chatTotal === 1 ? "chatHeader.chatCountOne" : "chatHeader.chatCount", { n: chatTotal });
  const switchTitle = currentTokens ? `${chatCount} · ${currentTokens.detail}` : `${chatCount}${shortcuts ? ` (${modShortcut("J")})` : ""}`;
  const looking = query.trim();
  const clock = { timeZone, locale };
  // One shared 30-second clock keeps "5 min ago" honest (lib/relative-now).
  const relativeNow = useRelativeNow();
  const nowAt = now ?? relativeNow;
  // A snoozed conversation's unread is held back here exactly as in the
  // sidebar: no Unread label, not under the Unread filter, not counted in a
  // routine fold. A question or an approval in it ends that at once.
  const quiet = (task: PickerTask) =>
    threadIsQuiet(task.threadId, { snoozes: snoozes ?? new Map(), questions: questions ?? {}, now: nowAt, waiting: taskWaitsOnYou(task) });
  const listed = useMemo(
    () => tasks.map((task) => (task.unread && quiet(task) ? { ...task, unread: false, unreadCount: 0 } : task)),
    [tasks, snoozes, questions, nowAt],
  );
  const view = useMemo(
    () => hoistWaitingTasks(
      buildTaskListView(listed, { query, filter, sort, now: nowAt, activeId: threadId, routineOf, expanded, timeZone, locale }),
      taskWaitsOnYou,
    ),
    [listed, query, filter, sort, nowAt, threadId, routineOf, expanded, timeZone, locale],
  );

  const chooseSort = (next: TaskSort) => {
    setSort(next);
    writeTaskSort(next);
  };

  const toggleFold = (id: string, open?: boolean) => {
    clearDismiss();
    setExpanded((before) => {
      const next = new Set(before);
      if (open ?? !next.has(id)) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  /** Arrow keys walk every row, across group headers and into open folds;
   * Home/End jump; Up from the first row returns to search. */
  const navigate = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    const items = [...(list.current?.querySelectorAll<HTMLElement>("[data-task-nav]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const focus = (index: number) => {
      e.preventDefault();
      items[Math.max(0, Math.min(items.length - 1, index))]?.focus();
    };
    if (e.key === "ArrowDown") focus(at + 1);
    else if (e.key === "ArrowUp") {
      if (at <= 0) {
        e.preventDefault();
        search.current?.focus();
      } else focus(at - 1);
    } else if (e.key === "Home") focus(0);
    else if (e.key === "End") focus(items.length - 1);
    else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      const target = document.activeElement as HTMLElement | null;
      const fold = target?.dataset.fold;
      if (fold) {
        e.preventDefault();
        toggleFold(fold, e.key === "ArrowRight");
        return;
      }
      const parent = target?.dataset.inFold;
      if (parent && e.key === "ArrowLeft") {
        e.preventDefault();
        list.current?.querySelector<HTMLElement>(`[data-fold="${CSS.escape(parent)}"]`)?.focus();
      }
    }
  };

  const routineBadge = t("ux.face-g4.routine");
  const renderTask = (task: PickerTask, kind: TaskKind, inFold?: string) => {
    const active = task.threadId === threadId;
    const readable = readableTaskTitle(task.title);
    const name = chatTitle(task.title, kind !== "chat");
    const at = taskSortTime(task, sort);
    const moment = [
      task.lastActivityAt !== undefined ? `Last message ${formatTaskMoment(task.lastActivityAt, clock)}` : null,
      `Created ${formatTaskMoment(task.createdAt, clock)}`,
    ].filter(Boolean).join(" · ");
    const badge = readable.via === "delegation" ? "Delegated" : readable.via === "message" ? "Message" : !inFold && kind === "routine" ? routineBadge : null;
    // A waiting task is also busy, so without this the row that is blocked on
    // the owner reads "Working" — the exact contradiction that sent him
    // scrolling a transcript looking for the approval.
    const waiting = taskWaitsOnYou(task);
    const status = [
      task.busy && !waiting ? "Working" : null,
      unreadTaskLabel(task) || null,
    ].filter(Boolean).map((part) => ` · ${part}`).join("");
    const tokens = formatTaskTokenLabel(task.usage ? { ...task.usage, costUsd: null } : undefined, locale);
    const questionCount = questions?.[task.threadId] ?? 0;
    const snoozedUntil = quiet(task) ? snoozes?.get(task.threadId) : undefined;
    const waitsForNews = untilActivity?.has(task.threadId) === true;
    const snoozedText = snoozedUntil !== undefined ? formatSnoozedUntil(snoozedUntil, nowAt, clock, waitsForNews) : null;
    // Something owed in it: it cannot be snoozed, the server refuses too.
    const owed = waiting || questionCount > 0;
    return (
      <div key={task.threadId}>
      <div
        className={cn(
          "group relative flex min-h-12 items-center gap-2 rounded-[10px] py-1 pr-2.5 max-[520px]:min-h-14 [&>.lk-menu]:w-[232px] [&>.lk-menu]:min-w-0",
          inFold ? "pl-6" : "pl-2.5",
          // Amber is spent on one meaning here too: this row is waiting on you.
          waiting ? "bg-warning/10 hover:bg-warning/15" : active ? "bg-(--sel) [box-shadow:inset_0_0_0_1px_var(--sel-line)]" : "hover:bg-(--tile)",
        )}
      >
        {renaming === task.threadId ? (
          <input dir="auto"
            autoFocus
            value={draft}
            maxLength={80}
            aria-label={`Rename ${chatNoun(kind)}`}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onBlur={() => commitRename(task.threadId, true)}
            onKeyDown={(e) => {
              if (enterSaves(e)) {
                e.preventDefault();
                e.stopPropagation();
                commitRename(task.threadId, true);
              }
              if (escapeCancels(e)) {
                e.preventDefault();
                e.stopPropagation();
                commitRename(task.threadId, false);
              }
            }}
            className="min-w-0 flex-1 rounded bg-inset px-1.5 py-0.5 text-[13px] text-ink focus:outline-none"
          />
        ) : (
          <button
            type="button"
            data-task-nav=""
            data-in-fold={inFold}
            aria-current={active ? "true" : undefined}
            onPointerEnter={() => startPrefetch(task.threadId)}
            onPointerLeave={stopPrefetch}
            onFocus={() => startPrefetch(task.threadId)}
            onBlur={stopPrefetch}
            onClick={(e) => {
              if (taskPickerPointerIntent("click", e.detail) !== "select") return;
              if (!active) onSwitch(task.threadId);
              queueDismiss();
            }}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              startRename(task);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              startRename(task);
            }}
            className="min-w-0 flex-1 rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            title={TASK_RENAME_HINT}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {/* decoration: the row's accessible name carries the words */}
              {waiting && <span data-task-mark="waiting" aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />}
              <div className="truncate text-[13.5px] font-medium text-ink">{name}</div>
              <QuestionBadge count={questionCount} />
            </div>
            <div className="flex min-w-0 items-center gap-1 text-[12.5px] text-ink-secondary">
              {badge && (
                <span className="shrink-0 rounded border border-hairline/60 px-1 text-[10px] leading-[14px]">{badge}</span>
              )}
              {(summaries[task.threadId]?.snippet || !previewsEligible) && <span dir="auto" className="min-w-0 flex-1 truncate">{previewsEligible ? chatSnippet(summaries[task.threadId]!) : t("chats.previews.checking")}</span>}
              <span className="min-w-0 truncate">
                <time dateTime={new Date(at).toISOString()} title={moment}>{formatRelativeTaskWhen(at, nowAt, clock)}</time>
                {waiting && <span className="font-medium text-warning">{` · ${TASK_WAITING_LABEL}`}</span>}
                {status}
                {snoozedText && <span data-task-snoozed="" title={snoozedText}>{` · ${snoozedText}`}</span>}
                {tokens && <span title={tokens.detail}>{` · ${tokens.label}`}</span>}
              </span>
            </div>
          </button>
        )}
        {task.link && renaming !== task.threadId && (
          <a
            href={task.link}
            target="_blank"
            rel="noreferrer"
            dir="ltr"
            title={task.link}
            aria-label={t("task.openLink", { link: threadLinkLabel(task.link) ?? task.link })}
            className="max-w-24 shrink-0 truncate rounded px-1 font-mono text-[11px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus [unicode-bidi:isolate]"
          >
            {threadLinkLabel(task.link) ?? t("task.link")}
          </a>
        )}
        {task.pinned && <Pin size={14} aria-hidden="true" />}
        {renaming !== task.threadId && <Menu label={t("ux.face-g4.actions", { name })} trigger={props => (
          <span className="relative grid size-8 shrink-0 place-items-center pointer-coarse:size-11 max-[520px]:size-11">
            {!props["aria-expanded"] && <span className="group-hover:invisible group-focus-within:invisible [@media(hover:none)]:hidden">
              {active ? <Check size={15} aria-hidden /> : unreadTaskLabel(task) && <span className="block size-2 rounded-full bg-accent" />}
            </span>}
            <button type="button" {...props} aria-label={t("ux.face-g4.actions", { name })} title={t("ux.face-g4.actions", { name })}
              className="lk-btn absolute inset-0 h-full w-full opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100" data-kind="quiet" data-icon-only="">
              <Ellipsis size={16} aria-hidden />
            </button>
          </span>
        )}>
          <MenuRow icon={Pencil} label={t("ux.face-g4.rename")} aria-label={`Rename ${name}`} onSelect={() => startRename(task)} />
          {onContinue && <MenuRow icon={CornerDownRight} label={t("ux.face-g4.continue")} aria-label={`Continue ${name} in a new chat`}
            onSelect={() => { clearDismiss(); onContinue(task.threadId); }} />}
          {onTogglePin && <MenuRow icon={Pin} label={t(task.pinned ? "ux.face-g4.unpin" : "ux.face-g4.pin")} checked={!!task.pinned}
            onSelect={() => { clearDismiss(); onTogglePin(task.threadId, !task.pinned); }} />}
          {task.link && onRemoveLink && <MenuRow icon={Link2Off} label={t("task.removeLink")} onSelect={() => { clearDismiss(); onRemoveLink(task.threadId); }} />}
          {canSnooze && (snoozedUntil !== undefined ?
            <MenuRow icon={unsnoozing === task.threadId ? Loader2 : BellOff} label={t("ux.face-g4.unsnooze")} aria-label={`Unsnooze ${name}`} aria-busy={unsnoozing === task.threadId} off={unsnoozing !== null}
              onSelect={() => { clearDismiss(); unsnooze(task.threadId); }} /> :
            !owed && <MenuRow icon={Clock} label={t("ux.face-g4.snooze")} aria-label={`Snooze ${name}`}
              onSelect={() => { clearDismiss(); setSnoozing(before => before === task.threadId ? null : task.threadId); }} />)}
          <MenuRow icon={Download} label={t("ux.face-g4.export")} off={exporting} onSelect={() => void exportChat(task.threadId, name)} />
          <MenuLine />
          <MenuRow icon={Trash2} danger label={t("ux.face-g4.delete")} aria-label={`Delete ${chatNoun(kind)}`} off={Boolean(task.busy) || (busy && active)}
            onSelect={() => { clearDismiss(); setConfirmingDelete(before => before === task.threadId ? null : task.threadId); }} />
        </Menu>}
      </div>
      {confirmingDelete === task.threadId && (
        <ConfirmTaskDelete
          name={name}
          preview={{ ...deleteScope, threadId: task.threadId }}
          onCancel={() => setConfirmingDelete(null)}
          onConfirm={() => {
            setConfirmingDelete(null);
            const at = view.navigable.findIndex(row => row.threadId === task.threadId);
            const next = view.navigable[at + 1] ?? view.navigable[at - 1];
            onDelete(task.threadId, next?.threadId);
          }}
        />
      )}
      {unsnoozeFailed === task.threadId && (
        <p role="alert" className="px-2 py-1 text-[12px] text-danger" data-testid="unsnooze-failed">
          Could not unsnooze this {chatNoun(kind)}. <button type="button" className="underline hover:no-underline" onClick={() => unsnooze(task.threadId)}>Try again</button>
        </p>
      )}
      {canSnooze && snoozing === task.threadId && (
        <div className="border-y border-hairline/40 bg-inset/40 px-1 py-1">
          <LazyBoundary inline onRetry={SnoozeChoices.retry}><Suspense fallback={<Loader2 role="status" className="animate-spin" />}>
            <SnoozeChoices.Component threadId={task.threadId} name={name} until={snoozedUntil} untilActivity={waitsForNews} blocked={owed} now={nowAt} clock={clock}
              onDone={() => setSnoozing(null)} />
          </Suspense></LazyBoundary>
        </div>
      )}
      </div>
    );
  };

  const placePanel = (panel: ReactNode) => (wide ? createPortal(panel, dockState.slot!) : panel);
  /** Escape inside the column closes it (mode stays wide); inner owners (rename, a search query) take it first, and a
   * layer or modal on top keeps it (Wide is not a layer). */
  const onWideKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || renaming) return;
    if (!canHandleLayerEscape(null, event.nativeEvent)) return;
    event.preventDefault();
    closeWide();
  };

  const folder = () => { onNewInFolder?.(); closeMenu(); };
  return (
    <div className="relative" ref={ref}>
      <button
        ref={trigger}
        type="button"
        aria-label="Chat list"
        onClick={() => {
          if (wide) closeWide();
          else if (open) closeMenu();
          else openMenu();
        }}
        title={switchTitle}
        className={cn(
          // `w-full`: a button is shrink-to-fit, so on the chat header's
          // labelled second row it must follow its root down to the floor
          // the header sets, truncating the title, rather than run past it.
          "flex h-8 w-full min-w-[72px] min-[520px]:chip-fold:min-w-0 max-w-[220px] max-[520px]:min-w-11 items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-medium text-ink transition-[background-color] duration-[120ms] [box-shadow:inset_0_0_0_1px_var(--lk-line)] hover:bg-(--tile) motion-reduce:transition-none in-data-[chat-header-short]:max-w-[118px] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
          (open || wide) && "bg-(--sel) [box-shadow:inset_0_0_0_1px_var(--sel-line)] hover:bg-(--sel)",
          COMPACT_BUBBLE_LAST,
        )}
      >
        <span className="truncate chip-fold:hidden">{current ? chatTitle(current.title, Boolean(routineOf(current.threadId))) : "Chat"}</span>
        {/* folded (a phone): just the count in the bubble; everywhere else the count is the tooltip's */}
        <span className="hidden shrink-0 tabular-nums chip-fold:inline">{total ?? tasks.length}</span>
        <ChevronDown size={14} className="shrink-0 text-ink-secondary chip-fold:hidden" />
      </button>

      {(open || wide) && placePanel(
        <div ref={menu} {...props} data-chat-list-menu={wide ? undefined : ""} data-chat-list-column={wide ? "" : undefined}
          role={wide ? "complementary" : undefined} aria-label={wide ? (heading ?? "Chats") : undefined}
          onKeyDown={wide ? onWideKey : undefined}
          style={wide ? { width: WIDE_COLUMN_PX } : phone ? { bottom: sheetBottom, height: menuMaxHeight } : { transform: `translateX(${menuOffset}px)`, maxHeight: menuMaxHeight }}
          className={wide ? cn("flex h-full shrink-0 flex-col overflow-x-hidden border-r border-(--lk-line) bg-panel p-1.5", over && PANEL_OVER)
            : cn("lk-menu z-40 flex flex-col rounded-2xl", phone ? "fixed inset-x-0 bottom-0 h-[78dvh] w-full max-w-none rounded-b-none" : "absolute left-0 top-full mt-2 w-[420px] max-w-[calc(100vw-16px)]", menuTight ? "overflow-y-auto overscroll-contain" : "overflow-hidden")}>
          {(heading || onExpand || wide || phone) && (
            <div className={cn("flex shrink-0 items-center gap-1 px-2", wide ? "min-h-14 flex-wrap" : "min-h-12")}>
              <div className="min-w-0 flex-1 truncate text-[14.5px] font-semibold text-ink max-[520px]:text-base">
                {heading ?? "Chats"}
                <span className="ml-1.5 font-normal tabular-nums text-ink-secondary">{total ?? tasks.length}</span>
              </div>
              {phone ? <>
                <Menu label={t("ux.face-g4.actions", { name: heading ?? "Chats" })} align="end" trigger={props =>
                  <button type="button" {...props} className="lk-btn" data-icon-only="" data-kind="quiet" title={t("chatHeader.more")} aria-label={t("chatHeader.more")}><Ellipsis size={16} /></button>}>
                  {onExpand && <MenuRow icon={Maximize2} label={t("ux.face-g4.all")} onSelect={() => { closeMenu(); onExpand(); }} />}
                  {onNewInFolder && <MenuRow icon={FolderPlus} label={t("ux.face-g4.folder")} off={newHeld} onSelect={folder} />}
                  <MenuRow icon={Download} label={t("ux.face-g4.exportCurrent")} detail={t("ux.face-g4.exportHelp")} off={exporting} onSelect={() => void exportChat()} />
                </Menu>
                <button type="button" data-kind="quiet" data-icon-only="" className="lk-btn" onClick={closeMenu} title={t("allChats.close")} aria-label={t("allChats.close")}><X size={16} /></button>
              </> : <>
                {onExpand && <button type="button" data-kind="quiet" onClick={() => { if (wide) closeWide(); else closeMenu(); onExpand(); }} aria-label="Expand to All chats"
                  title={`All chats, filtered here (${modShortcut("K", { shift: true })} for every chat)`} className={HEADER_BUTTON}>
                  <Maximize2 size={14} aria-hidden /> {t("ux.face-g4.all")}
                </button>}
                {wide ? <button type="button" data-kind="quiet" onClick={() => closeWide("popup")} aria-label="Close the docked list (back to the pop-up)" className={HEADER_BUTTON}>
                  <PanelRight size={14} aria-hidden /> {t("ux.face-g4.undock")}
                </button> : dockable && dockState.slot && open && paneFits() && (
                  <button type="button" data-kind="quiet" onClick={dock} aria-label="Dock the chat list beside the chat" className={HEADER_BUTTON}>
                    <PanelRight size={14} aria-hidden /> {t("ux.face-g4.dock")}
                  </button>
                )}
              </>}
            </div>
          )}
          <div className="flex shrink-0 items-center gap-2 px-2 pb-1.5 pt-1.5">
            <label className="lk-field h-8 flex-1 max-[520px]:h-11">
              <Search aria-hidden="true" className="lk-ico" />
              <input dir="auto" aria-label={t("ux.face-g4.search")}
                ref={search}
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (escapeCancels(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (looking) setQuery("");
                    else if (wide) closeWide();
                    else closeMenu();
                    return;
                  }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    list.current?.querySelector<HTMLElement>("[data-task-nav]")?.focus();
                    return;
                  }
                  if (enterSaves(e)) {
                    e.preventDefault();
                    const first = view.navigable[0];
                    if (!first) return;
                    if (first.threadId !== threadId) onSwitch(first.threadId);
                    closeMenu();
                  }
                }}
                placeholder={t("ux.face-g4.search")}
              />
            </label>
            <Select icon={ArrowUpDown} className="h-8 max-w-[44%] max-[520px]:h-11" label={t("ux.face-g4.sort")}
                value={sort}
                onChange={(e) => chooseSort(e.target.value === "created" ? "created" : "activity")}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {TASK_SORTS.map((option) => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
            </Select>
          </div>
          <div className="shrink-0 px-2 pb-1.5">
            <div role="group" aria-label="Filter chats" className="flex flex-wrap gap-1">
              {TASK_FILTERS.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={filter === chip.id && !looking}
                  title={looking ? "Search looks at the chats shown here; choosing a filter clears it" : undefined}
                  onClick={() => {
                    clearDismiss();
                    setFilter(chip.id);
                    setQuery("");
                  }}
                  className="lk-chip px-2 text-[12.5px]"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
          <div
            ref={list}
            onKeyDown={navigate}
            className={cn("max-h-[min(60vh,640px)] overflow-y-auto overflow-x-hidden", wide || phone ? "min-h-0 max-h-none flex-1" : menuTight ? "min-h-[92px] shrink-0" : "min-h-0")}
            role="group"
            aria-label={looking ? `${view.navigable.length} matching ${view.navigable.length === 1 ? "chat" : "chats"}` : "Chats"}
          >
            {query.trim().length >= 3 && onOpenHit && (deleteScope?.botId || deleteScope?.groupId) &&
              <LazyBoundary inline onRetry={ChatPickerSearch.retry}><Suspense fallback={<p role="status">Searching messages…</p>}><ChatPickerSearch.Component query={query} scope={previewScope} onOpen={hit => { closeMenu(); onOpenHit(hit); }} /></Suspense></LazyBoundary>}
            {previewsPartial && <p role="status" className="px-3 py-2 text-[12px] text-ink-secondary">{t("chats.previews.partial")}</p>}
            {view.sections.length === 0 ? (
              <EmptyState icon={Search} title={t("ux.face-g4.empty")} text={looking ? `Nothing matches “${looking}”` : undefined} />
            ) : view.sections.map((section) => {
              const headerId = `${baseId}-${section.key}`;
              return (
                <div key={section.key} role="group" aria-labelledby={headerId}>
                  <div
                    id={headerId}
                    className="sticky top-0 z-10 bg-panel px-3 pb-1 pt-2 text-[12px] font-semibold text-ink-secondary"
                  >{section.label}</div>
                  {section.entries.map((entry) => {
                    if (entry.type === "task") return renderTask(entry.task, entry.kind);
                    const runsId = `${baseId}-runs-${entry.id}`;
                    const holdsActive = entry.runs.some((run) => run.threadId === threadId);
                    const working = entry.runs.some((run) => run.busy);
                    const unread = entry.runs.filter((run) => run.unread).length;
                    const at = taskSortTime(entry.latest, sort);
                    const summary = [
                      formatRelativeTaskWhen(at, nowAt, clock),
                      working ? "Working" : null,
                      unread === 1 ? "Unread" : unread > 1 ? `${unread} unread` : null,
                    ].filter(Boolean).join(" · ");
                    return (
                      <div key={`fold-${entry.id}`}>
                        <div className={cn("flex min-h-12 items-center gap-2 rounded-[10px] px-2.5 py-1 max-[520px]:min-h-14", holdsActive && !entry.expanded ? "bg-(--sel)" : "hover:bg-(--tile)")}>
                          {holdsActive && !entry.expanded
                            ? <Check size={13} className="shrink-0 text-accent" />
                            : <ChevronRight size={13} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-transform", entry.expanded && "rotate-90")} />}
                          <button
                            type="button"
                            data-task-nav=""
                            data-fold={entry.id}
                            aria-expanded={entry.expanded}
                            aria-controls={entry.expanded ? runsId : undefined}
                            onClick={() => toggleFold(entry.id)}
                            className="min-w-0 flex-1 rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            title={t(entry.expanded ? "ux.face-g4.hideRuns" : "ux.face-g4.runs")}
                          >
                            <div className="truncate text-[13px] text-ink">{`${entry.name} · ${entry.runs.length} runs`}</div>
                            <div className="flex min-w-0 items-center gap-1 text-[11px] text-ink-secondary">
                              <span className="shrink-0 rounded border border-hairline/60 px-1 text-[10px] leading-[14px]">{routineBadge}</span>
                              <span className="min-w-0 truncate">
                                <time dateTime={new Date(at).toISOString()} title={`Latest run ${formatTaskMoment(at, clock)}`}>{summary}</time>
                              </span>
                            </div>
                          </button>
                          <button type="button" className="min-h-8 text-[12.5px] underline underline-offset-4" onClick={() => toggleFold(entry.id)}>
                            {t(entry.expanded ? "ux.face-g4.hideRuns" : "ux.face-g4.runs")}
                          </button>
                        </div>
                        {entry.expanded && (
                          <div id={runsId} role="group" aria-label={`${entry.name} runs`}>
                            {entry.runs.map((run) => renderTask(run, "routine", entry.id))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {older?.hasMore && (
              <div className="border-t border-hairline/40 px-2 py-1.5">
                <button
                  type="button"
                  data-task-nav=""
                  data-show-older=""
                  disabled={older.loading}
                  onClick={() => { clearDismiss(); older.onLoadMore(); }}
                  className="w-full rounded px-2 py-1.5 text-left text-[13px] text-ink hover:bg-raised/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-60"
                >
                  {older.loading ? "Loading older chats…" : t("ux.face-g4.older")}
                </button>
                {older.failed && !older.loading && <p role="alert" className="px-2 pt-1 text-[12px] text-danger">Could not load older chats. Try again.</p>}
              </div>
            )}
          </div>
          <div className="mt-1 shrink-0 border-t border-(--lk-line-soft) pt-1">
            <button type="button" onClick={() => { onNew(); closeMenu(); }} disabled={newHeld}
              className={phone ? "lk-btn w-full" : "lk-menu-row"} data-kind={phone ? "primary" : undefined}>
              <Plus size={16} aria-hidden /> {t("ux.face-g4.new")}
              {!phone && shortcuts && <kbd className="lk-meta ml-auto">{modShortcut("N", { shift: true })}</kbd>}
            </button>
            {!phone && onNewInFolder && <button type="button" className="lk-menu-row" disabled={newHeld} onClick={folder}>
              <FolderPlus size={16} aria-hidden /> {t("ux.face-g4.folder")}
            </button>}
            {!phone && <button type="button" className="lk-menu-row" data-two="" onClick={() => void exportChat()} disabled={exporting}>
              <Download size={16} aria-hidden />
              <span className="lk-pick-main">
                <span className="lk-menu-label">{exporting ? "Exporting conversation…" : t("ux.face-g4.exportCurrent")}</span>
                <span className="lk-pick-meta">{t("ux.face-g4.exportHelp")}</span>
              </span>
            </button>}
            {exportResult && <p role={exportResult.error ? "alert" : "status"} className={cn("break-words px-3 pb-2 text-[12px]", exportResult.error ? "text-danger" : "text-ink-secondary")}>{exportResult.text}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

const LAST_TASK_FOLDER_KEY = "murage.newTaskFolder.";

/** Ask for a folder (starting at the one used last for this bot, else the
 * bot's own) and open a new task there. Cancelling the picker does nothing. */
async function newTaskInFolder(bot: Bot, dispatch: (action: { type: "newTask"; botId: string; cwd?: string }) => void): Promise<void> {
  let last: string | undefined;
  try { last = window.localStorage.getItem(LAST_TASK_FOLDER_KEY + bot.id) ?? undefined; } catch { /* storage may be blocked */ }
  const chosen = await window.muragebox?.pickFolder?.(last ?? bot.cwd ?? undefined);
  if (!chosen) return;
  try { window.localStorage.setItem(LAST_TASK_FOLDER_KEY + bot.id, chosen); } catch { /* a suggestion only */ }
  dispatch({ type: "newTask", botId: bot.id, cwd: chosen });
}

/** F2 S1: POST /api/threads/:id/continue (owner only, server/continuation.ts) with one nonce per source chat and target bot, kept across retries
 *  until a valid answer, so a retry after a lost response lands on the same new chat instead of making another; a second click while one is
 *  in flight sends nothing. Then opens it. A refusal reads as the server's own copy. */
const continueNonces = new Map<string, string>();
const continueInFlight = new Set<string>();
export async function continueInNewChat(bot: Bot, threadId: string, dispatch: ReturnType<typeof useStore>["dispatch"]): Promise<void> {
  const key = `${bot.id}\0${threadId}`;
  if (continueInFlight.has(key)) return;
  let nonce = continueNonces.get(key);
  if (!nonce) { nonce = (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 64); continueNonces.set(key, nonce); }
  continueInFlight.add(key);
  try {
    const answer = await api(`/api/threads/${encodeURIComponent(threadId)}/continue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce, targetBotId: bot.id }) });
    if (typeof answer?.threadId === "string") { continueNonces.delete(key); dispatch({ type: "switchTask", botId: bot.id, threadId: answer.threadId }); }
  } catch (error) { dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }); }
  finally { continueInFlight.delete(key); }
}

/** `dock`: the header copy, the one that may draw the Wide column (H45 item 7). */
export function TaskPicker({ bot, dock = false }: { bot: Bot; dock?: boolean }) {
  const { state, dispatch } = useStore();
  const older = useOlderTasks("bot", bot.id);
  // A detached run's own task; a channel-triggered run shares the channel's
  // conversation, which is not a routine task.
  const routines = useMemo(
    () => routineRunIndex(state.routineRuns, (run) => run.botId === bot.id && run.target !== "room-goal" && run.triggerSource !== "channel"),
    [state.routineRuns, bot.id],
  );
  const routineOf = useMemo(() => (threadId: string) => routines.get(threadId), [routines]);
  const attention = useThreadAttention();
  const desktop = useDesktopSurface() === true;
  return (
    <ConversationTaskPicker
      routineOf={routineOf}
      snoozes={attention.snoozes}
      untilActivity={attention.untilActivity}
      questions={attention.questions}
      canSnooze={desktop}
      threadId={bot.threadId}
      tasks={allHeldTasks(bot)}
      total={taskCount(bot)}
      older={{ hasMore: older.hasMore, loading: older.loading, failed: older.failed, onLoadMore: older.loadMore }}
      busy={false}
      onNew={() => dispatch({ type: "newTask", botId: bot.id })}
      onNewInFolder={desktop && window.muragebox?.pickFolder ? () => void newTaskInFolder(bot, dispatch) : undefined}
      onSwitch={(threadId) => dispatch({ type: "switchTask", botId: bot.id, threadId })}
      onRename={(threadId, title) => dispatch({ type: "renameTask", botId: bot.id, threadId, title })}
      onDelete={(threadId, nextThreadId) => dispatch({ type: "deleteTask", botId: bot.id, threadId, nextThreadId })}
      deleteScope={{ botId: bot.id }}
      archived={bot.hidden}
      onOpenHit={hit => { void landOnSearchHit(hit, state, dispatch).catch(error => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) })); }}
      onPrefetch={(threadId) => startConversationPrefetch(api, { ownerId: bot.id, threadId, pageSize: MESSAGE_PAGE_SIZE })}
      onTogglePin={(threadId, pinned) => dispatch({ type: "pinTask", botId: bot.id, threadId, pinned })}
      onRemoveLink={(threadId) => dispatch({ type: "updateTask", botId: bot.id, threadId, patch: { link: null } })}
      onContinue={desktop ? (threadId) => void continueInNewChat(bot, threadId, dispatch) : undefined}
      heading={t("ux.face-g4.chats", { bot: bot.name })}
      onExpand={() => dispatch({ type: "showAllChats", botId: bot.id })}
      dockable={dock}
      shortcuts
    />
  );
}

/** The same task affordance in a channel. DMs never render it because their
 * transcript is the private bot-to-bot exchange rather than user work. */
export function GroupTaskPicker({ group, dock = false }: { group: Group; dock?: boolean }) {
  const { state, dispatch } = useStore();
  const older = useOlderTasks("group", group.id);
  const routines = useMemo(
    () => routineRunIndex(
      state.routineRuns,
      (run) => run.target === "room-goal" && run.groupId === group.id,
      (run) => run.executionThreadId ?? run.threadId,
    ),
    [state.routineRuns, group.id],
  );
  const routineOf = useMemo(() => (threadId: string) => routines.get(threadId), [routines]);
  const attention = useThreadAttention();
  const desktop = useDesktopSurface() === true;
  return (
    <ConversationTaskPicker
      routineOf={routineOf}
      snoozes={attention.snoozes}
      untilActivity={attention.untilActivity}
      questions={attention.questions}
      canSnooze={desktop}
      threadId={group.threadId}
      tasks={allHeldTasks(group)}
      total={taskCount(group)}
      older={{ hasMore: older.hasMore, loading: older.loading, failed: older.failed, onLoadMore: older.loadMore }}
      // 1.0.26 P01bs (Sean :33223): a new thread never waits for the room (POST /api/groups/:id/tasks). The open row's delete
      // keeps the room's hold: a plain channel's rows carry no busy of their own, and the server refuses a working thread's delete.
      busy={Boolean(group.working || group.busyBotId)}
      newHeld={false}
      onNew={() => dispatch({ type: "newGroupTask", groupId: group.id })}
      onSwitch={(threadId) => dispatch({ type: "switchGroupTask", groupId: group.id, threadId })}
      onRename={(threadId, title) => dispatch({ type: "renameGroupTask", groupId: group.id, threadId, title })}
      onDelete={(threadId) => dispatch({ type: "deleteGroupTask", groupId: group.id, threadId })}
      deleteScope={{ groupId: group.id }}
      archived={group.hidden}
      onOpenHit={hit => { void landOnSearchHit(hit, state, dispatch).catch(error => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) })); }}
      heading={`Chats in ${group.name}`}
      onExpand={() => dispatch({ type: "showAllChats", groupId: group.id })}
      dockable={dock}
      shortcuts
    />
  );
}

/** The inline confirmation under a conversation row: what goes with it
 * (its messages and saved files, counted) and what stays (earlier backups),
 * then Delete or Cancel. */
export function ConfirmTaskDelete({ name, preview, onCancel, onConfirm, savedFiles: known, messages: knownMessages }: {
  name: string;
  preview: { botId?: string; groupId?: string; threadId?: string };
  onCancel: () => void;
  onConfirm: () => void;
  /** Tests pass the counts; the app asks the server. */
  savedFiles?: number;
  messages?: number;
}) {
  const fetched = useDeletionCounts(known === undefined ? preview : undefined);
  const savedFiles = known ?? fetched?.savedFiles ?? null;
  const messages = knownMessages ?? fetched?.messages ?? null;
  return (
    <div role="group" aria-label={`Delete ${name}?`} className="border-y border-hairline/40 bg-inset/40 px-2 py-2 text-[12.5px] text-ink">
      <p className="font-medium">Delete this conversation?</p>
      <p className="mt-0.5 text-ink-secondary">Its messages, files and history are removed from this computer. What a bot repeated from it in another chat stays in that chat.</p>
      {deletionConsequenceLines(savedFiles, messages, fetched?.engines).map((line) => <p key={line} className="mt-0.5 text-ink-secondary">{line}</p>)}
      <div className="mt-1.5 flex justify-end gap-1.5">
        <button type="button" onClick={onCancel} className="rounded px-2 py-1 text-ink-secondary hover:bg-raised hover:text-ink">Cancel</button>
        <button type="button" onClick={onConfirm} className="rounded bg-danger px-2 py-1 font-medium text-white">Delete</button>
      </div>
    </div>
  );
}
