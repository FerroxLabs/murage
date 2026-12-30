import "@/lib/face-g1b-words";
import { Eye, Search } from "lucide-react";
import { Badge } from "../ui/Badge";
import { Button, IconButton } from "../ui/Button";
import { Card } from "../ui/Card";
import { EmptyState } from "../ui/EmptyState";
import { Field, Select } from "../ui/Field";
import { Notice } from "../ui/Notice";
import { PageArea } from "../ui/PageArea";
import { Segmented } from "../ui/Segmented";
import { Tabs } from "../ui/Tabs";
import { MiniMonth } from "./MiniMonth";
import { escapeIsFree } from "@/lib/escape-layer";
import { occurrenceWords, routineNeedsLook } from "@/lib/routine-sheet-model";
import { openLayers } from "@/lib/focus-trap";
import { CalendarLifetime } from "@/components/CalendarLayer";
import { RoutineSchedulerNotice, useRoutineSchedulerLate } from "../RoutineSchedulerNotice";
import { t } from "@/lib/i18n";
import { UnloadableRoutines, useUnloadableRoutines } from "../UnloadableRoutines";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
  ArrowLeft,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Plus,
  X,
} from "lucide-react";
import { CalendarSidebar } from "./CalendarSidebar";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { useDesktopSurface } from "@/lib/use-surface";
import { WebhooksPanel } from "@/components/WebhooksPanel";
import { RoutineWatchPicker } from "@/components/RoutineWatchPicker";
import { RoutineProblemsList, unseenRoutineProblems } from "./RoutineProblemsList";
import { RoutineList, RoutineSheet } from "./RoutineSheet";
import { sentenceRoutineBot, NewRoutineSheet, type SentenceChange } from "./NewRoutineSheet";
import { PhoneRoutineList } from "@/components/phone/PhoneRoutineList";
import { isUnseenRoutineProblem } from "../../../shared/routine-problems";
import type { CalendarCall } from "@/lib/calendar-calls";
import { cn } from "@/lib/cn";
import { addDays, atLocalTime, calendarRangeLabel, projectedRoutineItems, scheduleAt, startOfDay, startOfWeek } from "@/lib/routine-calendar";
import type { Routine, RoutineRun, RoutineSchedule } from "@/lib/routines";
import { api, useStore } from "@/state/store";
import { type EventKind, type EventSeed, nextHour, scheduleLabel, useOwnerTimeZone } from "./CalendarShared";
import { type CalendarEventItem, projectCalls, CalendarGrid, EventDetails } from "./CalendarGrid";
import { PausedList } from "./PausedList";
import { EventEditor, QuickComposer, quickDrafts } from "./RoutineEditor";

async function loadSchedulerLate(): Promise<boolean> {
  const now = Date.now();
  const response = await api(`/api/routines?from=${now}&to=${now}`);
  return response?.scheduler?.stalled === true;
}

/** When a saved routine next lands on the grid. Saving a 7 AM daily routine
 * used to leave the grid wherever it was — often 1 PM, with the new routine
 * off screen and no word that anything had happened. */
export function routineFocusAt(schedule: RoutineSchedule | CalendarCall["schedule"], from: number, timeZone?: string): number {
  if (schedule.type === "once") return schedule.at;
  if (schedule.type === "interval") return schedule.anchorAt;
  if (schedule.type === "limit_reset" || schedule.type === "app_event") return from;
  for (let step = 0; step < 8; step += 1) {
    const day = addDays(startOfDay(from), step);
    if (!schedule.weekdays.includes(new Date(day).getDay())) continue;
    const at = atLocalTime(day, schedule.time, timeZone);
    if (step > 0 || at >= from) return at;
  }
  return atLocalTime(from, schedule.time, timeZone);
}

/** "Morning briefing scheduled · Every day at 7:00 AM" — what was saved, in
 * the words the routine itself uses. */
export function savedScheduleNotice(name: string, schedule: RoutineSchedule | CalendarCall["schedule"]): string {
  return `${name.trim() || "Routine"} scheduled · ${scheduleLabel(schedule)}`;
}

