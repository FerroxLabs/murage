// Workspace pane (F4-T3): the bot-linked rail beside the chat.
//
// On a wide screen it is a resizable column to the right of the conversation:
// the list of the conversation's files, or one opened file with a way back to
// the list. With a docked chat list the minimum is 600, otherwise 720; without room
// for both the pane lies over the chat, under the top bar, and on a phone it
// takes the whole screen and offers Back to chat. As a full page the list and
// the document stand side by side.
//
// Every file is named by the identity the server issued — a scope (bot +
// conversation) and a validated relative path — never by an absolute path.
// A tab keeps its own scope, so a file opened from another bot's Files view
// never changes the selected conversation. Tab rules (single click reuses the
// clean preview tab; edit or Keep open makes a tab persistent; a dirty tab is
// never replaced or closed without asking) live in src/lib/workspace-pane.ts.
//
// Editing goes through F4-T4's MarkdownEditor and F4-T2's DocumentSession.
// One session and controller exist per edit tab for as long as the tab is
// open, whichever tab is showing, so switching tabs never loses typing, and a
// late save receipt can only settle the document it was issued for. External
// changes are noticed by probing the file's revision from its folder listing
// (a stat, not a 2 MiB re-read) and handed to the session, which reloads a
// clean document and raises a conflict for a dirty one. Nothing here writes
// a file except an explicit Save or Save a copy.
import { DesktopImg } from "./DesktopImg";
import { Fragment, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Brain, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Copy, Download, ExternalLink, Folder, FolderOpen, History, Lock, Maximize2, MessageSquare, Minimize2, Monitor, PanelTop, Pencil, Pin, RefreshCw, Save, Send, Search, TriangleAlert, X } from "lucide-react";
import { useStore, type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { findTask } from "@/lib/task-window";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import { useCoarsePointer, useNarrowViewport } from "@/lib/media-query";
import { usePageVisible } from "@/lib/page-visible";
import {
  canSaveEntry, changedWhen, entryKindKey, entryNotice, fileWhen, formatFileSize, rootStateNotice, rootStateTitle, saveWorkspaceVersion, showInFolderKey, workspaceCrumbs, workspaceNativeAction, workspaceUrl,
  type ApiCall, type WorkspaceNativeAction,
} from "@/lib/files-view";
import {
  WORKSPACE_PANE_COVER_WIDTH, WORKSPACE_PANE_DEFAULT_WIDTH, WORKSPACE_PANE_MIN_CHAT_WIDTH, WORKSPACE_PANE_MIN_WIDTH, WORKSPACE_PANE_WIDTH_KEY,
  activeWorkspaceTab, copyPath, documentKindForPath, fileName, probeWorkspaceRevision, readWorkspaceFile, tabIdentity, tabKey,
  workspaceApi, writeWorkspaceFile,
  type WorkspacePaneAction, type WorkspacePaneState, type WorkspaceTab,
} from "@/lib/workspace-pane";
import {
  createDocumentSessionStore, hasUnsavedChanges, openDocumentSession, saveFailureFrom,
  type DocumentSessionStore,
} from "@/lib/document-session";
import type { MarkdownDraftStore } from "@/lib/markdown-drafts";
import { useWorkspacePaneGate } from "./workspace-pane-gate";
import { saveBlob } from "@/lib/save-file";
import type { MarkdownEditorController } from "./MarkdownEditor";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import { openHelp } from "./help/HelpHost";
import { ChatMarkdown } from "./ChatMarkdown";
import { Files, artifactNativeAction, artifactPreviewHtml } from "./Files";
import { useChatListDock } from "@/lib/chat-list-mode";
import { useSidePanelRoom } from "@/lib/side-panel-room";
import { CHAT_MIN_WIDTH, MemoryPane } from "./memory-panel/MemoryPane";
import { LocalMedia } from "./MediaPlayer";
import { ImageMedia } from "./ImageMedia";
import { MEDIA_ROUTES, type MediaResolveResponse } from "../../shared/media-assets";
import {
  WORKSPACE_FILES_ROUTES, isWorkspaceRelativePath,
  type WorkspaceEntry, type WorkspaceListResponse, type WorkspaceReadResult, type WorkspaceRootInfo, type WorkspaceScopeRef, type WorkspaceSearchResponse,
} from "../../shared/workspace-files";
import { openInboxLink } from "@/lib/open-inbox-link";
import { SandboxedFrame } from "./SandboxedFrame";
import { useSanitizerReady } from "@/lib/trusted-html";
import { FILE_DROP_ZONE_ATTRIBUTE } from "@/lib/file-drop-zone";
import { useRelativeNow } from "@/lib/relative-now";
import { DotsMenu, FileName, FlButton, Fold, Middle, kindIcon, type MenuEntry } from "./files/parts";
import { AboutFile } from "./files/AboutFile";
import { fileRestored } from "./files/RestoreVersion";
import { OlderVersions } from "./files/OlderVersions";
import { ADD_BOX_TALL, ADD_ROWS_SHOWN, AddBox, AddFoot, AddingRow, NameQuestion, filesWord, usePanelDrop } from "./files/AddFiles";
import { canRetry, useWorkspaceAdds, workspaceAdds, type AddRow, type Adds, type WorkspaceAdds } from "@/lib/workspace-adds";
import type { DroppedFile } from "@/lib/project-drop";
import { askAboutFiles } from "@/lib/files-to-chat";
import { downloadWorkspaceFile } from "@/lib/workspace-download";
import { isTableText, parseTable } from "@/lib/table-text";
import { LinesView, TableView } from "./files/TextViews";
import { markOpened, useChatFiles, type ChatFile } from "@/lib/chat-files";

// The editor, its Tiptap kit and the fidelity checker are one chunk, loaded
// the first time a file is opened for editing (spec §6). Previewing never
// needs them.
const Editor = retryableLazy(() => import("./MarkdownEditor").then((module) => ({ default: module.MarkdownEditor })));
const MarkdownEditor = Editor.Component;
// The PDF reader is large: it loads with the first PDF that is opened, and never before.
const Pdf = retryableLazy(() => import("./files/PdfView"));

const button = "min-h-9 rounded-lg border border-hairline/50 bg-control px-2.5 py-1.5 text-[12.5px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50";

/** Whether an opened file keeps the list in a fold above it (per browser, a convenience only). */
const FILES_ABOVE_KEY = "murage-files-above";
const readAbove = () => { try { return window.localStorage.getItem(FILES_ABOVE_KEY) === "1"; } catch { return false; } };

/** How often an open document asks whether its file changed on disk. */
export const WORKSPACE_PANE_PROBE_MS = 5_000;

const reasonText = (reason: unknown, fallback: string) => reason instanceof Error && reason.message ? reason.message : fallback;
const notAdded = (names: string[]) => `${t("workspacePane.add.notAdded")} · ${names.join(", ")}`;
const sameScope = (a: WorkspaceScopeRef, b: WorkspaceScopeRef) => a.botId === b.botId && a.threadId === b.threadId;
const scopeKeyOf = (scope: WorkspaceScopeRef | null) => (scope ? `${scope.botId}\n${scope.threadId}` : "");

export type WorkspacePaneDispatch = (action: WorkspacePaneAction) => void;

function closeFileTab(pane: WorkspacePaneState, dispatch: WorkspacePaneDispatch, id: string, force = false) {
  const index = pane.tabs.findIndex(tab => tab.id === id);
  const tab = pane.tabs[index];
  if (!tab) return;
  const next = id !== pane.activeTabId ? pane.tabs.find(item => item.id === pane.activeTabId) : pane.tabs[index + 1] ?? pane.tabs[index - 1];
  dispatch({ type: "close", id, force });
  requestAnimationFrame(() => {
    const target = tab.dirty && !force
      ? document.querySelector<HTMLButtonElement>('[data-testid="workspace-pane-close-question"] button')
      : document.getElementById(`workspace-file-tab-${next?.id}`) ?? document.getElementById("workspace-pane-title");
    target?.focus();
  });
}

// ── Store-connected pane ─────────────────────────────────────────────────

/** The pane for the selected conversation. Renders nothing while closed or
 * off the desktop; the store keeps the tabs either way. ChatView mounts the
 * lazy form (WorkspacePaneLazy.tsx); this one stays for fixtures. */
export function WorkspacePane({ bot }: { bot: Bot }) {
  const { open, drafts } = useWorkspacePaneGate(bot);
  return open ? <WorkspacePaneOpen bot={bot} drafts={drafts} /> : null;
}

/** The open pane, store-connected. Loaded on first open by WorkspacePaneLazy.tsx. */
export function WorkspacePaneOpen({ bot, drafts }: { bot: Bot; drafts: MarkdownDraftStore }) {
  const { state, dispatch } = useStore();
  const pane = state.workspacePane;
  const send = useCallback<WorkspacePaneDispatch>(action => dispatch({ type: "workspacePane", action }), [dispatch]);
  const labelForScope = useCallback((scope: WorkspaceScopeRef) => scopeLabel(state.bots, scope), [state.bots]);
  const botName = useCallback((scope: WorkspaceScopeRef) => state.bots.find(item => item.id === scope.botId)?.name ?? scope.botId, [state.bots]);
  const reveal = window.muragebox?.revealWorkspace;
  const [shown, setShown] = useState(false);
  const memory = pane.section === "memory";
  useEffect(() => { if (memory) setShown(true); }, [memory]);
  return <>
    {(!memory || pane.tabs.length > 0) && <WorkspacePaneSurface
      away={memory}
      scope={{ botId: pane.filesRequest?.botId ?? bot.id, threadId: pane.filesRequest?.threadId ?? state.bots.find(item => item.id === pane.filesRequest?.botId)?.threadId ?? bot.threadId }}
      pane={pane}
      dispatch={send}
      labelForScope={labelForScope}
      botName={botName}
      drafts={drafts}
      canAdd
      onAskAbout={askAboutFiles}
      onSource={(scope, messageId) => {
        send({ type: "setOpen", open: false });
        if (scope.botId === bot.id && scope.threadId === bot.threadId) dispatch({ type: "focusMessage", threadId: scope.threadId, messageId });
        else void openInboxLink({ threadId: scope.threadId, messageId }, state, dispatch).catch(() => dispatch({ type: "error", message: t("source.openError") }));
      }}
      sentMark={bot.messages?.filter(message => message.role === "user").at(-1)?.id}
      savedFiles={pane.filesRequest?.artifactId || pane.filesRequest?.library ? <Files key={JSON.stringify(pane.filesRequest)} bots={state.bots} initialBotId={pane.filesRequest.botId ?? bot.id} initialThreadId={pane.filesRequest.threadId ?? state.bots.find(item => item.id === pane.filesRequest?.botId)?.threadId ?? bot.threadId} initialArtifactId={pane.filesRequest.artifactId} initialSavedEveryBot={pane.filesRequest.library} onSource={artifact => openInboxLink({ threadId: artifact.threadId }, state, dispatch)} onOpenInPane={(scope, relativePath, mode) => send({ type: "open", scope, relativePath, mode })} onShowPane={scope => send({ type: "show", filesRequest: scope })} onNativeAction={artifactNativeAction()} /> : undefined}
      onOpenFiles={(scope, artifactId) => send({ type: "show", filesRequest: { ...scope, ...(artifactId ? { artifactId } : { library: true }) } })}
      onRevealFolder={reveal ? scope => reveal(scope.botId, scope.threadId) : undefined}
    />}
    {(memory || shown) && <MemoryPane bot={bot} pane={pane} dispatch={send} />}
  </>;
}

/** "Bot · task" for a scope, from the bots the store knows. */
export function scopeLabel(bots: ReadonlyArray<{ id: string; name: string; threadId: string; tasks?: ReadonlyArray<{ threadId: string; title: string }>; extraTasks?: ReadonlyArray<{ threadId: string; title: string }> }>, scope: WorkspaceScopeRef): string {
  const bot = bots.find(item => item.id === scope.botId);
  if (!bot) return scope.botId;
  const title = findTask(bot, scope.threadId)?.title || t("workspacePane.currentTask");
  return t("workspacePane.scope", { bot: bot.name, task: title });
}

// ── Surface ──────────────────────────────────────────────────────────────

export interface WorkspacePaneSurfaceProps {
  memory?: import("react").ReactNode;
  memoryLabel?: string;
  savedFiles?: import("react").ReactNode;
  /** Memory has the place beside the chat (memory-panel/MemoryPane): nothing of this pane shows, and its open documents keep their unsaved words. */
  away?: boolean;
  /** The selected conversation: whose files the rail lists. */
  scope: WorkspaceScopeRef | null;
  pane: WorkspacePaneState;
  dispatch: WorkspacePaneDispatch;
  labelForScope: (scope: WorkspaceScopeRef) => string;
  /** The bot whose folder a scope is. */
  botName?: (scope: WorkspaceScopeRef) => string;
  api?: ApiCall;
  drafts?: MarkdownDraftStore | null;
  nativeAction?: WorkspaceNativeAction;
  onOpenFiles?: (scope: WorkspaceScopeRef, artifactId?: string) => void;
  onSource?: (scope: WorkspaceScopeRef, messageId: string) => void;
  onRevealFolder?: (scope: WorkspaceScopeRef) => Promise<void> | void;
  /** Files can be put into the listed folder from here. */
  canAdd?: boolean;
  /** Puts files on the next message of the chat they belong to. */
  onAskAbout?: (scope: WorkspaceScopeRef, files: ReadonlyArray<{ relativePath: string; bytes: number }>, folder: string, root: WorkspaceRootInfo) => void | Promise<boolean>;
  /** Changes when the person sends a message in the listed chat. */
  sentMark?: string;
  /** Override the viewport answer (tests and fixtures). */
  narrow?: boolean;
  probeMs?: number;
}

interface EditorEntry {
  key: string;
  session: DocumentSessionStore;
  controller: MarkdownEditorController;
  unsubscribe: () => void;
}

export function WorkspacePaneSurface({
  memory, memoryLabel, savedFiles, away = false,
  scope, pane, dispatch, labelForScope, botName = scope => scope.botId, api = workspaceApi, drafts = null, nativeAction = workspaceNativeAction(), onOpenFiles, onSource, onRevealFolder, canAdd = false, onAskAbout, sentMark, narrow: narrowOverride, probeMs = WORKSPACE_PANE_PROBE_MS,
}: WorkspacePaneSurfaceProps) {
  // With no measurement yet a narrow window stands in for a narrow column.
  const viewportNarrow = useNarrowViewport();
  const room = useSidePanelRoom(pane.expanded ? Infinity : pane.width, pane.open && !away && !(pane.compact && pane.compactView === "chat"), "workspace");
  const chatMinimum = useChatListDock().docked ? WORKSPACE_PANE_MIN_CHAT_WIDTH : CHAT_MIN_WIDTH;
  const over = narrowOverride ?? (room.over || viewportNarrow || pane.compact);
  const covers = narrowOverride ?? (pane.covers ?? (viewportNarrow && !pane.compact));
  const aside = useRef<HTMLElement>(null);
  const [above, setAbove] = useState(readAbove), [aboveShown, setAboveShown] = useState(true);
  useEffect(() => { try { window.localStorage.setItem(FILES_ABOVE_KEY, above ? "1" : "0"); } catch { /* storage blocked: this window still remembers */ } }, [above]);
  const [refreshToken, setRefreshToken] = useState(0);
  const editors = useRef(new Map<string, EditorEntry>());
  const active = activeWorkspaceTab(pane);

  // One editor per edit tab, alive for as long as the tab is; disposal flushes
  // its draft. A tab that went back to Preview (only possible when clean) or
  // was closed drops its editor here, and the whole registry goes with the pane.
  useEffect(() => {
    for (const [id, entry] of editors.current) {
      const tab = pane.tabs.find(item => item.id === id);
      if (tab && tab.mode === "edit" && tabKey(tab) === entry.key) continue;
      editors.current.delete(id);
      entry.unsubscribe();
      void entry.controller.dispose();
    }
  }, [pane.tabs]);
  useEffect(() => () => {
    for (const entry of editors.current.values()) { entry.unsubscribe(); void entry.controller.dispose(); }
    editors.current.clear();
  }, []);

  const editorFor = useCallback(async (tab: WorkspaceTab, read: WorkspaceReadResult): Promise<EditorEntry> => {
    const existing = editors.current.get(tab.id);
    if (existing && existing.key === tabKey(tab)) return existing;
    const { MarkdownEditorController } = await import("./MarkdownEditor");
    // Another load of this tab may have registered an editor while the chunk
    // was on the wire; adopt it rather than open a second session.
    const settled = editors.current.get(tab.id);
    if (settled && settled.key === tabKey(tab)) return settled;
    settled?.unsubscribe();
    if (settled) void settled.controller.dispose();
    const session = createDocumentSessionStore(openDocumentSession(read));
    const identity = tabIdentity(tab);
    const controller = new MarkdownEditorController({
      session,
      save: request => writeWorkspaceFile(api, request),
      readDisk: () => readWorkspaceFile(api, identity.scope, identity.relativePath),
      drafts,
      connect: false,
    });
    // The tab's dirty flag is what the reducer reads before replacing or
    // closing it, so it follows the session, not the other way round.
    let dirty = false;
    const unsubscribe = session.subscribe(() => {
      const next = hasUnsavedChanges(session.getState());
      if (next !== dirty) { dirty = next; dispatch({ type: "setDirty", id: tab.id, dirty: next }); }
    });
    const entry: EditorEntry = { key: tabKey(tab), session, controller, unsubscribe };
    editors.current.set(tab.id, entry);
    // A tab reopened after the pane was closed may still say dirty from its
    // last editor; the new session starts clean and says so. A preserved
    // draft, once restored below, marks it dirty again through the listener.
    dispatch({ type: "setDirty", id: tab.id, dirty: false });
    controller.connect();
    void controller.restoreDraft();
    return entry;
  }, [api, drafts, dispatch]);

  // Width: persisted per browser as a convenience; the store holds the truth.
  useEffect(() => {
    try { window.localStorage.setItem(WORKSPACE_PANE_WIDTH_KEY, String(pane.width)); } catch { /* storage blocked: the width is still applied */ }
  }, [pane.width]);
  const [chatHead, setChatHead] = useState(0);
  const containerWidth = () => {
    const parent = aside.current?.parentElement;
    if (!parent) return;
    return parent.clientWidth - (parent.querySelector<HTMLElement>("[data-bot-side-panel]:not([data-over])")?.offsetWidth ?? 0);
  };
  const maxWidth = () => {
    const width = containerWidth();
    return width ? Math.max(WORKSPACE_PANE_MIN_WIDTH, width - chatMinimum) : undefined;
  };
  const setWidth = (width: number) => dispatch({ type: "setWidth", width: Math.min(width, maxWidth() ?? width) });
  useEffect(() => {
    // The chat may have lost width since the rail was sized (a window shrank,
    // a sidebar opened); keep the conversation usable.
    const container = aside.current?.parentElement;
    if (away || room.covered || !container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const width = containerWidth() ?? container.clientWidth;
      const compact = width > 0 && width < WORKSPACE_PANE_MIN_WIDTH + chatMinimum;
      dispatch({ type: "setCompact", compact, covers: compact && width < WORKSPACE_PANE_COVER_WIDTH });
      const head = container.querySelector("[data-chat-header]");
      setChatHead(head ? Math.max(0, Math.round(head.getBoundingClientRect().bottom - container.getBoundingClientRect().top)) : 0);
      if (!compact && width > 0 && pane.width > width - chatMinimum) dispatch({ type: "setWidth", width: width - chatMinimum });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [away, room.covered, pane.width, chatMinimum, dispatch]);

  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const onHandleDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: pane.width };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const onHandleMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    // The rail is on the right: dragging left makes it wider.
    setWidth(state.startWidth + (state.startX - event.clientX));
  };
  const onHandleUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const onHandleKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 64 : 16;
    if (event.key === "ArrowLeft") setWidth(pane.width + step);
    else if (event.key === "ArrowRight") setWidth(pane.width - step);
    else if (event.key === "Home") setWidth(WORKSPACE_PANE_MIN_WIDTH);
    else if (event.key === "End") setWidth(Number.MAX_SAFE_INTEGER);
    else return;
    event.preventDefault();
  };

  const full = pane.expanded && !covers;
  const layout = covers ? "compact" : pane.expanded ? "expanded" : over ? "over" : "rail";
  const closeTab = typeof pane.closeRequest === "string" ? pane.closeRequest : null;
  const closing = closeTab ? pane.tabs.filter(tab => tab.id === closeTab) : pane.tabs.filter(tab => tab.dirty);
  const files = pane.section !== "memory", saved = files && Boolean(savedFiles);
  const scopeText = !files && memoryLabel ? memoryLabel : scope ? labelForScope(scope) : "";
  const kept = new Set(pane.tabs.flatMap(tab => (scope && sameScope(tab.scope, scope) && (tab.pinned || tab.mode === "edit") ? [tab.relativePath] : [])));
  // Beside the chat the panel shows the list or one file; a full page shows both.
  const listShown = full || !active || above, fold = !full && Boolean(active) && above;
  // One file has "‹ Files" and needs no tabs. In the list, a tab is drawn only where the list itself does not lead to it, or holds unsaved text.
  const [addError, setAddError] = useState("");
  const previousScope = useRef(scope);
  useLayoutEffect(() => {
    const old = previousScope.current;
    previousScope.current = scope;
    if (old && (!scope || !sameScope(old, scope))) {
      const names = workspaceAdds(old).stopForChange();
      setAddError(names.length ? notAdded(names) : "");
    }
  }, [scope]);
  const tabsShown = full || (active ? pane.tabs.length > 1 || !scope || !sameScope(active.scope, scope) : pane.tabs.some(tab => tab.dirty || !scope || !sameScope(tab.scope, scope)));
  const title = t(files ? "workspacePane.files" : "chatHeader.memory"), TitleIcon = files ? Folder : Brain;
  const showLibrary = onOpenFiles && scope ? () => onOpenFiles(scope) : undefined;
  const backToList = () => {
    const path = active?.relativePath;
    if (saved) dispatch({ type: "show", filesRequest: scope ? { ...scope } : {} });
    else dispatch({ type: "showList" });
    requestAnimationFrame(() => {
      const row = path && [...(aside.current?.querySelectorAll<HTMLElement>("[data-workspace-path]") ?? [])].find(item => item.dataset.workspacePath === path);
      (row ? row.querySelector<HTMLElement>(".fl-hit") : aside.current?.querySelector<HTMLElement>('input[type="search"]'))?.focus();
    });
  };
  // What the bot made or changed in this chat, with the readable names the app has for it.
  const pageVisible = usePageVisible(), mine = active && scope && sameScope(active.scope, scope) ? active.relativePath : null;
  const fromChat = useChatFiles(scope, api, pageVisible && files && !saved, `${refreshToken} ${sentMark ?? ""}`, probeMs * 3), { opened } = fromChat;
  const readable = new Map(fromChat.files.flatMap(file => (file.name ? [[file.entry.relativePath, file.name] as const] : [])));
  useEffect(() => {
    if (!scope || !mine || !files || saved) return;
    const at = { botId: scope.botId, threadId: scope.threadId };
    markOpened(at, mine); opened(mine);
    // What changed while it was on screen has been seen too.
    return () => markOpened(at, mine);
    // The scope is named by its two ids; a new object for the same one is the same chat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope?.botId, scope?.threadId, mine, files, saved, opened]);
  // Onto the next message of the chat in front, never another one's: a tab of another chat has no such entry.
  const send = async (relativePath: string, bytes: number) => {
    if (!scope || !onAskAbout) return false;
    const root = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.root, scope)) as WorkspaceRootInfo;
    return (await onAskAbout(scope, [{ relativePath, bytes }], root.label ?? "", root)) !== false;
  };
  const more: MenuEntry[] = [
    ...(files && !saved && !full ? [{ key: "above", icon: PanelTop, label: t(above ? "workspacePane.hideFiles" : "workspacePane.filesAbove"), onPick: () => { setAbove(!above); setAboveShown(true); } }] : []),
    ...(files && !saved && scope ? [{ key: "refresh", icon: RefreshCw, label: t("workspacePane.refresh"), onPick: () => setRefreshToken(value => value + 1) }] : []),
    files ? { key: "memory", icon: Brain, label: t("chatHeader.memory"), onPick: () => dispatch({ type: "show", section: "memory" }) } : { key: "files", icon: Folder, label: t("workspacePane.files"), onPick: () => dispatch({ type: "show", section: "files" }) },
    ...(covers && files && !saved && showLibrary ? [{ key: "older", icon: History, label: t("filesWorkspace.allBotsSaved"), onPick: showLibrary }] : []),
    // The panel carries its own help: the floating "?" would sit on its buttons (styles.css hides it here).
    { key: "help", icon: CircleHelp, label: t("workspacePane.help"), onPick: () => openHelp() },
  ];
  const onPanelKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    // Something opened from here but drawn elsewhere (a menu, a full view) answers its own keys.
    if (event.defaultPrevented || !aside.current?.contains(target)) return;
    if (event.key.toLowerCase() === "f" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && files && !saved && (listShown || !covers) && !fold) {
      const search = aside.current.querySelector<HTMLInputElement>('input[type="search"]');
      if (search) {
        event.preventDefault(); event.stopPropagation();
        const focus = () => { search.focus(); search.select(); };
        if (listShown) focus();
        else {
          dispatch({ type: "setExpanded", expanded: true });
          requestAnimationFrame(focus);
        }
      }
    }
    if (event.key !== "Escape" || target.closest('input, textarea, select, [contenteditable="true"], [role="alertdialog"], .fl-edit')) return;
    event.preventDefault(); event.stopPropagation();
    if (files && !full && (active || saved)) backToList();
    else if (full) dispatch({ type: "setExpanded", expanded: false });
    else dispatch({ type: "setOpen", open: false });
  };
  const back = <button type="button" className="fl-back" data-testid="workspace-pane-list" onClick={backToList}><ChevronLeft aria-hidden="true" />{t("workspacePane.files")}</button>;
  return (
    <aside
      ref={aside}
      // The panel answers a dropped file itself, so the chat's attach leaves it alone.
      {...(canAdd ? { [FILE_DROP_ZONE_ATTRIBUTE]: "files" } : {})}
      data-testid="workspace-pane"
      data-layout={layout}
      role="region"
      aria-label={title}
      // Over the chat, the pane and the chat take turns; the hidden one stays
      // mounted so a half-typed draft and a scrolled transcript both survive
      // the switch. Beside the chat `compactView` means nothing.
      {...room.props}
      hidden={room.covered || away || (over && pane.compactView !== "workspace")}
      className={cn(
        "fl flex min-w-0 flex-col border-l border-hairline/40 text-ink",
        full || covers ? "bg-app" : "bg-panel",
        full ? "flex-1" : "shrink-0",
        over ? "" : "relative h-full",
        // Full-screen on a phone: its header starts below the status bar.
        covers && "absolute inset-0 z-40 w-full border-l-0 pt-[var(--inset-top)] pb-[var(--inset-bottom)]",
        over && full && "absolute inset-0 z-40 w-full border-l-0",
        over && !covers && !full && "fl-over absolute right-0 bottom-0 z-30 max-w-full border-t",
      )}
      style={covers || full ? undefined : over ? { top: chatHead, width: Math.min(pane.width, WORKSPACE_PANE_DEFAULT_WIDTH) } : { width: pane.width }}
      onKeyDown={onPanelKey}
    >
      {layout === "rail" && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("workspacePane.resize")}
          aria-valuemin={WORKSPACE_PANE_MIN_WIDTH}
          aria-valuemax={maxWidth()}
          aria-valuenow={pane.width}
          title={t("workspacePane.resizeHint")}
          tabIndex={0}
          data-testid="workspace-pane-resize"
          className="absolute inset-y-0 -left-1 z-[1] w-2 cursor-col-resize touch-none hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
          onKeyDown={onHandleKey}
        />
      )}
      <header className="fl-head">
        {covers && <button type="button" className="fl-icon" data-testid="workspace-pane-back" aria-label={t("workspacePane.backToChat")} title={t("workspacePane.backToChat")} onClick={() => dispatch({ type: "setCompactView", view: "chat" })}><ChevronLeft aria-hidden="true" /></button>}
        {full && <button type="button" className="fl-icon" data-testid="workspace-pane-close" aria-label={t("workspacePane.backToChat")} title={t("workspacePane.backToChat")} onClick={() => dispatch({ type: "setOpen", open: false })}><ArrowLeft aria-hidden="true" /></button>}
        <div className="fl-title">
          <h2 id="workspace-pane-title" tabIndex={-1} title={scopeText}>{!covers && <TitleIcon aria-hidden="true" />}{title}</h2>
          {/* Whose files these are: said on a phone and on a full page, heard and in the tooltip beside the chat they belong to. */}
          {scopeText && <p data-testid="workspace-pane-scope" className={full ? "fl-whose" : covers ? undefined : "sr-only"} title={scopeText}>{scopeText}</p>}
        </div>
        {full && files && !saved && showLibrary && <FlButton kind="quiet" icon={History} onClick={showLibrary}>{t("filesWorkspace.allBotsSaved")}</FlButton>}
        {!covers && <button type="button" className="fl-icon" aria-label={t(full ? "workspacePane.collapse" : "workspacePane.expand")} title={t(full ? "workspacePane.collapse" : "workspacePane.expand")} data-testid="workspace-pane-expand" onClick={() => dispatch({ type: "setExpanded", expanded: !full })}>{full ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}</button>}
        <DotsMenu entries={more} label={t("workspacePane.more")} className="fl-icon" />
        {!covers && !full && <button type="button" className="fl-icon" aria-label={t("workspacePane.close")} title={t("workspacePane.close")} data-testid="workspace-pane-close" onClick={() => dispatch({ type: "setOpen", open: false })}><X aria-hidden="true" /></button>}
      </header>

      {pane.closeRequest && (
        <div role="alertdialog" data-box-exempt="inline confirm inside the workspace pane" aria-labelledby="workspace-pane-close-title" aria-describedby="workspace-pane-close-body" data-testid="workspace-pane-close-question" className="mx-3 mt-2 flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
          <p id="workspace-pane-close-title" className="font-medium">{t("workspacePane.closeUnsaved.title")}</p>
          <p id="workspace-pane-close-body" className="text-ink-secondary">{closing.map(tab => t("ux.face-g4.closeUnsaved", { name: fileName(tab.relativePath) })).join(" ")}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} onClick={() => { dispatch(closeTab ? { type: "activate", id: closeTab } : { type: "cancelClose" }); requestAnimationFrame(() => (document.getElementById(`workspace-file-tab-${closeTab}`) ?? document.getElementById("workspace-pane-title"))?.focus()); }}>{t("workspacePane.closeUnsaved.cancel")}</button>
            <button type="button" className={button} onClick={() => closeTab ? closeFileTab(pane, dispatch, closeTab, true) : dispatch({ type: "setOpen", open: false, force: true })}>{t("workspacePane.closeUnsaved.confirm")}</button>
          </div>
        </div>
      )}

      {!files && <div className="min-h-0 flex-1 overflow-y-auto p-3">{memory}</div>}
      {saved && <div className="min-h-0 flex-1 overflow-y-auto"><div className="px-3 pt-2">{back}</div>{savedFiles}</div>}
      <div hidden={!files || saved} className={cn("min-h-0 flex-1", files && !saved && (full ? "flex" : "flex flex-col"))}>
        <div data-testid="workspace-pane-files" hidden={!listShown} className={cn("min-h-0 min-w-0 flex-col", listShown && "flex", full ? "fl-side" : fold ? "fl-above" : "flex-1")}>
          {fold && <button type="button" className="fl-fold" aria-expanded={aboveShown} aria-controls="workspace-pane-tree" onClick={() => setAboveShown(shown => !shown)}>{aboveShown ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}<span>{t("workspacePane.files")}</span></button>}
          <div id="workspace-pane-tree" hidden={fold && !aboveShown} className={cn("min-h-0 flex-1 flex-col", (!fold || aboveShown) && "flex")}>
            {addError && <p className="fl-strip" data-tone="bad" role="alert">{addError}</p>}
            <WorkspaceTree onSource={onSource} onAddError={setAddError} key={scopeKeyOf(scope)} nativeAction={nativeAction} scope={scope} api={api} refreshToken={refreshToken} probeMs={probeMs} bot={scope ? botName(scope) : ""} canAdd={canAdd} resting={!files || saved || !listShown || fold} plain={fold} fromChat={fromChat.files} roomy={full || !active} sentMark={sentMark}
              kept={kept} active={active && scope && sameScope(active.scope, scope) ? active.relativePath : null}
              onAdded={onAskAbout && scope ? (files, folder, root) => onAskAbout(scope, files, folder, root) : undefined}
              onRetry={() => setRefreshToken(value => value + 1)} onOlder={showLibrary}
              onRevealFolder={onRevealFolder} onOpen={(entry, mode, pin) => scope && dispatch({ type: "open", scope, relativePath: entry.relativePath, mode, pin })} />
          </div>
          {!full && !covers && !fold && showLibrary && <div className="fl-foot"><button type="button" className="fl-link" onClick={showLibrary}>{t("filesWorkspace.allBotsSaved")}</button></div>}
        </div>

        <div className={cn("flex min-w-0 flex-col", active || full ? "min-h-0 flex-1" : "shrink-0")}>
          {tabsShown && <TabStrip pane={pane} dispatch={dispatch} currentScope={scope} labelForScope={labelForScope} botName={botName} />}

          {(active || full) && (
            <div className="min-h-0 flex-1 overflow-hidden">
              {active
                ? pane.tabs.map(tab => <div key={tab.id} id={`workspace-file-panel-${tab.id}`} {...(tabsShown ? { role: "tabpanel", "aria-labelledby": `workspace-file-tab-${tab.id}`, tabIndex: 0 } : {})} hidden={tab.id !== active.id} className="h-full">{tab.id === active.id ? <WorkspaceDocument tab={tab} api={api} dispatch={dispatch} editorFor={editorFor} editors={editors} nativeAction={nativeAction} botName={botName} probeMs={probeMs} refreshToken={refreshToken} wide={full} readable={scope && sameScope(tab.scope, scope) ? readable.get(tab.relativePath) : undefined} onVersion={onOpenFiles ? id => onOpenFiles(tab.scope, id) : undefined} onSend={onAskAbout && scope && sameScope(tab.scope, scope) ? send : undefined} chatHidden={full || covers} back={full || fold ? null : back} /> : null}</div>)
                : <div data-testid="workspace-pane-empty" className="h-full"><Middle icon={Folder} title={t("workspacePane.files")} text={t("workspacePane.noTabs")} /></div>}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

// ── Tree ─────────────────────────────────────────────────────────────────

interface Listing { entries: WorkspaceEntry[]; cursor?: string; incomplete: boolean }
interface Found extends Listing { query: string; scanned: number }
interface Place { folderId?: string; key: string; directory: string; query: string }

export function WorkspaceTree({ scope, onAddError, api, nativeAction, refreshToken, onOpen, onSource, onRevealFolder, onAdded, onRetry, onOlder, bot = scope?.botId ?? "", kept = NONE, active = null, canAdd = false, resting = false, plain = false, fromChat = NO_CHAT_FILES, roomy = false, sentMark, probeMs = WORKSPACE_PANE_PROBE_MS }: {
  scope: WorkspaceScopeRef | null;
  api: ApiCall;
  nativeAction?: WorkspaceNativeAction;
  refreshToken: number;
  onOpen: (entry: WorkspaceEntry, mode: "preview" | "edit", pin?: boolean) => void;
  onSource?: (scope: WorkspaceScopeRef, messageId: string) => void;
  onRevealFolder?: (scope: WorkspaceScopeRef) => Promise<void> | void;
  onAddError?: (message: string) => void;
  /** Hands files just added to the chat: "Ask Sable about these". */
  onAdded?: (files: ReadonlyArray<{ relativePath: string; bytes: number }>, folder: string, root: WorkspaceRootInfo) => void;
  bot?: string;
  /** Files kept open and the file showing now, by path. */
  kept?: ReadonlySet<string>;
  active?: string | null;
  onRetry?: () => void;
  /** Opens the versions kept of this chat's files. */
  onOlder?: () => void;
  /** Files can be added to this folder from here. */
  canAdd?: boolean;
  /** The list is not what the panel shows now: no box, and a drop adds nothing. */
  resting?: boolean;
  /** Only the rows, above an opened file. */
  plain?: boolean;
  /** Files the bot made or changed in this chat, above the folder at its top. */
  fromChat?: readonly ChatFile[];
  /** The list has the panel to itself, so the box may take its tall form. */
  roomy?: boolean;
  /** Changes when the person sends a message in this chat. */
  sentMark?: string;
  probeMs?: number;
}) {
  const scopeKey = scopeKeyOf(scope);
  const [placeState, setPlace] = useState<Place>({ key: scopeKey, directory: "", query: "" });
  // Another conversation always starts at its own root, with no search.
  const place = placeState.key === scopeKey ? placeState : { key: scopeKey, directory: "", query: "" };
  const [root, setRoot] = useState<WorkspaceRootInfo | null>(null);
  const [listing, setListing] = useState<Listing | null>(null), [found, setFound] = useState<Found | null>(null);
  const [draft, setDraft] = useState(""), [loading, setLoading] = useState(false), [more, setMore] = useState(false);
  const [error, setError] = useState<{ text: string; status?: number; gone?: boolean } | null>(null);
  const [folderId, setFolderId] = useState<string>();
  const generation = useRef(0);
  const listError = (reason: unknown, background = false) => {
    const status = (reason as { status?: number } | null)?.status;
    const code = (reason as { code?: string } | null)?.code;
    if (code === "not-found" || code === "root-changed") {
      setListing(null); setFound(null); setLoading(false);
      setError({ text: code === "not-found" ? t("projects.sheet.folderGone") : reasonText(reason, t("workspacePane.loadError")), gone: code === "not-found" });
      return;
    }
    if (status === 403 || status === 404) {
      ++generation.current;
      setRoot(null); setListing(null); setFound(null); setLoading(false); setDraft("");
    } else if (background && !status) return;
    setError({ text: reasonText(reason, t("workspacePane.loadError")), status });
  };
  /** Counts the folders shown, so the box is measured once for each and never while someone scrolls. */
  const [opened, setOpened] = useState(0);
  const now = useRelativeNow();

  useEffect(() => {
    const current = ++generation.current;
    setError(null);
    if (!scope) { setRoot(null); setListing(null); setFound(null); setLoading(false); return; }
    const controller = new AbortController(), signal = controller.signal;
    const live = () => !signal.aborted && current === generation.current;
    setLoading(true);
    setListing(null); setFound(null);
    void (async () => {
      const info = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.root, scope), { signal }) as WorkspaceRootInfo;
      if (!live()) return;
      setRoot(info);
      if (info.state !== "ready") { setListing(null); setFound(null); return; }
      const expected = place.folderId && place.folderId !== "pending" ? place.folderId : !place.directory ? info.folderId : undefined;
      if (canAdd) await queue?.verify(place.directory);
      if (!live()) return;
      const init = { signal, headers: expected && expected !== "pending" ? { "x-murage-folder": expected } : undefined };
      if (place.query) {
        const result = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.search, scope, { query: place.query, revisions: "0", directory: expected && place.directory || undefined }), init) as WorkspaceSearchResponse;
        if (live()) { setFolderId(expected); setListing(null); setFound({ query: result.query, entries: result.entries, cursor: result.cursor, incomplete: result.incomplete, scanned: result.scanned }); }
      } else {
        const result = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.list, scope, { directory: place.directory || undefined }), init) as WorkspaceListResponse;
        if (live()) { setFolderId(result.folderId); setRoot({ ...(result.root ?? info), sentFiles: info.sentFiles, moreSent: info.moreSent }); setFound(null); setListing({ entries: result.entries, cursor: result.cursor, incomplete: result.incomplete }); setOpened(count => count + 1); }
      }
    })().catch(reason => { if (live()) { setListing(null); setFound(null); listError(reason); } })
      .finally(() => { if (live()) setLoading(false); });
    return () => { controller.abort(); ++generation.current; };
    // `scope` is identified by scopeKey; a new object for the same scope must not reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, place.directory, place.query, refreshToken, sentMark]);

  // A file the bot writes shows up by itself: the folder in view is asked again as often as an open document is. Not while a search
  // or a longer list than one answer is on screen; those are read again when opened.
  const pinned = folderId && folderId !== "pending" ? { headers: { "x-murage-folder": folderId } } : undefined;
  const readAgain = useRef<() => Promise<void>>(async () => {});
  readAgain.current = async () => {
    if (!scope || loading || more || (!listing && !found)) return;
    const current = generation.current;
    try {
      if (found) {
        if (canAdd) await queue?.verify(place.directory);
        return;
      }
      const result = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.list, scope, { directory: place.directory || undefined }), pinned) as WorkspaceListResponse;
      if (canAdd) await queue?.verify(place.directory);
      if (current !== generation.current) return;
      if (folderId === "pending") { setFolderId(result.folderId); if (result.root) setRoot(previous => ({ ...result.root, sentFiles: previous?.sentFiles, moreSent: previous?.moreSent })); }
      setListing(previous => !previous || previous.entries.length > result.entries.length && result.cursor || previous.incomplete === result.incomplete && previous.cursor === result.cursor && JSON.stringify(previous.entries) === JSON.stringify(result.entries) ? previous : { entries: result.entries, cursor: result.cursor, incomplete: result.incomplete });
    } catch (reason) { if (current === generation.current) listError(reason, true); }
  };
  const pageVisible = usePageVisible(), watching = pageVisible && Boolean(listing || found && canAdd) && (!resting || plain);
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => { void readAgain.current(); }, probeMs);
    return () => clearInterval(timer);
  }, [watching, probeMs]);

  // Back in view: what is there now, not what was when a file was opened.
  const wasResting = useRef(resting);
  useEffect(() => { if (wasResting.current && !resting) void readAgain.current(); wasResting.current = resting; }, [resting]);

  // Searches as you type: once the typing pauses, or at once on Enter. The answer to an earlier word never replaces a later one's.
  const words = draft.trim();
  useEffect(() => {
    if (!scopeKey || !words || words === place.query) return;
    const timer = setTimeout(() => setPlace({ key: scopeKey, folderId, directory: place.directory, query: words }), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [words, place.query, place.directory, scopeKey]);
  const navigate = (directory: string, id?: string) => {
    setDraft("");
    setPlace({ key: scopeKey, directory, folderId: id ?? (directory === place.directory ? folderId : undefined), query: "" });
  };
  const loadMore = async (sentLimit?: number) => {
    if (!scope || more) return;
    const current = generation.current;
    setMore(true);
    try {
      if (sentLimit) {
        const info = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.root, scope, { sentLimit: String(sentLimit) }), pinned) as WorkspaceRootInfo;
        if (current === generation.current && sameScope(info.scope, scope)) setRoot(previous => previous && { ...previous, sentFiles: info.sentFiles, moreSent: info.moreSent });
      } else if (found?.cursor) {
        const result = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.search, scope, { query: found.query, cursor: found.cursor, revisions: "0", directory: folderId && place.directory || undefined }), pinned) as WorkspaceSearchResponse;
        if (current === generation.current) setFound(previous => previous && { ...previous, entries: [...previous.entries, ...result.entries], cursor: result.cursor, incomplete: result.incomplete, scanned: previous.scanned + result.scanned });
      } else if (listing?.cursor) {
        const result = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.list, scope, { directory: place.directory || undefined, cursor: listing.cursor }), pinned) as WorkspaceListResponse;
        if (current === generation.current) setListing(previous => previous && { entries: [...previous.entries, ...result.entries], cursor: result.cursor, incomplete: result.incomplete });
      }
    } catch (reason) { if (current === generation.current) listError(reason); }
    finally { setMore(false); }
  };

  // ── Files on their way in ──
  const ready = root?.state === "ready";
  const all = useWorkspaceAdds(canAdd ? scope : null), queue = scope ? workspaceAdds(scope) : null;
  const rows = all.rows.filter(row => row.state !== "notice" && row.problem !== "unheard" && row.directory === place.directory && (row.problem === "no-folder" || row.batch.folderId === folderId || folderId === "pending"));
  const adds = { rows, busy: rows.some(row => row.state === "waiting" || row.state === "sending") };
  const box = useRef<HTMLDivElement>(null), scroll = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const phone = useCoarsePointer() && useNarrowViewport();
  const started = generation.current;
  const addTo = (files: DroppedFile[], skipped?: string[], unreadable?: string) => {
    if (generation.current !== started) return onAddError?.(notAdded(files.map(item => item.path)));
    onAddError?.(unreadable ? notAdded([t("workspacePane.readError", { name: unreadable })]) : "");
    queue?.add(place.directory, files, folderId, skipped);
  };
  const adding = canAdd && ready && !loading && Boolean(listing || found) && !resting;
  const over = usePanelDrop(box, adding, addTo);
  const wasBusy = useRef(false), [ended, setEnded] = useState(0);
  useEffect(() => {
    if (wasBusy.current && !adds.busy) {
      setEnded(count => count + 1);
      const added = adds.rows.find(row => row.state === "added");
      if (folderId === "pending" && added) onRetry?.();
      else void readAgain.current();
    }
    wasBusy.current = adds.busy;
  }, [adds.busy]);
  const previousMessage = useRef(sentMark);
  useEffect(() => {
    if (canAdd && previousMessage.current !== sentMark) queue?.leave();
    previousMessage.current = sentMark;
  }, [canAdd, queue, sentMark]);
  // Tall when the whole list fits under the tall box, else lower. Asked when a folder opens, the panel changes size or a copy has
  // ended; never from scrolling, dragging or while files are copying.
  const [tall, setTall] = useState(false);
  const measure = useRef(() => {});
  measure.current = () => {
    const list = scroll.current, form = box.current?.querySelector<HTMLElement>('[data-testid="workspace-add"]');
    if (adds.busy || over || !list || !form || !content.current) return;
    setTall(content.current.offsetHeight + ADD_BOX_TALL <= list.clientHeight + form.offsetHeight);
  };
  useLayoutEffect(() => { if (roomy) measure.current(); }, [roomy, opened, ended, fromChat.length]);
  useEffect(() => {
    if (!roomy || !box.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure.current());
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [roomy, ready]);

  if (!scope) return <p className="px-3 py-2 text-[12.5px] text-ink-secondary">{t("workspacePane.noScope")}</p>;
  const notice = root ? rootStateNotice(root.state, true) : undefined;
  // The server answers these routes as absent for a caller who may not use them.
  const refused = Boolean(error) && !root && (error!.status === 403 || error!.status === 404);
  const older = onOlder && <FlButton small onClick={onOlder}>{t("filesWorkspace.allBotsSaved")}</FlButton>;
  const again = onRetry && <FlButton small kind="strong" onClick={onRetry}>{t("workspacePane.add.tryAgain")}</FlButton>;
  const rootName = root && !root.managed ? root.label || t("filesWorkspace.root") : t("workspacePane.botFolder", { bot });
  const crumbs = workspaceCrumbs(place.directory, rootName), folder = crumbs.at(-1)!.label;
  const here = found ? found.entries : listing?.entries ?? [];
  const failed = Boolean(error) && !here.length && !loading;
  // A file in the group of new ones is not listed twice.
  // One whose name is taken is in the question, not in the list.
  const stopped = adds.rows.filter(row => row.problem === "no-folder").map(row => row.path);
  const problems = adds.rows.filter(row => row.problem !== "no-folder" && (row.state === "failed" || (row.state === "clash" && adds.busy)));
  const group = !found && !listing ? [] : adds.rows.filter(row => row.state !== "failed" && row.state !== "clash");
  const inGroup = new Set(group.flatMap(row => (row.relativePath && row.state === "added" ? [row.relativePath] : [])));
  const chatFiles = found || place.directory || group.length || !listing ? NO_CHAT_FILES : fromChat;
  const sent = listing && !place.directory && root?.sentFiles && sameScope(root.scope, scope) ? root.sentFiles : [];
  for (const file of chatFiles) inGroup.add(file.entry.relativePath);
  const entries = here.filter(entry => !inGroup.has(entry.relativePath));
  const empty = !loading && !entries.length && !group.length && !problems.length && !chatFiles.length && !sent.length;
  const showIn = t(showInFolderKey(globalThis.window?.muragebox?.platform));
  const reveal = onRevealFolder && root?.displayPath ? <button type="button" className="fl-link" onClick={() => void onRevealFolder(scope)}>{showIn}</button> : null;
  const fileAction = async (entry: WorkspaceEntry, action: "open" | "reveal" | "download") => {
    const current = generation.current;
    try {
      if (action === "download") return await downloadWorkspaceFile(scope, entry.relativePath);
      if (!canSaveEntry(entry)) {
        const probe = await probeWorkspaceRevision(api, scope, entry.relativePath);
        if (generation.current !== current || !box.current) return;
        if (probe.state !== "found" || !canSaveEntry(probe.entry)) throw new Error(t("filesWorkspace.nativeUnavailable"));
        entry = probe.entry;
      }
      await nativeAction?.(scope, entry, action);
    } catch (reason) {
      if (current === generation.current) setError({ text: reasonText(reason, t("workspacePane.actionError")) });
    }
  };
  const row = (entry: WorkspaceEntry, thumb?: string, file?: ChatFile) => <TreeRow key={entry.relativePath} native={Boolean(nativeAction)} onAction={action => void fileAction(entry, action)} entry={entry} thumb={thumb} readable={file?.name} mark={file?.mark} now={now} showPath={Boolean(found)} active={entry.relativePath === active} kept={kept.has(entry.relativePath)} onFolder={() => navigate(entry.relativePath, entry.folderId)} onOpen={(mode, pin) => onOpen(entry, mode, pin)} />;
  const path = place.directory && !found && (
    <nav aria-label={t("workspacePane.breadcrumb")} className="fl-crumbs">
      {crumbs.map((crumb, index) => index === crumbs.length - 1 ? <b key={crumb.path} aria-current="location">{crumb.label}</b>
        : <Fragment key={crumb.path || "/"}><button type="button" onClick={() => navigate(crumb.path)}>{crumb.label}</button><ChevronRight aria-hidden="true" /></Fragment>)}
    </nav>
  );
  // Up and Down go from row to row, Home and End to the first and last; typing goes to the search.
  const onListKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".fl-hit")], index = rows.findIndex(item => item.closest("li")?.contains(event.target as Node));
    if (index < 0 || event.metaKey || event.ctrlKey || event.altKey) return;
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : null;
    if (next !== null) { event.preventDefault(); rows[next]?.focus(); }
    else if (event.key.length === 1 && event.key !== " ") box.current?.querySelector<HTMLElement>('input[type="search"]')?.focus();
  };
  const big = adding && !phone && empty && Boolean(listing) && !found && !adds.busy && !listing?.incomplete;
  const addBox = adding && queue && !phone && <AddBox form={big ? "big" : tall && roomy && !place.query ? "tall" : "low"} over={over} adds={adds} queue={queue} bot={bot} folder={folder} searching={Boolean(place.query)} onFiles={addTo} />;
  return (
    <div ref={box} className="fl fl-list">
      {ready && !plain && (
        <form role="search" aria-label={t("workspacePane.searchLabel")} className="fl-find" onSubmit={event => { event.preventDefault(); const query = draft.trim(); if (query) setPlace({ key: scopeKey, folderId, directory: place.directory, query }); }}>
          <Search aria-hidden="true" />
          <input type="search" aria-label={t("workspacePane.searchLabel")} value={draft} maxLength={200} placeholder={t("workspacePane.searchPlaceholder")} onChange={event => { if (event.target.value.trim()) setDraft(event.target.value); else { setDraft(event.target.value); setPlace({ key: scopeKey, folderId, directory: place.directory, query: "" }); } }} onKeyDown={event => { if (event.key === "ArrowDown") { const first = scroll.current?.querySelector<HTMLElement>(".fl-hit"); if (first) { event.preventDefault(); first.focus(); } } }} />
          {(draft || place.query) && <button type="button" className="fl-icon" aria-label={t("workspacePane.backToFolders")} title={t("workspacePane.backToFolders")} onClick={() => navigate(place.directory)}><X aria-hidden="true" /></button>}
        </form>
      )}
      <div className="max-h-[30%] overflow-y-auto">
        {!!all.skipped?.length && <p className="fl-strip" data-tone="warn" role="alert">
          <span>Folders can’t be added yet. Left out {all.skipped.join(", ")}</span>
          <button type="button" className="fl-icon" aria-label={t("workspacePane.add.takeOff", { name: all.skipped.join(", ") })} onClick={() => queue?.dismissSkipped()}><X aria-hidden="true" /></button>
        </p>}
        {all.rows.filter(row => row.state === "notice" || row.problem === "unheard").map(row => <p key={row.id} className="fl-strip" data-tone="warn" role="alert">
          <span>{row.warning === "unheard" || row.problem === "unheard" ? `“${row.relativePath}” · ${row.reason ?? t("workspacePane.add.problem.unheard")}`
            : <>{t("workspacePane.add.added")} “{row.relativePath}”. {row.warning === "folder-changed" ? "The folder moved or was replaced." : "Murage can’t confirm the file is still there."}</>}</span>
          {row.state === "failed" && canRetry(row.problem, row.keepBoth) && <FlButton small aria-label={t("workspacePane.add.tryAgainNamed", { name: row.path })} onClick={() => queue?.retry(row.id)}>{t("workspacePane.add.tryAgain")}</FlButton>}
          <button type="button" className="fl-icon" aria-label={t("workspacePane.add.takeOff", { name: row.relativePath! })} onClick={() => queue?.remove(row.id)}><X aria-hidden="true" /></button>
        </p>)}
        {stopped.length > 0 && <p className="fl-strip" data-tone="bad" role="alert">{t("projects.sheet.folderGone")} · {stopped.join(", ")}</p>}
      </div>
      {(big || failed) && path}
      {addBox}
      {notice ? <Middle data-testid="workspace-pane-state" data-code={root!.state} icon={root!.state === "remote" ? Monitor : Folder} title={t(rootStateTitle(root!.state)!)} text={t(notice, { library: t("filesWorkspace.allBotsSaved") })}>{root!.state === "unavailable" && again}{older}</Middle>
        : refused ? <Middle data-testid="workspace-pane-state" data-code="refused" icon={Lock} title={t("workspacePane.onComputer")} />
        : failed ? <Middle role="alert" icon={TriangleAlert} title={error!.gone ? error!.text : t("workspacePane.loadError")} text={error!.gone || error!.text === t("workspacePane.loadError") ? undefined : error!.text}>{again}</Middle>
        : !big && (
        <div ref={scroll} className={cn("fl-scroll", over && "fl-dim")} onKeyDown={onListKey}>
          <div ref={content} className="flow-root">
            {error && !failed && <p role="alert" className="fl-strip" data-tone="bad">{error.text}</p>}
            <p role="status" className="sr-only" data-testid="workspace-search-count">{found && !loading ? (found.entries.length === 1 ? t("workspacePane.matchesOne") : t("workspacePane.matches", { count: found.entries.length.toLocaleString() })) : ""}</p>
            {loading && !here.length && <p role="status" className="fl-note">{t("workspacePane.loading")}</p>}
            {ready && (
              <>
                {path}
                {problems.length > 0 && queue && <>
                  <div className="fl-group"><h4>{t("workspacePane.add.notAdded")}</h4></div>
                  <ul aria-label={t("workspacePane.add.notAdded")} className="fl-rows">
                    {problems.map(item => <AddingRow key={item.id} row={item} queue={queue} bot={bot} />)}
                  </ul>
                </>}
                {group.length > 0 && queue && <AddedGroup adds={adds} list={group} queue={queue} bot={bot} folder={folder} here={here} row={row} onAsk={onAdded && root ? files => onAdded(files, folder, root) : undefined} />}
                {(chatFiles.length > 0 || sent.length > 0) && (
                  <>
                    <div className="fl-group"><h4>{t("workspacePane.fromChat")}</h4></div>
                    <ul aria-label={t("workspacePane.fromChat")} data-testid="workspace-from-chat" className="fl-rows">
                      {sent.map(({ name, messageId }, index) => {
                        const Kind = kindIcon(name);
                        return <li key={messageId + "/" + index} className="fl-row">
                          <button type="button" className="fl-hit" onClick={() => onSource?.(scope, messageId)}>
                            <span className="fl-kind"><Kind aria-hidden="true" /></span>
                            <span className="fl-words"><FileName data-testid="workspace-row-name" name={name} /><small>{t("float.openChat")}</small></span>
                          </button>
                        </li>;
                      })}
                      {chatFiles.map(file => row(file.entry, undefined, file))}
                    </ul>
                    {sent.length > 0 && root?.moreSent && <FlButton small disabled={more} onClick={() => void loadMore(sent.length * 2)}>{t("workspacePane.showMore")}</FlButton>}
                  </>
                )}
                {found ? found.entries.length > 0 && <div className="fl-group"><h4>{found.entries.length === 1 ? t("workspacePane.namesMatchOne", { query: found.query }) : t("workspacePane.namesMatch", { count: found.entries.length.toLocaleString(), query: found.query })}</h4></div>
                  : group.length > 0 ? <div className="fl-group"><h4>{t("workspacePane.inThisFolder")}</h4></div>
                    : !place.directory && (
                      <>
                        <div className="fl-group"><h4>{root.managed ? rootName : t("workspacePane.chosenFolder")}</h4>{reveal}</div>
                        {!root.managed && root.displayPath && <p data-testid="workspace-pane-root" className="fl-path" title={root.displayPath}>{root.displayPath}</p>}
                      </>
                    )}
                {entries.length > 0 && <ul aria-label={found ? t("workspacePane.resultsList") : t("workspacePane.folderList", { folder })} className="fl-rows">{entries.map(entry => row(entry))}</ul>}
                {empty && (listing || found) && !listing?.incomplete && !found?.incomplete && <p className="fl-note">{found ? t("workspacePane.searchEmpty") : place.directory ? t("workspacePane.folderEmpty") : t("workspacePane.rootEmpty")}</p>}
                {found?.cursor && <p className="fl-note">{t("workspacePane.searchPartial", { scanned: found.scanned.toLocaleString() })}</p>}
                {found && !found.cursor && found.incomplete && <p className="fl-note">{t("workspacePane.searchSkipped")}</p>}
                {listing && !listing.cursor && listing.incomplete && <p className="fl-note">{t("workspacePane.folderTruncated")}</p>}
                {(found?.cursor || (!found && listing?.cursor)) && <FlButton small disabled={more} onClick={() => void loadMore()}>{found ? t("workspacePane.searchContinue") : t("workspacePane.showMore")}</FlButton>}
              </>
            )}
          </div>
        </div>
      )}
      {adding && queue && phone && <AddFoot adds={adds} queue={queue} bot={bot} folder={folder} onFiles={addTo} />}
      {adding && queue && <NameQuestion adds={adds} queue={queue} />}
      {over && createPortal(<div className="fl-target" />, box.current!.closest("aside")!)}
    </div>
  );
}
const NONE: ReadonlySet<string> = new Set();
/** A pause in typing this long starts the search. */
const SEARCH_PAUSE_MS = 250;
const NO_CHAT_FILES: readonly ChatFile[] = [];

