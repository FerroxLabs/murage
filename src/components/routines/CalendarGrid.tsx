import "@/lib/face-g1b-words";
import { runStatusWords } from "@/lib/routine-sheet-model";
import { Menu, MenuRow } from "../ui/Menu";
import { Tip } from "../ui/Tip";
import { Check, ChevronDown, Phone } from "lucide-react";
import { useCalendarLayer, type CalendarLayerProps } from "@/components/CalendarLayer";
import { LayerSurface } from "@/components/LayerSurface";
import { limitWaitLabel } from "../ThreadFollowControls";
import { t } from "@/lib/i18n";
import { useEffect, useRef, useState, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  CircleAlert,
  Clock3,
  ExternalLink,
  FileText,
  Loader2,
  Paperclip,
  Pause,
  Play,
  Target,
  Trash2,
  UserRoundPlus,
  UsersRound,
  X,
} from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import { useDesktopSurface } from "@/lib/use-surface";
import { routineHealthNotes } from "@/lib/routine-health";
import { EngineSignInButton } from "../EngineSignInButton";
import { routineErrorText, routineNeedsCodexLogin } from "@/lib/routine-error";
import type { CalendarCall } from "@/lib/calendar-calls";
import { cn } from "@/lib/cn";
import { CALENDAR_STATUS_DOT, CALENDAR_STATUS_SPOKEN, calendarCardLayout, calendarStatusTone } from "@/lib/calendar-card-layout";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "../ui/BoxShell";
import { EMBER_COLORS } from "@/lib/mascot";
import {
  addDays,
  atLocalTime,
  CALENDAR_SLOT_MINUTES,
  eventTimeCaption,
  formatGmtOffset,
  slotAt,
  startOfDay,
  type RoutineCalendarItem,
} from "@/lib/routine-calendar";
import type { RoutineGoalStatus } from "@/lib/routines";
import { api, roomAnswer, useStore, type Bot, type Group } from "@/state/store";
import { resourceWaitLabel } from "@/lib/resource-wait";
import { findTask } from "@/lib/task-window";
import {
  DAY_NAMES,
  type EventKind,
  type EventSeed,
  niceTime,
  niceDate,
  durationLabel,
  intervalLabel,
  scheduleLabel,
  AttachmentChips,
} from "./CalendarShared";

const HOUR_HEIGHT = 52;

const BOT_DRAG_TYPE = "application/x-murage-bot";
const EVENT_DRAG_TYPE = "application/x-murage-calendar-event";

type CallOccurrence = {
  id: string;
  at: number;
  durationMinutes: number;
  call: CalendarCall;
};

export type CalendarEventItem =
  | ({ kind: "routine" } & RoutineCalendarItem)
  | ({ kind: "call" } & CallOccurrence);

export function projectCalls(calls: CalendarCall[], from: number, to: number, timeZone?: string): CallOccurrence[] {
  const items: CallOccurrence[] = [];
  for (const call of calls) {
    if (call.schedule.type === "once") {
      if (call.schedule.at >= from && call.schedule.at < to) {
        items.push({ id: `call-${call.id}-${call.schedule.at}`, at: call.schedule.at, durationMinutes: call.durationMinutes, call });
      }
      continue;
    }
    for (let day = addDays(startOfDay(from), -1); day < addDays(to, 1); day = addDays(day, 1)) {
      if (!call.schedule.weekdays.includes(new Date(day).getDay())) continue;
      const at = atLocalTime(day, call.schedule.time, timeZone);
      if (at >= from && at < to && at >= call.createdAt) {
        items.push({ id: `call-${call.id}-${at}`, at, durationMinutes: call.durationMinutes, call });
      }
    }
  }
  return items.sort((left, right) => left.at - right.at);
}

function goalStatusLabel(status: RoutineGoalStatus): string {
  if (status === "needs-input") return "needs your input";
  if (status === "limit-reached") return "turn limit reached";
  return status;
}

function halfHour(at: number) {
  const date = new Date(at);
  return date.getHours() * 2 + Math.floor(date.getMinutes() / 30);
}

function tilePosition(at: number, layout: { column: number; columns: number }) {
  return {
    left: `calc(${100 * layout.column / layout.columns}% + 4px)`,
    width: `calc(${100 / layout.columns}% - 8px)`,
    top: halfHour(at) * HOUR_HEIGHT / 2,
  };
}

