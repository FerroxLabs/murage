export type RoutinePayer =
  | { kind: "subscription" | "own-key" | "local"; name: string }
  | { kind: "flux"; name: string; charge?: number }
  /** `parts`: amounts proven for some of the run's work, never for all of it. */
  | { kind: "unknown"; parts?: RoutinePaidPart[] };
export interface RoutinePaidPart { kind: "flux" | "own-key"; name: string; amount: number }

/** Off: Today names no payer for any run and says nothing about a subscription. */
export const ROUTINE_PAYERS_SHOWN: boolean = true;

export const CLOUD_ROUTINE_NOT_YET = "Cloud runs will be available when Cloud approvals are supported. Run this routine on this computer for now.";
/** The same line as saved on runs from earlier versions; those runs keep showing it in the reader's language. */
export const CLOUD_ROUTINE_NOT_YET_EARLIER = "Cloud runs begin when Cloud approvals arrive. Run this routine on this computer for now.";
/** A project routine whose project is closed or ended (F2, 1.0.4): Run now answers it, and a queued run fails with it. */
export const PROJECT_CLOSED_COPY = "This project is closed. Reopen it to run its routines.";

export const ROUTINE_RESULT_PREFIX = "rrun-";
export function routineResultId(runId: string): string { return `${ROUTINE_RESULT_PREFIX}${runId}`; }

interface RoutineWork {
  botId: string;
  target: string;
  runOn: string;
  timeoutMinutes?: number;
  attachments?: readonly { id: string; kind: string; name: string; path: string; size: number }[];
}

/** A retry starts the current definition. Only offer and admit it for the work the owner saw fail. */
export function sameRoutineWork(current: RoutineWork & { name: string; prompt: string }, run: RoutineWork & { routineName: string; prompt?: string }): boolean {
  const files = current.attachments ?? [], previous = run.attachments ?? [];
  return current.name === run.routineName && current.prompt === run.prompt && current.botId === run.botId
    && current.target === run.target && current.runOn === run.runOn && current.timeoutMinutes === run.timeoutMinutes
    && files.length === previous.length && files.every((file, index) => {
      const old = previous[index];
      return old && file.id === old.id && file.kind === old.kind && file.path === old.path && file.name === old.name && file.size === old.size;
    });
}

/** Durable, non-actionable projection of one background routine run.
 *
 * The provider still runs in its isolated execution task. This small card is
 * upserted into the trusted conversation that created the routine so the user
 * can see progress, results, and where to review an approval without hunting
 * through the routines calendar.
 */
export interface RoutineRunCardData {
  outcome?: "done" | "nothing-new" | "could-not";
  catchUp?: true;
  runId: string;
  routineId: string;
  routineName: string;
  /** `needs-you`: the run limit came while a card waited on the owner; the
   * run carries on once it is answered. */
  status: "queued" | "running" | "waiting" | "needs-you" | "completed" | "failed" | "cancelled" | "missed";
  /** Exact terminal team-goal outcome when this run targeted a room. */
  goalStatus?: "completed" | "needs-input" | "blocked" | "limit-reached" | "paused" | "stopped" | "failed";
  executionThreadId?: string;
  summary?: string;
  /** The row of the run's own conversation (`executionThreadId`) that `summary` was cut from. Server side only: it is never sent to a
   * client. The owner's own read of the card shows that row's words (transcript-page.ts ownerReportOf). */
  summaryFrom?: string;
  error?: string;
  /** ROUTINE-DELIVER-1010: a run that did not finish says what to do next, in one plain line. */
  nextStep?: string;
  /** The run saved more files than its card shows; the rest are in Files. */
  moreFiles?: true;
}