/** What this window is adding or has just added, above the folder's own list. */
function AddedGroup({ adds, list, queue, bot, folder, here, row, onAsk }: {
  adds: Adds; list: readonly AddRow[]; queue: WorkspaceAdds; bot: string; folder: string; here: readonly WorkspaceEntry[]; row: (entry: WorkspaceEntry, thumb?: string) => ReactNode;
  onAsk?: (files: ReadonlyArray<{ relativePath: string; bytes: number }>) => void;
}) {
  const added = list.filter(item => item.state === "added");
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? list : list.slice(0, ADD_ROWS_SHOWN), rest = list.length - shown.length;
  return (
    <>
      <div className="fl-group">
        <h4>{adds.busy ? t("workspacePane.add.being") : t("workspacePane.add.just")}</h4>
        {!adds.busy && added.length > 0 && onAsk && <FlButton small icon={MessageSquare} onClick={async () => {
          try {
            if (await queue.verify(added[0]!.directory, added)) onAsk(added.map(item => ({ relativePath: item.relativePath!, bytes: item.file.size })));
          } catch { /* the next check can confirm the destination */ }
        }}>{added.length < adds.rows.length
          ? filesWord("workspacePane.add.askCountOne", "workspacePane.add.askCount", added.length, { bot })
          : t(added.length === 1 ? "workspacePane.add.askOne" : "workspacePane.add.ask", { bot })}</FlButton>}
      </div>
      {!adds.busy && <p role="status" className="sr-only">{filesWord("workspacePane.add.doneOne", "workspacePane.add.done", added.length, { folder })}</p>}
      <ul aria-label={t(adds.busy ? "workspacePane.add.being" : "workspacePane.add.just")} className="fl-rows">
        {shown.map(item => {
          if (item.state !== "added" || adds.busy) return <AddingRow key={item.id} row={item} queue={queue} bot={bot} />;
          return row(here.find(entry => entry.relativePath === item.relativePath) ?? { name: fileName(item.relativePath!), relativePath: item.relativePath!, kind: "file", state: "local", bytes: item.file.size, modifiedAt: item.addedAt, revision: "added" as WorkspaceEntry["revision"] }, item.thumb);
        })}
      </ul>
      {rest > 0 && <FlButton small onClick={() => setExpanded(true)}>{t("workspacePane.add.andMore", { count: rest.toLocaleString() })}</FlButton>}
    </>
  );
}

