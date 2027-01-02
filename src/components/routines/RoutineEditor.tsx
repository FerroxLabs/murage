import "@/lib/face-g1b-words";
import { nextOccurrence } from "@/lib/schedule-words";
import { Button, IconButton } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { Field, Select, TextArea } from "../ui/Field";
import { FormRow } from "../ui/FormRow";
import { RadioRows } from "../ui/RadioRow";
import { Segmented } from "../ui/Segmented";
import { Switch } from "../ui/Switch";
import { useSaved } from "../ui/use-saved";
import { companionBridge } from "@/lib/companion-bridge";
import { keepAwakeOffer } from "@/lib/keep-awake";
import { isCloudHome } from "@/lib/cloud-workspace";
import type { CompanionState } from "../PhoneSetupFlow";
import { DeleteRoutine } from "./RoutineSheet";
import { REPEAT_TIMEOUT_MINUTES } from "../../../shared/routine-request";
import { RoutineBotSelect, RoutineModel, sentenceRoutineBot } from "./NewRoutineSheet";
import { ChevronDown, SlidersHorizontal, Trash2 } from "lucide-react";
import { CalendarLifetime, useCalendarLayer, type CalendarLayerProps } from "@/components/CalendarLayer";
import { LayerSurface } from "@/components/LayerSurface";
import { t } from "@/lib/face-last1-words";
import { RoutineVersionHistory } from "../ProcedureVersionHistory";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  CheckCircle2,
  Clock3,
  FileText,
  Loader2,
  Paperclip,
  Repeat2,
  Search,
  UserRoundPlus,
  X,
} from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import { pathForFile } from "@/components/ComposerAttachments";
import { useDesktopSurface } from "@/lib/use-surface";
import { routineOverlapHelp } from "@/lib/routine-health";
import { routineInstructionsLimit } from "@/lib/routine-instructions-limit";
import type { CalendarCall, CalendarCallAttachment, CalendarCallInput } from "@/lib/calendar-calls";
import { botRole } from "@/lib/bot-role";
import { cn } from "@/lib/cn";
import { imeComposing } from "@/lib/composer-enter";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "../ui/BoxShell";
import { intakeFiles, type Attachment } from "@/lib/composer-attachments";
import { imageAttachmentFromFile } from "@/lib/composer-image-upload";
import { fileAttachmentFromFile } from "@/lib/composer-file-upload";
import {
  addDays,
  atLocalTime,
  atOwnerTime,
  localWeekday,
  CALENDAR_SLOT_MINUTES,
  fromLocalDateAndTime,
  toLocalDateInput,
  toLocalTimeInput,
} from "@/lib/routine-calendar";
import type { Routine, RoutineContextAttachment, RoutineInput, RoutineRunOn, RoutineSchedule, RoutineTarget } from "@/lib/routines";
import { api, useStore, type Bot, type Group } from "@/state/store";
import { createDraftStore } from "@/lib/edit-drafts";
import { useDirtyBaseline } from "@/hooks/use-dirty-baseline";
import { permissionModeOf, ownerBotPermissions } from "@/lib/permission-mode";
import { engineKey, limitEngineOptions } from "../../../shared/limit-engine-key";
import {
  RoutineApprovalLevel,
  RoutineGrants,
  routineLevelChoice,
  routinePermissionPatch,
  type RoutineLevelChoice,
} from "../RoutineApprovals";
import {
  DAY_NAMES,
  type EventKind,
  type RecurrenceChoice,
  type CalendarRecurrenceChoice,
  type EventSeed,
  nextHour,
  niceTime,
  niceDate,
  durationLabel,
  useOwnerTimeZone,
  AttachmentChips,
} from "./CalendarShared";

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
const INTERVAL_PRESETS = [5, 10, 15, 30, 60];
const EVENT_DURATION_OPTIONS = Array.from({ length: 240 / CALENDAR_SLOT_MINUTES }, (_, index) => (index + 1) * CALENDAR_SLOT_MINUTES);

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
              aria-pressed={active} onClick={() => onChange(multiple ? (active ? selected.filter((id) => id !== bot.id) : [...selected, bot.id]) : [bot.id])}
              className={cn("flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left transition", active ? "bg-[var(--sel)]" : "hover:bg-raised", locked && "cursor-default")}
            >
              <BotAvatar bot={bot} state={active ? "happy" : "idle"} size={32} animated={false} />
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{bot.name}</span>
              {active && <CheckCircle2 size={14} className="shrink-0 text-ink" />}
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
  onClose,
  onSavedCall,
  onSaved,
}: {
  seed: EventSeed;
  bots: Bot[];
  lockedBotId?: string;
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
  const [timeoutEdit, setTimeoutMinutes] = useState<number | null>();
  // A repeat already chosen in the quick form is what this editor opens on.
  // Both follow the schedule until picked here, since the owner's time zone can arrive after the editor opened.
  const [recurrenceEdit, setRecurrence] = useState<RecurrenceChoice | null>(null);
  const recurrence = recurrenceEdit ?? (existingRoutine || existingCall ? undefined : seed.recurrence) ?? recurrenceFor(schedule, initialAt, ownerZone);
  const timeoutMinutes = timeoutEdit !== undefined ? timeoutEdit
    : existingRoutine ? existingRoutine.timeoutMinutes ?? null
    : recurrence === "none" ? null : REPEAT_TIMEOUT_MINUTES;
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
  const [runOn, setRunOn] = useState<RoutineRunOn>(existingRoutine?.runOn ?? "ember");
  const [overlap, setOverlap] = useState<"skip" | "queue">(existingRoutine?.overlap ?? "skip");
  const [deliverTo, setDeliverTo] = useState<"chat" | "list">(existingRoutine?.deliverTo === "list" ? "list" : "chat");
  const [permissionMode, setPermissionMode] = useState<RoutineLevelChoice>(existingRoutine ? routineLevelChoice(existingRoutine) : seed.permissionMode ?? "inherit");
  const [carry, setCarry] = useState(existingRoutine ? existingRoutine.carryLastReport === true : true);
  const [deleting, setDeleting] = useState(false);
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
          ...(!existingRoutine && carry && routineTarget === "bot" && recurrence !== "none" ? { carryLastReport: true } : {}),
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
    botIds, routineTarget, groupId, runOn, overlap, deliverTo, permissionMode, carry, limitEngineKey, attachments,
  });
  const layer = useCalendarLayer(modalRef, "routine-editor", () => editorDirty.closeWithAsk(onClose), lifecycle, "[data-routine-title]");
  const customIntervalRef = useRef<HTMLInputElement>(null);
  const customIntervalShown = kind === "routine" && recurrence === "interval" && !INTERVAL_PRESETS.includes(intervalMinutes);
  useEffect(() => { if (customIntervalShown && layer?.active) customIntervalRef.current?.focus(); }, [customIntervalShown, layer]);
  const title = kind === "call" ? existingCall ? "Edit call" : "New call" : existingRoutine ? "Edit routine" : t("ux.l5b.new.title");
  const close = () => editorDirty.closeWithAsk(onClose);
  const isInterval = recurrence === "interval";
  // Repeating schedules store weekdays and time, so their first date follows those fields.
  const nextDate = (recurrence === "daily" || recurrence === "weekdays" || recurrence === "custom") && startTime
    ? nextOccurrence({ type: "daily", time: startTime, weekdays: recurrence === "daily" ? ALL_DAYS : recurrence === "weekdays" ? WEEKDAYS : weekdays }, Date.now())
    : null;
  const summary = [
    isRoomGoal ? selectedRoom?.name : deliverTo === "list" ? t("ux.l5b.reports.list") : levelBot && t("ux.l5b.reports.chat", { bot: levelBot.name }),
    recurrence !== "none" && (overlap === "skip" ? t("ux.face-g1b.skip") : t("ux.face-g1b.queue")),
    timeoutMinutes ? durationLabel(timeoutMinutes) : t("ux.l5b.limit.none"),
    attachments.length ? attachments.map(file => file.name).join(", ") : t("ux.face-g1b.noFiles"),
  ].filter(Boolean).join(" · ");
  const files = isRoomGoal ? <FormRow label="Use the channel’s shared context"
    help="Team goals cannot carry routine attachments. Put shared context in the goal instructions or the channel instructions." /> : <>
    <FormRow label={t("ux.face-g1b.files")} help={kind === "routine"
      ? "Attachments are passed to each local routine run and excluded from shared team files."
      : selectedBots.length > 1 ? "References will be shared in the channel when the event starts."
        : "References stay with the event and are available when you join the channel."}>
      <input ref={fileInput} type="file" multiple className="hidden" onChange={event => { void pickFiles(event.target.files); event.target.value = ""; }} />
      <Button icon={Paperclip} onClick={() => fileInput.current?.click()}>Add attachment</Button>
    </FormRow>
    <AttachmentChips attachments={attachments} onRemove={id => setAttachments(current => current.filter(file => file.id !== id))} />
    {attachmentNotice && <p role="status" className="text-warning">{attachmentNotice}</p>}
  </>;
  const [botSearch, setBotSearch] = useState("");
  const chooseBot = (candidates: Bot[], label: string) => <div className="min-w-0">
    <p className="mb-1.5 font-medium">{label}</p>
    {candidates.length > 5 && !lockedBotId && <Field type="search" label={t("ux.face-g1b.searchBots")} placeholder={t("ux.face-g1b.searchBots")} value={botSearch} onChange={event => setBotSearch(event.target.value)} />}
    <RoutineBotSelect bots={candidates.filter(bot => candidates.length <= 5 || bot.id === botIds[0] || bot.name.toLowerCase().includes(botSearch.trim().toLowerCase()))} label={label} value={botIds[0]} locked={!!lockedBotId} onChange={id => setBotIds([id])} />
    {!isRoomGoal && <RoutineModel botId={botIds[0]} runOn={runOn} />}
  </div>;
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 p-3" onMouseDown={event => event.target === event.currentTarget && close()}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={cn(BOX_FRAME, "lk-dialog max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-full max-w-[640px]")}>
        <BoxHead className="lk-dialog-head">
          <h2 className="lk-dialog-title">{title}</h2>
          <IconButton name={t("ux.l5b.close")} icon={X} onClick={close} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <div className="grid gap-4">
            {canSwitchKind && <div className="flex flex-wrap items-center gap-3">
              <Segmented<EventKind> label={t("ux.face-g1b.kind")} value={kind} options={[{ value: "routine", label: "Routine" }, { value: "call", label: "Call" }]}
                onPick={next => {
                  setKind(next);
                  if (next === "routine") setBotIds(ids => ids.slice(0, 1));
                  else if (isInterval || recurrence === "limit_reset") setRecurrence("none");
                }} />
              <span className="text-[12.5px] text-ink-secondary">{t("ux.face-g1b.switchHelp")}</span>
            </div>}
            {kind === "routine" && !lockedBotId &&
              <div className="[&_.lk-picks]:grid [&_.lk-picks]:gap-2 sm:[&_.lk-picks]:grid-cols-2 [&_.lk-pick]:min-h-14 [&_.lk-pick]:border [&_.lk-pick]:border-[var(--lk-line)] [&_.lk-pick:has(:checked)]:border-[var(--sel-line)] [&_.lk-pick:has(:checked)]:bg-[var(--sel)]">
                <RadioRows<RoutineTarget> label={t("ux.face-g1b.target")} value={routineTarget} onPick={selectRoutineTarget} options={[
                  { value: "bot", title: "Bot task", meta: t("ux.face-g1b.taskHint") },
                  { value: "room-goal", title: "Team goal", meta: t("ux.face-g1b.teamHint") },
                ]} />
              </div>}
            <div className={cn("grid gap-4", kind === "routine" && "sm:grid-cols-[1fr_200px]")}>
              <div className="min-w-0">
                <p className="mb-1.5 font-medium">{t("ux.face-g1b.title")}</p>
                <Field data-routine-title value={name} onChange={event => setName(event.target.value)} label={t("routines.editor.titleLabel")} placeholder={kind === "routine" ? "Add title" : "Add call title"} />
              </div>
              {isRoomGoal ? <div>
                <label htmlFor="routine-goal-room" className="mb-1.5 block font-medium">Choose a channel</label>
                {rooms.length > 0 ? <Select label="Choose a channel" id="routine-goal-room" value={groupId} onChange={event => selectRoom(event.target.value)}>
                  <option value="">Select a channel</option>
                  {rooms.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
                </Select> : <p className="text-ink-secondary">{goalChannelHint(state.groups)}</p>}
              </div> : kind === "routine" && bots.length > 0 && chooseBot(bots, t("ux.face-g1b.who"))}
            </div>
            {isRoomGoal && selectedRoom && (roomMembers.length ? <div>
              {chooseBot(roomMembers, "Choose the lead")}
              <p className="mt-1 text-[12.5px] text-ink-secondary">The lead coordinates {selectedRoom.name} and assigns work to its active members.</p>
            </div> : <p className="text-warning">This channel has no active members. Add or restore a bot before scheduling the goal.</p>)}
            {!isRoomGoal && !bots.length && <div>
              <Button onClick={() => { dispatch({ type: "newBot" }); onClose(); }}>Create your first bot</Button>
              <p>A routine needs at least one bot.</p>
            </div>}
            {kind === "call" && bots.length > 0 && <div>
              <p className="mb-1.5 font-medium">Add guests</p>
              <BotPicker bots={bots} selected={botIds} multiple locked={Boolean(lockedBotId)} onChange={setBotIds} />
              <p className="mt-1 text-[12.5px] text-ink-secondary">{selectedBots.length || "No"} bot{selectedBots.length === 1 ? "" : "s"} invited to the call.</p>
            </div>}
            <div>
              <p className="mb-1.5 font-medium">{kind === "call" ? t("routines.editor.descriptionLabel") : isRoomGoal ? t("ux.face-g1b.goal")
                : levelBot ? t("ux.face-g1b.instructions", { bot: levelBot.name }) : t("routines.editor.instructionsLabel")}</p>
              <TextArea value={description} onChange={event => setDescription(event.target.value)} rows={3} className="min-h-[84px]"
                label={t(kind === "call" ? "routines.editor.descriptionLabel" : "routines.editor.instructionsLabel")}
                aria-invalid={instructionsLimit?.over || undefined} aria-describedby={instructionsLimit ? "routine-instructions-limit" : undefined}
                placeholder={isRoomGoal ? "What should the team accomplish?" : kind === "routine" ? "Add instructions for the bot" : "Add description or agenda"} />
              {instructionsLimit && <p id="routine-instructions-limit" role={instructionsLimit.over ? "alert" : undefined} className={instructionsLimit.over ? "text-danger" : "text-ink-secondary"}>{instructionsLimit.line}</p>}
            </div>
            <div className="flex flex-wrap items-end gap-3">
              {recurrence !== "limit_reset" && <div className="min-w-[150px] flex-1">
                <p className="mb-1.5 font-medium">{t("ux.face-g1b.starts")}</p>
                <Field label={isInterval ? "Interval start date" : "Start date"} type="date" readOnly={nextDate != null} value={nextDate == null ? date : toLocalDateInput(nextDate)} onChange={event => setDate(event.target.value)} />
              </div>}
              {recurrence !== "limit_reset" && <div className="min-w-[115px] flex-1">
                <p className="mb-1.5 font-medium">{t("ux.face-g1b.when")}</p>
                <Field label={isInterval ? "Interval start time" : "Start time"} type="time" step={CALENDAR_SLOT_MINUTES * 60} value={startTime} onChange={event => setStartTime(event.target.value)} />
              </div>}
              <div className="min-w-0 flex-[2_1_230px]">
                <p className="mb-1.5 font-medium">{t("ux.face-g1b.repeats")}</p>
                <Select label="Repeat" value={recurrence} onChange={event => selectRecurrence(event.target.value as RecurrenceChoice)}>
                  <option value="none">Does not repeat</option>
                  {kind === "routine" && <option value="interval">{t("ux.face-g1b.repeatInterval")}</option>}
                  {kind === "routine" && <option value="limit_reset">{t("slik.scheduleLimitReset")}</option>}
                  <option value="daily">Daily</option>
                  <option value="weekdays">Every weekday (Monday to Friday)</option>
                  <option value="weekly">Weekly on {DAY_NAMES[new Date(at).getDay()]}</option>
                  <option value="custom">Custom…</option>
                </Select>
              </div>
            </div>
            {kind === "call" && <FormRow label={t("ux.face-g1b.duration")} help={t("ux.face-g1b.until", { time: niceTime(endAt) })}>
              <Select label="Call duration" value={durationMinutes} onChange={event => setDurationMinutes(Number(event.target.value))}>
                {EVENT_DURATION_OPTIONS.map(minutes => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
              </Select>
            </FormRow>}
            {recurrence === "limit_reset" && kind === "routine" && <FormRow label={t("slik.scheduleLimitEngine")}>
              <Select label={t("slik.scheduleLimitEngine")} value={limitEngineKey || botLimitKey} onChange={event => setLimitEngineKey(event.target.value)}>
                {limitEngineOptions(botSelection, state.instances, t("slik.connectedAccount"), limitEngineKey).map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
              </Select>
            </FormRow>}
            {recurrence === "custom" && <div className="flex flex-wrap gap-1">
              {DAY_NAMES.map((label, day) => <Chip key={label} aria-label={label} on={weekdays.includes(day)}
                onClick={() => setWeekdays(weekdays.includes(day) ? (weekdays.length === 1 ? weekdays : weekdays.filter(value => value !== day)) : [...weekdays, day].sort())}>{label[0]}</Chip>)}
            </div>}
            {isInterval && kind === "routine" && <div>
              <div className="flex flex-wrap items-center gap-2">
                Runs every
                <Select label="How often this routine runs" value={INTERVAL_PRESETS.includes(intervalMinutes) ? String(intervalMinutes) : "custom"}
                  onChange={event => setIntervalMinutes(event.target.value === "custom" ? 0 : Number(event.target.value))}>
                  {INTERVAL_PRESETS.map(minutes => <option key={minutes} value={minutes}>{minutes}</option>)}
                  <option value="custom">Custom…</option>
                </Select>
                {!INTERVAL_PRESETS.includes(intervalMinutes) &&
                  <Field label="Custom interval in minutes" className="w-24" type="number" min={5} max={1440} step={1} value={intervalMinutes || ""}
                    onChange={event => setIntervalMinutes(Number(event.target.value))} ref={customIntervalRef} aria-invalid={intervalInvalid}
                    aria-describedby={intervalInvalid ? "routine-interval-error" : "routine-interval-help"} />}
                minutes
              </div>
              <p id="routine-interval-help" className="mt-1 text-[12.5px] text-ink-secondary">The cadence continues from this starting point. {routineOverlapHelp(overlap)}</p>
              {intervalInvalid && <p id="routine-interval-error" className="text-danger">Choose a whole number from 5 to 1,440 minutes.</p>}
            </div>}
            {kind === "routine" && <RoutineWake />}
            {kind === "call" ? files : <details className="lk-card group">
              <summary className="lk-row cursor-pointer list-none">
                <SlidersHorizontal className="lk-ico" />
                <span className="lk-row-main">
                  <span className="lk-row-title">{t("ux.face-g1b.more")}</span>
                  <span className="lk-row-meta block truncate" title={summary}>{summary}</span>
                </span>
                <ChevronDown className="lk-ico group-open:rotate-180" />
              </summary>
              <div className="px-4 pb-2">
                {!isRoomGoal && <FormRow label="Send results to" help={deliverTo === "list" ? "Each run stays in the routine's own conversation and on the Routines list." : "When a run finishes, its result, files and images appear in the chat where the routine was set up, or in the bot's main chat if there is none."}>
                  <Select label="Send results to" value={deliverTo} onChange={event => setDeliverTo(event.target.value === "list" ? "list" : "chat")}>
                    <option value="chat">{t("ux.face-g1b.chat")}</option><option value="list">{t("ux.l5b.reports.list")}</option>
                  </Select>
                </FormRow>}
                {recurrence !== "none" && <FormRow label={t("ux.face-g1b.ifBusy")} help={routineOverlapHelp(overlap)}>
                  <Select label={t("ux.face-g1b.ifBusy")} value={overlap} onChange={event => setOverlap(event.target.value === "queue" ? "queue" : "skip")}>
                    <option value="skip">{t("ux.face-g1b.skip")}</option><option value="queue">{t("ux.face-g1b.queue")}</option>
                  </Select>
                </FormRow>}
                <FormRow label={t("ux.face-g1b.stopAfter")} help="Optional. The clock starts when work actually begins and does not control how often the routine starts. A run waiting on your answer stops the clock and waits for you.">
                  <Select label="Routine run limit" value={timeoutMinutes ?? ""} onChange={event => setTimeoutMinutes(event.target.value ? Number(event.target.value) : null)}>
                    <option value="">No limit</option>
                    {EVENT_DURATION_OPTIONS.map(minutes => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
                  </Select>
                </FormRow>
                {!isRoomGoal && recurrence !== "none" && <FormRow label={t("ux.face-g1b.carry")} help={existingRoutine ? t("ux.face-g1b.fixed") : t("routines.carryLastReport")} inline>
                  <Switch aria-label={t("ux.face-g1b.carry")} checked={carry} disabled={!!existingRoutine} onChange={setCarry} />
                </FormRow>}
                {isRoomGoal ? <FormRow label="Runs on this computer" help="Murage keeps the channel and its member hand-offs together for the full goal." /> :
                  <FormRow label={t("ux.face-g1b.runsOn")} help={!cloudReady ? t("ux.face-g1b.cloudOff") : attachments.length ? t("ux.face-g1b.localFiles") :
                    runOn === "cloud" ? t("routines.cloudUnavailable") : "Keeps its model and configured computer, including a self-hosted VPS."}>
                    <Select label={t("ux.face-g1b.runsOn")} value={runOn} onChange={event => setRunOn(event.target.value as RoutineRunOn)}>
                      <option value="ember">Bot’s current setup</option>
                      <option value="cloud" disabled={!cloudReady || !!attachments.length}>Box-hosted runner</option>
                    </Select>
                  </FormRow>}
                {files}
                {!isRoomGoal && levelBot && <>
                  <RoutineApprovalLevel value={permissionMode} onChange={setPermissionMode} botName={levelBot.name} botMode={permissionModeOf(levelBot)} />
                  {existingRoutine && existingRoutine.botId === levelBot.id && <RoutineGrants routine={state.routines.find(item => item.id === existingRoutine.id) ?? existingRoutine} />}
                </>}
              </div>
            </details>}
            {kind === "routine" && existingRoutine && <RoutineVersionHistory routine={existingRoutine}
              disabledReason={description !== instructionBase ? "Save or discard your instruction edits before restoring a version." : undefined}
              onRestored={routine => { dispatch({ type: "routinePatched", routine }); setDescription(routine.prompt); setInstructionBase(routine.prompt); }} />}
            {runNowOffer && <RunNowOffer message={runNowOffer} working={saving} onRunNow={() => void save(true)} onPick={() => setRunNowOffer(null)} />}
            {error && <p role="alert" className="text-danger">{error}</p>}
            {!valid && !intervalInvalid && !instructionsLimit?.over && <p className="text-[12.5px] text-ink-secondary">
              {t(kind === "call" ? "ux.face-g1b.missingCall" : isRoomGoal ? "ux.face-g1b.missingGoal" : "ux.face-g1b.missing")}
            </p>}
          </div>
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          {existingRoutine && <Button kind="quiet" className="mr-auto" icon={Trash2} disabled={saving} onClick={() => setDeleting(true)}>{t("ux.l5b.delete")}</Button>}
          <Button kind="quiet" onClick={close}>{t("ux.face-g1b.cancel")}</Button>
          <Button kind="primary" onClick={() => void save()} disabled={saving || !valid || !ownerSettled || addingFiles > 0} aria-busy={addingFiles > 0 || undefined}>
            {saving && <Loader2 size={14} className="animate-spin" />}{t(kind === "call" ? "ux.face-g1b.saveCall" : "ux.face-g1b.save")}
          </Button>
        </BoxFoot>
      </div>
      {deleting && existingRoutine && <DeleteRoutine routine={existingRoutine} onClose={() => setDeleting(false)} onDeleted={onClose} />}
    </div>
  </LayerSurface>;
}

const pairedWake = (state: CompanionState) => state.devices?.length ? keepAwakeOffer(state, false)?.checked ?? null : null;

function RoutineWake() {
  const cloud = isCloudHome();
  const bridge = cloud ? null : companionBridge();
  const [checked, setChecked] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    if (bridge?.keepAwake) void bridge.state().then(value => { if (live) setChecked(pairedWake(value)); }).catch(() => {});
    return () => { live = false; };
  }, [bridge]);
  const saved = useSaved(checked ?? false, async next => {
    if (!bridge) throw new Error();
    const after = pairedWake(await bridge.keepAwake(next));
    setChecked(after);
    if (after !== next) throw new Error();
  });
  if (cloud) return null;
  const help = t("ux.face-last1.wakeHelp");
  if (checked === null || !bridge) return <p className="lk-meta">{help}</p>;
  const label = t("ux.face-last1.awake");
  return <FormRow inline label={label} help={help} save={saved}>
    {says => <Switch {...says} aria-label={label} checked={saved.value} onChange={saved.change} busy={saved.action.phase === "pending"} />}
  </FormRow>;
}

type QuickFields = { kind: EventKind; name: string; description: string; botIds: string[]; recurrence: CalendarRecurrenceChoice };
type QuickDraft = { seed: EventSeed; fields: QuickFields; working?: boolean; error?: string; runNowOffer?: string };

export const quickDrafts = createDraftStore<QuickDraft | null, string | object>(null);

export function QuickComposer({ lifecycle,
  seed, draftKey = seed,
  bots,
  onClose: dismiss,
  onMore,
  onSavedRoutine,
  onSavedCall,
  onSaved,
}: {
  seed: EventSeed;
  draftKey?: string | object;
  bots: Bot[];
  onClose: () => void;
  onMore: (seed: EventSeed) => void;
  onSavedRoutine: (routine: Routine) => void;
  onSavedCall: (call: CalendarCall) => void;
  onSaved?: (saved: { name: string; schedule: RoutineSchedule | CalendarCall["schedule"] }) => void;
} & CalendarLayerProps) {
  const { state, dispatch } = useStore();
  // SP12: the composer can open before the owner-zone answer lands; Save waits for it.
  const { zone: ownerZone, settled: ownerSettled } = useOwnerTimeZone();
  const [initial] = useState<QuickFields>(() => {
    const bot = seed.kind === "routine" ? sentenceRoutineBot(bots, state.selectedId) : bots[0];
    return {
      kind: seed.kind, name: seed.name ?? "", description: seed.description ?? "", recurrence: seed.recurrence ?? "none",
      botIds: seed.botIds.length ? seed.botIds : bot ? [bot.id] : [],
    };
  });
  const read = () => quickDrafts.get(draftKey);
  const draft = useSyncExternalStore(quickDrafts.subscribe, read);
  const { fields = initial, working = false, error, runNowOffer } = draft ?? {};
  const { kind, name, description, botIds, recurrence } = fields;
  const edit = (patch: Partial<QuickFields>) => quickDrafts.update(draftKey, current => ({
    ...current, seed, fields: { ...(current?.fields ?? initial), ...patch },
  }));
  const onClose = () => {
    quickDrafts.update(draftKey, () => null);
    dismiss();
  };
  const quickDirty = useDirtyBaseline(fields, initial);
  const cancel = () => quickDirty.closeWithAsk(onClose);
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(dialogRef, "routine-quick-create", cancel, lifecycle, "input");
  const [dialogPosition, setDialogPosition] = useState<{ left: number; top: number } | null>(null);
  const durationMinutes = kind === "routine" ? 30 : seed.durationMinutes;

  useLayoutEffect(() => {
    if (!seed.anchor) {
      setDialogPosition(null);
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog || !layer) return;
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
  }, [kind, seed.anchor, layer]);

  const save = async (runNow = false) => {
    if (!ownerSettled || read()?.working) return;
    quickDrafts.update(draftKey, () => ({ seed, fields, working: true }));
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
            ...(recurrence !== "none" ? { carryLastReport: true, timeoutMinutes: REPEAT_TIMEOUT_MINUTES } : {}),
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
      if (read()?.fields === fields) onClose();
    } catch (cause) {
      const reply = onceMomentReply(cause);
      const error = reply.offer ? undefined : reply.refusal ?? (cause instanceof Error ? cause.message : String(cause));
      quickDrafts.update(draftKey, current => current?.fields === fields ? { seed, fields, error, runNowOffer: reply.offer ?? undefined } : current);
    } finally {
      quickDrafts.update(draftKey, current => current?.seed === seed && current.working ? { ...current, working: false } : current);
    }
  };

  // Not while a save is out: the full form would save the same event a second time.
  const more = () => {
    if (read()?.working) return;
    layer?.release();
    quickDrafts.update(draftKey, () => null);
    onMore({ ...seed, ...fields });
  };

  const instructionsLimit = kind === "call" ? null : routineInstructionsLimit(description);
  const valid = Boolean(name.trim() && botIds.length && !instructionsLimit?.over && (kind === "call" || description.trim()));
  // C5: active-layer title focus can open the on-screen keyboard. Centre and
  // cap the form against --vvh, since iOS does not shrink the layout viewport
  // when the keyboard opens.
  return <LayerSurface handle={layer}><>
      <div className="fixed inset-0 bg-black/25" onMouseDown={cancel} />
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-label="Quick create" style={dialogPosition ?? undefined} className={cn(BOX_FRAME, "fixed max-h-[calc(var(--vvh,100dvh)-24px)] w-[min(430px,calc(100vw-24px))] rounded-2xl border border-hairline/60 bg-panel shadow-2xl", !dialogPosition && "left-1/2 top-[calc(var(--vvh,100dvh)/2)] -translate-x-1/2 -translate-y-1/2")}>
      <BoxHead className="bg-raised/70 px-4 py-2.5">
        <div className="text-[12px] font-medium text-ink-secondary">{kind === "routine" ? "New routine" : "New call"}</div>
        <button onClick={cancel} className="rounded-full p-1.5 text-ink-secondary hover:bg-inset hover:text-ink" aria-label="Close"><X size={16} /></button>
      </BoxHead>
      <BoxBody className="space-y-3 p-4">
        <input value={name} onChange={(event) => edit({ name: event.target.value })} aria-label={t("routines.editor.titleLabel")} placeholder="Add title" onKeyDown={(event) => { if (event.key === "Enter" && valid && !imeComposing({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }) && !event.repeat) void save(); }} className="keep-font-size w-full border-b border-hairline/60 bg-transparent pb-2 text-[18px] font-medium text-ink outline-none placeholder:text-ink-secondary/55 focus:border-accent" />
        <div className="flex items-center gap-1 border-b border-hairline/35 pb-2">
          <button type="button" onClick={() => edit({ kind: "routine", botIds: botIds.slice(0, 1) })} className={cn("rounded-lg px-3 py-1.5 text-[12px] font-medium", kind === "routine" ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink")}>Routine</button>
          <button type="button" onClick={() => edit({ kind: "call" })} className={cn("rounded-lg px-3 py-1.5 text-[12px] font-medium", kind === "call" ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink")}>Call</button>
        </div>
        <div className="flex items-start gap-3 text-[12.5px] text-ink">
          <Clock3 size={16} className="mt-0.5 shrink-0 text-ink-secondary" />
          <div><div>{niceDate(seed.at)}</div><div className="mt-0.5 text-ink-secondary">{niceTime(seed.at)}{kind === "call" ? ` to ${niceTime(seed.at + durationMinutes * 60_000)}` : ""}</div></div>
        </div>
        <div className="flex items-center gap-3">
          <Repeat2 size={16} className="shrink-0 text-ink-secondary" />
          <select aria-label="Repeat" value={recurrence} onChange={(event) => edit({ recurrence: event.target.value as CalendarRecurrenceChoice })} className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink outline-none focus:border-accent">
            <option value="none">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekdays">Every weekday (Monday to Friday)</option>
            <option value="weekly">Weekly on {DAY_NAMES[new Date(seed.at).getDay()]}</option>
          </select>
        </div>
        {kind === "routine" && <RoutineWake />}
        <div className="flex items-start gap-3">
          <UserRoundPlus size={16} className="mt-2.5 shrink-0 text-ink-secondary" />
          {bots.length === 0 ? (
            <button type="button" onClick={() => { dispatch({ type: "newBot" }); onClose(); }} className="min-w-0 flex-1 rounded-xl border border-dashed border-accent/45 bg-accent/[0.06] px-3 py-3 text-left hover:bg-accent/10">
              <div className="text-[12px] font-medium text-accent">Create your first bot</div>
              <div className="mt-0.5 text-[10.5px] text-ink-secondary">Then come back to schedule it.</div>
            </button>
          ) : kind === "routine" ? (
            <select value={botIds[0] ?? ""} onChange={(event) => edit({ botIds: [event.target.value] })} className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] text-ink outline-none focus:border-accent">
              <option value="">Assign a bot</option>
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          ) : (
            <div className="min-w-0 flex-1"><BotPicker bots={bots} selected={botIds} multiple onChange={botIds => edit({ botIds })} /></div>
          )}
        </div>
        {kind === "routine" && <RoutineModel botId={botIds[0]} />}
        {kind === "routine" && recurrence !== "none" && <p className="text-[11.5px] text-ink-secondary">
          {t("routines.carryLastReport")} · {t("ux.l5b.limit.after", { time: t("ux.l5b.limit.minutes", { count: REPEAT_TIMEOUT_MINUTES }) })}
        </p>}
        <div className="flex items-start gap-3">
          <FileText size={16} className="mt-2.5 shrink-0 text-ink-secondary" />
          <div className="min-w-0 flex-1">
            <textarea value={description} onChange={(event) => edit({ description: event.target.value })} rows={3} aria-label={t(kind === "routine" ? "routines.editor.instructionsLabel" : "routines.editor.descriptionLabel")} aria-invalid={instructionsLimit?.over || undefined} aria-describedby={instructionsLimit ? "quick-routine-instructions-limit" : undefined} placeholder={kind === "routine" ? "What should the bot do?" : "Add a description (optional)"} className="block w-full min-w-0 resize-none rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12.5px] leading-relaxed text-ink outline-none placeholder:text-ink-secondary/55 focus:border-accent" />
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

interface RoutineEditorProps {
  routine?: Routine;
  bots: Bot[];
  lockedBotId?: string;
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
function RoutineEditorBranch({ routine, bots, lockedBotId, onClose, lifecycle }: RoutineEditorProps & CalendarLayerProps) {
  const canEdit = useDesktopSurface() === true;
  if (!canEdit) return <RoutineEditorUnavailable onClose={onClose} lifecycle={lifecycle} />;
  const at = routine?.schedule.type === "once"
    ? routine.schedule.at
    : routine?.schedule.type === "daily"
      ? atLocalTime(Date.now(), routine.schedule.time)
      : routine?.schedule.type === "interval"
        ? routine.schedule.anchorAt
      : nextHour();
  return <EventEditor lifecycle={lifecycle} seed={{ kind: "routine", at, durationMinutes: routine?.durationMinutes ?? 30, botIds: lockedBotId ? [lockedBotId] : routine ? [routine.botId] : [], routine }} bots={bots} lockedBotId={lockedBotId} onClose={onClose} onSavedCall={() => {}} />;
}
