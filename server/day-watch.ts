// SPDX-License-Identifier: AGPL-3.0-or-later
// "Keep an eye on my day" (H68, Sean 11-06): ON by default for the Chief once
// Gmail or Google Calendar is connected. Owners: this file and its call in the
// connected-apps route = q1026-small-firstrun; the routine store = routines.ts.
//
// IT IS THE MORNING BRIEF, NOT A SECOND ROUTINE. The first run's brief already
// has one template and one marker (`briefRoutineId`, server/setup.ts). This
// creates that same routine under Sean's name and records it in that same
// marker, so a person who picked the brief in the first run is never given a
// second one, and a person who deleted it is never given it again (the marker
// is never cleared).
//
// ONBOARDING IS NOT TOUCHED (Sean 12-10). Nothing happens until the first run
// is finished, and that is read from the saved checklist and backup record
// without deriving or saving anything, so the first run's records are left as they are.
//
// EXISTING INSTALLS WAIT FOR SEAN (D3, unanswered): a daily run spends engine
// credit, so an install that already had a first-run record when this build
// first booted is not switched on. That is decided AT BOOT (recordDayWatchAtBoot)
// and kept, so a new install that quits before any connected-app read is not
// mistaken for an old one at its next start. That is the fail-closed half of D3; the "offer it once"
// half is Sean's call.
//
// It never runs at once: the first run is the next 07:00.

export const DAY_WATCH_NAME = "Keep an eye on my day";
export const DAY_WATCH_TIME = "07:00";
export const DAY_WATCH_NOTICE = "I'll keep an eye on your day and send you a short note each morning at 7:00. You can turn it off or change the time in Routines.";
export const DAY_WATCH_APPS = ["gmail", "googlecalendar"] as const;
/** The marker's value between "about to create" and "created". Names no routine, so every reader treats it as no brief. */
export const DAY_WATCH_PENDING = "day-watch-pending";

export interface DayWatchDeps {
  /** The brief marker: set once the brief exists, never cleared. */
  briefRoutineId(): string | undefined;
  recordBriefRoutine(routineId: string): void;
  chief(): { id: string; threadId: string } | null;
  /** The first run is finished, read from the saved checklist and backup record. Reads only: it writes nothing. */
  onboardingFinished(): boolean;
  /** Kept in its own file so a rollback never reads a field it does not know. Written at boot. */
  readPreexisting(): boolean | undefined;
  /** Create the routine, enabled, owned by the Chief; returns its id. Throws on refusal. Never looks routines up by name,
   *  so an owner's own routine that shares the name is left alone. */
  createRoutine(chief: { id: string; threadId: string }, name: string, time: string): string;
  /** Idempotent: the notice has a fixed id, so saying it again is a no-op. */
  notify(threadId: string, text: string): void;
}

type Services = Record<string, { connected?: boolean } | undefined>;

/** Called with the list the connected-apps route has just read. `null` = not known: do nothing. */
export function ensureDayWatch(services: Services | null, deps: DayWatchDeps): string | null {
  if (services === null) return null;
  // Written at boot; a record that cannot be read counts as an existing install (fail-closed: no credit spent).
  if (deps.readPreexisting() !== false || deps.briefRoutineId()) return null;
  if (!DAY_WATCH_APPS.some((app) => services[app]?.connected === true)) return null;
  const chief = deps.chief();
  if (!chief || !deps.onboardingFinished()) return null;
  // Synchronous throughout, so two reads at once never both create. The marker goes in BEFORE the create: the request
  // receipt does not survive a restart (startup keeps only receipts of open cards), so a stop after the create with no
  // marker would make a second routine at the next start. A stop between the marker and the create leaves no routine
  // at all, and it is never offered again (fail-closed: no credit spent). The notice has a fixed id, so saying it again is a no-op.
  deps.notify(chief.threadId, DAY_WATCH_NOTICE);
  deps.recordBriefRoutine(DAY_WATCH_PENDING);
  const id = deps.createRoutine(chief, DAY_WATCH_NAME, DAY_WATCH_TIME);
  deps.recordBriefRoutine(id);
  return id;
}

/** At boot, once per data folder: an install is new only when this build found no setup.json on its first start. */
export function recordDayWatchAtBoot(setupExistedAtBoot: boolean, read: () => boolean | undefined, write: (preexisting: boolean) => void): void {
  if (read() === undefined) write(setupExistedAtBoot);
}
