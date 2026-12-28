import { openLayers } from "@/lib/focus-trap";
import { CalendarLifetime, useCalendarLayer, type CalendarLayerProps } from "@/components/CalendarLayer";
import { LayerSurface } from "@/components/LayerSurface";
import { RoutineSchedulerNotice, useRoutineSchedulerLate } from "./RoutineSchedulerNotice";
import { limitWaitLabel } from "./ThreadFollowControls";
import { t } from "@/lib/i18n";
import { UnloadableRoutines } from "./UnloadableRoutines";
import { RoutineVersionHistory } from "./ProcedureVersionHistory";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
} from "react";
import {
  ArrowLeft,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  Cloud,
  ExternalLink,
  FileText,
  Laptop,
  Loader2,
  Paperclip,
  Pause,
  Play,
  Plus,
  Repeat2,
  Search,
  Target,
  Trash2,
  UserRoundPlus,
  UsersRound,
  Video,
  Webhook,
  X,
} from "lucide-react";

import { BotAvatar } from "@/components/Avatar";
import { pathForFile } from "@/components/ComposerAttachments";
import { CalendarSidebar } from "@/components/routines/CalendarSidebar";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { useDesktopSurface } from "@/lib/use-surface";
import { WebhooksPanel } from "@/components/WebhooksPanel";
import { RoutineWatchPicker } from "@/components/RoutineWatchPicker";
import { RoutineProblemsList, unseenRoutineProblems } from "@/components/routines/RoutineProblemsList";
import { RoutineListSheet, RoutineSheet } from "@/components/routines/RoutineSheet";
import { NewRoutineSheet, type SentenceChange } from "@/components/routines/NewRoutineSheet";
import { PhoneRoutineList } from "@/components/phone/PhoneRoutineList";
import { routineHealthNotes, routineOverlapHelp } from "@/lib/routine-health";
import { routineInstructionsLimit } from "@/lib/routine-instructions-limit";
import { EngineSignInButton } from "./EngineSignInButton";
import { routineErrorText, routineNeedsCodexLogin } from "@/lib/routine-error";
import { isUnseenRoutineProblem } from "../../shared/routine-problems";
import type { CalendarCall, CalendarCallAttachment, CalendarCallInput } from "@/lib/calendar-calls";
import { botRole } from "@/lib/bot-role";
import { cn } from "@/lib/cn";
import { imeComposing } from "@/lib/composer-enter";
import { CALENDAR_STATUS_DOT, CALENDAR_STATUS_SPOKEN, calendarCardLayout, calendarStatusTone } from "@/lib/calendar-card-layout";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import {
  intakeFiles,
  type Attachment,
} from "@/lib/composer-attachments";
import { imageAttachmentFromFile } from "@/lib/composer-image-upload";
import { fileAttachmentFromFile } from "@/lib/composer-file-upload";
import { EMBER_COLORS, type EmberState } from "@/lib/mascot";
import {
  addDays,
  atLocalTime,
  atOwnerTime,
  localWeekday,
  CALENDAR_SLOT_MINUTES,
  calendarRangeLabel,
  eventTimeCaption,
  formatGmtOffset,
  fromLocalDateAndTime,
  packCalendarCollisions,
  projectedRoutineItems,
  scheduleAt,
  slotAt,
  startOfDay,
  startOfWeek,
  toLocalDateInput,
  toLocalTimeInput,
  type RoutineCalendarItem,
} from "@/lib/routine-calendar";
import type {
  Routine,
  RoutineContextAttachment,
  RoutineGoalStatus,
  RoutineInput,
  RoutineRun,
  RoutineRunOn,
  RoutineRunStatus,
  RoutineSchedule,
  RoutineTarget,
} from "@/lib/routines";
import { api, useStore, type Bot, type Group } from "@/state/store";
import { useDirtyBaseline } from "@/hooks/use-dirty-baseline";
import { permissionModeOf, ownerBotPermissions } from "@/lib/permission-mode";
import { engineKey, limitEngineOptions } from "../../shared/limit-engine-key";
import { RoutineApprovalLevel, RoutineGrants, routineLevelChoice, routinePermissionPatch, type RoutineLevelChoice } from "./RoutineApprovals";
import { fromAnswer } from "@/state/answer-tag";
import { resourceWaitLabel } from "@/lib/resource-wait";
import { findTask } from "@/lib/task-window";

const HOUR_HEIGHT = 64;
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
const INTERVAL_PRESETS = [5, 10, 15, 30, 60];
const EVENT_DURATION_OPTIONS = Array.from({ length: 240 / CALENDAR_SLOT_MINUTES }, (_, index) => (index + 1) * CALENDAR_SLOT_MINUTES);
const BOT_DRAG_TYPE = "application/x-murage-bot";
const EVENT_DRAG_TYPE = "application/x-murage-calendar-event";

type EventKind = "routine" | "call";
type RecurrenceChoice = "none" | "daily" | "weekdays" | "weekly" | "custom" | "interval" | "limit_reset";
type CalendarRecurrenceChoice = Exclude<RecurrenceChoice, "interval" | "limit_reset">;

type CallOccurrence = {
  id: string;
  at: number;
  durationMinutes: number;
  call: CalendarCall;
};

type CalendarEventItem =
  | ({ kind: "routine" } & RoutineCalendarItem)
  | ({ kind: "call" } & CallOccurrence);

type EventSeed = {
  kind: EventKind;
  at: number;
  durationMinutes: number;
  botIds: string[];
  name?: string;
  description?: string;
  anchor?: { x: number; y: number };
  /** Carried from the quick form into "More options" so the repeat a person
   * already chose survives the trip. */
  recurrence?: CalendarRecurrenceChoice;
  /** A schedule read from a sentence (L5B Change): its interval or custom
   * weekdays open in the editor as read. */
  schedule?: RoutineSchedule;
  routine?: Routine;
  call?: CalendarCall;
};

function activeRoomMembers(group: Group | undefined, bots: Bot[]): Bot[] {
  if (!group) return [];
  return group.memberIds.flatMap((id) => {
    const bot = bots.find((candidate) => candidate.id === id);
    return bot && !bot.hidden ? [bot] : [];
  });
}

function roomCanRunGoal(group: Group): boolean {
  if (group.dm) return false;
  const hasSetupMarker =
    Object.prototype.hasOwnProperty.call(group, "setupCompletedAt") ||
    Object.prototype.hasOwnProperty.call(group, "setupSkippedAt");
  return !hasSetupMarker ||
    group.setupCompletedAt != null ||
    group.setupSkippedAt != null ||
    (group.messages?.length ?? 0) > 0 ||
    // a channel not opened yet holds no rows; the roster's count and line say it has messages
    (group.messagesTotal ?? 0) > 0 ||
    group.sidebarLine !== undefined;
}

/** What "Choose a channel" says when no channel can run a goal yet. A
 * channel whose setup was never finished is left out of the list, so the
 * sentence names it rather than telling the person to create a channel that
 * is already in their sidebar (0.1.60 low). */
async function loadSchedulerLate(): Promise<boolean> {
  const now = Date.now();
  const response = await api(`/api/routines?from=${now}&to=${now}`);
  return response?.scheduler?.stalled === true;
}

export function goalChannelHint(groups: Group[]): string {
  const waiting = groups.filter((group) => !group.dm && !group.hidden && !roomCanRunGoal(group)).map((group) => group.name);
  if (!waiting.length) return "Create a channel from the sidebar first, then come back to schedule its goal.";
  if (waiting.length === 1) return `${waiting[0]} needs its setup finished before it can run a goal. Open it in the sidebar, finish setup, then come back.`;
  const names = waiting.length === 2 ? `${waiting[0]} and ${waiting[1]}` : `${waiting.slice(0, -1).join(", ")} and ${waiting.at(-1)}`;
  return `${names} need their setup finished before they can run a goal. Open one in the sidebar, finish setup, then come back.`;
}

function preferredRoomLead(group: Group | undefined, bots: Bot[], preferredId?: string): Bot | undefined {
  const members = activeRoomMembers(group, bots);
  const explicitLeadId = group?.defaultResponder.kind === "member" ? group.defaultResponder.botId : undefined;
  // `chiefOfStaff` is the raw org-chart field and covers BOTH roles that lead:
  // a workspace-scope chief and a section-scope team lead (bot-role.ts:29).
  // Reading it directly here is what role-leaks.test.ts exists to stop — the
  // demotion bug it was written for came from exactly this shape — so the
  // fallback asks botRole() the question instead. Same set of bots, one
  // source of truth for what a role means.
  const leads = (bot: Bot) => {
    const role = botRole(bot);
    return role === "chief" || role === "leader";
  };
  return members.find((bot) => bot.id === preferredId)
    ?? members.find((bot) => bot.id === explicitLeadId)
    ?? members.find(leads)
    ?? members[0];
}

