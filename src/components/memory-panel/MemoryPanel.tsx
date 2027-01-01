// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What one bot keeps in mind, beside the chat (design memory-files-2 sections 2, 4 and 5; pictures m-*.png): plain sentences, one search
// that answers while you type, one filter button, and All details for everything the older screen showed. It draws on the server's answer:
// a caller the server refuses sees one sentence and no rows.
import { imeComposing } from "@/lib/composer-enter";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowLeft, Brain, CircleHelp, Maximize2, Minimize2, MoreHorizontal, Pin, RefreshCw, Search, Settings, TriangleAlert, Upload, Users, X } from "lucide-react";
import { api, useStore } from "@/state/store";
import { usePageVisible } from "@/lib/page-visible";
import { inspectDraft, useMemoryRefresh } from "@/lib/use-memory-waiting";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { errorSentence } from "@/lib/memory-review";
import { indexNoteSentence, workerSentence } from "@/lib/memory-words";
import { groupRows, isGrouped, learningLine, marked, panelState, PLAIN, readDetails, rowMeta, rowText, whenWords, writeDetails, type PanelFilters } from "@/lib/memory-panel";
import { useDesktopSurface } from "@/lib/use-surface";
import { useKeyboardHints } from "@/lib/use-keyboard-hints";
import { forgetHeldHere, forgetLeft, notePlace, type CoreNote } from "@/lib/memory-notes";
import type { MemoryListRow } from "../../../shared/memory";
import type { MemoryAudience, MemoryInspection } from "../MemoryReview";
import { BotAvatar } from "../Avatar";
import { openHelp } from "../help/HelpHost";
import { ForgetHeldCard, MemoryDeletionNotice, type MemoryStatus } from "../MemorySettings";
import { MemoryUpgradeDetail } from "../MemoryUpgradeDetail";
import { forgotten, memoryChanged, memoryRevision, shownDraft, startDraft, useMemoryDrafts, useMemoryRows } from "@/lib/memory-rows";
import { forgetChecks, inspectMemory, isForgotten, markForget, newestMemory, refusedBy } from "./ask-memory";
import { SavedNote, type Also } from "./SavedNote";
import { useSavedNotes } from "./use-saved-notes";
import { useSimilarForget } from "../ForgetSimilar";
import { MemoryDetail, type Notice } from "./MemoryDetail";
import { DetailSelects, MemoryFilter } from "./MemoryFilter";
import { MemoryWaiting } from "./MemoryWaiting";
import { NotebookChanges } from "./NotebookChanges";
import { Centre, groupHeading, iconButton, keptLabel, lineButton, linkButton, Menu, MenuItem, MenuLine, NoteCard, quietButton, strongButton } from "./parts";
import { refusedHere, useMemoryList } from "./use-memory-list";

/** How often a clean-up that is still running is looked at again. */
export const CLEARING_LOOK_MS = 5_000;
/** Typing settles this long before the question is sent. */
export const SEARCH_WAIT_MS = 180;
const KEYCAP = "rounded-md border border-hairline/50 px-1.5 text-[12px] leading-[18px] font-medium";
const ROW = "flex w-full items-start gap-2 rounded-xl border border-transparent px-2.5 py-2 text-left hover:bg-card focus-visible:border-focus focus-visible:bg-card focus-visible:outline-none";
const GROUP_WORDS = { pinned: "memoryPanel.pinned", today: "memoryPanel.today", week: "memoryPanel.week", older: "memoryPanel.older" } as const;
const ask = (action: Record<string, unknown>) => api("/api/memory/action", { method: "POST", body: JSON.stringify(action) });

/** What the panel stands in (MemoryPane.tsx). `page`: the full page; `wide`: list and opened memory side by side. */
export interface PanelFrame { heading: string; page: boolean; phone: boolean; wide: boolean; onPage: (page: boolean) => void; onClose: () => void }
export interface MemoryPanelProps { hidden?: boolean; botId: string; threadId?: string; frame: PanelFrame; onNavigate?: () => void }
const searchKey = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘F" : "Ctrl F";

export function MemoryPanel(props: MemoryPanelProps) {
  const [everyBot, setEveryBot] = useState(false);
  const { state } = useStore();
  const hidden = !usePageVisible() || props.hidden || state.appSettingsOpen;
  // A write behind Settings can retire the inspected version. Only the typed words survive it.
  const [change] = useMemoryRefresh(hidden);
  return <MemoryView key={`${everyBot}:${change}`} {...props} hidden={hidden} everyBot={everyBot} setEveryBot={setEveryBot} />;
}