function TreeRow({ entry, native, onAction, thumb, readable, mark, now, showPath, active, kept, onFolder, onOpen }: {
  native: boolean; onAction: (action: "open" | "reveal" | "download") => void;
  entry: WorkspaceEntry; thumb?: string; /** A readable name the app has for it; the exact file name then stands under it. */ readable?: string; mark?: ChatFile["mark"]; now: number; showPath: boolean; active: boolean; kept: boolean; onFolder: () => void; onOpen: (mode: "preview" | "edit", pin?: boolean) => void;
}) {
  const folder = entry.kind === "directory" && entry.state === "local";
  // A search answers without revisions, so there a plain local file is one that can be opened; opening looks it up again.
  const openable = canSaveEntry(entry) || (showPath && entry.kind === "file" && entry.state === "local");
  const note = entryNotice(entry);
  const markdown = openable && documentKindForPath(entry.relativePath) === "markdown";
  // Two lines: the name, then what it is. A row that cannot be read says why instead of what it is.
  const slash = entry.relativePath.lastIndexOf("/");
  const directory = showPath && slash >= 0 ? entry.relativePath.slice(0, slash + 1) : "";
  const about = note ? t(note) : folder ? "" : [t(entryKindKey(entry)), entry.bytes !== undefined ? formatFileSize(entry.bytes) : "", entry.modifiedAt ? fileWhen(entry.modifiedAt, now) : ""].filter(Boolean).join(" · ");
  const facts = [entry.bytes !== undefined ? formatFileSize(entry.bytes) : "", entry.modifiedAt ? fileWhen(entry.modifiedAt, now) : ""].filter(Boolean).join(" · ");
  const aboutId = useId(), markId = useId(), line = [directory, about].filter(Boolean).join(directory && about ? " · " : "");
  const Kind = folder ? Folder : kindIcon(entry.name);
  const onFileKey = (event: ReactKeyboardEvent) => {
    if (!native || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const action = event.key === "Enter" ? "reveal" : event.key.toLowerCase() === "o" ? "open" : null;
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) onAction(action);
  };
  const inner = (
    <>
      {thumb ? <DesktopImg className="fl-kind" src={thumb} alt="" draggable={false} /> : <span className="fl-kind"><Kind aria-hidden="true" /></span>}
      <span className="fl-words">
        {readable ? (
          <>
            <span className="fl-name" title={readable}>{readable}</span>
            <small className="fl-exact"><FileName data-testid="workspace-row-name" name={entry.name} title={entry.relativePath} />{facts && <span>· {facts}</span>}</small>
            <span id={aboutId} hidden>{line}</span>
          </>
        ) : (
          <>
            <FileName data-testid="workspace-row-name" name={entry.name} title={entry.relativePath} />
            {line && <small id={aboutId}>{line}</small>}
          </>
        )}
      </span>
      {mark && <span id={markId} className="fl-mark">{t(mark === "new" ? "workspacePane.markNew" : "workspacePane.markChanged")}</span>}
    </>
  );
  return (
    <li data-workspace-path={entry.relativePath} data-kind={entry.kind} data-folder={folder || undefined} data-on={active || undefined} className="fl-row">
      {folder ? <button type="button" className="fl-hit" aria-label={t("workspacePane.openFolder", { name: entry.name })} aria-describedby={line ? aboutId : undefined} title={entry.relativePath} onClick={onFolder}>{inner}<ChevronRight aria-hidden="true" /></button>
        : openable ? <button type="button" className="fl-hit" onKeyDown={onFileKey} aria-current={active || undefined} aria-label={t("workspacePane.openPreview", { name: readable ? `${readable}, ${entry.name}` : entry.name })} aria-describedby={mark ? `${aboutId} ${markId}` : aboutId} title={`${entry.relativePath} · ${formatFileSize(entry.bytes ?? 0)}`} onClick={() => onOpen("preview")}>{inner}</button>
          : <span className="fl-still" title={entry.relativePath}>{inner}</span>}
      {openable && (
        <span className="fl-row-acts">
          {markdown && <button type="button" className="fl-icon" aria-label={t("workspacePane.openEdit", { name: entry.name })} title={t("workspacePane.edit")} onClick={() => onOpen("edit")}><Pencil aria-hidden="true" /></button>}
          <button type="button" className="fl-icon" aria-pressed={kept || undefined} aria-label={`${t(kept ? "workspacePane.keptOpen" : "workspacePane.keepOpen")}: ${entry.name}`} title={t(kept ? "workspacePane.keptOpen" : "workspacePane.keepOpen")} onClick={() => onOpen("preview", true)}><Pin aria-hidden="true" /></button>
          <button type="button" className="fl-icon" aria-label={`${t("workspacePane.download")}: ${entry.name}`} title={t("workspacePane.download")} onClick={() => onAction("download")}><Download aria-hidden="true" /></button>
          {native && <DotsMenu className="fl-icon" label={`${t("workspacePane.more")}: ${entry.name}`} entries={[
            { key: "open", icon: ExternalLink, label: t("filesWorkspace.openInApp"), onPick: () => onAction("open") },
            { key: "reveal", icon: FolderOpen, label: t(showInFolderKey(globalThis.window?.muragebox?.platform)), onPick: () => onAction("reveal") },
          ]} />}
        </span>
      )}
    </li>
  );
}