const tileClass = "group absolute z-10 flex h-6 items-center gap-1 overflow-hidden rounded-[7px] bg-[var(--tile-h)] px-1.5 text-left text-[12px] font-medium text-ink hover:bg-[var(--sel)] focus-visible:bg-[var(--sel)]";

function CalendarEventCard({
  item,
  bots,
  groups,
  layout,
  onOpen,
  onResize,
}: {
  item: CalendarEventItem;
  bots: Bot[];
  groups: Group[];
  layout: { column: number; columns: number };
  onOpen: () => void;
  onResize: (minutes: number) => void;
}) {
  const canEdit = useDesktopSurface() === true;
  const isCall = item.kind === "call";
  const routine = item.kind === "routine" ? item.routine : null;
  const run = item.kind === "routine" ? item.run : null;
  const isRoomGoal = !isCall && (run?.target ?? routine?.target) === "room-goal";
  const room = isRoomGoal
    ? groups.find((candidate) => candidate.id === (run?.groupId ?? routine?.groupId))
    : undefined;
  const ownerIds = isCall ? item.call.botIds : [run?.botId ?? routine?.botId ?? ""];
  const ownerBots = ownerIds.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  const primary = ownerBots[0];
  const name = isCall ? item.call.name : run?.routineName ?? routine?.name ?? "Routine";
  const color = isCall ? "#6d7cff" : primary ? EMBER_COLORS[primary.color] : "#666";
  const [previewDuration, setPreviewDuration] = useState(item.durationMinutes);
  useEffect(() => setPreviewDuration(item.durationMinutes), [item.durationMinutes]);
  const status = run?.status;
  const { state: limitState } = useStore();
  const statusLabel = run?.goalStatus ? goalStatusLabel(run.goalStatus) : run?.status === "queued" && run.limitWait ? limitWaitLabel(run.limitWait.engineKey, limitState.instances) : status?.replace("waiting", "needs you").replace("needs-you", "waiting on you");
  const canMove = canEdit && (isCall || Boolean(routine && !run));
  const schedule = isCall ? item.call.schedule : routine?.schedule;
  const recurring = Boolean(schedule && schedule.type !== "once");
  const intervalCadence = schedule?.type === "interval" ? intervalLabel(schedule.everyMinutes) : null;

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const startY = event.clientY;
    const startDuration = previewDuration;
    let next = startDuration;
    const move = (pointer: PointerEvent) => {
      next = Math.max(CALENDAR_SLOT_MINUTES, Math.min(240, Math.round((startDuration + ((pointer.clientY - startY) / HOUR_HEIGHT) * 60) / CALENDAR_SLOT_MINUTES) * CALENDAR_SLOT_MINUTES));
      setPreviewDuration(next);
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      if (next === item.durationMinutes) return;
      if (recurring && !window.confirm("Resize this entire recurring series?")) {
        setPreviewDuration(item.durationMinutes);
        return;
      }
      onResize(next);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up, { once: true });
  };

  const height = 24;
  const fit = calendarCardLayout(height);
  const tone = fit === "roomy" || isCall ? null : calendarStatusTone(status);
  const detail = intervalCadence ?? (isCall ? `${ownerBots.length} bot${ownerBots.length === 1 ? "" : "s"}` : isRoomGoal ? `Team goal · ${room?.name ?? "Channel"}${statusLabel ? ` · ${statusLabel}` : ""}` : statusLabel ?? primary?.name);

  const tip = [name, primary?.name, niceTime(item.at), detail !== primary?.name && detail, isCall && durationLabel(previewDuration)].filter(Boolean).join(" · ");
  return <Tip text={tip}>
    <button type="button" data-event-card data-fit={fit} title={tip} aria-label={tone ? `${tip} · ${t(CALENDAR_STATUS_SPOKEN[tone])}` : tip} draggable={canMove}
      onDragStart={event => {
        if (!canMove) return event.preventDefault();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(EVENT_DRAG_TYPE, JSON.stringify({ kind: item.kind, id: isCall ? item.call.id : routine!.id, at: item.at }));
      }}
      onClick={event => { event.stopPropagation(); onOpen(); }}
      className={cn(tileClass, tone === "done" && startOfDay(item.at) === startOfDay(Date.now()) && "opacity-60")}
      style={{ ...tilePosition(item.at, layout), boxShadow: `inset 3px 0 ${color}` }}>
      {isCall && <Phone size={12} aria-hidden className="shrink-0" />}
      {tone === "done" ? <Check size={12} data-calendar-status={tone} aria-hidden className="shrink-0 text-success" />
        : tone && <span data-calendar-status={tone} aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", CALENDAR_STATUS_DOT[tone])} />}
      {tone && <span className="sr-only" data-calendar-status-text="">{t(CALENDAR_STATUS_SPOKEN[tone])}</span>}
      <span className="truncate">{name}</span>
      {canEdit && isCall && <div onPointerDown={beginResize} className="absolute inset-x-1 bottom-0 h-1.5 cursor-ns-resize rounded-full opacity-0 group-hover:opacity-100" aria-label="Resize event">
        <div className="mx-auto mt-0.5 h-0.5 w-5 rounded-full bg-ink-secondary" />
      </div>}
    </button>
  </Tip>;
}

