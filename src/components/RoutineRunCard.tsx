import {
  CalendarClock,
  CheckCircle2,
  CircleAlert,
  ExternalLink,
  Loader2,
  ShieldAlert,
  XCircle,
} from "lucide-react";

import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { Button } from "./ui/Button";
import { Row, Rows } from "./ui/Row";
import { Card } from "./ui/Card";
import { routineErrorText } from "@/lib/routine-error";
import { CLOUD_ROUTINE_NOT_YET, CLOUD_ROUTINE_NOT_YET_EARLIER, PROJECT_CLOSED_COPY, type RoutineRunCardData } from "../../shared/routine-run";
import type { Message } from "@/state/store";
import { ArtifactCards } from "./LazyChatCards";

const DETAIL_LIMIT = 280;

const COPY = {
  queued: { label: "Queued", tone: "text-ink-secondary" },
  running: { label: "Running", tone: "text-ink" },
  waiting: { label: "Needs your input", tone: "text-warning" },
  "needs-you": { label: "Waiting on you", tone: "text-warning" },
  completed: { label: "Completed", tone: "text-success" },
  failed: { label: "Failed", tone: "text-danger" },
  cancelled: { label: "Cancelled", tone: "text-ink-secondary" },
  missed: { label: "Missed", tone: "text-danger" },
} satisfies Record<
  RoutineRunCardData["status"],
  { label: string; tone: string }
>;

const GOAL_COPY = {
  completed: COPY.completed,
  "needs-input": { label: "Needs your input", tone: "text-warning" },
  blocked: { label: "Blocked", tone: "text-danger" },
  "limit-reached": { label: "Turn limit reached", tone: "text-warning" },
  paused: { label: "Paused", tone: "text-warning" },
  stopped: { label: "Stopped", tone: "text-ink-secondary" },
  failed: COPY.failed,
} satisfies Record<
  NonNullable<RoutineRunCardData["goalStatus"]>,
  { label: string; tone: string }
>;

function goalVisualStatus(run: RoutineRunCardData): RoutineRunCardData["status"] {
  if (run.goalStatus === "needs-input") return "waiting";
  if (run.goalStatus === "blocked" || run.goalStatus === "limit-reached" || run.goalStatus === "failed") {
    return "failed";
  }
  if (run.goalStatus === "stopped") return "cancelled";
  return run.status;
}

function compactDetail(value: string | undefined): string {
  const clean = value?.replace(/\s+/g, " ").trim() ?? "";
  return clean.length > DETAIL_LIMIT ? `${clean.slice(0, DETAIL_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…` : clean;
}

/** A lifecycle receipt can outlive its isolated execution task. Only offer
 * navigation while the task is still present in the owning bot's task list.
 * When the list is only a window of the bot's tasks (`outsideWindow`), a run
 * older than the window may still be there: the link is offered, and the
 * server says if it is gone when it is followed. */
export function hasRoutineExecutionTask(
  tasks: ReadonlyArray<{ threadId: string }> | undefined,
  executionThreadId: string | undefined,
  outsideWindow = false,
): executionThreadId is string {
  return Boolean(
    executionThreadId && (outsideWindow || tasks?.some((task) => task.threadId === executionThreadId)),
  );
}

function StatusIcon({ status }: { status: RoutineRunCardData["status"] }) {
  const className = "size-4 shrink-0";
  switch (status) {
    case "running":
      return <Loader2 aria-hidden="true" className={cn(className, "animate-spin text-ink")} />;
    case "waiting":
    case "needs-you":
      return <ShieldAlert aria-hidden="true" className={cn(className, "text-warning")} />;
    case "completed":
      return <CheckCircle2 aria-hidden="true" className={cn(className, "text-success")} />;
    case "failed":
    case "missed":
      return <CircleAlert aria-hidden="true" className={cn(className, "text-danger")} />;
    case "cancelled":
      return <XCircle aria-hidden="true" className={cn(className, "text-ink-secondary")} />;
    default:
      return <CalendarClock aria-hidden="true" className={cn(className, "text-ink-secondary")} />;
  }
}

export function RoutineRunCard({
  message,
  onOpen,
}: {
  message: Message;
  /** Opens the isolated execution task; absent when it no longer exists. */
  onOpen?: () => void;
}) {
  const run = message.routineRun;
  // Newer computers can send this message kind to an older or partially
  // hydrated client. Keep the concise text fallback visible instead of
  // leaving an unexplained hole in the conversation.
  if (!run) {
    const fallback = compactDetail(message.text);
    return fallback ? (
      <div className="w-fit max-w-[min(var(--chat-bubble-max),var(--chat-card-pct))] rounded-2xl bg-card px-4 py-2.5 text-[14px] leading-relaxed text-ink">
        {fallback}
      </div>
    ) : null;
  }

  const copy = run.goalStatus ? GOAL_COPY[run.goalStatus] : COPY[run.status];
  const visualStatus = goalVisualStatus(run);
  const detail = compactDetail(
    run.status === "failed" || run.status === "missed"
      ? (routineErrorText(run.error) ?? run.summary)
      : (run.summary ?? routineErrorText(run.error)),
  );
  const asking = run.status === "waiting" || run.status === "needs-you";
  const actionLabel = asking ? "Review" : "Open run";

  const state = visualStatus === "completed" ? t("ux.l5b.run.completed")
    : visualStatus === "failed" && !run.goalStatus ? t("ux.l5b.run.cancelled") : copy.label;
  const result = detail === CLOUD_ROUTINE_NOT_YET || detail === CLOUD_ROUTINE_NOT_YET_EARLIER
    ? t("routines.cloudAskOnly") : detail === PROJECT_CLOSED_COPY ? t("routines.projectClosed") : detail;
  return (
    <section aria-label={`${run.routineName} routine run: ${copy.label}`} className="w-full max-w-[680px]">
      <Card>
        <Rows>
          <Row title={run.routineName}
            lead={<span className="grid size-8 place-items-center rounded-lg bg-inset"><StatusIcon status={visualStatus} /></span>}
            meta={result && <span title={result}>{result}</span>}
            trail={<span aria-live="polite" className={copy.tone}>{state}</span>}
            actions={onOpen && run.executionThreadId && (
              <Button onClick={onOpen} aria-label={`${actionLabel} for ${run.routineName}`} after={ExternalLink}>{actionLabel}</Button>
            )}>
            {run.nextStep && <p className="text-[12.5px] text-ink">{run.nextStep}</p>}
          </Row>
        </Rows>
        {message.artifactIds?.length ? (
          <div className="p-3">
            <ArtifactCards ids={message.artifactIds} />
            {run.moreFiles && <p className="mt-1 text-[11.5px] text-ink-secondary">More files from this run are in Files.</p>}
          </div>
        ) : null}
      </Card>
    </section>
  );
}