// ── Tabs ─────────────────────────────────────────────────────────────────

function TabStrip({ pane, dispatch, currentScope, labelForScope, botName }: {
  pane: WorkspacePaneState; dispatch: WorkspacePaneDispatch; currentScope: WorkspaceScopeRef | null; labelForScope: (scope: WorkspaceScopeRef) => string; botName: (scope: WorkspaceScopeRef) => string;
}) {
  if (!pane.tabs.length) return null;
  return (
    <div data-testid="workspace-pane-tabs" className="fl-tabs" style={{ gridTemplateColumns: `repeat(${pane.tabs.length}, max-content)` }}>
      <div role="tablist" aria-label={t("workspacePane.tabs")} className="grid" style={{ gridColumn: "1 / -1", gridRow: 1, gridTemplateColumns: "subgrid" }}>
      {pane.tabs.map(tab => {
        const name = fileName(tab.relativePath);
        const activeTab = tab.id === pane.activeTabId, Kind = kindIcon(name), dot = name.lastIndexOf("."), [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
        const foreign = !currentScope || tab.scope.botId !== currentScope.botId || tab.scope.threadId !== currentScope.threadId;
        const label = tab.dirty ? t("workspacePane.unsavedTab", { name }) : tab.mode === "preview" && !tab.pinned ? t("workspacePane.previewTab", { name }) : name;
        return (
          <div key={tab.id} data-testid="workspace-tab" data-tab-id={tab.id} data-dirty={tab.dirty || undefined} data-preview={tab.mode === "preview" && !tab.pinned ? "true" : undefined} data-on={activeTab || undefined} className="fl-tab">
            <button
              type="button"
              role="tab"
              id={`workspace-file-tab-${tab.id}`}
              aria-controls={`workspace-file-panel-${tab.id}`}
              tabIndex={activeTab || (!pane.activeTabId && tab === pane.tabs[0]) ? 0 : -1}
              aria-selected={activeTab}
              aria-label={foreign ? `${label}: ${t("workspacePane.fromConversation", { scope: labelForScope(tab.scope) })}` : label}
              title={foreign ? `${tab.relativePath}: ${t("workspacePane.fromConversation", { scope: labelForScope(tab.scope) })}` : tab.relativePath}
              onClick={() => dispatch({ type: "activate", id: tab.id })}
              onKeyDown={event => {
                if (event.key === "Delete") { event.preventDefault(); closeFileTab(pane, dispatch, tab.id); return; }
                const index = pane.tabs.indexOf(tab);
                const next = event.key === "Home" ? 0 : event.key === "End" ? pane.tabs.length - 1 : event.key === "ArrowRight" ? (index + 1) % pane.tabs.length : event.key === "ArrowLeft" ? (index + pane.tabs.length - 1) % pane.tabs.length : -1;
                if (next < 0) return;
                event.preventDefault();
                const target = pane.tabs[next]!;
                dispatch({ type: "activate", id: target.id });
                document.getElementById(`workspace-file-tab-${target.id}`)?.focus();
              }}
            >
              <Kind aria-hidden="true" />
              <span className="fl-tab-name"><span>{stem}</span><span>{ending}</span></span>
              {foreign && <em>· {botName(tab.scope)}</em>}
              {tab.mode === "edit" ? <Pencil aria-hidden="true" /> : tab.pinned && <Pin aria-hidden="true" />}
              {tab.dirty && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />}
            </button>
          </div>
        );
      })}
      </div>
      {pane.tabs.map((tab, index) => <button key={tab.id} type="button" className="fl-icon" style={{ gridRow: 1, gridColumn: index + 1 }} aria-label={t("workspacePane.closeTab", { name: fileName(tab.relativePath) })} onClick={() => closeFileTab(pane, dispatch, tab.id)}><X aria-hidden="true" /></button>)}
    </div>
  );
}

// ── Document ─────────────────────────────────────────────────────────────

type Load =
  | { status: "loading" }
  | { status: "ready"; read: WorkspaceReadResult }
  | { status: "editor"; entry: EditorEntry; read: WorkspaceReadResult }
  | { status: "binary"; entry: WorkspaceEntry | null }
  | { status: "image"; url: string | null; entry: WorkspaceEntry | null }
  | { status: "error"; code: string | null; message: string; entry: WorkspaceEntry | null };

const READ_ERROR_KEY: Record<string, LocaleKey> = {
  "too-large": "workspacePane.readError.tooLarge",
  "unsupported-encoding": "workspacePane.readError.encoding",
  "not-found": "workspacePane.readError.missing",
  "scope-unavailable": "workspacePane.readError.scope",
  "no-dedicated-workspace": "workspacePane.readError.scope",
  "remote-workspace": "workspacePane.readError.scope",
  "unavailable": "workspacePane.readError.scope",
};

export function readErrorMessage(code: string | null, name: string, message?: string): string {
  const key = code ? READ_ERROR_KEY[code] : undefined;
  if (key) return t(key);
  return message || t("workspacePane.readError", { name });
}

function WorkspaceDocument({ tab, api, dispatch, editorFor, editors, nativeAction, botName, probeMs, refreshToken, wide = false, readable, onVersion, onSend, chatHidden = false, back }: {
  tab: WorkspaceTab; api: ApiCall; dispatch: WorkspacePaneDispatch;
  editorFor: (tab: WorkspaceTab, read: WorkspaceReadResult) => Promise<EditorEntry>;
  editors: { current: Map<string, EditorEntry> };
  nativeAction?: WorkspaceNativeAction; botName: (scope: WorkspaceScopeRef) => string; probeMs: number;
  /** The pane's Refresh: it also reads again a document that could not be read (SE33). */
  refreshToken: number;
  /** On a full page there is room for a picture beside each button's word. */
  wide?: boolean;
  /** A readable name the app has for it, said above the exact one. */
  readable?: string;
  /** Opens one saved copy of the file. */
  onVersion?: (artifactId: string) => void;
  /** Puts the file on the chat's next message; only for a file of the chat in front. False: it could not. */
  onSend?: (relativePath: string, bytes: number) => Promise<boolean>;
  /** The chat is not on screen, so the panel says that the file is on the message. */
  chatHidden?: boolean;
  /** The way back to the list, where the list is not on screen. */
  back?: ReactNode;
}) {
  useSanitizerReady(); // markup made before the sanitizer loaded is empty: draw again when it arrives
  const name = fileName(tab.relativePath);
  const kind = documentKindForPath(tab.relativePath), isPdf = /\.pdf$/i.test(name);
  const identity = tabIdentity(tab);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [notice, setNotice] = useState<string | null>(null), [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [rendered, setRendered] = useState(true);
  const [copyName, setCopyName] = useState<string | null>(null), [savedCopies, setSavedCopies] = useState(0);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const now = useRelativeNow();
  // Size and date as last seen on disk: from the read, then from every probe, so a save here or by the bot moves them.
  const [seen, setSeen] = useState<{ bytes?: number; modifiedAt?: number } | null>(null);

  // Load, or adopt the editor this tab already has.
  useEffect(() => {
    const current = ++generation.current;
    const live = () => current === generation.current;
    setSeen(null);
    const existing = editors.current.get(tab.id);
    if (tab.mode === "edit" && existing && existing.key === tabKey(tab)) {
      const state = existing.session.getState();
      setLoad({ status: "editor", entry: existing, read: { ...identity, revision: state.baseRevision, encoding: "utf-8", bom: state.bom, newline: state.newline, bytes: 0, modifiedAt: 0, content: state.savedContent } });
      return;
    }
    const controller = new AbortController();
    setLoad({ status: "loading" });
    void (async () => {
      if (kind === "binary" || kind === "image") {
        // No text read for these: the folder listing supplies the identity
        // that Open in app / Show in folder and the image route need.
        const probe = await probeWorkspaceRevision(api, identity.scope, identity.relativePath, controller.signal);
        if (!live()) return;
        const entry = probe.state === "found" && canSaveEntry(probe.entry) ? probe.entry : null;
        if (probe.state !== "unknown") setMissing(probe.state === "missing");
        if (kind === "binary" || !entry?.revision) { setLoad(kind === "binary" ? { status: "binary", entry } : { status: "image", url: null, entry }); return; }
        try {
          const resolved = await api(MEDIA_ROUTES.resolve, { method: "POST", body: JSON.stringify({ ref: { source: "workspace", scope: identity.scope, relativePath: identity.relativePath, revision: entry.revision } }), signal: controller.signal }) as MediaResolveResponse;
          if (live()) setLoad({ status: "image", url: resolved.asset?.kind === "image" && resolved.asset.availability === "ready" && typeof resolved.url === "string" ? resolved.url : null, entry });
        } catch { if (live()) setLoad({ status: "image", url: null, entry }); }
        return;
      }
      try {
        const read = await readWorkspaceFile(api, identity.scope, identity.relativePath, controller.signal);
        if (!live()) return;
        setMissing(false);
        setSeen({ bytes: read.bytes, modifiedAt: read.modifiedAt });
        if (tab.mode === "edit" && kind === "markdown") {
          const entry = await editorFor(tab, read);
          if (!live()) return;
          setLoad({ status: "editor", entry, read });
        } else setLoad({ status: "ready", read });
      } catch (reason) {
        if (!live() || controller.signal.aborted) return;
        const failure = saveFailureFrom(reason);
        const message = readErrorMessage(failure.code, name, failure.message);
        setLoad({ status: "error", code: failure.code, message, entry: null });
        // "Open it in its app or show it in its folder" needs the file's identity, which only its listing still has.
        if (failure.code !== "too-large" && failure.code !== "unsupported-encoding") return;
        const probe = await probeWorkspaceRevision(api, identity.scope, identity.relativePath, controller.signal);
        if (live() && probe.state === "found" && canSaveEntry(probe.entry)) setLoad({ status: "error", code: failure.code, message, entry: probe.entry });
      }
    })();
    return () => controller.abort();
    // The tab is keyed by id; mode and identity are what can change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.mode, tab.scope.botId, tab.scope.threadId, tab.relativePath, attempt]);

  // Notice external changes: probe the folder for the file's revision, and
  // only when it moved, read the file and hand it over. The session decides
  // between a quiet reload and a conflict; a preview simply shows the new text.
  const loadRef = useRef(load);
  loadRef.current = load;
  // A read refused as "changed while it was being read. Refresh and try again"
  // names the pane's Refresh: that button reads the failed document again.
  // A loaded document is left alone (an editor keeps its own state), but a PDF is read again: nothing else notices a new one.
  const seenRefresh = useRef(refreshToken);
  useEffect(() => {
    if (seenRefresh.current === refreshToken) return;
    seenRefresh.current = refreshToken;
    if (loadRef.current.status === "error" || isPdf) setAttempt(value => value + 1);
  }, [refreshToken]);
  const pageVisible = usePageVisible();
  const probeOnShow = useRef(false);
  useEffect(() => {
    if (load.status !== "ready" && load.status !== "editor") return;
    // Hidden: no interval at all. The probe used to skip its work while
    // hidden (below) but the timer still woke every tick.
    if (!pageVisible) probeOnShow.current = true;
    if (!pageVisible) return;
    let stopped = false, inFlight = false;
    const probe = async () => {
      if (stopped || inFlight || typeof document !== "undefined" && document.hidden) return;
      inFlight = true;
      try {
        const current = loadRef.current;
        if (current.status !== "ready" && current.status !== "editor") return;
        const known = current.status === "editor" ? current.entry.session.getState().baseRevision : current.read.revision;
        const result = await probeWorkspaceRevision(api, identity.scope, identity.relativePath);
        if (stopped) return;
        if (result.state === "missing") { setMissing(true); return; }
        if (result.state !== "found" || !result.entry.revision) return;
        setMissing(false);
        const { bytes, modifiedAt } = result.entry;
        setSeen(previous => (previous?.bytes === bytes && previous?.modifiedAt === modifiedAt ? previous : { bytes, modifiedAt }));
        if (result.entry.revision === known) return;
        const read = await readWorkspaceFile(api, identity.scope, identity.relativePath);
        if (stopped) return;
        const latest = loadRef.current;
        if (latest.status === "editor") {
          latest.entry.controller.observeDisk({ revision: read.revision, content: read.content, bom: read.bom, newline: read.newline });
        } else if (latest.status === "ready" && latest.read.revision !== read.revision) {
          setLoad({ status: "ready", read });
          setNotice(t("workspacePane.reloaded"));
        }
      } catch { /* a failed probe claims nothing; the next one asks again */ }
      finally { inFlight = false; }
    };
    // An editor adopted from an earlier look has no size or date yet; ask now. A save moves both; ask then too.
    const session = loadRef.current.status === "editor" ? loadRef.current.entry.session : null;
    if (probeOnShow.current || (loadRef.current.status === "editor" && !loadRef.current.read.modifiedAt)) { probeOnShow.current = false; void probe(); }
    let base = session?.getState().baseRevision;
    const unsubscribe = session?.subscribe(() => { const next = session.getState().baseRevision; if (next !== base) { base = next; void probe(); } });
    const timer = setInterval(() => { void probe(); }, probeMs);
    const onFocus = () => { void probe(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { stopped = true; unsubscribe?.(); clearInterval(timer); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load.status, tab.id, probeMs, pageVisible, savedCopies]);

  const fileKey = tabKey(tab);
  useEffect(() => {
    const restored = () => {
      setSavedCopies(value => value + 1);
      // Keep an editor's conflict handling if typing resumed while Restore was in flight.
      if (loadRef.current.status === "editor") probeOnShow.current = true;
      else setAttempt(value => value + 1);
    };
    fileRestored.addEventListener(fileKey, restored);
    return () => fileRestored.removeEventListener(fileKey, restored);
  }, [fileKey]);

  const act = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    // Save a copy / Save this version refused as root-changed: the server line says "Refresh", which does not retry these; Save does (SE33).
    try { await operation(); } catch (reason) { setError(saveFailureFrom(reason).code === "root-changed" ? t("markdownEditor.saveError.folderChanged") : reasonText(reason, t("workspacePane.actionError"))); } finally { setBusy(false); }
  };
  const read = load.status === "ready" || load.status === "editor" ? load.read : null;
  const currentText = () => (load.status === "editor" ? load.entry.session.getState().draft : read?.content ?? "");
  const currentBom = () => (load.status === "editor" ? load.entry.session.getState().bom : read?.bom ?? false);
  const diskRevision = load.status === "editor" ? load.entry.session.getState().baseRevision : read?.revision ?? null;
  const dirty = tab.dirty;
  const entryForVersion = (): WorkspaceEntry | null => diskRevision && read
    ? { name, relativePath: tab.relativePath, kind: "file", state: "local", bytes: read.bytes, modifiedAt: read.modifiedAt, revision: diskRevision }
    : null;

  const saveVersion = () => act(async () => {
    const entry = entryForVersion();
    if (!entry) return;
    const saved = await saveWorkspaceVersion(api, identity.scope, entry);
    setNotice(t("workspacePane.savedVersion", { name: saved.artifact.name }));
    setSavedCopies(value => value + 1);
  });
  const saveCopy = (path: string) => act(async () => {
    const relativePath = path.trim();
    if (!isWorkspaceRelativePath(relativePath)) { setError(t("workspacePane.saveCopyInvalid")); return; }
    try {
      await writeWorkspaceFile(api, { scope: identity.scope, relativePath, baseRevision: null, requestId: globalThis.crypto?.randomUUID?.() ?? `copy-${Date.now()}`, content: currentText(), bom: currentBom() });
    } catch (reason) {
      if (saveFailureFrom(reason).code === "already-exists") { setError(t("workspacePane.saveCopyExists", { path: relativePath })); return; }
      throw reason;
    }
    setCopyName(null);
    setNotice(t("workspacePane.savedCopy", { path: relativePath }));
    dispatch({ type: "open", scope: identity.scope, relativePath, mode: "preview", pin: true });
  });
  const download = () => {
    // Not read as text here: its own bytes, from the computer it is on.
    if (!read) { void act(() => downloadWorkspaceFile(identity.scope, tab.relativePath)); return; }
    const text = currentText();
    const blob = new Blob([currentBom() ? "﻿" + text : text], { type: "text/plain;charset=utf-8" });
    // Over 25 MB inside the phone app is refused with a sentence; show it.
    void saveBlob(blob, name).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  const native = (action: "open" | "reveal") => act(async () => {
    if (!nativeAction) return;
    const entry = entryForVersion() ?? (load.status === "binary" || load.status === "image" || load.status === "error" ? load.entry : null);
    if (!entry) throw new Error(t("filesWorkspace.nativeUnavailable"));
    await nativeAction(identity.scope, entry, action);
  });

  const markdown = kind === "markdown";
  const plain = load.status === "ready" && kind === "text" ? load.read.content : null;
  const table = useMemo(() => (plain !== null && isTableText(tab.relativePath) ? parseTable(tab.relativePath, plain) : null), [plain, tab.relativePath]);
  const canSaveCopy = markdown && read !== null;
  // What the head says comes from the read itself, or for a file Murage does not read, from its folder's listing.
  const entry = load.status === "binary" || load.status === "image" || load.status === "error" ? load.entry : null;
  const bytes = seen?.bytes ?? entry?.bytes, modifiedAt = seen?.modifiedAt ?? entry?.modifiedAt;
  const canNative = Boolean(nativeAction) && (read !== null || entry !== null);
  const showIn = t(showInFolderKey(globalThis.window?.muragebox?.platform));
  const nativeButtons = (small?: boolean) => canNative && (
    <>
      <FlButton kind="strong" small={small} icon={wide && !small ? ExternalLink : undefined} data-native-action="open" disabled={busy} onClick={() => void native("open")}>{t("filesWorkspace.openInApp")}</FlButton>
      {!small && canDownload && <FlButton icon={wide ? Download : undefined} disabled={busy} onClick={download}>{t("workspacePane.download")}</FlButton>}
      <FlButton small={small} icon={wide && !small ? FolderOpen : undefined} data-native-action="reveal" disabled={busy} onClick={() => void native("reveal")}>{showIn}</FlButton>
    </>
  );
  // A picture has its own Download, of the bytes on screen, in its viewer.
  const canDownload = read !== null || ((load.status === "binary" || load.status === "error") && entry !== null && !missing);
  const kept = tab.pinned || tab.mode === "edit";
  const sendIt = () => act(async () => {
    if (!onSend || !await onSend(tab.relativePath, bytes ?? 0).catch(() => false)) throw new Error(t("workspacePane.sendFailed"));
    if (chatHidden) setNotice(t("workspacePane.sendAdded"));
  });
  const menu: MenuEntry[] = [
    // The bot reads the file itself, so text that is not saved yet would not reach it.
    ...(onSend && (read || entry) && !missing ? [{ key: "send", icon: Send, label: t("workspacePane.sendTo", { bot: botName(identity.scope) }), help: t(dirty ? "markdownEditor.status.dirty" : "workspacePane.sendToHint"), disabled: busy || dirty, onPick: () => void sendIt() }] : []),
    ...(markdown && tab.mode === "preview" && read ? [{ key: "edit", icon: Pencil, label: t("workspacePane.edit"), onPick: () => dispatch({ type: "setMode", id: tab.id, mode: "edit" }) }] : []),
    ...(read ? [{ key: "version", icon: Save, label: t("workspacePane.saveVersion"), help: t(dirty ? "markdownEditor.status.dirty" : "workspacePane.saveVersionHint"), disabled: busy || dirty || !diskRevision, onPick: () => void saveVersion() }] : []),
    ...(canSaveCopy ? [{ key: "copy", icon: Copy, label: t("workspacePane.saveCopy"), disabled: busy, onPick: () => setCopyName(copyPath(tab.relativePath)) }] : []),
  ];
  const pdf = load.status === "binary" && isPdf && !missing ? load.entry : null;
  const cannotShow = (title: string) => (
    <Middle icon={kindIcon(name)} title={title} text={canNative && !missing ? t("workspacePane.stillThere") : undefined}>{canNative && !missing && nativeButtons(true)}</Middle>
  );
  return (
    <article data-testid="workspace-document" data-tab-id={tab.id} data-mode={tab.mode} data-dirty={tab.dirty || undefined} data-preview={kept ? undefined : "true"} aria-label={tab.relativePath} className="fl fl-doc">
      <div className="fl-doc-head">
        {back}
        {readable ? <><h3><span className="fl-name" title={readable}>{readable}</span></h3><p><FileName name={name} title={tab.relativePath} /></p></> : <h3><FileName name={name} title={tab.relativePath} /></h3>}
        <p data-testid="workspace-document-facts">{[t(entryKindKey({ name, relativePath: tab.relativePath, kind: "file", state: "local" })), bytes === undefined ? "" : formatFileSize(bytes), modifiedAt ? changedWhen(modifiedAt, now) : ""].filter(Boolean).join(" · ")}</p>
        <div className="fl-bar">
          {nativeButtons() || (canDownload && <FlButton icon={wide ? Download : undefined} disabled={busy} onClick={download}>{t("workspacePane.download")}</FlButton>)}
          <FlButton icon={Pin} aria-pressed={kept} disabled={tab.mode === "edit"} aria-label={t(kept ? "workspacePane.keptOpen" : "workspacePane.keepOpen")} title={t(kept ? "workspacePane.keptOpen" : "workspacePane.keepOpen")} onClick={() => dispatch({ type: kept ? "unpin" : "pin", id: tab.id })}>{wide ? t(kept ? "workspacePane.keptOpen" : "workspacePane.keepOpen") : undefined}</FlButton>
          <DotsMenu entries={menu} label={t("workspacePane.more")} />
        </div>
      </div>
      {markdown && (
        <div role="group" aria-label={t("workspacePane.viewLabel")} className="fl-views">
          {([[true, "workspacePane.rendered"], [false, "workspacePane.source"]] as const).map(([value, words]) => (
            <button key={words} type="button" aria-pressed={tab.mode === "preview" && rendered === value} disabled={dirty} title={dirty ? t("markdownEditor.status.dirty") : undefined} onClick={() => { setRendered(value); dispatch({ type: "setMode", id: tab.id, mode: "preview" }); }}>{t(words)}</button>
          ))}
          <button type="button" data-testid="workspace-document-edit" aria-pressed={tab.mode === "edit"} disabled={load.status === "error" || load.status === "loading"} onClick={() => dispatch({ type: "setMode", id: tab.id, mode: "edit" })}>{t("workspacePane.edit")}</button>
        </div>
      )}
      {copyName !== null && (
        <form className="fl-form" onSubmit={event => { event.preventDefault(); void saveCopy(copyName); }}>
          <label>{t("workspacePane.saveCopyPrompt")}<input autoFocus value={copyName} maxLength={2048} onChange={event => setCopyName(event.target.value)} /></label>
          <FlButton kind="strong" small type="submit" disabled={busy || !copyName.trim()}>{t("workspacePane.saveCopy")}</FlButton>
          <FlButton kind="quiet" small onClick={() => setCopyName(null)}>{t("workspacePane.closeUnsaved.cancel")}</FlButton>
        </form>
      )}
      {notice && <p role="status" data-testid="workspace-document-notice" className="fl-strip">{notice}</p>}
      {error && <p role="alert" className="fl-strip" data-tone="bad">{error}</p>}
      {missing && <p role="alert" data-testid="workspace-document-missing" className="fl-strip" data-tone="warn">{t(dirty ? "workspacePane.missingOnDiskDraft" : "workspacePane.missingOnDisk")}</p>}
      {load.status === "ready" && kind === "html" && <p role="note" className="fl-strip"><Lock aria-hidden="true" /><span>{t("workspacePane.htmlNote")}{canNative && ` ${t("workspacePane.htmlNoteApp")}`}</span></p>}

      {load.status === "editor" ? (
        <div className="fl-edit">
          <LazyBoundary inline onRetry={Editor.retry}>
            <Suspense fallback={<p role="status" className="text-[12.5px] text-ink-secondary">{t("workspacePane.opening", { name })}</p>}>
              <MarkdownEditor controller={load.entry.controller} title={tab.relativePath} />
            </Suspense>
          </LazyBoundary>
        </div>
      ) : (
        <div className="fl-view" role="region" aria-label={t("workspacePane.htmlFrame", { name })} tabIndex={0} data-paper={load.status === "ready" ? (kind === "html" ? "page" : table ? "table" : undefined) : undefined} data-dark={(load.status === "image" && Boolean(load.url)) || undefined}>
          {load.status === "loading" && <p role="status" className="fl-mid">{t("workspacePane.opening", { name })}</p>}
          {load.status === "error" && (
            <Middle icon={kindIcon(name)} role="alert" data-testid="workspace-document-error" data-code={load.code ?? undefined} title={load.message}>
              {/* The server's line for this one says to refresh, so Refresh is right under it. */}
              {load.code === "root-changed" && <FlButton small kind="strong" onClick={() => setAttempt(value => value + 1)}>{t("workspacePane.refresh")}</FlButton>}
              {load.entry && nativeButtons(true)}
            </Middle>
          )}
          {load.status === "binary" && !pdf && <LocalMedia scope={identity.scope} path={identity.relativePath} fallback={cannotShow(t("workspacePane.binary"))} />}
          {pdf && (
            <LazyBoundary inline onRetry={Pdf.retry}>
              <Suspense fallback={<p role="status" className="fl-mid">{t("workspacePane.opening", { name })}</p>}>
                <Pdf.Component key={pdf.revision} scope={identity.scope} path={identity.relativePath} bytes={pdf.bytes ?? 0} name={name}
                  cannot={cannotShow(t("workspacePane.pdfUnavailable"))} tooLarge={<Middle icon={kindIcon(name)} title={t("workspacePane.readError.tooLarge")}>{nativeButtons(true)}</Middle>} />
              </Suspense>
            </LazyBoundary>
          )}
          {load.status === "image" && (load.url
            ? <ImageMedia item={{ id: tabKey(tab), src: load.url, name, alt: t("workspacePane.imageLabel", { name }), source: "workspace", download: true }} imgClassName="max-h-full max-w-full rounded-md object-contain" />
            : cannotShow(t("workspacePane.imageUnavailable")))}
          {load.status === "ready" && kind === "markdown" && (rendered
            ? <div data-testid="workspace-markdown-preview" className="fl-prose"><ChatMarkdown text={load.read.content} scope={identity.scope} /></div>
            : <pre data-testid="workspace-source-preview" className="fl-code">{load.read.content}</pre>)}
          {load.status === "ready" && kind === "html" && <SandboxedFrame title={t("workspacePane.htmlFrame", { name })} sandbox="" referrerPolicy="no-referrer" html={artifactPreviewHtml(load.read.content)} />}
          {load.status === "ready" && kind === "text" && (table ? <TableView key={load.read.revision} table={table} /> : <LinesView content={load.read.content} />)}
        </div>
      )}
      <div className="fl-more">
        {onVersion && <OlderVersions disabled={busy || dirty} revision={missing ? undefined : diskRevision ?? undefined} scope={identity.scope} relativePath={tab.relativePath} api={api} stamp={`${savedCopies} ${refreshToken}`} now={now} onOpen={onVersion} />}
        <Fold title={t("workspacePane.about")}>
          <AboutFile scope={identity.scope} relativePath={tab.relativePath} bot={botName(identity.scope)} api={api} bytes={bytes} modifiedAt={modifiedAt} now={now} canSave={read !== null} />
        </Fold>
      </div>
    </article>
  );
}