export function CalendarGrid({
  anchor,
  days,
  items,
  bots,
  groups,
  onOpen,
  onCreate,
  onMove,
  onResize,
  focusAt,
}: {
  anchor: number;
  days: number;
  items: CalendarEventItem[];
  bots: Bot[];
  groups: Group[];
  onOpen: (item: CalendarEventItem) => void;
  onCreate: (seed: EventSeed) => void;
  onMove: (item: { kind: EventKind; id: string; at: number }, nextAt: number) => void;
  onResize: (item: CalendarEventItem, duration: number) => void;
  /** A moment the grid should bring into view — a routine that was just
   * saved. Changing it scrolls; it is never a default. */
  focusAt?: number | null;
}) {
  const canEdit = useDesktopSurface() === true;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ day: number; start: number; end: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<{ day: number; at: number } | null>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const today = startOfDay(now.getTime());
  const nowTop = (now.getHours() + now.getMinutes() / 60) * HOUR_HEIGHT;
  const starts = Array.from({ length: days }, (_, index) => addDays(anchor, index));
  const minDayWidth = days === 7 ? 68 : days === 3 ? 116 : 180;
  const gridTemplateColumns = `56px repeat(${days}, minmax(${minDayWidth}px, 1fr))`;
  const minWidth = 56 + days * minDayWidth;

  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const now = new Date();
    const hour = starts.includes(today) ? Math.max(0, now.getHours() - 2) : 7;
    viewport.scrollTo({ top: hour * HOUR_HEIGHT });
  }, [days]);

  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !focusAt) return;
    viewport.scrollTo({ top: Math.max(0, new Date(focusAt).getHours() - 1) * HOUR_HEIGHT, behavior: "smooth" });
  }, [focusAt]);

  const beginSelection = (event: ReactPointerEvent<HTMLDivElement>, day: number) => {
    if (!canEdit) return;
    if (event.button !== 0 || (event.target as HTMLElement).closest("[data-event-card], [role=menu]")) return;
    if (event.shiftKey) event.preventDefault(); // Keep the keyboard opener through Quick create and More options.
    const rect = event.currentTarget.getBoundingClientRect();
    const start = slotAt(day, event.clientY, rect.top, HOUR_HEIGHT);
    let end = start + 30 * 60_000;
    setSelection({ day, start, end });
    const move = (pointer: PointerEvent) => {
      const current = slotAt(day, pointer.clientY, rect.top, HOUR_HEIGHT);
      end = Math.max(start + CALENDAR_SLOT_MINUTES * 60_000, current + CALENDAR_SLOT_MINUTES * 60_000);
      setSelection({ day, start, end });
    };
    const up = (pointer: PointerEvent) => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      setSelection(null);
      onCreate({ kind: "routine", quick: pointer.shiftKey, at: start, durationMinutes: Math.max(CALENDAR_SLOT_MINUTES, Math.round((end - start) / 60_000)), botIds: [], anchor: { x: pointer.clientX, y: pointer.clientY } });
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up, { once: true });
  };

  const drop = (event: ReactDragEvent<HTMLDivElement>, day: number) => {
    if (!canEdit) return;
    event.preventDefault();
    setDragPreview(null);
    const rect = event.currentTarget.getBoundingClientRect();
    const at = slotAt(day, event.clientY, rect.top, HOUR_HEIGHT);
    const botId = event.dataTransfer.getData(BOT_DRAG_TYPE);
    if (botId) return onCreate({ kind: "routine", at, durationMinutes: 30, botIds: [botId], anchor: { x: event.clientX, y: event.clientY } });
    const raw = event.dataTransfer.getData(EVENT_DRAG_TYPE);
    if (!raw) return;
    try {
      const item = JSON.parse(raw) as { kind: EventKind; id: string; at: number };
      onMove(item, at);
    } catch {
      // Ignore drags from another application.
    }
  };

  const previewDrop = (event: ReactDragEvent<HTMLDivElement>, day: number) => {
    if (!canEdit) return;
    if (!event.dataTransfer.types.includes(BOT_DRAG_TYPE) && !event.dataTransfer.types.includes(EVENT_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = event.dataTransfer.types.includes(EVENT_DRAG_TYPE) ? "move" : "copy";
    const rect = event.currentTarget.getBoundingClientRect();
    const at = slotAt(day, event.clientY, rect.top, HOUR_HEIGHT);
    setDragPreview((current) => current?.day === day && current.at === at ? current : { day, at });
  };

  return (
    <div ref={scrollRef} className="lk-card isolate min-h-0 min-w-0 flex-1 overflow-auto">
      <div className="sticky top-0 z-30 grid h-[52px] bg-card" style={{ gridTemplateColumns, minWidth }}>
        <div className="grid place-items-center text-[11px] text-ink-secondary">{formatGmtOffset(-new Date(anchor).getTimezoneOffset())}</div>
        {starts.map(start => {
          const date = new Date(start);
          const isToday = start === today;
          return <div key={start} role="columnheader" className="flex items-center justify-center gap-1 text-[12.5px] font-medium text-ink-secondary">
            {DAY_NAMES[date.getDay()]}
            <span className={cn("grid size-[26px] place-items-center rounded-full text-sm font-semibold", isToday ? "bg-ink text-app" : "text-ink")}>{date.getDate()}</span>
          </div>;
        })}
      </div>
      <div role="grid" aria-description={canEdit ? t("ux.face-g1b.quick") : undefined} aria-label="Routine and call calendar" onDragEnd={() => setDragPreview(null)} className="relative grid" style={{ height: HOUR_HEIGHT * 24, gridTemplateColumns, minWidth }}>
        <div className="relative border-r border-[var(--lk-line-soft)]">
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="absolute right-2 -translate-y-1/2 text-[11.5px] tabular-nums text-ink-secondary" style={{ top: hour * HOUR_HEIGHT }}>
            {hour && (!starts.includes(today) || Math.abs(hour * HOUR_HEIGHT - nowTop) > 15) ? String(hour).padStart(2, "0") + ":00" : ""}
          </div>)}
        </div>
        {starts.includes(today) && <div className="pointer-events-none absolute inset-x-0 z-20 flex items-center" style={{ top: nowTop }}>
          <span className="absolute w-[50px] text-right text-[11.5px] font-medium tabular-nums text-accent-text">{now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}</span>
          <span className="ml-[52px] size-2 rounded-full bg-accent" /><span className="h-px flex-1 bg-accent" />
        </div>}
        {starts.map(start => {
          const slots = new Map<number, CalendarEventItem[]>();
          for (const item of items) {
            if (startOfDay(item.at) !== start) continue;
            const key = halfHour(item.at);
            if (!slots.has(key)) slots.set(key, []);
            slots.get(key)!.push(item);
          }
          const selected = selection?.day === start ? selection : null;
          const preview = dragPreview?.day === start ? dragPreview : null;
          return (
            <div key={start} role="gridcell" aria-label={`${niceDate(start)} calendar`} onPointerDown={(event) => beginSelection(event, start)} onDragOver={(event) => previewDrop(event, start)} onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragPreview(null); }} onDrop={(event) => drop(event, start)} className={cn("relative border-r border-hairline/40 last:border-r-0", start === today && "bg-[var(--tile)]")}>
              {Array.from({ length: 48 }, (_, half) => <div key={half} className={cn("pointer-events-none absolute inset-x-0 border-t", half % 2 === 0 ? "border-hairline/30" : "border-hairline/10")} style={{ top: (half / 2) * HOUR_HEIGHT }} />)}
              {selected && <div className="pointer-events-none absolute inset-x-1 z-10 rounded-md border border-accent/70 bg-accent/20" style={{ top: ((new Date(selected.start).getHours() * 60 + new Date(selected.start).getMinutes()) / 60) * HOUR_HEIGHT, height: Math.max(16, ((selected.end - selected.start) / 3_600_000) * HOUR_HEIGHT) }} />}
              {preview && <div className="pointer-events-none absolute inset-x-1 z-20 rounded-md border border-accent/80 bg-accent/25 shadow-sm" style={{ top: ((new Date(preview.at).getHours() * 60 + new Date(preview.at).getMinutes()) / 60) * HOUR_HEIGHT, height: HOUR_HEIGHT / 2 }}><div className="px-2 py-1 text-[9.5px] font-medium text-accent">{niceTime(preview.at)}</div></div>}
              {[...slots].map(([slot, events]) => {
                const routines = events.filter(item => item.kind === "routine");
                const calls = events.filter(item => item.kind === "call");
                const columns = calls.length + (routines.length ? 1 : 0);
                const cards = routines.length > 1 ? calls : [...calls, ...routines];
                const label = t("ux.l5b.list.count", { count: routines.length });
                return <div key={slot} className="contents">
                  {cards.map((item, column) => <CalendarEventCard key={item.id} item={item} bots={bots} groups={groups}
                    layout={{ column, columns }} onOpen={() => onOpen(item)} onResize={minutes => onResize(item, minutes)} />)}
                  {routines.length > 1 && <Menu label={label} trigger={props =>
                    <button type="button" data-event-card className={tileClass} {...props}
                      style={tilePosition(routines[0]!.at, { column: calls.length, columns })}>
                      <span className="truncate">{label}</span><ChevronDown size={12} className="shrink-0" />
                    </button>}>
                    {routines.map(item => {
                      const bot = bots.find(candidate => candidate.id === (item.run?.botId ?? item.routine?.botId));
                      return <div key={item.id} draggable={canEdit && !!item.routine && !item.run}
                        onDragStart={event => {
                          if (!canEdit || !item.routine || item.run) return event.preventDefault();
                          event.dataTransfer.effectAllowed = "move";
                          event.dataTransfer.setData(EVENT_DRAG_TYPE, JSON.stringify({ kind: item.kind, id: item.routine.id, at: item.at }));
                        }}>
                        <MenuRow label={item.run?.routineName ?? item.routine?.name ?? "Routine"}
                          detail={[bot?.name, niceTime(item.at), item.run && runStatusWords(item.run.status)].filter(Boolean).join(" · ")}
                          onSelect={() => onOpen(item)} />
                      </div>;
                    })}
                  </Menu>}
                </div>;
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function EventDetails({ lifecycle,
  item,
  bots,
  onClose,
  onEdit,
  onCallChanged,
  onOpenRoom,
}: {
  item: CalendarEventItem;
  bots: Bot[];
  onClose: () => void;
  onEdit: () => void;
  onCallChanged: (id: string | null) => void;
  onOpenRoom: (id: string) => void;
} & CalendarLayerProps) {
  const { state, dispatch } = useStore();
  const canEdit = useDesktopSurface() === true;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const isCall = item.kind === "call";
  const routine = item.kind === "routine" ? item.routine : null;
  const run = item.kind === "routine" ? item.run : null;
  const call = item.kind === "call" ? item.call : null;
  const isRoomGoal = !isCall && (run?.target ?? routine?.target) === "room-goal";
  const goalGroupId = isRoomGoal ? run?.groupId ?? routine?.groupId : undefined;
  const goalGroup = state.groups.find((group) => group.id === goalGroupId);
  const executionThreadId = run?.executionThreadId ?? run?.threadId;
  // SL-L L1: a run waiting for its seat shows the same place in line as the chat chip.
  const runBot = run && executionThreadId ? bots.find((candidate) => candidate.id === run.botId) : undefined;
  const selection = findTask(runBot, executionThreadId)?.modelSelection ?? runBot?.modelSelection;
  const engine = run?.target === "bot" && !selection?.connectionId
    ? state.instances.find(i => i.instanceId === selection?.instanceId) : undefined;
  const login = routineNeedsCodexLogin(run?.error)
    ? engine?.driverKind === "codex" && engine
    : engine?.snapshot?.authenticated === false && engine.install?.signInCommand && /^(?:unexpected status )?401 Unauthorized\b/i.test(run?.error ?? "") && engine;
  const runWaitLabel = run?.status === "running" && runBot && executionThreadId
    ? resourceWaitLabel(findTask(runBot, executionThreadId)?.waitingFor)
    : undefined;
  const botIds = call?.botIds ?? [run?.botId ?? routine?.botId ?? ""];
  const invited = botIds.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  const primary = invited[0];
  const title = call?.name ?? run?.routineName ?? routine?.name ?? "Routine";
  const description = call?.description ?? run?.prompt ?? routine?.prompt ?? "";
  const attachments = call?.attachments ?? run?.attachments ?? routine?.attachments ?? [];
  const roomId = call?.botIds.length === 1 ? primary?.id : undefined;
  const safetyLimit = run ? run.timeoutMinutes : routine?.timeoutMinutes;

  const openRunTask = () => {
    if (!executionThreadId) return;
    if (isRoomGoal && goalGroupId) {
      dispatch({ type: "switchGroupTask", groupId: goalGroupId, threadId: executionThreadId });
      onOpenRoom(goalGroupId);
    } else if (primary) {
      dispatch({ type: "select", id: primary.id });
      dispatch({ type: "switchTask", botId: primary.id, threadId: executionThreadId });
    }
    onClose();
  };

  const invoke = async (path: string, method = "POST", body?: unknown) => {
    if (working || (method === "PATCH" && !canEdit)) return;
    setWorking(true);
    setError("");
    try {
      const response = await api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (response.routine) dispatch({ type: "routinePatched", routine: response.routine });
      if (response.run) dispatch({ type: "routineRunPatched", run: response.run });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  const joinRoom = async () => {
    if (!call) return;
    setWorking(true);
    setError("");
    try {
      const { group: created } = await api(`/api/calendar-calls/${call.id}/room`, { method: "POST" });
      dispatch(roomAnswer(created));
      onOpenRoom(created.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  const deleteEvent = async () => {
    if (!canEdit || working || !window.confirm(`Delete “${title}”?`)) return;
    setWorking(true);
    setError("");
    try {
      if (call) {
        await api(`/api/calendar-calls/${call.id}`, { method: "DELETE" });
        onCallChanged(call.id);
      } else if (routine) {
        await api(`/api/routines/${routine.id}`, { method: "DELETE" });
        dispatch({ type: "routineDeleted", routineId: routine.id });
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  // A past run's record only: the routine and its other runs stay. A run
  // still going is cancelled instead (the server refuses to delete it).
  const runIsPast = Boolean(run && !["queued", "running", "waiting", "needs-you"].includes(run.status));
  const deleteRun = async () => {
    if (!run || !canEdit || working || !runIsPast || !window.confirm("Delete this run from the history? The routine and its other runs stay.")) return;
    setWorking(true);
    setError("");
    try {
      await api(`/api/routine-runs/${encodeURIComponent(run.id)}`, { method: "DELETE" });
      dispatch({ type: "routineRunDeleted", runId: run.id });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  const eventSchedule = (routine ?? call)?.schedule ?? null;
  const timeCaption = eventTimeCaption({
    ran: item.kind === "routine" && Boolean(item.run),
    at: item.at,
    when: `${niceDate(item.at)} · ${niceTime(item.at)}${isCall ? ` to ${niceTime(item.at + item.durationMinutes * 60_000)}` : ""}`,
    schedule: eventSchedule,
    scheduleText: eventSchedule ? scheduleLabel(eventSchedule) : null,
  });

  const modalRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(modalRef, "routine-event-details", onClose, lifecycle);
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/50 p-3 backdrop-blur-[2px]" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Routine details" className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-full max-w-[520px] rounded-2xl border border-hairline/60 bg-panel shadow-2xl")}>
        <BoxHead className="items-start justify-start gap-4 border-b border-hairline/40 px-5 py-4">
          <span className={cn("mt-1 size-4 shrink-0 rounded", isCall ? "bg-[#6d7cff]" : "bg-accent")} />
          <div className="min-w-0 flex-1">
            <div className="text-[19px] font-semibold text-ink">{title}</div>
            <div className="mt-1 text-[12.5px] text-ink-secondary">{timeCaption.occurrence}</div>
            {timeCaption.schedule && <div className="mt-1 text-[11.5px] text-ink-secondary">{timeCaption.schedule}</div>}
          </div>
          <button onClick={onClose} className="rounded-full p-2 text-ink-secondary hover:bg-raised hover:text-ink" aria-label="Close"><X size={17} /></button>
        </BoxHead>

        <BoxBody className="space-y-4 px-5 py-4">
          <div className="flex items-start gap-3">
            {isRoomGoal ? <Target size={17} className="mt-1 shrink-0 text-ink-secondary" /> : <UserRoundPlus size={17} className="mt-1 shrink-0 text-ink-secondary" />}
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-medium uppercase tracking-wider text-ink-secondary">{isCall ? "Bots invited" : isRoomGoal ? "Lead coordinator" : "Assigned bot"}</div>
              <div className="mt-2 flex flex-wrap gap-2">
                {invited.map((bot) => <div key={bot.id} className="flex items-center gap-2 rounded-full border border-hairline/50 bg-inset py-1 pl-1 pr-2.5"><BotAvatar bot={bot} state="idle" size={26} animated={false} /><span className="text-[11.5px] text-ink">{bot.name}</span></div>)}
              </div>
            </div>
          </div>
          {isRoomGoal && (
            <div className="flex items-start gap-3">
              <UsersRound size={17} className="mt-1 shrink-0 text-ink-secondary" />
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-ink-secondary">Team goal channel</div>
                <div className="mt-1 text-[12.5px] text-ink">{goalGroup?.name ?? "Channel unavailable"}</div>
              </div>
            </div>
          )}
          {description && <div className="flex items-start gap-3"><FileText size={17} className="mt-1 shrink-0 text-ink-secondary" /><div className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink">{description}</div></div>}
          {attachments.length > 0 && <div className="flex items-start gap-3"><Paperclip size={17} className="mt-1 shrink-0 text-ink-secondary" /><div className="min-w-0 flex-1 space-y-2"><AttachmentChips attachments={attachments} />{call && <div className="text-[11px] leading-relaxed text-ink-secondary">{call.botIds.length > 1 ? "These references will be shared in the channel when the event starts." : "These references stay with the event and are available when you join the channel."}</div>}</div></div>}
          {!isCall && <div className="flex items-start gap-3"><Clock3 size={17} className="mt-1 shrink-0 text-ink-secondary" /><div><div className="text-[11px] font-medium uppercase tracking-wider text-ink-secondary">Run limit</div><div className="mt-1 text-[12.5px] text-ink">{safetyLimit == null ? "No time limit" : `Stops if still running after ${durationLabel(safetyLimit)}`}</div></div></div>}
          {routine?.carryLastReport === true && routine.schedule.type !== "once" && <div className="flex items-start gap-3"><FileText size={17} className="mt-1 shrink-0 text-ink-secondary" /><div className="text-[12px] text-ink-secondary">{t("routines.carryLastReport")}</div></div>}
          {routine && routineHealthNotes(routine).map((note) => <div key={note.text} className={cn("flex items-start gap-2 text-[11.5px] leading-relaxed", note.tone === "danger" ? "text-danger" : "text-ink-secondary")}><CircleAlert size={13} className="mt-0.5 shrink-0" />{note.text}</div>)}
          {login && <EngineSignInButton instanceId={login.instanceId} name={login.displayName} command={login.install?.signInCommand} />}
          {run && <div className="rounded-xl border border-hairline/40 bg-inset p-3"><div className="flex items-center gap-2 text-[12px] font-medium capitalize text-ink">{run.status === "running" && <Loader2 size={13} className="animate-spin text-accent" />}{run.goalStatus ? goalStatusLabel(run.goalStatus) : run.status.replace("waiting", "needs you").replace("needs-you", "waiting on you")}</div>{runWaitLabel && <div className="mt-2 text-[11.5px] leading-relaxed text-ink-secondary">{runWaitLabel}</div>}{run.output && <div className="mt-2 whitespace-pre-wrap text-[11.5px] leading-relaxed text-ink-secondary">{run.output}</div>}{run.error && <div className="mt-2 text-[11.5px] text-danger">{login ? t("providerError.named.signIn.title", { service: login.displayName }) : routineErrorText(run.error)}</div>}{run.notes?.map((note) => <div key={note} className="mt-2 break-words text-[11.5px] leading-relaxed text-ink-secondary">{note}</div>)}{run.notesMore ? <div className="mt-2 text-[11.5px] text-ink-secondary">{run.notesMore === 1 ? "1 more command like these ran." : `${run.notesMore} more commands like these ran.`}</div> : null}</div>}
          {run?.attention && run.status === "queued" && run.limitWait && <div data-routine-limit-wait className="rounded-xl border border-hairline/40 bg-inset px-3 py-2.5 text-[11.5px] text-ink-secondary"><div className="font-semibold text-ink">{limitWaitLabel(run.limitWait.engineKey, state.instances)}</div><div className="mt-1">{run.attention}</div></div>}
          {run?.attention && !(run.status === "queued" && run.limitWait) && <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-warning"><CircleAlert size={15} className="mt-0.5 shrink-0" /><div className="min-w-0"><div className="text-[11.5px] font-semibold">Needs your attention</div><div className="mt-1 whitespace-pre-wrap text-[11.5px] leading-relaxed">{run.attention}</div></div></div>}
          {run?.status === "needs-you" && <div className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-[11.5px] text-warning">This run reached its time limit while waiting on you{run.attention ? `: ${run.attention}` : ""}. Answer it in the routine's conversation and the run carries on.</div>}
          {run?.status === "waiting" && !run.attention && <div className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-[11.5px] text-warning">{isRoomGoal ? "This team goal needs your answer. Open its channel task to continue the run." : "This bot needs your answer. Open its task to continue the run."}</div>}
          {error && <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-[11.5px] text-danger">{error}</div>}
        </BoxBody>

        <BoxFoot className="flex-wrap justify-start border-t border-hairline/40 px-4 py-3">
          {roomId && <button onClick={() => onOpenRoom(roomId)} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-white hover:brightness-110"><ExternalLink size={13} />Join channel</button>}
          {call && call.botIds.length > 1 && <button onClick={joinRoom} disabled={working} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50"><ExternalLink size={13} />Join channel</button>}
          {isRoomGoal && goalGroup && !executionThreadId && <button onClick={() => { onOpenRoom(goalGroup.id); onClose(); }} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-white hover:brightness-110"><ExternalLink size={13} />Open channel</button>}
          {routine && <button onClick={() => void invoke(`/api/routines/${routine.id}/run`)} disabled={working} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50"><Play size={13} />{t("ux.l5b.once.runNow")}</button>}
          {executionThreadId && (isRoomGoal ? goalGroup : primary) && <button onClick={openRunTask} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"><ExternalLink size={13} />{isRoomGoal ? "Open channel task" : "Open task"}</button>}
          {run && ["queued", "running", "waiting", "needs-you"].includes(run.status) && <button onClick={() => void invoke(`/api/routine-runs/${run.id}/cancel`)} disabled={working} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"><X size={13} />Cancel run</button>}
          {!canEdit && (routine || call) && <p className="w-full text-[12px] text-ink-secondary">Create or change schedules in the desktop app. You can also ask the bot to propose a routine for your review here.</p>}
          {canEdit && <div className="ml-auto flex items-center gap-1">
            {(routine || call) && <button onClick={onEdit} className="rounded-lg px-3 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink">Edit</button>}
            {run && runIsPast && <button disabled={working} onClick={() => void deleteRun()} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40"><Trash2 size={13} />Delete run</button>}
            {routine && <button disabled={working} onClick={() => void invoke(`/api/routines/${routine.id}`, "PATCH", { enabled: !routine.enabled })} className="rounded-lg p-2 text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40" aria-label={routine.enabled ? "Pause routine" : "Resume routine"} title={routine.enabled ? "Pause routine" : "Resume routine"}>{routine.enabled ? <Pause size={15} /> : <Play size={15} />}</button>}
            {(routine || call) && <button disabled={working} onClick={() => void deleteEvent()} className="rounded-lg p-2 text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40" aria-label={isCall ? "Delete call" : "Delete routine"} title={isCall ? "Delete call" : "Delete routine"}><Trash2 size={15} /></button>}
          </div>}
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}