export function RoutinesPage({ onBack, onOpenRoom }: { onBack: () => void; onOpenRoom: (id: string) => void }) {
  const { state, dispatch } = useStore();
  const { zone: ownerZone, settled: ownerSettled } = useOwnerTimeZone();
  const canEdit = useDesktopSurface() === true;
  const { capabilities } = useDesktopCapabilities();
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const [section, setSection] = useState<"calendar" | "list" | "webhooks">("calendar");
  const page = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(1024);
  const [quickSeed, setQuickSeed] = useState<EventSeed | null>(null);
  const ownerKey = state.config?.profile?.subject ?? dispatch;
  const quick = useSyncExternalStore(quickDrafts.subscribe, () => quickDrafts.get(ownerKey)?.seed ?? quickSeed);
  const [showGrid, setShowGrid] = useState(false);
  const [preferredDays, setViewDays] = useState<1 | 3 | 7>(7);
  const viewDays = width < 520 ? 1 : width < 900 && preferredDays === 7 ? 3 : preferredDays;
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [filter, setFilter] = useState("");
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [examples, setExamples] = useState(false);
  const month = useRef<HTMLDivElement>(null);
  const unloadable = useUnloadableRoutines();
  useEffect(() => {
    if (!page.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry?.contentRect.width) setWidth(entry.contentRect.width); });
    observer.observe(page.current);
    return () => observer.disconnect();
  }, []);
  const [anchor, setAnchor] = useState(() => startOfDay(Date.now()));
  const [botFilter, setBotFilter] = useState("all");
  const [calls, setCalls] = useState<CalendarCall[]>([]);
  const announceSaved = useCallback((entry: { name: string; schedule: RoutineSchedule | CalendarCall["schedule"] }) => {
    const at = routineFocusAt(entry.schedule, Date.now(), ownerZone);
    setAnchor(startOfDay(at));
    setSaved({ text: savedScheduleNotice(entry.name, entry.schedule), at });
  }, [ownerZone]);
  const [editor, setEditor] = useState<EventSeed | null>(null);
  const [selected, setSelected] = useState<CalendarEventItem | null>(null);
  const [pausedOpen, setPausedOpen] = useState(false);
  const [problemsOpen, setProblemsOpen] = useState(false);
  // UX L5B: the routine sheet (by id, so it follows live state), All routines, and New routine from a sentence.
  const [sheetRoutineId, setSheetRoutineId] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [watchPickerOpen, setWatchPickerOpen] = useState(false);
  // Saving used to be silent: the grid stayed where it was, and a 7 AM daily
  // routine landed off screen. Now the page says what it saved and goes there.
  const [saved, setSaved] = useState<{ text: string; at: number } | null>(null);
  const [error, setError] = useState("");
  const visibleBots = state.bots.filter((bot) => !bot.hidden);
  const rangeStart = viewDays === 7 ? startOfWeek(anchor) : startOfDay(anchor);
  const rangeEnd = addDays(rangeStart, viewDays);

  const loadCalls = useCallback(async () => {
    try {
      const response = await api("/api/calendar-calls");
      setCalls(response.calls ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => { void loadCalls(); }, [loadCalls]);
  // The scheduler's own health: shown while it is behind, cleared by the next good check.
  const schedulerLate = useRoutineSchedulerLate(loadSchedulerLate);
  useEffect(() => { if (!quick && !openLayers().some(entry => entry.kind !== "page")) backButtonRef.current?.focus({ preventScroll: true }); }, []);

  const items = useMemo<CalendarEventItem[]>(() => {
    const routineItems = projectedRoutineItems(state.routines, state.routineRuns, rangeStart, rangeEnd, ownerZone).map((item) => ({ ...item, kind: "routine" as const }));
    const callItems = projectCalls(calls, rangeStart, rangeEnd, ownerZone).map((item) => ({ ...item, kind: "call" as const }));
    return [...routineItems, ...callItems]
      .filter((item) => botFilter === "all" || (item.kind === "call" ? item.call.botIds.includes(botFilter) : (item.routine?.botId ?? item.run?.botId) === botFilter))
      .sort((left, right) => left.at - right.at);
  }, [state.routines, state.routineRuns, calls, rangeStart, rangeEnd, botFilter, ownerZone]);

  const liveSelected = selected?.kind === "call"
    ? (() => { const call = calls.find((candidate) => candidate.id === selected.call.id); return call ? { ...selected, call } : null; })()
    : selected?.kind === "routine"
      ? {
          ...selected,
          routine: selected.routine ? state.routines.find((routine) => routine.id === selected.routine?.id) ?? null : null,
          run: selected.run ? state.routineRuns.find((run) => run.id === selected.run?.id) ?? selected.run : null,
        }
      : null;
  const paused = state.routines.filter((routine) => !routine.enabled && (routine.schedule.type !== "once" || routine.schedule.at > Date.now()));
  const running = state.routineRuns.filter((run) => ["queued", "running", "waiting", "needs-you"].includes(run.status)).length;
  const failures = unseenRoutineProblems(state.routineRuns);
  const problemIds = new Set(failures.map(run => run.routineId));
  const counts = new Map<string, number>();
  for (const routine of state.routines) {
    counts.set(routine.botId, (counts.get(routine.botId) ?? 0) + 1);
    if (routineNeedsLook(routine, state.routineRuns)) problemIds.add(routine.id);
  }
  const problemCount = problemIds.size + unloadable.items.length;
  const now = Date.now();
  const next = state.routines.filter(r => r.enabled && r.nextRunAt && r.nextRunAt >= now)
    .sort((a, b) => a.nextRunAt! - b.nextRunAt!)[0];
  const nextText = next?.nextRunAt && (startOfDay(next.nextRunAt) === startOfDay(now)
    ? t("ux.face-g1b.next", { name: next.name, time: new Date(next.nextRunAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })
    : t("ux.face-g1b.later", { when: occurrenceWords(next.nextRunAt, now) }));
  const count = state.routines.length;
  const empty = state.routinesLoaded && !count && !calls.length && !state.routineRuns.length && !unloadable.items.length;
  const chief = sentenceRoutineBot(visibleBots);
  const macInset = capabilities.windowChrome === "mac-inset";
  const windowDragStyle = macInset
    ? ({ WebkitAppRegion: "drag" } as CSSProperties)
    : undefined;
  const windowNoDragStyle = macInset
    ? ({ WebkitAppRegion: "no-drag" } as CSSProperties)
    : undefined;

  const setView = (days: 1 | 3 | 7) => {
    setShowGrid(true);
    setViewDays(days);
    setAnchor((current) => startOfDay(current));
  };
  const goToday = useCallback(() => { setShowGrid(true); setAnchor(startOfDay(Date.now())); }, []);
  // A calendar gesture already supplies the time. The header starts with a sentence.
  const openCreate = useCallback((seed?: Partial<EventSeed>) => {
    if (!canEdit) return;
    setSelected(null);
    // One sheet at a time: the list and a routine sheet close before the editor opens.
    setExamples(false);
    setSheetRoutineId(null);
    if (!seed) { setNewOpen(true); return; }
    if (seed.quick) { setQuickSeed({ kind: "routine", at: nextHour(), durationMinutes: 30, botIds: [], ...seed }); return; }
    setEditor({ kind: "routine", at: nextHour(), durationMinutes: 30, ...seed, botIds: seed.botIds?.length ? seed.botIds : visibleBots.slice(0, 1).map(bot => bot.id) });
  }, [canEdit, visibleBots]);
  const editRoutine = (routine: Routine) => {
    const at = routine.schedule.type === "once" ? routine.schedule.at : routine.schedule.type === "interval" ? routine.schedule.anchorAt : routine.schedule.type === "limit_reset" || routine.schedule.type === "app_event" ? routine.nextRunAt ?? Date.now() : atLocalTime(Date.now(), routine.schedule.time);
    setEditor({ kind: "routine", at, durationMinutes: routine.durationMinutes, botIds: [routine.botId], routine });
  };
  const openRun = (run: RoutineRun) => {
    setSheetRoutineId(null);
    setAnchor(startOfDay(run.scheduledFor));
    setSelected({ kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: run.durationMinutes ?? 30, routine: state.routines.find((routine) => routine.id === run.routineId) ?? null, run });
    if (isUnseenRoutineProblem(run)) dispatch({ type: "markRoutineRunSeen", runId: run.id });
  };
  const changeFromSentence = (change: SentenceChange) => {
    setNewOpen(false);
    // The full schedule goes in, so an interval or custom weekdays open as read
    // (the editor works out the repeat from it).
    setEditor({ kind: "routine", at: change.at, durationMinutes: 30, botIds: [change.botId], name: change.name, description: change.prompt, permissionMode: change.permissionMode, ...(change.schedule ? { schedule: change.schedule } : {}) });
  };
  const sheetRoutine = sheetRoutineId ? state.routines.find((routine) => routine.id === sheetRoutineId) ?? null : null;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (escapeIsFree(event, document)) {
        if (month.current?.hidePopover && month.current.matches(":popover-open")) return;
        event.preventDefault();
        onBack();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]")) return;
      // No page shortcut while a sheet or dialog is open (the All routines list included).
      if (newOpen || liveSelected || sheetRoutineId || watchPickerOpen || document.querySelector("[role=dialog][aria-modal=true], [data-settings-covered]")) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() === "c") { event.preventDefault(); openCreate(); }
      if (section !== "calendar") return;
      if (event.key.toLowerCase() === "t") goToday();
      if (event.key === "1") setView(1);
      if (event.key === "3") setView(3);
      if (event.key.toLowerCase() === "w") setView(7);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [section, openCreate, goToday, anchor, onBack, newOpen, liveSelected, sheetRoutineId, watchPickerOpen]);

  const upsertCall = (call: CalendarCall) => setCalls((current) => current.some((candidate) => candidate.id === call.id) ? current.map((candidate) => candidate.id === call.id ? call : candidate) : [call, ...current]);
  const moveEvent = async (dragged: { kind: EventKind; id: string; at: number }, nextAt: number) => {
    if (!canEdit || !ownerSettled) return;
    if (nextAt === dragged.at) return;
    try {
      if (dragged.kind === "routine") {
        const routine = state.routines.find((candidate) => candidate.id === dragged.id);
        if (!routine) return;
        if (routine.schedule.type !== "once" && !window.confirm("Move this entire recurring series?")) return;
        const response = await api(`/api/routines/${routine.id}`, { method: "PATCH", body: JSON.stringify({ schedule: scheduleAt(routine.schedule, dragged.at, nextAt, ownerZone) }) });
        dispatch({ type: "routinePatched", routine: response.routine });
      } else {
        const call = calls.find((candidate) => candidate.id === dragged.id);
        if (!call) return;
        if (call.schedule.type === "daily" && !window.confirm("Move this entire recurring series?")) return;
        const response = await api(`/api/calendar-calls/${call.id}`, { method: "PATCH", body: JSON.stringify({ schedule: scheduleAt(call.schedule, dragged.at, nextAt, ownerZone) }) });
        upsertCall(response.call);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const resizeEvent = async (item: CalendarEventItem, durationMinutes: number) => {
    if (!canEdit) return;
    try {
      if (item.kind === "routine" && item.routine) {
        const response = await api(`/api/routines/${item.routine.id}`, { method: "PATCH", body: JSON.stringify({ durationMinutes }) });
        dispatch({ type: "routinePatched", routine: response.routine });
      } else if (item.kind === "call") {
        const response = await api(`/api/calendar-calls/${item.call.id}`, { method: "PATCH", body: JSON.stringify({ durationMinutes }) });
        upsertCall(response.call);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const pickDate = (at: number) => { setShowGrid(true); setAnchor(startOfDay(at)); month.current?.hidePopover?.(); };
  const showProblems = () => {
    setSection("list");
    setBotFilter("all");
    setFilter("");
    setIssuesOnly(true);
    setSelected(null);
    setSheetRoutineId(null);
  };
  const create = (showExamples = false) => {
    if (canEdit) openCreate(); else setNewOpen(true);
    setExamples(showExamples);
  };
  const range = calendarRangeLabel(rangeStart, viewDays);
  return (
    <main ref={page} className="relative lk-stack h-full flex-1 overflow-hidden bg-app text-ink">
      <div inert={!!editor} className="shrink-0" onClickCapture={event => setTrigger((event.target as Element).closest("button"))}>
      <PageArea head>
        <header className={cn("lk-page-head -mt-3 pt-[calc(0.75rem+env(safe-area-inset-top))]", macInset && "pl-[70px]")} style={windowDragStyle}>
          <Button ref={backButtonRef} kind="quiet" icon={ArrowLeft} aria-label="Back" style={windowNoDragStyle} onClick={onBack} />
          <div className="min-w-0 flex-[1_1_240px]">
            <h1 className="lk-page-title">Routines</h1>
            <p className="mt-1 text-[13px] text-ink-secondary">{count ?
              <><b className="font-medium text-ink">{count === 1 ? t("ux.face-g1b.one") : t("ux.l5b.list.count", { count })}.</b> {nextText}</>
              : t("ux.face-g1b.lead")}</p>
          </div>
          <div className="lk-page-acts" style={windowNoDragStyle}>
            {running > 0 && <Badge icon={Loader2}>{running} active</Badge>}
            {canEdit && <Button icon={Eye} disabled={!visibleBots.length} onClick={() => setWatchPickerOpen(true)}>{t("ux.face-g1b.watch")}</Button>}
            {canEdit && <Button icon={Plus} aria-label={t("ux.l5b.new.button")} disabled={!visibleBots.length} onClick={() => create()}>{t("ux.l5b.new.button")}</Button>}
            <IconButton name={t("ux.l5b.close")} icon={X} onClick={onBack} />
          </div>
        </header>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs label={t("ux.face-g1b.tabs")} options={[
            { value: "calendar", label: t("ux.face-g1b.calendar") },
            { value: "list", label: t("ux.face-g1b.list"), count },
            ...(canEdit ? [{ value: "webhooks" as const, label: "Webhooks", count: state.webhooks?.length || undefined }] : []),
          ]} value={section} onPick={value => {
            setSection(value);
            setIssuesOnly(false);
            setSelected(null);
            setSheetRoutineId(null);
          }} />
          <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
            {section === "calendar" && <>
              <div className="flex items-center">
                <IconButton name="Previous dates" icon={ChevronLeft} onClick={() => pickDate(addDays(anchor, -viewDays))} />
                <Button onClick={goToday}>{t("ux.face-g1b.today")}</Button>
                <IconButton name="Next dates" icon={ChevronRight} onClick={() => pickDate(addDays(anchor, viewDays))} />
              </div>
              {width < 900 ? <>
                <Button kind="quiet" popoverTarget="routine-month">{range}</Button>
                <div ref={month} popover="auto" id="routine-month" className="m-auto w-[256px] bg-transparent text-ink">
                  <MiniMonth anchor={rangeStart} daysShown={viewDays} onSelect={pickDate} />
                </div>
              </> : <span className="text-[13px] font-medium">{range}</span>}
              {width >= 520 && <Segmented label={t("ux.face-g1b.days")} value={String(viewDays)}
                options={[{ value: "1", label: t("ux.face-g1b.day") }, { value: "3", label: t("ux.face-g1b.three") },
                  ...(width >= 900 ? [{ value: "7", label: t("ux.face-g1b.week") }] : [])]}
                onPick={days => setView(Number(days) as 1 | 3 | 7)} />}
            </>}
            {section === "list" && <>
              {paused.length > 0 && <Button kind="quiet" icon={Pause} aria-label={`Paused routines (${paused.length})`} onClick={() => setPausedOpen(true)}>{t("ux.l5b.when.paused")}</Button>}
              <Field type="search" className="max-w-[240px]" icon={Search} label={t("ux.l5b.list.filter")} placeholder={t("ux.l5b.list.filter")} value={filter} onChange={event => setFilter(event.target.value)} />
            </>}
            {section !== "webhooks" && <Select label={t("ux.face-g1b.allBots")} value={botFilter} onChange={event => setBotFilter(event.target.value)}>
              <option value="all">{t("ux.face-g1b.allBots")}</option>
              {visibleBots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </Select>}
          </div>
        </div>
        {(problemCount > 0 || schedulerLate || issuesOnly) && <Notice tone="warn"
          title={problemCount ? t(problemCount === 1 ? "ux.face-g1b.problemOne" : "ux.face-g1b.problems", { count: problemCount }) : <RoutineSchedulerNotice late={schedulerLate} />}
          text={problemCount ? <RoutineSchedulerNotice late={schedulerLate} /> : undefined}
          action={issuesOnly ? <Button onClick={() => setIssuesOnly(false)}>{t("ux.face-g1b.clear")}</Button> :
            problemCount ? <Button onClick={showProblems}>{t("ux.face-g1b.show")}</Button> : undefined} />}
        {error && <Button kind="quiet" after={X} onClick={() => setError("")}>{error}</Button>}
        {saved && <div role="status" data-routine-saved className="flex items-center gap-2 text-success">
          <CheckCircle2 size={16} /><span className="min-w-0 flex-1 truncate">{saved.text}</span>
          <IconButton name="Dismiss" icon={X} onClick={() => setSaved(null)} />
        </div>}
      </PageArea>
      </div>
      <div inert={!!editor} className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        onClickCapture={event => {
          // A second row can open without ending the active calendar lifetime.
          setTrigger((event.target as Element).closest<HTMLButtonElement>("[data-routine-list] button, button[data-event-card]"));
        }}>
      {section === "list" ? <PageArea>
        {failures.length > 0 && <Button kind="quiet" className="self-start" aria-label="Show routine problems" onClick={() => setProblemsOpen(true)}>Show routine problems</Button>}
        <UnloadableRoutines {...unloadable} canEdit={canEdit} />
        <RoutineList routines={issuesOnly ? state.routines.filter(r => problemIds.has(r.id)) : state.routines}
          filter={filter} botFilter={botFilter} canEdit={canEdit} onOpen={r => setSheetRoutineId(r.id)} onOpenRoom={onOpenRoom} />
      </PageArea> : canEdit && section === "webhooks" ? <WebhooksPanel bots={visibleBots} /> : <>
        {!canEdit && <PhoneRoutineList routines={state.routines} botName={botId => state.bots.find(bot => bot.id === botId)?.name}
          now={now} onOpen={r => setSheetRoutineId(r.id)} onNew={chief ? () => create() : null} />}
        <div className={cn("min-h-[320px] flex-1 [&>.lk-page]:flex [&_.lk-wrap]:flex-1 [&_.lk-wrap]:w-full [&_.lk-wrap]:pt-0 [&_.lk-wrap]:pb-4", canEdit ? "flex" : "hidden md:flex")}>
          <PageArea>
            {empty && !showGrid ? <Card className="grid flex-1 place-items-center">
              <EmptyState icon={CalendarDays} title={t("ux.face-g1b.empty")}
                text={chief ? t("ux.face-g1b.emptyHelp", { bot: chief.name }) : state.hydrated ? t("ux.face-g1b.noBots") : undefined}
                actions={chief ? <>
                  <Button kind="primary" icon={Plus} onClick={() => create()}>{t("ux.l5b.new.button")}</Button>
                  <Button onClick={() => create(true)}>{t("ux.face-g1b.examples")}</Button>
                </> : canEdit && <Button onClick={() => dispatch({ type: "newBot" })}>Create your first bot</Button>} />
            </Card> : <div className="flex min-h-0 flex-1 gap-4">
              {width >= 900 && <CalendarSidebar bots={visibleBots} counts={counts} loaded={state.hydrated === true}
                anchor={rangeStart} days={viewDays} onSelectDate={pickDate} canCreate={canEdit} />}
              <CalendarGrid anchor={rangeStart} days={viewDays} items={items} bots={state.bots} groups={state.groups}
                focusAt={saved?.at ?? null} onOpen={item => {
                  setSheetRoutineId(null);
                  setSelected(item);
                  if (item.kind === "routine" && item.run && isUnseenRoutineProblem(item.run)) dispatch({ type: "markRoutineRunSeen", runId: item.run.id });
                }} onCreate={openCreate} onMove={(item, at) => void moveEvent(item, at)} onResize={(item, duration) => void resizeEvent(item, duration)} />
            </div>}
          </PageArea>
        </div>
      </>}
      </div>
      {(quick || editor || liveSelected || sheetRoutine || newOpen || problemsOpen || pausedOpen || watchPickerOpen) && <CalendarLifetime>{owner => {
        const lifecycle = trigger?.isConnected && (watchPickerOpen || sheetRoutine || liveSelected || editor?.routine)
          ? { ...owner, opener: trigger } : owner;
        return <>
      {canEdit && quick && <QuickComposer lifecycle={lifecycle} draftKey={ownerKey} seed={quick} bots={visibleBots} onClose={() => setQuickSeed(null)} onMore={(seed) => { setQuickSeed(null); setEditor(seed); }} onSavedRoutine={(routine) => dispatch({ type: "routinePatched", routine })} onSavedCall={upsertCall} onSaved={announceSaved} />}
      {canEdit && editor && <EventEditor lifecycle={lifecycle} seed={editor} bots={visibleBots} onClose={() => setEditor(null)} onSavedCall={upsertCall} onSaved={announceSaved} />}
      {canEdit && watchPickerOpen && <RoutineWatchPicker lifecycle={lifecycle} bots={visibleBots} onClose={() => setWatchPickerOpen(false)} />}
      {liveSelected?.kind === "routine" && liveSelected.routine && !liveSelected.run && <RoutineSheet lifecycle={lifecycle} page={page} key={liveSelected.routine.id} routine={liveSelected.routine} canEdit={canEdit} onClose={() => setSelected(null)} onEdit={(routine) => { setSelected(null); editRoutine(routine); }} onOpenRun={openRun} />}
      {sheetRoutine && <RoutineSheet lifecycle={lifecycle} page={page} key={sheetRoutine.id} routine={sheetRoutine} canEdit={canEdit} onClose={() => setSheetRoutineId(null)} onEdit={(routine) => { setSheetRoutineId(null); editRoutine(routine); }} onOpenRun={openRun} />}
      {newOpen && <NewRoutineSheet lifecycle={lifecycle} examples={examples} chatOnly={!canEdit} onClose={() => setNewOpen(false)} onChange={changeFromSentence} onAskInChat={(botId) => { setNewOpen(false); onOpenRoom(botId); }} />}
      {liveSelected && !(liveSelected.kind === "routine" && liveSelected.routine && !liveSelected.run) && <EventDetails lifecycle={lifecycle} item={liveSelected} bots={state.bots} onClose={() => setSelected(null)} onEdit={() => { const seed: EventSeed = liveSelected.kind === "call" ? { kind: "call", at: liveSelected.at, durationMinutes: liveSelected.call.durationMinutes, botIds: liveSelected.call.botIds, call: liveSelected.call } : { kind: "routine", at: liveSelected.at, durationMinutes: liveSelected.routine?.durationMinutes ?? liveSelected.run?.durationMinutes ?? 30, botIds: [liveSelected.routine?.botId ?? liveSelected.run?.botId ?? ""].filter(Boolean), routine: liveSelected.routine ?? undefined }; setSelected(null); setEditor(seed); }} onCallChanged={(id) => { if (id) setCalls((current) => current.filter((call) => call.id !== id)); else void loadCalls(); }} onOpenRoom={onOpenRoom} />}
      {problemsOpen && <RoutineProblemsList lifecycle={lifecycle} runs={state.routineRuns} bots={state.bots} onClose={() => setProblemsOpen(false)} onMarkAllSeen={() => { dispatch({ type: "markAllRoutineRunsSeen" }); setProblemsOpen(false); }} onOpen={(run) => { setProblemsOpen(false); setAnchor(startOfDay(run.scheduledFor)); setSelected({ kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: run.durationMinutes ?? 30, routine: state.routines.find((routine) => routine.id === run.routineId) ?? null, run }); dispatch({ type: "markRoutineRunSeen", runId: run.id }); }} />}
      {pausedOpen && <PausedList lifecycle={lifecycle} routines={paused} bots={state.bots} groups={state.groups} onClose={() => setPausedOpen(false)} onEdit={(routine) => { setPausedOpen(false); const at = routine.schedule.type === "once" ? routine.schedule.at : routine.schedule.type === "interval" ? routine.schedule.anchorAt : routine.schedule.type === "limit_reset" || routine.schedule.type === "app_event" ? routine.nextRunAt ?? Date.now() : atLocalTime(Date.now(), routine.schedule.time); setEditor({ kind: "routine", at, durationMinutes: routine.durationMinutes, botIds: [routine.botId], routine }); }} onOpenRoom={onOpenRoom} />}
      </>; }}</CalendarLifetime>}
    </main>
  );
}