function MemoryView({ hidden, botId, threadId, frame, onNavigate, everyBot, setEveryBot }: MemoryPanelProps & { everyBot: boolean; setEveryBot: (all: boolean) => void }) {
  const desktop = useDesktopSurface();
  const active = desktop === true && !hidden;
  const { state, dispatch } = useStore();
  const bot = state.bots.find(item => item.id === botId), name = bot?.name ?? t("memorySettings.yourBot");
  // every bot's memories at once: only on the full page, only with All details on
  const hints = useKeyboardHints();
  const [status, setStatus] = useState<MemoryStatus | null>(null), [named, setNamed] = useState<MemoryAudience[]>([]);
  const first = useMemo<PanelFilters>(() => ({ ...PLAIN, details: readDetails() }), [botId, everyBot]);
  const { list, load, more, reload: reloadList } = useMemoryList(everyBot ? undefined : botId, everyBot ? undefined : threadId, first, active);
  const typed = list.filters.query;
  const [token, setToken] = useState(0);
  const [opened, setOpened, revision] = useMemoryRows<MemoryInspection | null>(null), [openedBot, setOpenedBot] = useState<string | null>(null);
  const { saved, more: moreNotes, reload: reloadNotes, moved } = useSavedNotes(everyBot ? undefined : botId, active, token), core = saved.core === true;
  const [drafts, write, copies] = useMemoryDrafts(everyBot ? "workspace" : `bot:${botId}`);
  const [unavailable, setUnavailable] = useMemoryRows<string | null>(null);
  const [allWaiting, setAllWaiting] = useState(false);
  const [openedNote, setOpenedNote] = useMemoryRows<(CoreNote & { also?: Also }) | null>(null);
  const similar = useSimilarForget(change => { if (openedNote?.also) setOpenedNote(openedNote, change); });
  const selection = useRef<{ id: string; version: number } | null>(null);
  const [line, setLine] = useState<Notice | null>(null), [busy, setBusy] = useState(false);
  const [notebook, setNotebook] = useState(false);
  const [unanswered, setUnanswered] = useState(() => forgetChecks(botId));
  const [refused, setRefused] = useState(false);
  const body = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null), end = useRef<HTMLDivElement>(null);
  const turn = useRef(0), lineTimer = useRef<ReturnType<typeof setTimeout>>(undefined), back = useRef<string | null>(null);
  const live = useRef(true);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; clearTimeout(lineTimer.current); }; }, []);

  /** One line about what just happened: gone after 4 seconds, unless it asks for something or is still true of work under way. */
  const say = useCallback((next: Notice | null) => {
    clearTimeout(lineTimer.current); setLine(next);
    if (next && !next.stay && !next.clearing) lineTimer.current = setTimeout(() => { if (live.current) setLine(null); }, 4000);
  }, []);
  const statusRead = useRef(0);
  const loadStatus = useCallback(async () => {
    const read = ++statusRead.current;
    try { const next = await api("/api/memory/status") as MemoryStatus; if (live.current && read === statusRead.current) { setStatus(next); setRefused(false); if (next.forget) setNotebook(false); return next; } }
    catch (error) { if (live.current && read === statusRead.current && refusedHere(error)) setRefused(true); }
  }, []);
  useEffect(() => { if (active) void loadStatus(); }, [active, loadStatus]);

  const change = (next: PanelFilters, words = typed) => {
    turn.current++;
    if (next.details !== list.filters.details) writeDetails(next.details);
    if (everyBot && !next.details) { setEveryBot(false); return; } // the list of one bot is read again from its start
    void load({ ...next, query: words });
  };
  const type = (value: string) => { turn.current++; void load({ ...list.filters, query: value }, value.trim() ? SEARCH_WAIT_MS : 0); };
  const reload = useCallback(() => { setToken(value => value + 1); void loadStatus(); reloadList(); }, [reloadList, loadStatus]);

  const lastChange = useRef(revision);
  useLayoutEffect(() => {
    if (desktop !== true || lastChange.current === revision) return;
    lastChange.current = revision;
    const mine = ++turn.current, at = selection.current;
    setUnanswered(forgetChecks(botId));
    if (revision.notebook) setNotebook(true);
    void loadStatus();
    if (!at) return;
    if (revision.ids.has(at.id)) { write(at.id); selection.current = null; return; }
    void inspectMemory(at.id, at.version).then(now => {
      if (!live.current || mine !== turn.current) return;
      if (isForgotten(now)) { selection.current = null; say({ text: t("memoryReview.error.conflict") }); }
      else setOpened(now);
    }, () => { if (mine === turn.current) selection.current = null; });
  }, [botId, desktop, revision, loadStatus, setOpened]);

  const open = async (row: Pick<MemoryListRow, "id" | "version"> & Partial<Pick<MemoryListRow, "bot">>) => {
    const mine = ++turn.current;
    back.current = row.id;
    try {
      const answer = await ask({ action: "inspect", id: row.id, version: row.version }) as MemoryInspection;
      if (!live.current || mine !== turn.current) return;
      selection.current = { id: row.id, version: row.version };
      setUnavailable(null); setOpenedNote(null); setOpened(answer); setOpenedBot(row.bot?.name ?? null);
      setLine(null);
    }
    catch (error) { if (live.current && mine === turn.current) { if (refusedHere(error)) setRefused(true); else say({ text: errorSentence(error), alert: true, stay: true }); } }
  };
  const target = state.workspacePane?.memoryRequest;
  useEffect(() => {
    if (!active || target?.botId !== botId) return;
    dispatch({ type: "workspacePane", action: { type: "show", section: "memory" } });
    setOpened(null); setOpenedNote(null);
    void open(target);
  }, [active, target, botId]);
  const close = () => {
    turn.current++; selection.current = null; setUnavailable(null); setOpened(null); setOpenedNote(null);
    setUnanswered(forgetChecks(botId));
    const id = back.current;
    // the same memory, at whichever version it has now
    requestAnimationFrame(() => [...(body.current?.querySelectorAll<HTMLElement>("[data-memory-row]") ?? [])].find(row => row.dataset.memoryRow?.split(":")[0] === id)?.focus());
  };
  // Retire the inspection before paint. Only a confirmed Forget retires the owner's words.
  const restore = async () => {
    const at = selection.current, edit = at && drafts.get(at.id);
    if (!at || !edit) { close(); return; }
    const mine = ++turn.current;
    const current = () => live.current && mine === turn.current && revision === memoryRevision();
    setOpened(null);
    setUnavailable(null);
    const detail = await inspectDraft(at.id, at.version, current).catch(() => undefined);
    if (!current()) return;
    if (detail === "forgotten") {
      write(at.id, undefined, edit);
      close();
    } else if (detail?.record.state === "active" && detail.record.text) {
      selection.current = { id: at.id, version: detail.record.version };
      setOpened(detail);
    } else setUnavailable(at.id);
  };
  // A proposal count cannot retire a kept record. Writes and Forget stamps always invalidate it.
  const [external] = useMemoryRefresh(active && "live", opened?.record.state !== "active", everyBot ? undefined : botId);
  useLayoutEffect(() => {
    if (!external) return;
    if (selection.current || openedNote) void restore();
    else turn.current++;
    reloadList();
    if (core) void reloadNotes();
  }, [external]);
  // "Murage is still clearing it" stays until the status no longer lists anything to clear
  useEffect(() => {
    if (!active || !line?.clearing) return;
    const timer = setInterval(() => void loadStatus(), CLEARING_LOOK_MS);
    return () => clearInterval(timer);
  }, [active, line, loadStatus]);
  const clearing = useRef<MemoryStatus | null>(null), shown = useRef(line);
  shown.current = line;
  useEffect(() => {
    if (!line?.clearing) { clearing.current = status; return; }
    if (!status || status === clearing.current || forgetHeldHere(status)) return;
    const { about } = line;
    // the clean-up here is over: the memory itself says whether its own copy at Flux is. No answer: asked again at the next look
    void (about ? inspectMemory(about.id, about.version) : Promise.resolve(status)).then(now => {
      if (!live.current || shown.current !== line) return;
      const left = forgetLeft(now, line.text);
      say(left ? { text: left, stay: true } : { text: t("memoryPanel.forget.done") });
    }, () => undefined);
  }, [line, say, status]);
  const checkAgain = async ({ id, version } = unanswered[0]!, lost = false, cause?: unknown) => {
    const changed = memoryChanged(cause), refused = changed || refusedBy(cause);
    if (refused) markForget(botId, { id, version }, false);
    const selected = lost && selection.current?.id === id;
    if (selected) selection.current = null;
    const before = lost ? forgotten([]) : memoryRevision();
    setBusy(true);
    try {
      const answer = await newestMemory(id, version);
      markForget(botId, { id, version }, false);
      if (!refused && isForgotten(answer)) {
        forgotten(id);
        if (live.current) say({ text: t("memoryPanel.forget.pending", { name }), clearing: true, about: { id, version } });
        return;
      }
      if (!live.current || before !== memoryRevision()) return;
      setUnanswered(forgetChecks(botId));
      if (selected && back.current === id && !selection.current && !isForgotten(answer)) {
        selection.current = { id, version: answer.record.version };
        setOpened(answer, before);
      }
      if (!lost) reload();
      say({ text: t(changed ? "memoryPanel.forget.changed" : isForgotten(answer) ? "memoryPanel.forget.unsureText" : "memoryPanel.forget.stillHere"), alert: changed, stay: true });
    } catch (error) {
      if (refusedHere(error)) setRefused(true);
      else if (refused || !lost) say({ text: t(changed ? "memoryPanel.forget.changed" : "memoryPanel.forget.unsureTitle"), alert: true });
    } finally { if (live.current) setBusy(false); }
  };
  const retryForget = async (closeNotebookReview = false) => {
    setBusy(true);
    try {
      const answer = await ask({ action: "forget-retry", closeNotebookReview }) as Pick<MemoryStatus, "forget" | "fluxOpen">;
      const current = await loadStatus();
      if (!live.current || !current?.forget) return;
      if (closeNotebookReview && !current.forget.pending?.includes("notebook-review")) return say({ text: t("memorySettings.forgetHeld.closed") });
      if (answer.forget?.finished !== true || current.forget.finished !== true || forgetHeldHere(current)) return;
      const left = forgetLeft(answer) ?? forgetLeft(current);
      say(left ? { text: left, stay: true } : { text: t("memorySettings.forgetHeld.finished") });
    } catch { if (live.current) { void loadStatus(); say({ text: t("memorySettings.forgetHeld.title"), alert: true, stay: true }); } }
    finally { if (live.current) setBusy(false); }
  };

  const audiences = [...(status?.scopes ?? []), ...named];
  const unnamed = list.rows.map(row => row.scopeId).filter(id => status && !audiences.some(item => item.id === id));
  const unnamedKey = [...new Set(unnamed)].slice(0, 50).join(","), askedNames = useRef(new Set<string>());
  useEffect(() => {
    const ids = unnamedKey.split(",").filter(id => id && !askedNames.current.has(id));
    if (!ids.length) return;
    ids.forEach(id => askedNames.current.add(id));
    void ask({ action: "scope-labels", scopeIds: ids }).then(answer => { if (live.current && Array.isArray(answer?.scopes)) setNamed(before => [...before, ...answer.scopes as MemoryAudience[]]); }, () => undefined);
  }, [unnamedKey]);
  const mine = (status?.scopes ?? []).filter(item => !list.scopeIds || list.scopeIds.includes(item.id));

  // More of a long list comes when its end is near; the button under it does the same for the keyboard.
  useEffect(() => {
    if (!end.current || !list.rows.length || !list.cursor || list.more !== "idle" || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) void more(); }, { root: body.current, rootMargin: "120px" });
    seen.observe(end.current);
    return () => seen.disconnect();
  }, [list.cursor, list.more, more, opened, openedNote]);

  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (imeComposing(event.nativeEvent)) return;
    if (event.key === "Escape" && (opened || openedNote || unavailable) && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close(); return; }
    // words being typed are never closed away; the search box clears itself first
    if (event.key === "Escape" && !event.defaultPrevented && !(event.target as HTMLElement).matches("textarea,select")) { event.preventDefault(); event.stopPropagation(); frame.onClose(); return; }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") { event.preventDefault(); search.current?.focus(); search.current?.select(); return; }
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-memory-row]");
    if (!row || event.metaKey || event.ctrlKey || event.altKey) return;
    const rows = [...(body.current?.querySelectorAll<HTMLElement>("[data-memory-row]") ?? [])], at = rows.indexOf(row);
    const next = event.key === "ArrowDown" ? rows[at + 1] : event.key === "ArrowUp" ? rows[at - 1] ?? search.current : event.key === "Home" ? rows[0] : event.key === "End" ? rows.at(-1) : null;
    if (next) { event.preventDefault(); next.focus(); return; }
    // a letter typed on a row belongs to the search; Backspace and Delete do nothing here
    if (event.key.length === 1 && event.key !== " " && search.current) { event.preventDefault(); search.current.focus(); type(typed + event.key); }
  };
  const openNote = (note: CoreNote) => { turn.current++; selection.current = null; back.current = note.noteId; setOpened(null); setOpenedNote(note); setLine(null); };
  const turnOn = async (action: { action: "enable-and-import" } | { action: "configure"; mode: "active" }) => {
    setBusy(true);
    try { await ask(action); if (live.current) say({ text: t("memoryPage.on.onDone") }); }
    catch (error) { if (live.current) say({ text: errorSentence(error), alert: true, stay: true }); }
    finally { if (live.current) { setBusy(false); reload(); } }
  };
  const botSettings = (botId: string) => { onNavigate?.(); dispatch({ type: "toggleSettings", open: true, botId, intent: { section: "memory" } }); };
  const settings = () => botSettings(botId);
  const workspace = (anchor?: string) => {
    onNavigate?.();
    dispatch({ type: "toggleAppSettings", open: true, section: "memory", anchor });
  };
  const people = () => workspace("memory-people-heading");
  const importing = () => workspace("memory-import-heading");

  const held = unavailable && drafts.get(unavailable);
  const { page, phone, wide } = frame, split = page && wide, alone = (!!opened || !!openedNote || !!held) && !split;
  const title = everyBot ? t("memoryPanel.allTitle") : t("memoryPanel.title", { name });
  const closing = <button type="button" className={iconButton} aria-label={t("memoryPanel.close")} title={t("memoryPanel.close")} onClick={frame.onClose}><X size={16} aria-hidden="true" /></button>;
  if (desktop !== true || refused || list.phase === "refused") return <section className="px-3" aria-label={t("memoryPage.title")} data-testid="memory-panel" data-refused="" onKeyDown={keys}>
    <header className="flex h-14 items-center"><h2 id={frame.heading} className="min-w-0 flex-1 truncate text-[15px] font-semibold">{t("memoryPage.title")}</h2>{closing}</header>
    <p role="status" className="text-[13px] text-ink-secondary">{desktop === undefined ? t("memorySettings.checkingAccess") : t("memoryPanel.elsewhere")}</p>
  </section>;

  const { filters, rows, history = [] } = list, query = filters.query.trim(), narrowed = !!filters.view || !!filters.state || !!filters.from;
  const foot = status && learningLine(status, botId, name);
  const note = status && indexNoteSentence(status.runtime?.indexNote);
  const row = (item: MemoryListRow) => {
    const text = rowText(item), meta = rowMeta(item, { details: filters.details, kept: audiences.some(scope => scope.id === item.scopeId) ? keptLabel(audiences.find(scope => scope.id === item.scopeId)!) : undefined });
    return <li key={`${item.id}:${item.version}`}>
      <button type="button" data-memory-row={`${item.id}:${item.version}`} aria-label={`${text} ${meta}.${item.ownerPinned ? ` ${t("memoryPanel.pinned")}.` : ""}`} onClick={() => void open(item)}
        aria-current={split && opened?.record.id === item.id ? "true" : undefined}
        className={cn(ROW, split && opened?.record.id === item.id && "border-hairline/60 bg-raised")}>
        <span className="min-w-0 flex-1">
          <span dir="auto" className="line-clamp-2 text-[14px] leading-[19px] font-medium break-words text-ink">{(query ? marked(text, query) : [{ text, hit: false }]).map((part, index) => part.hit ? <mark key={index} className="rounded-[3px] bg-accent-border/35 text-ink">{part.text}</mark> : part.text)}</span>
          <span dir="auto" className="mt-px block truncate text-[12.5px] leading-[18px] text-ink-secondary">{meta}</span>
        </span>
        {item.ownerPinned && <Pin size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />}
      </button>
    </li>;
  };
  // Saved notes page on their own and are not part of a search or a filter: the question for them takes neither (server/memcore/door.ts).
  const plainView = !query && !narrowed, notes = saved.notes.filter(note => filters.details || note.state === "active");
  const nameOf = (id: string) => id === "" ? t("memoryNotes.allBotsNote") : state.bots.find(item => item.id === id)?.name ?? t("memoryNotes.unknownBot");
  const noteRow = (note: CoreNote) => {
    const meta = [t("memoryPanel.saved.one"), ...(note.state === "active" ? [] : [t(note.state === "replaced" ? "memoryNotes.state.replaced" : "memoryNotes.state.archived")]), whenWords(note.at), notePlace(note, state)].join(" · ");
    const on = split && openedNote?.noteId === note.noteId;
    return <li key={note.noteId}><button type="button" data-memory-row={`${note.noteId}:note`} aria-label={`${note.text} ${meta}.${note.pinned ? ` ${t("memoryPanel.pinned")}.` : ""}`} aria-current={on ? "true" : undefined} onClick={() => openNote(note)} className={cn(ROW, on && "border-hairline/60 bg-raised")}>
      <span className="min-w-0 flex-1"><span dir="auto" className="line-clamp-2 text-[14px] leading-[19px] font-medium break-words text-ink">{note.text}</span>
        <span dir="auto" className="mt-px block break-words text-[12.5px] leading-[18px] text-ink-secondary">{meta}</span></span>
      {note.pinned && <Pin size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />}
    </button></li>;
  };
  const savedNotes = saved.busy && !saved.notes.length && plainView ? <p role="status">{t("memoryNotes.loading")}</p>
    : saved.failed && plainView ? <div role="alert" className="flex flex-wrap items-center gap-2 px-1 text-[13px] text-ink-secondary">{t("memoryNotes.loadFailed")} <button type="button" className={lineButton} onClick={() => void reloadNotes()}>{t("memoryPanel.tryAgain")}</button></div>
    : !core || (!saved.notes.length && saved.before === undefined) ? null
    : !plainView ? <p className="px-1 text-[12.5px] text-ink-secondary">{t("memoryPanel.saved.left")} <button type="button" className={linkButton} onClick={() => { change({ ...PLAIN, details: filters.details }, ""); }}>{t("memorySettings.show")}</button></p>
    : (notes.length > 0 || saved.before !== undefined) && <section aria-label={t("memoryPanel.saved.title")}>
      <h3 className={cn(groupHeading, "px-1 pb-1")}>{t("memoryPanel.saved.title")}</h3>
      <ul aria-label={t("memoryPanel.saved.title")}>{notes.map(noteRow)}</ul>
      {saved.before !== undefined && <div className="px-2.5 py-2"><button type="button" className={lineButton} disabled={saved.busy} onClick={() => void moreNotes()}>{t("memoryNotes.more")}</button></div>}
    </section>;
  let middle: ReactNode;
  if (list.phase === "loading") middle = <div role="status" aria-label={t("memoryPanel.loading")} className="space-y-5 px-2.5 pt-1">{t("memoryPanel.loading")}{[0, 1, 2, 3].map(index => <div key={index} aria-hidden="true" className="space-y-2"><div className="h-3 rounded-full bg-raised" style={{ width: `${70 - index * 6}%` }} /><div className="h-2.5 rounded-full bg-raised/60" style={{ width: `${38 + index * 5}%` }} /></div>)}</div>;
  else if (list.phase === "failed") middle = <div role="alert"><Centre icon={TriangleAlert} title={t("memoryPanel.failed.title")} action={<button type="button" className={strongButton} onClick={reload}>{t("memoryPanel.tryAgain")}</button>}>{t("memoryNeeds.lookupError")}</Centre></div>;
  else if (rows.length || list.cursor) middle = <>
    {query && rows.length > 0 && <h3 className={cn(groupHeading, "px-1 pb-1")}>{list.count ? t(list.count === "1" ? "memoryPanel.matchOne" : "memoryPanel.matchOther", { count: list.count, query }) : t("memoryPanel.matches", { query })}</h3>}
    {isGrouped(filters) ? <div className="space-y-4">{groupRows(rows).map(group => <section key={group.id} aria-label={t(GROUP_WORDS[group.id])}>
      <div className="flex items-baseline justify-between gap-2 px-1 pb-1"><h3 className={groupHeading}>{t(GROUP_WORDS[group.id])}</h3>
        {/* counted only when every pinned one is here: they all come before the first row that is not */}
        {group.id === "pinned" && (!list.cursor || rows.some(item => !item.ownerPinned)) && <span className="text-[12.5px] text-ink-secondary">{t("memoryPanel.pinnedCount", { count: group.rows.length })}</span>}</div>
      <ul aria-label={t(GROUP_WORDS[group.id])}>{group.rows.map(row)}</ul>
    </section>)}</div> : <ul aria-label={t("memorySettings.recordsLabel")}>{rows.map(row)}</ul>}
    {!filters.view && list.cursor && <div ref={end} className="px-2.5 py-2"><button type="button" className={lineButton} disabled={list.more === "loading"} onClick={() => void more()}>{t(list.more === "loading" ? "memoryPanel.loading" : list.more === "failed" ? "memoryPanel.tryAgain" : "memoryPanel.showMore")}</button></div>}
    {list.notesHidden && !list.cursor && <p className="px-2.5 py-2 text-[12.5px] text-ink-secondary">{t("memorySettings.notesHidden")} <button type="button" className={linkButton} onClick={() => change({ ...filters, details: true })}>{t("memorySettings.show")}</button></p>}
  </>;
  else if (list.preparing) middle = null;
  else if (query) middle = <p className="px-1 pt-1 text-[13px] text-ink-secondary">{t(filters.details || narrowed ? "memoryPanel.noneHere" : "memoryPanel.noneCurrent", { query })}{!filters.details && <> <button type="button" className={linkButton} onClick={() => change({ ...PLAIN, details: true })}>{t("memoryPanel.lookFurther")}</button></>}</p>;
  else if (plainView && savedNotes) middle = null;
  else if (filters.details || narrowed) middle = <p className="px-1 pt-1 text-[13px] text-ink-secondary">{t("memoryPanel.noneInView")}</p>;
  else if (list.empty === "nothing") middle = <Centre icon={Brain} title={t("memoryPanel.empty.title", { name })} action={<button type="button" className={lineButton} onClick={importing}>{t("memoryPanel.bringIn")}</button>}>{t("memoryPanel.empty.text", { name })}</Centre>;
  else if (list.empty) middle = <Centre icon={Brain} title={t("memoryPanel.plainEmpty.title")} action={<button type="button" className={lineButton} onClick={() => change({ ...filters, details: true })}>{t("memorySettings.show")}</button>}>
    {list.empty === "notes" ? t("memoryPanel.plainEmpty.notes", { name }) : list.empty === "other" ? t("memoryPanel.plainEmpty.other") : t("memorySettings.notesUnchecked")}</Centre>;

  else middle = <p role="status">{t("memoryPanel.loading")}</p>;

  const searchWords = everyBot ? t("memoryPanel.allSearch") : t("memoryPanel.search", { name });
  const said = <p role={line?.alert ? "alert" : "status"} className={line ? "rounded-xl bg-raised px-3 py-2.5 text-[13.5px] font-medium whitespace-pre-wrap" : "sr-only"}>{line?.text}</p>;
  const pending = opened && drafts.get(opened.record.id);
  const draft = opened && pending && shownDraft(pending, opened.record);
  const detail = held ? <div className="space-y-2">
    <p role="alert">{t("memoryReview.error.generic")}</p>
    <textarea readOnly aria-label={t("memoryPanel.change.title", { name })} value={held.text} dir="auto" className="w-full rounded-xl bg-card p-3" />
    <button type="button" className={lineButton} onClick={() => void restore()}>{t("memoryPanel.tryAgain")}</button>
  </div> : openedNote?.also && similar.dialog ? null : openedNote ? <SavedNote onSimilar={similar.present} key={openedNote.noteId} note={openedNote} onAlso={(also, change) => setOpenedNote({ ...openedNote, text: "", also }, change)} place={notePlace(openedNote, state)} onResult={notice => { if (live.current && back.current === openedNote.noteId) say(notice); }} name={openedNote.botId ? nameOf(openedNote.botId) : name} onLeave={notice => { close(); say(notice ?? null); }} />
    : opened && <MemoryDetail onSimilar={similar.present} listedBot={rows.find(row => row.id === opened.record.id && row.version === opened.record.version)?.bot?.id} onSettings={botSettings} botId={botId} key={opened.record.id + ":" + opened.record.version} core={core} onCore={moved} inspection={opened} name={everyBot ? openedBot ?? t("memorySettings.yourBot") : name} audiences={audiences} onShow={(next, notice) => { selection.current = { id: next.record.id, version: next.record.version }; setOpened(next); say(notice ?? null); }} onChanged={reload}
    copies={copies(opened.record.id)} draft={draft?.text ?? opened.record.text} conflict={draft?.conflict} version={draft?.version ?? opened.record.version}
    type={(text, conflict) => write(opened.record.id, text === undefined ? undefined : { ...(draft ?? startDraft(opened.record)), text, conflict })}
    onLostForget={cause => checkAgain(opened.record, true, cause)} onLeave={notice => { close(); say(notice ?? null); }} onShowPinned={() => { close(); if (!isGrouped(list.filters)) change(PLAIN, ""); }} />;
  const headLink = cn(quietButton, "gap-1.5 text-[13.5px]");
  const dots = <Menu name={t("memoryPanel.headMore")} icon={MoreHorizontal} testId="memory-panel-more">{shut => <>
    <MenuItem icon={RefreshCw} onPick={() => { shut(); if (unavailable || draft) void restore(); reload(); }}>{t("memoryPanel.reload")}</MenuItem>
    <MenuItem icon={Settings} onPick={() => { shut(); workspace(); }}>{t("memorySettings.openWorkspace")}</MenuItem>
    <MenuItem icon={CircleHelp} onPick={() => { shut(); openHelp(); }}>{t("memoryPanel.help")}</MenuItem>
  </>}</Menu>;
  const expand = !phone && <button type="button" className={iconButton} aria-label={t(page ? "memoryPanel.beside" : "memoryPanel.fullPage")} title={t(page ? "memoryPanel.beside" : "memoryPanel.fullPage")} onClick={() => frame.onPage(!page)}>{page ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}</button>;
  const backWords = t(alone ? "memoryPanel.backToList" : "memoryPanel.backToSettings", { name });

  return <section aria-label={title} data-testid="memory-panel" className="flex h-full min-h-0 flex-col text-ink" onKeyDown={keys}>
    <header className={cn("flex h-14 shrink-0 items-center gap-1 px-2", page && "border-b border-hairline/40 px-3")}>
      <button type="button" className={iconButton} aria-label={backWords} title={backWords} onClick={() => alone ? close() : settings()}><ArrowLeft size={16} aria-hidden="true" /></button>
      {page && bot && !everyBot && <span className="ml-1 shrink-0"><BotAvatar bot={bot} size={24} label="" /></span>}
      <h2 id={frame.heading} className={cn("min-w-0 truncate text-[15px] font-semibold", page ? "ml-1 mr-2" : "ml-1 flex-1")}>{title}</h2>
      {page && <>
        <Menu left name={t("memoryPanel.whose", { name: everyBot ? t("memoryPanel.allBots") : name })} label={everyBot ? t("memoryPanel.allBots") : name} className={cn(lineButton, "min-h-8 bg-transparent")}>{shut => <>
          {state.bots.map(item => <MenuItem key={item.id} checked={!everyBot && item.id === botId} onPick={() => { shut(); if (item.id === botId) setEveryBot(false); else dispatch({ type: "select", id: item.id }); }}>{item.name}</MenuItem>)}
          {filters.details && <><MenuLine /><MenuItem checked={everyBot} onPick={() => { shut(); setEveryBot(true); }}>{t("memoryPanel.allBots")}</MenuItem></>}
        </>}</Menu>
        <span className="flex-1" />
        <button type="button" className={headLink} onClick={people}><Users size={15} aria-hidden="true" />{t("memoryPanel.people")}</button>
        <button type="button" className={headLink} onClick={importing}><Upload size={15} aria-hidden="true" />{t("memoryPanel.bringIn")}</button>
        <button type="button" className={headLink} onClick={settings}><Settings size={15} aria-hidden="true" />{t("memoryPanel.settings")}</button>
      </>}
      {!page && expand}{dots}{page ? expand : closing}
    </header>
    <div className="flex min-h-0 flex-1">
      <div className={cn("flex min-h-0 min-w-0 flex-col", split ? "w-[420px] shrink-0 border-r border-hairline/40" : "flex-1", page && "pt-3")}>
        {!alone && <div className="flex shrink-0 items-center gap-1.5 px-3 pb-3">
          <label className="relative min-w-0 flex-1"><span className="sr-only">{searchWords}</span>
            <Search size={14} aria-hidden="true" className="absolute top-1/2 left-3 -translate-y-1/2 text-ink-secondary" />
            <input ref={search} type="text" role="searchbox" maxLength={4096} value={typed} placeholder={searchWords} onChange={event => type(event.target.value)}
              onKeyDown={event => { if (imeComposing(event.nativeEvent)) return; if (event.key === "Escape" && typed) { event.preventDefault(); event.stopPropagation(); type(""); } if (event.key === "ArrowDown") { event.preventDefault(); body.current?.querySelector<HTMLElement>("[data-memory-row]")?.focus(); } }}
              className="h-9 w-full rounded-[10px] border border-hairline/40 bg-inset pr-9 pl-8 text-[14px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none" />
            {typed && <button type="button" aria-label={t("memoryPanel.clearSearch")} className={cn(iconButton, "absolute top-0.5 right-0.5")} onClick={() => { type(""); search.current?.focus(); }}><X size={14} aria-hidden="true" /></button>}
          </label>
          <MemoryFilter filters={filters} audiences={mine} name={name} chat={!!threadId} onChange={change} />
        </div>}
        <div ref={body} className={cn("min-h-0 flex-1 space-y-3 overflow-y-auto px-3", alone ? "pb-3" : "pb-8 [mask-image:linear-gradient(to_bottom,black_calc(100%-2rem),transparent)]")} data-testid="memory-panel-body">
          {similar.dialog}
          {similar.result}
          {(!split || !detail) && (!similar.result || line?.stay || line?.clearing || line?.alert) && said}
          <MemoryUpgradeDetail />
          <MemoryDeletionNotice onChanged={() => { void loadStatus(); }} />
          {!detail && unanswered.length > 0 && <NoteCard alert title={t("memoryPanel.forget.unsureTitle")} actions={<button type="button" className={strongButton} disabled={busy} onClick={() => void checkAgain()}>{t("memoryPanel.forget.checkAgain")}</button>}>{t("memoryPanel.forget.unsureText")}</NoteCard>}
          {notebook && !status?.forget?.pending?.includes("notebook") && <NoteCard alert title={t("memorySettings.forgetHeld.title")} actions={<button type="button" className={lineButton} disabled={busy} onClick={() => void retryForget()}>{t("memorySettings.forgetHeld.retry")}</button>}>{t("memoryNotebook.requestFailed")}</NoteCard>}
          {status?.forget && forgetHeldHere(status) && <ForgetHeldCard held={status.forget} busy={busy} onRetry={close => void retryForget(close)} />}
          {alone && detail}
          {!alone && <>
            {status?.mode === "off" && (status.held || saved.core === undefined
              ? <NoteCard title={t("memoryPanel.off.title")} actions={<button type="button" className={lineButton} onClick={settings}>{t("memoryPanel.settings")}</button>}>{t("memoryPanel.off.text", { name })}</NoteCard>
              : <NoteCard title={t("memoryPanel.off.title")} actions={core
                ? <button type="button" className={strongButton} disabled={busy} onClick={() => void turnOn({ action: "configure", mode: "active" })}>{t("memoryPanel.off.on")}</button>
                : <><button type="button" className={strongButton} disabled={busy} onClick={() => void turnOn({ action: "enable-and-import" })}>{t("memoryPanel.off.onBring")}</button>
                  <button type="button" className={lineButton} disabled={busy} onClick={() => void turnOn({ action: "configure", mode: "active" })}>{t("memoryPanel.off.onOnly")}</button></>}>
                {t("memoryPanel.off.text", { name })} {t(core ? "memoryPanel.off.plain" : "memoryPanel.off.bring")}</NoteCard>)}
            {status?.workerError && <p role="status" className="text-[12.5px] text-ink-secondary">{workerSentence(status.workerError)}</p>}
            {note && <p role="status" className="text-[12.5px] text-ink-secondary">{note.title && <strong className="font-medium text-ink">{note.title} </strong>}{note.body}</p>}
          </>}
          {/* Keep waiting drafts mounted while a detail covers the list. */}
          {!everyBot && <MemoryWaiting key={botId} away={alone || !!query || narrowed || filters.details} core={core} held={saved.held} onHeld={() => void reloadNotes()} onCore={moved} onAll={setAllWaiting} botId={botId} name={name} recall={status?.recall === "on"} token={token} onDecision={reloadList} />}
          {!alone && <>
            {!query && !everyBot && <NotebookChanges botId={botId} token={token} canReview={!core} onReview={importing} />}
            {filters.details && <div className="space-y-2">
              <DetailSelects filters={filters} audiences={mine} name={name} chat={!!threadId && !everyBot} allLabel={everyBot ? t("memorySettings.allAudiencesWorkspace") : undefined} onChange={change} />
              <div className="flex items-center justify-between gap-2 px-1"><h3 className={groupHeading}>{t("memoryPanel.allDetails")}</h3><button type="button" className={cn(linkButton, "text-[12.5px] font-normal text-ink-secondary")} onClick={() => change(PLAIN)}>{t("memoryPanel.backToPlain")}</button></div>
            </div>}
            {!filters.details && narrowed && <div className="flex items-center justify-between gap-2 px-1"><h3 className={groupHeading}>{filters.view || filters.state ? panelState(filters.view ?? filters.state) : filters.from === "chat" ? t("memoryPanel.fromChat") : keptLabel(audiences.find(item => item.id === filters.from) ?? { kind: "", label: "" })}</h3><button type="button" className={cn(linkButton, "text-[12.5px] font-normal text-ink-secondary")} onClick={() => change(PLAIN)}>{t("memoryPanel.backToPlain")}</button></div>}
            {list.notice && <p role="status" className="px-1 text-[12.5px] text-ink-secondary">{list.notice}</p>}
            {!(allWaiting && plainView && !filters.details) && <>{middle}{savedNotes}</>}
            {filters.view && (list.cursor || history.length > 0) && <nav aria-label={t("memorySettings.pagesLabel")} className="flex items-center justify-between">
              <button type="button" className={lineButton} disabled={!history.length} onClick={() => void load(filters, 0, history.slice(0, -1))}>{t("memorySettings.previousPage")}</button>
              <span className="text-[12px] text-ink-secondary">{t("memorySettings.page", { n: history.length + 1 })}</span>
              <button type="button" className={lineButton} disabled={!list.cursor} onClick={() => list.cursor && void load(filters, 0, [...history, list.cursor])}>{t("memorySettings.nextPage")}</button>
            </nav>}
          </>}
        </div>
        {!alone && !page && <footer className="mx-3 flex min-h-10 shrink-0 items-center gap-2 border-t border-hairline/40 py-2 text-[13px]">
          {foot && <span className="flex min-w-0 flex-1 items-center gap-2 text-ink-secondary"><Brain size={14} aria-hidden="true" className="shrink-0" /><span className="min-w-0 break-words">{foot}</span></span>}
          <button type="button" className={cn(linkButton, "ml-auto shrink-0")} onClick={settings}>{t("memoryPanel.settings")}</button>
        </footer>}
      </div>
      {split && <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-8 pt-6 pb-6">{detail && said}{detail || <p className="px-1 text-[13px] text-ink-secondary">{t("memoryPanel.pick")}</p>}</div>
        {hints && <p className="flex shrink-0 flex-wrap items-center gap-4 px-9 pb-4 text-[12.5px] text-ink-secondary">
          <span className="inline-flex items-center gap-1"><kbd className={KEYCAP}>↑</kbd><kbd className={KEYCAP}>↓</kbd> {t("memoryPanel.hints.move")}</span>
          <span className="inline-flex items-center gap-1"><kbd className={KEYCAP}>Enter</kbd> {t("memoryPanel.hints.open")}</span>
          <span className="inline-flex items-center gap-1"><kbd className={KEYCAP}>{searchKey()}</kbd> {t("memoryPanel.hints.search")}</span>
        </p>}
      </div>}
    </div>
  </section>;
}
