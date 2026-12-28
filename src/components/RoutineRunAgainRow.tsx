// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A card answered after its routine run had ended (Murage stopped under it,
// or the run was cancelled). Nothing can deliver that answer any more, so the
// row says the run ended and offers Run again, which starts the routine now.
// An "Always allow for this routine" chosen on the card is already saved.
// SU12: the row says "Started" only once the server took the run. A refusal (an HTTP 4xx) gives Run again back with one line; a lost
// answer (no answer, reconnecting, or a 5xx) may have started the run, so the button stays off and the line says to check Routines.
import { useState, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import type { RoutineRun } from "@/lib/routines";
import { runStatusWords } from "@/lib/routine-sheet-model";
import type { Action } from "@/state/store";

/** Run again as the chat wires it: one runRoutine dispatch whose promise settles with the server's answer. */
export function runRoutineAgain(dispatch: (action: Action) => void, routineId: string, retryOf?: string): Promise<RoutineRun | void> {
  return new Promise((resolve, reject) => dispatch({ type: "runRoutine", routineId, retryOf, settled: { resolve, reject } }));
}

export function RoutineRunAgainRow(props: { onRunAgain: () => Promise<RoutineRun | void> } & (
  { text: string } | { renderError: (retry?: () => void) => ReactNode }
)) {
  const { onRunAgain } = props;
  const [started, setStarted] = useState(""), [pending, setPending] = useState(false), [failed, setFailed] = useState(false), [unsure, setUnsure] = useState(false);
  const press = () => {
    setPending(true); setFailed(false);
    onRunAgain().then(run => setStarted(!run ? "Routine started"
      : run.status === "queued" ? `${run.routineName} is queued.` : `${run.routineName} · ${runStatusWords(run.status)}`), (error: unknown) => {
      const { status, reconnecting } = (error ?? {}) as { status?: unknown; reconnecting?: unknown };
      if (typeof status === "number" && status >= 400 && status < 500 && reconnecting !== true) setFailed(true); else setUnsure(true);
    }).finally(() => setPending(false));
  };
  const disabled = Boolean(started) || pending || unsure;
  const notice = <>
    {unsure && <span role="status" data-testid="routine-run-again-unsure" className="basis-full text-[12px]">Murage lost the answer, so the routine may have started. Check Routines before you run it again.</span>}
    {failed && <span role="alert" data-testid="routine-run-again-failed" className="basis-full text-[12px]">The routine did not start. Check it in Routines, then try again.</span>}
  </>;
  if ("renderError" in props) return <>
    {props.renderError(disabled ? undefined : press)}
    {(started || pending) && <p role="status" className="text-sm text-ink-secondary">{started || "Starting routine…"}</p>}
    {notice}
  </>;
  return (
    <div className="flex justify-start">
      <div role="status" data-testid="routine-run-again" className="flex max-w-[42rem] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/50 bg-card px-3 py-2 text-[13px] text-ink-secondary">
        <span className="min-w-0 flex-1">{props.text}</span>
        <button
          type="button"
          disabled={disabled}
          onClick={press}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-1 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-50"
        >
          <RotateCcw size={13} aria-hidden="true" />{started ? "Started" : "Run again"}
        </button>
        {notice}
      </div>
    </div>
  );
}