function nextHour(): number {
  const date = new Date(Date.now() + 60 * 60_000);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

/** The server's answer to a one-time moment that is not in the future, told by its code (never by the server's wording). */
function onceMomentReply(cause: unknown): { offer: string | null; refusal: string | null } {
  const code = (cause as { body?: { code?: unknown } } | null)?.body?.code;
  if (code === "once_just_passed") return { offer: t("ux.l5b.once.justPassed"), refusal: null };
  if (code === "once_in_past") return { offer: null, refusal: t("ux.l5b.once.inPast") };
  return { offer: null, refusal: null };
}

function RunNowOffer({ message, working, onRunNow, onPick }: { message: string; working: boolean; onRunNow: () => void; onPick: () => void }) {
  return <div role="alert" className="space-y-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2.5 text-[12px] text-ink">
    <div>{message}</div>
    <div className="flex gap-2">
      <button onClick={onRunNow} disabled={working} className="rounded-lg bg-accent px-3 py-1.5 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50">{t("ux.l5b.once.runNow")}</button>
      <button onClick={onPick} disabled={working} className="rounded-lg px-3 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50">{t("ux.l5b.once.pickTime")}</button>
    </div>
  </div>;
}

function niceTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function niceDate(at: number): string {
  return new Date(at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
}

function durationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes % 60 === 0) return `${minutes / 60} hr`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

function intervalLabel(minutes: number): string {
  if (minutes < 60) return `Every ${minutes} min`;
  if (minutes === 60) return "Every hour";
  if (minutes % 60 === 0) return `Every ${minutes / 60} hr`;
  return `Every ${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

function scheduleLabel(schedule: RoutineSchedule | CalendarCall["schedule"]): string {
  if (schedule.type === "once") return `${niceDate(schedule.at)}, ${niceTime(schedule.at)}`;
  if (schedule.type === "limit_reset") return t("slik.scheduleLimitReset");
  if (schedule.type === "app_event") return "When a connected app sends an event";
  if (schedule.type === "interval") {
    return `${intervalLabel(schedule.everyMinutes)} · starting ${niceDate(schedule.anchorAt)}, ${niceTime(schedule.anchorAt)}`;
  }
  const days = schedule.weekdays;
  const label = days.length === 7
    ? "Every day"
    : days.join(",") === "1,2,3,4,5"
      ? "Every weekday"
      : days.length === 1
        ? `Weekly on ${DAY_NAMES[days[0]!]}`
        : days.map((day) => DAY_NAMES[day]).join(", ");
  return `${label} at ${niceTime(atLocalTime(Date.now(), schedule.time))}`;
}

// SP12: daily routines and calls fire on the owner's clock (Settings, Time zone), which can differ from this computer's.
// Kept between opens, so an editor opened later starts on the owner's clock; each open asks again.
let ownerZoneKnown: string | undefined;
// settled: this open's answer is in. A zone kept from an earlier open may be stale (changed in Settings since), so it only
// seeds what is shown; saving and dragging wait for settled, and a failed answer leaves them waiting (fail closed).
function useOwnerTimeZone(): { zone: string | undefined; settled: boolean } {
  const [known, setKnown] = useState({ zone: ownerZoneKnown, settled: false });
  useEffect(() => {
    let live = true;
    (api("/api/owner/timezone") as Promise<{ timeZone?: unknown }>)
      .then((answer) => {
        if (typeof answer?.timeZone !== "string" || !answer.timeZone) return;
        ownerZoneKnown = answer.timeZone;
        if (live) setKnown({ zone: ownerZoneKnown, settled: true });
      })
      .catch(() => { /* saving and dragging stay waiting (see settled above); the next open asks again */ });
    return () => { live = false; };
  }, []);
  return known;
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

/** `days` moved between this computer's weekdays, which the editor shows beside its times, and the owner's clock, which the
 * schedule is kept on: near midnight the same moment `at` has another weekday there. */
function moveWeekdays(days: readonly number[], at: number, timeZone: string | undefined, to: "owner" | "here"): number[] {
  const ahead = localWeekday(at, timeZone) - localWeekday(at);
  return days.map((day) => (day + (to === "owner" ? ahead : -ahead) + 7) % 7).sort();
}

function recurrenceFor(schedule: RoutineSchedule | CalendarCall["schedule"], at: number, timeZone?: string): RecurrenceChoice {
  if (schedule.type === "once") return "none";
  if (schedule.type === "interval") return "interval";
  if (schedule.type === "limit_reset") return "limit_reset";
  // a connected-app routine has no recurrence to edit here; its kind never changes (the server refuses it)
  if (schedule.type === "app_event") return "none";
  const weekdays = moveWeekdays(schedule.weekdays, at, timeZone, "here");
  if (weekdays.length === 7) return "daily";
  if (weekdays.join(",") === "1,2,3,4,5") return "weekdays";
  if (weekdays.length === 1 && weekdays[0] === new Date(at).getDay()) return "weekly";
  return "custom";
}

function makeCalendarSchedule(choice: CalendarRecurrenceChoice, at: number, weekdays: number[], timeZone?: string): CalendarCall["schedule"] {
  if (choice === "none") return { type: "once", at };
  const selected = choice === "daily"
    ? ALL_DAYS
    : choice === "weekly"
      ? [localWeekday(at, timeZone)]
      : moveWeekdays(choice === "weekdays" ? WEEKDAYS : weekdays, at, timeZone, "owner");
  return { type: "daily", time: toLocalTimeInput(at, timeZone), weekdays: [...selected].sort() };
}

function makeRoutineSchedule(choice: RecurrenceChoice, at: number, weekdays: number[], everyMinutes: number, engineKey = "", timeZone?: string): RoutineSchedule {
  if (choice === "interval") return { type: "interval", everyMinutes, anchorAt: at };
  if (choice === "limit_reset") return { type: "limit_reset", engineKey };
  return makeCalendarSchedule(choice, at, weekdays, timeZone);
}

function projectCalls(calls: CalendarCall[], from: number, to: number, timeZone?: string): CallOccurrence[] {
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

function statusState(status: RoutineRunStatus): EmberState {
  if (status === "running") return "working";
  if (status === "waiting" || status === "needs-you") return "curious";
  if (status === "completed") return "proud";
  if (status === "failed" || status === "missed") return "sad";
  if (status === "cancelled") return "sleeping";
  return "drowsy";
}

function goalStatusLabel(status: RoutineGoalStatus): string {
  if (status === "needs-input") return "needs your input";
  if (status === "limit-reached") return "turn limit reached";
  return status;
}

function AttachmentChips({
  attachments,
  onRemove,
}: {
  attachments: Array<RoutineContextAttachment | CalendarCallAttachment>;
  onRemove?: (id: string) => void;
}) {
  if (!attachments.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {attachments.map((attachment) => (
        <div key={attachment.id} className="flex max-w-[260px] items-center gap-2 rounded-lg border border-hairline/50 bg-inset px-2.5 py-2 text-[12px] text-ink">
          <FileText size={14} className="shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
          {onRemove && <button type="button" onClick={() => onRemove(attachment.id)} className="rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink" aria-label={`Remove ${attachment.name}`}><X size={12} /></button>}
        </div>
      ))}
    </div>
  );
}

function BotPicker({
  bots,
  selected,
  multiple,
  locked,
  onChange,
}: {
  bots: Bot[];
  selected: string[];
  multiple: boolean;
  locked?: boolean;
  onChange: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = bots.filter((bot) => `${bot.name} ${bot.title}`.toLowerCase().includes(query.toLowerCase()));
  return (
    <div className="rounded-xl border border-hairline/50 bg-inset/60 p-2">
      {!locked && bots.length > 5 && (
        <label className="mb-2 flex items-center gap-2 rounded-lg bg-panel px-2.5 py-2 text-ink-secondary">
          <Search size={14} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a bot" className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-secondary/60" />
        </label>
      )}
      <div className="grid max-h-48 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
        {filtered.map((bot) => {
          const active = selected.includes(bot.id);
          return (
            <button
              key={bot.id}
              type="button"
              disabled={locked}
              onClick={() => onChange(multiple ? (active ? selected.filter((id) => id !== bot.id) : [...selected, bot.id]) : [bot.id])}
              className={cn("flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left transition", active ? "bg-accent/12 ring-1 ring-accent/50" : "hover:bg-raised", locked && "cursor-default")}
            >
              <BotAvatar bot={bot} state={active ? "happy" : "idle"} size={32} animated={false} />
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{bot.name}</span>
              {active && <CheckCircle2 size={14} className="shrink-0 text-accent" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function toContextAttachments(attachments: Attachment[]): Array<RoutineContextAttachment | CalendarCallAttachment> {
  return attachments.flatMap((attachment) => attachment.kind === "paste" ? [] : [{
    id: attachment.id,
    kind: attachment.kind,
    name: attachment.name,
    path: attachment.path,
    size: attachment.size,
  }]);
}

export function EventEditor({ lifecycle,
  seed,
  bots,
  lockedBotId,
  defaultRunOn,
  onClose,
  onSavedCall,
  onSaved,
}: {
  seed: EventSeed;
  bots: Bot[];
  lockedBotId?: string;
  defaultRunOn?: RoutineRunOn;
  onClose: () => void;
  onSavedCall: (call: CalendarCall) => void;
  /** So the page can say what it saved and bring it into view. */
  onSaved?: (saved: { name: string; schedule: RoutineSchedule | CalendarCall["schedule"] }) => void;
} & CalendarLayerProps) {
  const { state, dispatch } = useStore();
  // SP12: the editor can open before the owner-zone answer lands; untouched times follow it and Save waits for it.
  const { zone: ownerZone, settled: ownerSettled } = useOwnerTimeZone();
  const existingRoutine = seed.routine;
  const existingCall = seed.call;
  const [kind, setKind] = useState<EventKind>(seed.kind);
  const [name, setName] = useState(existingRoutine?.name ?? existingCall?.name ?? seed.name ?? "");
  const [description, setDescription] = useState(existingRoutine?.prompt ?? existingCall?.description ?? seed.description ?? "");
  const [instructionBase,setInstructionBase]=useState(existingRoutine?.prompt??"");
  // SP12: a daily schedule opens on one of its own days on the owner's clock, so a weekly routine keeps its weekday
  // whichever day the seed falls on there (the owner's day can differ from this computer's). It skips a day the time never
  // shows on the owner's clock (02:30 on a spring-forward night reads 03:30, and Save would keep 03:30).
  const ownerDayAt = (daily: { time: string; weekdays: number[] }) => {
    for (let step = 0; step < 14; step += 1) {
      const at = atOwnerTime(addDays(seed.at, step), daily.time, ownerZone);
      if (daily.weekdays.includes(localWeekday(at, ownerZone)) && toLocalTimeInput(at, ownerZone) === daily.time) return at;
    }
    return atOwnerTime(seed.at, daily.time, ownerZone);
  };
  const initialAt = existingRoutine?.schedule.type === "once"
    ? existingRoutine.schedule.at
    : existingRoutine?.schedule.type === "daily"
      ? ownerDayAt(existingRoutine.schedule)
      : existingRoutine?.schedule.type === "interval"
        ? existingRoutine.schedule.anchorAt
      : existingCall?.schedule.type === "once"
        ? existingCall.schedule.at
        : existingCall?.schedule.type === "daily"
          ? ownerDayAt(existingCall.schedule)
          : seed.at;
  const schedule = existingRoutine?.schedule ?? existingCall?.schedule ?? seed.schedule ?? { type: "once" as const, at: initialAt };
  const [dateEdit, setDate] = useState<string | null>(null);
  const [startTimeEdit, setStartTime] = useState<string | null>(null);
  const [intervalStartAt, setIntervalStartAt] = useState<number | null>(null);
  const date = dateEdit ?? toLocalDateInput(initialAt);
  const startTime = startTimeEdit ?? toLocalTimeInput(initialAt);
  const [durationMinutes, setDurationMinutes] = useState(existingRoutine?.durationMinutes ?? existingCall?.durationMinutes ?? seed.durationMinutes);
  const [timeoutMinutes, setTimeoutMinutes] = useState<number | null>(
    existingRoutine?.timeoutMinutes ?? null,
  );
  const [intervalTimeoutDefaultApplied, setIntervalTimeoutDefaultApplied] = useState(Boolean(existingRoutine));
  // A repeat already chosen in the quick form is what this editor opens on.
  // Both follow the schedule until picked here, since the owner's time zone can arrive after the editor opened.
  const [recurrenceEdit, setRecurrence] = useState<RecurrenceChoice | null>(null);
  const recurrence = recurrenceEdit ?? (existingRoutine || existingCall ? undefined : seed.recurrence) ?? recurrenceFor(schedule, initialAt, ownerZone);
  const [weekdaysEdit, setWeekdays] = useState<number[] | null>(null);
  const weekdays = weekdaysEdit ?? (schedule.type === "daily" ? moveWeekdays(schedule.weekdays, initialAt, ownerZone, "here") : [new Date(initialAt).getDay()]);
  const [intervalMinutes, setIntervalMinutes] = useState(schedule.type === "interval" ? schedule.everyMinutes : 15);
  const [limitEngineKey, setLimitEngineKey] = useState(schedule.type === "limit_reset" ? schedule.engineKey : "");
  const [botIds, setBotIds] = useState(lockedBotId ? [lockedBotId] : existingRoutine ? [existingRoutine.botId] : existingCall?.botIds ?? seed.botIds);
  // The key the bot's own turns record a limit under (the same function the recorder uses): its sign-in or key connection, else its engine.
  const botSelection = state.bots.find((bot) => bot.id === botIds[0])?.modelSelection;
  const botLimitKey = botSelection ? engineKey(botSelection) : "";
  const [routineTarget, setRoutineTarget] = useState<RoutineTarget>(existingRoutine?.target ?? "bot");
  const [groupId, setGroupId] = useState(existingRoutine?.groupId ?? "");
  const [runOn, setRunOn] = useState<RoutineRunOn>(existingRoutine?.runOn ?? defaultRunOn ?? "ember");
  const [overlap, setOverlap] = useState<"skip" | "queue">(existingRoutine?.overlap ?? "skip");
  const [deliverTo, setDeliverTo] = useState<"chat" | "list">(existingRoutine?.deliverTo === "list" ? "list" : "chat");
  const [permissionMode, setPermissionMode] = useState<RoutineLevelChoice>(routineLevelChoice(existingRoutine));
  const [attachments, setAttachments] = useState<Array<RoutineContextAttachment | CalendarCallAttachment>>(
    existingRoutine?.target === "room-goal" ? [] : existingRoutine?.attachments ?? existingCall?.attachments ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [runNowOffer, setRunNowOffer] = useState<string | null>(null);
  const [attachmentNotice, setAttachmentNotice] = useState("");
  const [addingFiles, setAddingFiles] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const cloudInstance = state.instances.find((instance) => instance.driverKind === "boxAgent");
  const cloudReady = Boolean(state.config?.box?.configured && cloudInstance?.snapshot.state === "available");
  const rooms = state.groups.filter(roomCanRunGoal);
  const selectedRoom = rooms.find((group) => group.id === groupId);
  const roomMembers = activeRoomMembers(selectedRoom, state.bots);
  const isRoomGoal = kind === "routine" && routineTarget === "room-goal";
  // SP12: fields that still show the instant they came from keep it. In the hour the computer's clock falls back,
  // "01:30" read back is the first 01:30, an hour before the second one an owner-zone daily time can land on.
  const shownFrom = intervalStartAt ?? initialAt;
  const at = date === toLocalDateInput(shownFrom) && startTime === toLocalTimeInput(shownFrom) ? shownFrom : fromLocalDateAndTime(date, startTime);
  const endAt = at + durationMinutes * 60_000;
  const selectedBots = botIds.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  // the bot's own level (its settings), not any one conversation's
  const storedLevelBot = state.bots.find((bot) => bot.id === botIds[0]);
  const levelBot = storedLevelBot && ownerBotPermissions(storedLevelBot, state.bots, state.config?.newBots?.permissionLevel);
  const intervalInvalid = recurrence === "interval"
    && (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 1_440);

  const selectRecurrence = (choice: RecurrenceChoice) => {
    if (choice === "interval" && recurrence !== "interval" && !existingRoutine) {
      const firstAt = Math.floor((Date.now() + intervalMinutes * 60_000) / 60_000) * 60_000; // whole minute, as the fields show
      setIntervalStartAt(firstAt);
      setDate(toLocalDateInput(firstAt));
      setStartTime(toLocalTimeInput(firstAt));
    }
    if (choice === "interval" && !intervalTimeoutDefaultApplied) {
      setTimeoutMinutes((current) => current ?? 30);
      setIntervalTimeoutDefaultApplied(true);
    }
    setRecurrence(choice);
  };

  const selectRoutineTarget = (target: RoutineTarget) => {
    setRoutineTarget(target);
    if (target === "bot") {
      setGroupId("");
      return;
    }
    setRunOn("ember");
    setAttachments([]);
    setAttachmentNotice("");
    const room = selectedRoom ?? rooms[0];
    setGroupId(room?.id ?? "");
    const lead = preferredRoomLead(room, state.bots, botIds[0]);
    setBotIds(lead ? [lead.id] : []);
  };

  const selectRoom = (nextGroupId: string) => {
    const room = rooms.find((candidate) => candidate.id === nextGroupId);
    setGroupId(nextGroupId);
    const lead = preferredRoomLead(room, state.bots, botIds[0]);
    setBotIds(lead ? [lead.id] : []);
  };

  const pickFiles = async (files: FileList | null) => {
    if (!files?.length || isRoomGoal) return;
    // Save waits for these: it sends the files the form holds at that moment.
    setAddingFiles((count) => count + 1);
    const result = await intakeFiles(Array.from(files), {
      allowImages: true,
      getPath: pathForFile,
      uploadImage: imageAttachmentFromFile,
      uploadFile: fileAttachmentFromFile,
    }).finally(() => setAddingFiles((count) => count - 1));
    const added = toContextAttachments(result.attachments);
    if (added.length) {
      setAttachments((current) => [...current, ...added].slice(0, 20));
      if (runOn === "cloud") setRunOn("ember");
    }
    if (result.notice) setAttachmentNotice(result.notice);
  };

  const save = async (runNow = false) => {
    if (!ownerSettled || addingFiles > 0) return;
    setSaving(true);
    setError("");
    setRunNowOffer(null);
    try {
      if (kind === "routine") {
        const nextSchedule = makeRoutineSchedule(recurrence, at, weekdays, intervalMinutes, limitEngineKey || botLimitKey, ownerZone);
        const input: RoutineInput = {
          name,
          prompt: description,
          target: routineTarget,
          botId: botIds[0] ?? "",
          groupId: routineTarget === "room-goal" ? groupId : null,
          runOn: routineTarget === "room-goal" ? "ember" : runOn,
          enabled: existingRoutine ? undefined : true,
          schedule: nextSchedule,
          durationMinutes,
          timeoutMinutes,
          attachments: routineTarget === "room-goal" ? [] : attachments as RoutineContextAttachment[],
          overlap,
          ...(routineTarget === "bot" ? { deliverTo } : {}),
          ...(!existingRoutine && routineTarget === "bot" && recurrence !== "none" ? { carryLastReport: true } : {}),
          ...(routineTarget === "bot" ? routinePermissionPatch(permissionMode,existingRoutine) : {}),
          ...(runNow ? { runNow: true } : {}),
        };
        const response = await api(existingRoutine ? `/api/routines/${existingRoutine.id}` : "/api/routines", {
          method: existingRoutine ? "PATCH" : "POST",
          body: JSON.stringify(input),
        });
        dispatch({ type: "routinePatched", routine: response.routine });
        onSaved?.({ name: response.routine.name, schedule: response.routine.schedule });
      } else {
        const nextSchedule = makeCalendarSchedule(recurrence === "interval" || recurrence === "limit_reset" ? "none" : recurrence, at, weekdays, ownerZone);
        const input: CalendarCallInput = {
          name,
          description,
          botIds,
          schedule: nextSchedule,
          durationMinutes,
          attachments: attachments as CalendarCallAttachment[],
        };
        const response = await api(existingCall ? `/api/calendar-calls/${existingCall.id}` : "/api/calendar-calls", {
          method: existingCall ? "PATCH" : "POST",
          body: JSON.stringify(input),
        });
        onSavedCall(response.call);
        onSaved?.({ name: response.call.name, schedule: response.call.schedule });
      }
      onClose();
    } catch (cause) {
      const reply = onceMomentReply(cause);
      if (reply.offer) setRunNowOffer(reply.offer);
      else setError(reply.refusal ?? (cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSaving(false);
    }
  };

  // Routine instructions are refused over the limit, never cut (D4).
  const instructionsLimit = kind === "call" ? null : routineInstructionsLimit(description);
  const valid = Boolean(
    name.trim()
    && !instructionsLimit?.over
    && (kind === "call" || description.trim())
    && (kind === "call"
      ? botIds.length > 0
      : routineTarget === "room-goal"
        ? groupId && botIds[0] && roomMembers.some((bot) => bot.id === botIds[0])
        : botIds.length > 0)
    && !intervalInvalid,
  );
  const canSwitchKind = !existingRoutine && !existingCall && !lockedBotId;

  const modalRef = useRef<HTMLDivElement>(null);
  const editorDirty = useDirtyBaseline({
    kind, name, description, dateEdit, startTimeEdit, durationMinutes, timeoutMinutes, recurrenceEdit, weekdaysEdit, intervalMinutes,
    botIds, routineTarget, groupId, runOn, overlap, deliverTo, permissionMode, attachments,
  });
  const layer = useCalendarLayer(modalRef, "routine-editor", () => editorDirty.closeWithAsk(onClose), lifecycle, "input");
  const customIntervalRef = useRef<HTMLInputElement>(null);
  const customIntervalShown = kind === "routine" && recurrence === "interval" && !INTERVAL_PRESETS.includes(intervalMinutes);
  useEffect(() => { if (customIntervalShown && layer?.active) customIntervalRef.current?.focus(); }, [customIntervalShown, layer]);
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/65 p-3 backdrop-blur-sm" onMouseDown={(event) => event.target === event.currentTarget && editorDirty.closeWithAsk(onClose)}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={existingRoutine || existingCall ? "Edit routine" : "New routine"} className={cn(BOX_FRAME, "max-h-[calc(0.94*var(--vvh,100dvh))] w-full max-w-[760px] rounded-2xl border border-hairline/60 bg-panel shadow-2xl")}>
        <BoxHead className="border-b border-hairline/40 px-5 py-3.5">
          <div className="text-[15px] font-semibold text-ink">{existingRoutine || existingCall ? (kind === "call" ? "Edit call" : "Edit routine") : (kind === "call" ? "New call" : "New routine")}</div>
          <button onClick={onClose} className="rounded-full p-2 text-ink-secondary hover:bg-raised hover:text-ink" aria-label="Close"><X size={18} /></button>
        </BoxHead>

        <BoxBody className="space-y-5 px-5 py-5 sm:px-8">
          {canSwitchKind && (
            <div className="ml-10 inline-flex rounded-lg bg-inset p-1">
              <button type="button" onClick={() => { setKind("routine"); setBotIds((ids) => ids.slice(0, 1)); }} className={cn("rounded-md px-4 py-1.5 text-[12.5px] font-medium", kind === "routine" ? "bg-raised text-ink shadow" : "text-ink-secondary")}>Routine</button>
              <button type="button" onClick={() => { setKind("call"); if (recurrence === "interval") setRecurrence("none"); }} className={cn("rounded-md px-4 py-1.5 text-[12.5px] font-medium", kind === "call" ? "bg-raised text-ink shadow" : "text-ink-secondary")}>Call</button>
            </div>
          )}

          {kind === "routine" && !lockedBotId && (
            <div className="ml-10">
              <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-ink-secondary">Routine type</div>
              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => selectRoutineTarget("bot")}
                  className={cn("flex items-start gap-3 rounded-xl border p-3 text-left transition", routineTarget === "bot" ? "border-accent/60 bg-accent/10" : "border-hairline/50 bg-inset hover:bg-raised")}
                >
                  <UserRoundPlus size={17} className={cn("mt-0.5 shrink-0", routineTarget === "bot" ? "text-accent" : "text-ink-secondary")} />
                  <span><span className="block text-[12.5px] font-medium text-ink">Bot task</span><span className="mt-1 block text-[11px] leading-relaxed text-ink-secondary">One bot owns and completes each run.</span></span>
                </button>
                <button
                  type="button"
                  onClick={() => selectRoutineTarget("room-goal")}
                  className={cn("flex items-start gap-3 rounded-xl border p-3 text-left transition", routineTarget === "room-goal" ? "border-accent/60 bg-accent/10" : "border-hairline/50 bg-inset hover:bg-raised")}
                >
                  <Target size={17} className={cn("mt-0.5 shrink-0", routineTarget === "room-goal" ? "text-accent" : "text-ink-secondary")} />
                  <span><span className="block text-[12.5px] font-medium text-ink">Team goal</span><span className="mt-1 block text-[11px] leading-relaxed text-ink-secondary">A lead coordinates the channel until the goal settles.</span></span>
                </button>
              </div>
            </div>
          )}

          <div className="flex items-start gap-4">
            <span className="mt-3 size-4 shrink-0 rounded bg-accent" />
            <input value={name} onChange={(event) => setName(event.target.value)} aria-label={t("routines.editor.titleLabel")} placeholder={kind === "routine" ? "Add title" : "Add call title"} className="keep-font-size min-w-0 flex-1 border-b border-hairline/60 bg-transparent px-1 pb-2 text-[22px] font-medium text-ink outline-none placeholder:text-ink-secondary/55 focus:border-accent" />
          </div>

          {/* Instructions right under the title, so they show without scrolling (ten-jobs gate). */}
          <div className="flex items-start gap-4">
            <FileText size={18} className="mt-2.5 shrink-0 text-ink-secondary" />
            <div className="min-w-0 flex-1">
              <textarea value={description} onChange={(event) => setDescription(event.target.value)} rows={5} aria-label={t(kind === "call" ? "routines.editor.descriptionLabel" : "routines.editor.instructionsLabel")} aria-invalid={instructionsLimit?.over || undefined} aria-describedby={instructionsLimit ? "routine-instructions-limit" : undefined} placeholder={isRoomGoal ? "What should the team accomplish?" : kind === "routine" ? "Add instructions for the bot" : "Add description or agenda"} className="block w-full min-w-0 resize-y rounded-xl border border-hairline/50 bg-inset px-3.5 py-3 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink-secondary/55 focus:border-accent" />
              {instructionsLimit && <p id="routine-instructions-limit" role={instructionsLimit.over ? "alert" : undefined} className={cn("mt-1.5 text-[12px]", instructionsLimit.over ? "text-danger" : "text-ink-secondary")}>{instructionsLimit.line}</p>}
            </div>
          </div>

          <div className="flex items-start gap-4">
            <Clock3 size={18} className="mt-2.5 shrink-0 text-ink-secondary" />
            <div className="min-w-0 flex-1 space-y-3">
              {recurrence !== "interval" && recurrence !== "limit_reset" && (
                <div className="flex flex-wrap items-center gap-2">
                  {kind === "routine" && recurrence === "none" && <span className="text-[12px] font-medium text-ink-secondary">Starts</span>}
                  {kind === "routine" && recurrence === "weekly" && <span className="text-[12px] font-medium text-ink-secondary">On</span>}
                  {(kind === "call" || recurrence === "none" || recurrence === "weekly") && <input aria-label="Start date" type="date" value={date} onChange={(event) => setDate(event.target.value)} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent [color-scheme:dark]" />}
                  <input aria-label="Start time" type="time" step={CALENDAR_SLOT_MINUTES * 60} value={startTime} onChange={(event) => setStartTime(event.target.value)} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent [color-scheme:dark]" />
                  {kind === "call" && <>
                    <span className="text-[12px] text-ink-secondary">to</span>
                    <span className="rounded-lg border border-hairline/40 bg-inset/60 px-3 py-2 text-[13px] text-ink">{niceTime(endAt)}</span>
                    <select aria-label="Call duration" value={durationMinutes} onChange={(event) => setDurationMinutes(Number(event.target.value))} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12px] text-ink outline-none focus:border-accent">
                      {EVENT_DURATION_OPTIONS.map((minutes) => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
                    </select>
                  </>}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Repeat2 size={14} className="text-ink-secondary" />
                <select aria-label="Repeat" value={recurrence} onChange={(event) => selectRecurrence(event.target.value as RecurrenceChoice)} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink outline-none focus:border-accent">
                  <option value="none">Does not repeat</option>
                  {kind === "routine" && <option value="interval">Every X minutes</option>}
                  {kind === "routine" && <option value="limit_reset">{t("slik.scheduleLimitReset")}</option>}
                  <option value="daily">Daily</option>
                  <option value="weekdays">Every weekday (Monday to Friday)</option>
                  <option value="weekly">Weekly on {DAY_NAMES[new Date(at).getDay()]}</option>
                  <option value="custom">Custom…</option>
                </select>
              </div>
              {recurrence === "limit_reset" && kind === "routine" && (
                <label className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink">
                  <span className="font-medium">{t("slik.scheduleLimitEngine")}</span>
                  <select aria-label={t("slik.scheduleLimitEngine")} value={limitEngineKey || botLimitKey} onChange={(event) => setLimitEngineKey(event.target.value)} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink outline-none focus:border-accent">
                    {limitEngineOptions(botSelection, state.instances, t("slik.connectedAccount"), limitEngineKey).map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
                  </select>
                </label>
              )}
              {recurrence === "custom" && (
                <div className="flex flex-wrap gap-1.5">
                  {DAY_NAMES.map((label, day) => <button key={label} type="button" aria-pressed={weekdays.includes(day)} onClick={() => setWeekdays(weekdays.includes(day) ? (weekdays.length === 1 ? weekdays : weekdays.filter((value) => value !== day)) : [...weekdays, day].sort())} className={cn("size-8 rounded-full text-[10px] font-semibold", weekdays.includes(day) ? "bg-accent text-white" : "bg-inset text-ink-secondary hover:bg-raised hover:text-ink")}>{label[0]}</button>)}
                </div>
              )}
              {recurrence === "interval" && kind === "routine" && (
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink">
                    <span className="font-medium">Runs every</span>
                    <select
                      value={INTERVAL_PRESETS.includes(intervalMinutes) ? String(intervalMinutes) : "custom"}
                      onChange={(event) => setIntervalMinutes(event.target.value === "custom" ? 0 : Number(event.target.value))}
                      aria-label="How often this routine runs"
                      className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] tabular-nums text-ink outline-none focus:border-accent"
                    >
                      {INTERVAL_PRESETS.map((minutes) => <option key={minutes} value={minutes}>{minutes}</option>)}
                      <option value="custom">Custom…</option>
                    </select>
                    {!INTERVAL_PRESETS.includes(intervalMinutes) && (
                      <input
                        type="number"
                        min={5}
                        max={1_440}
                        step={1}
                        value={intervalMinutes || ""}
                        onChange={(event) => setIntervalMinutes(Number(event.target.value))}
                        ref={customIntervalRef}
                        aria-label="Custom interval in minutes"
                        aria-invalid={intervalInvalid}
                        aria-describedby={intervalInvalid ? "routine-interval-error" : "routine-interval-help"}
                        className={cn("w-20 rounded-lg border bg-inset px-3 py-2 text-[12.5px] tabular-nums text-ink outline-none focus:border-accent", intervalInvalid ? "border-danger/70" : "border-hairline/50")}
                      />
                    )}
                    <span>minutes, starting</span>
                    <input aria-label="Interval start date" type="date" value={date} onChange={(event) => setDate(event.target.value)} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent [color-scheme:dark]" />
                    <span>at</span>
                    <input aria-label="Interval start time" type="time" step={CALENDAR_SLOT_MINUTES * 60} value={startTime} onChange={(event) => setStartTime(event.target.value)} className="rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent [color-scheme:dark]" />
                    <span>.</span>
                  </div>
                  <div id="routine-interval-help" className="mt-2 text-[11px] leading-relaxed text-ink-secondary">
                    The cadence continues from this starting point. {routineOverlapHelp(overlap)}
                  </div>
                  {intervalInvalid && (
                    <div id="routine-interval-error" className="mt-2 text-[11px] text-danger">Choose a whole number from 5 to 1,440 minutes.</div>
                  )}
                </div>
              )}
              {kind === "routine" && (
                <details className="rounded-xl border border-hairline/40 bg-inset/40 px-3 py-2.5">
                  <summary className="cursor-pointer select-none text-[11.5px] font-medium text-ink-secondary hover:text-ink">
                    Advanced · {timeoutMinutes == null ? "no run limit" : `${durationLabel(timeoutMinutes)} run limit`}
                  </summary>
                  <div className="mt-3 border-t border-hairline/35 pt-3">
                    <label className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
                      <span>Stop if still running after</span>
                      <select aria-label="Routine run limit" value={timeoutMinutes ?? ""} onChange={(event) => setTimeoutMinutes(event.target.value ? Number(event.target.value) : null)} className="rounded-lg border border-hairline/50 bg-panel px-3 py-2 text-[12px] text-ink outline-none focus:border-accent">
                        <option value="">No limit</option>
                        {EVENT_DURATION_OPTIONS.map((minutes) => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
                      </select>
                    </label>
                    <div className="mt-1.5 text-[10.5px] leading-relaxed text-ink-secondary">Optional. The clock starts when work actually begins and does not control how often the routine starts. A run waiting on your answer stops the clock and waits for you.</div>
                    {recurrence !== "none" && <div className="mt-3">
                      <label className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
                        <span>If the last run is still going</span>
                        <select aria-label="If the last run is still going" value={overlap} onChange={(event) => setOverlap(event.target.value === "queue" ? "queue" : "skip")} className="rounded-lg border border-hairline/50 bg-panel px-3 py-2 text-[12px] text-ink outline-none focus:border-accent">
                          <option value="skip">Skip this time</option>
                          <option value="queue">Queue one run</option>
                        </select>
                      </label>
                      <div className="mt-1.5 text-[10.5px] leading-relaxed text-ink-secondary">{routineOverlapHelp(overlap)}</div>
                      {routineTarget === "bot" && (existingRoutine ? existingRoutine.carryLastReport === true : true) && <div className="mt-3 text-[11.5px] text-ink-secondary">{t("routines.carryLastReport")}</div>}
                    </div>}
                    {routineTarget === "bot" && <div className="mt-3">
                      <label className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
                        <span>Send results to</span>
                        <select aria-label="Send results to" value={deliverTo} onChange={(event) => setDeliverTo(event.target.value === "list" ? "list" : "chat")} className="rounded-lg border border-hairline/50 bg-panel px-3 py-2 text-[12px] text-ink outline-none focus:border-accent">
                          <option value="chat">The chat it was made in</option>
                          <option value="list">Routines list only</option>
                        </select>
                      </label>
                      <div className="mt-1.5 text-[10.5px] leading-relaxed text-ink-secondary">{deliverTo === "list" ? "Each run stays in the routine's own conversation and on the Routines list." : "When a run finishes, its result, files and images appear in the chat where the routine was set up, or in the bot's main chat if there is none."}</div>
                    </div>}
                    {routineTarget === "bot" && levelBot && <div className="mt-3">
                      <RoutineApprovalLevel value={permissionMode} onChange={setPermissionMode} botName={levelBot.name} botMode={permissionModeOf(levelBot)} />
                      {existingRoutine && existingRoutine.botId === levelBot.id && <RoutineGrants routine={state.routines.find((item) => item.id === existingRoutine.id) ?? existingRoutine} />}
                    </div>}
                  </div>
                </details>
              )}
            </div>
          </div>

          <div className="flex items-start gap-4">
            {isRoomGoal ? <UsersRound size={18} className="mt-2.5 shrink-0 text-ink-secondary" /> : <UserRoundPlus size={18} className="mt-2.5 shrink-0 text-ink-secondary" />}
            <div className="min-w-0 flex-1">
              {isRoomGoal ? (
                <div className="space-y-3">
                  <div>
                    <label htmlFor="routine-goal-room" className="mb-2 block text-[12.5px] font-medium text-ink">Choose a channel</label>
                    {rooms.length > 0 ? (
                      <select id="routine-goal-room" value={groupId} onChange={(event) => selectRoom(event.target.value)} className="w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2.5 text-[12.5px] text-ink outline-none focus:border-accent">
                        <option value="">Select a channel</option>
                        {rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
                      </select>
                    ) : (
                      <div className="rounded-xl border border-dashed border-hairline/60 bg-inset px-3.5 py-3 text-[11.5px] leading-relaxed text-ink-secondary">{goalChannelHint(state.groups)}</div>
                    )}
                  </div>
                  {selectedRoom && (
                    <div>
                      <div className="mb-2 text-[12.5px] font-medium text-ink">Choose the lead</div>
                      {roomMembers.length > 0 ? (
                        <>
                          <BotPicker bots={roomMembers} selected={botIds} multiple={false} onChange={setBotIds} />
                          <div className="mt-2 text-[11.5px] text-ink-secondary">The lead coordinates {selectedRoom.name} and assigns work to its active members.</div>
                        </>
                      ) : (
                        <div className="rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-3 text-[11.5px] text-warning">This channel has no active members. Add or restore a bot before scheduling the goal.</div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="mb-2 text-[12.5px] font-medium text-ink">{kind === "routine" ? "Assign a bot" : "Add guests"}</div>
                  {bots.length > 0 ? (
                <>
                  <BotPicker bots={bots} selected={botIds} multiple={kind === "call"} locked={Boolean(lockedBotId)} onChange={setBotIds} />
                  <div className="mt-2 text-[11.5px] text-ink-secondary">{kind === "routine" ? "This bot owns each scheduled run." : `${selectedBots.length || "No"} bot${selectedBots.length === 1 ? "" : "s"} invited to the call.`}</div>
                </>
              ) : (
                <button type="button" onClick={() => { dispatch({ type: "newBot" }); onClose(); }} className="w-full rounded-xl border border-dashed border-accent/45 bg-accent/[0.06] px-4 py-4 text-left hover:bg-accent/10">
                  <div className="text-[12.5px] font-medium text-accent">Create your first bot</div>
                  <div className="mt-1 text-[11.5px] text-ink-secondary">A routine needs at least one bot.</div>
                </button>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="flex items-start gap-4">
            <Paperclip size={18} className="mt-2.5 shrink-0 text-ink-secondary" />
            {isRoomGoal ? (
              <div className="min-w-0 flex-1 rounded-xl border border-hairline/50 bg-inset px-3.5 py-3">
                <div className="text-[12.5px] font-medium text-ink">Use the channel’s shared context</div>
                <div className="mt-1 text-[11px] leading-relaxed text-ink-secondary">Team goals cannot carry routine attachments. Put shared context in the goal instructions or the channel instructions.</div>
              </div>
            ) : <div className="min-w-0 flex-1 space-y-2">
              <input ref={fileInput} type="file" multiple className="hidden" onChange={(event) => { void pickFiles(event.target.files); event.target.value = ""; }} />
              <button type="button" onClick={() => fileInput.current?.click()} className="rounded-lg border border-hairline/50 px-3 py-2 text-[12.5px] font-medium text-ink hover:bg-raised">Add attachment</button>
              <AttachmentChips attachments={attachments} onRemove={(id) => setAttachments((current) => current.filter((attachment) => attachment.id !== id))} />
              <div className="text-[11px] leading-relaxed text-ink-secondary">
                {kind === "routine"
                  ? "Attachments are passed to each local routine run and excluded from shared team files."
                  : selectedBots.length > 1
                    ? "References will be shared in the channel when the event starts."
                    : "References stay with the event and are available when you join the channel."}
              </div>
              {attachmentNotice && <div className="text-[11.5px] text-warning">{attachmentNotice}</div>}
            </div>}
          </div>

          {kind === "routine" && (
            <div className="flex items-start gap-4">
              {isRoomGoal ? <Target size={18} className="mt-2.5 shrink-0 text-ink-secondary" /> : runOn === "cloud" ? <Cloud size={18} className="mt-2.5 shrink-0 text-ink-secondary" /> : <Laptop size={18} className="mt-2.5 shrink-0 text-ink-secondary" />}
              <div className="min-w-0 flex-1">
                {isRoomGoal ? (
                  <div className="rounded-xl border border-accent/35 bg-accent/[0.07] p-3">
                    <div className="text-[12.5px] font-medium text-ink">Runs on this computer</div>
                    <div className="mt-1 text-[11px] leading-relaxed text-ink-secondary">Murage keeps the channel and its member hand-offs together for the full goal.</div>
                  </div>
                ) : <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => setRunOn("ember")} className={cn("rounded-xl border p-3 text-left", runOn === "ember" ? "border-accent/60 bg-accent/10" : "border-hairline/50 bg-inset hover:bg-raised")}><div className="text-[12.5px] font-medium text-ink">Bot’s current setup</div><div className="mt-1 text-[11px] text-ink-secondary">Keeps its model and configured computer, including a self-hosted VPS.</div></button>
                  <button type="button" disabled={!cloudReady || attachments.length > 0} onClick={() => setRunOn("cloud")} className={cn("rounded-xl border p-3 text-left disabled:cursor-not-allowed disabled:opacity-45", runOn === "cloud" ? "border-accent/60 bg-accent/10" : "border-hairline/50 bg-inset hover:bg-raised")}><div className="text-[12.5px] font-medium text-ink">Box-hosted runner</div><div className="mt-1 text-[11px] text-ink-secondary">Switches to the Box runner, not your VPS. Murage must stay running to launch it.</div></button>
                </div>}
              </div>
            </div>
          )}

          {kind==="routine"&&existingRoutine&&<div className="sm:ml-10"><RoutineVersionHistory routine={existingRoutine}
            disabledReason={description!==instructionBase?"Save or discard your instruction edits before restoring a version.":undefined}
            onRestored={routine=>{dispatch({type:"routinePatched",routine});setDescription(routine.prompt);setInstructionBase(routine.prompt);}}/></div>}

          {runNowOffer && <div className="ml-10"><RunNowOffer message={runNowOffer} working={saving} onRunNow={() => void save(true)} onPick={() => setRunNowOffer(null)} /></div>}
          {error && <div className="ml-10 flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2.5 text-[12.5px] text-danger"><CircleAlert size={15} className="mt-0.5 shrink-0" />{error}</div>}
        </BoxBody>

        <BoxFoot className="border-t border-hairline/40 px-5 py-3.5">
          <button onClick={onClose} className="rounded-lg px-4 py-2 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink">Cancel</button>
          <button onClick={() => void save()} disabled={saving || !valid || !ownerSettled || addingFiles > 0} aria-busy={addingFiles > 0 || undefined} className="flex items-center gap-2 rounded-lg bg-accent px-5 py-2 text-[12.5px] font-semibold text-white hover:brightness-110 disabled:opacity-40">{saving && <Loader2 size={14} className="animate-spin" />}{existingRoutine || existingCall ? "Save" : kind === "call" ? "Schedule call" : isRoomGoal ? "Schedule team goal" : "Schedule routine"}</button>
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}

export function QuickComposer({ lifecycle,
  seed,
  bots,
  onClose,
  onMore,
  onSavedRoutine,
  onSavedCall,
  onSaved,
}: {
  seed: EventSeed;
  bots: Bot[];
  onClose: () => void;
  onMore: (seed: EventSeed) => void;
  onSavedRoutine: (routine: Routine) => void;
  onSavedCall: (call: CalendarCall) => void;
  onSaved?: (saved: { name: string; schedule: RoutineSchedule | CalendarCall["schedule"] }) => void;
} & CalendarLayerProps) {
  const { dispatch } = useStore();
  // SP12: the composer can open before the owner-zone answer lands; Save waits for it.
  const { zone: ownerZone, settled: ownerSettled } = useOwnerTimeZone();
  const [kind, setKind] = useState<EventKind>(seed.kind);
  const [name, setName] = useState(seed.name ?? "");
  const [description, setDescription] = useState(seed.description ?? "");
  const [botIds, setBotIds] = useState(seed.botIds.length ? seed.botIds : bots[0] ? [bots[0].id] : []);
  // "Does not repeat" was the only thing this form could say; Daily lived two
  // clicks away under "More options", which is where most routines actually
  // belong. The four choices people reach for are here.
  const [recurrence, setRecurrence] = useState<CalendarRecurrenceChoice>(seed.recurrence ?? "none");
  const [working, setWorking] = useState(false);
  // Enter reaches save() without the Save button, so the button's disabled state does not hold it back.
  const saveOut = useRef(false);
  const [error, setError] = useState("");
  const [runNowOffer, setRunNowOffer] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const quickDirty = useDirtyBaseline({ kind, name, description, botIds, recurrence });
  const layer = useCalendarLayer(dialogRef, "routine-quick-create", () => quickDirty.closeWithAsk(onClose), lifecycle, "input");
  const [dialogPosition, setDialogPosition] = useState<{ left: number; top: number } | null>(null);
  const durationMinutes = kind === "routine" ? 30 : seed.durationMinutes;

  useLayoutEffect(() => {
    if (!seed.anchor) {
      setDialogPosition(null);
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) return;
    const place = () => {
      const gap = 12;
      const rect = dialog.getBoundingClientRect();
      let left = seed.anchor!.x + gap;
      let top = seed.anchor!.y + gap;
      if (left + rect.width > window.innerWidth - gap) left = seed.anchor!.x - rect.width - gap;
      if (top + rect.height > window.innerHeight - gap) top = seed.anchor!.y - rect.height - gap;
      setDialogPosition({
        left: Math.max(gap, Math.min(left, window.innerWidth - rect.width - gap)),
        top: Math.max(gap, Math.min(top, window.innerHeight - rect.height - gap)),
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [kind, seed.anchor]);

  const save = async (runNow = false) => {
    if (!ownerSettled || saveOut.current) return;
    saveOut.current = true;
    setWorking(true);
    setError("");
    setRunNowOffer(null);
    try {
      if (kind === "routine") {
        const response = await api("/api/routines", {
          method: "POST",
          body: JSON.stringify({
            name,
            prompt: description,
            botId: botIds[0],
            runOn: "ember",
            enabled: true,
            schedule: makeCalendarSchedule(recurrence, seed.at, [localWeekday(seed.at, ownerZone)], ownerZone),
            durationMinutes: seed.durationMinutes,
            attachments: [],
            ...(runNow ? { runNow: true } : {}),
          } satisfies RoutineInput),
        });
        onSavedRoutine(response.routine);
        onSaved?.({ name: response.routine.name, schedule: response.routine.schedule });
      } else {
        const response = await api("/api/calendar-calls", {
          method: "POST",
          body: JSON.stringify({
            name,
            description,
            botIds,
            schedule: makeCalendarSchedule(recurrence, seed.at, [localWeekday(seed.at, ownerZone)], ownerZone),
            durationMinutes: seed.durationMinutes,
          } satisfies CalendarCallInput),
        });
        onSavedCall(response.call);
        onSaved?.({ name: response.call.name, schedule: response.call.schedule });
      }
      onClose();
    } catch (cause) {
      const reply = onceMomentReply(cause);
      if (reply.offer) setRunNowOffer(reply.offer);
      else setError(reply.refusal ?? (cause instanceof Error ? cause.message : String(cause)));
    } finally {
      saveOut.current = false;
      setWorking(false);
    }
  };

  // Not while a save is out: the full form would save the same event a second time.
  const more = () => {
    if (saveOut.current) return;
    layer?.release();
    onMore({ ...seed, kind, botIds, name, description, recurrence });
  };

  const instructionsLimit = kind === "call" ? null : routineInstructionsLimit(description);
  const valid = Boolean(name.trim() && botIds.length && !instructionsLimit?.over && (kind === "call" || description.trim()));
  // C5: active-layer title focus can open the on-screen keyboard. Centre and
  // cap the form against --vvh, since iOS does not shrink the layout viewport
  // when the keyboard opens.
  return <LayerSurface handle={layer}><>
      <div className="fixed inset-0 bg-black/25" onMouseDown={() => quickDirty.closeWithAsk(onClose)} />
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-label="Quick create" style={dialogPosition ?? undefined} className={cn(BOX_FRAME, "fixed max-h-[calc(var(--vvh,100dvh)-24px)] w-[min(430px,calc(100vw-24px))] rounded-2xl border border-hairline/60 bg-panel shadow-2xl", !dialogPosition && "left-1/2 top-[calc(var(--vvh,100dvh)/2)] -translate-x-1/2 -translate-y-1/2")}>
      <BoxHead className="bg-raised/70 px-4 py-2.5">
        <div className="text-[12px] font-medium text-ink-secondary">{kind === "routine" ? "New routine" : "New call"}</div>
        <button onClick={onClose} className="rounded-full p-1.5 text-ink-secondary hover:bg-inset hover:text-ink" aria-label="Close"><X size={16} /></button>
      </BoxHead>
      <BoxBody className="space-y-3 p-4">
        <input value={name} onChange={(event) => setName(event.target.value)} aria-label={t("routines.editor.titleLabel")} placeholder="Add title" onKeyDown={(event) => { if (event.key === "Enter" && valid && !imeComposing({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }) && !event.repeat) void save(); }} className="keep-font-size w-full border-b border-hairline/60 bg-transparent pb-2 text-[18px] font-medium text-ink outline-none placeholder:text-ink-secondary/55 focus:border-accent" />
        <div className="flex items-center gap-1 border-b border-hairline/35 pb-2">
          <button type="button" onClick={() => { setKind("routine"); setBotIds((ids) => ids.slice(0, 1)); }} className={cn("rounded-lg px-3 py-1.5 text-[12px] font-medium", kind === "routine" ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink")}>Routine</button>
          <button type="button" onClick={() => setKind("call")} className={cn("rounded-lg px-3 py-1.5 text-[12px] font-medium", kind === "call" ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink")}>Call</button>
        </div>
        <div className="flex items-start gap-3 text-[12.5px] text-ink">
          <Clock3 size={16} className="mt-0.5 shrink-0 text-ink-secondary" />
          <div><div>{niceDate(seed.at)}</div><div className="mt-0.5 text-ink-secondary">{niceTime(seed.at)}{kind === "call" ? ` to ${niceTime(seed.at + durationMinutes * 60_000)}` : ""}</div></div>
        </div>
        <div className="flex items-center gap-3">
          <Repeat2 size={16} className="shrink-0 text-ink-secondary" />
          <select aria-label="Repeat" value={recurrence} onChange={(event) => setRecurrence(event.target.value as CalendarRecurrenceChoice)} className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink outline-none focus:border-accent">
            <option value="none">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekdays">Every weekday (Monday to Friday)</option>
            <option value="weekly">Weekly on {DAY_NAMES[new Date(seed.at).getDay()]}</option>
          </select>
        </div>
        <div className="flex items-start gap-3">
          <UserRoundPlus size={16} className="mt-2.5 shrink-0 text-ink-secondary" />
          {bots.length === 0 ? (
            <button type="button" onClick={() => { dispatch({ type: "newBot" }); onClose(); }} className="min-w-0 flex-1 rounded-xl border border-dashed border-accent/45 bg-accent/[0.06] px-3 py-3 text-left hover:bg-accent/10">
              <div className="text-[12px] font-medium text-accent">Create your first bot</div>
              <div className="mt-0.5 text-[10.5px] text-ink-secondary">Then come back to schedule it.</div>
            </button>
          ) : kind === "routine" ? (
            <select value={botIds[0] ?? ""} onChange={(event) => setBotIds([event.target.value])} className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink outline-none focus:border-accent">
              <option value="">Assign a bot</option>
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          ) : (
            <div className="min-w-0 flex-1"><BotPicker bots={bots} selected={botIds} multiple onChange={setBotIds} /></div>
          )}
        </div>
        <div className="flex items-start gap-3">
          <FileText size={16} className="mt-2.5 shrink-0 text-ink-secondary" />
          <div className="min-w-0 flex-1">
            <textarea value={description} onChange={(event) => setDescription(event.target.value)} rows={3} aria-label={t(kind === "routine" ? "routines.editor.instructionsLabel" : "routines.editor.descriptionLabel")} aria-invalid={instructionsLimit?.over || undefined} aria-describedby={instructionsLimit ? "quick-routine-instructions-limit" : undefined} placeholder={kind === "routine" ? "What should the bot do?" : "Add a description (optional)"} className="block w-full min-w-0 resize-none rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] leading-relaxed text-ink outline-none placeholder:text-ink-secondary/55 focus:border-accent" />
            {instructionsLimit && <p id="quick-routine-instructions-limit" role={instructionsLimit.over ? "alert" : undefined} className={cn("mt-1 text-[11.5px]", instructionsLimit.over ? "text-danger" : "text-ink-secondary")}>{instructionsLimit.line}</p>}
          </div>
        </div>
        {runNowOffer && <RunNowOffer message={runNowOffer} working={working} onRunNow={() => void save(true)} onPick={more} />}
        {error && <div className="rounded-lg bg-danger/10 px-3 py-2 text-[11.5px] text-danger">{error}</div>}
      </BoxBody>
      <BoxFoot className="border-t border-hairline/40 px-4 py-3">
        <button onClick={more} disabled={working} className="rounded-lg px-3 py-2 text-[12px] font-medium text-accent hover:bg-accent/10 disabled:opacity-40">More options</button>
        <button onClick={() => void save()} disabled={!valid || working || !ownerSettled} className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-40">{working && <Loader2 size={13} className="animate-spin" />}Save</button>
      </BoxFoot>
    </div>
    </></LayerSurface>;
}

function CalendarEventCard({
  item,
  bots,
  groups,
  compact,
  layout,
  onOpen,
  onResize,
}: {
  item: CalendarEventItem;
  bots: Bot[];
  groups: Group[];
  compact: boolean;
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

  const height = Math.max(16, (previewDuration / 60) * HOUR_HEIGHT);
  const fit = calendarCardLayout(height);
  const tone = fit === "roomy" || isCall ? null : calendarStatusTone(status);
  const detail = intervalCadence ?? (isCall ? `${ownerBots.length} bot${ownerBots.length === 1 ? "" : "s"}` : isRoomGoal ? `Team goal · ${room?.name ?? "Channel"}${statusLabel ? ` · ${statusLabel}` : ""}` : statusLabel ?? primary?.name);

  return (
    <button
      data-event-card
      data-fit={fit}
      type="button"
      title={[name, niceTime(item.at), detail].filter(Boolean).join(" · ")}
      draggable={canMove}
      onDragStart={(event) => {
        if (!canMove) return event.preventDefault();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(EVENT_DRAG_TYPE, JSON.stringify({ kind: item.kind, id: isCall ? item.call.id : routine!.id, at: item.at }));
      }}
      onClick={(event) => { event.stopPropagation(); onOpen(); }}
      className={cn("group absolute z-10 overflow-hidden rounded-md border text-left shadow-sm transition hover:z-20 hover:brightness-110 focus:z-20 focus:outline-none focus:ring-2 focus:ring-accent", fit === "roomy" ? "px-2 py-1.5" : fit === "compact" ? "px-1.5 py-1" : "px-1.5 py-0", status === "cancelled" && "opacity-55", (status === "failed" || status === "missed") && "border-danger/60")}
      style={{
        left: `calc(${(layout.column / layout.columns) * 100}% + 2px)`,
        width: `calc(${100 / layout.columns}% - 4px)`,
        top: `${((new Date(item.at).getHours() * 60 + new Date(item.at).getMinutes()) / 60) * HOUR_HEIGHT}px`,
        height: `${height}px`,
        background: `linear-gradient(110deg, color-mix(in srgb, ${color} 58%, #242424), color-mix(in srgb, ${color} 28%, #181818))`,
        borderColor: `color-mix(in srgb, ${color} 70%, transparent)`,
      }}
    >
      <div className="flex min-w-0 items-start gap-1.5 text-white">
        {fit === "roomy" && (isCall ? <Video size={compact ? 11 : 13} className="mt-0.5 shrink-0" /> : primary ? <BotAvatar bot={primary} state={status ? statusState(status) : "idle"} size={compact ? 22 : 26} animated={status === "running" || status === "waiting" || status === "needs-you"} /> : null)}
        {tone && <span data-calendar-status={tone} aria-hidden="true" className={cn("shrink-0 self-center rounded-full ring-1 ring-black/30", fit === "tiny" ? "h-1.5 w-1.5" : "h-2 w-2", CALENDAR_STATUS_DOT[tone])} />}
        {tone && <span className="sr-only" data-calendar-status-text="">{t(CALENDAR_STATUS_SPOKEN[tone])}</span>}
        <div className="min-w-0 flex-1">
          <div className={cn("truncate text-[11px] font-semibold", fit === "tiny" ? "leading-none" : "leading-tight")}>{name}{fit === "compact" && <span className="ml-1 font-normal text-white/75">{niceTime(item.at)}</span>}</div>
          {fit === "roomy" && <div className="mt-0.5 truncate text-[9.5px] text-white/75">{niceTime(item.at)} · {detail}</div>}
        </div>
        {fit === "roomy" && ownerBots.length > 1 && <span className="rounded bg-black/20 px-1 py-0.5 text-[8px]">+{ownerBots.length - 1}</span>}
      </div>
      {canEdit && isCall && <div onPointerDown={beginResize} className="absolute inset-x-1 bottom-0 h-1.5 cursor-ns-resize rounded-full opacity-0 transition group-hover:opacity-100" aria-label="Resize event"><div className="mx-auto mt-0.5 h-0.5 w-5 rounded-full bg-white/55" /></div>}
    </button>
  );
}

