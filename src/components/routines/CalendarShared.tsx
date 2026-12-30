import { t } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { FileText, X } from "lucide-react";
import type { CalendarCall, CalendarCallAttachment } from "@/lib/calendar-calls";
import { atLocalTime } from "@/lib/routine-calendar";
import type { Routine, RoutineContextAttachment, RoutineSchedule } from "@/lib/routines";
import { api } from "@/state/store";

export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type EventKind = "routine" | "call";
export type RecurrenceChoice = "none" | "daily" | "weekdays" | "weekly" | "custom" | "interval" | "limit_reset";
export type CalendarRecurrenceChoice = Exclude<RecurrenceChoice, "interval" | "limit_reset">;

export type EventSeed = {
  quick?: boolean;
  permissionMode?: import("../RoutineApprovals").RoutineLevelChoice;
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

export function nextHour(): number {
  const date = new Date(Date.now() + 60 * 60_000);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

export function niceTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function niceDate(at: number): string {
  return new Date(at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
}

export function durationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes % 60 === 0) return `${minutes / 60} hr`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

export function intervalLabel(minutes: number): string {
  if (minutes < 60) return `Every ${minutes} min`;
  if (minutes === 60) return "Every hour";
  if (minutes % 60 === 0) return `Every ${minutes / 60} hr`;
  return `Every ${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

export function scheduleLabel(schedule: RoutineSchedule | CalendarCall["schedule"]): string {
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
export function useOwnerTimeZone(): { zone: string | undefined; settled: boolean } {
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

export function AttachmentChips({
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
