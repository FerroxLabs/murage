// SPDX-License-Identifier: AGPL-3.0-or-later
// A connection can offer the Chief's morning brief. Only the owner's answer may schedule it.
// Setup and this offer share one briefRoutineId, retained even after deletion.

export const DAY_WATCH_NAME = "Keep an eye on my day";
export const DAY_WATCH_TIME = "07:00";
export const DAY_WATCH_NOTICE = "I'll keep an eye on your day and send you a short note each morning at 7:00. You can turn it off or change the time in Routines.";
export const DAY_WATCH_APPS = ["gmail", "googlecalendar"] as const;
/** The marker's value between "about to create" and "created". Names no routine, so every reader treats it as no brief. */
export const DAY_WATCH_PENDING = "day-watch-pending";

export interface DayWatchState {
  preexisting: boolean;
  connectedAtUpgrade?: boolean;
  emptyInventoryIdentity?: string;
  offeredThreadId?: string;
}

export interface DayWatchDeps {
  /** The brief marker: set once the brief exists, never cleared. */
  briefRoutineId(): string | undefined;
  recordBriefRoutine(routineId: string): void;
  chief(): { id: string; threadId: string } | null;
  /** The first run is finished, read from the saved checklist and backup record. Reads only: it writes nothing. */
  onboardingFinished(): boolean;
  /** Kept in its own file so a rollback never reads a field it does not know. Written at boot. */
  readState(): DayWatchState | undefined;
  writeState(state: DayWatchState): void;
  installIsRestored(): boolean;
  hasOffer(threadId: string): boolean;
  offer(threadId: string): void;
  /** Create the routine, enabled, owned by the Chief; returns its id. Throws on refusal. Never looks routines up by name,
   *  so an owner's own routine that shares the name is left alone. */
  createRoutine(chief: { id: string; threadId: string }, name: string, time: string, messageId: string): string;
  /** Idempotent: the notice has a fixed id, so saying it again is a no-op. */
  notify(threadId: string, text: string): void;
}

type Services = Record<string, { connected: boolean; needsReconnect?: boolean; accounts?: readonly unknown[] } | undefined>;

/** Called with the list the connected-apps route has just read. `null` = not known: do nothing. */
export function ensureDayWatch(
  { services, revalidating, complete, inventoryIdentity }: {
    services: Services | null; revalidating: boolean; complete: boolean; inventoryIdentity: string | null;
  },
  deps: DayWatchDeps,
): string | null {
  if (services === null || deps.briefRoutineId()) return null;
  const state = deps.readState();
  if (!state || state.offeredThreadId) return null;
  const connected = DAY_WATCH_APPS.some((app) => services[app]?.connected === true);
  const knownEmpty = state.connectedAtUpgrade === false && inventoryIdentity !== null && state.emptyInventoryIdentity === inventoryIdentity;
  if (state.preexisting && state.connectedAtUpgrade !== true && !knownEmpty) {
    const held = DAY_WATCH_APPS.some((app) => {
      const service = services[app];
      return service?.connected || service?.needsReconnect || service?.accounts?.length;
    });
    if (!held && (revalidating || !complete || inventoryIdentity === null)) return null;
    state.connectedAtUpgrade = held;
    state.emptyInventoryIdentity = held ? undefined : inventoryIdentity ?? undefined;
    deps.writeState(state);
  }
  if (!connected) return null;
  const chief = deps.chief();
  if (!chief || !deps.onboardingFinished()) return null;
  // Recover the archived offer when the restore omitted the local offer pointer.
  const offered = deps.hasOffer(chief.threadId);
  if (offered || (state.preexisting && state.connectedAtUpgrade)
    || (inventoryIdentity !== null && !deps.installIsRestored())) {
    if (!offered) deps.offer(chief.threadId);
    deps.writeState({ ...state, offeredThreadId: chief.threadId });
  }
  return null;
}

export function enableDayWatch(chief: NonNullable<ReturnType<DayWatchDeps["chief"]>>, deps: DayWatchDeps, messageId: string): string {
  // Synchronous throughout, so two reads at once never both create. The marker goes in BEFORE the create: the request
  // receipt does not survive a restart (startup keeps only receipts of open cards), so a stop after the create with no
  // marker would make a second routine at the next start. A stop between the marker and the create leaves no routine
  // at all, and it is never offered again (fail-closed: no credit spent). The notice has a fixed id, so saying it again is a no-op.
  if (!messageId) deps.notify(chief.threadId, DAY_WATCH_NOTICE);
  deps.recordBriefRoutine(DAY_WATCH_PENDING);
  const id = deps.createRoutine(chief, DAY_WATCH_NAME, DAY_WATCH_TIME, messageId);
  deps.recordBriefRoutine(id);
  if (messageId) deps.notify(chief.threadId, DAY_WATCH_NOTICE);
  return id;
}

/** At boot, once per data folder: an install is new only when this build found no setup.json on its first start. */
export function recordDayWatchAtBoot(setupExistedAtBoot: boolean, read: () => boolean | undefined, write: (preexisting: boolean) => void): void {
  if (read() === undefined) write(setupExistedAtBoot);
}