function CalendarGrid({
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
  const today = startOfDay(Date.now());
  const starts = Array.from({ length: days }, (_, index) => addDays(anchor, index));
  const minDayWidth = days === 7 ? 88 : days === 3 ? 180 : 340;
  const gridTemplateColumns = `64px repeat(${days}, minmax(${minDayWidth}px, 1fr))`;
  const minWidth = 64 + days * minDayWidth;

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
    if (event.button !== 0 || (event.target as HTMLElement).closest("[data-event-card]")) return;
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
      onCreate({ kind: "routine", at: start, durationMinutes: Math.max(CALENDAR_SLOT_MINUTES, Math.round((end - start) / 60_000)), botIds: [], anchor: { x: pointer.clientX, y: pointer.clientY } });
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
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto border-l border-t border-hairline/40 bg-app">
      <div className="sticky top-0 z-30 grid bg-app/95 backdrop-blur" style={{ gridTemplateColumns, minWidth }}>
        <div className="border-b border-r border-hairline/40 px-2 py-3 text-center text-[9px] uppercase tracking-wider text-ink-secondary">{formatGmtOffset(-new Date(anchor).getTimezoneOffset())}</div>
        {starts.map((start) => {
          const date = new Date(start);
          const isToday = start === today;
          return <div key={start} role="columnheader" className={cn("border-b border-r border-hairline/40 px-2 py-2 text-center last:border-r-0", isToday && "bg-accent/[0.035]")}><div className={cn("text-[10px] font-medium uppercase tracking-[0.14em]", isToday ? "text-accent" : "text-ink-secondary")}>{DAY_NAMES[date.getDay()]}</div><div className={cn("mx-auto mt-1 flex size-8 items-center justify-center rounded-full text-[15px] font-medium", isToday ? "bg-accent text-white" : "text-ink")}>{date.getDate()}</div></div>;
        })}
      </div>
      <div role="grid" aria-label="Routine and call calendar" onDragEnd={() => setDragPreview(null)} className="relative grid" style={{ height: HOUR_HEIGHT * 24, gridTemplateColumns, minWidth }}>
        <div className="relative border-r border-hairline/40">
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="absolute right-2 -translate-y-1/2 text-[9.5px] tabular-nums text-ink-secondary/70" style={{ top: hour * HOUR_HEIGHT }}>{hour === 0 ? "" : new Date(2000, 0, 1, hour).toLocaleTimeString([], { hour: "numeric" })}</div>)}
        </div>
        {starts.map((start) => {
          const now = new Date();
          const nowTop = ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT;
          const dayItems = items.filter((item) => startOfDay(item.at) === start);
          const collisionLayouts = packCalendarCollisions(dayItems);
          const selected = selection?.day === start ? selection : null;
          const preview = dragPreview?.day === start ? dragPreview : null;
          return (
            <div key={start} role="gridcell" aria-label={`${niceDate(start)} calendar`} onPointerDown={(event) => beginSelection(event, start)} onDragOver={(event) => previewDrop(event, start)} onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragPreview(null); }} onDrop={(event) => drop(event, start)} className={cn("relative border-r border-hairline/40 last:border-r-0", start === today && "bg-accent/[0.025]")}>
              {Array.from({ length: 48 }, (_, half) => <div key={half} className={cn("pointer-events-none absolute inset-x-0 border-t", half % 2 === 0 ? "border-hairline/30" : "border-hairline/10")} style={{ top: (half / 2) * HOUR_HEIGHT }} />)}
              {start === today && <div className="pointer-events-none absolute inset-x-0 z-20 flex items-center" style={{ top: nowTop }}><span className="-ml-1 size-2 rounded-full bg-danger" /><span className="h-px flex-1 bg-danger/80" /></div>}
              {selected && <div className="pointer-events-none absolute inset-x-1 z-10 rounded-md border border-accent/70 bg-accent/20" style={{ top: ((new Date(selected.start).getHours() * 60 + new Date(selected.start).getMinutes()) / 60) * HOUR_HEIGHT, height: Math.max(16, ((selected.end - selected.start) / 3_600_000) * HOUR_HEIGHT) }} />}
              {preview && <div className="pointer-events-none absolute inset-x-1 z-20 rounded-md border border-accent/80 bg-accent/25 shadow-sm" style={{ top: ((new Date(preview.at).getHours() * 60 + new Date(preview.at).getMinutes()) / 60) * HOUR_HEIGHT, height: HOUR_HEIGHT / 2 }}><div className="px-2 py-1 text-[9.5px] font-medium text-accent">{niceTime(preview.at)}</div></div>}
              {dayItems.map((item) => <CalendarEventCard key={item.id} item={item} bots={bots} groups={groups} compact={days === 7} layout={collisionLayouts.get(item.id) ?? { column: 0, columns: 1 }} onOpen={() => onOpen(item)} onResize={(minutes) => onResize(item, minutes)} />)}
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
      dispatch({ type: "groupPatched", origin: fromAnswer(created), group: created });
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

export function PausedList({ lifecycle,
  routines,
  bots,
  groups,
  onClose,
  onEdit,
  onOpenRoom,
}: {
  routines: Routine[];
  bots: Bot[];
  groups: Group[];
  onClose: () => void;
  onEdit: (routine: Routine) => void;
  onOpenRoom: (id: string) => void;
} & CalendarLayerProps) {
  const { dispatch } = useStore();
  const canEdit = useDesktopSurface() === true;
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState("");
  const resume = async (routine: Routine) => {
    if (!canEdit || working) return;
    setWorking(routine.id);
    setError("");
    try {
      const response = await api(`/api/routines/${routine.id}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
      dispatch({ type: "routinePatched", routine: response.routine });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };
  // SU07: a routine whose bot (or room) was deleted can never resume; its row says so and offers Delete in place of Resume (Edit can pick another bot).
  const remove = async (routine: Routine) => {
    if (!canEdit || working || !window.confirm(`Delete “${routine.name}”?`)) return;
    setWorking(routine.id);
    setError("");
    try {
      await api(`/api/routines/${routine.id}`, { method: "DELETE" });
      dispatch({ type: "routineDeleted", routineId: routine.id });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };
  const modalRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(modalRef, "routine-paused-list", onClose, lifecycle);
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/60 p-3" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Paused routines" className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-full max-w-[520px] rounded-2xl border border-hairline/60 bg-panel shadow-2xl")}>
        <BoxHead className="border-b border-hairline/40 px-5 py-4"><div><div className="text-[16px] font-semibold text-ink">Paused routines</div><div className="mt-0.5 text-[11.5px] text-ink-secondary">History is kept; no new tasks will run.</div></div><button onClick={onClose} aria-label="Close" className="rounded-full p-2 text-ink-secondary hover:bg-raised"><X size={17} /></button></BoxHead>
        <BoxBody className="space-y-1 p-3">
          {error && <p role="alert" className="px-3 py-2 text-[12px] text-danger">{error}</p>}
          {routines.map((routine) => {
            const bot = bots.find((candidate) => candidate.id === routine.botId);
            const room = routine.target === "room-goal"
              ? groups.find((candidate) => candidate.id === routine.groupId)
              : undefined;
            // A room goal whose room or coordinator bot was deleted is the same dead end ("The assigned room or coordinator no longer exists").
            const orphan = routine.target === "room-goal" ? !room || !bot : !bot;
            return (
              <div key={routine.id} className="flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-raised/60">
                {room ? <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent/12 text-accent"><UsersRound size={17} /></span> : bot && <BotAvatar bot={bot} state="sleeping" size={36} animated={false} />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-ink">{routine.name}</div>
                  <div className="mt-0.5 truncate text-[10.5px] text-ink-secondary">{orphan ? (routine.target === "room-goal" && !room ? "Its channel was deleted · " : "Its bot was deleted · ") : room ? `Team goal · ${room.name} · ` : ""}{scheduleLabel(routine.schedule)}</div>
                </div>
                {room && <button onClick={() => { onOpenRoom(room.id); onClose(); }} className="rounded-lg px-2 py-1.5 text-[11px] text-ink-secondary hover:bg-inset">Channel</button>}
                {canEdit && <>{orphan
                  ? <button disabled={working !== null} onClick={() => void remove(routine)} className="rounded-lg bg-danger/15 px-2.5 py-1.5 text-[11px] font-medium text-danger disabled:opacity-40">{working === routine.id ? "Deleting…" : "Delete"}</button>
                  : <button disabled={working !== null} onClick={() => void resume(routine)} className="rounded-lg bg-accent/15 px-2.5 py-1.5 text-[11px] font-medium text-accent disabled:opacity-40">{working === routine.id ? "Resuming…" : "Resume"}</button>}
                <button onClick={() => onEdit(routine)} className="rounded-lg px-2 py-1.5 text-[11px] text-ink-secondary hover:bg-inset">Edit</button></>}
              </div>
            );
          })}
        </BoxBody>
      </div>
    </div></LayerSurface>;
}

interface RoutineEditorProps {
  routine?: Routine;
  bots: Bot[];
  lockedBotId?: string;
  defaultRunOn?: RoutineRunOn;
  onClose: () => void;
}

export function RoutineEditor(props: RoutineEditorProps) {
  return <CalendarLifetime>{lifecycle => <RoutineEditorBranch {...props} lifecycle={lifecycle} />}</CalendarLifetime>;
}
function RoutineEditorUnavailable({ onClose, lifecycle }: Pick<RoutineEditorProps, 'onClose'> & CalendarLayerProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(modalRef, "routine-editor-unavailable", onClose, lifecycle, "[data-layer-close]");
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/50 p-4">
    <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Routine editing" className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-2rem)] max-w-md rounded-xl border border-hairline bg-panel text-ink")}>
      <BoxBody className="p-5 pb-0"><p>Create or change schedules in the desktop app, or ask the bot to propose a routine for your review here.</p></BoxBody>
      <BoxFoot className="justify-start p-5 pt-4"><button data-layer-close onClick={onClose} className="rounded-lg bg-accent px-4 py-2 text-white">Close</button></BoxFoot>
    </div>
  </div></LayerSurface>;
}
function RoutineEditorBranch({ routine, bots, lockedBotId, defaultRunOn, onClose, lifecycle }: RoutineEditorProps & CalendarLayerProps) {
  const canEdit = useDesktopSurface() === true;
  if (!canEdit) return <RoutineEditorUnavailable onClose={onClose} lifecycle={lifecycle} />;
  const at = routine?.schedule.type === "once"
    ? routine.schedule.at
    : routine?.schedule.type === "daily"
      ? atLocalTime(Date.now(), routine.schedule.time)
      : routine?.schedule.type === "interval"
        ? routine.schedule.anchorAt
      : nextHour();
  return <EventEditor lifecycle={lifecycle} seed={{ kind: "routine", at, durationMinutes: routine?.durationMinutes ?? 30, botIds: lockedBotId ? [lockedBotId] : routine ? [routine.botId] : [], routine }} bots={bots} lockedBotId={lockedBotId} defaultRunOn={defaultRunOn} onClose={onClose} onSavedCall={() => {}} />;
}

export function RoutinesPage({ onBack, onOpenRoom }: { onBack: () => void; onOpenRoom: (id: string) => void }) {
  const { state, dispatch } = useStore();
  const { zone: ownerZone, settled: ownerSettled } = useOwnerTimeZone();
  const canEdit = useDesktopSurface() === true;
  const { capabilities } = useDesktopCapabilities();
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const [section, setSection] = useState<"calendar" | "webhooks">("calendar");
  const [viewDays, setViewDays] = useState<1 | 3 | 7>(7);
  const [anchor, setAnchor] = useState(() => startOfDay(Date.now()));
  const [botFilter, setBotFilter] = useState("all");
  const [calls, setCalls] = useState<CalendarCall[]>([]);
  const [quick, setQuick] = useState<EventSeed | null>(null);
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
  const [listOpen, setListOpen] = useState(false);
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
  useEffect(() => { if (!openLayers().some(entry => entry.kind !== "page")) backButtonRef.current?.focus({ preventScroll: true }); }, []);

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
  const unseenFailures = unseenRoutineProblems(state.routineRuns).length;
  const macInset = capabilities.windowChrome === "mac-inset";
  const windowDragStyle = macInset
    ? ({ WebkitAppRegion: "drag" } as CSSProperties)
    : undefined;
  const windowNoDragStyle = macInset
    ? ({ WebkitAppRegion: "no-drag" } as CSSProperties)
    : undefined;

  const setView = (days: 1 | 3 | 7) => {
    setViewDays(days);
    setAnchor((current) => startOfDay(current));
  };
  const goToday = useCallback(() => setAnchor(startOfDay(Date.now())), []);
  // One New routine entry (the header button, the sidebar, the phone button and C) opens the sentence
  // sheet; a click on an empty slot of the grid still opens the quick form at that time.
  const openCreate = useCallback((seed?: Partial<EventSeed>) => {
    if (!canEdit) return;
    setSelected(null);
    // One sheet at a time: the list and a routine sheet close before the editor opens.
    setListOpen(false);
    setSheetRoutineId(null);
    if (!seed) { setNewOpen(true); return; }
    setQuick({ kind: "routine", at: nextHour(), durationMinutes: 30, botIds: [], ...seed });
  }, [canEdit]);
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
    setEditor({ kind: "routine", at: change.at, durationMinutes: 30, botIds: [change.botId], name: change.name, description: change.prompt, ...(change.schedule ? { schedule: change.schedule } : {}) });
  };
  const sheetRoutine = sheetRoutineId ? state.routines.find((routine) => routine.id === sheetRoutineId) ?? null : null;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]")) return;
      // No page shortcut while a sheet or dialog is open (the All routines list included).
      if (listOpen || newOpen || sheetRoutineId || watchPickerOpen || document.querySelector("[role=dialog][aria-modal=true]")) return;
      if (section !== "calendar" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() === "c") { event.preventDefault(); openCreate(); }
      if (event.key.toLowerCase() === "t") goToday();
      if (event.key === "1") setView(1);
      if (event.key === "3") setView(3);
      if (event.key.toLowerCase() === "w") setView(7);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [section, openCreate, goToday, anchor, listOpen, newOpen, sheetRoutineId, watchPickerOpen]);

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

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-app animate-workspace-in">
      <header
        className={cn("shrink-0 border-b border-hairline/35 bg-app py-3 pt-[calc(0.75rem+env(safe-area-inset-top))] pr-4", macInset ? "pl-[86px]" : "pl-4")}
        style={windowDragStyle}
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            ref={backButtonRef}
            onClick={onBack}
            aria-label="Back"
            title="Back"
            className="flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
            style={windowNoDragStyle}
          >
            <ArrowLeft size={18} />
          </button>
          <div className="mr-3 flex items-center gap-2"><CalendarDays size={21} className="text-accent" /><h1 className="text-[18px] font-semibold tracking-tight text-ink">Routines</h1></div>
          <div className="flex items-center rounded-lg border border-hairline/50 bg-panel p-0.5" style={windowNoDragStyle}>
            <button onClick={() => setAnchor((current) => addDays(current, -viewDays))} className="rounded-md p-2 text-ink-secondary hover:bg-raised hover:text-ink" aria-label="Previous dates"><ChevronLeft size={16} /></button>
            <button onClick={goToday} className="rounded-md px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-raised">Today</button>
            <button onClick={() => setAnchor((current) => addDays(current, viewDays))} className="rounded-md p-2 text-ink-secondary hover:bg-raised hover:text-ink" aria-label="Next dates"><ChevronRight size={16} /></button>
          </div>
          <div className="min-w-[220px] px-2 text-[15px] font-medium text-ink">{calendarRangeLabel(rangeStart, viewDays)}</div>
          <div className="ml-auto flex items-center gap-2" style={windowNoDragStyle}>
            <button type="button" onClick={() => setListOpen(true)} className="min-h-11 rounded-lg border border-hairline/50 px-3 text-[11.5px] font-medium text-ink hover:bg-raised">{t("ux.l5b.list.open")}</button>
            {canEdit && <button type="button" onClick={() => openCreate()} disabled={!visibleBots.length} className="hidden min-h-11 items-center gap-1.5 rounded-lg bg-accent px-3 text-[11.5px] font-semibold text-white hover:brightness-110 disabled:opacity-40 sm:flex"><Plus size={13} aria-hidden />{t("ux.l5b.new.button")}</button>}
            {running > 0 && <span className="hidden items-center gap-1.5 rounded-full bg-accent/10 px-2.5 py-1.5 text-[10.5px] text-accent sm:flex"><Loader2 size={11} className="animate-spin" />{running} active</span>}
            <RoutineSchedulerNotice late={schedulerLate} />
            {unseenFailures > 0 && <button type="button" onClick={() => setProblemsOpen(true)} aria-label="Show routine problems" title="Show routine problems" className="hidden items-center gap-1.5 rounded-full bg-danger/10 px-2.5 py-1.5 text-[10.5px] text-danger hover:bg-danger/15 sm:flex"><CircleAlert size={11} />{unseenFailures}</button>}
            {paused.length > 0 && <button onClick={() => setPausedOpen(true)} aria-label={`Paused routines (${paused.length})`} className="hidden items-center gap-1.5 rounded-full border border-hairline/50 px-2.5 py-1.5 text-[10.5px] text-ink-secondary hover:bg-raised sm:flex"><Pause size={11} />{paused.length}</button>}
            <select value={botFilter} onChange={(event) => setBotFilter(event.target.value)} className="hidden rounded-lg border border-hairline/50 bg-panel px-2.5 py-2 text-[11.5px] text-ink outline-none focus:border-accent sm:block"><option value="all">All bots</option>{visibleBots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</select>
            <select value={viewDays} onChange={(event) => setView(Number(event.target.value) as 1 | 3 | 7)} className="rounded-lg border border-hairline/50 bg-panel px-2.5 py-2 text-[11.5px] text-ink outline-none focus:border-accent"><option value={1}>Day</option><option value={3}>3 days</option><option value={7}>Week</option></select>
          </div>
        </div>
        <div className="mt-2 flex items-center gap-1" style={windowNoDragStyle}>
          <button onClick={() => setSection("calendar")} className={cn("rounded-lg px-3 py-1.5 text-[11.5px] font-medium", section === "calendar" ? "bg-accent/12 text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink")}>Routines &amp; calls</button>
          {canEdit && <button type="button" disabled={!visibleBots.length} onClick={() => setWatchPickerOpen(true)} className="min-h-11 rounded-lg px-3 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50">Watch a file</button>}
          {canEdit && <button onClick={() => setSection("webhooks")} className={cn("flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11.5px] font-medium", section === "webhooks" ? "bg-accent/12 text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink")}><Webhook size={12} />Webhooks{state.webhooks.length > 0 && <span className="rounded-full bg-accent/15 px-1.5 text-[9px]">{state.webhooks.length}</span>}</button>}
          {error && <button onClick={() => setError("")} className="ml-auto flex items-center gap-1.5 rounded-lg bg-danger/10 px-2.5 py-1.5 text-[10.5px] text-danger"><CircleAlert size={11} />{error}<X size={11} /></button>}
        </div>
        {saved && (
          <p role="status" data-routine-saved className="mt-2 flex items-center gap-2 rounded-lg bg-success/10 px-2.5 py-1.5 text-[11.5px] text-success">
            <CheckCircle2 size={12} aria-hidden />
            <span className="min-w-0 flex-1 truncate">{saved.text}</span>
            <button type="button" onClick={() => setSaved(null)} aria-label="Dismiss" className="shrink-0 rounded p-0.5 hover:bg-success/15"><X size={11} /></button>
          </p>
        )}
        {section === "calendar" && <UnloadableRoutines canEdit={canEdit} />}
      </header>

      {!canEdit && section === "calendar" && <PhoneRoutineList routines={state.routines} botName={(botId) => state.bots.find((bot) => bot.id === botId)?.name} now={Date.now()} onOpen={(routine) => setSheetRoutineId(routine.id)} onNew={visibleBots.length > 0 ? () => setNewOpen(true) : null} />}
      {canEdit && section === "webhooks" ? <WebhooksPanel bots={visibleBots} /> : (
        <div className={canEdit ? "flex min-h-0 flex-1" : "hidden min-h-0 flex-1 md:flex"}>
          <div className="hidden shrink-0 lg:block"><CalendarSidebar bots={visibleBots} loaded={state.hydrated === true} anchor={anchor} onSelectDate={(at) => setAnchor(startOfDay(at))} onCreate={() => openCreate()} canCreate={canEdit} /></div>
          <CalendarGrid anchor={rangeStart} days={viewDays} items={items} bots={state.bots} groups={state.groups} focusAt={saved?.at ?? null} onOpen={(item) => { setSelected(item); if (item.kind === "routine" && item.run && isUnseenRoutineProblem(item.run)) dispatch({ type: "markRoutineRunSeen", runId: item.run.id }); }} onCreate={openCreate} onMove={(item, at) => void moveEvent(item, at)} onResize={(item, duration) => void resizeEvent(item, duration)} />
          {canEdit && <button onClick={() => openCreate()} disabled={!visibleBots.length} className="fixed bottom-5 right-5 z-30 flex size-12 items-center justify-center rounded-2xl bg-accent text-white shadow-xl shadow-black/30 hover:brightness-110 disabled:opacity-40 lg:hidden" aria-label="New routine"><Plus size={20} /></button>}
        </div>
      )}

      {(quick || editor || liveSelected || sheetRoutine || listOpen || newOpen || problemsOpen || pausedOpen || watchPickerOpen) && <CalendarLifetime>{lifecycle => <>
      {/* Quick and editor share lifecycle.opener; More options releases its handle before this swap. */}
      {canEdit && quick && <><QuickComposer lifecycle={lifecycle} seed={quick} bots={visibleBots} onClose={() => setQuick(null)} onMore={(seed) => { setQuick(null); setEditor(seed); }} onSavedRoutine={(routine) => dispatch({ type: "routinePatched", routine })} onSavedCall={upsertCall} onSaved={announceSaved} /></>}
      {canEdit && editor && <EventEditor lifecycle={lifecycle} seed={editor} bots={visibleBots} onClose={() => setEditor(null)} onSavedCall={upsertCall} onSaved={announceSaved} />}
      {canEdit && watchPickerOpen && <RoutineWatchPicker lifecycle={lifecycle} bots={visibleBots} onClose={() => setWatchPickerOpen(false)} />}
      {liveSelected?.kind === "routine" && liveSelected.routine && !liveSelected.run && <RoutineSheet lifecycle={lifecycle} routine={liveSelected.routine} canEdit={canEdit} onClose={() => setSelected(null)} onEdit={(routine) => { setSelected(null); editRoutine(routine); }} onOpenRun={openRun} />}
      {sheetRoutine && <RoutineSheet lifecycle={lifecycle} routine={sheetRoutine} canEdit={canEdit} onClose={() => setSheetRoutineId(null)} onEdit={(routine) => { setSheetRoutineId(null); editRoutine(routine); }} onOpenRun={openRun} />}
      {listOpen && <RoutineListSheet lifecycle={lifecycle} canCreate={canEdit && visibleBots.length > 0} onClose={() => setListOpen(false)} onOpen={(routine) => { setListOpen(false); setSheetRoutineId(routine.id); }} onNew={() => { setListOpen(false); openCreate(); }} />}
      {newOpen && <NewRoutineSheet lifecycle={lifecycle} chatOnly={!canEdit} onClose={() => setNewOpen(false)} onChange={changeFromSentence} onAskInChat={(botId) => { setNewOpen(false); onOpenRoom(botId); }} />}
      {liveSelected && !(liveSelected.kind === "routine" && liveSelected.routine && !liveSelected.run) && <EventDetails lifecycle={lifecycle} item={liveSelected} bots={state.bots} onClose={() => setSelected(null)} onEdit={() => { const seed: EventSeed = liveSelected.kind === "call" ? { kind: "call", at: liveSelected.at, durationMinutes: liveSelected.call.durationMinutes, botIds: liveSelected.call.botIds, call: liveSelected.call } : { kind: "routine", at: liveSelected.at, durationMinutes: liveSelected.routine?.durationMinutes ?? liveSelected.run?.durationMinutes ?? 30, botIds: [liveSelected.routine?.botId ?? liveSelected.run?.botId ?? ""].filter(Boolean), routine: liveSelected.routine ?? undefined }; setSelected(null); setEditor(seed); }} onCallChanged={(id) => { if (id) setCalls((current) => current.filter((call) => call.id !== id)); else void loadCalls(); }} onOpenRoom={onOpenRoom} />}
      {problemsOpen && <RoutineProblemsList lifecycle={lifecycle} runs={state.routineRuns} bots={state.bots} onClose={() => setProblemsOpen(false)} onMarkAllSeen={() => { dispatch({ type: "markAllRoutineRunsSeen" }); setProblemsOpen(false); }} onOpen={(run) => { setProblemsOpen(false); setAnchor(startOfDay(run.scheduledFor)); setSelected({ kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: run.durationMinutes ?? 30, routine: state.routines.find((routine) => routine.id === run.routineId) ?? null, run }); dispatch({ type: "markRoutineRunSeen", runId: run.id }); }} />}
      {pausedOpen && <PausedList lifecycle={lifecycle} routines={paused} bots={state.bots} groups={state.groups} onClose={() => setPausedOpen(false)} onEdit={(routine) => { setPausedOpen(false); const at = routine.schedule.type === "once" ? routine.schedule.at : routine.schedule.type === "interval" ? routine.schedule.anchorAt : routine.schedule.type === "limit_reset" || routine.schedule.type === "app_event" ? routine.nextRunAt ?? Date.now() : atLocalTime(Date.now(), routine.schedule.time); setEditor({ kind: "routine", at, durationMinutes: routine.durationMinutes, botIds: [routine.botId], routine }); }} onOpenRoom={onOpenRoom} />}
      </>}</CalendarLifetime>}
    </main>
  );
}
